# Pitchfork (`fk`)

Pitchfork is an extensible meta-harness that simplifies working with agents. It owns your main conversation across projects, providers, and session resets—forking parallel agents so chat stays open instead of stalling behind one request. Automatic project tagging keeps work organized so you never manage your own projects or tabs. Durable rules live in an inherited Git wiki, an opt-in Background Monologue agent handles housekeeping and ongoing watches, ledger entries append to SQLite alongside per-thread JSONL logs, and providers, tools, views, hooks, and skills all plug into one extension system synced across Desktop, Mobile, and terminal clients.

Try the interactive demo and read the docs at **[pitchfork.work](https://pitchfork.work)**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.png" />
  <img alt="Pitchfork Desktop showing Main, Projects rail, Attention Dock, and Workbench New Tab" src="docs/assets/desktop-light.png" width="100%" />
</picture>

## Quick start

Requires Node.js `>= 24` and Git on macOS (`arm64`, `x86_64`) or Linux (`x86_64`, `arm64` for CLI and `fk-rex`; Desktop bundles ship for macOS `arm64` and Linux `x86_64`).

### Install a release

The POSIX `sh` installer validates the release tag, checks `SHA256SUMS.txt`, rejects unsafe archives, installs transactionally with rollback, and runs `fk setup --auto` to detect installed coding harnesses:

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh
fk daemon start
fk --demo
```

Download the macOS app directly from `https://pitchfork.work/download/macos`, or point a coding agent at `https://pitchfork.work/llms.txt` for automated install steps. If no coding harness is installed yet, install Claude Code, Codex, or OpenCode, then run `fk setup`.

Each GitHub Release also publishes platform tarballs, `Pitchfork-<version>.dmg` (unsigned on macOS unless signing secrets are set), `SHA256SUMS.txt`, and a rendered Homebrew formula (`pitchfork.rb`).

### Build from source

Install pnpm and Rust (for the Terminal UI binary, `fk-rex`), then build and launch:

```sh
pnpm install
pnpm build
cargo build --release --manifest-path apps/rex/Cargo.toml
pnpm fk
```

`pnpm fk` connects to or auto-starts `fkd` and launches the Terminal UI (`fk`). Run `pnpm fk --demo` to try an offline demo workspace, or `pnpm fk serve` to run the daemon in the foreground.

## How it works

- **One agent, automatic Projects, and clean context switching.** **Main** carries your canonical Projects, Pages, Designs, and searchable local history in one continuous thread. Ongoing workstreams tag into Projects automatically (`pairing` or `delegated`, with a standing bar and quiet-update dots)—you never have to manage your own projects or tabs. Filter Main by Project in the left rail without resetting history, open a `/fork` Branch and return with `/back`, or click **Discuss** in the Attention Dock to reply in context.
- **Built-in Pages, design tools, and rich inline chat.** Write documents and edit designs alongside your conversation. Chat directives render inline visualizations, interactive HTML embeds, visuals, and diffs right inside the message stream.
- **Workers in separate Git worktrees.** Talk to one continuous supervisor on **Main**. Fork a **Branch** (`/fork`) for side questions, or delegate background work to **Workers** that can run in separate Git worktrees (alongside shared or private workspaces). `validateWorktreeMerge` checks clean worktree state while the per-repo FIFO merge lock serializes `thread_land` merges.
- **Immutable ledger.** `fkd` protects append-only ledger events in SQLite WAL tables with triggers that block updates and deletes, while per-thread JSONL logs store thread activity. Clients rebuild views from the ledger and share live state over HTTP, WebSocket, and SSE.
- **Unified Attention Queue.** Items that need your answer (`decision`, `approval`, `secret`, or `notice`) appear in the **Attention Dock** right above the composer across Desktop, Mobile, and Terminal UI (`fk`). Routine updates reply `::silent` or stay in prose. **Discuss** attaches the selected item directly to the composer so you can reply in context, and secrets enter through a masked field straight to the `0600` vault. Pitchfork skips a global task pool; the composer holds a per-owner send-next queue.
- **Tree Wiki, delegated Projects, and Background Monologue.** Markdown rules live in Git, inherit down a tree, and lint before proposals land. Mark a Project as `delegated` and the Background Monologue agent proactively handles housekeeping, keeps your Wiki sharp, and takes care of things you ask it to watch or do—using `monologue_escalate_to_main` for quiet handoffs and `ask_human` when you need to decide. Internal Monologue starts disabled (`enabled: false`) on fresh installs.
- **Extensible architecture.** Customize Pitchfork with extensions, skills, custom tools, hooks, views, and providers. Build against `@pitchfork/sdk` with `pitchfork.json` capability manifests, manage them with `fk ext` (alias: `fk extensions`), fail-closed approval (HTTP `409` on escalation), Tier-A declarative views (`list_detail`, `kv`, `table`, `markdown`), and sandboxed Tier-B HTML panels (`<iframe sandbox="allow-scripts">`, `DOMParser`-enforced CSP). Agent adapters cover `codex`, `pi`, `opencode`, `claude-code`, `antigravity`, and `acp`; decision providers cover `llmgw`, `openai-compatible`, `ollama`, `openai`, `anthropic`, `gemini`, and `heuristic`.
- **Multi-server clients.** `fk` and the Terminal UI (`Ctrl+S`) share `~/.config/pitchfork/servers.json` (`0o600` atomic writes, FIFO/symlink-safe `tokenFile`). Desktop (Tauri/React, Mineral & Mist) keeps profiles in its preferences plus Keychain; Mobile (SwiftUI, QR pairing) keeps them in `UserDefaults` plus Keychain.
- **Formal verification.** TLA+/TLC (`formal/PitchforkCore.tla`), `fast-check` property tests, and three Quint models (`AttentionQueue.qnt`, `TurnLifecycle.qnt`, `WorktreeMerge.qnt`) check core invariants with ITF traces replayed against real SQLite, runtime, and Git code.

## Remote access

`fkd` fails closed if you bind beyond loopback without an API token. Set `PITCHFORK_API_TOKEN` or a non-empty `PITCHFORK_API_TOKEN_FILE` and restrict traffic to a private network such as Tailscale. See the [operations guide](docs/operations.md) for daemon setup, backup/restore, and troubleshooting.

## Documentation

| Guide                                            | Covers                                                       |
| ------------------------------------------------ | ------------------------------------------------------------ |
| [Overview](docs/README.md)                       | Where to start and how to run repo checks.                   |
| [Concepts](docs/concepts.md)                     | Main, Branches, Workers, Projects, and involvement levels.   |
| [Architecture](docs/architecture.md)             | Package layers, SQLite storage, worktrees, and TLA+ checks.  |
| [Communication](docs/communication.md)           | Four-tier message routing and the Attention Dock contract.   |
| [Wiki and Monologue](docs/wiki-and-monologue.md) | Inherited Markdown rules and opt-in background sweeps.       |
| [Providers](docs/providers.md)                   | Agent adapters, remote runners, and decision models.         |
| [Desktop](docs/desktop.md)                       | macOS Tauri workbench and hot-reloadable bundles.            |
| [CLI and TUI](docs/cli-and-tui.md)               | `fk` commands, `servers.json`, and Terminal UI key bindings. |
| [Mobile](docs/mobile.md)                         | SwiftUI iOS client with QR pairing and push alerts.          |
| [Extensions](docs/extensions.md)                 | `@pitchfork/sdk`, capability manifests, and UI slots.        |
| [Operations](docs/operations.md)                 | Installer, remote auth, backups, and recovery steps.         |

Also in this repository: [Reference extensions](examples/extensions/README.md) · [Formal models](formal/PitchforkCore.tla) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE).
