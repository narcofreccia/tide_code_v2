import { MCP_NAME_PATTERN, MCP_REDACTED, MCP_RESERVED_NAMES, type McpServerConfig, type McpTransport } from "@tide/contracts";
import { BUNDLED_PROVIDERS } from "../../lib/vocab.ts";

/** One env var or header row in the dialog. A `stored` row holds a redacted secret: blank value keeps it. */
export interface KvRow {
  uid: number;
  key: string;
  value: string;
  stored: boolean;
}

export interface McpDraft {
  name: string;
  transport: McpTransport;
  commandLine: string;
  url: string;
  kvs: KvRow[];
  /** kinds the server is given to (checked boxes) */
  on: string[];
  allProjects: boolean;
  projects: string[];
  note: string;
  enabled: boolean;
}

let uidCounter = 0;
export function kvRow(key = "", value = "", stored = false): KvRow {
  uidCounter += 1;
  return { uid: uidCounter, key, value, stored };
}

const NAME_RE = new RegExp(MCP_NAME_PATTERN);

/** An error message, or undefined when the name can be saved. `others` are the other servers' names. */
export function nameError(name: string, others: readonly string[]): string | undefined {
  if (name === "") return "Name is required.";
  if (!NAME_RE.test(name)) return "Use letters, digits, - and _ (up to 64).";
  if ((MCP_RESERVED_NAMES as readonly string[]).includes(name)) return `"${name}" is reserved for Tide.`;
  if (others.includes(name)) return "Another server already has this name.";
  return undefined;
}

/** Whitespace split that keeps "double" and 'single' quoted runs whole. */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(line); m !== null; m = re.exec(line)) {
    out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3] ?? ""));
  }
  return out;
}

export function joinCommand(command: string, args: readonly string[] = []): string {
  return [command, ...args].map((t) => (t === "" || /\s/.test(t) ? `"${t.replace(/(["\\])/g, "\\$1")}"` : t)).join(" ");
}

export function blankDraft(): McpDraft {
  return { name: "", transport: "stdio", commandLine: "", url: "", kvs: [], on: [...BUNDLED_PROVIDERS], allProjects: true, projects: [], note: "", enabled: true };
}

export function draftOf(s: McpServerConfig): McpDraft {
  const map = s.transport === "stdio" ? s.env : s.headers;
  return {
    name: s.name,
    transport: s.transport,
    commandLine: s.command === undefined ? "" : joinCommand(s.command, s.args),
    url: s.url ?? "",
    kvs: Object.entries(map ?? {}).map(([k, v]) => (v === MCP_REDACTED ? kvRow(k, "", true) : kvRow(k, v))),
    on: BUNDLED_PROVIDERS.filter((p) => !(s.offFor ?? []).includes(p)),
    allProjects: s.projects === undefined,
    projects: s.projects ?? [],
    note: s.note ?? "",
    enabled: s.enabled,
  };
}

/** A copy for "Duplicate": redacted secrets can't travel to a new name, so those rows come back blank. */
export function duplicateDraft(s: McpServerConfig, taken: readonly string[]): McpDraft {
  let name = `${s.name}-copy`;
  for (let i = 2; taken.includes(name); i += 1) name = `${s.name}-copy${i}`;
  const d = draftOf(s);
  return { ...d, name, kvs: d.kvs.map((r) => (r.stored ? kvRow(r.key, "", false) : r)) };
}

/** Why the draft cannot be saved yet, or undefined. */
export function draftError(d: McpDraft, others: readonly string[]): string | undefined {
  const n = nameError(d.name, others);
  if (n !== undefined) return n;
  if (d.transport === "stdio" && splitCommand(d.commandLine).length === 0) return "Command is required.";
  if (d.transport === "http" && d.url.trim() === "") return "URL is required.";
  if (!d.allProjects && d.projects.length === 0) return "Pick at least one project, or choose All projects.";
  return undefined;
}

export function configOf(d: McpDraft, extraOff: readonly string[] = []): McpServerConfig {
  const kv: Record<string, string> = {};
  for (const r of d.kvs) {
    const key = r.key.trim();
    if (key === "") continue;
    if (r.stored && r.value === "") kv[key] = MCP_REDACTED;
    else if (r.value !== "") kv[key] = r.value;
  }
  const off = [...BUNDLED_PROVIDERS.filter((p) => !d.on.includes(p)), ...extraOff];
  const out: McpServerConfig = { name: d.name, enabled: d.enabled, transport: d.transport };
  if (d.transport === "stdio") {
    const [command = "", ...args] = splitCommand(d.commandLine);
    out.command = command;
    if (args.length > 0) out.args = args;
    if (Object.keys(kv).length > 0) out.env = kv;
  } else {
    out.url = d.url.trim();
    if (Object.keys(kv).length > 0) out.headers = kv;
  }
  if (off.length > 0) out.offFor = off as NonNullable<McpServerConfig["offFor"]>;
  if (!d.allProjects) out.projects = d.projects;
  if (d.note.trim() !== "") out.note = d.note.trim();
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): Record<string, string> =>
  isRecord(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string") as [string, string][]) : {};

/** Fills a draft from a pasted Claude / Cursor style config (`{ mcpServers: {...} }`, a name map, or one entry). */
export function parsePastedJson(text: string, base: McpDraft): McpDraft | string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "That is not valid JSON.";
  }
  if (!isRecord(json)) return "Expected a JSON object.";
  let name: string | undefined;
  let entry: unknown = json;
  const wrapped = isRecord(json.mcpServers) ? json.mcpServers : undefined;
  const map = wrapped ?? (json.command === undefined && json.url === undefined ? json : undefined);
  if (map !== undefined) {
    const first = Object.entries(map)[0];
    if (first === undefined) return "No server found in that JSON.";
    [name, entry] = first;
  }
  if (!isRecord(entry)) return "No server found in that JSON.";
  const kvs = (m: Record<string, string>): KvRow[] => Object.entries(m).map(([k, v]) => kvRow(k, v));
  const next: McpDraft = { ...base, ...(name === undefined ? {} : { name }) };
  if (typeof entry.command === "string") {
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
    return { ...next, transport: "stdio", commandLine: joinCommand(entry.command, args), kvs: kvs(strings(entry.env)) };
  }
  const url = typeof entry.url === "string" ? entry.url : typeof entry.serverUrl === "string" ? entry.serverUrl : undefined;
  if (url !== undefined) return { ...next, transport: "http", url, kvs: kvs(strings(entry.headers)) };
  return "The entry needs a command or a url.";
}
