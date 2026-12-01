# Run stack: starting a project's repos together

A project is often several repositories (backend, frontend, a desktop shell) that must run at once
on ports that do not collide. The run stack describes each repo once, plans the ports for the
selected services, and starts them in Tide terminals. The profile lives in the repo, not in the
event log: a linked repo is shared by several projects, the file travels with the clone, and it is
derived data that a rescan rebuilds.

## RunProfile

One per repo (`RunProfile` in `packages/contracts/src/domain.ts`):

- `repoKey`: the label other services use to refer to this repo (`[a-z0-9][a-z0-9_-]*`, default the
  directory name).
- `services[]`: `id` (slug), `name`, `cwd` (relative to the repo, default `.`), `command` (typed into
  the shell as written), `listens[]`, `connects[]`, static `env`, `readiness`, optional `kind`
  (`vite | tauri | expo | uvicorn | node | worker | other`), `dependsOn` (service ids), `default`
  (`false` = off until the user turns it on).
- `listens[]`: `name` (`http`, `hmr`, `ws`, `sync`), preferred `port`, and `how` a different port is
  handed over: `env` (`envVar`), `flag` (`flag`, `flagStyle` `space|equals`, optional `strictFlag`
  appended whenever a port is passed) or `fixed` (cannot move). `range` bounds the fallback search
  (default preferred+1 to preferred+50).
- `connects[]`: an env var that points at another service. `to` is `<repoKey>.<serviceId>[.<listen>]`,
  `template` may use `${port}` and `${host}` (this machine's LAN IP at plan time, never persisted).
  `?:<port>` marks a localhost URL the scanner saw but could not attribute to an owner yet.
- `readiness`: `{kind:"port", listen?}`, `{kind:"log", pattern}` or `{kind:"none"}`.
- `source` (`quickstart | manifest | model | user`), `manifestHash` (sha1 of the scanned manifests;
  a different hash on disk marks the profile **stale**), `generatedAt`, `warnings[]`.

Per project, `Project.runStack` (`project.runStack.set` -> `project.runStack.changed`) keeps which
services are on (`<repoKey>.<serviceId>`) and port pins (`<repoKey>.<serviceId>.<listen>` -> port).
With no `runStack`, every service not marked `default: false` is on.

## The QUICKSTART.md block

A fenced block tagged `tide-run` holding the profile as JSON. The last block in the file wins.
Example, the shape of `tide_frontend` (Vite pinned to 8081, API address taken from the backend):

````md
## Run with Tide

```tide-run
{
  "version": 1,
  "repoKey": "tide_frontend",
  "source": "quickstart",
  "manifestHash": "",
  "generatedAt": 0,
  "warnings": [],
  "services": [
    {
      "id": "web",
      "name": "Web",
      "kind": "vite",
      "cwd": ".",
      "command": "pnpm dev",
      "listens": [
        { "name": "http", "port": 8081, "how": "flag", "flag": "--port", "flagStyle": "space", "strictFlag": "--strictPort" }
      ],
      "connects": [
        { "env": "VITE_API_URL", "to": "tide_backend.api", "template": "http://localhost:${port}" }
      ],
      "env": {},
      "readiness": { "kind": "port", "listen": "http" }
    }
  ]
}
```
````

With a moved port the command becomes `pnpm dev --port 8082 --strictPort`: `--strictPort` makes Vite
fail loudly if the port is taken instead of drifting to another one the plan does not know about.
`VITE_API_URL` is re-rendered with whatever port `tide_backend.api` was assigned.

## Load precedence

1. the `tide-run` block in `QUICKSTART.md` (last block wins);
2. `<repo>/.tide/run.json` (written by Tide on every scan or edit; `.tide/` is already excluded
   through `info/exclude`). When its manifest hash no longer matches and its `source` is `manifest`
   (written by a scan, never edited), Tide rescans and overwrites it instead of reporting it stale;
   `quickstart`, `model` and `user` profiles stay as they are and show as stale;
3. a manifest scan (`package.json` scripts, `tauri.conf.json`, `pyproject.toml`, compose files...);
4. optionally the text model, only when the user asks ("Ask the model" sends the manifests and the
   file tree to the configured text model).

Tide writes the QUICKSTART block only on an explicit **Write QUICKSTART.md**: it replaces the block in
place, or appends a `## Run with Tide` section (prose table plus block). It never edits other prose.

## Planning, de-collision and env injection

`run.plan` is a dry run; `run.start` plans again and starts every row that is not blocked.

- Preferred ports are kept when free. A busy port (held by another selected service, or by an
  external process found with `lsof`) moves to the first free port in the listen's `range`, unless
  pinned. Pins win; a pin that is busy is a conflict, not a silent move. A conflict with an outside
  process carries its `pid`.
- Assignment order: fixed listens, then pinned ones, then movable ones by inbound connects (how many
  other selected services' `connects` point at the listen; a target without a listen name means the
  service's first listen; connects to itself do not count), most first, ties in service order. When
  Vite, a Node server and Expo Metro all prefer 8081, the one the backend's `CLIENT_URL` names keeps it.
- A moving listen first avoids reserved ports: those later listens want, the targets of unresolved
  `?:<port>` connects on selected services, and the preferred ports of unselected services in the
  loaded repos. When nothing else in its range is free it takes a reserved port anyway.
- `moves[]` lists every moved listen: `key`, `from`, `to`, `with` (who holds `from`), `pid` when that
  is an outside process, and `inbound`. `run.freePort` stops the holder so the next plan keeps `from`.
- A moved port reaches the process three ways: an env var (`how: env`), a flag appended to the command
  (`how: flag`, plus `strictFlag`), or not at all (`how: fixed`, see limits).
- `connects` env vars are re-rendered from the assigned ports so each service finds its peers.
- A connect whose template uses `${host}` is for a phone or simulator, so its target must listen on
  every interface, not only 127.0.0.1. When the target is a selected service Tide knows (uvicorn,
  `flask run`, Vite: `--host 0.0.0.0`; `next dev`: `-H 0.0.0.0`; `rails server`: `-b 0.0.0.0`), the
  plan appends that flag to its command (unless the command already picks an address) and warns
  "listens on the network". Otherwise (unknown server such as Django or Expo, fixed port, target not
  in the stack, no LAN address) `${host}` renders as `localhost`, which still works from the Mac's
  browser and the iOS simulator, and the plan warns that a phone can't reach it. An open `?:<port>`
  connect follows the one other selected service whose listen prefers that port (bindHost.ts).
- Env is injected into the process environment only. Tide never edits `.env` files. A repo that loads
  `.env` with override semantics (`dotenv` with `override: true`, `load_dotenv(override=True)`) ignores
  injected values; the scanner flags this as a profile warning and the settings page shows it.
- `dependsOn` starts a service only when its dependencies are ready.
- Each service runs in its own terminal (`ownerId run:<projectId>`), so logs and Ctrl+C work as usual.

## Running from a thread's worktree

`run.plan` and `run.start` take an optional `threadId`. When that thread has a worktree, the
project's own repo (the root) runs from it: root rows get their `cwd` under the worktree, the plan
carries `rootPath`/`rootBranch`, and the session records `worktree {threadId, path, branch}` (restarts
stay on it). Linked repos keep their paths. The worktree is a full checkout, so its own
`QUICKSTART.md` or `.tide/run.json` wins; without either the main checkout's profile applies and
nothing is copied. The `repoKey` is the main checkout's either way. A project has one session:
while services run from one checkout, starting from another moves them (see Checkouts below) instead
of refusing. A fresh worktree usually has no `node_modules` or venv: a service of any repo running
from a checkout other than its main path that exits within 5 s, with neither `node_modules`
(vite/tauri/expo/node) nor `venv`/`.venv` (uvicorn/worker) in its cwd or the checkout root, fails with
"dependencies missing in this worktree"; the Run panel offers the install command to copy. The panel and the plan dialog show
which checkout the root runs from as a branch pill.

**Python venv.** A command that starts with `source <rel>/bin/activate` (or `. <rel>/…`) is re-pointed
when the repo runs from another checkout that has no `<rel>` while the main checkout does: the
activate path becomes the main checkout's, absolute and quoted (`run/venv.ts`, applied in
`loadRepoAt`), and the plan warns `no venv in this checkout; using the main checkout's (<path>)`.
Nothing is written; the stored profile keeps the relative path. The code that runs is the
checkout's (cwd comes first on `sys.path`); the installed packages are the main checkout's, so a
branch that changes `requirements.txt` needs its own venv in the worktree, which then wins.

A fresh worktree also lacks gitignored build artifacts the dev build may need (sidecar binaries,
`.env`). Tide follows Claude Code's `.worktreeinclude` convention: a file at the repo root, in
gitignore syntax, naming them. Every untracked file in the main checkout that matches a pattern
and is also gitignored is copied into the worktree (`vcs/worktreeInclude.ts`); the main checkout's
`.worktreeinclude` wins, a committed one in the worktree is the fallback. Copying runs right after
`WorktreeManager` creates a thread's worktree and again on every `run.start` for every repo not on its
main path, so a
worktree made before the file existed is filled on the next Start stack. It never overwrites a file
already in the worktree, recreates symlinks as symlinks, keeps the file mode, and clones
copy-on-write where the filesystem supports it (APFS, btrfs). Both calls are best-effort: a failure
is logged and never blocks the worktree or the stack.

## Checkouts

Every stack repo (the root and each link) can run from a chosen checkout: `project.runStack.checkouts`
maps a repoId (`"root"` or a link id) to `{kind:"path", path}` (an existing git worktree of that repo)
or `{kind:"branch", branch}` (any local branch). `run.plan` / `run.start` take a `checkouts` override
for one call. `run/checkouts.ts` resolves each repo, in order:

1. an entry in the override, else in the stored choice;
2. the root with no entry: the calling thread's worktree when it has one;
3. the repo's main path.

A `path` must be one of the repo's `git worktree list` entries whose directory still exists (compared
by realpath); when it is gone the repo falls back to rule 2/3 with a warning ("<label>: checkout
<path> is gone; using <default>"). A `branch` resolves to the worktree that has it checked out; with
none, to a run-only worktree at `<TIDE_HOME>/run-worktrees/<projectSlug>/<repoKey>/<branchSlug>`.
`run.plan` only reports that path with a warning ("a run checkout of <branch> is created on start");
`run.start` makes it with `git worktree add <path> <branch>` (no new branch) on `WorktreeManager`'s
per-repo lock, and provisions it with `.worktreeinclude` like any non-main checkout. A deleted branch
falls back with a warning. A stale stored choice never fails a plan. The thread-worktree sweep
(`vcs/recovery.ts`) only scans `<TIDE_HOME>/worktrees`, so run-only worktrees are never swept: they
stay until `run.checkouts.remove`, which accepts only a path under `run-worktrees` registered to that
repo (`invalid-params` otherwise), refuses with `conflict` while a launched service runs from it, and
runs `git worktree remove` without `--force` (local changes: `conflict` with git's reason).

The plan carries `checkouts` (repoId → `{path, branch}`, only repos not on their main path; `rootPath`
/ `rootBranch` mirror the root's entry) and `switches`: each repo whose launched services
(`starting`/`ready`/`running`; never `external`) run from another directory than the plan puts them
in, with `from`, `to` and the service keys. On `run.start` each switch stops its keys, waits, and
relaunches them from the new checkout on the ports they held (running services' ports are pinned
before planning, so a switch is never a conflict with itself). Services of other repos keep running
untouched. Every plan also covers the services already launched, whatever `selected` says: the
session's plan stays whole after a start of one service, and a repo whose checkout changes moves with
all of its live services (one checkout per repo). The session records `checkouts` (and `worktree`
when the root runs from a thread's worktree); restarts stay on them. The root follows the calling
thread when nothing is stored for it, so a client start that is not meant as a switch (one service,
another repo's switch) sends `checkouts` that hold each running repo where the session runs it. `run.checkouts.list` feeds the picker: the repo's checkouts with
`kind` `main`, `thread` (a thread's worktree, with `threadId` and `title`), `worktree` (any other) or
`run` (made by Tide), and its local branches, most recently committed first. A run terminal
(`pty.create` with `run:<projectId>`) may open inside the project, a linked repo, or any git worktree
of either.

Limit: every checkout shares the stack's single dev database, Redis and other services outside the
repos, so branches with different migrations or data shapes are not isolated from each other.

## Exits and failure reasons

A service stopped by Tide ends `exited`. A service that dies on its own with a non-zero code or a
signal ends `failed`, however long it ran, with a reason naming the exit and the most telling line
of its last 8 KB of output (ANSI stripped, clipped to 200 characters): the last line that names a
cause (`doesn't exist`, `not found`, `cannot find`, `ENOENT`, `EADDRINUSE`, `panicked`), else the
last `error` line, else the last line. For example: exited with code 101 — resource path
\`binaries/ffmpeg-aarch64-apple-darwin\` doesn't exist. Exit code 0 stays `exited`. Specific
reasons stay: `port-taken` (the bind error seen while starting) and the dependencies-missing hint for
a fast fail; a readiness `timeout` is replaced by the exit reason when the process later dies.

## Stopping on server shutdown

When the server shuts down (the desktop app quits, `SIGINT`/`SIGTERM`, the parent process is gone),
`app.close()` starts `stopOwnedProcesses` (`run/shutdownStop.ts`) as its first step. It runs
alongside the other close steps, and the terminals close only after it has finished. Before this,
shutdown sent each terminal one hangup and checked nothing.

What it stops:

- every run-stack service this server launched whose terminal is alive (`RunSupervisor.launched()`),
  through `RunSupervisor.stop`: `SIGINT`, `SIGTERM`, `SIGKILL` on the process tree, 1 s per step
  (`SHUTDOWN_GRACE_MS`; the Stop button waits 3 s);
- listeners in any project's repos and worktrees that a Tide terminal or an agent started (`origin`
  `terminal` or `agent`, the attribution of Live Project Ports below), with the same steps on the
  listener's tree.

It never signals a shared daemon, an adopted `external` service, a `protected` process (the server,
a harness) or a listener started outside Tide.

Timing: the services are signalled at once. Listing the other listeners gets 2 s at most (half the
cap) and is skipped, with no `lsof`, when no terminal and no provider session is alive. The whole
stop is capped at 4 s (`SHUTDOWN_CAP_MS`); what is unfinished then gets one last `SIGKILL` on its
tree and one liveness check (about 300 ms). The desktop shell force-kills the server 8 s after
asking it to stop.

Each target is reported on stderr, one JSON object per line after the prefix:

```
[tide-stop] {"id":"run:<projectId>:<serviceKey>","name":"api","detail":"Run stack · NDR","ports":[8000],"pid":4242,"state":"stopping"}
```

`id` is `run:<projectId>:<serviceKey>` or `pid:<pid>`; `state` is `stopping` when the stop starts,
then exactly one of `stopped` or `survived`. Nothing is printed when there is nothing to stop. The
desktop shell shows these lines on its closing screen (`docs/design/ui.md`); under `tide-server` in
a terminal they are log lines.

## Limits

- Tauri dev ports are fixed in `tauri.conf.json` (`devUrl`); they cannot move. Two fixed services
  on the same port block the plan; Tide shows both names and the line to edit, and never applies it.
- `${host}` is this machine's LAN IP at plan time (used for phones and simulators); it is not stored.
- A linked repo whose path is missing on this machine loads with `error` and is greyed out.
- Port readiness polls `lsof` about once a second per starting service, only during the start window.
- The session is ephemeral: `RunSession` is lost with the server, and a clean shutdown stops the
  services it launched (above). After a crash or a force-kill they keep running and show as
  `external` on the next start, like listeners started elsewhere.
- **Shared daemons.** A service whose command is a machine-wide daemon (`run/sharedDaemons.ts`:
  `redis-server`, `valkey-server`, `postgres`, `mysqld`, `mariadbd`, `mongod`, `memcached`,
  `nats-server`) uses the instance that already listens on its preferred port, wherever that
  process runs (Homebrew's Redis): status `external` with `shared: true`. The plan keeps the port and
  starts no second copy, and dependents count it as up. The stack never signals it: stop-all skips
  it, a keyed stop or restart answers `conflict`, `ports.stopAll` neither stops nor counts it. A
  shared daemon alone does not make the stack "launched" (`runSummary().launched`), so Run still
  starts the rest in one click. When no instance listens, the stack starts its own as before.

## RPC

| method | what |
| --- | --- |
| `run.profiles.get` | the project's repos (root and links) with their profiles as loaded now |
| `run.profiles.scan` | rescan one repo (`useModel` to ask the text model), writes `.tide/run.json` |
| `run.profiles.set` | save a user-edited profile (`source: "user"`) |
| `run.quickstart.write` | write or replace the `tide-run` block and prose table in `QUICKSTART.md` |
| `run.plan` | dry run: ports, rendered env, conflicts, checkouts and switches (`checkouts` overrides the stored choice) |
| `run.start` | start the plan, moving switched repos to their new checkout; `conflict` when blocked unless `force` |
| `run.checkouts.list` | one repo's checkouts (main, thread, worktree, run) and local branches |
| `run.checkouts.remove` | remove a run-only worktree; `invalid-params` for any other path, `conflict` while in use or with local changes |
| `run.stop` | stop one service (`key`) or all |
| `run.restart` | restart one service |
| `run.freePort` | stop whatever listens on `port`: a service of this project's stack via `run.stop`, an outside process with SIGTERM on its tree. `conflict` for the server itself, its port, or a server descendant outside every Tide terminal (a harness CLI). `{ stopped: false }` when nothing listens; it does not wait for the port to free |
| `run.subscribe` | stream: snapshot, then one chunk per service change |

Command: `project.runStack.set`. UI: Mission Control chip, Settings > Projects > Run, the Run panel in
the workbench Preview tab.

## Live Project Ports

`ports.project` returns the current listeners attributed to a project. `ports.subscribe` sends an
initial snapshot and then emits changed snapshots while polling. `ports.kill` stops a listener by
PID; it requires `full` device access. It refuses `process.pid`, and verifies that the PID currently
owns a listener attributed to the requested project. A managed run-stack listener is stopped through
`RunSupervisor.stop`; other verified listeners receive `SIGTERM`.

Attribution checks managed run-stack services first, then thread worktrees and their terminal child
processes, then the project root or linked repository checkout. Managed service sockets are matched
against raw `lsof`/`ss` listeners and represented once as run-stack ports, rather than duplicated as
raw listeners. Listeners with no matching project checkout or managed service are omitted.

Every listener the stack does not manage carries who started it, read from the process tree (`ps`
parents) of the same snapshot:

| `origin` | Rule |
| --- | --- |
| `terminal` | the pid descends from a Tide terminal shell (thread terminals, `run:<projectId>`) |
| `agent` | it descends from the server outside any terminal, deeper than a direct child: what a harness started with its shell tool |
| `outside` | anything else (a system terminal, an editor) |

A listener is `protected` instead (no `origin`) when stopping it would break Tide: the server and
its ancestors, other descendants of the server's three nearest ancestors (the web dev server next to
it under `pnpm dev` / `tauri dev`), a direct child of the server outside a terminal (a harness CLI),
and a server descendant whose working directory is the server's own (a harness helper such as
`opencode serve`). This only matters when the project is Tide itself or a harness listens from
inside the project. `ports.kill` answers `forbidden` for a protected PID.

`ports.stopAll` (`full` access) stops the project's run stack through `RunSupervisor.stop`, then
sends `SIGTERM` to every other listener of the project that is not protected, from one fresh
snapshot. It returns how many it stopped. An MCP server a harness spawned that listens from inside
the worktree is not told apart from an agent's dev server and is stopped too.
