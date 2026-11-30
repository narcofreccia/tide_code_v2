import type { RunSession } from "@tide/contracts";
import { RpcException } from "../rpc/router.ts";
import type { PortLister } from "../workspace/ports.ts";
import { killProcessTree, type TreeSignal } from "../workspace/pty/killTree.ts";

const LIVE = new Set(["starting", "ready", "running", "external"]);

export interface FreePortDeps {
  ports: Pick<PortLister, "list" | "listeners">;
  /** the project's run session (RunSupervisor.get) */
  session(projectId: string): RunSession | undefined;
  /** RunSupervisor.stop for one service */
  stopService(projectId: string, key: string): Promise<void>;
  /** shell pids of every live Tide terminal (thread terminals and run stacks) */
  ptyPids(): number[];
  /** default process.pid */
  serverPid?: number;
  /** the port the server listens on, when known */
  serverPort?: () => number | undefined;
  /** default killProcessTree */
  kill?: (pid: number, signal: TreeSignal) => Promise<void>;
}

/**
 * `run.freePort`: stops whatever listens on `port` so the plan can keep its preferred port. A service
 * of the project's own stack goes through the supervisor. Refused (`conflict`): the server itself, its
 * port, and processes that descend from the server outside any Tide terminal (a harness CLI: killing it
 * kills a thread). Anything else gets SIGTERM on its tree; nothing waits for the port to free.
 */
export async function freePort(deps: FreePortDeps, projectId: string, port: number): Promise<{ stopped: boolean }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RpcException("invalid-params", `port ${port} is outside 1-65535`);
  const holders = (await deps.ports.listeners({ fresh: true })).filter((l) => l.port === port);
  if (holders.length === 0) return { stopped: false };

  const pids = new Set(holders.map((h) => h.pid));
  const session = deps.session(projectId);
  for (const [key, status] of Object.entries(session?.services ?? {})) {
    if (!LIVE.has(status.state)) continue;
    if (Object.values(status.ports).includes(port) || (status.pid !== undefined && pids.has(status.pid))) {
      await deps.stopService(projectId, key);
      return { stopped: true };
    }
  }

  const serverPid = deps.serverPid ?? process.pid;
  if (port === deps.serverPort?.()) throw new RpcException("conflict", `port ${port} is the Tide server's own port`);
  if (pids.has(serverPid)) throw new RpcException("conflict", `port ${port} is held by the Tide server itself`);
  // `list` reuses the snapshot `listeners({ fresh })` just took; it keeps the first listener per port
  const holds = (found: { port: number; pid: number }[]): boolean => found.some((l) => l.port === port && pids.has(l.pid));
  const underServer = holds(await deps.ports.list([serverPid]));
  const ptyPids = deps.ptyPids();
  const underPty = ptyPids.length > 0 && holds(await deps.ports.list(ptyPids));
  if (underServer && !underPty) {
    const command = holders[0]?.command ?? "?";
    throw new RpcException("conflict", `port ${port} is held by ${command} (pid ${[...pids].join(", ")}), a process Tide runs for a thread; stop it from its thread`);
  }

  const kill = deps.kill ?? ((pid: number, signal: TreeSignal) => killProcessTree(pid, signal));
  for (const pid of pids) await kill(pid, "SIGTERM");
  return { stopped: true };
}
