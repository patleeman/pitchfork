# Pitchfork Documentation

Pitchfork keeps one continuous conversation on Main and sends background
work to autonomous Workers. One daemon, `fkd`, owns storage, worktrees,
and history. Three clients show the same workspace: Desktop, the
`fk-rex` terminal client, and Mobile.

## Start here

1. Read [Concepts](concepts.md) for the five core ideas Pitchfork uses.
2. Pick a client: [Desktop](desktop.md), [CLI and TUI](cli-and-tui.md),
   or [Mobile](mobile.md).
3. Run and secure the daemon: [Operations](operations.md).

## Concepts and architecture

- [Concepts](concepts.md) — Main, Branches, Workers, Projects, Ledger,
  Tree Wiki, trust levels, and the four-tier communication contract.
- [Architecture](architecture.md) — daemon, storage, worktrees, MCP,
  review ladder, and formal verification.
- [Communication](communication.md) — Attention Queue, Attention Dock,
  `::ask`, `::silent`, `::visual`, and composer queue.
- [Wiki and Monologue](wiki-and-monologue.md) — Git-backed rules,
  inheritance, `wiki-cull`, and opt-in Monologue.
- [Providers](providers.md) — native agent adapters, ACP, remote
  runners, and pluggable decision model providers.

## Clients

- [Desktop](desktop.md) — Tauri/macOS shell, Orbit Mineral/Mist themes,
  multi-server switching, and sandboxed extension panels.
- [CLI and TUI](cli-and-tui.md) — `fk` commands, `fk servers`, `fk ext`,
  guided onboarding, and `fk-rex` keys.
- [Mobile](mobile.md) — SwiftUI iOS app, iPhone Duo postures, Attention
  Dock, multi-server profiles, and QR pairing.

## Extend and operate

- [Extensions](extensions.md) — `@pitchfork/sdk`, `pitchfork.json`
  manifests, capabilities, built-ins, Tier-A views, and Tier-B panels.
- [Operations](operations.md) — fail-closed remote auth, `install.sh`,
  Homebrew, release packaging, backups, and troubleshooting.

## Verify a claim

Check a command on its page, then run it. Run the repository checks
from the root:

```sh
pnpm lint
pnpm format:check
pnpm typecheck
node scripts/check-repo.mjs
node scripts/check-ratchets.mjs
pnpm build
pnpm test
```

See [Architecture](architecture.md) for the TLC and Quint checks in
`formal/`.
