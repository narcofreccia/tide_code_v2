import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ProviderStatusDto, RateLimit } from "@tide/contracts";
import { LimitsPanel } from "./LimitsPanel.tsx";
import { attachFakeStore, modelWith, resetUi } from "../../testHarness.ts";
import { placeholderStatus, setProvidersForTest } from "../../state/providers.ts";
import { defaultUserSettings, useServerSettings } from "../../state/serverSettings.ts";
import { useUi } from "../../state/ui.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  resetUi();
  vi.useRealTimers();
  useServerSettings.setState({ settings: defaultUserSettings() });
});

const at = NOW - 60_000;
const win = (group: string, window: "session" | "weekly", remainingPct: number, resetsAt?: string): RateLimit => ({
  status: "ok",
  remainingPct,
  window,
  group,
  at,
  ...(resetsAt === undefined ? {} : { resetsAt: Date.parse(resetsAt) }),
});

function agy(rateLimits?: RateLimit[]): ProviderStatusDto {
  return { ...placeholderStatus("antigravity"), installed: true, loggedIn: true, ...(rateLimits ? { rateLimits } : {}) };
}

const TWO_GROUPS = [
  win("Gemini Models", "weekly", 100, "2026-12-08T09:49:10Z"),
  win("Gemini Models", "session", 100),
  win("Claude and GPT models", "weekly", 66, "2026-12-05T09:00:15Z"),
  win("Claude and GPT models", "session", 100),
];

describe("LimitsPanel", () => {
  it("shows each Antigravity quota pool with its own 5-hour and weekly rows", () => {
    attachFakeStore(modelWith({}));
    setProvidersForTest([agy(TWO_GROUPS)]);
    render(<LimitsPanel />);
    const gemini = screen.getByRole("region", { name: "Antigravity · Gemini Models" });
    const other = screen.getByRole("region", { name: "Antigravity · Claude and GPT models" });
    expect(within(gemini).getByText("5-hour window")).toBeDefined();
    expect(within(gemini).getByText("Weekly window")).toBeDefined();
    expect(within(gemini).getAllByText(/0% used/)).toHaveLength(2);
    expect(within(other).getByText(/34% used · resets/)).toBeDefined();
    expect(within(other).getByText("0% used")).toBeDefined();
    // pools keep the order the harness reported them in
    const names = screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent);
    expect(names).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(screen.getByText(/^updated/).getAttribute("title")).toMatch(/updates when you press Refresh/);
  });

  it("offers to turn on Antigravity limits from the quiet list when the setting is off", () => {
    attachFakeStore(modelWith({}));
    setProvidersForTest([agy()]);
    render(<LimitsPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Read Antigravity limits…" }));
    expect(useUi.getState().view).toBe("settings");
    expect(useUi.getState().settingsSection).toBe("glassBox");
  });

  it("does not offer it when the setting is already on", () => {
    attachFakeStore(modelWith({}));
    setProvidersForTest([agy()]);
    const base = defaultUserSettings();
    useServerSettings.setState({ settings: { ...base, glassBox: { ...base.glassBox, antigravityLimits: true } } });
    render(<LimitsPanel />);
    expect(screen.queryByRole("button", { name: "Read Antigravity limits…" })).toBeNull();
  });
});
