import type { Project, RunRepo, RunService, RunServiceKind, RunServiceState, RunSession } from "@tide/contracts";

/** One service of a project's stack, flattened across its repos (root + links). */
export interface StackService {
  /** `<repoKey>.<serviceId>` — the key `RunStack.selected`, plans and sessions use */
  key: string;
  repoId: string;
  repoKey: string;
  repoLabel: string;
  service: RunService;
  selected: boolean;
}

export function serviceKey(repoKey: string, serviceId: string): string {
  return `${repoKey}.${serviceId}`;
}

/** What "Start stack" starts: the project's saved selection, else every service not marked `default: false`. */
export function stackServices(repos: readonly RunRepo[], project: Pick<Project, "runStack"> | undefined): StackService[] {
  const selected = project?.runStack === undefined ? undefined : new Set(project.runStack.selected);
  const out: StackService[] = [];
  for (const repo of repos) {
    const profile = repo.profile;
    if (!profile) continue;
    const repoKey = profile.repoKey;
    for (const service of profile.services) {
      const key = serviceKey(repoKey, service.id);
      out.push({
        key,
        repoId: repo.repoId,
        repoKey,
        repoLabel: repo.label,
        service,
        selected: selected === undefined ? service.default !== false : selected.has(key),
      });
    }
  }
  return out;
}

/** worst first */
const SEVERITY: Record<RunServiceState, number> = {
  failed: 5,
  starting: 4,
  exited: 3,
  external: 2,
  ready: 1,
  running: 0,
};

export function isUp(state: RunServiceState): boolean {
  return state === "running" || state === "ready" || state === "external";
}

export interface RunSummary {
  up: number;
  total: number;
  /** the most severe service state; undefined when nothing runs */
  worst: RunServiceState | undefined;
  /** something of the stack is starting or up that Stop would stop; a `shared` daemon alone does not count */
  launched: boolean;
}

/** "3/5 up": services of the session (plus planned, unblocked rows not reported yet) and the worst state. */
export function runSummary(session: RunSession | undefined): RunSummary {
  if (!session) return { up: 0, total: 0, worst: undefined, launched: false };
  let up = 0;
  let worst: RunServiceState | undefined;
  let launched = false;
  const keys = new Set(Object.keys(session.services));
  for (const status of Object.values(session.services)) {
    if (isUp(status.state)) up += 1;
    if (status.shared !== true && (isUp(status.state) || status.state === "starting")) launched = true;
    if (worst === undefined || SEVERITY[status.state] > SEVERITY[worst]) worst = status.state;
  }
  for (const row of session.plan?.rows ?? []) if (row.blocked === undefined) keys.add(row.key);
  return { up, total: keys.size, worst, launched };
}

/** listen names a browser can open, best first; `hmr`/`ws`/`sync` are not pages */
const PAGE_LISTENS = ["http", "web", "app", "dev"];
const NOT_PAGES = new Set(["hmr", "ws", "sync"]);

/** The port to open in the Preview tab: an http-ish listen, else the first that is not a socket. */
export function previewPort(ports: Readonly<Record<string, number>>): number | undefined {
  for (const name of PAGE_LISTENS) if (ports[name] !== undefined) return ports[name];
  for (const [name, port] of Object.entries(ports)) if (!NOT_PAGES.has(name)) return port;
  return undefined;
}

/** what a start opens in Preview first: a web frontend before an API; workers never */
const PREVIEW_RANK: Record<RunServiceKind, number> = { vite: 0, tauri: 1, node: 2, other: 3, uvicorn: 4, expo: 5, worker: -1 };
const UNKNOWN_RANK = 3;

/** A cache or broker is never a page, whatever its listens are called. */
const NOT_A_PAGE = /\b(redis|postgres|mysql|mongo|rabbitmq|memcached|celery)\b/i;

export interface PreviewTarget {
  key: string;
  port: number;
  /** the service is up: open it now */
  ready: boolean;
}

/**
 * The service whose page a fresh start opens in Preview: among the session's services with a
 * page listen, the best kind (vite, tauri, node, … uvicorn) that has not failed or exited.
 */
export function previewTarget(session: RunSession | undefined, services: readonly StackService[]): PreviewTarget | undefined {
  if (!session) return undefined;
  const candidates = services
    .filter((s) => session.services[s.key] !== undefined)
    .filter((s) => s.service.kind !== "worker" && !NOT_A_PAGE.test(`${s.service.id} ${s.service.name}`))
    .map((s) => ({ s, preferred: previewPort(Object.fromEntries(s.service.listens.map((l) => [l.name, l.port]))) }))
    .filter((c): c is { s: StackService; preferred: number } => c.preferred !== undefined)
    .sort((a, b) => rank(a.s) - rank(b.s));
  for (const { s, preferred } of candidates) {
    const status = session.services[s.key];
    if (!status || status.state === "failed" || status.state === "exited") continue;
    return { key: s.key, port: previewPort(status.ports) ?? preferred, ready: isUp(status.state) };
  }
  return undefined;
}

function rank(s: StackService): number {
  return s.service.kind === undefined ? UNKNOWN_RANK : PREVIEW_RANK[s.service.kind];
}

/** What a repo runs from, in a word: its branch, else the checkout's folder name; `fallback` when it is on its main path. */
export function checkoutLabel(at: { path: string; branch?: string | undefined } | undefined, fallback: string): string {
  if (at === undefined) return fallback;
  if (at.branch !== undefined && at.branch !== "") return at.branch;
  return at.path.split(/[\\/]/).filter(Boolean).at(-1) ?? at.path;
}
