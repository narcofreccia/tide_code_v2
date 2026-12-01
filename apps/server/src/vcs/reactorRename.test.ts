import { afterEach, describe, expect, it } from "vitest";
import { emit } from "../provider/testing/fakeDriver.ts";
import { Git } from "./git.ts";
import { GIT_TEST_ENV } from "./testing/tempRepo.ts";
import { harness, newThread, type Harness } from "./testing/vcsHarness.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const shortId = (id: string): string => id.slice(-8).toLowerCase();

async function retitle(h: Harness, threadId: string, title: string): Promise<void> {
  await h.app.engine.dispatch({ type: "thread.update", threadId, title });
  await h.settle();
}

async function headOf(path: string): Promise<string | undefined> {
  return new Git(path, { env: GIT_TEST_ENV }).currentBranch();
}

describe("VcsReactor — branch follows the title", () => {
  it("renames tide/new-thread after a retitle, in git and in the model, and the worktree follows", async () => {
    const h = await harness(cleanups);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });
    expect(thread.branch).toBe("tide/new-thread");
    h.control.script(emit({ type: "settled", status: "completed" }));
    await h.app.engine.dispatch({ type: "turn.request", threadId: thread.id, text: "go" });
    await h.settle();
    expect(h.control.opened).toHaveLength(1);

    await retitle(h, thread.id, "NDR new broker and app update");
    // same checkout: the harness session is not closed by the rename
    expect(h.control.closed).toEqual([]);

    const after = h.model().threads[thread.id];
    expect(after?.branch).toBe("tide/ndr-new-broker-and-app-update");
    expect(after?.worktreePath).toBe(thread.worktreePath);
    expect(after?.baseBranch).toBe("main");
    expect(await h.repo.git.revParse("refs/heads/tide/new-thread")).toBeUndefined();
    expect(await headOf(thread.worktreePath!)).toBe("tide/ndr-new-broker-and-app-update");
    expect((await h.repo.git.worktreeList()).find((w) => w.path.endsWith(shortId(thread.id)))?.branch).toBe("tide/ndr-new-broker-and-app-update");

    // and again: the branch is now the one Tide derived from the previous title
    await retitle(h, thread.id, "Broker v2");
    expect(h.model().threads[thread.id]?.branch).toBe("tide/broker-v2");
  });

  it("leaves a branch the user renamed alone", async () => {
    const h = await harness(cleanups);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });
    await h.repo.git.run(["branch", "-m", "tide/new-thread", "feature/mine"]);
    await h.app.engine.dispatch({ type: "worktree.attach", threadId: thread.id, worktreePath: thread.worktreePath!, branch: "feature/mine", baseBranch: "main" });
    await h.settle();

    await retitle(h, thread.id, "Something else");

    expect(h.model().threads[thread.id]?.branch).toBe("feature/mine");
    expect(await headOf(thread.worktreePath!)).toBe("feature/mine");
  });

  it("leaves a branch with an upstream alone", async () => {
    const h = await harness(cleanups);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });
    const head = (await h.repo.git.revParse("HEAD"))!;
    await h.repo.git.run(["remote", "add", "origin", h.repo.dir]);
    await h.repo.git.run(["update-ref", "refs/remotes/origin/elsewhere", head]);
    await h.repo.git.run(["branch", "--set-upstream-to=origin/elsewhere", "tide/new-thread"]);

    await retitle(h, thread.id, "Published work");

    expect(h.model().threads[thread.id]?.branch).toBe("tide/new-thread");
    expect(await h.repo.git.revParse("refs/heads/tide/new-thread")).toBeDefined();
  });

  it("leaves a branch that exists on a remote alone", async () => {
    const h = await harness(cleanups);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });
    await h.repo.git.run(["update-ref", "refs/remotes/origin/tide/new-thread", (await h.repo.git.revParse("HEAD"))!]);

    await retitle(h, thread.id, "Pushed by hand");

    expect(h.model().threads[thread.id]?.branch).toBe("tide/new-thread");
  });

  it("a taken name gets the short-id suffix", async () => {
    const h = await harness(cleanups);
    await h.repo.git.run(["branch", "tide/fix-login"]);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });

    await retitle(h, thread.id, "Fix Login");

    const expected = `tide/fix-login-${shortId(thread.id)}`;
    expect(h.model().threads[thread.id]?.branch).toBe(expected);
    expect(await headOf(thread.worktreePath!)).toBe(expected);
    expect(await h.repo.git.revParse("refs/heads/tide/fix-login")).toBeDefined();
  });

  it("a suffixed branch (the name was taken at creation) still follows the title", async () => {
    const h = await harness(cleanups);
    await h.repo.git.run(["branch", "tide/new-thread"]);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });
    expect(thread.branch).toBe(`tide/new-thread-${shortId(thread.id)}`);

    await retitle(h, thread.id, "Real name");

    expect(h.model().threads[thread.id]?.branch).toBe("tide/real-name");
  });

  it("a title with no slug or the same slug changes nothing", async () => {
    const h = await harness(cleanups);
    const thread = await newThread(h, { useWorktree: true, title: "New thread" });

    await retitle(h, thread.id, "!!!");
    expect(h.model().threads[thread.id]?.branch).toBe("tide/new-thread");
    await retitle(h, thread.id, "New Thread?");
    expect(h.model().threads[thread.id]?.branch).toBe("tide/new-thread");
  });
});
