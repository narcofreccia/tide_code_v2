import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { DriverEnv, NormalizedEvent, OpenSessionOptions } from "@tide/contracts";
import { FakeOpencodeApi } from "../test/fake-api.ts";
import { HttpOpencodeApi } from "./client.ts";
import { EventHub } from "./hub.ts";
import { OpencodeSession, type SessionDeps } from "./session.ts";

// Repro of pingdotgg/t3code#49602: an OpenCode 2 native command may finish without an execution.
const UNCONFIRMED = "Tide couldn't confirm how the OpenCode command ended.";

function harness(deps: Partial<SessionDeps> = {}): { session: OpencodeSession; api: FakeOpencodeApi } {
  const env: DriverEnv = { dataDir: tmpdir(), log: () => undefined };
  const api = new FakeOpencodeApi();
  const hub = new EventHub(async () => api, () => undefined);
  const options: OpenSessionOptions = { threadId: "t1", cwd: "/repo", mode: "approval-required", interaction: "default", mcpServers: [] };
  const slash = async () => ({ commands: [{ name: "noop" }], skills: [] });
  const session = new OpencodeSession(env, options, { api, hub, agents: { build: "build" }, slash, ...deps }, api.sessionId);
  api.commandStartsExecution = false;
  // history left by an earlier turn
  api.messageLog.push({ id: "msg_idle_before", type: "idle" });
  return { session, api };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function run(session: OpencodeSession, text = "/noop"): { events: NormalizedEvent[]; done: Promise<void>; settled: () => NormalizedEvent[] } {
  const events: NormalizedEvent[] = [];
  const stream = session.send({ text });
  const done = (async () => {
    for await (const event of stream) events.push(event);
  })();
  return { events, done, settled: () => events.filter((event) => event.type === "settled") };
}

const failed = [{ type: "settled", status: "error", error: UNCONFIRMED }];
const completed = [{ type: "settled", status: "completed" }];

describe("native command with no execution", () => {
  it("completes when OpenCode is idle and history is unchanged", async () => {
    const { session } = harness();
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual(completed);
  });

  it.each(["activeError", "messagesError"] as const)("fails the turn when a check fails (%s) and accepts the next one", async (key) => {
    const { session, api } = harness();
    api[key] = new Error("HTTP 503");
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual(failed);

    api[key] = undefined;
    const next = run(session);
    await settle();
    expect(next.settled()).toEqual(completed);
  });

  it("fails the turn when the status check never answers", async () => {
    const { session, api } = harness({ checkTimeoutMs: 1 });
    api.onActiveCheck = () => new Promise<void>(() => undefined);
    const turn = run(session);
    await turn.done;
    expect(turn.settled()).toEqual(failed);
  });

  it("settles as interrupted when stopped during a failing check", async () => {
    const { session, api } = harness();
    api.activeError = new Error("HTTP 503");
    api.onActiveCheck = () => session.interrupt();
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual([{ type: "settled", status: "interrupted" }]);
  });

  it("drops nothing when rolled back", async () => {
    const { session, api } = harness();
    const real = run(session, "hello");
    await settle();
    api.succeeded();
    await real.done;
    await run(session).done;
    await session.rollback(1);
    expect(api.reverts).toEqual([]);
  });
});

describe("executions racing the check", () => {
  it.each([undefined, new Error("HTTP 503")])("leaves an execution that started during the check to end the turn (%s)", async (error) => {
    const { session, api } = harness();
    api.activeError = error;
    api.onActiveCheck = async () => {
      api.emit("session.execution.started", {});
      await settle();
    };
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual([]);
    api.succeeded();
    await turn.done;
    expect(turn.settled()).toEqual(completed);
  });

  it("waits for events when the session is active", async () => {
    const { session, api } = harness();
    api.commandStartsExecution = true;
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual([]);
    api.succeeded();
    await turn.done;
  });

  it("waits for trailing events when history shows a finished execution", async () => {
    const { session, api } = harness();
    api.onActiveCheck = () => void api.messageLog.push({ id: "msg_idle_new", type: "idle" });
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual([]);
    api.emit("session.execution.failed", { error: { type: "provider", message: "boom" } });
    await turn.done;
    expect(turn.settled()).toEqual([{ type: "settled", status: "error", error: "provider: boom" }]);
  });

  it.each([undefined, new Error("HTTP 503")])("keeps the turn for a steer sent during the check (%s)", async (error) => {
    const { session, api } = harness();
    api.activeError = error;
    api.onActiveCheck = () => session.steer({ text: "also this" });
    const turn = run(session);
    await settle();
    expect(turn.settled()).toEqual([]);
    api.succeeded();
    await turn.done;
  });
});

describe("after an unconfirmed command", () => {
  async function unconfirmed(): Promise<{ session: OpencodeSession; api: FakeOpencodeApi }> {
    const h = harness();
    h.api.activeError = new Error("HTTP 503");
    await run(h.session).done;
    h.api.activeError = undefined;
    return h;
  }

  it("ignores the command's late terminal event during the next turn", async () => {
    const { session, api } = await unconfirmed();
    const next = run(session, "hello");
    await settle();
    api.emit("session.execution.failed", { error: { type: "provider", message: "stale" } });
    await settle();
    expect(next.settled()).toEqual([]);
    api.emit("session.execution.started", {});
    api.succeeded();
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("lets the next prompt join an execution that is still running", async () => {
    const { session, api } = await unconfirmed();
    api.active.add(api.sessionId);
    const next = run(session, "hello");
    await settle();
    api.succeeded();
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("sends nothing while OpenCode's state still cannot be read", async () => {
    const { session, api } = await unconfirmed();
    api.activeError = new Error("HTTP 503");
    const next = run(session, "hello");
    await next.done;
    expect(next.settled()).toMatchObject([{ status: "error" }]);
    expect(api.prompts).toEqual([]);
  });
});

describe("GET /api/session/active", () => {
  it("returns the running session ids", async () => {
    const paths: string[] = [];
    const fetchImpl = (async (input: string) => {
      paths.push(new URL(input).pathname);
      return new Response(JSON.stringify({ data: { ses_1: { type: "running" } } }));
    }) as unknown as typeof fetch;
    expect(await new HttpOpencodeApi({ url: "http://oc" }, fetchImpl).activeSessions()).toEqual(["ses_1"]);
    expect(paths).toEqual(["/api/session/active"]);
  });
});
