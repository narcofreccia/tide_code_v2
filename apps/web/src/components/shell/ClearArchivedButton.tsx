import { useState } from "react";
import { clearArchived, planArchivedClear, type ArchivedClearPlan } from "../../lib/threadActions.ts";
import { plural } from "../../lib/format.ts";
import { useModel } from "../../state/model.ts";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import styles from "./RailGroups.module.css";

/** "Clear" on the Archived group: hard-deletes every archived thread whose children are archived too, after a confirmation. */
export function ClearArchivedButton({ threads }: { threads: { id: string }[] }) {
  const [plan, setPlan] = useState<ArchivedClearPlan | undefined>(undefined);
  return (
    <>
      <button
        type="button"
        className={styles.clear}
        title="Delete the archived threads, with their worktrees, tide/* branches and checkpoints"
        onClick={() => {
          const next = planArchivedClear(useModel.getState().model, threads);
          if (next.roots.length === 0) clearArchived(next);
          else setPlan(next);
        }}
      >
        Clear
      </button>
      {plan === undefined ? null : (
        <ConfirmDialog
          title={`Delete ${plural(plan.count, "archived thread")}?`}
          body={
            <>
              Tide deletes {plan.count === 1 ? "it" : "them"} for good: the conversations, their worktrees, their tide/* branches and
              checkpoints. Work merged into your branch stays; anything unmerged on those branches is lost.
              {plan.kept > 0 ? ` ${plural(plan.kept, "archived thread")} with a child still in the rail stay${plan.kept === 1 ? "s" : ""}.` : ""}
            </>
          }
          confirmLabel="Delete"
          danger
          onCancel={() => setPlan(undefined)}
          onConfirm={() => {
            const chosen = plan;
            setPlan(undefined);
            clearArchived(chosen);
          }}
        />
      )}
    </>
  );
}
