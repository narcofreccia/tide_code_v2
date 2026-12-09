import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { etagMatches, isCompressibleMime, negotiateEncoding } from "./httpCompression.ts";
import { serveStatic } from "./static.ts";

describe("httpCompression", () => {
  it("negotiates best supported encoding and respects q=0", () => {
    expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateEncoding("gzip, br")).toBe("br");
    expect(negotiateEncoding("br;q=0, gzip;q=0.5")).toBe("gzip");
    expect(negotiateEncoding("gzip;q=0, br;q=0, zstd;q=0")).toBeUndefined();
    expect(negotiateEncoding(undefined)).toBeUndefined();
  });

  it("classifies compressible MIME types accurately", () => {
    expect(isCompressibleMime("text/javascript; charset=utf-8")).toBe(true);
    expect(isCompressibleMime("application/json")).toBe(true);
    expect(isCompressibleMime("image/svg+xml")).toBe(true);
    expect(isCompressibleMime("image/png")).toBe(false);
    expect(isCompressibleMime("font/woff2")).toBe(false);
  });

  it("matches weak and strong ETags cleanly", () => {
    expect(etagMatches('W/"abc-123"', 'W/"abc-123"')).toBe(true);
    expect(etagMatches('"abc-123"', 'W/"abc-123"')).toBe(true);
    expect(etagMatches('"other", W/"abc-123"', 'W/"abc-123"')).toBe(true);
    expect(etagMatches("*", 'W/"abc-123"')).toBe(true);
    expect(etagMatches('"nope"', 'W/"abc-123"')).toBe(false);
  });
});

describe("serveStatic compression + ETag/304", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("compresses large JS assets and returns 304 on matching If-None-Match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tide-static-"));
    dirs.push(dir);
    const body = `export const payload = "${"hello-tide-world-".repeat(200)}";\n`;
    writeFileSync(join(dir, "app.js"), body);

    const server = createServer((req, res) => {
      void serveStatic(dir, req.method ?? "GET", req.url ?? "/", res, req.headers).then((served) => {
        if (!served) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const first = await fetch(`http://127.0.0.1:${port}/app.js`, { headers: { "accept-encoding": "br, gzip" } });
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag");
      expect(etag).toMatch(/^W\/"/);
      expect(await first.text()).toBe(body);

      // raw check using node:http so fetch doesn't auto-decompress
      const rawRes = await new Promise<{ status: number; encoding?: string | undefined; data: Buffer }>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const req = request({ host: "127.0.0.1", port, path: "/app.js", headers: { "accept-encoding": "gzip" } }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, encoding: res.headers["content-encoding"], data: Buffer.concat(chunks) }));
          });
          req.on("error", reject);
          req.end();
        });
      });
      expect(rawRes.status).toBe(200);
      expect(rawRes.encoding).toBe("gzip");
      expect(rawRes.data.length).toBeLessThan(body.length / 4);
      expect(gunzipSync(rawRes.data).toString("utf8")).toBe(body);

      const brRes = await new Promise<{ status: number; encoding?: string | undefined; data: Buffer }>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const req = request({ host: "127.0.0.1", port, path: "/app.js", headers: { "accept-encoding": "br" } }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, encoding: res.headers["content-encoding"], data: Buffer.concat(chunks) }));
          });
          req.on("error", reject);
          req.end();
        });
      });
      expect(brRes.encoding).toBe("br");
      expect(brotliDecompressSync(brRes.data).toString("utf8")).toBe(body);

      const second = await fetch(`http://127.0.0.1:${port}/app.js`, { headers: { "if-none-match": etag! } });
      expect(second.status).toBe(304);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
