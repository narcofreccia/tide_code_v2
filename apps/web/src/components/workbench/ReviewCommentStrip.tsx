import { useState } from "react";
import type { DiffReviewComment } from "../../state/reviewDrafts.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import styles from "./ReviewCommentStrip.module.css";

export interface CommentDraft {
  startLine: number;
  endLine: number;
  codeExcerpt: string;
}

export interface CommentHandlers {
  comments?: DiffReviewComment[] | undefined;
  onAddComment?: ((draft: CommentDraft & { body: string }) => void) | undefined;
  onUpdateComment?: ((id: string, body: string) => void) | undefined;
  onRemoveComment?: ((id: string) => void) | undefined;
}

export const rangeLabel = (start: number, end: number): string => (end > start ? `L${start}–L${end}` : `L${start}`);

function SavedCard({ comment, onUpdate, onRemove }: { comment: DiffReviewComment; onUpdate?: ((id: string, body: string) => void) | undefined; onRemove?: ((id: string) => void) | undefined }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(comment.body);
  return (
    <li className={styles.card} data-testid="review-comment-card">
      <div className={styles.cardHead}>
        <span className={styles.range}>{rangeLabel(comment.startLine, comment.endLine)}</span>
        <span className={styles.spacer} />
        {onUpdate ? (
          <Button variant="quiet" aria-label="Edit comment" title="Edit comment" onClick={() => setEditing((v) => !v)}>
            <Icon name="edit" size={12} />
          </Button>
        ) : null}
        {onRemove ? (
          <Button variant="quiet" aria-label="Delete comment" title="Delete comment" onClick={() => onRemove(comment.id)}>
            <Icon name="trash" size={12} />
          </Button>
        ) : null}
      </div>
      {editing ? (
        <>
          <textarea className={styles.input} value={text} onChange={(e) => setText(e.target.value)} aria-label="Edit comment text" />
          <div className={styles.actions}>
            <Button variant="quiet" onClick={() => { setText(comment.body); setEditing(false); }}>Cancel</Button>
            <Button
              variant="primary"
              disabled={text.trim() === ""}
              onClick={() => { onUpdate?.(comment.id, text.trim()); setEditing(false); }}
            >
              Save
            </Button>
          </div>
        </>
      ) : (
        <p className={styles.body}>{comment.body}</p>
      )}
    </li>
  );
}

/**
 * Docked review strip under a diff: the saved comments of the open file plus, when a line
 * range is picked, the composer for a new one. Plain DOM, so it never touches Monaco's lifecycle.
 */
export function ReviewCommentStrip({
  draft,
  onCancel,
  fileComments,
  handlers,
}: {
  draft: CommentDraft | undefined;
  onCancel: () => void;
  fileComments: DiffReviewComment[];
  handlers: CommentHandlers;
}) {
  const [body, setBody] = useState("");
  const [open, setOpen] = useState(true);
  if (!draft && fileComments.length === 0) return null;
  const save = (): void => {
    if (!draft || body.trim() === "") return;
    handlers.onAddComment?.({ ...draft, body: body.trim() });
    setBody("");
  };
  return (
    <div className={styles.strip} data-testid="review-strip">
      {fileComments.length > 0 ? (
        <>
          <button type="button" className={styles.toggle} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            <Icon name="chevronDown" size={12} className={open ? "" : styles.closed ?? ""} />
            {fileComments.length} {fileComments.length === 1 ? "comment" : "comments"} on this file
          </button>
          {open ? (
            <ul className={styles.cards}>
              {fileComments.map((c) => (
                <SavedCard key={c.id} comment={c} onUpdate={handlers.onUpdateComment} onRemove={handlers.onRemoveComment} />
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {draft ? (
        <div className={styles.composer} data-testid="review-composer">
          <div className={styles.cardHead}>
            <span className={styles.range}>{rangeLabel(draft.startLine, draft.endLine)}</span>
            <span className={styles.hint}>Shift-click another line to extend</span>
          </div>
          <pre className={styles.excerpt}>{draft.codeExcerpt}</pre>
          <textarea
            className={styles.input}
            value={body}
            autoFocus
            placeholder="Comment for the agent…"
            aria-label="Review comment"
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
              if (e.key === "Escape") onCancel();
            }}
          />
          <div className={styles.actions}>
            <Button variant="quiet" onClick={() => { setBody(""); onCancel(); }}>Cancel</Button>
            <Button variant="primary" disabled={body.trim() === ""} onClick={save}>Save comment</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
