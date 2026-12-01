# Architecture overview

Present tense; kept in sync with the code.

## Shape

```
clients ── typed WS RPC ──▶ tide-server ── drivers ──▶ claude · codex · opencode · pi · agy (the user's own CLIs)
 web (browser / Tauri WebView)      │
 tide-mcp (agents' tools)           ├─ event store (SQLite)  decider → events → projector → read model
                                    ├─ vcs: worktrees, checkpoints, diff, restore, publish, merge-back
                                    ├─ workspace: files, watcher, search, pty
                                    └─ experts: board, message delivery as turns, synthesis
```

The server (`apps/server`) is the only execution boundary. Every client — the browser app,
the Tauri shell's WebView, and the MCP server the agents talk to — speaks the RPC contract in
`packages/contracts/src/rpc.ts` over one WebSocket. Nothing in `apps/web` imports Tauri.

## Orchestration (event-sourced)

`ClientCommand` (from a UI) or `AgentCommand` (from an agent via tide-mcp) or `InternalCommand`
(from a server reactor) → `decide(model, command)` (pure, `orchestration/decider/*`) →
`DomainEvent[]` appended in one SQLite transaction (`EventStore`) → `applyEvent` (pure,
shared with clients in `packages/contracts/src/projection.ts`) → read model → published to
`model.subscribe` streams. One `Engine` processes commands strictly serially, so the log
order is total and `seq` is the only cursor clients need (reconnect = `fromSeq`).

Reactors subscribe to events and issue further commands; they hold no business rules:
- `ProviderReactor` — `turn.requested` → open/resume a driver session (in the thread's worktree
  cwd) → translate `NormalizedEvent`s into internal commands (`assistant.append`,
  `assistant.reasoning.append`, `activity.upsert`, `plan.propose`, `usage.report`, `turn.settle`).
  Approvals and interrupts are forwarded out-of-band so they never queue behind the running turn.
  A `turn.request` sent while the thread is running is **queued** (`Turn.status: queued`) and
  promoted when the live turn settles; `turn.dequeue` drops it. Before each turn the
  `SessionDirectory` compares the thread's model/mode/interaction with what the session was
  opened with and either calls the driver's `reconfigure()` or reopens the session with `resume`.
  `resume` is only passed when the thread's last started turn ran on the same provider, or when the
  id is the current harness's own entry in `providerSessions` (switching back resumes it). Every
  `NormalizedEvent` touches the session; the idle reaper (30 min) never closes a session whose
  thread has a turn in flight. Activity identity (`req:`/`tool:` keys) is scoped to the turn.
  On startup, after every reactor has subscribed, a recovery pass settles each turn a previous
  process left `requested`/`running`; a turn queued behind it is promoted by that settle and run.
  `close()` interrupts and settles in-flight turns before the store closes.
  **Steer**: `turn.steered` is forwarded out-of-band to `session.steer()` when the driver reports
  `caps.steer` and that turn is inside `send` on this reactor; otherwise (or when the harness
  refuses) the reactor answers `steer.fallback` and runs the resulting `turn.steer-fell-back`
  turn exactly like a requested one. **Handoff delivery**: a turn carrying `handoffId` is delivered
  natively only on a fork's first turn when the harness can fork and the source's own session on
  that harness ran every surviving source turn (`openSession({ forkFrom })`, then
  `rollback(n)` for the source turns after the fork point); everything else — provider switches,
  full or delta — goes inline as `handoff.text + "---" + "User message:"` ahead of the prompt.
  Either way `handoff.delivered` records how. **Limits**: a `usage` report with
  `rateLimit.status: limited`, or an error matching the usage-limit wording, dispatches
  `thread.limited` (with the report's window) after the settle, and that settle carries
  `holdQueue`, so queued turns do not run into the same limit. A `turn.released` event starts a
  held turn the way a promoted queued turn starts.
- `Scheduler` (`scheduling/`) — every 5 s dispatches `task.fire` for enabled `ScheduledTask`s whose
  `nextRunAt` is due (commandId `scheduled:<task>:<nextRunAt>` so ticks and restarts never double-fire;
  `nextFireAt` is computed from now, so missed fixed slots are skipped and an overdue interval fires once;
  a rejected fire is not retried until `nextRunAt` changes). The decider turns a fire into a turn in the
  task's thread (queued if running) or a new thread. With `continueAfterRestart`, recovery also sends
  "Continue where you left off." to threads whose turn died with the process (max 3 in a row).
- `VcsReactor` — worktree per thread, `before`/`after` checkpoints as `refs/tide/checkpoints/…`
  (the before-snapshot gates the turn; a queued turn is snapshotted when promoted),
  publish (commit/push/`gh pr`, optional `gh pr merge --auto`), merge-back (`vcs/merge.ts`: in a
  scratch worktree `<TIDE_HOME>/worktrees/.merge-<thread>`, then the base ref moves; a clean
  checkout of the base is fast-forwarded, a dirty one is left alone; with an open PR,
  `gh pr merge`), teardown on detach/archive (terminals and watchers first; failures are posted
  as error activities), checkpoint-ref GC on archive. `exclusive(threadId, task)` lets other
  services run git work on a thread's queue.
  **Worktree creation** (`thread.created` with `useWorktree`): the branch starts at `baseRef`
  when given (`thread.fork` names the fork turn's after-checkpoint; a fork on the same harness
  kind keeps the source's `providerId`, model and effort, like a side chat), else at the root's current
  branch. A fork whose source was merged back with its branch deleted finds that checkpoint ref
  gone (merge-back GCs it); it then starts at the head of the base branch the source landed on
  (`mergedSourceBase` → `WorktreeManager.create(…, { fallbackRef })`) and its first turn gets the
  info row "Started from <base>: the original checkpoint was removed after the merge.". A project
  folder that is not a git repository has no worktrees at all: the thread runs in the folder and
  its first turn gets one row saying so (delegates, teams and scheduled tasks default to a
  worktree there too). Any other failure is remembered per thread (in memory; boot recovery retries the creation): every turn
  of that thread gets an error row "Worktree could not be created (…)" and settles as `error`
  before a session opens (the provider reactor re-checks the turn after the before-gate), so a
  thread that asked for a worktree never runs in the project's main checkout. The read model
  does not record the failure, so the client cannot disable Send ahead of time.
  **Boot recovery** (`vcs/recovery.ts`, `VcsReactor.recover()`): a local merge-back journals the
  base head it starts from (meta `vcs.inflight`, kind `merge`) and, the moment the merge returns,
  the commit the base moved to. A merge left `merging` settles as merged when that commit is on the
  base, or, for a squash, when the first first-parent commit after the recorded base has it as its
  only parent and the tree `git merge-tree --write-tree <recorded base> <thread tip>` gives
  (`vcs/squashLanded.ts`); otherwise it is reported interrupted. Then one `git for-each-ref` per
  repository finds checkpoint refs of threads the log created but the model no longer has (deleted
  while the server died) and drops them with batched `update-ref --stdin` (`vcs/refSweep.ts`); ids
  the log never saw (another TIDE_HOME on the same repo) and archived threads keep theirs.
  **Origin handoff** (`vcs/remoteSync.ts`, settings `git.*` read per event, only when the root has
  an `origin`): `pushThreadBranches` `on-checkpoint` pushes the committed `tide/*` branch after each
  after-checkpoint, `on-merge-request` commits pending work and pushes once before the merge; each
  push reports `branch.pushed`, a failure posts one info activity per failure streak. With
  `syncBaseWithRemote` a local merge-back first fetches `origin/<base>` (15 s timeout) and
  fast-forwards the base (clean checkout → `merge --ff-only`, no checkout → CAS `update-ref`); a
  dirty checkout behind origin or a diverged base answer `merge.report error` and nothing merges,
  while an unreachable origin only posts a "Base not synced" info activity and the merge uses the
  local base. With `pushBaseAfterMerge` (off by default, independent of the sync) the base is
  pushed after the merge (`git push origin <base>`); a rejected push leaves the merge `merged` and
  posts an error activity. Nothing is ever force-pushed. Pushes and explicit pulls run with a 600 s
  timeout. A remote
  thread merges on its owner machine; `vcs.baseStatus` / `vcs.pullBase` (ff-only) let another
  machine see and pull the result. **Generated text** (`vcs/messages.ts`, `git.generateMessages`):
  the squash subject, a publish commit without a title and a new PR's title/body come from
  `textModel` via `rpc/oneShot.ts` (`git diff --stat` + 4 KB of patch, 5 s); any failure keeps
  the thread-title fallback. Per-turn checkpoints never ask.
- `RollbackService` (`orchestration/rollback.ts`) — on `rollback.requested`: checks a file restore
  is safe first (refused in the main checkout or a worktree another live thread shares, by
  realpath), then (a) `session.rollback(n)` with n = rolled-back turns the current harness ran,
  when `caps.rollback` and a live/resumable session exists (a harness without it keeps its memory
  and an info activity says so), (b) with `restoreFiles` the worktree goes back to the first
  rolled-back turn's before-checkpoint (`vcs/restore.ts`; `thread.rollback` is the only rewind), drops the
  rolled-back turns' checkpoint refs, then (c) `rollback.report`. The session stays open: the
  native id may change after a rollback (Pi, Claude) and the next `turn.start` records it.
  Recovery reports a rollback left `rolling` by a dead process as failed.
- `LimitsWorker` (`orchestration/limits.ts`) — every 60 s, from `limitPhase` (contracts
  `quota.ts`): a limited thread whose policy is `reset` and whose window reopened (its `resetsAt`
  passed, or the account's gauge answered open since) gets `thread.resume { continue: true }`. No
  reset time and nothing heard: a probe after 60 minutes, then with doubling waits. Settled,
  archived and running threads are skipped, one resume per instance per tick, a refusal backs off
  instead of ending the retries. A `manual` thread is never resumed: the web shows "Limit reset,
  continue?" and lists it in the Inbox. Settling or archiving a limited thread clears the limit.
- `QuotaWorker` (`quota/worker.ts`) — meters usage quotas and records `quota.meter` on a change;
  the hold is enforced in `decide()` (`decider/quotaGate.ts`). See `usage.md`, "Quotas".
- `SettlementReactor` (`orchestration/settlement.ts`) — on the event that sets `mergedAt` (`pr.updated`
  merged, once per thread even when later syncs repeat the forge's `mergedAt` / `merge.completed`) and every 10 min for threads idle past `inbox.autoSettleAfterDays`, sends
  `thread.settle { reason }`; the decider refuses it for running, waiting, pinned or opted-out threads.
- `PrWatcher` (`vcs/prWatch.ts`) — refreshes a thread's PR through its forge (`vcs/forge/`, GitHub
  via `gh pr view` + `gh api …/pulls/N/comments`) when watching starts, after publish/merge and every
  2 min while `thread.prWatch` is set; reports `pr.update` with checks, check runs, review decision,
  mergeable and the forge's `mergedAt` (a merge seen here settles the thread). At most one
  `turn.request` (notification `pr`) per poll, built by `vcs/prWake.ts`: a check run newly failed
  (named, with the last 40 lines of `gh run view --job N --log-failed`, else its URL), the review
  decision turned `changes_requested` (latest review body), new comments by someone other than the
  viewer (author, `path:line`, body), or a new conflict. CI recovering only posts an info activity.
  Watching stops on merge/close or after 8 consecutive forge failures. Details: `forge.md`.
- PR tab RPCs (`rpc/pr.ts`) — `pr.list/detail/diff/comment/review/merge/link` over the
  `ForgeResolver` (`vcs/forge/resolver.ts`, forge per checkout from `origin`, cached 10 min).
  `server.info.tools.ghAuth` reports `gh auth status`. See `forge.md`.
- `RepoBackfill` — at startup, fills `Project.repo` (origin identity) for projects created before it existed.
  Fresh-session boundary: `turn.request.freshSession` → `turn.requested` + `session.boundary` (the
  provider's native session is released, the next turn opens a new one; refused `conflict` while a turn
  runs); a native session id learned after `turn.started` is recorded as `turn.session-identified`.
- `DelegationReactor` (`orchestration/delegation.ts`) — wakes the thread that ran `tide_delegate`.
  A delegate *finishes* when it is quiescent (`threadQuiet` in `orchestration/background.ts`): no
  turn queued, requested or running, and no sub-agent still `running` in the background
  (`hasBackgroundChildren`). A shell command the harness backgrounds is such a child too: Claude
  Code reports it as a task (`task_type: local_bash`), and the child row carries `work: "shell"`, so
  the UI counts it as a shell command, not a sub-agent. A turn that settles while Claude Code's
  `run_in_background` agents or commands work is not the end: the delegate finishes when the harness turn their report starts settles, or when
  the last of them is closed as lost (`error`, "No report: …"). Each quiet spell starts with one
  event (`quiescedBy`: a `turn.settled`, or a child leaving `running` with nothing in flight), so
  the wake-up goes once. Then, or when it goes `limited` (held until quiet), the parent gets a
  `turn.request` (notification `delegate`) quoting the outcome of the latest turn, how many
  background sub-agents of the round ended without a report, and up to 1500 chars of the final
  reply; finishes within 2 s become one message. A pending `user-input` on a delegate is
  relayed at once (notification `child-question`, with the threadId/requestId for
  `tide_pending_respond`) and dequeued again if it is answered before the relay ran. Queued behind
  a running parent, started on an idle one; never for an archived parent, and never for a child
  the parent is blocked on in `agent.thread.wait` (`DelegateWaits`, marked by that handler — the
  wait returns the result itself). Questions are relayed even then. Started after recovery, so
  restart-interrupted delegates do not wake their parents (a latest turn settled with the restart
  or shutdown error never wakes one). Restarts: on a graceful shutdown it keeps listening until the
  sessions closed, so sub-agents closed as lost there finish their delegate and the wake-up is
  flushed into the log as a requested parent turn that recovery runs after the restart; after a
  crash, `resumeAfterRestart` gets the threads that had background sub-agents before recovery
  closed them and wakes the parents of the delegates among them. Neither replays on a later boot.
- `ExpertsReactor` — delivers each board message as a `turn.request` on its recipients (queued
  behind a running turn, so the backlog lives in the log), tracks expert status (an expert turns
  idle once quiescent, background sub-agents included).
- `TriageReactor` (`decisions/`) — optional and off by default (`settings.decisions.enabled` plus a
  TypeSafe key). On `turn.settled`, a pending approval/question, `plan.proposed` and a 10-minute
  sweep of silent running threads, it batches one System One request per project (debounced 2 s)
  and dispatches `thread.triage` with calibrated needs-user / stuck / urgency. It only annotates
  threads so the Inbox can sort: it never blocks, routes or acts, and without a key it does nothing.

**Settings in the decider.** The engine reads `limitPolicy`, `worktreeByDefault` and
`providerDefaults` from `SettingsStore` into every `DecideContext` (`DecideDefaults`). A freshly
limited thread takes `limitPolicy` as its `resume` unless the thread already has its own policy;
`thread.delegate` defaults `useWorktree` to `worktreeByDefault` (true) and, like `plan.implement`
and the experts/lead threads, fills a missing model (and, except for experts, which stay `auto`,
the mode) from `providerDefaults[provider]` — a delegate's mode is still clamped to its parent's.
`followUpMode` is stored and served for the clients; the server does not act on it.
**Auto-title**: a `turn.request` on a thread still titled "New thread" (not queued, not a
notification) emits `thread.updated { patch: { title }, autoTitled: true }` before the turn,
from the prompt's first line (markdown markers stripped, ≤ 60 chars on a word boundary + "…").
**Teams** (`team.run`, `decider/team.ts`): creates the lead thread from stage 1 (provider/model/mode
from the stage, else `providerDefaults`; `useWorktree` from the command, else `worktreeByDefault`)
with `thread.team = { name, stages }`, and seeds it with `teamBrief` (`experts/prompts.ts`): the
exact `tide_delegate` call for every later stage (role = stage role, `useWorktree` for `own`,
`inheritWorktreeFrom` for `inherit`, `completion: "wait"`, `timeoutMs` 600000). The server never
runs stages itself; each stage is an ordinary delegate of the lead. An `inherit` stage must name an
earlier stage (default the previous one); stage 1 cannot inherit (`invalid-command`). Saved teams
live in `settings.teams`; while the list is empty `settings.get` returns the presets
(`teams/presets.ts`), and `settings.set { teams: [] }` restores them. Team ids must be unique.
**Inherited worktrees**: `thread.delegate { inheritWorktreeFrom }` (exclusive with `useWorktree` /
`repo`) needs a live thread of the same project with a worktree and branch; the same command emits
`worktree.attached` copied from the source, so the child runs in that checkout from its first turn
with no git work. Checkpoints stay per thread (`refs/tide/checkpoints/<thread>/<turn>/…`); file
restores are refused on a shared checkout (`sharedCheckoutReason`); `thread.merge` / `thread.publish`
from the child are refused with `conflict` while the earliest live thread on that path (the owner)
exists (`inheritedFrom`). On archive/detach the vcs reactor leaves the checkout on disk (and the
workspace keeps its watcher) while another live thread still uses it, and only records
`worktree.detached` for the leaving thread.
**Unarchive**: `thread.unarchive` / `project.unarchive` clear `archivedAt` (idempotent); a thread
needs its project live, a project needs its root path free of another live project. The thread's
worktree is not recreated.

## Domain

Project → Thread (any provider; optional worktree; `role` expert/lead/delegate) → Turn →
Activities (tool, approval, user-input, child, info/error) and Messages, in one
`threadTimeline`. `ProposedPlan` is the output of a plan-mode turn; the only way it runs is
`plan.implement`, which creates a sibling thread on any provider. `ExpertsSession` groups
expert threads with a findings/messages board and a synthesis that becomes a ProposedPlan on
the lead thread. `Thread.attention` (approval / question / plan) is derived by the projector
and drives the Inbox and the ◐ glyph.

## Attachments, ports, icons (R11)

`attachments.upload` writes user files to `<thread cwd>/.tide/attachments/<id>/<name>` (≤ 10 files, ≤ 20 MB
total, no path separators in names) and appends `.tide/` once to the repository's `info/exclude` (for a linked
worktree `git rev-parse --git-path info/exclude` resolves to the common dir; `.gitignore` is never touched).
`turn.request`/`turn.steer` carry the returned refs; the decider keeps `name`/`path` on `Message.attachments`
and the provider reactor appends `Attached files (read them from disk):` + one `- path (mime, size)` line per
file to the prompt only (the stored message text is unchanged). Worktree threads lose their uploads with the
worktree; at server start, `.tide/attachments/<id>` dirs older than 30 days under each project root are removed.
**Images (R22).** A pasted image still reaches the harness as pixels (`turn.requested.images`), and the decider
also names a copy on its `Message.attachments` entry: `inline: true`, `path` `.tide/attachments/<messageId>/image-<n>.<ext>`.
The provider reactor writes that copy (`provider/turnImages.ts` → `saveInlineImages`) when the turn runs, after the
worktree is attached, and before a steer; a write that fails is logged and the turn runs anyway. The prompt gets a
second footer, `Attached images (also saved on disk):`, with the paths and what to do with them, so the model can put
a path in the prompt of its own harness's sub-agent (same checkout, text-only input). When the instance does not take
images (`caps.images`), the pixels are dropped and the path is the route. For another thread, `tide_delegate` and
`tide_thread_send` take `images`: paths in the caller's checkout, sent as `imagePaths` on `agent.dispatch` /
`agent.thread.send`. `readImagePaths` resolves them (real path inside the caller's cwd, regular file, ≤ 5 MB, ≤ 8,
png/jpeg/gif/webp by magic bytes) and puts the bytes on `thread.delegate.images` or the `turn.request` / `turn.steer`;
`images` sent on the wire with `thread.delegate` are dropped. The target then saves its own copy like any turn with
images. Limits: only images travel this way (an uploaded file does not follow a delegate into its own worktree); a
harness sub-agent gets the path, not pixels; messages older than R22 have no copy; the new attachment field bumped
`MODEL_SCHEMA` to 3 (one replay at boot).
`ports.list` runs `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` (fallback `ss -ltnp`) plus `ps -axo pid=,ppid=,comm=`
(cached 3 s) and returns listeners whose process descends from a terminal shell of the thread; harness child
pids are not exposed by `SessionDirectory`, so a server the agent starts itself is found only when it runs in
a Tide terminal. `project.detectIcon` looks for a favicon (≤ 32 KB) in the usual places of the project root.
`tide triage` writes a redacted diagnostics report to `<TIDE_HOME>/triage/<time>.md` (see `remote.md`).

## Run stack

One profile per repo (`.tide/run.json` or a `tide-run` block in `QUICKSTART.md`), a per-project
selection and port pins, a planner that de-collides ports and injects env, and `run.*` RPCs. See `run.md`.

## Providers

`ProviderDriver → ProviderInstance → ProviderSession` (`packages/contracts/src/driver.ts`).
Each driver translates its harness's native protocol into the normalized event vocabulary and
maps Tide's `RuntimeMode` onto the harness's own permission knobs (table in `providers.md`).
Harnesses run with their full native configuration; Tide only adds its MCP server. Every
thread exposes an escape hatch (`claude --resume`, `codex resume`, `opencode -s`, `pi --session`).

The `DriverRegistry` is keyed by **instance**: the bundled defaults (id = kind) plus the
accounts and ACP agents in `settings.providerInstances`, re-synced on `settings.set`. A thread
names its instance with `providerId`; switching instance hands off like a provider switch.
ACP agents come from the public registry (`provider/acpRegistry.ts`, cached 24 h under the data
dir, bundled snapshot offline). Details: `providers.md` → Instances.

## Agents' tools (tide-mcp)

Every session gets a `tide` MCP server (stdio; `packages/tide-mcp`, or `tide-server --mcp`
inside the compiled sidecar). It connects back over the same WS RPC with a per-thread agent
token; the router grants agent sockets only `agent.*` methods and stamps identity from the
socket. Tools: experts board (`post_finding`, `read_findings`, `send_message`,
`check_messages`, `synthesize`), cross-harness delegation (`tide_delegate`,
`tide_delegate_status`, `inheritWorktreeFrom` to run in another thread's checkout) and thread tools (`agent.thread.list/read/send/wait/interrupt/diff`,
`agent.pending.list/respond`, `rpc/agentThreads.ts`): an agent reaches its own project's threads
and its delegates, never drives a thread whose mode is broader than its own, cannot answer
approvals, `diff` (`rpc/agentDiff.ts`, tool `tide_thread_diff`) returns the same first-checkpoint →
working-tree diff as `vcs.threadDiff` with each patch cut at `maxCharsPerFile` (default 8000) and
binary files without a patch, and `send` in `auto` steers a running turn when the harness can, else queues/starts.
`wait`, `threadStatus` and the `status` of `list`/`read` use the same quiescence as delegation:
`wait` returns once the thread is quiescent (through background sub-agents and the harness turn
their report starts; on a timeout `status` names the ones still working, e.g. `working (2 background
sub-agents: architect, tester)`), and while a settled turn's sub-agents work `status` reads
`working (N background sub-agents)` with `settled: false`.
Every session's system prompt append carries the tools hint (`THREAD_TOOLS_HINT`).

## Auth & remote

`~/.tide/server.json` holds `environmentId` + a server token. Browsers get a 5-minute
single-use ticket (`POST /api/auth/ws-ticket` with the bearer token) and connect with
`?wsTicket=`; `--dev` also accepts `?token=`. The Tauri shell supervises the bundled server and
hands the web app `?token&server`. Remote = connection layer only: bind with `--host`, reach it
over Tailscale/SSH; the server never splits.

## Desktop

`apps/desktop` is a thin Tauri v2 shell (~500 LOC Rust): free port, spawn the sidecar with
`TIDE_HOME` and `TIDE_PARENT_PID`, poll `/health`, navigate the WebView, restart with backoff,
kill on exit. A shell that dies without that stop (SIGKILL, crash, a `cargo tauri dev` rebuild)
runs no cleanup, so the server watches `TIDE_PARENT_PID` and exits on its own. On quit the shell
sends `SIGTERM` to the server's process group and force-kills it after 8 s; in that window the
server stops the run-stack services and dev servers Tide started and reports each on stderr as
`[tide-stop] {json}` (`run.md`, "Stopping on server shutdown"). The shell keeps the latest line per
`id` (`stop_report.rs`) and pushes the list to the closing screen in `loading.html`. A sidecar that
exits with 75 found another server on the same `TIDE_HOME` (`server.lock`, see `remote.md`); the
shell shows who holds it on the splash and waits for Retry instead of restarting. The
sidecar is `apps/server` compiled with bun (`scripts/build-server-sidecar.sh`); under Bun the
server uses `bun:sqlite` and `Bun.spawn({terminal})` for PTYs, so it has no native deps.
