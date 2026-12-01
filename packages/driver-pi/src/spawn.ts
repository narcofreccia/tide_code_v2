import type { OpenSessionOptions } from "@tide/contracts";
import { ENV_CWD, ENV_INTERACTION, ENV_LINKED_DIRS, ENV_MCP_SERVERS, ENV_RUNTIME_MODE, ENV_SYSTEM_PROMPT_APPEND, ENV_THREAD_ID } from "@tide/pi-extensions/protocol";
import type { PiConfig } from "./types.ts";

/**
 * Argument vector + environment for one `pi --mode rpc` process.
 *
 * Never passes `--no-extensions` (it also disables pi's built-ins, MCP included, since 0.99),
 * `--no-mcp`, `--no-skills` or `--tools`: the user's extensions, skills, prompt templates and
 * MCP servers stay on (CLAUDE.md §1a). Tide only ADDS tide-bridge, and through it its MCP
 * server(s) (`TIDE_MCP_SERVERS` → `pi.registerMcpServer()`).
 */
export function buildSpawn(
  options: OpenSessionOptions,
  config: PiConfig,
  bridgePath: string | undefined,
): { args: string[]; env: NodeJS.ProcessEnv } {
  const args = ["--mode", "rpc"];
  if (bridgePath) args.push("-e", bridgePath);
  for (const extension of config.extraExtensions ?? []) args.push("-e", extension);
  // `--fork <path|id>` copies the source session (same entry ids, new file, this cwd) and opens
  // the copy; pi refuses it together with `--session`, so a fork wins over a stray resume.
  if (options.forkFrom) args.push("--fork", options.forkFrom);
  else if (options.resume) args.push("--session", options.resume);
  const model = options.model ?? config.defaultModel;
  if (model) args.push("--model", model);
  // R8: a thinking level; pi clamps it to what the model supports
  if (options.effort) args.push("--thinking", options.effort);
  // pi 1.1.0 `registerMcpServer` takes `{ url, headers }` as well (McpHttpServerConfig); the bridge maps both
  const mcpServers = options.mcpServers.map((server) =>
    server.transport === "http"
      ? { name: server.name, transport: "http" as const, url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
      : { name: server.name, command: server.command, ...(server.args ? { args: server.args } : {}), ...(server.env ? { env: server.env } : {}) },
  );
  return {
    args,
    env: {
      ...process.env,
      ...config.env,
      ...options.env,
      [ENV_RUNTIME_MODE]: options.mode,
      [ENV_INTERACTION]: options.interaction,
      [ENV_THREAD_ID]: options.threadId,
      [ENV_CWD]: options.cwd,
      ...(options.linkedDirs && options.linkedDirs.length > 0 ? { [ENV_LINKED_DIRS]: JSON.stringify(options.linkedDirs) } : {}),
      ...(options.systemPromptAppend !== undefined ? { [ENV_SYSTEM_PROMPT_APPEND]: options.systemPromptAppend } : {}),
      ...(mcpServers.length > 0 ? { [ENV_MCP_SERVERS]: JSON.stringify(mcpServers) } : {}),
    },
  };
}

/** `provider/id` → `set_model` params; undefined for a bare id or a pattern pi must resolve. */
export function splitModelId(model: string): { provider: string; modelId: string } | undefined {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1 || /[*?]/.test(model)) return undefined;
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}
