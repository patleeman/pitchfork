import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

const execFileAsync = promisify(execFile);
const BACKUP_HISTORY_MAX_ROWS = 500;
const BACKUP_HISTORY_MAX_AGE_DAYS = 30;

export async function computeFileSha256(
  filePath: string,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let sizeBytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ sha256: hash.digest("hex"), sizeBytes });
    });
  });
}

export interface BackupOptions {
  readonly dataDir: string;
  readonly outDir?: string;
  /** Optional `host:/path/to/dir` target synced via `scp` (for example `backup-host:/backups/pitchfork`). */
  readonly remote?: string;
  /** Number of backup archives to retain locally and remotely (default 14). */
  readonly keep?: number;
}

export interface BackupResult {
  readonly archivePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly sqliteDbs: readonly string[];
  readonly wikiBundled: boolean;
  readonly remotePath?: string;
  readonly prunedLocal: number;
}

export interface BackupRecord {
  readonly id: string;
  readonly status: "succeeded" | "failed";
  readonly archivePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly sqliteDbs: readonly string[];
  readonly wikiBundled: boolean;
  readonly remotePath?: string;
  readonly error?: string;
  readonly durationMs: number;
  readonly createdAt: string;
}

interface BackupConfig {
  readonly remote: string;
  readonly keep: number;
  readonly outDir: string;
}

interface RawBackupRow {
  readonly id: string;
  readonly status: "succeeded" | "failed";
  readonly archive_path: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly sqlite_dbs_json: string;
  readonly wiki_bundled: number;
  readonly remote_path: string | null;
  readonly error: string | null;
  readonly duration_ms: number;
  readonly created_at: string;
}

function hydrateBackupRow(r: RawBackupRow): BackupRecord {
  let dbs: string[] = [];
  try {
    const parsed = JSON.parse(r.sqlite_dbs_json);
    if (Array.isArray(parsed)) dbs = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    dbs = [];
  }
  return {
    id: r.id,
    status: r.status,
    archivePath: r.archive_path,
    sizeBytes: r.size_bytes,
    sha256: r.sha256,
    sqliteDbs: dbs,
    wikiBundled: r.wiki_bundled === 1,
    durationMs: r.duration_ms,
    createdAt: r.created_at,
    ...(r.remote_path !== null ? { remotePath: r.remote_path } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
  };
}

function sqlStringLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function vacuumSqliteConsistent(sourceDbPath: string, destDbPath: string): void {
  fs.mkdirSync(path.dirname(destDbPath), { recursive: true });
  const src = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    src.exec("PRAGMA busy_timeout = 10000;");
    src.exec(`VACUUM INTO ${sqlStringLiteral(destDbPath)};`);
  } finally {
    src.close();
  }
  const check = new DatabaseSync(destDbPath, { readOnly: true });
  try {
    const row = check.prepare("PRAGMA integrity_check").get() as
      | { integrity_check?: string }
      | undefined;
    if (row?.integrity_check !== "ok") {
      throw new Error(
        `SQLite integrity check failed for ${destDbPath}: ${String(row?.integrity_check)}`,
      );
    }
  } finally {
    check.close();
  }
}

function copyIfExists(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

function pruneOldArchives(dir: string, keep: number): number {
  if (!fs.existsSync(dir) || keep <= 0) return 0;
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^pitchfork-backup-\d{8}-\d{6}\.tar\.gz$/.test(f))
    .sort()
    .reverse();
  let removed = 0;
  for (const old of files.slice(keep)) {
    try {
      fs.rmSync(path.join(dir, old), { force: true });
      removed++;
    } catch {
      // ignore
    }
  }
  return removed;
}

/**
 * Creates a consistent, verified point-in-time backup of a Pitchfork data directory:
 * - Live WAL-safe SQLite `VACUUM INTO` + `PRAGMA integrity_check` for `ledger.db` and all extension DBs
 * - Full `git bundle` of `wiki/` and Pages working tree including local Git history
 * - Copies of `threads/`, `blobs/`, `settings.json`, `extensions/`, and extension scripts/state
 * - Packs into `<outDir>/pitchfork-backup-<timestamp>.tar.gz` and optionally syncs to a remote SSH host.
 */
function prepareBackupStage(options: BackupOptions) {
  const dataDir = path.resolve(options.dataDir);
  if (!fs.existsSync(dataDir)) {
    throw new Error(`Pitchfork data directory does not exist: ${dataDir}`);
  }
  const outDir = path.resolve(options.outDir ?? path.join(dataDir, "backups"));
  const keep = parseKeepCount(options.keep);
  fs.mkdirSync(outDir, { recursive: true });

  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-backup-stage-"));
  const stageDir = path.join(stageRoot, `pitchfork-backup-${stamp}`);
  fs.mkdirSync(stageDir, { recursive: true });

  const sqliteDbs: string[] = [];
  try {
    const ledgerDb = path.join(dataDir, "ledger.db");
    if (fs.existsSync(ledgerDb)) {
      vacuumSqliteConsistent(ledgerDb, path.join(stageDir, "ledger.db"));
      sqliteDbs.push("ledger.db");
    }

    const extRoot = path.join(dataDir, "ext");
    if (fs.existsSync(extRoot)) {
      for (const entry of fs.readdirSync(extRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const extSrc = path.join(extRoot, entry.name);
        const extDst = path.join(stageDir, "ext", entry.name);
        fs.mkdirSync(extDst, { recursive: true });
        for (const child of fs.readdirSync(extSrc, { withFileTypes: true })) {
          const srcPath = path.join(extSrc, child.name);
          const dstPath = path.join(extDst, child.name);
          if (child.isFile() && child.name.endsWith(".db")) {
            vacuumSqliteConsistent(srcPath, dstPath);
            sqliteDbs.push(`ext/${entry.name}/${child.name}`);
          } else if (
            child.isFile() &&
            (child.name.endsWith("-wal") || child.name.endsWith("-shm"))
          ) {
          } else {
            copyIfExists(srcPath, dstPath);
          }
        }
      }
    }

    copyIfExists(path.join(dataDir, "pages"), path.join(stageDir, "pages"));
    copyIfExists(path.join(dataDir, "designs"), path.join(stageDir, "designs"));
    copyIfExists(path.join(dataDir, "threads"), path.join(stageDir, "threads"));
    copyIfExists(path.join(dataDir, "blobs"), path.join(stageDir, "blobs"));
    copyIfExists(path.join(dataDir, "settings.json"), path.join(stageDir, "settings.json"));
    copyIfExists(path.join(dataDir, "extensions"), path.join(stageDir, "extensions"));

    return {
      dataDir,
      outDir,
      keep,
      now,
      stamp,
      stageRoot,
      stageDir,
      sqliteDbs,
      archiveName: `pitchfork-backup-${stamp}.tar.gz`,
      archivePath: path.join(outDir, `pitchfork-backup-${stamp}.tar.gz`),
    };
  } catch (err) {
    fs.rmSync(stageRoot, { recursive: true, force: true });
    throw err;
  }
}

function writeBackupManifest(
  stage: ReturnType<typeof prepareBackupStage>,
  wikiBundled: boolean,
): void {
  const manifest = {
    version: 1,
    createdAt: stage.now.toISOString(),
    hostname: os.hostname(),
    dataDir: stage.dataDir,
    sqliteDbs: stage.sqliteDbs,
    wikiBundled,
    note: "search.db is omitted because it rebuilds deterministically from ledger.db and threads/.",
  };
  fs.writeFileSync(
    path.join(stage.stageDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
}

export function parseKeepCount(keep: unknown): number {
  if (keep === undefined) return 14;
  if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 1 || keep > 10_000) {
    throw new Error(`Invalid backup retention count '${String(keep)}' (expected integer 1..10000)`);
  }
  return keep;
}

export function quoteRemoteShellArg(val: string): string {
  if (val.includes("\0")) {
    throw new Error("Remote path contains NUL byte");
  }
  return `'${val.replace(/'/g, "'\\''")}'`;
}

const SAFE_SSH_HOST_RE = /^(?:[A-Za-z0-9._-]+@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)$/;

export function parseRemoteTarget(remote: string): {
  readonly host: string;
  readonly remoteDir: string;
} {
  let host = "";
  let remoteDir = "";
  const trimmed = remote.trim();
  const bracketStart = trimmed.startsWith("[")
    ? 0
    : trimmed.includes("@[")
      ? trimmed.indexOf("@[") + 1
      : -1;
  if (bracketStart >= 0) {
    const bracketEnd = trimmed.indexOf("]", bracketStart + 1);
    if (bracketEnd < 0 || trimmed[bracketEnd + 1] !== ":") {
      throw new Error(`Invalid remote target '${remote}' (expected [ipv6]:/path/to/dir)`);
    }
    host = trimmed.slice(0, bracketEnd + 1).trim();
    remoteDir = trimmed.slice(bracketEnd + 2).trim();
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Invalid remote target '${remote}' (expected host:/path/to/dir)`);
    }
    host = trimmed.slice(0, colonIdx).trim();
    remoteDir = trimmed.slice(colonIdx + 1).trim();
  }
  if (!host || !remoteDir) {
    throw new Error(`Invalid remote target '${remote}' (expected host:/path/to/dir)`);
  }
  if (host.startsWith("-") || !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error(
      `Invalid SSH host '${host}': only hostname/user@hostname/IP characters are allowed`,
    );
  }
  if (remoteDir.startsWith("-")) {
    throw new Error(`Invalid remote directory '${remoteDir}': must not start with '-'`);
  }
  for (let i = 0; i < remoteDir.length; i++) {
    const code = remoteDir.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error("Invalid remote directory: control characters are not allowed");
    }
  }
  return { host, remoteDir };
}

export function buildRemoteMkdirCommand(remoteDir: string): string {
  return `mkdir -p -- ${quoteRemoteShellArg(remoteDir)}`;
}

export function buildRemotePruneCommand(remoteDir: string, keep: number): string {
  const safeKeep = parseKeepCount(keep);
  return `cd -- ${quoteRemoteShellArg(remoteDir)} && ls -1t pitchfork-backup-*.tar.gz 2>/dev/null | tail -n +${safeKeep + 1} | while IFS= read -r f; do rm -f -- "$f"; done`;
}

/**
 * Synchronous backup helper retained for compatibility with existing callers/tests.
 */
export function createPitchforkBackup(options: BackupOptions): BackupResult {
  const stage = prepareBackupStage(options);
  let wikiBundled = false;

  try {
    const wikiDir = path.join(stage.dataDir, "wiki");
    if (fs.existsSync(path.join(wikiDir, ".git"))) {
      const bundlePath = path.join(stage.stageDir, "wiki.bundle");
      execFileSync("git", ["-C", wikiDir, "bundle", "create", bundlePath, "--all"], {
        stdio: "pipe",
      });
      execFileSync("git", ["-C", wikiDir, "bundle", "verify", bundlePath], { stdio: "pipe" });
      wikiBundled = true;
    }

    writeBackupManifest(stage, wikiBundled);

    execFileSync(
      "tar",
      ["-czf", stage.archivePath, "-C", stage.stageRoot, `pitchfork-backup-${stage.stamp}`],
      { stdio: "pipe" },
    );
    execFileSync("tar", ["-tzf", stage.archivePath], { stdio: "pipe" });

    const archiveBuf = fs.readFileSync(stage.archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");
    const sizeBytes = archiveBuf.byteLength;
    const prunedLocal = pruneOldArchives(stage.outDir, stage.keep);

    let remotePath: string | undefined;
    if (options.remote && options.remote.includes(":")) {
      const { host, remoteDir } = parseRemoteTarget(options.remote);
      execFileSync("ssh", ["-o", "BatchMode=yes", "--", host, buildRemoteMkdirCommand(remoteDir)], {
        stdio: "pipe",
      });
      const destSpec = `${host}:${remoteDir.replace(/\/+$/, "")}/${stage.archiveName}`;
      execFileSync("scp", ["-q", "-p", "--", stage.archivePath, destSpec], { stdio: "pipe" });
      execFileSync(
        "ssh",
        ["-o", "BatchMode=yes", "--", host, buildRemotePruneCommand(remoteDir, stage.keep)],
        { stdio: "pipe" },
      );
      remotePath = destSpec;
    }

    return {
      archivePath: stage.archivePath,
      sizeBytes,
      sha256,
      createdAt: stage.now.toISOString(),
      sqliteDbs: stage.sqliteDbs,
      wikiBundled,
      ...(remotePath !== undefined ? { remotePath } : {}),
      prunedLocal,
    };
  } finally {
    fs.rmSync(stage.stageRoot, { recursive: true, force: true });
  }
}

/**
 * Event-loop-friendly backup helper used by the daemon extension:
 * uses async `execFile` for `git`/`tar`/`ssh`/`scp` and streams SHA-256 hashing.
 */
export async function createPitchforkBackupAsync(options: BackupOptions): Promise<BackupResult> {
  const stage = prepareBackupStage(options);
  let wikiBundled = false;

  try {
    const wikiDir = path.join(stage.dataDir, "wiki");
    if (fs.existsSync(path.join(wikiDir, ".git"))) {
      const bundlePath = path.join(stage.stageDir, "wiki.bundle");
      await execFileAsync("git", ["-C", wikiDir, "bundle", "create", bundlePath, "--all"]);
      await execFileAsync("git", ["-C", wikiDir, "bundle", "verify", bundlePath]);
      wikiBundled = true;
    }

    writeBackupManifest(stage, wikiBundled);

    await execFileAsync("tar", [
      "-czf",
      stage.archivePath,
      "-C",
      stage.stageRoot,
      `pitchfork-backup-${stage.stamp}`,
    ]);
    await execFileAsync("tar", ["-tzf", stage.archivePath]);

    const { sha256, sizeBytes } = await computeFileSha256(stage.archivePath);
    const prunedLocal = pruneOldArchives(stage.outDir, stage.keep);

    let remotePath: string | undefined;
    if (options.remote && options.remote.includes(":")) {
      const { host, remoteDir } = parseRemoteTarget(options.remote);
      await execFileAsync("ssh", [
        "-o",
        "BatchMode=yes",
        "--",
        host,
        buildRemoteMkdirCommand(remoteDir),
      ]);
      const destSpec = `${host}:${remoteDir.replace(/\/+$/, "")}/${stage.archiveName}`;
      await execFileAsync("scp", ["-q", "-p", "--", stage.archivePath, destSpec]);
      await execFileAsync("ssh", [
        "-o",
        "BatchMode=yes",
        "--",
        host,
        buildRemotePruneCommand(remoteDir, stage.keep),
      ]);
      remotePath = destSpec;
    }

    return {
      archivePath: stage.archivePath,
      sizeBytes,
      sha256,
      createdAt: stage.now.toISOString(),
      sqliteDbs: stage.sqliteDbs,
      wikiBundled,
      ...(remotePath !== undefined ? { remotePath } : {}),
      prunedLocal,
    };
  } finally {
    fs.rmSync(stage.stageRoot, { recursive: true, force: true });
  }
}

/**
 * Built-in `backup` extension:
 * Moves all Pitchfork backup management out of core CLI into a client-agnostic extension with:
 * - Isolated SQLite backup history & saved remote/retention settings (`ext/backup/backup.db`)
 * - Declarative `list_detail` view (`Ctrl+E` / `/backup`) with `[b] Backup now`, `[c] Configure`, `[v] Verify`, `[d] Delete`
 * - Dynamic CLI command (`fk backup [run | list | config | verify]`)
 * - Supervisor MCP tools (`backup_run`, `backup_list`, `backup_config`, `backup_verify`) for agent or automation scripts
 */
export function createBackupExtension(): PitchforkExtension {
  return {
    id: "backup",
    name: "Backups",
    version: "0.1.0",
    description:
      "Consistent WAL-safe SQLite, Tree Wiki, and blob backups with optional remote SSH sync.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("backup");
      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_history (
          id              TEXT PRIMARY KEY,
          status          TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
          archive_path    TEXT NOT NULL DEFAULT '',
          size_bytes      INTEGER NOT NULL DEFAULT 0,
          sha256          TEXT NOT NULL DEFAULT '',
          sqlite_dbs_json TEXT NOT NULL DEFAULT '[]',
          wiki_bundled    INTEGER NOT NULL DEFAULT 0,
          remote_path     TEXT NULL,
          error           TEXT NULL,
          duration_ms     INTEGER NOT NULL DEFAULT 0,
          created_at      TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_backup_history_created
          ON backup_history(created_at DESC);
      `);

      const defaultOutDir = path.join(api.runtime.store.dataDir, "backups");

      api.settings.define(
        [
          {
            key: "remote",
            label: "Remote target",
            description: "Optional SSH/scp destination (for example host:/backups/pitchfork).",
            type: "string",
            default: "",
          },
          {
            key: "keep",
            label: "Retention count",
            description: "Maximum number of local backup archives to retain.",
            type: "integer",
            min: 1,
            max: 365,
            default: 14,
          },
          {
            key: "outDir",
            label: "Backup directory",
            description:
              "Local output directory for backup archives (blank uses <dataDir>/backups).",
            type: "string",
            default: "",
          },
        ],
        "Backup archive destination and retention settings stored in settings.json.",
      );
      api.settings.onChange(() => api.emitUpdate("backup"));

      const parseConfiguredKeep = (raw: unknown): number => {
        if (raw === undefined) return 14;
        if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 365) {
          throw new Error(
            `Invalid backup retention count '${String(raw)}' (expected integer 1..365)`,
          );
        }
        return raw;
      };

      const getConfig = (): BackupConfig => {
        const s = api.settings.get<Partial<BackupConfig>>();
        const rawOut = typeof s.outDir === "string" ? s.outDir.trim() : "";
        return {
          remote: typeof s.remote === "string" ? s.remote : "",
          keep: parseConfiguredKeep(s.keep),
          outDir: rawOut || defaultOutDir,
        };
      };

      const setConfig = (patch: Partial<BackupConfig>): BackupConfig => {
        const cur = getConfig();
        const nextRemote = patch.remote !== undefined ? patch.remote.trim() : cur.remote;
        const nextKeep = patch.keep !== undefined ? parseConfiguredKeep(patch.keep) : cur.keep;
        const nextOutDir =
          patch.outDir !== undefined && patch.outDir.trim() ? patch.outDir.trim() : cur.outDir;
        api.settings.update({
          remote: nextRemote,
          keep: nextKeep,
          outDir: nextOutDir === defaultOutDir ? "" : nextOutDir,
        });
        api.emitUpdate("backup");
        return getConfig();
      };

      const listHistory = (limit = 30): BackupRecord[] => {
        const rows = db
          .prepare("SELECT * FROM backup_history ORDER BY created_at DESC LIMIT ?")
          .all(Math.max(1, Math.min(200, limit))) as unknown as RawBackupRow[];
        return rows.map(hydrateBackupRow);
      };

      const findRecord = (id: string): BackupRecord | null => {
        const row = db.prepare("SELECT * FROM backup_history WHERE id = ?").get(id) as unknown as
          | RawBackupRow
          | undefined;
        return row ? hydrateBackupRow(row) : null;
      };

      const pruneBackupHistory = (): void => {
        const cutoff = new Date(
          Date.now() - BACKUP_HISTORY_MAX_AGE_DAYS * 86_400_000,
        ).toISOString();
        db.prepare("DELETE FROM backup_history WHERE created_at < ?").run(cutoff);
        db.prepare(
          `DELETE FROM backup_history WHERE id NOT IN (
             SELECT id FROM backup_history ORDER BY created_at DESC LIMIT ?
           )`,
        ).run(BACKUP_HISTORY_MAX_ROWS);
      };
      pruneBackupHistory();

      const runBackup = async (override?: {
        readonly remote?: string;
        readonly keep?: number;
        readonly outDir?: string;
      }): Promise<{ readonly record: BackupRecord; readonly prunedLocal: number }> => {
        const cfg = getConfig();
        const remote = override?.remote !== undefined ? override.remote.trim() : cfg.remote;
        const keep = override?.keep !== undefined ? override.keep : cfg.keep;
        const outDir =
          override?.outDir !== undefined && override.outDir.trim()
            ? override.outDir.trim()
            : cfg.outDir;

        const id = `bak_${crypto.randomBytes(6).toString("hex")}`;
        const t0 = Date.now();
        try {
          const res = await createPitchforkBackupAsync({
            dataDir: api.runtime.store.dataDir,
            outDir,
            keep,
            ...(remote.length > 0 ? { remote } : {}),
          });
          const durationMs = Date.now() - t0;
          db.prepare(
            `INSERT INTO backup_history (
               id, status, archive_path, size_bytes, sha256, sqlite_dbs_json,
               wiki_bundled, remote_path, error, duration_ms, created_at
             ) VALUES (?, 'succeeded', ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          ).run(
            id,
            res.archivePath,
            res.sizeBytes,
            res.sha256,
            JSON.stringify(res.sqliteDbs),
            res.wikiBundled ? 1 : 0,
            res.remotePath ?? null,
            durationMs,
            res.createdAt,
          );
          pruneBackupHistory();
          api.emitUpdate("backup");
          return { record: findRecord(id)!, prunedLocal: res.prunedLocal };
        } catch (err) {
          const durationMs = Date.now() - t0;
          const msg = err instanceof Error ? err.message : String(err);
          const nowIso = new Date().toISOString();
          db.prepare(
            `INSERT INTO backup_history (
               id, status, archive_path, size_bytes, sha256, sqlite_dbs_json,
               wiki_bundled, remote_path, error, duration_ms, created_at
             ) VALUES (?, 'failed', '', 0, '', '[]', 0, ?, ?, ?, ?)`,
          ).run(id, remote || null, msg, durationMs, nowIso);
          pruneBackupHistory();
          api.emitUpdate("backup");
          throw err;
        }
      };

      const verifyRecord = async (
        id: string,
      ): Promise<{ readonly ok: boolean; readonly message: string }> => {
        const rec = findRecord(id);
        if (!rec) return { ok: false, message: `Backup record not found: ${id}` };
        if (!rec.archivePath || !fs.existsSync(rec.archivePath)) {
          return { ok: false, message: `Local archive missing: ${rec.archivePath || "(none)"}` };
        }
        const { sha256: actualSha, sizeBytes } = await computeFileSha256(rec.archivePath);
        if (rec.sha256 && actualSha !== rec.sha256) {
          return {
            ok: false,
            message: `Checksum mismatch for ${path.basename(rec.archivePath)} (expected ${rec.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          };
        }
        await execFileAsync("tar", ["-tzf", rec.archivePath]);
        return {
          ok: true,
          message: `Verified ${path.basename(rec.archivePath)} (${Math.max(1, Math.round(sizeBytes / 1024))} KB, sha256:${actualSha.slice(0, 12)} ok)`,
        };
      };

      // 1. Supervisor MCP tools
      api.registerTool(
        {
          name: "backup_run",
          description:
            "Create a consistent WAL-safe SQLite + Wiki + blobs backup archive and optionally sync to the configured remote SSH host.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              remote: {
                type: "string",
                description:
                  "Optional SSH target override (for example backup-host:/backups/pitchfork)",
              },
              keep: {
                type: "integer",
                description: "Archive retention count (default from backup config)",
              },
              out_dir: { type: "string", description: "Local backup directory override" },
            },
          },
        },
        async (_claims, args) => {
          const hasKeep = args["keep"] !== undefined;
          const keep = hasKeep ? parseConfiguredKeep(args["keep"]) : undefined;
          const { record, prunedLocal } = await runBackup({
            ...(typeof args["remote"] === "string" ? { remote: args["remote"] } : {}),
            ...(keep !== undefined ? { keep } : {}),
            ...(typeof args["out_dir"] === "string" ? { outDir: args["out_dir"] } : {}),
          });
          return { backup: record, prunedLocal };
        },
      );

      api.registerTool(
        {
          name: "backup_list",
          description: "List recent Pitchfork backup runs and active backup configuration.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: { limit: { type: "integer" } },
          },
        },
        (_claims, args) => ({
          config: getConfig(),
          backups: listHistory(typeof args["limit"] === "number" ? args["limit"] : 20),
        }),
      );

      api.registerTool(
        {
          name: "backup_config",
          description:
            "Read or update default backup remote target, retention count, or local output directory.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              remote: { type: "string" },
              keep: { type: "integer" },
              out_dir: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const hasUpdate =
            typeof args["remote"] === "string" ||
            args["keep"] !== undefined ||
            typeof args["out_dir"] === "string";
          const config = hasUpdate
            ? setConfig({
                ...(typeof args["remote"] === "string" ? { remote: args["remote"] } : {}),
                ...(args["keep"] !== undefined ? { keep: args["keep"] as number } : {}),
                ...(typeof args["out_dir"] === "string" ? { outDir: args["out_dir"] } : {}),
              })
            : getConfig();
          return { config };
        },
      );

      api.registerTool(
        {
          name: "backup_verify",
          description:
            "Verify the SHA-256 checksum and tar integrity of a recorded local backup archive.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        async (_claims, args) => verifyRecord(String(args["id"] ?? "")),
      );

      // 2. Client-agnostic declarative view + actions
      api.registerView(
        {
          id: "backup",
          title: "Backups",
          description: "Consistent SQLite, Wiki, and blob archives",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const cfg = getConfig();
          const history = listHistory(30);
          const items: ExtensionViewItem[] = history.map((b) => {
            const name = b.archivePath ? path.basename(b.archivePath) : b.id;
            const kb = Math.max(1, Math.round(b.sizeBytes / 1024));
            const exists = b.archivePath ? fs.existsSync(b.archivePath) : false;
            return {
              id: b.id,
              label: name,
              badge: b.status === "succeeded" ? `${kb} KB · ${b.durationMs}ms` : "failed",
              description: b.remotePath
                ? `synced -> ${b.remotePath}`
                : exists
                  ? "local"
                  : "pruned locally",
              detailMarkdown: [
                `- **Status**: **${b.status}** (${b.durationMs}ms at \`${b.createdAt.slice(0, 19)}Z\`)`,
                ...(b.archivePath
                  ? [
                      `- **Local archive**: \`${b.archivePath}\` (${exists ? `${kb} KB` : "missing/pruned"})`,
                    ]
                  : []),
                ...(b.sha256 ? [`- **SHA-256**: \`${b.sha256}\``] : []),
                `- **SQLite DBs**: ${b.sqliteDbs.join(", ") || "none"}`,
                `- **Wiki Git bundle**: ${b.wikiBundled ? "verified" : "none"}`,
                ...(b.remotePath ? [`- **Remote sync**: \`${b.remotePath}\``] : []),
                ...(b.error ? [`- **Error**: ${b.error}`] : []),
              ].join("\n"),
              actions: [
                {
                  id: "verify",
                  label: "Verify",
                  key: "v",
                  style: "primary",
                  payload: { id: b.id },
                },
                {
                  id: "delete",
                  label: "Delete",
                  key: "d",
                  style: "danger",
                  confirm: `Delete backup record and local file '${name}'?`,
                  payload: { id: b.id },
                },
              ],
            };
          });

          return {
            kind: "list_detail",
            title: "Backups",
            summary: `${history.length} recorded · keep ${cfg.keep} · remote: ${cfg.remote || "local only"}`,
            emptyMessage:
              "No backups yet. Press [b] to run a backup now, or [c] to configure remote SSH sync.",
            items,
            globalActions: [
              { id: "run_now", label: "Backup now", key: "b", style: "primary" },
              {
                id: "configure",
                label: "Configure",
                key: "c",
                fields: [
                  {
                    name: "remote",
                    label: "Remote SSH target",
                    kind: "text",
                    placeholder: "backup-host:/backups/pitchfork",
                    defaultValue: cfg.remote,
                  },
                  {
                    name: "keep",
                    label: "Retain count",
                    kind: "number",
                    required: true,
                    defaultValue: cfg.keep,
                  },
                  {
                    name: "out_dir",
                    label: "Local backup dir",
                    kind: "text",
                    defaultValue: cfg.outDir,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("run_now", async (payload) => {
        const hasKeep = payload["keep"] !== undefined;
        const keep = hasKeep ? parseConfiguredKeep(payload["keep"]) : undefined;
        const { record } = await runBackup({
          ...(typeof payload["remote"] === "string" ? { remote: payload["remote"] } : {}),
          ...(keep !== undefined ? { keep } : {}),
          ...(typeof payload["out_dir"] === "string" ? { outDir: payload["out_dir"] } : {}),
        });
        const kb = Math.max(1, Math.round(record.sizeBytes / 1024));
        return {
          ok: true,
          message: `Backup ${path.basename(record.archivePath)} (${kb} KB)${record.remotePath ? ` synced to ${record.remotePath}` : ""}.`,
          data: record,
          refresh: true,
        };
      });

      api.registerAction("configure", (payload) => {
        const updated = setConfig({
          ...(typeof payload["remote"] === "string" ? { remote: payload["remote"] } : {}),
          ...(payload["keep"] !== undefined ? { keep: payload["keep"] as number } : {}),
          ...(typeof payload["out_dir"] === "string" ? { outDir: payload["out_dir"] } : {}),
        });
        return {
          ok: true,
          message: `Backup config saved (remote: ${updated.remote || "local only"}, keep: ${updated.keep}).`,
          data: updated,
          refresh: true,
        };
      });

      api.registerAction("verify", async (payload) => {
        const res = await verifyRecord(String(payload["id"] ?? ""));
        return { ok: res.ok, message: res.message, refresh: false };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "");
        const rec = findRecord(id);
        if (!rec) return { ok: false, message: `Backup not found: ${id}`, refresh: false };
        if (rec.archivePath && fs.existsSync(rec.archivePath)) {
          try {
            fs.rmSync(rec.archivePath, { force: true });
          } catch {
            // ignore
          }
        }
        db.prepare("DELETE FROM backup_history WHERE id = ?").run(id);
        api.emitUpdate("backup");
        return { ok: true, message: `Deleted backup ${id}.`, refresh: true };
      });

      // 3. Dynamic CLI subcommand (`fk backup ...`)
      api.registerCommand(
        {
          name: "backup",
          description: "Create, list, verify, or configure consistent Pitchfork backups.",
          usage:
            "fk backup [run | list | config | verify <id>] [--remote backup-host:/backups/pitchfork] [--keep 14] [--out <dir>]",
        },
        async (args) => {
          const first = args[0];
          const isExplicitSub =
            first === "run" || first === "list" || first === "config" || first === "verify";
          const sub = isExplicitSub ? first : "run";
          const flagArgs = isExplicitSub ? args.slice(1) : args;

          let remote: string | undefined;
          let outDir: string | undefined;
          let keep: number | undefined;
          const positional: string[] = [];
          for (let i = 0; i < flagArgs.length; i++) {
            const a = flagArgs[i]!;
            if (a === "--remote" && flagArgs[i + 1] !== undefined) remote = flagArgs[++i]!;
            else if (a === "--out" && flagArgs[i + 1] !== undefined) outDir = flagArgs[++i]!;
            else if (a === "--keep" && flagArgs[i + 1] !== undefined) keep = Number(flagArgs[++i]!);
            else positional.push(a);
          }

          if (sub === "list") {
            const history = listHistory(25);
            if (history.length === 0)
              return { ok: true, output: "No backups recorded.", data: { backups: [] } };
            const lines = history.map(
              (b) =>
                `${b.id}  ${b.createdAt.slice(0, 19)}Z  ${b.status.padEnd(9)}  ${Math.max(1, Math.round(b.sizeBytes / 1024))}KB  ${b.remotePath ?? b.archivePath}`,
            );
            return { ok: true, output: lines.join("\n"), data: { backups: history } };
          }

          if (sub === "config") {
            const hasPatch = remote !== undefined || keep !== undefined || outDir !== undefined;
            const cfg = hasPatch
              ? setConfig({
                  ...(remote !== undefined ? { remote } : {}),
                  ...(keep !== undefined ? { keep } : {}),
                  ...(outDir !== undefined ? { outDir } : {}),
                })
              : getConfig();
            return {
              ok: true,
              output: `remote:  ${cfg.remote || "(none — local only)"}\nkeep:    ${cfg.keep}\nout dir: ${cfg.outDir}`,
              data: { config: cfg },
            };
          }

          if (sub === "verify") {
            const targetId = positional[0];
            if (!targetId) return { ok: false, output: "Usage: fk backup verify <backup-id>" };
            const res = await verifyRecord(targetId);
            return { ok: res.ok, output: res.message, data: res };
          }

          const { record, prunedLocal } = await runBackup({
            ...(remote !== undefined ? { remote } : {}),
            ...(keep !== undefined ? { keep } : {}),
            ...(outDir !== undefined ? { outDir } : {}),
          });
          const kb = Math.max(1, Math.round(record.sizeBytes / 1024));
          const output = [
            `Backup created: ${record.archivePath} (${kb} KB, sha256:${record.sha256.slice(0, 12)})`,
            `SQLite DBs:     ${record.sqliteDbs.join(", ") || "none"} (VACUUM INTO + integrity_check ok)`,
            `Wiki bundle:    ${record.wikiBundled ? "verified" : "none"}`,
            ...(record.remotePath ? [`Remote sync:    ${record.remotePath}`] : []),
            ...(prunedLocal > 0 ? [`Pruned local:   ${prunedLocal} old archive(s)`] : []),
          ].join("\n");
          return { ok: true, output, data: { backup: record, prunedLocal } };
        },
      );
    },
  };
}
