import { describe, expect, it } from "vitest";
import type { RpcFrame } from "@tide/contracts";
import { registerMcpHandlers } from "./mcp.ts";
import { RpcRouter } from "./router.ts";

function setup(files: Record<string, string>) {
  const router = new RpcRouter();
  const model = { projects: { p1: { id: "p1", title: "P", rootPath: "/repo" } } };
  registerMcpHandlers(router, { engine: { getModel: () => model as never }, home: "/h", env: {}, readText: async (p) => files[p] });
  const frames: RpcFrame[] = [];
  const connection = router.connection("c1", (f) => frames.push(f));
  let seq = 0;
  return async (params: unknown): Promise<any> => {
    const id = `r${++seq}`;
    await connection.handleRequest(id, "mcp.harness.list", params);
    const frame = frames.find((f) => f.id === id) as any;
    return frame.error !== undefined ? { error: frame.error } : { result: frame.result };
  };
}

describe("mcp.harness.list", () => {
  it("picks up the project's files when projectId is given", async () => {
    const call = setup({ "/h/.claude.json": `{"mcpServers":{"u":{"command":"a"}}}`, "/repo/.mcp.json": `{"mcpServers":{"p":{"command":"b"}}}` });
    expect((await call({})).result.servers.map((s: any) => s.name)).toEqual(["u"]);
    expect((await call({ projectId: "p1" })).result.servers.map((s: any) => s.name)).toEqual(["u", "p"]);
  });
  it("is not-found for an unknown project", async () => {
    expect((await setup({})({ projectId: "nope" })).error.code).toBe("not-found");
  });
});
