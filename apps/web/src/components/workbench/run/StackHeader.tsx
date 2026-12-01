import { checkoutLabel, type RunSummary } from "@tide/client";
import { useUi } from "../../../state/ui.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pill, type PillTone } from "../../ui/Pill.tsx";
import { Popover } from "../../ui/Popover.tsx";
import styles from "./Run.module.css";

/** failed → error, starting → running, everything up → ok; nothing running is neutral. */
export function summaryTone(summary: RunSummary): PillTone {
  switch (summary.worst) {
    case "failed":
      return "error";
    case "starting":
      return "running";
    case undefined:
    case "exited":
      return "muted";
    default:
      return summary.up === summary.total ? "ok" : "muted";
  }
}

export const ROOT_PILL_TITLE = "the project's own repo runs from this thread's worktree";

/** What the root repo runs from: the worktree's branch (its folder name without one), or "main checkout". */
export function rootLabel(root: { path: string; branch?: string | undefined } | undefined): string {
  return checkoutLabel(root, "main checkout");
}

/** Branch pill of the plan dialog: which checkout of the project's own repo the stack runs from. */
export function RootPill({ label }: { label: string }) {
  return (
    <Pill size="sm" title={ROOT_PILL_TITLE} className={styles.rootPill}>
      <Icon name="branch" size={12} />
      <span className={styles.rootLabel}>{label}</span>
    </Pill>
  );
}

/** "Run · 3/5 up" with Start stack / Stop all / Refresh and a `more` menu. */
export function StackHeader({
  summary,
  selectedCount,
  starting,
  canStart = true,
  collapsed,
  onToggleCollapsed,
  onStart,
  onReview,
  onStopAll,
  onRefresh,
  onRescan,
  limit,
  otherCount = 0,
  stopping = false,
}: {
  summary: RunSummary;
  /** shown as the total before anything runs */
  selectedCount: number;
  starting: boolean;
  /** false when the server has no `run.*`: Start stack is hidden */
  canStart?: boolean;
  /** strip mode only: the header folds the rows away */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** one click: starts at once when the plan is clean, else opens it */
  onStart: () => void;
  /** always opens the plan dialog */
  onReview?: () => void;
  onStopAll: () => void;
  onRefresh: () => void;
  onRescan: () => void;
  /** R19: why this device may not start, stop or rescan the stack (limited access) */
  limit?: string | undefined;
  /** servers of the project Run did not start that Stop all stops too */
  otherCount?: number;
  /** a Stop all is in flight */
  stopping?: boolean;
}) {
  const total = summary.total > 0 ? summary.total : selectedCount;
  const title =
    onToggleCollapsed === undefined ? (
      <h3 className={styles.title}>Run</h3>
    ) : (
      <button type="button" className={styles.toggle} aria-expanded={!collapsed} onClick={onToggleCollapsed}>
        <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={12} />
        <span className={styles.title}>Run</span>
      </button>
    );
  return (
    <div className={styles.header}>
      <span className={styles.headerTitle}>
        {title}
        <Pill size="sm" tone={summaryTone(summary)} title="Services up in this stack">
          {summary.up}/{total} up
        </Pill>
      </span>
      <span className={styles.headerActions}>
        {canStart ? (
          <Button
            variant="primary"
            disabled={starting || selectedCount === 0 || limit !== undefined}
            title={limit ?? (selectedCount === 0 ? "Tick at least one service" : `Starts the ${selectedCount} ticked service${selectedCount === 1 ? "" : "s"}`)}
            onClick={onStart}
          >
            <Icon name="play" size={14} />
            Start stack
          </Button>
        ) : null}
        {summary.launched || otherCount > 0 ? (
          <Button
            variant="quiet"
            disabled={limit !== undefined || stopping}
            title={limit ?? (otherCount === 0 ? "Stops every service of the stack" : `Stops the stack and ${otherCount} other server${otherCount === 1 ? "" : "s"} of this project`)}
            onClick={onStopAll}
          >
            <Icon name="stop" size={14} />
            {stopping ? "Stopping…" : "Stop all"}
          </Button>
        ) : null}
        <Button variant="quiet" aria-label="Refresh run profiles" title="Refresh" onClick={onRefresh}>
          <Icon name="refresh" size={14} />
        </Button>
        <Popover label={<Icon name="more" label="More run actions" />} title="More run actions" variant="quiet" align="end">
          {(close) => (
            <div className={styles.menu}>
              {canStart && onReview !== undefined ? (
                <Button
                  variant="quiet"
                  disabled={selectedCount === 0 || limit !== undefined}
                  title={limit}
                  onClick={() => {
                    close();
                    onReview();
                  }}
                >
                  Review plan…
                </Button>
              ) : null}
              <Button
                variant="quiet"
                disabled={limit !== undefined}
                title={limit}
                onClick={() => {
                  close();
                  onRescan();
                }}
              >
                Rescan profiles
              </Button>
              <Button
                variant="quiet"
                onClick={() => {
                  close();
                  useUi.getState().openSettings("projects");
                }}
              >
                Open run settings
              </Button>
            </div>
          )}
        </Popover>
      </span>
    </div>
  );
}
