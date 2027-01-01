# Pitchfork Documentation

Pitchfork keeps one continuous conversation on Main and sends background
work to autonomous Workers. One daemon, `fkd`, owns storage and history.
Three clients show the same work: Desktop, the `fk-rex` terminal, and Mobile.

> **Status note.** This set describes Pitchfork v0.1. Some v0.1 features
> are still rolling out. Each page marks what runs today and what the
> v0.1 target adds. Do not assume a planned feature runs until the page
> says it is live.

## Start here

1. Read [Concepts](concepts.md) for the five ideas Pitchfork uses.
2. Pick a client: [Desktop](desktop.md), [CLI and TUI](cli-and-tui.md),
   or [Mobile](mobile.md).
3. Run the daemon: [Operations](operations.md).

## Concepts and architecture

- [Concepts](concepts.md) — Main, Branches, Workers, Projects, Ledger,
  Tree Wiki, trust levels, and the four-tier communication contract.
- [Architecture](architecture.md) — daemon, storage, worktrees, MCP,
  review ladder, and formal verification.
- [Communication](communication.md) — how agents ask, block, and report
  back. The Attention Dock is the v0.1 target.
- [Wiki and Monologue](wiki-and-monologue.md) — Git-backed rules,
  inheritance, and autonomous upkeep.
- [Providers](providers.md) — agent providers, ACP, remote runners, and
  decision model providers.

## Clients

- [Desktop](desktop.md) — Tauri/macOS shell, Workbench tabs, and bundles.
- [CLI and TUI](cli-and-tui.md) — `fk` commands and `fk-rex` keys.
- [Mobile](mobile.md) — SwiftUI iOS app, pairing, and contributor builds.

## Extend and operate

- [Extensions](extensions.md) — built-ins, `@pitchfork/sdk`, and the
  two-tier view model.
- [Operations](operations.md) — services, remote access, backups, and
  troubleshooting.

## Verify a claim

Check a command in the matching page, then run it. Run the repo checks
from the root:

```sh
pnpm format:check
node scripts/check-repo.mjs
pnpm build
pnpm typecheck
pnpm test
```

See [Architecture](architecture.md) for the formal checks in `formal/`.
