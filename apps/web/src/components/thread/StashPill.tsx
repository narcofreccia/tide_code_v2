import { applyStash, removeStash, useDrafts } from "../../state/drafts.ts";
import { Icon } from "../ui/Icon.tsx";
import { Popover } from "../ui/Popover.tsx";
import { stashPreview } from "./DraftsBar.tsx";
import styles from "./Stream.module.css";

/**
 * `🔖 Stash 2` floating above the composer while prompts sit on the stash: a reminder you
 * can act on from anywhere in the thread. Picking one merges it into this thread's draft.
 */
export function StashPill({ threadId }: { threadId: string }) {
  const stash = useDrafts((s) => s.stash);
  if (stash.length === 0) return null;
  return (
    <div className={styles.stashPill}>
      <Popover
        variant="quiet"
        align="end"
        triggerClassName={styles.pill}
        title="Stashed prompts"
        ariaLabel={`Stash, ${stash.length} prompt${stash.length === 1 ? "" : "s"}`}
        label={
          <>
            <Icon name="bookmark" size={12} />
            <span>Stash</span>
            <span className={styles.count}>{stash.length}</span>
          </>
        }
      >
        {(close) => (
          <ul className={styles.stashList} aria-label="Stashed prompts">
            {[...stash].reverse().map((d) => (
              <li key={d.id} className={styles.stashItem}>
                <button
                  type="button"
                  className={styles.stashPick}
                  title="Apply to this thread's draft"
                  onClick={() => {
                    applyStash(threadId, d.id);
                    close();
                  }}
                >
                  {stashPreview(d) || "(empty)"}
                </button>
                <button type="button" className={styles.stashDrop} aria-label="Discard stash" onClick={() => removeStash(d.id)}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Popover>
    </div>
  );
}
