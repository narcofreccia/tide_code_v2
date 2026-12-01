import { useEffect } from "react";
import { create } from "zustand";
import { newId, type RunCheckout, type RunPlan, type RunRepo, type RunSession, type RunSessionChunk, type RunStack } from "@tide/contracts";
import { previewTarget, stackServices } from "@tide/client";
import { errorText } from "../lib/dispatchOrToast.ts";
import { call, dispatch, stream, useModel, type StreamControl } from "./model.ts";
import { onReconnect } from "./reconnect.ts";
import { ensureOwnerPtys, runOwnerId, setActivePty, setDrawerOpen } from "./terminals.ts";
import { showToast } from "./toast.ts";
import { projectDeviceLimitOf, refusedForLimit } from "./deviceAccess.ts";
import { openPreviewTab, threadTabs } from "./workbench.ts";
import { envOfThread } from "./environments.ts";
import { previewUrlFor } from "../lib/previewUrls.ts";

// R13: a project's run stack on the client — profiles (per repo, from the server), the live
// session (`run.subscribe`), the last plan, and a pending selection while a toggle debounces.

export interface ProfilesEntry {
  repos: RunRepo[];
  loading: boolean;
  loaded: boolean;
  error?: string;
  /** the server predates `run.*` (method-not-found): the panel shows a quiet note instead */
  unsupported?: boolean;
}

interface RunState {
  profiles: Record<string, ProfilesEntry>;
  sessions: Record<string, RunSession | undefined>;
  plans: Record<string, RunPlan | undefined>;
  /** projectId → selection shown while its `project.runStack.set` is debounced / in flight */
  pending: Record<string, string[] | undefined>;
  /** projectId → the plan the single "Start stack" dialog shows (`RunReviewHost`) */
  review: Record<string, RunReview | undefined>;
  /** projectId → a one-click start is planning / starting */
  quick: Record<string, boolean | undefined>;
  /** threadId → the workbench's Run popover is open (Run button, status bar chip, shortcut) */
  panelOpen: Record<string, boolean | undefined>;
  /** projectId → service keys whose stop is in flight (`STOP_ALL`: the whole stack); `run.stop` returns once they are down */
  stopping: Record<string, string[] | undefined>;
}

export const STOP_ALL = "*";

export interface RunReview {
  plan: RunPlan;
  selected: string[];
  pins: Record<string, number>;
  threadId?: string | undefined;
}

const EMPTY: RunState = { profiles: {}, sessions: {}, plans: {}, pending: {}, review: {}, quick: {}, panelOpen: {}, stopping: {} };

export const useRun = create<RunState>(() => ({ ...EMPTY }));

const NO_REPOS: RunRepo[] = [];

/** Pure: one `run.subscribe` chunk applied to the snapshot. */
export function applyRunChunk(session: RunSession | undefined, chunk: RunSessionChunk, projectId: string): RunSession | undefined {
  if (chunk.kind === "snapshot") return chunk.session;
  if (chunk.kind === "ended") return undefined;
  const base: RunSession = session ?? { projectId, startedAt: chunk.status.since, services: {} };
  return { ...base, services: { ...base.services, [chunk.key]: chunk.status } };
}

function patchProfiles(projectId: string, patch: Partial<ProfilesEntry>): void {
  useRun.setState((s) => {
    const prev = s.profiles[projectId] ?? { repos: [], loading: false, loaded: false };
    return { profiles: { ...s.profiles, [projectId]: { ...prev, ...patch } } };
  });
}

/** Told after every session change; `started`: the session `run.start` returned (`state/runCheckouts.ts` reloads previews from here). */
type SessionListener = (projectId: string, started: boolean) => void;
const sessionListeners = new Set<SessionListener>();
const resetListeners = new Set<() => void>();

export function onRunSession(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export function onRunReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => resetListeners.delete(listener);
}

function setSession(projectId: string, session: RunSession | undefined, started = false): void {
  useRun.setState((s) => ({ sessions: { ...s.sessions, [projectId]: session } }));
  if (session === undefined) previewArms.delete(projectId);
  else maybeOpenPreview(projectId);
  for (const listener of sessionListeners) listener(projectId, started);
}

// ---- profiles ----

/** An older tide-server answers `run.*` with `method-not-found` ("unknown method run.…"). */
export function isMethodNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "method-not-found") return true;
  return error instanceof Error && error.message.startsWith("unknown method ");
}

const loadsInFlight = new Map<string, Promise<void>>();

/** `run.profiles.get`, once per project unless `force`; resolves once the profiles are in. */
export function loadProfiles(projectId: string, force = false): Promise<void> {
  const entry = useRun.getState().profiles[projectId];
  const inFlight = loadsInFlight.get(projectId);
  if (!force && inFlight !== undefined) return inFlight;
  if (!force && entry && (entry.loaded || entry.loading)) return Promise.resolve();
  const load = fetchProfiles(projectId).finally(() => {
    if (loadsInFlight.get(projectId) === load) loadsInFlight.delete(projectId);
  });
  loadsInFlight.set(projectId, load);
  return load;
}

async function fetchProfiles(projectId: string): Promise<void> {
  patchProfiles(projectId, { loading: true });
  try {
    const { repos } = await call("run.profiles.get", { projectId });
    useRun.setState((s) => ({
      profiles: { ...s.profiles, [projectId]: { repos, loading: false, loaded: true } },
    }));
  } catch (error) {
    if (isMethodNotFound(error)) patchProfiles(projectId, { loading: false, loaded: true, unsupported: true });
    else patchProfiles(projectId, { loading: false, loaded: true, error: errorText(error) });
  }
}

/** Rescans one repo (manifests; the text model when `useModel`) and swaps it into the list. */
export async function rescanRepo(projectId: string, repoId: string, useModelScan = false): Promise<RunRepo | undefined> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return undefined;
  try {
    const repo = await call("run.profiles.scan", { projectId, repoId, ...(useModelScan ? { useModel: true } : {}) });
    useRun.setState((s) => {
      const prev = s.profiles[projectId] ?? { repos: [], loading: false, loaded: true };
      const known = prev.repos.some((r) => r.repoId === repoId);
      const repos = known ? prev.repos.map((r) => (r.repoId === repoId ? repo : r)) : [...prev.repos, repo];
      return { profiles: { ...s.profiles, [projectId]: { ...prev, repos } } };
    });
    return repo;
  } catch (error) {
    showToast(`Scan failed: ${errorText(error)}`);
    return undefined;
  }
}

export interface RunProfilesView {
  repos: RunRepo[];
  loading: boolean;
  loaded: boolean;
  error: string | undefined;
  unsupported: boolean;
  refresh: () => void;
  rescan: (repoId: string, useModel?: boolean) => Promise<RunRepo | undefined>;
}

export function useRunProfiles(projectId: string | undefined): RunProfilesView {
  const entry = useRun((s) => (projectId === undefined ? undefined : s.profiles[projectId]));
  useEffect(() => {
    if (projectId !== undefined) void loadProfiles(projectId);
  }, [projectId]);
  return {
    repos: entry?.repos ?? NO_REPOS,
    loading: entry?.loading ?? projectId !== undefined,
    loaded: entry?.loaded ?? false,
    error: entry?.error,
    unsupported: entry?.unsupported ?? false,
    refresh: () => {
      if (projectId !== undefined) void loadProfiles(projectId, true);
    },
    rescan: (repoId, useModelScan = false) =>
      projectId === undefined ? Promise.resolve(undefined) : rescanRepo(projectId, repoId, useModelScan),
  };
}

// ---- session (ref-counted `run.subscribe` per project) ----

const subscriptions = new Map<string, { count: number; control: StreamControl }>();

function openStream(projectId: string): StreamControl {
  const control = stream("run.subscribe", { projectId }, (chunk) => {
    setSession(projectId, applyRunChunk(useRun.getState().sessions[projectId], chunk, projectId));
  });
  control.done.catch(() => undefined);
  return control;
}

/** Keeps the project's session live while retained; the last release cancels the stream. */
export function retainRunSession(projectId: string): () => void {
  const sub = subscriptions.get(projectId);
  if (sub) sub.count += 1;
  else subscriptions.set(projectId, { count: 1, control: openStream(projectId) });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = subscriptions.get(projectId);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    current.control.cancel();
    subscriptions.delete(projectId);
  };
}

/** The live session; `session.worktree` says which checkout of the root repo it runs from (absent = main checkout). */
export function useRunSession(projectId: string | undefined): RunSession | undefined {
  useEffect(() => (projectId === undefined ? undefined : retainRunSession(projectId)), [projectId]);
  return useRun((s) => (projectId === undefined ? undefined : s.sessions[projectId]));
}

// the stream dies with the socket; the server sends a fresh snapshot on resubscribe
onReconnect((envId) => {
  for (const [projectId, sub] of subscriptions) {
    if (envId !== undefined && useModel.getState().ownership.projects[projectId] !== envId) continue;
    sub.control.cancel();
    sub.control = openStream(projectId);
  }
});

// ---- actions ----

export interface StackOptions {
  /** run the project's own repo from this thread's worktree */
  threadId?: string;
  selected?: string[];
  pins?: Record<string, number>;
  /** overrides the stored per-repo checkouts for this call */
  checkouts?: Record<string, RunCheckout>;
}

interface StackParams {
  projectId: string;
  threadId?: string;
  selected?: string[];
  pins?: Record<string, number>;
  checkouts?: Record<string, RunCheckout>;
}

function stackParams(projectId: string, opts: StackOptions): StackParams {
  return {
    projectId,
    ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
    ...(opts.selected === undefined ? {} : { selected: opts.selected }),
    ...(opts.pins === undefined ? {} : { pins: opts.pins }),
    ...(opts.checkouts === undefined ? {} : { checkouts: opts.checkouts }),
  };
}

/** Dry run; remembered as the project's last plan (rows it blocked show why). `quiet`: no toast on failure. */
export async function planStack(projectId: string, opts: StackOptions = {}, quiet = false): Promise<RunPlan | undefined> {
  try {
    const plan = await call("run.plan", stackParams(projectId, opts));
    useRun.setState((s) => ({ plans: { ...s.plans, [projectId]: plan } }));
    return plan;
  } catch (error) {
    if (!quiet) showToast(`Plan failed: ${errorText(error)}`);
    return undefined;
  }
}

export async function startStack(projectId: string, opts: StackOptions = {}): Promise<RunSession | undefined> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return undefined;
  try {
    const session = await call("run.start", stackParams(projectId, opts));
    setSession(projectId, session, true);
    if (session.plan) {
      const plan = session.plan;
      useRun.setState((s) => ({ plans: { ...s.plans, [projectId]: plan } }));
    }
    return session;
  } catch (error) {
    showToast(`Start failed: ${errorText(error)}`);
    return undefined;
  }
}

/** Marks `key` (or the whole stack) stopping while `work` runs, so the panel answers the click at once. */
export async function whileStopping<T>(projectId: string, key: string, work: () => Promise<T>): Promise<T> {
  const set = (fn: (keys: string[]) => string[]): void =>
    useRun.setState((s) => {
      const keys = fn(s.stopping[projectId] ?? []);
      return { stopping: { ...s.stopping, [projectId]: keys.length === 0 ? undefined : keys } };
    });
  set((keys) => [...keys, key]);
  try {
    return await work();
  } finally {
    set((keys) => {
      const i = keys.indexOf(key);
      return i < 0 ? keys : [...keys.slice(0, i), ...keys.slice(i + 1)];
    });
  }
}

/** Whether a stop of `key` (undefined: of the whole stack) is in flight. */
export function useStopping(projectId: string, key?: string): boolean {
  return useRun((s) => {
    const keys = s.stopping[projectId];
    return keys !== undefined && (keys.includes(STOP_ALL) || (key !== undefined && keys.includes(key)));
  });
}

export async function stopStack(projectId: string, key?: string): Promise<void> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return;
  await whileStopping(projectId, key ?? STOP_ALL, async () => {
    try {
      await call("run.stop", { projectId, ...(key === undefined ? {} : { key }) });
    } catch (error) {
      showToast(`Stop failed: ${errorText(error)}`);
    }
  });
}

export async function restartService(projectId: string, key: string): Promise<void> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return;
  try {
    setSession(projectId, await call("run.restart", { projectId, key }));
  } catch (error) {
    showToast(`Restart failed: ${errorText(error)}`);
  }
}

/** A new selection / pins with the project's stored per-repo checkouts kept (`project.runStack.set` replaces the whole stack). */
export function keepCheckouts(projectId: string, selected: string[], pins: Record<string, number>): RunStack {
  const checkouts = useModel.getState().model.projects[projectId]?.runStack?.checkouts;
  return { selected, pins, ...(checkouts === undefined ? {} : { checkouts }) };
}

export async function setRunStack(projectId: string, runStack: RunStack): Promise<void> {
  // a side save: the controls that lead here are already off on a limited device
  if (projectDeviceLimitOf(projectId) !== undefined) return;
  try {
    await dispatch({ type: "project.runStack.set", commandId: newId(), projectId, runStack });
  } catch (error) {
    showToast(`Saving the stack failed: ${errorText(error)}`);
  }
}

// ---- one-click start, the shared plan dialog, the Run popover ----

/** What Start stack would start now: the pending / saved selection and the project's pins. */
export function stackSelection(projectId: string): { selected: string[]; pins: Record<string, number> } {
  const state = useRun.getState();
  const project = useModel.getState().model.projects[projectId];
  const pins = project?.runStack?.pins ?? {};
  const pending = state.pending[projectId];
  if (pending !== undefined) return { selected: pending, pins };
  const services = stackServices(state.profiles[projectId]?.repos ?? NO_REPOS, project);
  return { selected: services.filter((s) => s.selected).map((s) => s.key), pins };
}

/**
 * Starts without asking only when nothing needs a look: the server reports moves (a server
 * without them always shows the plan), the plan is not blocked, at least one row starts, and
 * no moved port has other services pointing at it, and no running repo moves to another checkout.
 */
export function isCleanPlan(plan: RunPlan): boolean {
  if (plan.status !== "ok" || plan.moves === undefined) return false;
  if ((plan.switches?.length ?? 0) > 0) return false;
  if (!plan.rows.some((r) => r.blocked === undefined)) return false;
  return plan.moves.every((m) => m.inbound === 0);
}

/** `<repoKey>.<serviceId>.<listen>` → the row's service name. */
export function moveServiceName(plan: RunPlan, listenKey: string): string {
  const key = listenKey.split(".").slice(0, 2).join(".");
  return plan.rows.find((r) => r.key === key)?.name ?? key;
}

/** "Started 3 services · web :5173 → :5174, api :8000 → :8001 +1 more" */
export function startedText(plan: RunPlan): string {
  const n = plan.rows.filter((r) => r.blocked === undefined).length;
  const head = `Started ${n} ${n === 1 ? "service" : "services"}`;
  const moves = plan.moves ?? [];
  if (moves.length === 0) return head;
  const shown = moves.slice(0, 2).map((m) => `${moveServiceName(plan, m.key)} :${m.from} → :${m.to}`).join(", ");
  return `${head} · ${shown}${moves.length > 2 ? ` +${moves.length - 2} more` : ""}`;
}

export function openReview(projectId: string, review: RunReview): void {
  useRun.setState((s) => ({ review: { ...s.review, [projectId]: review } }));
}

export function closeReview(projectId: string): void {
  useRun.setState((s) => ({ review: { ...s.review, [projectId]: undefined } }));
}

export function setRunPanelOpen(threadId: string, open: boolean): void {
  useRun.setState((s) => ({ panelOpen: { ...s.panelOpen, [threadId]: open || undefined } }));
}

export const openRunPanel = (threadId: string): void => setRunPanelOpen(threadId, true);

export function toggleRunPanel(threadId: string): void {
  setRunPanelOpen(threadId, useRun.getState().panelOpen[threadId] !== true);
}

function setQuick(projectId: string, on: boolean): void {
  useRun.setState((s) => ({ quick: { ...s.quick, [projectId]: on || undefined } }));
}

/** "started": running, toast shown · "review": the plan dialog is open · "empty": nothing selected / no profile · "failed": toasted */
export type QuickStartResult = "started" | "review" | "empty" | "failed";

/** One click: plan the current selection; start at once when the plan is clean, else open it for review. */
export async function quickStart(projectId: string, threadId?: string): Promise<QuickStartResult> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return "failed";
  if (useRun.getState().quick[projectId] === true) return "failed";
  setQuick(projectId, true);
  try {
    await loadProfiles(projectId);
    const { selected, pins } = stackSelection(projectId);
    if (selected.length === 0) return "empty";
    const opts: StackOptions = { ...(threadId === undefined ? {} : { threadId }), selected, pins };
    const plan = await planStack(projectId, opts);
    if (!plan) return "failed";
    if (!isCleanPlan(plan)) {
      openReview(projectId, { plan, selected, pins, threadId });
      return "review";
    }
    const session = await startStack(projectId, opts);
    if (!session) return "failed";
    showToast(startedText(plan));
    if (threadId !== undefined) armPreview(projectId, threadId);
    return "started";
  } finally {
    setQuick(projectId, false);
  }
}

/** "Review plan…": plans the current selection and always opens the dialog. */
export async function reviewStack(projectId: string, threadId?: string): Promise<void> {
  await loadProfiles(projectId);
  const { selected, pins } = stackSelection(projectId);
  const plan = await planStack(projectId, { ...(threadId === undefined ? {} : { threadId }), selected, pins });
  if (plan) openReview(projectId, { plan, selected, pins, threadId });
}

/** Stops the process outside the stack that holds `port` (the server refuses one it must not kill). */
export async function freePort(projectId: string, port: number): Promise<boolean> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return false;
  try {
    const { stopped } = await call("run.freePort", { projectId, port });
    if (!stopped) showToast(`Could not free :${port}: no process was stopped`);
    return stopped;
  } catch (error) {
    showToast(`Could not free :${port}: ${errorText(error)}`);
    return false;
  }
}

/** projectId → the thread whose Preview tab opens once the stack's page is up (once per start). */
const previewArms = new Map<string, string>();

/** After a start: open the best page of the stack in the thread's Preview once it is up. */
export function armPreview(projectId: string, threadId: string): void {
  previewArms.set(projectId, threadId);
  maybeOpenPreview(projectId);
}

function maybeOpenPreview(projectId: string): void {
  const threadId = previewArms.get(projectId);
  if (threadId === undefined) return;
  // the user already has a preview in this thread: leave it alone
  if (threadTabs(threadId).some((t) => t.kind === "preview")) {
    previewArms.delete(projectId);
    return;
  }
  const state = useRun.getState();
  const services = stackServices(state.profiles[projectId]?.repos ?? NO_REPOS, useModel.getState().model.projects[projectId]);
  const target = previewTarget(state.sessions[projectId], services);
  if (target === undefined || !target.ready) return;
  previewArms.delete(projectId);
  openPreviewTab(threadId, previewUrlFor(envOfThread(threadId), target.port));
}

export const SELECTION_DEBOUNCE_MS = 400;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Shows `selected` at once; saves it as the project's stack after a short pause (keeps its pins). */
export function setSelectionDebounced(projectId: string, selected: string[]): void {
  useRun.setState((s) => ({ pending: { ...s.pending, [projectId]: selected } }));
  const prev = timers.get(projectId);
  if (prev !== undefined) clearTimeout(prev);
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId);
      const pins = useModel.getState().model.projects[projectId]?.runStack?.pins ?? {};
      void setRunStack(projectId, keepCheckouts(projectId, selected, pins)).finally(() => {
        if (useRun.getState().pending[projectId] !== selected) return;
        useRun.setState((s) => ({ pending: { ...s.pending, [projectId]: undefined } }));
      });
    }, SELECTION_DEBOUNCE_MS),
  );
}

/**
 * "Logs": opens the terminal drawer on the service's pty (by `ptyId` from the session, else the
 * tab labelled with the service name under `run:<projectId>`).
 */
export async function showServiceLog(threadId: string, projectId: string, name: string, ptyId?: string): Promise<boolean> {
  setDrawerOpen(true);
  const tabs = await ensureOwnerPtys(runOwnerId(projectId), true);
  const tab = tabs.find((t) => ptyId !== undefined && t.ptyId === ptyId) ?? tabs.find((t) => t.label === name);
  if (!tab) {
    showToast(`No terminal for ${name} yet`);
    return false;
  }
  setActivePty(threadId, tab.ptyId);
  return true;
}

export function resetRun(): void {
  for (const sub of subscriptions.values()) sub.control.cancel();
  subscriptions.clear();
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  loadsInFlight.clear();
  previewArms.clear();
  useRun.setState({ ...EMPTY });
  for (const listener of resetListeners) listener();
}
