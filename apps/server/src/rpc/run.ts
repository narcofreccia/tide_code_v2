import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Check, Errors } from "typebox/value";
import { RunProfile, type RunRepo } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import { inferWithModel, invalidate, loadRepoProfile, projectRepos, QUICKSTART, resolveConnects, RUN_JSON, saveRunJson, type InferDeps } from "../run/profiles.ts";
import { writeQuickstart } from "../run/quickstart.ts";
import { defaultRepoKey, nodeRepoFs, scanRepo } from "../run/scan.ts";
import { rehomeVenvs, withMainVenvs } from "../run/venv.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export type RunProfileDeps = InferDeps & { engine: Pick<Engine, "getModel"> };

type RepoRef = { repoId: string; path: string; label: string };

function reposOf(deps: RunProfileDeps, projectId: string): RepoRef[] {
  const repos = projectRepos(deps.engine.getModel(), projectId);
  if (repos === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
  return repos;
}

function repoOf(deps: RunProfileDeps, projectId: string, repoId: string): RepoRef {
  const repo = reposOf(deps, projectId).find((r) => r.repoId === repoId);
  if (repo === undefined) throw new RpcException("not-found", `unknown repo ${repoId} in project ${projectId}`);
  return repo;
}

async function loadOne(ref: RepoRef): Promise<RunRepo> {
  const base = { repoId: ref.repoId, path: ref.path, label: ref.label, repoKey: defaultRepoKey(ref.path) };
  try {
    const loaded = await loadRepoProfile(ref.path);
    return {
      ...base,
      ...(loaded.profile ? { repoKey: loaded.profile.repoKey, profile: loaded.profile } : {}),
      stale: loaded.stale,
      ...(loaded.error !== undefined ? { error: loaded.error } : {}),
    };
  } catch (err) {
    return { ...base, stale: false, error: (err as Error)?.message ?? String(err) };
  }
}

const isFile = (path: string): Promise<boolean> => stat(path).then(
  (s) => s.isFile(),
  () => false,
);

/**
 * A stack repo at another checkout (a thread's worktree, any git worktree, a run-only one), under the main
 * checkout's repoKey. A checkout carrying its own QUICKSTART.md / `.tide/run.json` uses it; without either,
 * or when the directory does not exist yet (a run checkout made on start), the main checkout's profile applies.
 */
export async function loadRepoAt(main: RunRepo, path: string): Promise<RunRepo> {
  const repo = await loadCheckout(main, path);
  if (path === main.path || !repo.profile) return repo;
  const { services, warnings } = await rehomeVenvs(repo.profile.services, { checkout: path, main: main.path, exists: isFile });
  if (warnings.length === 0) return repo;
  return { ...repo, profile: { ...repo.profile, services, warnings: [...repo.profile.warnings, ...warnings] } };
}

async function loadCheckout(main: RunRepo, path: string): Promise<RunRepo> {
  const own = (await isFile(join(path, QUICKSTART))) || (await isFile(join(path, RUN_JSON)));
  if (!own) return { ...main, path };
  try {
    const loaded = await loadRepoProfile(path, { repoKey: main.repoKey, write: false, fs: withMainVenvs(nodeRepoFs(path), nodeRepoFs(main.path)) });
    const { profile: _main, error: _error, ...base } = main;
    return {
      ...base,
      path,
      ...(loaded.profile ? { profile: { ...loaded.profile, repoKey: main.repoKey } } : {}),
      stale: loaded.stale,
      ...(loaded.error !== undefined ? { error: loaded.error } : {}),
    };
  } catch (err) {
    return { ...main, path, error: (err as Error)?.message ?? String(err) };
  }
}

/** Every repo of the project, loaded (errors per repo, never thrown) and cross-resolved; `paths`: repoId → another checkout of that repo. */
export async function loadProjectRepos(deps: RunProfileDeps, projectId: string, paths?: Record<string, string>): Promise<RunRepo[]> {
  const repos = await Promise.all(reposOf(deps, projectId).map(loadOne));
  for (const [i, repo] of repos.entries()) {
    const path = paths?.[repo.repoId];
    if (path !== undefined && path !== repo.path) repos[i] = await loadRepoAt(repo, path);
  }
  return resolveConnects(repos);
}

/** One repo with `profile` swapped in, resolved against the project's other repos. */
async function withProfile(deps: RunProfileDeps, projectId: string, ref: RepoRef, profile: RunProfile): Promise<RunRepo> {
  const others = await Promise.all(reposOf(deps, projectId).filter((r) => r.repoId !== ref.repoId).map(loadOne));
  const mine: RunRepo = { repoId: ref.repoId, path: ref.path, label: ref.label, repoKey: profile.repoKey, profile, stale: false };
  return resolveConnects([mine, ...others])[0] as RunRepo;
}

export function registerRunProfileHandlers(router: RpcRouter, deps: RunProfileDeps): void {
  router.register("run.profiles.get", async ({ projectId }) => ({ repos: await loadProjectRepos(deps, projectId) }));

  router.register("run.profiles.scan", async ({ projectId, repoId, useModel }) => {
    const ref = repoOf(deps, projectId, repoId);
    invalidate(ref.path);
    const fs = nodeRepoFs(ref.path);
    if (!(await fs.exists(""))) throw new RpcException("not-found", `path missing on this machine: ${ref.path}`);
    const repoKey = defaultRepoKey(ref.path);
    let profile = (await scanRepo(fs, { repoKey })).profile;
    if (useModel === true) {
      try {
        profile = await inferWithModel(ref.path, deps, { repoKey, fs });
      } catch (err) {
        profile = { ...profile, warnings: [...profile.warnings, `model: ${(err as Error)?.message ?? String(err)}`] };
      }
    }
    await saveRunJson(ref.path, profile);
    return withProfile(deps, projectId, ref, profile);
  });

  router.register("run.profiles.set", async ({ projectId, repoId, profile }) => {
    const ref = repoOf(deps, projectId, repoId);
    if (!Check(RunProfile, profile)) {
      const first = Errors(RunProfile, profile)[0];
      throw new RpcException("invalid-params", `invalid run profile: ${first?.instancePath ?? ""} ${first?.message ?? ""}`.trim());
    }
    const fs = nodeRepoFs(ref.path);
    if (!(await fs.exists(""))) throw new RpcException("not-found", `path missing on this machine: ${ref.path}`);
    // hash of the manifests as they are now, so a hand edit is not "stale" the moment it is saved
    const { manifestHash } = (await scanRepo(fs, { repoKey: profile.repoKey, grep: false })).profile;
    const saved: RunProfile = { ...profile, source: "user", manifestHash, generatedAt: Date.now() };
    await saveRunJson(ref.path, saved);
    return withProfile(deps, projectId, ref, saved);
  });

  router.register("run.quickstart.write", async ({ projectId, repoId }) => {
    const ref = repoOf(deps, projectId, repoId);
    const loaded = await loadRepoProfile(ref.path);
    if (loaded.profile === undefined) throw new RpcException("conflict", loaded.error ?? `no run profile for ${ref.path}`);
    const path = join(ref.path, QUICKSTART);
    let existing: string | undefined;
    try {
      existing = await readFile(path, "utf8");
    } catch {
      existing = undefined;
    }
    await writeFile(path, writeQuickstart(existing, loaded.profile));
    invalidate(ref.path);
    return { path };
  });
}
