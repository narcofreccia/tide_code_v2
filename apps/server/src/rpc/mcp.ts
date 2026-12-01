import { homedir } from "node:os";
import type { ProviderKind } from "@tide/contracts";
import { expandHome } from "../hostPath.ts";
import type { ProviderConfigs } from "../config.ts";
import type { Engine } from "../orchestration/engine.ts";
import { readHarnessMcp, type ReadText } from "../mcp/harnessConfigs.ts";
import { projectRepos } from "../run/profiles.ts";
import type { SettingsStore } from "../settings.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export interface McpHandlerDeps {
  engine: Pick<Engine, "getModel">;
  providers?: ProviderConfigs;
  settings?: Pick<SettingsStore, "get">;
  home?: string;
  env?: Record<string, string | undefined>;
  readText?: ReadText;
}

const HOMED: ProviderKind[] = ["claude", "codex", "opencode", "pi"];

/** A harness's custom home: its server.json `home`, else the first settings instance of that kind that sets one. */
function customHomes(deps: McpHandlerDeps, home: string): Partial<Record<ProviderKind, string>> {
  const out: Partial<Record<ProviderKind, string>> = {};
  const instances = deps.settings?.get().providerInstances ?? [];
  for (const kind of HOMED) {
    const fromConfig = deps.providers?.[kind]?.["home"];
    const raw = typeof fromConfig === "string" && fromConfig !== "" ? fromConfig : instances.find((i) => i.kind === kind && i.home !== undefined)?.home;
    if (raw !== undefined) out[kind] = expandHome(raw, home);
  }
  return out;
}

export function registerMcpHandlers(router: RpcRouter, deps: McpHandlerDeps): void {
  router.register("mcp.harness.list", async ({ projectId }) => {
    let projectPath: string | undefined;
    if (projectId !== undefined) {
      const repos = projectRepos(deps.engine.getModel(), projectId);
      if (repos === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
      projectPath = repos[0]?.path;
    }
    const home = deps.home ?? homedir();
    return readHarnessMcp({
      home,
      ...(projectPath !== undefined ? { projectPath } : {}),
      env: deps.env ?? process.env,
      homes: customHomes(deps, home),
      ...(deps.readText !== undefined ? { readText: deps.readText } : {}),
    });
  });
}
