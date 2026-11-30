import { useEffect, useState } from "react";
import { selectProjects } from "@tide/client";
import {
  disableWebPush,
  enableWebPush,
  getCurrentPushSubscription,
  isWebPushSupported,
  sendTestWebPush,
} from "../../lib/webPush.ts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { call, useModel } from "../../state/model.ts";
import {
  permissionState,
  requestPermission,
  useNotifications,
  type PermissionState,
} from "../../state/notifications.ts";
import { Button } from "../ui/Button.tsx";
import type { SectionMeta } from "./search.ts";
import { SettingNote, SettingsGroup } from "./ui/SettingsGroup.tsx";
import { SettingsPage } from "./ui/SettingsPage.tsx";
import { SettingRow } from "./ui/SettingRow.tsx";
import { SettingToggle } from "./ui/SettingToggle.tsx";

export const META: SectionMeta = {
  title: "Notifications",
  blurb: "OS notifications when a thread needs you, finishes, fails or hits a usage limit while you look elsewhere.",
  keywords: ["Notify me when a thread needs me, finishes, fails or hits a usage limit", "Play a short sound", "Muted projects", "mute", "Mobile & background push", "Web Push", "Mobile push", "Send test push", "PWA"],
};

/** Push on this device: support, subscription and the server's device count. */
function MobilePushGroup() {
  const supported = isWebPushSupported();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState<number | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    getCurrentPushSubscription().then((sub) => alive && setOn(sub !== null), () => undefined);
    call("push.vapidKey", {}).then(
      (out) => alive && setDevices(out.subscriptions),
      () => undefined, // older servers: no push methods
    );
    return () => {
      alive = false;
    };
  }, [supported]);

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true);
    setNote(undefined);
    setResult(undefined);
    try {
      const out = next ? await enableWebPush() : await disableWebPush();
      setOn(next);
      setDevices(out.count);
    } catch (error) {
      setNote(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const test = async (): Promise<void> => {
    setBusy(true);
    setNote(undefined);
    try {
      const out = await sendTestWebPush();
      setResult(`Sent to ${out.sent} device(s)${out.failed > 0 ? `, ${out.failed} failed` : ""}`);
    } catch (error) {
      setNote(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup
      title="Mobile & background push"
      help="Web Push reaches this device even when Tide is closed, for example the installed app on your phone."
    >
      {supported ? (
        <>
          <SettingRow
            label="Push notifications on this device (PWA / mobile)"
            control={(id) => <SettingToggle id={id} checked={on} disabled={busy} onChange={(v) => void toggle(v)} />}
          />
          {on ? (
            <SettingRow
              label="Send test push"
              control={() => (
                <Button variant="quiet" disabled={busy} onClick={() => void test()}>
                  Send test push
                </Button>
              )}
            />
          ) : null}
          {devices === undefined ? null : <SettingNote>{`${devices} device(s) subscribed.`}</SettingNote>}
          {result === undefined ? null : <SettingNote>{result}</SettingNote>}
          {note === undefined ? null : <SettingNote>{note}</SettingNote>}
        </>
      ) : (
        <SettingNote>
          Web Push needs a browser or installed app with Service Worker and Push API support, such as Safari on iOS from the Home Screen,
          Chrome or Firefox.
        </SettingNote>
      )}
    </SettingsGroup>
  );
}

/** OS notifications when a thread needs you, finishes, fails or hits a usage limit while you look elsewhere. */
export function NotificationsSection() {
  const { enabled, sound, mutedProjectIds, setEnabled, setSound, toggleProjectMuted } = useNotifications();
  const projects = selectProjects(useModel((s) => s.model));
  const [permission, setPermission] = useState<PermissionState>("default");

  useEffect(() => {
    void permissionState().then(setPermission, () => setPermission("unsupported"));
  }, []);

  const onEnable = async (on: boolean): Promise<void> => {
    if (!on) return setEnabled(false);
    const next = permission === "granted" ? permission : await requestPermission().catch((): PermissionState => "denied");
    setPermission(next);
    setEnabled(next === "granted");
  };

  const blocked = permission === "denied" || permission === "unsupported";

  return (
    <SettingsPage title={META.title} blurb={META.blurb}>
      <SettingsGroup
        title="This device"
        help="Nothing fires for the thread you are looking at while Tide has focus. Clicking a notification opens its thread in the browser; the desktop app brings Tide forward."
      >
        <SettingRow
          label="Notify me when a thread needs me, finishes, fails or hits a usage limit"
          control={(id) => (
            <SettingToggle
              id={id}
              checked={enabled}
              disabled={blocked}
              onChange={(on) => {
                void onEnable(on);
              }}
            />
          )}
        />
        <SettingRow
          label="Play a short sound"
          control={(id) => <SettingToggle id={id} checked={sound} disabled={!enabled} onChange={setSound} />}
        />
        {blocked ? (
          <SettingNote role="status">
            {permission === "denied"
              ? "Notifications are blocked. Allow them for Tide in your browser or system settings, then come back."
              : "This environment does not support notifications."}
          </SettingNote>
        ) : null}
      </SettingsGroup>
      <MobilePushGroup />
      {projects.length > 0 ? (
        <SettingsGroup title="Muted projects" help="A muted project's threads never notify.">
          {projects.map((p) => (
            <SettingRow
              key={p.id}
              id={`setting-muted-${p.id}`}
              label={p.title}
              control={(id) => (
                <SettingToggle id={id} checked={mutedProjectIds.includes(p.id)} onChange={() => toggleProjectMuted(p.id)} />
              )}
            />
          ))}
        </SettingsGroup>
      ) : null}
    </SettingsPage>
  );
}
