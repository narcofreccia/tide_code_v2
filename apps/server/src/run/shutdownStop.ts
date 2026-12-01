import type { ReadModel } from "@tide/contracts";
import { projectPorts, type PortDeps } from "../rpc/ports.ts";
import type { PortLister } from "../workspace/ports.ts";
import { killProcessTree, type TreeSignal } from "../workspace/pty/killTree.ts";
import type { PtyManager } from "../workspace/pty/manager.ts";
import type { RunSupervisor } from "./supervisor.ts";

/** Prefix of the lines the desktop shell parses into its closing screen. */
export const STOP_PREFIX = "[tide-stop]";
/** Per escalation step at shutdown (the Stop button waits 3 s; the desktop shell force-kills the server 8 s after asking). */
export const SHUTDOWN_GRACE_MS = 1000;
/** The whole stop, listing included: whatever is still running then is reported `survived`. */
export const SHUTDOWN_CAP_MS = 4000;
/** How often a wait checks whether a listener died. */
const ALIVE_POLL_MS = 100;
/** At the cap: how long the last-resort SIGKILL may take, then how long before the one liveness check. */
const LAST_KILL_MS = 200;
const LAST_CHECK_MS = 100;

export type StopState = "stopping" | "stopped" | "survived";

/** One `[tide-stop]` line (JSON after the prefix). */
export interface StopLine {
  id: string;
  name: string;
  detail: string;
  ports: number[];
  pid?: number;
  state: StopState;
}

export interface ShutdownStopDeps {
  model(): ReadModel;
  /** absent when the server never listened (no run stacks then) */
  supervisor?: Pick<RunSupervisor, "launched" | "stop" | "get">;
  ptys: Pick<PtyManager, "pids" | "alive" | "hasLive">;
  ports: Pick<PortLister, "listeners" | "list" | "parents">;
  /** true while a provider session is open: its harness may have started a listener */
  sessionsAlive(): boolean;
  /** receives each `[tide-stop]` line and the failures */
  log(msg: string, data?: unknown): void;
  graceMs?: number;
  capMs?: number;
  sleep?: (ms: number) => Promise<void>;
  killPid?: (pid: number, signal: TreeSignal) => Promise<void>;
  pidAlive?: (pid: number) => boolean;
  serverPid?: number;
  serverCwd?: string;
  /** tests: default `fs.realpath` (the listing's path lookups) */
  realpath?: (path: string) => Promise<string>;
}

interface Target {
  line: Omit<StopLine, "state">;
  /** resolves true once the target is gone */
  stop(): Promise<boolean>;
  /** after the last-resort SIGKILL */
  gone(): boolean;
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

/**
 * Server shutdown: stops what Tide started (its run-stack services, and listeners a Tide terminal or an
 * agent started) and reports each on stderr as `[tide-stop] {json}`: `stopping` when its stop starts,
 * then exactly one `stopped` or `survived`. Unfinished at the cap: one last SIGKILL to the tree. Never a shared daemon, an adopted `external` service, a protected
 * process or one started outside Tide. Never rejects; bounded by `capMs`.
 */
export async function stopOwnedProcesses(deps: ShutdownStopDeps): Promise<void> {
  const grace = deps.graceMs ?? SHUTDOWN_GRACE_MS;
  const cap = deps.capMs ?? SHUTDOWN_CAP_MS;
  const sleep = deps.sleep ?? realSleep;
  const services = (() => {
    try {
      return serviceTargets(deps, grace);
    } catch (err) {
      deps.log("[app] listing run-stack services on shutdown failed", err);
      return [];
    }
  })();
  // no terminal and no harness alive: nothing Tide started can be listening, so no lsof runs
  const mayListen = deps.ptys.hasLive() || deps.sessionsAlive();
  if (services.length === 0 && !mayListen) return;

  const capped = sleep(cap).then(() => "cap" as const);
  const print = (line: StopLine): void => deps.log(`${STOP_PREFIX} ${JSON.stringify(line)}`);
  /** started and not reported yet */
  const pending = new Map<string, Target>();
  const finish = (line: Target["line"], state: StopState): void => {
    if (!pending.delete(line.id)) return;
    print({ ...line, state });
  };
  const runs: Promise<void>[] = [];
  const launch = (targets: Target[]): void => {
    for (const target of targets) {
      if (pending.has(target.line.id)) continue;
      pending.set(target.line.id, target);
      print({ ...target.line, state: "stopping" });
      runs.push(target.stop().then(
        (gone) => finish(target.line, gone ? "stopped" : "survived"),
        (err: unknown) => {
          deps.log(`[app] stopping ${target.line.id} on shutdown failed`, err);
          finish(target.line, "survived");
        },
      ));
    }
  };

  // the services are signalled at once; the other listeners join when the listing (half the cap at most) returns
  launch(services);
  if (mayListen) {
    const listed = listenerTargets(deps, grace, sleep).catch((err: unknown) => {
      deps.log("[app] listing listeners on shutdown failed", err);
      return [];
    });
    const found = await Promise.race([listed, sleep(cap / 2).then(() => "cap" as const)]);
    if (found === "cap") deps.log("[app] listing listeners on shutdown timed out");
    else launch(found);
  }
  if (pending.size === 0) return;
  await Promise.race([Promise.all(runs), capped]);
  if (pending.size > 0) await lastResort(deps, [...pending.values()], sleep, finish);
}

/** At the cap: one SIGKILL to each unfinished tree, one liveness check, then `stopped` or `survived`. Bounded, never rejects. */
async function lastResort(deps: ShutdownStopDeps, left: Target[], sleep: (ms: number) => Promise<void>, finish: (line: Target["line"], state: StopState) => void): Promise<void> {
  const kill = deps.killPid ?? ((p: number, s: TreeSignal) => killProcessTree(p, s));
  const kills = left.flatMap(({ line }) => line.pid === undefined ? [] : [
    kill(line.pid, "SIGKILL").catch((err: unknown) => deps.log(`[app] SIGKILL ${line.pid} at the shutdown cap failed`, err)),
  ]);
  await Promise.race([Promise.all(kills), sleep(LAST_KILL_MS)]);
  await sleep(LAST_CHECK_MS);
  for (const target of left) {
    let gone = false;
    try {
      gone = target.gone();
    } catch (err) {
      deps.log(`[app] checking ${target.line.id} at the shutdown cap failed`, err);
    }
    finish(target.line, gone ? "stopped" : "survived");
  }
}

function serviceTargets(deps: ShutdownStopDeps, grace: number): Target[] {
  const { supervisor } = deps;
  if (supervisor === undefined) return [];
  const model = deps.model();
  return supervisor.launched().map((svc) => ({
    line: {
      id: `run:${svc.projectId}:${svc.key}`,
      name: svc.name,
      detail: `Run stack · ${model.projects[svc.projectId]?.title ?? svc.projectId}`,
      ports: svc.ports,
      ...(svc.pid !== undefined ? { pid: svc.pid } : {}),
    },
    stop: async () => {
      // through the supervisor, so the session's state stays consistent (the Stop button's path)
      await supervisor.stop(svc.projectId, svc.key, { graceMs: grace });
      return !deps.ptys.alive(svc.ptyId);
    },
    gone: () => !deps.ptys.alive(svc.ptyId),
  }));
}

/** Listeners of every project that a Tide terminal or an agent started (`ports.ts` attribution). */
async function listenerTargets(deps: ShutdownStopDeps, grace: number, sleep: (ms: number) => Promise<void>): Promise<Target[]> {
  const model = deps.model();
  const portDeps: PortDeps = {
    engine: { getModel: () => model },
    ports: deps.ports,
    ptys: deps.ptys,
    supervisor: deps.supervisor ?? { get: () => undefined, stop: async () => {} },
    ...(deps.serverPid !== undefined ? { serverPid: deps.serverPid } : {}),
    ...(deps.serverCwd !== undefined ? { serverCwd: deps.serverCwd } : {}),
    ...(deps.realpath !== undefined ? { realpath: deps.realpath } : {}),
  };
  const byPid = new Map<number, Target["line"]>();
  let fresh = true;
  for (const project of Object.values(model.projects)) {
    // one fresh host snapshot; the other projects read it from the lister's cache
    const ports = await projectPorts(portDeps, project.id, fresh);
    fresh = false;
    for (const port of ports) {
      if (port.source === "run-stack" || port.protected === true || (port.origin !== "agent" && port.origin !== "terminal")) continue;
      const seen = byPid.get(port.pid);
      if (seen !== undefined) {
        if (!seen.ports.includes(port.port)) seen.ports = [...seen.ports, port.port].sort((a, b) => a - b);
        continue;
      }
      byPid.set(port.pid, {
        id: `pid:${port.pid}`,
        name: port.command,
        detail: `${port.origin === "agent" ? "started by an agent" : "terminal"} · ${project.title}`,
        ports: [port.port],
        pid: port.pid,
      });
    }
  }
  const alive = deps.pidAlive ?? defaultPidAlive;
  return [...byPid.values()].map((line) => ({
    line,
    stop: () => stopTree(deps, line.pid as number, grace, sleep),
    gone: () => !alive(line.pid as number),
  }));
}

/** SIGINT, wait, SIGTERM, wait, SIGKILL, wait; each wait ends once the process is gone. */
async function stopTree(deps: ShutdownStopDeps, pid: number, grace: number, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  const kill = deps.killPid ?? ((p: number, s: TreeSignal) => killProcessTree(p, s));
  const alive = deps.pidAlive ?? defaultPidAlive;
  for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
    if (!alive(pid)) return true;
    await kill(pid, signal).catch((err: unknown) => deps.log(`[app] ${signal} ${pid} on shutdown failed`, err));
    for (let waited = 0; waited < grace && alive(pid); waited += ALIVE_POLL_MS) await sleep(Math.min(ALIVE_POLL_MS, grace - waited));
  }
  return !alive(pid);
}
