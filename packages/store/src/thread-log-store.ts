import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BlobSpillRef,
  BlobStore,
  NewThreadEvent,
  OwnerId,
  SegmentId,
  ThreadEvent,
  ThreadEventReadOptions,
  ThreadLogStore,
} from "@pitchfork/core";

const DEFAULT_SPILL_THRESHOLD_BYTES = 32 * 1024;
const SPILL_PREVIEW_CHARS = 512;
const MAX_CACHED_LIVE_LOGS = 128;

interface LiveOffsetIndex {
  /** Byte start offset of every complete valid JSONL line. */
  readonly offsets: number[];
  /** Byte offset immediately following the last valid indexed line. */
  scannedBytes: number;
  /** Last observed file size in bytes (detects external truncations/appends). */
  fileSize: number;
  /** True once parent directory creation has been verified. */
  dirReady: boolean;
}

export interface ThreadLogStoreOptions {
  readonly spillThresholdBytes?: number;
}

function makePreview(text: string): string {
  if (text.length <= SPILL_PREVIEW_CHARS) {
    return text;
  }
  return `${text.slice(0, SPILL_PREVIEW_CHARS)}... [truncated]`;
}

function sanitizeFilenameSegment(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error(`Invalid log identifier: ${value}`);
  }
  return value;
}

/**
 * Tier B append-only partitioned JSONL store for unified ThreadEvent traces.
 *
 * - Large payloads (> spillThresholdBytes) automatically spill to BlobStore.
 * - Sealed logs get an 8-byte-per-event binary offset index (`.idx`) enabling
 *   O(1) seek reads without scanning earlier events.
 * - Unsealed live logs maintain a bounded in-memory byte-offset index updated
 *   incrementally on append and external growth so tail reads and FTS rebuilds
 *   stay O(1) seek instead of re-parsing the entire JSONL file.
 */
export class FileThreadLogStore implements ThreadLogStore {
  readonly #dataDir: string;
  readonly #blobs: BlobStore;
  readonly #spillThresholdBytes: number;
  readonly #liveIndex = new Map<string, LiveOffsetIndex>();

  constructor(dataDir: string, blobs: BlobStore, options: ThreadLogStoreOptions = {}) {
    this.#dataDir = path.resolve(dataDir);
    this.#blobs = blobs;
    this.#spillThresholdBytes = options.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
    fs.mkdirSync(this.#dataDir, { recursive: true });
  }

  allocateLogPath(ownerId: OwnerId, segmentId?: SegmentId, createdAt: Date = new Date()): string {
    const year = String(createdAt.getUTCFullYear());
    const month = String(createdAt.getUTCMonth() + 1).padStart(2, "0");

    if (ownerId === "main") {
      if (!segmentId) {
        throw new Error("segmentId is required when allocating a log path for main");
      }
      return path.posix.join(
        "segments",
        year,
        month,
        `${sanitizeFilenameSegment(segmentId)}.jsonl`,
      );
    }
    return path.posix.join("threads", year, month, `${sanitizeFilenameSegment(ownerId)}.jsonl`);
  }

  appendEvent(logPath: string, event: NewThreadEvent): ThreadEvent {
    const absPath = this.#resolveSafePath(logPath);
    if (fs.existsSync(this.#indexPath(absPath))) {
      throw new Error(`Cannot append to sealed thread log: ${logPath}`);
    }

    const live = this.#syncLiveIndex(logPath, absPath);
    if (!live.dirReady) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      live.dirReady = true;
    }
    if (live.fileSize > live.scannedBytes) {
      // Truncate any crash-corrupted trailing partial line before appending a new valid record.
      fs.truncateSync(absPath, live.scannedBytes);
      live.fileSize = live.scannedBytes;
    }
    const seq = live.offsets.length + 1;
    const ts = event.ts ?? new Date().toISOString();
    const prepared = this.#spillIfNeeded(event);
    const record: ThreadEvent = {
      ...prepared,
      seq,
      ts,
    };

    const lineBuf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const writeOffset = live.fileSize;
    fs.appendFileSync(absPath, lineBuf);

    // Record exact byte start offset in O(1) without re-reading the file.
    live.offsets.push(writeOffset);
    live.scannedBytes = writeOffset + lineBuf.byteLength;
    live.fileSize = live.scannedBytes;
    return record;
  }

  readEvents(logPath: string, options: ThreadEventReadOptions = {}): ThreadEvent[] {
    const absPath = this.#resolveSafePath(logPath);
    if (!fs.existsSync(absPath)) {
      return [];
    }

    const fromSeq = Math.max(1, Math.floor(options.fromSeq ?? 1));
    const limit = Math.max(0, Math.floor(options.limit ?? 100));
    if (limit === 0) {
      return [];
    }

    const idxPath = this.#indexPath(absPath);
    if (fs.existsSync(idxPath)) {
      return this.#readIndexedSlice(absPath, idxPath, fromSeq, limit);
    }
    return this.#readLiveIndexedSlice(logPath, absPath, fromSeq, limit);
  }

  getEvent(logPath: string, seq: number): ThreadEvent | null {
    if (seq < 1) {
      return null;
    }
    const events = this.readEvents(logPath, { fromSeq: seq, limit: 1 });
    return events[0] ?? null;
  }

  countEvents(logPath: string): number {
    const absPath = this.#resolveSafePath(logPath);
    if (!fs.existsSync(absPath)) {
      return 0;
    }

    const idxPath = this.#indexPath(absPath);
    if (fs.existsSync(idxPath)) {
      const size = fs.statSync(idxPath).size;
      return Math.floor(size / 8);
    }

    return this.#syncLiveIndex(logPath, absPath).offsets.length;
  }

  seal(logPath: string): { readonly eventCount: number; readonly indexPath: string } {
    const absPath = this.#resolveSafePath(logPath);
    const idxPath = this.#indexPath(absPath);
    const relIndexPath = `${logPath}.idx`;

    if (fs.existsSync(idxPath)) {
      const count = Math.floor(fs.statSync(idxPath).size / 8);
      this.#liveIndex.delete(logPath);
      return { eventCount: count, indexPath: relIndexPath };
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    if (!fs.existsSync(absPath)) {
      fs.writeFileSync(absPath, "", "utf8");
    }

    const raw = fs.readFileSync(absPath);
    const offsets: number[] = [];
    let validEndByte = 0;
    let cursor = 0;
    while (cursor < raw.byteLength) {
      const nl = raw.indexOf(0x0a, cursor);
      const end = nl === -1 ? raw.byteLength : nl;
      if (end > cursor) {
        const lineStr = raw.subarray(cursor, end).toString("utf8");
        try {
          JSON.parse(lineStr);
          offsets.push(cursor);
          validEndByte = nl === -1 ? end : nl + 1;
        } catch {
          // Drop corrupted or half-written trailing fragment left by a sudden crash.
          if (nl === -1) {
            break;
          }
        }
      }
      if (nl === -1) {
        break;
      }
      cursor = nl + 1;
    }

    if (validEndByte < raw.byteLength) {
      fs.truncateSync(absPath, validEndByte);
    }

    const idxBuf = Buffer.alloc(offsets.length * 8);
    for (let i = 0; i < offsets.length; i++) {
      idxBuf.writeBigUInt64LE(BigInt(offsets[i]!), i * 8);
    }

    const tempIdx = `${idxPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tempIdx, idxBuf);
    fs.renameSync(tempIdx, idxPath);
    this.#liveIndex.delete(logPath);

    return { eventCount: offsets.length, indexPath: relIndexPath };
  }

  isSealed(logPath: string): boolean {
    const absPath = this.#resolveSafePath(logPath);
    return fs.existsSync(this.#indexPath(absPath));
  }

  /**
   * Single-pass sequential scan of all valid events in a log file (sealed or unsealed).
   * Used by `SqliteSearchIndex.rebuild()` to avoid per-batch `.idx` open/close overhead.
   */
  forEachEvent(logPath: string, visitor: (event: ThreadEvent) => void): void {
    const absPath = this.#resolveSafePath(logPath);
    if (!fs.existsSync(absPath)) {
      return;
    }
    const raw = fs.readFileSync(absPath, "utf8");
    let start = 0;
    const len = raw.length;
    while (start < len) {
      const nl = raw.indexOf("\n", start);
      const end = nl === -1 ? len : nl;
      if (end > start) {
        const line = raw.slice(start, end);
        try {
          visitor(JSON.parse(line) as ThreadEvent);
        } catch {
          // Skip crash-truncated trailing line.
        }
      }
      if (nl === -1) break;
      start = nl + 1;
    }
  }

  #resolveSafePath(logPath: string): string {
    const resolved = path.resolve(this.#dataDir, logPath);
    const rel = path.relative(this.#dataDir, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Thread log path escapes data directory: ${logPath}`);
    }
    return resolved;
  }

  #indexPath(absLogPath: string): string {
    return `${absLogPath}.idx`;
  }

  /**
   * Keeps the in-memory byte-offset table synchronized with an unsealed JSONL file on disk.
   * Scans only newly appended bytes beyond `scannedBytes` (zero JSON.parse for newline-terminated lines,
   * validating only trailing incomplete lines to safely ignore crash-truncated tails).
   */
  #syncLiveIndex(logPath: string, absPath: string): LiveOffsetIndex {
    let entry = this.#liveIndex.get(logPath);
    if (!fs.existsSync(absPath)) {
      if (!entry) {
        entry = { offsets: [], scannedBytes: 0, fileSize: 0, dirReady: false };
        this.#setLiveIndex(logPath, entry);
      }
      return entry;
    }

    const statSize = fs.statSync(absPath).size;
    if (entry && entry.fileSize === statSize) {
      return entry;
    }

    if (!entry || statSize < entry.fileSize) {
      entry = { offsets: [], scannedBytes: 0, fileSize: 0, dirReady: true };
      this.#setLiveIndex(logPath, entry);
    }

    const deltaBytes = statSize - entry.scannedBytes;
    if (deltaBytes > 0) {
      const fd = fs.openSync(absPath, "r");
      try {
        const chunk = Buffer.allocUnsafe(deltaBytes);
        const bytesRead = fs.readSync(fd, chunk, 0, deltaBytes, entry.scannedBytes);
        const base = entry.scannedBytes;
        let cursor = 0;
        let validEnd = base;

        while (cursor < bytesRead) {
          const nl = chunk.indexOf(0x0a, cursor);
          if (nl === -1) {
            // Trailing line without newline: only index if valid JSON (not a crash-truncated fragment).
            if (cursor < bytesRead) {
              const tail = chunk.subarray(cursor, bytesRead).toString("utf8");
              if (tail.trim().startsWith("{")) {
                try {
                  JSON.parse(tail);
                  entry.offsets.push(base + cursor);
                  validEnd = base + bytesRead;
                } catch {
                  // Leave `validEnd` before the partial fragment so future appends or seal() handle it.
                }
              }
            }
            break;
          }

          if (nl > cursor) {
            // Quick sanity check on first non-whitespace byte; ignore corrupt non-JSON lines if any.
            let firstByte = chunk[cursor]!;
            let p = cursor;
            while (p < nl && (firstByte === 0x20 || firstByte === 0x09 || firstByte === 0x0d)) {
              p++;
              firstByte = chunk[p]!;
            }
            if (firstByte === 0x7b) {
              entry.offsets.push(base + cursor);
            }
          }
          validEnd = base + nl + 1;
          cursor = nl + 1;
        }

        entry.scannedBytes = validEnd;
        entry.fileSize = statSize;
      } finally {
        fs.closeSync(fd);
      }
    } else {
      entry.fileSize = statSize;
    }

    return entry;
  }

  #setLiveIndex(logPath: string, entry: LiveOffsetIndex): void {
    if (this.#liveIndex.size >= MAX_CACHED_LIVE_LOGS && !this.#liveIndex.has(logPath)) {
      const oldest = this.#liveIndex.keys().next().value;
      if (oldest !== undefined) {
        this.#liveIndex.delete(oldest);
      }
    }
    this.#liveIndex.set(logPath, entry);
  }

  #parseValidLines(chunk: string): ThreadEvent[] {
    const out: ThreadEvent[] = [];
    for (const line of chunk.split("\n")) {
      if (line.length === 0) continue;
      try {
        out.push(JSON.parse(line) as ThreadEvent);
      } catch {
        // Ignore malformed/truncated trailing fragment.
      }
    }
    return out;
  }

  #readIndexedSlice(
    absPath: string,
    idxPath: string,
    fromSeq: number,
    limit: number,
  ): ThreadEvent[] {
    const total = Math.floor(fs.statSync(idxPath).size / 8);
    const startIdx = fromSeq - 1;
    if (startIdx >= total) {
      return [];
    }

    const endIdxExclusive = Math.min(total, startIdx + limit);
    const idxFd = fs.openSync(idxPath, "r");
    const logFd = fs.openSync(absPath, "r");
    try {
      const startBuf = Buffer.allocUnsafe(8);
      fs.readSync(idxFd, startBuf, 0, 8, startIdx * 8);
      const startByte = Number(startBuf.readBigUInt64LE(0));

      let endByte: number;
      if (endIdxExclusive < total) {
        const endBuf = Buffer.allocUnsafe(8);
        fs.readSync(idxFd, endBuf, 0, 8, endIdxExclusive * 8);
        endByte = Number(endBuf.readBigUInt64LE(0));
      } else {
        endByte = fs.fstatSync(logFd).size;
      }

      const sliceLen = endByte - startByte;
      if (sliceLen <= 0) {
        return [];
      }

      const chunk = Buffer.allocUnsafe(sliceLen);
      fs.readSync(logFd, chunk, 0, sliceLen, startByte);
      return this.#parseValidLines(chunk.toString("utf8"));
    } finally {
      fs.closeSync(idxFd);
      fs.closeSync(logFd);
    }
  }

  #readLiveIndexedSlice(
    logPath: string,
    absPath: string,
    fromSeq: number,
    limit: number,
  ): ThreadEvent[] {
    const live = this.#syncLiveIndex(logPath, absPath);
    const total = live.offsets.length;
    const startIdx = fromSeq - 1;
    if (startIdx >= total) {
      return [];
    }

    const endIdxExclusive = Math.min(total, startIdx + limit);
    const startByte = live.offsets[startIdx]!;
    const endByte = endIdxExclusive < total ? live.offsets[endIdxExclusive]! : live.scannedBytes;
    const sliceLen = endByte - startByte;
    if (sliceLen <= 0) {
      return [];
    }

    const fd = fs.openSync(absPath, "r");
    try {
      const chunk = Buffer.allocUnsafe(sliceLen);
      const bytesRead = fs.readSync(fd, chunk, 0, sliceLen, startByte);
      return this.#parseValidLines(chunk.subarray(0, bytesRead).toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  }

  #spillText(text: string, mime: string): BlobSpillRef | null {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes <= this.#spillThresholdBytes) {
      return null;
    }
    const stored = this.#blobs.put(text);
    return {
      blobHash: stored.blobHash,
      bytes: stored.bytes,
      mime,
      preview: makePreview(text),
    };
  }

  #spillIfNeeded(event: NewThreadEvent): NewThreadEvent {
    switch (event.kind) {
      case "tool_result": {
        if (event.output === undefined) {
          return event;
        }
        const spilled = this.#spillText(event.output, "text/plain");
        if (!spilled) {
          return event;
        }
        const { output: _dropped, ...rest } = event;
        return { ...rest, spilledOutput: spilled };
      }
      case "message": {
        const spilled = this.#spillText(event.text, "text/markdown");
        if (!spilled) {
          return event;
        }
        return { ...event, text: spilled.preview, spilledText: spilled };
      }
      case "thinking": {
        const spilled = this.#spillText(event.text, "text/plain");
        if (!spilled) {
          return event;
        }
        return { ...event, text: spilled.preview, spilledText: spilled };
      }
      case "tool_call": {
        const serialized = JSON.stringify(event.input);
        const spilled = this.#spillText(serialized, "application/json");
        if (!spilled) {
          return event;
        }
        return { ...event, input: { spilled: true }, spilledInput: spilled };
      }
      default:
        return event;
    }
  }
}
