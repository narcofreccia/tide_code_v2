import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyReadModel, type RpcFrame, type RunSession, type Thread } from "@tide/contracts";
import { expect, it, vi } from "vitest";
import { PortLister } from "../workspace/ports.ts";
import { registerPortHandlers } from "./ports.ts";
import { RpcRouter } from "./router.ts";

const thread = (id: string, worktreePath: string): Thread => ({
  id, worktreePath, branch: id, projectId: "p", title: id, provider: "claude",
  mode: "approval-required", interaction: "default", status: "idle", createdAt: 1, updatedAt: 1,
});

function setup(root = "/repo", linked = "/linked", nested = join(root, "trees", "nested")) {
  const model = emptyReadModel();
  model.projects.p = {
    id: "p", rootPath: root, title: "Project", createdAt: 1, updatedAt: 1,
    links: [{ id: "link", path: linked, access: "read", label: "Linked" }],
  };
  model.threads.outer = thread("outer", join(root, "trees"));
  model.threads.inner = thread("inner", nested);
  model.threads.external = thread("external", "/elsewhere/worktree");
  model.threads.archived = { ...thread("archived", "/archived"), archivedAt: 1 };
  const session: RunSession = {
    projectId: "p", startedAt: 1,
    worktree: { threadId: "inner", path: nested, branch: "feature" },
    services: { "root.web": { state: "ready", pid: 700, ports: { http: 3000 }, since: 1 } },
    plan: {
      status: "ok", rows: [{
        key: "root.web", name: "Web", repoKey: "root", repoId: "p", cwd: nested, command: "node",
        ports: { http: 3000 }, changedFrom: {}, env: {}, fixed: true, readiness: { kind: "port" }, dependsOn: [],
      }],
      host: "localhost", conflicts: [], warnings: [], plannedAt: 1,
    },
  };
  const host = new Map([
    [701, { port: 3000, cwd: nested }],
    [702, { port: 3000, cwd: "/unrelated" }],
    [703, { port: 3001, cwd: nested }],
    [704, { port: 3002, cwd: linked }],
    [705, { port: 3003, cwd: "/outside-terminal" }],
    [706, { port: 3004, cwd: root }],
    [707, { port: 3005, cwd: "/archived" }],
    [708, { port: 3006, cwd: root + "-sibling" }],
    [709, { port: 3007, cwd: "/elsewhere/worktree/src" }],
  ]);
  const listeners = vi.fn(async () => ({
    kind: "lsof" as const,
    text: [...host].map(([pid, { port }]) => `p${pid}\ncnode\nn*:${port}\nn[::]:${port}`).join("\n"),
  }));
  const ports = new PortLister({
    probe: {
      listeners,
      processes: async () => "701 700 node\n705 800 node",
      cwds: async (pids) => new Map(pids.flatMap((pid) => {
        const hit = host.get(pid);
        return hit !== undefined ? [[pid, hit.cwd] as const] : [];
      })),
    },
  });
  const router = new RpcRouter();
  const stop = vi.fn(async () => {});
  const killPid = vi.fn();
  registerPortHandlers(router, {
    engine: { getModel: () => model }, ports,
    ptys: { pids: (id) => id === "outer" ? [800] : [] },
    supervisor: { get: () => session, stop }, killPid, pollMs: 20,
  });
  const frames: RpcFrame[] = [];
  const connection = router.connection("test", (frame) => frames.push(frame));
  return { connection, frames, host, killPid, listeners, stop };
}

it("attributes live sockets to services, nested worktrees, terminal descendants, and project roots", async () => {
  const { connection, frames } = setup();
  await connection.handleRequest("ports", "ports.project", { projectId: "p" });
  expect(frames).toEqual([{ id: "ports", result: { ports: [
    { port: 3000, pid: 701, command: "node", url: "http://127.0.0.1:3000", source: "run-stack", serviceKey: "root.web", serviceLabel: "Web", threadId: "inner", branch: "feature", cwd: "/repo/trees/nested" },
    { port: 3001, pid: 703, command: "node", url: "http://127.0.0.1:3001", source: "worktree", threadId: "inner", branch: "inner", cwd: "/repo/trees/nested" },
    { port: 3002, pid: 704, command: "node", url: "http://127.0.0.1:3002", source: "root", cwd: "/linked" },
    { port: 3003, pid: 705, command: "node", url: "http://127.0.0.1:3003", source: "worktree", threadId: "outer", branch: "outer", cwd: "/outside-terminal" },
    { port: 3004, pid: 706, command: "node", url: "http://127.0.0.1:3004", source: "root", cwd: "/repo" },
    { port: 3007, pid: 709, command: "node", url: "http://127.0.0.1:3007", source: "worktree", threadId: "external", branch: "external", cwd: "/elsewhere/worktree/src" },
  ] } }]);
});

it("resolves worktree symlinks before matching ownership", async () => {
  const temp = await mkdtemp(join(tmpdir(), "tide-project-ports-"));
  try {
    const actual = join(temp, "actual");
    const alias = join(temp, "alias");
    await mkdir(actual);
    await symlink(actual, alias);
    const { connection, frames, host } = setup("/repo", "/linked", alias);
    host.set(703, { port: 3001, cwd: actual });
    await connection.handleRequest("ports", "ports.project", { projectId: "p" });
    expect(frames[0]).toMatchObject({ result: { ports: expect.arrayContaining([
      expect.objectContaining({ pid: 703, source: "worktree", threadId: "inner" }),
    ]) } });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("uses fresh ownership before killing, routes managed listeners through stop, and refuses unrelated PIDs", async () => {
  const { connection, frames, host, killPid, listeners, stop } = setup();
  await connection.handleRequest("list", "ports.project", { projectId: "p" });
  host.delete(706);
  await connection.handleRequest("stale", "ports.kill", { projectId: "p", pid: 706 });
  await connection.handleRequest("unrelated", "ports.kill", { projectId: "p", pid: 702 });
  await connection.handleRequest("self", "ports.kill", { projectId: "p", pid: process.pid });
  await connection.handleRequest("managed", "ports.kill", { projectId: "p", pid: 701 });
  await connection.handleRequest("raw", "ports.kill", { projectId: "p", pid: 705 });
  expect(frames.slice(1)).toMatchObject([
    { id: "stale", error: { code: "not-found" } },
    { id: "unrelated", error: { code: "not-found" } },
    { id: "self", error: { code: "forbidden" } },
    { id: "managed", result: { ok: true } },
    { id: "raw", result: { ok: true } },
  ]);
  expect(listeners).toHaveBeenCalledTimes(5);
  expect(stop).toHaveBeenCalledExactlyOnceWith("p", "root.web");
  expect(killPid).toHaveBeenCalledExactlyOnceWith(705);
});

it.each(["ports.project", "ports.subscribe", "ports.kill"])("rejects missing projects in %s", async (method) => {
  const { connection, frames, listeners } = setup();
  await connection.handleRequest("missing", method, { projectId: "missing", ...(method === "ports.kill" ? { pid: 700 } : {}) });
  expect(frames).toMatchObject([{ id: "missing", error: { code: "not-found" } }]);
  expect(listeners).not.toHaveBeenCalled();
});

it("emits an initial snapshot, then only changes, and clears the subscription timer", async () => {
  vi.useFakeTimers();
  try {
    const { connection, frames, host, listeners } = setup();
    await connection.handleRequest("stream", "ports.subscribe", { projectId: "p" });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ id: "stream", chunk: { ports: expect.arrayContaining([
      expect.objectContaining({ pid: 701 }),
    ]) } });
    host.clear();
    await vi.advanceTimersByTimeAsync(20);
    expect(frames[1]).toEqual({ id: "stream", chunk: { ports: [] } });
    await vi.advanceTimersByTimeAsync(20);
    expect(frames).toHaveLength(2);
    expect(listeners).toHaveBeenCalledTimes(3);
    expect(connection.cancelStream("stream")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
