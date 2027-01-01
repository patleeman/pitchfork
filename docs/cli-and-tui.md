# CLI and `fk-rex` Terminal Client

`fk` launches the native Rust `fk-rex` terminal client (`apps/rex/`).
It attaches to `fkd` and auto-starts the daemon when needed.

```sh
cargo build --release --manifest-path apps/rex/Cargo.toml
fk --demo
fk --theme light
fk rex doctor
fk rex bench --entries 5000 --projects 200
```

Binary lookup order: `PITCHFORK_REX_BIN`, then
`apps/rex/target/release/fk-rex`, then the debug build, then `fk-rex`
on `PATH`.

## Saved server profiles (`servers.json`)

Manage multiple local or remote `fkd` hosts with `fk servers`:

```sh
fk servers list
fk servers add office http://100.64.0.10:4790 --token-file ~/.config/pitchfork/office.token --use
fk servers use office
fk servers remove office
fk --server office ledger --limit 20
```

Profiles live in `~/.config/pitchfork/servers.json` (override with
`PITCHFORK_SERVERS_FILE` or `$XDG_CONFIG_HOME/pitchfork/servers.json`).
Writes are atomic with `0o600` file permissions inside a `0o700`
directory. Plaintext `token` fields are rejected; use `--token-file`
or `--token-env`. `tokenFile` reads fail closed on symlinks, FIFOs,
non-regular files, oversized files, NUL bytes, or empty files.

## `fk` commands

From `packages/cli/src/cli.ts`. Run `fk --help` for the live list.

| Command                                                                                                                                      | Purpose                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `fk [--data-dir <dir>] [--url <url>] [--token <tok>] [--server <name>] [--theme <dark\|light>] [--demo]`                                     | Launch `fk-rex`.                                                 |
| `fk rex [doctor \| bench ...]`                                                                                                               | Probe graphics and `tmux` passthrough, or run a scale benchmark. |
| `fk --mode rpc`                                                                                                                              | Newline-delimited JSON over stdio for embedding.                 |
| `fk -p <prompt> [--provider <p>] [--model <m>]`                                                                                              | Run one non-interactive turn.                                    |
| `fk daemon status \| start \| stop \| restart [--when-idle \| --now]`                                                                        | Manage the background service.                                   |
| `fk daemon install \| uninstall [--host 127.0.0.1] [--port 4790]`                                                                            | Install or remove a persistent systemd or launchd unit.          |
| `fk daemon logs [-f] [-n 80]`                                                                                                                | Read or tail `fkd` logs.                                         |
| `fk serve [--port 4790] [--host 127.0.0.1]`                                                                                                  | Run `fkd` in the foreground.                                     |
| `fk init [--data-dir <dir>]`                                                                                                                 | Initialize a data directory and bootstrap the Wiki.              |
| `fk pair [--url <url>] [--json]`                                                                                                             | Show the mobile pairing QR code and URI.                         |
| `fk servers list \| add \| use \| remove`                                                                                                    | Manage saved daemon server profiles in `servers.json`.           |
| `fk ledger [--limit 20] [--search <query>]`                                                                                                  | Read or search the Ledger.                                       |
| `fk thread list \| read <id> \| fork \| send \| wait \| land \| discard`                                                                     | Manage Branches and Workers.                                     |
| `fk inbox [list \| approve \| deny \| answer]`                                                                                               | Inspect and resolve pending attention items from the CLI.        |
| `fk settings [show \| path \| get \| set \| unset \| edit \| validate \| schema]`                                                            | Manage `settings.json`.                                          |
| `fk wiki tree \| read <path> \| lint \| pending \| approve <id> \| reject <id>`                                                              | Work with the Tree Wiki.                                         |
| `fk ext list \| install <dir> [--approve] \| enable \| disable \| approve \| uninstall \| doctor \| init \| view \| action \| run \| reload` | Manage and drive extensions.                                     |
| `fk host list \| exec <host> ...` and `fk host sync ...`                                                                                     | Run commands or sync files on remote runners.                    |
| `fk mcp tools \| call <tool> [json]`                                                                                                         | Invoke Pitchfork MCP.                                            |
| `fk accounts \| alerts \| automations \| backup \| comms \| tasks \| topics \| ...`                                                          | Built-in extension commands (`tasks` is composer queue only).    |

There is no `/tree` command, no global task pool, and no standalone
Inbox tab.

## `fk-rex` keys

From `apps/rex/crates/pf-rex/src/ui/modals.rs`:

| Key                       | Action                                                               |
| ------------------------- | -------------------------------------------------------------------- |
| `Enter` / `Alt+Enter`     | Send now / queue message in composer queue.                          |
| `/`                       | Skill autocomplete.                                                  |
| `Ctrl+T`                  | New Tab: search, create, URL.                                        |
| `Alt+T`                   | Toggle dark / light theme.                                           |
| `Alt+1` / `2` / `3` / `4` | Main / Library / Wiki / Settings.                                    |
| `Ctrl+M`                  | Model and reasoning picker.                                          |
| `Ctrl+A`                  | Open Attention Dock drawer (decisions, approvals, secrets, notices). |
| `Ctrl+B`                  | Toggle Projects rail.                                                |
| `Ctrl+N`                  | New Project modal.                                                   |
| `Ctrl+S`                  | Server switcher and saved profiles (`servers.json`).                 |
| `Alt+L`                   | Toggle Chat \| Ledger.                                               |
| `Ctrl+C` / `Ctrl+Q`       | Quit `fk-rex`.                                                       |

## Attention Dock and server switcher

The one-line Attention Dock sits above the composer whenever items are
open and hides at zero. It truncates cleanly down to 46 columns by 24
rows while preserving right-hand shortcut hints. Press `Ctrl+A` to open
the full drawer with `Discuss` tether and masked secret entry.

Press `Ctrl+S` (or type `/servers`) to switch live between saved
`servers.json` profiles, add a server, or remove one without restarting
`fk-rex`.

## Guided onboarding

New installs walk through a resumable 6-step Main-chat onboarding flow
backed by the `onboarding` extension. It introduces one step per turn,
uses a `::ask` card for default involvement (`hands-off`, `check-in`,
or `deep-pair`), and offers one safe first task before marking itself
complete.

## Graphics and automation

`fk rex doctor` probes Kitty graphics and `tmux allow-passthrough`.
`fk rex bench` measures Main timeline and Ledger derivation at scale.
Use `fk -p` for one prompt, `--mode rpc` for embedding, and
`fk mcp call` inside scripts. See [Operations](operations.md) for
remote access.
