import { access, realpath as fsRealpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ReadModel, RunCheckout, RunCheckoutAt, RunCheckoutInfo, RunSession } from "@tide/contracts";
import { RpcException } from "../rpc/router.ts";
import { Git, GitError } from "../vcs/git.ts";
import { projectSlug, slugify, type WorktreeManager } from "../vcs/worktrees.ts";
import { within } from "../workspace/ports.ts";
import { projectRepos } from "./profiles.ts";
import { defaultRepoKey } from "./scan.ts";

export type RunWorktree = NonNullable<RunSession["worktree"]>;

/** Where every stack repo runs from, for one plan or start. */
export interface ResolvedCheckouts {
  /** repoId → checkout, only for repos not on their main path */
  checkouts: Record<string, RunCheckoutAt>;
  /** set when the root runs from a thread's worktree (mirrored on `session.worktree`) */
  worktree?: RunWorktree;
  warnings: string[];
}

export interface ResolveOptions {
  /** replaces the stored `project.runStack.checkouts` for this call */
  override?: Record<string, RunCheckout>;
  /** start: make missing run-only worktrees; plan: only say where they would go */
  create: boolean;
}

export interface CheckoutResolver {
  resolve(projectId: string, threadId: string | undefined, options: ResolveOptions): Promise<ResolvedCheckouts>;
}

export interface RunCheckoutsDeps {
  model(): ReadModel;
  /** run-only worktrees live under `<tideHome>/run-worktrees` (outside the thread-worktree sweep) */
  tideHome: string;
  /** the per-repo lock for `git worktree add/remove` */
  worktrees: Pick<WorktreeManager, "createRunCheckout" | "removeRunCheckout">;
  git?: (cwd: string) => Git;
  realpath?: (path: string) => Promise<string>;
  exists?: (path: string) => Promise<boolean>;
}

interface RepoRef {
  repoId: string;
  path: string;
  label: string;
}

interface Entry {
  path: string;
  real: string;
  branch?: string;
}

/** Picker order: the repo's own path, thread worktrees, other worktrees, run-only ones. */
const KIND_ORDER: Record<RunCheckoutInfo["kind"], number> = { main: 0, thread: 1, worktree: 2, run: 3 };

const defaultExists = (path: string): Promise<boolean> => access(path).then(
  () => true,
  () => false,
);

/**
 * The run stack's checkout picker: lists a repo's git worktrees and branches, resolves which directory
 * each stack repo runs from, and makes / removes run-only worktrees (`<TIDE_HOME>/run-worktrees/...`).
 */
export class RunCheckouts implements CheckoutResolver {
  #deps: RunCheckoutsDeps;
  #git: (cwd: string) => Git;
  #realpath: (path: string) => Promise<string>;
  #exists: (path: string) => Promise<boolean>;

  constructor(deps: RunCheckoutsDeps) {
    this.#deps = deps;
    this.#git = deps.git ?? ((cwd) => new Git(cwd));
    this.#realpath = deps.realpath ?? fsRealpath;
    this.#exists = deps.exists ?? defaultExists;
  }

  get root(): string {
    return join(this.#deps.tideHome, "run-worktrees");
  }

  /** `<TIDE_HOME>/run-worktrees/<projectSlug>/<repoKey>/<branchSlug>` */
  runPathFor(projectId: string, repo: RepoRef, branch: string): string {
    const project = this.#deps.model().projects[projectId];
    if (project === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    return join(this.root, projectSlug(project), defaultRepoKey(repo.path), slugify(branch, 60) || "branch");
  }

  async list(projectId: string, repoId: string): Promise<{ checkouts: RunCheckoutInfo[]; branches: string[] }> {
    const repo = this.#repo(projectId, repoId);
    const mainReal = await this.#real(repo.path);
    const runRoot = await this.#real(this.root);
    const threads = Object.values(this.#deps.model().threads).filter((t) => t.projectId === projectId && t.worktreePath !== undefined);
    const threadReals = await Promise.all(threads.map(async (t) => ({ thread: t, real: await this.#real(t.worktreePath as string) })));
    const checkouts: RunCheckoutInfo[] = [];
    let sawMain = false;
    for (const e of await this.#entries(repo.path)) {
      const at = { path: e.path, ...(e.branch !== undefined ? { branch: e.branch } : {}) };
      if (e.real === mainReal) {
        sawMain = true;
        checkouts.unshift({ ...at, path: repo.path, kind: "main" });
        continue;
      }
      const owner = threadReals.find((t) => t.real === e.real)?.thread;
      if (owner !== undefined) checkouts.push({ ...at, kind: "thread", threadId: owner.id, title: owner.title });
      else checkouts.push({ ...at, kind: within(e.real, runRoot) ? "run" : "worktree" });
    }
    if (!sawMain) checkouts.unshift({ path: repo.path, kind: "main" });
    checkouts.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    return { checkouts, branches: await this.#git(repo.path).localBranches() };
  }

  async resolve(projectId: string, threadId: string | undefined, options: ResolveOptions): Promise<ResolvedCheckouts> {
    const model = this.#deps.model();
    const project = model.projects[projectId];
    if (project === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    const thread = threadId === undefined ? undefined : model.threads[threadId];
    const threadWt: RunWorktree | undefined =
      thread?.worktreePath !== undefined && thread.projectId === projectId
        ? { threadId: thread.id, path: thread.worktreePath, ...(thread.branch !== undefined ? { branch: thread.branch } : {}) }
        : undefined;
    const choices = options.override ?? project.runStack?.checkouts ?? {};
    const out: ResolvedCheckouts = { checkouts: {}, warnings: [] };
    for (const repo of projectRepos(model, projectId) ?? []) {
      const fallback: RunCheckoutAt | undefined = repo.repoId === "root" && threadWt !== undefined ? { path: threadWt.path, ...(threadWt.branch !== undefined ? { branch: threadWt.branch } : {}) } : undefined;
      const choice = choices[repo.repoId];
      const at = choice === undefined ? fallback : await this.#resolveOne(projectId, repo, choice, fallback, options.create, out.warnings);
      if (at === undefined) continue;
      out.checkouts[repo.repoId] = at;
    }
    const root = out.checkouts["root"];
    if (root !== undefined) {
      const real = await this.#real(root.path);
      const owner = threadWt !== undefined && (await this.#real(threadWt.path)) === real ? thread : undefined;
      const any = owner ?? (await this.#threadAt(projectId, real));
      if (any !== undefined) out.worktree = { threadId: any.id, path: root.path, ...(root.branch !== undefined ? { branch: root.branch } : {}) };
    }
    return out;
  }

  /**
   * Removes a run-only worktree: only one under `<TIDE_HOME>/run-worktrees` registered to that repo
   * (`invalid-params` otherwise), not while a service runs from it, and never with `--force`.
   */
  async remove(projectId: string, repoId: string, path: string, liveCwds: string[]): Promise<void> {
    const repo = this.#repo(projectId, repoId);
    const real = await this.#real(resolve(path));
    const runRoot = await this.#real(this.root);
    const entry = (await this.#entries(repo.path, { all: true })).find((e) => e.real === real);
    if (!within(real, runRoot) || real === runRoot || entry === undefined) throw new RpcException("invalid-params", `${path} is not a run checkout of ${repo.label}`);
    for (const cwd of liveCwds) if (within(await this.#real(cwd), real)) throw new RpcException("conflict", `a service of the stack runs from ${path}; stop it first`);
    try {
      await this.#deps.worktrees.removeRunCheckout(repo.path, entry.path);
    } catch (err) {
      const reason = err instanceof GitError ? err.stderr.trim().split("\n")[0] || err.message : err instanceof Error ? err.message : String(err);
      throw new RpcException("conflict", `git refused to remove ${path}: ${reason}`);
    }
  }

  async #resolveOne(projectId: string, repo: RepoRef, choice: RunCheckout, fallback: RunCheckoutAt | undefined, create: boolean, warnings: string[]): Promise<RunCheckoutAt | undefined> {
    const defaultName = fallback?.path ?? repo.path;
    const mainReal = await this.#real(repo.path);
    const entries = await this.#entries(repo.path);
    const pick = (e: Entry): RunCheckoutAt | undefined => (e.real === mainReal ? undefined : { path: e.path, ...(e.branch !== undefined ? { branch: e.branch } : {}) });
    if (choice.kind === "path") {
      const real = await this.#real(choice.path);
      if (real === mainReal) return undefined;
      const entry = entries.find((e) => e.real === real);
      if (entry !== undefined) return pick(entry);
      warnings.push(`${repo.label}: checkout ${choice.path} is gone; using ${defaultName}`);
      return fallback;
    }
    const entry = entries.find((e) => e.branch === choice.branch);
    if (entry !== undefined) return pick(entry);
    if ((await this.#git(repo.path).revParse(`refs/heads/${choice.branch}`)) === undefined) {
      warnings.push(`${repo.label}: branch ${choice.branch} no longer exists; using ${defaultName}`);
      return fallback;
    }
    const path = this.runPathFor(projectId, repo, choice.branch);
    if (!create) {
      warnings.push(`${repo.label}: a run checkout of ${choice.branch} is created on start`);
      return { path, branch: choice.branch };
    }
    try {
      await this.#deps.worktrees.createRunCheckout(repo.path, path, choice.branch);
    } catch (err) {
      const reason = err instanceof GitError ? err.stderr.trim().split("\n")[0] || err.message : err instanceof Error ? err.message : String(err);
      throw new RpcException("conflict", `${repo.label}: could not create a run checkout of ${choice.branch}: ${reason}`);
    }
    return { path, branch: choice.branch };
  }

  /** The repo's git worktrees whose directory still exists (`all`: registered ones whose directory is gone too). */
  async #entries(repoPath: string, options: { all?: boolean } = {}): Promise<Entry[]> {
    const out: Entry[] = [];
    for (const e of await this.#git(repoPath).worktreeList()) {
      const present = await this.#exists(e.path);
      if (!present && options.all !== true) continue;
      out.push({ path: e.path, real: present ? await this.#real(e.path) : e.path, ...(e.branch !== undefined ? { branch: e.branch } : {}) });
    }
    return out;
  }

  async #threadAt(projectId: string, real: string): Promise<ReadModel["threads"][string] | undefined> {
    for (const t of Object.values(this.#deps.model().threads)) {
      if (t.projectId !== projectId || t.worktreePath === undefined) continue;
      if ((await this.#real(t.worktreePath)) === real) return t;
    }
    return undefined;
  }

  #repo(projectId: string, repoId: string): RepoRef {
    const repos = projectRepos(this.#deps.model(), projectId);
    if (repos === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
    const repo = repos.find((r) => r.repoId === repoId);
    if (repo === undefined) throw new RpcException("not-found", `unknown repo ${repoId} in project ${projectId}`);
    return repo;
  }

  /** Realpath; for a path that does not exist, its nearest existing parent's realpath plus the rest. */
  async #real(path: string): Promise<string> {
    try {
      return await this.#realpath(path);
    } catch {
      const parent = dirname(path);
      return parent === path ? path : join(await this.#real(parent), basename(path));
    }
  }
}
