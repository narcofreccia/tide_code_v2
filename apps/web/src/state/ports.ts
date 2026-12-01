import { useEffect } from "react";
import { create } from "zustand";
import type { ProjectPort } from "@tide/contracts";
import { errorText } from "../lib/dispatchOrToast.ts";
import { projectDeviceLimitOf, refusedForLimit } from "./deviceAccess.ts";
import { call, stream, useModel, type StreamControl } from "./model.ts";
import { onReconnect } from "./reconnect.ts";
import { isMethodNotFound, STOP_ALL, stopStack, whileStopping } from "./run.ts";
import { showToast } from "./toast.ts";

// Phase A: a project's live listening ports (`ports.subscribe`), ref-counted per project like
// the run session. An older server answers `method-not-found`: the list just stays empty.

interface PortsState {
  portsByProject: Record<string, ProjectPort[]>;
}

export const usePorts = create<PortsState>(() => ({ portsByProject: {} }));

const NO_PORTS: ProjectPort[] = [];

function setPorts(projectId: string, ports: ProjectPort[]): void {
  usePorts.setState((s) => ({ portsByProject: { ...s.portsByProject, [projectId]: ports } }));
}

const subscriptions = new Map<string, { count: number; control: StreamControl }>();

function openStream(projectId: string): StreamControl {
  const control = stream("ports.subscribe", { projectId }, (chunk) => setPorts(projectId, chunk.ports));
  control.done.catch((error: unknown) => {
    if (isMethodNotFound(error)) setPorts(projectId, NO_PORTS);
  });
  return control;
}

/** Keeps the project's ports live while retained; the last release cancels the stream. */
export function subscribeProjectPorts(projectId: string): () => void {
  const sub = subscriptions.get(projectId);
  if (sub) sub.count += 1;
  else subscriptions.set(projectId, { count: 1, control: openStream(projectId) });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = subscriptions.get(projectId);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    current.control.cancel();
    subscriptions.delete(projectId);
  };
}

onReconnect((envId) => {
  for (const [projectId, sub] of subscriptions) {
    if (envId !== undefined && useModel.getState().ownership.projects[projectId] !== envId) continue;
    sub.control.cancel();
    sub.control = openStream(projectId);
  }
});

/** The project's live ports (run stack, worktrees, root); subscribes while mounted. */
export function useProjectPorts(projectId: string | undefined): ProjectPort[] {
  useEffect(() => (projectId === undefined ? undefined : subscribeProjectPorts(projectId)), [projectId]);
  return usePorts((s) => (projectId === undefined ? undefined : s.portsByProject[projectId])) ?? NO_PORTS;
}

/** Pure: the ports that belong to one thread (its worktree), or the root checkout's for a worktree-less thread. */
export function portsOfThread(ports: ProjectPort[], threadId: string, hasWorktree: boolean): ProjectPort[] {
  return ports.filter((p) => p.threadId === threadId || (!hasWorktree && p.source === "root"));
}

export function useThreadPorts(projectId: string | undefined, threadId: string | undefined): ProjectPort[] {
  const ports = useProjectPorts(projectId);
  const hasWorktree = useModel((s) => (threadId === undefined ? false : s.model.threads[threadId]?.worktreePath !== undefined));
  if (threadId === undefined) return NO_PORTS;
  const mine = portsOfThread(ports, threadId, hasWorktree);
  return mine.length === 0 ? NO_PORTS : mine;
}

export async function killProjectPort(projectId: string, pid: number): Promise<void> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return;
  try {
    await call("ports.kill", { projectId, pid });
  } catch (error) {
    showToast(`Stop failed: ${errorText(error)}`);
  }
}

export const PROTECTED_PORT = "Tide itself or a thread's harness: not stopped from here";

/** Listeners of the project the run stack does not manage: from a terminal, an agent, or outside Tide. */
export function otherServers(ports: ProjectPort[]): ProjectPort[] {
  return ports.filter((p) => p.source !== "run-stack");
}

/** How many processes besides the stack `stopAllServers` stops. */
export function stoppableOthers(ports: ProjectPort[]): number {
  return new Set(otherServers(ports).filter((p) => p.protected !== true).map((p) => p.pid)).size;
}

/** Stops the run stack and every other server of the project the server does not protect. */
export async function stopAllServers(projectId: string): Promise<void> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return;
  try {
    await whileStopping(projectId, STOP_ALL, () => call("ports.stopAll", { projectId }));
  } catch (error) {
    if (!isMethodNotFound(error)) {
      showToast(`Stop failed: ${errorText(error)}`);
      return;
    }
    // a server without `ports.stopAll` does not say which listeners are Tide's own: stop the stack only
    await stopStack(projectId);
    showToast("Stopped the stack. Stopping the other servers needs a newer tide-server; stop them one by one.");
  }
}

export function resetPorts(): void {
  for (const sub of subscriptions.values()) sub.control.cancel();
  subscriptions.clear();
  usePorts.setState({ portsByProject: {} });
}
