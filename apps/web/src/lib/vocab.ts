import { isThreadMerged, limitedView, type LimitedView } from "@tide/client";
import { BUNDLED_PROVIDER_KINDS } from "@tide/contracts";
import type { InteractionMode, ProviderKind, ProviderStatusDto, ReadModel, RuntimeMode, Thread } from "@tide/contracts";
import { relativeUntil } from "./relativeTime.ts";

/** The harnesses Tide ships a driver for; each always has a default instance whose id is the kind. */
export const BUNDLED_PROVIDERS: ProviderKind[] = [...BUNDLED_PROVIDER_KINDS];

/** `agy` keeps every Google sign-in in one OS keyring entry, so a second account would silently be the first. */
export const SINGLE_ACCOUNT_KINDS: ReadonlySet<ProviderKind> = new Set(["antigravity"]);

/** Every kind; `acp` has no default instance — each ACP agent is its own configured instance. */
export const PROVIDERS: ProviderKind[] = [...BUNDLED_PROVIDERS, "acp"];

/** Display names; the wire uses the lowercase kind. */
export const PROVIDER_LABELS: Record<ProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
  acp: "ACP agent",
};

/** One-letter harness mark, used where a full name does not fit (rail tooltips). */
export const PROVIDER_MONOGRAMS: Record<ProviderKind, string> = { claude: "C", codex: "X", opencode: "O", pi: "P", antigravity: "G", acp: "A" };

export function isProviderKind(value: string): value is ProviderKind {
  return (PROVIDERS as string[]).includes(value);
}

/** The kind an instance id belongs to: `"codex:work"` → `codex`; undefined when it names none. */
export function kindOfId(id: string): ProviderKind | undefined {
  const head = id.split(":")[0] ?? "";
  return isProviderKind(head) ? head : undefined;
}

/** The instance a thread runs on; absent `providerId` means the kind's default instance. */
export function providerIdOf(thread: { provider: ProviderKind; providerId?: string }): string {
  return thread.providerId ?? thread.provider;
}

/**
 * Display name of an instance: the server's label (`Codex · work`, `Gemini CLI`),
 * else the kind's name for a bare kind, else the id itself.
 */
export function instanceLabel(providers: readonly ProviderStatusDto[], id: string): string {
  const exact = providers.find((p) => p.id === id);
  if (exact?.label) return exact.label;
  if (isProviderKind(id)) return PROVIDER_LABELS[id];
  return id;
}

/** A thread's harness as the user reads it; the instance label when it is not the kind's default. */
export function threadHarnessLabel(
  providers: readonly ProviderStatusDto[],
  thread: { provider: ProviderKind; providerId?: string },
): string {
  const id = providerIdOf(thread);
  return id === thread.provider ? PROVIDER_LABELS[thread.provider] : instanceLabel(providers, id);
}
export const RUNTIME_MODES: RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
export const INTERACTION_MODES: InteractionMode[] = ["default", "plan"];

export const RUNTIME_MODE_LABELS: Record<RuntimeMode, string> = {
  "approval-required": "Ask first",
  "auto-accept-edits": "Auto-edit",
  auto: "Auto",
  "full-access": "Full access",
};
export const RUNTIME_MODE_HINTS: Record<RuntimeMode, string> = {
  "approval-required": "Asks before every edit and command",
  "auto-accept-edits": "Edits files freely, asks before commands",
  auto: "The agent decides when to ask",
  "full-access": "Never asks — use with care",
};

/**
 * Where a mode means something else on one harness than RUNTIME_MODE_HINTS says. The ONE place
 * for these captions; the facts are in docs/internals/providers.md § "What differs per harness"
 * (Claude's `auto` is its own classifier, which the generic hint already describes).
 */
export const RUNTIME_MODE_KIND_HINTS: Partial<Record<ProviderKind, Partial<Record<RuntimeMode, string>>>> = {
  codex: { auto: "Never asks; commands run in Codex's workspace sandbox" },
  opencode: { auto: "Edits, shell commands and web fetches run without asking" },
  pi: { auto: "Auto on Pi runs every tool without asking (pi has no sandbox)" },
  antigravity: { auto: "Approves every request the agent makes, commands included" },
  acp: { auto: "Approves every request the agent makes, commands included" },
};

/** The mode's caption for a harness kind (falls back to the generic hint). */
export function runtimeModeHint(mode: RuntimeMode, kind?: ProviderKind): string {
  return (kind === undefined ? undefined : RUNTIME_MODE_KIND_HINTS[kind]?.[mode]) ?? RUNTIME_MODE_HINTS[mode];
}

/** A mode picker's options for one harness kind: the caption under each follows `runtimeModeHint`. */
export function runtimeModeOptions(kind?: ProviderKind): { value: RuntimeMode; label: string; description: string }[] {
  return RUNTIME_MODES.map((mode) => ({ value: mode, label: RUNTIME_MODE_LABELS[mode], description: runtimeModeHint(mode, kind) }));
}

export const INTERACTION_LABELS: Record<InteractionMode, string> = { default: "Build", plan: "Plan" };
export const INTERACTION_HINTS: Record<InteractionMode, string> = {
  default: "Makes changes",
  plan: "Proposes a plan first; changes nothing until you approve",
};

export const DEFAULT_MODEL_LABEL = "Default model";
/** `name` is a kind or an instance label */
const nameOf = (name: string): string => (isProviderKind(name) ? PROVIDER_LABELS[name] : name);
export const defaultModelHint = (name: string): string => `Whatever ${nameOf(name)} picks`;
/** The hint on the model the harness itself marks as its default. */
export const harnessDefaultHint = (name: string): string => `${nameOf(name)}'s default`;

/** One status language: every surface (header chip, status bar, rail glyph) derives from this. */
export type ThreadStateKey =
  | "idle"
  | "running"
  | "needs"
  | "error"
  | "interrupted"
  | "interrupting"
  | "limited"
  | "snoozed"
  | "merged"
  /** the turn settled but sub-agents it launched still work in the background */
  | "background";

export const THREAD_STATE_WORDS: Record<ThreadStateKey, string> = {
  idle: "Idle",
  running: "Running",
  needs: "Needs you",
  error: "Error",
  interrupted: "Interrupted",
  interrupting: "interrupting…",
  limited: "Limited",
  snoozed: "Snoozed",
  merged: "Merged",
  background: "Working in background",
};

/**
 * Precedence: stopping, waiting on the user, limited, snoozed, then run state; a thread
 * between turns with sub-agents still working (`background` = how many) reads Background,
 * an idle merged branch reads Merged.
 */
export function threadStateKey(thread: Thread, now: number = Date.now(), background = 0): ThreadStateKey {
  if (thread.interrupting === true) return "interrupting";
  if (thread.attention) return "needs";
  if (thread.limited) return "limited";
  if (thread.snoozedUntil !== undefined && thread.snoozedUntil > now) return "snoozed";
  if (background > 0 && thread.status !== "running") return "background";
  if (thread.status === "idle" && isThreadMerged(thread)) return "merged";
  return thread.status;
}

const n = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** `2 agents`, `1 shell command`, `1 agent, 2 shell commands`: `count` is the total, `shells` the part that is shell commands. */
function backgroundWork(count: number, shells: number, agent: [string, string]): string {
  const agents = count - shells;
  if (shells <= 0) return n(count, ...agent);
  if (agents <= 0) return n(shells, "shell command", "shell commands");
  return `${n(agents, ...agent)}, ${n(shells, "shell command", "shell commands")}`;
}

/** `1 agent in background`, `3 agents in background`, `2 shell commands in background` */
export function backgroundAgentsText(count: number, shells = 0): string {
  return `${backgroundWork(count, shells, ["agent", "agents"])} in background`;
}

/** `1 sub-agent working in the background` — the rail's tooltip. */
export function backgroundAgentsTip(count: number, shells = 0): string {
  return `${backgroundWork(count, shells, ["sub-agent", "sub-agents"])} working in the background`;
}

/**
 * R20: a limited thread in its three phases. `Waiting for limit reset · in 3h` while the reset is
 * ahead; once the window reopened `Limit reset, continue?` (policy manual) or `Resuming` (reset);
 * `Limited · reset unknown` when the harness gave no time and nothing was heard since.
 */
export function limitedText(view: LimitedView, now: number = Date.now()): string {
  if (view.phase === "ready") return view.policy === "manual" ? "Limit reset, continue?" : "Resuming";
  if (view.phase === "unknown" || view.resetsAt === undefined) return "Limited · reset unknown";
  return `Waiting for limit reset · ${relativeUntil(view.resetsAt, now)}`;
}

/** `limitedText` for a thread; undefined when it is not limited. `model` supplies the limit gauges. */
export function threadLimitedText(thread: Thread, now: number = Date.now(), model?: Pick<ReadModel, "limits">): string | undefined {
  const view = limitedView(model, thread, now);
  return view === undefined ? undefined : limitedText(view, now);
}

/** `Idle`, `Running`, `Needs you`, `Waiting for limit reset · in 2h`, … */
export function threadStateLabel(thread: Thread, now: number = Date.now(), background = 0, model?: Pick<ReadModel, "limits">, shells = 0): string {
  const key = threadStateKey(thread, now, background);
  if (key === "background") return `Working · ${backgroundAgentsText(background, shells)}`;
  if (key === "limited") return threadLimitedText(thread, now, model) ?? THREAD_STATE_WORDS.limited;
  if (key === "snoozed" && thread.snoozedUntil !== undefined) {
    return `Snoozed · until ${new Date(thread.snoozedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }
  return THREAD_STATE_WORDS[key];
}
