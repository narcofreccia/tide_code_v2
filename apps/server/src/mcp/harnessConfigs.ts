import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessMcpListResult, HarnessMcpServer, ProviderKind } from "@tide/contracts";

// Reads the MCP servers each harness configures for itself. Read-only; never returns args, env or headers.
// Antigravity is skipped: its config path is unverified.

export const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

/** Resolves to the file's text, or undefined when it does not exist. Throws on any other failure. */
export type ReadText = (path: string) => Promise<string | undefined>;

export const nodeReadText: ReadText = async (path) => {
  try {
    const s = await stat(path);
    if (!s.isFile()) return undefined;
    if (s.size > MAX_CONFIG_BYTES) throw new Error(`file is larger than ${MAX_CONFIG_BYTES / (1024 * 1024)} MB`);
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw err;
  }
};

export interface HarnessMcpOptions {
  home: string;
  projectPath?: string;
  env?: Record<string, string | undefined>;
  readText?: ReadText;
  /** a harness account whose own home differs from `home` (CLAUDE_CONFIG_DIR / CODEX_HOME, or HOME for the rest) */
  homes?: Partial<Record<ProviderKind, string>>;
}

type Scope = HarnessMcpServer["scope"];
type Entry = Record<string, unknown>;
type Parsed = { servers: Omit<HarnessMcpServer, "harness" | "source">[] };

const isObj = (v: unknown): v is Entry => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** origin + path only: no userinfo, query or fragment. A value that is not a URL is dropped. */
export function safeUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return undefined;
  }
}

/** Removes // and block comments outside strings, keeping line breaks. */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function transportOf(type: unknown, hasCommand: boolean, hasUrl: boolean): HarnessMcpServer["transport"] {
  if (type === "stdio" || type === "local") return "stdio";
  if (type === "sse") return "sse";
  if (type === "http" || type === "streamable-http" || type === "remote") return "http";
  if (hasCommand) return "stdio";
  return hasUrl ? "http" : "unknown";
}

function describe(name: string, entry: unknown, extra: { enabled?: boolean | undefined } = {}): Parsed["servers"][number] | undefined {
  if (!isObj(entry)) return undefined;
  const cmdRaw = entry["command"];
  const program = Array.isArray(cmdRaw) ? str(cmdRaw[0]) : str(cmdRaw);
  const url = str(entry["url"]) !== undefined ? safeUrl(entry["url"] as string) : undefined;
  const transport = transportOf(entry["type"], program !== undefined, str(entry["url"]) !== undefined);
  const enabled = typeof entry["enabled"] === "boolean" ? entry["enabled"] : extra.enabled;
  return {
    scope: "user",
    name,
    transport,
    ...(transport === "stdio" && program !== undefined ? { command: program } : {}),
    ...(transport !== "stdio" && url !== undefined ? { url } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

function fromMap(map: unknown, scope: Scope): Parsed["servers"] {
  if (!isObj(map)) return [];
  return Object.entries(map).flatMap(([name, e]) => {
    const d = describe(name, e);
    return d ? [{ ...d, scope }] : [];
  });
}

const parseJson = (text: string): unknown => JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Handles `[mcp_servers.NAME]` tables with string / boolean `key = value` lines; nested sub-tables and the rest are ignored. */
export function parseCodexToml(text: string): Parsed["servers"] {
  const out: Entry[] = [];
  let current: Entry | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header && !line.startsWith("[[")) {
      current = undefined;
      const m = /^mcp_servers\.(?:"((?:[^"\\]|\\.)*)"|([A-Za-z0-9_-]+))$/.exec(header[1] as string);
      if (m) {
        current = { name: m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] as string) };
        out.push(current);
      }
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as string;
    const val = (kv[2] as string).trim();
    if (key !== "command" && key !== "url" && key !== "enabled") continue;
    const q = /^"((?:[^"\\]|\\.)*)"/.exec(val) ?? /^'([^']*)'/.exec(val);
    if (q) current[key] = (q[1] as string).replace(/\\(.)/g, "$1");
    else if (/^(true|false)\b/.test(val)) current[key] = val.startsWith("true");
  }
  return out.flatMap((e) => {
    const d = describe(e["name"] as string, e);
    return d ? [d] : [];
  });
}

interface FileSpec {
  harness: ProviderKind;
  path: string;
  parse: (text: string) => Parsed["servers"];
}

const claudeUser = (projectPath: string | undefined) => (text: string): Parsed["servers"] => {
  const json = parseJson(text);
  if (!isObj(json)) return [];
  const local = projectPath !== undefined && isObj(json["projects"]) && isObj(json["projects"][projectPath]) ? json["projects"][projectPath]["mcpServers"] : undefined;
  return [...fromMap(json["mcpServers"], "user"), ...fromMap(local, "local")];
};
const mcpServersFile = (scope: Scope) => (text: string): Parsed["servers"] => {
  const json = parseJson(text);
  return isObj(json) ? fromMap(json["mcpServers"], scope) : [];
};
const opencodeFile = (scope: Scope) => (text: string): Parsed["servers"] => {
  const json = parseJson(stripJsonComments(text));
  return isObj(json) ? fromMap(json["mcp"], scope) : [];
};

function specs(opts: HarnessMcpOptions): FileSpec[] {
  const { home, projectPath, homes = {} } = opts;
  const env = opts.env ?? {};
  const list: FileSpec[] = [];
  const claudeHome = homes.claude;
  list.push({ harness: "claude", path: claudeHome !== undefined ? join(claudeHome, ".claude.json") : join(home, ".claude.json"), parse: claudeUser(projectPath) });
  if (projectPath !== undefined) list.push({ harness: "claude", path: join(projectPath, ".mcp.json"), parse: mcpServersFile("project") });

  const codexHome = homes.codex ?? env["CODEX_HOME"] ?? join(home, ".codex");
  list.push({ harness: "codex", path: join(codexHome, "config.toml"), parse: (t) => parseCodexToml(t).map((s) => ({ ...s, scope: "user" as const })) });

  const ocHome = homes.opencode ?? home;
  for (const f of ["opencode.json", "opencode.jsonc"]) list.push({ harness: "opencode", path: join(ocHome, ".config", "opencode", f), parse: opencodeFile("user") });
  if (projectPath !== undefined) for (const f of ["opencode.json", "opencode.jsonc"]) list.push({ harness: "opencode", path: join(projectPath, f), parse: opencodeFile("project") });

  list.push({ harness: "pi", path: join(homes.pi ?? home, ".pi", "agent", "mcp.json"), parse: mcpServersFile("user") });
  if (projectPath !== undefined) list.push({ harness: "pi", path: join(projectPath, ".pi", "mcp.json"), parse: mcpServersFile("project") });
  return list;
}

export async function readHarnessMcp(opts: HarnessMcpOptions): Promise<HarnessMcpListResult> {
  const readText = opts.readText ?? nodeReadText;
  const servers: HarnessMcpServer[] = [];
  const errors: HarnessMcpListResult["errors"] = [];
  for (const spec of specs(opts)) {
    try {
      const text = await readText(spec.path);
      if (text === undefined) continue;
      for (const s of spec.parse(text)) servers.push({ harness: spec.harness, source: spec.path, ...s });
    } catch (err) {
      const message = err instanceof SyntaxError ? "not valid JSON" : ((err as Error)?.message ?? "unreadable");
      errors.push({ harness: spec.harness, source: spec.path, message });
    }
  }
  return { servers, errors };
}
