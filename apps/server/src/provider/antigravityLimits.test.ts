import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RateLimit } from "@tide/contracts";
import type { ReadAntigravityLimitsOptions } from "@tide/driver-acp";
import { describe, expect, it } from "vitest";
import { antigravityLimits, CACHE_TTL_MS, REFRESH_MIN_AGE_MS } from "./antigravityLimits.ts";
import { DriverRegistry } from "./registry.ts";
import { createFakeDriver } from "./testing/fakeDriver.ts";

const WEEKLY: RateLimit = { status: "ok", remainingPct: 66, window: "weekly", windowMins: 10_080, group: "Claude and GPT models", note: "Claude and GPT models · Weekly", at: 0 };

function setup(providers: Record<string, Record<string, unknown>> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tide-agy-limits-"));
  const clock = { t: 1_000 };
  const reads: ReadAntigravityLimitsOptions[] = [];
  const read = async (options: ReadAntigravityLimitsOptions): Promise<RateLimit[]> => {
    reads.push(options);
    return [{ ...WEEKLY, at: options.now }];
  };
  const hook = antigravityLimits({ providers, dataDir, log: () => undefined, now: () => clock.t, read });
  const registry = new DriverRegistry({ env: { dataDir, log: () => undefined }, now: () => clock.t, extraLimits: hook });
  const agy = createFakeDriver("antigravity");
  const claude = createFakeDriver("claude");
  registry.register(agy.driver);
  registry.register(claude.driver);
  return { registry, clock, reads, dataDir, agy };
}

describe("Antigravity limit reading in provider status", () => {
  it("merges the reading into the Antigravity instance only, run in a scratch dir with the configured binary and home", async () => {
    const { registry, reads, dataDir } = setup({ antigravity: { binaryPath: "/opt/agy", home: "/accounts/agy", env: { FOO: "1" } } });
    const dtos = await registry.statusAll();
    expect(dtos.find((d) => d.id === "antigravity")?.rateLimits).toEqual([{ ...WEEKLY, at: 1_000 }]);
    expect(dtos.find((d) => d.id === "claude")?.rateLimits).toBeUndefined();
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ command: "/opt/agy", cwd: join(dataDir, "agy-usage-probe") });
    expect(reads[0]?.env).toMatchObject({ HOME: "/accounts/agy", FOO: "1" });
  });

  it("populates on first status, caches for CACHE_TTL_MS, and rate-limits explicit refresh to REFRESH_MIN_AGE_MS", async () => {
    const { registry, clock, reads } = setup();
    expect((await registry.statusAll()).find((d) => d.id === "antigravity")?.rateLimits).toHaveLength(1);
    expect(reads).toHaveLength(1);

    // Within 60s, even an explicit refresh reuses the cached reading
    clock.t += 30_000;
    await registry.status("antigravity", true);
    expect(reads).toHaveLength(1);

    // After 60s, explicit refresh re-reads
    clock.t += REFRESH_MIN_AGE_MS;
    await registry.status("antigravity", true);
    expect(reads).toHaveLength(2);

    // Non-refresh stays cached until CACHE_TTL_MS elapses
    clock.t += CACHE_TTL_MS - 1;
    expect((await registry.status("antigravity")).rateLimits).toHaveLength(1);
    expect(reads).toHaveLength(2);

    clock.t += 1;
    expect((await registry.status("antigravity")).rateLimits).toHaveLength(1);
    expect(reads).toHaveLength(3);
  });

  it("concurrent status calls share one read; a signed-out instance is not read", async () => {
    const { registry, reads, agy } = setup();
    await Promise.all([registry.status("antigravity", true), registry.status("antigravity", true)]);
    expect(reads).toHaveLength(1);
    const other = setup();
    other.agy.control.statusResult = { ...other.agy.control.statusResult, loggedIn: false };
    await other.registry.status("antigravity", true);
    expect(other.reads).toEqual([]);
    expect(agy.control.statusResult.kind).toBe("antigravity");
  });

  it("keeps the last known limits when a later read returns empty, and retries after REFRESH_MIN_AGE_MS", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tide-agy-limits-"));
    const clock = { t: 1_000 };
    const reads: ReadAntigravityLimitsOptions[] = [];
    let failNext = false;
    const read = async (options: ReadAntigravityLimitsOptions): Promise<RateLimit[]> => {
      reads.push(options);
      return failNext ? [] : [{ ...WEEKLY, at: options.now }];
    };
    const hook = antigravityLimits({ providers: {}, dataDir, log: () => undefined, now: () => clock.t, read });
    const registry = new DriverRegistry({ env: { dataDir, log: () => undefined }, now: () => clock.t, extraLimits: hook });
    registry.register(createFakeDriver("antigravity").driver);

    expect((await registry.status("antigravity")).rateLimits).toEqual([{ ...WEEKLY, at: 1_000 }]);

    // After CACHE_TTL_MS, a transient empty read keeps the last known card instead of blanking it
    clock.t += CACHE_TTL_MS;
    failNext = true;
    expect((await registry.status("antigravity")).rateLimits).toEqual([{ ...WEEKLY, at: 1_000 }]);
    expect(reads).toHaveLength(2);

    // Retries after REFRESH_MIN_AGE_MS (not a full CACHE_TTL_MS) and updates once healthy
    clock.t += REFRESH_MIN_AGE_MS;
    failNext = false;
    expect((await registry.status("antigravity")).rateLimits).toEqual([{ ...WEEKLY, at: 1_000 + CACHE_TTL_MS + REFRESH_MIN_AGE_MS }]);
    expect(reads).toHaveLength(3);
  });

  it("explicit refresh retries immediately with retryTimeout when no limits have been read yet", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tide-agy-limits-"));
    const clock = { t: 1_000 };
    const reads: ReadAntigravityLimitsOptions[] = [];
    let ok = false;
    const read = async (options: ReadAntigravityLimitsOptions): Promise<RateLimit[]> => {
      reads.push(options);
      return ok ? [{ ...WEEKLY, at: options.now }] : [];
    };
    const hook = antigravityLimits({ providers: {}, dataDir, log: () => undefined, now: () => clock.t, read });
    const registry = new DriverRegistry({ env: { dataDir, log: () => undefined }, now: () => clock.t, extraLimits: hook });
    registry.register(createFakeDriver("antigravity").driver);

    expect((await registry.status("antigravity")).rateLimits).toBeUndefined();
    expect(reads[0]?.retryTimeout).toBeUndefined();

    // 5 seconds later (well under REFRESH_MIN_AGE_MS), explicit Refresh retries with retryTimeout
    clock.t += 5_000;
    ok = true;
    expect((await registry.status("antigravity", true)).rateLimits).toEqual([{ ...WEEKLY, at: 6_000 }]);
    expect(reads).toHaveLength(2);
    expect(reads[1]?.retryTimeout).toBe(true);
  });
});
