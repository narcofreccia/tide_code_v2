import { useState } from "react";
import { selectProjects } from "@tide/client";
import type { McpServerConfig, McpTransport } from "@tide/contracts";
import { MCP_REDACTED } from "@tide/contracts";
import { BUNDLED_PROVIDERS, PROVIDER_LABELS } from "../../lib/vocab.ts";
import { useModel } from "../../state/model.ts";
import { Button } from "../ui/Button.tsx";
import { Checkbox, Radio } from "../ui/Choice.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import {
  configOf, draftError, kvRow, nameError, parsePastedJson, type KvRow, type McpDraft,
} from "./mcpDraft.ts";
import styles from "./Mcp.module.css";

function KvEditor({ rows, label, onChange }: { rows: KvRow[]; label: string; onChange: (rows: KvRow[]) => void }) {
  const patch = (uid: number, p: Partial<KvRow>): void => onChange(rows.map((r) => (r.uid === uid ? { ...r, ...p } : r)));
  return (
    <div className={styles.field}>
      <span className={styles.label}>{label}</span>
      {rows.map((r) => (
        <div className={styles.kv} key={r.uid}>
          <input
            className={styles.input}
            aria-label={`${label} name`}
            placeholder="NAME"
            value={r.key}
            readOnly={r.stored}
            onChange={(e) => patch(r.uid, { key: e.target.value })}
          />
          <input
            className={styles.input}
            aria-label={`${label} value`}
            placeholder={r.stored ? "stored" : "value or ${NAME}"}
            value={r.value}
            onChange={(e) => patch(r.uid, { value: e.target.value })}
          />
          <Button variant="quiet" aria-label={`Remove ${r.key || "row"}`} onClick={() => onChange(rows.filter((x) => x.uid !== r.uid))}>
            ×
          </Button>
        </div>
      ))}
      <div>
        <Button variant="quiet" onClick={() => onChange([...rows, kvRow()])}>
          Add {label.toLowerCase().replace(/s$/, "")}
        </Button>
      </div>
      <span className={styles.hint}>Use {"${NAME}"} to read it from the server&apos;s environment.</span>
    </div>
  );
}

function toggle(list: string[], item: string, on: boolean): string[] {
  return on ? [...list.filter((x) => x !== item), item] : list.filter((x) => x !== item);
}

/** Add / edit one server. `others` are the other servers' names; `original` carries offFor kinds the form doesn't list. */
export function McpServerDialog({
  title,
  initial,
  others,
  original,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: McpDraft;
  others: readonly string[];
  original?: McpServerConfig;
  onSubmit: (server: McpServerConfig) => void;
  onCancel: () => void;
}) {
  const [d, setD] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [pasteError, setPasteError] = useState<string | undefined>(undefined);
  const projects = selectProjects(useModel((s) => s.model));
  const set = (p: Partial<McpDraft>): void => setD((cur) => ({ ...cur, ...p }));
  const nameMsg = d.name === "" && !touched ? undefined : nameError(d.name, others);
  const blocked = draftError(d, others);
  const bundled: string[] = BUNDLED_PROVIDERS;
  const extraOff = (original?.offFor ?? []).filter((k) => !bundled.includes(k));

  const submit = (): void => {
    setTouched(true);
    if (blocked === undefined) onSubmit(configOf(d, extraOff));
  };
  const fill = (): void => {
    const r = parsePastedJson(pasted, d);
    if (typeof r === "string") return setPasteError(r);
    setD(r);
    setPasting(false);
    setPasteError(undefined);
  };

  return (
    <Dialog title={title} size="md" onCancel={onCancel}>
      <div className={styles.form}>
        {pasting ? (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mcp-paste">Paste JSON</label>
            <textarea id="mcp-paste" className={styles.area} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder='{ "mcpServers": { "name": { "command": "npx", "args": ["-y", "pkg"] } } }' />
            {pasteError ? <span className={styles.error} role="alert">{pasteError}</span> : null}
            <div className={styles.actionsEnd}>
              <Button variant="quiet" onClick={() => setPasting(false)}>Cancel paste</Button>
              <Button onClick={fill}>Fill form</Button>
            </div>
          </div>
        ) : (
          <div><Button variant="link" onClick={() => setPasting(true)}>Paste JSON</Button></div>
        )}
        <div className={styles.field}>
          <label className={styles.label} htmlFor="mcp-name">Name</label>
          <input id="mcp-name" className={styles.input} value={d.name} aria-invalid={nameMsg !== undefined} onChange={(e) => { set({ name: e.target.value }); setTouched(true); }} />
          {nameMsg ? <span className={styles.error} role="alert">{nameMsg}</span> : null}
        </div>
        <div className={styles.seg} role="radiogroup" aria-label="Transport">
          {(["stdio", "http"] as McpTransport[]).map((t) => (
            <Radio key={t} name="mcp-transport" checked={d.transport === t} onChange={() => set({ transport: t, kvs: d.transport === t ? d.kvs : [] })}>
              {t === "stdio" ? "Command (stdio)" : "URL (http)"}
            </Radio>
          ))}
        </div>
        {d.transport === "stdio" ? (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mcp-command">Command and arguments</label>
            <input id="mcp-command" className={styles.input} placeholder="npx -y @scope/server" value={d.commandLine} onChange={(e) => set({ commandLine: e.target.value })} />
          </div>
        ) : (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="mcp-url">URL</label>
            <input id="mcp-url" className={styles.input} placeholder="https://example.com/mcp" value={d.url} onChange={(e) => set({ url: e.target.value })} />
          </div>
        )}
        <KvEditor rows={d.kvs} label={d.transport === "stdio" ? "Environment" : "Headers"} onChange={(kvs) => set({ kvs })} />
        <div className={styles.field}>
          <span className={styles.label}>Harnesses</span>
          <div className={styles.checks}>
            {BUNDLED_PROVIDERS.map((p) => (
              <Checkbox key={p} checked={d.on.includes(p)} onChange={(e) => set({ on: toggle(d.on, p, e.target.checked) })}>
                {PROVIDER_LABELS[p]}
              </Checkbox>
            ))}
          </div>
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Projects</span>
          <Checkbox checked={d.allProjects} onChange={(e) => set({ allProjects: e.target.checked })}>All projects</Checkbox>
          {d.allProjects ? null : (
            <div className={styles.checks}>
              {projects.map((p) => (
                <Checkbox key={p.id} checked={d.projects.includes(p.id)} onChange={(e) => set({ projects: toggle(d.projects, p.id, e.target.checked) })}>
                  {p.title}
                </Checkbox>
              ))}
            </div>
          )}
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="mcp-note">Note</label>
          <input id="mcp-note" className={styles.input} maxLength={300} value={d.note} onChange={(e) => set({ note: e.target.value })} />
        </div>
        {touched && blocked !== undefined && nameMsg === undefined ? <span className={styles.error} role="alert">{blocked}</span> : null}
        <div className={styles.actions}>
          <span className={styles.hint}>{d.kvs.some((r) => r.stored) ? `Stored values stay unless you type a new one (${MCP_REDACTED}).` : ""}</span>
          <span className={styles.actionsEnd}>
            <Button variant="quiet" onClick={onCancel}>Cancel</Button>
            <Button variant="primary" disabled={blocked !== undefined} onClick={submit}>Save</Button>
          </span>
        </div>
      </div>
    </Dialog>
  );
}
