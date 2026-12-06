import type { LimitWindow, RateLimit } from "@tide/contracts";
import { nodeSpawn } from "./spawn.ts";
import type { SpawnLike } from "./types.ts";

/**
 * Antigravity limit windows via the official `agy usage --json` subcommand (agy ≥ 1.5.22).
 * Prints the quota groups (each with a 5-hour and a weekly bucket) without running a model turn.
 *
 * Safety latch: any answer that is not the `usage` shape (for example an older `agy < 1.5.22`
 * that does not recognise the `usage` subcommand) or reports a model turn turns the reader off
 * for the rest of the process so it never retries a broken CLI. A timeout after an earlier
 * verified read is treated as transient (e.g. sleep/wake or network drop) and will retry; an
 * unverified first-run timeout pauses background polling until an explicit refresh (`retryTimeout`).
 */

export const USAGE_ARGS = ["usage", "--json"] as const;
const HARD_KILL_MS = 25_000;
const MAX_OUTPUT = 256 * 1024;

export interface UsageRun {
  stdout: string;
  code: number | null;
}

/** Runs the command; rejects on spawn failure (ENOENT carries `code`) and on timeout. */
export type UsageRunner = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<UsageRun>;

export interface ReadAntigravityLimitsOptions {
  /** the `agy` binary, resolved the way the instance launches it */
  command: string;
  env: NodeJS.ProcessEnv;
  /** a scratch dir under the server's data dir, never a user repo */
  cwd: string;
  now: number;
  /** explicit Refresh: retry even if an earlier unverified read timed out */
  retryTimeout?: boolean;
  run?: UsageRunner;
  log?: (message: string) => void;
}

let latched: string | undefined;
let latchedByTimeout = false;
let verified = false;

/** Why the reader is off for this process; undefined while it may run. */
export function antigravityLimitsLatch(): string | undefined {
  return latched;
}

/** Tests only: re-arm the reader. */
export function resetAntigravityLimitsLatch(): void {
  latched = undefined;
  latchedByTimeout = false;
  verified = false;
}

function latch(reason: string, log: ((message: string) => void) | undefined, byTimeout = false): RateLimit[] {
  if (latched === undefined) {
    latched = reason;
    latchedByTimeout = byTimeout;
    log?.(`[antigravity] limit reading turned off for this run: ${reason}`);
  }
  return [];
}

function isTimeout(error: unknown, message: string): boolean {
  return (error as { code?: unknown } | null)?.code === "ETIMEDOUT" || message.startsWith("timeout:");
}

export async function readAntigravityLimits(options: ReadAntigravityLimitsOptions): Promise<RateLimit[]> {
  if (latched !== undefined) {
    if (!options.retryTimeout || !latchedByTimeout) return [];
    latched = undefined;
    latchedByTimeout = false;
  }
  const run = options.run ?? spawnRunner(nodeSpawn);
  let result: UsageRun;
  try {
    result = await run(options.command, [...USAGE_ARGS], { cwd: options.cwd, env: options.env, timeoutMs: HARD_KILL_MS });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (isTimeout(error, message)) {
      if (verified) {
        options.log?.(`[antigravity] limit reading timed out (will retry): ${message}`);
        return [];
      }
      // First-ever read hung: pause background polls in case an older CLI tried a model turn,
      // but let an explicit Refresh (`retryTimeout: true`) retry once connectivity returns.
      return latch(message, options.log, true);
    }
    return latch(code === "ENOENT" ? `${options.command} not found` : message, options.log);
  }
  const parsed = parseUsage(result.stdout, options.now);
  if (typeof parsed === "string") return latch(parsed, options.log);
  verified = true;
  return parsed;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function lastJson(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const line = trimmed.split(/\r?\n/).reverse().find((entry) => entry.trim().startsWith("{"));
    if (line === undefined) return undefined;
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  }
}

const WINDOWS: Record<string, { window: LimitWindow; windowMins: number }> = {
  "5h": { window: "session", windowMins: 300 },
  weekly: { window: "weekly", windowMins: 10_080 },
};

/** `/usage` JSON → limit windows, or the reason the output is not trusted (latches the reader). */
export function parseUsage(raw: string, now: number): RateLimit[] | string {
  const root = record(lastJson(raw));
  if (!root) return "the /usage output is not JSON";
  if (root["status"] !== "SUCCESS") return `the /usage run answered status ${JSON.stringify(root["status"])}`;
  if (root["num_turns"] !== 0) return "the /usage run reported a model turn";
  const usage = record(root["usage"]);
  if (usage && Object.values(usage).some((value) => typeof value === "number" && value !== 0)) return "the /usage run reported token usage";
  const command = record(root["command"]);
  if (command?.["name"] !== "usage") return "the /usage run was not the usage command";
  const groups = record(command["data"])?.["groups"];
  if (!Array.isArray(groups)) return "the /usage output has no quota groups";
  const limits: RateLimit[] = [];
  for (const entry of groups) {
    const group = record(entry);
    const name = typeof group?.["name"] === "string" ? group["name"] : undefined;
    const buckets = group?.["buckets"];
    if (name === undefined || !Array.isArray(buckets)) continue;
    for (const item of buckets) {
      const bucket = record(item);
      const window = typeof bucket?.["window"] === "string" ? WINDOWS[bucket["window"]] : undefined;
      const fraction = bucket?.["remaining_fraction"];
      if (!bucket || window === undefined || typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const resetsAt = typeof bucket["reset_time"] === "string" ? Date.parse(bucket["reset_time"]) : Number.NaN;
      const description = typeof bucket["description"] === "string" && bucket["description"] !== "" ? bucket["description"] : undefined;
      const label = typeof bucket["name"] === "string" ? bucket["name"] : window.window;
      limits.push({
        status: fraction <= 0 ? "limited" : "ok",
        remainingPct: Math.max(0, Math.min(100, fraction * 100)),
        ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetsAt } : {}),
        note: description ?? `${name} · ${label}`,
        window: window.window,
        windowMins: window.windowMins,
        group: name,
        at: now,
      });
    }
  }
  return limits;
}

/** The production runner: the instance's spawn (own process group), stdin closed, hard kill. */
export function spawnRunner(spawn: SpawnLike): UsageRunner {
  return (command, args, options) =>
    new Promise<UsageRun>((resolve, reject) => {
      let stdout = "";
      let done = false;
      let stdoutOpen = true;
      let exitCode: number | null | undefined;
      const child = spawn(command, args, { cwd: options.cwd, env: options.env });
      const finish = (error: Error | undefined, code: number | null = null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ stdout, code });
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finish(Object.assign(new Error(`timeout: ${command} usage --json ran past ${options.timeoutMs} ms`), { code: "ETIMEDOUT" }));
      }, options.timeoutMs);
      // settle once the process exited and its stdout is drained, in whichever order they come
      const maybeDone = (): void => {
        if (exitCode !== undefined && !stdoutOpen) finish(undefined, exitCode);
      };
      if (child.stdout === null) stdoutOpen = false;
      child.stdout?.on("data", (chunk) => {
        if (stdout.length < MAX_OUTPUT) stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
      child.stdout?.on("end", () => {
        stdoutOpen = false;
        maybeDone();
      });
      // Drain stderr so verbose CLI logs can never fill the pipe buffer and stall exit.
      child.stderr?.on("data", () => undefined);
      child.once("error", ((error: Error) => finish(error)) as never);
      child.once("exit", ((code: number | null) => {
        exitCode = code;
        maybeDone();
      }) as never);
      try {
        child.stdin?.end();
      } catch {
        // no stdin
      }
    });
}
