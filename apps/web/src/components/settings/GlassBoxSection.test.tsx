import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { UserSettings, UserSettingsPatch } from "@tide/contracts";
import { GlassBoxSection } from "./GlassBoxSection.tsx";
import { mockRpc, resetUi } from "../../testHarness.ts";
import { defaultUserSettings, useServerSettings } from "../../state/serverSettings.ts";

afterEach(() => {
  cleanup();
  resetUi();
  useServerSettings.setState({ settings: defaultUserSettings() });
});

function echo(): ReturnType<typeof mockRpc> {
  return mockRpc({
    "settings.set": ((p: { patch: UserSettingsPatch }): UserSettings => {
      const base = useServerSettings.getState().settings;
      return { ...base, glassBox: { ...base.glassBox, ...p.patch.glassBox } } as UserSettings;
    }) as never,
  });
}

describe("Settings › Glass box", () => {
  it("toggles status-bar limits and harness logs without any legacy Antigravity opt-in toggle", () => {
    const rpc = echo();
    render(<GlassBoxSection />);
    expect(screen.queryByLabelText("Read Antigravity limits")).toBeNull();
    fireEvent.click(screen.getByLabelText("Show the tightest harness limit in the status bar"));
    expect(rpc).toHaveBeenCalledWith("settings.set", { patch: { glassBox: { limitsInStatusBar: false } } });
    fireEvent.click(screen.getByLabelText("Read harness logs for usage outside Tide"));
    expect(rpc).toHaveBeenCalledWith("settings.set", { patch: { glassBox: { readHarnessLogs: false } } });
  });
});
