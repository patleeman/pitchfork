# Operations

## Local daemon

Run `fk daemon install` for a persistent user service on Linux (systemd user
unit) or macOS (launchd). Check `fk daemon status` and `fk daemon logs -f`.
Use `fk daemon start`, `stop`, `restart` or `uninstall` as needed. For foreground
operation use `fk serve` with no other daemon using that data directory.

`PITCHFORK_DATA_DIR` overrides the default `$XDG_DATA_HOME/pitchfork` or
`~/.local/share/pitchfork`. Use `fk settings path`, `fk settings edit` and
`fk settings validate` for the JSONC file `settings.json`. Explicit daemon
options take precedence over environment variables, then settings and defaults.
The default host is loopback and port zero requests an assigned port.

## Private network and runners

**Set up authentication before exposing a listener.** Restrict inbound traffic
to trusted hosts with Tailscale access rules or an equivalent encrypted network.
The API accepts requests without authentication when no token is configured.
Health checks and public extension routes can remain open even with a token.
MCP uses separate scoped tokens.

Give the daemon a strong random secret via `PITCHFORK_API_TOKEN` or point
`PITCHFORK_API_TOKEN_FILE` at a private, nonempty file. A missing or empty file
can leave authentication disabled. Keep secrets out of settings and command
arguments. Configure the service environment separately from your shell.
Supply the same `PITCHFORK_API_TOKEN` to remote clients and runners for Bearer
authentication. Test that an unauthenticated request to `/api/v1/approvals`
returns HTTP 401 before allowing peers to connect.

On the daemon host, set `TAILSCALE_IP` to its private address. With the network
restricted and token loaded, run the foreground daemon.

```sh
: "${PITCHFORK_API_TOKEN:?load the API token first}"
fk serve --host "${TAILSCALE_IP:?set the private address}" --port 4790
```

On trusted peers, set the same address and token. Run the client and runner
in separate terminals. Install the selected provider on the runner host.

```sh
fk --url "http://$TAILSCALE_IP:4790"
fk-runner --connect "ws://$TAILSCALE_IP:4790/hosts/ws" --host worker-a --provider codex
```

The outbound runner reconnects after disconnects. Use `--once` for one connection
or stop it with SIGINT or SIGTERM. For on-demand SSH instead, configure an
`sshHosts` entry with `sshTarget`, `providers` and optional `runnerBin`. The
runner uses stdio when launched without `--connect`.

## Backup and restore

1. Pause writes where possible. Run `fk backup run`, `fk backup list` and
   `fk backup verify <id>`. Protect the archive like the live data. The
   [backup extension](../packages/cli/src/extensions/backup.ts) uses
   `VACUUM INTO` and integrity checks per database. Databases and files can
   reflect different instants. Copying a live database alone can lose WAL data.
2. To restore, stop the daemon and confirm it remains stopped. Preserve the
   original directory. Extract a trusted archive into an empty staging directory.
   Inspect `manifest.json` inside the timestamped folder. Use that folder’s
   contents as a fresh data directory. Never overlay old WAL or shared-memory files.
3. If present, clone the committed wiki history with
   `git clone "$RESTORED/wiki.bundle" "$RESTORED/wiki"`, where `RESTORED` is
   the absolute path of the restored data directory. Restore external credentials
   separately. Check paths in settings before startup.
4. The archive omits `search.db`. From a built checkout, rebuild the FTS5
   index offline, then start the daemon pointed at the restored directory and
   check history, search results and wiki contents.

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

If the client cannot attach, compare the socket and data directory in daemon
status with the client configuration. For HTTP 401, check the token in the
running process environment. For missing providers, check `/providers` in
the TUI and the runner’s connection and provider name. For incomplete search
results, rebuild the index offline as above.
