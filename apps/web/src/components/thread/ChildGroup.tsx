import { memo, useEffect, useMemo, useRef, useState } from "react";
import { groupActivities } from "@tide/client";
import type { Activity, ActivityOf } from "@tide/contracts";
import { useUi } from "../../state/ui.ts";
import { useModel } from "../../state/model.ts";
import { useRevealNonce } from "../../state/childReveal.ts";
import { clockTime, plainPreview } from "../../lib/chatFormat.ts";
import { ActivityGroup } from "./ActivityGroup.tsx";
import { ActivityRow } from "./ActivityRow.tsx";
import { Chevron } from "./Chevron.tsx";
import { LiveLabel } from "./LiveLabel.tsx";
import { Markdown } from "./Markdown.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pill } from "../ui/Pill.tsx";
import { ProviderLogo } from "../ui/ProviderLogo.tsx";
import { useTurnSettled } from "./activities/turnSettled.ts";
import styles from "./ActivityRow.module.css";
import own from "./ChildGroup.module.css";

/** A sub-agent named after a long command: the shimmer label cannot ellipsize (its sweep copy must match the drawn text), so cap it. */
const LABEL_MAX = 72;
function capLabel(name: string): string {
  return name.length > LABEL_MAX ? `${name.slice(0, LABEL_MAX - 1)}…` : name;
}

/** past this a report opens clipped to 320px with a "Show all" */
const LONG_REPORT = 1200;

/**
 * What the row can honestly say. `open`: the turn settled while the harness never
 * reported the sub-agent finished — it may still be running in the background, or its
 * closing event was lost. Neither a spinner nor a check.
 */
type ChildState = "running" | "done" | "error" | "open";

function childState(status: ActivityOf<"child">["status"], turnSettled: boolean): ChildState {
  return status === "running" && turnSettled ? "open" : status;
}

const OPEN_NOTE = "running in the background — the thread continues when it reports";
const STATE_WORD: Record<ChildState, string> = { running: "Running", done: "Finished", error: "Failed", open: "No result yet" };

function StateMark({ state }: { state: ChildState }) {
  if (state === "running") return <LiveLabel text="…" />;
  if (state === "done") return <Icon name="check" size={12} label="done" />;
  if (state === "error") return <Icon name="close" size={12} label="failed" />;
  return <Icon name="clock" size={12} label={OPEN_NOTE} />;
}

/** The sub-agent's final report as markdown, clipped until asked for in full. */
function ChildReport({ report }: { report: string }) {
  const long = report.length > LONG_REPORT || report.split("\n").length > 16;
  const [all, setAll] = useState(false);
  return (
    <div className={own.reportWrap}>
      <div className={`${own.report} ${long && !all ? own.clipped : ""}`} data-testid="child-report">
        <Markdown text={report} />
      </div>
      {long ? (
        <Button variant="link" className={own.showAll} onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A harness sub-agent or a delegate thread, as a card: the harness mark with a live status
 * dot, the name over a one-line plain preview, and `Finished 16:39 ›` at the right. Opens to
 * its report and its own rows; a delegate also jumps into its thread.
 */
export const ChildGroup = memo(function ChildGroup({ child, activities }: { child: ActivityOf<"child">; activities: Activity[] }) {
  const state = childState(child.status, useTurnSettled(child.turnId));
  const [open, setOpen] = useState(state === "running");
  const selectThread = useUi((s) => s.selectThread);
  // a delegate runs on its own thread's harness; a native sub-agent on its parent's
  const provider = useModel((s) => (child.childThreadId === undefined ? undefined : s.model.threads[child.childThreadId]?.provider) ?? s.model.threads[child.threadId]?.provider);
  const nodes = useMemo(() => groupActivities(activities.map((activity) => ({ kind: "activity" as const, activity }))), [activities]);
  const tone = state === "error" ? styles.error : state === "running" ? styles.running : state === "done" ? styles.ok : "";
  const report = child.report?.trim() ? child.report : undefined;
  const summary = child.summary ?? (state === "open" ? OPEN_NOTE : undefined);
  const preview = summary === undefined ? undefined : plainPreview(summary);
  const label = child.work === "shell" ? "shell" : "subagent";
  const expandable = report !== undefined || nodes.length > 0;
  // "show in the transcript" from the background strip or a "reported" notice: open, scroll, focus
  const reveal = useRevealNonce(child.threadId, child.childKey);
  const itemRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (reveal === 0) return;
    setOpen(true);
    const el = itemRef.current;
    el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [reveal]);

  return (
    <li className={`${styles.item} ${own.card}`} ref={itemRef} data-child-key={child.childKey} data-state={state}>
      <div className={own.head}>
        <button
          type="button"
          className={own.main}
          aria-expanded={expandable ? open : undefined}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={own.avatar}>
            {child.work === "shell" ? (
              <Icon name="terminal" size={14} />
            ) : provider === undefined ? (
              <Icon name="experts" size={14} />
            ) : (
              <ProviderLogo provider={provider} size={16} />
            )}
            <span className={own.dot} data-state={state} />
          </span>
          <span className={own.stack}>
            <span className={own.titleLine}>
              {state === "running" ? (
                <LiveLabel className={own.title} text={`${label}: ${capLabel(child.name)}`} />
              ) : (
                <span className={own.title}>{label}: {child.name}</span>
              )}
              {child.description ? (
                <Pill size="sm" className={own.type}>
                  {child.description}
                </Pill>
              ) : null}
            </span>
            {preview === undefined || preview === "" ? null : (
              <span className={own.summary} title={summary}>
                {preview}
              </span>
            )}
          </span>
          <span className={own.status}>
            <span className={`${own.mark} ${tone}`}>
              <StateMark state={state} />
            </span>
            <span className={own.word}>{STATE_WORD[state]}</span>
            <span className={own.time}>{clockTime(child.updatedAt)}</span>
            {expandable ? <Chevron open={open} /> : null}
          </span>
        </button>
        {child.childThreadId === undefined ? null : (
          <Button
            variant="quiet"
            className={own.openThread}
            aria-label="open as thread"
            title="Open the delegate's thread"
            onClick={() => selectThread(child.childThreadId ?? null)}
          >
            <Icon name="external" size={12} />
          </Button>
        )}
      </div>
      {open && expandable ? (
        <div className={own.body}>
          {report === undefined ? null : <ChildReport report={report} />}
          {nodes.length > 0 ? (
            <ul className={`${styles.childRows} ${styles.nested}`}>
              {nodes.map((node) =>
                node.kind === "group" ? (
                  <ActivityGroup key={node.id} activities={node.activities} />
                ) : node.kind === "activity" ? (
                  <ActivityRow key={node.activity.id} activity={node.activity} ownerRunning={child.status === "running"} />
                ) : null,
              )}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});
