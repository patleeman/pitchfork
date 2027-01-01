import fs from "node:fs";
import path from "node:path";
import type { BlobHash, BlobStore } from "@pitchfork/core";

export const MAX_VISUAL_BYTES = 12 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export type VisualImageMimeType = "image/png" | "image/jpeg" | "image/webp";
export type VisualVideoMimeType = "video/mp4" | "video/webm";
export type VisualMimeType = VisualImageMimeType | VisualVideoMimeType;
export type VisualKind = "image" | "video";

export type AudioMimeType = "audio/mp4" | "audio/mpeg" | "audio/wav" | "audio/ogg" | "audio/webm";

export interface StoredVisualBlob {
  readonly blobHash: BlobHash;
  readonly sha256: string;
  readonly kind: VisualKind;
  readonly mimeType: VisualMimeType;
  readonly bytes: number;
  readonly url: string;
  readonly path: string;
  readonly created: boolean;
}

export interface StoredAudioBlob {
  readonly blobHash: BlobHash;
  readonly sha256: string;
  readonly kind: "audio";
  readonly mimeType: AudioMimeType;
  readonly bytes: number;
  readonly url: string;
  readonly path: string;
  readonly created: boolean;
}

export type ByteRangeParseResult =
  | { readonly kind: "ok"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" };

/** HEIF/AVIF still-image brands rejected before checking compatible MP4 video/audio brands. */
const MP4_IMAGE_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);

const MP4_VIDEO_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "avc1",
  "mp41",
  "mp42",
  "mp71",
  "hvc1",
  "hev1",
  "av01",
  "vp09",
  "qt  ",
  "MSNV",
  "dash",
  "cmfc",
  "f4v ",
]);

const MP4_AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "mp4a", "f4a ", "f4b "]);

const OGG_OPUS_HEAD = Buffer.from("OpusHead", "ascii");
const OGG_VORBIS_HEAD = Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]); // \x01vorbis
const OGG_FLAC_HEAD = Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]); // \x7fFLAC
const OGG_SPEEX_HEAD = Buffer.from("Speex   ", "ascii");

function readIsoBmffFtypBrands(data: Buffer): string[] | null {
  if (data.length < 16) return null;
  if (data[4] !== 0x66 || data[5] !== 0x74 || data[6] !== 0x79 || data[7] !== 0x70) {
    return null;
  }
  const boxSize = data.readUInt32BE(0);
  if (boxSize < 16 || boxSize > Math.min(data.length, 4096)) {
    return null;
  }
  const brands: string[] = [data.subarray(8, 12).toString("ascii")];
  for (let off = 16; off + 4 <= Math.min(boxSize, 128); off += 4) {
    brands.push(data.subarray(off, off + 4).toString("ascii"));
  }
  return brands;
}

/** Reads an EBML variable-length integer (VINT) ID (preserving marker bit) or data size. */
function readEbmlVint(
  data: Buffer,
  offset: number,
  stripMarker: boolean,
): { readonly value: number; readonly nextOffset: number } | null {
  if (offset >= data.length) return null;
  const first = data[offset]!;
  if (first === 0) return null;

  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || offset + len > data.length) return null;

  let value = stripMarker ? first & (mask - 1) : first;
  for (let i = 1; i < len; i++) {
    value = value * 256 + data[offset + i]!;
  }
  if (!Number.isSafeInteger(value)) return null;
  return { value, nextOffset: offset + len };
}

/**
 * Strictly parses the EBML Header element (`0x1A45DFA3`) and verifies its `DocType`
 * child element (`0x4282`) equals exactly `"webm"`. Never scans segment/payload bytes.
 */
function isWebmEbml(data: Buffer): boolean {
  if (
    data.length < 16 ||
    data[0] !== 0x1a ||
    data[1] !== 0x45 ||
    data[2] !== 0xdf ||
    data[3] !== 0xa3
  ) {
    return false;
  }
  const headerSize = readEbmlVint(data, 4, true);
  if (!headerSize || headerSize.value <= 0 || headerSize.value > 4096) {
    return false;
  }
  const headerEnd = headerSize.nextOffset + headerSize.value;
  if (headerEnd > data.length) {
    return false;
  }

  let off = headerSize.nextOffset;
  while (off < headerEnd) {
    const elemId = readEbmlVint(data, off, false);
    if (!elemId) return false;
    const elemSize = readEbmlVint(data, elemId.nextOffset, true);
    if (!elemSize) return false;
    const bodyStart = elemSize.nextOffset;
    const bodyEnd = bodyStart + elemSize.value;
    if (bodyEnd > headerEnd) return false;
    if (elemId.value === 0x4282) {
      const docType = data.subarray(bodyStart, bodyEnd).toString("ascii").replace(/\0+$/, "");
      return docType === "webm";
    }
    off = bodyEnd;
  }
  return false;
}

function isMpegFrameSync(data: Buffer, offset: number): boolean {
  if (offset + 4 > data.length) return false;
  const b0 = data[offset]!;
  const b1 = data[offset + 1]!;
  const b2 = data[offset + 2]!;
  const syncOk = b0 === 0xff && (b1 & 0xe0) === 0xe0;
  const versionOk = ((b1 >> 3) & 0x03) !== 0x01;
  const layerOk = ((b1 >> 1) & 0x03) !== 0x00;
  const bitrateOk = ((b2 >> 4) & 0x0f) !== 0x0f;
  const sampleRateOk = ((b2 >> 2) & 0x03) !== 0x03;
  return syncOk && versionOk && layerOk && bitrateOk && sampleRateOk;
}

function isMpegAudioHeader(data: Buffer): boolean {
  if (data.length < 4) return false;
  // ID3v2 header: validate header, skip declared synchsafe tag length (plus optional footer),
  // and require a real MPEG audio frame sync header immediately afterward.
  if (data.length >= 10 && data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    if (
      data[3]! >= 0xff ||
      data[4]! >= 0xff ||
      data[6]! >= 0x80 ||
      data[7]! >= 0x80 ||
      data[8]! >= 0x80 ||
      data[9]! >= 0x80
    ) {
      return false;
    }
    const tagSize =
      ((data[6]! & 0x7f) << 21) |
      ((data[7]! & 0x7f) << 14) |
      ((data[8]! & 0x7f) << 7) |
      (data[9]! & 0x7f);
    const hasFooter = (data[5]! & 0x10) !== 0;
    const frameOffset = 10 + tagSize + (hasFooter ? 10 : 0);
    return isMpegFrameSync(data, frameOffset);
  }
  return isMpegFrameSync(data, 0);
}

function hasPrefix(buf: Buffer, prefix: Buffer): boolean {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

/**
 * Validates the first `OggS` page structure and requires a known audio identification
 * packet (`OpusHead`, `\x01vorbis`, `\x7fFLAC`, or `Speex   `).
 */
function isOggAudioStream(data: Buffer): boolean {
  if (
    data.length < 28 ||
    data[0] !== 0x4f ||
    data[1] !== 0x67 ||
    data[2] !== 0x67 ||
    data[3] !== 0x53 ||
    data[4] !== 0x00
  ) {
    return false;
  }
  const pageSegments = data[26]!;
  const payloadStart = 27 + pageSegments;
  if (payloadStart >= data.length) {
    return false;
  }
  let packetLen = 0;
  for (let i = 0; i < pageSegments; i++) {
    const lace = data[27 + i]!;
    packetLen += lace;
    if (lace < 255) break;
  }
  if (packetLen < 5 || payloadStart + packetLen > data.length) {
    return false;
  }
  const packet = data.subarray(payloadStart, payloadStart + packetLen);
  return (
    hasPrefix(packet, OGG_OPUS_HEAD) ||
    hasPrefix(packet, OGG_VORBIS_HEAD) ||
    hasPrefix(packet, OGG_FLAC_HEAD) ||
    hasPrefix(packet, OGG_SPEEX_HEAD)
  );
}

/**
 * Validates magic bytes strictly for raster proof images (PNG, JPEG, WebP) and
 * short motion clips (MP4 ISO BMFF, WebM EBML).
 * Rejects SVG, HTML, GIF, non-WebM Matroska, HEIC/AVIF (even with `isom` compatible brands),
 * audio-only M4A, and arbitrary binaries.
 */
export function detectVisualMimeType(data: Buffer): VisualMimeType | null {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  const brands = readIsoBmffFtypBrands(data);
  if (brands) {
    if (brands.some((b) => MP4_IMAGE_BRANDS.has(b))) return null;
    const major = brands[0]!;
    if (MP4_AUDIO_BRANDS.has(major)) return null;
    if (MP4_VIDEO_BRANDS.has(major)) return "video/mp4";
    if (brands.slice(1).some((b) => MP4_VIDEO_BRANDS.has(b))) return "video/mp4";
    return null;
  }
  if (isWebmEbml(data)) {
    return "video/webm";
  }
  return null;
}

/**
 * Validates magic bytes strictly for audio clips (`audio/mp4`, `audio/mpeg`, `audio/wav`,
 * `audio/ogg`, `audio/webm`). Rejects images, HTML, SVG, text, HEIC/AVIF, bare ID3 tags,
 * empty Ogg headers, and arbitrary binaries.
 */
export function detectAudioMimeType(data: Buffer): AudioMimeType | null {
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x41 &&
    data[10] === 0x56 &&
    data[11] === 0x45
  ) {
    return "audio/wav";
  }
  if (isOggAudioStream(data)) {
    return "audio/ogg";
  }
  const brands = readIsoBmffFtypBrands(data);
  if (brands) {
    if (brands.some((b) => MP4_IMAGE_BRANDS.has(b))) return null;
    const major = brands[0]!;
    if (MP4_AUDIO_BRANDS.has(major)) return "audio/mp4";
    if (brands.slice(1).some((b) => MP4_AUDIO_BRANDS.has(b))) return "audio/mp4";
    return null;
  }
  if (isMpegAudioHeader(data)) {
    return "audio/mpeg";
  }
  if (isWebmEbml(data)) {
    return "audio/webm";
  }
  return null;
}

/**
 * Parses a single HTTP `Range: bytes=...` header value against `totalBytes`.
 * Multi-range requests, malformed syntax, negative bounds, and out-of-bounds ranges
 * return `{ kind: "unsatisfiable" }` so the server responds with `416`.
 */
export function parseByteRange(rangeHeader: string, totalBytes: number): ByteRangeParseResult {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    return { kind: "unsatisfiable" };
  }
  const trimmed = rangeHeader.trim();
  const match = /^bytes=([^,]+)$/i.exec(trimmed);
  if (!match) return { kind: "unsatisfiable" };
  const spec = match[1]!.trim();
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return { kind: "unsatisfiable" };
  const rawStart = parts[1]!;
  const rawEnd = parts[2]!;
  if (!rawStart && !rawEnd) return { kind: "unsatisfiable" };

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalBytes - suffixLength);
    return { kind: "ok", start, end: totalBytes - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: "unsatisfiable" };
  }
  if (!rawEnd) {
    return { kind: "ok", start, end: totalBytes - 1 };
  }
  const requestedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "ok", start, end: Math.min(requestedEnd, totalBytes - 1) };
}

function readLocalRegularFile(filePath: string, maxBytes: number, label: string): Buffer {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("path is required");
  }
  if (filePath.includes("\0")) {
    throw new Error("Invalid file path");
  }
  const resolved = path.resolve(filePath);
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(resolved, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") {
      throw new Error(`${label} path must not be a symlink: ${resolved}`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to open ${label.toLowerCase()} '${resolved}': ${detail}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${label} path must be a regular file: ${resolved}`);
    }
    if (stat.size === 0) {
      throw new Error(`${label} file is empty: ${resolved}`);
    }
    if (stat.size > maxBytes) {
      throw new Error(
        `${label} exceeds maximum size of ${maxBytes} bytes (got ${stat.size} bytes)`,
      );
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return offset === stat.size ? buf : buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function persistBlob(dataDir: string, blobs: BlobStore, buffer: Buffer) {
  const put = blobs.put(buffer);
  const sha256 = put.blobHash.slice("sha256:".length);
  const blobPath = path.join(path.resolve(dataDir), "blobs", sha256.slice(0, 2), sha256);
  return {
    blobHash: put.blobHash,
    sha256,
    bytes: put.bytes,
    url: `/api/v1/blobs/${encodeURIComponent(put.blobHash)}`,
    path: blobPath,
    created: put.created,
  };
}

/**
 * Validates an in-memory PNG/JPEG/WebP image or MP4/WebM motion clip buffer and
 * stores it in Pitchfork's content-addressed blob store.
 */
export function storeVisualBuffer(
  dataDir: string,
  blobs: BlobStore,
  buffer: Buffer,
  options?: { readonly maxBytes?: number },
): StoredVisualBlob {
  if (buffer.byteLength === 0) {
    throw new Error("Visual media file is empty");
  }
  const ceiling = options?.maxBytes ?? MAX_VIDEO_BYTES;
  if (buffer.byteLength > ceiling) {
    throw new Error(
      `Visual media exceeds maximum size of ${ceiling} bytes (got ${buffer.byteLength} bytes)`,
    );
  }
  const mimeType = detectVisualMimeType(buffer);
  if (!mimeType) {
    throw new Error(
      "Unsupported visual media format: expected a valid PNG, JPEG, WebP image or MP4/WebM motion clip (magic-byte check failed)",
    );
  }
  const kind: VisualKind = mimeType.startsWith("video/") ? "video" : "image";
  const maxBytes = options?.maxBytes ?? (kind === "video" ? MAX_VIDEO_BYTES : MAX_VISUAL_BYTES);
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Visual ${kind} exceeds maximum size of ${maxBytes} bytes (got ${buffer.byteLength} bytes)`,
    );
  }
  return {
    ...persistBlob(dataDir, blobs, buffer),
    kind,
    mimeType,
  };
}

/**
 * Reads a local PNG/JPEG/WebP image (<= 12 MiB) or MP4/WebM motion clip (<= 25 MiB)
 * safely (regular file, no symlinks, magic-byte validated) and stores it in `blobs/`.
 */
export function storeLocalVisualBlob(
  dataDir: string,
  blobs: BlobStore,
  filePath: string,
  options?: { readonly maxBytes?: number },
): StoredVisualBlob {
  const data = readLocalRegularFile(filePath, options?.maxBytes ?? MAX_VIDEO_BYTES, "Visual");
  return storeVisualBuffer(dataDir, blobs, data, options);
}

/**
 * Validates an in-memory audio buffer (`audio/mp4`, `audio/mpeg`, `audio/wav`,
 * `audio/ogg`, `audio/webm`) and stores it in Pitchfork's content-addressed blob store.
 */
export function storeAudioBuffer(
  dataDir: string,
  blobs: BlobStore,
  buffer: Buffer,
  options?: { readonly maxBytes?: number },
): StoredAudioBlob {
  const maxBytes = options?.maxBytes ?? MAX_AUDIO_BYTES;
  if (buffer.byteLength === 0) {
    throw new Error("Audio file is empty");
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Audio exceeds maximum size of ${maxBytes} bytes (got ${buffer.byteLength} bytes)`,
    );
  }
  const mimeType = detectAudioMimeType(buffer);
  if (!mimeType) {
    throw new Error(
      "Unsupported audio format: expected a valid M4A/MP4, MP3, WAV, OGG, or WebM audio file (magic-byte check failed)",
    );
  }
  return {
    ...persistBlob(dataDir, blobs, buffer),
    kind: "audio",
    mimeType,
  };
}

/**
 * Reads a local audio file safely (regular file, no symlinks, <= 25 MiB, magic-byte
 * validated) and stores it in Pitchfork's durable content-addressed `blobs/` store.
 */
export function storeLocalAudioBlob(
  dataDir: string,
  blobs: BlobStore,
  filePath: string,
  options?: { readonly maxBytes?: number },
): StoredAudioBlob {
  const data = readLocalRegularFile(filePath, options?.maxBytes ?? MAX_AUDIO_BYTES, "Audio");
  return storeAudioBuffer(dataDir, blobs, data, options);
}
