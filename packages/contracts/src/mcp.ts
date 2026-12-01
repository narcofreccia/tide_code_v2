import { Type, type Static } from "typebox";
import { ProviderKind } from "./domain.ts";

// MCP servers the user manages in Tide (Settings › MCP servers), delivered to every harness session on top of
// the harness's own MCP config, which Tide never edits. Kept apart from settings.ts, which uses it.

/** Names Tide's own server uses on the wire; a user server may not take them. */
export const MCP_RESERVED_NAMES = ["tide", "tide-direct"] as const;
/** One name segment every harness accepts in tool ids (`mcp__<name>__tool`, Codex `-c mcp_servers.<name>`). */
export const MCP_NAME_PATTERN = "^[A-Za-z0-9_-]{1,64}$";
/**
 * Stands in for a stored env / header value in what the server returns to clients. A `settings.set` that sends it
 * back for the same server name and key keeps the stored value. `${NAME}` references are not secret and are
 * returned as written.
 */
export const MCP_REDACTED = "••••••";

export const McpTransport = Type.Union([Type.Literal("stdio"), Type.Literal("http")]);
export type McpTransport = Static<typeof McpTransport>;

export const McpServerConfig = Type.Object({
  name: Type.String({ pattern: MCP_NAME_PATTERN }),
  enabled: Type.Boolean(),
  transport: McpTransport,
  /** stdio: the program and its arguments */
  command: Type.Optional(Type.String({ minLength: 1 })),
  args: Type.Optional(Type.Array(Type.String())),
  /** http (streamable HTTP): the endpoint */
  url: Type.Optional(Type.String({ minLength: 1 })),
  /** values may be literal (stored in settings.json, 0600, redacted to clients) or `${NAME}` from the server's environment */
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())),
  /** provider kinds this server is not given to; absent = every harness */
  offFor: Type.Optional(Type.Array(ProviderKind)),
  /** project ids this server is limited to; absent = every project */
  projects: Type.Optional(Type.Array(Type.String())),
  note: Type.Optional(Type.String({ maxLength: 300 })),
});
export type McpServerConfig = Static<typeof McpServerConfig>;

/** The servers a session of `provider` in `projectId` gets, in list order. Pure; no secret resolution. */
export function mcpServersFor(list: readonly McpServerConfig[] | undefined, at: { provider: string; projectId?: string }): McpServerConfig[] {
  return (list ?? []).filter(
    (s) =>
      s.enabled &&
      !(s.offFor ?? []).includes(at.provider as ProviderKind) &&
      (s.projects === undefined || (at.projectId !== undefined && s.projects.includes(at.projectId))) &&
      (s.transport === "stdio" ? s.command !== undefined : s.url !== undefined),
  );
}

/** A server the harness configures for itself (read-only in Tide). Never carries env / header values. */
export const HarnessMcpServer = Type.Object({
  harness: ProviderKind,
  /** user = the harness's global config; project = a file in the repo; local = per-project entry in a user file */
  scope: Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("local")]),
  name: Type.String(),
  transport: Type.Union([Type.Literal("stdio"), Type.Literal("http"), Type.Literal("sse"), Type.Literal("unknown")]),
  /** stdio: the program only (no args, no env) */
  command: Type.Optional(Type.String()),
  /** http/sse: origin + path, query string dropped */
  url: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  /** absolute path of the file it came from */
  source: Type.String(),
});
export type HarnessMcpServer = Static<typeof HarnessMcpServer>;

export const HarnessMcpListResult = Type.Object({
  servers: Type.Array(HarnessMcpServer),
  /** a config file that exists but could not be read or parsed */
  errors: Type.Array(Type.Object({ harness: ProviderKind, source: Type.String(), message: Type.String() })),
});
export type HarnessMcpListResult = Static<typeof HarnessMcpListResult>;
