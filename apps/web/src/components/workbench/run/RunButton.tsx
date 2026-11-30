import { runSummary } from "@tide/client";
import { useModel } from "../../../state/model.ts";
import { openRunPanel, quickStart, setRunPanelOpen, useRun, useRunSession } from "../../../state/run.ts";
import { useProjectDeviceLimit } from "../../../state/deviceAccess.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pill } from "../../ui/Pill.tsx";
import { Popover } from "../../ui/Popover.tsx";
import { RunPanel } from "./RunPanel.tsx";
import styles from "./Run.module.css";

/**
 * "▶ Run" in the workbench header, and in the thread header while the workbench is off screen
 * (Chat focus, phone). Nothing launched: one click starts the stack (the plan dialog
 * only when something needs a look). Up or starting: "● 2/3", a click opens the Run panel. The
 * caret always opens it. Open state lives in `useRun.panelOpen[threadId]` so the status bar chip
 * and shortcuts can open it too.
 */
export function RunButton({ threadId }: { threadId: string }) {
  const projectId = useModel((s) => s.model.threads[threadId]?.projectId);
  if (projectId === undefined) return null;
  return <RunButtonFor projectId={projectId} threadId={threadId} />;
}

function RunButtonFor({ projectId, threadId }: { projectId: string; threadId: string }) {
  const session = useRunSession(projectId);
  const summary = runSummary(session);
  const quick = useRun((s) => s.quick[projectId] === true);
  const open = useRun((s) => s.panelOpen[threadId] === true);
  const limit = useProjectDeviceLimit(projectId);
  const starting = summary.worst === "starting";
  const launched = summary.up > 0 || starting;
  const count = `${summary.up}/${summary.total}`;

  const onMain = (): void => {
    if (launched) {
      openRunPanel(threadId);
      return;
    }
    void quickStart(projectId, threadId).then((result) => {
      // nothing to start yet (no profile, nothing selected): the panel sets it up
      if (result === "empty") openRunPanel(threadId);
    });
  };

  const label = (() => {
    if (starting) {
      return (
        <Pill size="sm" tone="running">
          {count}
        </Pill>
      );
    }
    if (launched) {
      return (
        <>
          <span className={styles.dot} data-state={summary.worst ?? "idle"} aria-hidden="true" />
          {count}
        </>
      );
    }
    return (
      <>
        <Icon name="play" size={14} />
        Run
      </>
    );
  })();

  return (
    <span className={styles.split}>
      <Button
        variant="quiet"
        className={styles.runMain}
        aria-label={launched ? `Run stack: ${summary.up} of ${summary.total} up` : "Run stack"}
        aria-busy={quick || undefined}
        title={limit ?? (launched ? "Open the run stack" : "Start the project's dev services")}
        disabled={!launched && (quick || limit !== undefined)}
        onClick={onMain}
      >
        {label}
      </Button>
      <Popover
        label={<Icon name="chevronDown" size={12} />}
        ariaLabel="Run stack panel"
        title="Run stack"
        variant="quiet"
        align="end"
        triggerClassName={styles.runCaret}
        panelClassName={styles.runPanel}
        open={open}
        onOpenChange={(next) => setRunPanelOpen(threadId, next)}
      >
        {() => <RunPanel projectId={projectId} threadId={threadId} />}
      </Popover>
    </span>
  );
}
