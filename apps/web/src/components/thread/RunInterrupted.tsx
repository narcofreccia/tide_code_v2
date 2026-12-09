import { memo } from "react";
import { useModel } from "../../state/model.ts";
import { formatElapsed } from "../../lib/activity.ts";
import { TimelineDivider } from "./TimelineDivider.tsx";
import styles from "./RunInterrupted.module.css";

/**
 * The seam after a stopped turn: a quiet `You stopped after 7.1s` line, then a centred
 * `⊙ Run interrupted · Stopped by user` divider. A turn stopped for another reason
 * (server restart, harness exit) carries that reason instead.
 */
export const RunInterrupted = memo(function RunInterrupted({ turnId }: { turnId: string }) {
  const turn = useModel((s) => s.model.turns[turnId]);
  if (turn === undefined || turn.status !== "interrupted") return null;
  const started = turn.startedAt ?? turn.requestedAt;
  const duration = turn.settledAt === undefined ? undefined : Math.max(0, turn.settledAt - started);
  const byUser = turn.error === undefined || turn.error === "";
  return (
    <>
      {duration === undefined ? null : (
        <li className={styles.timing}>
          {byUser ? "You stopped" : "Stopped"} after {formatElapsed(duration)}
        </li>
      )}
      <TimelineDivider icon="circleStop" label="Run interrupted" detail={byUser ? "· Stopped by user" : `· ${turn.error}`} tone="danger" testId="run-interrupted" />
    </>
  );
});
