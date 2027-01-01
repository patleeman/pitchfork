# Architecture

`fkd` owns runtime, storage, and extensions. Clients talk to `fkd`
through HTTP, WebSocket, or MCP. The daemon, not a client, owns history.

```mermaid
flowchart TD
  C[Desktop / fk-rex / Mobile] -->|HTTP + WebSocket| D[fkd daemon]
  D --> S[SQLite ledger + thread logs]
  D --> W[Git worktrees]
  D --> E[Extensions]
  D -->|/mcp| A[Agent providers]
  A --> R[fk-runner over SSH or WebSocket]
```

## Package layers

Build from `core` to `{store, wiki, providers}` to `runtime` to
`cli`. Import public exports from earlier layers only.

| Layer       | Job                                                         |
| ----------- | ----------------------------------------------------------- |
| `core`      | Records, contracts, directives, settings types.             |
| `store`     | SQLite Ledger, thread logs, blobs, FTS5 search.             |
| `wiki`      | Git-backed Tree Wiki, linter, inheritance.                  |
| `providers` | Agent adapters: `codex`, `pi`, `opencode`, `antigravity`.   |
| `runtime`   | Engine, MCP, hooks, ExtensionHost, hydration.               |
| `cli`       | `fk`, `fkd`, `fk-runner`, built-in extensions, HTTP server. |

## Storage

- `ledger.db` holds immutable Ledger events in WAL mode. Triggers block
  updates and deletes on events.
- Thread activity lives in `threads/` as JSONL with `.idx` offsets.
- Large payloads spill into content-addressed `blobs/`.
- `search.db` is an FTS5 index. Rebuild it from the Ledger and thread
  logs; it is not a source of truth.
- Restart expires orphaned approvals and interrupts orphaned Workers.
  A restart never auto-approves a pending request. See
  [Operations](operations.md) for recovery.

## Worktrees and review

Each Worker runs in an isolated Git worktree. The runtime checks the
worktree commit against the source checkout before landing. A merged
worktree is an ancestor of the source `HEAD`. Dirty includes untracked
files. Uncertain ancestry gives no merge verdict.

The review ladder has three tiers:

1. Worker finishes work in its worktree.
2. A reviewer audits the diff independently.
3. The owning supervisor verifies proof of tree and lands it.

`thread_land` is the only landing path. See [Providers](providers.md)
for how providers run inside worktrees.

## MCP bridge

The Streamable HTTP endpoint at `/mcp` scopes calls by capability
token. Live tool sets in `packages/runtime/src/mcp.ts`:

- Supervisor eager tools (12): `thread_fork`, `thread_read`,
  `thread_land`, `thread_steer`, `thread_discard`, `thread_list`,
  `wiki_read`, `wiki_propose`, `topics_upsert`, `topics_close`,
  `inbox_list`, `inbox_resolve`.
- Worker eager tools (9): `wiki_read`, `thread_read`, `thread_peers`,
  `thread_send`, `pages_read`, `pages_create`, `pages_edit`,
  `board_post`, `tasks_update`.
- Lazy tools load on demand, including `ledger_read`, `ledger_search`,
  `wiki_tree`, `inbox_enqueue`, `inbox_claim`, `inbox_snooze`,
  `ask_human`, and extension tools.

> **Rolling out.** The v0.1 target replaces `inbox_*` tools with one
> `attention_items` queue and an eager `ask_human`. Supervisor eager
> tools drop from 12 to 11. Until that lands, `fk inbox` and the
> inbox drawer are the live path. See [Communication](communication.md).

## Extensions

`ExtensionHost` loads built-in and local extensions in-process. Each
extension gets isolated SQLite, typed settings, MCP tools, HTTP routes,
and hooks. See [Extensions](extensions.md) for the inventory and the
v0.1 two-tier view model.

## Formal verification

`formal/PitchforkCore.tla` models the core state machine: immutable
Ledger, one active segment per owner, thread depth and active limits,
verification before landing, cascade discard, and restart approval
safety. `formal/PitchforkCoreBounded.cfg` bounds the model for TLC.

```sh
cd formal
java -cp "$TLA2TOOLS_JAR" tlc2.TLC -config PitchforkCoreBounded.cfg PitchforkCore.tla
```

`pnpm test` also runs bounded invariant tests in
`packages/runtime/test/formal-invariants.test.ts`. Neither check proves
a client screen. Verify clients separately.
