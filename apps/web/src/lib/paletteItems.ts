import { selectExpertsSessions, selectProjects, selectThreadsByProject, threadSendBlock } from "@tide/client";
import type { ProposedPlan, ReadModel, Thread } from "@tide/contracts";
import { compose } from "./cite.ts";
import { fuzzyRank } from "./fuzzy.ts";
import { runOrToast } from "./dispatchOrToast.ts";
import { providerIdOf } from "./vocab.ts";
import { useServerSettings } from "../state/serverSettings.ts";
import { SHORTCUTS, scopeApplies, shortcutKeys, stackLaunched, startRunStack } from "./shortcuts.ts";
import { openThreadTerminal } from "./openInTerminal.ts";
import { threadDeviceLimitOf } from "../state/deviceAccess.ts";
import { copyThreadMarkdown, exportThreadMarkdown } from "./threadExport.ts";
import { armFreshSession } from "../state/freshSession.ts";
import { useUi } from "../state/ui.ts";
import { openRunPanel, stopStack } from "../state/run.ts";
import { showHowTideWorks } from "../components/shell/HowTideWorks.tsx";
import {
  createThread,
  detachWorktree,
  implementPlanHere,
  implementPlanInNewThread,
  interruptTurn,
  requestArchive,
  requestDelete,
  settleThread,
  unsettleThread,
} from "./threadActions.ts";
import { canUndoSettle, undoLastSettle } from "./inboxActions.ts";
import { environmentName, setPrimaryEnvironment, useEnvironments } from "../state/environments.ts";
import { openAddMachine } from "../components/fleet/fleetUi.ts";

export type PaletteGroup = "Actions" | "Go to" | "Thread" | "In messages";

export interface PaletteItem {
  id: string;
  label: string;
  group: PaletteGroup;
  /** secondary line: project · provider · status, or a path */
  detail?: string;
  /** right-aligned keyboard hint */
  kbd?: string;
  run: () => void;
}

const GLYPH: Record<Thread["status"], string> = { idle: "○", running: "●", interrupted: "⏸", error: "✕" };

/** `◐` wins whenever the thread is waiting on the user, as in the rail. */
export function threadGlyph(thread: Thread): string {
  if (thread.interrupting === true) return "◑";
  return thread.attention ? "◐" : GLYPH[thread.status];
}

/** The newest still-proposed plan of a thread, if it has one. */
function latestPlan(model: ReadModel, threadId: string): ProposedPlan | undefined {
  let found: ProposedPlan | undefined;
  for (const plan of Object.values(model.plans)) {
    if (plan.threadId !== threadId || plan.status !== "proposed") continue;
    if (!found || plan.createdAt >= found.createdAt) found = plan;
  }
  return found;
}

const withDetail = (detail: string | undefined): { detail?: string } => (detail === undefined ? {} : { detail });

/** Contextual actions for the thread the palette was opened on. */
function threadItems(model: ReadModel, thread: Thread): PaletteItem[] {
  const ui = useUi.getState();
  const items: PaletteItem[] = [
    {
      id: "thread:delegate-to",
      label: "Delegate this to…",
      group: "Thread",
      detail: "Pick a harness; the agent hands that part to it with tide_delegate",
      run: () => compose("@delegate:", "append", thread.id),
    },
    {
      id: "thread:fresh-session",
      label: "New session for next message",
      group: "Thread",
      detail: "The harness forgets the conversation; the thread keeps its history",
      run: () => armFreshSession(thread.id),
    },
    {
      id: "thread:terminal",
      label: "Open in terminal",
      group: "Thread",
      ...withDetail(threadDeviceLimitOf(thread.id)),
      run: () => void openThreadTerminal(thread.id),
    },
    thread.settledAt === undefined
      ? { id: "thread:settle", label: "Settle thread", group: "Thread", detail: "Close it from the inbox; the worktree stays", run: () => settleThread(thread.id) }
      : { id: "thread:unsettle", label: "Unsettle thread", group: "Thread", detail: "Back to the inbox", run: () => unsettleThread(thread.id) },
    { id: "thread:archive", label: "Archive…", group: "Thread", run: () => requestArchive(thread) },
    {
      id: "thread:child",
      label: "New child thread",
      group: "Thread",
      run: () =>
        void createThread(thread.projectId, thread.provider, {
          parentThreadId: thread.id,
          ...(thread.providerId === undefined ? {} : { providerId: thread.providerId }),
        }),
    },
  ];
  const plan = latestPlan(model, thread.id);
  if (plan) {
    // in place it is a turn on this thread: offered only when the server would take one
    if (threadSendBlock(thread) === undefined) {
      items.push({
        id: "thread:implement-plan",
        label: "Implement latest plan",
        group: "Thread",
        run: () => runOrToast("Implementing the plan", () => implementPlanHere(plan.id)),
      });
    }
    items.push({
      id: "thread:implement-plan-new",
      label: "Implement latest plan in a new thread",
      group: "Thread",
      run: () =>
        runOrToast("Implementing the plan", () =>
          implementPlanInNewThread(plan.id, { provider: thread.provider, useWorktree: true }),
        ),
    });
  }
  if (thread.status === "running" && thread.interrupting !== true) {
    items.push({
      id: "thread:stop",
      label: "Stop turn",
      group: "Thread",
      kbd: "Esc",
      run: () => interruptTurn(thread.id),
    });
  }
  items.push(
    { id: "thread:export-md", label: "Export thread as Markdown", group: "Thread", detail: "Download a .md of the conversation", run: () => exportThreadMarkdown(thread.id) },
    { id: "thread:copy-md", label: "Copy thread as Markdown", group: "Thread", run: () => copyThreadMarkdown(thread.id) },
  );
  items.push({
    id: "thread:delete",
    label: "Delete thread…",
    group: "Thread",
    run: () => requestDelete(thread),
  });
  if (thread.worktreePath !== undefined) {
    items.push({
      id: "thread:detach",
      label: "Detach worktree…",
      group: "Thread",
      detail: thread.worktreePath,
      run: () => ui.setThreadDialog({ kind: "detach", threadId: thread.id }),
    });
  }
  return items;
}

/** R10 pages: the PR tab and the usage glass box (the only way in on a phone). */
function pageItems(): PaletteItem[] {
  const ui = useUi.getState();
  return [
    { id: "page:prs", label: "Pull requests", group: "Go to", detail: "Every open PR, ranked by readiness", run: () => ui.showPrs(null) },
    { id: "page:usage", label: "Usage", group: "Go to", detail: "Tokens, cost and limits by harness", run: () => ui.showUsage() },
  ];
}

/** Every "go to" target: projects, threads, experts sessions. */
function navigationItems(model: ReadModel): PaletteItem[] {
  const ui = useUi.getState();
  const items: PaletteItem[] = [];
  for (const project of selectProjects(model)) {
    items.push({
      id: `project:${project.id}`,
      label: project.title,
      group: "Go to",
      detail: project.rootPath,
      run: () => {
        ui.selectProject(project.id);
        ui.showMission();
      },
    });
    for (const thread of selectThreadsByProject(model, project.id)) {
      items.push({
        id: `thread:${thread.id}`,
        label: `${threadGlyph(thread)} ${thread.title}`,
        group: "Go to",
        detail: `${project.title} · ${providerIdOf(thread)} · ${thread.interrupting === true ? "interrupting" : (thread.attention ?? thread.status)}`,
        run: () => ui.selectThread(thread.id),
      });
    }
    for (const session of selectExpertsSessions(model, project.id)) {
      items.push({
        id: `experts:${session.id}`,
        label: `◆ ${session.topic}`,
        group: "Go to",
        detail: `${project.title} · experts · ${session.phase}`,
        run: () => ui.selectExpertsSession(session.id),
      });
    }
  }
  return items;
}

/** The palette never offers to open itself, and lists ⌘N as a project-scoped item. */
const SURFACED_ELSEWHERE = new Set(["palette", "new-thread", "run-stack"]);

/**
 * Runnable keyboard-map entries that apply right now; surface-owned ones (⌘↵, y/n)
 * have no action.
 */
function shortcutItems(): PaletteItem[] {
  return SHORTCUTS.filter(
    (s) => s.run !== undefined && !SURFACED_ELSEWHERE.has(s.id) && scopeApplies(s.when),
  ).map((s) => ({
    id: `shortcut:${s.id}`,
    label: s.label,
    group: "Actions" as const,
    detail: s.group,
    kbd: shortcutKeys(s, useServerSettings.getState().settings.keybindings ?? {}),
    run: () => {
      s.run?.();
    },
  }));
}

/** Run stack, Stop stack (only while something is up or starting) and Open run panel, for the selected thread. */
function runItems(thread: Thread): PaletteItem[] {
  const keys = SHORTCUTS.find((s) => s.id === "run-stack");
  const kbd = keys ? shortcutKeys(keys, useServerSettings.getState().settings.keybindings ?? {}) : "⌘⇧B";
  return [
    { id: "run:start", label: "Run stack", group: "Actions", kbd, run: () => startRunStack(thread.projectId, thread.id) },
    ...(stackLaunched(thread.projectId)
      ? [{ id: "run:stop", label: "Stop stack", group: "Actions" as const, run: () => void stopStack(thread.projectId) }]
      : []),
    { id: "run:panel", label: "Open run panel", group: "Actions", run: () => openRunPanel(thread.id) },
  ];
}

/** Project-scoped actions; the palette only offers them when a project is in scope. */
function projectItems(model: ReadModel, projectId: string): PaletteItem[] {
  return [
    {
      id: "project:new-thread",
      label: "New thread…",
      group: "Actions",
      kbd: shortcutKeys(SHORTCUTS.find((s) => s.id === "new-thread") ?? { id: "", keys: "⌘N", label: "", group: "Navigation" }),
      ...(model.projects[projectId] ? { detail: model.projects[projectId].title } : {}),
      run: () => useUi.getState().setNewThreadProject(projectId),
    },
    {
      id: "project:links",
      label: "Manage linked repositories…",
      group: "Actions",
      run: () => useUi.getState().setLinksProject(projectId),
    },
  ];
}

/** Settings › Environments, optionally with the "Add machine" sheet open. */
function showEnvironments(): void {
  const ui = useUi.getState();
  ui.setSettingsSection("environments");
  ui.showSettings();
}

/** R9: one "Switch primary environment" per other connected machine, and "Pair a machine…". */
function environmentItems(): PaletteItem[] {
  const { environments, statuses, primaryId } = useEnvironments.getState();
  const switches = environments
    .filter((env) => env.id !== primaryId && statuses[env.id]?.connection === "connected")
    .map((env) => ({
      id: `env:primary:${env.id}`,
      label: `Switch primary environment: ${environmentName(env.id)}`,
      group: "Actions" as const,
      detail: `Settings and new projects go to ${environmentName(env.id)}`,
      run: () => setPrimaryEnvironment(env.id),
    }));
  return [
    ...switches,
    {
      id: "env:pair",
      label: "Pair a machine…",
      group: "Actions" as const,
      detail: "Connect to Tide running on another computer",
      run: () => {
        showEnvironments();
        openAddMachine();
      },
    },
  ];
}

export interface PaletteInput {
  model: ReadModel;
  selectedThreadId: string | null;
  /** the rail's project selection; the selected thread's project wins over it */
  selectedProjectId?: string | null;
}

/** Every palette source, contextual thread actions first. */
export function buildPaletteItems({ model, selectedThreadId, selectedProjectId }: PaletteInput): PaletteItem[] {
  const thread = selectedThreadId ? model.threads[selectedThreadId] : undefined;
  const projectId = thread?.projectId ?? selectedProjectId ?? undefined;
  return [
    ...(thread ? threadItems(model, thread) : []),
    ...(projectId !== undefined && model.projects[projectId] ? projectItems(model, projectId) : []),
    ...(thread ? runItems(thread) : []),
    ...shortcutItems(),
    ...(canUndoSettle()
      ? [{ id: "action:undo-settle", label: "Undo settle", group: "Actions" as const, kbd: "⌘Z", run: () => void undoLastSettle() }]
      : []),
    {
      id: "action:how-tide-works",
      label: "How Tide works",
      group: "Actions" as const,
      detail: "Threads, steering, checkpoints, merging",
      run: () => {
        useUi.getState().showMission();
        showHowTideWorks();
      },
    },
    ...environmentItems(),
    ...pageItems(),
    ...navigationItems(model),
  ];
}

const searchKey = (item: PaletteItem): string => `${item.label} ${item.detail ?? ""}`;

const RECENCY_NUDGE_TOP = 20;
const isThreadTarget = (item: PaletteItem): boolean => item.group === "Go to" && item.id.startsWith("thread:");

/** Thread targets reordered newest-opened first, in the slots thread targets already occupy. */
function threadsByRecency(items: PaletteItem[], recency: Record<string, number>): PaletteItem[] {
  const opened = (item: PaletteItem): number => recency[item.id.slice("thread:".length)] ?? 0;
  const sorted = items.filter(isThreadTarget).sort((a, b) => opened(b) - opened(a));
  let next = 0;
  return items.map((item) => (isThreadTarget(item) ? sorted[next++]! : item));
}

/**
 * Ranks items for the query. With no query the recents lead in recency order, then
 * thread targets newest-opened first; with one, fuzzy score decides and a recent item
 * or recently opened thread gets a small nudge.
 */
export function rankPaletteItems(
  query: string,
  items: PaletteItem[],
  recents: string[] = [],
  recency: Record<string, number> = {},
): PaletteItem[] {
  const rank = new Map(recents.map((id, index) => [id, recents.length - index]));
  if (query.trim() === "") {
    const recent = recents.map((id) => items.find((i) => i.id === id)).filter((i): i is PaletteItem => !!i);
    const seen = new Set(recent.map((i) => i.id));
    return [...recent, ...threadsByRecency(items.filter((i) => !seen.has(i.id)), recency)];
  }
  const newest = Object.entries(recency)
    .sort((a, b) => b[1] - a[1])
    .slice(0, RECENCY_NUDGE_TOP)
    .map(([id]) => `thread:${id}`);
  const opened = new Map(newest.map((id, index) => [id, newest.length - index]));
  return fuzzyRank(query, items, searchKey, 60)
    .map((r) => ({ item: r.item, score: r.score + (rank.get(r.item.id) ?? 0) * 0.5 + (opened.get(r.item.id) ?? 0) * 0.25 }))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.item);
}
