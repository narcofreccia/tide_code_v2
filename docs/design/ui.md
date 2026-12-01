# Tide v2 — UI design

Present tense; the code follows this document. Principle: **the thread is the primary
object; the code is the thread's worktree, shown as a review-and-intervention surface.**
Tide is an orchestrator that includes an editor, not an editor with a chat panel.

## Shell

Desktop (≥ 720px): `[Strip 44px][Rail 280px, drag 240–360][main]` under a 36px top bar, over a 24px status
bar. `⌘B` (or the strip's Inbox button) collapses the rail; the strip stays. The phone layout
(`components/mobile`) is separate.

| Region | Width | Content |
|---|---|---|
| Top bar | 36px | logo (→ Mission Control) · `Project › Thread` breadcrumb, or the page heading (`--fs-md --fw-medium`) · right: env chip (multi-environment only), connection dot, theme toggle, `search` icon = command palette (`⌘K`). No project switcher: projects are picked in the rail. Carries `data-tauri-drag-region`. |
| Strip | 44px | `--surface`, hairline right border. Top: Mission Control (`⌘0`), Inbox (toggles the rail; amber badge = threads that need you), Pull requests (badge = open PRs), Usage, Experts (new session). Bottom: Environments (only with more than one environment; → Settings › Environments), Settings (`⌘,`). 36×36 icon buttons, `title="Name (shortcut)"`; the active page has `aria-current="page"`, `--selection` fill and a 2px `--selection-bar` on the left edge. |
| Rail | 280px, resizable 240–360 (persisted) | see **Rail anatomy** |
| Thread | flexible, primary | header: one 32px row = state chip · title (inline rename: double-click or ✎) · branch chip (mono, tooltip = worktree path, `main checkout` when none) \| Terminal · Fork (latest settled turn) · `⋯` (below ~560px container width Terminal and Fork fold into `⋯`; Stop lives only in the composer) (New child, Roll back last turn…, Snooze ▸, Usage quota…, Copy thread ID, Copy branch, Export as Markdown, Copy as Markdown, Remove worktree…, Archive thread…); a 24px sub-row exists only when it has chips (PR / merge, lineage `forked from <title>`, `Limited` menu, `Rolling back…`, delegates, rate limit) · pinned plan progress while running · stream of messages + activities · inline cards (approval, user-input, proposed plan) · composer |
| Workbench | flexible, secondary | tab strip: **Changes** (default) · Search · open files (Monaco) · Preview \| `+` menu (Open file… `⌘P`, Search in files… `⌘⇧F`, New terminal) · **Files** toggle (`⌘⇧E`; open by default in Code focus, closed in Split, each layout remembers its last choice) · Preview (dev servers of the thread) · Terminal `` ⌘` ``. Editor bar: path as breadcrumbs (a folder opens the tree on it; the file name is plain) · Save (dot when dirty, disabled when clean). Monaco on the type scale: `--fs-sm` mono, line height 1.5× that, current line in `--selection`. Terminal drawer: a fixed one-line tab strip (`--row-h-nav`, tabs ≤160px, titles ellipsised with the harness's status glyph dropped, a dot = alive, muted = exited; right-click: Close / Close others; `plus` new; Hide right) above the terminal, which refits on resize, on open and on tab switch |
| Status bar | 24px | `⎇ branch (worktree)` · context % + cost · diff stats · provider health · connection |

Focus modes: `⌘1` Thread only · `⌘2` Split (default 45/55, draggable) · `⌘3` Workbench only.
Rail toggle `⌘B`. Terminal drawer `` ⌘` ``. Palette `⌘K`.

### Rail anatomy

**Projects are a filter, not a tree.** The rail is one flat list of threads for the current scope
(All, or one project); there is no project node to expand. Chips filter: click is exclusive, ⌘/ctrl-click adds or removes a project, pinned projects lead. An optional per-device mode (Settings › Appearance, or the New menu's chevron) groups the rail by project instead: pinned threads, one folder per project, then Snoozed · Settled · Archived.

1. **Header**: search field (`search` icon, "Search threads"; `/` focuses it, Esc clears) and one `New`
   split button: the main half starts a thread in the scoped project (or asks which project when the
   scope is All); the chevron offers Thread · Experts session · Team… · Add project… (a dialog).
2. **Project chips** (hidden with exactly one project): `All`, then per project `icon Name · n` (n = threads
   in Inbox + Needs you), a `--st-running` dot when something runs and a `--st-needs` dot when something
   waits. Click scopes the rail (`selectedProjectId`); right-click or `…` opens the project menu (new
   thread / Experts, rename, icon, linked repositories, copy path, Project settings…, Archive project…).
   The row scrolls horizontally and fades past five chips.
3. **Groups**, in order: **Needs you · Inbox · Working · Snoozed · Settled · Archived**. A label row is
   `--fs-xs` uppercase + count + chevron; the fold is remembered per group (Settled and Archived start
   folded); Archived has `Clear` (deletes empty archived threads). Pinned threads lead the Inbox. An
   Experts session sits in its lead's group with its expert and lead threads nested; delegates and
   children nest under their parent. Empty groups are not drawn.
4. **Thread row** (`--row-h`): 20px status slot (the glyph; on hover the settle checkbox) · title
   (`--fs-base`, ellipsis) · meta column (`--fs-sm --muted`: harness monogram, project initial when the
   scope is All with more than one project, relative time). A second line only when there is a tag:
   settle reason, `PR #n`, merge state, delegate role / outcome, snoozed-until, or a search snippet.
   Hover actions: merge back (`merge`, when the thread has an unmerged branch and is not running) and
   `…`. Selected: `--selection` fill + 2px `--selection-bar`; multi-selected the same; ⌘-click toggles,
   shift-click extends, a bulk bar (Settle · Snooze · Regenerate titles) appears above the list.
5. **Search**: the local filter (title, project, harness) applies on every keystroke; from two characters
   `threads.search` also runs on every connected environment (debounced 250ms). While a query is active
   the groups give way to one **Results · n** list: local matches first, then server hits not already
   listed, each with its snippet (a `search` icon marks a message match). "Nothing matches" when empty.
6. **Empty states**: no project → "Add a repository" card with one button (opens the Add project dialog);
   a project with no threads → "New thread"; a search with no results. Before the primary machine's
   first snapshot the rail shows skeleton rows instead (see Connection states).

Merge back from the rail sends `thread.merge` with no strategy, so the server applies Settings › Git;
when `confirmMergeBack` is on, a dialog asks first.

## Views

**Mission Control** (no thread selected, or `⌘0`), top to bottom in the order you act on it:
**Needs you** (full width, every waiting card inline; one line `✓ Nothing needs you` when empty) ·
**Running now** · **Limited** (threads parked on a usage limit with Resume now / At reset / Wait;
hidden when empty) · **Projects** grid (one column, two from 1100px; counts only when non-zero;
cost and automations behind a `Details` disclosure) · collapsed **Snoozed** (Unsnooze) · **Harnesses**
folded to one line (`4 agents ready · 1 needs login`), expandable to the per-harness chips.
A thread with a linked PR and a watch shows a PR watch pill on its card:
`👁 PR #12 · ✔ · 3 comments`. This is the landing view. "New thread" from here asks project → provider → worktree?.

The **Overview | Board** toggle switches Mission Control to the hybrid smart Kanban board. Board
columns are derived as Todo, In Progress, Review, and Done from thread state. Dragging a thread pins
its column through `thread.board.set`; the pin clears when a turn starts, the thread merges, or it
settles.

**First run.** Until the first thread, Mission Control is a three-step checklist: add a repository,
set up a harness, start a thread. The harness step reads every instance the server reports (the
bundled harnesses and any ACP agent): with none installed it reads "Install a harness" and
lists each one's install command with Copy and a Docs link; with some installed but signed out,
"Log in to Claude Code or Pi" with each login command; done once one is usable. Refresh asks the
server again past its 60 s status cache, and so does coming back to the window while the step is
open (one focus/visibility listener, gone once a harness is usable). Commands are copied, not run:
the server opens terminals for a thread or a run stack only. A server without git says so under
the checklist. New-thread and Experts start on the first usable harness when the last one used is
not; a known-unusable choice disables Create with "Codex is not logged in · Log in". The strip's
Experts button is disabled, with the reason, until a repository exists.

"Open in terminal" opens a PTY tab in the terminal drawer, on the thread's worktree (or
the project root), and types the harness's own resume command into it (`claude --resume <id>` /
`codex resume` / `opencode`). The tab is tagged as the thread's resume tab: while it is alive, the
header button and the menu item focus it instead of stacking another. The drawer lives in the
workbench, so from Thread-only focus the action widens to Split first. When no PTY can be created
the command is copied instead.

"Open in VS Code / Cursor" (`⋯`) asks the local server to hand the `vscode://` / `cursor://` link to
the OS opener (`workspace.openExternal`); the desktop WebView refuses custom-scheme navigation. A
remote thread, or a failed launch, falls back to the browser handoff, and the reason is toasted
("VS Code is not installed (vscode:// has no handler)").

**Preview** lists a thread's dev servers: listeners under its terminal shells, and any listener
whose process runs inside its worktree (an agent's own Bash tool starts servers outside Tide's
terminals). With none found it says so, offers Refresh, and a URL field (`3000` or any
`http://localhost:<port>`) opens any server as the preview tab.

**Run button** sits left of Preview in the workbench header, and left of Terminal in the thread
header while the workbench is off screen (Chat focus, phone): idle `Run`, starting `N/M`, up `● N/M`
(services up of planned). One click starts the project's stack on a planned port set; the plan dialog
appears only when the plan is blocked or a port that other services point at had to move. The caret
opens the Run panel (`⌘⇧B` starts the stack, or toggles the panel once something is up). The Preview tab
opens once, when the frontend is ready. Preview's empty state offers a "Run stack" button instead of
embedding the panel.

**Checkout picker**: every repo group in the Run panel has a branch pill that says what the repo runs
from (the live checkout while the stack is up, else the saved choice, else the default: the root
follows the thread's worktree, a linked repo runs from its main checkout). It lists the default, the
repo's checkouts (main, thread worktrees, other worktrees, run checkouts Tide made, which can be
removed) and local branches without one (Tide creates a run checkout on start). Picking one while the
stack is up restarts only that repo's services on the same ports, and a Preview showing one of them
reloads once it is ready again. The collapsed strip above a live preview shows one picker per repo with
services on. A Run-button start that would move a running repo opens the plan dialog, which lists the
switches. All checkouts share one dev database. On a server without `run.checkouts.*` the pills are
absent and one note at the top of the panel says why.

**Service checkbox**: each row's checkbox decides whether Run and Start stack start that service (saved
per project). A row left out and not running is muted; the Start stack tooltip gives the count.

A daemon the machine already runs (Redis, Postgres) shows as up with the tooltip `already running on
this machine: the stack uses it and leaves it running`, and has no Start, Restart or Stop.

**Other servers**: below the repo groups the Run panel lists what listens in the project's repos and
worktrees without Run having started it, one row each: command, a pill for who started it (`agent`,
`terminal`, `outside Tide`), the thread or `main checkout`, the port, and a hover Stop. A row that is
Tide itself or a thread's harness shows a `Tide` pill and no Stop. **Stop all** shows while the stack
or one of these servers is up and stops both; its tooltip gives the count of other servers.

**Closing screen** (desktop): quitting asks for no confirmation. Under "Closing Tide…" the screen
lists what Tide is stopping, one row each: name, ports, pid, where it came from (`Run stack ·
<project>`, `terminal`, `started by an agent`) and a state, `stopping…`, `stopped` or `still
running`. The heading reads "Stopping what Tide started", then "Stopped N processes" or "Stopped N of
M; K still running". The list stays on screen at least 1.5 s after its first row. With nothing to
stop the screen is unchanged. Shared daemons and servers started outside Tide are left running and
are not listed.

**Compare View** starts from the **Compare** tab in the New Thread dialog, which fans one prompt
out to 2–4 worktree threads sharing a `compareGroupId`. The side-by-side view shows each
contender's status, harness/model, cost, diff summary, and latest answer; **Pick winner** archives
the other contenders and opens the winner. A `Compare (N)` chip on the ThreadHeader and BoardCard
jumps back to the race while at least two contenders remain.

**Preview Proxy & Inspect Mode.** PreviewTab has **Proxy** and **Inspect** toggles. Proxy obtains
a server ticket and loads `/api/preview/<ticket>/<port>/*`, forwarding requests to that dev server
and rewriting HTML paths/redirects so apps that refuse framing can load in the iframe. Inspect
uses the proxy to inject a picker; clicking an element captures its DOM details and page URL into
the thread composer. Both toggles require a preview URL with a port.

**Issues Intake.** The Pull requests view has a **Pull requests | Issues** toggle. Issues lists
GitHub issues; opening one shows its detail and **Start in worktree**, which seeds a new thread
prompt from the issue and asks the resulting pull request to include `Closes #<N>`.

**Live ports** appear as pills on Mission Control Project Cards and as chips in the StatusBar for
the active thread. The unified Servers & Ports menu lists project listeners across these surfaces.

**Thread**: one chronological stream. Messages are plain (the user's as a quiet labelled block,
the assistant's as unboxed prose, both on one left edge). Activities are single lines
`▸ Read src/foo.ts` / `❯ Bash pnpm test  2.1s ✓`, expandable; consecutive activities collapse into a
group ("read 4 files", "5 tool calls  Bash, Read, Edit…"). Subagent /
collab children render as an indented group with a "open as thread" link. Cards:
While a turn runs, the composer's **Steer | Queue** toggle sets what a send does: Steer delivers
the message into the running turn, Queue runs it after the turn (the primary button reads
"Steer" or "Queue"; `Esc` still stops). A provider that cannot steer disables the toggle, and
every follow-up queues. Queued messages form a **QueueList** above the composer: rows can be
edited, moved, dragged, promoted (`Send now as steer`, only when the harness can steer) or removed
(`×`). A queued user message carries a `queued` pill. Images can be pasted or dropped into the composer (max 8, ~5 MB each) when
the harness accepts them; they show as thumbnails before sending and as `🖼 image/png · 120 KB`
pills on the sent message; the pill opens the copy the server saved in the thread's checkout. Assistant extended thinking renders as a collapsed "Thinking"
disclosure above the answer. A settled turn gets a subtle footer under its last assistant
message: duration, tokens in/out, cost, or the error that ended it. Model / mode / interaction
can be changed mid-turn — they apply from the next turn, and the pill says so.

**Background agents.** Sub-agents (normalized `child` activities, any harness) still `running` outside
the turn in flight — Claude Code's `run_in_background` agents keep streaming tool rows after their
turn settles — get a strip just above the composer (above the QueueList): one `--row-h` button per
agent (breathing `--st-running` dot, shimmering name, description muted, `last: Read skills.py · 8s ago`,
tool count, elapsed `m:ss`), or `quiet for 12m` in `--warn` past 5 minutes of silence (never a
guessed "done"). More than three fold into one summary line that expands. A click opens and scrolls
to that agent's group in the transcript. The strip is gone when none run. The thread then reads
`◉ Working · 1 agent in background` in the header (outlined `--st-running` pill, shimmering word),
`thread: 1 agent in background` in the status bar, a `1 agent in background` live line in the rail
(tooltip `1 sub-agent working in the background`; the row sits in Working, not idle), and a row in
Mission Control's Running now without Stop. The latest settled turn's conclusion adds
`n sub-agents from an earlier turn still working`. Their own tool rows keep the live mark after the turn settled.

Stream details: a user message delivered into a running turn carries a `steer` tag. Server-authored
wake-ups (delegate finished, child asked a question, PR changed, restart) render as a notice row,
not a message. A harness-initiated turn whose summary is the driver's `sub-agent "<name>" reported`
reads `▷ <name> reported · Claude continued`, the name linking to that agent's group (its report);
any other summary passes through after `<Harness> continued`. Rate-limit warning rows
(`Rate limit allowed_warning …`, and an exhausted overage window `Rate limit rejected on
seven_day_overage_included …`, which stops nothing) fold into the turn's harness-events line — the limit
badge shows them (`⚠ overage used up` for the latter); any other rejection stays in the stream.
Context compaction (`/compact`, or the harness compacting on its own) is a muted divider row in the turn,
never folded: `── Context compacted · 182k → 21k tokens ──` (`CompactionNotice`; the trigger `(manual)` /
`(auto)` is in the tooltip; token figures only when the harness gives them — Claude does, Codex /
OpenCode / Pi say only `Context compacted`). While it runs the row reads `Compacting conversation…` with
the live shimmer, and the live label (rail, Mission Control) says `Compacting conversation…` — also for a
turn whose prompt is `/compact` before the harness reports anything. A harness that reports start and
end as two rows (Pi) shows the end row only. A turn that started after a harness change or fork shows a collapsed **Handoff**
card (`Handoff · <strategy> · covers N turns, M omitted`, a delivery pill, `from → to`) that
expands to the handed-over text. A rolled-back turn's messages are dimmed and tagged `rolled back`.
Each settled user message has a per-turn **⋯** menu: `Fork from here…` and
`Rollback to before this turn…`. Rollback asks whether files are restored too.

- Approval: tool, target (path/command), diff preview when it is an edit, `Allow` `Allow for session` `Deny`, keyboard `y/n`.
- User input (AskUserQuestion / codex user-input): options as buttons or free text.
- Proposed plan: markdown, split button `Implement` (runs it in this thread: leaves plan mode, same worktree, planning context kept) with a `▾` for **In a new thread** (provider · model · worktree checkbox), then `Keep planning` · `Dismiss`. Never auto-executes.
Composer: textarea, `@` mentions (worktree files), paste images, mode/provider/model pills mirror the top bar, `⌘↵` send, `Esc` stop.

### Machines, devices and sessions

- **Delegate-to chip.** In the composer, the `@` picker has a "Delegate to" section (ready instances other than
  the thread's own, models after a `/`; the palette has "Delegate this to…"). Picking one inserts a chip,
  `@delegate:<providerId>[/<model>]`; on send it becomes a line telling the agent to use `tide_delegate`
  with that provider and model.
- **`/clear`.** Starts the next message on a fresh harness session in the same thread: a "New session"
  divider appears in the timeline at the boundary. Refused while a turn is running.
- **Run on.** With a repo identity and two or more connected machines, the new-thread dialog has a
  "Run on" row listing the machines; an absent clone is created there on submit.
- **Repo-group chips.** The same repo cloned on several machines is one project chip, one Mission
  Control card and one rail folder, with a machine tag per clone (rows show ahead/behind and Pull).
- **Paired devices.** Settings › Environments › This machine lists paired devices with a Revoke
  action; a revoked machine shows "Pair again". "Found on your network" in Add machine lists
  discovered servers. The relay form is owner-only; a paired device sees the relay state and a note.
  R19: "Pair another device" has a **Full access** switch (off by default; one sentence says what it
  adds). The code pairs at the chosen level and flipping the switch asks for a new code. Each paired
  row shows its level: the owner changes it with a Limited / Full access select, a paired device sees
  its own level as a read-only pill. A refused change is a toast and the list reloads.
- **Version skew.** A machine card warns when that server speaks another wire protocol than this
  app ("build-box runs Tide 1.4.0 with a different protocol; update it or this app") and notes
  quietly when only its Tide version differs from the primary's. A primary on another protocol is
  also said once per session as a toast. The card also names a missing git (warning) and a
  missing or signed-out gh (quiet).

### Thread layout and type

- **Column and measure.** Every stream item sits in one centred column `min(100%, 960px)` and shares its
  left edge; there is no left/right chat alignment. Prose (paragraphs, lists, headings, quotes, the user
  block, tool lines) caps at `--measure` (720px) inside it; code blocks, tables, diagrams, diffs and
  cards may use the full column and scroll sideways rather than wrap. The composer sits at the same left
  edge and `--measure` width.
- **User message.** A tiny `You` label (`--fs-xs`, `--muted`, the turn's ⋯ menu at its right) over a
  `--surface-2` block with a hairline and `--radius`, full measure, `white-space: pre-wrap` so the
  user's own line breaks survive. Assistant text has no box.
- **Copy tools.** Hover or focus reveals icon-only tools (on touch they stay visible): a Copy beside
  the `You` label copies the prompt as typed; Quote and Copy under a settled reply copy its Markdown
  source; every code block (not html/mermaid visuals, which have their own header) carries a Copy in its
  top-right corner. They are reachable by Tab and a mouse press never takes focus from the composer.
  The icon turns into a check after a real copy. Where the page cannot write the clipboard (plain-http
  LAN is not a secure context) the helper falls back to `execCommand("copy")`; if that fails too, the
  toast says "Copying is not available here" and its `Show text` opens a small dialog with the text
  selected for copying by hand. No surface toasts "Copied" for a copy that did not happen.
- **Export.** `⋯` › Export as Markdown downloads `<slug>-<date>.md`; Copy as Markdown puts the same
  document on the clipboard (both also in ⌘K for the open thread). The document: title, project,
  harness · model, branch, created date (UTC), then the timeline in order: `### You` / `### Assistant`
  headings, one list line per tool call (`- Tool: Bash <command> (ok)`, no output), approvals and questions
  with their decisions, sub-agents, notes and errors, plan cards, and a `---` + *New session* at each
  session boundary.
- **Markdown.** Body `--fs-base`, `line-height: 1.6`, normal white-space: a single newline is a soft
  break (no `remark-breaks`), a blank line starts a paragraph. `p` margin `0 0 .75em`; `h1` `--fs-lg`,
  `h2` `--fs-md`, `h3`–`h6` `--fs-base`, all `--fw-semibold`, margin `1.25em 0 .5em`; lists `.25em 0 .75em`,
  indent `1.25em`, disc / decimal markers at every depth, `li + li` `.2em`, nested lists tighter;
  inline `code` `--fs-sm` mono on `--surface-2`, 3px radius; `pre` on `--surface` with a hairline,
  `--radius`, `--sp-3` padding, `--fs-sm`, horizontal scroll; `blockquote` a 2px `--border-strong`
  bar, muted; tables compact, hairline cells, `--fs-sm`, `--fw-medium` headers; `hr` a hairline;
  links accent, underlined on hover only; `strong` `--fw-semibold`. First child has no top margin,
  last child no bottom margin.
- **Tool lines.** A collapsed group is a 24px inline line as wide as its text: chevron, the summary,
  up to three distinct tool names (most recent first, `…` past three) in `--fs-sm --muted`, the summed
  duration. No fill; hover is `--surface-hover`. Expanded rows hang under a 1px `--border` rail. A tool
  row: glyph, name `--fw-medium`, target `--fs-sm` mono muted on one line with an ellipsis (the full
  path or every line of the command in its `title`), duration, then a fixed 16px status column
  (`check` / `close` icon, the live `…` while it runs).
- **Turns.** The settled turn's footer is one `--fs-xs --muted` line `--sp-4` under the reply; each
  new turn's prompt opens `--sp-6` below the previous turn. No rules between turns. Thinking stays a
  collapsed 24px line like a tool group (it opens itself only while the model thinks and nothing else
  is on screen).
- **Composer.** `--surface`, hairline (accent while focused), `--radius-lg`; the textarea is
  borderless inside it at `--fs-base`, `line-height: 1.5`, 2 rows growing to 12; toolbar pills `--fs-sm`.
- **Follow, release, restore.** The stream follows the end while you read the end: every new row,
  delta or late resize (composer growing, a row expanding, a diagram finishing, a row that mounts on
  its own) re-pins the bottom before paint. Reading up releases it, and only a gesture the stream
  itself takes does: wheel up (not a sideways swipe, not a pinch, not a wheel over a box inside a row
  that can still scroll up, such as live thinking, tool output or a diff), a touch drag down, a press
  on the scrollbar, `PageUp` / `Home` / `↑`. A release after which the stream has not moved up more
  than 4px within 120ms of the gesture's last input is undone. Reaching the end, scrolling back
  within 40px of it, or sending a message follows again. While released, a row above the view that
  grows or collapses does not move what you are reading. Output for this thread that lands while
  released raises a `⌄ New text` pill at the bottom centre after 150ms; it hides as soon as the
  stream follows again, jumps to the end on click, and never appears in the first 300ms after a
  thread switch. Each thread remembers where you left it (the last 100 threads): switching back
  restores that row and offset before paint, or the end if you were following or had stopped within
  40px of it. `localStorage["tide.debug.scroll"] = "1"` logs every follow/release change with its
  cause to the console.

**Workbench › Changes**: turn selector (`Turn 3 of 5 ▾`, "all turns"), file list with +/−, unified/split toggle, Monaco diff. Click a line or range in MonacoDiff to add an inline review comment; added-file one-sided views support the same action. Draft comments live in session-persisted `reviewDrafts`. A sticky `ReviewCommentsBar` offers **Insert in composer** and **Send to agent**. File Reviewed checkmarks use an FNV-1a diff fingerprint and auto-uncheck when the file diff changes. Actions: revert turn, open file, commit+push+PR.
**Workbench › File**: Monaco, write-enabled, dirty dot, `⌘S`. Open from diff, tree, `@mention`, activity line.
**Workbench › Terminal**: xterm in the worktree; tabs; opened by `` ⌘` ``.
Empty state: tree + "No changes in this thread yet".

**Experts**: a thread whose Thread column shows the board — expert cards (provider, model,
status), shared findings feed, discussion, your messages — and phase control (explore →
discuss → synthesize). Workbench shows what experts read. Synthesis becomes a Proposed plan.

## Linked repositories

A project is one main repo; **links** are secondary repos its threads may reach — Claude
Code's `--add-dir` made durable and cross-harness. Each link carries a label, an absolute
path, a one-line note telling the agent what the repo *is*, and an access level
(read / read & write).

**Project settings › Linked repositories** is the editor: a list of links (label, muted
path, note, `rw`/`ro` pill) with add via the FolderPicker (typing a path also works),
inline edit, and remove behind a confirm. It opens from the project card on Mission
Control ("Links · 2", or "Link a repo" when there are none) and from `⌘K`
("Manage linked repositories…", offered while a project is in scope).

**New thread**: when the project has links, the popover lists them as chips, all on at the
project's default access, each with a read / read+write toggle; a link the project shares
read-only cannot be widened. `thread.create.links` is sent only when the user changes
something — otherwise the thread inherits every project link.

**Thread**: the composer's pill row shows read-only chips `⧉ label rw|ro`; hover gives the
path and the note. A live thread's link set is fixed at creation.

**Workbench › Changes**: files a turn changed in a linked repo are grouped below the main
repo's under a `label — path` header, opened at their absolute path, with
"Revert linked changes" per group (`vcs.linkedRevert`).

**Settings** (route `/settings`): Core (General, Projects, Providers, Appearance, Keyboard) · Workflow (Inbox, Notifications, Git, Teams) · collapsible Advanced (Automations, Decisions, Glass box, Environments) · About. Advanced expands automatically while searching or when an Advanced section is deep-linked. A search box filters sections and jumps to a row. Sections: General (follow-up default,
usage-limit policy, continue after restart, title instructions) · Projects (live projects, where
clones go, per-project run) · Inbox (auto-settle, Working group, snooze options, text model) ·
Notifications · Providers (installed/logged-in/version, default model and mode, login hint that
opens the terminal, extra accounts and ACP agents) · Git (worktree default, merge-back defaults,
remote push and sync, generated messages) · Decisions (the TypeSafe Jev layer and its fallback) ·
Automations (scheduled and webhook tasks) · Teams · Appearance (theme, density, VS Code colour
theme, fonts, rail grouping) · Keyboard (the `lib/shortcuts.ts` registry, rebinding) · Environments
(this machine, pairing, other machines, relay) · Glass box (status-bar limits, harness logs,
Antigravity limits). "Read Antigravity limits" is off by default; turning it on first shows a warning,
because Tide reads the limit by running `agy -p /usage` outside ACP, which Google has asked outside
tools not to do. When on, the Usage page's Limits card shows each Antigravity quota pool (for example
Gemini Models, Claude and GPT models) with its own 5-hour and weekly rows, read only when Refresh is
pressed. While it is off and Antigravity has no limit, the card offers a "Read Antigravity limits…" link
to this setting.

Server-backed sections (the per-environment ones, with a "Settings of <machine>" picker when several
machines are connected, and Keyboard) wait for that machine's `settings.get`: until it answers the
groups are dimmed and inert under a quiet "Loading settings…" line; a failed load shows the error
with Retry. `patchServerSettings` refuses with a toast ("Settings are still loading") rather than
send a patch whose list fields (`teams`, `providerInstances`, `keybindings`) would replace the
server's. Appearance, Notifications and About are local to the browser and stay usable while the
server is unreachable.

## Connection states

The primary machine's connection decides what covers the app; nothing else does.

| State | What renders |
|---|---|
| Never connected in this page, 8 s after load | Full screen "Could not reach the Tide server" (URL, token hint, Retry, Copy report); lifts by itself when the connection opens |
| Token refused (`unauthorized`, terminal) | Full screen "The server refused this device" at once (pair again, or a valid `?token=`); "Continue without a connection" leaves a quiet line at the top |
| Was connected, now dropped | No overlay. After 2 s, one floating pill under the top bar: "Reconnecting…", time down, **Retry now** (re-walks the routes, skipping the backoff). Desktop and phone alike; gone when the connection is back |
| Connected, first snapshot not landed | Skeleton rows in Mission Control, the rail, All threads, the phone inbox and an experts deep link. First-run content ("Add a repository", the Getting started checklist, "No threads yet", "This experts session is gone") appears only once the server has answered and the model is truly empty |

**Sending while offline.** Commands are not queued across a drop (calls reject while a machine is
offline), so nothing pretends to send. While the thread's machine is not connected the composer keeps
the text, disables Send and Stop and says "Not connected to the server. Sending resumes when it
reconnects; your text stays here." Approval and question buttons, secret Provide / Decline and the
new-thread dialog's Create are disabled with the reason as their tooltip.

**Limited access (R19).** On a machine where this device is `limited` (`server.info.access`; absent
means the owner, never restricted) whatever the server would refuse is disabled with the reason
"This device has limited access. Turn on Full access for it on <machine>." as tooltip or inline hint:
New terminal, Open in terminal and the header's Terminal button, Save and the file tree's create /
rename / delete, Add project and project actions (rename, icon, title instructions, archive, restore),
the linked-repositories dialog's Add / Edit / Remove (the list stays readable), Revert linked changes,
Pull on another machine's checkout (and no "Pull <base> here" on a merge toast), Start / Stop / Rescan
of the run stack, Update harnesses, automations create / edit / delete, and the Full access option in
every permissions picker. Open in VS Code / Cursor skips the server's opener and hands the URL over in
the browser. Server-backed Settings pages and the project run settings render read-only (inert) under
a "Read-only." notice. The machine card notes it too. The level is re-read from `server.info` every
30 s, at once when a call is answered `forbidden`, and when the window regains focus or visibility,
so turning Full access on at the machine needs no reload.

**Another machine offline.** Its threads stay in the merged view with their last known state. Rail rows
are muted (tooltip "<machine> is offline"); the thread header carries a "<machine> is offline" pill;
the composer says the same and disables Send.

## States per thread (status glyph)

`○ idle` · `● running` (pulsing) · `◉ working in background` (the turn settled, its sub-agents still
run; slower breathing) · `◐ needs you` (approval / question / plan ready) ·
`✕ error` · `⏸ interrupted` · `✓ PR merged` · `⛔ limited` (usage window exhausted; the header badge
and the Limited section show it, the status column has no glyph) · `snoozed` (hidden until its time;
only in the collapsed Snoozed section, no glyph). Rail sorts needs-you first within a project.

**Limited, in three phases** (rail live line, header chip, `Limited` badge and section use the same words;
a 30 s ticker moves them, since the reset passing is no event):

| Phase | Words | Policy `manual` | Policy `reset` |
|---|---|---|---|
| `waiting` (reset ahead) | `Waiting for limit reset · in 3h` | waits | resumes at reset |
| `ready` (reset passed, or the window reported open) | `Limit reset, continue?` / `Resuming` | Inbox row "needs you" with **Continue**; one notification | server resumes it |
| `unknown` (no reset time, nothing heard) | `Limited · reset unknown` | waits | server probes |

**Usage quota** (project or thread; absent quota renders nothing):

| State | What renders |
|---|---|
| measuring (just set, not measured) | grey meter, `quota · measuring` |
| ok / warning / exceeded | meter on the project card and totals (`--st-ok` / `--st-needs` / `--st-error`), figures in the tooltip; one notification at warning and at exceeded per window |
| holding (exceeded, `Hold new turns`, not lifted) | header chip `Held by quota`; composer send off with a block `Project quota reached (≈ 31% of the weekly window, cap 30%) · resets in 2d` + Lift until reset · Edit quota; queued turns `Held by quota` (`Held until the limit resets` when limited); Mission Control row `Held by quota · N threads`; Open in terminal stays |

## Design language

### Tokens (`styles/tokens.css`, dark default, light via `prefers-color-scheme` / `[data-theme]`)

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#0b0d10` | `#eef1f5` | thread column, Mission Control, page |
| `--surface` | `#13161b` | `#ffffff` | rail, top bar, status bar, composer, cards |
| `--surface-2` | `#1b2028` | `#f3f5f8` | hover, inline fields, neutral chips |
| `--surface-raised` | `#232934` | `#ffffff` + border | selected row, popovers, menus, dialogs, composer box |
| `--border` / `--border-strong` | `#272d37` / `#38404d` | `#d5dbe5` / `#b7c0ce` | hairline dividers / controls and raised surfaces |
| `--text` / `--text-2` / `--muted` | `#e6e9ef` / `#b3bac7` / `#8b93a3` | `#131722` / `#3d4555` / `#6a7285` | content / section headers and secondary text / hints |
| `--accent`, `--accent-soft`, `--on-accent` | `#5b9dff`, 16%, `#fff` | `#2f6fe0`, 12%, `#fff` | one hue; fill only for the primary action |
| `--st-running/needs/error/ok/limited/idle/interrupted` + `-soft` | blue / amber `#f2a93b` / red / green / violet `#a78bfa` / grey / orange `#e0794f`; soft = 14-16% tint | darker variants for contrast; soft = 11-15% tint | the one status language: glyphs, chips, row tints |

Light separates surfaces with borders (raised is white plus `--border-strong`), dark with tone steps.
Radii 4/6/10; spacing 4-grid. `--shadow-pop` is the only shadow, and only on popovers.
`--fs-xs` + `--fw-semibold` + `letter-spacing: .06em` (uppercase, `--text-2`) is the section header
(`--fs-section/--fw-section/--ls-section` are aliases); **no text is smaller than 11px**.

### Shape rules: state, setting and action never share a capsule

- **State (read-only)** = `Pill` / the header state chip: borderless, fully rounded, sentence case, `--st-*-soft`
  background with the matching text colour (`tone="running|needs|ok|error|limited|interrupted|idle|accent|muted"`).
  It is never clickable. Providers, phases, counts and PR/merge labels are Pills.
- **Setting** = `Select` trigger (`variant="pill"`, 22px, 4px radius, `--border-strong`, caption + value + chevron;
  the composer slots carry the caption) and the Build | Plan / Steer | Queue segmented toggles (same 4px radius).
- **Action** = `Button`: `primary` (accent fill, `--on-accent` text; at most one per surface: Send, Create thread,
  Add repository), `ghost` (outlined), `quiet`, `link`, `danger` (outline) and `quietDanger`
  (composer Stop).
- Layout: thread column on `--bg`; rail, top bar, composer on `--surface`; the composer's text box, the selected
  row and every popover on `--surface-raised`.

### General

- Dark default (settings default is `dark`, stamped pre-paint by an inline script in `index.html`), light via
  `prefers-color-scheme` when the user picks System, or an explicit toggle.
- Type: system UI stack, `--fs-base` (13px); monospace for paths, commands, diffs. Titles and selected states use
  weight 500-600; metadata is `--fs-sm` `--muted`. Full scale under "Visual system".
- Flat surfaces, hairline borders, no nested cards, no shadows except popovers.
- Motion only for state: streaming caret and fade, live shimmer, drawer slide. Rules under "Motion".
- Density: rows 28px in rail/lists, 24px activity lines, 32px thread header.

## Visual system

### Type scale

Every `font-size` is a token; `styles/tokens.test.ts` fails on a `px` literal anywhere but `tokens.css`.

| Token | Size | Role |
|---|---|---|
| `--fs-xs` | 11px | group/section labels (uppercase, `--fw-semibold`, `letter-spacing: .06em`); monospace inline content (paths, diffs, code, branch names), which reads a size larger than sans |
| `--fs-sm` | 12px | meta: times, durations, pills, help text, status bar, small buttons |
| `--fs-base` | 13px | body, rows, inputs, card titles (`--font-size-base` is an alias) |
| `--fs-md` | 14px | page section titles; phone body text |
| `--fs-lg` | 18px | page titles, the wordmark |
| `--fs-display` | 28px | one-off display: a pairing code, the phone back chevron |
| `--fs-touch-input` | 16px | phone inputs only (iOS zooms the page below 16px) |

Line height `--lh-body: 1.45` for text, `--lh-tight: 1.2` for titles and single-line chips. Weights
`--fw-regular: 400`, `--fw-medium: 500` (titles, selected rows), `--fw-semibold: 600` (section labels, page titles).

### Spacing and measure

4-grid: `--sp-1..7` = 4, 8, 12, 16, 24, 32, 48. Rows: `--row-h: 28px` (rail, lists), `--row-h-nav: 32px`
(settings nav, icon strip), `--activity-h: 24px` (stream lines). Settings and prose pages cap content at
`--measure: 720px`.

### Surfaces and elevation

`--bg < --surface < --surface-2 < --surface-raised` (table above). Hover on a row or quiet control is
`--surface-hover` (4% white in dark, 4% slate in light), laid over whatever surface the row sits on.
`--shadow-pop` stays reserved for popovers, menus and dialogs.

### Selection and focus

- Selected row: `--selection` background (accent at 10%) plus a 2px `--selection-bar` (accent) on the
  leading edge. Never a filled accent row.
- Keyboard focus: `--focus-ring` (2px `--bg` gap, then 2px accent) as a `box-shadow` on every interactive
  element (`button`, `[role=button]`, `a`, `input`, `select`, `textarea`, `[tabindex]`) via `:focus-visible`
  in `global.css`. A control keeps its own radius; bare ones get `--radius-sm`. No focus ring on mouse click.

### Icons

- `components/ui/Icon.tsx`: `<Icon name="inbox" />`, inline SVG, 24×24 viewBox drawn at 16px (12px inside
  dense text), `currentColor` stroke 1.75, round caps and joins, no fill. Path data lives in `icons.ts`.
- Decorative by default (`aria-hidden`); pass `label` when the icon is the only content of a control
  (`role="img"` + `aria-label`), or label the button itself.
- UI chrome (toggles, menus, close, nav, attachment chips) uses icons, never Unicode glyphs (`▸ ▾ ⋯ ✕ ⚙`).
  The turn footer's token arrows are data and stay text; tool lines mark ok / failed with the `check` / `close` icons.

## Motion

- Durations `--dur-fast: 120ms` (hover, small fades, tail words) and `--dur: 200ms` (drawers, popovers,
  panels), easing `--ease: cubic-bezier(0.2, 0, 0, 1)`. Under `prefers-reduced-motion: reduce` both are 0ms.
- Motion only reports state; nothing loops unless work is in progress.
- **Live shimmer** (`thread/LiveLabel`): a label for work that is happening (a running tool call's name,
  "Thinking…" before the first answer text) is drawn `--muted`, and a 4.5rem window of the same text in
  `--text`, masked soft at both edges, sweeps left to right in 2.2s with `steps(30)`, forever. The window
  moves with `left`; the copy inside counter-translates by the same amount so its glyphs sit on the muted
  ones. The bright copy comes from a CSS `attr()`, so the text exists once in the DOM. It replaces the old
  opacity pulse.
- **Pause off screen:** every loop reads `animation-play-state: var(--visible-animation-state)`.
  `lib/visibleAnimation.ts` sets it to `running` only while the element intersects the viewport, the tab is
  visible, and neither reduced motion nor forced colours is on: one shared IntersectionObserver plus one
  `visibilitychange` listener, attached by ref callback (`ref={observeVisibleAnimation}`).
- **Streaming fade** (assistant replies, `MessageItem`): while a reply streams, its markdown carries
  `data-streaming` and each newly rendered block fades in once (opacity, 600ms ease-out, via
  `@starting-style`). The last 12 words of a plain paragraph line are held out of the markdown as spans keyed
  by their offset in the reply, so each new word fades in over `--dur-fast` and the text flows rather than
  popping per paragraph. The split is skipped (block fade only) inside an open code fence, when the last
  block is a list, quote, heading, table or indented, when the line has fewer than 4 words, and when the
  tail holds any markdown syntax. Words already on screen never fade again. A settled reply renders exactly
  as plain markdown: no attributes, no held-out tail, nothing replays.
- **Caret:** a 2px `--accent` bar that breathes (opacity 0.35 to 1, 1.2s ease-in-out); static under
  reduced motion.
- **Scroll:** the stream never animates its own scrolling. Following the end and restoring a thread's
  position both jump before paint (`useStreamScroll`), and native scroll anchoring is off
  (`overflow-anchor: none`) because the hook anchors by hand.
- **Live title:** while the thread works — a running turn, or `◉ Working · N agents in background` — the
  header title is a `LiveLabel` (muted title, sweeping window), capped at 64 characters because the shimmer
  cannot ellipsize. It stops the moment the thread is idle, limited, interrupting or errored. Under
  reduced motion the title is a static `--accent`. The rail row title does not shimmer: its live line
  already does, and two stacked sweeps read as noise.
- Reduced motion / forced colours: no shimmer window (the muted label alone), no fades, static caret.

## Component inventory (apps/web/src/components)

`shell/` TopBar, Strip, Rail (RailHeader, ProjectChips, RailGroups, RailThreadRow, RailSearch, RailEmpty), StatusBar, SplitPane, FocusModeSwitch, BootGate, ReconnectBanner · `mission/` MissionControl, Inbox, ProjectCard, ProjectLinks ·
`thread/` ThreadHeader, ThreadLinkChips, Stream, MessageItem, ActivityRow, ActivityGroup, ApprovalCard,
UserInputCard, PlanCard, PlanProgress, Composer, MentionPicker · `workbench/` Workbench,
ChangesTab, DiffView, FileTab (Monaco), FileTree, TerminalDrawer · `experts/` Board, ExpertCard,
FindingsFeed · `settings/` … · `ui/` Button, Pill, Select, Checkbox/Radio (`Choice`), Menu,
Popover, Dialog, Toast, Kbd, Skeleton.

`Select` is one custom listbox (portalled, `position: fixed`, viewport-clamped via
`ui/useAnchoredPanel.ts`, which `Popover` and `Menu` share) — never a native `<select>`.
Two looks: `variant="pill"` (default, 22px, 4px radius, `size="sm"`) for the top bar and composer
settings, `variant="field"` (28px, full width, `size="md"`) for dialogs and settings rows.
It grows a filter box when `searchable` or past eight options, and takes `description`,
`group`, `icon`, `disabled` + `title` per option. `Checkbox`/`Radio` replace bare
`<input type=checkbox|radio>` everywhere.

`shell/ThemeToggle` sits in the top bar's right cluster, `FocusModeSwitch` beside the bar; the top row carries
`data-tauri-drag-region` and `<html data-desktop="mac|win|linux">` reserves the
traffic-light inset.

## Keyboard map

The registry is `lib/shortcuts.ts` (`SHORTCUTS`): `handleShortcut` dispatches from it and
Settings › Keyboard renders it, so this list follows it. Entries a surface owns (composer, cards,
Monaco, the rail) are listed there without a handler and cannot be rebound.

- **Navigation:** `⌘K` palette · `⌘N` new thread (browser tab: `⌥N`) · `⌘⇧X` new Experts session ·
  `⌘0` Mission Control · `⌘,` Settings · `Esc` closes the topmost dialog, Settings or the Experts board.
- **View:** `⌘1/2/3` focus modes (thread / split / workbench) · `⌘B` rail · `⌘⇧L` toggle light/dark.
- **Thread (composer):** `↵` / `⌘↵` send and stay (while a turn runs: in the selected follow-up mode) ·
  `⌘⇧↵` idle: send in the background (back to Mission Control); running: as `↵` · `⌥↵` while running:
  the other follow-up mode (Steer ↔ Queue) · `⇧↵` newline · `Esc` stop the running turn (composer
  focused) · `⌘⇧S` stash the draft / apply the latest stash · `⌘⇧R` cycle reasoning effort ·
  `y`/`n` approve/deny the focused card · `/` at the start of a line: slash commands + skills of the
  thread's harness · `@` mention a worktree file.
- **Workbench:** `` ⌘` `` terminal drawer (from Thread focus it widens to Split) · `⌘P` open file in
  worktree · `⌘⇧F` search in worktree · `⌘⇧E` toggle file tree · `⌘⇧B` run stack / open run panel · `⌘W` close tab (browser tab: `⌥W`) ·
  `⌘S` save · `⌘⇧D` unified/split diff · `[` `]` previous/next turn.
- **Rail:** the single keys below, and `⌘Z` undo the last settle (outside text fields, while its toast
  is up or the rail/thread has focus).

**Esc and focus (`lib/useEscape`, `ui/Dialog`).** Overlays register on one Esc stack and only the
topmost answers, so one Esc closes one layer (a dialog over Settings closes alone; a popover or menu
opened over a layer closes first). In a text field, select or contenteditable the first Esc leaves
the field (a settings text field also drops its uncommitted edit) and the next Esc closes; the ⌘K
palette, whose field is the dialog, closes at once. A handler that already took the key (an open
listbox, an inline rename) wins. Dialogs are `aria-modal`, labelled by their heading; focus moves
inside on open (an `autoFocus` field, else the panel; `ConfirmDialog` starts on its confirm button, or
on Cancel when destructive), Tab/⇧Tab cycle inside, and focus returns to the opener on close.
Resize handles (split, file tree, rail, terminal drawer) are focusable separators with an accent focus
ring: `←`/`→` move 16px (the drawer: `↑` grows it, `↓` shrinks it), `Home`/`End` jump to the
minimum/maximum (`lib/useSeparatorKeys`).

Go-to chords (two bare keys in sequence, `g` then a letter within 1 s; never while a text field has
focus; rebindable to any `g x` in Settings › Keyboard, ids `goto.*` in `lib/shortcuts.ts`): `g m` Mission Control ·
`g t` the selected thread, else the most recent · `g p` pull requests · `g u` usage · `g s` settings ·
`g c` Changes (opens Split focus + the Changes tab). The chord matcher (`lib/chords.ts`) runs in the capture
phase, so the second key never reaches the rail's single-key handler. A bare key that equals a chord's first
key (`g`) is flagged as a conflict.

Rail keys (single keys, never while a text field has focus; rebindable through
`UserSettings.keybindings`, ids in `lib/keybindings.ts` `RAIL_BINDINGS`): `/` search (`rail.search`) ·
`j`/`k` next/previous row (`rail.next`, `rail.prev`) · `↵` open (`rail.open`) · `e` settle / unsettle
(`rail.settle`) · `s` snooze menu (`rail.snooze`) · `m` merge back (`rail.merge`) · `x` toggle selection
(`rail.select`) · `Esc` clears the search, then the selection. Settings › Keyboard accepts a bare key when
rebinding a rail entry (other entries still need ⌘/Ctrl/⌥).
