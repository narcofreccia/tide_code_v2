import type {
  ApprovalDecision,
  AttachmentRef,
  InteractionMode,
  LinkAccess,
  MergeStrategy,
  ProviderKind,
  ReadModel,
  RuntimeMode,
  StoredImage,
  Thread,
} from "@tide/contracts";
import { descendantThreads } from "@tide/client";
import { hasBackgroundChildren, newId } from "@tide/contracts";
import { call, dispatch, useModel, type DispatchResult } from "../state/model.ts";
import { plural } from "./format.ts";
import { dispatchOrToast, errorText } from "./dispatchOrToast.ts";
import { showToast } from "../state/toast.ts";
import { copyWithToast } from "./clipboard.ts";
import { useUi } from "../state/ui.ts";
import { ensureStatus, invalidateThread } from "../state/vcs.ts";
import { useServerSettings } from "../state/serverSettings.ts";

export interface ThreadPatch {
  title?: string;
  provider?: ProviderKind;
  model?: string;
  mode?: RuntimeMode;
  interaction?: InteractionMode;
  pinned?: boolean;
  autoAllowRoutine?: boolean;
  autoSettle?: boolean;
  /** R8: switch account / ACP agent (sent with the instance's `provider`) */
  providerId?: string;
  /** R8: "" clears it back to the harness default */
  effort?: string;
  /** same-provider model swap override: `handoff` starts a fresh session with a handoff brief */
  handoffMode?: "keep" | "handoff";
}

export function updateThread(threadId: string, patch: ThreadPatch): void {
  dispatchOrToast("Updating the thread", { type: "thread.update", threadId, ...patch });
}

/** The thread's title as the read model knows it, for toasts. */
function titleOf(threadId: string): string {
  return useModel.getState().model.threads[threadId]?.title ?? "thread";
}

/** Brings an archived thread back into the rail; its worktree is not recreated. */
export function unarchiveThread(threadId: string): void {
  dispatchOrToast("Restoring the thread", { type: "thread.unarchive", threadId });
}

/**
 * Archives a thread. `keepWorktree` is only meaningful for worktree threads —
 * the dialog asks, threads without one archive straight away. The toast offers
 * Undo (`thread.unarchive`) for a few seconds.
 */
export function archiveThread(threadId: string, keepWorktree?: boolean): void {
  const title = titleOf(threadId);
  // archived from inside the thread: Undo also brings the user back to it
  const wasOpen = useUi.getState().selectedThreadId === threadId;
  const undo = (): void => {
    unarchiveThread(threadId);
    if (wasOpen) useUi.getState().selectThread(threadId);
  };
  dispatch({
    type: "thread.archive",
    threadId,
    ...(keepWorktree === undefined ? {} : { keepWorktree }),
  })
    .then(() => showToast(`Archived “${title}”`, { label: "Undo", onClick: undo }))
    .catch((error: unknown) => showToast(`Archiving the thread failed: ${errorText(error)}`));
  if (wasOpen) useUi.getState().selectThread(null);
}

/** True when the thread has no conversation at all: nothing to confirm or archive. */
export function isEmptyThread(threadId: string): boolean {
  return (useModel.getState().model.threadMessages[threadId]?.length ?? 0) === 0;
}

/** Descendants (forks, delegates; archived too) of a thread, from the live model. */
function descendantsOf(threadId: string): Thread[] {
  return descendantThreads(useModel.getState().model, threadId);
}

/** True when a child/delegate thread is idle, unpinned and safe to archive in a batch cleanup. */
export function isFinishedArchivable(model: ReadModel, thread: Thread): boolean {
  if (thread.archivedAt !== undefined) return false;
  if (thread.status === "running" || thread.attention !== undefined || thread.pinned === true) return false;
  if (hasBackgroundChildren(model, thread.id)) return false;
  return !descendantThreads(model, thread.id).some(
    (d) => d.archivedAt === undefined && (d.status === "running" || d.attention !== undefined || hasBackgroundChildren(model, d.id)),
  );
}

/** All finished, unpinned, non-running descendants of `parentId` that can be archived cleanly. */
export function archivableFinishedChildren(model: ReadModel, parentId: string): Thread[] {
  return descendantThreads(model, parentId).filter((t) => isFinishedArchivable(model, t));
}

/** True when an earlier live thread owns the same worktree path (`inheritWorktreeFrom`). */
function isInheritedWorktree(model: ReadModel, thread: Thread): boolean {
  if (thread.worktreePath === undefined) return false;
  return Object.values(model.threads).some(
    (other) =>
      other.id !== thread.id &&
      other.archivedAt === undefined &&
      other.worktreePath === thread.worktreePath &&
      other.createdAt < thread.createdAt,
  );
}

/**
 * Archives every finished descendant of `parentId` and removes their git worktrees.
 * Threads borrowing another thread's worktree go first so the owner's worktree is no longer
 * shared when its archive runs. Offers Undo for the whole batch.
 */
export function archiveFinishedChildren(parentId: string): void {
  const model = useModel.getState().model;
  const targets = archivableFinishedChildren(model, parentId);
  if (targets.length === 0) {
    showToast("No finished subthreads to archive");
    return;
  }
  const targetIds = new Set(targets.map((t) => t.id));
  const selected = useUi.getState().selectedThreadId;
  if (selected !== null && targetIds.has(selected)) useUi.getState().selectThread(parentId);
  const inheritors = targets.filter((t) => isInheritedWorktree(model, t));
  const owners = targets.filter((t) => !isInheritedWorktree(model, t));
  const run = async (): Promise<void> => {
    const archivedIds: string[] = [];
    for (const group of [inheritors, owners]) {
      if (group.length === 0) continue;
      const results = await Promise.allSettled(group.map((t) => dispatch({ type: "thread.archive", threadId: t.id })));
      results.forEach((r, i) => {
        if (r.status === "fulfilled") archivedIds.push(group[i]!.id);
      });
    }
    if (archivedIds.length === 0) {
      showToast("Archiving finished subthreads failed");
      return;
    }
    const undo = (): void => {
      void Promise.allSettled(archivedIds.map((id) => dispatch({ type: "thread.unarchive", threadId: id })));
    };
    showToast(`Archived ${plural(archivedIds.length, "finished subthread")}`, { label: "Undo", onClick: undo });
  };
  void run();
}

/**
 * Hard-deletes a thread, its branch and checkpoints. With `cascade` the whole subtree
 * goes too; the server refuses while the thread (or a descendant) runs or another
 * thread shares its worktree.
 */
export function deleteThread(threadId: string, opts: { cascade?: boolean } = {}): void {
  const title = titleOf(threadId);
  const children = opts.cascade ? descendantsOf(threadId).length : 0;
  if (useUi.getState().selectedThreadId === threadId) useUi.getState().selectThread(null);
  dispatch({ type: "thread.delete", threadId, ...(opts.cascade ? { cascade: true } : {}) })
    .then(() =>
      showToast(children > 0 ? `Deleted “${title}” and ${plural(children, "child thread")}` : `Deleted “${title}”`),
    )
    .catch((error: unknown) => showToast(`Deleting the thread failed: ${errorText(error)}`));
}

/** True when deleting needs a confirmation: a conversation or child threads. */
export function deleteNeedsConfirm(threadId: string): boolean {
  return !isEmptyThread(threadId) || descendantsOf(threadId).length > 0;
}

/** Opens the delete confirmation; an empty thread without children goes straight away. */
export function requestDelete(thread: { id: string }): void {
  if (!deleteNeedsConfirm(thread.id)) {
    deleteThread(thread.id);
    return;
  }
  useUi.getState().setThreadDialog({ kind: "delete", threadId: thread.id });
}

/** What Clear on the Archived group deletes: subtree roots (each deleted with cascade) and how many threads go or stay. */
export interface ArchivedClearPlan {
  roots: string[];
  count: number;
  /** archived threads kept: a child is still in the rail, or one of them runs */
  kept: number;
}

/**
 * An archived thread goes only when its whole subtree is archived and idle; the plan deletes
 * the topmost such threads with cascade, so lineage never dangles and children go first.
 */
export function planArchivedClear(model: ReadModel, threads: { id: string }[]): ArchivedClearPlan {
  const clearable = new Set<string>();
  for (const { id } of threads) {
    const t = model.threads[id];
    if (t === undefined || t.archivedAt === undefined || t.status === "running") continue;
    if (descendantThreads(model, id).every((d) => d.archivedAt !== undefined && d.status !== "running")) clearable.add(id);
  }
  // a fork or delegate of another clearable thread goes with its cascade, never on its own
  const covered = new Set<string>();
  for (const id of clearable) for (const d of descendantThreads(model, id)) covered.add(d.id);
  const roots = [...clearable].filter((id) => !covered.has(id));
  const count = roots.reduce((n, id) => n + 1 + descendantThreads(model, id).length, 0);
  return { roots, count, kept: Math.max(0, threads.length - clearable.size) };
}

/** Hard-deletes the archived threads of a plan (worktrees, tide/* branches, checkpoints). */
export function clearArchived(plan: ArchivedClearPlan): void {
  if (plan.roots.length === 0) {
    showToast("Nothing to clear: every archived thread has a child still in the rail");
    return;
  }
  const model = useModel.getState().model;
  const selected = useUi.getState().selectedThreadId;
  if (selected !== null && plan.roots.some((id) => id === selected || descendantThreads(model, id).some((d) => d.id === selected))) {
    useUi.getState().selectThread(null);
  }
  Promise.allSettled(plan.roots.map((id) => dispatch({ type: "thread.delete", threadId: id, cascade: true }))).then((results) => {
    const failed = results.filter((r) => r.status === "rejected");
    const first = failed[0];
    const reason = first?.status === "rejected" ? `: ${errorText(first.reason)}` : "";
    showToast(
      failed.length === 0
        ? `Deleted ${plural(plan.count, "archived thread")}`
        : `Cleared the archive; ${plural(failed.length, "thread")} could not be deleted${reason}`,
    );
  });
}

/** R7: false = the settlement reactor never settles this thread on its own. */
export function setAutoSettle(threadId: string, autoSettle: boolean): void {
  updateThread(threadId, { autoSettle });
}

export {
  regenerateTitles,
  settleThread,
  settleThreads,
  snoozeThreads,
  undoLastSettle,
  unsettleThread,
} from "./inboxActions.ts";

export function setThreadPinned(threadId: string, pinned: boolean): void {
  updateThread(threadId, { pinned });
}

/** `+ child`: opens the new-thread form with the parent filled in, instead of creating blind. */
export function createChild(thread: { id: string; projectId: string }): void {
  useUi.getState().openNewThread({ projectId: thread.projectId, parentThreadId: thread.id });
}

/** Copies a value and confirms it with a toast ("Copied branch"); a failed copy says so. */
export async function copyText(text: string, what: string): Promise<void> {
  await copyWithToast(text, `Copied ${what}`);
}

/** Opens the archive confirmation for worktree threads; archives the rest now. */
export function requestArchive(thread: { id: string; worktreePath?: string }): void {
  if (thread.worktreePath === undefined) {
    archiveThread(thread.id);
    return;
  }
  useUi.getState().setThreadDialog({ kind: "archive", threadId: thread.id });
}

/** Removes the thread's worktree directory now; the branch is kept unless asked. */
export function detachWorktree(threadId: string, deleteBranch: boolean): void {
  dispatch({
    type: "worktree.detach",
    threadId,
    ...(deleteBranch ? { deleteBranch: true } : {}),
  })
    .then(() => {
      invalidateThread(threadId);
      showToast(deleteBranch ? "Worktree removed, branch deleted" : "Worktree removed, branch kept");
    })
    .catch((error: unknown) => {
      showToast(`Detach failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}

/** Selects the thread a dispatch created, if it created one. */
export function selectCreatedThread(result: DispatchResult): void {
  const created = result.events.find((r) => r.event.type === "thread.created");
  if (created && created.event.type === "thread.created") {
    useUi.getState().selectThread(created.event.thread.id);
  }
}

export interface NewThreadOptions {
  parentThreadId?: string;
  title?: string;
  model?: string;
  /** R8: instance of the provider; omitted for the kind's default instance */
  providerId?: string;
  effort?: string;
  mode?: RuntimeMode;
  interaction?: InteractionMode;
  useWorktree?: boolean;
  /** per-thread link overrides; omit to inherit every project link at its default access */
  links?: { linkId: string; access: LinkAccess }[];
  /** R17: route to this machine explicitly (a project `project.ensure` just made there) */
  envId?: string;
  /** D1: the Compare Harnesses race this thread is a contender of */
  compareGroupId?: string;
}

/** Creates a thread (optionally as a child) and selects it. */
export async function createThread(
  projectId: string,
  provider: ProviderKind,
  options: NewThreadOptions = {},
): Promise<string | undefined> {
  const result = await dispatch({
    type: "thread.create",
    projectId,
    provider,
    title: options.title ?? "New thread",
    ...(options.parentThreadId === undefined ? {} : { parentThreadId: options.parentThreadId }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.interaction === undefined ? {} : { interaction: options.interaction }),
    ...(options.useWorktree === undefined ? {} : { useWorktree: options.useWorktree }),
    ...(options.links === undefined ? {} : { links: options.links }),
    ...(options.compareGroupId === undefined ? {} : { compareGroupId: options.compareGroupId }),
  }, options.envId === undefined ? undefined : { envId: options.envId });
  selectCreatedThread(result);
  const created = result.events.find((r) => r.event.type === "thread.created");
  return created?.event.type === "thread.created" ? created.event.thread.id : undefined;
}

/**
 * Sends a prompt. The server queues it when the thread is already running, so
 * this is also how a follow-up is stacked behind the live turn. `requestId` is
 * the idempotency key: the caller keeps the same one when it retries a send
 * that failed in flight, so a reconnect can never run the prompt twice.
 */
export async function sendTurn(
  threadId: string,
  text: string,
  images?: StoredImage[],
  requestId: string = newId(),
  attachments?: AttachmentRef[],
  options: { freshSession?: true } = {},
): Promise<void> {
  await dispatch({
    type: "turn.request",
    threadId,
    text,
    requestId,
    ...(options.freshSession === true ? { freshSession: true as const } : {}),
    ...(images === undefined || images.length === 0 ? {} : { images }),
    ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
  });
}

/** True when a turn with this idempotency key already reached the server. */
export function turnRequestLanded(threadId: string, requestId: string): boolean {
  return Object.values(useModel.getState().model.turns).some(
    (t) => t.threadId === threadId && t.requestId === requestId,
  );
}

/** Drops a turn that is still waiting in the queue; its message disappears. */
export function dequeueTurn(turnId: string): void {
  dispatchOrToast("Removing the queued turn", { type: "turn.dequeue", turnId });
}

export function interruptTurn(threadId: string): void {
  dispatchOrToast("Stopping the turn", { type: "turn.interrupt", threadId });
}

export function respondApproval(threadId: string, requestId: string, decision: ApprovalDecision): void {
  dispatchOrToast("Answering the approval", { type: "approval.respond", threadId, requestId, decision });
}

export function respondUserInput(
  threadId: string,
  requestId: string,
  answers: Record<string, unknown>,
): void {
  dispatchOrToast("Answering the question", { type: "user-input.respond", threadId, requestId, answers });
}

/**
 * R16: answers a secret card. The value goes straight to `secret.provide` and nowhere else —
 * no draft, no store, no toast text; the server records only `{ decided: "provided" }`.
 */
export async function provideSecret(threadId: string, requestId: string, value: string): Promise<boolean> {
  try {
    await call("secret.provide", { threadId, requestId, value });
    return true;
  } catch (error) {
    showToast(`Providing the secret failed: ${errorText(error)}`);
    return false;
  }
}

/** R16: closes a secret card without a value; the waiting tool call resolves `declined`. */
export function declineSecret(threadId: string, requestId: string): void {
  respondUserInput(threadId, requestId, { decided: "declined" });
}

export interface ImplementInNewThreadOptions {
  provider: ProviderKind;
  model?: string;
  mode?: RuntimeMode;
  useWorktree?: boolean;
}

/**
 * Runs the plan in the thread that planned it: the server leaves plan mode and queues
 * one implement turn in the same worktree, with the planning context. Never automatic.
 */
export async function implementPlanHere(planId: string): Promise<void> {
  await dispatch({ type: "plan.implement", planId, target: "here" });
}

/** Seeds a sibling thread (any harness, optionally its own worktree) with the plan and selects it. */
export async function implementPlanInNewThread(planId: string, options: ImplementInNewThreadOptions): Promise<void> {
  const result = await dispatch({
    type: "plan.implement",
    planId,
    target: "new",
    provider: options.provider,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.useWorktree === undefined ? {} : { useWorktree: options.useWorktree }),
  });
  selectCreatedThread(result);
}

export function dismissPlan(planId: string): void {
  dispatchOrToast("Dismissing the plan", { type: "plan.dismiss", planId });
}

/** Escape hatch: copy the harness's own resume command for this thread. */
export async function copyTerminalCommand(command: string): Promise<void> {
  await copyWithToast(command, `Copied: ${command}`);
}

/** Resolves the thread's harness resume command, or undefined when it has none. */
export async function fetchTerminalCommand(threadId: string): Promise<string | undefined> {
  const result = await call("thread.terminalCommand", { threadId });
  return result.command;
}

// ---- git (P2) ----

export interface PublishOptions {
  title?: string;
  body?: string;
  /** commit without pushing or opening a PR */
  commitOnly?: boolean;
  /** after opening the PR, let GitHub merge it with this strategy once checks pass */
  mergeWhenGreen?: MergeStrategy;
}

/** Commits the worktree, and unless `commitOnly` pushes and opens/updates the PR. */
export async function publishThread(threadId: string, options: PublishOptions = {}): Promise<void> {
  try {
    await dispatch({
      type: "thread.publish",
      threadId,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(options.commitOnly === undefined ? {} : { commitOnly: options.commitOnly }),
      ...(options.mergeWhenGreen === undefined || options.commitOnly === true
        ? {}
        : { mergeWhenGreen: options.mergeWhenGreen }),
    });
    invalidateThread(threadId);
    ensureStatus(threadId, true);
    showToast(
      options.commitOnly
        ? "Committed"
        : options.mergeWhenGreen
          ? "Committed, pushed, PR set to merge when green"
          : "Committed, pushed, PR updated",
    );
  } catch (error) {
    showToast(`Publish failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface MergeOptions {
  strategy?: MergeStrategy;
  /** remove the thread's branch (and worktree) once merged */
  deleteBranch?: boolean;
}

/**
 * Merges the thread's branch back into its base (or merges its PR). The outcome
 * arrives later on `thread.merge`; only a refusal to start is reported here.
 */
export async function mergeThread(threadId: string, options: MergeOptions = {}): Promise<void> {
  try {
    await dispatch({
      type: "thread.merge",
      threadId,
      ...(options.strategy === undefined ? {} : { strategy: options.strategy }),
      ...(options.deleteBranch === true ? { deleteBranch: true } : {}),
    });
  } catch (error) {
    showToast(`Merge failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The rail's merge-back applies: a branch of its own, not merged yet, not mid-turn. */
export function canMergeBack(thread: Pick<Thread, "branch" | "mergedAt" | "status">): boolean {
  return thread.branch !== undefined && thread.mergedAt === undefined && thread.status !== "running";
}

/**
 * R12 solo merge-back from the rail (`m`, hover action, menu): `thread.merge` with no
 * strategy, so the server applies `settings.git`. When `confirmMergeBack` is on, the
 * first call only raises the confirmation (`confirmed` is the dialog's answer).
 */
export async function mergeBackThread(threadId: string, opts: { confirmed?: boolean } = {}): Promise<void> {
  if (opts.confirmed !== true && useServerSettings.getState().settings.git.confirmMergeBack) {
    useUi.getState().setMergeConfirm(threadId);
    return;
  }
  const title = titleOf(threadId);
  try {
    await dispatch({ type: "thread.merge", threadId });
    showToast(`Merging “${title}” back…`);
  } catch (error) {
    showToast(`Merge failed: ${errorText(error)}`);
  }
}
