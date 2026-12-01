import { useState } from "react";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { loadProviders } from "../../state/providers.ts";
import { patchServerSettings, useSelectedSettings } from "../../state/serverSettings.ts";
import { useUi } from "../../state/ui.ts";
import type { SectionMeta } from "./search.ts";
import { SettingNote, SettingsGroup } from "./ui/SettingsGroup.tsx";
import { SettingsPage } from "./ui/SettingsPage.tsx";
import { SettingRow } from "./ui/SettingRow.tsx";
import { SettingToggle } from "./ui/SettingToggle.tsx";

export const META: SectionMeta = {
  title: "Glass box",
  blurb: "Where the harness limits show, and whether the Usage page reads the harnesses' own logs.",
  keywords: ["Show the tightest harness limit in the status bar", "Read harness logs for usage outside Tide", "Read Antigravity limits", "usage", "limits"],
  perEnvironment: true,
};

/** Turning the Antigravity probe on or off changes what `providers.list` reports: reload it. */
function setAgyLimits(on: boolean): void {
  void patchServerSettings({ glassBox: { antigravityLimits: on } }).then(() => loadProviders(true));
}

/** R10: where the harness limits show and whether the usage page reads the harnesses' own logs. */
export function GlassBoxSection() {
  const glassBox = useSelectedSettings((s) => s.settings.glassBox);
  const showUsage = useUi((s) => s.showUsage);
  const [confirmAgy, setConfirmAgy] = useState(false);

  return (
    <SettingsPage title={META.title} blurb={META.blurb}>
      <SettingsGroup
        title="Limits and usage"
        actions={
          <Button variant="link" onClick={showUsage}>
            Open Usage →
          </Button>
        }
      >
        <SettingRow
          label="Show the tightest harness limit in the status bar"
          help="Limits are what the harness last reported (5 h and weekly windows)."
          control={(id) => (
            <SettingToggle
              id={id}
              checked={glassBox.limitsInStatusBar}
              onChange={(on) => patchServerSettings({ glassBox: { limitsInStatusBar: on } })}
            />
          )}
        />
        <SettingRow
          label="Read harness logs for usage outside Tide"
          help="The Usage page also counts sessions you ran in the terminal, read from the harnesses' own local files."
          control={(id) => (
            <SettingToggle
              id={id}
              checked={glassBox.readHarnessLogs}
              onChange={(on) => patchServerSettings({ glassBox: { readHarnessLogs: on } })}
            />
          )}
        />
        <SettingNote>Nothing leaves this machine.</SettingNote>
      </SettingsGroup>
      <SettingsGroup title="Antigravity">
        <SettingRow
          label="Read Antigravity limits"
          help="Shows Antigravity's quota windows on the Usage page, read when you press Refresh there."
          control={(id) => (
            <SettingToggle
              id={id}
              checked={glassBox.antigravityLimits === true}
              onChange={(on) => (on ? setConfirmAgy(true) : setAgyLimits(false))}
            />
          )}
        />
      </SettingsGroup>
      {confirmAgy ? (
        <ConfirmDialog
          title="Read Antigravity limits?"
          body={
            <>
              To read the limit, Tide runs <code>agy -p /usage</code> on its own, outside the chat connection. Google has asked
              outside tools not to check usage this way, and accounts have been reported flagged after headless agy runs.
              Antigravity chats and the Limited list work without this. Tide reads only when you press Refresh on the Usage
              page, never on a timer.
            </>
          }
          confirmLabel="Turn on"
          onConfirm={() => {
            setConfirmAgy(false);
            setAgyLimits(true);
          }}
          onCancel={() => setConfirmAgy(false)}
        />
      ) : null}
    </SettingsPage>
  );
}
