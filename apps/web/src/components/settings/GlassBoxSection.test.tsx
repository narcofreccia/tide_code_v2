import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UserSettings, UserSettingsPatch } from "@tide/contracts";
import { GlassBoxSection } from "./GlassBoxSection.tsx";
import { mockRpc, resetUi } from "../../testHarness.ts";
import { defaultUserSettings, useServerSettings } from "../../state/serverSettings.ts";

afterEach(() => {
  cleanup();
  resetUi();
  useServerSettings.setState({ settings: defaultUserSettings() });
});

/** settings.set answers with the patch applied, like the server. */
function echo(): ReturnType<typeof mockRpc> {
  return mockRpc({
    "providers.list": () => [],
    "settings.set": ((p: { patch: UserSettingsPatch }): UserSettings => {
      const base = useServerSettings.getState().settings;
      return { ...base, glassBox: { ...base.glassBox, ...p.patch.glassBox } } as UserSettings;
    }) as never,
  });
}

const toggle = () => screen.getByLabelText("Read Antigravity limits") as HTMLInputElement;

describe("Settings › Glass box › Read Antigravity limits", () => {
  it("asks first, and turns on only on confirm, then reloads the providers", async () => {
    const rpc = echo();
    render(<GlassBoxSection />);
    fireEvent.click(toggle());
    expect(screen.getByText(/agy -p \/usage/)).toBeDefined();
    expect(rpc).not.toHaveBeenCalledWith("settings.set", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(rpc).toHaveBeenCalledWith("settings.set", { patch: { glassBox: { antigravityLimits: true } } });
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("providers.list", expect.objectContaining({ refresh: true })));
    await waitFor(() => expect(toggle().checked).toBe(true));
  });

  it("cancel leaves it off", () => {
    const rpc = echo();
    render(<GlassBoxSection />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/agy -p \/usage/)).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith("settings.set", expect.anything());
    expect(toggle().checked).toBe(false);
  });

  it("turning it off needs no dialog", async () => {
    const base = defaultUserSettings();
    useServerSettings.setState({ settings: { ...base, glassBox: { ...base.glassBox, antigravityLimits: true } } });
    const rpc = echo();
    render(<GlassBoxSection />);
    fireEvent.click(toggle());
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(rpc).toHaveBeenCalledWith("settings.set", { patch: { glassBox: { antigravityLimits: false } } });
    await waitFor(() => expect(toggle().checked).toBe(false));
  });
});
