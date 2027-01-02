# Remote Hosts

Pitchfork separates three things that are easy to confuse: the daemon
(`fkd`) that holds state, the clients that talk to it, and remote
runner hosts (`fk-runner`) that execute commands. This page covers all
three. Use [`cli-and-tui.md`](cli-and-tui.md) for the terminal client
and [`mobile.md`](mobile.md) for phone pairing.

## Saved server profiles

All clients connect to one `fkd` at a time, but you can save several
and switch. `fk servers` manages them on the CLI; Desktop's
`ServerSwitcherPopover` and Mobile's `SavedServer` profiles do the same
in their UIs. Every client keeps each server's token isolated, so a
token for one host never leaks to another.

```sh
fk servers list
fk servers add office http://100.64.0.10:4790 --token-file ~/.config/pitchfork/office.token --use
fk servers use office
fk servers remove office
fk --server office ledger --limit 20
```

| Rule        | Detail                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------- |
| Storage     | `~/.config/pitchfork/servers.json` (`PITCHFORK_SERVERS_FILE` or `$XDG_CONFIG_HOME/pitchfork/servers.json` overrides) |
| Permissions | Atomic writes, `0o600` file inside a `0o700` directory                                                               |
| Tokens      | Plaintext `token` fields are rejected; use `--token-file` or `--token-env`                                           |
| Token files | Read fail-closed: symlinks, FIFOs, non-regular files, oversized files, NUL bytes, or empty files are rejected        |

The default daemon port is `4790` (falling back to an ephemeral port on
`EADDRINUSE` during loopback auto-start). Use a placeholder such as
`100.64.0.10` (RFC 6598 shared address space) or `<host>` in examples;
never publish a real host address.

## Pairing transports

`fk pair` discovers endpoints in this order:

| Order | Transport    | When it applies                                   |
| ----- | ------------ | ------------------------------------------------- |
| 1     | `configured` | A URL was passed with `--url` or set in config    |
| 2     | `tailscale`  | A Tailscale address is present on the daemon host |
| 3     | `lan`        | The daemon is reachable on the local network      |
| 4     | `loopback`   | Only the same machine can reach it                |

Each candidate reports a label, URL, `pitchfork://pair` URI, transport,
and `recommended` flag. Pick the recommended candidate first; a phone
on a different network cannot use `lan` or `loopback`. The URI carries
`url`, optional `name`, and optional `token`:

```sh
fk pair --url http://100.64.0.10:4790
fk pair --json
```

Desktop and Mobile accept the same URI; Mobile handles it through
`.onOpenURL`. See [`desktop.md`](desktop.md) and [`mobile.md`](mobile.md).

## Tailscale

The `tailscale` extension (`packages/cli/src/extensions/tailscale.ts`)
probes the local daemon port and reports Tailscale status, so `fk pair`
can prefer a Tailscale candidate. Mobile's ATS rules allow `ts.net`
subdomains with insecure HTTP exceptions for private pairing traffic.
Treat Tailscale as a private network, not as public exposure: keep
tokens on every saved server, and revoke a token when a device leaves.

## Remote runners (`fk host`)

Remote runner hosts run commands and receive file syncs without holding
Pitchfork state. `fk host` drives them:

```sh
fk host list
fk host exec <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]
fk host sync <host> <localDir> <remoteDir> [--exclude <pattern>]... [--timeout <ms>]
```

`fk host exec` runs a shell command or script on a connected
`fk-runner` host. Defaults: 120000 ms timeout (maximum 600000 ms),
512 KiB maximum output, and a 500 ms kill grace period
(`packages/cli/src/host-exec.ts`). `fk host sync` uploads a directory
in 48 KiB chunks, four at a time, with SHA-256 verification
(`packages/cli/src/host-sync.ts`). Both fail closed on bad input:
`sync` rejects unsafe remote directories before uploading anything.

Workers choose runner hosts at fork time, so a Branch can run on a
remote host while Main stays on the daemon. Landing still verifies the
revision under review; a runner result alone is not merge proof. See
[`fork-and-merge.md`](fork-and-merge.md) and
[`architecture.md`](architecture.md).

## Which host am I on?

- **Daemon host:** runs `fkd`, holds the Ledger, Wiki, and settings.
  Check with `fk daemon status` and `fk daemon logs`.
- **Client:** Desktop, Terminal UI (`fk`), or Mobile. It holds no state of its
  own; reloading it preserves drafts because state stays on `fkd`.
- **Runner host:** executes `fk host exec` and `fk host sync` work.
  List connected hosts with `fk host list`.

If a client cannot reach a saved server, check the transport first
(local network vs Tailscale vs loopback), then the token, then the
daemon. See [`troubleshooting.md`](troubleshooting.md) and
[`operations.md`](operations.md).
