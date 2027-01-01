# Architecture

`fkd` owns the runtime, storage and extensions. The TUI talks through the
`PitchforkClient` contract. The CLI package connects the client, daemon and
remote provider runners.

## Package boundaries

Build order runs from `core` → `{store, wiki, providers, tui}` → `runtime` → `cli`.
Core defines records and contracts. The four peers implement persistence,
the Git-backed Tree Wiki, provider adapters and terminal rendering respectively.
Runtime depends on core, store and wiki in production. The CLI supplies adapters.

## Vocabulary and storage model

User-facing surfaces use five canonical concepts:

- **Main** — continuous trunk conversation stored in the immutable ledger.
- **Branch** — interactive conversation forked off Main via `/fork`.
- **Worker** — autonomous background agent (`worker`, `reviewer`, or `supervisor`).
- **Task** — queued work item in the `/tasks` backlog.
- **Topic** — ongoing human workstream tracked in `/topics`.

Internal storage, RPC, HTTP (`/api/v1/threads`) and MCP tool names (`thread_*`)
represent both Branches and Workers as `ThreadRecord` rows so APIs and invariants
stay unified.

## History and recovery

SQLite stores immutable ledger events in `ledger.db` using WAL. Triggers prevent
updates and deletes to events. Branch and Worker thread state can change. Their
activity lives in `threads/` as JSONL with `.idx` offsets. Large payloads can
spill into content-addressed `blobs/`. FTS5 in `search.db` indexes history.
Rebuild it from the ledger and thread logs as described in
[operations](operations.md).

At startup the runtime expires orphaned provider approvals and interrupts
orphaned active Workers. It preserves active segments with native session IDs
so the next turn can try `resumeSegment`. A restart does not grant permission
to proceed with an outstanding provider request.

## Delegation

The Streamable HTTP endpoint at `/mcp` scopes calls by capability token.
[Core tool definitions](../packages/runtime/src/mcp.ts) give Workers and
reviewers seven tools — `ledger_read`, `ledger_search`, `thread_read`,
`wiki_tree`, `wiki_read`, `thread_peers` and `thread_send`. Supervisors get all
20, including five Inbox operations, six `thread_*` controls, `wiki_propose` and
`ask_human`. Extensions can add tools. Only the parent supervisor can land a
Worker. A completed turn can leave work ready for verification.

## Safety checks

`pnpm test` runs a [TypeScript breadth-first search](../packages/runtime/test/formal-invariants.test.ts)
with depth 3, two active threads and three threads total. It checks bounds,
verification before required landings, terminal descendants, ledger locality
and at most one active segment per owner. Separate randomized tests exercise
the runtime.

TLC checks the [TLA+ specification](../formal/PitchforkCore.tla) separately.
[The bounded configuration](../formal/PitchforkCoreBounded.cfg) sets depth,
active and total thread limits to two, constrains the ledger and checks
`Safety` and `PreserveReview`, including explicit completion and review membership
changes. With Java and a TLA+ tools jar, run from the repository root.

```sh
cd formal
java -cp "$TLA2TOOLS_JAR" tlc2.TLC -config PitchforkCoreBounded.cfg PitchforkCore.tla
```
