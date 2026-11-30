import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { RpcFrame } from "@tide/contracts";
import { Engine } from "../orchestration/engine.ts";
import { openEventStore } from "../orchestration/store.ts";
import { createTempRepo } from "../vcs/testing/tempRepo.ts";
import { MAX_IMAGE_BYTES } from "../workspace/attachments.ts";
import { createMemoryImageBlobs } from "../workspace/imageBlobs.ts";
import { registerAttachmentHandlers } from "./attachments.ts";
import { RpcRouter } from "./router.ts";
import { threadCwdResolver } from "./workspace.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe("attachments.upload", () => {
  it("writes into the thread cwd and refuses unknown threads", async () => {
    const repo = await createTempRepo("tide-att-rpc-");
    const store = await openEventStore(":memory:");
    cleanups.push(() => repo.cleanup(), () => store.close(), () => rm(repo.dir, { recursive: true, force: true }));
    const engine = new Engine({ store });
    const router = new RpcRouter();
    registerAttachmentHandlers(router, { engine, cwdFor: threadCwdResolver(engine) });
    const p = (await engine.dispatch({ type: "project.create", title: "R", rootPath: repo.dir })).events[0]?.event;
    if (p?.type !== "project.created") throw new Error("project");
    const t = (await engine.dispatch({ type: "thread.create", projectId: p.project.id, provider: "claude" })).events[0]?.event;
    if (t?.type !== "thread.created") throw new Error("thread");
    const frames: RpcFrame[] = [];
    const conn = router.connection("c", (f) => frames.push(f));
    const call = async (id: string, params: unknown): Promise<RpcFrame | undefined> => {
      await conn.handleRequest(id, "attachments.upload", params);
      return frames.find((f) => f.id === id);
    };
    const ok = await call("1", { threadId: t.thread.id, files: [{ name: "a.txt", mediaType: "text/plain", data: Buffer.from("hi").toString("base64") }] });
    expect(ok).toMatchObject({ result: { attachments: [{ name: "a.txt", bytes: 2, mediaType: "text/plain" }] } });
    expect(await call("2", { threadId: "nope", files: [{ name: "a", mediaType: "x/y", data: "" }] })).toMatchObject({ error: { code: "not-found" } });
    expect(await call("3", { threadId: t.thread.id, files: [{ name: "../a", mediaType: "x/y", data: "" }] })).toMatchObject({ error: { code: "invalid-params" } });
  });
});

describe("images.upload", () => {
  it("stores one image in the blob store, validates thread/type/size, and feeds turn.request", async () => {
    const repo = await createTempRepo("tide-img-rpc-");
    const store = await openEventStore(":memory:");
    cleanups.push(() => repo.cleanup(), () => store.close(), () => rm(repo.dir, { recursive: true, force: true }));
    const engine = new Engine({ store });
    const blobs = createMemoryImageBlobs();
    const router = new RpcRouter();
    registerAttachmentHandlers(router, { engine, cwdFor: threadCwdResolver(engine), imageBlobs: blobs });
    const p = (await engine.dispatch({ type: "project.create", title: "R", rootPath: repo.dir })).events[0]?.event;
    if (p?.type !== "project.created") throw new Error("project");
    const t = (await engine.dispatch({ type: "thread.create", projectId: p.project.id, provider: "claude" })).events[0]?.event;
    if (t?.type !== "thread.created") throw new Error("thread");
    const frames: RpcFrame[] = [];
    const conn = router.connection("c", (f) => frames.push(f));
    const call = async (id: string, params: unknown): Promise<RpcFrame | undefined> => {
      await conn.handleRequest(id, "images.upload", params);
      return frames.find((f) => f.id === id);
    };

    const data = Buffer.from("fake-png-bytes").toString("base64");
    const ok = await call("1", { threadId: t.thread.id, image: { mediaType: "image/png", data } });
    expect(ok).toMatchObject({ result: { image: { mediaType: "image/png", blob: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: 14 } } });
    const uploaded = (ok as { result: { image: { mediaType: string; blob: string; bytes: number } } }).result.image;
    expect(blobs.load([uploaded])).toEqual([{ mediaType: "image/png", data }]);

    const dispatched = await engine.dispatch({ type: "turn.request", threadId: t.thread.id, text: "see", images: [uploaded] });
    const requested = dispatched.events.find((r) => r.event.type === "turn.requested")?.event;
    if (requested?.type !== "turn.requested") throw new Error("turn.requested");
    expect(requested.images).toEqual([uploaded]);
    expect(requested.userMessage.attachments).toEqual([
      { mediaType: "image/png", bytes: 14, name: "image-1.png", path: `.tide/attachments/${requested.userMessage.id}/image-1.png`, inline: true },
    ]);

    expect(await call("2", { threadId: "nope", image: { mediaType: "image/png", data } })).toMatchObject({ error: { code: "not-found" } });
    expect(await call("3", { threadId: t.thread.id, image: { mediaType: "application/pdf", data } })).toMatchObject({ error: { code: "invalid-params" } });
    expect(await call("4", { threadId: t.thread.id, image: { mediaType: "image/png", data: "" } })).toMatchObject({ error: { code: "invalid-params" } });
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64");
    expect(await call("5", { threadId: t.thread.id, image: { mediaType: "image/png", data: huge } })).toMatchObject({ error: { code: "invalid-params" } });
  });
});
