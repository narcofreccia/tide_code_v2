import { createBrotliCompress, createGzip, constants as zlibConstants, type BrotliOptions } from "node:zlib";
import * as zlib from "node:zlib";
import type { Transform } from "node:stream";

export type HttpEncoding = "zstd" | "br" | "gzip";

/** Minimum payload size worth compressing (below this, framing overhead outweighs savings). */
export const COMPRESS_MIN_BYTES = 1024;

const COMPRESSIBLE_MIME = /^(?:text\/|application\/(?:json|javascript|manifest\+json|wasm|xml)|image\/svg\+xml)/i;

/** Whether a Content-Type benefits from HTTP compression (skips pre-compressed PNG/JPEG/WOFF2/etc.). */
export function isCompressibleMime(contentType: string): boolean {
  return COMPRESSIBLE_MIME.test(contentType);
}

type ZstdFactory = () => Transform;

function zstdFactory(): ZstdFactory | undefined {
  const fn = (zlib as unknown as { createZstdCompress?: ZstdFactory }).createZstdCompress;
  return typeof fn === "function" ? fn : undefined;
}

/**
 * Picks the best mutually supported encoding from `Accept-Encoding` (`zstd` > `br` > `gzip`),
 * honouring explicit `q=0` rejections. Returns undefined when no supported encoding is accepted.
 */
export function negotiateEncoding(acceptEncoding: string | string[] | undefined): HttpEncoding | undefined {
  if (acceptEncoding === undefined) return undefined;
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  const weights = new Map<string, number>();
  for (const part of raw.split(",")) {
    const [tokenRaw, ...params] = part.trim().toLowerCase().split(";");
    const token = tokenRaw?.trim();
    if (!token) continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number.parseFloat(m[1]!);
    }
    if (Number.isFinite(q)) weights.set(token, q);
  }
  const allows = (enc: HttpEncoding): boolean => {
    const exact = weights.get(enc);
    if (exact !== undefined) return exact > 0;
    const star = weights.get("*");
    return star !== undefined && star > 0;
  };
  if (zstdFactory() !== undefined && allows("zstd")) return "zstd";
  if (allows("br")) return "br";
  if (allows("gzip")) return "gzip";
  return undefined;
}

const BROTLI_FAST: BrotliOptions = {
  params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
};

/** Creates a streaming compressor for the negotiated encoding. */
export function createCompressor(encoding: HttpEncoding): Transform {
  if (encoding === "zstd") {
    const factory = zstdFactory();
    if (factory !== undefined) return factory();
  }
  if (encoding === "br") return createBrotliCompress(BROTLI_FAST);
  return createGzip({ level: 4 });
}

/** Matches an `If-None-Match` header against a response `ETag` using RFC 9110 weak comparison. */
export function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  const stripWeak = (tag: string): string => tag.trim().replace(/^W\//, "");
  const target = stripWeak(etag);
  for (const candidate of raw.split(",")) {
    const trimmed = candidate.trim();
    if (trimmed === "*" || stripWeak(trimmed) === target) return true;
  }
  return false;
}
