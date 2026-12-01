import { useEffect, useState } from "react";
import type { HarnessMcpListResult, McpServerConfig, ProviderKind } from "@tide/contracts";
import { selectProjects } from "@tide/client";
import { PROVIDER_LABELS } from "../../lib/vocab.ts";
import { call, useModel } from "../../state/model.ts";
import { patchServerSettings, useSelectedSettings, useServerSettings } from "../../state/serverSettings.ts";
import { useUi } from "../../state/ui.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/Icon.tsx";
import { ContextMenu, type MenuPosition } from "../ui/Menu.tsx";
import { Pill } from "../ui/Pill.tsx";
import { McpServerDialog } from "./McpServerDialog.tsx";
import { blankDraft, draftOf, duplicateDraft, joinCommand, type McpDraft } from "./mcpDraft.ts";
import type { SectionMeta } from "./search.ts";
import { SettingNote, SettingsGroup } from "./ui/SettingsGroup.tsx";
import { SettingsPage } from "./ui/SettingsPage.tsx";
import { SettingToggle } from "./ui/SettingToggle.tsx";
import styles from "./Mcp.module.css";

export const META: SectionMeta = {
  title: "MCP servers",
  blurb: "Tide gives these servers to every harness session, on top of each harness's own. Changes apply to sessions opened afterwards.",
  keywords: ["Add server", "Paste JSON", "tools", "stdio", "http", "environment", "headers"],
  perEnvironment: true,
};

type Editing = { index: number; draft: McpDraft } | { index: -1; draft: McpDraft } | null;

function save(list: McpServerConfig[]): Promise<void> {
  return patchServerSettings({ mcpServers: list });
}

function Row({
  server,
  clash,
  onToggle,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  server: McpServerConfig;
  clash: ProviderKind[];
  onToggle: (on: boolean) => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const projects = selectProjects(useModel((s) => s.model));
  const [menu, setMenu] = useState<MenuPosition | undefined>(undefined);
  const off = server.offFor ?? [];
  const scope =
    server.projects === undefined
      ? undefined
      : server.projects.map((id) => projects.find((p) => p.id === id)?.title ?? id).join(", ");
  const target = server.transport === "stdio" ? joinCommand(server.command ?? "", server.args) : (server.url ?? "");
  return (
    <div className={styles.row}>
      <span className={styles.name}>{server.name}</span>
      <Pill size="sm">{server.transport}</Pill>
      <span className={styles.target} title={target}>{target}</span>
      {clash.length > 0 ? <Pill size="sm" tone="limited">same name as {PROVIDER_LABELS[clash[0] as ProviderKind]}&apos;s own</Pill> : null}
      {off.length > 0 ? <span className={styles.meta}>not for {off.map((k) => PROVIDER_LABELS[k]).join(", ")}</span> : null}
      {scope === undefined ? null : <span className={styles.meta}>{scope}</span>}
      <SettingToggle label={`Enable ${server.name}`} checked={server.enabled} onChange={onToggle} />
      <Button
        variant="quiet"
        aria-label={`Actions for ${server.name}`}
        aria-haspopup="menu"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setMenu({ x: rect.right - 160, y: rect.bottom });
        }}
      >
        <Icon name="more" />
      </Button>
      {menu ? (
        <ContextMenu
          position={menu}
          label={`${server.name} actions`}
          onClose={() => setMenu(undefined)}
          items={[
            { label: "Edit", onSelect: onEdit },
            { label: "Duplicate", onSelect: onDuplicate },
            { label: "Delete", danger: true, separatorBefore: true, onSelect: onDelete },
          ]}
        />
      ) : null}
    </div>
  );
}

/** What each harness configures for itself: read-only. */
function HarnessList({ result }: { result: HarnessMcpListResult | undefined }) {
  const kinds = [...new Set([...(result?.servers ?? []).map((s) => s.harness), ...(result?.errors ?? []).map((e) => e.harness)])];
  return (
    <SettingsGroup title="In your harnesses" help="Managed by each harness. Tide leaves these alone.">
      {result === undefined ? <SettingNote>Reading harness configs…</SettingNote> : null}
      {result !== undefined && kinds.length === 0 ? <SettingNote>No MCP servers found in the harnesses' own configs.</SettingNote> : null}
      {kinds.map((kind) => (
        <section key={kind} aria-label={`${PROVIDER_LABELS[kind]} servers`}>
          <div className={styles.harnessHead}>{PROVIDER_LABELS[kind]}</div>
          {result?.servers.filter((s) => s.harness === kind).map((s) => (
            <div className={styles.row} key={`${s.scope}:${s.name}:${s.source}`} title={s.source}>
              <span className={styles.name}>{s.name}</span>
              <Pill size="sm">{s.transport}</Pill>
              <span className={styles.target}>{s.command ?? s.url ?? ""}</span>
              <span className={styles.meta}>{s.scope}</span>
            </div>
          ))}
          {result?.errors.filter((e) => e.harness === kind).map((e) => (
            <p className={styles.warn} key={e.source} role="status">Could not read {e.source}: {e.message}</p>
          ))}
        </section>
      ))}
    </SettingsGroup>
  );
}

/** Settings › MCP servers: servers Tide adds to every harness session, and a read-only look at the harnesses' own. */
export function McpServersSection() {
  const list = useSelectedSettings((s) => s.settings.mcpServers) ?? [];
  const projectId = useUi((s) => s.selectedProjectId);
  // the harnesses' own files live on the machine whose settings this page edits
  const envId = useServerSettings((s) => s.selectedId);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<McpServerConfig | null>(null);
  const [result, setResult] = useState<HarnessMcpListResult | undefined>(undefined);

  useEffect(() => {
    let live = true;
    const params = projectId === null ? {} : { projectId };
    (envId === undefined ? call("mcp.harness.list", params) : call("mcp.harness.list", params, { envId }))
      .then((r) => live && setResult(r))
      .catch(() => live && setResult({ servers: [], errors: [] }));
    return () => {
      live = false;
    };
  }, [projectId, envId]);

  const names = list.map((s) => s.name);
  const submit = (server: McpServerConfig): void => {
    const at = editing?.index ?? -1;
    setEditing(null);
    void save(at >= 0 ? list.map((s, i) => (i === at ? server : s)) : [...list, server]);
  };
  const clashes = (name: string): ProviderKind[] => [...new Set((result?.servers ?? []).filter((s) => s.name === name).map((s) => s.harness))];

  return (
    <SettingsPage title={META.title} blurb={META.blurb}>
      <SettingsGroup
        title="Yours"
        actions={list.length > 0 ? <Button variant="primary" onClick={() => setEditing({ index: -1, draft: blankDraft() })}>Add server</Button> : undefined}
      >
        {list.length === 0 ? (
          <div className={styles.empty}>
            <span>No servers yet. Add one and every harness gets it.</span>
            <Button variant="primary" onClick={() => setEditing({ index: -1, draft: blankDraft() })}>Add server</Button>
          </div>
        ) : (
          <div className={styles.list}>
            {list.map((server, i) => (
              <Row
                key={server.name}
                server={server}
                clash={clashes(server.name)}
                onToggle={(on) => save(list.map((s, j) => (j === i ? { ...s, enabled: on } : s)))}
                onEdit={() => setEditing({ index: i, draft: draftOf(server) })}
                onDuplicate={() => setEditing({ index: -1, draft: duplicateDraft(server, names) })}
                onDelete={() => setDeleting(server)}
              />
            ))}
          </div>
        )}
      </SettingsGroup>
      <HarnessList result={result} />
      {editing ? (
        <McpServerDialog
          title={editing.index >= 0 ? "Edit MCP server" : "Add MCP server"}
          initial={editing.draft}
          others={names.filter((_, i) => i !== editing.index)}
          {...(editing.index >= 0 && list[editing.index] ? { original: list[editing.index] as McpServerConfig } : {})}
          onSubmit={submit}
          onCancel={() => setEditing(null)}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          body="New sessions stop getting this server. Its stored values are removed."
          onConfirm={() => {
            const gone = deleting;
            setDeleting(null);
            void save(list.filter((s) => s.name !== gone.name));
          }}
          onCancel={() => setDeleting(null)}
        />
      ) : null}
    </SettingsPage>
  );
}
