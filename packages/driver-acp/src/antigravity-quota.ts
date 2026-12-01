import type { RateLimit } from "@tide/contracts";

/**
 * agy's out-of-quota notice. When Antigravity runs out mid-turn it does not fail the prompt: it
 * streams one short line as the assistant's text and ends the turn with `end_turn`, e.g.
 * "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s."
 * Only these leads count; other prose about quota is the model's own.
 */
const NOTICE_LEAD = /^⚠️?\s*(?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)/;
const MAX_NOTICE = 2048;
const RESETS_IN = /Resets in\s+((?:\d+h)?\s*(?:\d+m)?\s*(?:\d+(?:\.\d+)?s)?)/i;

/** "Resets in 2h30m0s" (any subset of h/m/s) → ms; undefined when absent or empty. */
export function parseResetsIn(text: string): number | undefined {
  const match = RESETS_IN.exec(text);
  const span = match?.[1]?.replace(/\s+/g, "");
  if (!span) return undefined;
  const part = (unit: string): number => {
    const found = new RegExp(`(\\d+(?:\\.\\d+)?)${unit}`).exec(span);
    return found?.[1] ? Number(found[1]) : 0;
  };
  const ms = (part("h") * 3600 + part("m") * 60 + part("s")) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}

function limited(note: string, now: number): RateLimit {
  const resetsIn = parseResetsIn(note);
  return { status: "limited", note, ...(resetsIn !== undefined ? { resetsAt: now + resetsIn } : {}), at: now };
}

/** An assistant chunk that is agy's quota notice → the limit it reports; anything else → undefined. */
export function antigravityQuotaNotice(text: string, now: number): RateLimit | undefined {
  const line = text.trim();
  if (line === "" || line.length > MAX_NOTICE || line.includes("\n")) return undefined;
  return NOTICE_LEAD.test(line) ? limited(line, now) : undefined;
}

/** A `session/prompt` error (agy ≥ 1.5.9 can fail the prompt instead) that names a quota error. */
export function antigravityQuotaError(message: string, now: number): RateLimit | undefined {
  const line = message.trim();
  if (line === "" || line.length > MAX_NOTICE) return undefined;
  const lead = line.split("\n").find((entry) => NOTICE_LEAD.test(entry.trim()));
  if (lead !== undefined) return limited(lead.trim(), now);
  return /\bquota\b|RESOURCE_EXHAUSTED/i.test(line) ? limited(line, now) : undefined;
}
