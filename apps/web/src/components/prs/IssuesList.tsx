import { useEffect, useState } from "react";
import { selectProjects } from "@tide/client";
import { useViewport } from "../../lib/useViewport.ts";
import { relativeTime } from "../../lib/relativeTime.ts";
import { plural } from "../../lib/format.ts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { useMultiEnv } from "../../lib/envTargets.ts";
import { environmentName } from "../../state/environments.ts";
import { useModel } from "../../state/model.ts";
import { useProviderRoster } from "../../state/providers.ts";
import { showToast } from "../../state/toast.ts";
import { useUi } from "../../state/ui.ts";
import { SplitPane } from "../shell/SplitPane.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pill } from "../ui/Pill.tsx";
import { IssueDetailPane } from "./IssueDetailPane.tsx";
import { loadIssues, useIssues, type IssueEntry } from "./issueData.ts";
import { startIssueInWorktree } from "./startIssue.ts";
import styles from "./Prs.module.css";

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" className={`${styles.chip} ${on ? styles.chipOn : ""}`} aria-pressed={on} onClick={onClick}>
      {children}
    </button>
  );
}

function IssueRow({ entry, selected, showEnv, onOpen }: { entry: IssueEntry; selected: boolean; showEnv: boolean; onOpen: () => void }) {
  const { issue } = entry;
  const labels = issue.labels ?? [];
  return (
    <li className={`${styles.item} ${selected ? styles.selected : ""}`}>
      <button
        type="button"
        className={styles.row}
        onClick={onOpen}
        aria-current={selected ? "true" : undefined}
        aria-label={`Issue #${issue.number} ${issue.title}`}
      >
        <span className={`${styles.glyph} ${issue.state === "open" ? styles.tone_ok : styles.tone_muted}`} aria-hidden="true" />
        <span className={styles.titleCell}>
          <span className={styles.title}>{issue.title}</span>
          <span className={styles.repo}>
            {issue.repo ?? ""}#{issue.number}
          </span>
        </span>
        <span className={styles.pills}>
          {labels.slice(0, 3).map((l) => (
            <Pill key={l.name}>{l.name}</Pill>
          ))}
        </span>
        <span className={styles.stats}>{issue.comments ? `${issue.comments} 💬` : ""}</span>
        <span className={styles.age}>{relativeTime(issue.updatedAt)}</span>
      </button>
      <span className={styles.tags}>
        {showEnv ? <Pill>{environmentName(entry.envId)}</Pill> : null}
        <Button
          variant="quiet"
          title="New worktree thread with this issue as the prompt"
          aria-label={`Start #${issue.number} in worktree`}
          onClick={() => {
            startIssueInWorktree(entry, undefined).catch((error: unknown) => showToast(`Could not start the thread: ${errorText(error)}`));
          }}
        >
          Start
        </Button>
      </span>
    </li>
  );
}

/** The Issues side of the PR tab: open issues of every project, a row opens the detail pane. */
export function IssuesList() {
  const projectId = useUi((s) => s.prsProjectId);
  const showPrs = useUi((s) => s.showPrs);
  const projects = selectProjects(useModel((s) => s.model));
  const { items, fetchedAt, loading, errors, scope } = useIssues();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const multiEnv = useMultiEnv();
  const { phone } = useViewport();
  useProviderRoster();

  useEffect(() => {
    void loadIssues();
  }, []);

  const shown = items.filter((e) => projectId === null || e.projectId === projectId);
  const entry = items.find((e) => e.key === selected);
  const stamp = fetchedAt === undefined ? "" : relativeTime(fetchedAt) === "now" ? "fetched just now" : `fetched ${relativeTime(fetchedAt)} ago`;

  const list = (
    <section className={styles.view} aria-label="Issues">
      <div className={styles.head}>
        <div className={styles.headText}>
          <p className={styles.metaLine}>
            <span className={styles.count}>{plural(shown.length, "issue")}</span>
            <span className={styles.fetched}>{loading ? "loading…" : stamp}</span>
          </p>
        </div>
        <Button variant="quiet" className={styles.refresh} disabled={loading} onClick={() => void loadIssues({ refresh: true })}>
          <Icon name="refresh" size={14} />
          Refresh
        </Button>
      </div>
      <div className={styles.filters} role="toolbar" aria-label="Issue filters">
        <Chip on={projectId === null} onClick={() => showPrs(null)}>
          All projects
        </Chip>
        {projects.map((p) => (
          <Chip key={p.id} on={projectId === p.id} onClick={() => showPrs(p.id)}>
            {p.title}
          </Chip>
        ))}
        <span className={styles.sep} aria-hidden="true" />
        <Chip on={scope === "open"} onClick={() => void loadIssues({ state: "open" })}>
          Open
        </Chip>
        <Chip on={scope === "all"} onClick={() => void loadIssues({ state: "all" })}>
          All
        </Chip>
      </div>
      {errors.map((e) => (
        <p key={e} className={styles.error} role="alert">
          {e}
        </p>
      ))}
      {shown.length === 0 && !loading ? (
        <p className={styles.empty}>No issues. Open issues of your GitHub projects show up here.</p>
      ) : (
        <ul className={styles.list}>
          {shown.map((e) => (
            <IssueRow key={e.key} entry={e} selected={e.key === selected} showEnv={multiEnv} onOpen={() => setSelected(e.key)} />
          ))}
        </ul>
      )}
    </section>
  );

  if (!entry) return list;
  const pane = <IssueDetailPane key={entry.key} entry={entry} onClose={() => setSelected(undefined)} />;
  if (phone) return pane;
  return <SplitPane primary={list} secondary={pane} />;
}
