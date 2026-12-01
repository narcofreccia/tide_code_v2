import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RateLimit, UserSettings } from "@tide/contracts";
import type { ReadAntigravityLimitsOptions } from "@tide/driver-acp";
import { describe, expect, it } from "vitest";
import { antigravityLimits, REFRESH_MIN_AGE_MS } from "./antigravityLimits.ts";
import { DriverRegistry } from "./registry.ts";
import { createFakeDriver } from "./testing/fakeDriver.ts";

const WEEKLY: RateLimit = { status: "ok", remainingPct: 66, window: "weekly", windowMins: 10_080, group: "Claude and GPT models", note: "Claude and GPT models · Weekly", at: 0 };

function setup(on: boolean, providers: Record<string, Record<string, unknown>> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tide-agy-limits-"));
  const clock = { t: 1_000 };
  const glassBox: UserSettings["glassBox"] = { limitsInStatusBar: true, readHarnessLogs: true, antigravityLimits: on };
  const settings = { get: () => ({ glassBox }) as UserSettings };
  const reads: ReadAntigravityLimitsOptions[] = [];
  const read = async (options: ReadAntigravityLimitsOptions): Promise<RateLimit[]> => {
    reads.push(options);
    return [{ ...WEEKLY, at: options.now }];
  };
  const hook = antigravityLimits({ settings, providers, dataDir, log: () => undefined, now: () => clock.t, read });
  const registry = new DriverRegistry({ env: { dataDir, log: () => undefined }, now: () => clock.t, extraLimits: hook });
  const agy = createFakeDriver("antigravity");
  const claude = createFakeDriver("claude");
  registry.register(agy.driver);
  registry.register(claude.driver);
  return { registry, clock, glassBox, reads, dataDir, agy };
}

describe("Antigravity limit reading in provider status", () => {
  it("off: never runs agy and reports no windows", async () => {
    const { registry, reads } = setup(false);
    const dtos = await registry.statusAll(true);
    expect(reads).toEqual([]);
    expect(dtos.find((d) => d.id === "antigravity")?.rateLimits).toBeUndefined();
  });

  it("on: merges the reading into the Antigravity instance only, run in a scratch dir with the configured binary and home", async () => {
    const { registry, reads, dataDir } = setup(true, { antigravity: { binaryPath: "/opt/agy", home: "/accounts/agy", env: { FOO: "1" } } });
    const dtos = await registry.statusAll(true);
    expect(dtos.find((d) => d.id === "antigravity")?.rateLimits).toEqual([{ ...WEEKLY, at: 1_000 }]);
    expect(dtos.find((d) => d.id === "claude")?.rateLimits).toBeUndefined();
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ command: "/opt/agy", cwd: join(dataDir, "agy-usage-probe") });
    expect(reads[0]?.env).toMatchObject({ HOME: "/accounts/agy", FOO: "1" });
  });

  it("only a refresh runs agy, at most once a minute; boot and other status calls show the last reading", async () => {
    const { registry, clock, reads } = setup(true);
    expect((await registry.statusAll()).find((d) => d.id === "antigravity")?.rateLimits).toBeUndefined();
    expect(reads).toEqual([]);
    await registry.status("antigravity", true);
    clock.t += 30_000;
    await registry.status("antigravity", true);
    expect(reads).toHaveLength(1);
    clock.t += REFRESH_MIN_AGE_MS;
    await registry.status("antigravity", true);
    expect(reads).toHaveLength(2);
    clock.t += 24 * 60 * 60_000;
    expect((await registry.status("antigravity")).rateLimits).toHaveLength(1);
    expect(reads).toHaveLength(2);
  });

  it("turning it off drops the reading from the next status, even a cached one", async () => {
    const { registry, glassBox, reads } = setup(true);
    expect((await registry.status("antigravity", true)).rateLimits).toHaveLength(1);
    glassBox.antigravityLimits = false;
    expect((await registry.status("antigravity")).rateLimits).toBeUndefined();
    glassBox.antigravityLimits = true;
    expect((await registry.status("antigravity")).rateLimits).toBeUndefined();
    await registry.status("antigravity", true);
    expect(reads).toHaveLength(2);
  });

  it("concurrent status calls share one read; a signed-out instance is not read", async () => {
    const { registry, reads, agy } = setup(true);
    await Promise.all([registry.status("antigravity", true), registry.status("antigravity", true)]);
    expect(reads).toHaveLength(1);
    const other = setup(true);
    other.agy.control.statusResult = { ...other.agy.control.statusResult, loggedIn: false };
    await other.registry.status("antigravity", true);
    expect(other.reads).toEqual([]);
    expect(agy.control.statusResult.kind).toBe("antigravity");
  });
});
