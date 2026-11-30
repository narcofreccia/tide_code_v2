import type { Engine } from "../orchestration/engine.ts";
import { MAX_IMAGE_BYTES, saveAttachments } from "../workspace/attachments.ts";
import type { ImageBlobs } from "../workspace/imageBlobs.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export interface AttachmentDeps {
  engine: Engine;
  /** thread -> cwd (worktree path, else project root) */
  cwdFor: (threadId: string) => string;
  /** content-addressed store for `images.upload` */
  imageBlobs?: Pick<ImageBlobs, "put">;
}

const decodedSize = (b64: string): number => {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
};

/** `attachments.upload` + `images.upload`: files land in `<thread cwd>/.tide/attachments/<id>/`, images in the blob store. */
export function registerAttachmentHandlers(router: RpcRouter, deps: AttachmentDeps): void {
  router.register("attachments.upload", async (input) => {
    if (!deps.engine.getModel().threads[input.threadId]) throw new RpcException("not-found", `unknown thread ${input.threadId}`);
    return { attachments: await saveAttachments(deps.cwdFor(input.threadId), input.files) };
  });

  router.register("images.upload", async (input) => {
    if (!deps.engine.getModel().threads[input.threadId]) throw new RpcException("not-found", `unknown thread ${input.threadId}`);
    if (deps.imageBlobs === undefined) throw new RpcException("internal", "image blob store not configured");
    if (!input.image.mediaType.trim().toLowerCase().startsWith("image/")) {
      throw new RpcException("invalid-params", `unsupported image mediaType ${JSON.stringify(input.image.mediaType)}`);
    }
    const bytes = decodedSize(input.image.data);
    if (bytes === 0) throw new RpcException("invalid-params", "image data is empty");
    if (bytes > MAX_IMAGE_BYTES) throw new RpcException("invalid-params", `image exceeds ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    return { image: deps.imageBlobs.put(input.image) };
  });
}
