import { useEffect, useMemo, useState } from "react";
import type { RunCheckout, RunCheckoutInfo, RunSession } from "@tide/contracts";
import { checkoutLabel } from "@tide/client";
import { useModel } from "../../../state/model.ts";
import { useRun } from "../../../state/run.ts";
import { listKey, loadCheckouts, removeRunCheckout, setCheckout, useRunCheckouts } from "../../../state/runCheckouts.ts";
import { useProjectDeviceLimit } from "../../../state/deviceAccess.ts";
import { Button } from "../../ui/Button.tsx";
import { ConfirmDialog } from "../../ui/Dialog.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ListPicker, PickerNote } from "../../ui/ListPicker.tsx";
import { Popover } from "../../ui/Popover.tsx";
import styles from "./Run.module.css";

export const MAIN_CHECKOUT = "main checkout";
export const BRANCH_ROW_TITLE = "No checkout has this branch yet: Tide creates a run checkout for it on start";

const KIND_ORDER: Record<RunCheckoutInfo["kind"], number> = { main: 0, thread: 1, worktree: 2, run: 3 };
const KIND_TAG: Record<RunCheckoutInfo["kind"], string> = { main: "main", thread: "thread", worktree: "worktree", run: "run checkout" };

type Item =
  | { id: "default"; kind: "default" }
  | { id: string; kind: "checkout"; info: RunCheckoutInfo }
  | { id: string; kind: "branch"; branch: string };

/** What picking a checkout row stores: a run checkout by its branch, the link's main path as the default, else the path. */
export function checkoutChoice(repoId: string, info: RunCheckoutInfo): RunCheckout | undefined {
  if (info.kind === "main") return repoId === "root" ? { kind: "path", path: info.path } : undefined;
  if (info.kind === "run" && info.branch !== undefined) return { kind: "branch", branch: info.branch };
  return { kind: "path", path: info.path };
}

function isCurrent(item: Item, repoId: string, stored: RunCheckout | undefined): boolean {
  if (item.kind === "default") return stored === undefined;
  if (stored === undefined) return false;
  if (item.kind === "branch") return stored.kind === "branch" && stored.branch === item.branch;
  const choice = checkoutChoice(repoId, item.info);
  if (choice === undefined) return false;
  return choice.kind === "branch" ? stored.kind === "branch" && stored.branch === choice.branch : stored.kind === "path" && stored.path === choice.path;
}

function itemText(item: Item, defaultText: string): string {
  if (item.kind === "default") return defaultText;
  if (item.kind === "branch") return item.branch;
  return [item.info.title, item.info.branch, item.info.path].filter(Boolean).join(" ");
}

const LAUNCHED = new Set(["starting", "ready", "running"]);

/** Whether the session has a service of this repo starting or up (a session without a plan cannot tell repos apart: any live service counts). */
export function repoLaunched(session: RunSession, repoId: string): boolean {
  const live = Object.keys(session.services).filter((key) => LAUNCHED.has(session.services[key]?.state ?? ""));
  if (live.length === 0) return false;
  const rows = session.plan?.rows;
  return rows === undefined ? true : rows.some((row) => row.repoId === repoId && live.includes(row.key));
}

/**
 * What the repo runs from: the live session's checkout while the stack is up, else the stored
 * choice, else the default (the thread's worktree for the root, the main checkout otherwise).
 */
export function useCheckoutLabel(projectId: string, repoId: string, threadId: string | undefined): string {
  const session = useRun((s) => s.sessions[projectId]);
  const stored = useModel((s) => s.model.projects[projectId]?.runStack?.checkouts?.[repoId]);
  const thread = useModel((s) => (threadId === undefined ? undefined : s.model.threads[threadId]));
  const infos = useRunCheckouts((s) => s.lists[listKey(projectId, repoId)]?.checkouts);
  // the session speaks only for a repo it has services launched from; another repo shows its stored choice
  if (session !== undefined && repoLaunched(session, repoId)) {
    const at = session.checkouts?.[repoId] ?? (repoId === "root" ? session.worktree : undefined);
    return checkoutLabel(at, MAIN_CHECKOUT);
  }
  if (stored?.kind === "branch") return stored.branch;
  if (stored?.kind === "path") {
    const info = infos?.find((c) => c.path === stored.path);
    return info?.kind === "main" ? MAIN_CHECKOUT : checkoutLabel(info ?? { path: stored.path }, MAIN_CHECKOUT);
  }
  if (repoId === "root" && thread?.worktreePath !== undefined) return checkoutLabel({ path: thread.worktreePath, branch: thread.branch }, MAIN_CHECKOUT);
  return MAIN_CHECKOUT;
}

function Row({ item, current, defaultText }: { item: Item; current: boolean; defaultText: string }) {
  const mark = <span className={styles.pickMark}>{current ? <Icon name="check" size={12} label="current" /> : null}</span>;
  if (item.kind === "default") {
    return (
      <>
        {mark}
        <span className={styles.pickMain}>{defaultText}</span>
      </>
    );
  }
  if (item.kind === "branch") {
    return (
      <>
        {mark}
        <span className={styles.pickMain} title={BRANCH_ROW_TITLE}>
          {item.branch}
        </span>
        <span className={styles.pickTag}>branch</span>
      </>
    );
  }
  const { info } = item;
  const main = info.kind === "thread" ? (info.title ?? info.branch ?? info.path) : info.kind === "main" ? MAIN_CHECKOUT : checkoutLabel(info, info.path);
  const sub = info.kind === "thread" || info.kind === "main" ? info.branch : undefined;
  return (
    <>
      {mark}
      <span className={styles.pickMain} title={info.path}>
        {main}
      </span>
      {sub === undefined ? null : <span className={styles.pickSub}>{sub}</span>}
      <span className={styles.pickTag}>{KIND_TAG[info.kind]}</span>
    </>
  );
}

/**
 * Per-repo checkout picker of the Run stack: the repo's default, its git worktrees (main, thread,
 * other, run-only) and local branches without a checkout. Picking one while the stack runs restarts
 * only that repo's services from there (same ports). Hidden on a server without `run.checkouts.*`.
 */
export function CheckoutPicker({
  projectId,
  repoId,
  repoLabel,
  threadId,
  compact = false,
}: {
  projectId: string;
  repoId: string;
  repoLabel: string;
  threadId?: string | undefined;
  /** the strip above a live preview: the repo's name leads the label */
  compact?: boolean;
}) {
  const key = listKey(projectId, repoId);
  const entry = useRunCheckouts((s) => s.lists[key]);
  const stored = useModel((s) => s.model.projects[projectId]?.runStack?.checkouts?.[repoId]);
  const limit = useProjectDeviceLimit(projectId);
  const label = useCheckoutLabel(projectId, repoId, threadId);
  const [removing, setRemoving] = useState<RunCheckoutInfo | undefined>(undefined);

  useEffect(() => {
    void loadCheckouts(projectId, repoId);
  }, [projectId, repoId]);

  const defaultText = repoId === "root" ? "Follow thread" : "Main checkout";
  const items = useMemo((): Item[] => {
    const checkouts = [...(entry?.checkouts ?? [])].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    const taken = new Set(checkouts.map((c) => c.branch).filter((b): b is string => b !== undefined));
    return [
      { id: "default", kind: "default" },
      ...checkouts.map((info): Item => ({ id: `path:${info.path}`, kind: "checkout", info })),
      ...(entry?.branches ?? []).filter((b) => !taken.has(b)).map((branch): Item => ({ id: `branch:${branch}`, kind: "branch", branch })),
    ];
  }, [entry]);
  const runCheckouts = (entry?.checkouts ?? []).filter((c) => c.kind === "run");

  if (entry?.unsupported === true) return null;

  const pick = (item: Item): void => {
    const choice = item.kind === "default" ? undefined : item.kind === "branch" ? ({ kind: "branch", branch: item.branch } as const) : checkoutChoice(repoId, item.info);
    void setCheckout(projectId, repoId, choice, threadId);
  };

  const title = limit ?? `${repoLabel} runs from ${label}`;
  return (
    <>
      <Popover
        label={
          <>
            <Icon name="branch" size={12} />
            <span className={styles.pickLabel}>{compact ? `${repoLabel}: ${label}` : label}</span>
          </>
        }
        title={title}
        ariaLabel={`Checkout for ${repoLabel}`}
        variant="quiet"
        disabled={limit !== undefined}
        triggerClassName={styles.pickTrigger}
        flush
        panelClassName={styles.pickPanel}
        onOpenChange={(open) => {
          if (open) void loadCheckouts(projectId, repoId, true);
        }}
      >
        {(close) => (
          <div className={styles.picker}>
            <ListPicker
              items={items}
              itemKey={(item) => item.id}
              text={(item) => itemText(item, defaultText)}
              label={`Checkouts of ${repoLabel}`}
              inputLabel={`Filter checkouts of ${repoLabel}`}
              placeholder="Checkout or branch…"
              renderItem={(item) => <Row item={item} current={isCurrent(item, repoId, stored)} defaultText={defaultText} />}
              onPick={(item) => {
                close();
                pick(item);
              }}
              onClose={close}
              before={
                entry?.loading === true && !entry.loaded ? (
                  <PickerNote>Loading checkouts…</PickerNote>
                ) : entry?.error === undefined ? null : (
                  <PickerNote>Could not list checkouts: {entry.error}</PickerNote>
                )
              }
              after={
                runCheckouts.length === 0 ? null : (
                  <div className={styles.pickRemove} aria-label="Run checkouts">
                    {runCheckouts.map((c) => (
                      <span key={c.path} className={styles.pickRemoveRow}>
                        <span className={styles.pickMain} title={c.path}>
                          {checkoutLabel(c, c.path)}
                        </span>
                        <Button
                          variant="quiet"
                          aria-label={`Remove run checkout ${checkoutLabel(c, c.path)}`}
                          onClick={() => {
                            close();
                            setRemoving(c);
                          }}
                        >
                          Remove
                        </Button>
                      </span>
                    ))}
                  </div>
                )
              }
            />
          </div>
        )}
      </Popover>
      {removing === undefined ? null : (
        <ConfirmDialog
          title="Remove run checkout"
          body={`Tide deletes the run checkout of ${repoLabel} at ${removing.path}.`}
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => {
            const path = removing.path;
            setRemoving(undefined);
            void removeRunCheckout(projectId, repoId, path);
          }}
        />
      )}
    </>
  );
}
