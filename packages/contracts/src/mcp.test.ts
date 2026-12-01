import { describe, expect, it } from "vitest";
import { Check } from "typebox/value";
import { McpServerConfig, mcpServersFor } from "./mcp.ts";
import { UserSettingsPatch } from "./settings.ts";

const stdio: McpServerConfig = { name: "github", enabled: true, transport: "stdio", command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } };
const http: McpServerConfig = { name: "linear", enabled: true, transport: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer x" } };

describe("MCP server config", () => {
  it("validates names harnesses accept in tool ids", () => {
    expect(Check(McpServerConfig, stdio)).toBe(true);
    expect(Check(McpServerConfig, { ...stdio, name: "my server" })).toBe(false);
    expect(Check(McpServerConfig, { ...stdio, name: "a.b" })).toBe(false);
    expect(Check(UserSettingsPatch, { mcpServers: [stdio, http] })).toBe(true);
  });

  it("gives a session the enabled servers for its harness and project", () => {
    const list: McpServerConfig[] = [
      stdio,
      http,
      { ...stdio, name: "off", enabled: false },
      { ...stdio, name: "noCodex", offFor: ["codex"] },
      { ...stdio, name: "onlyP1", projects: ["p1"] },
      { name: "broken", enabled: true, transport: "http" },
    ];
    expect(mcpServersFor(list, { provider: "codex", projectId: "p1" }).map((s) => s.name)).toEqual(["github", "linear", "onlyP1"]);
    expect(mcpServersFor(list, { provider: "claude", projectId: "p2" }).map((s) => s.name)).toEqual(["github", "linear", "noCodex"]);
    expect(mcpServersFor(list, { provider: "claude" }).map((s) => s.name)).toEqual(["github", "linear", "noCodex"]);
    expect(mcpServersFor(undefined, { provider: "claude" })).toEqual([]);
  });
});
