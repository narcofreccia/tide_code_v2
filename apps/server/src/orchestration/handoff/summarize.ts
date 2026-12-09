import type { Handoff, ReadModel } from "@tide/contracts";
import { collectItems, handoffCandidates, type HandoffItem } from "./select.ts";

/**
 * Hybrid summary-first threshold: threads whose verbatim handoff fits in <= 4 KB
 * stay verbatim (instant, zero extra call, lossless); larger threads or handoffs
 * that had to omit turns are distilled into a compact structured brief.
 */
export const SUMMARY_THRESHOLD_BYTES = 4_096;

/** Max raw history fed into the one-shot summarizer (~12K tokens) so it sees the full arc cheaply. */
const SUMMARY_INPUT_BUDGET_BYTES = 48_000;
const SUMMARY_MAX_OUTPUT_TOKENS = 1_200;
const SUMMARY_TIMEOUT_MS = 12_000;

export interface HandoffSummaryRequest {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

const SYSTEM_PROMPT = [
  "You are writing a high-signal context handoff brief for the next coding agent taking over a live engineering thread.",
  "Be concise, factual, and dense. Never invent file paths, symbols, commands, or test outcomes.",
  "Output clean Markdown with these exact sections:",
  "## Goal & Constraints",
  "## Completed Work & Decisions",
  "## Current State & Open Issues",
  "## Immediate Next Step",
  "Keep the entire brief under 900 words. Preserve exact file paths, branch/PR numbers, symbol names, error messages, and user constraints.",
].join("\n");

const LABEL: Record<HandoffItem["kind"], string> = {
  user: "User",
  assistant: "Assistant",
  command: "Command",
  files: "File changed",
  error: "Error",
  plan: "Plan",
};

/** True when a recorded handoff should be distilled into a compact structured brief instead of kept verbatim. */
export function shouldSummarizeHandoff(handoff: Handoff, thresholdBytes = SUMMARY_THRESHOLD_BYTES): boolean {
  if (handoff.omittedTurnIds.length > 0) return true;
  return Buffer.byteLength(handoff.text, "utf8") > thresholdBytes;
}

/**
 * Builds the one-shot prompt that summarizes the thread turns covered by `handoff`.
 * Includes original request + latest items first into a 48 KB input cap, rendered chronologically.
 */
export function buildSummaryRequest(model: ReadModel, handoff: Handoff): { request: HandoffSummaryRequest; allTurnIds: string[] } | undefined {
  const { options } = handoffCandidates(model, handoff);
  const allTurnIds = options.turns.map((t) => t.id);
  if (allTurnIds.length === 0) return undefined;

  const items = collectItems(model, handoff.sourceThreadId, options.turns);
  if (items.length === 0) return undefined;

  const turnNo = new Map(options.turns.map((t, i) => [t.id, i + 1]));
  const formatItem = (item: HandoffItem): string => `[${LABEL[item.kind]} · turn ${turnNo.get(item.turnId) ?? 0}]\n${item.text}\n`;

  // Priority: first user request, then newest-to-oldest so the latest state is never lost
  const firstUser = items.find((i) => i.kind === "user");
  const order = [...(firstUser ? [firstUser] : []), ...[...items].reverse().filter((i) => i !== firstUser)];
  const chosen = new Set<HandoffItem>();
  let used = 0;
  for (const item of order) {
    const bytes = Buffer.byteLength(formatItem(item), "utf8");
    if (used + bytes > SUMMARY_INPUT_BUDGET_BYTES) continue;
    chosen.add(item);
    used += bytes;
  }

  const transcript = [...chosen]
    .sort((a, b) => a.pos - b.pos)
    .map(formatItem)
    .join("\n");

  const header = [
    `Thread: "${options.sourceTitle}"`,
    `Handoff type: ${handoff.strategy === "delta" ? "delta (what happened since the target agent last worked on this thread)" : "full thread history"}`,
    `Turns covered: ${allTurnIds.length}`,
    "",
    "Transcript:",
    transcript,
  ].join("\n");

  return {
    allTurnIds,
    request: {
      system: SYSTEM_PROMPT,
      prompt: header,
      maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
      timeoutMs: SUMMARY_TIMEOUT_MS,
    },
  };
}

/** Wraps the generated brief with Tide's standard provenance header and retrieval hint. */
export function formatSummaryHandoff(handoff: Handoff, sourceTitle: string, totalTurns: number, summaryBody: string): string {
  const heading =
    handoff.strategy === "delta"
      ? `# Context handoff brief (delta): what happened on "${sourceTitle}" since you last worked on it`
      : `# Context handoff brief: thread "${sourceTitle}"`;
  return [
    heading,
    `Compact summary distilled from ${totalTurns} turn(s). Call the Tide tool \`tide_thread_read\` (view "activity") on this thread if you need any exact verbatim message or tool output.`,
    `Continue from the user's next message below.`,
    "",
    summaryBody.trim(),
  ].join("\n");
}
