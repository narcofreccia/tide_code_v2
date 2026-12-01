import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MCP_REDACTED, type HarnessMcpListResult, type McpServerConfig, type UserSettings, type UserSettingsPatch } from "@tide/contracts";
import { McpServersSection } from "./McpServersSection.tsx";
import { attachFakeStore, mockRpc, modelWith, resetUi } from "../../testHarness.ts";
import { defaultUserSettings, useServerSettings } from "../../state/serverSettings.ts";

afterEach(() => {
  cleanup();
  resetUi();
  useServerSettings.setState({ settings: defaultUserSettings() });
});

const EMPTY: HarnessMcpListResult = { servers: [], errors: [] };

function setup(list: McpServerConfig[], harness: HarnessMcpListResult = EMPTY) {
  useServerSettings.setState({ settings: { ...defaultUserSettings(), mcpServers: list } as UserSettings, loaded: true });
  attachFakeStore(modelWith({}));
  const rpc = mockRpc({
    "mcp.harness.list": () => harness,
    "settings.set": ((p: { patch: UserSettingsPatch }): UserSettings => ({ ...useServerSettings.getState().settings, ...p.patch }) as UserSettings) as never,
  });
  render(<McpServersSection />);
  return rpc;
}

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const lastPatch = (rpc: ReturnType<typeof mockRpc>) =>
  (rpc.mock.calls.filter((c) => c[0] === "settings.set").at(-1)?.[1] as { patch: UserSettingsPatch }).patch;

describe("Settings › MCP servers", () => {
  it("adds a stdio server and sends the patch", async () => {
    const rpc = setup([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Add server" })[0] as HTMLElement);
    type("Name", "docs");
    type("Command and arguments", 'npx -y "my pkg"');
    fireEvent.click(screen.getByRole("button", { name: "Add environment" }));
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "TOKEN" } });
    fireEvent.change(screen.getByLabelText("Environment value"), { target: { value: "${DOCS_TOKEN}" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(lastPatch(rpc)).toEqual({
      mcpServers: [{ name: "docs", enabled: true, transport: "stdio", command: "npx", args: ["-y", "my pkg"], env: { TOKEN: "${DOCS_TOKEN}" }, offFor: ["codex"] }],
    }));
    expect(await screen.findByText("not for Codex")).toBeDefined();
  });

  it("editing keeps a redacted value by sending the placeholder back", async () => {
    const rpc = setup([{ name: "api", enabled: true, transport: "http", url: "https://x.test/mcp", headers: { Authorization: MCP_REDACTED } }]);
    fireEvent.click(screen.getByRole("button", { name: "Actions for api" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect((screen.getByLabelText("Headers value") as HTMLInputElement).placeholder).toBe("stored");
    type("URL", "https://x.test/v2");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(lastPatch(rpc).mcpServers?.[0]).toMatchObject({ url: "https://x.test/v2", headers: { Authorization: MCP_REDACTED } }));
  });

  it("an invalid or reserved name blocks save", () => {
    const rpc = setup([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Add server" })[0] as HTMLElement);
    type("Command and arguments", "node s.js");
    type("Name", "bad name");
    expect(screen.getByRole("alert").textContent).toMatch(/letters, digits/);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    type("Name", "tide");
    expect(screen.getByRole("alert").textContent).toMatch(/reserved/);
    expect(rpc).not.toHaveBeenCalledWith("settings.set", expect.anything());
  });

  it("lists harness servers grouped, with an error line and a same-name warning", async () => {
    setup([{ name: "github", enabled: true, transport: "stdio", command: "gh-mcp" }], {
      servers: [{ harness: "claude", scope: "user", name: "github", transport: "stdio", command: "npx", source: "/home/.claude.json" }],
      errors: [{ harness: "codex", source: "/home/.codex/config.toml", message: "bad toml" }],
    });
    const claude = await screen.findByRole("region", { name: "Claude Code servers" });
    expect(within(claude).getByText("npx")).toBeDefined();
    expect(screen.getByText(/bad toml/)).toBeDefined();
    expect(screen.getByText(/same name as Claude Code.s own/)).toBeDefined();
  });

  it("delete asks first", async () => {
    const rpc = setup([{ name: "api", enabled: true, transport: "http", url: "https://x.test" }]);
    fireEvent.click(screen.getByRole("button", { name: "Actions for api" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(rpc).not.toHaveBeenCalledWith("settings.set", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(lastPatch(rpc)).toEqual({ mcpServers: [] }));
  });
});
