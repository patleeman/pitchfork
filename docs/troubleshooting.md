# Troubleshooting

Start with the daemon status and logs. Then check the specific
error. Do not edit live databases by hand.

## First checks

```sh
fk daemon status
fk daemon logs -n 80
fk daemon logs -f
fk settings validate
fk ext doctor
```

`fk daemon status` shows service state, data directory, log and
socket paths, and the daemon record. `fk ext doctor` lists
extensions and reports issues. `fk rex doctor` runs diagnostics
for the Terminal UI (`fk`). See [Operations](operations.md) for the daemon
lifecycle and [CLI and TUI](cli-and-tui.md) for client commands.

## Common errors and fixes

- Startup refused on a non-loopback host: set
  `PITCHFORK_API_TOKEN` or a non-empty `PITCHFORK_API_TOKEN_FILE`.
  Do not use `--unsafe-allow-unauthenticated-network` except for
  local testing.
- HTTP `401`: check the Bearer token in the client profile or the
  daemon environment. Test with an unauthenticated request to
  `/api/v1/approvals` first. It should return `401`.
- Client cannot attach: compare the daemon status socket and data
  directory with the client config. Use the same data directory.
- Missing provider: check `/api/v1/providers` and runner logs.
  Confirm the provider and runner are installed. See
  [Providers](providers.md).
- Stuck Worker: check `fk daemon logs -f` and `fk thread list`.
  Restart with `fk daemon restart --when-idle`. A restart never
  auto-approves a pending request.
- Search returns nothing: rebuild the FTS5 index offline, as shown
  below. Do not copy a live `search.db` from another host.
- Extension error: run `fk ext doctor`, then check the extension
  settings and logs. See [Extensions](extensions.md).

## Backups with a consistent snapshot

The `backup` extension uses `VACUUM INTO` with an integrity check
per database. It copies `ledger.db` and every extension database,
packs Wiki history as a `git` bundle, and includes `threads/`,
`blobs/`, `settings.json`, and extension state in a
`pitchfork-backup-<timestamp>.tar.gz` archive. The default output
is `<dataDir>/backups`, with `14` archives kept.

```sh
fk backup run [--remote <host>:/path/to/dir] [--keep 14] [--out <dir>]
fk backup list
fk backup verify <id>
fk backup config
```

Copying a live database alone can drop WAL data. Use `fk backup run`
instead. Run a backup before a restart, an update, or a restore.
Verify every backup you plan to restore with `fk backup verify`.

## Safe restore

1. Stop `fkd` and confirm it stays stopped with `fk daemon status`.
2. Preserve the original directory. Do not delete it yet.
3. Extract a trusted archive into an empty staging directory.
   Inspect `manifest.json` first.
4. Start from the fresh folder. Never overlay old WAL or
   shared-memory files.
5. If present, restore Wiki history with
   `git clone "$RESTORED/wiki.bundle" "$RESTORED/wiki"`. Restore
   external credentials separately.
6. Rebuild the FTS5 index offline, then start `fkd` and verify
   history, search, and Wiki contents.

The archive omits `search.db` because it rebuilds from `ledger.db`
and `threads/`. Run this from a Pitchfork source checkout to rebuild it
after restore:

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

If the restore fails, keep the original directory and try the next
backup. Do not start `fkd` on a half-restored folder.

## After a fix

Run the first checks again and confirm the original error is gone.
Keep the log lines that led to the fix. They help the next person
who sees the same error.
