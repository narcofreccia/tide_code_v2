import type { ReadModel, RunRepo, RunService } from "@tide/contracts";
import { describe, expect, it, vi } from "vitest";
import { PortLister, type HostListener } from "../workspace/ports.ts";
import { fakeBackend } from "../workspace/pty/fakeBackend.ts";
import type { TreeSignal } from "../workspace/pty/killTree.ts";
import { PtyManager } from "../workspace/pty/manager.ts";
import { STOP_PREFIX, stopOwnedProcesses, type ShutdownStopDeps, type StopLine, type StopState } from "./shutdownStop.ts";
import { RunSupervisor } from "./supervisor.ts";
import { clock } from "./testing/clock.ts";

const SERVER_PID = 50;

const svc = (id: string, over: Partial<RunService> = {}): RunService => ({
  id, name: id, command: `run-${id}`, listens: [], connects: [], env: {}, readiness: { kind: "none" }, ...over,
});
const backend = (services: RunService[]): RunRepo => ({
  repoId: "root", repoKey: "backend", path: "/src/backend", label: "backend", stale: false,
  profile: { version: 1, repoKey: "backend", services, source: "manifest", manifestHash: "h", generatedAt: 0, warnings: [] },
});
const api = svc("api", { listens: [{ name: "http", port: 8000, how: "env", envVar: "PORT" }] });
const redis = svc("redis", { command: "redis-server", kind: "worker", listens: [{ name: "redis", port: 6379, how: "flag", flag: "--port" }], readiness: { kind: "port", listen: "redis" } });

interface Proc extends HostListener {
  ppid: number;
}

function setup(repos: RunRepo[] = [backend([api, redis])]) {
  const c = clock();
  const fake = fakeBackend();
  const ptys = new PtyManager({ backend: fake.backend, schedule: c.schedule, sleep: c.sleep, children: async () => [1] });
  const model = {
    projects: { p1: { id: "p1", title: "Shop", rootPath: "/src/backend", createdAt: 0, updatedAt: 0 } },
    threads: { t1: { id: "t1", projectId: "p1", title: "t1", worktreePath: "/wt/t1", branch: "t1", createdAt: 1, updatedAt: 1 } },
  } as unknown as ReadModel;
  /** listening processes on the fake host */
  const procs: Proc[] = [{ port: 6379, pid: 777, command: "redis-server", cwd: "/", ppid: 1 }];
  const probe = {
    listeners: vi.fn(async () => ({ kind: "lsof" as const, text: procs.map((p) => `p${p.pid}\nc${p.command}\nn*:${p.port}`).join("\n") })),
    processes: vi.fn(async () => [`${SERVER_PID} 40 node`, "40 1 zsh", ...procs.map((p) => `${p.pid} ${p.ppid} ${p.command}`), "3500 50 claude"].join("\n")),
    cwds: async (pids: number[]) => new Map(procs.filter((p) => pids.includes(p.pid) && p.cwd !== undefined).map((p) => [p.pid, p.cwd as string] as const)),
  };
  const ports = new PortLister({ probe });
  const signalled: [number, TreeSignal][] = [];
  const alive = new Set<number>();
  /** the signal each pid dies on (none: it never dies) */
  const diesOn = new Map<number, TreeSignal>();
  /** a test's extra effect of a signal (a fake terminal dying on the last-resort SIGKILL) */
  let onKill = (_pid: number, _signal: TreeSignal): void => {};
  const killPid = async (pid: number, signal: TreeSignal): Promise<void> => {
    signalled.push([pid, signal]);
    if (diesOn.get(pid) === signal) alive.delete(pid);
    onKill(pid, signal);
  };
  const sup = new RunSupervisor({
    ptys, ports, model: () => model, profilesFor: async () => repos,
    now: c.now, sleep: c.sleep, host: () => "127.0.0.1", killPid, pidAlive: (pid) => alive.has(pid), realpath: async (p) => p,
  });
  const lines: string[] = [];
  const logs: string[] = [];
  const deps = (over: Partial<ShutdownStopDeps> = {}): ShutdownStopDeps => ({
    model: () => model, supervisor: sup, ptys, ports, sessionsAlive: () => false,
    log: (msg) => void (msg.startsWith(STOP_PREFIX) ? lines : logs).push(msg),
    sleep: c.sleep, killPid, pidAlive: (pid) => alive.has(pid), serverPid: SERVER_PID, serverCwd: "/srv", realpath: async (p) => p,
    ...over,
  });
  /** starts the stop; `finish` runs it to its end on the manual clock */
  const begin = (over: Partial<ShutdownStopDeps> = {}) => {
    let done = false;
    const stopping = stopOwnedProcesses(deps(over)).then(() => {
      done = true;
    });
    return {
      done: () => done,
      async finish(): Promise<void> {
        await c.advance(10_000);
        expect(done).toBe(true);
        await stopping;
      },
    };
  };
  const run = (over: Partial<ShutdownStopDeps> = {}): Promise<void> => begin(over).finish();
  const parsed = (): StopLine[] => lines.map((line) => {
    expect(line.startsWith(`${STOP_PREFIX} {`)).toBe(true);
    return JSON.parse(line.slice(STOP_PREFIX.length + 1)) as StopLine;
  });
  /** each id: `stopping`, then exactly one outcome; returns id → outcome */
  const outcomes = (): Record<string, StopState> => {
    const states = new Map<string, StopState[]>();
    for (const line of parsed()) states.set(line.id, [...(states.get(line.id) ?? []), line.state]);
    return Object.fromEntries([...states].map(([id, [first, outcome, ...rest]]) => {
      expect(first, id).toBe("stopping");
      expect(["stopped", "survived"], id).toContain(outcome);
      expect(rest, id).toEqual([]);
      return [id, outcome as StopState];
    }));
  };
  const listen = (proc: Proc, dies?: TreeSignal): void => {
    procs.push(proc);
    alive.add(proc.pid);
    if (dies !== undefined) diesOn.set(proc.pid, dies);
  };
  /** starts the stack and returns the api's terminal */
  const startApi = async () => {
    await sup.start("p1");
    await c.advance(300);
    const pty = fake.handles.find((h) => h.spec.cwd === "/src/backend" && h.written.some((w) => w.includes("run-api")));
    if (pty === undefined) throw new Error("no api terminal");
    return pty;
  };
  return {
    c, fake, ptys, sup, procs, probe, signalled, alive, lines, logs, run, begin, parsed, outcomes, listen, startApi,
    setOnKill: (fn: (pid: number, signal: TreeSignal) => void) => {
      onKill = fn;
    },
  };
}

describe("stopOwnedProcesses", () => {
  it("stops the stack's services and the listeners of Tide's terminals and agents, and reports each", async () => {
    const t = setup();
    await t.sup.plan("p1"); // adopts the machine's redis as shared
    const apiPty = await t.startApi();
    apiPty.diesOn = new Set(["SIGINT"]);
    t.listen({ port: 8000, pid: 2001, command: "python", cwd: "/src/backend", ppid: apiPty.pid });
    // a thread terminal running a dev server, an agent's dev server under the harness, one started outside, the harness itself
    await t.ptys.create({ ownerId: "t1", cwd: "/wt/t1", cols: 80, rows: 24 });
    const terminalPid = t.fake.handles[1]?.pid as number;
    t.listen({ port: 5173, pid: 3001, command: "node", cwd: "/wt/t1", ppid: terminalPid }, "SIGINT");
    t.listen({ port: 4000, pid: 3002, command: "next-server", cwd: "/src/backend", ppid: 3500 }, "SIGTERM");
    t.listen({ port: 4001, pid: 3002, command: "next-server", cwd: "/src/backend", ppid: 3500 });
    t.listen({ port: 4100, pid: 3003, command: "rails", cwd: "/src/backend", ppid: 1 });
    t.listen({ port: 4200, pid: 3004, command: "claude", cwd: "/src/backend", ppid: SERVER_PID });

    await t.run({ sessionsAlive: () => true });

    expect(t.outcomes()).toEqual({ "run:p1:backend.api": "stopped", "pid:3002": "stopped", "pid:3001": "stopped" });
    const lines = t.parsed();
    expect(lines[0]).toEqual({ id: "run:p1:backend.api", name: "api", detail: "Run stack · Shop", ports: [8000], pid: apiPty.pid, state: "stopping" });
    expect(lines).toContainEqual({ id: "pid:3001", name: "node", detail: "terminal · Shop", ports: [5173], pid: 3001, state: "stopping" });
    expect(lines).toContainEqual({ id: "pid:3002", name: "next-server", detail: "started by an agent · Shop", ports: [4000, 4001], pid: 3002, state: "stopping" });

    // the service through the supervisor (its terminal's tree), the rest with the tree kill
    expect(apiPty.signals).toEqual(["SIGINT"]);
    expect(t.sup.get("p1")?.services["backend.api"]?.state).toBe("exited");
    expect(t.signalled).toEqual([[3002, "SIGINT"], [3001, "SIGINT"], [3002, "SIGTERM"]]);
    // the shared redis, the outside listener and the harness are neither signalled nor reported
    expect(lines.some((l) => l.pid === 777 || l.pid === 3003 || l.pid === 3004)).toBe(false);
    expect(t.sup.get("p1")?.services["backend.redis"]).toMatchObject({ state: "external", shared: true });
    expect(t.logs).toEqual([]);
  });

  it("signals the services at once, without waiting for the listing", async () => {
    const t = setup();
    const apiPty = await t.startApi();
    apiPty.diesOn = new Set(["SIGINT"]);
    t.probe.listeners.mockReturnValue(new Promise(() => {})); // an lsof that never answers
    const stop = t.begin({ sessionsAlive: () => true });
    await t.c.flush();
    expect(apiPty.signals).toEqual(["SIGINT"]);
    expect(t.parsed().map((l) => [l.id, l.state])).toEqual([["run:p1:backend.api", "stopping"], ["run:p1:backend.api", "stopped"]]);
    await stop.finish();
    expect(t.logs).toEqual(["[app] listing listeners on shutdown timed out"]);
  });

  it("at the cap, SIGKILLs what is left once: stopped if that ends it, else survived", async () => {
    const t = setup();
    const apiPty = await t.startApi();
    apiPty.diesOn = new Set(); // the terminal's own escalation never ends it
    t.setOnKill((pid, signal) => {
      if (pid === apiPty.pid && signal === "SIGKILL") apiPty.exit(137);
    });
    await t.ptys.create({ ownerId: "t1", cwd: "/wt/t1", cols: 80, rows: 24 });
    t.listen({ port: 5173, pid: 3001, command: "node", cwd: "/wt/t1", ppid: t.fake.handles[1]?.pid as number });

    const stop = t.begin({ graceMs: 2000, capMs: 3500 });
    await t.c.advance(3500 + 300); // the cap, then at most a few hundred ms
    expect(stop.done()).toBe(true);

    expect(t.outcomes()).toEqual({ "run:p1:backend.api": "stopped", "pid:3001": "survived" });
    expect(t.signalled).toEqual([[3001, "SIGINT"], [3001, "SIGTERM"], [apiPty.pid, "SIGKILL"], [3001, "SIGKILL"]]);
    // the supervisor's escalation, still under way for a terminal that is gone, runs out without an error
    await stop.finish();
    expect(t.logs).toEqual([]);
  });

  it("reports survived when the last step leaves it alive", async () => {
    const t = setup();
    await t.ptys.create({ ownerId: "t1", cwd: "/wt/t1", cols: 80, rows: 24 });
    t.listen({ port: 5173, pid: 3001, command: "node", cwd: "/wt/t1", ppid: t.fake.handles[0]?.pid as number });
    await t.run();
    expect(t.signalled).toEqual([[3001, "SIGINT"], [3001, "SIGTERM"], [3001, "SIGKILL"]]);
    expect(t.outcomes()).toEqual({ "pid:3001": "survived" });
  });

  for (const when of ["before", "after"] as const) {
    it(`stops a service when the supervisor is closed ${when} the stop starts`, async () => {
      const t = setup([backend([api])]);
      const apiPty = await t.startApi();
      apiPty.diesOn = new Set(["SIGTERM"]); // the escalation has to go on past the first wait
      if (when === "before") t.sup.close();
      const stop = t.begin();
      if (when === "after") t.sup.close();
      await stop.finish();
      expect(apiPty.signals).toEqual(["SIGINT", "SIGTERM"]);
      expect(t.outcomes()).toEqual({ "run:p1:backend.api": "stopped" });
      expect(t.ptys.alive(t.ptys.list("run:p1")[0]?.ptyId ?? "")).toBe(false);
    });
  }

  it("prints nothing and lists nothing when nothing could have started a listener", async () => {
    const t = setup();
    await t.run();
    expect(t.lines).toEqual([]);
    expect(t.probe.listeners).not.toHaveBeenCalled();
    expect(t.probe.processes).not.toHaveBeenCalled();
  });

  it("prints nothing when a harness is alive but nothing of Tide's listens", async () => {
    const t = setup();
    t.listen({ port: 4100, pid: 3003, command: "rails", cwd: "/src/backend", ppid: 1 });
    await t.run({ sessionsAlive: () => true });
    expect(t.probe.listeners).toHaveBeenCalledTimes(1);
    expect(t.lines).toEqual([]);
    expect(t.signalled).toEqual([]);
  });

  it("still stops the services when listing the listeners fails", async () => {
    const t = setup([backend([api])]);
    const apiPty = await t.startApi();
    apiPty.diesOn = new Set(["SIGTERM"]);
    t.probe.listeners.mockRejectedValue(new Error("lsof gone"));

    await t.run({ sessionsAlive: () => true });

    expect(t.outcomes()).toEqual({ "run:p1:backend.api": "stopped" });
    expect(apiPty.signals).toEqual(["SIGINT", "SIGTERM"]);
    expect(t.logs).toEqual(["[app] listing listeners on shutdown failed"]);
  });
});
