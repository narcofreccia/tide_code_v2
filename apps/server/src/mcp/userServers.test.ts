import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_REDACTED, type McpServerConfig } from "@tide/contracts";
import { SettingsError, SettingsStore } from "../settings.ts";
import { isReferenceValue, userMcpSpecs, withUserServers } from "./userServers.ts";

const stdio = (patch: Partial<McpServerConfig> = {}): McpServerConfig => ({ name: "fs", enabled: true, transport: "stdio", command: "npx", args: ["fs-mcp"], ...patch });
const http = (patch: Partial<McpServerConfig> = {}): McpServerConfig => ({ name: "docs", enabled: true, transport: "http", url: "https://mcp.example/mcp", ...patch });

describe("SettingsStore: mcpServers", () => {
  it("stores literal values in settings.json and returns them redacted; references come back as written", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tide-settings-")), "settings.json");
    const store = new SettingsStore({ path });
    const next = store.set({ mcpServers: [stdio({ env: { API_KEY: "s3cret", HOME_DIR: "${HOME}" } }), http({ headers: { Authorization: "Bearer ${DOCS_TOKEN}", "X-Key": "k3y" } })] });
    expect(next.mcpServers?.[0]?.env).toEqual({ API_KEY: MCP_REDACTED, HOME_DIR: "${HOME}" });
    expect(next.mcpServers?.[1]?.headers).toEqual({ Authorization: "Bearer ${DOCS_TOKEN}", "X-Key": MCP_REDACTED });
    expect(JSON.stringify(store.get())).not.toMatch(/s3cret|k3y/);
    expect(store.mcpServersRaw()[0]?.env?.["API_KEY"]).toBe("s3cret");
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers[1].headers["X-Key"]).toBe("k3y");
    expect(new SettingsStore({ path }).mcpServersRaw()).toEqual(store.mcpServersRaw());
  });

  it("a patch replaces the list, keeping a stored value where it sends the redaction back", () => {
    const store = new SettingsStore();
    store.set({ mcpServers: [stdio({ env: { API_KEY: "s3cret" } })] });
    const echoed = store.get().mcpServers!;
    store.set({ mcpServers: [{ ...echoed[0]!, args: ["fs-mcp", "--ro"], env: { API_KEY: MCP_REDACTED, EXTRA: "x" } }] });
    expect(store.mcpServersRaw()).toEqual([stdio({ args: ["fs-mcp", "--ro"], env: { API_KEY: "s3cret", EXTRA: "x" } })]);
    // a redaction with nothing stored behind it (renamed server, new key) is refused, not stored
    expect(() => store.set({ mcpServers: [stdio({ name: "fs2", env: { API_KEY: MCP_REDACTED } })] })).toThrow(SettingsError);
    store.set({ mcpServers: [] });
    expect(store.mcpServersRaw()).toEqual([]);
  });

  it("refuses duplicate names, reserved names, stdio without command, http without url", () => {
    const store = new SettingsStore();
    expect(() => store.set({ mcpServers: [stdio(), stdio()] })).toThrow(/duplicate MCP server name fs/);
    expect(() => store.set({ mcpServers: [stdio({ name: "tide" })] })).toThrow(/reserved/);
    expect(() => store.set({ mcpServers: [stdio({ name: "tide-direct" })] })).toThrow(/reserved/);
    expect(() => store.set({ mcpServers: [{ name: "x", enabled: true, transport: "stdio" }] })).toThrow(/needs a command/);
    expect(() => store.set({ mcpServers: [{ name: "y", enabled: true, transport: "http" }] })).toThrow(/needs a url/);
    expect(store.mcpServersRaw()).toEqual([]);
  });
});

describe("userMcpSpecs", () => {
  const env = { DOCS_TOKEN: "t0k", ROOT: "/data" };

  it("resolves ${NAME} in env, header values and args, and filters by provider and project", () => {
    const list = [
      stdio({ args: ["--root", "${ROOT}"], env: { K: "v", T: "${DOCS_TOKEN}" } }),
      http({ headers: { Authorization: "Bearer ${DOCS_TOKEN}" } }),
      stdio({ name: "off", offFor: ["claude"] }),
      stdio({ name: "elsewhere", projects: ["p2"] }),
      stdio({ name: "disabled", enabled: false }),
    ];
    expect(userMcpSpecs(list, { provider: "claude", projectId: "p1", env })).toEqual({
      specs: [
        { name: "fs", command: "npx", args: ["--root", "/data"], env: { K: "v", T: "t0k" } },
        { name: "docs", transport: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer t0k" } },
      ],
      skipped: [],
    });
  });

  it("skips a whole server whose reference is unset, saying which", () => {
    const result = userMcpSpecs([http({ headers: { Authorization: "Bearer ${MISSING}" } }), stdio({ args: ["${ALSO_MISSING}"] })], { provider: "codex", env });
    expect(result.specs).toEqual([]);
    expect(result.skipped).toEqual([
      { name: "docs", reason: "${MISSING} is not set in Tide's server environment" },
      { name: "fs", reason: "${ALSO_MISSING} is not set in Tide's server environment" },
    ]);
  });

  it("never lets a user server take Tide's own server's name", () => {
    const tide = { name: "tide", command: "node", args: ["mcp.js"] };
    const merged = withUserServers({ specs: [{ name: "tide-experts", command: "x" }, { name: "fs", command: "y" }], skipped: [] }, [tide, { name: "tide-experts", command: "node" }]);
    expect(merged.specs.map((s) => s.name)).toEqual(["fs", "tide", "tide-experts"]);
    expect(merged.skipped).toEqual([{ name: "tide-experts", reason: "Tide's own server uses that name" }]);
  });

  it("treats only reference-made values as non-secret", () => {
    expect(isReferenceValue("${A}")).toBe(true);
    expect(isReferenceValue("Bearer ${A}")).toBe(true);
    expect(isReferenceValue("sk-1 ${A}")).toBe(false);
    expect(isReferenceValue("plain")).toBe(false);
  });
});
