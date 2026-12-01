import { spawn as nodeSpawn } from "node:child_process";
import type { McpHttpServerSpec, McpServerSpec, McpStdioServerSpec } from "@tide/contracts";
import { prepareSpawn } from "@tide/contracts/cli";
import { JsonRpcConnection, type RequestId } from "./jsonrpc.ts";
import type { ChildLike, CodexConfig, SpawnFn, TimerLike } from "./types.ts";

/** Defined by the sidecar build (`bun build --define TIDE_BUILD_VERSION=…`); undefined in dev and tests. */
declare const TIDE_BUILD_VERSION: string | undefined;

const CLIENT_INFO = { name: "tide", title: "Tide", version: typeof TIDE_BUILD_VERSION === "string" ? TIDE_BUILD_VERSION : "0.0.0-dev" };

/** A handshake that never answers must not hang `openSession` forever. */
export const INITIALIZE_TIMEOUT_MS = 45_000;
/**
 * `mcp_servers.<name>.tool_timeout_sec` (a TOML float) for Tide's own MCP servers. Their
 * `tide_delegate` (completion=wait) and `tide_thread_wait` tools block for up to 600 s, so the
 * limit sits well above that. Codex 0.170 enforces the key ("timed out awaiting tools/call
 * after 3s" with 3), and rejects a non-number ("expected f64").
 */
export const TIDE_MCP_TOOL_TIMEOUT_SEC = 900;
/**
 * Secondary direct-only Codex registration for Tide's blocking / delegation tools.
 * Codex Code Mode yields a script after ~30 s, causing models to poll blocking waits
 * (`tide_delegate` with completion:"wait", `tide_thread_wait`) in a loop; omitting them
 * from `code_mode` and `deferred` makes both plain top-level tool calls.
 */
export const TIDE_DIRECT_MCP_SERVER = "tide-direct";
export const TIDE_DIRECT_ONLY_TOOLS = ["tide_delegate", "tide_thread_wait"] as const;
/**
 * Per-thread Codex config overrides applied on `thread/start`, `thread/resume`, and `thread/fork`:
 * - `mcp_optional_startup_grace_ms`: Codex's 1 s default drops cold Node stdio MCP servers
 *   (like `tide-mcp`) from the first turn; 10 s gives them time to complete handshake.
 * - `tools.update_plan.enabled`: keeps Codex's native checklist tool available.
 * - `features.concurrent_reasoning_summaries`: tool calls don't block waiting on reasoning summaries.
 */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  "features.concurrent_reasoning_summaries": true,
} as const;
/** How long a SIGTERM'd app-server has to exit before it is SIGKILLed. */
export const KILL_GRACE_MS = 5_000;

const REAL_TIMERS: TimerLike = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface AppServerOptions {
  binaryPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** MCP servers Tide adds on top of the user's own (see `mcpEnvAndArgs`) */
  mcpServers?: McpServerSpec[];
  spawn?: SpawnFn;
  log: (message: string) => void;
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown, id: RequestId) => void;
  /** the child died on its own; whoever owns a running turn has to settle it */
  onExit?: (reason: string) => void;
  initializeTimeoutMs?: number;
  killGraceMs?: number;
  /** test seam for the handshake timeout and the SIGKILL escalation */
  timers?: TimerLike;
}

/**
 * Tide adds MCP servers through the CLI's own `-c` overrides rather than by rewriting the
 * user's config: dotted keys **merge** into the loaded `mcp_servers` table, so the user's
 * servers stay connected (verified live: `-c mcp_servers.tide.command=...` yields both).
 * The per-thread `config` map is not used for this — it is unobservable in 0.147 and
 * would risk replacing the table wholesale.
 *
 * Secrets never ride on argv (`ps` is world-readable). Codex 0.147 launches a stdio MCP
 * server with a small fixed env (HOME, LANG, LOGNAME, PATH, SHELL, TERM, TMPDIR, USER) plus
 * whatever `mcp_servers.<name>.env` sets — but `mcp_servers.<name>.env_vars` names variables
 * to forward **from the app-server's own environment** (verified live against codex 0.147).
 * So the value goes in the child's env and only the variable's *name* reaches the command
 * line. Two servers wanting different values for the same variable cannot both be forwarded;
 * the second one starts without it and the log says so (an inline value would be visible in `ps`).
 */
function appendMcpServerArgs(
  args: string[],
  env: Record<string, string>,
  key: string,
  server: McpStdioServerSpec,
  extra: { disabledTools?: readonly string[]; enabledTools?: readonly string[]; omitToolsFrom?: readonly string[] } = {},
  log?: (message: string) => void,
): void {
  args.push("-c", `${key}.command=${JSON.stringify(server.command)}`);
  if (server.args && server.args.length > 0) args.push("-c", `${key}.args=[${server.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  args.push("-c", `${key}.tool_timeout_sec=${TIDE_MCP_TOOL_TIMEOUT_SEC.toFixed(1)}`);
  if (extra.disabledTools && extra.disabledTools.length > 0) {
    args.push("-c", `${key}.disabled_tools=[${extra.disabledTools.map((t) => JSON.stringify(t)).join(", ")}]`);
  }
  if (extra.enabledTools && extra.enabledTools.length > 0) {
    args.push("-c", `${key}.enabled_tools=[${extra.enabledTools.map((t) => JSON.stringify(t)).join(", ")}]`);
  }
  if (extra.omitToolsFrom && extra.omitToolsFrom.length > 0) {
    args.push("-c", `${key}.omit_tools_from=[${extra.omitToolsFrom.map((s) => JSON.stringify(s)).join(", ")}]`);
  }

  const forwarded: string[] = [];
  for (const [name, value] of Object.entries(server.env ?? {})) {
    if (env[name] === undefined || env[name] === value) {
      env[name] = value;
      forwarded.push(name);
      continue;
    }
    // never inline the value: argv is world-readable and the value may be a secret
    log?.(`[codex] ${name} is already forwarded with a different value; ${server.name} starts without it`);
  }
  if (forwarded.length > 0) args.push("-c", `${key}.env_vars=[${forwarded.map((name) => JSON.stringify(name)).join(", ")}]`);
}

/** An env var name for one header of one server, unique within `env` unless it already holds `value`. */
function headerEnvName(env: Record<string, string>, server: string, header: string, value: string): string {
  const base = `TIDE_MCP_${server}_${header}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  let name = base;
  for (let i = 2; env[name] !== undefined && env[name] !== value; i++) name = `${base}_${i}`;
  return name;
}

/**
 * A streamable-HTTP server (verified against codex 0.172: `codex mcp add --url … --bearer-token-env-var`
 * writes `url` + `bearer_token_env_var`, and `-c mcp_servers.<n>.env_http_headers={"H"="VAR"}` shows up in
 * `codex mcp get --json` as `transport.env_http_headers`). Header values, like stdio env, ride in the
 * child's env by name only: an `Authorization: Bearer …` header becomes `bearer_token_env_var`, any other
 * header an `env_http_headers` entry.
 */
function appendMcpHttpServerArgs(args: string[], env: Record<string, string>, key: string, server: McpHttpServerSpec): void {
  args.push("-c", `${key}.url=${JSON.stringify(server.url)}`);
  args.push("-c", `${key}.tool_timeout_sec=${TIDE_MCP_TOOL_TIMEOUT_SEC.toFixed(1)}`);
  const byEnv: string[] = [];
  for (const [header, value] of Object.entries(server.headers ?? {})) {
    const bearer = header.toLowerCase() === "authorization" ? /^Bearer\s+(.+)$/i.exec(value) : null;
    const name = headerEnvName(env, server.name, header, bearer ? bearer[1]! : value);
    if (bearer) {
      env[name] = bearer[1]!;
      args.push("-c", `${key}.bearer_token_env_var=${JSON.stringify(name)}`);
    } else {
      env[name] = value;
      byEnv.push(`${JSON.stringify(header)}=${JSON.stringify(name)}`);
    }
  }
  if (byEnv.length > 0) args.push("-c", `${key}.env_http_headers={${byEnv.join(", ")}}`);
}

export function mcpEnvAndArgs(servers: McpServerSpec[], log?: (message: string) => void): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  for (const server of servers) {
    const key = `mcp_servers.${server.name}`;
    if (server.transport === "http") {
      appendMcpHttpServerArgs(args, env, key, server);
    } else if (server.name === "tide") {
      appendMcpServerArgs(args, env, key, server, { disabledTools: TIDE_DIRECT_ONLY_TOOLS }, log);
      appendMcpServerArgs(
        args,
        env,
        `mcp_servers.${TIDE_DIRECT_MCP_SERVER}`,
        server,
        { enabledTools: TIDE_DIRECT_ONLY_TOOLS, omitToolsFrom: ["code_mode", "deferred"] },
        log,
      );
    } else {
      appendMcpServerArgs(args, env, key, server, {}, log);
    }
  }
  return { args, env };
}

/** One `codex app-server` child, handshaken and ready for `thread/*` and `turn/*` calls. */
export class AppServer {
  #child: ChildLike;
  #connection: JsonRpcConnection;
  #log: (message: string) => void;
  #timers: TimerLike;
  #killGraceMs: number;
  #killTimer: unknown;
  #closed = false;
  exited = false;

  private constructor(child: ChildLike, connection: JsonRpcConnection, options: AppServerOptions) {
    this.#child = child;
    this.#connection = connection;
    this.#log = options.log;
    this.#timers = options.timers ?? REAL_TIMERS;
    this.#killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  }

  static async start(options: AppServerOptions): Promise<AppServer> {
    const spawnFn: SpawnFn =
      options.spawn ??
      ((command, args, opts) => {
        const prepared = prepareSpawn(command, args, opts.env);
        return nodeSpawn(prepared.command, prepared.args, {
          ...opts,
          stdio: ["pipe", "pipe", "pipe"],
          shell: prepared.shell,
          windowsHide: prepared.windowsHide,
        }) as unknown as ChildLike;
      });
    const mcp = mcpEnvAndArgs(options.mcpServers ?? [], options.log);
    const args = ["app-server", ...mcp.args];
    const child = spawnFn(options.binaryPath, args, { cwd: options.cwd, env: { ...options.env, ...mcp.env } });

    const connection = new JsonRpcConnection((line) => child.stdin?.write(line), {
      onNotification: (method, params) => options.onNotification?.(method, params),
      onRequest: (method, params, id) => {
        if (options.onRequest) options.onRequest(method, params, id);
        else connection.respondError(id, -32601, `tide does not handle ${method}`);
      },
      onLog: (message) => options.log(`[codex] ${message}`),
    });

    const server = new AppServer(child, connection, options);
    child.stdout?.on("data", (chunk) => connection.ingest(String(chunk)));
    child.stderr?.on("data", (chunk) => options.log(`[codex:stderr] ${String(chunk).trimEnd()}`));
    child.on("error", (error) => {
      const reason = `codex app-server failed to start: ${error instanceof Error ? error.message : String(error)}`;
      server.#onDeath(reason, options.onExit);
    });
    child.on("exit", (code) => {
      const reason = `codex app-server exited (code ${code === null || code === undefined ? "null" : String(code)})`;
      server.#onDeath(reason, options.onExit);
    });

    await server.#handshake(options);
    return server;
  }

  /**
   * The child is gone: every pending call rejects, the SIGKILL timer is pointless, and the
   * owner of a running turn is told so it can settle instead of waiting on a dead process.
   */
  #onDeath(reason: string, onExit: ((reason: string) => void) | undefined): void {
    if (this.exited) return;
    this.exited = true;
    if (this.#killTimer !== undefined) {
      this.#timers.clearTimeout(this.#killTimer);
      this.#killTimer = undefined;
    }
    this.#connection.close(reason);
    if (!this.#closed) onExit?.(reason);
  }

  /** `initialize` is the one call made before anyone is listening, so it carries its own deadline. */
  async #handshake(options: AppServerOptions): Promise<void> {
    const timeoutMs = options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS;
    let timer: unknown;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = this.#timers.setTimeout(() => reject(new Error(`codex app-server did not answer initialize within ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      await Promise.race([this.#connection.request("initialize", { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true, requestAttestation: false } }), deadline]);
    } catch (error) {
      this.close();
      throw error;
    } finally {
      if (timer !== undefined) this.#timers.clearTimeout(timer);
    }
    this.#connection.notify("initialized", {});
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.#connection.request<T>(method, params);
  }

  respond(id: RequestId, result: unknown): void {
    this.#connection.respond(id, result);
  }

  respondError(id: RequestId, code: number, message: string): void {
    this.#connection.respondError(id, code, message);
  }

  /** SIGTERM, then SIGKILL if the child is still alive `killGraceMs` later. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#connection.close("codex session closed");
    if (this.exited) return;
    try {
      this.#child.kill("SIGTERM");
    } catch (error) {
      this.#log(`[codex] kill failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.exited) return;
    this.#killTimer = this.#timers.setTimeout(() => {
      this.#killTimer = undefined;
      if (this.exited) return;
      this.#log("[codex] app-server did not exit after SIGTERM; sending SIGKILL");
      try {
        this.#child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, this.#killGraceMs);
  }
}

export function mergedEnv(config: CodexConfig, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...config.env, ...extra };
}
