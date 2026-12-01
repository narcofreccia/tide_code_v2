import { useEffect, useState } from "react";
import { selectThreadMessages } from "@tide/client";
import type { DiffResult, Thread } from "@tide/contracts";
import { formatUsd } from "../../lib/glassBox.ts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { threadStateKey, threadStateLabel } from "../../lib/vocab.ts";
import { useBackgroundAgentCount, useBackgroundShellCount } from "../../state/hooks.ts";
import { call, useModel } from "../../state/model.ts";
import { useProvidersSnapshot } from "../../state/providers.ts";
import { threadHarnessLabel } from "../../lib/vocab.ts";
import { useUi } from "../../state/ui.ts";
import { CHANGES_TAB, setActiveTab } from "../../state/workbench.ts";
import { Button } from "../ui/Button.tsx";
import { Pill } from "../ui/Pill.tsx";
import { ThreadGlyph } from "../ui/StatusGlyph.tsx";
import styles from "./CompareView.module.css";

const TOP_FILES = 4;
const EXCERPT = 600;

/** The diff summary refreshes when the thread settles or changes; a running thread is read once, not on every tick. */
function useDiffSummary(thread: Thread): { diff: DiffResult | undefined; error: string | undefined } {
  const [diff, setDiff] = useState<DiffResult | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const key = thread.status === "running" ? "running" : `${thread.status}:${thread.updatedAt}`;
  useEffect(() => {
    let alive = true;
    call("vcs.threadDiff", { threadId: thread.id })
      .then((result) => {
        if (!alive) return;
        setDiff(result);
        setError(undefined);
      })
      .catch((e: unknown) => {
        if (alive) setError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [thread.id, key]);
  return { diff, error };
}

function excerptOf(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > EXCERPT ? `${trimmed.slice(0, EXCERPT)}…` : trimmed;
}

/** One contender of a race: harness, live state, cost, diff summary, last answer, and the actions. */
export function CompareColumn({ thread, onPick }: { thread: Thread; onPick: () => void }) {
  const providers = useProvidersSnapshot();
  const background = useBackgroundAgentCount(thread.id);
  const shells = useBackgroundShellCount(thread.id);
  const limits = useModel((s) => s.model.limits);
  const now = Date.now();
  const state = threadStateKey(thread, now, background);
  const word = threadStateLabel(thread, now, background, limits === undefined ? undefined : { limits }, shells);
  const last = useModel((s) => {
    const messages = selectThreadMessages(s.model, thread.id).filter((m) => m.role === "assistant");
    return messages[messages.length - 1]?.text;
  });
  const { diff, error } = useDiffSummary(thread);
  const files = diff?.files ?? [];
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const open = (): void => useUi.getState().selectThread(thread.id);
  const viewDiff = (): void => {
    const ui = useUi.getState();
    ui.selectThread(thread.id);
    ui.setFocusMode("split");
    setActiveTab(thread.id, CHANGES_TAB);
  };
  return (
    <section className={styles.column} aria-label={thread.title} data-state={state}>
      <header className={styles.colHead}>
        <ThreadGlyph thread={thread} />
        <span className={styles.word}>{word}</span>
        <Pill tone="accent" size="sm">
          {threadHarnessLabel(providers, thread)}
        </Pill>
        {thread.model === undefined ? null : (
          <Pill size="sm">{thread.model}</Pill>
        )}
        <span className={styles.cost}>{thread.totalCostUsd === undefined ? "—" : formatUsd(thread.totalCostUsd)}</span>
      </header>
      {thread.branch === undefined ? null : <code className={styles.branch}>{thread.branch}</code>}
      <div className={styles.diff} aria-label="Diff summary">
        {error !== undefined ? (
          <span className={styles.note}>Diff unavailable: {error}</span>
        ) : diff === undefined ? (
          <span className={styles.note}>Reading changes…</span>
        ) : files.length === 0 ? (
          <span className={styles.note}>No file changes yet</span>
        ) : (
          <>
            <span className={styles.stats}>
              {files.length} {files.length === 1 ? "file" : "files"}{" "}
              <span className={styles.add}>+{additions}</span> <span className={styles.del}>−{deletions}</span>
            </span>
            <ul className={styles.files}>
              {files.slice(0, TOP_FILES).map((f) => (
                <li key={f.path} title={f.path}>
                  {f.path}
                </li>
              ))}
              {files.length > TOP_FILES ? <li className={styles.note}>+{files.length - TOP_FILES} more</li> : null}
            </ul>
          </>
        )}
      </div>
      <div className={styles.answer}>
        {last !== undefined && last.trim() !== "" ? (
          <p>{excerptOf(last)}</p>
        ) : thread.status === "error" ? (
          <p className={styles.note}>This contender hit an error before answering.</p>
        ) : (
          <p className={styles.note}>Waiting for an answer…</p>
        )}
      </div>
      <footer className={styles.actions}>
        <Button variant="quiet" onClick={open}>
          Open thread
        </Button>
        <Button variant="quiet" onClick={viewDiff}>
          View diff
        </Button>
        <Button variant="primary" onClick={onPick}>
          Pick winner
        </Button>
      </footer>
    </section>
  );
}
