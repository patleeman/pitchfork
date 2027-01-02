# Operations

Run `fkd` as a local service, expose it only over a private network,
and verify backups before you restore.

## Install

### Release installer (`scripts/install.sh`)

The POSIX `sh` installer downloads the release tarball for your OS and
architecture, requires Node.js 24 or newer, and supports macOS
(`arm64` / `x86_64`) and Linux (`x86_64` / `arm64` for CLI and `fk-rex`;
Desktop bundles ship for macOS `arm64` and Linux `x86_64`):

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh
```

Flags: `--version vX.Y.Z`, `--prefix DIR` (default `~/.local`),
`--dry-run`, and `--skip-tui`.

Before touching `--prefix`, `install.sh` validates the SemVer tag,
fetches `SHA256SUMS.txt`, verifies every archive's SHA-256 checksum,
and rejects archives containing absolute paths, `..` traversal,
backslashes, symlinks, hardlinks, FIFOs, or device nodes. It installs
transactionally with backups and full rollback on failure or signal.

### Homebrew and GitHub Releases

`.github/workflows/release.yml` runs on `v*` tags and builds:

- `fk-rex` stripped release binaries (`x86_64-unknown-linux-gnu`,
  `aarch64-apple-darwin`, `x86_64-apple-darwin`).
- Portable CLI tarballs with `fk`, `fkd`, `fk-runner`, hoisted prod
  dependencies, and the built Desktop web UI (zero symlinks/hardlinks).
- `Pitchfork-<version>.dmg` (signed when Apple secrets are configured,
  unsigned otherwise).
- `SHA256SUMS.txt`, `install.sh`, and a rendered Homebrew formula
  (`pitchfork.rb`) from `packaging/homebrew/pitchfork.rb.tmpl` via
  `scripts/render-homebrew-formula.mjs`.

## Local daemon

```sh
fk daemon install
fk daemon status
fk daemon logs -f
fk daemon start
fk daemon stop
fk daemon restart
fk daemon uninstall
```

`install` creates a user service (systemd on Linux, launchd on macOS).
For foreground use, run `fk serve` with no other daemon on that data
directory.

## Daemon lifecycle

`fk daemon` manages one daemon per data directory. `status` reports
whether the service is installed and active, the data directory, log
and socket paths, and the discovered daemon record. `logs` reads
`fkd.log`; add `-f` to follow it and `-n 80` to limit the last lines.

```sh
fk daemon install [--host 127.0.0.1] [--port 4790]
fk daemon status
fk daemon logs -f
fk daemon start
fk daemon stop
fk daemon restart [--when-idle | --now] [--delay-ms <ms>] [--no-wait-workers]
fk daemon uninstall
```

Install writes a systemd `--user` unit named `pitchfork.service`
(`Restart=on-failure`, two seconds between restarts) on Linux or a
launchd plist on macOS, then starts the service and waits for `fkd`
to report healthy. The daemon writes its discovery record to
`<dataDir>/daemon.json`, so clients attach through that record instead
of a guessed port. Uninstall stops the daemon first, then removes
the unit or plist. On other operating systems, install fails with a
clear message and a detached `fk serve` run is the fallback.

Use one data directory per service. Two daemons on the same directory
can overwrite each other's discovery record and lock the same databases.
Use `PITCHFORK_DATA_DIR` to separate test and production data.

See [Usage and limits](usage-and-limits.md) for worker caps, retries,
and keep-awake, and [Troubleshooting](troubleshooting.md) for
diagnostics and restore steps.

## Restart safety

`restart` stops and starts the daemon. Use `--when-idle` to wait
until active workers finish, `--now` to restart at once, and
`--delay-ms` to add a delay before stopping. `--no-wait-workers`
restarts without waiting for workers.

A restart does not approve pending requests. It expires orphaned
approvals and interrupts orphaned Workers. Check the result with
`fk thread list` and `fk daemon logs -f`. If a turn was interrupted,
re-run it from the thread instead of assuming it finished.

To stop work cleanly, pause writes where possible, run a backup,
then restart. Do not edit live database files by hand.

## Updating and release verification

Reinstall with the same installer and add `--version vX.Y.Z` to pin
a release. The installer verifies `SHA256SUMS.txt` before it writes
anything, and it rolls back on failure or signal. After updating,
run `fk daemon restart`, then `fk daemon status` and
`fk settings validate`.

Verify a downloaded release the same way: download `SHA256SUMS.txt`
and the archive, then compare the SHA-256 value. Do not skip this
check for a tarball from a shared host. Homebrew users update with
the normal package manager and then restart the daemon.

Check [CLI reference](cli-reference.md) for exact flags and
[Configuration](configuration.md) for precedence and settings keys.

`PITCHFORK_DATA_DIR` overrides the default data directory. Use
`fk settings path`, `fk settings edit`, and `fk settings validate` for
`settings.json`. Flags beat environment variables, which beat settings,
which beat defaults. The default bind host is loopback (`127.0.0.1`).

## Remote access and fail-closed auth

`fkd` **fails closed** when bound to a non-loopback address without an
API token. Startup refuses unless you set `PITCHFORK_API_TOKEN` or
`PITCHFORK_API_TOKEN_FILE` (or explicitly pass
`--unsafe-allow-unauthenticated-network` for local testing only).

If `PITCHFORK_API_TOKEN_FILE` is set to a missing, unreadable, or empty
file, `fkd` exits loudly instead of starting without authentication.
Keep secrets out of `settings.json` and command arguments. Supply the
same Bearer token to remote clients (`servers.json` via `--token-file`
or `--token-env`, Desktop Keychain, Mobile Keychain) and runners.

Test that an unauthenticated request to `/api/v1/approvals` returns
HTTP `401` before peers connect. Restrict inbound traffic to a private
network such as Tailscale. MCP uses separate scoped tokens.

```sh
: "${PITCHFORK_API_TOKEN:?load the API token first}"
fk serve --host "${TAILSCALE_IP:?set the private address}" --port 4790
```

On trusted peers:

```sh
fk servers add office "http://$TAILSCALE_IP:4790" --token-file ~/.config/pitchfork/office.token --use
fk --server office ledger --limit 20

# fk-runner authenticates independently of servers.json via PITCHFORK_API_TOKEN (or --token).
PITCHFORK_API_TOKEN="$(cat ~/.config/pitchfork/office.token)" \
  fk-runner --connect "ws://$TAILSCALE_IP:4790/hosts/ws" --host worker-a --provider codex
```

`fk-runner` does not read `servers.json`; pass its token through
`PITCHFORK_API_TOKEN` or `--token`. See [CLI and TUI](cli-and-tui.md)
for `servers.json` hardening (`0o600` atomic writes and
FIFO/symlink-safe `tokenFile` reads).

## Secrets vault

The `secrets` extension stores values in a `0600` vault file. Agents
request secrets through `ask_human(kind: "secret")` and masked entry in
the Attention Dock. Values never enter chat history or logs.

## Monologue cold-start default

Internal Monologue starts **disabled** (`enabled: false`) on fresh
installs. Enable it explicitly in Settings once you want periodic
background sweeps. Existing installs with `enabled: true` keep their
setting untouched. See [Wiki and Monologue](wiki-and-monologue.md).

## Backup and restore

1. Pause writes where possible. Run `fk backup run`, `fk backup list`,
   and `fk backup verify <id>`. The `backup` extension uses
   `VACUUM INTO` with integrity checks per database. Copying a live
   database alone can drop WAL data.
2. To restore, stop `fkd` and confirm it stays stopped. Preserve the
   original directory. Extract a trusted archive into an empty staging
   directory, inspect `manifest.json`, and start from the fresh folder.
   Never overlay old WAL or shared-memory files.
3. If present, clone the committed Wiki history with
   `git clone "$RESTORED/wiki.bundle" "$RESTORED/wiki"`. Restore
   external credentials separately.
4. The archive omits `search.db`. Rebuild the FTS5 index offline from
   a Pitchfork source checkout, then start `fkd` and verify history,
   search, and Wiki contents:

```sh
node --input-type=module - "${RESTORED:?set restored directory}" <<'JS'
import { openDataStore } from './packages/store/dist/index.js'
const store = openDataStore(process.argv[2])
try {
  console.log(store.search.rebuild(store.ledger, store.threadLogs))
} finally {
  store.close()
}
JS
```

## Troubleshooting

- Client cannot attach: compare daemon status socket/data directory
  with client config.
- Refused startup on non-loopback host: set `PITCHFORK_API_TOKEN` or a
  non-empty `PITCHFORK_API_TOKEN_FILE`.
- HTTP `401`: check the Bearer token in the client profile or daemon
  environment.
- Missing provider: check `/api/v1/providers` and runner logs.
- Incomplete search: rebuild `search.db` offline as shown above.
- Stuck Worker: check `fk daemon logs -f` and `fk thread list`. A
  restart expires orphaned approvals and interrupts orphaned Workers.
  It never auto-approves a pending request.
