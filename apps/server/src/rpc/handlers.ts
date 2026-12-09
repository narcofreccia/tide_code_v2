import { PROTOCOL_VERSION } from "../version.ts";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Git, GitError } from "../vcs/git.ts";
import { compactSnapshotBodies, isInternalCommand, residentModel, threadActivitiesOf, type ClientCommand, type DeviceAccess, type EventRecord, type RpcOutput } from "@tide/contracts";
import { CommandError, type Engine } from "../orchestration/engine.ts";
import type { EventStore } from "../orchestration/store.ts";
import type { DriverRegistry } from "../provider/registry.ts";
import { instanceIdOf, resumableSessionId, threadCwd } from "../provider/sessions.ts";
import type { RemoteInfo } from "./remote.ts";
import { hostname } from "node:os";
import { SettingsError, type SettingsStore } from "../settings.ts";
import { JudgeLedger } from "../decisions/ledger.ts";
import { detectRepoIdentity } from "../vcs/repoIdentity.ts";
import { normalizeRootPath, windowsFolderNameProblem } from "../hostPath.ts";
import { RpcException, type RpcRouter } from "./router.ts";
import { regenerateTitle } from "./titles.ts";
import { registerProjectEnsure } from "./projectEnsure.ts";
import { createDeltaCoalescer, type CoalesceTimer } from "./coalesce.ts";

export interface HandlerDeps {
  engine: Engine;
  store: EventStore;
  registry: DriverRegistry;
  environmentId: string;
  version: string;
  startedAt: number;
  tideHome?: string;
  tools?: { git: boolean; gh: boolean; rg: boolean };
  /** R10: `gh auth status`, asked per `server.info` (the forge caches it for 5 min) */
  ghAuth?: () => Promise<boolean | undefined>;
  /** how clients reach this server; resolved per call because the port is known only after listen */
  remote?: (options: { includePairing: boolean }) => RemoteInfo;
  /** R19: a paired device's level (`server.info.access`); undefined = no such device */
  deviceAccess?: (clientId: string) => DeviceAccess | undefined;
  /** W1: resolves + validates a linked-repo path; injectable so tests need no real directories */
  resolveDir?: (path: string) => Promise<string>;
  /** R15: timer behind the live-delta coalescer of `model.subscribe`; injectable for tests */
  coalesceTimer?: CoalesceTimer;
  settings?: SettingsStore;
  /** R6: judge spend ledger; built over `store` when absent */
  judgeLedger?: JudgeLedger;
  /** tests inject a Git bound to a sandboxed env (no global identity, no hooks) */
  git?: (cwd: string) => Git;
  /** R9: host load, harness versions, ssh host and relay state for `server.info` */
  envInfo?: () => Promise<Pick<RpcOutput<"server.info">, "host" | "harnesses" | "sshHost" | "relay">>;
}

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INIT_IDENTITY = ["-c", "user.name=Tide", "-c", "user.email=tide@localhost"];
/** an empty commit on a new repo takes milliseconds; anything slower is git waiting for input */
export const INIT_COMMIT_TIMEOUT_MS = 30_000;

/**
 * A project from nothing. The folder must be new or empty: Tide never adopts a folder with
 * files in it (an initial commit that silently swallowed node_modules/ or a .env would be
 * worse than asking the user to `git init` by hand). The empty first commit is what lets the
 * first thread branch a worktree off `main`. When git fails, what this call added is
 * removed again (so the same name can be retried) and git's reason reaches the user.
 */
async function initProject(parentPath: string, name: string, git: (cwd: string) => Git): Promise<string> {
  if (!isAbsolute(parentPath)) throw new RpcException("invalid-params", `parent path ${parentPath} must be absolute`);
  if (!PROJECT_NAME.test(name)) throw new RpcException("invalid-params", `project name ${JSON.stringify(name)} must be a plain folder name (letters, digits, . _ -)`);
  const windowsProblem = windowsFolderNameProblem(name);
  if (windowsProblem !== undefined) throw new RpcException("invalid-params", `project name ${windowsProblem}`);
  let parent: string;
  try {
    parent = await realpath(parentPath);
  } catch {
    throw new RpcException("not-found", `parent folder ${parentPath} does not exist`);
  }
  if (!(await stat(parent)).isDirectory()) throw new RpcException("invalid-params", `${parentPath} is not a directory`);
  const root = join(parent, name);
  let created = false;
  try {
    const existing = await stat(root);
    if (!existing.isDirectory()) throw new RpcException("conflict", `${root} exists and is not a directory`);
    if ((await readdir(root)).length > 0) throw new RpcException("conflict", `${root} is not empty; run \`git init\` there yourself and add it as a repository`);
  } catch (err) {
    if (err instanceof RpcException) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    await mkdir(root, { recursive: false });
    created = true;
  }
  const repo = git(root);
  try {
    await repo.run(["init", "-q", "-b", "main"]);
    // identity only for this one commit: the user's global git config stays authoritative for everything after
    await repo.withTimeout(INIT_COMMIT_TIMEOUT_MS).run([...INIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", "Initial commit"]);
  } catch (err) {
    await undoInit(root, created);
    if (err instanceof GitError) {
      const reason = err.stderr.trim().split("\n")[0] ?? "";
      throw new RpcException("internal", `could not set up a git repository in ${root}: ${reason !== "" ? reason : `exit code ${err.exitCode}`}`);
    }
    throw err;
  }
  return root;
}

/**
 * After a failed init, takes away what `initProject` added so the same name can be retried: the
 * folder when this call made it, otherwise only the `.git` inside the (checked empty) folder. Does
 * nothing when anything besides that `.git` is there.
 */
async function undoInit(root: string, created: boolean): Promise<void> {
  const entries = await readdir(root).catch(() => undefined);
  if (entries === undefined || entries.some((entry) => entry !== ".git")) return;
  await rm(created ? root : join(root, ".git"), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * The only filesystem check in the command path: a linked repo has to exist as a directory
 * on this host, and symlinked link paths are recorded by their real path so containment
 * checks in the drivers compare like with like. The decider stays pure.
 */
async function defaultResolveDir(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new RpcException("invalid-params", `link path ${path} must be absolute`);
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new RpcException("not-found", `link path ${path} does not exist`);
  }
  const info = await stat(real);
  if (!info.isDirectory()) throw new RpcException("invalid-params", `link path ${path} is not a directory`);
  return real;
}

export function registerHandlers(router: RpcRouter, deps: HandlerDeps): void {
  router.register("server.info", async (_input, ctx) => {
    // the pairing URL carries the master token: owner sockets only (not agents, not paired devices)
    const remote = deps.remote?.({ includePairing: ctx.agentThreadId === undefined && ctx.clientId === undefined });
    const [envResult, ghAuth] = await Promise.all([deps.envInfo?.(), deps.tools !== undefined ? deps.ghAuth?.() : undefined]);
    const env = envResult ?? {};
    return {
      ...env,
      environmentId: deps.environmentId,
      name: deps.settings?.get().environment.name ?? hostname(),
      version: deps.version,
      protocol: PROTOCOL_VERSION,
      startedAt: deps.startedAt,
      ...(deps.tideHome !== undefined ? { tideHome: deps.tideHome, worktreeRoot: join(deps.tideHome, "worktrees") } : {}),
      ...(deps.tools !== undefined ? { tools: { ...deps.tools, ...(ghAuth !== undefined ? { ghAuth } : {}) } } : {}),
      ...(remote !== undefined ? { remote } : {}),
      // R19: a device learns its own level; the owner gets none (never restricted)
      ...(ctx.clientId !== undefined ? { access: deps.deviceAccess?.(ctx.clientId) ?? "limited" } : {}),
    };
  });

  const resolveDir = deps.resolveDir ?? defaultResolveDir;

  // user settings live on the server so every client and every server-created thread agrees
  router.register("settings.get", async (_input, ctx) => {
    if (ctx.agentThreadId !== undefined) throw new RpcException("forbidden", "settings are not available to agent sockets");
    if (!deps.settings) throw new RpcException("internal", "settings store not configured");
    return deps.settings.get();
  });
  router.register("settings.set", async (input, ctx) => {
    if (ctx.agentThreadId !== undefined) throw new RpcException("forbidden", "settings are not available to agent sockets");
    if (!deps.settings) throw new RpcException("internal", "settings store not configured");
    let next;
    try {
      next = deps.settings.set(input.patch);
    } catch (err) {
      if (err instanceof SettingsError) throw new RpcException("invalid-params", err.message);
      throw err;
    }
    // R8: added/changed/removed accounts and ACP agents take effect at once
    if (input.patch.providerInstances !== undefined) await deps.registry.syncInstances(next.providerInstances);
    return next;
  });

  let ledger = deps.judgeLedger;
  router.register("decisions.stats", async (_input, ctx) => {
    if (ctx.agentThreadId !== undefined) throw new RpcException("forbidden", "decision stats are not available to agent sockets");
    ledger ??= new JudgeLedger(deps.store);
    return ledger.stats(Date.now());
  });

  router.register("orchestration.dispatch", async (input) => {
    // The schema already accepts only ClientCommand; this is the belt to that brace.
    const type = input.command.type;
    if (isInternalCommand(input.command)) {
      throw new RpcException("forbidden", `${type} is a server-internal command`);
    }
    let command: ClientCommand = input.command;
    // Windows: one spelling per root, so the decider's duplicate check sees `c:/x/` and `C:\x` as one
    if (command.type === "project.create") command = { ...command, rootPath: normalizeRootPath(command.rootPath) };
    if (command.type === "project.create" && command.repo === undefined) {
      const repo = await detectRepoIdentity(command.rootPath, (deps.git ?? ((cwd) => new Git(cwd)))(command.rootPath)).catch(() => undefined);
      if (repo !== undefined) command = { ...command, repo };
    }
    if (command.type === "project.link.add") command = { ...command, path: await resolveDir(command.path) };
    // R12: merge-back defaults live in settings; the decider stays settings-free, so fill them in here
    if (command.type === "thread.merge" && deps.settings) {
      const git = deps.settings.get().git;
      command = { ...command, strategy: command.strategy ?? git.mergeStrategy, deleteBranch: command.deleteBranch ?? git.deleteBranchOnMerge };
    }
    try {
      return await deps.engine.dispatch(command);
    } catch (err) {
      if (err instanceof CommandError) throw new RpcException(err.code, err.message);
      throw err;
    }
  });

  router.register("project.init", async (input, ctx) => {
    if (ctx.agentThreadId !== undefined) throw new RpcException("forbidden", "agents cannot create projects");
    const rootPath = await initProject(input.parentPath, input.name, deps.git ?? ((cwd) => new Git(cwd)));
    try {
      const result = await deps.engine.dispatch({ type: "project.create", title: input.title ?? input.name, rootPath });
      const created = result.events[0]?.event;
      if (created?.type !== "project.created") throw new RpcException("internal", "project.create produced no project");
      return { projectId: created.project.id, rootPath };
    } catch (err) {
      if (err instanceof CommandError) throw new RpcException(err.code, err.message);
      throw err;
    }
  });

  registerProjectEnsure(router, { engine: deps.engine, ...(deps.settings !== undefined ? { settings: deps.settings } : {}), ...(deps.git !== undefined ? { git: deps.git } : {}) });

  router.register("thread.regenerateTitle", async (input) => {
    if (!deps.settings) throw new RpcException("internal", "settings store not configured");
    return regenerateTitle({ engine: deps.engine, registry: deps.registry, settings: deps.settings, ...(deps.tideHome !== undefined ? { tideHome: deps.tideHome } : {}) }, input.threadId);
  });

  router.register("thread.terminalCommand", async (input) => {
    const model = deps.engine.getModel();
    const thread = model.threads[input.threadId];
    if (!thread) throw new RpcException("not-found", `unknown thread ${input.threadId}`);
    const project = model.projects[thread.projectId];
    if (!project) throw new RpcException("not-found", `unknown project ${thread.projectId}`);
    const cwd = threadCwd(thread, project);
    // same rule as the session directory: never resume another harness's session id
    const sessionId = resumableSessionId(thread, model);
    if (sessionId === undefined) return { cwd };
    try {
      const instance = await deps.registry.get(instanceIdOf(thread));
      const command = instance.terminalCommand(sessionId, cwd);
      return command === undefined ? { cwd } : { cwd, command };
    } catch {
      // no driver for this harness on this machine: still tell the client where it lives
      return { cwd };
    }
  });

  router.register("model.get", async () => deps.engine.getModel());

  router.register("thread.activities", async (input) => {
    const model = deps.engine.getModel();
    if (model.threads[input.threadId] === undefined) throw new RpcException("not-found", `unknown thread ${input.threadId}`);
    return { seq: model.seq, activities: threadActivitiesOf(model, input.threadId, input.turnIds) };
  });

  router.register("thread.itemBody", async (input) => {
    const model = deps.engine.getModel();
    if (input.kind === "reasoning") {
      const text = model.messages[input.id]?.reasoning;
      if (text === undefined) throw new RpcException("not-found", `unknown reasoning for message ${input.id}`);
      return { text };
    }
    if (input.kind === "handoff") {
      const text = model.handoffs[input.id]?.text;
      if (text === undefined) throw new RpcException("not-found", `unknown handoff ${input.id}`);
      return { text };
    }
    const text = model.plans[input.id]?.markdown;
    if (text === undefined) throw new RpcException("not-found", `unknown plan ${input.id}`);
    return { text };
  });

  router.registerStream("model.subscribe", async (input, _ctx, emit) => {
    // Subscribe before reading state, buffering anything that lands while we
    // build the catch-up frames, so no event can slip through the gap.
    let live = false;
    let lastSeq = input.fromSeq !== undefined && input.fromSeq >= 0 ? input.fromSeq : -1;
    const buffered: EventRecord[] = [];
    const send = (record: EventRecord): void => emit({ kind: "event", record });
    // R15: live text deltas are merged per message before they hit the socket;
    // catch-up frames read from the store go out raw.
    const coalescer = createDeltaCoalescer(send, deps.coalesceTimer ? { timer: deps.coalesceTimer } : {});
    const push = (record: EventRecord): void => {
      if (record.seq <= lastSeq) return;
      lastSeq = record.seq;
      if (live) coalescer.push(record);
      else send(record);
    };
    const unsubscribeEngine = deps.engine.subscribe((record) => {
      if (live) push(record);
      else buffered.push(record);
    });
    const unsubscribe = (): void => {
      unsubscribeEngine();
      coalescer.close();
    };

    // A client whose model stopped inside a run of text deltas that compaction has since merged
    // into one row cannot resume from a tail (it would miss or repeat text): it gets a snapshot.
    if (input.fromSeq !== undefined && input.fromSeq >= 0 && !deps.store.compaction.inside(input.fromSeq)) {
      for (const record of deps.store.readFrom(input.fromSeq + 1)) push(record);
    } else {
      const model = deps.engine.getModel();
      lastSeq = model.seq;
      const compactBodies = input.compactBodies === true;
      const snapshot =
        input.scope === "resident"
          ? residentModel(model, { compactBodies })
          : compactBodies
            ? compactSnapshotBodies(model)
            : model;
      emit({ kind: "snapshot", model: snapshot });
    }

    live = true;
    for (const record of buffered) push(record);
    return unsubscribe;
  });

  router.register("unsubscribe", async (input, ctx) => ({ ok: ctx.cancelStream(input.id) }));
  router.register("cancel", async (input, ctx) => ({ ok: ctx.cancelCall(input.id) }));
}
