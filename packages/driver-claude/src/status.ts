import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DriverEnv, ModelInfo, ProviderStatus, RateLimit, SlashCommandInfo } from "@tide/contracts";
import { execCommand, findBinaryOnPath, findLocalBinary, unwrapCmdShim } from "@tide/contracts/cli";
import { claudeConfigDir, instanceEnv } from "./env.ts";
import type { ClaudeConfig, QueryFn, SdkModelInfo, SdkSlashCommand } from "./types.ts";
import { rateLimitsFromUsageResponse } from "./usage.ts";

export const CLAUDE_CAPS = {
  planMode: true,
  subagents: true,
  mcp: true,
  mcpHttp: true,
  images: true,
  resume: true,
  contextUsage: true,
  openInTerminal: true,
  // R4 — verified against sdk.d.ts 0.3.296: streaming-input fold (steer), Options.forkSession
  // (fork), Options.resumeSessionAt + getSessionMessages (rollback). See session.ts.
  steer: true,
  fork: true,
  rollback: true,
  // R6 — tools-off one-shot via query() (complete.ts)
  oneShot: true,
  // R8 — Options.effort / Query.applyFlagSettings({effortLevel}); Query.supportedCommands()
  effort: true,
  commands: true,
  // R14 — Claude Code resumes on its own when a background sub-agent reports (session.ts idle pump)
  harnessTurns: true,
} as const;

export const LOGIN_HINT = "Run `claude auth login` in a terminal";
/** Verified against `claude auth --help` (Claude Code 2.1.x): `login` is a subcommand of `auth`. */
export const LOGIN_COMMAND = "claude auth login";

/**
 * Fallback only. Real ids come from the CLI (`supportedModels()`); this list is aliases —
 * never dated model ids — so it cannot go stale into a wrong answer (CLAUDE.md §1a).
 */
const FALLBACK_MODELS: ModelInfo[] = [
  { id: "opus", label: "Opus (fallback list)", family: "opus" },
  { id: "sonnet", label: "Sonnet (fallback list)", family: "sonnet", default: true },
  { id: "haiku", label: "Haiku (fallback list)", family: "haiku" },
];

function exec(file: string, args: string[], timeout = 10_000, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  return execCommand(file, args, { timeout, ...(env ? { env } : {}) });
}

export async function detectBinary(config: ClaudeConfig, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (config.binaryPath && existsSync(config.binaryPath)) return config.binaryPath;
  const local = findLocalBinary(join(homedir(), ".local", "bin"), "claude");
  const found = local ?? findBinaryOnPath("claude", { ...(env ? { env } : {}) });
  if (!found) return undefined;
  // On Windows, an npm global install puts a `.cmd` shim on PATH; unwrap it to its `.js`
  // entrypoint so Claude Agent SDK (which spawns without a shell) can launch it directly.
  return process.platform === "win32" ? (unwrapCmdShim(found) ?? found) : found;
}

/**
 * Executable options handed to Claude Agent SDK's `query()`. When `binaryPath` is an unwrapped
 * Windows npm `.js` entrypoint, force `executable: "node"` so a Bun-compiled tide-server does
 * not try to spawn `"bun"` on machines that only have Node installed.
 */
export function sdkExecutableOptions(binaryPath: string | undefined): Record<string, unknown> {
  if (!binaryPath) return {};
  if (/\.(?:js|mjs|cjs)$/i.test(binaryPath)) {
    return { pathToClaudeCodeExecutable: binaryPath, executable: "node" };
  }
  return { pathToClaudeCodeExecutable: binaryPath };
}

export function parseVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(output.trim())?.[1];
}

/**
 * Login detection, in order of trust:
 *  1. `claude auth status` — present in Claude Code 2.1.x, prints JSON with `loggedIn`.
 *  2. otherwise, presence of `<configDir>/.credentials.json` or `~/.claude.json` (default account).
 * The file check is a weak signal on macOS, where the OAuth token lives in the Keychain and
 * `.credentials.json` never exists — so `~/.claude.json` (written on first run) is accepted
 * for the default config dir too. A false positive only costs a clearer error on the first turn;
 * a false negative would block a working install, which is worse.
 */
export async function detectLogin(binary: string, configDir?: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const output = await exec(binary, ["auth", "status"], 15_000, env);
  if (output !== undefined) {
    try {
      const parsed: unknown = JSON.parse(output);
      if (typeof parsed === "object" && parsed !== null && "loggedIn" in parsed) {
        return (parsed as { loggedIn?: unknown }).loggedIn === true;
      }
    } catch {
      if (/logged\s*in|authenticated/i.test(output) && !/not\s+logged|no\s+credentials/i.test(output)) return true;
    }
  }
  if (configDir !== undefined && configDir !== "") {
    return existsSync(join(configDir, ".credentials.json")) || existsSync(join(configDir, ".claude.json"));
  }
  return existsSync(join(homedir(), ".claude", ".credentials.json")) || existsSync(join(homedir(), ".claude.json"));
}

function toModelInfo(models: SdkModelInfo[], defaultModel: string | undefined): ModelInfo[] {
  return models
    .filter((model) => typeof model.value === "string" && model.value !== "")
    .map((model) => {
      const family = (model.resolvedModel ?? model.value).match(/opus|sonnet|haiku|fable/i)?.[0]?.toLowerCase();
      const efforts = model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []);
      return {
        id: model.value,
        label: model.displayName ?? model.value,
        ...(efforts.length > 0 ? { efforts: efforts.map((id) => ({ id, label: id })) } : {}),
        ...(family ? { family } : {}),
        ...(defaultModel !== undefined ? { default: model.value === defaultModel } : { default: model.value === "default" }),
      };
    });
}

/**
 * Asks the CLI for its own model list and (best-effort) live subscription rate-limit windows
 * over one idle SDK control-channel session, aborted right after. ~1s; the caller caches it.
 */
async function probeModelsAndLimits(
  queryFn: QueryFn,
  options: Record<string, unknown>,
  defaultModel: string | undefined,
  env: DriverEnv,
): Promise<{ models: ModelInfo[]; rateLimits: RateLimit[] }> {
  const abort = new AbortController();
  try {
    const idle = (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 30_000).unref?.());
    })();
    const query = queryFn({ prompt: idle, options: { ...options, abortController: abort } });
    const models = query.supportedModels
      ? (() => {
          return query.supportedModels().then((list) => {
            const mapped = toModelInfo(list, defaultModel);
            return mapped.length > 0 ? mapped : FALLBACK_MODELS;
          });
        })()
      : Promise.resolve(FALLBACK_MODELS);
    const rateLimits = query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
      ? query
          .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
          .then((res) => rateLimitsFromUsageResponse(res, Date.now()))
          .catch((err) => {
            env.log(`[claude] get_usage probe failed: ${err instanceof Error ? err.message : String(err)}`);
            return [] as RateLimit[];
          })
      : Promise.resolve([] as RateLimit[]);
    return { models: await models, rateLimits: await rateLimits };
  } catch (error) {
    env.log(`[claude] supportedModels failed, using the fallback alias list: ${error instanceof Error ? error.message : String(error)}`);
    return { models: FALLBACK_MODELS, rateLimits: [] };
  } finally {
    abort.abort();
  }
}

export async function listModels(queryFn: QueryFn, options: Record<string, unknown>, defaultModel: string | undefined, env: DriverEnv): Promise<ModelInfo[]> {
  return (await probeModelsAndLimits(queryFn, options, defaultModel, env)).models;
}

/** Maps `supportedCommands()` rows: Claude's own are "builtin", everything else (user/project/plugin/MCP, skills) "custom". */
export function toSlashCommands(commands: SdkSlashCommand[]): SlashCommandInfo[] {
  return commands
    .filter((command) => typeof command.name === "string" && command.name !== "")
    .map((command) => ({
      name: command.name,
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      source: command.builtin ? ("builtin" as const) : ("custom" as const),
    }));
}

/** Slash commands + skills for `cwd` over the same idle control-channel query `listModels` uses. */
export async function listCommands(queryFn: QueryFn, options: Record<string, unknown>, env: DriverEnv): Promise<SlashCommandInfo[]> {
  const abort = new AbortController();
  try {
    const idle = (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 30_000).unref?.());
    })();
    const query = queryFn({ prompt: idle, options: { ...options, abortController: abort } });
    if (!query.supportedCommands) return [];
    return toSlashCommands(await query.supportedCommands());
  } catch (error) {
    env.log(`[claude] supportedCommands failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  } finally {
    abort.abort();
  }
}

export async function buildStatus(config: ClaudeConfig, env: DriverEnv, queryFn: QueryFn): Promise<ProviderStatus> {
  const procEnv: NodeJS.ProcessEnv = { ...process.env, ...instanceEnv(config, env) };
  const binary = await detectBinary(config, procEnv);
  if (!binary) {
    return {
      kind: "claude",
      installed: false,
      loggedIn: false,
      hint: "Install Claude Code: https://claude.com/claude-code",
      models: FALLBACK_MODELS,
      caps: { ...CLAUDE_CAPS },
    };
  }
  const versionOutput = await exec(binary, ["--version"], 15_000, procEnv);
  const version = versionOutput ? parseVersion(versionOutput) : undefined;
  const loggedIn = await detectLogin(binary, claudeConfigDir(config, env), procEnv);
  const probed = loggedIn
    ? await probeModelsAndLimits(queryFn, { cwd: process.cwd(), ...sdkExecutableOptions(binary), env: procEnv }, config.defaultModel, env)
    : { models: FALLBACK_MODELS, rateLimits: [] };

  return {
    kind: "claude",
    installed: true,
    loggedIn,
    ...(version ? { version } : {}),
    ...(loggedIn ? {} : { hint: LOGIN_HINT, loginCommand: LOGIN_COMMAND }),
    models: probed.models,
    caps: { ...CLAUDE_CAPS },
    ...(probed.rateLimits.length > 0 ? { rateLimits: probed.rateLimits } : {}),
  };
}
