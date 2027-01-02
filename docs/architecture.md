# Architecture

`fkd` owns runtime state, storage, worktrees, and extensions. Clients
talk to `fkd` over HTTP, WebSocket, and SSE. The daemon, not a client,
owns history.

```mermaid
flowchart TD
  C[Desktop / fk TUI / Mobile] -->|HTTP + WebSocket / SSE| D[fkd daemon]
  D --> S[SQLite ledger + thread logs]
  D --> W[Git worktrees + FIFO merge lock]
  D --> E[Extensions & SDK host]
  D -->|/mcp| A[Agent providers]
  A --> R[fk-runner over SSH or WebSocket]
```

## Package layers

Build from `core` to `{store, wiki, providers, sdk}` to `runtime` to
`cli`. Import public package exports from earlier layers only.
`node scripts/check-repo.mjs` enforces this DAG and keeps workspace
project references in sync.

| Layer       | Job                                                                       |
| ----------- | ------------------------------------------------------------------------- |
| `core`      | Records, contracts, directives, capabilities, and settings schemas.       |
| `store`     | SQLite Ledger, `attention_items`, thread logs, blobs, and FTS5 search.    |
| `wiki`      | Git-backed Tree Wiki, linter, and inheritance resolution.                 |
| `providers` | Adapters: `codex`, `pi`, `opencode`, `claude-code`, `antigravity`, `acp`. |
| `sdk`       | Public `@pitchfork/sdk` types, authoring helpers, and test harness.       |
| `runtime`   | Engine, MCP, hooks, `ExtensionHost`, decision registry, and hydration.    |
| `cli`       | `fk`, `fkd`, `fk-runner`, server profiles, built-ins, and HTTP server.    |

## Package dependency graph

Packages form a strict DAG. A package imports only from earlier
layers, never sideways or back. The build order is `core` first,
then `{store, wiki, providers, sdk}`, then `runtime`, then `cli`.
`node scripts/check-repo.mjs` enforces the DAG and keeps workspace
project references in sync. Add a new package by placing it in the
right layer and declaring the dependency in its `package.json`.

```mermaid
flowchart LR
  CORE[core] --> STORE[store]
  CORE --> WIKI[wiki]
  CORE --> PROVIDERS[providers]
  CORE --> SDK[sdk]
  STORE --> RUNTIME[runtime]
  WIKI --> RUNTIME
  PROVIDERS --> RUNTIME
  SDK --> RUNTIME
  RUNTIME --> CLI[cli]
```

## Storage

The data directory holds one SQLite database, JSONL thread logs,
and a blob store. Each layer has a single source of truth.

- `ledger.db` is the source of truth. It stores immutable Ledger
  events in WAL mode. SQLite triggers block updates and deletes on
  events, so history is append-only. Migrations run in order, each
  in its own transaction, and record themselves in `schema_migrations`.
  The current schema version is **v17**.
- `attention_items` (schema v16, hygiene sweep in v17) stores the
  unified Attention Queue rows with durable cooldown deduplication
  across restarts. Schema v16 backfills open inbox items into
  `attention_items`, keeping one open row per dedupe key. Schema v17
  (`attention_queue_hygiene`) re-creates the open-items index ordered
  by blocking, urgent, and recency, and runs an idempotent hygiene
  sweep that expires stale open rows: notices linked to landed or
  discarded threads, duplicates, and garbled fragments. The sweep
  never expires open `approval` or `secret` items, blocking items,
  or active automation notices.
- Thread activity lives in `threads/` as JSONL, one line per event,
  with `.idx` offset files so a client can resume from a byte offset
  without re-reading the whole log. The JSONL log is the record of
  what a thread did; the Ledger records what the system decided.
- Large payloads spill into content-addressed `blobs/`, keyed by
  content hash. The same payload stored twice takes one copy.
- `search.db` is a rebuildable FTS5 index over the Ledger and Wiki.
  It is not a source of truth. Delete it and the daemon rebuilds it
  from `ledger.db`. Search never writes back to the Ledger.
- Restart expires orphaned approvals and interrupts orphaned Workers.
  A restart never auto-approves a pending request. See
  [Operations](operations.md) for backup and restore.

## Worktrees and review

Each Worker runs in an isolated Git worktree. `withRepoMergeLock`
serializes merges per repository in strict FIFO order: requests
queue in arrival order and run one at a time, so two Workers never
merge into the same checkout at once. The lock is keyed by the
repository top-level path, so different repositories merge in
parallel. Before landing,
`validateWorktreeMerge` checks worktree presence, clean state, new
commits, clean target checkout, and rebase state for `ff-only`.
`squash` conflicts roll back inside the same critical section without
reaping the worktree.

The review ladder has three tiers:

1. Automated checks (compiler, tests, lint, and formatting).
2. A fast local spot-check for low-risk changes.
3. An independent `reviewer` audit for public contracts, schemas, or
   risky diffs.

`thread_land` is the only landing path. Reviewers cannot land
themselves, and `merge: "none"` archives patches without touching the
parent checkout. See [Providers](providers.md) for provider execution.

## MCP bridge

The Streamable HTTP endpoint at `/mcp` scopes calls by capability
token. Tool sets defined in `packages/runtime/src/mcp.ts`:

- Supervisor eager tools (11): `thread_fork`, `thread_read`,
  `thread_land`, `thread_steer`, `thread_discard`, `thread_list`,
  `wiki_read`, `wiki_propose`, `topics_upsert`, `topics_close`,
  `ask_human`.
- Worker eager tools (8): `wiki_read`, `thread_read`, `thread_peers`,
  `thread_send`, `pages_read`, `pages_create`, `pages_edit`,
  `board_post`.
- Lazy tools load on demand, including `ledger_read`, `ledger_search`,
  `wiki_tree`, and extension tools.

There are no global task-pool tools (`tasks_*`). The built-in `tasks`
extension only backs the per-owner composer send-next queue.

## Extensions

`ExtensionHost` loads built-in and approved external extensions inside
`fkd`. Each extension gets isolated SQLite, typed settings,
capability-scoped `api.attention`, MCP tools, routes under
`/ext/<id>/`, hooks, and optional Tier-A/Tier-B UI surfaces. See
[Extensions](extensions.md).

## Formal verification

Pitchfork checks its core invariants with TLA+, property-based tests,
and Quint specifications replayed against real code:

- **TLA+ / TLC:** [`formal/PitchforkCore.tla`](../formal/PitchforkCore.tla)
  models immutable Ledger history, single active segment per owner,
  depth and active-thread limits, verification before landing, cascade
  discard, restart approval safety, and upward-only Wiki authorship.
  Both `formal/PitchforkCoreBounded.cfg` and `formal/PitchforkCore.cfg`
  run in CI.
- **Property tests (`fast-check`):**
  `packages/runtime/test/property-invariants.test.ts` and
  `packages/wiki/test/wiki-properties.test.ts` exercise invariants over
  generated inputs.
  `packages/runtime/test/formal-invariants.test.ts` runs bounded
  runtime invariant checks.
- **Quint + ITF trace replay:** Three Quint models ship with recorded
  ITF traces in `formal/traces/` (`attention-queue.itf.json`,
  `turn-lifecycle.itf.json`, `worktree-merge.itf.json`), replayed step
  by step against real SQLite, runtime, and Git implementations. A
  step that the real code cannot reach fails the test, so the model
  and the code cannot drift apart silently:
  - [`formal/AttentionQueue.qnt`](../formal/AttentionQueue.qnt) →
    `packages/store/test/attention-quint-replay.test.ts`
  - [`formal/TurnLifecycle.qnt`](../formal/TurnLifecycle.qnt) →
    `packages/runtime/test/turn-lifecycle-quint-replay.test.ts`
  - [`formal/WorktreeMerge.qnt`](../formal/WorktreeMerge.qnt) →
    `packages/runtime/test/worktree-merge-quint-replay.test.ts`

```sh
cd formal
java -cp "$TLA2TOOLS_JAR" tlc2.TLC -config PitchforkCoreBounded.cfg PitchforkCore.tla
```

`.github/workflows/formal.yml` runs both TLC configs (Temurin 21,
SHA-256 verified TLC v1.8.0) and typechecks/simulates every
`formal/*.qnt` spec with Quint 0.35.1. It fails closed if a top-level
invariant is missing or a check fails. Formal checks cover daemon and
storage contracts; verify client pixels separately.
