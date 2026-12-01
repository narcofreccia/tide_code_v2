import { dispatch, threadContext, type VcsEnv } from "./reactorEnv.ts";
import { slugify, tideBranchNames } from "./worktrees.ts";

/**
 * A retitled thread's worktree branch follows its title (`tide/new-thread` -> `tide/<slug>`),
 * but only while the branch is still the name Tide derived from `previousTitle` and nothing
 * outside this machine can know it: no upstream, not on any remote, no PR, push or merge on
 * record, no other thread on the same branch or checkout. A branch the user named is never
 * touched. Best-effort: every failure is logged and the title change stands.
 */
export async function renameBranchForTitle(env: VcsEnv, threadId: string, previousTitle: string): Promise<void> {
  const ctx = threadContext(env, threadId);
  if (!ctx) return;
  const { thread, project, model } = ctx;
  const { branch, worktreePath } = thread;
  if (branch === undefined || worktreePath === undefined || worktreePath === project.rootPath) return;
  if (slugify(thread.title) === "" || slugify(thread.title) === slugify(previousTitle)) return;
  if (!tideBranchNames(thread.id, previousTitle).includes(branch)) return;
  if (thread.pr !== undefined || thread.merge !== undefined || thread.mergedAt !== undefined) return;
  if (thread.remoteBranch !== undefined || thread.pushedSha !== undefined) return;
  const shared = Object.values(model.threads).some((t) => t.id !== threadId && (t.branch === branch || t.worktreePath === worktreePath));
  if (shared) return;

  let renamed: string | undefined;
  try {
    renamed = await env.worktrees.renameBranch(project.rootPath, thread, branch);
  } catch (err) {
    env.log(`[vcs] could not rename ${branch} after the title of ${threadId} changed`, err);
    return;
  }
  if (renamed === undefined) return;
  env.branchRenames.add(threadId);
  try {
    await dispatch(env, {
      type: "worktree.attach",
      threadId,
      worktreePath,
      branch: renamed,
      ...(thread.baseBranch !== undefined ? { baseBranch: thread.baseBranch } : {}),
    });
  } finally {
    env.branchRenames.delete(threadId);
  }
  env.log(`[vcs] renamed ${branch} to ${renamed} (thread ${threadId} retitled)`);
}
