# Terminal UI (`fk`) and CLI

`fk` is the command-line tool and terminal UI. Run `fk` (or `fk tui`)
with no subcommand to open the interactive Terminal UI, which attaches
to `fkd` and auto-starts the daemon when needed. Under the hood, `fk`
launches the compiled Rust `fk-rex` binary (`apps/rex/`). This page
covers the Terminal UI in depth and gives a quick `fk` CLI intro. For
the full command list, see [`cli-reference.md`](cli-reference.md).

## Launch the Terminal UI

```sh
cargo build --release --manifest-path apps/rex/Cargo.toml
fk --demo
fk --theme light
fk rex doctor
fk rex bench --entries 5000 --projects 200
```

When launching the Terminal UI, `fk` checks `PITCHFORK_REX_BIN`, then
`apps/rex/target/release/fk-rex`, then the debug build, then `fk-rex`
on `PATH`.

## Terminal UI keys

Verified against `apps/rex/crates/pf-rex/src/ui/modals.rs`
(`render_help_modal`, the in-app help modal) and the app key handler:

| Key                       | Action                                                              |
| ------------------------- | ------------------------------------------------------------------- |
| `Enter` / `Alt+Enter`     | Send now / queue message in composer queue                          |
| `/`                       | Dynamic skill autocomplete                                          |
| `Ctrl+T`                  | New Tab: search, create, URL                                        |
| `Alt+T`                   | Toggle dark / light theme                                           |
| `Alt+1` / `2` / `3` / `4` | Main / Library / Wiki / Settings                                    |
| `Ctrl+M`                  | Model and reasoning picker                                          |
| `Ctrl+A`                  | Inbox and approvals drawer (decisions, approvals, secrets, notices) |
| `Ctrl+B`                  | Toggle Projects rail                                                |
| `Ctrl+N`                  | New Project modal                                                   |
| `Ctrl+S`                  | Server switcher and saved profiles (`servers.json`)                 |
| `Alt+L`                   | Toggle Chat / Ledger                                                |
| `z` / `Enter`             | Zoom visual Design / embed                                          |
| `Ctrl+C` / `Ctrl+Q`       | Quit the Terminal UI                                                |

Press `Esc` to close any modal. The help modal itself lists these keys;
open it inside the Terminal UI rather than trusting memory.

## Narrow layout

`apps/rex/crates/pf-rex/src/render.rs` renders down to narrow
`46×24` panes with zero panics and no startup occlusion. Below 80
columns the Projects rail becomes a drawer (`narrow_drawer_open` in
`app.rs`), closed by default on startup. The one-line Attention Dock
truncates cleanly down to 46 columns by 24 rows while preserving
right-hand shortcut hints. Test narrow views at 46×24 before you ship
a UI change.

## Attention Dock and server switcher

The one-line Attention Dock sits above the composer whenever items are
open and hides at zero. Press `Ctrl+A` to open the full drawer with
`Discuss` tether and masked secret entry.

Press `Ctrl+S` (or type `/servers`) to switch live between saved
`servers.json` profiles, add a server, or remove one without restarting
the Terminal UI. See [`remote-hosts.md`](remote-hosts.md) for saved profiles
and [`notifications.md`](notifications.md) for alerts on other devices.

## Quick `fk` intro

Run `fk --help` for the live list. The commands below cover the
everyday cases; [`cli-reference.md`](cli-reference.md) documents every
flag.

| Command                                                                                                  | Purpose                                                          |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `fk [--data-dir <dir>] [--url <url>] [--token <tok>] [--server <name>] [--theme <dark\|light>] [--demo]` | Launch the Terminal UI.                                          |
| `fk rex [doctor \| bench ...]`                                                                           | Probe graphics and `tmux` passthrough, or run a scale benchmark. |
| `fk -p <prompt> [--provider <p>] [--model <m>]`                                                          | Run one non-interactive turn.                                    |
| `fk daemon status \| start \| stop \| restart`                                                           | Manage the background service.                                   |
| `fk daemon logs [-f] [-n 80]`                                                                            | Read or tail `fkd` logs.                                         |
| `fk serve [--port 4790] [--host 127.0.0.1]`                                                              | Run `fkd` in the foreground.                                     |
| `fk pair [--url <url>] [--json]`                                                                         | Show the mobile pairing QR code and URI.                         |
| `fk servers list \| add \| use \| remove`                                                                | Manage saved daemon server profiles.                             |
| `fk ledger [--limit 20] [--search <query>]`                                                              | Read or search the Ledger.                                       |
| `fk thread list \| read <id> \| fork \| send \| wait \| land \| discard`                                 | Manage Branches and Workers.                                     |
| `fk inbox [list \| approve \| deny \| answer]`                                                           | Resolve pending attention items from the CLI.                    |
| `fk settings [show \| path \| get \| set \| unset \| edit \| validate \| schema]`                        | Manage `settings.json`.                                          |
| `fk wiki tree \| read <path> \| lint \| pending \| approve <id> \| reject <id>`                          | Work with the Tree Wiki.                                         |
| `fk host list \| exec <host> ...` and `fk host sync ...`                                                 | Run commands or sync files on remote runners.                    |

There is no `/tree` command, no global task pool, and no standalone
Inbox tab. `tasks` is the composer send-next queue only.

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
See [`remote-hosts.md`](remote-hosts.md) and
[`cli-reference.md`](cli-reference.md).

## Guided onboarding

New installs walk through a resumable 6-step Main-chat onboarding flow
backed by the `onboarding` extension. It introduces one step per turn,
uses a `::ask` card for default involvement (`hands-off`, `check-in`,
or `deep-pair`), and offers one safe first task before marking itself
complete. See [`involvement.md`](involvement.md).

## Graphics and automation

`fk rex doctor` probes Kitty graphics and `tmux allow-passthrough`.
`fk rex bench` measures Main timeline and Ledger derivation at scale
(`--entries` and `--projects` set the load). Use `fk -p` for one
prompt, `--mode rpc` for embedding, and `fk mcp call` inside scripts.
See [`operations.md`](operations.md) for remote access and
[`mcp-and-tools.md`](mcp-and-tools.md) for MCP calls.
