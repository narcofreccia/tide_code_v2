import type {
  ApprovalDecision,
  DriverEnv,
  NormalizedEvent,
  OpenSessionOptions,
  ProviderSession,
  ReconfigureResult,
  SessionSettings,
  TurnInput,
} from "@tide/contracts";
import { AsyncQueue } from "./async-queue.ts";
import { eventSessionId, type EventHub } from "./hub.ts";
import { TurnFence } from "./fence.ts";
import { OpencodeNormalizer, ZERO_TOKENS } from "./normalize.ts";
import { grantCovers, replyFor, sessionRuleset, userRules, type SessionGrant } from "./permissions.ts";
import { rollbackTarget } from "./turns.ts";
import type { OpencodeApi, PromptFile } from "./types.ts";
import { CHECK_TIMEOUT_MS, commandOutcome, newestMessage, UNCONFIRMED_COMMAND } from "./reconcile.ts";
import { routeSlash, type SlashCatalog, type SlashRoute } from "./slash.ts";
import type { EventOf, FormValue, ModelRef, OpencodeEvent, PermissionRule, WireConfigEntry, WireForm, WireTokens } from "./wire.ts";

export interface AgentChoice {
  /** agent for `interaction: default` — the user's `default_agent` or first primary agent */
  build: string;
  /** agent for `interaction: plan`, when the server has one */
  plan?: string;
}

export interface SessionDeps {
  api: OpencodeApi;
  hub: EventHub;
  agents: AgentChoice;
  /** the user's config entries, for replaying their rules (see `permissions.ts`) */
  config?: WireConfigEntry[];
  model?: ModelRef;
  contextWindow?: number;
  /** resolves `provider/model` ids for `reconfigure` (catalog lookup lives in the instance) */
  resolveModel?: (id: string | undefined, effort?: string) => Promise<{ model?: ModelRef; contextWindow?: number }>;
  /** cumulative usage of a resumed session, so the first turn reports a delta */
  baseline?: { cost: number; tokens: WireTokens };
  /** this directory's slash commands + skills (lazy, cached by the instance); absent = no routing */
  slash?: () => Promise<SlashCatalog>;
  /** thread-scoped MCP registrations to remove on close */
  mcpNames?: string[];
  /** one-line info rows for the first turn (Tide's MCP server did not register) */
  notices?: string[];
  onClosed?: (session: OpencodeSession) => void;
  /** per status/history read after a native command (default `CHECK_TIMEOUT_MS`) */
  checkTimeoutMs?: number;
}

function promptFiles(input: TurnInput): PromptFile[] {
  return (input.images ?? []).map((image, index) => ({ uri: `data:${image.mediaType};base64,${image.data}`, name: `image-${index + 1}` }));
}

export function agentFor(choice: AgentChoice, interaction: SessionSettings["interaction"]): string {
  return interaction === "plan" ? (choice.plan ?? choice.build) : choice.build;
}

/**
 * One OpenCode 2 session. Turns are serial: `send()` admits a prompt and the hub's event
 * stream is the only completion signal (`session.execution.*`), so a second concurrent turn
 * is refused rather than interleaving two `settled`s. `steer()` is the same prompt route with
 * `delivery: "steer"`, which the server promotes into the running execution.
 */
export class OpencodeSession implements ProviderSession {
  nativeSessionId: string;

  #env: DriverEnv;
  #options: OpenSessionOptions;
  #deps: SessionDeps;
  #settings: SessionSettings;
  #agent: string;
  #mailbox: AsyncQueue<NormalizedEvent> | undefined;
  #normalizer: OpencodeNormalizer | undefined;
  #baseline: { cost: number; tokens: WireTokens };
  #forms = new Map<string, WireForm>();
  /** open permission asks by request id; `sessionId` is the session that asked (this one or a sub-agent's) */
  #pending = new Map<string, { action: string; resources: string[]; save: string[]; sessionId: string }>();
  /** sub-agent sessions followed on the hub during the running turn -> stop following */
  #children = new Map<string, () => void>();
  #grants: SessionGrant[] = [];
  #unsubscribe: () => void;
  #turnActive = false;
  #closed = false;
  /** per send of this process: the admitted user message id, undefined when it was refused */
  #turns: (string | undefined)[] = [];
  #notices: string[];
  /** a command ended unconfirmed: its execution events may still arrive */
  #unsettled = false;
  /** set for a turn that follows an unconfirmed command */
  #fence: TurnFence | undefined;
  /** steers sent during the running turn that the server has not refused */
  #steers: Promise<boolean>[] = [];

  constructor(env: DriverEnv, options: OpenSessionOptions, deps: SessionDeps, sessionId: string) {
    this.#env = env;
    this.#options = options;
    this.#deps = deps;
    this.#settings = { ...(options.model !== undefined ? { model: options.model } : {}), ...(options.effort !== undefined ? { effort: options.effort } : {}), mode: options.mode, interaction: options.interaction };
    this.#agent = agentFor(deps.agents, options.interaction);
    this.#baseline = deps.baseline ?? { cost: 0, tokens: ZERO_TOKENS };
    this.#notices = [...(deps.notices ?? [])];
    this.nativeSessionId = sessionId;
    this.#unsubscribe = deps.hub.add(sessionId, { onEvent: (event) => this.#onEvent(event), onStreamEnd: (reason) => this.#onStreamEnd(reason) }, true);
  }

  get agent(): string {
    return this.#agent;
  }

  /** The ruleset this session should carry for the given settings. */
  ruleset(settings: SessionSettings = this.#settings): PermissionRule[] {
    const agent = agentFor(this.#deps.agents, settings.interaction);
    return sessionRuleset(settings.mode, settings.interaction, this.#options.cwd, this.#options.linkedDirs ?? [], userRules(this.#deps.config, agent));
  }

  send(input: TurnInput): AsyncIterable<NormalizedEvent> {
    if (this.#closed) throw new Error("opencode session is closed");
    if (this.#turnActive) throw new Error("busy: a turn is already running on this opencode session");
    this.#turnActive = true;
    this.#steers = [];
    const mailbox = new AsyncQueue<NormalizedEvent>();
    this.#mailbox = mailbox;
    this.#fence = this.#unsettled ? new TurnFence() : undefined;
    this.#normalizer = new OpencodeNormalizer({
      sessionId: this.nativeSessionId,
      directory: this.#options.cwd,
      baseline: this.#baseline,
      ...(this.#deps.contextWindow !== undefined ? { contextWindow: this.#deps.contextWindow } : {}),
      onUnknown: (type) => {
        if (process.env["TIDE_DEBUG_OPENCODE"]) this.#env.log(`[opencode] unhandled event ${type}`);
      },
      onChildSession: (childId, parentId, created) => this.#followChild(childId, parentId, created),
    });
    if (this.#fence) this.#normalizer.fence(this.#fence);
    const self = this;
    async function* stream(): AsyncGenerator<NormalizedEvent, void> {
      const pump = self.#pump(mailbox, input);
      try {
        const model = self.#deps.model;
        yield { type: "session", nativeSessionId: self.nativeSessionId, ...(model ? { model: `${model.providerID}/${model.id}` } : {}) };
        for (const text of self.#notices.splice(0)) yield { type: "activity", activity: { kind: "info", text } };
        for await (const event of mailbox.drain()) yield event;
        await pump;
      } finally {
        const latest = self.#normalizer?.latestUsage;
        if (latest) self.#baseline = latest;
        self.#unfollowChildren();
        self.#turnActive = false;
        self.#mailbox = undefined;
        self.#normalizer = undefined;
      }
    }
    return stream();
  }

  async #pump(mailbox: AsyncQueue<NormalizedEvent>, input: TurnInput): Promise<void> {
    // a late failure belongs to this turn only, even if the next one has begun
    const normalizer = this.#normalizer;
    const fence = this.#fence;
    try {
      // Subscribe before prompting: the stream is the only place a turn's events appear.
      await this.#deps.hub.ensure();
      const files = promptFiles(input);
      const route = await this.#route(input.text);
      if (route.kind === "command") {
        await this.#command(mailbox, { name: route.name, text: route.text, ...(files.length > 0 ? { files } : {}) });
        return;
      }
      fence?.sending();
      const admitted = await this.#deps.api.prompt({
        sessionId: this.nativeSessionId,
        text: route.text,
        ...(files.length > 0 ? { files } : {}),
        ...(route.kind === "skill" ? { skills: [route.skill] } : {}),
      });
      // without an id this process can't tell its turns apart; rollback then reads the session
      if (admitted?.id === undefined) this.#turns = [];
      else this.#turns.push(admitted.id);
      const end = fence?.admit(admitted?.id);
      if (end && this.#mailbox === mailbox) this.#onEvent(end);
    } catch (error) {
      this.#turns.push(undefined);
      if (this.#mailbox === mailbox) this.#push(normalizer?.abort(error instanceof Error ? error.message : String(error)) ?? []);
      mailbox.close();
    }
  }

  get #checkTimeout(): number {
    return this.#deps.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  }

  /** Runs a native command, then ends the turn here if no execution will (see `reconcile.ts`). */
  async #command(mailbox: AsyncQueue<NormalizedEvent>, command: { name: string; text: string; files?: PromptFile[] }): Promise<void> {
    const { api } = this.#deps;
    const sessionId = this.nativeSessionId;
    const normalizer = this.#normalizer;
    const fence = this.#fence;
    const before = await newestMessage(api, sessionId, this.#checkTimeout).then(
      (message) => message?.id ?? null,
      () => undefined,
    );
    fence?.sending();
    fence?.admit(undefined);
    await api.runCommand({ sessionId, ...command });
    const recorded = this.#turns;
    // a command answers without a message id
    this.#turns = [];
    /** the stream owns the turn's end (or already delivered it) */
    const owned = (): boolean => this.#mailbox !== mailbox || !normalizer || normalizer.settled || normalizer.executionStarted;
    if (owned()) return;
    let outcome: "running" | "none" | "unknown";
    try {
      outcome = await commandOutcome(api, sessionId, before, this.#checkTimeout);
    } catch (error) {
      this.#env.log(`[opencode] could not check command /${command.name}: ${error instanceof Error ? error.message : String(error)}`);
      outcome = "unknown";
    }
    // an accepted steer runs an execution, whose end is then the turn's
    const steered = (await Promise.all(this.#steers)).includes(true);
    // fenced, "running" may be the earlier command's execution: with nothing of ours enqueued, don't wait on it
    if (owned() || steered || (outcome === "running" && !fence)) return;
    if (outcome === "none") {
      // nothing reached the model, so rollback has nothing to drop for this turn
      this.#turns = [...recorded, undefined];
      this.#push(normalizer!.finish());
    } else {
      this.#unsettled = true;
      this.#push(normalizer!.abort(UNCONFIRMED_COMMAND));
    }
  }

  /** `/name args` → custom command route or skill attachment; anything unmatched goes through verbatim. */
  async #route(text: string): Promise<SlashRoute> {
    if (!text.trimStart().startsWith("/") || !this.#deps.slash) return { kind: "prompt", text };
    try {
      return routeSlash(text, await this.#deps.slash());
    } catch (error) {
      this.#env.log(`[opencode] could not list commands/skills: ${error instanceof Error ? error.message : String(error)}`);
      return { kind: "prompt", text };
    }
  }

  #push(events: NormalizedEvent[]): void {
    const mailbox = this.#mailbox;
    if (!mailbox) return;
    for (const event of events) {
      mailbox.push(event);
      if (event.type === "settled") mailbox.close();
    }
  }

  /**
   * A sub-agent's child session: its events reach this session's listener until the turn
   * ends. A new child copies the parent's ruleset at creation (core `Session.create`:
   * `permissions ?? parent.permissions`), so it already carries the thread's mode. A resumed
   * child keeps the ruleset of the turn that created it, so the current one is applied.
   */
  #followChild(childId: string, parentId: string, created: boolean): void {
    if (this.#closed || this.#children.has(childId)) return;
    this.#children.set(childId, this.#deps.hub.follow(childId, parentId));
    if (created) return;
    this.#deps.api.setPermissions({ sessionId: childId, permissions: this.ruleset() }).catch((error: unknown) => {
      this.#env.log(`[opencode] could not apply the thread's permissions to sub-agent session ${childId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  #unfollowChildren(): void {
    for (const unfollow of this.#children.values()) unfollow();
    this.#children.clear();
  }

  #onEvent(event: OpencodeEvent): void {
    const normalizer = this.#normalizer;
    const origin = eventSessionId(event);
    // a sub-agent's request is ours only while its turn runs (the hub stops delivering after)
    const ours = origin === this.nativeSessionId || (origin !== undefined && normalizer?.owns(origin) === true);
    if (event.type === "form.created" && ours) {
      const form = (event as EventOf<"form.created">).data.form as unknown as WireForm;
      this.#forms.set(form.id, form);
    }
    if (event.type === "permission.asked" && ours && origin !== undefined) {
      const asked = (event as EventOf<"permission.asked">).data;
      // "accept for session": answered here, never surfaced again in this thread (sub-agents included)
      if (grantCovers(this.#grants, asked.action, asked.resources)) {
        void this.#reply(origin, asked.id, "once");
        return;
      }
      this.#pending.set(asked.id, { action: asked.action, resources: asked.resources, save: asked.save ?? [], sessionId: origin });
    }
    const events = normalizer?.next(event) ?? [];
    // this turn saw its own execution through, so nothing older is outstanding
    if (normalizer?.executionStarted && normalizer.settled) this.#unsettled = false;
    this.#push(events);
  }

  /** The hub's stream died (server gone): the running turn can never settle on its own. */
  #onStreamEnd(reason: string): void {
    this.#push(this.#normalizer?.abort(reason) ?? []);
  }

  async #reply(sessionId: string, requestId: string, decision: "once" | "always" | "reject"): Promise<void> {
    try {
      await this.#deps.api.replyPermission({ sessionId, requestId, decision });
    } catch (error) {
      this.#env.log(`[opencode] permission reply ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async respondApproval(requestId: string, decision: ApprovalDecision): Promise<void> {
    const pending = this.#pending.get(requestId);
    this.#pending.delete(requestId);
    if (decision === "acceptForSession" && pending) {
      const patterns = pending.save.length > 0 ? pending.save : pending.resources;
      this.#grants.push({ action: pending.action, patterns });
    }
    // the reply goes to the session that asked: a sub-agent's ask lives in its child session
    await this.#deps.api.replyPermission({ sessionId: pending?.sessionId ?? this.nativeSessionId, requestId, decision: replyFor(decision) });
  }

  /**
   * `answers` is keyed by the form's field keys (`q0`, `q1`, … for the question tool); values
   * are option labels (or free text), mapped back to the option values the form expects.
   */
  async respondUserInput(requestId: string, answers: Record<string, unknown>): Promise<void> {
    const form = this.#forms.get(requestId);
    this.#forms.delete(requestId);
    const answer: Record<string, FormValue> = {};
    for (const field of form?.fields ?? []) {
      const raw = answers[field.key];
      const toValue = (label: string): string => field.options?.find((option) => option.label === label)?.value ?? label;
      if (Array.isArray(raw)) answer[field.key] = raw.filter((value): value is string => typeof value === "string").map(toValue);
      else if (typeof raw === "string") answer[field.key] = field.type === "multiselect" ? [toValue(raw)] : toValue(raw);
      else if (typeof raw === "number" || typeof raw === "boolean") answer[field.key] = raw;
    }
    if (form === undefined) for (const [key, value] of Object.entries(answers)) if (typeof value === "string") answer[key] = value;
    await this.#deps.api.replyForm({ sessionId: form?.sessionID ?? this.nativeSessionId, formId: requestId, answer });
  }

  /**
   * Everything a settings change touches can change in place in v2 (verified on 2.0.27):
   * `POST /session/:id/model`, `POST /session/:id/agent` and `PATCH /session/:id {permissions}`.
   * Any failure answers `reopen` so the server falls back to close + resume.
   */
  async reconfigure(settings: SessionSettings): Promise<ReconfigureResult> {
    try {
      const api = this.#deps.api;
      const effortChanged = settings.effort !== this.#settings.effort;
      if ((settings.model !== this.#settings.model || effortChanged) && this.#deps.resolveModel) {
        // the variant (effort) lives on the model ref, so an effort change re-sends the model
        const resolved = await this.#deps.resolveModel(settings.model, settings.effort);
        if (!resolved.model && effortChanged && this.#deps.model) {
          // effort cleared on an unpinned thread: re-send the live model without a variant
          const { variant: _dropped, ...bare } = this.#deps.model;
          resolved.model = bare;
        }
        if (resolved.model) {
          await api.switchModel({ sessionId: this.nativeSessionId, model: resolved.model });
          this.#deps.model = resolved.model;
          if (resolved.contextWindow !== undefined) this.#deps.contextWindow = resolved.contextWindow;
        }
      }
      const agent = agentFor(this.#deps.agents, settings.interaction);
      if (agent !== this.#agent) await api.switchAgent({ sessionId: this.nativeSessionId, agent });
      this.#agent = agent;
      if (settings.mode !== this.#settings.mode || settings.interaction !== this.#settings.interaction) {
        const permissions = this.ruleset(settings);
        await api.setPermissions({ sessionId: this.nativeSessionId, permissions });
        // sub-agents running now hold a copy of the old ruleset
        for (const childId of this.#children.keys()) {
          await api.setPermissions({ sessionId: childId, permissions }).catch((error: unknown) => {
            this.#env.log(`[opencode] could not update sub-agent session ${childId}'s permissions: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      this.#settings = { ...settings };
      return "applied";
    } catch (error) {
      this.#env.log(`[opencode] in-place reconfigure failed, reopening: ${error instanceof Error ? error.message : String(error)}`);
      return "reopen";
    }
  }

  /**
   * `POST /api/session/:id/prompt {delivery: "steer"}`: the server queues it in the session inbox
   * and promotes it at the running execution's next step boundary (core 2.0.27 SessionInbox
   * `promote`, run-coordinator `wake` → same execution), so tools are not interrupted and the
   * running `send()` settles once, on that execution's end.
   */
  async steer(input: TurnInput): Promise<void> {
    if (this.#closed) throw new Error("opencode session is closed");
    if (!this.#turnActive) throw new Error("no turn is running on this opencode session");
    const files = promptFiles(input);
    const sent = this.#deps.api.prompt({ sessionId: this.nativeSessionId, text: input.text, delivery: "steer", ...(files.length > 0 ? { files } : {}) });
    this.#steers.push(
      sent.then(
        () => true,
        () => false,
      ),
    );
    await sent;
  }

  /**
   * `revert/stage {messageID, files: false}` + `revert/commit` on the user message that started
   * the oldest dropped turn: the server deletes every message from it on. `files: false` because
   * Tide restores the worktree from its own checkpoints.
   */
  async rollback(turns: number): Promise<void> {
    if (this.#closed) throw new Error("opencode session is closed");
    if (this.#turnActive) throw new Error("busy: cannot roll back while a turn is running");
    if (!Number.isInteger(turns) || turns < 0) throw new Error(`invalid rollback count ${turns}`);
    if (turns === 0) return;
    const api = this.#deps.api;
    const target = await rollbackTarget(api, this.nativeSessionId, this.#turns, turns);
    if (target !== undefined) {
      await api.revertStage({ sessionId: this.nativeSessionId, messageId: target, files: false });
      await api.revertCommit({ sessionId: this.nativeSessionId });
      // usage deltas are taken against the session totals; re-read them after the cut
      try {
        const info = await api.getSession({ sessionId: this.nativeSessionId });
        this.#baseline = { cost: info.cost, tokens: info.tokens };
      } catch (error) {
        this.#env.log(`[opencode] could not re-read usage after rollback: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#turns = this.#turns.slice(0, Math.max(0, this.#turns.length - turns));
  }

  /**
   * Interrupting the parent interrupts a foreground sub-agent too (core's subagent tool:
   * `onInterrupt → sessions.interrupt(child)`), but a `background: true` one keeps running.
   * Every child followed in this turn is therefore interrupted as well; an idle one ignores it.
   */
  async interrupt(): Promise<void> {
    const normalizer = this.#normalizer;
    const fence = this.#fence;
    normalizer?.markInterrupted();
    const sessions = [this.nativeSessionId, ...this.#children.keys()];
    await Promise.all(
      sessions.map(async (sessionId) => {
        try {
          await this.#deps.api.interrupt({ sessionId });
        } catch (error) {
          this.#env.log(`[opencode] interrupt of ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    );
    // nothing of ours is executing, so the server may have no end to send
    if (fence && !fence.owned && this.#normalizer === normalizer) this.#push(normalizer?.finish() ?? []);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    this.#unfollowChildren();
    this.#mailbox?.close();
    // MCP registrations are per location on a shared server; this thread's must go with it.
    for (const name of this.#deps.mcpNames ?? []) {
      try {
        await this.#deps.api.removeMcpServer({ directory: this.#options.cwd, name });
      } catch (error) {
        this.#env.log(`[opencode] could not remove MCP server ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.#deps.onClosed?.(this);
  }
}
