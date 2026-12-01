# MCP servers

Status: as built (2026-12-01). Sources: `packages/contracts/src/mcp.ts`, `settings.ts` (`mcpServers`), `driver.ts`
(`McpServerSpec`, `caps.mcpHttp`), `rpc.ts` (`mcp.harness.list`) and the driver attach points named
below.

## 1. What it is

Settings › MCP servers is one list of MCP servers. Tide gives every harness session the servers
on that list, on top of the harness's own MCP config. The harness still loads its own servers
too. Tide never writes a harness's config files (`~/.claude.json`, `.mcp.json`, Codex
`config.toml`, `opencode.json`, pi's `mcp.json`).

Tide's own server, `tide`, is always attached. It carries the Experts board tools and
`tide_delegate`. Its names are reserved: a user server may not be called `tide` or `tide-direct`
(`MCP_RESERVED_NAMES`). Codex also uses `tide-direct` for the direct-exposed subset of the same
tools.

## 2. Data model

`McpServerConfig` (`packages/contracts/src/mcp.ts`):

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string, `^[A-Za-z0-9_-]{1,64}$` | Unique in the list. Used in tool ids (`mcp__<name>__<tool>`). |
| `enabled` | boolean | `false` keeps the entry and gives it to no session. |
| `transport` | `stdio` or `http` | Chooses which of `command`/`args` or `url` is used. |
| `command` | string, optional | stdio: the program. Required for a stdio server to be given. |
| `args` | string[], optional | stdio: the arguments. |
| `url` | string, optional | http (streamable HTTP): the endpoint. Required for an http server to be given. |
| `env` | record, optional | Environment for a stdio server. |
| `headers` | record, optional | Headers for an http server. |
| `offFor` | provider kinds, optional | Harnesses this server is not given to. Absent means every harness. |
| `projects` | project ids, optional | Projects this server is limited to. Absent means every project. |
| `note` | string, max 300, optional | Free text for the Settings row. |

`mcpServersFor(list, { provider, projectId })` is the pure filter. It keeps an entry when it is
enabled, not in `offFor` for the provider, in `projects` (or `projects` is absent), and has the
field its transport needs. List order is kept.

Scopes:

- **All projects.** No `projects` field.
- **Listed projects.** `projects` holds the project ids. Other projects do not get the server.
- **Per harness.** `offFor` lists the provider kinds that do not get the server. This is the
  opt-out for one harness.

Storage. The list lives in `mcpServers` in `<TIDE_HOME>/settings.json`. The file is written with
mode 0600. The `settings.set` patch replaces the whole list.

Values in `env` and `headers` come in two forms:

- **Literal.** The value is stored in `settings.json`. Clients never receive it. The server
  returns `MCP_REDACTED` (`"••••••"`) in its place. A `settings.set` that sends `MCP_REDACTED`
  for the same server name and key keeps the stored value.
- **`${NAME}`.** The value is a reference. It is not secret, so it is returned as written. The
  server resolves it from its own environment when a session opens. If the variable is unset,
  the server is skipped for that session and an info activity says so
  (`apps/server/src/mcp/userServers.ts`). A value made only of references, optionally after
  `Bearer`/`Basic`/`Token`, counts as a reference. `${NAME}` also works in `args`, but args are on
  the harness's command line (visible in `ps`): put secrets in `env` or `headers`.

Driver specs are resolved. `McpServerSpec` (`driver.ts`) is either a stdio spec (`command`,
`args?`, `env?`) or an http spec (`url`, `headers?`). It holds no `${NAME}` left. A driver that
cannot deliver a spec skips it with an info activity. It never skips one silently.

## 3. Delivery per harness

`OpenSessionOptions.mcpServers` carries the resolved list to each driver. The server builds it
from the user list (`userMcpSpecs` in `apps/server/src/mcp/userServers.ts`, through
`mcpServersFor`), followed by Tide's own servers (`this.#mcp?.serversFor(thread.id)` in
`apps/server/src/provider/sessions.ts`). A user server named like one of Tide's is skipped. Skipped
servers become info activities on the opening turn.

| Harness | stdio | http | How it is injected | Where secrets go |
| --- | --- | --- | --- | --- |
| Claude | yes | yes | Claude Agent SDK `mcpServers` option: `{type: "stdio", command, args, env}` or `{type: "http", url, headers}` (shape checked against SDK 0.3.296). | `env` / `headers` in the SDK options. Not on argv. |
| Codex | yes | yes | http: `-c mcp_servers.<name>.url=…`; `Authorization: Bearer x` becomes `bearer_token_env_var`, other headers `env_http_headers={"H"="VAR"}` (keys checked with codex-cli 0.172). stdio: `-c mcp_servers.<name>.command=…`, `.args=…` and `.tool_timeout_sec=900.0` on `codex app-server`. `app-server.ts` `mcpEnvAndArgs`. The `tide` entry is also written as `tide-direct` with a restricted tool set. | Values go in the app-server's child env (header values as `TIDE_MCP_<NAME>_<HEADER>`). Only variable names go on argv, through `env_vars`, `bearer_token_env_var` and `env_http_headers`. |
| OpenCode 2.x | yes | yes | Runtime `PUT /api/experimental/mcp/<name>-<threadId>?location[directory]=` with `config: {type: "local", command, environment}` or `{type: "remote", url, headers}` (checked against `@opencode/schema` 2.0.27). A user server that fails to register gets its own info row. The name is scoped to the session directory. `instance.ts` and `client.ts` `addMcpServer`. Removed on session close with `DELETE`. | `environment` in the PUT body, sent to the local `opencode serve`. Not on argv. |
| Pi | yes | yes | The `tide-bridge` extension reads `TIDE_MCP_SERVERS` (JSON) and calls `pi.registerMcpServer(name, {command, args, env, exposure: "direct"})`, or `{type: "http", url, headers}`, at load (checked against pi 1.1.0 types). `direct` is needed because pi's default exposure hides tools unless codemode is on. | `env` in the JSON given to the bridge. |
| ACP / Antigravity | yes | only when the agent advertises `agentCapabilities.mcpCapabilities.http`; otherwise skipped with an info row. Shape `{type: "http", name, url, headers: [{name, value}]}` is from the ACP spec, not checked against an SDK. | `session/new { cwd, mcpServers }`, or `session/load` when resuming. `spawn.ts` and `session.ts` `toAcpMcpServers`. The stdio shape is `{name, command, args, env: [{name, value}]}`. | `env` array in the `session/new` message. |

Notes:

- A server whose transport the harness cannot take is skipped with an info activity.
- Pi: a file-configured server with the same name as a Tide server wins. Tide's registration is
  the one that is skipped. The user's `~/.pi/agent/mcp.json` and `.pi/mcp.json` are not written,
  and `--no-mcp` is not passed.
- Pi: pi treats env and header values as templates (`${NAME}` is substituted, a leading `!` runs
  a shell command). The bridge escapes every value (`$` → `$$`, leading `!` → `$!`) so it stays
  literal, Tide's own server included.
- Codex: if two servers need different values for the same variable name, the second one starts
  without it and the driver logs it. The value is never put on argv.
- Claude: the session env sets `MCP_TOOL_TIMEOUT` to 900000 ms, so blocking Tide tools such as
  `tide_delegate` (wait) do not hit the SDK's shorter default.

## 4. The harness's own servers

`mcp.harness.list` (`rpc.ts`) returns the MCP servers each harness configures for itself. It is
read-only. It takes an optional `projectId`. When given, the project's own files are read too.

| Harness | Files read |
| --- | --- |
| Claude | `~/.claude.json`, and `.mcp.json` in the project |
| Codex | `config.toml`, `[mcp_servers]` table |
| OpenCode | `opencode.json` or `opencode.jsonc`, `mcp` key |
| Pi | `~/.pi/agent/mcp.json`, and `.pi/mcp.json` in the project |
| Antigravity | not read. The config path is unverified. |

Each row is a `HarnessMcpServer`: harness, scope (`user`, `project` or `local`), name, transport
(`stdio`, `http`, `sse` or `unknown`), the program for stdio, the origin and path for http
(query string dropped), `enabled` when known, and the source file. Parse failures come back in
`errors`.

Values are never returned. That covers `args`, `env`, `headers` and URL queries. A stdio entry
carries only its program name.

## 5. When changes apply

- A session reads the list when it opens. A session opened after a change gets the new list.
- A running session keeps the servers it opened with. Editing the list does not change it. To
  pick up a change, start a new session or resume one with a fresh open.
- Removing a server from the list does not remove it from a session that is already running.

## 6. Not built yet

- OAuth sign-in for remote servers. Tide only passes static headers today.
- Per-thread overrides. The list is global, with `projects` and `offFor` as the only scopes.
- Agents adding or changing servers through `tide-mcp`.
- Live per-server status. The server does not show whether each server connected.
- Collision handling beyond the warning in Settings. Tide does not check harness-owned names
  against Tide's list at session time.

References for these: T3 Code (`pingdotgg/t3code`: per-thread overrides, paste-back OAuth, agent-added servers) and Orca (`stablyai/orca`: host-wide list, "In your agents", live status).
