import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { IssueDetail } from "@tide/contracts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { relativeTime } from "../../lib/relativeTime.ts";
import { call } from "../../state/model.ts";
import { useProviderRoster } from "../../state/providers.ts";
import { showToast } from "../../state/toast.ts";
import { MarkdownLink, markdownUrlTransform } from "../thread/MarkdownLink.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pill } from "../ui/Pill.tsx";
import type { IssueEntry } from "./issueData.ts";
import { startIssueInWorktree } from "./startIssue.ts";
import type { Load } from "./usePrDetail.ts";
import styles from "./PrDetail.module.css";

/** `issues.detail` for the open issue, routed to its environment. */
function useIssueDetail(entry: IssueEntry): Load<IssueDetail> {
  const [load, setLoad] = useState<Load<IssueDetail>>({ state: "loading" });
  const { projectId, envId } = entry;
  const number = entry.issue.number;
  useEffect(() => {
    let alive = true;
    const params = { projectId, number };
    (envId === undefined ? call("issues.detail", params) : call("issues.detail", params, { envId }))
      .then((data) => alive && setLoad({ state: "ok", data }))
      .catch((error: unknown) => alive && setLoad({ state: "error", message: errorText(error) }));
    return () => {
      alive = false;
    };
  }, [projectId, number, envId]);
  return load;
}

/** The open issue: body, comments, and "Start in worktree" that seeds a new thread. */
export function IssueDetailPane({ entry, onClose }: { entry: IssueEntry; onClose: () => void }) {
  const load = useIssueDetail(entry);
  const [starting, setStarting] = useState(false);
  useProviderRoster();
  const issue = load.state === "ok" ? load.data.issue : entry.issue;
  const body = load.state === "ok" ? load.data.body : undefined;
  const comments = load.state === "ok" ? load.data.comments : [];

  const start = (): void => {
    setStarting(true);
    startIssueInWorktree(entry, body)
      .catch((error: unknown) => showToast(`Could not start the thread: ${errorText(error)}`))
      .finally(() => setStarting(false));
  };

  return (
    <section className={styles.pane} aria-label={`Issue #${issue.number}`}>
      <header className={styles.header}>
        <Button variant="quiet" onClick={onClose} aria-label="Close issue" title="Back to the list">
          <Icon name="chevronRight" className={styles.back ?? ""} />
        </Button>
        <h3 className={styles.title}>
          <span className={styles.number}>#{issue.number}</span> {issue.title}
        </h3>
        <Pill tone={issue.state === "open" ? "ok" : "muted"}>{issue.state}</Pill>
      </header>
      <p className={styles.sub}>
        {issue.repo ? `${issue.repo} · ` : ""}
        {issue.author ? `@${issue.author} · ` : ""}
        updated {relativeTime(issue.updatedAt)}
        {(issue.labels ?? []).length > 0 ? ` · ${(issue.labels ?? []).map((l) => l.name).join(", ")}` : ""}
      </p>
      <div className={styles.links}>
        <Button variant="primary" disabled={starting} onClick={start}>
          Start in worktree
        </Button>
        <a className={styles.external} href={issue.url} target="_blank" rel="noreferrer">
          Open on GitHub
          <Icon name="external" size={12} />
        </a>
      </div>
      <div className={styles.body}>
        {load.state === "error" ? <p className={styles.error}>Could not load the issue: {load.message}</p> : null}
        {load.state === "loading" ? <p className={styles.note}>Loading…</p> : null}
        {load.state === "ok" ? (
          body?.trim() ? (
            <div className={styles.markdown}>
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: MarkdownLink }} urlTransform={markdownUrlTransform}>
                {body}
              </ReactMarkdown>
            </div>
          ) : (
            <p className={styles.note}>No description.</p>
          )
        ) : null}
        {comments.length > 0 ? <h4 className={styles.section}>Comments · {comments.length}</h4> : null}
        <ul className={styles.commentList}>
          {comments.map((c) => (
            <li key={c.id} className={styles.comment}>
              <div className={styles.commentHead}>
                <span className={styles.author}>@{c.author}</span>
                <span className={styles.when}>{relativeTime(c.createdAt)}</span>
              </div>
              <div className={styles.markdown}>
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: MarkdownLink }} urlTransform={markdownUrlTransform}>
                  {c.body}
                </ReactMarkdown>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
