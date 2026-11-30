import type { AttachmentRef, ImageBlob } from "@tide/contracts";
import { call } from "../state/model.ts";
import type { DraftFile } from "../state/drafts.ts";
import { isInlineImage, type PendingImage } from "./images.ts";

/**
 * Non-image files the composer attaches. They are written into the thread's cwd by
 * `attachments.upload` on send, then referenced by path in the turn, so the harness
 * reads the real bytes with its own tools. The server caps the same numbers.
 */
export const MAX_FILES = 10;
export const MAX_FILES_BYTES = 20 * 1024 * 1024;
/** Raw byte budget per `attachments.upload` WS frame (~10.7 MB base64, safely under the 16 MB Bun/relay cap). */
export const UPLOAD_BATCH_BYTES = 8 * 1024 * 1024;
/** Total base64 budget for inline images in a single `turn.request`/`turn.steer` frame (~6 MB raw); above this, images upload one-by-one as blobs. */
export const INLINE_IMAGES_BASE64_CAP = 8 * 1024 * 1024;

export type { DraftFile };

/** A paste at least this big becomes a "Pasted text" file chip instead of landing in the textarea. */
export const PASTE_LINES = 12;
export const PASTE_CHARS = 1500;

export const countLines = (text: string): number => (text === "" ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length);

export const isBigPaste = (text: string): boolean => text.length >= PASTE_CHARS || countLines(text) >= PASTE_LINES;

const pastedLines = new WeakMap<File, number>();
const linesById = new Map<string, number>();

export function pastedTextFile(text: string, n: number): File {
  const file = new File([text], `pasted-${n}.txt`, { type: "text/plain" });
  pastedLines.set(file, countLines(text));
  return file;
}

export const isPastedName = (name: string, mediaType: string): boolean => name.startsWith("pasted-") && mediaType === "text/plain";

/** Lines of a pending pasted-text file, when this tab still knows them. */
export const pendingLines = (id: string): number | undefined => linesById.get(id);

/** Chip label for a pasted-text attachment, pending or sent. */
export const pastedLabel = (lines: number | undefined): string => (lines === undefined ? "Pasted text" : `Pasted text · ${lines} ${lines === 1 ? "line" : "lines"}`);

/**
 * The bytes of pending files, for this tab's lifetime only. A draft restored after a
 * reload keeps the chips but not the contents; the composer asks for a re-attach.
 */
const blobs = new Map<string, File>();
let seq = 1;

export function rememberFile(file: File): DraftFile {
  const id = `file-${Date.now().toString(36)}-${seq++}`;
  blobs.set(id, file);
  const lines = pastedLines.get(file);
  if (lines !== undefined) linesById.set(id, lines);
  return { id, name: file.name || "file", mediaType: file.type || "application/octet-stream", bytes: file.size };
}

export function fileBytesAvailable(id: string): boolean {
  return blobs.has(id);
}

export function forgetFiles(ids: readonly string[]): void {
  for (const id of ids) {
    blobs.delete(id);
    linesById.delete(id);
  }
}

/** Splits a paste/drop/picker selection into inline images and on-disk files. */
export function splitFiles(files: readonly File[], imagesInline: boolean): { images: File[]; files: File[] } {
  const images: File[] = [];
  const rest: File[] = [];
  for (const file of files) {
    if (imagesInline && isInlineImage(file)) images.push(file);
    else rest.push(file);
  }
  return { images, files: rest };
}

/** Every file a paste or drop carries, images included, in order. */
export function filesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  const files = Array.from(transfer.files ?? []);
  if (files.length > 0) return files;
  const out: File[] = [];
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) out.push(file);
  }
  return out;
}

export function transferHasFiles(transfer: DataTransfer | null): boolean {
  return (transfer?.types ?? []).includes("Files") || filesOf(transfer).length > 0;
}

/** Adds what fits under the caps; returns the accepted list and a reason for what was left out. */
export function admitFiles(
  current: readonly DraftFile[],
  incoming: readonly DraftFile[],
): { files: DraftFile[]; refused?: string } {
  const out = [...current];
  let total = out.reduce((sum, f) => sum + f.bytes, 0);
  let refused: string | undefined;
  for (const file of incoming) {
    if (out.length >= MAX_FILES) {
      refused = `At most ${MAX_FILES} files per message`;
      break;
    }
    if (total + file.bytes > MAX_FILES_BYTES) {
      refused = `Attachments are limited to 20 MB per message; ${file.name} does not fit`;
      continue;
    }
    out.push(file);
    total += file.bytes;
  }
  return refused === undefined ? { files: out } : { files: out, refused };
}

function readBase64(file: Blob, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${name}`));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma < 0 ? "" : result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Splits pending files into batches under `UPLOAD_BATCH_BYTES` so no single WS frame hits the 16 MB cap. */
export function batchFiles(files: readonly DraftFile[], maxBytes = UPLOAD_BATCH_BYTES): DraftFile[][] {
  const batches: DraftFile[][] = [];
  let current: DraftFile[] = [];
  let sum = 0;
  for (const file of files) {
    if (current.length > 0 && sum + file.bytes > maxBytes) {
      batches.push(current);
      current = [];
      sum = 0;
    }
    current.push(file);
    sum += file.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Writes the pending files into the thread cwd; throws (with a readable message) on any failure. */
export async function uploadFiles(threadId: string, files: readonly DraftFile[]): Promise<AttachmentRef[]> {
  if (files.length === 0) return [];
  const missing = files.filter((f) => !blobs.has(f.id));
  if (missing.length > 0) {
    throw new Error(`re-attach ${missing.map((f) => f.name).join(", ")}: file contents are not kept across reloads`);
  }
  const refs: AttachmentRef[] = [];
  for (const batch of batchFiles(files)) {
    const payload = await Promise.all(
      batch.map(async (f) => ({ name: f.name, mediaType: f.mediaType, data: await readBase64(blobs.get(f.id) as File, f.name) })),
    );
    const { attachments } = await call("attachments.upload", { threadId, files: payload });
    refs.push(...attachments);
  }
  return refs;
}

/** True when sending `images` inline in one `turn.request`/`turn.steer` frame would risk the 16 MB WS frame cap. */
export function shouldUploadImages(images: readonly Pick<PendingImage, "data">[]): boolean {
  let total = 0;
  for (const image of images) {
    total += image.data.length;
    if (total > INLINE_IMAGES_BASE64_CAP) return true;
  }
  return false;
}

/** Uploads pasted images one by one into the server's blob store, keeping every WS frame under ~7 MB. */
export async function uploadImages(threadId: string, images: readonly Pick<PendingImage, "mediaType" | "data">[]): Promise<ImageBlob[]> {
  const uploaded: ImageBlob[] = [];
  for (const image of images) {
    const { image: blob } = await call("images.upload", { threadId, image: { mediaType: image.mediaType, data: image.data } });
    uploaded.push(blob);
  }
  return uploaded;
}

/** Intercepts a big text paste: returns the file to attach, or undefined to let the textarea take it. */
export function bigPasteFile(text: string, existing: readonly DraftFile[]): File | undefined {
  if (!isBigPaste(text)) return undefined;
  const taken = existing.filter((f) => isPastedName(f.name, f.mediaType)).length;
  return pastedTextFile(text, taken + 1);
}
