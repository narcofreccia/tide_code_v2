import { Type, type Static, type TSchema } from "typebox";
import { AgentCommand, ClientCommand } from "./commands.ts";
import { EventRecord } from "./events.ts";
import { UserSettings, UserSettingsPatch } from "./settings.ts";
import { HarnessMcpListResult } from "./mcp.ts";
import { Activity, AttachmentRef, ImageBlob, ImageInput, JudgeSite, JudgeSource, MergeStrategy, ProjectIcon, ProviderInstanceConfig, ProviderKind, PullRequest, RateLimit, ReadModel, RepoIdentity, RuntimeMode, ScheduledTask, SlashCommandInfo, Team, RunCheckout, RunCheckoutInfo, RunPlan, RunProfile, RunRepo, RunServiceStatus, RunSession } from "./domain.ts";

export * from "./settings.ts";

// ---- wire envelope ----
// client -> server
export const RpcRequest = Type.Object({ id: Type.String(), method: Type.String(), params: Type.Unknown() });
export type RpcRequest = Static<typeof RpcRequest>;
// server -> client (exactly one of result/error/chunk/end per frame)
/** The only machine codes a server may put on the wire. Add here, never invent ad hoc. */
export const RPC_ERROR_CODES = [
  "invalid-command", // decider rejected the command's content
  "not-found",
  "conflict", // state does not allow it (already settled, archived, duplicate requestId, …)
  "busy", // a live turn blocks it
  "quota-exceeded", // R20: the thread's or its project's usage quota holds new turns (`quotaBlock`)
  "forbidden", // this connection / caller may not do it
  "invalid-params", // malformed frame or RPC params
  "method-not-found",
  "internal",
] as const;
export type RpcErrorCode = (typeof RPC_ERROR_CODES)[number];
export const RpcError = Type.Object({ code: Type.String(), message: Type.String(), data: Type.Optional(Type.Unknown()) });
export type RpcError = Static<typeof RpcError>;
export const RpcFrame = Type.Union([
  Type.Object({ id: Type.String(), result: Type.Unknown() }),
  Type.Object({ id: Type.String(), error: RpcError }),
  Type.Object({ id: Type.String(), chunk: Type.Unknown() }),
  Type.Object({ id: Type.String(), end: Type.Literal(true) }),
]);
export type RpcFrame = Static<typeof RpcFrame>;

// ---- method table ----
// unary: params -> result. stream: params -> chunk*, end. `unsubscribe` cancels a stream by id.
export interface UnaryMethod<I extends TSchema, O extends TSchema> { kind: "unary"; input: I; output: O }
export interface StreamMethod<I extends TSchema, C extends TSchema> { kind: "stream"; input: I; chunk: C }
const unary = <I extends TSchema, O extends TSchema>(input: I, output: O): UnaryMethod<I, O> => ({ kind: "unary", input, output });
const stream = <I extends TSchema, C extends TSchema>(input: I, chunk: C): StreamMethod<I, C> => ({ kind: "stream", input, chunk });

export const DispatchResult = Type.Object({ seq: Type.Number(), events: Type.Array(EventRecord) });
/** R23: `modelNote` says what the server did with a model id an agent passed (resolved to a listed id, or not in the harness's list) */
export const AgentDispatchResult = Type.Object({ seq: Type.Number(), events: Type.Array(EventRecord), modelNote: Type.Optional(Type.String()) });
/** R23: one harness an agent may delegate to, as the harness itself reports it */
export const AgentHarness = Type.Object({
  provider: ProviderKind,
  /** instance id; equals `provider` for a bundled default */
  providerId: Type.String(),
  label: Type.String(),
  installed: Type.Boolean(),
  loggedIn: Type.Boolean(),
  /** the user's Settings › Providers default, else the harness's own */
  defaultModel: Type.Optional(Type.String()),
  models: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
});
export type AgentHarness = Static<typeof AgentHarness>;

/** Subscription chunk: first frame is a snapshot, then event records. */
export const ModelChunk = Type.Union([
  Type.Object({ kind: Type.Literal("snapshot"), model: ReadModel }),
  Type.Object({ kind: Type.Literal("event"), record: EventRecord }),
]);
export type ModelChunk = Static<typeof ModelChunk>;

export const ProviderStatusDto = Type.Object({
  /** R8: instance id (= kind for the default instance) */
  id: Type.String(),
  kind: ProviderKind,
  label: Type.String(),
  installed: Type.Boolean(),
  loggedIn: Type.Boolean(),
  version: Type.Optional(Type.String()),
  hint: Type.Optional(Type.String()),
  loginCommand: Type.Optional(Type.String()),
  /** R18 C4: how to install a harness that is not installed: the server's table (shared with `tide doctor`) or an ACP agent's registry page */
  install: Type.Optional(Type.Object({ command: Type.Optional(Type.String()), url: Type.Optional(Type.String()) })),
  models: Type.Array(Type.Object({
    id: Type.String(), label: Type.String(), family: Type.Optional(Type.String()), default: Type.Optional(Type.Boolean()),
    efforts: Type.Optional(Type.Array(Type.Object({ id: Type.String(), label: Type.String(), default: Type.Optional(Type.Boolean()) }))),
  })),
  caps: Type.Object({
    planMode: Type.Boolean(), subagents: Type.Boolean(), mcp: Type.Boolean(), images: Type.Boolean(),
    resume: Type.Boolean(), contextUsage: Type.Boolean(), openInTerminal: Type.Boolean(),
    steer: Type.Optional(Type.Boolean()), fork: Type.Optional(Type.Boolean()), rollback: Type.Optional(Type.Boolean()),
    /** R6: the harness can answer a tool-less one-shot (judge fallback) */
    oneShot: Type.Optional(Type.Boolean()),
    effort: Type.Optional(Type.Boolean()),
    commands: Type.Optional(Type.Boolean()),
    /** R14/R17: the harness can start turns on its own (background sub-agent reports) and the server may subscribe to them */
    harnessTurns: Type.Optional(Type.Boolean()),
  }),
  /** live subscription rate-limit windows read during the status probe, when the harness exposes them */
  rateLimits: Type.Optional(Type.Array(RateLimit)),
});

// ---- R10: pull requests (forge-backed; GitHub first) ----
/** a PR as the PR tab lists it: the thread that owns it, if any, and the project whose repo it lives in */
export const PrListItem = Type.Object({
  projectId: Type.String(),
  threadId: Type.Optional(Type.String()),
  pr: PullRequest,
  /** client-side readiness is a selector; the server only reports facts */
});
export type PrListItem = Static<typeof PrListItem>;
export const PrComment = Type.Object({
  id: Type.String(),
  author: Type.String(),
  body: Type.String(),
  createdAt: Type.Number(),
  /** review comment anchored to a file/line */
  path: Type.Optional(Type.String()),
  line: Type.Optional(Type.Number()),
  /** "comment" | "review" | "review-comment" */
  kind: Type.Union([Type.Literal("comment"), Type.Literal("review"), Type.Literal("review-comment")]),
  /** for kind "review": approved | changes_requested | commented | dismissed */
  reviewState: Type.Optional(Type.String()),
});
export type PrComment = Static<typeof PrComment>;
export const PrDetail = Type.Object({
  pr: PullRequest,
  body: Type.Optional(Type.String()),
  files: Type.Array(Type.Object({ path: Type.String(), additions: Type.Number(), deletions: Type.Number(), status: Type.Optional(Type.String()) })),
  comments: Type.Array(PrComment),
  /** the forge user viewing (for "yours" filters and review eligibility) */
  viewer: Type.Optional(Type.String()),
});
export type PrDetail = Static<typeof PrDetail>;

// ---- Issues intake (forge-backed; GitHub first) ----
export const IssueLabel = Type.Object({ name: Type.String(), color: Type.Optional(Type.String()) });
export type IssueLabel = Static<typeof IssueLabel>;
export const Issue = Type.Object({
  number: Type.Number(),
  title: Type.String(),
  state: Type.Union([Type.Literal("open"), Type.Literal("closed")]),
  url: Type.String(),
  author: Type.Optional(Type.String()),
  labels: Type.Optional(Type.Array(IssueLabel)),
  assignees: Type.Optional(Type.Array(Type.String())),
  comments: Type.Optional(Type.Number()),
  updatedAt: Type.Number(),
  repo: Type.Optional(Type.String()),
});
export type Issue = Static<typeof Issue>;
export const IssueListItem = Type.Object({
  projectId: Type.String(),
  issue: Issue,
});
export type IssueListItem = Static<typeof IssueListItem>;
export const IssueComment = Type.Object({
  id: Type.String(),
  author: Type.String(),
  body: Type.String(),
  createdAt: Type.Number(),
});
export type IssueComment = Static<typeof IssueComment>;
export const IssueDetail = Type.Object({
  issue: Issue,
  body: Type.Optional(Type.String()),
  comments: Type.Array(IssueComment),
});
export type IssueDetail = Static<typeof IssueDetail>;

// ---- Web Push notifications (VAPID, RFC 8291/8292) ----
export const WebPushSubscription = Type.Object({
  endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
  keys: Type.Object({
    p256dh: Type.String({ minLength: 1, maxLength: 512 }),
    auth: Type.String({ minLength: 1, maxLength: 256 }),
  }),
});
export type WebPushSubscription = Static<typeof WebPushSubscription>;

// ---- R10: usage glass-box ----
/** one row of the usage page; `costUsd` is what the harness reported, `estimatedUsd` is Tide's labelled estimate from a price table */
export const UsageRow = Type.Object({
  provider: ProviderKind,
  providerId: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  /** tide = turns run through Tide; external = read from the harness's own local logs */
  source: Type.Union([Type.Literal("tide"), Type.Literal("external")]),
  inputTokens: Type.Number(),
  outputTokens: Type.Number(),
  cacheReadTokens: Type.Number(),
  cacheWriteTokens: Type.Number(),
  costUsd: Type.Optional(Type.Number()),
  estimatedUsd: Type.Optional(Type.Number()),
  turns: Type.Number(),
});
export type UsageRow = Static<typeof UsageRow>;
export const UsageSummary = Type.Object({
  since: Type.Number(),
  until: Type.Number(),
  rows: Type.Array(UsageRow),
  /** per local day (YYYY-MM-DD in the server's zone) */
  days: Type.Array(Type.Object({ day: Type.String(), tokens: Type.Number(), costUsd: Type.Optional(Type.Number()), estimatedUsd: Type.Optional(Type.Number()) })),
  /** what the ingesters could and could not read, in plain words ("Codex reports no cost; shown as an estimate") */
  notes: Type.Array(Type.String()),
  /** price table version the estimates came from */
  pricingVersion: Type.String(),
});
export type UsageSummary = Static<typeof UsageSummary>;

/**
 * R20: one stored usage report whose cost the repair would change (`usage.repair`). A resumed
 * Claude session used to re-report its whole cumulative cost as one turn's delta.
 */
export const UsageRepairRow = Type.Object({
  threadId: Type.String(),
  threadTitle: Type.String(),
  turnId: Type.String(),
  /** when the report was stored */
  at: Type.Number(),
  storedUsd: Type.Number(),
  correctedUsd: Type.Number(),
  /** `transcript`: the harness's own session file confirms the figure; `heuristic`: inferred from the stored series alone */
  evidence: Type.Union([Type.Literal("transcript"), Type.Literal("heuristic")]),
  /** already corrected by an earlier run */
  applied: Type.Boolean(),
});
export type UsageRepairRow = Static<typeof UsageRepairRow>;
export const UsageRepairResult = Type.Object({
  rows: Type.Array(UsageRepairRow),
  storedUsd: Type.Number(),
  correctedUsd: Type.Number(),
  /** how many rows this call corrected (0 on a dry run) */
  appliedCount: Type.Number(),
});
export type UsageRepairResult = Static<typeof UsageRepairResult>;

/**
 * R9 HTTP (not RPC): `GET /api/env` (no auth) → EnvProbe, used by clients to preflight routes;
 * `POST /api/auth/pair {code}` → PairResponse (single-use code from `env.pairingCode` / `tide pair`);
 * `POST /hook/<hookId>` fires a webhook scheduled task (optionally `X-Tide-Signature: sha256=<hmac>`).
 */
/** Bumped when the RPC/HTTP surface changes incompatibly. Servers advertise it (`GET /api/env`, `server.info`, mDNS); clients warn on a mismatch (R18). */
export const PROTOCOL_VERSION = 4;

export const EnvProbe = Type.Object({ environmentId: Type.String(), name: Type.String(), version: Type.String(), protocol: Type.Number() });
export type EnvProbe = Static<typeof EnvProbe>;
export const PairResponse = Type.Object({ environmentId: Type.String(), name: Type.String(), token: Type.String(), /** R17: id of the per-device token that was minted */ clientId: Type.Optional(Type.String()), /** R19: level the device was paired with */ access: Type.Optional(Type.Union([Type.Literal("limited"), Type.Literal("full")])) });
export type PairResponse = Static<typeof PairResponse>;
/**
 * R19: what a paired device may do. `limited` reads, chats, answers approvals, reviews and merges;
 * `full` adds terminals, file writes, settings, projects, the run stack and full-access mode.
 * Pairing, device management, relay and LAN exposure stay with the machine's owner either way.
 */
export const DeviceAccess = Type.Union([Type.Literal("limited"), Type.Literal("full")]);
export type DeviceAccess = Static<typeof DeviceAccess>;
/** R17: a device that paired with this server (its token is never returned; `tide pair --list`, Settings › Environments) */
export const PairedClient = Type.Object({
  id: Type.String(),
  name: Type.String(),
  createdAt: Type.Number(),
  lastSeenAt: Type.Optional(Type.Number()),
  lastAddress: Type.Optional(Type.String()),
  /** absent on rows written before R19 and on older servers: treat as `full` */
  access: Type.Optional(DeviceAccess),
});
export type PairedClient = Static<typeof PairedClient>;
/** R17: another tide-server seen on the LAN through mDNS (`_tide._tcp`); pairing still needs its code */
export const DiscoveredPeer = Type.Object({ environmentId: Type.String(), name: Type.String(), version: Type.String(), protocol: Type.Number(), host: Type.String(), port: Type.Number(), urls: Type.Array(Type.String()), /** R19: the peer serves HTTPS (TXT `tls=1`); `urls` already carry the scheme */ tls: Type.Optional(Type.Boolean()) });
export type DiscoveredPeer = Static<typeof DiscoveredPeer>;

/** R8: an entry of the public ACP registry, plus whether this machine can launch it. */
export const AcpRegistryAgent = Type.Object({
  id: Type.String(),
  name: Type.String(),
  description: Type.Optional(Type.String()),
  version: Type.Optional(Type.String()),
  license: Type.Optional(Type.String()),
  website: Type.Optional(Type.String()),
  icon: Type.Optional(Type.String()),
  /** how Tide would launch it on this machine; "none" = no distribution for this OS/arch */
  distribution: Type.Union([Type.Literal("npx"), Type.Literal("uvx"), Type.Literal("binary"), Type.Literal("none")]),
  /** a configured instance already uses it */
  configured: Type.Optional(Type.Boolean()),
});
export type AcpRegistryAgent = Static<typeof AcpRegistryAgent>;
export type ProviderStatusDto = Static<typeof ProviderStatusDto>;

export const DiffFile = Type.Object({
  path: Type.String(),
  oldPath: Type.Optional(Type.String()),
  status: Type.Union([Type.Literal("added"), Type.Literal("modified"), Type.Literal("deleted"), Type.Literal("renamed")]),
  additions: Type.Number(),
  deletions: Type.Number(),
  /** unified patch for this file; absent for binary */
  patch: Type.Optional(Type.String()),
  binary: Type.Optional(Type.Boolean()),
  /** R17: `patch` was cut at the server's size cap (a marker line says so too) */
  truncated: Type.Optional(Type.Boolean()),
});
export type DiffFile = Static<typeof DiffFile>;
/** W1: uncommitted changes in a write-access linked repo, alongside the main repo's diff. */
export const LinkedChanges = Type.Object({
  linkId: Type.String(),
  label: Type.String(),
  path: Type.String(),
  files: Type.Array(Type.Object({ path: Type.String(), status: Type.String() })),
});
export type LinkedChanges = Static<typeof LinkedChanges>;
export const DiffResult = Type.Object({
  base: Type.String(),
  head: Type.String(),
  files: Type.Array(DiffFile),
  /** W1: per-linked-repo working-tree changes; absent when the thread has no write links */
  linked: Type.Optional(Type.Array(LinkedChanges)),
});
export type DiffResult = Static<typeof DiffResult>;

/** R16: one local commit, for the Changes pane's Commits source. */
export const CommitSummary = Type.Object({
  sha: Type.String(),
  shortSha: Type.String(),
  subject: Type.String(),
  author: Type.String(),
  /** ms */
  at: Type.Number(),
  parents: Type.Array(Type.String()),
});
export type CommitSummary = Static<typeof CommitSummary>;

export const VcsStatus = Type.Object({
  cwd: Type.String(),
  isRepo: Type.Boolean(),
  branch: Type.Optional(Type.String()),
  worktree: Type.Boolean(),
  dirty: Type.Number(),
  ahead: Type.Optional(Type.Number()),
  behind: Type.Optional(Type.Number()),
  hasGh: Type.Boolean(),
  hasRemote: Type.Boolean(),
});
export type VcsStatus = Static<typeof VcsStatus>;

// ---- workspace files & terminals (P3). All paths are relative to the thread's cwd
// (worktree or project root) and validated server-side; ".." escapes are rejected. ----
export const FsEntry = Type.Object({
  name: Type.String(),
  path: Type.String(),
  kind: Type.Union([Type.Literal("file"), Type.Literal("dir"), Type.Literal("symlink")]),
  size: Type.Optional(Type.Number()),
  mtime: Type.Optional(Type.Number()),
  /** true when .gitignore'd (client dims it) */
  ignored: Type.Optional(Type.Boolean()),
});
export type FsEntry = Static<typeof FsEntry>;

export const FsChange = Type.Object({
  path: Type.String(),
  kind: Type.Union([Type.Literal("created"), Type.Literal("modified"), Type.Literal("deleted"), Type.Literal("renamed")]),
  at: Type.Number(),
});
export type FsChange = Static<typeof FsChange>;

export const SearchMatch = Type.Object({
  path: Type.String(),
  line: Type.Number(),
  column: Type.Number(),
  text: Type.String(),
});
export type SearchMatch = Static<typeof SearchMatch>;

export const PtyChunk = Type.Union([
  Type.Object({
    kind: Type.Literal("data"),
    data: Type.String(),
    /** monotonic per-pty sequence number after this chunk (used by incremental `pty.attach`) */
    seq: Type.Optional(Type.Number()),
    /** true when `afterSeq` fell behind the scrollback ring and the server replayed from scratch */
    reset: Type.Optional(Type.Boolean()),
  }),
  Type.Object({ kind: Type.Literal("exit"), code: Type.Optional(Type.Number()), signal: Type.Optional(Type.String()) }),
]);
export type PtyChunk = Static<typeof PtyChunk>;

export const ServerInfo = Type.Object({
  environmentId: Type.String(),
  /** R9: user-given machine name (settings.environment.name), default = hostname */
  name: Type.String(),
  version: Type.String(),
  /** R19: the calling device's level; absent for the owner (master token, desktop shell) and on older servers */
  access: Type.Optional(DeviceAccess),
  /** R18 R6: wire protocol (`PROTOCOL_VERSION`) so clients can flag skew; absent on older servers */
  protocol: Type.Optional(Type.Number()),
  startedAt: Type.Number(),
  /** R9: host facts for the fleet view */
  host: Type.Optional(Type.Object({
    hostname: Type.String(),
    os: Type.String(),
    arch: Type.String(),
    cpus: Type.Number(),
    /** 0..1 over the last minute */
    cpuLoad: Type.Number(),
    memTotal: Type.Number(),
    memFree: Type.Number(),
    /** running provider sessions right now */
    busyThreads: Type.Number(),
  })),
  /** R9: installed harness CLIs and their versions, for "update all" */
  harnesses: Type.Optional(Type.Array(Type.Object({ kind: ProviderKind, version: Type.Optional(Type.String()), installed: Type.Boolean() }))),
  /** R9: `user@host` the user configured for SSH-based editor opening */
  sshHost: Type.Optional(Type.String()),
  /** R9: this server dials out to a relay (settings.relay) and is reachable through it */
  relay: Type.Optional(Type.Object({ url: Type.String(), connected: Type.Boolean(), clientUrl: Type.Optional(Type.String()) })),
  tideHome: Type.Optional(Type.String()),
  worktreeRoot: Type.Optional(Type.String()),
  /** tools detected on the server host */
  tools: Type.Optional(Type.Object({ git: Type.Boolean(), gh: Type.Boolean(), rg: Type.Boolean(), /** R10: `gh auth status` says logged in */ ghAuth: Type.Optional(Type.Boolean()) })),
  /** how clients reach this server; pairingUrl embeds the token — show only to the local user */
  remote: Type.Optional(Type.Object({ host: Type.String(), port: Type.Number(), lanUrls: Type.Array(Type.String()), pairingUrl: Type.Optional(Type.String()), /** R19: this server listens with TLS (TIDE_TLS_CERT / TIDE_TLS_KEY); `lanUrls` carry the scheme */ tls: Type.Optional(Type.Boolean()), /** R17: mDNS advertisement state */ discovery: Type.Optional(Type.Object({ advertising: Type.Boolean() })) })),
});
export type ServerInfo = Static<typeof ServerInfo>;

/** R12: one thread matched by `threads.search`; `snippet` is the matching line (title when only the title matched). */
export const SearchHit = Type.Object({
  threadId: Type.String(),
  projectId: Type.String(),
  title: Type.String(),
  snippet: Type.String(),
  /** where the snippet came from */
  field: Type.Union([Type.Literal("title"), Type.Literal("message")]),
  /** ms of the matched message, else the thread's last activity */
  at: Type.Number(),
  /** R16: the matched message, when the snippet came from one (the palette scrolls to it) */
  messageId: Type.Optional(Type.String()),
});
export type SearchHit = Static<typeof SearchHit>;

/** R13 */
export const RunSessionChunk = Type.Union([
  Type.Object({ kind: Type.Literal("snapshot"), session: RunSession }),
  Type.Object({ kind: Type.Literal("service"), key: Type.String(), status: RunServiceStatus }),
  Type.Object({ kind: Type.Literal("ended") }),
]);
export type RunSessionChunk = Static<typeof RunSessionChunk>;

/** One listening TCP port belonging to a project's run stack, worktree, or root/linked checkout. */
export const ProjectPort = Type.Object({
  port: Type.Number(),
  pid: Type.Number(),
  command: Type.String(),
  url: Type.String(),
  source: Type.Union([Type.Literal("run-stack"), Type.Literal("worktree"), Type.Literal("root")]),
  serviceKey: Type.Optional(Type.String()),
  serviceLabel: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.String()),
  branch: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  /** who started a listener the run stack does not manage: a thread's agent, a Tide terminal, or something outside Tide */
  origin: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("terminal"), Type.Literal("outside")])),
  /** Tide's own process or a thread's harness: `ports.kill` refuses it and `ports.stopAll` leaves it running */
  protected: Type.Optional(Type.Boolean()),
});
export type ProjectPort = Static<typeof ProjectPort>;

const SpendBucket = Type.Object({ calls: Type.Number(), tokens: Type.Number(), usd: Type.Number() });
export const DecisionsStats = Type.Object({
  today: Type.Object({ jev: SpendBucket, fallback: SpendBucket }),
  bySite: Type.Record(Type.String(), SpendBucket),
  recent: Type.Array(Type.Object({
    at: Type.Number(),
    site: JudgeSite,
    source: JudgeSource,
    questionId: Type.String(),
    label: Type.Optional(Type.String()),
    score: Type.Optional(Type.Number()),
    confidence: Type.Number(),
    tokens: Type.Number(),
    usd: Type.Optional(Type.Number()),
    elapsedMs: Type.Number(),
    model: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
  })),
});
export type DecisionsStats = Static<typeof DecisionsStats>;

/** What an agent sees of a thread (no secrets, no raw payloads). */
export const AgentThreadSummary = Type.Object({
  id: Type.String(),
  projectId: Type.String(),
  title: Type.String(),
  provider: ProviderKind,
  model: Type.Optional(Type.String()),
  status: Type.String(),
  attention: Type.Optional(Type.String()),
  role: Type.Optional(Type.String()),
  delegatedBy: Type.Optional(Type.String()),
  branch: Type.Optional(Type.String()),
  worktree: Type.Boolean(),
  limited: Type.Boolean(),
  updatedAt: Type.Number(),
});
export type AgentThreadSummary = Static<typeof AgentThreadSummary>;
/** One bounded timeline item for `agent.thread.read`; `position` is the timeline index to continue from. */
export const AgentTimelineItem = Type.Object({
  position: Type.Number(),
  turnId: Type.String(),
  kind: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("plan"), Type.Literal("tool"), Type.Literal("approval"), Type.Literal("question"), Type.Literal("child"), Type.Literal("info"), Type.Literal("error")]),
  text: Type.String(),
  truncated: Type.Boolean(),
  at: Type.Number(),
});
export type AgentTimelineItem = Static<typeof AgentTimelineItem>;

export const rpcMethods = {
  "server.info": unary(Type.Object({}), ServerInfo),
  /** server-side user settings (stored in TIDE_HOME/settings.json); the API key never leaves the server */
  "settings.get": unary(Type.Object({}), UserSettings),
  "settings.set": unary(Type.Object({ patch: UserSettingsPatch }), UserSettings),
  /** R6: judge spend and recent verdicts (observability; not domain state) */
  "decisions.stats": unary(Type.Object({}), DecisionsStats),
  /** validated command -> persisted events */
  /** client commands only; internal commands are rejected with `forbidden` */
  "orchestration.dispatch": unary(Type.Object({ command: ClientCommand }), DispatchResult),
  /** Start a project from nothing: creates `<parentPath>/<name>` (must not exist, or be an empty dir), runs
   *  `git init -b main` + an empty first commit so the first thread gets a worktree, then `project.create`. */
  "project.init": unary(
    Type.Object({ parentPath: Type.String({ minLength: 1 }), name: Type.String({ minLength: 1, maxLength: 128 }), title: Type.Optional(Type.String({ minLength: 1 })) }),
    Type.Object({ projectId: Type.String(), rootPath: Type.String() }),
  ),
  /**
   * R17: make this repo exist on this machine. An existing live project with the same `remoteUrl`
   * is reused (an archived one restored); a folder at `<projectsDir>/<name>` whose origin matches is
   * adopted; otherwise `git clone --branch <defaultBranch> <cloneUrl>` into `projectsDir`
   * (settings.environment.projectsDir, default `~/tide-projects`). Links are not carried over.
   */
  "project.ensure": unary(
    Type.Object({ repo: Type.Object({ remoteUrl: Type.String({ minLength: 1 }), cloneUrl: Type.String({ minLength: 1 }), defaultBranch: Type.String({ minLength: 1 }) }), title: Type.String({ minLength: 1 }), icon: Type.Optional(ProjectIcon), parentDir: Type.Optional(Type.String({ minLength: 1 })) }),
    Type.Object({ projectId: Type.String(), rootPath: Type.String(), cloned: Type.Boolean() }),
  ),
  /** R17: re-read the project's origin remote and record it (`project.update {repo}`) */
  "project.detectRepo": unary(Type.Object({ projectId: Type.String() }), Type.Object({ repo: Type.Optional(RepoIdentity) })),
  /** installed/logged-in state + models per harness instance (cached server-side) */
  "providers.list": unary(Type.Object({ refresh: Type.Optional(Type.Boolean()) }), Type.Array(ProviderStatusDto)),
  /** R8: slash commands + skills the thread's harness accepts in its worktree (for the composer's `/` picker) */
  "providers.commands": unary(Type.Object({ threadId: Type.String() }), Type.Object({ commands: Type.Array(SlashCommandInfo) })),
  /**
   * R9: a one-time pairing code (6 digits, 5 min, single use) that `POST /api/auth/pair {code}` on this
   * server exchanges for the token — what `tide pair` prints and what the Environments UI shows.
   */
  "env.pairingCode": unary(Type.Object({ /** R19: level of the device this code will pair; default `limited` */ access: Type.Optional(DeviceAccess) }), Type.Object({ code: Type.String(), expiresAt: Type.Number(), urls: Type.Array(Type.String()) })),
  /** Owner-only: mint a revocable MCP-only Bearer token and return the environment ID and 2FA elevation secret for remote MCP clients (e.g. Tide AI Chat). */
  "env.mcpCredentials": unary(
    Type.Object({ label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }),
    Type.Object({ environmentId: Type.String(), token: Type.String(), elevationSecret: Type.String(), clientId: Type.String() }),
  ),
  /** R17: browse the LAN for other tide-servers (mDNS `_tide._tcp`); `enabled: false` when this server cannot multicast */
  "env.discover": unary(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 200, maximum: 5000 })) }), Type.Object({ peers: Type.Array(DiscoveredPeer), enabled: Type.Boolean() })),
  /** R17: devices holding a per-device token for this server; revoking closes their sockets with 4401 */
  "env.clients.list": unary(Type.Object({}), Type.Object({ clients: Type.Array(PairedClient) })),
  "env.clients.revoke": unary(Type.Object({ id: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  /** R19: owner only; ok: false = no such device. The device's open sockets pick the level up on their next call. */
  "env.clients.setAccess": unary(Type.Object({ id: Type.String(), access: DeviceAccess }), Type.Object({ ok: Type.Boolean() })),
  /** R9: run the harness CLIs' own update commands on this machine (streamed log lines) */
  "env.updateHarnesses": stream(Type.Object({ kinds: Type.Optional(Type.Array(ProviderKind)) }), Type.Object({ kind: Type.Optional(ProviderKind), line: Type.String(), done: Type.Optional(Type.Boolean()), ok: Type.Optional(Type.Boolean()) })),
  // ---- R10: PR tab ----
  /** open (and recently merged/closed) PRs across the server's projects: thread-linked ones plus the viewer's own */
  "pr.list": unary(Type.Object({ projectId: Type.Optional(Type.String()), state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("all")])), refresh: Type.Optional(Type.Boolean()) }), Type.Object({ items: Type.Array(PrListItem), fetchedAt: Type.Number(), viewer: Type.Optional(Type.String()) })),
  "pr.detail": unary(Type.Object({ projectId: Type.String(), number: Type.Number() }), PrDetail),
  /** the PR's diff against its base, in the same shape as thread diffs (reuses the diff viewer) */
  "pr.diff": unary(Type.Object({ projectId: Type.String(), number: Type.Number() }), DiffResult),
  "pr.comment": unary(Type.Object({ projectId: Type.String(), number: Type.Number(), body: Type.String({ minLength: 1 }) }), Type.Object({ ok: Type.Boolean() })),
  "pr.review": unary(Type.Object({ projectId: Type.String(), number: Type.Number(), event: Type.Union([Type.Literal("approve"), Type.Literal("request_changes"), Type.Literal("comment")]), body: Type.Optional(Type.String()) }), Type.Object({ ok: Type.Boolean() })),
  /** merge any PR of a project repo (thread PRs may also use thread.merge); `deleteBranch` default true */
  "pr.merge": unary(Type.Object({ projectId: Type.String(), number: Type.Number(), method: MergeStrategy, deleteBranch: Type.Optional(Type.Boolean()) }), Type.Object({ merged: Type.Boolean(), error: Type.Optional(Type.String()) })),
  /** attach an existing PR (number or URL) to a thread so watch / settle / tags apply; the server resolves it on the forge */
  "pr.link": unary(Type.Object({ threadId: Type.String(), pr: Type.String({ minLength: 1 }) }), Type.Object({ pr: PullRequest })),
  // ---- Issues intake ----
  "issues.list": unary(
    Type.Object({
      projectId: Type.Optional(Type.String()),
      state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("all")])),
      refresh: Type.Optional(Type.Boolean()),
    }),
    Type.Object({ items: Type.Array(IssueListItem), fetchedAt: Type.Number(), viewer: Type.Optional(Type.String()) }),
  ),
  "issues.detail": unary(Type.Object({ projectId: Type.String(), number: Type.Number() }), IssueDetail),
  // ---- Web Push notifications ----
  "push.vapidKey": unary(Type.Object({}), Type.Object({ publicKey: Type.String(), enabled: Type.Boolean(), subscriptions: Type.Number() })),
  "push.subscribe": unary(
    Type.Object({ subscription: WebPushSubscription, label: Type.Optional(Type.String({ maxLength: 80 })) }),
    Type.Object({ ok: Type.Boolean(), count: Type.Number() }),
  ),
  "push.unsubscribe": unary(
    Type.Object({ endpoint: Type.String({ minLength: 1, maxLength: 2048 }) }),
    Type.Object({ ok: Type.Boolean(), count: Type.Number() }),
  ),
  "push.test": unary(
    Type.Object({ endpoint: Type.Optional(Type.String()) }),
    Type.Object({ sent: Type.Number(), failed: Type.Number() }),
  ),
  // ---- R11: surface parity ----
  /** write user files into `<thread cwd>/.tide/attachments/<id>/` (excluded from git) and return refs for `turn.request.attachments`; ≤ 10 files, ≤ 20 MB total */
  "attachments.upload": unary(
    Type.Object({ threadId: Type.String(), files: Type.Array(Type.Object({ name: Type.String({ minLength: 1, maxLength: 255 }), mediaType: Type.String(), data: Type.String() }), { minItems: 1, maxItems: 10 }) }),
    Type.Object({ attachments: Type.Array(AttachmentRef) }),
  ),
  /** stash one pasted image in the server's blob store and return its `ImageBlob` ref for `turn.request`/`turn.steer` (keeps multi-image sends under the 16 MB WS frame cap) */
  "images.upload": unary(
    Type.Object({ threadId: Type.String(), image: ImageInput }),
    Type.Object({ image: ImageBlob }),
  ),
  /** listening TCP ports owned by processes under this thread's terminals and harness, for the Preview tab */
  /** R12: open a URL with the machine's own handler (`open` / `xdg-open` / `start`): editor deep links (`vscode://…`) that a WebView refuses to navigate to. Only `vscode:`, `cursor:`, `http:` and `https:` schemes. */
  "workspace.openExternal": unary(Type.Object({ url: Type.String({ maxLength: 4096 }) }), Type.Object({ ok: Type.Boolean(), error: Type.Optional(Type.String()) })),
  "ports.list": unary(Type.Object({ threadId: Type.String() }), Type.Object({ ports: Type.Array(Type.Object({ port: Type.Number(), pid: Type.Number(), command: Type.String(), url: Type.String() })) })),
  /** all listening ports associated with a project: run stack services, thread worktrees, and root/linked checkouts */
  "ports.project": unary(
    Type.Object({ projectId: Type.String(), fresh: Type.Optional(Type.Boolean()) }),
    Type.Object({ ports: Type.Array(ProjectPort) }),
  ),
  /** live stream of a project's listening ports (polls only while subscribed, emits on change) */
  "ports.subscribe": stream(
    Type.Object({ projectId: Type.String() }),
    Type.Object({ ports: Type.Array(ProjectPort) }),
  ),
  /** stop a listening process verified to belong to the project's root, linked repos, worktrees, or run stack */
  "ports.kill": unary(
    Type.Object({ projectId: Type.String(), pid: Type.Number() }),
    Type.Object({ ok: Type.Boolean() }),
  ),
  /** stop the project's run stack and every other listener of the project that is not `protected` */
  "ports.stopAll": unary(
    Type.Object({ projectId: Type.String() }),
    Type.Object({ stopped: Type.Number() }),
  ),
  /** issue a scoped capability ticket for `/api/preview/<ticket>/<port>/...` (loopback-only proxy + inspect mode) */
  "preview.ticket": unary(
    Type.Object({ port: Type.Number({ minimum: 1, maximum: 65535 }) }),
    Type.Object({ ticket: Type.String(), expiresAt: Type.Number(), pathPrefix: Type.String() }),
  ),
  /** look for a favicon in the usual places of the project root; `icon` is a data: URL ≤ 32 KB or absent */
  "project.detectIcon": unary(Type.Object({ projectId: Type.String() }), Type.Object({ icon: Type.Optional(ProjectIcon), source: Type.Optional(Type.String()) })),
  // ---- R10: usage ----
  /** tokens and cost by harness / model / day, Tide's own turns plus what the harnesses' local logs show (labelled) */
  /** R20: dry run unless `apply`; heuristic rows are corrected only with `includeHeuristic` */
  "usage.repair": unary(Type.Object({ apply: Type.Optional(Type.Boolean()), includeHeuristic: Type.Optional(Type.Boolean()) }), UsageRepairResult),
  "usage.summary": unary(Type.Object({ since: Type.Optional(Type.Number()), until: Type.Optional(Type.Number()), includeExternal: Type.Optional(Type.Boolean()) }), UsageSummary),
  /** R8: the public ACP agent registry (cached; bundled snapshot when offline) */
  "providers.acpRegistry": unary(Type.Object({ refresh: Type.Optional(Type.Boolean()) }), Type.Object({ agents: Type.Array(AcpRegistryAgent), fetchedAt: Type.Optional(Type.Number()) })),
  /** R7: a fresh title from the thread's first prompt + latest reply, generated one-shot on `settings.textModel`; applied via thread.update */
  /** R12: rail search over thread titles and message text (server-side, case-insensitive, newest first). */
  "threads.search": unary(
    Type.Object({ q: Type.String({ minLength: 1, maxLength: 200 }), projectId: Type.Optional(Type.String()), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })) }),
    Type.Object({ hits: Type.Array(SearchHit) }),
  ),
  "thread.regenerateTitle": unary(Type.Object({ threadId: Type.String() }), Type.Object({ title: Type.String(), provider: ProviderKind, model: Type.Optional(Type.String()) })),
  /** escape hatch: shell command that reopens the thread's harness session in a terminal */
  "thread.terminalCommand": unary(Type.Object({ threadId: Type.String() }), Type.Object({ cwd: Type.String(), command: Type.Optional(Type.String()) })),
  /** full model snapshot then live events; `fromSeq` skips the snapshot when the client already has one */
  "model.subscribe": stream(
    Type.Object({
      fromSeq: Type.Optional(Type.Number()),
      /**
       * R24: `resident` sends a snapshot holding only the resident activities (see
       * `isResidentActivity`); the client fetches the rest per thread with `thread.activities`.
       * Live events are the same in both scopes. Default `full`.
       */
      scope: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("resident")])),
      /**
       * Preview-compact settled reasoning, delivered handoff bodies, and non-proposed plan markdown
       * in the initial snapshot; clients hydrate on expand with `thread.itemBody`.
       */
      compactBodies: Type.Optional(Type.Boolean()),
    }),
    ModelChunk,
  ),
  /**
   * R24: the activities of one thread for the given turns, in timeline order, as of `seq`.
   * Clients on a `resident` subscription merge them with `mergeActivities`.
   */
  "thread.activities": unary(
    Type.Object({ threadId: Type.String(), turnIds: Type.Array(Type.String(), { maxItems: 500 }) }),
    Type.Object({ seq: Type.Number(), activities: Type.Array(Activity) }),
  ),
  /** Hydrates the full body of a settled reasoning, delivered handoff, or settled plan compacted in a cold snapshot. */
  "thread.itemBody": unary(
    Type.Object({
      kind: Type.Union([Type.Literal("reasoning"), Type.Literal("handoff"), Type.Literal("plan")]),
      id: Type.String(),
    }),
    Type.Object({ text: Type.String() }),
  ),
  "model.get": unary(Type.Object({}), ReadModel),
  "unsubscribe": unary(Type.Object({ id: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  /**
   * The caller stopped listening for the unary request `id` on this connection. Its handler's abort
   * signal fires; `ok` is false when no such request is in flight. A handler that ignores the signal
   * runs to the end as before.
   */
  "cancel": unary(Type.Object({ id: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  /** git state of the thread's cwd (worktree or project root) */
  "vcs.status": unary(Type.Object({ threadId: Type.String() }), VcsStatus),
  /** R17: the project's base branch against `origin` (fetch throttled server-side; `fetchedAt` says how fresh) */
  "vcs.baseStatus": unary(Type.Object({ projectId: Type.String(), refresh: Type.Optional(Type.Boolean()) }), Type.Object({ branch: Type.String(), ahead: Type.Optional(Type.Number()), behind: Type.Optional(Type.Number()), dirty: Type.Boolean(), hasRemote: Type.Boolean(), fetchedAt: Type.Optional(Type.Number()) })),
  /** R17: fast-forward the project's base checkout to `origin/<base>`; `conflict` when dirty or diverged */
  "vcs.pullBase": unary(Type.Object({ projectId: Type.String() }), Type.Object({ ok: Type.Boolean(), sha: Type.Optional(Type.String()), error: Type.Optional(Type.String()) })),
  /** diff produced by one turn (before → after checkpoint); `after` falls back to the working tree while running */
  "vcs.turnDiff": unary(Type.Object({ threadId: Type.String(), turnId: Type.String() }), DiffResult),
  /** everything this thread changed: first checkpoint (or base branch) → working tree */
  "vcs.threadDiff": unary(Type.Object({ threadId: Type.String() }), DiffResult),
  /** R16: newest commits on the thread's branch (or the project's current branch when the thread has no worktree) */
  "vcs.commits": unary(
    Type.Object({ threadId: Type.Optional(Type.String()), projectId: Type.Optional(Type.String()), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })) }),
    Type.Object({ branch: Type.Optional(Type.String()), commits: Type.Array(CommitSummary) }),
  ),
  /** R16: one commit's diff against its first parent (the empty tree for a root commit); same shape as a turn diff */
  "vcs.commitDiff": unary(Type.Object({ threadId: Type.Optional(Type.String()), projectId: Type.Optional(Type.String()), sha: Type.String({ minLength: 4 }) }), DiffResult),
  /** W1: discard working-tree changes in one linked repo (never touches anything outside it) */
  "vcs.linkedRevert": unary(
    Type.Object({ threadId: Type.String(), linkId: Type.String(), files: Type.Optional(Type.Array(Type.String())) }),
    Type.Object({ reverted: Type.Array(Type.String()) }),
  ),
  // fs
  "fs.list": unary(Type.Object({ threadId: Type.String(), path: Type.Optional(Type.String()) }), Type.Object({ entries: Type.Array(FsEntry) })),
  "fs.read": unary(
    Type.Object({ threadId: Type.String(), path: Type.String() }),
    Type.Object({ content: Type.Optional(Type.String()), binary: Type.Boolean(), size: Type.Number(), mtime: Type.Number() }),
  ),
  /** R16: the user's answer to a secret card; the value stays in server memory until the waiting tool call takes it */
  "secret.provide": unary(Type.Object({ threadId: Type.String(), requestId: Type.String(), value: Type.String({ minLength: 1, maxLength: 65536 }) }), Type.Object({ ok: Type.Boolean() })),
  /** R16: raw bytes for an image preview (base64, capped server-side at 8 MB → invalid-params) */
  "fs.readBinary": unary(
    Type.Object({ threadId: Type.String(), path: Type.String(), maxBytes: Type.Optional(Type.Number({ minimum: 1 })) }),
    Type.Object({ data: Type.String(), mediaType: Type.String(), size: Type.Number(), mtime: Type.Number() }),
  ),
  /** optimistic concurrency: when `ifMtime` is given and the file changed since, returns conflict */
  "fs.write": unary(
    Type.Object({ threadId: Type.String(), path: Type.String(), content: Type.String(), ifMtime: Type.Optional(Type.Number()) }),
    Type.Object({ mtime: Type.Number() }),
  ),
  "fs.create": unary(Type.Object({ threadId: Type.String(), path: Type.String(), kind: Type.Union([Type.Literal("file"), Type.Literal("dir")]) }), Type.Object({ ok: Type.Boolean() })),
  "fs.rename": unary(Type.Object({ threadId: Type.String(), from: Type.String(), to: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  "fs.delete": unary(Type.Object({ threadId: Type.String(), path: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  /** recursive change stream for the thread's cwd (debounced, gitignore-aware) */
  "fs.watch": stream(Type.Object({ threadId: Type.String() }), FsChange),
  /** text search (ripgrep when available) */
  "fs.search": unary(
    Type.Object({ threadId: Type.String(), query: Type.String({ minLength: 1 }), regex: Type.Optional(Type.Boolean()), caseSensitive: Type.Optional(Type.Boolean()), glob: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) }),
    Type.Object({ matches: Type.Array(SearchMatch), truncated: Type.Boolean() }),
  ),
  /** directory browser for the project picker: absolute paths on the server host, starting at home */
  "fs.browse": unary(
    Type.Object({ path: Type.Optional(Type.String()), showHidden: Type.Optional(Type.Boolean()) }),
    Type.Object({
      path: Type.String(),
      parent: Type.Optional(Type.String()),
      home: Type.String(),
      isGitRepo: Type.Boolean(),
      dirs: Type.Array(Type.Object({ name: Type.String(), path: Type.String(), isGitRepo: Type.Boolean() })),
      /** recently used project roots (from existing projects), newest first */
      recent: Type.Array(Type.String()),
      /** every filesystem root of a host that has several (Windows drives: `C:\\`, `D:\\`); absent elsewhere */
      roots: Type.Optional(Type.Array(Type.String())),
    }),
  ),
  // pty
  /**
   * R13: a pty belongs to an owner — a thread (cwd = its worktree) or a run stack (`ownerId: "run:<projectId>"`,
   * `cwd` required and validated inside the project root or a linked repo). `env` is merged over the
   * server's; `command` is typed into the shell once it is up.
   */
  "pty.create": unary(
    Type.Object({
      threadId: Type.Optional(Type.String()),
      ownerId: Type.Optional(Type.String()),
      cwd: Type.Optional(Type.String()),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      command: Type.Optional(Type.String({ maxLength: 4096 })),
      cols: Type.Number(),
      rows: Type.Number(),
      shell: Type.Optional(Type.String()),
    }),
    Type.Object({ ptyId: Type.String() }),
  ),
  /** attaches to a pty: replays the scrollback buffer (or only chunks after `afterSeq`), then streams output until exit */
  "pty.attach": stream(Type.Object({ ptyId: Type.String(), afterSeq: Type.Optional(Type.Number()) }), PtyChunk),
  "pty.write": unary(Type.Object({ ptyId: Type.String(), data: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  "pty.resize": unary(Type.Object({ ptyId: Type.String(), cols: Type.Number(), rows: Type.Number() }), Type.Object({ ok: Type.Boolean() })),
  "pty.kill": unary(Type.Object({ ptyId: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  "pty.list": unary(Type.Object({ threadId: Type.Optional(Type.String()), ownerId: Type.Optional(Type.String()) }), Type.Object({ ptys: Type.Array(Type.Object({ ptyId: Type.String(), title: Type.Optional(Type.String()), alive: Type.Boolean(), label: Type.Optional(Type.String()) })) })),
  // ---- R13: run stack ----
  /** the project's repos (root + links) with their profiles as loaded right now */
  /** MCP servers each harness configures for itself (user files, and the project's when `projectId` is given); read-only, no secret values */
  "mcp.harness.list": unary(Type.Object({ projectId: Type.Optional(Type.String()) }), HarnessMcpListResult),
  "run.profiles.get": unary(Type.Object({ projectId: Type.String() }), Type.Object({ repos: Type.Array(RunRepo) })),
  /** rescan one repo (manifests, then the text model when `useModel`), write `<repo>/.tide/run.json` */
  "run.profiles.scan": unary(Type.Object({ projectId: Type.String(), repoId: Type.String(), useModel: Type.Optional(Type.Boolean()) }), RunRepo),
  /** user-edited profile; saved with source "user" */
  "run.profiles.set": unary(Type.Object({ projectId: Type.String(), repoId: Type.String(), profile: RunProfile }), RunRepo),
  /** write (or replace) the ```tide-run``` block + prose table in QUICKSTART.md */
  "run.quickstart.write": unary(Type.Object({ projectId: Type.String(), repoId: Type.String() }), Type.Object({ path: Type.String() })),
  /** dry run: ports assigned, env rendered, conflicts; honours `Project.runStack` unless `selected` is given */
  /** `threadId`: run the project's own repo from that thread's worktree (linked repos keep their paths) */
  "run.plan": unary(Type.Object({ projectId: Type.String(), threadId: Type.Optional(Type.String()), selected: Type.Optional(Type.Array(Type.String())), pins: Type.Optional(Type.Record(Type.String(), Type.Number())), checkouts: Type.Optional(Type.Record(Type.String(), RunCheckout)) }), RunPlan),
  /** plans again and starts every non-blocked row; `conflict` when the plan is blocked and `force` is not set */
  "run.start": unary(Type.Object({ projectId: Type.String(), threadId: Type.Optional(Type.String()), selected: Type.Optional(Type.Array(Type.String())), pins: Type.Optional(Type.Record(Type.String(), Type.Number())), checkouts: Type.Optional(Type.Record(Type.String(), RunCheckout)), force: Type.Optional(Type.Boolean()) }), RunSession),
  "run.stop": unary(Type.Object({ projectId: Type.String(), key: Type.Optional(Type.String()) }), Type.Object({ ok: Type.Boolean() })),
  /** a stack repo's checkouts (main, thread worktrees, other git worktrees, run-only ones) and its local branches */
  "run.checkouts.list": unary(Type.Object({ projectId: Type.String(), repoId: Type.String() }), Type.Object({ checkouts: Type.Array(RunCheckoutInfo), branches: Type.Array(Type.String()) })),
  /** removes a run-only worktree Tide made for a branch (`kind: "run"`); any other path is `invalid-params` */
  "run.checkouts.remove": unary(Type.Object({ projectId: Type.String(), repoId: Type.String(), path: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  "run.restart": unary(Type.Object({ projectId: Type.String(), key: Type.String() }), RunSession),
  /** stops whatever listens on `port` (looked up by the server, never a client pid) so a blocked or moved service can have it */
  "run.freePort": unary(Type.Object({ projectId: Type.String(), port: Type.Number() }), Type.Object({ stopped: Type.Boolean() })),
  /** snapshot first, then one chunk per service change */
  "run.subscribe": stream(Type.Object({ projectId: Type.String() }), RunSessionChunk),
  // agent-facing (Tide MCP server; socket authenticated with a per-thread agent ticket → ctx.agentThreadId)
  /** experts board / delegation commands; the server stamps author/from/fromThreadId from the authenticated thread */
  /**
   * R22: `imagePaths` (only with `thread.delegate`) are image files in the caller's checkout; the server
   * reads them and puts the bytes on the command's `images`.
   */
  "agent.dispatch": unary(Type.Object({ command: AgentCommand, imagePaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 8 })) }), AgentDispatchResult),
  /** R23: every harness on this machine with its model list, read from the harness (60 s cache); `refresh` reads again */
  "agent.harnesses": unary(Type.Object({ refresh: Type.Optional(Type.Boolean()) }), Type.Object({ harnesses: Type.Array(AgentHarness) })),
  /** what the calling thread needs to know: its experts session (if any), unread messages, findings */
  "agent.context": unary(
    Type.Object({ sinceMessageId: Type.Optional(Type.String()) }),
    Type.Object({
      threadId: Type.String(),
      role: Type.Optional(Type.String()),
      expertKey: Type.Optional(Type.String()),
      session: Type.Optional(Type.Object({ id: Type.String(), topic: Type.String(), phase: Type.String(), experts: Type.Array(Type.Object({ key: Type.String(), name: Type.String(), role: Type.String(), provider: Type.String(), status: Type.String() })) })),
      findings: Type.Array(Type.Object({ id: Type.String(), author: Type.String(), text: Type.String(), createdAt: Type.Number() })),
      messages: Type.Array(Type.Object({ id: Type.String(), from: Type.String(), to: Type.String(), text: Type.String(), createdAt: Type.Number() })),
    }),
  ),
  /** status + last assistant text of a thread this agent delegated */
  "agent.threadStatus": unary(
    Type.Object({ threadId: Type.String() }),
    Type.Object({ status: Type.String(), attention: Type.Optional(Type.String()), lastAssistantText: Type.Optional(Type.String()), settled: Type.Boolean(), error: Type.Optional(Type.String()) }),
  ),
  // ---- R4: agents acting on other threads (same privilege ceiling as delegation: never broader than the caller) ----
  /** threads of the caller's project (or `projectId`), newest first; delegates included on request */
  "agent.thread.list": unary(
    Type.Object({ projectId: Type.Optional(Type.String()), includeDelegates: Type.Optional(Type.Boolean()), title: Type.Optional(Type.String()), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })) }),
    Type.Object({ threads: Type.Array(AgentThreadSummary) }),
  ),
  /** durable timeline of any thread, bounded; `afterPosition` continues an earlier read */
  "agent.thread.read": unary(
    Type.Object({ threadId: Type.String(), view: Type.Optional(Type.Union([Type.Literal("messages"), Type.Literal("activity")])), afterPosition: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })), maxCharsPerItem: Type.Optional(Type.Number({ minimum: 200, maximum: 20000 })) }),
    Type.Object({ thread: AgentThreadSummary, items: Type.Array(AgentTimelineItem), nextPosition: Type.Number(), truncated: Type.Boolean() }),
  ),
  /** `auto` steers a running turn when the harness can, else queues; `queue` always waits; `steer` fails when nothing runs */
  "agent.thread.send": unary(
    Type.Object({ threadId: Type.String(), text: Type.String({ minLength: 1 }), mode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("queue"), Type.Literal("steer")])), commandId: Type.Optional(Type.String({ minLength: 1 })), /** R17: start the target on a brand-new native session (not with mode steer) */ freshSession: Type.Optional(Type.Boolean()), /** R22: image files in the caller's checkout, sent to the target as images */ imagePaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 8 })) }),
    Type.Object({ turnId: Type.Optional(Type.String()), messageId: Type.Optional(Type.String()), delivered: Type.Union([Type.Literal("started"), Type.Literal("queued"), Type.Literal("steered")]) }),
  ),
  /** resolves when the thread's live turn settles (or at once when idle); a timeout never cancels anything */
  "agent.thread.wait": unary(
    Type.Object({ threadId: Type.String(), turnId: Type.Optional(Type.String()), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 600000 })) }),
    Type.Object({ status: Type.String(), settled: Type.Boolean(), timedOut: Type.Boolean(), attention: Type.Optional(Type.String()), lastAssistantText: Type.Optional(Type.String()), error: Type.Optional(Type.String()), judge: Type.Optional(Type.Object({ label: Type.String(), confidence: Type.Number(), source: Type.String() })) }),
  ),
  "agent.thread.interrupt": unary(Type.Object({ threadId: Type.String() }), Type.Object({ ok: Type.Boolean() })),
  /** archive a finished child/delegate thread and clean up its worktree unless keepWorktree is true */
  "agent.thread.archive": unary(
    Type.Object({ threadId: Type.String(), keepWorktree: Type.Optional(Type.Boolean()) }),
    Type.Object({ ok: Type.Boolean(), archived: Type.Boolean(), worktreeRemoved: Type.Boolean() }),
  ),
  /** pending questions (never approvals: agents cannot approve tool calls) on a thread */
  "agent.pending.list": unary(
    Type.Object({ threadId: Type.String() }),
    Type.Object({ questions: Type.Array(Type.Object({ requestId: Type.String(), activityId: Type.String(), questions: Type.Array(Type.Object({ id: Type.String(), text: Type.String(), options: Type.Optional(Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }))), multi: Type.Optional(Type.Boolean()) })), askedAt: Type.Number() })) }),
  ),
  "agent.pending.respond": unary(
    Type.Object({ threadId: Type.String(), requestId: Type.String(), answers: Type.Record(Type.String(), Type.Unknown()) }),
    Type.Object({ ok: Type.Boolean() }),
  ),
  /** R5: what a thread changed (first checkpoint → working tree), bounded, for reviewer delegates */
  "agent.thread.diff": unary(
    Type.Object({ threadId: Type.String(), maxCharsPerFile: Type.Optional(Type.Number({ minimum: 500, maximum: 50000 })) }),
    Type.Object({ base: Type.String(), head: Type.String(), files: Type.Array(Type.Object({ path: Type.String(), status: Type.String(), additions: Type.Number(), deletions: Type.Number(), patch: Type.Optional(Type.String()), truncated: Type.Boolean() })) }),
  ),
  /** the caller's project's automations (archived ones excluded) */
  "agent.task.list": unary(Type.Object({}), Type.Object({ tasks: Type.Array(ScheduledTask) })),
  /**
   * R16: tide_request_secret — raises a masked card on the caller's turn and waits for the user.
   * `value` is returned once and never stored in an event; `kind: "file"` instead writes it to
   * `<TIDE_HOME>/secrets/<threadId>/<name>` (0600) and returns `path`. Decline, timeout and a
   * settled turn resolve `declined`.
   */
  "agent.secret.request": unary(
    Type.Object({
      name: Type.String({ pattern: "^[A-Z0-9_]{1,64}$" }),
      purpose: Type.String({ minLength: 1, maxLength: 500 }),
      kind: Type.Optional(Type.Union([Type.Literal("value"), Type.Literal("file")])),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 3_600_000 })),
    }),
    Type.Object({ decided: Type.Union([Type.Literal("provided"), Type.Literal("declined")]), value: Type.Optional(Type.String()), path: Type.Optional(Type.String()) }),
  ),
  /** full contents of a file at a ref (or the working tree when ref is "WORKTREE"), for side-by-side views */
  "vcs.fileAt": unary(
    Type.Object({ threadId: Type.String(), ref: Type.String(), path: Type.String() }),
    Type.Object({ content: Type.Optional(Type.String()), binary: Type.Boolean(), missing: Type.Boolean() }),
  ),
} as const;

export type RpcMethods = typeof rpcMethods;
export type RpcMethodName = keyof RpcMethods;
export type RpcInput<M extends RpcMethodName> = Static<RpcMethods[M]["input"]>;
export type RpcOutput<M extends RpcMethodName> = RpcMethods[M] extends UnaryMethod<TSchema, infer O> ? Static<O> : never;
export type RpcChunk<M extends RpcMethodName> = RpcMethods[M] extends StreamMethod<TSchema, infer C> ? Static<C> : never;
export type UnaryMethodName = { [K in RpcMethodName]: RpcMethods[K]["kind"] extends "unary" ? K : never }[RpcMethodName];
export type StreamMethodName = { [K in RpcMethodName]: RpcMethods[K]["kind"] extends "stream" ? K : never }[RpcMethodName];
