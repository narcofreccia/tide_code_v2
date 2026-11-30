import type { RunCheckout, RunRepo } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import { freePort, type FreePortDeps } from "../run/freePort.ts";
import type { RunCheckouts } from "../run/checkouts.ts";
import { RunSupervisor, type RunSupervisorDeps } from "../run/supervisor.ts";
import type { WorkspaceServices } from "./workspace.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export interface RunStackDeps {
  engine: Engine;
  workspace: Pick<WorkspaceServices, "ptys" | "ports">;
  /** the project's stack repos with their profiles (run/profiles.ts) */
  profilesFor(projectId: string, paths?: Record<string, string>): Promise<RunRepo[]>;
  /** the checkout picker and resolver (run/checkouts.ts); without it `run.checkouts.*` are `not-found` */
  checkouts?: RunCheckouts;
  log?: (msg: string, data?: unknown) => void;
  /** tests inject one with a fake clock */
  supervisor?: RunSupervisor;
  /** extra supervisor deps (timings, host) when the supervisor is built here */
  supervisorOptions?: Partial<RunSupervisorDeps>;
  /** the server's listening port, refused by `run.freePort` */
  serverPort?: () => number | undefined;
  /** tests: fake kill / server pid for `run.freePort` */
  freePortOptions?: Pick<FreePortDeps, "kill" | "serverPid">;
}

/**
 * `run.plan/start/stop/restart/freePort` and the `run.subscribe` stream over the RunSupervisor. Returns the
 * supervisor so the server can close it. On registration, every project's stack is checked for
 * services still listening from a previous server life (`external`).
 */
export function registerRunStackHandlers(router: RpcRouter, deps: RunStackDeps): RunSupervisor {
  const supervisor =
    deps.supervisor ??
    new RunSupervisor({
      ptys: deps.workspace.ptys,
      ports: deps.workspace.ports,
      profilesFor: deps.profilesFor,
      model: () => deps.engine.getModel(),
      ...(deps.checkouts !== undefined ? { checkouts: deps.checkouts } : {}),
      ...(deps.log !== undefined ? { log: deps.log } : {}),
      ...deps.supervisorOptions,
    });
  const requireProject = (projectId: string): void => {
    if (deps.engine.getModel().projects[projectId] === undefined) throw new RpcException("not-found", `unknown project ${projectId}`);
  };
  const planOptions = (input: { threadId?: string; selected?: string[]; pins?: Record<string, number>; checkouts?: Record<string, RunCheckout> }) => ({
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.checkouts !== undefined ? { checkouts: input.checkouts } : {}),
    ...(input.selected !== undefined ? { selected: input.selected } : {}),
    ...(input.pins !== undefined ? { pins: input.pins } : {}),
  });

  router.register("run.plan", async (input) => supervisor.plan(input.projectId, planOptions(input)));

  router.register("run.start", async (input) =>
    supervisor.start(input.projectId, { ...planOptions(input), ...(input.force !== undefined ? { force: input.force } : {}) }),
  );

  router.register("run.stop", async (input) => {
    requireProject(input.projectId);
    await supervisor.stop(input.projectId, input.key);
    return { ok: true };
  });

  router.register("run.restart", async (input) => {
    requireProject(input.projectId);
    return supervisor.restart(input.projectId, input.key);
  });

  const checkouts = (): RunCheckouts => {
    if (deps.checkouts === undefined) throw new RpcException("not-found", "run checkouts are not available on this server");
    return deps.checkouts;
  };

  router.register("run.checkouts.list", async (input) => {
    requireProject(input.projectId);
    return checkouts().list(input.projectId, input.repoId);
  });

  router.register("run.checkouts.remove", async (input) => {
    requireProject(input.projectId);
    // the directories the stack's launched services run from
    const session = supervisor.get(input.projectId);
    const live = (session?.plan?.rows ?? []).filter((r) => {
      const state = session?.services[r.key]?.state;
      return state === "starting" || state === "ready" || state === "running";
    });
    await checkouts().remove(input.projectId, input.repoId, input.path, live.map((r) => r.cwd));
    return { ok: true };
  });

  router.register("run.freePort", async (input) => {
    requireProject(input.projectId);
    const { ptys } = deps.workspace;
    return freePort(
      {
        ports: deps.workspace.ports,
        session: (projectId) => supervisor.get(projectId),
        stopService: (projectId, key) => supervisor.stop(projectId, key),
        // terminal owners are thread ids and `run:<projectId>`
        ptyPids: () => {
          const model = deps.engine.getModel();
          return [...Object.keys(model.threads), ...Object.keys(model.projects).map((id) => `run:${id}`)].flatMap((owner) => ptys.pids(owner));
        },
        ...(deps.serverPort !== undefined ? { serverPort: deps.serverPort } : {}),
        ...deps.freePortOptions,
      },
      input.projectId,
      input.port,
    );
  });

  router.registerStream("run.subscribe", async (input, _ctx, emit) => {
    requireProject(input.projectId);
    return supervisor.subscribe(input.projectId, emit);
  });

  void (async () => {
    for (const project of Object.values(deps.engine.getModel().projects)) {
      if (project.archivedAt !== undefined) continue;
      await supervisor.markExternal(project.id).catch((err: unknown) => deps.log?.(`[run] external check failed for ${project.id}`, err));
    }
  })();
  return supervisor;
}
