# Extensions

Extensions run inside `fkd` with its OS permissions. Install only
trusted code. The daemon loads 31 built-in extensions first, then
approved local extensions from `<dataDir>/extensions/`.

## Quick start

```sh
fk ext init my-ext
fk ext install ./my-ext --approve
fk ext list
fk ext doctor
```

By default, `fk ext install <local-dir>` installs in a fail-closed
unapproved state. Review its declared capabilities, then run
`fk ext approve <id>` (or pass `--approve` during install).

Lifecycle commands:

| Command                                  | Purpose                                               |
| ---------------------------------------- | ----------------------------------------------------- |
| `fk ext list`                            | List built-in and installed extensions with status.   |
| `fk ext init <id> [--dir <path>]`        | Scaffold a new extension directory.                   |
| `fk ext install <local-dir> [--approve]` | Copy a local extension into `<dataDir>/extensions/`.  |
| `fk ext approve <id>`                    | Approve an extension's current manifest capabilities. |
| `fk ext enable <id>` / `disable <id>`    | Toggle an installed extension.                        |
| `fk ext uninstall <id>`                  | Remove an installed extension from disk.              |
| `fk ext reload`                          | Reload external extensions inside the running daemon. |
| `fk ext doctor`                          | Check manifests, containment, and approval status.    |
| `fk ext view <ext> <view>`               | Render a declarative Tier-A view from the CLI.        |
| `fk ext action <ext> <action> [json]`    | Run a registered extension action.                    |
| `fk ext run <ext> <cmd> [args...]`       | Invoke a registered extension CLI command.            |

`install`, `uninstall`, `init`, and `doctor` operate on local files and
cannot target a remote `--server`.

## Manifest (`pitchfork.json`) and capabilities

Every external extension ships a `pitchfork.json` manifest listing its
`id`, `name`, `version`, `description`, `entry`, `capabilities`, and
optional `contributes` block (`commands`, `views`, `panels`,
`workbenchTabs`, `slots`, `settings`).

Canonical capabilities in `packages/core/src/extension.ts`:

- `tools:mcp`, `hooks:runtime`, `attention:write`, `sqlite:local`,
  `settings:own`
- `routes:private`, `routes:public`, `services:background`
- `providers:register`, `decision:register`, `ai:register`
- `ui:web-panel`, `ui:slots`, `themes:register`
- `network:outbound`, `secrets:request`

The host rejects unapproved extensions before importing their code. If
an update escalates capabilities beyond the approved set, enablement
and loading pause with HTTP `409 Conflict` until you re-approve the new
manifest via `fk ext approve <id>`, `POST /api/v1/extensions/:id/approve`,
or **Settings → Extensions** on Desktop.

## `@pitchfork/sdk`

Author extensions against `@pitchfork/sdk` (never daemon internals).
The SDK exports stable contracts from `@pitchfork/core` plus small
helpers: `defineExtension`, `defineCommand`, `defineDecisionProvider`,
and `defineRpcContract`.

In `setup(api)`, an extension can use:

- `api.settings` for typed configuration.
- `api.openSqlite("state")` for an isolated WAL database at
  `<dataDir>/ext/<id>/state.db`.
- `api.attention` (`create`, `list`, `resolve`, `ack`) scoped to items
  owned by this extension (requires `attention:write`; creating `secret`
  items also requires `secrets:request`).
- `api.registerTool` with an explicit `supervisorOnly` boolean.
- `api.registerView` and `api.registerAction` for Tier-A views.
- `api.registerPanel` for Tier-B sandboxed web panels.
- `api.registerCommand` / `api.registerCliCommand` for commands.
- `api.registerRoute` mounted at `/ext/<id>/<path>` (private by default).
- `api.registerDecisionProvider` for pluggable decision providers.
- `api.registerService` with `start()` and `stop()`.
- `api.onHook` (`turn.before_dispatch`, `turn.after_finish`,
  `thread.before_fork`, `thread.before_land`, `thread.after_seal`,
  `hydration.extend`, `tool.before_call`).

## HTTP routes and Web Panel assets

Daemon management routes under `/api/v1/extensions*` (auth required):

- `GET /api/v1/extensions` — built-ins, installed extensions, status,
  and escalated capabilities.
- `POST /api/v1/extensions/reload` — reload external extensions.
- `POST /api/v1/extensions/:id/enable` — enable (returns HTTP `409` if
  unapproved or capabilities escalated).
- `POST /api/v1/extensions/:id/disable` — disable.
- `POST /api/v1/extensions/:id/approve` — approve current capabilities.
- `GET /api/v1/extensions/:id/panels/:panelId[/<asset>]` — serve local
  Tier-B panel assets with strict path-traversal rejection, regular-file
  checks, and security headers.

## Two-tier UI model

- **Tier A (declarative views):** JSON payloads (`kv`, `table`,
  `list-detail`, `markdown`) rendered natively in Desktop Workbench
  (`ExtensionViewTab`), `fk-rex`, and Mobile.
- **Tier B (sandboxed Web Panels):** Local HTML panels opened in Desktop
  Workbench (`ExtensionPanelTab`) inside `<iframe sandbox="allow-scripts">`
  (no `allow-same-origin`, opaque origin, `referrerPolicy="no-referrer"`).
  Desktop parses raw HTML with native `DOMParser`, strips attacker-supplied
  CSP `<meta>`, refresh `<meta>`, and `<base>` tags, and inserts a strict
  CSP `<meta>` as the very first child of `<head>` (`default-src 'none';
  script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;
  font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none';
  base-uri 'none'; form-action 'none';`). It fails closed without a real
  `DOMParser`.

## Three reference examples

Copy-installable, zero-dependency ESM examples live in
[`examples/extensions/`](../examples/extensions/README.md):

| Example                    | What it shows                                             | Capabilities                  |
| -------------------------- | --------------------------------------------------------- | ----------------------------- |
| `custom-decision-provider` | Deterministic keyword-rule `DecisionModelProvider`.       | `decision:register`           |
| `ops-status-view`          | Declarative Tier-A `kv` view, CLI command, and notices.   | `ui:slots`, `attention:write` |
| `metrics-panel`            | Tier-B sandboxed HTML panel using Orbit theme CSS tokens. | `ui:web-panel`                |

Test all three through the real loader:

```sh
FK_TEST_PI_OFFLINE=1 pnpm exec vitest run packages/runtime/test/reference-extensions.test.ts
```

## Decision model providers

Extensions register custom decision providers with
`api.registerDecisionProvider()`. The built-in `triage` extension
registers 7 built-in providers (`llmgw`, `openai-compatible`, `ollama`,
`openai`, `anthropic`, `gemini`, and `heuristic`) and exposes
`GET /ext/triage/decision-providers` and
`POST /ext/triage/decision-providers/test`. See [Providers](providers.md).

## Built-ins (31)

Registered in `packages/cli/src/extensions/builtins.ts`:

| Area                    | IDs                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| Providers               | `account-pool`, `provider-retry`, `routing`, `concurrency-limit`                              |
| Work                    | `tasks` (composer queue only), `topics`, `pages`, `designs`, `workbench`, `git`, `workspaces` |
| Knowledge               | `skills`, `onboarding`, `ledger-summaries`, `pact`                                            |
| Scheduling and messages | `automations`, `scheduled-send`, `comms`, `push-notifications`, `monologue`                   |
| Connectivity            | `hosts`, `tailscale`, `mcp`                                                                   |
| Operations              | `settings`, `secrets`, `usage`, `backup`, `keep-awake`, `reconciler`, `triage`, `wiki-cull`   |

`account-pool` registers before `provider-retry` so account failover
runs before backoff retry. `git` is `git-tools`; `mcp` is `mcp-bridge`.
Note that `tasks` only stores the per-owner composer send-next queue,
not a global task pool.

## Automations

Scripts receive `PITCHFORK_MCP_URL` and a scoped `PITCHFORK_MCP_TOKEN`
revoked after the run. Agent runs use `batched`, `urgent`, or `silent`
wake tiers. A silent Worker lands quietly only when its trimmed final
message is exactly `[PASS]`. Check `fk automations runs <name>` for
history.
