import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "../../App.tsx";
import { SettingsView } from "./SettingsView.tsx";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../../testHarness.ts";
import { setProvidersForTest } from "../../state/providers.ts";
import { PROVIDER_FIXTURE } from "./fixtures.ts";
import { useUi } from "../../state/ui.ts";
import { useEnvironments } from "../../state/envStore.ts";
import { makeEnv } from "../fleet/testEnvironments.ts";

afterEach(() => {
  cleanup();
  resetUi();
});

describe("Settings view", () => {
  it("opens with ⌘, and returns to the previous view on Esc", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    const thread = makeThread("t1");
    attachFakeStore(modelWith({ threads: { t1: thread }, threadMessages: { t1: [] } }));
    useUi.setState({ selectedThreadId: "t1", view: "thread" });
    render(<App />);

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(useUi.getState().view).toBe("settings");
    expect(screen.getByLabelText("Settings sections")).toBeDefined();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().view).toBe("thread");
  });

  it("shows Core, Workflow, and About while Advanced stays collapsed until opened", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    render(<SettingsView />);
    const nav = screen.getByLabelText("Settings sections");
    expect([...nav.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "General", "Projects", "Providers", "Appearance", "Keyboard",
      "Inbox", "Notifications", "Git", "Teams", "MCP servers", "About",
    ]);
    expect(screen.queryByText("Decisions")).toBeNull();
    expect(screen.getByText("Refresh all")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByText("Automations")).toBeDefined();
    expect(screen.getByText("Decisions")).toBeDefined();
    expect(screen.getByText("Glass box")).toBeDefined();
    fireEvent.click(screen.getByText("Environments"));
    expect(screen.getByText(/tide-server --host 0.0.0.0/)).toBeDefined();

    fireEvent.click(screen.getByText("Keyboard"));
    expect(useUi.getState().settingsSection).toBe("keyboard");
    expect(screen.getByRole("table")).toBeDefined();

    fireEvent.click(screen.getByText("Appearance"));
    expect(screen.getByRole("combobox", { name: "Theme" })).toBeDefined();
    expect(useUi.getState().settingsSection).toBe("appearance");
  });

  it("expands Advanced for a deep-linked section and for matching searches", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    useUi.setState({ settingsSection: "environments" });
    render(<SettingsView />);
    expect(within(screen.getByLabelText("Settings sections")).getByText("Environments")).toBeDefined();
    cleanup();
    resetUi();
    render(<SettingsView />);
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "decisions" } });
    expect(screen.getByText("Decisions")).toBeDefined();
    expect(screen.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("shows the read-only Git and the Environments panels", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    attachFakeStore(modelWith({}));
    render(<SettingsView />);
    fireEvent.click(screen.getByText("Git"));
    expect(screen.getByText("~/.tide/worktrees")).toBeDefined();
    expect(screen.getByLabelText("Settings").textContent).toContain(
      "Create a worktree for new threads by default",
    );

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.click(screen.getByText("Environments"));
    expect(screen.getByText(/tide-server --host 0.0.0.0/)).toBeDefined();
  });

  it("search filters the nav and jumps to a row in another section", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    attachFakeStore(modelWith({}));
    render(<SettingsView />);
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "merge back" } });
    const nav = screen.getByLabelText("Settings sections");
    expect([...nav.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Keyboard", "Inbox", "Git"]);
    const results = screen.getByLabelText("Matching settings");
    fireEvent.click(within(results).getByText(/Merge back strategy/));
    expect(useUi.getState().settingsSection).toBe("git");
    const row = document.getElementById("setting-merge-back-strategy");
    expect(row?.hasAttribute("data-flash")).toBe(true);

    fireEvent.keyDown(screen.getByLabelText("Search settings"), { key: "Escape" });
    expect((screen.getByLabelText("Search settings") as HTMLInputElement).value).toBe("");
    expect(useUi.getState().view).not.toBe("thread");
  });
});

describe("Settings view machine picker", () => {
  const connect = (ids: string[]): void => {
    useEnvironments.setState({
      environments: ids.map((id) => makeEnv(id, id, `http://${id}`)),
      statuses: Object.fromEntries(ids.map((id) => [id, { connection: "connected" as const }])),
      primaryId: ids[0],
    });
  };
  afterEach(() => useEnvironments.setState({ environments: [], statuses: {}, primaryId: undefined }));

  it("shows on a per-environment section with two machines connected, not on Appearance", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    connect(["a", "b"]);
    useUi.setState({ settingsSection: "general" });
    render(<SettingsView />);
    expect(screen.getByLabelText("Settings of")).toBeDefined();
    fireEvent.click(within(screen.getByLabelText("Settings sections")).getByText("Appearance"));
    expect(screen.queryByLabelText("Settings of")).toBeNull();
  });

  it("stays hidden with one machine", () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    connect(["a"]);
    useUi.setState({ settingsSection: "general" });
    render(<SettingsView />);
    expect(screen.queryByLabelText("Settings of")).toBeNull();
  });
});
