import { create } from "zustand";
import type { DiffFile } from "@tide/contracts";

/** One inline review comment on a line range of a changed file, held until sent to the agent. */
export interface DiffReviewComment {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  codeExcerpt: string;
  body: string;
  createdAt: number;
}

interface ReviewState {
  comments: Record<string, DiffReviewComment[]>;
  /** per thread: file key → fingerprint of the diff the user marked reviewed */
  reviewed: Record<string, Record<string, string>>;
}

export const REVIEW_DRAFTS_KEY = "tide.reviewDrafts";
const EXCERPT_LINES = 8;

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

function load(): ReviewState {
  try {
    const raw = storage()?.getItem(REVIEW_DRAFTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ReviewState>;
      if (parsed && typeof parsed === "object") return { comments: parsed.comments ?? {}, reviewed: parsed.reviewed ?? {} };
    }
  } catch {
    /* corrupt or blocked storage: start empty */
  }
  return { comments: {}, reviewed: {} };
}

export const useReviewDrafts = create<ReviewState>(load);

useReviewDrafts.subscribe((state) => {
  try {
    storage()?.setItem(REVIEW_DRAFTS_KEY, JSON.stringify({ comments: state.comments, reviewed: state.reviewed }));
  } catch {
    /* quota or blocked: in-memory state still works */
  }
});

const NONE: DiffReviewComment[] = [];

export function useThreadComments(threadId: string): DiffReviewComment[] {
  return useReviewDrafts((s) => s.comments[threadId] ?? NONE);
}

export function addComment(threadId: string, comment: DiffReviewComment): void {
  useReviewDrafts.setState((s) => ({ comments: { ...s.comments, [threadId]: [...(s.comments[threadId] ?? []), comment] } }));
}

export function updateComment(threadId: string, id: string, body: string): void {
  useReviewDrafts.setState((s) => ({
    comments: { ...s.comments, [threadId]: (s.comments[threadId] ?? []).map((c) => (c.id === id ? { ...c, body } : c)) },
  }));
}

export function removeComment(threadId: string, id: string): void {
  useReviewDrafts.setState((s) => {
    const rest = (s.comments[threadId] ?? []).filter((c) => c.id !== id);
    const { [threadId]: _gone, ...others } = s.comments;
    return { comments: rest.length === 0 ? others : { ...others, [threadId]: rest } };
  });
}

export function clearComments(threadId: string): void {
  useReviewDrafts.setState((s) => {
    const { [threadId]: _gone, ...others } = s.comments;
    return { comments: others };
  });
}

/** First `EXCERPT_LINES` lines of a selection, with an ellipsis when clipped. */
export function clipExcerpt(text: string): string {
  const lines = text.split("\n");
  return lines.length <= EXCERPT_LINES ? text : `${lines.slice(0, EXCERPT_LINES).join("\n")}\n…`;
}

/** The comments as one markdown prompt, grouped by file, ordered by start line. */
export function formatReviewBatch(comments: DiffReviewComment[] | null | undefined): string {
  if (!comments || comments.length === 0) return "";
  const byPath = new Map<string, DiffReviewComment[]>();
  for (const c of comments) byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
  const blocks: string[] = [];
  for (const list of byPath.values()) {
    for (const c of [...list].sort((a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt)) {
      const range = c.endLine > c.startLine ? `L${c.startLine}-L${c.endLine}` : `L${c.startLine}`;
      const excerpt = clipExcerpt(c.codeExcerpt).split("\n").map((l) => `  ${l}`).join("\n");
      const body = c.body.trim().split("\n").map((l) => `  ${l}`).join("\n");
      blocks.push(`- \`${c.path}:${range}\`\n  \`\`\`\n${excerpt}\n  \`\`\`\n${body}`);
    }
  }
  return `Please address these review comments:\n\n${blocks.join("\n\n")}\n`;
}

/** Cheap deterministic hash (FNV-1a) of what the reviewer saw; changes whenever the diff does. */
export function fileDiffFingerprint(file: DiffFile): string {
  const text = `${file.status}:${file.additions}:${file.deletions}:${file.patch ?? ""}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function isFileReviewed(threadId: string, key: string, fingerprint: string): boolean {
  return useReviewDrafts.getState().reviewed[threadId]?.[key] === fingerprint;
}

export function toggleFileReviewed(threadId: string, key: string, fingerprint: string): void {
  useReviewDrafts.setState((s) => {
    const mine = { ...(s.reviewed[threadId] ?? {}) };
    if (mine[key] === fingerprint) delete mine[key];
    else mine[key] = fingerprint;
    return { reviewed: { ...s.reviewed, [threadId]: mine } };
  });
}

/** Reactive map of key → fingerprint for one thread. */
export function useReviewedMap(threadId: string): Record<string, string> {
  return useReviewDrafts((s) => s.reviewed[threadId] ?? EMPTY_MAP);
}
const EMPTY_MAP: Record<string, string> = {};

/** Test seam. */
export function resetReviewDrafts(): void {
  useReviewDrafts.setState({ comments: {}, reviewed: {} });
}
