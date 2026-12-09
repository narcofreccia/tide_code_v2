import type { EventRecord, Handoff, HandoffJudge, JudgeSource, ReadModel } from "@tide/contracts";
import type { Engine } from "../../orchestration/engine.ts";
import { CommandError } from "../../orchestration/engine.ts";
import { handoffBudget, handoffCandidates, handoffCapFromEnv, selectHandoffRanked, type HandoffItem } from "../../orchestration/handoff/select.ts";
import {
  buildSummaryRequest,
  formatSummaryHandoff,
  shouldSummarizeHandoff,
  SUMMARY_THRESHOLD_BYTES,
  type HandoffSummaryRequest,
} from "../../orchestration/handoff/summarize.ts";
import type { Judge, JudgeVerdict, PerItemQuestion } from "../judge.ts";

export const TASK_CHARS = 400;
export const ITEM_CHARS = 240;

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export type HandoffSummarizer = (request: HandoffSummaryRequest) => Promise<{ text: string; model?: string | undefined }>;

export interface HandoffSiteOptions {
  engine: Engine;
  judge: Pick<Judge, "ask" | "enabled">;
  /** optional fast one-shot summarizer; when provided, handoffs over `summaryThresholdBytes` are distilled into a structured brief */
  summarize?: HandoffSummarizer | undefined;
  /** byte size above which a verbatim handoff triggers an async summary brief (default 4 KB) */
  summaryThresholdBytes?: number | undefined;
  /** defaults to `TIDE_HANDOFF_TOKEN_CAP` (the engine's cap, so the budget matches the recorded one) */
  handoffCap?: number | undefined;
  now?: () => number;
  log?: (msg: string, data?: unknown) => void;
}

/** The per-item question for a handoff's non-priority items, or undefined when there is nothing to rank. */
export function buildHandoffQuestion(model: ReadModel, handoff: Handoff): { question: PerItemQuestion; rest: HandoffItem[] } | undefined {
  const { options, priority, rest } = handoffCandidates(model, handoff);
  if (rest.length === 0) return undefined;
  const all = [...priority, ...rest].sort((a, b) => a.pos - b.pos);
  const users = all.filter((i) => i.kind === "user");
  const turnNo = new Map(options.turns.map((t, i) => [t.id, i + 1]));
  const question: PerItemQuestion = {
    kind: "per-item",
    site: "handoff",
    id: `handoff:${handoff.id}`,
    shared: { task: clip(users[0]?.text ?? "", TASK_CHARS), latest: clip(users[users.length - 1]?.text ?? "", TASK_CHARS) },
    items: rest.map((i) => ({ key: String(i.pos), state: { kind: i.kind, turn: turnNo.get(i.turnId) ?? 0, text: clip(i.text, ITEM_CHARS) } })),
    instructions: "Decide whether this item is needed for the next harness to continue the task.",
    labels: { keep: "needed to continue", drop: "noise or superseded" },
  };
  return { question, rest };
}

/** keep -> score ?? confidence, drop -> 1 - that, no verdict -> 0.5. Keyed by item `pos`. */
export function rankFrom(rest: HandoffItem[], verdicts: JudgeVerdict[], questionId: string): Map<number, number> {
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  const rank = new Map<number, number>();
  for (const item of rest) {
    const v = byId.get(`${questionId}:${item.pos}`);
    if (v === undefined || v.source === "none" || (v.label !== "keep" && v.label !== "drop")) {
      rank.set(item.pos, 0.5);
      continue;
    }
    const p = v.score ?? v.confidence;
    rank.set(item.pos, v.label === "keep" ? p : 1 - p);
  }
  return rank;
}

/**
 * Site `handoff`: when a recorded handoff had to omit turns, the judge ranks the items the recency
 * selection would fill the budget with, and the handoff is re-selected in that order
 * (`handoff.refine`). Only while the handoff is still pending: the provider reactor waits briefly
 * for `pending(id)` before delivering; a refine that lands later is rejected (`conflict`).
 */
export class HandoffSite {
  #engine: Engine;
  #judge: HandoffSiteOptions["judge"];
  #summarize: HandoffSummarizer | undefined;
  #summaryThreshold: number;
  #cap: number | undefined;
  #now: () => number;
  #log: (msg: string, data?: unknown) => void;
  #unsubscribe: (() => void) | undefined;
  #pending = new Map<string, Promise<void>>();
  #loggedConflict = false;

  constructor(options: HandoffSiteOptions) {
    this.#engine = options.engine;
    this.#judge = options.judge;
    this.#summarize = options.summarize;
    this.#summaryThreshold = options.summaryThresholdBytes ?? SUMMARY_THRESHOLD_BYTES;
    this.#cap = "handoffCap" in options ? options.handoffCap : handoffCapFromEnv();
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((msg, data) => (data === undefined ? console.error(msg) : console.error(msg, data)));
  }

  start(): void {
    this.#unsubscribe ??= this.#engine.subscribe((record) => this.#onRecord(record));
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  /** Resolves when the refine for this handoff (or its failure) is done; undefined when none is running. */
  pending(handoffId: string): Promise<void> | undefined {
    return this.#pending.get(handoffId);
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#pending.values()]);
    await this.#engine.drain();
  }

  #onRecord(record: EventRecord): void {
    const event = record.event;
    if (event.type !== "handoff.recorded") return;
    const handoff = event.handoff;
    const id = handoff.id;
    const trySummary = this.#summarize !== undefined && shouldSummarizeHandoff(handoff, this.#summaryThreshold);
    const tryJudge = handoff.omittedTurnIds.length > 0 && this.#judge.enabled("handoff");
    if (!trySummary && !tryJudge) return;

    const run = this.#process(handoff, trySummary, tryJudge)
      .catch((err: unknown) => this.#log("[handoff-site] refine failed", err))
      .finally(() => this.#pending.delete(id));
    this.#pending.set(id, run);
  }

  async #process(handoff: Handoff, trySummary: boolean, tryJudge: boolean): Promise<void> {
    if (trySummary && this.#summarize !== undefined) {
      const ok = await this.#summarizeBrief(handoff, this.#summarize);
      if (ok) return;
    }
    if (!tryJudge) return;
    let built: { question: PerItemQuestion; rest: HandoffItem[] } | undefined;
    try {
      built = buildHandoffQuestion(this.#engine.getModel(), handoff);
    } catch (err) {
      this.#log("[handoff-site] could not build the question", err);
      return;
    }
    if (built === undefined) return;
    await this.#refine(handoff, built.question, built.rest);
  }

  async #summarizeBrief(handoff: Handoff, summarize: HandoffSummarizer): Promise<boolean> {
    const model = this.#engine.getModel();
    const built = buildSummaryRequest(model, handoff);
    if (built === undefined) return false;
    let result: { text: string; model?: string | undefined };
    try {
      result = await summarize(built.request);
    } catch (err) {
      this.#log("[handoff-site] summary failed; falling back to verbatim", err);
      return false;
    }
    const body = result.text.trim();
    if (body === "") return false;
    const sourceTitle = model.threads[handoff.sourceThreadId]?.title ?? "";
    const text = formatSummaryHandoff(handoff, sourceTitle, built.allTurnIds.length, body);
    try {
      await this.#engine.dispatch({
        type: "handoff.refine",
        handoffId: handoff.id,
        text,
        coveredTurnIds: built.allTurnIds,
        omittedTurnIds: [],
        mode: "summary",
        ...(result.model !== undefined ? { summaryModel: result.model } : {}),
      });
      return true;
    } catch (err) {
      if (!(err instanceof CommandError) || err.code !== "conflict") throw err;
      if (!this.#loggedConflict) {
        this.#loggedConflict = true;
        this.#log("[handoff-site] refine arrived after delivery; the recency selection was used", err.message);
      }
      return true;
    }
  }

  async #refine(handoff: Handoff, question: PerItemQuestion, rest: HandoffItem[]): Promise<void> {
    const verdicts = await this.#judge.ask(question);
    const answered = verdicts.filter((v) => v.source !== "none");
    if (answered.length === 0) return;
    const model = this.#engine.getModel();
    const { options } = handoffCandidates(model, handoff);
    const source = model.threads[handoff.sourceThreadId];
    const budgetBytes = handoffBudget({ cap: this.#cap, window: source?.contextUsage?.window });
    const selection = selectHandoffRanked(model, { ...options, budgetBytes }, rankFrom(rest, verdicts, question.id));
    const src: JudgeSource = answered.some((v) => v.source === "fallback") ? "fallback" : "jev";
    const judge: HandoffJudge = {
      kept: selection.chosen,
      dropped: selection.items - selection.chosen,
      source: src,
      confidence: answered.reduce((sum, v) => sum + v.confidence, 0) / answered.length,
      at: this.#now(),
    };
    try {
      await this.#engine.dispatch({
        type: "handoff.refine",
        handoffId: handoff.id,
        text: selection.text,
        coveredTurnIds: selection.coveredTurnIds,
        omittedTurnIds: selection.omittedTurnIds,
        judge,
      });
    } catch (err) {
      if (!(err instanceof CommandError) || err.code !== "conflict") throw err;
      if (this.#loggedConflict) return;
      this.#loggedConflict = true;
      this.#log("[handoff-site] refine arrived after delivery; the recency selection was used", err.message);
    }
  }
}
