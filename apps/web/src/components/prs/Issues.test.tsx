import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Issue } from "@tide/contracts";
import { PrsView } from "./PrsView.tsx";
import { resetPrs } from "./prData.ts";
import { resetIssues } from "./issueData.ts";
import { attachFakeStore, makeThread, mockRpc, modelWith, replyWithEvents, resetUi } from "../../testHarness.ts";
import { getDraft, resetDrafts } from "../../state/drafts.ts";
import { resetEnvironments } from "./testFixtures.ts";

afterEach(() => {
  cleanup();
  resetUi();
  resetPrs();
  resetIssues();
  resetDrafts();
  resetEnvironments();
});

const PROJECTS = { p1: { id: "p1", title: "App", rootPath: "/src/app", createdAt: 1, updatedAt: 1 } };

const issue = (number: number, patch: Partial<Issue> = {}): Issue => ({
  number,
  title: `Issue ${number}`,
  state: "open",
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: 1_000,
  repo: "acme/app",
  labels: [{ name: "bug" }],
  comments: 2,
  ...patch,
});

describe("Issues intake", () => {
  it("lists issues, opens one and starts it in a worktree with a seeded draft", async () => {
    const fake = attachFakeStore(modelWith({ projects: PROJECTS, threads: { t1: makeThread("t1") } }));
    replyWithEvents(fake, [{ type: "thread.created", thread: makeThread("new") }]);
    const rpc = mockRpc({
      "pr.list": () => ({ fetchedAt: 1, items: [] }),
      "issues.list": () => ({ fetchedAt: 5, items: [{ projectId: "p1", issue: issue(7) }] }),
      "issues.detail": () => ({ issue: issue(7), body: "Login breaks on **Safari**.", comments: [{ id: "c1", author: "bob", body: "same here", createdAt: 10 }] }),
      "providers.list": () => [],
    });
    render(<PrsView />);
    fireEvent.click(screen.getByRole("tab", { name: "Issues" }));
    const row = await screen.findByRole("button", { name: "Issue #7 Issue 7" });
    expect(rpc).toHaveBeenCalledWith("issues.list", { state: "open" });
    expect(within(row).getByText("bug")).toBeDefined();

    fireEvent.click(row);
    await screen.findByText("same here");
    expect(rpc).toHaveBeenCalledWith("issues.detail", { projectId: "p1", number: 7 });
    expect(screen.getByRole("link", { name: /Open on GitHub/ })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Start in worktree" }));
    await waitFor(() => expect(fake.dispatch).toHaveBeenCalled());
    expect(fake.dispatch.mock.calls[0]?.[0]).toMatchObject({ type: "thread.create", projectId: "p1", title: "#7 Issue 7", useWorktree: true });
    await waitFor(() => expect(getDraft("new")?.text).toContain("Closes #7"));
    expect(getDraft("new")?.text).toContain("#7: Issue 7");
    expect(getDraft("new")?.text).toContain("Safari");
  });
});
