import { hasBackgroundChildren, type CodexMultiAgentMode, type DriverCaps, type HarnessTurnHandle, type McpServerSpec, type NormalizedEvent, type Project, type ProviderInstance, type ProviderKind, type ProviderSession, type ReadModel, type SessionSettings, type Thread, type UserSettings } from "@tide/contracts";
import { THREAD_TOOLS_HINT } from "@tide/tide-mcp";
import { composeSystemPromptAppend, linkedRepoPreamble, resolveLinkedDirs } from "./links.ts";
import type { DriverRegistry } from "./registry.ts";
import { resumeLossOf, type ResumeLoss } from "./sessionNotices.ts";
import { userMcpSkippedText, withUserServers, type UserMcpResult } from "../mcp/userServers.ts";

const IDLE_MS = 30 * 60_000;
const REAP_INTERVAL_MS = 60_000;

interface Entry {
  threadId: string;
  /** the instance id the session was opened on (R8: accounts / ACP agents) */
  providerId: string;
  instance: ProviderInstance;
  cwd: string;
  session: ProviderSession;
  /** what the harness is currently running with; compared against the thread on every turn */
  settings: SessionSettings;
  lastUsedAt: number;
}

/** R8: the registry key of the instance running `thread` (the kind for its default instance). */
export function instanceIdOf(thread: Pick<Thread, "provider" | "providerId">): string {
  return thread.providerId ?? thread.provider;
}

export function codexMultiAgentModeOf(
  thread: Pick<Thread, "provider" | "providerId" | "delegatedBy" | "role">,
  defaults?: UserSettings["providerDefaults"],
): CodexMultiAgentMode | undefined {
  if (thread.provider !== "codex") return undefined;
  if (thread.delegatedBy !== undefined || thread.role === "delegate") return "explicitRequestOnly";
  const id = instanceIdOf(thread);
  return defaults?.[id]?.multiAgentMode ?? defaults?.codex?.multiAgentMode ?? "proactive";
}

export function settingsOf(thread: Thread, defaults?: UserSettings["providerDefaults"]): SessionSettings {
  const multiAgentMode = codexMultiAgentModeOf(thread, defaults);
  return {
    ...(thread.model !== undefined && thread.model !== "" ? { model: thread.model } : {}),
    ...(thread.effort !== undefined && thread.effort !== "" ? { effort: thread.effort } : {}),
    mode: thread.mode,
    interaction: thread.interaction,
    ...(multiAgentMode !== undefined ? { multiAgentMode } : {}),
  };
}

function sameSettings(a: SessionSettings, b: SessionSettings): boolean {
  return a.model === b.model && a.effort === b.effort && a.mode === b.mode && a.interaction === b.interaction && a.multiAgentMode === b.multiAgentMode;
}

/** How a session is opened when the directory has none for the thread. */
export interface OpenHints {
  /** R4: open a new native session continuing this one (thread fork); replaces `resume` */
  forkFrom?: string;
  /**
   * R17: start a brand-new native session (the turn after a `session.boundary`): a live session is
   * closed first and nothing is resumed. A fork wins when both are given.
   */
  fresh?: true;
}

export interface SessionDirectoryOptions {
  registry: DriverRegistry;
  now?: () => number;
  /** how long an untouched session survives */
  idleMs?: number;
  /** Tide's own MCP servers, added on top of the user's native config */
  mcpServers?: McpServerSpec[];
  /** per-thread MCP servers (the Tide board/delegation tools, carrying an agent token) */
  mcp?: { serversFor(threadId: string): McpServerSpec[]; revoke(threadId: string): void };
  /**
   * The user's own MCP servers (Settings › MCP servers) for a session of `provider` in `projectId`,
   * resolved (see mcp/userServers.ts). Re-read per open: a settings change reaches sessions opened
   * after it; a live session keeps what it was opened with.
   */
  userMcp?: (at: { provider: ProviderKind; projectId: string }) => UserMcpResult;
  /** one line naming the harnesses tide_delegate can target right now and their default models; re-read per open */
  harnessHint?: () => string | undefined;
  /** user provider defaults (e.g. Codex multiAgentMode), re-read per open and reconfigure */
  providerDefaults?: () => UserSettings["providerDefaults"];
  /** false in tests: reapIdle() is then driven by hand against a manual clock */
  autoReap?: boolean;
  /** the live read model: who owns a native session id, and which threads have a turn in flight */
  model?: () => ReadModel;
  /** R14: a session's harness started a turn by itself (Claude Code resuming when a background sub-agent reports) */
  onHarnessTurn?: (threadId: string, turn: HarnessTurn) => void;
  /** R14: between turns, a background sub-agent's own tool calls and progress, delivered live */
  onIdleActivity?: (threadId: string, event: NormalizedEvent) => void;
  /**
   * A session was closed (explicitly, on a provider/worktree/settings reopen, by the reaper, at
   * shutdown). Its harness process is gone, and with it any background sub-agent it still ran.
   */
  onClosed?: (threadId: string) => void | Promise<void>;
  log?: (msg: string, data?: unknown) => void;
}

/** R14: a turn the harness started without a `send`; `events` is buffered by the driver and ends after `settled`. */
export type HarnessTurn = HarnessTurnHandle;

/**
 * The provider a thread's `nativeSessionId` belongs to: the harness of its most recently
 * started turn. undefined when no turn has started yet (nothing to contradict the thread).
 */
export function nativeSessionOwner(model: ReadModel, threadId: string): ProviderKind | undefined {
  let owner: { provider: ProviderKind; at: number } | undefined;
  for (const turn of Object.values(model.turns)) {
    if (turn.threadId !== threadId || turn.provider === undefined || turn.startedAt === undefined) continue;
    if (owner === undefined || turn.startedAt >= owner.at) owner = { provider: turn.provider, at: turn.startedAt };
  }
  return owner?.provider;
}

/**
 * The native session id that may be resumed on the thread's *current* provider. A session id
 * minted by another harness is never handed over (the decider clears it on a provider switch;
 * this guards logs written before that rule and any other drift).
 */
export function resumableSessionId(thread: Thread, model?: ReadModel): string | undefined {
  if (thread.nativeSessionId === undefined) return undefined;
  if (model === undefined) return thread.nativeSessionId;
  // switching back to a harness that already ran this thread: its own session is current again
  // (the turns it missed reach it as a delta handoff)
  if (thread.providerSessions?.[instanceIdOf(thread)]?.nativeSessionId === thread.nativeSessionId) return thread.nativeSessionId;
  const owner = nativeSessionOwner(model, thread.id);
  return owner === undefined || owner === thread.provider ? thread.nativeSessionId : undefined;
}

/** A turn is in flight on the thread: its session must survive however long the turn takes. */
export function hasLiveTurn(model: ReadModel, threadId: string): boolean {
  const thread = model.threads[threadId];
  if (!thread) return false;
  if (thread.status === "running") return true;
  const latest = thread.latestTurnId === undefined ? undefined : model.turns[thread.latestTurnId];
  return latest?.status === "requested" || latest?.status === "running";
}

/**
 * The harness still runs work of its own between turns (background sub-agents that have not
 * reported). The driver's answer wins when it gives one: it sees the live process. A driver
 * without the signal falls back to the read model's running background children.
 */
function hasBackgroundWork(session: ProviderSession, model: ReadModel | undefined, threadId: string): boolean {
  if (session.hasBackgroundWork !== undefined) {
    try {
      return session.hasBackgroundWork() === true;
    } catch {
      return false;
    }
  }
  return model !== undefined && hasBackgroundChildren(model, threadId);
}

/** A thread's cwd is its worktree once P2 lands, the repo root until then. */
export function threadCwd(thread: Thread, project: Project): string {
  return thread.worktreePath ?? project.rootPath;
}

/**
 * threadId -> live provider session. Sessions are reused across turns (so the
 * harness keeps its own context) and reaped when a thread goes quiet.
 */
export class SessionDirectory {
  #registry: DriverRegistry;
  #now: () => number;
  #idleMs: number;
  #mcpServers: McpServerSpec[];
  #mcp: { serversFor(threadId: string): McpServerSpec[]; revoke(threadId: string): void } | undefined;
  #userMcp: SessionDirectoryOptions["userMcp"];
  /** info rows for the turn that opened the session (user MCP servers that could not be given) */
  #openNotices = new Map<string, string[]>();
  #harnessHint: (() => string | undefined) | undefined;
  #providerDefaults: (() => UserSettings["providerDefaults"]) | undefined;
  #log: (msg: string, data?: unknown) => void;
  #model: (() => ReadModel) | undefined;
  #onHarnessTurn: ((threadId: string, turn: HarnessTurn) => void) | undefined;
  #onIdleActivity: ((threadId: string, event: NormalizedEvent) => void) | undefined;
  #onClosed: ((threadId: string) => void | Promise<void>) | undefined;
  #entries = new Map<string, Entry>();
  #opening = new Map<string, Promise<ProviderSession>>();
  /** D1: sessions opened on a new native session although a resume was asked for, until the reactor takes it */
  #resumeLost = new Map<string, ResumeLoss>();
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: SessionDirectoryOptions) {
    this.#registry = options.registry;
    this.#now = options.now ?? (() => Date.now());
    this.#idleMs = options.idleMs ?? IDLE_MS;
    this.#mcpServers = options.mcpServers ?? [];
    this.#mcp = options.mcp;
    this.#userMcp = options.userMcp;
    this.#harnessHint = options.harnessHint;
    this.#providerDefaults = options.providerDefaults;
    this.#log = options.log ?? (() => undefined);
    this.#model = options.model;
    this.#onHarnessTurn = options.onHarnessTurn;
    this.#onIdleActivity = options.onIdleActivity;
    this.#onClosed = options.onClosed;
    if (options.autoReap ?? true) {
      this.#timer = setInterval(() => void this.reapIdle(), REAP_INTERVAL_MS);
      this.#timer.unref?.();
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  peek(threadId: string): ProviderSession | undefined {
    return this.#entries.get(threadId)?.session;
  }

  /** The instance's label ("Claude Code", "Claude (work)"), else the thread's kind. */
  labelOf(thread: Pick<Thread, "provider" | "providerId">): string {
    return this.#registry.labelOf(instanceIdOf(thread)) ?? thread.provider;
  }

  /** What the thread's harness instance can do (cached driver status); a bundled kind is its default instance. */
  async caps(providerId: string): Promise<Partial<DriverCaps>> {
    return (await this.#registry.status(providerId)).caps;
  }

  /**
   * C4: whether the instance running the thread's live session declares `harnessTurns` (cached
   * caps); undefined when nothing is known (no live session, no cached status).
   */
  declaresHarnessTurns(threadId: string): boolean | undefined {
    const entry = this.#entries.get(threadId);
    return entry === undefined ? undefined : this.#harnessTurnsOf(entry.providerId);
  }

  #harnessTurnsOf(providerId: string): boolean | undefined {
    const caps = this.#registry.cachedCaps(providerId);
    return caps === undefined ? undefined : caps.harnessTurns === true;
  }

  /** R8: a session still runs on this instance object (the registry defers its disposal). */
  usesInstance(instance: ProviderInstance): boolean {
    for (const entry of this.#entries.values()) if (entry.instance === instance) return true;
    return false;
  }

  /** `hints` only apply when a session has to be opened; a live one is returned as is. */
  async getOrOpen(thread: Thread, project: Project, hints: OpenHints = {}): Promise<ProviderSession> {
    const cwd = threadCwd(thread, project);
    // R17: a fresh session never reuses the live one (closing it ends its background sub-agents too)
    if (hints.fresh === true && hints.forkFrom === undefined && this.#entries.has(thread.id)) await this.close(thread.id);
    const existing = this.#entries.get(thread.id);
    if (existing) {
      if (existing.providerId === instanceIdOf(thread) && existing.cwd === cwd) {
        const wanted = settingsOf(thread, this.#providerDefaults?.());
        if (sameSettings(existing.settings, wanted)) {
          existing.lastUsedAt = this.#now();
          return existing.session;
        }
        // model/mode/plan changed under a live session: switch in place when the driver can,
        // otherwise reopen (resume keeps the harness's own context)
        const result = existing.session.reconfigure ? await this.#reconfigure(existing, wanted) : "reopen";
        if (result === "applied") {
          existing.settings = wanted;
          existing.lastUsedAt = this.#now();
          return existing.session;
        }
        this.#log(`[provider] reopening ${thread.provider} session for ${thread.id} to apply new settings`);
      }
      // provider (or worktree, or settings) changed under the thread: drop the stale session
      await this.close(thread.id);
    }
    const inflight = this.#opening.get(thread.id);
    if (inflight) return inflight;

    const open = this.#open(thread, cwd, project, hints).finally(() => this.#opening.delete(thread.id));
    this.#opening.set(thread.id, open);
    return open;
  }

  async #open(thread: Thread, cwd: string, project: Project, hints: OpenHints): Promise<ProviderSession> {
    const providerId = instanceIdOf(thread);
    const instance = await this.#registry.get(providerId);
    const linkedDirs = resolveLinkedDirs(thread, project);
    // every session that carries Tide's MCP server learns about the thread tools it exposes
    const hasTideTools = this.#mcp !== undefined || this.#mcpServers.length > 0;
    const tideTools = hasTideTools ? THREAD_TOOLS_HINT : undefined;
    const harnesses = hasTideTools ? this.#harnessHint?.() : undefined;
    const systemPromptAppend = composeSystemPromptAppend(linkedRepoPreamble(project, linkedDirs), tideTools, harnesses);
    const resume = hints.forkFrom !== undefined || hints.fresh === true ? undefined : resumableSessionId(thread, this.#model?.());
    const defaults = this.#providerDefaults?.();
    const isDelegate = thread.delegatedBy !== undefined || thread.role === "delegate";
    const multiAgentMode = codexMultiAgentModeOf(thread, defaults);
    const mcp = withUserServers(this.#userMcp?.({ provider: thread.provider, projectId: project.id }) ?? { specs: [], skipped: [] }, [...this.#mcpServers, ...(this.#mcp?.serversFor(thread.id) ?? [])]);
    const session = await instance.openSession({
      threadId: thread.id,
      cwd,
      ...(resume !== undefined ? { resume } : {}),
      ...(hints.forkFrom !== undefined ? { forkFrom: hints.forkFrom } : {}),
      ...(thread.model !== undefined && thread.model !== "" ? { model: thread.model } : {}),
      ...(thread.effort !== undefined && thread.effort !== "" ? { effort: thread.effort } : {}),
      mode: thread.mode,
      interaction: thread.interaction,
      ...(isDelegate ? { isDelegate: true } : {}),
      ...(multiAgentMode !== undefined ? { multiAgentMode } : {}),
      mcpServers: mcp.specs,
      ...(linkedDirs.length > 0 ? { linkedDirs } : {}),
      ...(systemPromptAppend !== undefined ? { systemPromptAppend } : {}),
    });
    // subscribed before the session is handed out, so no harness turn can start unobserved. C4: a
    // driver method alone is not a promise; an instance whose cached caps lack `harnessTurns` is
    // not subscribed. Caps not read yet are not fetched here (opening stays one driver call): the
    // reactor checks them when a harness turn arrives, and idle activity is checked per event.
    const harnessTurns = this.#harnessTurnsOf(providerId) !== false;
    const onHarnessTurn = this.#onHarnessTurn;
    if (harnessTurns && onHarnessTurn !== undefined && session.onHarnessTurn !== undefined) {
      const threadId = thread.id;
      session.onHarnessTurn((turn) => {
        this.touch(threadId);
        try {
          onHarnessTurn(threadId, turn);
        } catch (err) {
          this.#log("[provider] harness turn listener failed", err);
        }
      });
    }
    const onIdleActivity = this.#onIdleActivity;
    if (harnessTurns && onIdleActivity !== undefined && session.onIdleActivity !== undefined) {
      const threadId = thread.id;
      session.onIdleActivity((event) => {
        if (this.#harnessTurnsOf(providerId) === false) return;
        this.touch(threadId);
        try {
          onIdleActivity(threadId, event);
        } catch (err) {
          this.#log("[provider] idle activity listener failed", err);
        }
      });
    }
    this.#entries.set(thread.id, { threadId: thread.id, providerId, instance, cwd, session, settings: settingsOf(thread, defaults), lastUsedAt: this.#now() });
    const loss = resume !== undefined ? resumeLossOf(session, this.#registry.cachedCaps(providerId), this.#registry.labelOf(providerId) ?? thread.provider) : undefined;
    if (loss !== undefined) {
      this.#log(`[provider] ${thread.id}: resume of ${resume} did not hold (${loss.reason}); a new native session started`);
      this.#resumeLost.set(thread.id, loss);
    } else this.#resumeLost.delete(thread.id);
    if (mcp.skipped.length > 0) this.#openNotices.set(thread.id, mcp.skipped.map(userMcpSkippedText));
    else this.#openNotices.delete(thread.id);
    return session;
  }

  /**
   * D1: the session just opened for the thread is a new native session although the server asked
   * to resume one. Read once (the reactor records the boundary on the turn that opened it).
   */
  /** Info rows for the turn that opened the thread's session; taken once. */
  takeOpenNotices(threadId: string): string[] {
    const notices = this.#openNotices.get(threadId) ?? [];
    this.#openNotices.delete(threadId);
    return notices;
  }

  takeResumeLoss(threadId: string): ResumeLoss | undefined {
    const loss = this.#resumeLost.get(threadId);
    this.#resumeLost.delete(threadId);
    return loss;
  }

  /**
   * Applies a thread's runtime mode change immediately to a live session (including mid-turn).
   * Never closes/reopens the session: if the driver answers `reopen`, `entry.settings.mode` stays
   * stale so the next turn's `getOrOpen` applies or reopens cleanly once idle.
   */
  async syncMode(thread: Thread): Promise<void> {
    const existing = this.#entries.get(thread.id);
    if (!existing || existing.providerId !== instanceIdOf(thread)) return;
    if (existing.settings.mode === thread.mode) return;
    if (!existing.session.reconfigure) return;
    const next: SessionSettings = { ...existing.settings, mode: thread.mode };
    const result = await this.#reconfigure(existing, next);
    if (result === "applied") {
      existing.settings = next;
      existing.lastUsedAt = this.#now();
    }
  }

  async #reconfigure(entry: Entry, wanted: SessionSettings): Promise<"applied" | "reopen"> {
    try {
      return await entry.session.reconfigure!(wanted);
    } catch (err) {
      this.#log("[provider] reconfigure failed; reopening", err);
      return "reopen";
    }
  }

  touch(threadId: string): void {
    const entry = this.#entries.get(threadId);
    if (entry) entry.lastUsedAt = this.#now();
  }

  async close(threadId: string): Promise<void> {
    const entry = this.#entries.get(threadId);
    if (!entry) return;
    this.#entries.delete(threadId);
    this.#resumeLost.delete(threadId);
    this.#openNotices.delete(threadId);
    // the agent token only lives as long as the harness process that was handed it
    this.#mcp?.revoke(threadId);
    try {
      await entry.session.close();
    } catch (err) {
      this.#log("[provider] session close failed", err);
    }
    try {
      await this.#onClosed?.(threadId);
    } catch (err) {
      this.#log("[provider] session-closed listener failed", err);
    }
    // an instance replaced in settings while this session ran can go now
    await this.#registry.sweepRetired();
  }

  /**
   * Closes every session untouched for longer than idleMs. A thread with a turn in flight is
   * never reaped, however long the harness has been quiet (a long tool call emits nothing), nor
   * is a session whose harness still runs background work (sub-agents that have not reported).
   */
  async reapIdle(): Promise<string[]> {
    const cutoff = this.#now() - this.#idleMs;
    const model = this.#model?.();
    const stale = [...this.#entries.values()]
      .filter((e) => e.lastUsedAt <= cutoff && !(model !== undefined && hasLiveTurn(model, e.threadId)) && !hasBackgroundWork(e.session, model, e.threadId))
      .map((e) => e.threadId);
    for (const threadId of stale) await this.close(threadId);
    return stale;
  }

  async closeAll(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const threadId of [...this.#entries.keys()]) await this.close(threadId);
  }
}
