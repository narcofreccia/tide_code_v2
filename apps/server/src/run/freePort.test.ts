import { describe, expect, it } from "vitest";
import type { RunSession } from "@tide/contracts";
import { RpcException } from "../rpc/router.ts";
import { PortLister } from "../workspace/ports.ts";
import { freePort, type FreePortDeps } from "./freePort.ts";

// server 100 → pty shell 200 → dev server 201 (:3000); server 100 → harness 300 → mcp 301 (:4000);
// launchd 1 → outside 500 (:5000); the server itself on :3777; our own stack's vite 600 on :8081
const LSOF = [[100, "node", 3777], [201, "node", 3000], [301, "node", 4000], [500, "python", 5000], [600, "node", 8081]]
  .map(([pid, cmd, port]) => `p${pid}\nc${cmd}\nn*:${port}`)
  .join("\n");
const PS = [[100, 1], [200, 100], [201, 200], [300, 100], [301, 300], [500, 1], [600, 1]].map(([pid, ppid]) => `${pid} ${ppid} x`).join("\n");

function setup(over: Partial<FreePortDeps> = {}) {
  const killed: [number, string][] = [];
  const stopped: string[] = [];
  const session: RunSession = {
    projectId: "p",
    startedAt: 0,
    services: { "app.web": { state: "running", pid: 600, ports: { http: 8081 }, since: 0 }, "app.old": { state: "exited", ports: { http: 5000 }, since: 0 } },
  };
  const deps: FreePortDeps = {
    ports: new PortLister({ probe: { listeners: async () => ({ kind: "lsof", text: LSOF }), processes: async () => PS } }),
    session: (projectId) => (projectId === "p" ? session : undefined),
    stopService: async (_projectId, key) => void stopped.push(key),
    ptyPids: () => [200],
    serverPid: 100,
    serverPort: () => 3777,
    kill: async (pid, signal) => void killed.push([pid, signal]),
    ...over,
  };
  return { deps, killed, stopped, free: (port: number) => freePort(deps, "p", port) };
}

const code = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (err: unknown) => (err instanceof RpcException ? err.code : "thrown"),
  );

describe("freePort", () => {
  it("returns stopped:false when nothing listens", async () => {
    const { free, killed } = setup();
    expect(await free(6000)).toEqual({ stopped: false });
    expect(killed).toEqual([]);
  });

  it("stops a service of the project's own stack through the supervisor", async () => {
    const { free, killed, stopped } = setup();
    expect(await free(8081)).toEqual({ stopped: true });
    expect(stopped).toEqual(["app.web"]);
    expect(killed).toEqual([]);
  });

  it("refuses the server itself and its port", async () => {
    const { free } = setup();
    expect(await code(free(3777))).toBe("conflict");
    const byPid = setup({ serverPort: () => undefined });
    expect(await code(byPid.free(3777))).toBe("conflict");
    expect(byPid.killed).toEqual([]);
  });

  it("refuses a server descendant outside every terminal (a harness process)", async () => {
    const { free, killed } = setup();
    expect(await code(free(4000))).toBe("conflict");
    expect(killed).toEqual([]);
  });

  it("kills a dev server in a Tide terminal and an outside process with SIGTERM", async () => {
    const { free, killed, stopped } = setup();
    expect(await free(3000)).toEqual({ stopped: true });
    expect(await free(5000)).toEqual({ stopped: true });
    expect(killed).toEqual([[201, "SIGTERM"], [500, "SIGTERM"]]);
    expect(stopped).toEqual([]);
  });

  it("rejects a port outside 1-65535", async () => {
    const { free } = setup();
    expect(await code(free(0))).toBe("invalid-params");
    expect(await code(free(70000))).toBe("invalid-params");
    expect(await code(free(80.5))).toBe("invalid-params");
  });
});
