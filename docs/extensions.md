# Extensions

Extensions run inside `fkd` with its system access. Install only
trusted code. The daemon loads built-ins first, then local extensions.

## Run an extension today

```sh
fk ext init my-ext
fk ext reload
fk ext list
```

`fk ext init` scaffolds a module under the data directory's
`extensions/` folder. `fk ext reload` loads it. `fk ext list` shows
what runs. `fk ext view <ext> <view>` and `fk ext action <ext> <action>`
drive views and actions from the CLI.

## Registration

Export a `PitchforkExtension` as the default or named `extension`
export. In `setup(api)`, register commands, views, actions, tools,
routes, and services. Give every MCP tool an explicit
`supervisorOnly` setting. Register background work with
`registerService` and implement both `start` and `stop`.

Use `api.settings` for configuration and `api.openSqlite("state")`
for a WAL database at `<dataDir>/ext/<id>/state.db`. Each extension
gets its own directory. Register typed hooks with `api.onHook`:

- Turns: `turn.before_dispatch`, `turn.after_finish`
- Threads: `thread.before_fork`, `thread.before_land`, `thread.after_seal`
- Context and tools: `hydration.extend`, `tool.before_call`

## Built-ins

Inventory from `packages/cli/src/extensions/builtins.ts`, in
registration order. Order matters: `account-pool` registers before
`provider-retry` so failover runs before backoff retry.

| Area                    | IDs                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| Providers               | `account-pool`, `provider-retry`, `routing`, `concurrency-limit`                            |
| Work                    | `tasks`, `topics`, `pages`, `designs`, `workbench`, `git`, `workspaces`                     |
| Knowledge               | `skills`, `onboarding`, `ledger-summaries`, `pact`                                          |
| Scheduling and messages | `automations`, `scheduled-send`, `comms`, `alerts`, `push-notifications`, `monologue`       |
| Connectivity            | `hosts`, `tailscale`, `mcp`                                                                 |
| Operations              | `settings`, `secrets`, `usage`, `backup`, `keep-awake`, `reconciler`, `triage`, `wiki-cull` |

That is 32 built-ins. `git` is the `git-tools` module. `mcp` is the
`mcp-bridge` module. Five modules still call `registerInboxProvider`
today: `usage`, `secrets`, `tasks`, `alerts`, `reconciler`. The v0.1
target retires that fan-in for `api.attention`.

## Extension System v1 (rolling out)

The v0.1 target adds a public `@pitchfork/sdk`, a `pitchfork.json`
manifest, capabilities, and a full install lifecycle:

```sh
fk ext install <name>
fk ext enable <name>
fk ext disable <name>
fk ext update <name>
fk ext uninstall <name>
fk ext doctor
fk ext graph
```

Updates that escalate capabilities pause until you re-approve. The
manifest declares capabilities such as `tools:mcp`, `sqlite:local`,
`attention:write`, `routes:private`, `ui:web-panel`, and
`decision:register`. Routes default to local auth. Non-loopback binds
fail closed without a token.

Two view tiers:

- **Tier A**: declarative JSON views rendered natively on Desktop,
  `fk-rex`, and Mobile. Same data, same actions, every client.
- **Tier B**: sandboxed HTML panels inside Desktop Workbench tabs
  only, with strict CSP and a Tier-A fallback on other clients.

Decision providers register through `api.registerDecisionProvider()`.
See [Providers](providers.md).

## Automations

Use scripts for deterministic checks. They receive
`PITCHFORK_MCP_URL` and a scoped `PITCHFORK_MCP_TOKEN` that the
extension revokes after the run. Use `fk mcp call` when a script needs
a tool. Schedules support cron, once, and manual.

Agent runs use a wake tier. `batched` waits for review. `urgent`
wakes Main. `silent` suppresses the routine wake. A silent Worker
lands quietly only when its final message is exactly `[PASS]` after
trimming. Extra prose, a manual trigger, or a failed call disqualifies
it. Check `fk automations runs <name>` for the result.

## Safety

Daemon extensions are trusted in-process. They run with `fkd` OS
permissions. Web panels are untrusted sandboxes with an opaque origin
and no cookie or DOM access. Never put raw secrets in settings or
command arguments. See [Operations](operations.md).
