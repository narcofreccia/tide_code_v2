import type { Project, RpcOutput } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import { GhError } from "../vcs/gh.ts";
import type { ForgeResolver } from "../vcs/forge/resolver.ts";
import { RpcException, type RpcRouter } from "./router.ts";

interface IssuesHandlerDeps {
  engine: Pick<Engine, "getModel">;
  forges: Pick<ForgeResolver, "forDir">;
  now?: () => number;
  log?: (message: string, data?: unknown) => void;
}

const LIST_TTL_MS = 60_000;
const NO_ISSUE = /no issues? found|could not resolve to an? issue|issue\s+#?\d+\s+(?:was )?not found|\bHTTP 404\b/i;

function toRpc(err: unknown, detail = false): never {
  if (detail && err instanceof Error && NO_ISSUE.test(err instanceof GhError ? `${err.message}\n${err.stderr}` : err.message)) {
    throw new RpcException("not-found", err.message);
  }
  if (err instanceof GhError) throw new RpcException("internal", err.message);
  throw err;
}

export function registerIssuesHandlers(router: RpcRouter, deps: IssuesHandlerDeps): void {
  const now = deps.now ?? Date.now;
  const listCache = new Map<string, RpcOutput<"issues.list">>();

  const project = (id: string): Project => {
    const value = deps.engine.getModel().projects[id];
    if (value === undefined) throw new RpcException("not-found", `unknown project ${id}`);
    return value;
  };

  const forgeOf = async (p: Project, method: "issueList" | "issueDetail", required: boolean) => {
    const forge = (await deps.forges.forDir(p.rootPath))?.forge;
    if (forge?.kind !== "github" || forge[method] === undefined) {
      if (!required) return undefined;
      throw new RpcException("conflict", `${p.title}: origin is not on a supported forge (GitHub)`);
    }
    if (!(await forge.authStatus()).loggedIn) {
      throw new RpcException("conflict", "the GitHub CLI is not installed or not logged in: run `gh auth login`");
    }
    return forge;
  };

  router.register("issues.list", async (input) => {
    const state = input.state ?? "open";
    const specific = input.projectId !== undefined;
    const projects = input.projectId === undefined
      ? Object.values(deps.engine.getModel().projects).filter((p) => p.archivedAt === undefined)
      : [project(input.projectId)];
    const key = JSON.stringify([input.projectId, state]);
    const hit = listCache.get(key);
    if (input.refresh !== true && hit !== undefined && now() - hit.fetchedAt < LIST_TTL_MS) return hit;

    const results = await Promise.all(projects.map(async (p) => {
      try {
        const forge = await forgeOf(p, "issueList", specific);
        if (forge?.issueList === undefined) return {};
        const issues = await forge.issueList(p.rootPath, { state });
        const viewer = await forge.viewer().catch(() => undefined);
        return { items: issues.map((issue) => ({ projectId: p.id, issue })), viewer };
      } catch (err) {
        if (specific) toRpc(err);
        deps.log?.("[issues] list failed for a project", { projectId: p.id, err });
        return { error: err };
      }
    }));
    const items = results.flatMap((r) => r.items ?? []);
    const failure = results.find((r) => "error" in r);
    if (items.length === 0 && failure !== undefined) toRpc(failure.error);
    items.sort((a, b) => b.issue.updatedAt - a.issue.updatedAt || b.issue.number - a.issue.number);
    const viewer = results.find((r) => r.viewer !== undefined)?.viewer;
    const value = { items, fetchedAt: now(), ...(viewer !== undefined ? { viewer } : {}) };
    listCache.set(key, value);
    return value;
  });

  router.register("issues.detail", async (input) => {
    if (!Number.isSafeInteger(input.number) || input.number <= 0) throw new RpcException("invalid-params", "invalid issue number");
    const p = project(input.projectId);
    try {
      const forge = await forgeOf(p, "issueDetail", true);
      if (forge?.issueDetail === undefined) throw new RpcException("conflict", "issue detail is unavailable");
      return await forge.issueDetail(p.rootPath, input.number);
    } catch (err) {
      return toRpc(err, true);
    }
  });
}
