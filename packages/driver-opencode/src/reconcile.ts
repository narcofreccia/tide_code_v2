/**
 * A native command (`POST …/command`) runs its callback and answers 204; it need not start an
 * execution, and then no `session.execution.*` ever arrives. After the 204 these reads decide
 * whether the stream still owes the turn an end.
 */
import type { OpencodeApi } from "./types.ts";
import type { WireMessage } from "./wire.ts";

export const CHECK_TIMEOUT_MS = 10_000;
export const UNCONFIRMED_COMMAND = "Tide couldn't confirm how the OpenCode command ended.";

export async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function newestMessage(api: OpencodeApi, sessionId: string, ms: number): Promise<WireMessage | undefined> {
  return (await within(api.messages({ sessionId, limit: 1 }), ms)).data[0];
}

export async function isActive(api: OpencodeApi, sessionId: string, ms: number): Promise<boolean> {
  return (await within(api.activeSessions(), ms)).includes(sessionId);
}

/**
 * `running`: an execution is live, or one ran (history gained an `idle`) and its events are
 * still on the way. `none`: the command ran without one. Throws when that cannot be told.
 * `before` is the newest message id ahead of the command (null: no history, undefined: unread).
 */
export async function commandOutcome(api: OpencodeApi, sessionId: string, before: string | null | undefined, ms: number): Promise<"running" | "none"> {
  if (await isActive(api, sessionId, ms)) return "running";
  const newest = await newestMessage(api, sessionId, ms);
  if (newest?.type !== "idle") return "none";
  if (before === undefined) throw new Error("history before the command was not read");
  return newest.id === before ? "none" : "running";
}
