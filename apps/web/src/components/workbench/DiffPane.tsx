import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type { DiffFile, DiffResult } from "@tide/contracts";
import { call } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import { parseUnifiedDiff, type DiffLine } from "../../lib/diff.ts";
import { diffView } from "./diffSides.ts";
import { clipExcerpt } from "../../state/reviewDrafts.ts";
import { ReviewCommentStrip, type CommentDraft, type CommentHandlers } from "./ReviewCommentStrip.tsx";
import styles from "./DiffPane.module.css";

/** Monaco is ~MBs; it must never land in the shell chunk. */
const MonacoDiff = lazy(async () => ({ default: (await import("./monaco/MonacoDiff.tsx")).MonacoDiff }));

/** Coloured unified patch — the fallback when Monaco has nothing to diff. */
export function PatchView({ patch }: { patch: string }) {
  return <LinesView lines={parseUnifiedDiff(patch)} />;
}

function LinesView({
  lines,
  path,
  review,
}: {
  lines: DiffLine[];
  path?: string;
  review?: CommentHandlers | undefined;
}) {
  const [draft, setDraft] = useState<CommentDraft | undefined>(undefined);
  const anchor = useRef<number | undefined>(undefined);
  const reviewing = review?.onAddComment !== undefined && path !== undefined;
  const fileComments = (review?.comments ?? []).filter((c) => c.path === path);
  const pick = (n: number, shift: boolean): void => {
    const from = shift && anchor.current !== undefined ? anchor.current : n;
    anchor.current = from;
    const start = Math.min(from, n);
    const end = Math.max(from, n);
    const text = lines.slice(start - 1, end).map((l) => l.text.slice(1)).join("\n");
    setDraft({ startLine: start, endLine: end, codeExcerpt: clipExcerpt(text) });
  };
  const commented = (n: number): boolean => fileComments.some((c) => n >= c.startLine && n <= c.endLine);
  const pre = (
    <pre className={styles.patch} data-testid="patch-view">
      {lines.map((line, i) => (
        <span key={i} className={styles[line.kind]}>
          {reviewing ? (
            <button
              type="button"
              className={`${styles.lineNo} ${commented(i + 1) ? styles.lineNoOn : ""}`}
              aria-label={`Comment on line ${i + 1}`}
              onClick={(e) => pick(i + 1, e.shiftKey)}
            >
              {i + 1}
            </button>
          ) : null}
          {line.text || " "}
          {"\n"}
        </span>
      ))}
    </pre>
  );
  if (!reviewing || review === undefined) return pre;
  return (
    <div className={styles.linesWrap}>
      {pre}
      <ReviewCommentStrip
        draft={draft}
        onCancel={() => setDraft(undefined)}
        fileComments={fileComments}
        handlers={{
          ...review,
          onAddComment: (d) => {
            review.onAddComment?.(d);
            setDraft(undefined);
          },
        }}
      />
    </div>
  );
}

interface Sides {
  original: string;
  modified: string;
}

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ok"; sides: Sides };

async function fileAt(threadId: string, ref: string, path: string): Promise<string | undefined> {
  const result = await call("vcs.fileAt", { threadId, ref, path });
  if (result.binary || result.missing) return undefined;
  return result.content ?? "";
}

/** Full contents on both sides; `undefined` on a side means "nothing to show". */
function useSides(threadId: string, diff: DiffResult, file: DiffFile): Load {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const key = `${threadId}|${diff.base}|${diff.head}|${file.path}|${file.status}`;

  useEffect(() => {
    let alive = true;
    setLoad({ state: "loading" });
    const oldPath = file.oldPath ?? file.path;
    Promise.all([
      file.status === "added" ? Promise.resolve("") : fileAt(threadId, diff.base, oldPath),
      file.status === "deleted" ? Promise.resolve("") : fileAt(threadId, diff.head, file.path),
    ])
      .then(([original, modified]) => {
        if (!alive) return;
        if (original === undefined || modified === undefined) {
          setLoad({ state: "error", message: "file not available at one of the refs" });
          return;
        }
        setLoad({ state: "ok", sides: { original, modified } });
      })
      .catch((error: unknown) => {
        if (alive) setLoad({ state: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      alive = false;
    };
  }, [key]);

  return load;
}

function Fallback({ file, reason }: { file: DiffFile; reason: string }) {
  if (file.patch) return <PatchView patch={file.patch} />;
  return <p className={styles.note}>{reason}</p>;
}

function FileDiff({
  threadId,
  diff,
  file,
  review,
}: {
  threadId: string;
  diff: DiffResult;
  file: DiffFile;
  review?: CommentHandlers | undefined;
}) {
  const sideBySide = useUi((s) => s.diffSideBySide);
  const load = useSides(threadId, diff, file);

  if (file.binary) return <Fallback file={file} reason="Binary file — no textual diff." />;
  if (load.state === "loading") return <p className={styles.note}>Loading diff…</p>;
  if (load.state === "error") return <Fallback file={file} reason={`Could not load file contents: ${load.message}`} />;

  const view = diffView(file, load.sides.original, load.sides.modified);
  if (view.kind === "oneSided") return <LinesView lines={view.lines} path={file.path} review={review} />;

  return (
    <div className={styles.editor}>
      <Suspense fallback={<p className={styles.note}>Loading editor…</p>}>
        <MonacoDiff
          path={file.path}
          original={view.original}
          modified={view.modified}
          sideBySide={sideBySide}
          {...(review?.onAddComment
            ? {
                comments: review.comments ?? [],
                onAddComment: review.onAddComment,
                ...(review.onUpdateComment ? { onUpdateComment: review.onUpdateComment } : {}),
                ...(review.onRemoveComment ? { onRemoveComment: review.onRemoveComment } : {}),
              }
            : {})}
        />
      </Suspense>
    </div>
  );
}

/** Right side of the Changes tab: the selected file's diff, read-only in P2. */
export function DiffPane({
  threadId,
  diff,
  file,
  review,
}: {
  threadId: string;
  diff: DiffResult | undefined;
  file: DiffFile | undefined;
  /** absent = read-only diff, no inline comments */
  review?: CommentHandlers;
}) {
  if (!diff || !file) return <p className={styles.note}>Select a file to see its diff.</p>;
  return (
    <div className={styles.pane}>
      <div className={styles.path} title={file.path}>
        {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ` : ""}
        {file.path}
      </div>
      <FileDiff threadId={threadId} diff={diff} file={file} review={review} />
    </div>
  );
}
