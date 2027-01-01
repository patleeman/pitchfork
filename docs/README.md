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

- [Concepts](concepts.md): How Main, Branches, Workers, Projects, Ledger, and involvement levels fit together.
- [Architecture](architecture.md): Package dependency layers, SQLite storage, Git worktree locking, MCP tools, and formal checks.
- [Communication](communication.md): Four-tier message routing, Attention Dock behavior, and inline directives.
- [Wiki and Monologue](wiki-and-monologue.md): Git-backed rule inheritance, `wiki-cull`, and opt-in background sweeps.
- [Providers](providers.md): Native agent adapters, ACP support, remote runners, and decision model backends.

## Clients

- [Desktop](desktop.md): Tauri macOS shell, Mineral and Mist themes, server switcher, and extension panels.
- [CLI and TUI](cli-and-tui.md): `fk` CLI commands, `servers.json` profiles, onboarding, and `fk-rex` key bindings.
- [Mobile](mobile.md): SwiftUI iOS client with folded/split layouts, Keychain tokens, and QR pairing.

## Extend and operate

- [Extensions](extensions.md): `@pitchfork/sdk` API, `pitchfork.json` capability manifests, built-ins, and Tier-A/Tier-B UI.
- [Operations](operations.md): Release installer, Homebrew formula, fail-closed auth, backups, and recovery steps.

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
