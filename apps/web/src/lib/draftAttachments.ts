import type { Thread } from "@tide/contracts";
import { getDraft, setDraft, useDrafts, type SerializedImage } from "../state/drafts.ts";
import { threadProviderStatus, useProvidersStore } from "../state/providers.ts";
import { showToast } from "../state/toast.ts";
import { admitFiles, forgetFiles, rememberFile, splitFiles } from "./attachments.ts";
import { errorText } from "./dispatchOrToast.ts";
import { convertHeic } from "./heic.ts";
import { MAX_IMAGES, MAX_IMAGE_BYTES, formatBytes, isHeic, readImageFile } from "./images.ts";
import { fitImage } from "./imageShrink.ts";

export interface PreparedImage {
  source: File;
  mediaType: string;
  data: string;
  bytes: number;
}

/** Converts HEIC, shrinks oversized images to fit the inline cap, and encodes to base64. */
export async function prepareImageFile(file: File): Promise<PreparedImage | undefined> {
  try {
    // iPhone photos become JPEG; over the cap, re-encode smaller (a Retina screenshot is often 6–10 MB)
    const usable = isHeic(file) ? await convertHeic(file) : file;
    const fitted = await fitImage(usable, MAX_IMAGE_BYTES);
    if (fitted === undefined) {
      showToast(`${file.name || "Image"} is larger than ${formatBytes(MAX_IMAGE_BYTES)} and could not be shrunk`);
      return undefined;
    }
    const source = fitted === usable ? usable : new File([fitted], usable.name, { type: fitted.type });
    const read = await readImageFile(source);
    return { source, mediaType: read.mediaType, data: read.data, bytes: read.bytes };
  } catch (error: unknown) {
    showToast(errorText(error));
    return undefined;
  }
}

/** Admits non-image files into a thread's draft, keeping bytes in memory and toasting on caps. */
export function addNonImageFilesToDraft(threadId: string, incoming: readonly File[]): void {
  if (incoming.length === 0) return;
  const current = useDrafts.getState().drafts[threadId]?.files ?? [];
  const remembered = incoming.map(rememberFile);
  const admitted = admitFiles(current, remembered);
  const kept = new Set(admitted.files.map((f) => f.id));
  forgetFiles(remembered.filter((f) => !kept.has(f.id)).map((f) => f.id));
  if (admitted.refused !== undefined) showToast(admitted.refused);
  setDraft(threadId, { files: admitted.files });
}

function nextImageId(existing: readonly SerializedImage[]): string {
  const taken = new Set(existing.map((image) => image.id));
  let n = existing.length + 1;
  while (taken.has(`img-${n}`)) n += 1;
  return `img-${n}`;
}

/**
 * Attaches dropped images/files straight to a thread's composer draft.
 * `useComposerDraft` and `useFileAttachments` mirror the draft into the mounted composer.
 */
export async function attachFilesToThreadDraft(thread: Thread, picked: readonly File[]): Promise<void> {
  if (picked.length === 0) return;
  if (thread.archivedAt !== undefined) {
    showToast("Archived thread is read-only");
    return;
  }
  const status = threadProviderStatus(useProvidersStore.getState().providers, thread);
  const acceptsImages = status === undefined || status.caps.images;
  const split = splitFiles(picked, acceptsImages);
  if (split.files.length > 0) addNonImageFilesToDraft(thread.id, split.files);
  for (const file of split.images) {
    const existing = getDraft(thread.id)?.images ?? [];
    if (existing.length >= MAX_IMAGES) {
      showToast(`At most ${MAX_IMAGES} images per message`);
      break;
    }
    const prepared = await prepareImageFile(file);
    if (!prepared) continue;
    const latest = getDraft(thread.id)?.images ?? [];
    if (latest.length >= MAX_IMAGES) {
      showToast(`At most ${MAX_IMAGES} images per message`);
      break;
    }
    const next: SerializedImage = {
      id: nextImageId(latest),
      mediaType: prepared.mediaType,
      data: prepared.data,
      bytes: prepared.bytes,
    };
    setDraft(thread.id, { images: [...latest, next] });
  }
}
