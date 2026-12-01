import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NormalizedEvent } from "@tide/contracts";
import { antigravityQuotaError, antigravityQuotaNotice, parseResetsIn } from "../src/antigravity-quota.ts";
import { ANTIGRAVITY_FLAVOR, createAcpInstance } from "../src/index.ts";
import type { AcpFlavor } from "../src/types.ts";
import { FixtureAgent, loadFixture } from "./fake-agent.ts";

const NOW = 1_000_000;
const NOTICE = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s.";

describe("parseResetsIn", () => {
  it("reads any subset of h/m/s", () => {
    expect(parseResetsIn("Resets in 2h30m0s.")).toBe((2 * 3600 + 30 * 60) * 1000);
    expect(parseResetsIn("Resets in 45m")).toBe(45 * 60_000);
    expect(parseResetsIn("Resets in 12s")).toBe(12_000);
    expect(parseResetsIn("Resets in 1h5s")).toBe(3_605_000);
    expect(parseResetsIn("resets in 3h.")).toBe(3 * 3_600_000);
  });

  it("no span: undefined", () => {
    expect(parseResetsIn("Resets in a while")).toBeUndefined();
    expect(parseResetsIn("no reset here")).toBeUndefined();
  });
});

describe("antigravityQuotaNotice", () => {
  it("the three leads count, with the reset time", () => {
    expect(antigravityQuotaNotice(NOTICE, NOW)).toEqual({ status: "limited", note: NOTICE, resetsAt: NOW + 9_000_000, at: NOW });
    expect(antigravityQuotaNotice("⚠ You have exhausted your quota on this model.", NOW)).toEqual({ status: "limited", note: "⚠ You have exhausted your quota on this model.", at: NOW });
    expect(antigravityQuotaNotice("  ⚠ You have exhausted your capacity on this model. Resets in 5m.\n", NOW)?.resetsAt).toBe(NOW + 300_000);
  });

  it("the model's own prose about quota does not", () => {
    expect(antigravityQuotaNotice("Individual quota reached is what agy prints.", NOW)).toBeUndefined();
    expect(antigravityQuotaNotice(`Here is the fix.\n${NOTICE}`, NOW)).toBeUndefined();
    expect(antigravityQuotaNotice(`${NOTICE} ${"x".repeat(3000)}`, NOW)).toBeUndefined();
    expect(antigravityQuotaNotice("⚠ This API has a quota.", NOW)).toBeUndefined();
  });
});

describe("antigravityQuotaError", () => {
  it("a lead or quota wording in a failed prompt counts", () => {
    expect(antigravityQuotaError("⚠ Individual quota reached. Resets in 1h.", NOW)).toMatchObject({ status: "limited", resetsAt: NOW + 3_600_000 });
    expect(antigravityQuotaError("Internal error: RESOURCE_EXHAUSTED: quota exceeded for model", NOW)).toMatchObject({ status: "limited", note: "Internal error: RESOURCE_EXHAUSTED: quota exceeded for model" });
  });

  it("other errors do not", () => {
    expect(antigravityQuotaError("connection reset", NOW)).toBeUndefined();
  });
});

async function run(fixture: string, flavor?: AcpFlavor): Promise<NormalizedEvent[]> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tide-agy-quota-")));
  const agent = new FixtureAgent(["synthetic/init-config", fixture].flatMap((name) => loadFixture(name, cwd)));
  const instance = createAcpInstance({ command: "fake-agent", home: cwd }, { dataDir: cwd, log: () => undefined }, { spawn: agent.spawn }, flavor);
  const session = await instance.openSession({ threadId: "t1", cwd, mode: "approval-required", interaction: "default", mcpServers: [] });
  const events: NormalizedEvent[] = [];
  for await (const event of session.send({ text: "Refactor the parser" })) events.push(event);
  return events;
}

describe("Antigravity session: a quota notice ends the turn limited", () => {
  it("the notice stays as text, a limited rate limit is reported and the turn fails", async () => {
    const events = await run("synthetic-antigravity/quota-turn", ANTIGRAVITY_FLAVOR);
    const text = events.flatMap((event) => (event.type === "assistant.delta" ? [event.delta] : [])).join("");
    expect(text).toContain("Individual quota reached");
    const usage = events.find((event) => event.type === "usage" && event.rateLimit !== undefined);
    expect(usage).toMatchObject({ type: "usage", rateLimit: { status: "limited", note: NOTICE } });
    expect(usage?.type === "usage" ? usage.rateLimit?.window : "x").toBeUndefined();
    expect(events.at(-1)).toEqual({ type: "settled", status: "error", error: NOTICE });
  });

  it("a quota error from session/prompt also reports the limit", async () => {
    const events = await run("synthetic-antigravity/quota-error", ANTIGRAVITY_FLAVOR);
    expect(events.find((event) => event.type === "usage")).toMatchObject({ rateLimit: { status: "limited" } });
    expect(events.at(-1)).toMatchObject({ type: "settled", status: "error" });
  });

  it("the generic ACP driver keeps today's behaviour", async () => {
    const events = await run("synthetic-antigravity/quota-turn");
    expect(events.some((event) => event.type === "usage" && event.rateLimit !== undefined)).toBe(false);
    expect(events.at(-1)).toEqual({ type: "settled", status: "completed" });
  });
});
