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

  /** the old command's execution: start, a failed step, and a failed end */
  const stalePair = (api: FakeOpencodeApi): void => {
    api.emit("session.execution.started", {});
    api.emit("session.step.failed", { error: { type: "provider", message: "stale step" } });
    api.emit("session.execution.failed", { error: { type: "provider", message: "stale" } });
  };
  /** what core publishes for the first prompt of the next turn (`msg_u1`) */
  const own = (api: FakeOpencodeApi): void => {
    api.inbox("enqueued", "msg_u1");
    api.emit("session.execution.started", {});
    api.inbox("delivered", "msg_u1");
  };

  it("ignores a stale start/end pair that arrives before the input is admitted", async () => {
    const { session, api } = await unconfirmed();
    api.onPrompt = async () => {
      stalePair(api);
      await settle();
    };
    const next = run(session, "hello");
    await settle();
    expect(next.settled()).toEqual([]);
    own(api);
    api.succeeded();
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("ignores a stale pair that trails the admission response", async () => {
    const { session, api } = await unconfirmed();
    const next = run(session, "hello");
    await settle();
    stalePair(api);
    await settle();
    expect(next.settled()).toEqual([]);
    own(api);
    api.emit("session.execution.failed", { error: { type: "provider", message: "ours" } });
    await next.done;
    expect(next.settled()).toEqual([{ type: "settled", status: "error", error: "provider: ours" }]);
  });

  it("keeps its own end when it all arrives before the admission response", async () => {
    const { session, api } = await unconfirmed();
    api.onPrompt = async () => {
      stalePair(api);
      own(api);
      api.succeeded();
      await settle();
    };
    const next = run(session, "hello");
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("ends with the execution its input was delivered into", async () => {
    const { session, api } = await unconfirmed();
    api.emit("session.execution.started", {});
    const next = run(session, "hello");
    await settle();
    api.inbox("enqueued", "msg_u1");
    api.inbox("delivered", "msg_u1");
    api.succeeded();
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("is not ended by the old execution while its input is only queued", async () => {
    const { session, api } = await unconfirmed();
    const next = run(session, "hello");
    await settle();
    api.inbox("enqueued", "msg_u1");
    api.emit("session.execution.failed", { error: { type: "provider", message: "stale" } });
    await settle();
    expect(next.settled()).toEqual([]);
    // an execution that starts with the input enqueued is ours, even if it fails before delivery
    api.emit("session.execution.started", {});
    api.emit("session.execution.failed", { error: { type: "provider", message: "ours" } });
    await next.done;
    expect(next.settled()).toEqual([{ type: "settled", status: "error", error: "provider: ours" }]);
  });

  it("can be stopped before anything of its own runs", async () => {
    const { session } = await unconfirmed();
    const next = run(session, "hello");
    await settle();
    await session.interrupt();
    await next.done;
    expect(next.settled()).toEqual([{ type: "settled", status: "interrupted" }]);
  });

  it("does not let a stale pair end a following command", async () => {
    const { session, api } = await unconfirmed();
    api.onActiveCheck = async () => {
      stalePair(api);
      api.messageLog.push({ id: "msg_idle_stale", type: "idle" });
      await settle();
    };
    const next = run(session);
    await next.done;
    // history moved but nothing of this command's was enqueued: unconfirmed, not the stale error
    expect(next.settled()).toEqual(failed);
  });

  it("follows a command's own input to its end", async () => {
    const { session, api } = await unconfirmed();
    api.onActiveCheck = async () => {
      stalePair(api);
      api.inbox("enqueued", "msg_cmd");
      await settle();
    };
    const next = run(session);
    await settle();
    expect(next.settled()).toEqual([]);
    api.emit("session.execution.started", {});
    api.succeeded();
    await next.done;
    expect(next.settled()).toEqual(completed);
  });

  it("does not let a late prompt rejection reach the following turn", async () => {
    const { session, api } = harness();
    let reject: (error: Error) => void = () => undefined;
    api.onPrompt = () => new Promise<void>((_, fail) => (reject = fail));
    const first = session.send({ text: "one" })[Symbol.asyncIterator]();
    await first.next();
    await settle();
    await first.return?.(undefined);
    api.onPrompt = undefined;
    const next = run(session, "two");
    await settle();
    reject(new Error("late"));
    await settle();
    expect(next.settled()).toEqual([]);
    api.succeeded();
    await next.done;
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
