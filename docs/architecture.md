# Architecture

`fkd` owns runtime state, storage, worktrees, and extensions. Clients
talk to `fkd` over HTTP, WebSocket, and SSE. The daemon, not a client,
owns history.

```mermaid
flowchart TD
  C[Desktop / fk-rex / Mobile] -->|HTTP + WebSocket / SSE| D[fkd daemon]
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

## Storage

- `ledger.db` stores immutable Ledger events in WAL mode. SQLite triggers
  block updates and deletes on events.
- `attention_items` (schema v16) stores unified Attention Queue rows
  with durable cooldown deduplication across restarts.
- Thread activity lives in `threads/` as JSONL with `.idx` offsets.
- Large payloads spill into content-addressed `blobs/`.
- `search.db` is a rebuildable FTS5 index. It is not a source of truth.
- Restart expires orphaned approvals and interrupts orphaned Workers.
  A restart never auto-approves a pending request. See
  [Operations](operations.md) for backup and restore.

## Worktrees and review

Each Worker runs in an isolated Git worktree. `withRepoMergeLock`
serializes merges per repository in strict FIFO order. Before landing,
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
  ITF traces replayed step by step against real SQLite, runtime, and
  Git implementations:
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
