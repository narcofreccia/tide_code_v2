import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RateLimit } from "@tide/contracts";
import { ANTIGRAVITY_PROFILE, agentEnv, readAntigravityLimits, type ReadAntigravityLimitsOptions } from "@tide/driver-acp";
import type { ProviderConfigs } from "../config.ts";
import type { ExtraLimits } from "./registry.ts";

/** A `refresh` status call re-reads only a reading at least this old. */
export const REFRESH_MIN_AGE_MS = 60_000;
/** Cached reading lifetime for non-refresh status calls. */
export const CACHE_TTL_MS = 5 * 60_000;

export interface AntigravityLimitsDeps {
  /** server.json `providers`: the bundled Antigravity instance's binary, env and home */
  providers: ProviderConfigs;
  dataDir: string;
  log: (msg: string, data?: unknown) => void;
  now?: () => number;
  read?: (options: ReadAntigravityLimitsOptions) => Promise<RateLimit[]>;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The registry's `extraLimits` hook for Antigravity limit windows via the official `agy usage --json`
 * subcommand (agy ≥ 1.5.22). Populates on the first status call (including boot warmup), caches for
 * `CACHE_TTL_MS`, and refreshes on explicit `refresh` calls at most once every `REFRESH_MIN_AGE_MS`.
 * Only the bundled instance: settings cannot add a second Antigravity account.
 */
export function antigravityLimits(deps: AntigravityLimitsDeps): ExtraLimits {
  const now = deps.now ?? (() => Date.now());
  const read = deps.read ?? readAntigravityLimits;
  const readings = new Map<string, { at: number; limits: RateLimit[]; retryAfterMs?: number }>();
  const inflight = new Map<string, Promise<RateLimit[]>>();

  return async (entry, refresh) => {
    if (entry.kind !== "antigravity" || entry.id !== "antigravity") return undefined;
    const at = now();
    const last = readings.get(entry.id);
    if (last !== undefined && !(refresh && last.limits.length === 0)) {
      const ttl = refresh ? REFRESH_MIN_AGE_MS : (last.retryAfterMs ?? CACHE_TTL_MS);
      if (at - last.at < ttl) return last.limits;
    }
    const running = inflight.get(entry.id);
    if (running !== undefined) return running;
    const config = deps.providers.antigravity ?? {};
    const command = str(config["binaryPath"]) ?? str(config["command"]) ?? ANTIGRAVITY_PROFILE.command;
    const home = str(config["home"]);
    const env = typeof config["env"] === "object" && config["env"] !== null ? (config["env"] as Record<string, string>) : undefined;
    const cwd = join(deps.dataDir, "agy-usage-probe");
    const work = (async () => {
      try {
        mkdirSync(cwd, { recursive: true });
      } catch {
        // the reader reports a cwd it cannot use
      }
      const limits = await read({
        command,
        env: agentEnv({ command, ...(env ? { env } : {}), ...(home ? { home } : {}) }, { dataDir: deps.dataDir, log: deps.log }),
        cwd,
        now: at,
        ...(refresh ? { retryTimeout: true } : {}),
        log: (message) => deps.log(message),
      });
      if (limits.length > 0) {
        readings.set(entry.id, { at, limits });
        return limits;
      }
      if (last !== undefined && last.limits.length > 0) {
        // Transient empty read (e.g. timeout on wake): keep the last known limits on screen
        // instead of blanking the card, and retry after REFRESH_MIN_AGE_MS.
        readings.set(entry.id, { at, limits: last.limits, retryAfterMs: REFRESH_MIN_AGE_MS });
        return last.limits;
      }
      readings.set(entry.id, { at, limits, retryAfterMs: REFRESH_MIN_AGE_MS });
      return limits;
    })().finally(() => inflight.delete(entry.id));
    inflight.set(entry.id, work);
    return work;
  };
}
