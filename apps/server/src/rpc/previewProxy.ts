import { randomBytes } from "node:crypto";
import { request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { previewInspectScript } from "./previewInspect.ts";
import { RpcException } from "./router.ts";

const TTL = 30 * 60 * 1000;
const MAX_TICKETS = 256;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const ROUTE = /^\/api\/preview\/([^/]+)\/(\d+)(\/.*)?$/;

interface Grant {
  port: number;
  expiresAt: number;
  clientId?: string;
}

function jsonError(res: ServerResponse, status: number, error: string, message?: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error, message }));
}

function forwardingHeaders(headers: IncomingMessage["headers"]): OutgoingHttpHeaders {
  const forwarded = { ...headers };
  const connectionHeaders = headers.connection?.toLowerCase().split(",").map((name) => name.trim()) ?? [];
  for (const name of [
    ...connectionHeaders, "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade",
  ]) delete forwarded[name];
  return forwarded;
}

function redirect(location: string, port: number, prefix: string): string {
  if (location.startsWith("/") && !location.startsWith("//")) return prefix + location.slice(1);
  for (const host of ["127.0.0.1", "localhost"]) {
    const origin = "http://" + host + ":" + port;
    if (location.toLowerCase() === origin) return prefix;
    if (location.toLowerCase().startsWith(origin + "/")) return prefix + location.slice(origin.length + 1);
    if (location.toLowerCase().startsWith(origin + "?") || location.toLowerCase().startsWith(origin + "#")) {
      return prefix + location.slice(origin.length);
    }
  }
  return location;
}

function rewriteHtml(html: string, prefix: string, nonce: string | undefined): string {
  const base = '<base href="' + prefix + '">';
  let foundHead = false;
  let injected = false;
  const script = nonce === undefined ? "" : previewInspectScript(nonce);
  // Skip comments and raw text, so examples in inline scripts and styles stay intact.
  const rewritten = html.replace(/<!--[\s\S]*?-->|<(script|style|textarea|title)\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/\1\s*>|<\/?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi,
    (token: string) => {
      if (/^<\/body\s*>$/i.test(token) && !injected) {
        injected = true;
        return script + token;
      }
      if (token.startsWith("</") || token.startsWith("<!")) return token;
      const tagEnd = token.match(/^<(?:[^'">]|"[^"]*"|'[^']*')*>/)?.[0].length ?? token.length;
      const open = token.slice(0, tagEnd).replace(/(\s+)([^\s=/>]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
        (attribute: string, space: string, name: string, equals: string, double: string | undefined, single: string | undefined) => {
          const value = double ?? single;
          if (!/^(href|src|action)$/i.test(name) || value === undefined || !/^\/(?!\/)/.test(value)) return attribute;
          const quote = double === undefined ? "'" : '"';
          return space + name + equals + quote + prefix + value.slice(1) + quote;
        });
      if (/^<head(?=[\s>])/i.test(open) && !foundHead) {
        foundHead = true;
        return open + base + token.slice(tagEnd);
      }
      return open + token.slice(tagEnd);
    });
  return (foundHead ? "" : base) + rewritten + (injected ? "" : script);
}

export class PreviewProxy {
  readonly #tickets = new Map<string, Grant>();
  readonly #selfPort: () => number;
  readonly #now: () => number;

  constructor(selfPort: () => number, now: () => number = Date.now) {
    this.#selfPort = selfPort;
    this.#now = now;
  }

  issue(port: number, opts?: { clientId?: string }): { ticket: string; expiresAt: number; pathPrefix: string } {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RpcException("invalid-params", "invalid preview port");
    if (port === this.#selfPort()) throw new RpcException("forbidden", "cannot proxy Tide's own port");
    const now = this.#now();
    for (const [ticket, grant] of this.#tickets) {
      if (grant.expiresAt <= now) this.#tickets.delete(ticket);
    }
    if (this.#tickets.size >= MAX_TICKETS) this.#tickets.delete(this.#tickets.keys().next().value!);
    const ticket = randomBytes(24).toString("hex");
    const expiresAt = now + TTL;
    this.#tickets.set(ticket, { port, expiresAt, ...opts });
    return { ticket, expiresAt, pathPrefix: "/api/preview/" + ticket + "/" + port + "/" };
  }

  verify(ticket: string, port: number): boolean {
    const grant = this.#tickets.get(ticket);
    return grant !== undefined && grant.port === port && grant.expiresAt > this.#now() && port !== this.#selfPort();
  }

  handlePreviewRequest(req: IncomingMessage, res: ServerResponse, pathname: string, search: string): void {
    const match = ROUTE.exec(pathname);
    if (match === null) return jsonError(res, 401, "unauthorized");
    const ticket = match[1]!;
    const port = Number(match[2]);
    if (port === this.#selfPort()) return jsonError(res, 403, "forbidden");
    if (!this.verify(ticket, port)) return jsonError(res, 401, "unauthorized");
    const method = req.method ?? "GET";
    if (!METHODS.includes(method)) {
      res.setHeader("allow", METHODS.join(", "));
      return jsonError(res, 405, "method-not-allowed");
    }

    const params = new URLSearchParams(search);
    const inspect = params.get("__tide_inspect") === "1";
    const requestedNonce = params.get("__tide_nonce") ?? "";
    const nonce = inspect ? (/^[a-z0-9]+$/i.test(requestedNonce) ? requestedNonce : "") : undefined;
    // Preserve the encoding and ordering of the application's query parameters.
    const upstreamQuery = search.slice(1).split("&").filter((part) => {
      const key = new URLSearchParams("?" + part).keys().next().value;
      return key !== "__tide_inspect" && key !== "__tide_nonce";
    }).join("&");
    const path = (match[3] ?? "/") + (upstreamQuery === "" ? "" : "?" + upstreamQuery);
    const prefix = "/api/preview/" + ticket + "/" + port + "/";

    const headers = forwardingHeaders(req.headers);
    headers.host = "127.0.0.1:" + port;
    delete headers["accept-encoding"];
    const upstream = request({ hostname: "127.0.0.1", port, method, path, headers });
    const fail = (error: Error) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy(error);
      else jsonError(res, 502, "upstream-unreachable", error.message);
    };
    upstream.on("error", fail);
    upstream.on("response", (response) => {
      response.on("error", fail);
      if (res.destroyed || res.writableEnded) {
        response.destroy();
        return;
      }
      const status = response.statusCode ?? 502;
      const headers = forwardingHeaders(response.headers);
      delete headers["x-frame-options"];
      for (const name of ["content-security-policy", "content-security-policy-report-only"]) {
        const value = headers[name];
        if (typeof value !== "string") continue;
        const policy = value.split(",").map((entry) => entry.split(";").map((directive) => directive.trim())
          .filter((directive) => directive !== "" && !/^frame-ancestors(?:\s|$)/i.test(directive)).join("; "))
          .filter(Boolean).join(", ");
        if (policy === "") delete headers[name];
        else headers[name] = policy;
      }
      if (typeof headers.location === "string") headers.location = redirect(headers.location, port, prefix);

      if (method === "HEAD" || status === 204 || status === 304 ||
          !response.headers["content-type"]?.toLowerCase().includes("text/html") ||
          (headers["content-encoding"] !== undefined && headers["content-encoding"] !== "identity")) {
        res.writeHead(status, headers);
        response.pipe(res);
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_HTML_BYTES) {
          const error = new Error("preview HTML exceeds 4 MiB");
          fail(error);
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (res.destroyed || res.writableEnded) return;
        const body = rewriteHtml(Buffer.concat(chunks, size).toString("utf8"), prefix, nonce);
        headers["content-type"] = "text/html; charset=utf-8";
        headers["content-length"] = Buffer.byteLength(body);
        res.writeHead(status, headers);
        res.end(body);
      });
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }
}
