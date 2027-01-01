# Operations

Run `fkd` as a service, expose it only over a private network, and
back up before you restore. This page covers the live behavior of
today's build. The v0.1 target makes remote auth fail closed; check
your running version before you open a listener.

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

Install makes a persistent user service: systemd on Linux, launchd
on macOS. For foreground use, run `fk serve` with no other daemon on
that data directory.

`PITCHFORK_DATA_DIR` overrides the default data directory. Use
`fk settings path`, `fk settings edit`, and `fk settings validate`
for `settings.json`. Daemon options beat environment variables, which
beat settings, which beat defaults. The default host is loopback.

## Remote access

**Set authentication before you expose a listener.** Today, `fkd`
accepts unauthenticated requests on a non-loopback bind when no token
is set. The v0.1 target fails closed at startup without a token.

Give the daemon a strong random secret via `PITCHFORK_API_TOKEN` or
point `PITCHFORK_API_TOKEN_FILE` at a private, nonempty file. A
missing or empty file can leave authentication disabled. Keep secrets
out of settings and command arguments. Supply the same token to
remote clients and runners as a Bearer token. Test that an
unauthenticated request to `/api/v1/approvals` returns HTTP 401
before peers connect.

Restrict inbound traffic to a private network such as Tailscale.
MCP uses separate scoped tokens.

```sh
: "${PITCHFORK_API_TOKEN:?load the API token first}"
fk serve --host "${TAILSCALE_IP:?set the private address}" --port 4790
```

On trusted peers, set the same address and token:

```sh
fk --url "http://$TAILSCALE_IP:4790"
fk-runner --connect "ws://$TAILSCALE_IP:4790/hosts/ws" --host worker-a --provider codex
```

The runner reconnects after disconnects. Use `--once` for one
connection or stop it with `SIGINT` or `SIGTERM`. For on-demand SSH,
configure an `sshHosts` entry with `sshTarget`, `providers`, and an
optional `runnerBin`. See [Providers](providers.md).

## Secrets vault

The `secrets` extension stores values in a `0600` vault file. Agents
request a secret through a form; the value never enters chat. Do not
print vault contents in logs or docs.

## Backup and restore

1. Pause writes where possible. Run `fk backup run`, `fk backup list`,
   and `fk backup verify <id>`. Protect the archive like live data.
   The `backup` extension uses `VACUUM INTO` with integrity checks per
   database. Copying a live database alone can lose WAL data.
2. To restore, stop the daemon and confirm it stays stopped. Preserve
   the original directory. Extract a trusted archive into an empty
   staging directory. Inspect `manifest.json` in the timestamped
   folder. Use that folder's contents as a fresh data directory. Never
   overlay old WAL or shared-memory files.
3. If present, clone the committed Wiki history with
   `git clone "$RESTORED/wiki.bundle" "$RESTORED/wiki"`. Restore
   external credentials separately. Check paths in settings before
   startup.
4. The archive omits `search.db`. Rebuild the FTS5 index offline,
   then start the daemon on the restored directory and check history,
   search, and Wiki contents.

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

- Client cannot attach: compare the socket and data directory in
  daemon status with the client configuration.
- HTTP 401: check the token in the running process environment.
- Missing provider: check `/api/v1/providers` and the runner connection and
  provider name.
- Incomplete search: rebuild the index offline as above.
- Stuck Worker: check `fk daemon logs -f` and `fk thread list`. A
  restart expires orphaned approvals and interrupts orphaned Workers.
  It never auto-approves a pending request.
