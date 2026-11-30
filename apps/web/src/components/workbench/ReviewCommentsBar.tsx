import { useState } from "react";
import type { Thread } from "@tide/contracts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { focusComposer } from "../../lib/composerFocus.ts";
import { plural } from "../../lib/format.ts";
import { useFollowUp } from "../../lib/followUp.ts";
import { sendTurn } from "../../lib/threadActions.ts";
import { steerTurn } from "../../lib/turnActions.ts";
import { getDraft, setDraft } from "../../state/drafts.ts";
import { threadProviderStatus, useProviders } from "../../state/providers.ts";
import {
  clearComments,
  formatReviewBatch,
  removeComment,
  useThreadComments,
} from "../../state/reviewDrafts.ts";
import { showToast } from "../../state/toast.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { rangeLabel } from "./ReviewCommentStrip.tsx";
import styles from "./ReviewCommentsBar.module.css";

/** Sticky bar of the Changes tab: the thread's pending review comments, sent as one batch. */
export function ReviewCommentsBar({ thread, onJump }: { thread: Thread; onJump?: (path: string) => void }) {
  const comments = useThreadComments(thread.id);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const status = threadProviderStatus(useProviders(), thread);
  const followUp = useFollowUp(thread.id, status?.caps.steer === true);
  if (comments.length === 0) return null;

  const insert = (): void => {
    const prev = getDraft(thread.id)?.text ?? "";
    const text = [prev.trimEnd(), formatReviewBatch(comments)].filter((t) => t !== "").join("\n\n");
    setDraft(thread.id, { text });
    clearComments(thread.id);
    focusComposer();
  };

  const send = async (): Promise<void> => {
    if (busy) return;
    const text = formatReviewBatch(comments);
    const steer = thread.status === "running" && followUp.mode === "steer" && followUp.canSteer;
    setBusy(true);
    try {
      await (steer ? steerTurn(thread.id, text) : sendTurn(thread.id, text));
      clearComments(thread.id);
    } catch (error: unknown) {
      showToast(`Sending review comments failed: ${errorText(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.bar} data-testid="review-bar">
      {open ? (
        <ul className={styles.drawer} aria-label="Review comments">
          {comments.map((c) => (
            <li key={c.id} className={styles.item}>
              <button type="button" className={styles.where} onClick={() => onJump?.(c.path)} title={`Go to ${c.path}`}>
                {c.path}:{rangeLabel(c.startLine, c.endLine)}
              </button>
              <span className={styles.text}>{c.body}</span>
              <Button variant="quiet" aria-label="Delete comment" title="Delete comment" onClick={() => removeComment(thread.id, c.id)}>
                <Icon name="trash" size={12} />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className={styles.row}>
        <button type="button" className={styles.count} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name="chevronDown" size={12} className={open ? "" : styles.closed ?? ""} />
          {plural(comments.length, "review comment")}
        </button>
        <span className={styles.spacer} />
        <Button variant="quiet" onClick={() => clearComments(thread.id)}>
          Clear
        </Button>
        <Button variant="ghost" onClick={insert}>
          Insert in composer
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void send()}>
          Send to agent
        </Button>
      </div>
    </div>
  );
}
