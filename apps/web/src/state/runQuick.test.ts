import { afterEach, describe, expect, it } from "vitest";
import type { RunMove, RunPlan } from "@tide/contracts";
import { closeReview, freePort, isCleanPlan, quickStart, resetRun, retainRunSession, startedText, useRun } from "./run.ts";
import { attachFakeStore, mockRpc, mockStream, modelWith, resetUi } from "../testHarness.ts";
import { useToasts } from "./toast.ts";
import { activeTab, openPreviewTab, setActiveTab, CHANGES_TAB } from "./workbench.ts";
import { RpcCallError } from "@tide/client";
import { plan, planRow, project, REPOS, session, status } from "../components/workbench/run/fixtures.ts";

afterEach(() => {
  resetRun();
  resetUi();
});

const ROWS = [planRow("backend.api", { name: "api", ports: { http: 8000 } }), planRow("frontend.web", { name: "web", ports: { http: 8082 } })];
const move = (patch: Partial<RunMove> = {}): RunMove => ({ key: "frontend.web.http", from: 8081, to: 8082, with: "pos_app.metro.http", inbound: 0, ...patch });

function setup(planned: RunPlan) {
  const fake = attachFakeStore(modelWith({ projects: { p1: project() } }));
  const rpc = mockRpc({
    "run.profiles.get": () => ({ repos: REPOS }),
    "run.plan": () => planned,
    "run.start": () => session({ "backend.api": status("starting"), "frontend.web": status("starting") }, { plan: planned }),
  });
  return { fake, rpc };
}

const toasts = (): string[] => useToasts.getState().toasts.map((t) => t.text);
const started = (rpc: ReturnType<typeof mockRpc>): boolean => rpc.mock.calls.some(([m]) => m === "run.start");

describe("quickStart", () => {
  it("starts a clean plan at once with the saved selection and says which ports moved", async () => {
    const { rpc, fake } = setup(plan(ROWS, { moves: [move()] }));
    expect(await quickStart("p1", "t1")).toBe("started");
    const params = { projectId: "p1", threadId: "t1", selected: ["backend.api", "backend.redis", "frontend.web"], pins: {} };
    expect(rpc).toHaveBeenCalledWith("run.plan", params);
    expect(rpc).toHaveBeenCalledWith("run.start", params);
    expect(toasts()).toEqual(["Started 2 services · web :8081 → :8082"]);
    expect(useRun.getState().review.p1).toBeUndefined();
    expect(useRun.getState().quick.p1).toBeUndefined();
    fake.detach();
  });

  it("opens the plan for review when a moved port has inbound connects", async () => {
    const planned = plan(ROWS, { moves: [move({ inbound: 1 })] });
    const { rpc, fake } = setup(planned);
    expect(await quickStart("p1", "t1")).toBe("review");
    expect(started(rpc)).toBe(false);
    expect(useRun.getState().review.p1).toMatchObject({ plan: planned, threadId: "t1", pins: {} });
    closeReview("p1");
    expect(useRun.getState().review.p1).toBeUndefined();
    fake.detach();
  });

  it("opens the plan for review when it is blocked", async () => {
    const { rpc, fake } = setup(plan(ROWS, { status: "blocked", moves: [], conflicts: [{ key: "frontend.web.http", port: 8081, with: "external pid 9 (node)", reason: "fixed", pid: 9 }] }));
    expect(await quickStart("p1")).toBe("review");
    expect(started(rpc)).toBe(false);
    fake.detach();
  });

  it("always reviews on a server that does not report moves", async () => {
    const { rpc, fake } = setup(plan(ROWS));
    expect(await quickStart("p1")).toBe("review");
    expect(started(rpc)).toBe(false);
    fake.detach();
  });

  it("says empty when nothing is selected", async () => {
    const fake = attachFakeStore(modelWith({ projects: { p1: project({ runStack: { selected: [], pins: {} } }) } }));
    const rpc = mockRpc({ "run.profiles.get": () => ({ repos: REPOS }) });
    expect(await quickStart("p1")).toBe("empty");
    expect(rpc).not.toHaveBeenCalledWith("run.plan", expect.anything());
    fake.detach();
  });

  it("clean-plan rule and toast text", () => {
    expect(isCleanPlan(plan(ROWS, { moves: [] }))).toBe(true);
    expect(isCleanPlan(plan([planRow("a.x", { blocked: "no" })], { moves: [] }))).toBe(false);
    const moves = [move(), move({ key: "backend.api.http", from: 8000, to: 8001 }), move({ key: "x.y.http" }), move({ key: "x.z.http" })];
    expect(startedText(plan([ROWS[0]!, planRow("frontend.web", { name: "web", blocked: "taken" })], { moves }))).toBe("Started 1 service · web :8081 → :8082, api :8000 → :8001 +2 more");
  });
});

describe("preview after a quick start", () => {
  it("opens the frontend once it is up (not the API that came first), and only once", async () => {
    const { streams } = mockStream();
    const { fake } = setup(plan(ROWS, { moves: [] }));
    const release = retainRunSession("p1");
    expect(await quickStart("p1", "t1")).toBe("started");
    const push = (key: string, state: "running" | "starting", ports: Record<string, number> = {}): void =>
      streams[0]?.push({ kind: "service", key, status: status(state, { ports }) });
    push("backend.api", "running", { http: 8000 });
    expect(activeTab("t1")).toEqual(CHANGES_TAB);
    push("frontend.web", "running", { http: 8082 });
    expect(activeTab("t1")).toEqual({ kind: "preview", url: "http://localhost:8082" });
    setActiveTab("t1", CHANGES_TAB);
    push("frontend.web", "running", { http: 8082 });
    expect(activeTab("t1")).toEqual(CHANGES_TAB);
    release();
    fake.detach();
  });

  it("leaves a thread that already has a preview tab alone", async () => {
    const { streams } = mockStream();
    const { fake } = setup(plan(ROWS, { moves: [] }));
    const release = retainRunSession("p1");
    openPreviewTab("t1", "http://localhost:3000");
    await quickStart("p1", "t1");
    streams[0]?.push({ kind: "service", key: "frontend.web", status: status("running", { ports: { http: 8082 } }) });
    expect(activeTab("t1")).toEqual({ kind: "preview", url: "http://localhost:3000" });
    release();
    fake.detach();
  });
});

describe("freePort", () => {
  it("returns what the server stopped and toasts a refusal", async () => {
    attachFakeStore(modelWith({ projects: { p1: project() } }));
    const rpc = mockRpc({ "run.freePort": () => ({ stopped: true }) });
    expect(await freePort("p1", 8081)).toBe(true);
    expect(rpc).toHaveBeenCalledWith("run.freePort", { projectId: "p1", port: 8081 });
    mockRpc({
      "run.freePort": () => {
        throw new RpcCallError({ code: "conflict", message: "that is the Tide server" });
      },
    });
    expect(await freePort("p1", 3777)).toBe(false);
    expect(toasts()).toEqual(["Could not free :3777: that is the Tide server"]);
  });
});
