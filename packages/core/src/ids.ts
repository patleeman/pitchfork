const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

declare const brand: unique symbol;
type Branded<T, B extends string> = T & { readonly [brand]: B };

export type EntryId = Branded<string, "EntryId">;
export type ThreadId = Branded<string, "ThreadId">;
export type SegmentId = Branded<string, "SegmentId">;
export type ApprovalId = Branded<string, "ApprovalId">;
export type AttentionId = Branded<string, "AttentionId">;
export type ProposalId = Branded<string, "ProposalId">;
export type BlobHash = Branded<string, "BlobHash">;
export type OwnerId = "main" | ThreadId;

let lastTimestamp = -1;
const lastRandom = new Uint8Array(10);

function encodeTime(ms: number): string {
  let value = Math.floor(ms);
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    const mod = value % 32;
    chars[i] = CROCKFORD[mod]!;
    value = Math.floor((value - mod) / 32);
  }
  return chars.join("");
}

function encodeRandom(bytes: Uint8Array): string {
  // 80 random bits -> 16 Crockford base32 characters (5 bits each)
  let bits = 0n;
  for (let i = 0; i < 10; i++) {
    bits = (bits << 8n) | BigInt(bytes[i]!);
  }
  const chars = new Array<string>(16);
  for (let i = 15; i >= 0; i--) {
    chars[i] = CROCKFORD[Number(bits & 31n)]!;
    bits >>= 5n;
  }
  return chars.join("");
}

function incrementRandom(bytes: Uint8Array): boolean {
  for (let i = bytes.length - 1; i >= 0; i--) {
    const next = bytes[i]! + 1;
    if (next <= 255) {
      bytes[i] = next;
      return true;
    }
    bytes[i] = 0;
  }
  return false;
}

/**
 * Generates a 26-character monotonic ULID (Crockford Base32, lowercase-safe).
 * Guarantees strict lexicographical ordering even within the same millisecond.
 */
export function generateUlid(nowMs: number = Date.now()): string {
  let ts = Math.floor(nowMs);
  if (ts <= lastTimestamp) {
    ts = lastTimestamp;
    if (!incrementRandom(lastRandom)) {
      ts = lastTimestamp + 1;
      lastTimestamp = ts;
      crypto.getRandomValues(lastRandom);
    }
  } else {
    lastTimestamp = ts;
    crypto.getRandomValues(lastRandom);
  }
  return encodeTime(ts) + encodeRandom(lastRandom);
}

export function newEntryId(nowMs?: number): EntryId {
  return `ent_${generateUlid(nowMs)}` as EntryId;
}

export function newThreadId(nowMs?: number): ThreadId {
  return `thr_${generateUlid(nowMs)}` as ThreadId;
}

export function newSegmentId(nowMs?: number): SegmentId {
  return `seg_${generateUlid(nowMs)}` as SegmentId;
}

export function newApprovalId(nowMs?: number): ApprovalId {
  return `apr_${generateUlid(nowMs)}` as ApprovalId;
}

export function newAttentionId(nowMs?: number): AttentionId {
  return `att_${generateUlid(nowMs)}` as AttentionId;
}

export function newProposalId(nowMs?: number): ProposalId {
  return `prp_${generateUlid(nowMs)}` as ProposalId;
}

export function asBlobHash(value: string): BlobHash {
  if (!isBlobHash(value)) {
    throw new Error(`Invalid blob hash: ${value}`);
  }
  return value;
}

function hasPrefixedUlid(value: string, prefix: string): boolean {
  return value.startsWith(prefix) && ULID_PATTERN.test(value.slice(prefix.length));
}

export function isEntryId(value: string): value is EntryId {
  return hasPrefixedUlid(value, "ent_");
}

export function isThreadId(value: string): value is ThreadId {
  return hasPrefixedUlid(value, "thr_");
}

export function isSegmentId(value: string): value is SegmentId {
  return hasPrefixedUlid(value, "seg_");
}

export function isApprovalId(value: string): value is ApprovalId {
  return hasPrefixedUlid(value, "apr_");
}

export function isAttentionId(value: string): value is AttentionId {
  return hasPrefixedUlid(value, "att_");
}

export function isProposalId(value: string): value is ProposalId {
  return hasPrefixedUlid(value, "prp_");
}

export function isBlobHash(value: string): value is BlobHash {
  return SHA256_PATTERN.test(value);
}
