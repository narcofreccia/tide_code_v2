import { selectCompareGroup } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { useModel } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import styles from "./CompareView.module.css";

/** `Compare (N)`: jumps from a contender back to its race; absent once fewer than two remain. */
export function CompareChip({ thread }: { thread: Pick<Thread, "compareGroupId"> }) {
  const groupId = thread.compareGroupId;
  const count = useModel((s) => (groupId === undefined ? 0 : selectCompareGroup(s.model, groupId).length));
  if (groupId === undefined || count < 2) return null;
  return (
    <button type="button" className={styles.chip} title="Compare this thread with its siblings" onClick={() => useUi.getState().showCompare(groupId)}>
      Compare ({count})
    </button>
  );
}
