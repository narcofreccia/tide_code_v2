# Tide v2 — Quickstart

Tide drives the coding harnesses you already pay for (Claude Code, Codex, OpenCode, Pi, Antigravity) from
one place: many threads per repo, each in its own git worktree, with per-turn checkpoints,
diff, revert, PR and merge-back. This page gets you from a clone to a first merged change.
What Tide does to your repository is in [`docs/TRIAL.md`](docs/TRIAL.md).

## 1. Prerequisites

- Node 22, pnpm 10. With nvm, run `nvm alias default 22` once so every new terminal starts on 22; the dev commands refuse an older Node with a clear message.
- At least one harness installed and logged in. Tide never stores provider credentials.

| Harness | Install | Log in | Note |
|---|---|---|---|
| Claude Code | `npm i -g @anthropic-ai/claude-code` | `claude` then `/login` | works with Claude Max |
| Codex | `npm i -g @openai/codex` | `codex login` | 0.147+ works (live-tested); 0.162+ for the native `thread/revert` |
| OpenCode | `npm i -g @opencode/cli` | `opencode auth login` | **2.x only**; 1.x is refused |
| Pi | `npm i -g @earendil-works/pi-coding-agent` (under Node 22; on Node 20 it crashes in undici) | `pi` then `/login <provider>`, or run Ollama | the credential lands in `~/.pi/agent/auth.json`; Tide reads that file |
| Antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` | CLI 1.5 or newer; one Google account per machine |

- `git` on PATH; `gh` if you want PRs from the Changes tab.
- Desktop app only: Rust toolchain and the Tauri v2 prerequisites for macOS.

## 2. Four ways to launch

### A. Browser (fastest, what the daily dev loop uses)

```sh
cd tide_code_v2
nvm use && pnpm install
pnpm dev
```

This starts the server on `:3777` and the web app on `:5173`. The server prints a line like
`token: a02f7c…` at startup. Open:

```
http://localhost:5173/?token=<that token>
```

The token is remembered by the browser after the first visit. Server state (projects,
threads, worktrees, logs) lives in `~/.tide`. To experiment without touching it:

```sh
TIDE_HOME=/tmp/tide-trial pnpm dev
```

### B. Desktop app from source

```sh
pnpm desktop:dev          # compiles the server into a single binary (bun), then opens the Tauri window
pnpm desktop:sidecar      # the compile step alone
```

No token to paste. Logs are in `~/.tide/logs/server.log`. If the server dies the window
shows a Retry splash after a few backoff attempts.

### C. Installed build

Download the latest `Tide.dmg` from the release endpoint (see `docs/RELEASING.md`), drag to
Applications, open. Same behaviour as B. Updates are checked at launch and every 6 hours.

### D. Headless on another machine (a Mac mini, a Linux box)

```sh
tide serve --name studio            # all interfaces, port 3777; prints the URLs and a pairing code
tide pair                           # a fresh 6-digit code (5 min, single use) and a QR, any time
tide service install                # start at login (launchd / systemd --user), logs in ~/.tide/logs
tide doctor                         # node, git/gh/rg, harness CLIs, TIDE_HOME, port, server.json
```

From source, `tide` is `node --experimental-strip-types apps/server/src/bin.ts`. In a client,
Environments → Add takes one of the printed URLs and the code. Details: `docs/internals/remote.md`.

On the LAN this connection is plain HTTP and readable by anyone on the network ("Not encrypted" in
the app). Encrypt it with `tailscale serve --bg 3777` or `tide serve --tls-cert <pem> --tls-key <pem>`:
see "Encrypting the connection" in `docs/internals/remote.md`.

## 3. First ten minutes

1. **Add a project.** Rail → `+ project`. Pick **New project** to start from nothing (Tide
   creates the folder, `git init -b main`, one empty commit), or **Existing repository** to
   browse to a repo. Start with a new project or a throwaway clone; the real repo comes
   later.
2. **Start a thread.** `⌘N` or the project card's "New thread". Choose the harness, model,
   and mode. Keep **worktree** on. For a first run use mode `auto-accept-edits`: edits are
   automatic, every shell command asks.
3. **Talk.** Type in the composer and press `⌘↵` to send. With the file or slash-command picker open,
   Enter or Tab selects the highlighted item. Shift+Enter inserts a newline. A message typed while the agent runs is
   steered into the running turn (or queued; see §4). Approvals and questions show up as cards in the thread and in the **Inbox** on
   Mission Control (`⌘0`).
4. **Review.** The Workbench (`⌘2` split view) opens on **Changes**: per-turn diff, file list,
   "Rollback…" and "Fork from here…". Files open in Monaco; `` ⌘` `` opens a terminal in the worktree.
5. **Land it.** Changes header → **Commit / PR** (needs `gh` and a remote) or **Merge ▾**
   (squash by default) to merge the thread's branch into the branch you started from. A
   conflict lists the files; resolve in the terminal and retry.
6. **Plan first when it is big.** Set interaction to **plan**: the harness's own plan mode
   produces a Proposed plan card. "Implement in new thread" runs it on any harness, on its
   own worktree. Nothing runs until you click.

## 4. Working a thread

- **Steer or queue.** While a turn runs, the **Steer | Queue** toggle under the composer sets
  what a message does. Steer delivers it into the running turn; Queue runs it after the turn
  ends. `⌘↵` sends in the other mode. A provider that cannot steer has the toggle disabled and
  every follow-up queues.
- **Queued turns.** The queue list above the composer shows queued messages in order. Each row
  can be edited (✎), moved (↑ ↓) or dragged, promoted with **Send now as steer** (only while a
  turn runs on a harness that can steer), or removed (×).
- **Fork from here.** Starts a new thread from a settled turn, with its own title, harness and
  model. Use the ⋯ menu on the user message, or **Fork from here…** in the Changes tab. Claude,
  Codex, Pi and OpenCode each fork natively; the new worktree branches from that turn's
  after-checkpoint. The thread header shows `forked from <title>`; click it to open the source.
- **Rollback.** Replaces Revert. "Roll back to before this turn" undoes the chosen turn and
  every turn after it. Claude Code, Codex, OpenCode and Pi forget those turns too. Antigravity and ACP agents can neither fork nor roll back. "Restore files"
  also resets the thread's worktree to the checkpoint taken before that turn. Rolled-back
  messages are dimmed and tagged `rolled back`.
- **Switching provider.** The next turn after a change of harness carries a **Handoff** card
  (collapsed). It holds verbatim excerpts of earlier turns within a fixed budget; older turns
  are listed as omitted. It is lossy: tool state does not carry over. Switching back to a
  harness that already ran the thread resumes that harness's own session and sends only the
  turns since then.
- **Limited threads.** When a subscription window runs out, the thread shows a `⛔ Limited`
  badge and stops. Its menu offers Resume now, Resume at reset, Wait for me, Snooze 1h and
  Snooze until reset. Mission Control has a Limited section (hidden when empty) and a collapsed
  Snoozed section.
- **PR watch.** In the Changes tab, **Watch PR** (once a PR exists) turns on polling. The
  thread is woken on a CI failure, a new comment or a conflict. Mission Control shows the watch
  state on the thread's card (`👁 PR #n · ✔ · 3 comments`).
- **Settings › General** sets the default follow-up mode (Steer or Queue) and the usage-limit
  policy (Wait for me or Resume at reset).
- **Decisions (Settings › Decisions).** Optional. TypeSafe's Jev answers small yes/no and label
  questions (handoff ranking, delegate outcomes, approval risk, experts convergence, stuck
  threads) and Tide shows the answers; it never acts on them. Paste a key, pick a fallback judge
  (a harness on your own subscription, asked only when Jev is unsure), tune the gray zone and
  per-site switches, and watch today's spend and recent verdicts.
- **Several harnesses on one task** (plan → build → review, `tide_delegate`, team runs): see
  [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md).

## 5. Where things are

| | |
|---|---|
| Server state, settings, logs | `~/.tide` (`server.json`, `settings.json`, `data/events.sqlite`, `logs/`, `worktrees/`) |
| Thread worktrees | `~/.tide/worktrees/<project>/<thread>/`, branch `tide/<title>` |
| Checkpoints | `refs/tide/checkpoints/…` in your repo (refs only, no commits on your branches) |
| Settings | top bar → Settings: providers, git, appearance, keyboard, remote, decisions |
| Deleting | "Delete…" (rail right-click, header ⋯, Archived group) removes a thread, its branch and checkpoints for good; archive keeps them; child threads (forks, delegates) are deleted with it after a confirmation |
| Escape hatch | thread header → "Open in terminal" runs `claude --resume <id>` (or the harness's equivalent) in the worktree |

### Backup and restore

`tide backup [--out <file>]` writes `tide-backup-<machine>-<YYYYMMDD-HHmmss>.tar.gz` in the
current folder while the server keeps running: a `VACUUM INTO` snapshot of
`data/events.sqlite`, `settings.json`, `uploads/` if present, and a `manifest.json` (Tide
version, database `user_version`, machine name, time, sha256 of every file). API keys in
`settings.json` (decisions key, relay key, provider-instance `env`) are left out unless you pass
`--include-keys`. `server.json`, `clients.json`, `secrets/`, `logs/`, `worktrees/`, `shell.json`
and caches are never in the archive.

`tide restore <archive>` needs the server stopped. It checks the checksums and refuses a
database schema newer than the binary knows. When `data/events.sqlite` already has events it
asks for `--force`. The current database, `settings.json` and `uploads/` move to
`~/.tide/pre-restore-<time>/` before the backup is copied in. `server.json` and `clients.json`
are left alone, so the machine keeps its token and paired devices. The environment id is stored
in the database, so a restored home answers with the id of the machine the backup came from.
`tide restore <archive> --new-identity` gives it a fresh id instead: use it when the source machine keeps serving.
Worktrees are not part of a backup: threads whose worktree folder is missing still load, and
their work comes back from the thread branch on the remote, if it was pushed.

## 6. Keyboard

`⌘K` palette · `⌘N` new thread · `⌘0` Mission Control · `⌘1/2/3` thread / split / workbench ·
`⌘B` rail · `` ⌘` `` terminal · `⌘P` open file · `⌘⇧F` search · `⌘↵` send · `Esc` stop ·
`y`/`n` on a focused approval.

## 7. Checks

```sh
pnpm typecheck && pnpm test     # 1,700+ tests
curl localhost:3777/health      # {"ok":true,…}
```

Progress and open questions: `JOURNAL.html`. Architecture: `docs/internals/overview.md`.
