import { useEffect, useMemo, useRef, useState } from "react";
import type { RunProfileSource, RunRepo } from "@tide/contracts";
import { runSummary, stackServices, type StackService } from "@tide/client";
import { useModel } from "../../../state/model.ts";
import {
  loadProfiles,
  planStack,
  quickStart,
  rescanRepo,
  reviewStack,
  SELECTION_DEBOUNCE_MS,
  setSelectionDebounced,
  stopStack,
  useStopping,
  useRun,
  useRunProfiles,
  useRunSession,
} from "../../../state/run.ts";
import { useUi } from "../../../state/ui.ts";
import { Button } from "../../ui/Button.tsx";
import { Pill } from "../../ui/Pill.tsx";
import { useProjectDeviceLimit } from "../../../state/deviceAccess.ts";
import { RunRow } from "./RunRow.tsx";
import { StackHeader } from "./StackHeader.tsx";
import { CheckoutPicker } from "./CheckoutPicker.tsx";
import { listKey, useRunCheckouts } from "../../../state/runCheckouts.ts";
import { otherServers, stopAllServers, stoppableOthers, useProjectPorts } from "../../../state/ports.ts";
import { OtherServers } from "./OtherServers.tsx";
import styles from "./Run.module.css";

const NO_PINS: Record<string, number> = {};

export const NO_PROFILES = "Tide could not detect how to run this repo.";
export const CHECKOUTS_UNSUPPORTED =
  "Every repo runs from its main checkout (the root follows the thread): choosing a branch or worktree per repo needs a newer tide-server on this machine (restart the desktop app / update the server).";
export const RUN_UNSUPPORTED =
  "Run stack needs a newer tide-server on this machine (restart the desktop app / update the server).";

const SOURCE_TITLE: Record<RunProfileSource, string> = {
  quickstart: "from QUICKSTART.md",
  manifest: "scanned from the repo's manifests",
  model: "written by the model",
  user: "edited by you",
};

/** Every repo, rescanned one after the other (manifests, or the model). */
async function rescanAll(projectId: string, repos: RunRepo[], useModelScan: boolean): Promise<void> {
  if (repos.length === 0) {
    await rescanRepo(projectId, "root", useModelScan);
    return;
  }
  for (const repo of repos) await rescanRepo(projectId, repo.repoId, useModelScan);
}

function RepoGroup({
  repo,
  projectId,
  threadId,
  children,
}: {
  repo: RunRepo;
  projectId: string;
  threadId: string | undefined;
  children: React.ReactNode;
}) {
  const missing = repo.profile === undefined && repo.error !== undefined;
  return (
    <section className={`${styles.group} ${missing ? styles.missing : ""}`} aria-label={repo.label}>
      <div className={styles.groupLabel}>
        <span className={styles.groupName} title={repo.path}>
          {repo.label}
        </span>
        {repo.profile ? (
          <Pill size="sm" title={SOURCE_TITLE[repo.profile.source]}>
            {repo.profile.source}
          </Pill>
        ) : null}
        {repo.error === undefined ? <CheckoutPicker projectId={projectId} repoId={repo.repoId} repoLabel={repo.label} threadId={threadId} /> : null}
        {repo.stale ? (
          <Pill size="sm" tone="needs" title="The manifests changed since this profile was made; rescan">
            stale
          </Pill>
        ) : null}
      </div>
      {repo.error === undefined ? null : <p className={styles.repoError}>{repo.error}</p>}
      {repo.profile === undefined && repo.error === undefined ? <p className={styles.note}>No run profile yet; rescan.</p> : null}
      {children}
    </section>
  );
}

function EmptyProfiles({ projectId, repos }: { projectId: string; repos: RunRepo[] }) {
  const [busy, setBusy] = useState(false);
  const limit = useProjectDeviceLimit(projectId);
  const scan = (useModelScan: boolean): void => {
    setBusy(true);
    void rescanAll(projectId, repos, useModelScan).finally(() => setBusy(false));
  };
  return (
    <div className={styles.empty}>
      <p className={styles.note}>{NO_PROFILES}</p>
      <span className={styles.emptyActions}>
        <Button variant="ghost" disabled={busy || limit !== undefined} title={limit} onClick={() => scan(false)}>
          Scan
        </Button>
        <Button variant="ghost" disabled={busy || limit !== undefined} title={limit} onClick={() => scan(true)}>
          Ask the model
        </Button>
        <Button variant="quiet" onClick={() => useUi.getState().openSettings("projects")}>
          Open run settings
        </Button>
      </span>
    </div>
  );
}

/** The collapsed strip above a live preview: one checkout picker per repo with services on. */
function StripPickers({
  projectId,
  threadId,
  repos,
  services,
  selected,
}: {
  projectId: string;
  threadId: string | undefined;
  repos: RunRepo[];
  services: StackService[];
  selected: string[];
}) {
  const on = repos.filter((r) => r.error === undefined && services.some((s) => s.repoId === r.repoId && selected.includes(s.key)));
  if (on.length === 0) return null;
  return (
    <div className={styles.stripPickers}>
      {on.map((r) => (
        <CheckoutPicker key={r.repoId} projectId={projectId} repoId={r.repoId} repoLabel={r.label} threadId={threadId} compact />
      ))}
    </div>
  );
}

/**
 * R13: the project's stack — one row per service of every repo (root + links). Fills the Run
 * popover of the workbench header, or sits as a collapsible strip above a live preview
 * (`variant="strip"`). Its plan dialog is the shell's single `RunReviewHost`.
 */
export function RunPanel({
  projectId,
  threadId,
  variant = "pane",
}: {
  projectId: string;
  threadId?: string;
  variant?: "pane" | "strip";
}) {
  const project = useModel((s) => s.model.projects[projectId]);
  const { repos, loading, loaded, error, unsupported } = useRunProfiles(projectId);
  const session = useRunSession(projectId);
  const lastPlan = useRun((s) => s.plans[projectId]);
  const pending = useRun((s) => s.pending[projectId]);
  const [collapsed, setCollapsed] = useState(variant === "strip");
  const starting = useRun((s) => s.quick[projectId] === true);
  const limit = useProjectDeviceLimit(projectId);

  const services = useMemo(() => stackServices(repos, project), [repos, project]);
  const selected = useMemo(
    () => pending ?? services.filter((s) => s.selected).map((s) => s.key),
    [pending, services],
  );
  const summary = runSummary(session);
  const pins = project?.runStack?.pins ?? NO_PINS;

  const onToggle = (key: string, on: boolean): void => {
    const next = on ? [...selected.filter((k) => k !== key), key] : selected.filter((k) => k !== key);
    setSelectionDebounced(projectId, next);
  };

  // rows show the ports a start would use: planned on open, again after the selection settles
  const launched = summary.launched;
  const canPlan = loaded && !unsupported && services.length > 0 && selected.length > 0 && !launched;
  const checkouts = project?.runStack?.checkouts;
  const planKey = `${selected.join(",")}|${JSON.stringify(pins)}|${JSON.stringify(checkouts ?? {})}`;
  const planned = useRef(false);
  useEffect(() => {
    if (!canPlan) return undefined;
    const run = (): void => {
      void planStack(projectId, { ...(threadId === undefined ? {} : { threadId }), selected, pins }, true);
    };
    if (!planned.current) {
      planned.current = true;
      run();
      return undefined;
    }
    const timer = setTimeout(run, SELECTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // `planKey` stands for selected + pins + checkouts (fresh objects every render)
  }, [projectId, threadId, planKey, canPlan]);

  // an older server has no `run.checkouts.*`: the pickers hide, so say why once
  const noCheckouts = useRunCheckouts((s) => repos.some((r) => s.lists[listKey(projectId, r.repoId)]?.unsupported === true));
  // what listens in the project without Run having started it (a terminal, an agent, outside Tide)
  const ports = useProjectPorts(projectId);
  const others = useMemo(() => otherServers(ports), [ports]);
  const otherCount = useMemo(() => stoppableOthers(ports), [ports]);
  const byRepo = (repo: RunRepo): StackService[] => services.filter((s) => s.repoId === repo.repoId);
  const hasServices = services.length > 0;

  const body = (() => {
    if (!loaded && loading) return <p className={styles.note}>Loading run profiles…</p>;
    if (unsupported) return <p className={styles.note}>{RUN_UNSUPPORTED}</p>;
    if (error !== undefined && repos.length === 0) return <p className={styles.loadError}>Could not load run profiles: {error}</p>;
    if (!hasServices && repos.every((r) => r.error === undefined)) return <EmptyProfiles projectId={projectId} repos={repos} />;
    const groups = repos.map((repo) => (
      <RepoGroup key={repo.repoId} repo={repo} projectId={projectId} threadId={threadId}>
        {byRepo(repo).map((item) => (
          <RunRow
            key={item.key}
            projectId={projectId}
            threadId={threadId}
            item={item}
            selected={selected.includes(item.key)}
            status={session?.services[item.key]}
            planRow={(session?.plan ?? lastPlan)?.rows.find((r) => r.key === item.key)}
            rootPath={(session?.plan ?? lastPlan)?.rootPath}
            onToggle={onToggle}
          />
        ))}
      </RepoGroup>
    ));
    return [
      noCheckouts ? <p key="no-checkouts" className={styles.note}>{CHECKOUTS_UNSUPPORTED}</p> : null,
      ...groups,
      <OtherServers key="other-servers" projectId={projectId} ports={others} />,
    ];
  })();

  const stoppingAll = useStopping(projectId);
  return (
    <div className={`${styles.panel} ${variant === "strip" ? styles.strip : styles.pane}`} aria-label="Run stack">
      <StackHeader
        summary={summary}
        selectedCount={selected.length}
        starting={starting}
        canStart={!unsupported}
        limit={limit}
        {...(variant === "strip" ? { collapsed, onToggleCollapsed: () => setCollapsed((c) => !c) } : {})}
        onStart={() => void quickStart(projectId, threadId)}
        onReview={() => void reviewStack(projectId, threadId)}
        otherCount={otherCount}
        stopping={stoppingAll}
        onStopAll={() => void (otherCount > 0 ? stopAllServers(projectId) : stopStack(projectId))}
        onRefresh={() => void loadProfiles(projectId, true)}
        onRescan={() => void rescanAll(projectId, repos, false)}
      />
      {variant === "strip" && collapsed ? (
        <StripPickers projectId={projectId} threadId={threadId} repos={repos} services={services} selected={selected} />
      ) : (
        body
      )}
    </div>
  );
}
