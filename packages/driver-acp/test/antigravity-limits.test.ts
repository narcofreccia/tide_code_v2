import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityLimitsLatch, readAntigravityLimits, resetAntigravityLimitsLatch, spawnRunner, USAGE_ARGS, type UsageRunner } from "../src/antigravity-limits.ts";
import { FakeChild } from "./fake-agent.ts";

const SAMPLE = readFileSync(join(import.meta.dirname, "fixtures", "antigravity-1.5", "usage.json"), "utf8");
const NOW = 1_764_000_000_000;

function runner(stdout: string): UsageRunner & { calls: { command: string; args: string[]; cwd: string }[] } {
  const calls: { command: string; args: string[]; cwd: string }[] = [];
  const run = (async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    return { stdout, code: 0 };
  }) as UsageRunner & { calls: typeof calls };
  run.calls = calls;
  return run;
}

function read(run: UsageRunner, log?: (message: string) => void, retryTimeout?: boolean) {
  return readAntigravityLimits({
    command: "agy",
    env: {},
    cwd: "/data/agy-usage-probe",
    now: NOW,
    run,
    ...(retryTimeout ? { retryTimeout } : {}),
    ...(log ? { log } : {}),
  });
}

interface Sample {
  status: string;
  num_turns: number;
  usage: Record<string, number>;
  command?: { name: string; data: { groups: { buckets: { remaining_fraction: number; window: string }[] }[] } };
}

function mutate(change: (json: Sample) => void): string {
  const json = JSON.parse(SAMPLE) as Sample;
  change(json);
  return JSON.stringify(json);
}

afterEach(() => resetAntigravityLimitsLatch());

describe("readAntigravityLimits (agy ≥ 1.5.22 usage --json)", () => {
  it("maps every bucket to a grouped window", async () => {
    const run = runner(SAMPLE);
    const limits = await read(run);
    expect(run.calls).toEqual([{ command: "agy", args: ["usage", "--json"], cwd: "/data/agy-usage-probe" }]);
    expect(limits).toHaveLength(4);
    expect(limits[0]).toEqual({ status: "ok", remainingPct: 100, resetsAt: Date.parse("2026-12-08T09:49:10Z"), note: "Gemini Models · Weekly Limit Remaining", window: "weekly", windowMins: 10_080, group: "Gemini Models", at: NOW });
    expect(limits[1]).toMatchObject({ window: "session", windowMins: 300, group: "Gemini Models", note: "Gemini Models · Five Hour Limit Remaining" });
    expect(limits[2]).toMatchObject({ window: "weekly", group: "Claude and GPT models", note: "You have used some of your weekly limit, it will fully refresh in 3 days, 23 hours." });
    expect(limits[2]?.remainingPct).toBeCloseTo(65.67, 1);
    // a full 5h bucket resets at the epoch: no reset
    expect(limits[3]).toMatchObject({ window: "session", group: "Claude and GPT models", remainingPct: 100 });
    expect(limits[3]).not.toHaveProperty("resetsAt");
    expect(antigravityLimitsLatch()).toBeUndefined();
  });

  it("an empty bucket is limited; unknown windows are skipped", async () => {
    const limits = await read(
      runner(
        mutate((json) => {
          const buckets = json.command?.data.groups[0]?.buckets ?? [];
          buckets[0]!.remaining_fraction = 0;
          buckets[1]!.window = "monthly";
        }),
      ),
    );
    expect(limits).toHaveLength(3);
    expect(limits[0]).toMatchObject({ status: "limited", remainingPct: 0, group: "Gemini Models" });
  });
});

describe("safety latch", () => {
  const cases: [string, string][] = [
    ["a model turn ran", mutate((json) => (json.num_turns = 1))],
    ["tokens were spent", mutate((json) => (json.usage.output_tokens = 12))],
    ["another command answered", mutate((json) => (json.command!.name = "prompt"))],
    ["no command block", mutate((json) => delete json.command)],
    ["not JSON", "Sure! Here is how to check your usage…"],
    ["an error status", mutate((json) => (json.status = "ERROR"))],
  ];
  for (const [name, stdout] of cases) {
    it(`${name}: nothing is reported and agy is never run again`, async () => {
      const logs: string[] = [];
      const run = runner(stdout);
      expect(await read(run, (m) => logs.push(m))).toEqual([]);
      expect(antigravityLimitsLatch()).toBeDefined();
      expect(await read(run, (m) => logs.push(m))).toEqual([]);
      expect(await read(runner(SAMPLE))).toEqual([]);
      expect(run.calls).toHaveLength(1);
      expect(logs).toHaveLength(1);
    });
  }

  it("agy not found latches too and ignores retryTimeout", async () => {
    const run: UsageRunner = async () => {
      throw Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    };
    expect(await read(run)).toEqual([]);
    expect(antigravityLimitsLatch()).toBe("agy not found");
    expect(await read(runner(SAMPLE), undefined, true)).toEqual([]);
    expect(antigravityLimitsLatch()).toBe("agy not found");
  });

  it("a timeout after a verified read is transient and does not latch", async () => {
    const logs: string[] = [];
    expect(await read(runner(SAMPLE))).toHaveLength(4);
    const timeoutRun: UsageRunner = async () => {
      throw Object.assign(new Error("timeout: agy usage --json ran past 25000 ms"), { code: "ETIMEDOUT" });
    };
    expect(await read(timeoutRun, (m) => logs.push(m))).toEqual([]);
    expect(antigravityLimitsLatch()).toBeUndefined();
    expect(logs[0]).toMatch(/timed out \(will retry\)/);
    expect(await read(runner(SAMPLE))).toHaveLength(4);
  });

  it("an unverified first-run timeout pauses background reads until retryTimeout clears it", async () => {
    const timeoutRun: UsageRunner = async () => {
      throw Object.assign(new Error("timeout: agy usage --json ran past 25000 ms"), { code: "ETIMEDOUT" });
    };
    expect(await read(timeoutRun)).toEqual([]);
    expect(antigravityLimitsLatch()).toMatch(/^timeout:/);

    // Background read stays paused
    const ok = runner(SAMPLE);
    expect(await read(ok)).toEqual([]);
    expect(ok.calls).toHaveLength(0);

    // Explicit Refresh (`retryTimeout: true`) retries and recovers
    expect(await read(ok, undefined, true)).toHaveLength(4);
    expect(ok.calls).toHaveLength(1);
    expect(antigravityLimitsLatch()).toBeUndefined();
  });
});

describe("spawnRunner", () => {
  it("collects stdout until exit, drains stderr, closes stdin, and passes the args through", async () => {
    const child = new FakeChild();
    const spawned: { command: string; args: string[]; cwd: string }[] = [];
    const run = spawnRunner((command, args, options) => {
      spawned.push({ command, args, cwd: options.cwd });
      return child;
    });
    const pending = run("agy", [...USAGE_ARGS], { cwd: "/scratch", env: {}, timeoutMs: 25_000 });
    expect(child.stderr.listenerCount("data")).toBeGreaterThan(0);
    child.print(SAMPLE.slice(0, 50));
    child.exit(0);
    child.print(SAMPLE.slice(50));
    child.stdout.emit("end");
    await expect(pending).resolves.toEqual({ stdout: SAMPLE, code: 0 });
    expect(child.stdinEnded).toBe(true);
    expect(spawned).toEqual([{ command: "agy", args: [...USAGE_ARGS], cwd: "/scratch" }]);
  });

  it("a spawn error rejects", async () => {
    const child = new FakeChild();
    const pending = spawnRunner(() => child)("agy", [], { cwd: "/scratch", env: {}, timeoutMs: 25_000 });
    child.fail(Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
    await expect(pending).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a timeout kills the child and rejects with ETIMEDOUT", async () => {
    const child = new FakeChild();
    const pending = spawnRunner(() => child)("agy", [...USAGE_ARGS], { cwd: "/scratch", env: {}, timeoutMs: 10 });
    await expect(pending).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(child.signals).toEqual(["SIGKILL"]);
  });
});
