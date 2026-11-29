import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { ProjectPort } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import type { RunSupervisor } from "../run/supervisor.ts";
import { within, type HostListener, type PortLister } from "../workspace/ports.ts";
import type { PtyManager } from "../workspace/pty/index.ts";
import { RpcException, type RpcRouter } from "./router.ts";

interface PortDeps {
  engine: Pick<Engine, "getModel">;
  ports: Pick<PortLister, "listeners" | "list">;
  ptys: Pick<PtyManager, "pids">;
  supervisor: Pick<RunSupervisor, "get" | "stop">;
  pollMs?: number;
  killPid?: (pid: number) => void | Promise<void>;
}

const socketKey = ({ port, pid }: HostListener) => `${port}:${pid}`;
const contains = (root: string, cwd: string) => root === sep || within(cwd, root);

async function projectPorts(deps: PortDeps, projectId: string, fresh = false): Promise<ProjectPort[]> {
  const model = deps.engine.getModel();
  const project = model.projects[projectId];
  if (project === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
  const listeners = await deps.ports.listeners({ fresh });
  if (listeners.length === 0) return [];

  const paths = new Map<string, Promise<string>>();
  const canonical = (path: string): Promise<string> => {
    const pending = paths.get(path) ?? realpath(path).catch(() => resolve(path));
    paths.set(path, pending);
    return pending;
  };
  const terminalSockets = async (pids: number[]) =>
    new Set((pids.length > 0 ? await deps.ports.list(pids) : []).map(socketKey));

  const threads = Object.values(model.threads).filter((t) => t.projectId === projectId && t.archivedAt === undefined);
  const session = deps.supervisor.get(projectId);
  const [roots, checkouts, services] = await Promise.all([
    Promise.all([project.rootPath, ...(project.links ?? []).map((link) => link.path)].map(canonical)),
    Promise.all(threads.map(async (thread) => ({
      thread,
      path: thread.worktreePath !== undefined ? await canonical(thread.worktreePath) : undefined,
      sockets: await terminalSockets(deps.ptys.pids(thread.id)),
    }))),
    Promise.all(Object.entries(session?.services ?? {}).map(async ([key, status]) => ({
      key,
      status,
      row: session?.plan?.rows.find((row) => row.key === key),
      sockets: await terminalSockets(status.pid !== undefined && status.state !== "external" &&
        status.state !== "exited" && status.state !== "failed" ? [status.pid] : []),
    }))),
  ]);
  checkouts.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0) ||
    a.thread.createdAt - b.thread.createdAt || a.thread.id.localeCompare(b.thread.id));

  const matched = await Promise.all(listeners.map(async (listener): Promise<ProjectPort | undefined> => {
    const { port, pid, command } = listener;
    const base = { port, pid, command, url: `http://127.0.0.1:${port}` };
    const key = socketKey(listener);
    const cwd = listener.cwd !== undefined ? await canonical(listener.cwd) : undefined;
    const managed = services.find(({ status, sockets }) =>
      status.state !== "exited" && status.state !== "failed" &&
      (status.state === "external"
        ? status.pid === pid && Object.values(status.ports).includes(port)
        : status.pid === pid || sockets.has(key)),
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
      };
    }
    if (roots.some((root) => cwd !== undefined && contains(root, cwd)) ||
        checkouts.some(({ path, sockets }) => path === undefined && sockets.has(key))) {
      return { ...base, source: "root", cwd: cwd ?? project.rootPath };
    }
    return undefined;
  }));
  return matched.filter((port) => port !== undefined).sort((a, b) => a.port - b.port || a.pid - b.pid);
}

export function registerPortHandlers(router: RpcRouter, deps: PortDeps): void {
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
    else if (deps.killPid !== undefined) await deps.killPid(pid);
    else process.kill(pid, "SIGTERM");
    return { ok: true };
  });
}
