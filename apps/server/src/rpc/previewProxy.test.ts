import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RpcOutput } from "@tide/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/sqlite.ts";
import { Engine } from "../orchestration/engine.ts";
import { EventStore } from "../orchestration/store.ts";
import { PreviewProxy } from "./previewProxy.ts";
import { startServer, type ServerHandle } from "./server.ts";
import { WsTestClient } from "./testing/wsClient.ts";

async function listen(handler?: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, port: (server.address() as AddressInfo).port };
}

function close(server: Server): Promise<void> {
  const done = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections();
  return done;
}

describe("preview ticket store", () => {
  it("validates ports and refuses the current Tide port", () => {
    let selfPort = 3777;
    const proxy = new PreviewProxy(() => selfPort);
    for (const port of [0, -1, 1.5, 65536, NaN, Infinity]) {
      expect(() => proxy.issue(port)).toThrow(expect.objectContaining({ code: "invalid-params" }));
    }
    expect(() => proxy.issue(3777)).toThrow(expect.objectContaining({
      code: "forbidden", message: "cannot proxy Tide's own port",
    }));
    const grant = proxy.issue(65535);
    expect(proxy.verify(grant.ticket, 65535)).toBe(true);
    selfPort = 65535;
    expect(proxy.verify(grant.ticket, 65535)).toBe(false);
  });

  it("issues reusable port-bound tickets with a 30-minute lifetime", () => {
    let now = 100;
    const proxy = new PreviewProxy(() => 3777, () => now);
    const grant = proxy.issue(3000, { clientId: "paired" });
    expect(grant.ticket).toMatch(/^[0-9a-f]{48}$/);
    expect(grant.pathPrefix).toBe("/api/preview/" + grant.ticket + "/3000/");
    expect(grant.expiresAt).toBe(now + 30 * 60 * 1000);
    expect(proxy.verify("invalid", 3000)).toBe(false);
    expect(proxy.verify(grant.ticket, 3001)).toBe(false);
    expect(proxy.verify(grant.ticket, 3000)).toBe(true);
    now = grant.expiresAt - 1;
    expect(proxy.verify(grant.ticket, 3000)).toBe(true);
    now++;
    expect(proxy.verify(grant.ticket, 3000)).toBe(false);
  });

  it("rejects expired tickets over HTTP before opening an upstream connection", async () => {
    let now = 100;
    const proxy = new PreviewProxy(() => 0, () => now);
    const grant = proxy.issue(3000);
    const listener = await listen((req, res) => proxy.handlePreviewRequest(req, res, grant.pathPrefix, ""));
    try {
      now = grant.expiresAt;
      const response = await fetch("http://127.0.0.1:" + listener.port + grant.pathPrefix);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    } finally {
      await close(listener.server);
    }
  });

  it("evicts the oldest active grant when issuing above the cap", () => {
    const proxy = new PreviewProxy(() => 3777, () => 100);
    const grants = Array.from({ length: 257 }, () => proxy.issue(3000));
    expect(grants.map(({ ticket }) => proxy.verify(ticket, 3000)))
      .toEqual([false, ...Array<boolean>(256).fill(true)]);
  });
});

const binary = Buffer.from([0, 1, 255, 128, 42]);
const json = '{ "untouched": true }\n';
const html = '<!doctype html><html><head data-x=">"><script src="/app.js"></script></head>' +
  '<body><a href="/page">café</a><img src=\'/image\'><form action="/echo"></form>' +
  '<a href="//external.test/a" data-href="/keep">external</a>' +
  '<script>const template = \'<a href="/in-script">\';</script></body></html>';

describe("preview proxy over Tide HTTP and RPC", () => {
  let tide: ServerHandle;
  let store: EventStore;
  let client: WsTestClient;
  let app: Awaited<ReturnType<typeof listen>>;
  let base: string;
  let grant: RpcOutput<"preview.ticket">;

  beforeAll(async () => {
    app = await listen(async (req, res) => {
      const path = req.url?.split("?")[0];
      if (path === "/binary") {
        res.writeHead(206, { "content-type": "application/octet-stream", "content-range": "bytes 0-4/5" });
        res.end(binary);
      } else if (path === "/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(json);
      } else if (path === "/echo") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        res.end(JSON.stringify({
          method: req.method, url: req.url, body: Buffer.concat(chunks).toString(),
          host: req.headers.host, encoding: req.headers["accept-encoding"],
        }));
      } else if (path === "/redirect" || path === "/absolute" || path === "/ipv4" || path === "/external") {
        const origin = path === "/absolute" ? "http://localhost:" + app.port :
          path === "/ipv4" ? "http://127.0.0.1:" + app.port : path === "/external" ? "https://example.com" : "";
        res.writeHead(302, { location: origin + "/page?q=1#top" }).end();
      } else if (path === "/large") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(Buffer.alloc(4 * 1024 * 1024 + 1, 65));
      } else if (path === "/fragment") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<img src="/image">');
      } else {
        res.writeHead(200, {
          "content-type": "text/html",
          "content-length": Buffer.byteLength(html),
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'",
          "content-security-policy-report-only": "default-src 'self'; FRAME-ANCESTORS 'none'; img-src https:",
        });
        res.end(html);
      }
    });
    store = new EventStore(await openDatabase(":memory:"));
    tide = await startServer({
      engine: new Engine({ store }), store,
      config: {
        tideHome: "/tmp/tide-preview-test", dataDir: ":memory:", dbPath: ":memory:", environmentId: "preview-test",
        token: "test-token", host: "127.0.0.1", port: 0, dev: false, printToken: false,
        corsOrigins: [], version: "0.0.0-test", providers: {},
      },
    });
    base = "http://127.0.0.1:" + tide.port;
    const ticketResponse = await fetch(base + "/api/auth/ws-ticket", {
      method: "POST", headers: { authorization: "Bearer test-token" },
    });
    const { ticket } = await ticketResponse.json() as { ticket: string };
    client = await WsTestClient.open("ws://127.0.0.1:" + tide.port + "/ws?wsTicket=" + ticket);
    grant = await client.call("preview.ticket", { port: app.port });
  });

  afterAll(async () => {
    client?.close();
    await tide?.close();
    store?.close();
    if (app) await close(app.server);
  });

  it("refuses Tide's own dynamic port, invalid tickets and mismatched ports", async () => {
    expect(await client.expectError("preview.ticket", { port: tide.port })).toMatchObject({ code: "forbidden" });
    expect(await client.expectError("preview.ticket", { port: 1.5 })).toMatchObject({ code: "invalid-params" });
    const bad = await fetch(base + grant.pathPrefix.replace(grant.ticket, "invalid"));
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: "unauthorized" });
    const wrong = [1, 2, 3].find((port) => port !== app.port && port !== tide.port)!;
    const mismatch = await fetch(base + "/api/preview/" + grant.ticket + "/" + wrong + "/");
    expect(mismatch.status).toBe(401);
    const self = await fetch(base + "/api/preview/" + grant.ticket + "/" + tide.port);
    expect(self.status).toBe(403);
  });

  it("rewrites HTML, removes framing restrictions and leaves inspect off by default", async () => {
    const response = await fetch(base + grant.pathPrefix.slice(0, -1));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(response.headers.get("content-security-policy-report-only")).toBe("default-src 'self'; img-src https:");
    const body = await response.text();
    expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(body));
    expect(body).toContain('<head data-x=">"><base href="' + grant.pathPrefix + '">');
    expect(body).toContain('<a href="' + grant.pathPrefix + 'page">café');
    expect(body).toContain("<img src='" + grant.pathPrefix + "image'>");
    expect(body).toContain('<form action="' + grant.pathPrefix + 'echo">');
    expect(body).toContain('<script src="' + grant.pathPrefix + 'app.js">');
    expect(body).toContain('href="//external.test/a" data-href="/keep"');
    expect(body).toContain('<a href="/in-script">');
    expect(body).not.toContain("tide:inspect-select");
  });

  it("prepends a base to fragments and injects the script only when requested", async () => {
    const response = await fetch(base + grant.pathPrefix + "?__tide_inspect=1&__tide_nonce=Ab123");
    expect(await response.text()).toMatch(/const nonce = "Ab123";[\s\S]*tide:inspect-select[\s\S]*<\/script><\/body>/);
    const fragment = await fetch(base + grant.pathPrefix + "fragment?__tide_inspect=0");
    expect(await fragment.text()).toBe('<base href="' + grant.pathPrefix + '"><img src="' + grant.pathPrefix + 'image">');
    const invalid = await fetch(base + grant.pathPrefix + "fragment?__tide_inspect=1&__tide_nonce=%3C%2Fscript%3E");
    expect(await invalid.text()).toMatch(/const nonce = "";[\s\S]*tide:inspect-select[\s\S]*<\/script>$/);
  });

  it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("forwards %s with the cleaned query and loopback host", async (method) => {
    const body = ["POST", "PUT", "PATCH", "DELETE"].includes(method) ? "test payload" : undefined;
    const response = await fetch(base + grant.pathPrefix + "echo?q=a%20b&__tide_inspect=1&%5f_tide_nonce=9&raw=%2f", {
      method, ...(body === undefined ? {} : { body }),
    });
    expect(await response.json()).toEqual({
      method, url: "/echo?q=a%20b&raw=%2f", body: body ?? "", host: "127.0.0.1:" + app.port,
    });
  });

  it("supports HEAD and streams binary and JSON responses unchanged", async () => {
    const head = await fetch(base + grant.pathPrefix, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const bytes = await fetch(base + grant.pathPrefix + "binary");
    expect(bytes.status).toBe(206);
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(binary);
    const data = await fetch(base + grant.pathPrefix + "json?__tide_inspect=1");
    expect(await data.text()).toBe(json);
  });

  it.each(["redirect", "absolute", "ipv4", "external"])("handles the %s Location header", async (path) => {
    const response = await fetch(base + grant.pathPrefix + path, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      (path === "external" ? "https://example.com/" : grant.pathPrefix) + "page?q=1#top",
    );
  });

  it("returns 502 for an unbound upstream or an HTML body above 4 MiB", async () => {
    const target = await listen();
    await close(target.server);
    const unavailable = await client.call<RpcOutput<"preview.ticket">>("preview.ticket", { port: target.port });
    const response = await fetch(base + unavailable.pathPrefix);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "upstream-unreachable", message: expect.any(String) });
    const oversized = await fetch(base + grant.pathPrefix + "large");
    expect(oversized.status).toBe(502);
    expect(await oversized.json()).toEqual({ error: "upstream-unreachable", message: "preview HTML exceeds 4 MiB" });
  });
});
