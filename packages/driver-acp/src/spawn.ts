import { spawn } from "node:child_process";
import type { DriverEnv, McpServerSpec } from "@tide/contracts";
import { prepareSpawn } from "@tide/contracts/cli";
import type { AcpConfig, ChildLike, SpawnLike } from "./types.ts";

/**
 * Environment for one agent process: the server's own, then the instance's (registry account
 * env), then the config's, then the session's. `HOME` moves only when a home is configured.
 */
export function agentEnv(config: AcpConfig, env: DriverEnv, sessionEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const home = config.home ?? env.instance?.home;
  return {
    ...process.env,
    ...env.instance?.env,
    ...config.env,
    ...sessionEnv,
    ...(home !== undefined && home !== "" ? { HOME: home } : {}),
  };
}

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };

/**
 * ACP's MCP server shapes: stdio has `env` as an array of `{name, value}` and `args` always present;
 * http (`type: "http"`, `headers` as `{name, value}`) only goes to an agent whose `initialize` advertised
 * `mcpCapabilities.http` — otherwise the server is skipped with a reason the session shows.
 */
export function toAcpMcpServers(servers: McpServerSpec[], http = false): { servers: AcpMcpServer[]; skipped: { name: string; reason: string }[] } {
  const out: AcpMcpServer[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const pairs = (record: Record<string, string> | undefined): { name: string; value: string }[] => Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));
  for (const server of servers) {
    if (server.transport === "http") {
      if (http) out.push({ type: "http", name: server.name, url: server.url, headers: pairs(server.headers) });
      else skipped.push({ name: server.name, reason: "this agent does not accept HTTP MCP servers" });
      continue;
    }
    out.push({ name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) });
  }
  return { servers: out, skipped };
}

/**
 * node's `spawn` in its own process group, so `kill` reaches the whole tree: registry agents
 * are usually `npx … --acp`, where the real agent is a grandchild of the spawned process.
 */
export const nodeSpawn: SpawnLike = (command, args, options) => {
  const prepared = prepareSpawn(command, args, options.env);
  const child = spawn(prepared.command, prepared.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    shell: prepared.shell,
    windowsHide: prepared.windowsHide,
  });
  const like: ChildLike = {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill(signal?: NodeJS.Signals) {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal ?? "SIGTERM");
          return true;
        } catch {
          // the group is gone or was never created; fall back to the direct child
        }
      }
      return child.kill(signal);
    },
    once(event, listener) {
      child.once(event, listener as (...args: unknown[]) => void);
      return like;
    },
  };
  return like;
};
