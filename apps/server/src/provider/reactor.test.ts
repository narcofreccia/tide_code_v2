import { afterEach, describe, expect, it } from "vitest";
import type { DomainEvent, EventOf, ReadModel } from "@tide/contracts";
import { openDatabase } from "../db/sqlite.ts";
import { Engine } from "../orchestration/engine.ts";
import { EventStore } from "../orchestration/store.ts";
import { INTERRUPT_TIMEOUT_ERROR, ProviderReactor, type CancelTimer } from "./reactor.ts";
import { DriverRegistry } from "./registry.ts";
import { SessionDirectory } from "./sessions.ts";
import { awaitApproval, awaitInterrupt, createFakeDriver, effect, emit, throwStep, type FakeDriverControl } from "./testing/fakeDriver.ts";

interface Harness {
  engine: Engine;
  reactor: ProviderReactor;
  sessions: SessionDirectory;
  control: FakeDriverControl;
  projectId: string;
  threadId: string;
  close(): void;
}

const opened: Harness[] = [];
afterEach(() => {
  for (const h of opened.splice(0)) h.close();
});

function pick<T extends DomainEvent["type"]>(events: { event: DomainEvent }[], type: T): EventOf<T> {
  const found = events.map((r) => r.event).find((e): e is EventOf<T> => e.type === type);
  if (!found) throw new Error(`expected ${type}`);
  return found;
}

/** Resolves on the first event matching the predicate; register it before dispatching. */
function waitFor(engine: Engine, match: (event: DomainEvent) => boolean): Promise<DomainEvent> {
  return new Promise((resolve) => {
    let off: (() => void) | undefined;
    off = engine.subscribe((record) => {
      if (!match(record.event)) return;
      off?.();
      resolve(record.event);
    });
  });
}

/** Timers the test fires by hand, so the interrupt watchdog is exercised without a sleep. */
class ManualClock {
  now = 0;
  #pending: { fn: () => void; at: number }[] = [];

  schedule = (fn: () => void, ms: number): CancelTimer => {
    const entry = { fn, at: this.now + ms };
    this.#pending.push(entry);
    return () => {
      const i = this.#pending.indexOf(entry);
      if (i >= 0) this.#pending.splice(i, 1);
    };
  };

  get pending(): number {
    return this.#pending.length;
  }

  /** Moves the clock forward and runs everything that came due. */
  advance(ms: number): void {
    this.now += ms;
    const due = this.#pending.filter((e) => e.at <= this.now);
    this.#pending = this.#pending.filter((e) => e.at > this.now);
    for (const e of due) e.fn();
  }
}

interface HarnessOptions {
  schedule?: (fn: () => void, ms: number) => CancelTimer;
  interruptTimeoutMs?: number;
  /** clock of the session directory (idle reaping) */
  now?: () => number;
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const store = new EventStore(await openDatabase(":memory:"));
  const engine = new Engine({ store });
  const { driver, control } = createFakeDriver("claude");
  const registry = new DriverRegistry({ env: { dataDir: ":memory:", log: () => undefined } });
  registry.register(driver);
  const sessions = new SessionDirectory({
    registry,
    autoReap: false,
    log: () => undefined,
    model: () => engine.getModel(),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const reactor = new ProviderReactor({
    engine,
    sessions,
    log: () => undefined,
    ...(options.schedule !== undefined ? { schedule: options.schedule } : {}),
    ...(options.interruptTimeoutMs !== undefined ? { interruptTimeoutMs: options.interruptTimeoutMs } : {}),
  });
  reactor.start();

  const project = pick((await engine.dispatch({ type: "project.create", title: "T", rootPath: "/repo" })).events, "project.created");
  const thread = pick(
    (await engine.dispatch({ type: "thread.create", projectId: project.project.id, provider: "claude" })).events,
    "thread.created",
  );

  const h: Harness = {
    engine,
    reactor,
    sessions,
    control,
    projectId: project.project.id,
    threadId: thread.thread.id,
    close: () => {
      reactor.stop();
      store.close();
    },
  };
  opened.push(h);
  return h;
}

const activitiesOf = (model: ReadModel, threadId: string) =>
  (model.threadTimeline[threadId] ?? []).filter((e) => e.kind === "activity").map((e) => model.activities[e.id]);

describe("ProviderReactor: file attachments", () => {
  it("appends the Attached files footer to the prompt but keeps the stored message text clean", async () => {
    const h = await harness();
    h.control.script(emit({ type: "settled", status: "completed" }));
    const res = await h.engine.dispatch({
      type: "turn.request",
      threadId: h.threadId,
      text: "read this",
      attachments: [{ name: "spec.pdf", path: ".tide/attachments/X/spec.pdf", mediaType: "application/pdf", bytes: 1_258_291 }],
    });
    const requested = pick(res.events, "turn.requested");
    await h.reactor.drain();
    expect(h.control.sessionFor(h.threadId)?.inputs.map((i) => i.text)).toEqual(["read this\n\nAttached files (read them from disk):\n- .tide/attachments/X/spec.pdf (application/pdf, 1.2 MB)"]);
    expect(requested.userMessage.text).toBe("read this");
  });
});

describe("ProviderReactor: queued turns and reasoning", () => {
  it("runs a queued follow-up after the live turn settles, on the same session, in order", async () => {
    const h = await harness();
    h.control.script(emit({ type: "assistant.reasoning", messageKey: "m0", delta: "let me think" }), emit({ type: "assistant.delta", messageKey: "m0", delta: "one" }), awaitInterrupt(), emit({ type: "settled", status: "completed" }));
    h.control.script(emit({ type: "assistant.delta", messageKey: "m1", delta: "two" }), emit({ type: "settled", status: "completed" }));
    const first = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "first" })).events, "turn.requested");
    const second = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "second", images: [{ mediaType: "image/png", data: "AAAA" }] })).events, "turn.requested");
    expect(second.turn.status).toBe("queued");
    const streamed = waitFor(h.engine, (e) => e.type === "assistant.delta");
    await streamed;
    expect(h.engine.getModel().threads[h.threadId]).toMatchObject({ status: "running", latestTurnId: first.turn.id });
    // the queued one has not been sent to the harness yet
    expect(h.control.sessionFor(h.threadId)?.inputs).toHaveLength(1);
    await h.engine.dispatch({ type: "turn.interrupt", threadId: h.threadId });
    await h.reactor.drain();
    const model = h.engine.getModel();
    expect(model.turns[first.turn.id]?.status).toBe("completed");
    expect(model.turns[second.turn.id]?.status).toBe("completed");
    expect(model.threads[h.threadId]?.status).toBe("idle");
    const session = h.control.sessionFor(h.threadId);
    expect(session?.inputs.map((i) => i.text.split("\n\n")[0])).toEqual(["first", "second"]);
    expect(session?.inputs[1]?.text).toContain(`.tide/attachments/${second.userMessage.id}/image-1.png`);
    expect(session?.inputs[1]?.images).toEqual([{ mediaType: "image/png", data: "AAAA" }]);
    const assistant = (model.threadMessages[h.threadId] ?? []).map((id) => model.messages[id]).filter((m) => m?.role === "assistant");
    expect(assistant.map((m) => [m?.reasoning, m?.text])).toEqual([["let me think", "one"], [undefined, "two"]]);
  });

  it("never sends a dequeued turn", async () => {
    const h = await harness();
    h.control.script(emit({ type: "assistant.delta", messageKey: "m0", delta: "one" }), awaitInterrupt(), emit({ type: "settled", status: "completed" }));
    const streamed = waitFor(h.engine, (e) => e.type === "assistant.delta");
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "first" });
    const second = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "second" })).events, "turn.requested");
    await h.engine.dispatch({ type: "turn.dequeue", turnId: second.turn.id });
    await streamed;
    await h.engine.dispatch({ type: "turn.interrupt", threadId: h.threadId });
    await h.reactor.drain();
    expect(h.control.sessionFor(h.threadId)?.inputs.map((i) => i.text)).toEqual(["first"]);
    expect(h.engine.getModel().threads[h.threadId]).toMatchObject({ status: "idle" });
    expect(h.engine.getModel().turns[second.turn.id]).toBeUndefined();
  });
});

describe("ProviderReactor: a full turn", () => {
  it("starts the turn, assembles deltas, upserts the tool row and settles", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "session", nativeSessionId: "sess-1", model: "fake-model" }),
      emit({ type: "assistant.delta", messageKey: "m0", delta: "Hel" }),
      emit({ type: "assistant.delta", messageKey: "m0", delta: "lo" }),
      emit({ type: "activity", activity: { kind: "tool", toolUseId: "t1", toolName: "Read", input: { path: "a.ts" }, status: "running" } }),
      emit({ type: "activity", activity: { kind: "tool", toolUseId: "t1", toolName: "Read", input: { path: "a.ts" }, status: "ok", output: "42 lines" } }),
      emit({ type: "usage", usage: { inputTokens: 12, outputTokens: 3, costUsd: 0.5 }, contextUsage: { used: 900, window: 200_000 } }),
      emit({ type: "settled", status: "completed" }),
    );
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "hi" })).events, "turn.requested");
    await h.reactor.drain();

    const model = h.engine.getModel();
    const turn = model.turns[requested.turn.id];
    expect(turn).toMatchObject({ status: "completed", provider: "claude", model: "fake-model" });
    expect(turn?.startedAt).toBeDefined();
    expect(turn?.usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });

    const thread = model.threads[h.threadId];
    expect(thread).toMatchObject({ status: "idle", nativeSessionId: "sess-1", totalCostUsd: 0.5, contextUsage: { used: 900, window: 200_000 } });

    const assistant = (model.threadMessages[h.threadId] ?? []).map((id) => model.messages[id]).filter((m) => m?.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]).toMatchObject({ text: "Hello", streaming: false });

    const activities = activitiesOf(model, h.threadId);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ kind: "tool", toolUseId: "t1", status: "ok", output: "42 lines" });

    expect(h.control.sessions[0]?.inputs[0]).toEqual({ text: "hi" });
  });

  it("reuses the session and resumes it on the next turn", async () => {
    const h = await harness();
    h.control.script(emit({ type: "session", nativeSessionId: "sess-1" }), emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "one" });
    await h.reactor.drain();
    h.control.script(emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "two" });
    await h.reactor.drain();
    expect(h.control.opened).toHaveLength(1);
    expect(h.control.sessions[0]?.inputs.map((i) => i.text)).toEqual(["one", "two"]);
  });
});

describe("ProviderReactor: approvals and questions", () => {
  it("raises attention, forwards the decision and clears attention", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "activity", activity: { kind: "approval", requestId: "r1", toolName: "Bash", input: { command: "rm -rf /" }, status: "pending" } }),
      awaitApproval("r1"),
      emit({ type: "settled", status: "completed" }),
    );
    const pending = waitFor(h.engine, (e) => e.type === "activity.upserted" && e.activity.kind === "approval");
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "danger" });
    await pending;

    expect(h.engine.getModel().threads[h.threadId]?.attention).toBe("approval");

    await h.engine.dispatch({ type: "approval.respond", threadId: h.threadId, requestId: "r1", decision: "accept" });
    await h.control.when("approval:r1");
    await h.reactor.drain();

    expect(h.control.approvals).toEqual([{ requestId: "r1", decision: "accept" }]);
    const model = h.engine.getModel();
    expect(model.threads[h.threadId]?.attention).toBeUndefined();
    expect(activitiesOf(model, h.threadId)[0]).toMatchObject({ kind: "approval", status: "resolved", decision: "accept", toolName: "Bash" });
  });

  it("settles the turn with an error when the session behind an approval is gone", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "activity", activity: { kind: "approval", requestId: "r1", toolName: "Bash", input: { command: "ls" }, status: "pending" } }),
      awaitApproval("r1"),
      emit({ type: "settled", status: "completed" }),
    );
    const pending = waitFor(h.engine, (e) => e.type === "activity.upserted" && e.activity.kind === "approval");
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "danger" })).events, "turn.requested");
    await pending;

    // the harness died (or was reaped) while the user was deciding; its turn never returns,
    // so the outcome is awaited on the event itself rather than on the stuck driver
    await h.sessions.close(h.threadId);
    const settled = waitFor(h.engine, (e) => e.type === "turn.settled");
    await h.engine.dispatch({ type: "approval.respond", threadId: h.threadId, requestId: "r1", decision: "accept" });
    await settled;

    const model = h.engine.getModel();
    expect(h.control.approvals).toEqual([]);
    expect(model.turns[requested.turn.id]).toMatchObject({ status: "error", error: "the harness session is gone; start a new turn" });
    expect(model.threads[h.threadId]?.status).toBe("error");
    expect(model.threads[h.threadId]?.attention).toBeUndefined();
    const error = activitiesOf(model, h.threadId).find((a) => a?.kind === "error");
    expect(error?.kind === "error" ? error.text : "").toBe("the harness session is gone; start a new turn");
  });

  it("forwards user-input answers to the same activity row", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "activity", activity: { kind: "user-input", requestId: "q1", questions: [{ id: "a", text: "Which?" }], status: "pending" } }),
      emit({ type: "settled", status: "completed" }),
    );
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "ask" });
    await h.reactor.drain();
    // the turn settled, but the session is still open: the answer still reaches the driver
    const model = h.engine.getModel();
    expect(activitiesOf(model, h.threadId)[0]).toMatchObject({ kind: "user-input", requestId: "q1" });
  });
});

describe("ProviderReactor: interrupt and failure", () => {
  it("interrupts the live turn", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "assistant.delta", messageKey: "m0", delta: "working" }),
      awaitInterrupt(),
      emit({ type: "settled", status: "interrupted" }),
    );
    const streaming = waitFor(h.engine, (e) => e.type === "assistant.delta");
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "go" })).events, "turn.requested");
    await streaming;

    await h.engine.dispatch({ type: "turn.interrupt", threadId: h.threadId });
    await h.control.when("interrupt");
    await h.reactor.drain();

    expect(h.control.interrupts).toEqual([h.threadId]);
    const model = h.engine.getModel();
    expect(model.turns[requested.turn.id]?.status).toBe("interrupted");
    expect(model.threads[h.threadId]?.status).toBe("interrupted");
  });

  it("settles with an error activity when the driver throws", async () => {
    const h = await harness();
    h.control.script(emit({ type: "assistant.delta", messageKey: "m0", delta: "partial" }), throwStep("boom"));
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "go" })).events, "turn.requested");
    await h.reactor.drain();

    const model = h.engine.getModel();
    expect(model.turns[requested.turn.id]).toMatchObject({ status: "error", error: "boom" });
    expect(model.threads[h.threadId]?.status).toBe("error");
    expect(activitiesOf(model, h.threadId)[0]).toMatchObject({ kind: "error", text: "boom" });
  });

  it("emits an error activity when the driver settles with status error without already posting one", async () => {
    const h = await harness();
    h.control.script(emit({ type: "settled", status: "error", error: "binary failed to launch" }));
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "go" })).events, "turn.requested");
    await h.reactor.drain();

    const model = h.engine.getModel();
    expect(model.turns[requested.turn.id]).toMatchObject({ status: "error", error: "binary failed to launch" });
    expect(activitiesOf(model, h.threadId).filter((a) => a?.kind === "error")).toEqual([
      expect.objectContaining({ turnId: requested.turn.id, kind: "error", text: "binary failed to launch" }),
    ]);

    // Does not duplicate when the driver already emitted an error activity for the turn
    h.control.script(
      emit({ type: "activity", activity: { kind: "error", text: "already reported" } }),
      emit({ type: "settled", status: "error", error: "already reported" }),
    );
    const second = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "again" })).events, "turn.requested");
    await h.reactor.drain();

    const secondErrors = activitiesOf(h.engine.getModel(), h.threadId).filter((a) => a?.kind === "error" && a.turnId === second.turn.id);
    expect(secondErrors).toHaveLength(1);
    expect(secondErrors[0]).toMatchObject({ kind: "error", text: "already reported" });
  });

  it("settles with an error when no driver is registered for the provider", async () => {
    const h = await harness();
    const created = pick((await h.engine.dispatch({ type: "thread.create", projectId: h.projectId, provider: "pi" })).events, "thread.created");
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: created.thread.id, text: "go" })).events, "turn.requested");
    await h.reactor.drain();
    expect(h.engine.getModel().turns[requested.turn.id]).toMatchObject({ status: "error", error: "no driver registered for pi" });
  });
});

describe("ProviderReactor: plans", () => {
  it("records a proposed plan and never implements it on its own", async () => {
    const h = await harness();
    h.control.script(
      emit({ type: "plan.progress", steps: [{ text: "look around", status: "in_progress" }] }),
      emit({ type: "plan.proposed", markdown: "## Rewrite the parser\n\n- step one" }),
      emit({ type: "settled", status: "completed" }),
    );
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "plan it" });
    await h.reactor.drain();

    const model = h.engine.getModel();
    const plans = Object.values(model.plans);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ threadId: h.threadId, status: "proposed" });
    expect(model.threads[h.threadId]?.attention).toBe("plan");
    expect(Object.values(model.threads)).toHaveLength(1);
  });

  it("runs the implementation thread's turn on the driver", async () => {
    const h = await harness();
    h.control.script(emit({ type: "plan.proposed", markdown: "## Rewrite the parser\n\n- step one" }), emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "plan it" });
    await h.reactor.drain();
    const planId = Object.keys(h.engine.getModel().plans)[0] ?? "";

    h.control.script(emit({ type: "assistant.delta", messageKey: "m0", delta: "on it" }), emit({ type: "settled", status: "completed" }));
    const events = (await h.engine.dispatch({ type: "plan.implement", planId, target: "new", provider: "claude", mode: "auto" })).events;
    const created = pick(events, "thread.created");
    await h.reactor.drain();

    const model = h.engine.getModel();
    expect(created.thread).toMatchObject({ parentThreadId: h.threadId, title: "Rewrite the parser", mode: "auto" });
    expect(model.plans[planId]).toMatchObject({ status: "implemented", implementationThreadId: created.thread.id });
    expect(model.threads[created.thread.id]?.status).toBe("idle");

    const session = h.control.sessionFor(created.thread.id);
    expect(session?.options.cwd).toBe("/repo");
    expect(session?.inputs[0]?.text.startsWith("Implement the following plan.\n\n## Rewrite the parser")).toBe(true);
    const texts = (model.threadMessages[created.thread.id] ?? []).map((id) => model.messages[id]?.text);
    expect(texts).toContain("on it");
  });
});

describe("ProviderReactor: interrupt watchdog", () => {
  /** Drives a turn to the point where the driver is suspended and an interrupt has been sent. */
  async function interruptedTurn(clock: ManualClock): Promise<{ h: Harness; turnId: string }> {
    const h = await harness({ schedule: clock.schedule, interruptTimeoutMs: 30_000 });
    // the driver stalls on an approval nobody answers, so it never notices the interrupt
    h.control.script(emit({ type: "assistant.delta", messageKey: "m0", delta: "working" }), awaitApproval("never-answered"));
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "go" })).events, "turn.requested");
    await waitFor(h.engine, (e) => e.type === "assistant.delta");
    await h.engine.dispatch({ type: "turn.interrupt", threadId: h.threadId });
    await h.control.when("interrupt");
    return { h, turnId: requested.turn.id };
  }

  it("settles the turn and closes the session when the driver never honours the interrupt", async () => {
    const clock = new ManualClock();
    const { h, turnId } = await interruptedTurn(clock);
    expect(clock.pending).toBe(1);
    expect(h.engine.getModel().threads[h.threadId]).toMatchObject({ status: "running", interrupting: true });

    const settled = waitFor(h.engine, (e) => e.type === "turn.settled");
    const closed = h.control.when(`close:${h.threadId}`);
    clock.advance(30_000);
    expect(await settled).toMatchObject({ type: "turn.settled", turnId, status: "interrupted", error: INTERRUPT_TIMEOUT_ERROR });
    await closed;

    const model = h.engine.getModel();
    expect(model.turns[turnId]).toMatchObject({ status: "interrupted", error: INTERRUPT_TIMEOUT_ERROR });
    expect(model.threads[h.threadId]?.status).toBe("interrupted");
    expect(model.threads[h.threadId]?.interrupting).toBeUndefined();
    expect(h.control.closed).toContain(h.threadId);
  });

  it("does not fire before the grace period is up", async () => {
    const clock = new ManualClock();
    const { h, turnId } = await interruptedTurn(clock);
    clock.advance(29_999);
    expect(clock.pending).toBe(1);
    expect(h.engine.getModel().turns[turnId]?.status).toBe("running");
  });

  it("cancels the watchdog when the driver does honour the interrupt", async () => {
    const clock = new ManualClock();
    const h = await harness({ schedule: clock.schedule, interruptTimeoutMs: 30_000 });
    h.control.script(
      emit({ type: "assistant.delta", messageKey: "m0", delta: "working" }),
      awaitInterrupt(),
      emit({ type: "settled", status: "interrupted" }),
    );
    const streaming = waitFor(h.engine, (e) => e.type === "assistant.delta");
    const requested = pick((await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "go" })).events, "turn.requested");
    await streaming;
    await h.engine.dispatch({ type: "turn.interrupt", threadId: h.threadId });
    await h.reactor.drain();

    expect(clock.pending).toBe(0);
    expect(h.engine.getModel().turns[requested.turn.id]?.status).toBe("interrupted");
    expect(h.control.closed).not.toContain(h.threadId);
  });
});

describe("ProviderReactor: session lifetime", () => {
  const MIN = 60_000;

  it("keeps a session alive through a turn longer than the idle window, and reaps it once idle", async () => {
    const clock = { t: 0 };
    const h = await harness({ now: () => clock.t });
    const reaped: string[][] = [];
    h.control.script(
      emit({ type: "assistant.delta", messageKey: "m", delta: "working" }),
      effect(async () => {
        // 45 quiet minutes inside one turn (a long build): the reaper must leave it alone
        clock.t = 45 * MIN;
        reaped.push(await h.sessions.reapIdle());
      }),
      emit({ type: "assistant.delta", messageKey: "m", delta: " done" }),
      emit({ type: "settled", status: "completed" }),
    );
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "long job" });
    await h.reactor.drain();
    expect(reaped).toEqual([[]]);
    expect(h.engine.getModel().threads[h.threadId]?.status).toBe("idle");

    // the last event touched the session at 45 min: still fresh 29 minutes later
    clock.t = 74 * MIN;
    expect(await h.sessions.reapIdle()).toEqual([]);
    clock.t = 76 * MIN;
    expect(await h.sessions.reapIdle()).toEqual([h.threadId]);
    expect(h.control.closed).toEqual([h.threadId]);
  });
});

describe("ProviderReactor: activity identity", () => {
  it("scopes harness request ids to the turn: a reused id \"0\" opens a new row", async () => {
    const h = await harness();
    const approval = (status: "pending" | "resolved") =>
      emit({ type: "activity", activity: { kind: "approval", requestId: "0", toolName: "Bash", input: { n: status }, status } });
    h.control.script(approval("pending"), approval("resolved"), emit({ type: "settled", status: "completed" }));
    h.control.script(approval("pending"), emit({ type: "settled", status: "completed" }));

    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "one" });
    await h.reactor.drain();
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "two" });
    await h.reactor.drain();

    const model = h.engine.getModel();
    const rows = activitiesOf(model, h.threadId).filter((a) => a?.kind === "approval");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((a) => a?.id)).size).toBe(2);
    expect(new Set(rows.map((a) => a?.turnId)).size).toBe(2);
  });
});

describe("ProviderReactor: R17 fresh session and C4", () => {
  it("a freshSession turn closes the live session and opens a new one without resume; turn.started carries the new id", async () => {
    const h = await harness();
    h.control.script(emit({ type: "session", nativeSessionId: "sess-1" }), emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "first" });
    await h.reactor.drain();
    expect(h.engine.getModel().threads[h.threadId]?.nativeSessionId).toBe("sess-1");
    const first = h.control.sessionFor(h.threadId);

    h.control.script(emit({ type: "session", nativeSessionId: "sess-2" }), emit({ type: "settled", status: "completed" }));
    const started = waitFor(h.engine, (e) => e.type === "turn.started");
    const res = await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "start over", freshSession: true });
    const turnId = pick(res.events, "turn.requested").turn.id;
    expect(pick(res.events, "session.boundary").turnId).toBe(turnId);
    await h.reactor.drain();

    expect(first?.closed).toBe(true);
    expect(h.control.opened).toHaveLength(2);
    expect(h.control.opened[1]?.resume).toBeUndefined();
    const model = h.engine.getModel();
    expect(model.turns[turnId]).toMatchObject({ status: "completed", freshSession: true });
    expect(await started).toMatchObject({ turnId, nativeSessionId: "sess-2" });
    expect(model.threads[h.threadId]).toMatchObject({ nativeSessionId: "sess-2", sessionBoundaryTurnId: turnId });

    // the turn after the fresh one resumes the new session as usual
    h.control.script(emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "next" });
    await h.reactor.drain();
    expect(h.control.opened).toHaveLength(2);
  });

  it("dismisses a harness turn from a session whose driver does not declare harnessTurns", async () => {
    const h = await harness();
    h.control.script(emit({ type: "settled", status: "completed" }));
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "first" });
    await h.reactor.drain();
    const turnsBefore = Object.keys(h.engine.getModel().turns).length;
    let dismissed = false;
    async function* none(): AsyncGenerator<never> {}
    h.reactor.attachHarnessTurn(h.threadId, { reason: "bg reported", key: "k1", events: none(), dismiss: () => void (dismissed = true) });
    await h.reactor.drain();
    expect(dismissed).toBe(true);
    expect(Object.keys(h.engine.getModel().turns)).toHaveLength(turnsBefore);
  });

  it("applies permission mode changes immediately mid-turn and auto-accepts pending approvals on full-access", async () => {
    const h = await harness();
    h.control.reconfigureResult = "applied";
    h.control.script(
      emit({ type: "activity", activity: { kind: "approval", requestId: "req-1", toolName: "Bash", input: { command: "ls" }, status: "pending" } }),
      awaitApproval("req-1"),
      emit({ type: "settled", status: "completed" }),
    );
    const pending = waitFor(h.engine, (e) => e.type === "activity.upserted" && e.activity.kind === "approval" && e.activity.status === "pending");
    await h.engine.dispatch({ type: "turn.request", threadId: h.threadId, text: "do work" });
    await pending;

    const settled = waitFor(h.engine, (e) => e.type === "turn.settled");
    await h.engine.dispatch({ type: "thread.update", threadId: h.threadId, mode: "full-access" });
    await settled;
    await h.reactor.drain();

    expect(h.control.reconfigures).toEqual([{ threadId: h.threadId, settings: { mode: "full-access", interaction: "default" } }]);
    expect(h.control.approvals).toEqual([{ requestId: "req-1", decision: "accept" }]);
    expect(h.control.closed).toEqual([]);
  });
});
