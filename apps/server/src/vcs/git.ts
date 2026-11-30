import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommitSummary, DiffFile } from "@tide/contracts";
import { parseNameStatus, parseNumstat, type RawDiffEntry } from "./diffParse.ts";

/** Sentinel `head` meaning "the working tree" (tracked changes + untracked files). */
export const WORKTREE = "WORKTREE";
/** git's well-known empty tree: the base a root commit is diffed against. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Per-file patches above this are cut; the marker is appended to the patch text. */
export const MAX_PATCH_BYTES = 200 * 1024;
const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/** Identity for Tide's own plumbing commits (checkpoints); never used for user commits. */
const TIDE_IDENTITY = ["-c", "user.name=Tide", "-c", "user.email=tide@localhost"];

/**
 * Config every `git` process gets. Tide's own git never signs: a signing setup (gpg or ssh
 * `gpg.format`) with a passphrase would wait for input nobody can give a server process, until the
 * timeout kills it. `commit.gpgSign` covers commit, merge, rebase, cherry-pick, revert and am;
 * `commit-tree` (checkpoints) ignores it and is never asked to sign. `tag.gpgSign` and
 * `push.gpgSign` cover tags and signed pushes the same way.
 */
const NO_SIGN = ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-c", "push.gpgSign=false"];

/**
 * The argv every `git` process gets: `NO_SIGN`, then on Windows `core.longpaths`, which lifts Git
 * for Windows' 260-char path limit (deep folders under `%USERPROFILE%\.tide\worktrees\…` fail
 * with "Filename too long"), then `--no-pager …args`.
 */
export function gitArgv(args: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  return [...NO_SIGN, ...(platform === "win32" ? ["-c", "core.longpaths=true"] : []), "--no-pager", ...args];
}

/**
 * The environment every `git` process gets: no terminal prompt for credentials, and `:` as the
 * editor (git's built-in no-op), so a commit, merge or rebase can never open one and wait.
 */
export function gitEnv(base: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, ...extra, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":" };
}

/** What a killed-by-timeout git run says instead of an empty stderr. */
export function timeoutText(timeoutMs: number): string {
  const span = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`;
  return `timed out after ${span} (git was probably waiting for input: a passphrase, a credential or an editor)`;
}

export class GitError extends Error {
  readonly args: string[];
  readonly exitCode: number;
  readonly stderr: string;
  constructor(args: string[], exitCode: number, stderr: string) {
    super(`git ${args.join(" ")} failed (${exitCode}): ${stderr.trim().split("\n")[0] ?? ""}`);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
  /** git was killed by the timeout; `stderr` then starts with `timeoutText` */
  timedOut?: true;
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

export interface DiffOptions {
  /** skip per-file patches (numstat/name-status only) */
  stat?: boolean;
}

export interface FileAt {
  content?: string;
  binary: boolean;
  missing: boolean;
}

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Thin async wrapper over the `git` binary. Args are always arrays — never a shell string. */
export class Git {
  readonly cwd: string;
  #env: NodeJS.ProcessEnv;
  #timeoutMs: number;

  constructor(cwd: string, options: GitOptions = {}) {
    this.cwd = cwd;
    this.#env = options.env ?? process.env;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  at(cwd: string): Git {
    return new Git(cwd, { env: this.#env, timeoutMs: this.#timeoutMs });
  }

  /** Same env, another timeout (a clone can outlast the default 120 s). */
  withTimeout(timeoutMs: number): Git {
    return new Git(this.cwd, { env: this.#env, timeoutMs });
  }

  /** Runs git and never throws; inspect `code` (and `timedOut`). */
  tryRun(args: string[], env?: NodeJS.ProcessEnv): Promise<GitRun> {
    return this.#exec(args, { encoding: "utf8", ...(env !== undefined ? { env } : {}) }).then((r) => ({ ...r, stdout: r.stdout as string }));
  }

  /** Runs git and throws GitError on a non-zero exit. Returns stdout. */
  async run(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await this.tryRun(args, env);
    if (result.code !== 0) throw new GitError(args, result.code, result.stderr);
    return result.stdout;
  }

  /** Runs git with `input` written to stdin; never throws. Used by `check-ignore --stdin`. */
  tryRunWithInput(args: string[], input: string): Promise<GitRun> {
    return this.#exec(args, { encoding: "utf8", input }).then((r) => ({ ...r, stdout: r.stdout as string }));
  }

  /** Raw bytes, for content that may be binary. */
  runBuffer(args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string; timedOut?: true }> {
    return this.#exec(args, { encoding: "buffer" }).then((r) => ({ ...r, stdout: r.stdout as Buffer }));
  }

  /**
   * The one place a git process starts. Its stdin is always ended (after `input`, if any), so a
   * hook or helper that reads it sees end-of-input instead of waiting for a human who is not there.
   */
  #exec(
    args: string[],
    options: { encoding: "utf8" | "buffer"; env?: NodeJS.ProcessEnv; input?: string },
  ): Promise<{ code: number; stdout: string | Buffer; stderr: string; timedOut?: true }> {
    const timeoutMs = this.#timeoutMs;
    return new Promise((resolve) => {
      const child = execFile(
        "git",
        gitArgv(args),
        { cwd: this.cwd, env: gitEnv(this.#env, options.env), maxBuffer: MAX_BUFFER, timeout: timeoutMs, encoding: options.encoding },
        (err, stdout, stderr) => {
          const empty = options.encoding === "buffer" ? Buffer.alloc(0) : "";
          const errText = stderr === undefined || stderr === null ? "" : typeof stderr === "string" ? stderr : stderr.toString("utf8");
          if (err === null) {
            resolve({ code: 0, stdout: stdout ?? empty, stderr: errText });
            return;
          }
          const failure = err as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
          const code = typeof failure.code === "number" ? failure.code : 1;
          // execFile's timeout kills the child (SIGTERM) and leaves `code` null; a maxBuffer overflow also kills but sets a string code
          if (failure.killed === true && typeof failure.code !== "string" && failure.signal != null) {
            const note = timeoutText(timeoutMs);
            resolve({ code, stdout: stdout ?? empty, stderr: errText.trim() === "" ? note : `${note}\n${errText}`, timedOut: true });
            return;
          }
          resolve({ code, stdout: stdout ?? empty, stderr: errText });
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    });
  }

  // ---- repo state ----

  async isRepo(): Promise<boolean> {
    const r = await this.tryRun(["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.trim() === "true";
  }

  async toplevel(): Promise<string | undefined> {
    const r = await this.tryRun(["rev-parse", "--show-toplevel"]);
    return r.code === 0 ? r.stdout.trim() : undefined;
  }

  /** undefined when HEAD is detached or the repo has no commits yet. */
  async currentBranch(): Promise<string | undefined> {
    const r = await this.tryRun(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (r.code !== 0) return undefined;
    const name = r.stdout.trim();
    return name === "" ? undefined : name;
  }

  async revParse(ref: string): Promise<string | undefined> {
    const r = await this.tryRun(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (r.code !== 0) {
      const plain = await this.tryRun(["rev-parse", "--verify", "--quiet", ref]);
      return plain.code === 0 && plain.stdout.trim() !== "" ? plain.stdout.trim() : undefined;
    }
    return r.stdout.trim() === "" ? undefined : r.stdout.trim();
  }

  /** porcelain v2 → number of changed entries (tracked + untracked, ignored excluded). */
  async status(): Promise<{ dirty: number }> {
    const r = await this.tryRun(["status", "--porcelain=v2", "--untracked-files=normal", "-z"]);
    if (r.code !== 0) return { dirty: 0 };
    let dirty = 0;
    for (const line of r.stdout.split("\0")) {
      const head = line.slice(0, 2);
      if (head === "1 " || head === "2 " || head === "u " || head === "? ") dirty++;
    }
    return { dirty };
  }

  /**
   * Working-tree changes as `{path, status}` — the porcelain-v1 XY code, with `??` for
   * untracked. Used for the W1 linked-repo change summary, where a full patch would be
   * both expensive and beside the point.
   */
  async statusFiles(): Promise<{ path: string; status: string }[]> {
    // `-uall` so an untracked directory is listed as its individual files, not collapsed
    const r = await this.tryRun(["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
    if (r.code !== 0) return [];
    const out: { path: string; status: string }[] = [];
    const parts = r.stdout.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (entry === undefined || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      // renames/copies emit the source path as the next NUL-separated field
      if (status[0] === "R" || status[0] === "C") i++;
      if (path !== "") out.push({ path, status });
    }
    return out;
  }

  /** Discards working-tree changes for tracked paths (`git checkout --`). */
  async restore(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.run(["checkout", "--", ...paths]);
  }

  /** Deletes the named untracked paths only — never a blanket `git clean`. */
  async removeUntracked(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.run(["clean", "-fd", "--", ...paths]);
  }

  async aheadBehind(): Promise<AheadBehind | undefined> {
    const r = await this.tryRun(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
    if (r.code !== 0) return undefined;
    const [ahead, behind] = r.stdout.trim().split(/\s+/).map((n) => Number(n));
    if (ahead === undefined || behind === undefined || Number.isNaN(ahead) || Number.isNaN(behind)) return undefined;
    return { ahead, behind };
  }

  async hasRemote(): Promise<boolean> {
    const r = await this.tryRun(["remote"]);
    return r.code === 0 && r.stdout.trim() !== "";
  }

  // ---- worktrees ----

  /** Creates `path` on `branch`, forked from `base`. Reuses the branch when it already exists. */
  async worktreeAdd(path: string, branch: string, base: string): Promise<void> {
    const exists = await this.tryRun(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    const args = exists.code === 0 ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, base];
    await this.run(args);
  }

  async worktreeRemove(path: string, force = false): Promise<void> {
    await this.run(["worktree", "remove", ...(force ? ["--force"] : []), path]);
  }

  async worktreeList(): Promise<WorktreeEntry[]> {
    const r = await this.tryRun(["worktree", "list", "--porcelain"]);
    if (r.code !== 0) return [];
    const out: WorktreeEntry[] = [];
    let current: WorktreeEntry | undefined;
    for (const line of r.stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current) out.push(current);
        current = { path: line.slice("worktree ".length), detached: false };
      } else if (current && line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
      else if (current && line.startsWith("branch ")) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      else if (current && line === "detached") current.detached = true;
    }
    if (current) out.push(current);
    return out;
  }

  /** Local branch names (`refs/heads`), most recently committed first. */
  async localBranches(): Promise<string[]> {
    const r = await this.tryRun(["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads"]);
    if (r.code !== 0) return [];
    return r.stdout
      .split("\n")
      .filter((l) => l.startsWith("refs/heads/"))
      .map((l) => l.slice("refs/heads/".length));
  }

  /** `git branch -D`; false when git refused (unknown branch, still checked out). */
  async deleteBranch(name: string): Promise<boolean> {
    const r = await this.tryRun(["branch", "-D", name]);
    return r.code === 0;
  }

  // ---- refs ----

  async updateRef(ref: string, sha: string): Promise<void> {
    await this.run(["update-ref", ref, sha]);
  }

  async deleteRef(ref: string): Promise<void> {
    await this.tryRun(["update-ref", "-d", ref]);
  }

  async listRefs(prefix: string): Promise<{ ref: string; sha: string }[]> {
    const r = await this.tryRun(["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
    if (r.code !== 0) return [];
    return r.stdout
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const [ref, sha] = l.split(" ");
        return { ref: ref ?? "", sha: sha ?? "" };
      });
  }

  // ---- checkpoints ----

  /**
   * Commit sha capturing the whole working tree — including untracked, gitignore-respecting —
   * without touching the real index or HEAD. Uses a throwaway `GIT_INDEX_FILE`, writes a tree
   * from it and wraps that tree with `commit-tree` parented on HEAD (parentless on an unborn
   * branch). Nothing is ever written to any ref here; the caller decides where to point.
   */
  async snapshot(message = "tide checkpoint"): Promise<string> {
    return this.#withSnapshotTree(async (tree) => {
      const head = await this.revParse("HEAD");
      const args = [...TIDE_IDENTITY, "commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message];
      return (await this.run(args)).trim();
    });
  }

  /** Builds the working-tree snapshot tree in a throwaway index (real index untouched) and hands its sha to `fn`. */
  async #withSnapshotTree<T>(fn: (tree: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "tide-index-"));
    const indexFile = join(dir, "index");
    try {
      await this.run(["add", "-A"], { GIT_INDEX_FILE: indexFile });
      const tree = (await this.run(["write-tree"], { GIT_INDEX_FILE: indexFile })).trim();
      return await fn(tree);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Restores the working tree to `ref` **without moving HEAD or any branch**:
   * `read-tree --reset -u` rewrites index + working tree to the ref's tree (deleting tracked
   * files absent from it), then `clean -fd` removes files created after the checkpoint. Because
   * a snapshot tree contains every non-ignored file, everything from the checkpoint is in the
   * index after read-tree, so `clean` only ever removes post-checkpoint additions; ignored
   * files (node_modules, build output) are untouched since `-x` is deliberately not passed.
   */
  async checkoutTree(ref: string): Promise<void> {
    await this.run(["read-tree", "--reset", "-u", ref]);
    await this.run(["clean", "-fd"]);
  }

  // ---- commit / push ----

  /** Stages everything and commits. Returns undefined when there was nothing to commit. */
  async commitAll(message: string): Promise<string | undefined> {
    await this.run(["add", "-A"]);
    const staged = await this.tryRun(["diff", "--cached", "--quiet"]);
    if (staged.code === 0) return undefined;
    await this.run(["commit", "-m", message]);
    return this.revParse("HEAD");
  }

  async push(branch: string, remote = "origin"): Promise<void> {
    await this.run(["push", "-u", remote, branch]);
  }

  // ---- history ----

  /** Newest `limit` commits reachable from `ref`; empty for an unborn branch or unknown ref. */
  async log(ref: string, limit: number): Promise<CommitSummary[]> {
    // -z separates commits with NUL, fields use US (0x1f) so a subject can never split a record
    const format = "%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1f%P";
    const r = await this.tryRun(["log", `--format=${format}`, "-z", "-n", String(Math.max(1, Math.floor(limit))), ref, "--"]);
    if (r.code !== 0) return [];
    const commits: CommitSummary[] = [];
    for (const record of r.stdout.split("\0")) {
      const [sha, shortSha, subject, author, ct, parents] = record.replace(/^\n/, "").split("\x1f");
      if (!sha || shortSha === undefined || subject === undefined || author === undefined || ct === undefined) continue;
      commits.push({
        sha,
        shortSha,
        subject,
        author,
        at: Number(ct) * 1000,
        parents: (parents ?? "").split(" ").filter((p) => p !== ""),
      });
    }
    return commits;
  }

  /** First parent of a commit; undefined for a root commit (or an unknown sha). */
  async firstParent(sha: string): Promise<string | undefined> {
    const r = await this.tryRun(["rev-parse", "--verify", "--quiet", `${sha}^1`]);
    const out = r.stdout.trim();
    return r.code === 0 && out !== "" ? out : undefined;
  }

  /** The full sha of a commit-ish, or undefined when it is not a commit. */
  async resolveCommit(sha: string): Promise<string | undefined> {
    const r = await this.tryRun(["rev-parse", "--verify", "--quiet", "--end-of-options", `${sha}^{commit}`]);
    return r.code === 0 && r.stdout.trim() !== "" ? r.stdout.trim() : undefined;
  }

  // ---- read / diff ----

  /** File content at a ref; `WORKTREE` reads from disk. */
  async show(ref: string, path: string): Promise<FileAt> {
    if (ref === WORKTREE) {
      try {
        const buf = await readFile(join(this.cwd, path));
        return isBinary(buf) ? { binary: true, missing: false } : { content: buf.toString("utf8"), binary: false, missing: false };
      } catch {
        return { binary: false, missing: true };
      }
    }
    // a ref starting with "-" must never be parsed as an option
    const r = await this.runBuffer(["show", "--end-of-options", `${ref}:${path}`]);
    if (r.code !== 0) return { binary: false, missing: true };
    return isBinary(r.stdout) ? { binary: true, missing: false } : { content: r.stdout.toString("utf8"), binary: false, missing: false };
  }

  /** Structured diff `base` → `head` (`WORKTREE` = snapshot of the working tree incl. untracked, ignore-respecting). */
  async diff(base: string, head: string, options: DiffOptions = {}): Promise<DiffFile[]> {
    if (head === WORKTREE) return this.#withSnapshotTree((tree) => this.#diffRefs(base, tree, options));
    return this.#diffRefs(base, head, options);
  }

  async #diffRefs(base: string, head: string, options: DiffOptions): Promise<DiffFile[]> {
    const range = [base, head];
    const numstat = parseNumstat(await this.run(["diff", "--numstat", "-M", "-z", ...range]));
    const nameStatus = parseNameStatus(await this.run(["diff", "--name-status", "-M", "-z", ...range]));
    const entries: RawDiffEntry[] = numstat.map((n) => ({ ...n, status: nameStatus.get(n.path) ?? (n.oldPath !== undefined ? "renamed" : "modified") }));

    const files: DiffFile[] = [];
    for (const e of entries) {
      files.push(await this.#toDiffFile(e, range, options));
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  async #toDiffFile(e: RawDiffEntry, range: string[], options: DiffOptions): Promise<DiffFile> {
    const file: DiffFile = {
      path: e.path,
      ...(e.oldPath !== undefined ? { oldPath: e.oldPath } : {}),
      status: e.status,
      additions: e.additions,
      deletions: e.deletions,
      ...(e.binary ? { binary: true } : {}),
    };
    if (options.stat === true || e.binary) return file;
    const paths = e.oldPath !== undefined ? [e.oldPath, e.path] : [e.path];
    const patch = await this.tryRun(["diff", "--no-color", "-M", ...range, "--", ...paths]);
    if (patch.code === 0 && patch.stdout !== "") {
      const capped = capPatch(patch.stdout);
      file.patch = capped.patch;
      if (capped.truncated) file.truncated = true;
    }
    return file;
  }
}

export function capPatch(patch: string): { patch: string; truncated: boolean } {
  if (Buffer.byteLength(patch, "utf8") <= MAX_PATCH_BYTES) return { patch, truncated: false };
  return { patch: `${patch.slice(0, MAX_PATCH_BYTES)}\n… patch truncated at ${MAX_PATCH_BYTES} bytes …\n`, truncated: true };
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}
