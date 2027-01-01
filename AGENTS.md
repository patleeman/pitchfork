# Working on Pitchfork

Read [architecture](docs/architecture.md) before changing storage or thread behavior.

- Build from `core` → `{store, wiki, providers, tui}` → `runtime` → `cli`. Import
  public package exports from earlier layers. Declare workspace dependencies,
  including test dependencies, and keep TypeScript project references in sync.
- Append ledger events. Never rewrite history. Preserve child logs, blob references
  and resume IDs. Test recovery after interruption and never approve stale requests.
- Only the owning supervisor verifies and lands a child. Check evidence against
  the revision under review. Workers and reviewers cannot land themselves.
- Keep human interaction in the TUI. Test narrow views at 46×24. Keep the Inbox
  sacred. Require an explicit decision, preserve pending work across restarts
  and keep routine updates and Open Topics out.
- Use the [extension API](docs/extensions.md) for optional features. Register
  built-ins in the daemon, isolate state with `api.openSqlite`, scope tools by role
  and stop services cleanly. Keep business logic out of views.
- Use neutral fixtures and configurable paths. Keep personal identifiers, machine
  paths and secrets out of tracked files. Reserve `docs/` for durable reference
  material. Keep plans and scratch notes elsewhere.

Run `pnpm install` on a fresh checkout, then `pnpm build`, `pnpm check` and
`pnpm bench` from the root. Check covers lint, formatting, types, repository
rules and tests with Pi offline. Review any edits from `pnpm fix`. Use
`pnpm hooks:install` to opt into fast pre-commit checks.
