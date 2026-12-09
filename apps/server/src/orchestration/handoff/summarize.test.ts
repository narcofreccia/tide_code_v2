import { describe, expect, it, vi } from "vitest";
import type { EventOf } from "@tide/contracts";
import { openDatabase } from "../../db/sqlite.ts";
import { HandoffSite } from "../../decisions/sites/handoff.ts";
import { Engine } from "../engine.ts";
import { EventStore } from "../store.ts";
import { SAME_PROVIDER_HANDOFF_TOKENS } from "../decider/threads.ts";
import { buildSummaryRequest, shouldSummarizeHandoff, SUMMARY_THRESHOLD_BYTES } from "./summarize.ts";

async function seedThread(opts: { turns: number; textSize?: number; contextUsed?: number; model?: string }) {
  const store = new EventStore(await openDatabase(":memory:"));
  const engine = new Engine({ store });
  const proj = (await engine.dispatch({ type: "project.create", title: "Tide", rootPath: "/repo" })).events[0]!.event;
  if (proj.type !== "project.created") throw new Error("expected project");
  const th = (
    await engine.dispatch({
      type: "thread.create",
      projectId: proj.project.id,
      provider: "claude",
      model: opts.model ?? "opus",
    })
  ).events[0]!.event;
  if (th.type !== "thread.created") throw new Error("expected thread");
  const threadId = th.thread.id;
  for (let i = 0; i < opts.turns; i++) {
    const req = (await engine.dispatch({ type: "turn.request", threadId, text: `Turn ${i + 1}: ${"x".repeat(opts.textSize ?? 40)}` })).events.find(
      (r) => r.event.type === "turn.requested",
    )!.event as EventOf<"turn.requested">;
    await engine.dispatch({ type: "turn.start", turnId: req.turn.id, provider: "claude", model: opts.model ?? "opus", nativeSessionId: "sess-1" });
    await engine.dispatch({ type: "assistant.append", turnId: req.turn.id, messageId: `m-a-${i}`, delta: `Answer ${i + 1}: ${"y".repeat(opts.textSize ?? 40)}` });
    if (opts.contextUsed !== undefined && i === opts.turns - 1) {
      await engine.dispatch({
        type: "usage.report",
        turnId: req.turn.id,
        contextUsage: { used: opts.contextUsed, window: 200_000 },
      });
    }
    await engine.dispatch({ type: "turn.settle", turnId: req.turn.id, status: "completed" });
  }
  return { engine, threadId };
}

describe("smart hybrid & model-swap handoffs", () => {
  it("records fromModel/toModel on cross-provider switch and keeps small threads verbatim", async () => {
    const { engine, threadId } = await seedThread({ turns: 2, textSize: 50, model: "opus" });
    const summarize = vi.fn(async () => ({ text: "summary", model: "haiku" }));
    const site = new HandoffSite({ engine, judge: { enabled: () => false, ask: vi.fn() }, summarize });
    site.start();

    const res = await engine.dispatch({ type: "thread.update", threadId, provider: "antigravity", model: "gemini-4-neon" });
    const recorded = res.events.find((r) => r.event.type === "handoff.recorded")?.event as EventOf<"handoff.recorded"> | undefined;
    expect(recorded?.handoff.fromProvider).toBe("claude");
    expect(recorded?.handoff.toProvider).toBe("antigravity");
    expect(recorded?.handoff.fromModel).toBe("opus");
    expect(recorded?.handoff.toModel).toBe("gemini-4-neon");
    expect(recorded?.handoff.mode).toBe("verbatim");
    expect(shouldSummarizeHandoff(recorded!.handoff, SUMMARY_THRESHOLD_BYTES)).toBe(false);

    await site.drain();
    expect(summarize).not.toHaveBeenCalled();
    site.stop();
  });

  it("summarizes handoffs over 4 KB into a structured brief via HandoffSite", async () => {
    const { engine, threadId } = await seedThread({ turns: 4, textSize: 900, model: "opus" });
    const summarize = vi.fn(async () => ({
      text: "## Goal & Constraints\nAudit perf.\n## Completed Work & Decisions\nCompressed WS.\n## Current State & Open Issues\nGreen.\n## Immediate Next Step\nShip UI.",
      model: "haiku",
    }));
    const site = new HandoffSite({ engine, judge: { enabled: () => false, ask: vi.fn() }, summarize });
    site.start();

    const res = await engine.dispatch({ type: "thread.update", threadId, provider: "antigravity", model: "gemini-4-neon" });
    const recorded = res.events.find((r) => r.event.type === "handoff.recorded")?.event as EventOf<"handoff.recorded">;
    expect(shouldSummarizeHandoff(recorded.handoff)).toBe(true);
    expect(buildSummaryRequest(engine.getModel(), recorded.handoff)?.allTurnIds).toHaveLength(4);

    await site.drain();
    expect(summarize).toHaveBeenCalledTimes(1);
    const refined = engine.getModel().handoffs[recorded.handoff.id];
    expect(refined?.mode).toBe("summary");
    expect(refined?.summaryModel).toBe("haiku");
    expect(refined?.text).toContain("# Context handoff brief:");
    expect(refined?.text).toContain("## Goal & Constraints");
    expect(refined?.omittedTurnIds).toEqual([]);
    site.stop();
  });

  it("falls back to verbatim cleanly when summarization fails", async () => {
    const { engine, threadId } = await seedThread({ turns: 4, textSize: 900, model: "opus" });
    const logs: unknown[] = [];
    const summarize = vi.fn(async () => {
      throw new Error("no one-shot provider");
    });
    const site = new HandoffSite({ engine, judge: { enabled: () => false, ask: vi.fn() }, summarize, log: (m) => void logs.push(m) });
    site.start();

    const res = await engine.dispatch({ type: "thread.update", threadId, provider: "codex", model: "gpt-6.2-sol" });
    const recorded = res.events.find((r) => r.event.type === "handoff.recorded")?.event as EventOf<"handoff.recorded">;
    await site.drain();

    const stored = engine.getModel().handoffs[recorded.handoff.id];
    expect(stored?.mode).toBe("verbatim");
    expect(stored?.text).toBe(recorded.handoff.text);
    expect(logs.some((m) => String(m).includes("falling back to verbatim"))).toBe(true);
    site.stop();
  });

  it("auto-hands off same-provider model swaps at >= 25k context tokens and honours handoffMode overrides", async () => {
    // Below threshold: keeps live session by default
    const small = await seedThread({ turns: 2, textSize: 40, contextUsed: SAME_PROVIDER_HANDOFF_TOKENS - 1, model: "opus" });
    const keepRes = await small.engine.dispatch({ type: "thread.update", threadId: small.threadId, model: "sonnet" });
    expect(keepRes.events.some((r) => r.event.type === "handoff.recorded")).toBe(false);
    expect(small.engine.getModel().threads[small.threadId]?.nativeSessionId).toBe("sess-1");

    // Explicit handoffMode: "handoff" triggers a fresh handoff even below threshold
    const forceRes = await small.engine.dispatch({ type: "thread.update", threadId: small.threadId, handoffMode: "handoff" });
    const forced = forceRes.events.find((r) => r.event.type === "handoff.recorded")?.event as EventOf<"handoff.recorded"> | undefined;
    expect(forced?.handoff.fromProvider).toBe("claude");
    expect(forced?.handoff.toProvider).toBe("claude");
    expect(forced?.handoff.fromModel).toBe("opus");
    expect(forced?.handoff.toModel).toBe("sonnet");
    expect(small.engine.getModel().threads[small.threadId]?.nativeSessionId).toBeUndefined();

    // Above threshold: auto-hands off unless handoffMode: "keep"
    const large = await seedThread({ turns: 2, textSize: 40, contextUsed: SAME_PROVIDER_HANDOFF_TOKENS, model: "opus" });
    const keepOverride = await large.engine.dispatch({ type: "thread.update", threadId: large.threadId, model: "sonnet", handoffMode: "keep" });
    expect(keepOverride.events.some((r) => r.event.type === "handoff.recorded")).toBe(false);

    const autoRes = await large.engine.dispatch({ type: "thread.update", threadId: large.threadId, model: "haiku" });
    const autoHandoff = autoRes.events.find((r) => r.event.type === "handoff.recorded")?.event as EventOf<"handoff.recorded"> | undefined;
    expect(autoHandoff?.handoff.fromModel).toBe("opus");
    expect(autoHandoff?.handoff.toModel).toBe("haiku");
    expect(large.engine.getModel().threads[large.threadId]?.nativeSessionId).toBeUndefined();
  });
});
