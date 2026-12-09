import { useEffect } from "react";
import { selectActiveTurn, selectCheckpointTurns } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { revertLinkedChanges } from "../../lib/linkActions.ts";
import {
  findLinkedFile,
  linkedGroups,
  linkedKey,
  toDiffFile,
  type LinkedDiffGroup,
} from "../../lib/linkedDiff.ts";
import { useSelectedThread } from "../../state/hooks.ts";
import { useModel } from "../../state/model.ts";
import { useThreadDeviceLimit } from "../../state/deviceAccess.ts";
import { useUi } from "../../state/ui.ts";
import { ALL_CHANGES, isCommitSelection, pickFile, resolveSelection, selectTurn, useCommits, useTurnDiff, useVcs, commitSelection } from "../../state/vcs.ts";
import { Button } from "../ui/Button.tsx";
import { DiffHeader } from "./DiffHeader.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { FileList } from "./FileList.tsx";
import { uniqueByPath } from "../../lib/diffStats.ts";
import { MergeState } from "./MergeState.tsx";
import { ReviewCommentsBar } from "./ReviewCommentsBar.tsx";
import {
  addComment,
  fileDiffFingerprint,
  removeComment,
  toggleFileReviewed,
  updateComment,
  useReviewedMap,
  useThreadComments,
} from "../../state/reviewDrafts.ts";
import { newId } from "@tide/contracts";
import styles from "./ChangesTab.module.css";

const EMPTY = "No changes in this thread yet.";
const EMPTY_TURN = "No changes in this turn";

/** `[` / `]` walk the checkpointed turns, unless the user is typing. */
function useTurnStepper(onStep: (delta: number) => void): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "[" && event.key !== "]") return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      event.preventDefault();
      onStep(event.key === "]" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onStep]);
}

function ChangesFor({ thread }: { thread: Thread }) {
  // narrow slices: streaming assistant deltas mutate `messages`, not `turns` or `projects`
  useModel((s) => s.model.turns);
  useModel((s) => s.model.projects[thread.projectId]);
  const firstUserPrompt = useModel((s) => {
    const ids = s.model.threadMessages[thread.id];
    if (!ids) return "";
    for (const id of ids) {
      const m = s.model.messages[id];
      if (m?.role === "user") return m.text;
    }
    return "";
  });
  const model = useModel.getState().model;
  const explicit = useVcs((s) => s.selection[thread.id]);
  const collapsed = useUi((s) => s.fileListCollapsed);
  const toggleFileList = useUi((s) => s.toggleFileList);
  const picked = useVcs((s) => s.pickedFile[thread.id]);
  const commits = useCommits(thread.id).data?.commits;

  const turns = selectCheckpointTurns(model, thread.id);
  const selection = resolveSelection(model, thread.id, explicit);
  const running = selectActiveTurn(model, thread.id) !== undefined;
  const selectedTurn = selection && selection !== ALL_CHANGES && !isCommitSelection(selection) ? model.turns[selection] : undefined;

  const diff = useTurnDiff(thread.id, selection);

  useTurnStepper((delta) => {
    if (isCommitSelection(selection)) {
      // the list is newest first, so "next" (]) moves to a lower index
      const list = commits ?? [];
      const at = list.findIndex((c) => commitSelection(c.sha) === selection);
      const next = list[Math.min(list.length - 1, Math.max(0, at - delta))];
      if (next) selectTurn(thread.id, commitSelection(next.sha));
      return;
    }
    if (turns.length === 0) return;
    const at = turns.findIndex((t) => t.id === selection);
    const next = turns[Math.min(turns.length - 1, Math.max(0, (at === -1 ? turns.length - 1 : at) + delta))];
    if (next) selectTurn(thread.id, next.id);
  });

  const files = uniqueByPath(diff.data?.files ?? []);
  const linked = linkedGroups(diff.data);
  const firstLinked = linked[0]?.files[0];
  const fallbackKey =
    files[0]?.path ?? (firstLinked && linked[0] ? linkedKey(linked[0], firstLinked.path) : undefined);
  const known =
    picked !== undefined && (files.some((f) => f.path === picked) || findLinkedFile(linked, picked) !== undefined);
  const selectedKey = known ? picked : fallbackKey;
  const fromLink = selectedKey === undefined ? undefined : findLinkedFile(linked, selectedKey);
  const selectedFile = fromLink
    ? toDiffFile(fromLink.group, fromLink.file)
    : files.find((f) => f.path === selectedKey);

  const revertLimit = useThreadDeviceLimit(thread.id);
  const revertLinked = (group: LinkedDiffGroup): void => void revertLinkedChanges(thread.id, group.linkId);

  const threadComments = useThreadComments(thread.id);
  const reviewed = useReviewedMap(thread.id);
  const fingerprints = new Map<string, string>();
  for (const f of files) fingerprints.set(f.path, fileDiffFingerprint(f));
  for (const g of linked) {
    for (const f of g.files) fingerprints.set(linkedKey(g, f.path), fileDiffFingerprint(toDiffFile(g, f)));
  }
  const commentCounts: Record<string, number> = {};
  for (const c of threadComments) commentCounts[c.path] = (commentCounts[c.path] ?? 0) + 1;
  const review =
    selectedFile && !fromLink
      ? {
          comments: threadComments,
          onAddComment: (d: { startLine: number; endLine: number; codeExcerpt: string; body: string }) =>
            addComment(thread.id, { ...d, id: newId(), path: selectedFile.path, createdAt: Date.now() }),
          onUpdateComment: (id: string, body: string) => updateComment(thread.id, id, body),
          onRemoveComment: (id: string) => removeComment(thread.id, id),
        }
      : undefined;

  const nothing = files.length === 0 && linked.length === 0;

  if (turns.length === 0 && selection === undefined && (commits ?? []).length === 0) {
    return <p className={styles.empty}>{EMPTY}</p>;
  }

  return (
    <div className={styles.tab}>
      <DiffHeader
        thread={thread}
        model={model}
        turns={turns}
        selection={selection}
        onSelect={(next) => selectTurn(thread.id, next)}
        selectedTurn={selectedTurn}
        running={running}
        prompt={firstUserPrompt}
        diff={diff.data}
        file={selectedFile}
        onRefresh={diff.refresh}
      />
      <MergeState thread={thread} running={running} />
      {diff.error ? (
        <p className={styles.error}>
          {diff.error}
          <Button variant="quiet" onClick={diff.refresh}>
            Retry
          </Button>
        </p>
      ) : null}
      {diff.data && nothing && !diff.error ? (
        <p className={styles.empty}>{selectedTurn || isCommitSelection(selection) ? EMPTY_TURN : EMPTY}</p>
      ) : null}
      {nothing ? null : (
        <div className={styles.body}>
          <FileList
            files={files}
            linked={linked}
            selected={selectedKey}
            onSelect={(path) => pickFile(thread.id, path)}
            onRevertLinked={revertLinked}
            revertLimit={revertLimit}
            collapsed={collapsed}
            onToggle={toggleFileList}
            onToggleReviewed={(key) => {
              const fp = fingerprints.get(key);
              if (fp !== undefined) toggleFileReviewed(thread.id, key, fp);
            }}
            isReviewed={(key) => {
              const fp = fingerprints.get(key);
              return fp !== undefined && reviewed[key] === fp;
            }}
            commentCounts={commentCounts}
          />
          <DiffPane threadId={thread.id} diff={diff.data} file={selectedFile} {...(review ? { review } : {})} />
        </div>
      )}
      <ReviewCommentsBar thread={thread} onJump={(path) => pickFile(thread.id, path)} />
      {diff.loading && !diff.data ? <p className={styles.empty}>Loading changes…</p> : null}
    </div>
  );
}

export function ChangesTab() {
  const thread = useSelectedThread();
  if (!thread) return <p className={styles.empty}>{EMPTY}</p>;
  return <ChangesFor key={thread.id} thread={thread} />;
}
