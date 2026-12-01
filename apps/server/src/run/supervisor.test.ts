import { describe, expect, it } from "vitest";
import type { ReadModel, RunRepo, RunService, RunSessionChunk } from "@tide/contracts";
import type { HostListener, ListeningPort } from "../workspace/ports.ts";
import { fakeBackend } from "../workspace/pty/fakeBackend.ts";
import type { TreeSignal } from "../workspace/pty/killTree.ts";
import { PtyManager } from "../workspace/pty/manager.ts";
import type { CheckoutResolver } from "./checkouts.ts";
import { DEPS_MISSING, RunSupervisor } from "./supervisor.ts";

/** Manual clock shared by the pty command delay and the supervisor's sleeps. */
function clock() {
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const schedule = (fn: () => void, ms: number): (() => void) => {
    const t = { at: now + ms, fn };
    timers.push(t);
    return () => {
      timers = timers.filter((x) => x !== t);
    };
  };
  return {
    now: () => now,
    schedule,
    sleep: (ms: number) => new Promise<void>((resolve) => void schedule(resolve, ms)),
    flush,
    /** advances in steps so timers registered by a fired timer (poll loops) run at their own time */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        now = next.at;
        timers = timers.filter((t) => t !== next);
        next.fn();
      }
      now = end;
      await flush();
    },
  };
}

const svc = (id: string, over: Partial<RunService> = {}): RunService => ({
  id,
  name: id,
  command: `run-${id}`,
  listens: [],
  connects: [],
  env: {},
  readiness: { kind: "none" },
  ...over,
});
const repo = (repoKey: string, services: RunService[]): RunRepo => ({
  repoId: repoKey === "backend" ? "root" : repoKey,
  repoKey,
  path: `/src/${repoKey}`,
  label: repoKey,
  stale: false,
  profile: { version: 1, repoKey, services, source: "manifest", manifestHash: "h", generatedAt: 0, warnings: [] },
});

interface SetupOptions {
  threads?: Record<string, { projectId: string; worktreePath?: string; branch?: string }>;
  exists?: (path: string) => Promise<boolean>;
  provision?: (sourceRoot: string, worktreePath: string) => Promise<unknown>;
  checkouts?: CheckoutResolver;
  links?: { id: string; path: string; label: string }[];
}

/** Repos moved to the checkouts the supervisor asks for. */
const atPaths = (repos: RunRepo[], paths: Record<string, string> | undefined): RunRepo[] =>
  paths === undefined ? repos : repos.map((r) => (paths[r.repoId] !== undefined ? { ...r, path: paths[r.repoId] as string } : r));

function setup(repos: RunRepo[], opts: SetupOptions = {}) {
  const c = clock();
  const fake = fakeBackend();
  const ptys = new PtyManager({ backend: fake.backend, schedule: c.schedule, sleep: c.sleep, children: async () => [1] });
  const state = { listeners: [] as HostListener[], owned: [] as ListeningPort[], listCalls: [] as { pids: number[]; fresh: boolean | undefined }[] };
  const killed: [number, TreeSignal][] = [];
  const alivePids = new Set<number>();
  const model = { projects: { p1: { id: "p1", title: "P", rootPath: "/src/backend", createdAt: 0, updatedAt: 0, ...(opts.links !== undefined ? { links: opts.links } : {}) } }, threads: opts.threads ?? {} } as unknown as ReadModel;
  const rootPaths: (string | undefined)[] = [];
  const provisioned: [string, string][] = [];
  const sup = new RunSupervisor({
    ptys,
    ports: {
      list: async (pids, options) => {
        state.listCalls.push({ pids, fresh: options?.fresh });
        return state.owned;
      },
      listeners: async () => state.listeners,
    },
    profilesFor: async (_projectId, paths) => {
      rootPaths.push(paths?.["root"]);
      return atPaths(repos, paths);
    },
    ...(opts.checkouts !== undefined ? { checkouts: opts.checkouts } : {}),
    ...(opts.exists !== undefined ? { exists: opts.exists } : {}),
    provision:
      opts.provision ??
      (async (sourceRoot, worktreePath) => {
        provisioned.push([sourceRoot, worktreePath]);
      }),
    model: () => model,
    now: c.now,
    sleep: c.sleep,
    host: () => "10.0.0.2",
    killPid: async (pid, signal) => {
      killed.push([pid, signal]);
      alivePids.delete(pid);
    },
    pidAlive: (pid) => alivePids.has(pid),
    realpath: async (p) => p,
  });
  const chunks: RunSessionChunk[] = [];
  sup.subscribe("p1", (chunk) => chunks.push(chunk));
  const settle = async (): Promise<void> => {
    await c.flush();
    await sup.drain();
    await c.flush();
  };
  return { c, fake, ptys, sup, state, chunks, killed, alivePids, model, settle, rootPaths, provisioned };
}

const stateOf = (sup: RunSupervisor, key: string) => sup.get("p1")?.services[key];

describe("RunSupervisor", () => {
  it("creates one run-owned terminal per service with the rendered env and command", async () => {
    const api = svc("api", { command: "uvicorn app:app --port 8000", listens: [{ name: "http", port: 8000, how: "flag", flag: "--port" }], env: { DEBUG: "1" } });
    const web = svc("web", { command: "pnpm dev", connects: [{ env: "VITE_API_URL", to: "backend.api", template: "http://${host}:${port}" }] });
    const t = setup([repo("backend", [api]), repo("frontend", [web])]);
    t.state.listeners = [{ port: 8000, pid: 9, command: "python", cwd: "/elsewhere" }];
    const session = await t.sup.start("p1");
    await t.settle();
    expect(Object.keys(session.services)).toEqual(["backend.api", "frontend.web"]);
    expect(t.fake.handles).toHaveLength(2);
    const [apiPty, webPty] = t.fake.handles;
    expect(apiPty?.spec.cwd).toBe("/src/backend");
    expect(apiPty?.spec.env["DEBUG"]).toBe("1");
    expect(webPty?.spec.env["VITE_API_URL"]).toBe("http://10.0.0.2:8001");
    expect(t.ptys.list("run:p1").map((p) => p.label)).toEqual(["api", "web"]);
    await t.c.advance(300);
    expect(apiPty?.written).toEqual([" uvicorn app:app --port 8001; exit\n"]);
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "starting", pid: apiPty?.pid, ports: { http: 8001 } });
  });

  it("starts a service only after its dependency is up", async () => {
    const t = setup([repo("backend", [svc("celery", { dependsOn: ["redis"] }), svc("redis")])]);
    await t.sup.start("p1");
    await t.settle();
    expect(t.fake.handles.map((h) => h.spec.env["TIDE_RUN_PROJECT_ID"])).toEqual(["p1"]);
    expect(stateOf(t.sup, "backend.celery")).toMatchObject({ state: "starting", reason: "waiting for backend.redis" });
    await t.c.advance(2000);
    await t.settle();
    expect(stateOf(t.sup, "backend.redis")?.state).toBe("running");
    expect(t.fake.handles).toHaveLength(2);
    expect(stateOf(t.sup, "backend.celery")?.reason).toBeUndefined();
  });

  it("fails a dependent when its dependency fails", async () => {
    const t = setup([repo("backend", [svc("redis"), svc("celery", { dependsOn: ["redis"] })])]);
    await t.sup.start("p1");
    await t.settle();
    t.fake.handles[0]?.exit(1);
    await t.settle();
    expect(stateOf(t.sup, "backend.redis")).toMatchObject({ state: "failed", reason: "exited with code 1", exit: { code: 1 } });
    expect(stateOf(t.sup, "backend.celery")).toMatchObject({ state: "failed", reason: "dependency backend.redis failed" });
    expect(t.fake.handles).toHaveLength(1);
  });

  it("becomes ready when the log pattern appears", async () => {
    const t = setup([repo("frontend", [svc("web", { readiness: { kind: "log", pattern: "ready in \\d+" } })])]);
    await t.sup.start("p1");
    await t.settle();
    t.fake.handles[0]?.data("VITE v6 \x1b[1mready\x1b[22m in ");
    expect(stateOf(t.sup, "frontend.web")?.state).toBe("starting");
    t.fake.handles[0]?.data("312 ms");
    expect(stateOf(t.sup, "frontend.web")?.state).toBe("ready");
  });

  it("becomes ready when the assigned port shows up under the terminal", async () => {
    const t = setup([repo("backend", [svc("api", { listens: [{ name: "http", port: 8000, how: "env", envVar: "PORT" }], readiness: { kind: "port" } })])]);
    await t.sup.start("p1");
    await t.settle();
    await t.c.advance(1000);
    expect(stateOf(t.sup, "backend.api")?.state).toBe("starting");
    expect(t.state.listCalls).toEqual([{ pids: [t.fake.handles[0]?.pid], fresh: true }]);
    t.state.owned = [{ port: 8000, pid: 5, command: "python", url: "http://127.0.0.1:8000" }];
    await t.c.advance(1000);
    expect(stateOf(t.sup, "backend.api")?.state).toBe("ready");
  });

  it("fails with timeout after 60 s without readiness and keeps the process", async () => {
    const t = setup([repo("backend", [svc("api", { readiness: { kind: "log", pattern: "never" } })])]);
    await t.sup.start("p1");
    await t.settle();
    await t.c.advance(60_000);
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "failed", reason: "timeout" });
    expect(t.fake.handles[0]?.signals).toEqual([]);
    expect(t.ptys.alive(stateOf(t.sup, "backend.api")?.ptyId ?? "")).toBe(true);
  });

  it("stops with SIGINT, SIGTERM, SIGKILL 3 s apart, then drops the session", async () => {
    const t = setup([repo("backend", [svc("api")])]);
    await t.sup.start("p1");
    await t.settle();
    const stopping = t.sup.stop("p1");
    await t.c.advance(0);
    expect(t.fake.handles[0]?.signals).toEqual(["SIGINT"]);
    await t.c.advance(3000);
    expect(t.fake.handles[0]?.signals).toEqual(["SIGINT", "SIGTERM"]);
    await t.c.advance(3000);
    await stopping;
    expect(t.fake.handles[0]?.signals).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
    expect(t.sup.get("p1")).toBeUndefined();
    const tail = t.chunks.slice(-2);
    expect(tail[0]).toMatchObject({ kind: "service", key: "backend.api", status: { state: "exited", exit: { signal: "SIGKILL" } } });
    expect(tail[1]).toEqual({ kind: "ended" });
  });

  it("streams an exit after the service ran", async () => {
    const t = setup([repo("backend", [svc("api")])]);
    await t.sup.start("p1");
    await t.settle();
    await t.c.advance(6000);
    expect(stateOf(t.sup, "backend.api")?.state).toBe("running");
    t.fake.handles[0]?.exit(0);
    expect(t.chunks.at(-1)).toMatchObject({ kind: "service", key: "backend.api", status: { state: "exited", exit: { code: 0 } } });
    expect(t.chunks[0]).toEqual({ kind: "snapshot", session: { projectId: "p1", startedAt: 0, services: {} } });
  });

  it("fails a service that dies with a non-zero code however long it ran, naming the error line", async () => {
    const t = setup([repo("frontend", [svc("gui", { kind: "tauri", readiness: { kind: "port" }, listens: [{ name: "http", port: 1420, how: "fixed" }] })])]);
    await t.sup.start("p1");
    await t.settle();
    t.state.owned = [{ port: 1420, pid: 5, command: "node", url: "http://127.0.0.1:1420" }];
    await t.c.advance(1000);
    expect(stateOf(t.sup, "frontend.gui")?.state).toBe("ready");
    t.fake.handles[0]?.data("   Compiling tidereel v0.1.0\r\n\x1b[31merror\x1b[0m: failed to run custom build command for `tidereel`\r\n");
    t.fake.handles[0]?.data("  resource path `binaries/ffmpeg-aarch64-apple-darwin` doesn't exist\r\n");
    await t.c.advance(60_000);
    t.fake.handles[0]?.exit(101);
    expect(stateOf(t.sup, "frontend.gui")).toMatchObject({
      state: "failed",
      reason: "exited with code 101 — resource path `binaries/ffmpeg-aarch64-apple-darwin` doesn't exist",
      exit: { code: 101 },
    });
  });

  it("replaces a readiness timeout with the exit that followed it", async () => {
    const t = setup([repo("backend", [svc("api", { readiness: { kind: "log", pattern: "never" } })])]);
    await t.sup.start("p1");
    await t.settle();
    await t.c.advance(60_000);
    expect(stateOf(t.sup, "backend.api")?.reason).toBe("timeout");
    t.fake.handles[0]?.data("Error: Cannot find module 'express'\n");
    t.fake.handles[0]?.exit(1);
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "failed", reason: "exited with code 1 — Error: Cannot find module 'express'" });
  });

  it("calls a stopped service exited, not failed", async () => {
    const t = setup([repo("backend", [svc("api")])]);
    await t.sup.start("p1");
    await t.settle();
    await t.c.advance(6000);
    t.fake.handles[0]?.diesOn.add("SIGINT");
    t.fake.handles[0]?.data("error: something noisy\n");
    await t.sup.stop("p1", "backend.api");
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "exited", exit: { signal: "SIGINT" } });
    expect(stateOf(t.sup, "backend.api")?.reason).toBeUndefined();
  });

  it("fails fast with port-taken on the bind error and stops the terminal", async () => {
    const t = setup([repo("frontend", [svc("web", { readiness: { kind: "port" }, listens: [{ name: "http", port: 8081, how: "flag", flag: "--port" }] })])]);
    await t.sup.start("p1");
    await t.settle();
    t.fake.handles[0]?.data("error: Port 8081 is in use\r\n");
    expect(stateOf(t.sup, "frontend.web")).toMatchObject({ state: "failed", reason: "port-taken" });
    await t.c.advance(0);
    expect(t.fake.handles[0]?.signals).toEqual(["SIGINT"]);
    // the non-zero exit of that stop keeps the specific reason
    await t.c.advance(6000);
    expect(stateOf(t.sup, "frontend.web")).toMatchObject({ state: "failed", reason: "port-taken", exit: { signal: "SIGKILL" } });
  });

  it("refuses a blocked stack unless forced, and force starts the rest", async () => {
    const tauri = (id: string) => svc(id, { listens: [{ name: "http", port: 1420, how: "fixed" }] });
    const t = setup([repo("reel", [tauri("gui")]), repo("pos2", [tauri("app")])]);
    await expect(t.sup.start("p1")).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("reel.gui") });
    const session = await t.sup.start("p1", { force: true });
    await t.settle();
    expect(Object.keys(session.services)).toEqual(["reel.gui"]);
    expect(session.plan?.rows.find((r) => r.key === "pos2.app")?.blocked).toBeDefined();
  });

  it("marks a service listening from inside its repo as external, keeps its port and stops it", async () => {
    const api = svc("api", { listens: [{ name: "http", port: 8000, how: "env", envVar: "PORT" }] });
    const t = setup([repo("backend", [api, svc("worker")])]);
    t.state.listeners = [{ port: 8000, pid: 4242, command: "python", cwd: "/src/backend/app" }];
    t.alivePids.add(4242);
    await t.sup.markExternal("p1");
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "external", pid: 4242, ports: { http: 8000 } });
    const plan = await t.sup.plan("p1");
    expect(plan.rows.find((r) => r.key === "backend.api")?.ports).toEqual({ http: 8000 });
    await t.sup.start("p1");
    await t.settle();
    expect(t.fake.handles).toHaveLength(1); // only the worker
    await t.sup.stop("p1", "backend.api");
    expect(t.killed).toEqual([[4242, "SIGINT"]]);
    expect(stateOf(t.sup, "backend.api")).toMatchObject({ state: "exited", reason: "stopped" });
  });

  it("restarts one service on a fresh terminal", async () => {
    const t = setup([repo("backend", [svc("api")])]);
    await t.sup.start("p1");
    await t.settle();
    t.fake.handles[0]?.diesOn.add("SIGINT");
    const session = await t.sup.restart("p1", "backend.api");
    await t.settle();
    expect(t.fake.handles).toHaveLength(2);
    expect(session.services["backend.api"]).toMatchObject({ state: "starting" });
    expect(stateOf(t.sup, "backend.api")?.ptyId).not.toBe(undefined);
  });

  describe("from a thread's worktree", () => {
    const threads = {
      t1: { projectId: "p1", worktreePath: "/wt/feat", branch: "tide/feat" },
      t2: { projectId: "p1" },
      other: { projectId: "p2", worktreePath: "/wt/other" },
    };

    it("plans the root repo under the worktree; linked repos keep their paths", async () => {
      const t = setup([repo("backend", [svc("api", { cwd: "server" })]), repo("frontend", [svc("web")])], { threads });
      const plan = await t.sup.plan("p1", { threadId: "t1" });
      expect(t.rootPaths.at(-1)).toBe("/wt/feat");
      expect(plan).toMatchObject({ status: "ok", rootPath: "/wt/feat", rootBranch: "tide/feat" });
      expect(plan.rows.map((r) => r.cwd)).toEqual(["/wt/feat/server", "/src/frontend"]);
      // a thread without a worktree runs the main checkout
      const main = await t.sup.plan("p1", { threadId: "t2" });
      expect(t.rootPaths.at(-1)).toBeUndefined();
      expect(main.rootPath).toBeUndefined();
      expect(main.rows[0]?.cwd).toBe("/src/backend/server");
    });

    it("refuses a thread of another project or an unknown thread", async () => {
      const t = setup([repo("backend", [svc("api")])], { threads });
      await expect(t.sup.plan("p1", { threadId: "other" })).rejects.toMatchObject({ code: "invalid-params" });
      await expect(t.sup.start("p1", { threadId: "nope" })).rejects.toMatchObject({ code: "invalid-params" });
    });

    it("records the worktree on the session and restarts from it", async () => {
      const t = setup([repo("backend", [svc("api")])], { threads });
      const session = await t.sup.start("p1", { threadId: "t1" });
      await t.settle();
      expect(session.worktree).toEqual({ threadId: "t1", path: "/wt/feat", branch: "tide/feat" });
      expect(t.fake.handles[0]?.spec.cwd).toBe("/wt/feat");
      t.fake.handles[0]?.diesOn.add("SIGINT");
      await t.sup.restart("p1", "backend.api");
      await t.settle();
      expect(t.fake.handles[1]?.spec.cwd).toBe("/wt/feat");
    });

    it("moves a running root repo to another checkout instead of blocking, on the same port", async () => {
      const t = setup([repo("backend", [svc("api", { listens: [{ name: "http", port: 8000, how: "env", envVar: "PORT" }] })])], { threads });
      await t.sup.start("p1");
      await t.settle();
      // the running service holds its port: the move must not call that a conflict
      t.state.listeners = [{ port: 8000, pid: stateOf(t.sup, "backend.api")?.pid ?? 0, command: "api", cwd: "/src/backend" }];
      const plan = await t.sup.plan("p1", { threadId: "t1" });
      expect(plan.conflicts).toEqual([]);
      expect(plan.moves ?? []).toEqual([]);
      expect(plan.status).toBe("ok");
      expect(plan.switches).toEqual([{ repoId: "root", from: { path: "/src/backend" }, to: { path: "/wt/feat", branch: "tide/feat" }, keys: ["backend.api"] }]);
      t.fake.handles[0]?.diesOn.add("SIGINT");
      const session = await t.sup.start("p1", { threadId: "t1" });
      await t.settle();
      expect(session.worktree).toEqual({ threadId: "t1", path: "/wt/feat", branch: "tide/feat" });
      expect(t.fake.handles[1]?.spec.cwd).toBe("/wt/feat");
      expect(stateOf(t.sup, "backend.api")?.ports).toEqual({ http: 8000 });
      // the same checkout is no switch
      expect((await t.sup.plan("p1", { threadId: "t1" })).switches).toBeUndefined();
    });

    it("says dependencies are missing when a root service dies at once in a worktree without node_modules", async () => {
      const probed: string[] = [];
      const exists = async (path: string): Promise<boolean> => {
        probed.push(path);
        return false;
      };
      const t = setup([repo("backend", [svc("web", { kind: "vite", cwd: "web" }), svc("api", { kind: "uvicorn" })]), repo("frontend", [svc("app", { kind: "vite" })])], { threads, exists });
      await t.sup.start("p1", { threadId: "t1" });
      await t.settle();
      t.fake.handles[0]?.exit(127);
      t.fake.handles[1]?.exit(1);
      t.fake.handles[2]?.exit(1);
      await t.settle();
      expect(stateOf(t.sup, "backend.web")).toMatchObject({ state: "failed", reason: "dependencies missing in this worktree — run the install step there first" });
      expect(stateOf(t.sup, "backend.api")?.reason).toContain("dependencies missing");
      expect(probed).toEqual(expect.arrayContaining(["/wt/feat/web/node_modules", "/wt/feat/node_modules", "/wt/feat/venv", "/wt/feat/.venv"]));
      // linked repos never get the hint
      expect(stateOf(t.sup, "frontend.app")).toMatchObject({ state: "failed", reason: "exited with code 1" });
    });

    it("keeps the generic reason when the worktree has its dependencies", async () => {
      const t = setup([repo("backend", [svc("web", { kind: "vite", cwd: "web" })])], { threads, exists: async (p) => p === "/wt/feat/node_modules" });
      await t.sup.start("p1", { threadId: "t1" });
      await t.settle();
      t.fake.handles[0]?.exit(1);
      await t.settle();
      expect(stateOf(t.sup, "backend.web")).toMatchObject({ state: "failed", reason: "exited with code 1" });
    });

    it("copies .worktreeinclude files into the worktree on start, and a provisioning failure does not block it", async () => {
      const t = setup([repo("backend", [svc("api")])], { threads });
      await t.sup.start("p1", { threadId: "t1" });
      expect(t.provisioned).toEqual([["/src/backend", "/wt/feat"]]);
      await t.sup.stop("p1");
      await t.sup.start("p1");
      expect(t.provisioned).toHaveLength(1);

      const broken = setup([repo("backend", [svc("api")])], { threads, provision: async () => Promise.reject(new Error("disk full")) });
      const session = await broken.sup.start("p1", { threadId: "t1" });
      expect(Object.keys(session.services)).toEqual(["backend.api"]);
    });
  });

  describe("checkouts", () => {
    const links = [{ id: "frontend", path: "/src/frontend", label: "frontend" }];
    // the resolver honours a per-call override only (stored choices are run/checkouts.ts's business)
    const resolver: CheckoutResolver = {
      resolve: async (_projectId, _threadId, { override }) => {
        const pick = override?.["frontend"];
        if (pick?.kind !== "path") return { checkouts: {}, warnings: [] };
        return { checkouts: { frontend: { path: pick.path, branch: "feat" } }, warnings: ["frontend: a note"] };
      },
    };
    const stack = () =>
      setup(
        [
          repo("backend", [svc("api", { listens: [{ name: "http", port: 8000, how: "env", envVar: "PORT" }] })]),
          repo("frontend", [svc("web", { kind: "vite", listens: [{ name: "http", port: 5173, how: "env", envVar: "PORT" }] })]),
        ],
        { links, checkouts: resolver },
      );

    it("a start of one service keeps the running ones in the session's plan, so a later switch and restart still find them", async () => {
      const t = stack();
      await t.sup.start("p1", { selected: ["frontend.web"] });
      await t.settle();
      const session = await t.sup.start("p1", { selected: ["backend.api"] });
      await t.settle();
      expect(session.plan?.rows.map((r) => r.key).sort()).toEqual(["backend.api", "frontend.web"]);
      expect(t.fake.handles).toHaveLength(2);

      const to = { kind: "path" as const, path: "/co/frontend-feat" };
      t.fake.handles[0]?.diesOn.add("SIGINT");
      const switched = await t.sup.start("p1", { selected: ["backend.api"], checkouts: { frontend: to } });
      await t.settle();
      expect(switched.plan?.switches?.map((s) => s.keys)).toEqual([["frontend.web"]]);
      expect(t.fake.handles[2]?.spec.cwd).toBe("/co/frontend-feat");

      t.fake.handles[1]?.diesOn.add("SIGINT");
      await t.sup.restart("p1", "backend.api");
      await t.settle();
      expect(t.fake.handles).toHaveLength(4);
    });

    it("moves only the switched repo's services, on the same ports; the other repo keeps its terminal", async () => {
      const t = stack();
      await t.sup.start("p1");
      await t.settle();
      const api = stateOf(t.sup, "backend.api");
      const to = { kind: "path" as const, path: "/co/frontend-feat" };
      const plan = await t.sup.plan("p1", { checkouts: { frontend: to } });
      expect(plan).toMatchObject({ status: "ok", checkouts: { frontend: { path: "/co/frontend-feat", branch: "feat" } } });
      expect(plan.warnings).toContain("frontend: a note");
      expect(plan.switches).toEqual([{ repoId: "frontend", from: { path: "/src/frontend" }, to: { path: "/co/frontend-feat", branch: "feat" }, keys: ["frontend.web"] }]);

      t.fake.handles[1]?.diesOn.add("SIGINT");
      const session = await t.sup.start("p1", { checkouts: { frontend: to } });
      await t.settle();
      expect(t.fake.handles).toHaveLength(3);
      expect(t.fake.handles[1]?.signals).toEqual(["SIGINT"]);
      expect(t.fake.handles[2]?.spec.cwd).toBe("/co/frontend-feat");
      expect(t.fake.handles[2]?.spec.env["PORT"]).toBe("5173");
      expect(stateOf(t.sup, "backend.api")).toMatchObject({ ptyId: api?.ptyId, pid: api?.pid });
      expect(session.checkouts).toEqual({ frontend: { path: "/co/frontend-feat", branch: "feat" } });
      expect(session.worktree).toBeUndefined();

      // a restart stays on the session's checkouts; the dependency hint now covers the linked repo
      t.fake.handles[2]?.diesOn.add("SIGINT");
      await t.sup.restart("p1", "frontend.web");
      await t.settle();
      expect(t.fake.handles[3]?.spec.cwd).toBe("/co/frontend-feat");
    });

    it("says dependencies are missing for a linked repo running from another checkout", async () => {
      const t = setup([repo("frontend", [svc("web", { kind: "vite" })])], { links, checkouts: resolver, exists: async () => false });
      await t.sup.start("p1", { checkouts: { frontend: { kind: "path", path: "/co/f" } } });
      await t.settle();
      t.fake.handles[0]?.exit(1);
      await t.settle();
      expect(stateOf(t.sup, "frontend.web")?.reason).toBe(DEPS_MISSING);
    });
  });

  describe("a machine-wide daemon already listening", () => {
    const redis = svc("redis", { command: "redis-server", kind: "worker", listens: [{ name: "redis", port: 6379, how: "flag", flag: "--port" }], readiness: { kind: "port", listen: "redis" } });
    const brew: HostListener = { port: 6379, pid: 777, command: "redis-server", cwd: "/" };

    it("is adopted as shared external: the plan keeps 6379 and starts no second one", async () => {
      const t = setup([repo("backend", [redis, svc("api")])]);
      t.state.listeners = [brew];
      const plan = await t.sup.plan("p1");
      expect(stateOf(t.sup, "backend.redis")).toMatchObject({ state: "external", pid: 777, ports: { redis: 6379 }, shared: true });
      expect(plan.rows.find((r) => r.key === "backend.redis")?.ports).toEqual({ redis: 6379 });
      await t.sup.start("p1");
      await t.settle();
      expect(t.fake.handles).toHaveLength(1); // only the api
      expect(stateOf(t.sup, "backend.redis")?.shared).toBe(true);
    });

    it("matches a truncated listener name; drops the row when the daemon goes away", async () => {
      const t = setup([repo("backend", [redis])]);
      t.state.listeners = [{ ...brew, command: "redis-ser" }];
      await t.sup.markExternal("p1");
      expect(stateOf(t.sup, "backend.redis")).toMatchObject({ state: "external", shared: true });
      t.state.listeners = [];
      await t.sup.markExternal("p1");
      expect(stateOf(t.sup, "backend.redis")).toBeUndefined();
    });

    it("does not adopt an outside listener for a non-daemon command", async () => {
      const api = svc("api", { command: "node server.js", listens: [{ name: "http", port: 3000, how: "env", envVar: "PORT" }] });
      const t = setup([repo("backend", [api])]);
      t.state.listeners = [{ port: 3000, pid: 55, command: "node", cwd: "/elsewhere" }];
      await t.sup.markExternal("p1");
      expect(stateOf(t.sup, "backend.api")).toBeUndefined();
    });

    it("is never stopped: stop-all skips it, a keyed stop and a restart are conflicts", async () => {
      const t = setup([repo("backend", [redis, svc("api")])]);
      t.state.listeners = [brew];
      t.alivePids.add(777);
      await t.sup.start("p1");
      await t.settle();
      await expect(t.sup.stop("p1", "backend.redis")).rejects.toMatchObject({ code: "conflict", message: "redis runs outside Tide on this machine; stop it there" });
      await expect(t.sup.restart("p1", "backend.redis")).rejects.toMatchObject({ code: "conflict" });
      expect(stateOf(t.sup, "backend.redis")).toMatchObject({ state: "external", shared: true });
      t.fake.handles[0]?.diesOn.add("SIGINT");
      await t.sup.stop("p1");
      await t.settle();
      expect(t.killed).toEqual([]);
      expect(t.sup.get("p1")).toBeUndefined();
    });

    it("counts as up for a dependent service", async () => {
      const t = setup([repo("backend", [svc("celery", { dependsOn: ["redis"] }), redis])]);
      t.state.listeners = [brew];
      await t.sup.start("p1");
      await t.settle();
      expect(t.fake.handles).toHaveLength(1);
      expect(stateOf(t.sup, "backend.celery")?.state).toBe("starting");
      expect(stateOf(t.sup, "backend.celery")?.reason).toBeUndefined();
    });

    it("gives no dependencies hint when the daemon itself dies at once in a worktree", async () => {
      const t = setup([repo("backend", [redis])], { threads: { t1: { projectId: "p1", worktreePath: "/wt/feat" } }, exists: async () => false });
      await t.sup.start("p1", { threadId: "t1" });
      await t.settle();
      t.fake.handles[0]?.exit(1);
      await t.settle();
      expect(stateOf(t.sup, "backend.redis")).toMatchObject({ state: "failed", reason: "exited with code 1" });
    });
  });
});
