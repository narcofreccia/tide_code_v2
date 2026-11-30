# Remote: how a client reaches an environment

An *environment* is one machine running `tide-server`. A client (web, desktop, mobile) keeps
one connection per environment and merges their read models; nothing is shared between
servers. This page covers what one server exposes and how a client gets in.

## Running headless

```sh
tide serve [--host 0.0.0.0] [--port 3777] [--data <dir>] [--name <machine name>] [--web <dir>] [--log <file>]
           [--tls-cert <cert.pem> --tls-key <key.pem>]
tide pair [--port <n>] [--host <h>] [--no-qr]
tide doctor [--port <n>]
tide triage [--issue] [--no-agent] [--port <n>]
tide service install [serve flags] | uninstall | status
tide update [--check] [--yes]
tide token rotate
tide --version
```

- `tide triage` writes `<TIDE_HOME>/triage/<time>.md` (doctor checks, version/OS/node, binary path, last 200 log lines, settings.json; bearer token, `decisions.apiKey`, `sk-`/`ghp_`-style strings redacted). It never launches an agent: it prints `claude "Read <file> and help me fix Tide on this machine"` to paste, or with `--issue` a GitHub issue body.
- `tide serve` binds every interface by default. The no-subcommand form (desktop sidecar,
  `pnpm dev`) stays on `127.0.0.1`.
- On start it prints the environment id, the name, one `http://<ip>:<port>` line per routable
  IPv4 address, and one pairing code. It writes `<TIDE_HOME>/runtime.json` (`pid`, `host`,
  `port`) so `tide pair` and `tide doctor` find the port; the file is removed on shutdown.
- One server per `TIDE_HOME`. Before opening the event store, `serve` takes
  `<TIDE_HOME>/server.lock` (`pid`, `port`, `startedAt`, `version`, then `environmentId` once it
  listens; created with an exclusive open). If the holder's pid is alive and
  `GET 127.0.0.1:<port>/health` answers within 1 s with this home's environment id, the new
  server prints who holds it and exits with code **75** (`HOME_IN_USE_EXIT_CODE`,
  `apps/server/src/homeLock.ts`). A dead pid, a recycled pid or a holder that does not answer
  counts as stale and is taken over. The lock is removed on exit only while it still names this
  pid. Consequence: `pnpm dev` (:3777) and the installed app cannot both run on `~/.tide`; point
  one of them at another `TIDE_HOME`. Two engines on one store settle each other's turns, so
  this refusal is deliberate. `--mcp`, `pair`, `doctor`, `triage` and `service` never take it.
- `TIDE_PARENT_PID=<pid>` (set by the desktop shell) makes the server watch that process every
  2 s and shut down gracefully, as on SIGTERM, once it is gone (`process.kill(pid, 0)` fails, or
  under node `process.ppid` changes; bun caches `ppid`, so there only the pid probe applies).
  The variable is removed from the server's env at start so harness processes do not inherit it.
- `--name` stores the machine name in `settings.environment.name` (default: the hostname).
- `--log <file>` mirrors console output to that file, rotated at 5 MB, keeping 3 files.
- `tide service install` writes `~/Library/LaunchAgents/com.tide.server.plist` (macOS,
  `launchctl bootstrap gui/<uid>`) or `~/.config/systemd/user/tide-server.service`
  (Linux, `systemctl --user enable --now`). The service runs the same binary as
  `serve --log <TIDE_HOME>/logs/server.log` with the installing shell's `PATH`, so the
  harness CLIs resolve, and `TIDE_HOME` when it was set. On Linux, `loginctl enable-linger`
  keeps it running after logout.
- The MCP server handed to provider sessions always dials loopback
  (`ws://127.0.0.1:<port>/ws`, `wss://` with a certificate), whatever the bind address.

## Headless install

A machine without the desktop app runs the bun-compiled `tide-server` plus the `web/`
folder beside it (the server serves `<binaryDir>/web`). Both come from the release bucket:

```sh
BASE=https://pub-7b3e5bbd605d43adbeb4601a962d84bd.r2.dev/tidecode
TRIPLE=aarch64-apple-darwin          # or x86_64-unknown-linux-gnu, once published
mkdir -p ~/.local/bin && cd ~/.local/bin
curl -fsSLO "$BASE/server/$TRIPLE/tide-server.tar.gz" && curl -fsSLO "$BASE/server/$TRIPLE/tide-server.tar.gz.sha256"
curl -fsSLO "$BASE/web/web.tar.gz" && curl -fsSLO "$BASE/web/web.tar.gz.sha256"
shasum -a 256 -c tide-server.tar.gz.sha256 web.tar.gz.sha256   # sha256sum -c on Linux
tar -xzf tide-server.tar.gz && tar -xzf web.tar.gz           # -> tide-server, web/
rm tide-server.tar.gz* web.tar.gz*
tide-server service install --host 0.0.0.0
tide-server pair
```

On Windows the triple is `x86_64-pc-windows-msvc` (`tide-server.tar.gz` under
`server/x86_64-pc-windows-msvc/`; `publish_windows.sh` uploads it and merges the manifest key
`server[x86_64-pc-windows-msvc]` together with the installer). The tarballs appear with the next
release; until then the manifest has no `server`/`web` keys (layout: `docs/RELEASING.md`). The mac
and Windows release scripts build them; Linux needs the same step in the Linux publish path.

### `tide update`

`tide-server update` reads `<base>/latest.json` (`TIDE_UPDATE_BASE` overrides the base) and
compares its `version` with the running one; it prints `Tide x.y.z → a.b.c` and the
manifest `notes`. `--check` stops there (exit 0, also when up to date). Then:

- a source checkout (not compiled) prints `dev checkout: git pull && pnpm install`;
- a binary inside a desktop install (`*.app/Contents/MacOS/`, or next to `Tide.exe` /
  `tide-desktop`) is left to the app: "update from the app (Settings › About)";
- no `server[<rust-triple>]` entry at the manifest's version: "no headless artifact for
  this platform yet".

Otherwise it prints the plan and asks `y/N` (`--yes` skips it; without a TTY and without
`--yes` it cancels with exit 1). It downloads both tarballs to
`<TIDE_HOME>/updates/<version>/`, checks each `sha256` from the manifest, extracts them with
`tar -xzf`, then swaps: the binary moves to `tide-server.old` and the new one takes its
place (mode 755); `web/` is replaced the same way. The new binary must answer `--version`
with the new version, or both are rolled back. On any failure the old files are restored
and the staged downloads stay for inspection; on success the stage is removed and
`tide-server.old` is kept for a manual rollback. With a service installed it restarts it
(`launchctl kickstart -k gui/<uid>/com.tide.server`, `systemctl --user restart
tide-server.service`); otherwise it says `restart tide-server to use a.b.c`. Code:
`apps/server/src/cli/update.ts`.

## HTTP routes (`apps/server/src/rpc/http.ts`)

| Route | Auth | CORS | Answer |
|---|---|---|---|
| `GET /health` | none | trusted origins | `{ok, environmentId, version}` |
| `GET /api/env` | none | trusted origins | `EnvProbe {environmentId, name, version, protocol}` |
| `POST /api/auth/pair` `{code, name?}` | pairing code + Origin rule | trusted origins | `PairResponse {environmentId, name, token, clientId, access}` (a per-device token at the level the code was issued with); 400 bad body, 401 wrong/expired/used code, 403 untrusted Origin, 429 rate-limited (`Retry-After: 60`) |
| `POST /api/auth/ws-ticket` | `Authorization: Bearer <master or live device token>` | echoes any Origin | `{ticket, expiresAt}` (single use, 5 min) |
| `POST /hook/<hookId>` | hook id, optional HMAC, Origin rule | none | fires a webhook task, see below; 403 untrusted Origin |
| `GET /pair` | none | none | static explainer that reads `#token=` from the fragment |
| `GET /ws` (upgrade) | `wsTicket`, `agentToken`, or `token` (master, `--dev` only) | n/a | the RPC socket |
| anything else, GET | none | none | the web client, or a pairing-instructions page at `/` |

Every request, HTTP and WebSocket upgrade alike, first passes the Host check, then the routes
apply their Origin and CORS rules. Code: `apps/server/src/rpc/hostOrigin.ts`.

**Host check (DNS rebinding).** A rebinding page keeps its own name while that name starts
resolving to this machine, so the browser sends `Host: evil.example`. The server answers only to:
IP literals (any: a page cannot make the browser send an IP-literal Host without its URL being
that IP, which is an ordinary cross-origin request), `localhost` and `*.localhost`, the machine's
hostname, `<hostname>.local`, the mDNS host name (`tide-<id>.local`), and the names in
`TIDE_ALLOWED_HOSTS` (comma-separated, ports ignored, `*` turns the check off). Anything else gets
`421` with a one-line text body naming `TIDE_ALLOWED_HOSTS`; an upgrade gets the same `421` before
the handshake. A request without a Host header (HTTP/1.0 tools) passes. Reaching a server by a DNS
name (a Tailscale MagicDNS name, a reverse proxy) needs that name in `TIDE_ALLOWED_HOSTS`.

**Origin rule.** Token-bearing requests are not origin-checked: legitimate clients live on many
origins (another machine's dev server, its Tauri shell, the page its own tide-server serves), and
the bearer token is the guard. The two unauthenticated routes that change state,
`POST /api/auth/pair` and `POST /hook/<id>`, refuse (403 `forbidden`) a browser request from a page
that could be on the public web:

| Origin | Verdict |
|---|---|
| none (curl, the CLI, webhook senders, tide-mcp) | accepted |
| `null`, unparseable | refused (a sandboxed iframe on any site sends `null`) |
| a non-http(s) scheme (`tauri://localhost`, app schemes) | accepted: a web page cannot have one |
| http(s) with host `localhost`, `*.localhost` (also `tauri.localhost`), a loopback, private (RFC 1918), link-local or CGNAT/Tailscale (100.64/10) IP, an IPv6 ULA or link-local IP, a `*.local` name, a single-label name | accepted: none is a public web page |
| the request's own Host (a page this server served), a `TIDE_ALLOWED_HOSTS` name, a `TIDE_CORS_ORIGINS` entry, the configured relay's origin | accepted |
| anything else (a public domain or public IP) | refused |

**CORS.** No route answers `Access-Control-Allow-Origin: *` any more. `/health`, `/api/env` and
`/api/auth/pair` echo the request's Origin (with `Vary: Origin`) only when the Origin rule accepts
it, so a public page can no longer read the probe of a LAN server. `/api/auth/ws-ticket` echoes any
Origin: the bearer token guards it. Preflights follow the route's rule. Relayed answers carry the
relay's own `*` (the relay replaces `access-control-*`).

**Constant-time compares.** Bearer tokens, the dev `?token=`, pairing codes and webhook
signatures go through `safeEqual` (`crypto.timingSafeEqual`). Tickets are 256-bit random
map keys.

## Pairing

1. On the server machine, `tide pair` reads the token from `<TIDE_HOME>/server.json` (being able
   to read that file is the proof of being local), gets a ticket over loopback, and calls
   `env.pairingCode`. `tide serve` prints one code at start; the Environments UI can call the
   same RPC on an environment it is already connected to.
2. The code is 6 digits, valid 5 minutes, single use, held in memory only (a restart forgets it).
   `urls` lists the `http://<lan-ip>:<port>` bases, the relay's client URL when the relay is
   connected, or `http://127.0.0.1:<port>` on a loopback bind.
3. `tide pair` prints a QR of `<first url>/#pair=<code>`. The code rides in the fragment, which
   browsers never send to the server. The page at that URL (the bundled web client, or the
   fallback page) can read it.
4. The client posts `{code, name?}` to `POST /api/auth/pair` on that base and stores the returned
   device token with the environment (`KnownEnvironment.token`, client-side only; see
   Per-device tokens).
5. To connect, the client exchanges the token for a ticket (`POST /api/auth/ws-ticket`) and opens
   `ws(s)://…/ws?wsTicket=<ticket>`.

Brute force: attempts are limited to 5 per minute per remote address, and after 20 wrong guesses
in total every outstanding code is burnt. Attempts that come through the relay arrive from
loopback; they share one bucket of 3 per minute (`RELAY_BUCKET`, see Relay). The attempts map
keeps at most 1024 addresses and evicts the least recent one past that.

## Discovery

A server bound beyond loopback advertises itself as `_tide._tcp` over mDNS, so other Tide
clients on the LAN can find it. The responder and browser are raw `node:dgram`
(`apps/server/src/rpc/mdns/`, no dependency): PTR/SRV/TXT/A records with TXT keys `envId`, `name`,
`version`, `protocol`, `port` (and `tls=1` when the server serves HTTPS; the browser then builds
`https://` URLs and sets `DiscoveredPeer.tls`), and a goodbye packet when the server stops. A loopback-only server
advertises nothing. A host whose socket cannot join the multicast group logs once and runs with
discovery off; `server.info.remote.discovery.advertising` says which.

`env.discover` browses for peers from an ephemeral port and returns what answered. Settings ›
Environments › Add machine shows them under "Found on your network"; picking one prefills the URL.
Discovery only locates a machine: pairing stays code-based, so being on the LAN grants nothing.
Verified on macOS with `dns-sd -B _tide._tcp` (add on start, remove on SIGTERM), including the
bun-compiled sidecar.

## Encrypting the connection

By default every connection between a device and a machine on the LAN is plain HTTP/WS: the
bearer token, the pairing exchange and all content can be read by anyone on the same network.
Tide mints no certificates of its own. Two ways to encrypt; the client labels every plain-HTTP
route to another machine "Not encrypted" (machine card, pairing panel, discovered machines).

### Tailscale (recommended)

On the machine running Tide:

```sh
tide serve --host 127.0.0.1         # loopback is enough: Tailscale connects from 127.0.0.1
tailscale serve --bg 3777           # HTTPS on https://<machine>.<tailnet>.ts.net, proxied to :3777
```

Then pair from the other device with `https://<machine>.<tailnet>.ts.net` and a code from
`tide pair`. Tailscale holds the certificate (enable HTTPS certificates for the tailnet in its
admin console) and the WireGuard tunnel encrypts the traffic as well. The Host rule
(`rpc/hostOrigin.ts`) already accepts this machine's own `*.ts.net` name when its first label is
the machine's hostname; if Tailscale knows the machine under another name, add it to
`TIDE_ALLOWED_HOSTS`. The `tailscale serve` syntax above is not verified here (no `tailscale`
binary on the machine this was written on); check `tailscale serve --help` for your version.
Note that through `tailscale serve` every client reaches the server from 127.0.0.1: see "What
loopback grants" below.

### Your own certificate

```sh
TIDE_TLS_CERT=/path/fullchain.pem TIDE_TLS_KEY=/path/key.pem tide serve
tide serve --tls-cert /path/fullchain.pem --tls-key /path/key.pem      # flags win over the variables
```

Both or neither: one without the other, an unreadable file, a file that is not PEM, a key that is
not the certificate's or an expired certificate stops the server at start with one sentence (paths
only, never key material). Encrypted keys are not supported. The server then listens with HTTPS
and WSS on its one port (no plain port next to it); `server.info.remote.tls` is `true`,
`lanUrls` are `wss://`, pairing URLs and the banner say `https://`. A certificate for a DNS name
needs that name in `TIDE_ALLOWED_HOSTS` (the Host rule) unless it is the machine's hostname.
`tide service install` passes serve flags through as given: use absolute paths there.

Local callers trust the configured certificate for their loopback calls without turning
verification off (`apps/server/src/loopback.ts`): `tide pair` and `tide doctor` find the
certificate path in `runtime.json` (`certPath`), the home lock probe in `server.lock`, the relay
client gets it in memory, and the Tide MCP child gets it as `TIDE_SERVER_CA`. The certificate is
added to the public roots as a trust anchor and, because a certificate for a DNS name does not
name 127.0.0.1, the hostname check also accepts that exact certificate (SHA-256 pin). Under Bun the
`ws` client and `WebSocket` take only the anchor (no hostname hook): there the chain decides.
The desktop sidecar and runs without a certificate are unchanged: plain HTTP on loopback.

A page loaded over HTTPS cannot open `ws://` to another machine (mixed content). When every
route to a machine is plain and the page is HTTPS, the machine card and the reconnect state say
so instead of the generic offline text. Loopback stays reachable from an HTTPS page.

### Who can read what

| Setup | Someone on the same network | The relay operator | Tailscale |
|---|---|---|---|
| Plain LAN (`http://<ip>:3777`) | everything: token, pairing code, content | n/a | n/a |
| Own certificate (`https://`) | nothing beyond the server's address and port | n/a | n/a |
| Tailscale (`tailscale serve`) | nothing (WireGuard + TLS) | n/a | not the content: TLS ends on your machine; Tailscale's coordination server sees which devices talk |
| Relay (`wss://relay`) | nothing, if the relay URL is `wss://` | everything: the relay ends TLS and forwards plain bytes to the machine | n/a |

The relay is encrypted in transit only, not end to end. On the machine itself the hop from
`tailscale serve` or the relay client to the server is loopback, and plain when the server has no
certificate.

### What loopback grants

`tailscale serve` and any reverse proxy connect from 127.0.0.1, so a peer address of loopback
must grant nothing. Checked in R19: owner rights come only from the master token (a ws ticket
bought with it, or `?token=` in `--dev`); `/api/auth/ws-ticket` checks the bearer only; CORS and
the pairing/webhook Origin rule look at the Origin header, not the peer; the Host rule looks at
the Host header; agent sockets need an agent token. The one place that reads the peer address is
pairing: the rate-limit bucket is the socket address, and `x-tide-relay: 1` from a loopback peer
(only while a relay is configured) moves an attempt into the shared relay bucket. Behind a proxy
every client therefore shares the loopback bucket (5 attempts a minute), and a forged
`x-tide-relay` header only moves the sender into the stricter relay bucket (3 a minute): both
narrow, neither grants. Forwarded-address headers (`X-Forwarded-For`, `Tailscale-User-*`) are
never read.

## Per-device tokens

`POST /api/auth/pair {code, name?}` mints a token for that device: 32 random bytes, of which only
the sha256 is stored, in `<TIDE_HOME>/clients.json` (mode 0600) with the device name and times.
The master token in `server.json` is never handed out by pairing.

- `ws-ticket` accepts the master token or a live device token; the ticket carries the `clientId`.
- Each ticket bought with a device token records `lastUsedAt` in `clients.json` (written at most once
  an hour per token). A token whose newest of `createdAt`, `lastSeenAt` and `lastUsedAt` is more than
  90 days old is rejected and removed, at load and on lookup. Files written before this field load
  unchanged.
- A raw `?token=` on the WebSocket stays master-only and works only with `--dev`.
- `env.clients.list` returns the paired devices; `env.clients.revoke {id}` removes one and closes
  its sockets with code 4401. The client shows "Pair again" for that machine, and the revoked
  token gets 401 from `ws-ticket`.
- Each token carries an access level, `limited` or `full` (see Device access levels).
- CLI: `tide pair --list` (with each device's access), `tide pair --revoke <id>`. The UI is
  Settings › Environments › This machine › Paired devices.
- `tide triage` never includes `clients.json` in its bundle.
- Devices paired before this change still hold the master token and do not appear in the list.

## Owner and paired devices

A socket is the **owner** when its ticket was bought with the master token (no `clientId`): the
local desktop shell, the local browser with the dev token, `tide pair`. A socket whose ticket came
from a device token is a **paired device**. The router runs one guard (`deviceGuard` in
`apps/server/src/rpc/env.ts`) before every handler; a refusal is the `forbidden` code with a
sentence saying where to do it instead.

| Call | Paired device |
|---|---|
| `env.pairingCode` | refused: only the owner lets new devices in |
| `env.clients.setAccess` | refused: only the owner changes a device's level |
| `env.clients.list` | answered with the device's own row only |
| `env.clients.revoke {id}` | allowed for its own id (unpair itself), refused for any other |
| `settings.set` with `relay` or `environment.lanBind` | refused: a device does not change how the machine is exposed; every other key stays writable |
| `server.info` | answered without `remote.pairingUrl` (it embeds the master token) |
| everything else | allowed for a `full` device; a `limited` device is held to the table below |

The web client knows which it holds from `KnownEnvironment.clientId` (set by pairing): on a device,
Settings › Environments › This machine hides "Pair another device" and "Reachable on the LAN", and
Paired devices becomes "This device" with only its own row. A `forbidden` answer hides the row
instead of showing an error.

This is a boundary for the management surface, not a sandbox. A `full` device has a shell on the
machine by design: it opens terminals (pty), browses the filesystem (`fs.browse`), creates
projects at any path and runs harnesses with the user's credentials, so it can read `server.json`
or `clients.json` like any local process. Pair a device with full access only if you would hand it
a logged-in terminal.

### Device access levels (R19)

| Level | May |
|---|---|
| `limited` (the default) | read (model, threads, `fs.read/list/search/watch`, diffs, commits, PRs, usage, run plans and status), chat (create/steer/queue turns, attachments, side chats, forks, threads created or switched to any mode except `full-access`), answer approvals, questions and secret cards, review and comment on PRs, merge back, publish, roll back to a checkpoint, archive and delete threads, team runs and Experts without `full-access` stages |
| `full` | all of the above plus terminals (`pty.*`, attach and list included: a terminal can show secrets), file writes (`fs.write/create/rename/delete`), `fs.browse`, `settings.set`, projects (create, init, ensure, update, archive, links, run stack), the run stack's start/stop/restart and profile/QUICKSTART writes, `env.updateHarnesses`, scheduled tasks and webhooks, opening anything on the host (`workspace.openExternal`, `thread.terminalCommand`), `vcs.pullBase`, `vcs.linkedRevert`, and the `full-access` runtime mode |

- A code is issued for one level and the token it mints keeps it: `env.pairingCode {access?}`
  defaults to `limited`, `tide pair` mints limited codes and `tide pair --full` full ones. The
  code printed by `tide serve` at start is limited.
- The owner changes a level with `env.clients.setAccess {id, access}`. The level is looked up on
  every call, so the change reaches the device's open sockets on their next call; nothing
  reconnects.
- `server.info.access` is the caller's own level; it is absent for the owner, who is never
  restricted. `env.clients.list` rows carry `access`.
- Rows in `clients.json` written before R19 have no `access` and keep `full`, the power they had.
  New rows are always written with an explicit level.
- The table is `apps/server/src/rpc/deviceAccess.ts`: every RPC method and every client command
  type is classified, typed so a new one does not compile until it is, and a test fails on any
  name missing from it. A name the table does not know is refused for a limited device. Any `mode`
  field equal to `full-access` anywhere in the params is refused too (thread create/update,
  `plan.implement`, team stages, tasks).
- Refusals are `forbidden` with "this device has limited access; turn on Full access for it on the
  machine itself".

What it does not do: a limited device can still start agent turns, and the agent runs commands
under the thread's own mode. A thread the owner set to `full-access` (or `auto`, or a mode whose
defaults come from the owner's settings) does whatever its harness allows when a limited device
sends it a prompt, and a limited device that approves a tool call has that call run. The level
narrows what a stolen device token can do directly; it is not a sandbox.
The transport on the LAN is plain HTTP and WebSocket: anyone who can watch the network sees
tickets and traffic. Use a network you trust, Tailscale, or the relay behind TLS.

## Mobile / Background Web Push

The server implements Web Push without dependencies: `node:crypto` creates VAPID keys and signs
RFC 8292 authorization, and encrypts payloads with `aes128gcm` (RFC 8291). It stores keys in
`<dataDir>/vapid.json` and subscriptions in `<dataDir>/push-subscriptions.json`, both mode 0600.
The `push.*` RPCs (public key, subscribe, unsubscribe, test) are available to paired `limited`
devices. `PushReactor` sends notices for pending approvals and questions, proposed plans, turn
errors, and usage limits; endpoints returning 404 or 410 are pruned.

The web app is installable as a PWA via `manifest.webmanifest`; `sw.js` displays push notices and
opens their thread when tapped. **Settings › Notifications** lets each device enable or disable
push notifications.

### `tide token rotate`

Writes a new master token to `<TIDE_HOME>/server.json` (every other field kept; 0600, through a temp
file and a rename) and prints what follows. A running server keeps the old token in memory until it
restarts; nothing is hot-swapped, and the command says so when `runtime.json` names a live pid.
After the restart the desktop shell reads the new token from `server.json` at boot, devices paired
with a code keep their device tokens, and clients holding the old master token (paired before
per-device tokens, or given the token by hand) must pair again. Code: `apps/server/src/cli/token.ts`.

## Desktop modes

The Tauri shell keeps its mode in `<TIDE_HOME>/shell.json`: `local` (spawn the sidecar, the
default), `attach`, or `remote`.

- **Attach.** When the sidecar exits with code 75 (another server already holds `TIDE_HOME`), the
  splash offers "Use that server". The shell reads `server.lock` / `server.json`, re-probes
  `/health`, opens that server, and falls back to spawning if it is gone.
- **Remote.** The splash can connect to another machine: URL + pairing code (device name "Tide
  desktop"). The shell opens the bundled app with `?server=&token=&remote=1`; the web boot then
  creates no local route and makes that machine the primary. Menu items switch between modes.
- **LAN worker.** `environment.lanBind` makes the sidecar bind `0.0.0.0` after a restart (so it
  advertises over mDNS and accepts pairing); the toggle is "Reachable on the LAN" under This
  machine. Dev builds never bind beyond loopback. The CSP `connect-src` allows `http:`/`https:` so
  the shell can reach other machines.

## Settings per machine

Per-environment settings sections (Environments, Git, Providers, Projects folder and the like) have
a "Settings of" picker that selects which connected machine the page reads and writes. The
composer and the rail keep using the primary environment's values.

## One repo on several machines

A project carries `Project.repo {key, cloneUrl, defaultBranch}`, detected from `origin` when the
project is created (`detectRepoIdentity`; `RepoBackfill` fills it in for older projects at
startup). The key is `normalizeRemoteUrl(origin)`, the same for https, ssh, scp and local
forms, so two machines holding clones of one repo share an identity.

**One repo, one entry.** The client groups projects by `repo.key`: one chip, one folder and one
card per repo, a machine tag on each clone. Mission Control shows `RepoMachines` rows per clone
with `vcs.baseStatus` (throttled fetch, ahead/behind the remote base, dirty) and a Pull button that
calls `vcs.pullBase` (fast-forward only; a conflict is refused).

**Run on.** With a repo identity and two or more connected machines, the new-thread dialog offers
"Run on <machine>". If that machine already has a clone it is reused; otherwise `project.ensure`
on that machine reuses a sibling clone, adopts an existing folder whose identity matches, or clones
`cloneUrl` (default branch, 600 s) into `environment.projectsDir` (default `~/tide-projects`; set
per machine under Settings › Environments). A foreign folder at the target is refused with
`conflict`; concurrent calls are deduped. The thread is created on that project with an explicit
`envId`. Linked repositories are not carried over.

**Branch handoff.**
- `git.pushThreadBranches` is `never`, `on-checkpoint` or `on-merge-request`. `on-checkpoint`
  pushes `tide/*` after each checkpoint (committed work only; a failure posts one muted info);
  `on-merge-request` pushes once when a merge is requested. Pushes never force.
- `git.syncBaseWithRemote` (on by default; `pushThreadBranches` defaults to `never`) fetches and
  fast-forwards the base before a local merge. The fetch has a 15 s timeout
  (`SYNC_FETCH_TIMEOUT_MS`). A base that is behind origin with a dirty checkout, or that diverged
  from origin, refuses the merge with that reason in `merge.report`. An unreachable origin (no
  answer, timeout, auth failure) does not refuse: the thread gets a "Base not synced" info row and
  the merge goes into the local base.
- `git.pushBaseAfterMerge` (off by default, independent of the sync) pushes the base to origin
  after a local merge. A push failure keeps the local merge and posts an error. With it off, a
  merge never publishes the base. The PR path (`gh pr`) skips the sync and the push.
- A merge runs on the thread's owner machine; the merge panel says where and, from that
  machine's settings, whether the base will be pushed. Only when it is does the toast offer
  "Pull <base> here" to fast-forward the clone you are looking at.
- With `git.generateMessages` on, the squash subject and the publish commit/PR text come from the
  text model (`generateCommitMessage`: `--stat` plus a 4 KB patch, 5 s), falling back to
  `tide: <title>`.

Limits: `tide_delegate` is local to the machine (no cross-machine delegation yet); an ssh
`cloneUrl` needs keys on the target machine; a pushed `tide/*` branch is not deleted on origin when
the local one is; the clone folder is the last path segment of the remote key (a bare `origin.git`
becomes `origin`).

## Windows

`tide service install` on Windows writes `<TIDE_HOME>\service.cmd` (the same `serve --log …`
command, with `PATH` and `TIDE_HOME`) and registers a per-user Task Scheduler task with
`schtasks /Create /SC ONLOGON`; the task is started right away (`/Run`); status, restart and uninstall go through
`schtasks /Query`, `/End` + `/Run` and `/End` + `/Delete`. `tide update` skips `chmod`, keeps the locked `tide-server.old` beside the
running exe, and restarts through the task. Process trees are stopped with `taskkill /T /F`. The
headless tarball is `server[x86_64-pc-windows-msvc]`. This path has not been run on a real Windows
machine.

## Webhooks

A scheduled task with `schedule: {kind: "webhook", hookId, secret?}` never fires on the clock.
`POST /hook/<hookId>`:

- body up to 64 KB (413 above);
- unknown, paused or deleted hook: 404;
- when the task has a `secret`, `X-Tide-Signature: sha256=<hex HMAC-SHA256 of the raw body>` must
  match, otherwise 401;
- dispatches `task.fire` with commandId `hook:<hookId>:<first 16 hex of sha256(body)>`, so a
  retried delivery of the same body is a receipt replay (200, no second run);
- the turn's prompt is the task prompt plus `Webhook payload:` and the body as a fenced block
  (cut at 8 KB, fenced with `json` when the content type says so);
- 200 `{ok, taskId, threadId, turnId}`.

`hookId` is 8–64 characters of `[A-Za-z0-9_-]` and unique across all live tasks on the server
(the URL names no project). The relay forwards hook calls through the same
`handleWebhook(deps, hookId, rawBody, headers)` in `apps/server/src/scheduling/webhooks.ts`.

## `server.info` and the fleet view

`server.info` adds `name`, `host {hostname, os, arch, cpus, cpuLoad (1-min load / cpus, 0..1),
memTotal, memFree, busyThreads (threads with a turn running or sub-agents working in the background, each once)}`, `harnesses [{kind, version?,
installed}]` for the bundled harnesses, `sshHost` (settings), and `relay {url, connected,
clientUrl?}` when the relay client reports state.

The two load numbers come from `apps/server/src/rpc/hostLoad.ts`. `memFree` is memory the OS can
reclaim, not `os.freemem()` (which on macOS ignores inactive, speculative and purgeable pages):
`vm_stat` (free + inactive + speculative + purgeable pages) on darwin, `MemAvailable` from
`/proc/meminfo` on Linux, `freemem()` elsewhere or on any failure, cached for 2 s. `cpuLoad` is
the busy share of `os.cpus()` times between two samples at least 1 s apart, taken lazily when
asked (no timer); the first call has no earlier sample and uses 1-min load average / cpus.

`env.updateHarnesses {kinds?}` runs each harness's own updater (`claude update`,
`npm i -g @openai/codex@latest`, `opencode upgrade`,
`npm i -g @earendil-works/pi-coding-agent@latest`), streams the output lines, re-reads the
harness status, and ends the stream with `{done: true, ok}`. A harness with a running thread
is skipped. One update runs at a time per server.

## Web client

`tide serve` serves a built web client from `--web <dir>`, else `<binaryDir>/web` (compiled
binary; `scripts/build-server-sidecar.sh --with-web` puts it there), else `apps/web/dist` in a
source checkout. Unknown paths without an extension get `index.html` (client routes survive a
reload); missing `/assets/*` files are 404; `index.html` is `no-cache`, hashed assets are
immutable. No directory listings, no paths outside the root.

## Relay

A server behind NAT can dial out to a self-hosted relay (`settings.relay`). See
[`relay.md`](./relay.md).
