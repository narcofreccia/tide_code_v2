import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyReadModel, type RpcFrame, type RunSession, type Thread } from "@tide/contracts";
import { expect, it, vi } from "vitest";
import { PortLister } from "../workspace/ports.ts";
import { registerPortHandlers } from "./ports.ts";
import { RpcException, RpcRouter } from "./router.ts";

const thread = (id: string, worktreePath: string): Thread => ({
  id, worktreePath, branch: id, projectId: "p", title: id, provider: "claude",
  mode: "approval-required", interaction: "default", status: "idle", createdAt: 1, updatedAt: 1,
});

function setup(root = "/repo", linked = "/linked", nested = join(root, "trees", "nested"), server: { pid?: number; cwd?: string; processes?: string } = {}) {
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
      processes: async () => ["701 700 node", "705 800 node", server.processes ?? ""].join("\n"),
      cwds: async (pids) => new Map(pids.flatMap((pid) => {
        const hit = host.get(pid);
        return hit !== undefined ? [[pid, hit.cwd] as const] : [];
      })),
    },
  });
  const router = new RpcRouter();
  const stop = vi.fn(async (_projectId: string, _key?: string) => {});
  const killPid = vi.fn();
  registerPortHandlers(router, {
    engine: { getModel: () => model }, ports,
    ptys: { pids: (id) => id === "outer" ? [800] : [] },
    supervisor: { get: () => session, stop }, killPid, pollMs: 20,
    ...(server.pid !== undefined ? { serverPid: server.pid } : {}),
    ...(server.cwd !== undefined ? { serverCwd: server.cwd } : {}),
  });
  const frames: RpcFrame[] = [];
  const connection = router.connection("test", (frame) => frames.push(frame));
  return { connection, frames, host, killPid, listeners, session, stop };
}

it("attributes live sockets to services, nested worktrees, terminal descendants, and project roots", async () => {
  const { connection, frames } = setup();
  await connection.handleRequest("ports", "ports.project", { projectId: "p" });
  expect(frames).toEqual([{ id: "ports", result: { ports: [
    { port: 3000, pid: 701, command: "node", url: "http://127.0.0.1:3000", source: "run-stack", serviceKey: "root.web", serviceLabel: "Web", threadId: "inner", branch: "feature", cwd: "/repo/trees/nested" },
    { port: 3001, pid: 703, command: "node", url: "http://127.0.0.1:3001", source: "worktree", threadId: "inner", branch: "inner", cwd: "/repo/trees/nested", origin: "outside" },
    { port: 3002, pid: 704, command: "node", url: "http://127.0.0.1:3002", source: "root", cwd: "/linked", origin: "outside" },
    { port: 3003, pid: 705, command: "node", url: "http://127.0.0.1:3003", source: "worktree", threadId: "outer", branch: "outer", cwd: "/outside-terminal", origin: "terminal" },
    { port: 3004, pid: 706, command: "node", url: "http://127.0.0.1:3004", source: "root", cwd: "/repo", origin: "outside" },
    { port: 3007, pid: 709, command: "node", url: "http://127.0.0.1:3007", source: "worktree", threadId: "external", branch: "external", cwd: "/elsewhere/worktree/src", origin: "outside" },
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

// server 900 was launched by 890 (which also runs 891, the web dev server); 940 is a harness CLI whose
// shell 950 runs an agent's dev server; 960 is a harness helper in the server's own directory
const TIDE_TREE = { pid: 900, cwd: "/repo/apps/server", processes: "900 890 node\n890 880 pnpm\n880 1 zsh\n703 950 node\n950 940 zsh\n940 900 claude\n704 900 opencode\n706 891 node\n891 890 pnpm\n711 960 node\n960 900 node" };

it("says who started a listener and protects Tide's own processes and the harnesses", async () => {
  const { connection, frames, host } = setup("/repo", "/linked", undefined, TIDE_TREE);
  host.set(900, { port: 3777, cwd: "/repo/apps/server" });
  host.set(711, { port: 3009, cwd: "/repo/apps/server" });
  await connection.handleRequest("ports", "ports.project", { projectId: "p" });
  const ports = (frames[0] as { result: { ports: { pid: number; origin?: string; protected?: boolean }[] } }).result.ports;
  expect(Object.fromEntries(ports.map((port) => [port.pid, port.protected === true ? "protected" : port.origin]))).toEqual({
    701: undefined, 703: "agent", 704: "protected", 705: "terminal", 706: "protected", 709: "outside", 711: "protected", 900: "protected",
  });
});

it("stops the stack and every other listener of the project except the protected ones", async () => {
  const { connection, frames, host, killPid, stop } = setup("/repo", "/linked", undefined, TIDE_TREE);
  host.set(900, { port: 3777, cwd: "/repo/apps/server" });
  killPid.mockImplementation((pid: number) => {
    if (pid === 709) throw new Error("ESRCH");
  });
  await connection.handleRequest("harness", "ports.kill", { projectId: "p", pid: 704 });
  await connection.handleRequest("all", "ports.stopAll", { projectId: "p" });
  expect(frames).toMatchObject([{ id: "harness", error: { code: "forbidden" } }, { id: "all", result: { stopped: 3 } }]);
  expect(stop).toHaveBeenCalledExactlyOnceWith("p");
  expect(killPid.mock.calls.map(([pid]) => pid)).toEqual([703, 705, 709]);
});

it("a shared daemon of the stack is never signalled: kill surfaces the supervisor's conflict, stop-all leaves it", async () => {
  const { connection, frames, host, killPid, session, stop } = setup();
  host.set(777, { port: 6379, cwd: "/" });
  session.services["root.redis"] = { state: "external", pid: 777, ports: { redis: 6379 }, since: 1, shared: true };
  stop.mockImplementation(async (_projectId: string, key?: string) => {
    if (key === "root.redis") throw new RpcException("conflict", "Redis runs outside Tide on this machine; stop it there");
  });
  await connection.handleRequest("kill", "ports.kill", { projectId: "p", pid: 777 });
  await connection.handleRequest("all", "ports.stopAll", { projectId: "p" });
  expect(frames[0]).toMatchObject({ id: "kill", error: { code: "conflict" } });
  expect(stop.mock.calls).toEqual([["p", "root.redis"], ["p"]]);
  expect(killPid.mock.calls.map(([pid]) => pid)).not.toContain(777);
  // the stack's own web service plus the other listeners killed; the shared Redis is not counted
  expect(frames[1]).toMatchObject({ id: "all", result: { stopped: 1 + killPid.mock.calls.length } });
});

it.each(["ports.project", "ports.subscribe", "ports.kill", "ports.stopAll"])("rejects missing projects in %s", async (method) => {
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

it("attributes a reloader and its worker sharing one socket to the run service, not to a terminal", async () => {
  // uvicorn --reload: 721 (reloader, child of the service's shell 700) and 722 (worker, child of 721)
  const { connection, frames, host } = setup("/repo", "/linked", undefined, { processes: "721 700 python\n722 721 python" });
  host.set(721, { port: 8000, cwd: "/repo" });
  host.set(722, { port: 8000, cwd: "/repo" });
  await connection.handleRequest("ports", "ports.project", { projectId: "p" });
  const ports = (frames[0] as { result: { ports: { pid: number; port: number; source: string; serviceKey?: string }[] } }).result.ports;
  expect(ports.filter((p) => p.port === 8000).map(({ pid, source, serviceKey }) => ({ pid, source, serviceKey }))).toEqual([
    { pid: 721, source: "run-stack", serviceKey: "root.web" },
    { pid: 722, source: "run-stack", serviceKey: "root.web" },
  ]);
});
