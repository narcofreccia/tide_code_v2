import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RateLimit } from "@tide/contracts";
import { ANTIGRAVITY_PROFILE, agentEnv, readAntigravityLimits, type ReadAntigravityLimitsOptions } from "@tide/driver-acp";
import type { ProviderConfigs } from "../config.ts";
import type { SettingsStore } from "../settings.ts";
import type { ExtraLimits } from "./registry.ts";

/** A `refresh` status call re-reads only a reading at least this old. */
export const REFRESH_MIN_AGE_MS = 60_000;

export interface AntigravityLimitsDeps {
  settings: Pick<SettingsStore, "get">;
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
 * The registry's `extraLimits` hook for the opt-in Antigravity `/usage` reading
 * (`glassBox.antigravityLimits`). Off: never spawns and drops what it read. On: reads only on a
 * `refresh` status call (the Usage page's Refresh, or turning the setting on), at most once a
 * minute; every other status call, boot included, shows the last reading without running agy. Only the bundled instance: settings cannot add a
 * second Antigravity account.
 */
export function antigravityLimits(deps: AntigravityLimitsDeps): ExtraLimits {
  const now = deps.now ?? (() => Date.now());
  const read = deps.read ?? readAntigravityLimits;
  const readings = new Map<string, { at: number; limits: RateLimit[] }>();
  const inflight = new Map<string, Promise<RateLimit[]>>();

  return async (entry, refresh) => {
    if (entry.kind !== "antigravity" || entry.id !== "antigravity") return undefined;
    if (deps.settings.get().glassBox.antigravityLimits !== true) {
      readings.delete(entry.id);
      return undefined;
    }
    const at = now();
    const last = readings.get(entry.id);
    // only a refresh (the Usage page's button, or turning the setting on) runs agy; anything else shows the last reading
    if (!refresh) return last?.limits;
    if (last !== undefined && at - last.at < REFRESH_MIN_AGE_MS) return last.limits;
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
        log: (message) => deps.log(message),
      });
      // the setting may have been turned off while agy ran
      if (deps.settings.get().glassBox.antigravityLimits === true) readings.set(entry.id, { at, limits });
      return limits;
    })().finally(() => inflight.delete(entry.id));
    inflight.set(entry.id, work);
    return work;
  };
}
