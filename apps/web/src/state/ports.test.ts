import { afterEach, describe, expect, it } from "vitest";
import type { ProjectPort } from "@tide/contracts";
import { emptyOwnership } from "@tide/client";
import { killProjectPort, portsOfThread, resetPorts, subscribeProjectPorts, usePorts } from "./ports.ts";
import { mockRpc, mockStream, resetUi } from "../testHarness.ts";
import { runReconnectHandlers } from "./reconnect.ts";
import { useModel } from "./model.ts";
import { useToasts } from "./toast.ts";

afterEach(() => {
  resetPorts();
  resetUi();
  useModel.setState({ ownership: emptyOwnership() });
  useToasts.setState({ toasts: [] });
});

const port = (patch: Partial<ProjectPort>): ProjectPort => ({ port: 5173, pid: 1, command: "vite", url: "http://localhost:5173", source: "root", ...patch });

describe("ports subscription", () => {
  it("is ref-counted, stores snapshots and resubscribes on reconnect", () => {
    const { streams } = mockStream();
    const a = subscribeProjectPorts("p1");
    const b = subscribeProjectPorts("p1");
    expect(streams).toHaveLength(1);
    expect(streams[0]).toMatchObject({ method: "ports.subscribe", params: { projectId: "p1" } });
    streams[0]?.push({ ports: [port({})] });
    expect(usePorts.getState().portsByProject.p1).toHaveLength(1);

    useModel.setState({ ownership: { projects: { p1: "env-1" }, threads: {} } });
    runReconnectHandlers("env-2");
    expect(streams).toHaveLength(1);
    runReconnectHandlers("env-1");
    expect(streams).toHaveLength(2);

    a();
    expect(streams[1]?.cancelled).toBe(false);
    b();
    expect(streams[1]?.cancelled).toBe(true);
  });

  it("degrades to no ports on an older server", async () => {
    const { streams } = mockStream();
    subscribeProjectPorts("p1");
    streams[0]?.end(Object.assign(new Error("unknown method ports.subscribe"), { code: "method-not-found" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(usePorts.getState().portsByProject.p1).toEqual([]);
  });
});

describe("portsOfThread", () => {
  it("matches the worktree's ports, or the root's when there is no worktree", () => {
    const ports = [port({ threadId: "t1", source: "worktree", pid: 2 }), port({ pid: 3 }), port({ threadId: "t2", source: "worktree", pid: 4 })];
    expect(portsOfThread(ports, "t1", true).map((p) => p.pid)).toEqual([2]);
    expect(portsOfThread(ports, "t1", false).map((p) => p.pid)).toEqual([2, 3]);
  });
});

describe("killProjectPort", () => {
  it("calls ports.kill and toasts on failure", async () => {
    const caller = mockRpc({ "ports.kill": () => ({ ok: true }) });
    await killProjectPort("p1", 42);
    expect(caller).toHaveBeenCalledWith("ports.kill", { projectId: "p1", pid: 42 });
    mockRpc({ "ports.kill": () => Promise.reject(new Error("not allowed")) });
    await killProjectPort("p1", 42);
    expect(useToasts.getState().toasts[0]?.text).toContain("not allowed");
  });
});
