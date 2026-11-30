import { afterEach, describe, expect, it } from "vitest";
import { isCleanPlan, resetRun, retainRunSession, startStack, useRun } from "./run.ts";
import { heldCheckouts, setCheckout, startService, switchedText, useRunCheckouts, withCheckout } from "./runCheckouts.ts";
import { attachFakeStore, makeThread, mockRpc, mockStream, modelWith, resetUi } from "../testHarness.ts";
import { openPreviewTab } from "./workbench.ts";
import { plan, planRow, project, REPOS, session, status } from "../components/workbench/run/fixtures.ts";

afterEach(() => {
  resetRun();
  resetUi();
});

const SWITCH = { repoId: "l1", from: { path: "/src/frontend", branch: "main" }, to: { path: "/wt/x", branch: "feat/x" }, keys: ["frontend.web"] };

describe("withCheckout / setCheckout", () => {
  it("removes the entry and drops an empty map", () => {
    expect(withCheckout({ l1: { kind: "branch", branch: "x" } }, "l1", undefined)).toBeUndefined();
    expect(withCheckout({ l1: { kind: "branch", branch: "x" }, root: { kind: "path", path: "/a" } }, "l1", undefined)).toEqual({ root: { kind: "path", path: "/a" } });
    expect(withCheckout(undefined, "l1", { kind: "path", path: "/b" })).toEqual({ l1: { kind: "path", path: "/b" } });
  });

  it("setCheckout(undefined) saves the stack without a checkouts map", async () => {
    const runStack = { selected: ["backend.api"], pins: { "backend.api.http": 9000 }, checkouts: { l1: { kind: "branch" as const, branch: "feat/x" } } };
    const fake = attachFakeStore(modelWith({ projects: { p1: project({ runStack }) } }));
    mockRpc({ "run.profiles.get": () => ({ repos: REPOS }) });
    await setCheckout("p1", "l1", undefined);
    expect(fake.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "project.runStack.set", runStack: { selected: ["backend.api"], pins: { "backend.api.http": 9000 } } }),
    );
    fake.detach();
  });
});

describe("heldCheckouts / startService", () => {
  const rows = [planRow("backend.api"), planRow("frontend.web", { repoId: "l1" })];

  it("holds each running repo where the session runs it and leaves the switched one alone", () => {
    const fake = attachFakeStore(modelWith({ projects: { p1: project() } }));
    const live = session(
      { "backend.api": status("running"), "frontend.web": status("running") },
      { plan: plan(rows), worktree: { threadId: "t2", path: "/wt/t2", branch: "tide/t2" }, checkouts: { root: { path: "/wt/t2", branch: "tide/t2" } } },
    );
    const stored = { l1: { kind: "branch" as const, branch: "feat/x" } };
    // the link runs from its main path (no entry), whatever is stored
    expect(heldCheckouts("p1", live, stored)).toEqual({ root: { kind: "path", path: "/wt/t2" } });
    expect(heldCheckouts("p1", live, stored, "l1")).toEqual({ ...stored, root: { kind: "path", path: "/wt/t2" } });
    expect(heldCheckouts("p1", undefined, stored)).toEqual(stored);
    fake.detach();
  });

  it("starts one service without moving a running repo to the calling thread", async () => {
    const fake = attachFakeStore(modelWith({ projects: { p1: project() }, threads: { t1: makeThread("t1") } }));
    const rpc = mockRpc({ "run.start": () => session({}) });
    await startService("p1", "backend.redis", "t1");
    expect(rpc).toHaveBeenLastCalledWith("run.start", { projectId: "p1", threadId: "t1", selected: ["backend.redis"] });
    useRun.setState({ sessions: { p1: session({ "backend.api": status("running") }, { plan: plan(rows) }) } });
    await startService("p1", "backend.redis", "t1");
    expect(rpc).toHaveBeenLastCalledWith("run.start", {
      projectId: "p1",
      threadId: "t1",
      selected: ["backend.redis"],
      checkouts: { root: { kind: "path", path: "/src/backend" } },
    });
    fake.detach();
  });
});

describe("switches", () => {
  it("a plan that moves a running repo is not clean", () => {
    const ok = plan([planRow("frontend.web")], { moves: [] });
    expect(isCleanPlan(ok)).toBe(true);
    expect(isCleanPlan({ ...ok, switches: [SWITCH] })).toBe(false);
  });

  it("says which repo moved and what restarted", () => {
    expect(switchedText("p1", plan([planRow("frontend.web", { name: "web" })], { switches: [SWITCH] }))).toBe("l1 → feat/x · restarting web");
    expect(switchedText("p1", plan([]))).toBeUndefined();
  });

  it("reloads the thread's preview once when the switched service is up again", async () => {
    const fake = attachFakeStore(modelWith({ projects: { p1: project() }, threads: { t1: makeThread("t1") } }));
    const { streams } = mockStream();
    const started = session({ "frontend.web": status("running", { since: 1, ports: { http: 8081 } }) }, {
      plan: plan([planRow("frontend.web")], { switches: [SWITCH], plannedAt: 10 }),
    });
    mockRpc({ "run.start": () => started });
    openPreviewTab("t1", "http://localhost:8081");
    const release = retainRunSession("p1");
    const push = (chunk: unknown): void => streams.find((s) => s.method === "run.subscribe")?.push(chunk);
    const reloads = (): number => useRunCheckouts.getState().previewReloads.t1 ?? 0;

    await startStack("p1", { checkouts: { l1: { kind: "branch", branch: "feat/x" } } });
    // the old process (status from before the plan) does not count
    expect(reloads()).toBe(0);
    push({ kind: "status", key: "frontend.web", status: status("starting", { since: 11, ports: { http: 8081 } }) });
    expect(reloads()).toBe(0);
    push({ kind: "status", key: "frontend.web", status: status("ready", { since: 12, ports: { http: 8081 } }) });
    expect(reloads()).toBe(1);
    push({ kind: "status", key: "frontend.web", status: status("ready", { since: 13, ports: { http: 8081 } }) });
    expect(reloads()).toBe(1);
    release();
    fake.detach();
  });
});
