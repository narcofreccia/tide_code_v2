import { access, realpath as fsRealpath } from "node:fs/promises";
import { join } from "node:path";
import type { PtyChunk, ReadModel, RunCheckout, RunCheckoutAt, RunPlan, RunPlanRow, RunRepo, RunServiceKind, RunServiceStatus, RunSession, RunSessionChunk, RunSwitch } from "@tide/contracts";
import { RpcException } from "../rpc/router.ts";
import { within, type PortLister } from "../workspace/ports.ts";
import { killProcessTree, type TreeSignal } from "../workspace/pty/killTree.ts";
import type { PtyManager } from "../workspace/pty/manager.ts";
import { provisionWorktree } from "../vcs/worktreeInclude.ts";
import type { CheckoutResolver, ResolvedCheckouts, RunWorktree } from "./checkouts.ts";
import { ANSI, exitReason, isFailedExit } from "./exitReason.ts";
import { lanHost } from "./lanHost.ts";
import { planStack } from "./plan.ts";
import { projectRepos } from "./profiles.ts";
import { daemonOf, sameDaemon } from "./sharedDaemons.ts";

export interface RunTimings {
  /** port readiness poll */
  pollMs: number;
  /** starting → failed{timeout} (the process is kept) */
  readyTimeoutMs: number;
  /** readiness `none`: alive this long ⇒ running */
  noneAliveMs: number;
  /** an exit sooner than this after the start is a failure, not an exit */
  fastFailMs: number;
  /** per step of SIGINT → SIGTERM → SIGKILL */
  graceMs: number;
}
export const RUN_TIMINGS: RunTimings = { pollMs: 1000, readyTimeoutMs: 60_000, noneAliveMs: 2000, fastFailMs: 5000, graceMs: 3000 };

export interface RunSupervisorDeps {
  ptys: Pick<PtyManager, "create" | "attach" | "pidOf" | "alive" | "stop">;
  ports: Pick<PortLister, "list" | "listeners">;
  /** the project's stack repos with their profiles (run/profiles.ts); `paths`: repoId → another checkout of that repo */
  profilesFor(projectId: string, paths?: Record<string, string>): Promise<RunRepo[]>;
  /** where each stack repo runs from (run/checkouts.ts); without it the root follows the thread's worktree */
  checkouts?: CheckoutResolver;
  model(): ReadModel;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** `${host}` for connects; the LAN IPv4 by default */
  host?: () => string;
  log?: (msg: string, data?: unknown) => void;
  timings?: Partial<RunTimings>;
  /** signals an external service's tree (one this server did not start) */
  killPid?: (pid: number, signal: TreeSignal) => Promise<void>;
  pidAlive?: (pid: number) => boolean;
  realpath?: (path: string) => Promise<string>;
  /** the dependency hint's probe for `node_modules` / `venv` */
  exists?: (path: string) => Promise<boolean>;
  /** copies `.worktreeinclude` files from the main checkout into a worktree (vcs/worktreeInclude.ts) */
  provision?: (sourceRoot: string, worktreePath: string) => Promise<unknown>;
}

export interface PlanOptions {
  /** run the project's own repo from this thread's worktree (linked repos keep their paths) */
  threadId?: string;
  selected?: string[];
  pins?: Record<string, number>;
  /** repoId → checkout, instead of the stored `project.runStack.checkouts` */
  checkouts?: Record<string, RunCheckout>;
}

const PORT_TAKEN = /Port \d+ is in use|EADDRINUSE|address already in use/i;
const LIVE = new Set<RunServiceStatus["state"]>(["starting", "ready", "running", "external"]);
const TAIL_BYTES = 8192;
const JS_KINDS = new Set<RunServiceKind>(["vite", "tauri", "expo", "node"]);
const PY_KINDS = new Set<RunServiceKind>(["uvicorn", "worker"]);
export const DEPS_MISSING = "dependencies missing in this worktree — run the install step there first";
const LAUNCHED = new Set<RunServiceStatus["state"]>(["starting", "ready", "running"]);

type Worktree = RunWorktree;

/** A service this server launched, still running in its terminal (`launched()`). */
export interface LaunchedService {
  projectId: string;
  key: string;
  ptyId: string;
  name: string;
  /** sorted */
  ports: number[];
  pid?: number;
}

const defaultExists = (path: string): Promise<boolean> => access(path).then(
  () => true,
  () => false,
);

interface Svc {
  row: RunPlanRow;
  kind: RunServiceKind | undefined;
  ptyId: string | undefined;
  /** bumped by stop/restart: readiness checks of an older epoch drop their result */
  epoch: number;
  startedAt: number;
  tail: string;
  stopping: boolean;
  detach: (() => void) | undefined;
}

interface ProjectRun {
  session: RunSession;
  svcs: Map<string, Svc>;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

const defaultPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

const compileReadyPattern = (pattern: string): ((text: string) => boolean) => {
  try {
    const re = new RegExp(pattern, "i");
    return (text) => re.test(text);
  } catch {
    return (text) => text.includes(pattern);
  }
};

/**
 * Runs a project's stack: one terminal per service (owner `run:<projectId>`), readiness tracking,
 * dependency ordering and the stop escalation. Sessions are ephemeral, like the processes; on boot
 * `markExternal` adopts services still listening from a previous server life as `external`.
 */
export class RunSupervisor {
  #deps: RunSupervisorDeps;
  #t: RunTimings;
  #now: () => number;
  #sleep: (ms: number) => Promise<void>;
  #log: (msg: string, data?: unknown) => void;
  #runs = new Map<string, ProjectRun>();
  #subs = new Map<string, Set<(chunk: RunSessionChunk) => void>>();
  #waiters = new Set<() => void>();
  #inflight = new Set<Promise<unknown>>();
  #closed = false;

  constructor(deps: RunSupervisorDeps) {
    this.#deps = deps;
    this.#t = { ...RUN_TIMINGS, ...deps.timings };
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? realSleep;
    this.#log = deps.log ?? (() => undefined);
  }

  // ---- planning ----

  async plan(projectId: string, options: PlanOptions = {}): Promise<RunPlan> {
    return (await this.#plan(projectId, options, await this.#resolve(projectId, options, false))).plan;
  }

  /** Which checkout every repo runs from; `create` makes missing run-only worktrees (start). */
  async #resolve(projectId: string, options: PlanOptions, create: boolean): Promise<ResolvedCheckouts> {
    const worktree = this.#worktreeOf(projectId, options.threadId);
    if (this.#deps.checkouts !== undefined) {
      return this.#deps.checkouts.resolve(projectId, options.threadId, { create, ...(options.checkouts !== undefined ? { override: options.checkouts } : {}) });
    }
    const checkouts = worktree === undefined ? {} : { root: { path: worktree.path, ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}) } };
    return { checkouts, ...(worktree !== undefined ? { worktree } : {}), warnings: [] };
  }

  /** The thread's worktree when it has one; a thread outside the project is `invalid-params`. */
  #worktreeOf(projectId: string, threadId: string | undefined): Worktree | undefined {
    const model = this.#deps.model();
    if (model.projects[projectId] === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    if (threadId === undefined) return undefined;
    const thread = model.threads[threadId];
    if (thread === undefined || thread.projectId !== projectId) throw new RpcException("invalid-params", `thread ${threadId} is not in project ${projectId}`);
    if (thread.worktreePath === undefined) return undefined;
    return { threadId, path: thread.worktreePath, ...(thread.branch !== undefined ? { branch: thread.branch } : {}) };
  }

  async #plan(projectId: string, options: PlanOptions, at: ResolvedCheckouts): Promise<{ plan: RunPlan; repos: RunRepo[] }> {
    const model = this.#deps.model();
    const project = model.projects[projectId];
    if (project === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    const paths = Object.fromEntries(Object.entries(at.checkouts).map(([repoId, c]) => [repoId, c.path]));
    const repos = await this.#deps.profilesFor(projectId, Object.keys(paths).length > 0 ? paths : undefined);
    const listening = await this.#deps.ports.listeners({ fresh: true });
    await this.#markExternal(projectId, repos, listening);

    const asked =
      options.selected ??
      project.runStack?.selected ??
      repos.flatMap((r) => (r.error === undefined ? (r.profile?.services ?? []).filter((s) => s.default !== false).map((s) => `${r.repoKey}.${s.id}`) : []));
    const pins = { ...(options.pins ?? project.runStack?.pins ?? {}) };
    const ownPorts = new Set<number>();
    const run = this.#runs.get(projectId);
    // every plan covers what is already up: the session's plan stays whole after a start of one
    // service, and a repo whose checkout changes switches with all of its live services
    const selected = [...asked];
    for (const [key, status] of Object.entries(run?.session.services ?? {})) {
      if (!LIVE.has(status.state)) continue;
      if (LAUNCHED.has(status.state) && !selected.includes(key)) selected.push(key);
      for (const [listen, port] of Object.entries(status.ports)) {
        ownPorts.add(port);
        // a running service keeps its port: pinned ports are claimed before movable ones
        if (!this.#isFixed(repos, key, listen)) pins[`${key}.${listen}`] = port;
      }
    }
    const plan = planStack({ repos, selected, pins, listening, ownPorts, host: (this.#deps.host ?? lanHost)(), now: this.#now() });
    const root = at.checkouts["root"];
    if (root !== undefined) {
      plan.rootPath = root.path;
      if (root.branch !== undefined) plan.rootBranch = root.branch;
    }
    if (Object.keys(at.checkouts).length > 0) plan.checkouts = structuredClone(at.checkouts);
    plan.warnings.push(...at.warnings);
    // one session per project: a repo whose live services run from another checkout restarts there, same ports
    const switches = run === undefined ? [] : switchesOf(run.session, plan, projectRepos(model, projectId) ?? []);
    if (switches.length > 0) plan.switches = switches;
    return { plan, repos };
  }

  #kindOf(repos: RunRepo[], key: string): RunServiceKind | undefined {
    for (const r of repos) for (const s of r.profile?.services ?? []) if (`${r.repoKey}.${s.id}` === key) return s.kind;
    return undefined;
  }

  #isFixed(repos: RunRepo[], key: string, listen: string): boolean {
    for (const r of repos) for (const s of r.profile?.services ?? []) if (`${r.repoKey}.${s.id}` === key) return s.listens.some((l) => l.name === listen && l.how === "fixed");
    return false;
  }

  // ---- lifecycle ----

  async start(projectId: string, options: PlanOptions & { force?: boolean } = {}): Promise<RunSession> {
    const at = await this.#resolve(projectId, options, true);
    const { plan, repos } = await this.#plan(projectId, options, at);
    if (plan.status === "blocked" && options.force !== true) {
      throw new RpcException("conflict", `the stack is blocked: ${plan.conflicts.map((c) => c.reason).join("; ")}`, { conflicts: plan.conflicts });
    }
    // a checkout made before its `.worktreeinclude` (or missing a file since) gets it now; never blocks
    const mains = new Map((projectRepos(this.#deps.model(), projectId) ?? []).map((r) => [r.repoId, r.path]));
    for (const [repoId, c] of Object.entries(at.checkouts)) await this.#provision(mains.get(repoId), c.path);
    const run = this.#ensure(projectId);
    // a switched repo's services stop before their rows launch from the new checkout
    const switched = new Set<string>();
    for (const sw of plan.switches ?? []) {
      await this.#track(Promise.all(sw.keys.map((k) => this.#stopOne(projectId, run, k))));
      for (const k of sw.keys) switched.add(k);
    }
    run.session.plan = plan;
    if (at.worktree !== undefined) run.session.worktree = at.worktree;
    else delete run.session.worktree;
    if (plan.checkouts !== undefined) run.session.checkouts = structuredClone(plan.checkouts);
    else delete run.session.checkouts;
    for (const row of plan.rows) {
      if (row.blocked !== undefined) continue;
      const state = run.session.services[row.key]?.state;
      if (!switched.has(row.key) && state !== undefined && LIVE.has(state)) continue;
      this.#launch(projectId, run, row, this.#kindOf(repos, row.key));
    }
    return structuredClone(run.session);
  }

  /** Stops one service, or the whole stack (which also drops the session). `graceMs`: per escalation step (shutdown passes a shorter one). */
  async stop(projectId: string, key?: string, options: { graceMs?: number } = {}): Promise<void> {
    const run = this.#runs.get(projectId);
    if (run === undefined) return;
    const keys = key !== undefined ? [key] : Object.keys(run.session.services);
    if (key !== undefined && run.session.services[key] === undefined) throw new RpcException("not-found", `${key} is not running`);
    if (key !== undefined) this.#refuseShared(run, key);
    // a shared daemon is not the stack's to stop: stop-all leaves it running
    const own = keys.filter((k) => run.session.services[k]?.shared !== true);
    await this.#track(Promise.all(own.map((k) => this.#stopOne(projectId, run, k, options.graceMs))));
    if (key === undefined && this.#runs.get(projectId) === run) this.#drop(projectId);
  }

  async restart(projectId: string, key: string): Promise<RunSession> {
    const run = this.#runs.get(projectId);
    const previous = run?.session.plan;
    if (run === undefined || previous === undefined) throw new RpcException("not-found", `no run session for ${projectId}`);
    this.#refuseShared(run, key);
    if (run.session.services[key] !== undefined) await this.#stopOne(projectId, run, key);
    // the restart stays on the checkouts the session runs from
    const at: ResolvedCheckouts = { checkouts: structuredClone(run.session.checkouts ?? {}), ...(run.session.worktree !== undefined ? { worktree: run.session.worktree } : {}), warnings: [] };
    const { plan, repos } = await this.#plan(projectId, { selected: previous.rows.map((r) => r.key) }, at);
    const row = plan.rows.find((r) => r.key === key);
    if (row === undefined) throw new RpcException("not-found", `${key} is not in the stack`);
    if (row.blocked !== undefined) throw new RpcException("conflict", row.blocked);
    run.session.plan = { ...previous, rows: previous.rows.map((r) => (r.key === key ? row : r)) };
    this.#launch(projectId, run, row, this.#kindOf(repos, key));
    return structuredClone(run.session);
  }

  #refuseShared(run: ProjectRun, key: string): void {
    if (run.session.services[key]?.shared !== true) return;
    const name = run.session.plan?.rows.find((r) => r.key === key)?.name ?? key;
    throw new RpcException("conflict", `${name} runs outside Tide on this machine; stop it there`);
  }

  /** Detached snapshot for readers, including project port attribution. */
  get(projectId: string): RunSession | undefined {
    const run = this.#runs.get(projectId);
    return run === undefined ? undefined : structuredClone(run.session);
  }

  /** Snapshot first (an empty session when nothing runs), then deltas; `ended` when the session is dropped. */
  subscribe(projectId: string, cb: (chunk: RunSessionChunk) => void): () => void {
    let set = this.#subs.get(projectId);
    if (set === undefined) {
      set = new Set();
      this.#subs.set(projectId, set);
    }
    set.add(cb);
    const run = this.#runs.get(projectId);
    cb({ kind: "snapshot", session: run !== undefined ? structuredClone(run.session) : { projectId, startedAt: 0, services: {} } });
    return () => {
      set.delete(cb);
      if (set.size === 0) this.#subs.delete(projectId);
    };
  }

  /** Services listening on their preferred port from inside their repo, not started by us ⇒ `external`. */
  async markExternal(projectId: string): Promise<void> {
    const repos = await this.#deps.profilesFor(projectId);
    if (!repos.some((r) => (r.profile?.services.length ?? 0) > 0)) return;
    await this.#markExternal(projectId, repos, await this.#deps.ports.listeners({ fresh: true }));
  }

  /** Settles launches and stops already under way (not readiness timers or dependency waits). */
  async drain(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  /** Server shutdown (run/shutdownStop.ts): services this server launched whose terminal is alive; never a shared or adopted `external` one. */
  launched(): LaunchedService[] {
    const out: LaunchedService[] = [];
    for (const [projectId, run] of this.#runs) {
      for (const [key, svc] of run.svcs) {
        const status = run.session.services[key];
        if (svc.ptyId === undefined || !this.#deps.ptys.alive(svc.ptyId) || status === undefined || !LAUNCHED.has(status.state) || status.shared === true) continue;
        const pid = status.pid ?? this.#deps.ptys.pidOf(svc.ptyId);
        out.push({ projectId, key, ptyId: svc.ptyId, name: svc.row.name, ports: Object.values(status.ports).sort((a, b) => a - b), ...(pid !== undefined ? { pid } : {}) });
      }
    }
    return out;
  }

  /** Server shutdown: cancels readiness tracking. The terminals die with the PtyManager. */
  close(): void {
    this.#closed = true;
    for (const run of this.#runs.values()) {
      for (const svc of run.svcs.values()) {
        svc.epoch++;
        svc.detach?.();
      }
    }
    this.#notify();
  }

  // ---- internals ----

  async #provision(sourceRoot: string | undefined, worktreePath: string): Promise<void> {
    if (sourceRoot === undefined) return;
    const provision = this.#deps.provision ?? ((root: string, path: string) => provisionWorktree({ sourceRoot: root, worktreePath: path, log: this.#log }));
    await provision(sourceRoot, worktreePath).catch((err: unknown) => this.#log("[run] worktree provisioning failed", err));
  }

  #track<T>(p: Promise<T>): Promise<T> {
    this.#inflight.add(p);
    const done = (): void => void this.#inflight.delete(p);
    p.then(done, done);
    return p;
  }

  #ensure(projectId: string): ProjectRun {
    let run = this.#runs.get(projectId);
    if (run === undefined) {
      run = { session: { projectId, startedAt: this.#now(), services: {} }, svcs: new Map() };
      this.#runs.set(projectId, run);
      this.#emit(projectId, { kind: "snapshot", session: structuredClone(run.session) });
    }
    return run;
  }

  #drop(projectId: string): void {
    const run = this.#runs.get(projectId);
    if (run === undefined) return;
    for (const svc of run.svcs.values()) {
      svc.epoch++;
      svc.detach?.();
    }
    this.#runs.delete(projectId);
    this.#emit(projectId, { kind: "ended" });
    this.#notify();
  }

  #emit(projectId: string, chunk: RunSessionChunk): void {
    for (const cb of [...(this.#subs.get(projectId) ?? [])]) cb(chunk);
  }

  #notify(): void {
    for (const check of [...this.#waiters]) check();
  }

  #set(projectId: string, run: ProjectRun, key: string, status: RunServiceStatus): void {
    if (this.#runs.get(projectId) !== run) return;
    run.session.services[key] = status;
    this.#emit(projectId, { kind: "service", key, status: structuredClone(status) });
    this.#notify();
  }

  #patch(projectId: string, run: ProjectRun, key: string, patch: Partial<RunServiceStatus>): void {
    const prev = run.session.services[key];
    if (prev === undefined) return;
    const next: RunServiceStatus = { ...prev, ...patch, since: this.#now() };
    if (patch.state !== undefined && patch.state !== "failed" && patch.reason === undefined) delete next.reason;
    this.#set(projectId, run, key, next);
  }

  #current(projectId: string, run: ProjectRun, svc: Svc, epoch: number): boolean {
    return !this.#closed && this.#runs.get(projectId) === run && run.svcs.get(svc.row.key) === svc && svc.epoch === epoch;
  }

  #launch(projectId: string, run: ProjectRun, row: RunPlanRow, kind: RunServiceKind | undefined): void {
    const prev = run.svcs.get(row.key);
    if (prev !== undefined) {
      prev.epoch++;
      prev.detach?.();
    }
    const svc: Svc = { row, kind, ptyId: undefined, epoch: 0, startedAt: this.#now(), tail: "", stopping: false, detach: undefined };
    run.svcs.set(row.key, svc);
    const waiting = row.dependsOn.filter((d) => run.session.services[d]?.state !== "ready" && run.session.services[d]?.state !== "running" && run.session.services[d]?.state !== "external");
    this.#set(projectId, run, row.key, {
      state: "starting",
      ports: { ...row.ports },
      since: this.#now(),
      ...(waiting.length > 0 ? { reason: `waiting for ${waiting.join(", ")}` } : {}),
    });
    const epoch = svc.epoch;
    void this.#waitDeps(projectId, run, svc, epoch).then((failure) => {
      if (!this.#current(projectId, run, svc, epoch)) return;
      if (failure !== undefined) return this.#patch(projectId, run, row.key, { state: "failed", reason: failure });
      return this.#track(this.#spawn(projectId, run, svc, epoch)).catch((err: unknown) => {
        this.#log(`[run] ${row.key} failed to start`, err);
        if (this.#current(projectId, run, svc, epoch)) this.#patch(projectId, run, row.key, { state: "failed", reason: err instanceof Error ? err.message : String(err) });
      });
    });
  }

  /** Resolves undefined once every dependency is up, or the failure reason. */
  #waitDeps(projectId: string, run: ProjectRun, svc: Svc, epoch: number): Promise<string | undefined> {
    if (svc.row.dependsOn.length === 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const check = (): void => {
        let result: string | undefined | null = undefined;
        if (!this.#current(projectId, run, svc, epoch)) result = "cancelled";
        else {
          for (const dep of svc.row.dependsOn) {
            const state = run.session.services[dep]?.state;
            if (state === undefined) result = `dependency ${dep} was not started`;
            else if (state === "failed" || state === "exited") result = `dependency ${dep} ${state}`;
            else if (state === "starting") result ??= null;
            if (typeof result === "string") break;
          }
        }
        if (result === null) return;
        this.#waiters.delete(check);
        resolve(result);
      };
      this.#waiters.add(check);
      check();
    });
  }

  async #spawn(projectId: string, run: ProjectRun, svc: Svc, epoch: number): Promise<void> {
    const { row } = svc;
    const ptyId = await this.#deps.ptys.create({
      ownerId: `run:${projectId}`,
      cwd: row.cwd,
      cols: 120,
      rows: 30,
      env: row.env,
      // the terminal ends with the service, so its exit is the service's exit
      command: `${row.command}; exit`,
      label: row.name,
    });
    if (!this.#current(projectId, run, svc, epoch)) {
      await this.#deps.ptys.stop(ptyId, { graceMs: this.#t.graceMs });
      return;
    }
    svc.ptyId = ptyId;
    svc.startedAt = this.#now();
    const pid = this.#deps.ptys.pidOf(ptyId);
    this.#patch(projectId, run, row.key, { state: "starting", ptyId, ...(pid !== undefined ? { pid } : {}) });
    svc.detach = this.#deps.ptys.attach(ptyId, (chunk) => this.#onChunk(projectId, run, svc, chunk));

    const r = row.readiness;
    const listen = r.kind === "port" ? (r.listen ?? Object.keys(row.ports)[0]) : undefined;
    const port = listen !== undefined ? row.ports[listen] : undefined;
    if (r.kind === "none" || (r.kind === "port" && port === undefined)) {
      void this.#sleep(this.#t.noneAliveMs).then(() => {
        if (this.#current(projectId, run, svc, epoch) && this.#starting(run, row.key)) this.#patch(projectId, run, row.key, { state: "running" });
      });
      return;
    }
    void this.#sleep(this.#t.readyTimeoutMs).then(() => {
      if (this.#current(projectId, run, svc, epoch) && this.#starting(run, row.key)) this.#patch(projectId, run, row.key, { state: "failed", reason: "timeout" });
    });
    if (port !== undefined) void this.#pollPort(projectId, run, svc, epoch, port);
  }

  #starting(run: ProjectRun, key: string): boolean {
    return run.session.services[key]?.state === "starting";
  }

  async #pollPort(projectId: string, run: ProjectRun, svc: Svc, epoch: number, port: number): Promise<void> {
    for (;;) {
      await this.#sleep(this.#t.pollMs);
      if (!this.#current(projectId, run, svc, epoch) || !this.#starting(run, svc.row.key)) return;
      const pid = svc.ptyId !== undefined ? this.#deps.ptys.pidOf(svc.ptyId) : undefined;
      if (pid === undefined) return;
      const found = await this.#deps.ports.list([pid], { cwd: svc.row.cwd, fresh: true }).catch(() => []);
      if (!this.#current(projectId, run, svc, epoch) || !this.#starting(run, svc.row.key)) return;
      if (found.some((p) => p.port === port)) return this.#patch(projectId, run, svc.row.key, { state: "ready" });
    }
  }

  #onChunk(projectId: string, run: ProjectRun, svc: Svc, chunk: PtyChunk): void {
    if (this.#runs.get(projectId) !== run || run.svcs.get(svc.row.key) !== svc) return;
    const key = svc.row.key;
    if (chunk.kind === "data") {
      if (svc.stopping) return;
      // kept for the whole life of the service: a late crash is explained from it
      svc.tail = (svc.tail + chunk.data).slice(-TAIL_BYTES);
      if (!this.#starting(run, key)) return;
      const text = svc.tail.replace(ANSI, "");
      if (PORT_TAKEN.test(text)) {
        this.#patch(projectId, run, key, { state: "failed", reason: "port-taken" });
        if (svc.ptyId !== undefined) void this.#track(this.#deps.ptys.stop(svc.ptyId, { graceMs: this.#t.graceMs }));
        return;
      }
      const r = svc.row.readiness;
      if (r.kind === "log" && compileReadyPattern(r.pattern)(text)) this.#patch(projectId, run, key, { state: "ready" });
      return;
    }
    if (chunk.kind !== "exit") return;
    svc.detach = undefined;
    const exit = { ...(chunk.code !== undefined ? { code: chunk.code } : {}), ...(chunk.signal !== undefined ? { signal: chunk.signal } : {}) };
    const prev = run.session.services[key];
    // the pid is gone; the ptyId stays so the UI can still open the terminal's scrollback
    const base: RunServiceStatus = {
      state: "exited",
      ports: prev?.ports ?? { ...svc.row.ports },
      since: this.#now(),
      exit,
      ...(svc.ptyId !== undefined ? { ptyId: svc.ptyId } : {}),
    };
    if (svc.stopping) return this.#set(projectId, run, key, base);
    // a readiness timeout says less than the exit that followed it
    if (prev?.state === "failed" && !(prev.reason === "timeout" && isFailedExit(exit))) {
      return this.#set(projectId, run, key, { ...base, state: "failed", ...(prev.reason !== undefined ? { reason: prev.reason } : {}) });
    }
    if (prev?.state === "starting" && this.#now() - svc.startedAt < this.#t.fastFailMs) {
      const portTaken = PORT_TAKEN.test(svc.tail.replace(ANSI, ""));
      const reason = portTaken ? "port-taken" : exitReason(exit, svc.tail);
      this.#set(projectId, run, key, { ...base, state: "failed", reason });
      if (!portTaken) void this.#track(this.#hintDeps(projectId, run, svc, svc.epoch, reason));
      return;
    }
    // dying on its own with a non-zero code or a signal is a failure however long it ran
    if (isFailedExit(exit)) return this.#set(projectId, run, key, { ...base, state: "failed", reason: exitReason(exit, svc.tail) });
    this.#set(projectId, run, key, base);
  }

  /** A service that died at once in a checkout other than its repo's main path, without `node_modules` / a venv: say so. */
  async #hintDeps(projectId: string, run: ProjectRun, svc: Svc, epoch: number, reason: string): Promise<void> {
    const worktree = run.session.checkouts?.[svc.row.repoId];
    // a daemon (redis-server) that dies at once is not missing the repo's dependencies
    if (worktree === undefined || svc.kind === undefined || daemonOf(svc.row.command) !== undefined) return;
    const names = JS_KINDS.has(svc.kind) ? ["node_modules"] : PY_KINDS.has(svc.kind) ? ["venv", ".venv"] : [];
    if (names.length === 0) return;
    const exists = this.#deps.exists ?? defaultExists;
    const dirs = [...new Set([svc.row.cwd, worktree.path])];
    for (const dir of dirs) for (const name of names) if (await exists(join(dir, name))) return;
    const status = run.session.services[svc.row.key];
    if (this.#current(projectId, run, svc, epoch) && status?.state === "failed" && status.reason === reason) this.#patch(projectId, run, svc.row.key, { state: "failed", reason: DEPS_MISSING });
  }

  async #stopOne(projectId: string, run: ProjectRun, key: string, graceMs = this.#t.graceMs): Promise<void> {
    const svc = run.svcs.get(key);
    const status = run.session.services[key];
    if (svc !== undefined) {
      svc.epoch++;
      svc.stopping = true;
      this.#notify();
      if (svc.ptyId !== undefined && this.#deps.ptys.alive(svc.ptyId)) {
        await this.#deps.ptys.stop(svc.ptyId, { graceMs });
        return;
      }
      if (status !== undefined && status.state !== "exited" && status.state !== "failed") this.#patch(projectId, run, key, { state: "exited", reason: "stopped" });
      return;
    }
    if (status?.state === "external" && status.shared !== true && status.pid !== undefined) {
      await this.#stopExternal(status.pid, graceMs);
      this.#patch(projectId, run, key, { state: "exited", reason: "stopped" });
    }
  }

  async #stopExternal(pid: number, graceMs: number): Promise<void> {
    const kill = this.#deps.killPid ?? ((p: number, s: TreeSignal) => killProcessTree(p, s));
    const alive = this.#deps.pidAlive ?? defaultPidAlive;
    const steps: TreeSignal[] = ["SIGINT", "SIGTERM", "SIGKILL"];
    for (const signal of steps) {
      if (!alive(pid)) return;
      await kill(pid, signal).catch((err: unknown) => this.#log(`[run] ${signal} ${pid} failed`, err));
      if (signal !== "SIGKILL" && alive(pid)) await this.#sleep(graceMs);
    }
  }

  /**
   * `external`: a listener on a service's preferred port from inside its repo (a previous server
   * life), or, for a daemon command (sharedDaemons.ts), the machine's own instance wherever it runs
   * (`shared`: the stack uses it and never stops it).
   */
  async #markExternal(projectId: string, repos: RunRepo[], listening: { port: number; pid: number; command: string; cwd?: string }[]): Promise<void> {
    const realpath = this.#deps.realpath ?? fsRealpath;
    let run = this.#runs.get(projectId);
    const ownPids = new Set(Object.values(run?.session.services ?? {}).flatMap((s) => (LAUNCHED.has(s.state) && s.pid !== undefined ? [s.pid] : [])));
    const found = new Map<string, { pid: number; ports: Record<string, number>; shared: boolean }>();
    const add = (key: string, pid: number, listen: { name: string; port: number }, shared: boolean): void => {
      const entry = found.get(key) ?? { pid, ports: {}, shared };
      entry.ports[listen.name] = listen.port;
      found.set(key, entry);
    };
    for (const repo of repos) {
      if (repo.profile === undefined || repo.error !== undefined) continue;
      const root = await realpath(repo.path).catch(() => repo.path);
      for (const service of repo.profile.services) {
        const key = `${repo.repoKey}.${service.id}`;
        for (const listen of service.listens) {
          const hit = listening.find((l) => l.port === listen.port && l.cwd !== undefined && within(l.cwd, root));
          if (hit !== undefined) add(key, hit.pid, listen, false);
        }
        const daemon = daemonOf(service.command);
        if (found.has(key) || daemon === undefined) continue;
        for (const listen of service.listens) {
          const hit = listening.find((l) => l.port === listen.port && !ownPids.has(l.pid) && sameDaemon(daemon, l.command));
          if (hit !== undefined) add(key, hit.pid, listen, true);
        }
      }
    }
    if (run !== undefined) {
      let removed = false;
      for (const [key, status] of Object.entries(run.session.services)) {
        if (status.state === "external" && !found.has(key)) {
          delete run.session.services[key];
          removed = true;
        }
      }
      if (removed) this.#emit(projectId, { kind: "snapshot", session: structuredClone(run.session) });
    }
    for (const [key, hit] of found) {
      const state = run?.session.services[key]?.state;
      if (state === "starting" || state === "ready" || state === "running") continue;
      const prev = run?.session.services[key];
      if (state === "external" && prev?.pid === hit.pid && (prev.shared === true) === hit.shared) continue;
      run ??= this.#ensure(projectId);
      run.svcs.delete(key);
      this.#set(projectId, run, key, { state: "external", pid: hit.pid, ports: hit.ports, since: this.#now(), ...(hit.shared ? { shared: true } : {}) });
    }
  }
}

/**
 * Repos whose launched services (not `external`) run from another directory than the new plan puts them in:
 * each becomes one switch, with the session's checkout (or the main path) as `from`.
 */
function switchesOf(session: RunSession, plan: RunPlan, mains: { repoId: string; path: string }[]): RunSwitch[] {
  const before = new Map((session.plan?.rows ?? []).map((r) => [r.key, r]));
  const byRepo = new Map<string, string[]>();
  for (const row of plan.rows) {
    const state = session.services[row.key]?.state;
    const old = before.get(row.key);
    if (state === undefined || !LAUNCHED.has(state) || old === undefined || old.cwd === row.cwd) continue;
    byRepo.set(row.repoId, [...(byRepo.get(row.repoId) ?? []), row.key]);
  }
  const main = (repoId: string): RunCheckoutAt => ({ path: mains.find((m) => m.repoId === repoId)?.path ?? "" });
  return [...byRepo].map(([repoId, keys]) => ({
    repoId,
    from: session.checkouts?.[repoId] ?? main(repoId),
    to: plan.checkouts?.[repoId] ?? main(repoId),
    keys,
  }));
}
