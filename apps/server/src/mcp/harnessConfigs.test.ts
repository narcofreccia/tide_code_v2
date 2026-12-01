import { describe, expect, it } from "vitest";
import { parseCodexToml, readHarnessMcp, safeUrl, stripJsonComments } from "./harnessConfigs.ts";

const files = (map: Record<string, string>) => async (p: string): Promise<string | undefined> => map[p];

describe("readHarnessMcp", () => {
  it("reads Claude user, local and project servers without args, env or headers", async () => {
    const claude = JSON.stringify({
      mcpServers: { a: { command: "npx", args: ["-y", "x"], env: { KEY: "secret" } }, b: { type: "http", url: "https://user:pw@h.example/mcp?token=s#f", headers: { Authorization: "Bearer s" } } },
      projects: { "/repo": { mcpServers: { loc: { type: "sse", url: "https://s.example/sse" } } }, "/other": { mcpServers: { no: { command: "x" } } } },
    });
    const project = JSON.stringify({ mcpServers: { proj: { command: "node" } } });
    const r = await readHarnessMcp({ home: "/h", projectPath: "/repo", readText: files({ "/h/.claude.json": claude, "/repo/.mcp.json": project }) });
    expect(r.errors).toEqual([]);
    expect(r.servers).toEqual([
      { harness: "claude", source: "/h/.claude.json", scope: "user", name: "a", transport: "stdio", command: "npx" },
      { harness: "claude", source: "/h/.claude.json", scope: "user", name: "b", transport: "http", url: "https://h.example/mcp" },
      { harness: "claude", source: "/h/.claude.json", scope: "local", name: "loc", transport: "sse", url: "https://s.example/sse" },
      { harness: "claude", source: "/repo/.mcp.json", scope: "project", name: "proj", transport: "stdio", command: "node" },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/secret|Bearer|pw|token/);
  });

  it("reads Codex tables, skips nested env tables and honors CODEX_HOME", async () => {
    const toml = `model = "x"\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["a"]\n[mcp_servers.fs.env]\nTOKEN = "secret"\n\n[mcp_servers."a-b"]\nurl = "https://x.example/mcp?k=1"\nenabled = false # off\n[other]\ncommand = "no"\n`;
    const r = await readHarnessMcp({ home: "/h", env: { CODEX_HOME: "/cx" }, readText: files({ "/cx/config.toml": toml }) });
    expect(r.servers).toEqual([
      { harness: "codex", source: "/cx/config.toml", scope: "user", name: "fs", transport: "stdio", command: "npx" },
      { harness: "codex", source: "/cx/config.toml", scope: "user", name: "a-b", transport: "http", url: "https://x.example/mcp", enabled: false },
    ]);
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("reads OpenCode JSONC with comments and // inside a URL, user and project", async () => {
    const user = `{\n // comment\n "mcp": {\n  "l": { "type": "local", "command": ["bunx", "pkg"], "enabled": true }, /* block */\n  "r": { "type": "remote", "url": "https://a.example//x?q=1" }\n }\n}`;
    const proj = `{"mcp":{"p":{"type":"local","command":["node"]}}}`;
    const r = await readHarnessMcp({ home: "/h", projectPath: "/repo", readText: files({ "/h/.config/opencode/opencode.jsonc": user, "/repo/opencode.json": proj }) });
    expect(r.errors).toEqual([]);
    expect(r.servers.map((s) => [s.scope, s.name, s.transport, s.command, s.url, s.enabled])).toEqual([
      ["user", "l", "stdio", "bunx", undefined, true],
      ["user", "r", "http", undefined, "https://a.example//x", undefined],
      ["project", "p", "stdio", "node", undefined, undefined],
    ]);
  });

  it("reads Pi user and project mcp.json", async () => {
    const r = await readHarnessMcp({
      home: "/h",
      projectPath: "/repo",
      readText: files({ "/h/.pi/agent/mcp.json": `{"mcpServers":{"u":{"command":"x"}}}`, "/repo/.pi/mcp.json": `{"mcpServers":{"p":{"url":"https://p.example/m"}}}` }),
    });
    expect(r.servers.map((s) => [s.harness, s.scope, s.name, s.transport])).toEqual([["pi", "user", "u", "stdio"], ["pi", "project", "p", "http"]]);
  });

  it("reports a broken file in errors and stays silent for missing ones", async () => {
    const r = await readHarnessMcp({ home: "/h", readText: files({ "/h/.claude.json": "{ nope" }) });
    expect(r.servers).toEqual([]);
    expect(r.errors).toEqual([{ harness: "claude", source: "/h/.claude.json", message: "not valid JSON" }]);
  });

  it("reports a read that throws", async () => {
    const r = await readHarnessMcp({ home: "/h", readText: async () => { throw new Error("boom"); } });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors[0]?.message).toBe("boom");
  });

  it("reads a harness account's own home", async () => {
    const r = await readHarnessMcp({ home: "/h", homes: { claude: "/acct" }, readText: files({ "/acct/.claude.json": `{"mcpServers":{"w":{"command":"c"}}}` }) });
    expect(r.servers[0]).toMatchObject({ name: "w", source: "/acct/.claude.json" });
  });
});

describe("helpers", () => {
  it("strips comments outside strings only", () => {
    expect(JSON.parse(stripJsonComments(`{"u":"http://x//y", /* c */ "v":1 // t\n}`))).toEqual({ u: "http://x//y", v: 1 });
  });
  it("drops userinfo, query and fragment", () => {
    expect(safeUrl("https://a:b@h.example:8080/p?x=1#y")).toBe("https://h.example:8080/p");
    expect(safeUrl("not a url")).toBeUndefined();
  });
  it("ignores array tables and unknown keys in TOML", () => {
    expect(parseCodexToml(`[[mcp_servers.x]]\ncommand="a"\n[mcp_servers.y]\nfoo="b"\ncommand='c'`).map((s) => [s.name, s.command])).toEqual([["y", "c"]]);
  });
});
