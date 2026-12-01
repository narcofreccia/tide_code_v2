import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { ProjectPort } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import type { RunSupervisor } from "../run/supervisor.ts";
import { within, type HostListener, type PortLister } from "../workspace/ports.ts";
import type { PtyManager } from "../workspace/pty/index.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export interface PortDeps {
  engine: Pick<Engine, "getModel">;
  ports: Pick<PortLister, "listeners" | "list" | "parents">;
  ptys: Pick<PtyManager, "pids">;
  supervisor: Pick<RunSupervisor, "get" | "stop">;
  pollMs?: number;
  killPid?: (pid: number) => void | Promise<void>;
  /** tests: default `process.pid` / `process.cwd()` */
  serverPid?: number;
  serverCwd?: string;
  /** tests: default `fs.realpath` */
  realpath?: (path: string) => Promise<string>;
}

/** How many of the server's nearest ancestors count as what launched it (`pnpm dev`, `tauri dev`, the desktop app). */
const LAUNCHER_DEPTH = 3;
const LIVE = new Set(["starting", "ready", "running", "external"]);

/** Ancestors of `pid`, nearest first. */
function ancestors(pid: number, parents: Map<number, number>): number[] {
  const out: number[] = [];
  for (let cur = parents.get(pid), hops = 0; cur !== undefined && cur > 1 && hops < 64; cur = parents.get(cur), hops++) out.push(cur);
  return out;
}

interface Lineage {
  serverPid: number;
  serverCwd: string;
  parents: Map<number, number>;
  /** shell pids of every Tide terminal (thread terminals and run stacks) */
  ptyPids: Set<number>;
}

/**
 * Who started a listener, and whether stopping it would break Tide: the server and its ancestors, the
 * rest of what launched the server (the web dev server beside it), a harness CLI the server spawned
 * (its direct child) and a harness helper running from the server's own directory. A dev server an
 * agent started with its shell tool sits deeper under the harness, in the worktree: `agent`, stoppable.
 */
function classify({ serverPid, serverCwd, parents, ptyPids }: Lineage, pid: number, cwd: string | undefined): Pick<ProjectPort, "origin" | "protected"> {
  const chain = ancestors(pid, parents);
  const serverChain = ancestors(serverPid, parents);
  if (pid === serverPid || serverChain.includes(pid)) return { protected: true };
  if (ptyPids.has(pid) || chain.some((p) => ptyPids.has(p))) return { origin: "terminal" };
  if (chain.includes(serverPid)) return parents.get(pid) === serverPid || cwd === serverCwd ? { protected: true } : { origin: "agent" };
  const launchers = new Set(serverChain.slice(0, LAUNCHER_DEPTH));
  return chain.some((p) => launchers.has(p)) ? { protected: true } : { origin: "outside" };
}

const socketKey = ({ port, pid }: HostListener) => `${port}:${pid}`;
const contains = (root: string, cwd: string) => root === sep || within(cwd, root);

export async function projectPorts(deps: PortDeps, projectId: string, fresh = false): Promise<ProjectPort[]> {
  const model = deps.engine.getModel();
  const project = model.projects[projectId];
  if (project === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
  const listeners = await deps.ports.listeners({ fresh });
  if (listeners.length === 0) return [];

  const paths = new Map<string, Promise<string>>();
  const canonical = (path: string): Promise<string> => {
    const pending = paths.get(path) ?? (deps.realpath ?? realpath)(path).catch(() => resolve(path));
    paths.set(path, pending);
    return pending;
  };
  const terminalSockets = async (pids: number[]) =>
    new Set((pids.length > 0 ? await deps.ports.list(pids) : []).map(socketKey));

  const threads = Object.values(model.threads).filter((t) => t.projectId === projectId && t.archivedAt === undefined);
  const session = deps.supervisor.get(projectId);
  // terminal owners are thread ids and `run:<projectId>`
  const owners = [...Object.keys(model.threads), ...Object.keys(model.projects).map((id) => `run:${id}`)];
  const lineage: Lineage = {
    serverPid: deps.serverPid ?? process.pid,
    serverCwd: await canonical(deps.serverCwd ?? process.cwd()),
    parents: await deps.ports.parents(),
    ptyPids: new Set(owners.flatMap((owner) => deps.ptys.pids(owner))),
  };
  const [roots, checkouts, services] = await Promise.all([
    Promise.all([project.rootPath, ...(project.links ?? []).map((link) => link.path)].map(canonical)),
    Promise.all(threads.map(async (thread) => ({
      thread,
      path: thread.worktreePath !== undefined ? await canonical(thread.worktreePath) : undefined,
      sockets: await terminalSockets(deps.ptys.pids(thread.id)),
    }))),
    Object.entries(session?.services ?? {}).map(([key, status]) => ({
      key,
      status,
      row: session?.plan?.rows.find((row) => row.key === key),
    })),
  ]);
  checkouts.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0) ||
    a.thread.createdAt - b.thread.createdAt || a.thread.id.localeCompare(b.thread.id));

  const matched = await Promise.all(listeners.map(async (listener): Promise<ProjectPort | undefined> => {
    const { port, pid, command } = listener;
    const base = { port, pid, command, url: `http://127.0.0.1:${port}` };
    const key = socketKey(listener);
    const cwd = listener.cwd !== undefined ? await canonical(listener.cwd) : undefined;
    // a launched service's pid is its terminal shell: every listener below it is the service's, not
    // just the first per port (uvicorn --reload: the reloader and its worker share the socket)
    const chain = ancestors(pid, lineage.parents);
    const managed = services.find(({ status }) =>
      status.state !== "exited" && status.state !== "failed" && status.pid !== undefined &&
      (status.state === "external"
        ? status.pid === pid && Object.values(status.ports).includes(port)
        : status.pid === pid || chain.includes(status.pid)),
    );
    if (managed !== undefined) {
      const worktree = session?.worktree;
      const branch = worktree?.branch ?? (worktree !== undefined ? model.threads[worktree.threadId]?.branch : undefined) ??
        session?.plan?.rootBranch;
      const serviceCwd = cwd ?? managed.row?.cwd ?? worktree?.path ?? project.rootPath;
      return {
        ...base, source: "run-stack", serviceKey: managed.key, serviceLabel: managed.row?.name ?? managed.key, cwd: serviceCwd,
        ...(worktree !== undefined ? { threadId: worktree.threadId } : {}),
        ...(branch !== undefined ? { branch } : {}),
      };
    }
    const checkout = checkouts.find(({ path }) => path !== undefined && cwd !== undefined && contains(path, cwd)) ??
      checkouts.find(({ path, sockets }) => path !== undefined && sockets.has(key));
    if (checkout?.path !== undefined) {
      const { thread, path } = checkout;
      return {
        ...base, source: "worktree", threadId: thread.id,
        ...(thread.branch !== undefined ? { branch: thread.branch } : {}),
        cwd: cwd ?? path,
        ...classify(lineage, pid, cwd),
      };
    }
    if (roots.some((root) => cwd !== undefined && contains(root, cwd)) ||
        checkouts.some(({ path, sockets }) => path === undefined && sockets.has(key))) {
      return { ...base, source: "root", cwd: cwd ?? project.rootPath, ...classify(lineage, pid, cwd) };
    }
    return undefined;
  }));
  return matched.filter((port) => port !== undefined).sort((a, b) => a.port - b.port || a.pid - b.pid);
}

export function registerPortHandlers(router: RpcRouter, deps: PortDeps): void {
  const kill = async (pid: number): Promise<void> => {
    if (deps.killPid !== undefined) await deps.killPid(pid);
    else process.kill(pid, "SIGTERM");
  };

  router.register("ports.project", async ({ projectId, fresh }) => ({
    ports: await projectPorts(deps, projectId, fresh),
  }));

  router.registerStream("ports.subscribe", async ({ projectId }, { signal }, emit) => {
    let ports = await projectPorts(deps, projectId);
    if (signal.aborted) return () => {};
    let previous = JSON.stringify(ports);
    emit({ ports });

    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        ports = await projectPorts(deps, projectId, true);
        const next = JSON.stringify(ports);
        if (!signal.aborted && next !== previous) {
          previous = next;
          emit({ ports });
        }
      } catch {
        // A failed probe leaves the last good snapshot on screen. Retry on the next tick.
      } finally {
        if (!signal.aborted) timer = setTimeout(poll, deps.pollMs ?? 3000);
      }
    };
    if (!signal.aborted) timer = setTimeout(poll, deps.pollMs ?? 3000);
    return () => clearTimeout(timer);
  });

  router.register("ports.kill", async ({ projectId, pid }) => {
    if (deps.engine.getModel().projects[projectId] === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    if (pid === process.pid || !Number.isSafeInteger(pid) || pid <= 1) throw new RpcException("forbidden", `refusing to stop PID ${pid}`);
    const ports = await projectPorts(deps, projectId, true);
    const owned = ports.filter((port) => port.pid === pid);
    if (owned.length === 0) throw new RpcException("not-found", `PID ${pid} has no listener in project ${projectId}`);
    const service = owned.find((port) => port.source === "run-stack" && port.serviceKey !== undefined);
    if (service !== undefined) await deps.supervisor.stop(projectId, service.serviceKey);
    else if (owned.some((port) => port.protected === true)) throw new RpcException("forbidden", `PID ${pid} is Tide itself or a thread's harness`);
    else await kill(pid);
    return { ok: true };
  });

  router.register("ports.stopAll", async ({ projectId }) => {
    const ports = await projectPorts(deps, projectId, true);
    const services = Object.values(deps.supervisor.get(projectId)?.services ?? {}).filter((s) => LIVE.has(s.state) && s.shared !== true).length;
    await deps.supervisor.stop(projectId);
    const pids = new Set(ports.filter((port) => port.source !== "run-stack" && port.protected !== true).map((port) => port.pid));
    let stopped = services;
    for (const pid of pids) {
      try {
        await kill(pid);
        stopped += 1;
      } catch {
        // gone since the snapshot (a child of a service the stack just stopped)
      }
    }
    return { stopped };
  });
}
