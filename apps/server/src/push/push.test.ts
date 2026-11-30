import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyReadModel, type DomainEvent, type RpcFrame } from "@tide/contracts";
import { expect, it, vi } from "vitest";
import type { EventListener } from "../orchestration/engine.ts";
import { registerPushHandlers } from "../rpc/push.ts";
import { RpcRouter } from "../rpc/router.ts";
import { encryptWebPush } from "./encrypt.ts";
import { PushReactor } from "./reactor.ts";
import { PushService } from "./service.ts";
import { buildVapidAuthHeader, loadVapidKeys } from "./vapid.ts";

function receiver() {
  const key = createECDH("prime256v1");
  key.setPrivateKey(Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url"));
  const auth = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
  const keys = { p256dh: key.getPublicKey().toString("base64url"), auth: auth.toString("base64url") };
  return { key, auth, keys };
}

function decrypt(body: Buffer, ua: ReturnType<typeof receiver>): string {
  const salt = body.subarray(0, 16);
  expect(body.readUInt32BE(16)).toBe(4096);
  expect(body[20]).toBe(65);
  const senderKey = body.subarray(21, 86);
  const hmac = (key: Buffer, ...values: (Buffer | string)[]) => {
    const hash = createHmac("sha256", key);
    for (const value of values) hash.update(value);
    return hash.digest();
  };
  const counter = Buffer.from([1]);
  const authPrk = hmac(ua.auth, ua.key.computeSecret(senderKey));
  const ikm = hmac(authPrk, "WebPush: info\0", ua.key.getPublicKey(), senderKey, counter);
  const prk = hmac(salt, ikm);
  const key = hmac(prk, "Content-Encoding: aes128gcm\0", counter).subarray(0, 16);
  const nonce = hmac(prk, "Content-Encoding: nonce\0", counter).subarray(0, 12);
  const cipher = createDecipheriv("aes-128-gcm", key, nonce);
  cipher.setAuthTag(body.subarray(-16));
  const plaintext = Buffer.concat([cipher.update(body.subarray(86, -16)), cipher.final()]);
  expect(plaintext.at(-1)).toBe(2);
  return plaintext.subarray(0, -1).toString();
}

it("signs VAPID claims using the uncompressed P-256 public key and ES256", () => {
  const keys = loadVapidKeys(":memory:");
  const auth = buildVapidAuthHeader("https://push.example:8443/path?id=1", "mailto:test@example.com", keys, 100);
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(auth);
  expect(match).not.toBeNull();
  const [, header, claims, signature, publicKey] = match! as unknown as [string, string, string, string, string];
  const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());
  expect(decode(header)).toEqual({ typ: "JWT", alg: "ES256" });
  expect(decode(claims)).toEqual({ aud: "https://push.example:8443", exp: 43_300, sub: "mailto:test@example.com" });
  expect(publicKey).toBe(keys.publicKey);
  const point = Buffer.from(publicKey, "base64url");
  expect(point).toHaveLength(65);
  expect(point[0]).toBe(4);
  const jwk = { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") };
  expect(verify("sha256", Buffer.from(`${header}.${claims}`), {
    key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363",
  }, Buffer.from(signature, "base64url"))).toBe(true);
});

it("round-trips exact JSON and rejects invalid subscription keys and oversized records", () => {
  const ua = receiver();
  const json = JSON.stringify({ title: "Tide", body: "Pronto 🌊", kind: "approval" });
  expect(decrypt(encryptWebPush(Buffer.from(json), ua.keys), ua)).toBe(json);
  expect(() => encryptWebPush(Buffer.alloc(3994), ua.keys)).toThrow("too large");
  expect(() => encryptWebPush(Buffer.from(json), { ...ua.keys, auth: "invalid" })).toThrow();
  const point = Buffer.alloc(65);
  point[0] = 4;
  expect(() => encryptWebPush(Buffer.from(json), { ...ua.keys, p256dh: point.toString("base64url") })).toThrow();
});

it("persists private files and prunes only subscriptions with 404 or 410 responses", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tide-push-"));
  try {
    const ua = receiver();
    const payload = { title: "Tide", body: "Notification" };
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "60", Urgency: "high",
        Authorization: expect.stringMatching(/^vapid t=/),
      });
      expect(decrypt(Buffer.from(init?.body as Uint8Array), ua)).toBe(JSON.stringify(payload));
      return new Response(null, { status: Number(new URL(String(input)).pathname.slice(1)) });
    });
    const service = new PushService({ dataDir, fetch: fetcher });
    for (const status of [201, 404, 410, 503]) service.subscribe({ endpoint: `https://push.example/${status}`, keys: ua.keys });
    expect(new PushService({ dataDir }).count()).toBe(4);
    expect(await service.sendToAll(payload)).toEqual({ sent: 1, failed: 3 });
    const loaded = new PushService({ dataDir });
    expect(loaded.publicKey()).toBe(service.publicKey());
    expect(loaded.count()).toBe(2);
    for (const file of ["vapid.json", "push-subscriptions.json"]) expect(statSync(join(dataDir, file)).mode & 0o777).toBe(0o600);
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps a replacement subscription when an old delivery returns Gone", async () => {
  let resolveResponse!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => { resolveResponse = resolve; });
  const service = new PushService({ dataDir: ":memory:", fetch: () => answer });
  const { keys } = receiver();
  const sub = { endpoint: "http://localhost/old", keys };
  service.subscribe(sub);
  const delivery = service.sendTest();
  service.subscribe(sub, { label: "replacement" });
  resolveResponse(new Response(null, { status: 410 }));
  expect(await delivery).toEqual({ sent: 0, failed: 1 });
  expect(service.count()).toBe(1);
});

it("delivers approval, question, plan, error and limit notices and stops cleanly", async () => {
  const model = emptyReadModel();
  model.threads["thread"] = {
    id: "thread", projectId: "project", title: "Work on the issue", provider: "claude",
    mode: "approval-required", interaction: "default", status: "idle", createdAt: 0, updatedAt: 0,
  };
  let listener: EventListener | undefined;
  let seq = 0;
  const emit = (event: DomainEvent) => listener?.({ event, seq: ++seq, ts: 0 });
  const engine = {
    getModel: () => model,
    subscribe: (callback: EventListener) => {
      listener = callback;
      return () => { listener = undefined; };
    },
  };
  const sendToAll = vi.fn<PushService["sendToAll"]>().mockResolvedValue({ sent: 1, failed: 0 });
  let resolveFailure!: () => void;
  const failed = new Promise<void>((resolve) => { resolveFailure = resolve; });
  sendToAll.mockRejectedValueOnce(new Error("failed delivery"));
  const log = vi.fn(() => resolveFailure());
  const base = { threadId: "thread", turnId: "turn", createdAt: 0, updatedAt: 0, requestId: "request" };
  const approval = { ...base, id: "approval", kind: "approval" as const, status: "pending" as const, toolName: "tool", input: {} };
  const question = { ...base, id: "question", kind: "user-input" as const, status: "pending" as const, questions: [] };
  model.activities["existing"] = { ...approval, id: "existing" };
  const reactor = new PushReactor({ engine, push: { sendToAll }, log });
  emit({ type: "activity.upserted", activity: model.activities["existing"]! });
  for (const activity of [approval, question]) {
    emit({ type: "activity.upserted", activity });
    emit({ type: "activity.upserted", activity: { ...activity, updatedAt: 1 } });
    emit({ type: "activity.upserted", activity: { ...activity, status: "resolved" } });
  }
  emit({ type: "plan.proposed", plan: { ...base, id: "plan", markdown: "# Plan", status: "proposed" } });
  emit({ type: "turn.settled", threadId: "thread", turnId: "turn", settledAt: 0, status: "completed" });
  emit({ type: "turn.settled", threadId: "thread", turnId: "turn", settledAt: 0, status: "error" });
  const limit = { type: "thread.limited", threadId: "thread", limited: { at: 0, resume: "manual" } } as const;
  emit(limit);
  await failed;
  expect(log).toHaveBeenCalledOnce();
  expect(sendToAll.mock.calls.map(([payload]) => payload)).toEqual(
    ["approval", "user-input", "plan", "error", "limited"].map((kind) => expect.objectContaining({
      kind, title: expect.any(String), body: "Work on the issue", threadId: "thread", projectId: "project", url: "/#/thread/thread",
    })),
  );
  reactor.close();
  emit(limit);
  expect(sendToAll).toHaveBeenCalledTimes(5);
  expect(sendToAll.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("serves the Web Push RPCs and enforces HTTPS and capacity", async () => {
  const ua = receiver();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 201 }));
  const service = new PushService({ dataDir: ":memory:", fetch: fetcher });
  const router = new RpcRouter();
  registerPushHandlers(router, service);
  const frames: RpcFrame[] = [];
  const connection = router.connection("client", (frame) => frames.push(frame));
  const call = async (method: string, params: unknown = {}) => {
    await connection.handleRequest("request", method, params);
    return frames.pop();
  };
  expect(await call("push.vapidKey")).toMatchObject({ result: { enabled: true, publicKey: service.publicKey(), subscriptions: 0 } });
  const sub = { endpoint: "https://push.example/a", keys: ua.keys };
  expect(await call("push.subscribe", { subscription: { ...sub, endpoint: "file:///tmp/test" } })).toMatchObject({ error: { code: "invalid-params" } });
  expect(() => new PushService({ dataDir: ":memory:" }).subscribe({ ...sub, endpoint: "http://localhost/a" })).toThrow("HTTPS");
  expect(await call("push.subscribe", { subscription: sub, label: "Device" })).toMatchObject({ result: { ok: true, count: 1 } });
  service.subscribe({ ...sub, endpoint: "https://push.example/b" });
  expect(await call("push.test", { endpoint: sub.endpoint })).toMatchObject({ result: { sent: 1, failed: 0 } });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]?.[0]).toBe(sub.endpoint);
  expect(await call("push.unsubscribe", { endpoint: sub.endpoint })).toMatchObject({ result: { ok: true, count: 1 } });
  for (let i = 0; i < 63; i++) service.subscribe({ ...sub, endpoint: `https://push.example/${i}` });
  expect(await call("push.subscribe", { subscription: sub })).toMatchObject({ error: { code: "conflict" } });
  expect(await call("push.vapidKey")).toMatchObject({ result: { subscriptions: 64 } });
});
