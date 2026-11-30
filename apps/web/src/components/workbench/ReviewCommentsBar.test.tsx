import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DiffFile } from "@tide/contracts";
import { makeThread } from "../../testHarness.ts";
import { getDraft, resetDrafts } from "../../state/drafts.ts";
import { registerComposerFocus } from "../../lib/composerFocus.ts";
import { addComment, fileDiffFingerprint, isFileReviewed, resetReviewDrafts, toggleFileReviewed, useReviewDrafts } from "../../state/reviewDrafts.ts";
import { useToasts } from "../../state/toast.ts";

const sendTurn = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("../../lib/threadActions.ts", () => ({ sendTurn: (...a: unknown[]) => sendTurn(...a) }));
vi.mock("../../lib/turnActions.ts", () => ({ steerTurn: vi.fn(async () => undefined) }));

const { ReviewCommentsBar } = await import("./ReviewCommentsBar.tsx");
const { FileList } = await import("./FileList.tsx");

const thread = makeThread("t1", {});
const mk = (id: string, body: string, startLine = 3) => ({
  id,
  path: "src/a.ts",
  startLine,
  endLine: startLine,
  codeExcerpt: "x",
  body,
  createdAt: 1,
});

beforeEach(() => {
  resetReviewDrafts();
  resetDrafts();
  sendTurn.mockClear();
  useToasts.setState({ toasts: [] });
});
afterEach(cleanup);

describe("ReviewCommentsBar", () => {
  it("renders nothing without comments", () => {
    render(<ReviewCommentsBar thread={thread} />);
    expect(screen.queryByTestId("review-bar")).toBeNull();
  });

  it("counts, expands, jumps and deletes", () => {
    addComment("t1", mk("a", "first"));
    addComment("t1", mk("b", "second", 9));
    const onJump = vi.fn();
    render(<ReviewCommentsBar thread={thread} onJump={onJump} />);
    expect(screen.getByText("2 review comments")).toBeDefined();
    fireEvent.click(screen.getByText("2 review comments"));
    fireEvent.click(screen.getByText("src/a.ts:L3"));
    expect(onJump).toHaveBeenCalledWith("src/a.ts");
    fireEvent.click(screen.getAllByLabelText("Delete comment")[0]!);
    expect(screen.getByText("1 review comment")).toBeDefined();
  });

  it("inserts the batch into the composer draft and focuses it", () => {
    addComment("t1", mk("a", "fix this"));
    const focus = vi.fn();
    const off = registerComposerFocus(focus);
    render(<ReviewCommentsBar thread={thread} />);
    fireEvent.click(screen.getByText("Insert in composer"));
    expect(getDraft("t1")?.text).toContain("fix this");
    expect(focus).toHaveBeenCalled();
    expect(useReviewDrafts.getState().comments.t1).toBeUndefined();
    off();
  });

  it("sends to the agent and clears; keeps comments and toasts on error", async () => {
    addComment("t1", mk("a", "fix this"));
    render(<ReviewCommentsBar thread={thread} />);
    fireEvent.click(screen.getByText("Send to agent"));
    await waitFor(() => expect(useReviewDrafts.getState().comments.t1).toBeUndefined());
    expect(sendTurn.mock.calls[0]?.[1]).toContain("Please address these review comments:");
  });

  it("keeps the comments when sending fails", async () => {
    sendTurn.mockRejectedValueOnce(new Error("boom"));
    addComment("t1", mk("a", "fix this"));
    render(<ReviewCommentsBar thread={thread} />);
    fireEvent.click(screen.getByText("Send to agent"));
    await waitFor(() => expect(useToasts.getState().toasts.length).toBe(1));
    expect(useReviewDrafts.getState().comments.t1).toHaveLength(1);
  });
});

describe("FileList review tracking", () => {
  const file: DiffFile = { path: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "+a" };

  it("toggles reviewed, shows X/Y and the comment badge, and unchecks when the diff changes", () => {
    const reviewed = new Map<string, string>();
    const props = {
      selected: "src/a.ts",
      onSelect: () => {},
      collapsed: false,
      onToggle: () => {},
      commentCounts: { "src/a.ts": 2 },
      onToggleReviewed: (key: string) => {
        toggleFileReviewed("t1", key, fileDiffFingerprint(current));
        reviewed.set(key, fileDiffFingerprint(current));
      },
    };
    let current = file;
    const view = (f: DiffFile) => (
      <FileList
        {...props}
        files={[f]}
        isReviewed={(k) => isFileReviewed("t1", k, fileDiffFingerprint(f))}
      />
    );
    const { rerender } = render(view(file));
    expect(screen.getByText(/0\/1 reviewed/)).toBeDefined();
    expect(screen.getByText("2")).toBeDefined();
    fireEvent.click(screen.getByRole("checkbox"));
    rerender(view(file));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/1\/1 reviewed/)).toBeDefined();
    current = { ...file, additions: 2, patch: "+a\n+b" };
    rerender(view(current));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
  });

  it("shows no review controls without onToggleReviewed", () => {
    render(<FileList files={[file]} selected={undefined} onSelect={() => {}} collapsed={false} onToggle={() => {}} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});
