# CLI Reference

This page lists every command `fk` accepts. Run `fk --help` to see
the same list in your terminal. The daemon runs in the background
as `fkd`, and remote hosts run `fk-runner`. See
[Configuration](configuration.md) for settings and
[Terminal UI (`fk`) and CLI](cli-and-tui.md) for the
interactive client.

## Launch the terminal client

With no subcommand, `fk` launches the Terminal UI (backed by the Rust
`fk-rex` binary) and auto-starts `fkd` when needed.

```sh
fk [--data-dir <dir>] [--url <url>] [--token <tok>] [--theme <dark|light>] [--demo]
fk tui
fk rex [doctor | bench ...]
```

`fk tui` is an alias for launching the Terminal UI. `--demo` opens sample data. `--theme` sets dark or light mode.
`fk rex doctor` checks the terminal setup. `fk rex bench` runs a
scale benchmark, for example
`fk rex bench --entries 5000 --projects 200`.

## Run one turn without interaction

`-p` (or `--print`) sends one prompt and prints the result, then
exits. It does not open the interactive client.

```sh
fk -p "Review this change" [--provider <p>] [--model <m>] [--url <url>] [--embedded]
fk --print="Review this change"
```

Use `--provider` and `--model` to pick the agent. Use `--embedded`
to start a private daemon instance for this run only. Piped input
on standard input is not read by `fk -p` or interactive `fk`; pass
JSON over piped stdin to `fk mcp call <tool>` instead.

## Run the RPC mode

`--mode rpc` speaks NDJSON over standard input and output. Hosts
embed this mode to drive Pitchfork without a terminal.

```sh
fk --mode rpc [--data-dir <dir>] [--url <url>] [--embedded]
```

`--embedded` is only supported with `--mode rpc` or `-p`. Omit it
to connect the Terminal UI to a shared `fkd`.

## Manage the daemon

```sh
fk daemon status | start | stop | restart [--when-idle | --now] [--delay-ms <ms>] [--no-wait-workers]
fk daemon install | uninstall [--host 127.0.0.1] [--port 4790]
fk daemon logs [-f] [-n 80]
fk serve [--port 4790] [--host 127.0.0.1]
```

`status` shows whether `fkd` runs. `start` and `stop` control the
background service. `restart` waits for Workers by default.
`--when-idle` defers the restart until work drains. `--now` restarts
immediately. `--delay-ms` adds a delay before restart.
`--no-wait-workers` skips the wait.

`install` and `uninstall` register a persistent OS user service
(systemd on Linux, launchd on macOS). `logs` prints `fkd.log`.
`-f` tails the log. `-n` sets how many lines to show.
`fk serve` runs `fkd` in the foreground instead of the background.

## Work with threads, the ledger, and the inbox

```sh
fk init [--data-dir <dir>]
fk setup [--auto|--yes] [--dry-run] [--force] [--json] [--data-dir <dir>]
fk pair [--url <url>] [--json]
fk ledger [--limit 20] [--search <query>]
fk thread list | read <id> | fork | send | wait | land | discard
fk inbox [list | approve | deny | answer]
```

`init` creates the data directory and bootstraps the Wiki.
`setup` detects installed coding harnesses (`claude-code`, `codex`,
`antigravity`, `opencode`, `pi`, and built-in `acp-*` agents except
`acp-opencode`) and writes `defaultProvider` to `settings.json` when
unset, preferring native harnesses over ACP agents. It only checks
binary and config file presence and never reads secret values.
`--auto` and `--yes` run non-interactively. `--dry-run` prints the
plan without writing. `--force` replaces an existing
`defaultProvider`. `--json` prints machine-readable output.
`pair` shows the mobile pairing QR code and URI. `--json` prints
machine-readable output. `ledger` reads recent history.
`--search` searches the ledger. `thread` manages Branches and
Workers directly. `inbox` lists pending decisions and resolves
them. See [Fork and Merge](fork-and-merge.md) and
[Communication](communication.md) for the workflow behind these.

## Manage settings

```sh
fk settings [show | path | get | set | unset | edit | validate | schema]
```

These commands edit the single `settings.json` file. `show` prints
current values. `path` prints the file location. `get` and `set`
read and write one key. `unset` removes a key. `edit` opens the
file. `validate` checks the file. `schema` prints the JSON schema.
See [Configuration](configuration.md) for the key list.

## Work with the Wiki and attachments

```sh
fk wiki tree | read <path> | lint | pending | approve <id|--all> | reject <id|--all> [reason] | migrate-frontmatter [--dir <path>] [--dry-run]
fk attach <uri> --provider <p> --title <t> [--summary <s>]
```

`wiki` reads, lints, migrates frontmatter, and reviews Wiki changes. `attach` connects
an external session as a thread. See
[Wiki and Monologue](wiki-and-monologue.md).

## Target a saved server

```sh
fk --server <name> ...
fk servers list | add <name> <url> [--token-file <path>] [--token-env <var>] [--use] | use <name-or-id> | remove <name-or-id>
```

`--server` picks a saved profile from `servers.json`. Tokens come
from a file or an environment variable, never from the profile
itself. See [Configuration](configuration.md) and
[Remote Hosts](remote-hosts.md).

## Manage extensions

```sh
fk ext|extensions list | new <name> [--dir <path>] [--template tool|view|provider|full] [--force] | install <dir> [--approve] | enable <id> | disable <id> | approve <id> | uninstall <id> | doctor | init <id> [--dir <path>] | view | action | run | reload
```

`ext` (alias: `extensions`) manages installed extensions. `install` adds one from a
directory. `--approve` trusts it at install time. `doctor` checks
the extension setup. See [Extensions](extensions.md) and
[Built-in Extensions](builtin-extensions.md).

## Run commands on remote hosts

```sh
fk host list | exec <host> [--cwd <dir>] [--timeout <ms>|--timeout-ms <ms>] [--json] [--script <file|->] [-- <command...>]
fk host sync <host> <localDir> <remoteDir> [--exclude <pattern>]... [--timeout <ms>]
fk terminal run --host <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]
```

`host list` shows connected `fk-runner` hosts. `host exec` runs a
shell command or script on a host. `--cwd` sets the working
directory. `--timeout` caps the run. `--script` runs a file, or
`-` reads from standard input. Everything after `--` is the
command. `host sync` copies a directory to a host.
`--exclude` skips matching paths. `terminal run` is an alias for
`host exec`. See [Remote Hosts](remote-hosts.md).

## Call the MCP tools

```sh
fk mcp tools | call <tool> [--input <json> | '<json>']
```

`tools` lists the MCP tools available to the current role.
`call` runs one tool with JSON arguments (positional JSON, `--input '<json>'`, or piped stdin). Scripts and
automations use this instead of the interactive client. See
[MCP and Tools](mcp-and-tools.md).

## Built-in extension commands

These names run built-in extensions:

```sh
fk accounts | automations | backup | comms | concurrency | git | hosts | keep-awake
fk mcp-servers | notify | onboard | pact | providers | retries | routing | scheduled | secrets | skills
fk tailscale | tasks | topics | usage | workspaces
```

See [Built-in Extensions](builtin-extensions.md) for what each
one does.

## Common flags

These flags work on most commands. Not every command accepts
every flag. Check `fk --help` for the exact form.

| Flag                    | Meaning                                     |
| ----------------------- | ------------------------------------------- |
| `--data-dir <dir>`      | Use a data directory other than the default |
| `--url <url>`           | Connect to a daemon at this URL             |
| `--socket <path>`       | Connect over a Unix socket                  |
| `--token <tok>`         | Bearer token for the daemon                 |
| `--server <name>`       | Use a saved server profile                  |
| `--provider <p>`        | Agent provider for a run                    |
| `--model <m>`           | Model for a run                             |
| `--embedded`            | Start a private daemon instance             |
| `--json`                | Machine-readable output                     |
| `--theme <dark\|light>` | Client theme                                |
| `-f` / `--follow`       | Follow output as it arrives                 |
| `-n <count>`            | Number of lines to show                     |

## The `fkd` and `fk-runner` binaries

`fkd` is the daemon. It owns storage, threads, and extensions.
Start it with `fk daemon start` or `fk serve`. `fk-runner` runs
on remote hosts. It connects back to `fkd` over SSH or a WebSocket
and runs providers and shell commands there. See
[Architecture](architecture.md) for how the pieces fit together.
