import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExtensionKvStore,
  ExtensionMigration,
  ExtensionStorageDb,
  RpcSchemaLike,
  StandardSchemaV1,
} from "@pitchfork/core";
import { RpcError } from "@pitchfork/core";
import { validateConfigAgainstSchema } from "./extension-assets.js";
import { assertNoPrototypePollution, ManifestError } from "./extension-manifest.js";

export const MAX_KV_VALUE_BYTES = 256 * 1024;
export const MAX_SECRET_FILE_BYTES = 256 * 1024;
export const MAX_RESOURCE_FILE_BYTES = 2 * 1024 * 1024;

const SAFE_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const SAFE_CREATE_FLAGS =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW ?? 0);

function isInsideRealDir(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertCleanSegment(seg: string, label: string): void {
  if (
    !seg ||
    seg === "." ||
    seg === ".." ||
    seg.includes("/") ||
    seg.includes("\\") ||
    seg.includes("\0")
  ) {
    throw new Error(`Invalid path segment '${String(seg)}' in ${label}`);
  }
}

/**
 * Walks every directory component from `rootDir` through `relParts`, rejecting any
 * symlink or non-directory, verifying `realpathSync` containment before creating missing
 * segments, and applying `mode` strictly after verification.
 */
export function ensureContainedDirectory(
  rootDir: string,
  relParts: readonly string[],
  mode = 0o700,
): string {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    fs.mkdirSync(absRoot, { recursive: true, mode });
  }
  const rootLstat = fs.lstatSync(absRoot);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(`Root storage directory must be a regular directory: '${absRoot}'`);
  }
  const realRoot = fs.realpathSync(absRoot);
  let cur = realRoot;
  for (const part of relParts) {
    assertCleanSegment(part, "storage path");
    const next = path.join(cur, part);
    if (fs.existsSync(next) || isSymlinkSync(next)) {
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink directory rejected in storage path: '${part}'`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected directory in storage path: '${part}'`);
      }
    } else {
      fs.mkdirSync(next, { mode });
    }
    const realNext = fs.realpathSync(next);
    if (!isInsideRealDir(realRoot, realNext)) {
      throw new Error(`Storage directory escapes root: '${part}'`);
    }
    try {
      fs.chmodSync(realNext, mode);
    } catch (err) {
      void err;
    }
    cur = realNext;
  }
  return cur;
}

function isSymlinkSync(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Reads a regular file via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` with `(dev, ino)` verification. */
export function readFileNoFollow(filePath: string, maxBytes: number, label: string): Buffer {
  const expected = fs.lstatSync(filePath);
  if (expected.isSymbolicLink() || !expected.isFile()) {
    throw new Error(`${label} must be a regular file (symlinks rejected)`);
  }
  const fd = fs.openSync(filePath, SAFE_READ_FLAGS);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== expected.dev || fdStat.ino !== expected.ino) {
      throw new Error(`${label} changed while opening`);
    }
    if (fdStat.size > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    const bufSize = Math.min(16 * 1024, Math.max(1024, maxBytes));
    const chunk = Buffer.allocUnsafe(bufSize);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes a file atomically via `O_CREAT | O_EXCL | O_NOFOLLOW` temp file + rename + chmod. */
export function writeFileSecureAtomic(
  dir: string,
  fileName: string,
  content: string,
  mode = 0o600,
): void {
  assertCleanSegment(fileName, "file name");
  const target = path.join(dir, fileName);
  if (isSymlinkSync(target)) {
    throw new Error(`Refusing to overwrite symlink target: '${fileName}'`);
  }
  const data = Buffer.from(content, "utf8");
  const tmpName = `.${fileName}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const fd = fs.openSync(tmpPath, SAFE_CREATE_FLAGS, mode);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Temp file is not a regular file: '${tmpName}'`);
    }
    fs.writeSync(fd, data, 0, data.byteLength, 0);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      void unlinkErr;
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(tmpPath, mode);
  } catch (err) {
    void err;
  }
  if (isSymlinkSync(target)) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      void unlinkErr;
    }
    throw new Error(`Refusing to overwrite symlink target: '${fileName}'`);
  }
  fs.renameSync(tmpPath, target);
  try {
    fs.chmodSync(target, mode);
  } catch (err) {
    void err;
  }
}

function assertNoForbiddenKeys(value: unknown, label: string): void {
  try {
    assertNoPrototypePollution(value, label);
  } catch (err) {
    if (err instanceof ManifestError) {
      throw new RpcError("invalid", `${label}: ${err.message}`);
    }
    throw err;
  }
}

function isStandardSchema(schema: unknown): schema is StandardSchemaV1 {
  if (!schema || typeof schema !== "object") return false;
  const std = (schema as Record<string, unknown>)["~standard"];
  return (
    Boolean(std) &&
    typeof std === "object" &&
    (std as Record<string, unknown>)["version"] === 1 &&
    typeof (std as Record<string, unknown>)["validate"] === "function"
  );
}

/**
 * Validates an RPC input or output value fail-closed against forbidden keys,
 * Standard Schema v1 (`~standard.validate`), or JSON Schema objects.
 */
export async function validateRpcValue(
  schema: RpcSchemaLike | undefined,
  value: unknown,
  label: string,
): Promise<unknown> {
  assertNoForbiddenKeys(value, label);
  if (!schema) return value;
  if (isStandardSchema(schema)) {
    const result = (await schema["~standard"].validate(value)) as unknown;
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new RpcError("invalid", `${label} validator returned malformed result`);
    }
    const rec = result as Record<string, unknown>;
    if ("issues" in rec && rec["issues"] !== undefined) {
      if (!Array.isArray(rec["issues"])) {
        throw new RpcError("invalid", `${label} validator returned invalid issues field`);
      }
      if (rec["issues"].length > 0) {
        const msgs = rec["issues"].map((i) =>
          i && typeof i === "object" && "message" in i
            ? String((i as { message: unknown }).message)
            : "invalid",
        );
        throw new RpcError(
          "invalid",
          `${label} validation failed: ${msgs.join("; ")}`,
          rec["issues"],
        );
      }
    }
    if (!Object.hasOwn(rec, "value")) {
      throw new RpcError("invalid", `${label} validator failed closed (missing 'value')`);
    }
    assertNoForbiddenKeys(rec["value"], label);
    return rec["value"];
  }
  const issues = validateConfigAgainstSchema(schema as Record<string, unknown>, value);
  if (issues.length > 0) {
    throw new RpcError("invalid", `${label} validation failed: ${issues.join("; ")}`, issues);
  }
  return value;
}

/**
 * Mode-`0600` per-extension secret store at `<dataDir>/ext/<id>/secrets.json`.
 * Never persists secret values in SQLite, `settings.json`, logs, or client APIs.
 */
export class ExtensionSecretStore {
  readonly #dataDir: string;
  readonly #extId: string;

  constructor(dataDir: string, extId: string) {
    this.#dataDir = path.resolve(dataDir);
    this.#extId = extId;
  }

  get filePath(): string {
    return path.join(this.#dataDir, "ext", this.#extId, "secrets.json");
  }

  #safeDir(): string {
    return ensureContainedDirectory(this.#dataDir, ["ext", this.#extId], 0o700);
  }

  readAll(): Record<string, unknown> {
    const dir = this.#safeDir();
    const filePath = path.join(dir, "secrets.json");
    if (!fs.existsSync(filePath) && !isSymlinkSync(filePath)) return {};
    const buf = readFileNoFollow(filePath, MAX_SECRET_FILE_BYTES, "secrets.json");
    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  }

  writePatch(patch: Record<string, unknown>): Record<string, unknown> {
    const dir = this.#safeDir();
    const current = this.readAll();
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) delete next[k];
      else next[k] = v;
    }
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(payload, "utf8") > MAX_SECRET_FILE_BYTES) {
      throw new Error(`Extension secrets.json exceeds ${MAX_SECRET_FILE_BYTES} bytes`);
    }
    writeFileSecureAtomic(dir, "secrets.json", payload, 0o600);
    return next;
  }
}

/** SQLite-backed key-value store with symlink containment and 256 KiB per-value cap. */
export function openExtensionKvStore(
  dataDir: string,
  extId: string,
): {
  readonly kv: ExtensionKvStore;
  close(): void;
} {
  const dir = ensureContainedDirectory(dataDir, ["ext", extId], 0o700);
  for (const name of ["kv.db", "kv.db-wal", "kv.db-shm"]) {
    const p = path.join(dir, name);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink rejected for KV database file: '${name}'`);
      }
      if (!st.isFile()) {
        throw new Error(`Non-regular file rejected for KV database file: '${name}'`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw err;
    }
  }
  const dbPath = path.join(dir, "kv.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS _pf_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at INTEGER
    );
  `);
  // Upgrade existing tables created before `expires_at` existed.
  const cols = db.prepare("PRAGMA table_info(_pf_kv)").all() as { name?: string }[];
  if (!cols.some((c) => c.name === "expires_at")) {
    db.exec("ALTER TABLE _pf_kv ADD COLUMN expires_at INTEGER");
  }

  const getStmt = db.prepare("SELECT value, expires_at FROM _pf_kv WHERE key = ?");
  const setStmt = db.prepare(
    "INSERT INTO _pf_kv (key, value, updated_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, expires_at = excluded.expires_at",
  );
  const delStmt = db.prepare("DELETE FROM _pf_kv WHERE key = ?");
  const listAllStmt = db.prepare(
    "SELECT key FROM _pf_kv WHERE expires_at IS NULL OR expires_at > ? ORDER BY key ASC",
  );
  const listPrefixStmt = db.prepare(
    "SELECT key FROM _pf_kv WHERE key LIKE ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key ASC",
  );

  const kv: ExtensionKvStore = Object.freeze({
    get<T = unknown>(key: string): T | undefined {
      if (typeof key !== "string" || key.length === 0) {
        throw new Error("KV key must be a non-empty string");
      }
      const row = getStmt.get(key) as { value?: string; expires_at?: number | null } | undefined;
      if (!row || typeof row.value !== "string") return undefined;
      if (typeof row.expires_at === "number" && row.expires_at <= Date.now()) {
        delStmt.run(key);
        return undefined;
      }
      return JSON.parse(row.value) as T;
    },
    set(key: string, value: unknown, options?: { readonly ttlMs?: number }): void {
      if (typeof key !== "string" || key.length === 0 || key.length > 256) {
        throw new Error("KV key must be a non-empty string <= 256 chars");
      }
      const encoded = JSON.stringify(value);
      if (encoded === undefined) {
        throw new Error(`KV value for '${key}' is not JSON-serializable`);
      }
      if (Buffer.byteLength(encoded, "utf8") > MAX_KV_VALUE_BYTES) {
        throw new Error(`KV value for '${key}' exceeds ${MAX_KV_VALUE_BYTES} bytes`);
      }
      const expiresAt =
        options?.ttlMs !== undefined && Number.isFinite(options.ttlMs)
          ? Date.now() + Math.max(0, Math.floor(options.ttlMs))
          : null;
      setStmt.run(key, encoded, new Date().toISOString(), expiresAt);
    },
    delete(key: string): boolean {
      const res = delStmt.run(key);
      return Number(res.changes) > 0;
    },
    keys(prefix = ""): readonly string[] {
      const now = Date.now();
      const rows = prefix
        ? (listPrefixStmt.all(`${prefix.replace(/[%_\\]/g, "\\$&")}%`, now) as { key: string }[])
        : (listAllStmt.all(now) as { key: string }[]);
      return rows.map((r) => r.key);
    },
  });

  return {
    kv,
    close: () => {
      try {
        db.close();
      } catch (err) {
        void err;
      }
    },
  };
}

/** Runs idempotent, versioned SQL migrations on an extension SQLite database. */
export function runSqliteMigrations(
  db: ExtensionStorageDb,
  migrations: readonly (string | ExtensionMigration)[],
): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _pf_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT,
      applied_at TEXT NOT NULL
    );
  `);
  const checkStmt = db.prepare("SELECT version FROM _pf_migrations WHERE version = ?");
  const insertStmt = db.prepare(
    "INSERT INTO _pf_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );
  let applied = 0;
  for (let i = 0; i < migrations.length; i++) {
    const raw = migrations[i]!;
    const version = typeof raw === "string" ? i + 1 : raw.version;
    const name =
      typeof raw === "string" ? `migration_${version}` : (raw.name ?? `migration_${version}`);
    const sqls =
      typeof raw === "string" ? [raw] : typeof raw.sql === "string" ? [raw.sql] : raw.sql;
    if (!Number.isInteger(version) || version <= 0) {
      throw new Error(`Invalid migration version '${String(version)}'`);
    }
    if (checkStmt.get(version)) continue;
    db.exec("BEGIN");
    try {
      for (const stmt of sqls) {
        db.exec(stmt);
      }
      insertStmt.run(version, name, new Date().toISOString());
      db.exec("COMMIT");
      applied++;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch (rbErr) {
        void rbErr;
      }
      throw err;
    }
  }
  return applied;
}

/**
 * Validates every segment of `relPath` against `rootDir`, checking symlinks and
 * `realpathSync` containment on the deepest existing ancestor BEFORE any write or `mkdirSync`.
 */
export function resolveScopedResourcePath(rootDir: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`Invalid resource file path: '${String(relPath)}'`);
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute resource file paths are not allowed: '${relPath}'`);
  }
  const realRoot = fs.realpathSync(rootDir);
  if (relPath === "" || relPath === ".") return realRoot;

  const segments = relPath.split("/").filter(Boolean);
  if (segments.some((s) => s === ".." || s === ".")) {
    if (segments.includes("..")) {
      throw new Error(`Resource file path escapes root directory: '${relPath}'`);
    }
  }
  const cleanSegments = segments.filter((s) => s !== ".");
  let cur = realRoot;
  for (let i = 0; i < cleanSegments.length; i++) {
    const seg = cleanSegments[i]!;
    assertCleanSegment(seg, "resource file path");
    const next = path.join(cur, seg);
    if (fs.existsSync(next) || isSymlinkSync(next)) {
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink access denied for resource path: '${relPath}'`);
      }
      const realNext = fs.realpathSync(next);
      if (!isInsideRealDir(realRoot, realNext)) {
        throw new Error(`Resolved resource path escapes root directory: '${relPath}'`);
      }
      cur = realNext;
    } else {
      cur = next;
    }
  }
  const finalRel = path.relative(realRoot, cur);
  if (finalRel.startsWith("..") || path.isAbsolute(finalRel)) {
    throw new Error(`Resource file path escapes root directory: '${relPath}'`);
  }
  return cur;
}

/** Reads a contained resource file safely via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. */
export function readScopedResourceFile(rootDir: string, relPath: string): string {
  const target = resolveScopedResourcePath(rootDir, relPath);
  const buf = readFileNoFollow(target, MAX_RESOURCE_FILE_BYTES, relPath);
  return buf.toString("utf8");
}

/** Writes a contained resource file atomically without following symlinks or escaping before `mkdirSync`. */
export function writeScopedResourceFile(rootDir: string, relPath: string, content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_RESOURCE_FILE_BYTES) {
    throw new Error(`File '${relPath}' exceeds ${MAX_RESOURCE_FILE_BYTES} bytes`);
  }
  // 1. Verify full lexical path + every existing ancestor BEFORE creating any directory.
  const target = resolveScopedResourcePath(rootDir, relPath);
  const realRoot = fs.realpathSync(rootDir);
  const relFromRoot = path.relative(realRoot, target);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new Error(`Resource file path escapes root directory: '${relPath}'`);
  }
  const parts = relFromRoot.split(path.sep);
  const fileName = parts.pop()!;
  // 2. Create/verify each intermediate parent directory one segment at a time.
  const parentDir = ensureContainedDirectory(realRoot, parts, 0o755);
  // 3. Atomically write target using O_EXCL | O_NOFOLLOW temp file.
  writeFileSecureAtomic(parentDir, fileName, content, 0o644);
}

/** Lists direct child entries inside a contained directory. */
export function listScopedResourceDir(rootDir: string, relDir = "."): string[] {
  const target = resolveScopedResourcePath(rootDir, relDir);
  const entries = fs.readdirSync(target, { withFileTypes: true });
  return entries
    .filter((e) => !e.isSymbolicLink())
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => a.localeCompare(b));
}

export function loadScheduleState(dataDir: string, extId: string): Record<string, string> {
  const dir = ensureContainedDirectory(dataDir, ["ext", extId], 0o700);
  const filePath = path.join(dir, "schedules.json");
  if (!fs.existsSync(filePath) && !isSymlinkSync(filePath)) return {};
  try {
    const buf = readFileNoFollow(filePath, MAX_SECRET_FILE_BYTES, "schedules.json");
    const raw = JSON.parse(buf.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveScheduleState(
  dataDir: string,
  extId: string,
  state: Record<string, string>,
): void {
  const dir = ensureContainedDirectory(dataDir, ["ext", extId], 0o700);
  writeFileSecureAtomic(dir, "schedules.json", `${JSON.stringify(state, null, 2)}\n`, 0o600);
}
