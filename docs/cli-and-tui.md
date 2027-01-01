# CLI and `fk-rex` Terminal Client

`fk` launches the Rust `fk-rex` terminal client (`apps/rex/`). It
attaches to `fkd` and auto-starts the daemon when needed. The legacy
Node TUI package is retired.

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

## `fk` commands

Verified against `packages/cli/src/cli.ts` help text. Run `fk --help`
for the live list.

| Command                                                                                                        | Purpose                                                          |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `fk [--data-dir <dir>] [--url <url>] [--token <tok>] [--theme <dark\|light>] [--demo]`                         | Launch `fk-rex`.                                                 |
| `fk rex [doctor \| bench ...]`                                                                                 | Probe graphics and `tmux` passthrough, or run a scale benchmark. |
| `fk --mode rpc`                                                                                                | Newline-delimited JSON over stdio for embedding.                 |
| `fk -p <prompt> [--provider <p>] [--model <m>]`                                                                | Run one non-interactive turn.                                    |
| `fk daemon status \| start \| stop \| restart`                                                                 | Manage the background service.                                   |
| `fk daemon install \| uninstall`                                                                               | Install a persistent systemd or launchd unit.                    |
| `fk daemon logs [-f] [-n 80]`                                                                                  | Read or tail `fkd` logs.                                         |
| `fk serve [--port 4790] [--host 127.0.0.1]`                                                                    | Run `fkd` in the foreground.                                     |
| `fk init [--data-dir <dir>]`                                                                                   | Initialize a data directory and bootstrap the Wiki.              |
| `fk pair [--url <url>] [--json]`                                                                               | Show the mobile pairing QR code and URI.                         |
| `fk ledger [--limit 20] [--search <query>]`                                                                    | Read or search the Ledger.                                       |
| `fk thread list \| read <id> \| fork \| send \| wait \| land \| discard`                                       | Manage Branches and Workers.                                     |
| `fk inbox [list \| approve \| deny \| answer]`                                                                 | Inspect and resolve pending inbox items (live today).            |
| `fk settings [show \| path \| get \| set \| unset \| edit \| validate \| schema]`                              | Manage `settings.json`.                                          |
| `fk wiki tree \| read <path> \| lint \| pending \| approve <id> \| reject <id>`                                | Work with the Tree Wiki.                                         |
| `fk ext list \| view <ext> <view> \| action <ext> <action> [json] \| run <ext> <cmd> \| reload \| init <name>` | Discover and drive extensions.                                   |
| `fk host list \| exec <host> ...` and `fk host sync ...`                                                       | Run commands or sync files on remote runners.                    |
| `fk mcp tools \| call <tool> [json]`                                                                           | Invoke Pitchfork MCP.                                            |
| `fk accounts \| alerts \| automations \| backup \| comms \| ...`                                               | Built-in extension commands.                                     |

There is no `/tree` command and no standalone Inbox tab. Use `Ctrl+T`
for the New Tab page and `Ctrl+A` for the attention drawer.

## `fk-rex` keys

From `apps/rex/crates/pf-rex/src/ui/modals.rs`:

| Key                       | Action                                   |
| ------------------------- | ---------------------------------------- |
| `Enter` / `Alt+Enter`     | Send now / queue message.                |
| `/`                       | Skill autocomplete.                      |
| `Ctrl+T`                  | New Tab: search, create, URL.            |
| `Alt+T`                   | Toggle dark / light theme.               |
| `Alt+1` / `2` / `3` / `4` | Main / Library / Wiki / Settings.        |
| `Ctrl+M`                  | Model and reasoning picker.              |
| `Ctrl+A`                  | Inbox and approvals drawer (live today). |
| `Ctrl+B`                  | Toggle Projects rail.                    |
| `Ctrl+N`                  | New Project modal.                       |
| `Alt+L`                   | Toggle Chat \| Ledger.                   |
| `Ctrl+C` / `Ctrl+Q`       | Quit.                                    |

> **Rolling out.** The v0.1 target renames the `Ctrl+A` drawer to the
> Attention Dock and adds a one-line bar above the composer. The keys
> stay the same. See [Communication](communication.md).

## Graphics and passthrough

`fk rex doctor` probes Kitty graphics and whether `tmux` allows
passthrough. `fk rex bench` measures Main timeline and Ledger
derivation at scale. Design for 46 columns by 24 rows. Measure visible
cells, including wide glyphs.

## Automation

Use `fk -p` for one prompt, `--mode rpc` for embedding, and
`fk mcp call` inside automation scripts. See [Operations](operations.md)
for remote access and [Extensions](extensions.md) for automations.
