import type { ActivityOf } from "@tide/contracts";
import type { InboxItem } from "@tide/client";
import { pathTail } from "./paths.ts";

/** Leading glyph per tool family; unknown tools fall back to ▸ (pass through, don't drop). */
const GLYPHS: [RegExp, string][] = [
  [/^(read|view|cat|notebookread)$/i, "▸"],
  [/^(edit|write|multiedit|patch|apply_patch|notebookedit)$/i, "✎"],
  [/^(bash|shell|exec|run|terminal)$/i, "❯"],
  [/^(grep|glob|search|find|ls)$/i, "⌕"],
  [/^(task|agent|subagent|dispatch)$/i, "◇"],
  [/^(webfetch|websearch|fetch)$/i, "⌁"],
  [/^(todowrite|todo|plan)$/i, "☑"],
];

export function toolGlyph(toolName: string): string {
  for (const [re, glyph] of GLYPHS) if (re.test(toolName)) return glyph;
  return "▸";
}

/** Keeps the tail of a long path readable: `…/src/components/foo.ts` (or `…\src\…` on Windows). */
export function shortenPath(path: string, segments = 3): string {
  return pathTail(path, segments);
}

function firstString(input: unknown, keys: string[]): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

const PATH_KEYS = ["file_path", "filePath", "path", "notebook_path", "file"];
const COMMAND_KEYS = ["command", "cmd", "script"];
const TEXT_KEYS = ["pattern", "query", "url", "prompt", "description", "text"];

/** The single most useful thing about a tool call: its path, command or query. */
export function toolTarget(input: unknown): string | undefined {
  const path = firstString(input, PATH_KEYS);
  if (path) return shortenPath(path);
  const command = firstString(input, COMMAND_KEYS);
  if (command) return command.split("\n")[0];
  return firstString(input, TEXT_KEYS);
}

export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** Wall-clock spans for people: `7.1s`, `14s`, `9m 18s`, `2h 5m`. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${total % 60}s`;
}

const VERBS: [RegExp, string, string][] = [
  [/^(read|view|cat)$/i, "read", "files"],
  [/^(edit|write|multiedit|patch|apply_patch)$/i, "edited", "files"],
  [/^(bash|shell|exec|run)$/i, "ran", "commands"],
  [/^(grep|search)$/i, "searched", "times"],
  [/^(glob|find|ls)$/i, "listed", "paths"],
];

/** "read 4 files" for a same-tool run, "6 tool calls" for a mixed one. */
export function summarizeGroup(activities: ActivityOf<"tool">[]): string {
  const names = new Set(activities.map((a) => a.toolName));
  const count = activities.length;
  const only = names.size === 1 ? [...names][0] : undefined;
  if (only) {
    for (const [re, verb, noun] of VERBS) if (re.test(only)) return `${verb} ${count} ${noun}`;
    return `${only} ×${count}`;
  }
  return `${count} tool calls`;
}

/** Inbox row label: what this thread is waiting on. */
export function describeAttention(item: InboxItem): string {
  if (item.attention === "plan") return "Plan ready";
  if (item.attention === "question") return "Question";
  const activity = item.activity;
  if (activity?.kind !== "approval") return "Approval";
  const target = toolTarget(activity.input);
  return `Approval: ${activity.toolName}${target ? ` ${target}` : ""}`;
}

/** Stringifies a tool input/answer payload for the expanded row. */
export function formatPayload(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** The raw file path a tool acted on, when it has one (Read/Edit/Write …). */
export function toolFilePath(input: unknown): string | undefined {
  return firstString(input, PATH_KEYS);
}

const EDIT_TOOL = /^(edit|write|multiedit|patch|apply_patch)$/i;

/** Tools that change a file (the same family as the "edited N files" summary). */
export function isEditTool(toolName: string): boolean {
  return EDIT_TOOL.test(toolName);
}

const PATCH_FILE = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$/gm;

/**
 * Every file path a tool call touched: the usual path keys, else the files named by a
 * Codex `apply_patch` body (`*** Update File: <path>` / `*** Add File:`), in patch order.
 */
export function toolFilePaths(activity: { toolName: string; input?: unknown }): string[] {
  const direct = toolFilePath(activity.input);
  if (direct !== undefined) return [direct];
  const patch = firstString(activity.input, ["patch", "input"]);
  if (patch === undefined) return [];
  return [...patch.matchAll(PATCH_FILE)].map((m) => m[1]).filter((p): p is string => p !== undefined);
}
