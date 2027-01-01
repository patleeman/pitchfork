# Pitchfork (`fk`)

Talk to one continuous supervisor on Main. Fork a Branch to explore a question
interactively, or let Main delegate autonomous work to background Workers. Human
interfaces run on the native Rust terminal client (`apps/rex/` / `fk-rex`),
Desktop, and Mobile shells over `fkd`. CLI commands, stdio RPC and MCP support
automation.

## Core concepts

| Term       | Meaning                                                             |
| ---------- | ------------------------------------------------------------------- |
| **Main**   | Continuous trunk conversation with the supervisor                   |
| **Branch** | Interactive conversation forked off Main via `/fork`                |
| **Worker** | Autonomous background agent (`worker`, `reviewer`, or `supervisor`) |
| **Task**   | Queued item in the `/tasks` backlog                                 |
| **Topic**  | Ongoing human workstream tracked in `/topics`                       |

## Quick start

Use Node.js 24 or newer, pnpm, Rust (for `fk-rex`), and Git on Linux or macOS.
Set up the provider you want to use on this host. The default is Codex.

```sh
pnpm install
pnpm build
cargo build --release --manifest-path apps/rex/Cargo.toml
pnpm fk
```

`fk` connects to or auto-starts `fkd` and launches the Rust `fk-rex` terminal
client (`PITCHFORK_REX_BIN` -> `apps/rex/target/release/fk-rex` ->
`apps/rex/target/debug/fk-rex` -> `fk-rex` on `PATH`). Run `fk rex doctor` to
check terminal graphics and `tmux` passthrough, or `fk --demo` to try offline
demo mode. For global commands, run `pnpm --dir packages/cli link --global`
after building. Otherwise use `pnpm fk` wherever the guides show `fk`.

## Work in the terminal (`fk-rex`)

| Key or command  | Action                                                               |
| --------------- | -------------------------------------------------------------------- |
| `Ctrl+A`        | Open Inbox and review pending decisions                              |
| `Ctrl+T`        | Open New Tab (search Library, create Page/Design, open recent item)  |
| `Tab` / `Alt+L` | Toggle `Chat \| Ledger` inside Main                                  |
| `Enter`/`Space` | Collapse or expand nested folders in Wiki (`←`/`→` navigate tree)    |
| `/`             | Search within Wiki or Library (auto-expands matching Wiki folders)   |
| `z`             | Open fullscreen preview zoom on visual surfaces when available       |
| `fk rex doctor` | Probe Kitty graphics, `tmux allow-passthrough`, and daemon discovery |
| `fk rex bench`  | Run synthetic-scale benchmark (5,000 entries / 200 projects)         |

Keep the Inbox sacred. Reserve it for items that need attention. Opening an item
must leave the decision pending. Keep live Worker status in the Workers strip and
`/tree`, queued backlog items in Tasks, and parked workstreams in Topics.

## Remote access

Before binding beyond loopback, **configure API token authentication and restrict
access to trusted peers** over Tailscale or an equivalent private network. Without
a configured token the API accepts unauthenticated requests. Follow the
[operations guide](docs/operations.md) for daemon and runner setup.

## Reference

- [CLI and TUI](docs/cli-and-tui.md) covers navigation, Review and automation commands.
- [Architecture](docs/architecture.md) explains recovery, the 20 core supervisor tools
  (seven available to workers and reviewers), and the TypeScript breadth-first
  model test. TLC runs separately with `formal/PitchforkCoreBounded.cfg`.
- [Extensions](docs/extensions.md) describes hooks, storage and scheduled runs.
- [AGENTS.md](AGENTS.md) covers code changes and verification.

The daemon registers these built-in extensions by ID.

- Work and knowledge — `tasks`, `topics`, `pages`, `workspaces`, `git`, `skills`, `learn`, `onboarding`
- Scheduling and communication — `automations`, `scheduled-send`, `alerts`, `comms`, `push-notifications`
- Providers and hosts — `account-pool`, `concurrency-limit`, `provider-retry`, `routing`, `hosts`, `tailscale`, `mcp`
- Operations — `backup`, `keep-awake`, `secrets`, `settings`, `usage`
