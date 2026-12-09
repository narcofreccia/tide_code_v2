import type { Activity, ReadModel } from "./domain.ts";

/**
 * Activity residency (R24). The full activity map is the bulk of the read model (tens of MB
 * across long-lived threads), and every client-side projection of an `activity.upserted`
 * copies it. So a client subscribes with `scope: "resident"` and only holds:
 *
 * - the **resident** activities of every thread — the ones the rail, inbox, live labels and
 *   background-agent counts read without opening a thread (this predicate), and
 * - the activities of the threads it opened, fetched a window of turns at a time with
 *   `thread.activities`.
 *
 * Every event is still streamed; an upsert of an activity the client does not hold simply
 * adds it. Events that patch an existing activity (`approval.responded`,
 * `user-input.responded`, `turn.settled`) only ever touch resident ones, so a client that
 * lacks a non-resident activity never misses a patch to it.
 */
/** `threadId\0childKey` of every running sub-agent: their tool rows are resident (background-agent stats). */
export function runningChildKeys(activities: ReadModel["activities"]): Set<string> {
  const keys = new Set<string>();
  for (const a of Object.values(activities)) if (a.kind === "child" && a.status === "running") keys.add(`${a.threadId}\u0000${a.childKey}`);
  return keys;
}

export function isResidentActivity(model: Pick<ReadModel, "turns">, a: Activity, runningChildren?: ReadonlySet<string>): boolean {
  if ((a.kind === "approval" || a.kind === "user-input") && a.status === "pending") return true;
  if (a.kind === "child" && a.status === "running") return true;
  if (a.kind === "tool" && a.status === "running") return true;
  // a sub-agent still running from a settled turn: the rail's background-agent card counts its
  // tool calls and shows the newest one, without the thread being opened
  if (a.kind === "tool" && a.parentToolUseId !== undefined && runningChildren?.has(`${a.threadId}\u0000${a.parentToolUseId}`) === true) return true;
  // the in-flight turn: live labels ("Thinking", "Editing foo.ts") read its tail
  const turn = model.turns[a.turnId];
  return turn !== undefined && turn.settledAt === undefined;
}

const REASONING_COMPACT_MIN = 240;
const REASONING_PREVIEW_MAX = 200;
const HANDOFF_COMPACT_MIN = 320;
const HANDOFF_PREVIEW_MAX = 240;
const PLAN_COMPACT_MIN = 320;
const PLAN_PREVIEW_MAX = 240;

function previewBody(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars - 1).replace(/\s+$/u, "");
  return `${cut}…`;
}

/**
 * Preview-compacts settled reasoning traces, delivered handoff bodies, and non-proposed plan
 * markdown in a cold snapshot so initial wire payloads stay small; clients hydrate on expand
 * with `thread.itemBody`. Active/pending items always ship intact.
 */
export function compactSnapshotBodies(model: ReadModel): ReadModel {
  let messages: ReadModel["messages"] | undefined;
  for (const [id, m] of Object.entries(model.messages)) {
    if (m.reasoning === undefined || m.reasoning.length <= REASONING_COMPACT_MIN) continue;
    if (m.streaming === true || model.turns[m.turnId]?.settledAt === undefined) continue;
    messages ??= { ...model.messages };
    messages[id] = { ...m, reasoning: previewBody(m.reasoning, REASONING_PREVIEW_MAX), reasoningCompacted: true };
  }

  const pendingHandoffs = new Set<string>();
  for (const t of Object.values(model.threads)) if (t.pendingHandoffId !== undefined) pendingHandoffs.add(t.pendingHandoffId);
  let handoffs: ReadModel["handoffs"] | undefined;
  for (const [id, h] of Object.entries(model.handoffs)) {
    if (pendingHandoffs.has(id) || h.text.length <= HANDOFF_COMPACT_MIN) continue;
    handoffs ??= { ...model.handoffs };
    handoffs[id] = { ...h, text: previewBody(h.text, HANDOFF_PREVIEW_MAX), textCompacted: true };
  }

  let plans: ReadModel["plans"] | undefined;
  for (const [id, p] of Object.entries(model.plans)) {
    if (p.status === "proposed" || p.markdown.length <= PLAN_COMPACT_MIN) continue;
    plans ??= { ...model.plans };
    plans[id] = { ...p, markdown: previewBody(p.markdown, PLAN_PREVIEW_MAX), markdownCompacted: true };
  }

  if (messages === undefined && handoffs === undefined && plans === undefined) return model;
  return {
    ...model,
    ...(messages !== undefined ? { messages } : {}),
    ...(handoffs !== undefined ? { handoffs } : {}),
    ...(plans !== undefined ? { plans } : {}),
  };
}

/** The model with only its resident activities: the snapshot of a `scope: "resident"` subscription. */
export function residentModel(model: ReadModel, options?: { compactBodies?: boolean }): ReadModel {
  const running = runningChildKeys(model.activities);
  const activities: ReadModel["activities"] = {};
  for (const [id, a] of Object.entries(model.activities)) if (isResidentActivity(model, a, running)) activities[id] = a;
  const resident = { ...model, activities };
  return options?.compactBodies === true ? compactSnapshotBodies(resident) : resident;
}

/**
 * The activities of `threadId` whose turn is one of `turnIds`, in timeline order.
 * Serves `thread.activities`.
 */
export function threadActivitiesOf(model: ReadModel, threadId: string, turnIds: readonly string[]): Activity[] {
  const wanted = new Set(turnIds);
  const out: Activity[] = [];
  for (const e of model.threadTimeline[threadId] ?? []) {
    if (e.kind !== "activity") continue;
    const a = model.activities[e.id];
    if (a !== undefined && wanted.has(a.turnId)) out.push(a);
  }
  return out;
}

/**
 * Merge a `thread.activities` reply into a client's map. The reply is the server state at
 * some seq; live upserts the client already applied may be newer, so on a clash the copy
 * with the later `updatedAt` wins (the held one on a tie). Returns the same map when
 * nothing changed.
 */
export function mergeActivities(held: ReadModel["activities"], fetched: readonly Activity[]): ReadModel["activities"] {
  let next: ReadModel["activities"] | undefined;
  for (const a of fetched) {
    const prev = held[a.id];
    if (prev !== undefined && prev.updatedAt >= a.updatedAt) continue;
    next ??= { ...held };
    next[a.id] = a;
  }
  return next ?? held;
}
