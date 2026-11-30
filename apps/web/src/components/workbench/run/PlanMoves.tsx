import type { RunMove, RunPlan, RunRepo, RunSwitch } from "@tide/contracts";
import { checkoutLabel } from "@tide/client";
import { moveServiceName } from "../../../state/run.ts";
import { Button } from "../../ui/Button.tsx";
import styles from "./Run.module.css";

export const INBOUND_NOTE =
  "other services point at this port; URLs in env follow, hardcoded ones (CORS lists, OAuth redirect URIs) do not";

/** "frontend: main checkout → feat/x · restarts web, node" */
export function switchLine(plan: RunPlan, sw: RunSwitch, repos: readonly RunRepo[]): string {
  const repo = repos.find((r) => r.repoId === sw.repoId)?.label ?? sw.repoId;
  const names = sw.keys.map((k) => plan.rows.find((r) => r.key === k)?.name ?? k);
  const head = `${repo}: ${checkoutLabel(sw.from, "main checkout")} → ${checkoutLabel(sw.to, "main checkout")}`;
  return names.length === 0 ? head : `${head} · restarts ${names.join(", ")}`;
}

/** Running repos this start moves to another checkout (their services restart on the same ports). */
export function PlanSwitches({ plan, repos }: { plan: RunPlan; repos: readonly RunRepo[] }) {
  const switches = plan.switches ?? [];
  if (switches.length === 0) return null;
  return (
    <section className={`${styles.moves} ${styles.switches}`} aria-label="Checkout switches">
      <h4 className={styles.movesTitle}>Checkout switches</h4>
      {switches.map((sw) => (
        <div key={sw.repoId} className={styles.move} data-switch={sw.repoId}>
          {switchLine(plan, sw, repos)}
        </div>
      ))}
    </section>
  );
}

/** "web :5173 → :5174 (held by vite)": every listen the plan moved off its preferred port. */
export function PlanMoves({
  plan,
  busy,
  limit,
  onFree,
}: {
  plan: RunPlan;
  busy: boolean;
  limit?: string | undefined;
  onFree: (port: number, holder: string) => void;
}) {
  const moves = plan.moves ?? [];
  if (moves.length === 0) return null;
  return (
    <section className={styles.moves} aria-label="Moved ports">
      <h4 className={styles.movesTitle}>Moved ports</h4>
      {moves.map((m) => (
        <MoveItem key={m.key} plan={plan} move={m} busy={busy} limit={limit} onFree={onFree} />
      ))}
    </section>
  );
}

function MoveItem({
  plan,
  move,
  busy,
  limit,
  onFree,
}: {
  plan: RunPlan;
  move: RunMove;
  busy: boolean;
  limit?: string | undefined;
  onFree: (port: number, holder: string) => void;
}) {
  const needs = move.inbound > 0;
  return (
    <div className={`${styles.move} ${needs ? styles.moveNeeds : ""}`} data-move={move.key}>
      <span>
        <strong>{moveServiceName(plan, move.key)}</strong> :{move.from} → :{move.to} <span className={styles.was}>(held by {move.with})</span>
      </span>
      {needs ? <span className={styles.moveNote}>{INBOUND_NOTE}</span> : null}
      {move.pid === undefined ? null : (
        <span className={styles.conflictActions}>
          <FreeButton port={move.from} busy={busy} limit={limit} onFree={() => onFree(move.from, move.with)} />
        </span>
      )}
    </div>
  );
}

/** "Free :PORT": stops the outside process holding it (after a confirm), then the plan is redone. */
export function FreeButton({ port, busy, limit, onFree }: { port: number; busy: boolean; limit?: string | undefined; onFree: () => void }) {
  return (
    <Button variant="ghost" disabled={busy || limit !== undefined} title={limit} onClick={onFree}>
      Free :{port}
    </Button>
  );
}
