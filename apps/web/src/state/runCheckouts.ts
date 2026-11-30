import { create } from "zustand";
import type { RunCheckout, RunCheckoutInfo, RunPlan, RunSession, RunStack } from "@tide/contracts";
import { checkoutLabel, isUp, runSummary } from "@tide/client";
import { errorText } from "../lib/dispatchOrToast.ts";
import { call, useModel } from "./model.ts";
import { showToast } from "./toast.ts";
import { projectDeviceLimitOf, refusedForLimit } from "./deviceAccess.ts";
import { useWorkbench } from "./workbench.ts";
import { isMethodNotFound, loadProfiles, onRunReset, onRunSession, setRunStack, stackSelection, startStack, useRun } from "./run.ts";

// Per-repo checkout picker of the Run stack: what each repo can run from (`run.checkouts.list`),
// the stored choice (`RunStack.checkouts`, saved with `project.runStack.set`), and switching a
// running repo (`run.start` again; the server restarts only that repo's services, same ports).

export interface CheckoutsEntry {
  checkouts: RunCheckoutInfo[];
  branches: string[];
  loading: boolean;
  loaded: boolean;
  error?: string;
  /** the server predates `run.checkouts.*`: the picker hides */
  unsupported?: boolean;
}

interface RunCheckoutsState {
  /** `<projectId>/<repoId>` → that repo's checkouts and branches */
  lists: Record<string, CheckoutsEntry | undefined>;
  /** threadId → bumped to reload its Preview tab (a switched service is up again) */
  previewReloads: Record<string, number | undefined>;
}

const EMPTY: RunCheckoutsState = { lists: {}, previewReloads: {} };

export const useRunCheckouts = create<RunCheckoutsState>(() => ({ ...EMPTY }));

export const listKey = (projectId: string, repoId: string): string => `${projectId}/${repoId}`;

function patchList(key: string, patch: Partial<CheckoutsEntry>): void {
  useRunCheckouts.setState((s) => {
    const prev = s.lists[key] ?? { checkouts: [], branches: [], loading: false, loaded: false };
    return { lists: { ...s.lists, [key]: { ...prev, ...patch } } };
  });
}

const inFlight = new Map<string, Promise<void>>();

/** `run.checkouts.list` for one repo; cached unless `force` (the picker refetches when it opens). */
export function loadCheckouts(projectId: string, repoId: string, force = false): Promise<void> {
  const key = listKey(projectId, repoId);
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const entry = useRunCheckouts.getState().lists[key];
  if (!force && entry?.loaded === true) return Promise.resolve();
  if (entry?.unsupported === true) return Promise.resolve();
  const load = fetchCheckouts(projectId, repoId, key).finally(() => inFlight.delete(key));
  inFlight.set(key, load);
  return load;
}

async function fetchCheckouts(projectId: string, repoId: string, key: string): Promise<void> {
  patchList(key, { loading: true });
  try {
    const { checkouts, branches } = await call("run.checkouts.list", { projectId, repoId });
    useRunCheckouts.setState((s) => ({ lists: { ...s.lists, [key]: { checkouts, branches, loading: false, loaded: true } } }));
  } catch (error) {
    if (isMethodNotFound(error)) patchList(key, { loading: false, loaded: true, unsupported: true });
    else patchList(key, { loading: false, loaded: true, error: errorText(error) });
  }
}

/** The stored choices with `repoId` set to `checkout` (undefined: back to the default); undefined when none is left. */
export function withCheckout(
  current: Record<string, RunCheckout> | undefined,
  repoId: string,
  checkout: RunCheckout | undefined,
): Record<string, RunCheckout> | undefined {
  const next = { ...current };
  if (checkout === undefined) delete next[repoId];
  else next[repoId] = checkout;
  return Object.keys(next).length === 0 ? undefined : next;
}

function repoLabelOf(projectId: string, repoId: string): string {
  return useRun.getState().profiles[projectId]?.repos.find((r) => r.repoId === repoId)?.label ?? repoId;
}

/** "frontend → feat/x · restarting web, node" for every repo the start moved. */
export function switchedText(projectId: string, plan: RunPlan | undefined): string | undefined {
  const switches = plan?.switches ?? [];
  if (switches.length === 0) return undefined;
  return switches
    .map((sw) => {
      const names = sw.keys.map((k) => plan?.rows.find((r) => r.key === k)?.name ?? k);
      const head = `${repoLabelOf(projectId, sw.repoId)} → ${checkoutLabel(sw.to, "main checkout")}`;
      return names.length === 0 ? head : `${head} · restarting ${names.join(", ")}`;
    })
    .join("; ");
}

/**
 * Stores which checkout `repoId` runs from (undefined: the default) and, when the stack is up or
 * starting, starts it again so the server moves that repo there (explicit choice: no review).
 */
const LAUNCHED = new Set(["starting", "ready", "running"]);

/**
 * `base` with every repo the session has live services of held on the checkout it runs them from
 * (`except`: the repo being switched). A start that is not a switch of a repo then moves nothing:
 * without it the root follows the calling thread, and another thread's start would move it.
 */
export function heldCheckouts(
  projectId: string,
  live: RunSession | undefined,
  base: Record<string, RunCheckout> = {},
  except?: string,
): Record<string, RunCheckout> {
  const out = { ...base };
  if (live === undefined) return out;
  const rootPath = useModel.getState().model.projects[projectId]?.rootPath;
  const rows = (live.plan?.rows ?? []).filter((r) => LAUNCHED.has(live.services[r.key]?.state ?? ""));
  for (const repoId of new Set(rows.map((r) => r.repoId))) {
    if (repoId === except) continue;
    const path = live.checkouts?.[repoId]?.path ?? (repoId === "root" ? (live.worktree?.path ?? rootPath) : undefined);
    if (path === undefined) delete out[repoId];
    else out[repoId] = { kind: "path", path };
  }
  return out;
}

/** Starts one stopped service where the stack already runs; no repo with live services moves. */
export async function startService(projectId: string, key: string, threadId?: string): Promise<void> {
  const live = useRun.getState().sessions[projectId];
  const launched = live !== undefined && Object.values(live.services).some((status) => LAUNCHED.has(status.state));
  const stored = useModel.getState().model.projects[projectId]?.runStack?.checkouts;
  await startStack(projectId, {
    ...(threadId === undefined ? {} : { threadId }),
    selected: [key],
    ...(launched ? { checkouts: heldCheckouts(projectId, live, stored) } : {}),
  });
}

export async function setCheckout(
  projectId: string,
  repoId: string,
  checkout: RunCheckout | undefined,
  threadId?: string,
): Promise<void> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return;
  await loadProfiles(projectId);
  const stored = useModel.getState().model.projects[projectId]?.runStack;
  const current = stackSelection(projectId);
  const pins = current.pins;
  // profiles that failed to load leave the derived selection empty: keep the saved one then
  const selected = useRun.getState().pending[projectId] ?? (current.selected.length === 0 ? stored?.selected : undefined) ?? current.selected;
  const checkouts = withCheckout(stored?.checkouts, repoId, checkout);
  const runStack: RunStack = { selected, pins, ...(checkouts === undefined ? {} : { checkouts }) };
  await setRunStack(projectId, runStack);
  const live = useRun.getState().sessions[projectId];
  const summary = runSummary(live);
  if (live === undefined || (summary.up === 0 && summary.worst !== "starting")) return;
  // a switch touches this repo only: nothing that is stopped starts, and the other repos stay where they run
  const launched = Object.keys(live.services).filter((key) => LAUNCHED.has(live.services[key]?.state ?? ""));
  const session = await startStack(projectId, {
    ...(threadId === undefined ? {} : { threadId }),
    selected: launched,
    pins,
    checkouts: heldCheckouts(projectId, live, checkouts ?? {}, repoId),
  });
  if (!session) return;
  showToast(switchedText(projectId, session.plan) ?? `${repoLabelOf(projectId, repoId)} → ${checkoutLabelOf(projectId, repoId, checkout)}`);
}

function checkoutLabelOf(projectId: string, repoId: string, checkout: RunCheckout | undefined): string {
  if (checkout === undefined) return repoId === "root" ? "thread checkout" : "main checkout";
  if (checkout.kind === "branch") return checkout.branch;
  const info = useRunCheckouts.getState().lists[listKey(projectId, repoId)]?.checkouts.find((c) => c.path === checkout.path);
  return checkoutLabel(info ?? { path: checkout.path }, "main checkout");
}

/** Deletes a run-only checkout Tide made; the list is refetched. */
export async function removeRunCheckout(projectId: string, repoId: string, path: string): Promise<boolean> {
  if (refusedForLimit(projectDeviceLimitOf(projectId))) return false;
  try {
    const { ok } = await call("run.checkouts.remove", { projectId, repoId, path });
    if (!ok) showToast("Could not remove that run checkout");
    return ok;
  } catch (error) {
    showToast(`Could not remove the run checkout: ${errorText(error)}`);
    return false;
  } finally {
    await loadCheckouts(projectId, repoId, true);
  }
}

// ---- preview reload after a switch ----

interface ReloadArm {
  /** server time of the plan that moved it: a status from before is the old process */
  plannedAt: number;
  sawDown: boolean;
}

/** projectId → service key → a switched service whose previews reload once it is up again */
const reloadArms = new Map<string, Map<string, ReloadArm>>();

function previewPort(url: string): number | undefined {
  try {
    const port = new URL(url).port;
    return port === "" ? undefined : Number(port);
  } catch {
    return undefined;
  }
}

function reloadPreviewsOn(projectId: string, ports: readonly number[]): void {
  if (ports.length === 0) return;
  const threads = useModel.getState().model.threads;
  const bump: string[] = [];
  for (const [threadId, tabs] of Object.entries(useWorkbench.getState().tabs)) {
    if (threads[threadId]?.projectId !== projectId) continue;
    const preview = tabs.find((t) => t.kind === "preview");
    if (preview === undefined || preview.kind !== "preview") continue;
    const port = previewPort(preview.url);
    if (port !== undefined && ports.includes(port)) bump.push(threadId);
  }
  if (bump.length === 0) return;
  useRunCheckouts.setState((s) => {
    const previewReloads = { ...s.previewReloads };
    for (const id of bump) previewReloads[id] = (previewReloads[id] ?? 0) + 1;
    return { previewReloads };
  });
}

function onSession(projectId: string, started: boolean): void {
  const session: RunSession | undefined = useRun.getState().sessions[projectId];
  if (session === undefined) {
    reloadArms.delete(projectId);
    return;
  }
  const plan = session.plan;
  if (started && plan?.switches !== undefined && plan.switches.length > 0) {
    const arms = reloadArms.get(projectId) ?? new Map<string, ReloadArm>();
    for (const sw of plan.switches) for (const key of sw.keys) arms.set(key, { plannedAt: plan.plannedAt, sawDown: false });
    reloadArms.set(projectId, arms);
  }
  const arms = reloadArms.get(projectId);
  if (arms === undefined) return;
  for (const [key, arm] of arms) {
    const status = session.services[key];
    if (status === undefined) continue;
    if (status.state === "failed" || status.state === "exited") {
      arms.delete(key);
      continue;
    }
    if (!isUp(status.state)) {
      arm.sawDown = true;
      continue;
    }
    if (!arm.sawDown && status.since < arm.plannedAt) continue;
    arms.delete(key);
    reloadPreviewsOn(projectId, Object.values(status.ports));
  }
  if (arms.size === 0) reloadArms.delete(projectId);
}

onRunSession(onSession);

export function resetRunCheckouts(): void {
  inFlight.clear();
  reloadArms.clear();
  useRunCheckouts.setState({ ...EMPTY });
}

onRunReset(resetRunCheckouts);

/** Bumped each time a switched service the thread's Preview shows is up again. */
export function usePreviewReload(threadId: string): number {
  return useRunCheckouts((s) => s.previewReloads[threadId] ?? 0);
}
