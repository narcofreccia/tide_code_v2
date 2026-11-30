import { beforeEach, describe, expect, it } from "vitest";
import type { DiffFile } from "@tide/contracts";
import {
  REVIEW_DRAFTS_KEY,
  addComment,
  clearComments,
  fileDiffFingerprint,
  formatReviewBatch,
  isFileReviewed,
  removeComment,
  resetReviewDrafts,
  toggleFileReviewed,
  updateComment,
  useReviewDrafts,
  type DiffReviewComment,
} from "./reviewDrafts.ts";

const c = (id: string, over: Partial<DiffReviewComment> = {}): DiffReviewComment => ({
  id,
  path: "src/foo.ts",
  startLine: 12,
  endLine: 18,
  codeExcerpt: "const a = 1;",
  body: "Handle null input here.",
  createdAt: 1,
  ...over,
});

beforeEach(() => {
  sessionStorage.clear();
  resetReviewDrafts();
});

describe("review comments", () => {
  it("adds, updates, removes and clears per thread", () => {
    addComment("t1", c("a"));
    addComment("t1", c("b"));
    addComment("t2", c("z"));
    updateComment("t1", "a", "new body");
    expect(useReviewDrafts.getState().comments.t1?.[0]?.body).toBe("new body");
    removeComment("t1", "a");
    expect(useReviewDrafts.getState().comments.t1?.map((x) => x.id)).toEqual(["b"]);
    clearComments("t1");
    expect(useReviewDrafts.getState().comments.t1).toBeUndefined();
    expect(useReviewDrafts.getState().comments.t2).toHaveLength(1);
  });

  it("persists to sessionStorage", () => {
    addComment("t1", c("a"));
    const stored = JSON.parse(sessionStorage.getItem(REVIEW_DRAFTS_KEY) ?? "{}");
    expect(stored.comments.t1[0].id).toBe("a");
  });
});

describe("formatReviewBatch", () => {
  it("is empty for no comments or null", () => {
    expect(formatReviewBatch([])).toBe("");
    expect(formatReviewBatch(null)).toBe("");
  });

  it("groups by file, orders by line and clips the excerpt", () => {
    const long = Array.from({ length: 12 }, (_, i) => `line${i}`).join("\n");
    const out = formatReviewBatch([
      c("b", { startLine: 40, endLine: 40, body: "second" }),
      c("x", { path: "src/bar.ts", startLine: 1, endLine: 2 }),
      c("a", { codeExcerpt: long }),
    ]);
    expect(out.startsWith("Please address these review comments:")).toBe(true);
    expect(out).toContain("`src/foo.ts:L12-L18`");
    expect(out).toContain("`src/foo.ts:L40`");
    expect(out.indexOf("L12-L18")).toBeLessThan(out.indexOf("L40"));
    expect(out.indexOf("src/foo.ts:L40")).toBeLessThan(out.indexOf("src/bar.ts"));
    expect(out).toContain("line7");
    expect(out).not.toContain("line8");
    expect(out).toContain("Handle null input here.");
  });
});

describe("reviewed files", () => {
  const file: DiffFile = { path: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@\n-a\n+b" };

  it("clears automatically when the diff changes", () => {
    const fp = fileDiffFingerprint(file);
    toggleFileReviewed("t1", "a.ts", fp);
    expect(isFileReviewed("t1", "a.ts", fp)).toBe(true);
    const changed = fileDiffFingerprint({ ...file, additions: 2, patch: "@@\n-a\n+bc" });
    expect(changed).not.toBe(fp);
    expect(isFileReviewed("t1", "a.ts", changed)).toBe(false);
    toggleFileReviewed("t1", "a.ts", fp);
    expect(isFileReviewed("t1", "a.ts", fp)).toBe(false);
  });
});
