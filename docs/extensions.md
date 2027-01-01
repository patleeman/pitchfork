# Extensions

Extensions run inside `fkd` with its system access. Install only trusted code.
Run `fk ext init my-ext`, edit the module under `<dataDir>/extensions/`, then
run `fk ext reload` and `fk ext list`. Use Ctrl+E to inspect views.

## Registration and lifecycle

Export a `PitchforkExtension` as the default or named `extension` export.
In `setup(api)`, use the [extension API](../packages/runtime/src/extensions.ts)
to register commands, views and actions. Give each MCP tool an explicit
`supervisorOnly` setting. Keep HTTP routes private unless they need public access.
Register background work with `registerService` and implement both `start` and
`stop` so reload and shutdown can release resources.

Use `api.settings` for configuration and `api.openSqlite("state")` for a WAL
database at `<dataDir>/ext/<id>/state.db`. Each extension gets its own directory.
Register [typed hooks](../packages/runtime/src/hooks.ts) with `api.onHook`.

- Turns — `turn.before_dispatch`, `turn.after_finish`
- Threads — `thread.before_fork`, `thread.before_land`, `thread.after_seal`
- Context and tools — `hydration.extend`, `tool.before_call`

## Built-ins

[Daemon registration](../packages/cli/src/server.ts) uses these IDs.

| Area                    | Extensions                                                               |
| ----------------------- | ------------------------------------------------------------------------ |
| Work                    | `tasks`, `topics`, `pages`, `designs`, `workspaces`, `git`               |
| Knowledge               | `learn`, `onboarding`, `skills`                                          |
| Scheduling and messages | `automations`, `scheduled-send`, `comms`, `alerts`, `push-notifications` |
| Providers               | `account-pool`, `provider-retry`, `routing`, `concurrency-limit`         |
| Connectivity            | `hosts`, `tailscale`, `mcp`                                              |
| Operations              | `settings`, `secrets`, `usage`, `backup`, `keep-awake`                   |

## Automations

Use scripts for deterministic checks. They receive `PITCHFORK_MCP_URL` and a
scoped `PITCHFORK_MCP_TOKEN` that the extension revokes after the run. Use
`fk mcp call` when a script needs a tool. Schedules support cron, once and manual.

For agent runs, set `wakeTier` with `fk automations update <name> --wake-tier batched`.
Scheduled runs default to `batched` for Inbox review. `urgent` wakes Main and
`silent` suppresses the routine wake. Manual runs use urgent and failures escalate.

A scheduled Worker can land quietly at any tier. The final assistant message must
equal `[PASS]` after trimming whitespace. Extra prose, a manual trigger or a
failed call disqualifies it. The [runtime](../packages/runtime/src/engine.ts)
requires an active, noninteractive Worker directly under Main, a complete history
with only paired successful tool calls between prompt and reply, no child
Workers, approvals or pending wiki proposals, and an unchanged review snapshot
at the base commit. For a recorded non-repository workspace it requires the same
workspace and only the prompt and reply. Main verifies and lands the matching
revision. Check `fk automations runs <name>` for the result.
