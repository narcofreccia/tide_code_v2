import { createContext, useContext, type AnchorHTMLAttributes, type HTMLAttributes } from "react";
import { envOpt, envSshHost, isLocalEnv } from "../fleet/envView.ts";
import { editorUrl, launchEditorUrl, type EditorApp } from "../../lib/openInEditor.ts";
import {
  isBareFileLineRef,
  parseFileLink,
  relativeToRoot,
  resolveCodePath,
  resolveExplicitLink,
  type ParsedFileLink,
  type ResolvedRepoTarget,
} from "../../lib/markdownPaths.ts";
import { deviceLimitOf } from "../../state/deviceAccess.ts";
import { envOfThread, useEnvironments } from "../../state/environments.ts";
import { useFiles } from "../../state/files.ts";
import { call, useModel } from "../../state/model.ts";
import { showToast } from "../../state/toast.ts";
import { useUi } from "../../state/ui.ts";
import { openFileTab, setQuickOpen } from "../../state/workbench.ts";
import { revealInTree } from "../workbench/tree/revealInTree.ts";
import { InCodeBlock } from "./VisualBlocks.tsx";
import { Icon } from "../ui/Icon.tsx";
import { GH_REF_SCHEME, githubRepoOf, parseGithubUrl } from "./remarkPrLinks.ts";
import styles from "./MarkdownChips.module.css";

export { parseFileLink, relativeToRoot, type ParsedFileLink } from "../../lib/markdownPaths.ts";

/** Owning thread id for markdown links & clickable inline-code paths (fallback: active thread). */
export const MarkdownThreadContext = createContext<string | undefined>(undefined);

/** True inside a rendered `<a>` so nested inline `<code>` never emits nested links. */
const InLinkContext = createContext(false);

const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "file", "vscode", "cursor"]);

/**
 * Custom `urlTransform` for `react-markdown`: keeps `file:` and editor links intact (the
 * default `react-markdown` sanitizer wipes `file:` to `""`, turning them into `<a href="">`
 * links that reload the SPA) while still blocking `javascript:`, `vbscript:`, `data:`, etc.
 */
export function markdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return trimmed;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) return trimmed; // relative or bare path
  const scheme = schemeMatch[1]!.toLowerCase();
  // Windows drive letter like `C:\...` or `C:/...`
  if (scheme.length === 1 && /^[a-zA-Z]:[\\/]/.test(trimmed)) return trimmed;
  // Bare filename with colon line number like `SubtitlesSheet.tsx:14-22`
  if (isBareFileLineRef(trimmed)) return trimmed;
  // `#123` placeholders from remarkPrLinks, resolved against the thread's repo by MarkdownLink
  if (trimmed.startsWith(GH_REF_SCHEME)) return trimmed;
  return ALLOWED_SCHEMES.has(scheme) ? trimmed : "";
}

function editorFileUrl(app: EditorApp, file: ParsedFileLink, local: boolean, sshHost?: string): string | undefined {
  const base = editorUrl(app, { path: file.path, local, sshHost });
  if (!base) return undefined;
  if (file.line === undefined) return base;
  return `${base}:${file.line}${file.column !== undefined ? `:${file.column}` : ""}`;
}

async function openExternalHttp(url: string, threadId?: string): Promise<void> {
  const state = useEnvironments.getState();
  const envId = threadId === undefined ? state.primaryId : (envOfThread(threadId) ?? state.primaryId);
  if (isLocalEnv(envId, state) && deviceLimitOf(envId) === undefined) {
    try {
      const result = await call("workspace.openExternal", { url }, envOpt(envId));
      if (result.ok) return;
    } catch {
      // fall through to browser window.open
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

async function openExternalFile(file: ParsedFileLink, threadId?: string): Promise<void> {
  const state = useEnvironments.getState();
  const envId = threadId === undefined ? state.primaryId : (envOfThread(threadId) ?? state.primaryId);
  const local = isLocalEnv(envId, state);
  const sshHost = envSshHost(envId, state);

  if (local && deviceLimitOf(envId) === undefined) {
    const apps: EditorApp[] = ["vscode", "cursor"];
    let lastError: string | undefined;
    for (const app of apps) {
      const url = editorFileUrl(app, file, true);
      if (!url) continue;
      try {
        const result = await call("workspace.openExternal", { url }, envOpt(envId));
        if (result.ok) return;
        lastError = result.error;
        if (lastError !== undefined && !/not installed|no handler|not found|-10814/i.test(lastError)) break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    try {
      await navigator.clipboard?.writeText(file.path);
      showToast(`Path copied (no external editor handled it): ${file.path}`);
    } catch {
      showToast(lastError ?? `Could not open ${file.path}`);
    }
    return;
  }

  const url = editorFileUrl("vscode", file, local, sshHost);
  if (url) {
    await launchEditorUrl(url, threadId ? { threadId } : {});
    return;
  }
  try {
    await navigator.clipboard?.writeText(file.path);
    showToast(`Copied path: ${file.path}`);
  } catch {
    showToast(`File is outside the workspace: ${file.path}`);
  }
}

function revealDirectory(threadId: string, dir: string): void {
  const ui = useUi.getState();
  if (ui.focusMode === "thread") ui.setFocusMode("split");
  revealInTree(threadId, dir);
}

function shouldProbeDirectory(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base === "") return false;
  if (base.startsWith(".")) return !/\.[a-zA-Z0-9]+$/.test(base.slice(1));
  return !base.includes(".");
}

/** Opens a resolved repo file, reveals a directory in the tree, launches QuickOpen, or opens externally. */
export async function openResolvedTarget(target: ResolvedRepoTarget, threadId?: string): Promise<void> {
  const ui = useUi.getState();
  const activeThreadId = threadId ?? ui.selectedThreadId ?? undefined;

  if (target.kind === "external") {
    await openExternalFile(target.file, activeThreadId);
    return;
  }
  if (!activeThreadId) return;

  if (target.kind === "dir") {
    revealDirectory(activeThreadId, target.path);
    return;
  }

  if (target.kind === "ambiguous") {
    setQuickOpen(true, target.query);
    return;
  }

  // Unindexed dot-names / extensionless paths (e.g. `android/.gradle` without trailing `/`) may be directories.
  if (target.unindexed && shouldProbeDirectory(target.path)) {
    try {
      const listed = await call("fs.list", { threadId: activeThreadId, path: target.path });
      if (Array.isArray(listed?.entries)) {
        revealDirectory(activeThreadId, target.path);
        return;
      }
    } catch {
      // Not a directory (or not mocked in tests): proceed to open as a file.
    }
  }

  openFileTab(activeThreadId, target.path, {
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.column !== undefined ? { column: target.column } : {}),
  });
  if (ui.focusMode === "thread") ui.setFocusMode("split");
}

/** Handles clicks on any markdown link without ever reloading or navigating the Tide view. */
export async function openMarkdownHref(href: string | undefined, threadId?: string): Promise<void> {
  if (!href) return;
  const trimmed = href.trim();
  if (trimmed === "") return;

  if (trimmed.startsWith("#")) {
    const target = document.getElementById(trimmed.slice(1));
    target?.scrollIntoView?.({ behavior: "smooth" });
    return;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    await openExternalHttp(trimmed, threadId);
    return;
  }

  if (/^(?:vscode|cursor):\/\//i.test(trimmed)) {
    await launchEditorUrl(trimmed, threadId ? { threadId } : {});
    return;
  }

  if (/^mailto:/i.test(trimmed)) {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return;
  }

  const file = parseFileLink(trimmed);
  if (!file) return;

  const ui = useUi.getState();
  const activeThreadId = threadId ?? ui.selectedThreadId ?? undefined;
  const model = useModel.getState().model;
  const thread = activeThreadId ? model.threads[activeThreadId] : undefined;
  const project = thread ? model.projects[thread.projectId] : undefined;
  const index = activeThreadId ? useFiles.getState().indexes[activeThreadId]?.data : undefined;

  const resolved = resolveExplicitLink(file, index, {
    worktreePath: thread?.worktreePath,
    rootPath: project?.rootPath,
  });
  await openResolvedTarget(resolved, activeThreadId);
}

/** The GitHub `owner/name` of the thread's project, when its origin is on GitHub. */
function useGithubRepo(threadId: string | undefined): { owner: string; repo: string } | undefined {
  const selected = useUi((s) => s.selectedThreadId);
  const id = threadId ?? selected ?? undefined;
  const remote = useModel((s) => {
    const thread = id === undefined ? undefined : s.model.threads[id];
    return thread === undefined ? undefined : s.model.projects[thread.projectId]?.repo?.remoteUrl;
  });
  return githubRepoOf(remote);
}

/** `[octocat] #48486`: a PR or issue reference, opened in the browser. */
function GithubBadge({ url, text, title, threadId }: { url: string; text: React.ReactNode; title: string; threadId: string | undefined }) {
  return (
    <a
      href={url}
      title={title}
      className={styles.gh}
      data-gh-ref=""
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void openMarkdownHref(url, threadId);
      }}
    >
      <Icon name="github" size={12} className={styles.ghIcon} />
      <span>{text}</span>
    </a>
  );
}

/** A `tide-gh:N` placeholder: a badge on a GitHub project, the plain `#N` text elsewhere. */
function GithubRef({ number, threadId }: { number: string; threadId: string | undefined }) {
  const repo = useGithubRepo(threadId);
  if (repo === undefined) return <>#{number}</>;
  // GitHub redirects /issues/N to /pull/N when N is a pull request
  const url = `https://github.com/${repo.owner}/${repo.repo}/issues/${number}`;
  return <GithubBadge url={url} text={`#${number}`} title={`${repo.owner}/${repo.repo}#${number}`} threadId={threadId} />;
}

/** An explicit github.com PR/issue URL; a bare autolink reads `#N` (`owner/name#N` for another repo). */
function GithubUrlLink({ href, children, threadId }: { href: string; children: React.ReactNode; threadId: string | undefined }) {
  const ref = parseGithubUrl(href)!;
  const repo = useGithubRepo(threadId);
  const same = repo !== undefined && repo.owner.toLowerCase() === ref.owner.toLowerCase() && repo.repo.toLowerCase() === ref.repo.toLowerCase();
  const autolink = typeof children === "string" ? children.trim() === href.trim() : Array.isArray(children) && children.join("").trim() === href.trim();
  const short = same ? `#${ref.number}` : `${ref.owner}/${ref.repo}#${ref.number}`;
  return <GithubBadge url={href} text={autolink ? short : children} title={href} threadId={threadId} />;
}

/** Safe markdown `<a>` renderer: opens in-repo files in the Workbench, external files/URLs cleanly without reloading Tide. */
export function MarkdownLink({
  href,
  children,
  title,
  node: _node,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  const threadId = useContext(MarkdownThreadContext);
  if (typeof href === "string" && href.startsWith(GH_REF_SCHEME)) return <GithubRef number={href.slice(GH_REF_SCHEME.length)} threadId={threadId} />;
  if (typeof href === "string" && parseGithubUrl(href) !== undefined) {
    return (
      <GithubUrlLink href={href} threadId={threadId}>
        {children}
      </GithubUrlLink>
    );
  }
  const isHttp = typeof href === "string" && /^https?:\/\//i.test(href.trim());
  const resolvedHref = href && href.trim() !== "" ? href : undefined;
  return (
    <a
      {...rest}
      href={resolvedHref ?? "#"}
      title={title ?? resolvedHref}
      {...(isHttp ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      onClick={(event) => {
        event.preventDefault();
        if (resolvedHref) void openMarkdownHref(resolvedHref, threadId);
      }}
    >
      <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
    </a>
  );
}

function codeText(children: React.ReactNode): string | undefined {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.every((c) => typeof c === "string")) return children.join("");
  return undefined;
}

function targetTitle(target: ResolvedRepoTarget): string {
  switch (target.kind) {
    case "file":
      return `Open ${target.path}${target.line !== undefined ? `:${target.line}` : ""}`;
    case "dir":
      return `Reveal ${target.path} in file tree`;
    case "ambiguous":
      return `Open ${target.query} (${target.candidates.length} matches)`;
    case "external":
      return `Open ${target.file.path}`;
  }
}

function targetHref(target: ResolvedRepoTarget): string {
  switch (target.kind) {
    case "file":
      return `${target.path}${target.line !== undefined ? `#L${target.line}` : ""}`;
    case "dir":
      return `${target.path}/`;
    case "ambiguous":
      return target.query;
    case "external":
      return target.file.path;
  }
}

/**
 * Inline `<code>` renderer: turns verified repo file & directory references into clickable links
 * while leaving fenced code blocks, nested link code, package names, and code identifiers untouched.
 */
export function MarkdownCode({
  children,
  className,
  node: _node,
  ...rest
}: HTMLAttributes<HTMLElement> & { node?: unknown }) {
  const inCodeBlock = useContext(InCodeBlock);
  const inLink = useContext(InLinkContext);
  const contextThreadId = useContext(MarkdownThreadContext);
  const selectedThreadId = useUi((s) => s.selectedThreadId);
  const threadId = contextThreadId ?? selectedThreadId ?? undefined;
  const index = useFiles((s) => (threadId ? s.indexes[threadId]?.data : undefined));
  const worktreePath = useModel((s) => (threadId ? s.model.threads[threadId]?.worktreePath : undefined));
  const rootPath = useModel((s) => {
    if (!threadId) return undefined;
    const thread = s.model.threads[threadId];
    return thread ? s.model.projects[thread.projectId]?.rootPath : undefined;
  });

  if (inCodeBlock || inLink || (typeof className === "string" && /\blanguage-/.test(className))) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  }

  const raw = codeText(children);
  const target = raw === undefined ? undefined : resolveCodePath(raw, index, { worktreePath, rootPath });
  if (!target) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  }

  const chip = target.kind === "dir" ? "dir" : target.kind === "file" ? "file" : undefined;
  return (
    <a
      href={targetHref(target)}
      title={targetTitle(target)}
      data-code-link=""
      data-chip={chip}
      className={chip === undefined ? undefined : styles.chip}
      draggable={false}
      onClick={(event) => {
        event.preventDefault();
        if ((window.getSelection?.()?.toString() ?? "") !== "") return;
        void openResolvedTarget(target, threadId);
      }}
    >
      {chip === undefined ? null : <Icon name={chip === "dir" ? "folder" : "file"} size={12} className={styles.chipIcon} />}
      <code className={className} {...rest}>
        {children}
      </code>
    </a>
  );
}
