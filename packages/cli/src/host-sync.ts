import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HostExecInput, HostExecResult } from "@pitchfork/core";
import { posixShellQuote } from "./host-exec.js";

const execFileAsync = promisify(execFile);

/** 48 KiB raw -> 64 KiB base64, well below Linux's 128 KiB single-arg limit. */
export const DEFAULT_SYNC_CHUNK_BYTES = 48 * 1024;
export const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
export const DEFAULT_SYNC_CONCURRENCY = 4;
const MAX_SYNC_CONCURRENCY = 8;

export interface HostSyncInput {
  readonly localDir: string;
  readonly remoteDir: string;
  readonly excludes?: readonly string[];
  readonly timeoutMs?: number;
  readonly chunkBytes?: number;
  readonly concurrency?: number;
}

export interface HostArchiveSyncInput {
  readonly archiveBuffer: Buffer;
  readonly remoteDir: string;
  readonly expectedSha256?: string;
  readonly timeoutMs?: number;
  readonly chunkBytes?: number;
  readonly concurrency?: number;
}

export interface HostArchiveFileSyncInput {
  readonly archivePath: string;
  readonly remoteDir: string;
  readonly expectedSha256: string;
  readonly totalBytes: number;
  readonly timeoutMs?: number;
  readonly chunkBytes?: number;
  readonly concurrency?: number;
}

export interface HostSyncResult {
  readonly host: string;
  readonly ok: boolean;
  readonly remoteDir: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly chunks: number;
  readonly durationMs: number;
  readonly error?: string;
}

export type HostExecFn = (hostName: string, input: HostExecInput) => Promise<HostExecResult>;

function clampChunkBytes(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_SYNC_CHUNK_BYTES;
  }
  // Keep multiple of 3 so intermediate base64 chunks have no '=' padding inside stream.
  const clamped = Math.max(1024, Math.min(60 * 1024, Math.floor(value)));
  return Math.max(3, clamped - (clamped % 3));
}

function clampConcurrency(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_SYNC_CONCURRENCY;
  }
  return Math.max(1, Math.min(MAX_SYNC_CONCURRENCY, Math.floor(value)));
}

function validateRemoteDir(remoteDir: string): string {
  const trimmed = remoteDir.trim();
  if (!trimmed) {
    throw new Error("remoteDir is required");
  }
  if (trimmed.includes("\0")) {
    throw new Error("remoteDir contains invalid null byte");
  }
  return trimmed;
}

async function computeFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ sha256: hash.digest("hex"), bytes });
    });
  });
}

/**
 * Pack a local directory into a temporary `.tar.gz` archive respecting `--exclude` patterns,
 * computing its SHA-256 via streaming read without holding the archive in memory.
 */
export async function createTarGzArchiveFile(
  localDir: string,
  excludes: readonly string[] = [],
): Promise<{ readonly archivePath: string; readonly bytes: number; readonly sha256: string }> {
  const resolvedLocal = path.resolve(localDir);
  const stat = fs.statSync(resolvedLocal);
  if (!stat.isDirectory()) {
    throw new Error(`localDir is not a directory: ${resolvedLocal}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fk-host-sync-"));
  const archivePath = path.join(tmpDir, "payload.tar.gz");
  const args: string[] = [];
  for (const pattern of excludes) {
    const trimmed = pattern.trim();
    if (trimmed) {
      args.push(`--exclude=${trimmed}`);
    }
  }
  args.push("-czf", archivePath, "-C", resolvedLocal, ".");

  try {
    await execFileAsync("tar", args, {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      maxBuffer: 4 * 1024 * 1024,
    });
    const { sha256, bytes } = await computeFileSha256(archivePath);
    return { archivePath, bytes, sha256 };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Pack a local directory into a temporary `.tar.gz` archive respecting `--exclude` patterns.
 */
export async function createTarGzArchive(
  localDir: string,
  excludes: readonly string[] = [],
): Promise<{ readonly archivePath: string; readonly buffer: Buffer; readonly sha256: string }> {
  const { archivePath, sha256 } = await createTarGzArchiveFile(localDir, excludes);
  try {
    const buffer = fs.readFileSync(archivePath);
    return { archivePath, buffer, sha256 };
  } catch (err) {
    fs.rmSync(path.dirname(archivePath), { recursive: true, force: true });
    throw err;
  }
}

async function runChunkedUpload(options: {
  readonly exec: HostExecFn;
  readonly targetHost: string;
  readonly remoteDir: string;
  readonly expectedSha256: string;
  readonly totalBytes: number;
  readonly chunkBytes: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly readChunk: (index: number, offset: number, length: number) => Buffer;
}): Promise<HostSyncResult> {
  const {
    exec,
    targetHost,
    remoteDir,
    expectedSha256,
    totalBytes,
    chunkBytes,
    concurrency,
    timeoutMs,
    readChunk,
  } = options;
  const startedAt = Date.now();

  const token = crypto.randomBytes(8).toString("hex");
  const initCmd = [
    "set -eu",
    `REMOTE_DIR=${posixShellQuote(remoteDir)}`,
    'TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/fk-sync-XXXXXX")',
    `printf '%s' "$TMP_DIR"`,
  ].join("\n");

  const initRes = await exec(targetHost, { command: initCmd, timeoutMs });
  if (!initRes.ok) {
    return {
      host: targetHost,
      ok: false,
      remoteDir,
      bytes: totalBytes,
      sha256: expectedSha256,
      chunks: 0,
      durationMs: Date.now() - startedAt,
      error: initRes.error ?? (initRes.stderr.trim() || "Failed to initialize remote temp dir"),
    };
  }
  const remoteTmpDir = initRes.stdout.trim();
  if (!remoteTmpDir || remoteTmpDir.includes("\n")) {
    return {
      host: targetHost,
      ok: false,
      remoteDir,
      bytes: totalBytes,
      sha256: expectedSha256,
      chunks: 0,
      durationMs: Date.now() - startedAt,
      error: `Invalid remote temp directory returned: ${remoteTmpDir}`,
    };
  }

  const remoteB64 = `${remoteTmpDir}/payload-${token}.b64`;
  const remoteTar = `${remoteTmpDir}/payload-${token}.tar.gz`;
  const remoteStage = `${remoteTmpDir}/stage`;
  const cleanupRemote = async () => {
    try {
      await exec(targetHost, {
        command: `rm -rf ${posixShellQuote(remoteTmpDir)}`,
        timeoutMs: 15_000,
      });
    } catch {
      // Best-effort remote cleanup.
    }
  };

  let uploadedChunks = 0;
  try {
    if (totalBytes === 0) {
      throw new Error("Archive payload is empty");
    }
    const totalChunks = Math.ceil(totalBytes / chunkBytes);
    const usePartFiles = totalChunks > 1 && concurrency > 1;
    const partPrefix = `${remoteTmpDir}/part-${token}-`;

    if (usePartFiles) {
      let nextIdx = 0;
      let firstError: string | null = null;
      const workerCount = Math.min(concurrency, totalChunks);

      const uploadWorker = async () => {
        while (firstError === null) {
          const idx = nextIdx++;
          if (idx >= totalChunks) break;
          const offset = idx * chunkBytes;
          const len = Math.min(chunkBytes, totalBytes - offset);
          const b64 = readChunk(idx, offset, len).toString("base64");
          const partPath = `${partPrefix}${String(idx).padStart(6, "0")}.b64`;
          const writeRes = await exec(targetHost, {
            command: `printf '%s' '${b64}' > ${posixShellQuote(partPath)}`,
            timeoutMs,
          });
          if (!writeRes.ok) {
            firstError ??=
              writeRes.error ??
              (writeRes.stderr.trim() || `Failed writing chunk ${idx + 1} to remote host`);
            return;
          }
          uploadedChunks += 1;
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
      if (firstError !== null) {
        await cleanupRemote();
        return {
          host: targetHost,
          ok: false,
          remoteDir,
          bytes: totalBytes,
          sha256: expectedSha256,
          chunks: uploadedChunks,
          durationMs: Date.now() - startedAt,
          error: firstError,
        };
      }
    } else {
      for (let idx = 0; idx < totalChunks; idx++) {
        const offset = idx * chunkBytes;
        const len = Math.min(chunkBytes, totalBytes - offset);
        const b64 = readChunk(idx, offset, len).toString("base64");
        const op = idx === 0 ? ">" : ">>";
        const writeRes = await exec(targetHost, {
          command: `printf '%s' '${b64}' ${op} ${posixShellQuote(remoteB64)}`,
          timeoutMs,
        });
        if (!writeRes.ok) {
          await cleanupRemote();
          return {
            host: targetHost,
            ok: false,
            remoteDir,
            bytes: totalBytes,
            sha256: expectedSha256,
            chunks: uploadedChunks,
            durationMs: Date.now() - startedAt,
            error:
              writeRes.error ??
              (writeRes.stderr.trim() || `Failed writing chunk ${idx + 1} to remote host`),
          };
        }
        uploadedChunks += 1;
      }
    }

    const assembleLines = usePartFiles
      ? [`cat ${posixShellQuote(partPrefix)}*.b64 > "$B64_FILE"`]
      : [];

    const finishCmd = [
      "set -eu",
      `TMP_DIR=${posixShellQuote(remoteTmpDir)}`,
      `B64_FILE=${posixShellQuote(remoteB64)}`,
      `TAR_FILE=${posixShellQuote(remoteTar)}`,
      `STAGE_DIR=${posixShellQuote(remoteStage)}`,
      `REMOTE_DIR=${posixShellQuote(remoteDir)}`,
      `EXPECTED_SHA=${posixShellQuote(expectedSha256)}`,
      `trap 'rm -rf "$TMP_DIR"' EXIT`,
      ...assembleLines,
      `(base64 -d < "$B64_FILE" > "$TAR_FILE" 2>/dev/null || base64 -D -i "$B64_FILE" -o "$TAR_FILE")`,
      `if command -v sha256sum >/dev/null 2>&1; then`,
      `  ACTUAL_SHA=$(sha256sum "$TAR_FILE" | awk '{print $1}')`,
      `elif command -v shasum >/dev/null 2>&1; then`,
      `  ACTUAL_SHA=$(shasum -a 256 "$TAR_FILE" | awk '{print $1}')`,
      `else`,
      `  echo "No sha256sum or shasum available on remote host" >&2`,
      `  exit 1`,
      `fi`,
      `if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then`,
      `  echo "SHA-256 mismatch: expected $EXPECTED_SHA got $ACTUAL_SHA" >&2`,
      `  exit 1`,
      `fi`,
      `mkdir -p "$STAGE_DIR"`,
      `tar -xzf "$TAR_FILE" -C "$STAGE_DIR"`,
      `mkdir -p "$REMOTE_DIR"`,
      `cp -R "$STAGE_DIR"/. "$REMOTE_DIR"/`,
    ].join("\n");

    const finishRes = await exec(targetHost, { command: finishCmd, timeoutMs });
    if (!finishRes.ok) {
      return {
        host: targetHost,
        ok: false,
        remoteDir,
        bytes: totalBytes,
        sha256: expectedSha256,
        chunks: uploadedChunks,
        durationMs: Date.now() - startedAt,
        error:
          finishRes.error ??
          (finishRes.stderr.trim() || "Failed to verify or extract archive on remote host"),
      };
    }

    return {
      host: targetHost,
      ok: true,
      remoteDir,
      bytes: totalBytes,
      sha256: expectedSha256,
      chunks: uploadedChunks,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    await cleanupRemote();
    return {
      host: targetHost,
      ok: false,
      remoteDir,
      bytes: totalBytes,
      sha256: expectedSha256,
      chunks: uploadedChunks,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Upload a `.tar.gz` buffer to a connected remote `fk-runner` host over `host_exec` using
 * bounded parallel chunked base64 transfer, SHA-256 verification, staging extraction, and
 * guaranteed temp cleanup.
 */
export async function syncArchiveToHost(
  exec: HostExecFn,
  hostName: string,
  input: HostArchiveSyncInput,
): Promise<HostSyncResult> {
  const targetHost = hostName.trim();
  if (!targetHost) throw new Error("host is required");
  const remoteDir = validateRemoteDir(input.remoteDir);
  const timeoutMs = input.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const chunkBytes = clampChunkBytes(input.chunkBytes);
  const concurrency = clampConcurrency(input.concurrency);
  const archiveBuffer = input.archiveBuffer;
  const actualSha256 = crypto.createHash("sha256").update(archiveBuffer).digest("hex");
  const expectedSha256 = (input.expectedSha256 ?? actualSha256).trim().toLowerCase();

  if (expectedSha256 !== actualSha256) {
    throw new Error(`Archive SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
  }

  return runChunkedUpload({
    exec,
    targetHost,
    remoteDir,
    expectedSha256,
    totalBytes: archiveBuffer.byteLength,
    chunkBytes,
    concurrency,
    timeoutMs,
    readChunk: (_idx, offset, length) => archiveBuffer.subarray(offset, offset + length),
  });
}

/**
 * Stream a `.tar.gz` archive file from disk to a connected remote `fk-runner` host using
 * bounded parallel chunk reads so large directories never buffer the full archive in memory.
 */
export async function syncArchiveFileToHost(
  exec: HostExecFn,
  hostName: string,
  input: HostArchiveFileSyncInput,
): Promise<HostSyncResult> {
  const targetHost = hostName.trim();
  if (!targetHost) throw new Error("host is required");
  const remoteDir = validateRemoteDir(input.remoteDir);
  const timeoutMs = input.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const chunkBytes = clampChunkBytes(input.chunkBytes);
  const concurrency = clampConcurrency(input.concurrency);
  const expectedSha256 = input.expectedSha256.trim().toLowerCase();

  const fd = fs.openSync(input.archivePath, "r");
  try {
    return await runChunkedUpload({
      exec,
      targetHost,
      remoteDir,
      expectedSha256,
      totalBytes: input.totalBytes,
      chunkBytes,
      concurrency,
      timeoutMs,
      readChunk: (_idx, offset, length) => {
        const buf = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const n = fs.readSync(fd, buf, filled, length - filled, offset + filled);
          if (n <= 0) break;
          filled += n;
        }
        return filled === length ? buf : buf.subarray(0, filled);
      },
    });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Sync a local directory to a connected remote `fk-runner` host over its existing WebSocket
 * transport without opening any HTTP server or stray port.
 */
export async function syncDirToHost(
  exec: HostExecFn,
  hostName: string,
  input: HostSyncInput,
): Promise<HostSyncResult> {
  const { archivePath, bytes, sha256 } = await createTarGzArchiveFile(
    input.localDir,
    input.excludes ?? [],
  );
  const localTmpDir = path.dirname(archivePath);
  try {
    return await syncArchiveFileToHost(exec, hostName, {
      archivePath,
      totalBytes: bytes,
      remoteDir: input.remoteDir,
      expectedSha256: sha256,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.chunkBytes !== undefined ? { chunkBytes: input.chunkBytes } : {}),
      ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
    });
  } finally {
    fs.rmSync(localTmpDir, { recursive: true, force: true });
  }
}
