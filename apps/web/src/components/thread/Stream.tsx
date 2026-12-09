import { memo, useMemo, useRef } from "react";
import { groupActivities, selectThreadTurnsStable, selectTimelineStable, windowStartIndex } from "@tide/client";
import type { Activity, ActivityOf, ProposedPlan, ProviderKind, Turn } from "@tide/contracts";
import type { TimelineItem, TimelineNode } from "@tide/client";
import { useModel } from "../../state/model.ts";
import { orderByTurn, queuedTurnIds } from "../../lib/streamOrder.ts";
import { ActivityGroup } from "./ActivityGroup.tsx";
import { ActivityRow } from "./ActivityRow.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ChildGroup } from "./ChildGroup.tsx";
import { SessionBoundary } from "./SessionBoundary.tsx";
import { CompactionNotice } from "./CompactionNotice.tsx";
import { COMPACTING_LABEL, compactionOf, isCompactPrompt, type Compaction } from "../../lib/compaction.ts";
import { EmptyThread } from "./EmptyThread.tsx";
import { HarnessEvents, collapsePassThrough, isPassThrough } from "./HarnessEvents.tsx";
import { PlanCard } from "./PlanCard.tsx";
import { RunInterrupted } from "./RunInterrupted.tsx";
import { StreamMessage } from "./StreamMessage.tsx";
import { UserInputCard } from "./UserInputCard.tsx";
import { CiteButton } from "./CiteButton.tsx";
import { activitiesByTurn, lastPendingApprovalId, listStabilizer, metaMessageIds, splitChildren } from "./streamModel.ts";
import { Icon } from "../ui/Icon.tsx";
import { useStreamScroll } from "./useStreamScroll.ts";
import { StreamMinimap, useAwayFromEnd } from "./StreamMinimap.tsx";
import { StashPill } from "./StashPill.tsx";
import { threadActivities, useThreadWindow } from "../../state/threadActivities.ts";
import { EarlierTurns } from "./EarlierTurns.tsx";
import { useKeepRowInPlace, windowItems } from "./streamWindow.ts";
import styles from "./Stream.module.css";

type Note = Extract<Activity, { kind: "info" | "error" }>;

/** One stream row with its props, built once per change of this thread's timeline or turns. */
type Row =
  | { kind: "group"; key: string; activities: ActivityOf<"tool">[] }
  | { kind: "message"; key: string; showMeta: boolean; wasQueued: boolean; turnNumber: number | undefined; conclusion: Activity[] | undefined }
  | { kind: "plan"; key: string; plan: ProposedPlan }
  | { kind: "approval"; key: string; activity: ActivityOf<"approval">; active: boolean }
  | { kind: "input"; key: string; activity: ActivityOf<"user-input"> }
  | { kind: "child"; key: string; child: ActivityOf<"child">; activities: Activity[] }
  | { kind: "harness"; key: string; activities: Note[] }
  | { kind: "boundary"; key: string; turnId: string }
  | { kind: "compaction"; key: string; turnId: string; title: string; compaction: Compaction }
  | { kind: "activity"; key: string; activity: Activity }
  | { kind: "interrupted"; key: string; turnId: string };

/**
 * The thread's timeline shaped into rows. List props (a group's calls, a sub-agent's
 * rows, a turn's activities) keep their identity while their items do, so memoized rows
 * skip re-rendering when the rebuild was caused by another row.
 */
function buildRows(items: readonly TimelineItem[], turns: readonly Turn[], prev: ReadonlyMap<string, Activity[]>) {
  const { stable, lists } = listStabilizer<Activity>(prev);
  const entries = orderByTurn(items, turns);
  const queued = queuedTurnIds(turns);
  const split = splitChildren(entries);
  const { entries: top, groups } = collapsePassThrough(split.top);
  const liveApprovalId = lastPendingApprovalId(entries);
  const metaIds = metaMessageIds(top, turns);
  const turnActivities = activitiesByTurn(entries);
  const turnNumber = new Map(turns.map((t, i) => [t.id, i + 1] as const));
  // a harness that reports start and end as two rows (Pi): the "done" row stands for both
  const compacted = new Set<string>();
  const reported = new Set<string>();
  // a harness that answered `/compact` with text did not compact (agy on an empty session replies instead)
  const replied = new Set<string>();
  for (const entry of top) {
    if (entry.kind === "message" && entry.message.role === "assistant" && entry.message.text.trim() !== "") replied.add(entry.message.turnId);
    if (entry.kind !== "activity") continue;
    const phase = compactionOf(entry.activity)?.phase;
    if (phase !== undefined) reported.add(entry.activity.turnId);
    if (phase === "done") compacted.add(entry.activity.turnId);
  }
  const turnStatus = new Map(turns.map((t) => [t.id, t.status] as const));
  const rows: Row[] = [];
  // where each turn's rows end, so a stopped turn closes with its divider
  const lastRow = new Map<string, number>();
  for (const node of groupActivities(top)) {
    const before = rows.length;
    if (node.kind === "group") {
      rows.push({ kind: "group", key: node.id, activities: stable(node.id, node.activities) as ActivityOf<"tool">[] });
    } else if (node.kind === "message") {
      const { id, turnId } = node.message;
      const showMeta = metaIds.has(id);
      rows.push({
        kind: "message",
        key: id,
        showMeta,
        wasQueued: queued.has(turnId),
        turnNumber: turnNumber.get(turnId),
        conclusion: showMeta ? stable(`turn:${turnId}`, turnActivities.get(turnId) ?? []) : undefined,
      });
      const quiet = node.message.role === "user" && isCompactPrompt(node.message.text) && !reported.has(turnId) && !replied.has(turnId) ? quietCompaction(turnStatus.get(turnId)) : undefined;
      if (quiet !== undefined) rows.push({ kind: "compaction", key: `compaction:${turnId}`, turnId, title: quiet.text, compaction: quiet });
    } else if (node.kind === "boundary") {
      rows.push({ kind: "boundary", key: `boundary:${node.turnId}`, turnId: node.turnId });
    } else if (node.kind === "plan") {
      rows.push({ kind: "plan", key: node.plan.id, plan: node.plan });
    } else {
      const activity = node.activity;
      const events = isPassThrough(activity) ? groups.get(activity.id) : undefined;
      const compaction = compactionOf(activity);
      if (compaction !== undefined) {
        if (compaction.phase === "done" || !compacted.has(activity.turnId)) {
          rows.push({ kind: "compaction", key: activity.id, turnId: activity.turnId, title: activity.kind === "info" ? activity.text : compaction.text, compaction });
        }
      } else if (activity.kind === "approval") rows.push({ kind: "approval", key: activity.id, activity, active: activity.id === liveApprovalId });
      else if (activity.kind === "user-input") rows.push({ kind: "input", key: activity.id, activity });
      else if (activity.kind === "child") {
        rows.push({ kind: "child", key: activity.id, child: activity, activities: stable(`child:${activity.childKey}`, split.nested.get(activity.childKey) ?? []) });
      } else if (events) rows.push({ kind: "harness", key: activity.id, activities: stable(`harness:${activity.id}`, events) as Note[] });
      else rows.push({ kind: "activity", key: activity.id, activity });
    }
    const turnId = rows.length > before ? rowTurnId(node) : undefined;
    if (turnId !== undefined) lastRow.set(turnId, rows.length - 1);
  }
  return { rows: closeInterrupted(rows, lastRow, turnStatus), lists };
}

/** The turn a timeline node belongs to (the first call of a tool group). */
function rowTurnId(node: TimelineNode): string | undefined {
  switch (node.kind) {
    case "group":
      return node.activities[0]?.turnId;
    case "message":
      return node.message.turnId;
    case "boundary":
      return undefined;
    case "plan":
      return node.plan.turnId;
    case "activity":
      return node.activity.turnId;
  }
}

/** A `Run interrupted` divider after the last row of every interrupted turn. */
function closeInterrupted(rows: Row[], lastRow: ReadonlyMap<string, number>, status: ReadonlyMap<string, Turn["status"]>): Row[] {
  const at = new Map<number, string[]>();
  for (const [turnId, index] of lastRow) {
    if (status.get(turnId) !== "interrupted") continue;
    at.set(index, [...(at.get(index) ?? []), turnId]);
  }
  if (at.size === 0) return rows;
  const out: Row[] = [];
  rows.forEach((row, i) => {
    out.push(row);
    for (const turnId of at.get(i) ?? []) out.push({ kind: "interrupted", key: `interrupted:${turnId}`, turnId });
  });
  return out;
}

/**
 * A `/compact` turn on a harness that reports no compaction rows (Antigravity, OpenCode):
 * the notice still shimmers while the turn runs and says it is done once it completed. A turn
 * the harness answered with text is not a compaction: its reply says what happened instead.
 */
function quietCompaction(status: Turn["status"] | undefined): Compaction | undefined {
  if (status === "requested" || status === "running") return { phase: "running", text: COMPACTING_LABEL };
  if (status === "completed") return { phase: "done", text: "Context compacted" };
  return undefined;
}

function renderRow(row: Row, provider: ProviderKind, hotkeys: boolean) {
  switch (row.kind) {
    case "group":
      return <ActivityGroup key={row.key} activities={row.activities} />;
    case "message":
      return (
        <StreamMessage
          key={row.key}
          messageId={row.key}
          provider={provider}
          showMeta={row.showMeta}
          wasQueued={row.wasQueued}
          turnNumber={row.turnNumber}
          conclusion={row.conclusion}
        />
      );
    case "plan":
      return <PlanCard key={row.key} plan={row.plan} provider={provider} />;
    case "approval":
      return <ApprovalCard key={row.key} activity={row.activity} active={hotkeys && row.active} />;
    case "input":
      return <UserInputCard key={row.key} activity={row.activity} />;
    case "child":
      return <ChildGroup key={row.key} child={row.child} activities={row.activities} />;
    case "harness":
      return <HarnessEvents key={row.key} activities={row.activities} />;
    case "boundary":
      return <SessionBoundary key={row.key} turnId={row.turnId} />;
    case "compaction":
      return <CompactionNotice key={row.key} turnId={row.turnId} title={row.title} compaction={row.compaction} />;
    case "activity":
      return <ActivityRow key={row.key} activity={row.activity} />;
    case "interrupted":
      return <RunInterrupted key={row.key} turnId={row.turnId} />;
  }
}

/**
 * The thread's stream. Subscribes to this thread's timeline and turns only (stable
 * selectors), so another thread's delta renders nothing here; rows read their own slice.
 * Keyed by thread so each visit starts with fresh scroll state and restores its position.
 * `hotkeys={false}` (a side chat's pane, R16): its approvals take no `y` / `n`, which stay
 * with the thread column's own prompt.
 */
export const Stream = memo(function Stream({ threadId, provider, hotkeys = true }: { threadId: string; provider: ProviderKind; hotkeys?: boolean }) {
  return <ThreadStream key={threadId} threadId={threadId} provider={provider} hotkeys={hotkeys} />;
});

function ThreadStream({ threadId, provider, hotkeys }: { threadId: string; provider: ProviderKind; hotkeys: boolean }) {
  const items = useModel((s) => selectTimelineStable(s.model, threadId));
  const turns = useModel((s) => selectThreadTurnsStable(s.model, threadId));
  const thread = useModel((s) => s.model.threads[threadId]);
  // R24: only the loaded window of turns renders; "Show earlier" grows it
  const win = useThreadWindow(threadId);
  const start = windowStartIndex(win, turns);
  const shown = useMemo(() => windowItems(items, turns, start), [items, turns, start]);
  const lists = useRef<ReadonlyMap<string, Activity[]>>(new Map());
  const rows = useMemo(() => {
    const built = buildRows(shown, turns, lists.current);
    lists.current = built.lists;
    return built.rows;
  }, [shown, turns]);

  const scroller = useRef<HTMLOListElement>(null);
  const hasRows = items.length > 0;
  const { showNew, jumpToEnd } = useStreamScroll(scroller, { threadId, rowsSignature: rows, hasRows });
  const holdRow = useKeepRowInPlace(scroller, rows, win.loadingEarlier);
  const away = useAwayFromEnd(scroller, rows);

  if (!hasRows) {
    return thread ? <EmptyThread thread={thread} /> : <div className={styles.empty}>No messages yet.</div>;
  }

  return (
    <div className={styles.wrap}>
      <ol className={styles.stream} ref={scroller}>
        <EarlierTurns
          hidden={start}
          window={win}
          onShow={(below) => {
            holdRow(below);
            void threadActivities().loadEarlier(threadId);
          }}
          onRetry={(below) => {
            // a failed first window grows below the reader (they follow the end): nothing to hold
            if (win.errorOn === "earlier") holdRow(below);
            threadActivities().retry(threadId);
          }}
        />
        {rows.map((row) => renderRow(row, provider, hotkeys))}
      </ol>
      {/* after the list: its layout effect reads the list through the ref */}
      <StreamMinimap scroller={scroller} threadId={threadId} signature={rows} />
      <CiteButton root={scroller} />
      {showNew || away ? (
        <button type="button" className={`${styles.pill} ${styles.endPill}`} data-new={showNew ? "" : undefined} onClick={jumpToEnd}>
          <Icon name="chevronDown" size={12} />
          {showNew ? "New text" : "Scroll to end"}
        </button>
      ) : null}
      {hotkeys ? <StashPill threadId={threadId} /> : null}
    </div>
  );
}
