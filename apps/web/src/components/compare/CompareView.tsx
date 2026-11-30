import { useMemo, useState } from "react";
import { selectCompareGroup } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { archiveThread } from "../../lib/threadActions.ts";
import { useModel } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { CompareColumn } from "./CompareColumn.tsx";
import styles from "./CompareView.module.css";

/** Side-by-side view of one Compare Harnesses race: same prompt, N worktrees, one winner. */
export function CompareView({ groupId }: { groupId: string }) {
  const model = useModel((s) => s.model);
  const threads = useMemo(() => selectCompareGroup(model, groupId), [model, groupId]);
  const [winner, setWinner] = useState<Thread | undefined>(undefined);
  const project = useModel((s) => {
    const first = threads[0];
    return first === undefined ? undefined : s.model.projects[first.projectId]?.title;
  });
  const prompt = useMemo(() => {
    const first = threads[0];
    if (first === undefined) return undefined;
    const ids = model.threadMessages[first.id] ?? [];
    return ids.map((id) => model.messages[id]).find((m) => m?.role === "user")?.text;
  }, [model, threads]);
  const siblings = winner === undefined ? [] : threads.filter((t) => t.id !== winner.id);
  const confirm = (): void => {
    if (winner === undefined) return;
    for (const sibling of siblings) archiveThread(sibling.id);
    setWinner(undefined);
    useUi.getState().selectThread(winner.id);
  };
  return (
    <div className={styles.view}>
      <header className={styles.head}>
        <Button variant="quiet" aria-label="Back to Mission Control" onClick={() => useUi.getState().showMission()}>
          ← Back
        </Button>
        <h1 className={styles.title}>Compare · {threads.length} contenders</h1>
        {project === undefined ? null : <span className={styles.project}>{project}</span>}
        {prompt === undefined ? null : (
          <p className={styles.prompt} title={prompt}>
            {prompt}
          </p>
        )}
      </header>
      {threads.length === 0 ? (
        <p className={styles.empty}>This comparison has no live contenders.</p>
      ) : (
        <div className={styles.grid} data-count={threads.length}>
          {threads.map((thread) => (
            <CompareColumn key={thread.id} thread={thread} onPick={() => setWinner(thread)} />
          ))}
        </div>
      )}
      {winner === undefined ? null : (
        <ConfirmDialog
          title={`Pick “${winner.title}” as the winner?`}
          body={
            siblings.length === 0
              ? "It is the only contender left; it opens as a normal thread."
              : `Archives the other ${siblings.length} ${siblings.length === 1 ? "contender" : "contenders"} and their worktrees, then opens the winner.`
          }
          confirmLabel="Pick winner"
          onConfirm={confirm}
          onCancel={() => setWinner(undefined)}
        />
      )}
    </div>
  );
}
