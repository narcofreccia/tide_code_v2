import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReadModel, RunCheckout } from "@tide/contracts";
import { Git } from "../vcs/git.ts";
import { createTempRepo, GIT_TEST_ENV } from "../vcs/testing/tempRepo.ts";
import { WorktreeManager } from "../vcs/worktrees.ts";
import { RunCheckouts } from "./checkouts.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const git = (cwd: string): Git => new Git(cwd, { env: GIT_TEST_ENV });

async function fixture(stored?: Record<string, RunCheckout>) {
  const repo = await createTempRepo("tide-co-repo-");
  const dir = await mkdtemp(join(tmpdir(), "tide-co-"));
  const tideHome = join(dir, "home");
  cleanups.push(() => repo.cleanup(), () => rm(dir, { recursive: true, force: true }));
  await repo.git.run(["branch", "older"]);
  await repo.git.run(["checkout", "-q", "-b", "newer"]);
  await repo.write("new.txt", "new\n");
  await repo.git.run(["add", "-A"]);
  await repo.git.run(["commit", "-q", "-m", "newer"], { GIT_COMMITTER_DATE: "2026-02-01T00:00:00Z" });
  await repo.git.run(["checkout", "-q", "main"]);
  const threadWt = join(dir, "wt-thread");
  const otherWt = join(dir, "wt-other");
  await repo.git.run(["worktree", "add", "-q", "-b", "tide/x", threadWt]);
  await repo.git.run(["worktree", "add", "-q", "-b", "other", otherWt]);
  const model = {
    projects: { p1: { id: "p1", title: "App", rootPath: repo.dir, createdAt: 0, updatedAt: 0, ...(stored !== undefined ? { runStack: { selected: [], pins: {}, checkouts: stored } } : {}) } },
    threads: { t1: { id: "t1", projectId: "p1", title: "Fix X", worktreePath: threadWt, branch: "tide/x" } },
  } as unknown as ReadModel;
  const checkouts = new RunCheckouts({ model: () => model, tideHome, worktrees: new WorktreeManager({ tideHome, git }), git });
  return { repo, dir, tideHome, threadWt, otherWt, checkouts, model };
}

const real = (p: string): Promise<string> => realpath(p);

describe("RunCheckouts", () => {
  it("lists main, thread, other and run checkouts, and branches newest first", async () => {
    const f = await fixture();
    await f.checkouts.resolve("p1", undefined, { override: { root: { kind: "branch", branch: "newer" } }, create: true });
    const { checkouts, branches } = await f.checkouts.list("p1", "root");
    expect(checkouts.map((c) => c.kind)).toEqual(["main", "thread", "worktree", "run"]);
    expect(checkouts[0]).toMatchObject({ path: f.repo.dir, branch: "main" });
    expect(checkouts[1]).toMatchObject({ branch: "tide/x", threadId: "t1", title: "Fix X" });
    expect(await real(checkouts[2]?.path ?? "")).toBe(await real(f.otherWt));
    expect(checkouts[3]).toMatchObject({ branch: "newer" });
    expect(branches[0]).toBe("newer");
    expect([...branches].sort()).toEqual(["main", "newer", "older", "other", "tide/x"]);
    await expect(f.checkouts.list("p1", "nope")).rejects.toMatchObject({ code: "not-found" });
  });

  it("follows the thread's worktree for the root by default; a stored choice wins", async () => {
    const f = await fixture();
    const byThread = await f.checkouts.resolve("p1", "t1", { create: false });
    expect(byThread.checkouts["root"]).toEqual({ path: f.threadWt, branch: "tide/x" });
    expect(byThread.worktree).toEqual({ threadId: "t1", path: f.threadWt, branch: "tide/x" });
    const onMain = await f.checkouts.resolve("p1", "t1", { override: { root: { kind: "path", path: f.repo.dir } }, create: false });
    expect(onMain).toEqual({ checkouts: {}, warnings: [] });
  });

  it("resolves a branch to the worktree that has it checked out", async () => {
    const f = await fixture({ root: { kind: "branch", branch: "other" } });
    const at = await f.checkouts.resolve("p1", undefined, { create: true });
    expect(await real(at.checkouts["root"]?.path ?? "")).toBe(await real(f.otherWt));
    expect(at.checkouts["root"]?.branch).toBe("other");
    expect(at.warnings).toEqual([]);
    expect(at.worktree).toBeUndefined();
  });

  it("plans a run checkout for a branch without one and makes it on start, on that branch", async () => {
    const f = await fixture();
    const override = { root: { kind: "branch" as const, branch: "newer" } };
    const planned = await f.checkouts.resolve("p1", undefined, { override, create: false });
    const path = planned.checkouts["root"]?.path ?? "";
    expect(path.startsWith(join(f.tideHome, "run-worktrees", "app-p1"))).toBe(true);
    expect(path.endsWith(join("newer"))).toBe(true);
    expect(planned.warnings).toEqual(["App: a run checkout of newer is created on start"]);
    await expect(stat(path)).rejects.toThrow();

    const started = await f.checkouts.resolve("p1", undefined, { override, create: true });
    expect(started).toEqual({ checkouts: { root: { path, branch: "newer" } }, warnings: [] });
    expect(await git(path).currentBranch()).toBe("newer");
    // made once: the next resolve finds it
    const again = await f.checkouts.resolve("p1", undefined, { override, create: true });
    expect(await real(again.checkouts["root"]?.path ?? "")).toBe(await real(path));
  });

  it("falls back with a warning when a stored path is gone or a branch was deleted", async () => {
    const f = await fixture();
    const gone = await f.checkouts.resolve("p1", "t1", { override: { root: { kind: "path", path: join(f.dir, "gone") } }, create: true });
    expect(gone.checkouts["root"]).toEqual({ path: f.threadWt, branch: "tide/x" });
    expect(gone.warnings).toEqual([`App: checkout ${join(f.dir, "gone")} is gone; using ${f.threadWt}`]);
    const deleted = await f.checkouts.resolve("p1", undefined, { override: { root: { kind: "branch", branch: "deleted" } }, create: true });
    expect(deleted.checkouts).toEqual({});
    expect(deleted.warnings).toEqual([`App: branch deleted no longer exists; using ${f.repo.dir}`]);
  });

  it("removes only run checkouts, not with local changes or a live service in them", async () => {
    const f = await fixture();
    const at = await f.checkouts.resolve("p1", undefined, { override: { root: { kind: "branch", branch: "older" } }, create: true });
    const path = at.checkouts["root"]?.path ?? "";
    await expect(f.checkouts.remove("p1", "root", f.otherWt, [])).rejects.toMatchObject({ code: "invalid-params" });
    await expect(f.checkouts.remove("p1", "root", f.repo.dir, [])).rejects.toMatchObject({ code: "invalid-params" });
    await expect(f.checkouts.remove("p1", "root", path, [join(path, "web")])).rejects.toMatchObject({ code: "conflict" });
    await writeFile(join(path, "README.md"), "changed\n");
    await expect(f.checkouts.remove("p1", "root", path, [])).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("git refused") });
    await git(path).run(["checkout", "--", "README.md"]);
    await f.checkouts.remove("p1", "root", path, []);
    await expect(stat(path)).rejects.toThrow();
    expect((await f.checkouts.list("p1", "root")).checkouts.map((c) => c.kind)).toEqual(["main", "thread", "worktree"]);
  });
});
