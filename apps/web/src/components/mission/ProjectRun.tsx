import { previewPort, runSummary, selectRecentThreads } from "@tide/client";
import type { RunServiceState } from "@tide/contracts";
import { useModel } from "../../state/model.ts";
import { quickStart, useRun, useRunProfiles, useRunSession } from "../../state/run.ts";
import { useProjectDeviceLimit } from "../../state/deviceAccess.ts";
import { useUi } from "../../state/ui.ts";
import { openPreviewTab } from "../../state/workbench.ts";
import { envOfProject } from "../../state/environments.ts";
import { previewUrlFor } from "../../lib/previewUrls.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pill, type PillTone } from "../ui/Pill.tsx";
import styles from "./ProjectRun.module.css";

const TONE: Record<RunServiceState, PillTone> = {
  starting: "running",
  ready: "ok",
  running: "ok",
  exited: "idle",
  failed: "error",
  external: "needs",
};

/** First listening port of the first service that is up, as a URL on the project's machine. */
function firstUrl(session: ReturnType<typeof useRunSession>, envId: string | undefined): string | undefined {
  for (const status of Object.values(session?.services ?? {})) {
    if (status.state !== "ready" && status.state !== "running") continue;
    const port = previewPort(status.ports);
    if (port !== undefined) return previewUrlFor(envId, port);
  }
  return undefined;
}

/**
 * "Run · 3/5 up" on the project card. Click opens the project's latest thread with the
 * workbench split on Preview; with no thread (or no profile yet) it opens Settings › Projects.
 */
export function ProjectRun({ projectId }: { projectId: string }) {
  const model = useModel((s) => s.model);
  const { repos } = useRunProfiles(projectId);
  const session = useRunSession(projectId);
  const limit = useProjectDeviceLimit(projectId);
  const quick = useRun((s) => s.quick[projectId] === true);
  const hasProfile = repos.some((r) => r.profile !== undefined);
  const summary = session === undefined ? undefined : runSummary(session);
  const open = (): void => {
    const ui = useUi.getState();
    const thread = hasProfile ? selectRecentThreads(model, projectId, 1)[0] : undefined;
    if (thread === undefined) {
      ui.selectProject(projectId);
      ui.openSettings("projects");
      return;
    }
    ui.selectThread(thread.id);
    ui.setFocusMode("split");
    const url = firstUrl(session, envOfProject(projectId));
    if (url !== undefined) openPreviewTab(thread.id, url);
  };

  if (!hasProfile) {
    return (
      <button type="button" className={styles.chip} onClick={open} title="Set up how this project's repos start together">
        <span className={styles.quiet}>Run · set up</span>
      </button>
    );
  }
  const total = summary?.total ?? 0;
  const up = summary?.up ?? 0;
  const tone: PillTone = summary?.worst === undefined ? "muted" : TONE[summary.worst as RunServiceState];
  const chip = (
    <button type="button" className={styles.chip} onClick={open} title="Open the run stack preview">
      <Pill tone={tone}>{total === 0 ? "Run · stopped" : `Run · ${up}/${total} up`}</Pill>
    </button>
  );
  if (total !== 0) return chip;
  return (
    <span className={styles.stopped}>
      {chip}
      {/* the main checkout: no thread, so the plan dialog (when needed) opens over Mission Control */}
      <Button
        variant="quiet"
        aria-label="Start stack"
        title={limit ?? "Start stack"}
        disabled={limit !== undefined || quick}
        onClick={() => void quickStart(projectId)}
      >
        <Icon name="play" size={14} />
      </Button>
    </span>
  );
}
