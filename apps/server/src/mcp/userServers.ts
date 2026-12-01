import { MCP_NAME_PATTERN, MCP_REDACTED, MCP_RESERVED_NAMES, McpServerConfig, mcpServersFor, type McpServerSpec } from "@tide/contracts";
import { Check } from "typebox/value";

/**
 * MCP servers the user manages in Tide (Settings › MCP servers): how settings.json keeps them, what
 * clients see, and how one session's list is resolved. Settings changes reach sessions opened after
 * the change; a live session keeps the servers it was opened with until it is reopened.
 */

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** what may stand next to `${NAME}` references in a value still returned as written ("Bearer ${TOKEN}") */
const NON_SECRET_REST = /^(?:|bearer|basic|token)$/i;

type ValueField = "env" | "headers";
const VALUE_FIELDS: readonly ValueField[] = ["env", "headers"];

/** A value made only of `${NAME}` references (plus an auth scheme word) holds no secret itself. */
export function isReferenceValue(value: string): boolean {
  if (!new RegExp(REFERENCE.source).test(value)) return false;
  return NON_SECRET_REST.test(value.replace(REFERENCE, "").trim());
}

function redactValues(values: Record<string, string> | undefined): Record<string, string> | undefined {
  if (values === undefined) return undefined;
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === "" || isReferenceValue(value) ? value : MCP_REDACTED]));
}

/** The client-facing list: literal env / header values replaced by MCP_REDACTED, references as written. */
export function redactMcpServers(list: readonly McpServerConfig[]): McpServerConfig[] {
  return list.map((server) => {
    const out: McpServerConfig = structuredClone(server);
    for (const field of VALUE_FIELDS) {
      const redacted = redactValues(server[field]);
      if (redacted !== undefined) out[field] = redacted;
    }
    return out;
  });
}

/** Why a list cannot be stored, or undefined when it can. */
export function mcpServersProblem(list: readonly McpServerConfig[]): string | undefined {
  const seen = new Set<string>();
  const pattern = new RegExp(MCP_NAME_PATTERN);
  for (const server of list) {
    if (!pattern.test(server.name)) return `MCP server name "${server.name}" may use letters, digits, - and _ only (at most 64)`;
    if ((MCP_RESERVED_NAMES as readonly string[]).includes(server.name)) return `MCP server name "${server.name}" is reserved for Tide's own server`;
    if (seen.has(server.name)) return `duplicate MCP server name ${server.name}`;
    seen.add(server.name);
    if (server.transport === "stdio" && (server.command === undefined || server.command.trim() === "")) return `MCP server ${server.name} (stdio) needs a command`;
    if (server.transport === "http" && (server.url === undefined || server.url.trim() === "")) return `MCP server ${server.name} (http) needs a url`;
  }
  return undefined;
}

/**
 * The list to store for a patch: an env / header value equal to MCP_REDACTED keeps the stored value of
 * the same server name and key. Throws (via `fail`) when there is none to keep.
 */
export function mergeMcpServers(patch: readonly McpServerConfig[], stored: readonly McpServerConfig[] | undefined, fail: (message: string) => Error): McpServerConfig[] {
  const byName = new Map((stored ?? []).map((server) => [server.name, server]));
  return patch.map((server) => {
    const out: McpServerConfig = structuredClone(server);
    for (const field of VALUE_FIELDS) {
      const values = server[field];
      if (values === undefined) continue;
      const kept: Record<string, string> = {};
      for (const [key, value] of Object.entries(values)) {
        if (value !== MCP_REDACTED) {
          kept[key] = value;
          continue;
        }
        const previous = byName.get(server.name)?.[field]?.[key];
        if (previous === undefined) throw fail(`MCP server ${server.name}: no stored ${field === "env" ? "env" : "header"} value for ${key}; enter it again`);
        kept[key] = previous;
      }
      out[field] = kept;
    }
    return out;
  });
}

/** settings.json entries that still match the schema; anything else is dropped on load. */
export function loadMcpServers(raw: unknown): McpServerConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((entry): entry is McpServerConfig => Check(McpServerConfig, entry));
}

export interface UserMcpResult {
  specs: McpServerSpec[];
  /** servers that apply here but could not be resolved; the session shows each as an info row */
  skipped: { name: string; reason: string }[];
}

/** `${NAME}` references resolved from `env`; the first unset name, when one is. */
function resolve(value: string, env: NodeJS.ProcessEnv): { value: string } | { missing: string } {
  let missing: string | undefined;
  const resolved = value.replace(REFERENCE, (_, name: string) => {
    const found = env[name];
    if (found === undefined || found === "") missing ??= name;
    return found ?? "";
  });
  return missing !== undefined ? { missing } : { value: resolved };
}

function resolveRecord(values: Record<string, string> | undefined, env: NodeJS.ProcessEnv): { values?: Record<string, string> } | { missing: string } {
  if (values === undefined) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    const r = resolve(value, env);
    if ("missing" in r) return r;
    out[key] = r.value;
  }
  return { values: out };
}

/**
 * The specs a session of `provider` in `projectId` gets from the user's list, with every `${NAME}` in
 * env / header values and args resolved from the server's environment. A reference that is unset skips
 * the whole server (never a partial config).
 */
export function userMcpSpecs(list: readonly McpServerConfig[] | undefined, at: { provider: string; projectId?: string; env: NodeJS.ProcessEnv }): UserMcpResult {
  const specs: McpServerSpec[] = [];
  const skipped: UserMcpResult["skipped"] = [];
  const unset = (name: string, variable: string): void => void skipped.push({ name, reason: `\${${variable}} is not set in Tide's server environment` });
  for (const server of mcpServersFor(list, { provider: at.provider, ...(at.projectId !== undefined ? { projectId: at.projectId } : {}) })) {
    if ((MCP_RESERVED_NAMES as readonly string[]).includes(server.name)) continue;
    if (server.transport === "http") {
      const headers = resolveRecord(server.headers, at.env);
      if ("missing" in headers) {
        unset(server.name, headers.missing);
        continue;
      }
      specs.push({ name: server.name, transport: "http", url: server.url!, ...(headers.values ? { headers: headers.values } : {}) });
      continue;
    }
    const env = resolveRecord(server.env, at.env);
    if ("missing" in env) {
      unset(server.name, env.missing);
      continue;
    }
    const args: string[] = [];
    let missing: string | undefined;
    for (const arg of server.args ?? []) {
      const r = resolve(arg, at.env);
      if ("missing" in r) {
        missing = r.missing;
        break;
      }
      args.push(r.value);
    }
    if (missing !== undefined) {
      unset(server.name, missing);
      continue;
    }
    specs.push({ name: server.name, command: server.command!, ...(server.args !== undefined ? { args } : {}), ...(env.values ? { env: env.values } : {}) });
  }
  return { specs, skipped };
}

/** User specs first, then Tide's own; a user server never takes the name of one of Tide's. */
export function withUserServers(user: UserMcpResult, tide: readonly McpServerSpec[]): UserMcpResult {
  const taken = new Set(tide.map((server) => server.name));
  const kept = user.specs.filter((server) => !taken.has(server.name));
  const clashes = user.specs.filter((server) => taken.has(server.name)).map((server) => ({ name: server.name, reason: "Tide's own server uses that name" }));
  return { specs: [...kept, ...tide], skipped: [...user.skipped, ...clashes] };
}

export function userMcpSkippedText(skipped: { name: string; reason: string }): string {
  return `MCP server ${skipped.name} is not available in this session: ${skipped.reason}`;
}
