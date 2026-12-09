import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { COMPRESS_MIN_BYTES, createCompressor, etagMatches, isCompressibleMime, negotiateEncoding } from "./httpCompression.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

async function fileIn(root: string, path: string): Promise<{ path: string; size: number; mtimeMs: number } | undefined> {
  try {
    const real = await realpath(path);
    if (real !== root && !real.startsWith(root + sep)) return undefined; // symlink out of the web root
    const info = await stat(real);
    return info.isFile() ? { path: real, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Serves the built web client from `root`: exact files with their MIME type, never a directory
 * listing, and `index.html` for any other GET so client-side routes survive a reload. Hashed
 * assets are cached for a year; index.html never, so an upgrade is picked up at once.
 * Negotiates `zstd` / `br` / `gzip` and conditional `ETag` / `304 Not Modified`.
 * Returns false when the request is not one it answers (non-GET, or a missing `/assets/…` file).
 */
export async function serveStatic(
  root: string,
  method: string,
  pathname: string,
  res: ServerResponse,
  reqHeaders?: IncomingHttpHeaders,
): Promise<boolean> {
  if (method !== "GET" && method !== "HEAD") return false;
  const realRoot = await realpath(root).catch(() => undefined);
  if (realRoot === undefined) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("\0")) return false;
  const candidate = resolve(realRoot, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  let file = candidate.startsWith(realRoot + sep) ? await fileIn(realRoot, candidate) : undefined;
  if (file === undefined) {
    // a missing asset is a real 404 (a stale tab asking for an old hash must not get HTML as JS)
    if (decoded.startsWith("/assets/") || extname(decoded) !== "") return false;
    file = await fileIn(realRoot, join(realRoot, "index.html"));
    if (file === undefined) return false;
  }
  const isIndex = file.path === join(realRoot, "index.html");
  const contentType = mimeOf(file.path);
  const etag = `W/"${file.size.toString(16)}-${file.mtimeMs.toString(16)}"`;
  const cacheControl = isIndex
    ? "no-cache"
    : file.path.includes(`${sep}assets${sep}`)
      ? "public, max-age=31536000, immutable"
      : "public, max-age=300";

  if (etagMatches(reqHeaders?.["if-none-match"], etag)) {
    res.writeHead(304, { etag, "cache-control": cacheControl, vary: "Accept-Encoding" });
    res.end();
    return true;
  }

  const encoding =
    file.size >= COMPRESS_MIN_BYTES && isCompressibleMime(contentType)
      ? negotiateEncoding(reqHeaders?.["accept-encoding"])
      : undefined;

  res.writeHead(200, {
    "content-type": contentType,
    "cache-control": cacheControl,
    etag,
    "x-content-type-options": "nosniff",
    ...(encoding !== undefined ? { "content-encoding": encoding, vary: "Accept-Encoding" } : {}),
  });
  if (method === "HEAD") {
    res.end();
    return true;
  }
  await new Promise<void>((done) => {
    const stream = createReadStream(file.path);
    const finish = (): void => done();
    const fail = (): void => {
      res.destroy();
      done();
    };
    stream.on("error", fail);
    if (encoding !== undefined) {
      const compressed = createCompressor(encoding);
      compressed.on("error", fail);
      compressed.on("end", finish);
      stream.pipe(compressed).pipe(res);
    } else {
      stream.on("end", finish);
      stream.pipe(res);
    }
  });
  return true;
}
