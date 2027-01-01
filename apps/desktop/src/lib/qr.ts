// Zero-dependency ISO/IEC 18004 QR Code encoder (Versions 1–10, Byte mode, ECC Level M)
// plus Pitchfork Mobile pairing URI and fallback helpers.

import type { PairingCandidate, PairingInfo, PairingTransport } from "./types";

export type { PairingCandidate, PairingInfo, PairingTransport };

export interface QrMatrix {
  size: number;
  version: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  /** Quiet zone width in modules on each side (ISO/IEC 18004 recommends 4). */
  quietZone?: number;
  /** Rendered pixel size per module when width/height attributes are included. */
  moduleSize?: number;
  /** Foreground (dark module) color. */
  fg?: string;
  /** Background (light module & quiet zone) color. */
  bg?: string;
}

interface EccBlockSpec {
  eccPerBlock: number;
  g1Blocks: number;
  g1DataCw: number;
  g2Blocks: number;
  g2DataCw: number;
}

// ISO/IEC 18004 Table 9 — ECC Level M block specs for Versions 1–10.
const ECC_M_SPECS: readonly EccBlockSpec[] = [
  { eccPerBlock: 10, g1Blocks: 1, g1DataCw: 16, g2Blocks: 0, g2DataCw: 0 }, // V1 (21x21)
  { eccPerBlock: 16, g1Blocks: 1, g1DataCw: 28, g2Blocks: 0, g2DataCw: 0 }, // V2 (25x25)
  { eccPerBlock: 26, g1Blocks: 1, g1DataCw: 44, g2Blocks: 0, g2DataCw: 0 }, // V3 (29x29)
  { eccPerBlock: 18, g1Blocks: 2, g1DataCw: 32, g2Blocks: 0, g2DataCw: 0 }, // V4 (33x33)
  { eccPerBlock: 24, g1Blocks: 2, g1DataCw: 43, g2Blocks: 0, g2DataCw: 0 }, // V5 (37x37)
  { eccPerBlock: 16, g1Blocks: 4, g1DataCw: 27, g2Blocks: 0, g2DataCw: 0 }, // V6 (41x41)
  { eccPerBlock: 18, g1Blocks: 4, g1DataCw: 31, g2Blocks: 0, g2DataCw: 0 }, // V7 (45x45)
  { eccPerBlock: 22, g1Blocks: 2, g1DataCw: 38, g2Blocks: 2, g2DataCw: 39 }, // V8 (49x49)
  { eccPerBlock: 22, g1Blocks: 3, g1DataCw: 36, g2Blocks: 2, g2DataCw: 37 }, // V9 (53x53)
  { eccPerBlock: 26, g1Blocks: 4, g1DataCw: 43, g2Blocks: 1, g2DataCw: 44 }, // V10 (57x57)
];

// ISO/IEC 18004 Annex E Table E.1 — Alignment pattern center coordinates for Versions 1–10.
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [], // V1
  [6, 18], // V2
  [6, 22], // V3
  [6, 26], // V4
  [6, 30], // V5
  [6, 34], // V6
  [6, 22, 38], // V7
  [6, 24, 42], // V8
  [6, 26, 46], // V9
  [6, 28, 50], // V10
];

// GF(256) lookup tables for primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  const logSum = (GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0);
  return GF_EXP[logSum] ?? 0;
}

function polyMul(a: number[], b: number[]): number[] {
  const out = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? 0;
    for (let j = 0; j < b.length; j++) {
      const bj = b[j] ?? 0;
      out[i + j] = (out[i + j] ?? 0) ^ gfMul(ai, bj);
    }
  }
  return out;
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    poly = polyMul(poly, [1, GF_EXP[i] ?? 0]);
  }
  return poly;
}

function rsEncode(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const msg = new Uint8Array(data.length + eccLen);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i] ?? 0;
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        msg[i + j] = (msg[i + j] ?? 0) ^ gfMul(gen[j] ?? 0, coef);
      }
    }
  }
  return msg.slice(data.length);
}

function totalDataCodewords(spec: EccBlockSpec): number {
  return spec.g1Blocks * spec.g1DataCw + spec.g2Blocks * spec.g2DataCw;
}

function selectVersion(byteLength: number): number {
  for (let v = 1; v <= ECC_M_SPECS.length; v++) {
    const spec = ECC_M_SPECS[v - 1];
    if (!spec) continue;
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const dataBits = totalDataCodewords(spec) * 8;
    if (headerBits + byteLength * 8 <= dataBits) return v;
  }
  throw new Error(`QR payload (${byteLength} bytes) exceeds Version 10-M capacity (213 bytes)`);
}

function pushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function buildDataCodewords(bytes: Uint8Array, version: number, spec: EccBlockSpec): Uint8Array {
  const capacityCw = totalDataCodewords(spec);
  const capacityBits = capacityCw * 8;
  const bits: number[] = [];

  // Byte mode indicator (0100) + character count indicator.
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) {
    pushBits(bits, byte, 8);
  }

  // Up to 4 terminator zero bits.
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);

  // Pad to next byte boundary.
  while (bits.length % 8 !== 0) bits.push(0);

  // Pad codewords alternating 0xEC and 0x11.
  const data = new Uint8Array(capacityCw);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | (bits[i * 8 + j] ?? 0);
    }
    data[i] = b;
  }
  const padBytes = [0xec, 0x11];
  for (let i = byteCount; i < capacityCw; i++) {
    data[i] = padBytes[(i - byteCount) % 2] ?? 0xec;
  }
  return data;
}

function interleaveBlocks(data: Uint8Array, spec: EccBlockSpec): number[] {
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i++) {
    const block = data.slice(offset, offset + spec.g1DataCw);
    offset += spec.g1DataCw;
    dataBlocks.push(block);
    eccBlocks.push(rsEncode(block, spec.eccPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const block = data.slice(offset, offset + spec.g2DataCw);
    offset += spec.g2DataCw;
    dataBlocks.push(block);
    eccBlocks.push(rsEncode(block, spec.eccPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(spec.g1DataCw, spec.g2DataCw);
  for (let col = 0; col < maxDataLen; col++) {
    for (const block of dataBlocks) {
      const value = block[col];
      if (value !== undefined) out.push(value);
    }
  }
  for (let col = 0; col < spec.eccPerBlock; col++) {
    for (const block of eccBlocks) {
      const value = block[col];
      if (value !== undefined) out.push(value);
    }
  }
  return out;
}

function bchRemainder(value: number, generator: number, genDegree: number): number {
  let rem = value << genDegree;
  const topBit = 1 << genDegree;
  for (let i = 15; i >= 0; i--) {
    if (rem & (topBit << i)) {
      rem ^= generator << i;
    }
  }
  return rem;
}

function formatBitsForMask(mask: number): number {
  // ECC Level M indicator is 00 (2 bits).
  const data = (0b00 << 3) | (mask & 0b111);
  const rem = bchRemainder(data, 0x537, 10);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionInfoBits(version: number): number {
  const rem = bchRemainder(version, 0x1f25, 12);
  return (version << 12) | rem;
}

function createBaseMatrix(version: number): {
  size: number;
  modules: boolean[][];
  isFunction: boolean[][];
} {
  const size = 17 + version * 4;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    const modRow = modules[r];
    const fnRow = isFunction[r];
    if (modRow && fnRow && c >= 0 && c < size) {
      modRow[c] = dark;
      fnRow[c] = true;
    }
  };

  // Finder patterns + 1-module white separators.
  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inPattern = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        if (!inPattern) {
          setFn(r, c, false);
        } else {
          const border = dx === 0 || dx === 6 || dy === 0 || dy === 6;
          const center = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
          setFn(r, c, border || center);
        }
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns (skipping the three finder corners).
  const centers = ALIGNMENT_CENTERS[version - 1] ?? [];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cy = centers[i];
      const cx = centers[j];
      if (cy === undefined || cx === undefined) continue;
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cy + dy, cx + dx, dist !== 1);
        }
      }
    }
  }

  // Timing patterns along row 6 and column 6.
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFn(6, i, dark);
    setFn(i, 6, dark);
  }

  // Fixed dark module.
  setFn(size - 8, 8, true);

  // Reserve format info modules (populated after mask selection).
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, false);
  }
  for (let i = size - 7; i < size; i++) {
    setFn(i, 8, false);
  }

  // Version information blocks (Versions 7–10).
  if (version >= 7) {
    const vBits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { size, modules, isFunction };
}

function drawFormatBits(modules: boolean[][], size: number, mask: number): void {
  const bits = formatBitsForMask(mask);
  const set = (r: number, c: number, bitIndex: number) => {
    const row = modules[r];
    if (row && c >= 0 && c < size) {
      row[c] = ((bits >>> bitIndex) & 1) === 1;
    }
  };

  // Copy 1 around top-left finder (bits 14..0).
  const copy1: readonly [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const pos = copy1[i];
    if (pos) set(pos[0], pos[1], 14 - i);
  }

  // Copy 2 along bottom-left column (bits 14..8) and top-right row (bits 7..0).
  for (let i = 0; i < 7; i++) {
    set(size - 1 - i, 8, 14 - i);
  }
  for (let i = 0; i < 8; i++) {
    set(8, size - 8 + i, 7 - i);
  }
}

function placeDataBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  codewords: number[],
): void {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunction[r]?.[c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const cw = codewords[bitIdx >>> 3] ?? 0;
          dark = ((cw >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        const row = modules[r];
        if (row) row[c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function applyMask(
  base: boolean[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): boolean[][] {
  const out: boolean[][] = Array.from({ length: size }, (_, r) => {
    const baseRow = base[r];
    const fnRow = isFunction[r];
    return Array.from({ length: size }, (_, c) => {
      const val = baseRow?.[c] ?? false;
      if (fnRow?.[c]) return val;
      return maskMatches(mask, r, c) ? !val : val;
    });
  });
  drawFormatBits(out, size, mask);
  return out;
}

const FINDER_LIKE_A = [true, false, true, true, true, false, true, false, false, false, false];
const FINDER_LIKE_B = [false, false, false, false, true, false, true, true, true, false, true];

function scoreLineRuns(line: boolean[]): number {
  let score = 0;
  let runLen = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === line[i - 1]) {
      runLen++;
    } else {
      if (runLen >= 5) score += 3 + (runLen - 5);
      runLen = 1;
    }
  }
  if (runLen >= 5) score += 3 + (runLen - 5);

  // Rule N3: finder-like 1:1:3:1:1 pattern adjacent to 4 light modules.
  for (let i = 0; i <= line.length - 11; i++) {
    let matchA = true;
    let matchB = true;
    for (let j = 0; j < 11; j++) {
      const bit = line[i + j];
      if (bit !== FINDER_LIKE_A[j]) matchA = false;
      if (bit !== FINDER_LIKE_B[j]) matchB = false;
      if (!matchA && !matchB) break;
    }
    if (matchA || matchB) score += 40;
  }
  return score;
}

function penaltyScore(modules: boolean[][], size: number): number {
  let score = 0;
  let darkCount = 0;

  // Rules N1 & N3 on rows.
  for (let r = 0; r < size; r++) {
    const row = modules[r];
    if (!row) continue;
    score += scoreLineRuns(row);
    for (let c = 0; c < size; c++) {
      if (row[c]) darkCount++;
    }
  }

  // Rules N1 & N3 on columns.
  const col = new Array<boolean>(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) {
      col[r] = modules[r]?.[c] ?? false;
    }
    score += scoreLineRuns(col);
  }

  // Rule N2: 2x2 same-color blocks.
  for (let r = 0; r < size - 1; r++) {
    const rowA = modules[r];
    const rowB = modules[r + 1];
    if (!rowA || !rowB) continue;
    for (let c = 0; c < size - 1; c++) {
      const v = rowA[c];
      if (v === rowA[c + 1] && v === rowB[c] && v === rowB[c + 1]) {
        score += 3;
      }
    }
  }

  // Rule N4: dark module balance around 50%.
  const total = size * size;
  const pct = (darkCount * 100) / total;
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;

  return score;
}

/**
 * Encodes UTF-8 text into a standards-compliant ISO/IEC 18004 QR Code matrix
 * using byte mode, ECC Level M, and optimal mask selection (Versions 1–10).
 */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const spec = ECC_M_SPECS[version - 1];
  if (!spec) {
    throw new Error(`Unsupported QR version ${version}`);
  }

  const data = buildDataCodewords(bytes, version, spec);
  const codewords = interleaveBlocks(data, spec);
  const { size, modules: base, isFunction } = createBaseMatrix(version);
  placeDataBits(base, isFunction, size, codewords);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(base, isFunction, size, mask);
    const score = penaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;

  return { size, version, modules: bestModules };
}

/** Builds a compact SVG path data string for all dark modules, offset by `quietZone`. */
export function qrMatrixToPath(matrix: QrMatrix, quietZone = 4): string {
  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r];
    if (!row) continue;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) c++;
      const width = c - start;
      parts.push(`M${start + quietZone} ${r + quietZone}h${width}v1h-${width}z`);
    }
  }
  return parts.join("");
}

/** Renders a QrMatrix to a crisp, self-contained SVG string with quiet-zone padding. */
export function renderQrSvg(matrix: QrMatrix, options: QrSvgOptions = {}): string {
  const quietZone = Math.max(0, options.quietZone ?? 4);
  const moduleSize = Math.max(1, options.moduleSize ?? 4);
  const fg = options.fg ?? "#000000";
  const bg = options.bg ?? "#ffffff";
  const total = matrix.size + quietZone * 2;
  const px = total * moduleSize;
  const path = qrMatrixToPath(matrix, quietZone);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR code">`,
    `<rect width="${total}" height="${total}" fill="${escapeAttr(bg)}"/>`,
    `<path d="${path}" fill="${escapeAttr(fg)}"/>`,
    `</svg>`,
  ].join("");
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ----- Pairing URI & Fallback Helpers ------------------------------------------

export interface BuildPairingUriInput {
  url: string;
  hostName?: string;
  token?: string;
}

export interface BuildFallbackPairingInput {
  serverUrl: string;
  hostName?: string;
  token?: string;
}

/** Trims whitespace and removes trailing slashes from a daemon base URL. */
export function normalizePairingBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

/** Returns true when the URL points to loopback (unreachable from a phone). */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
    if (host.startsWith("127.")) return true;
    if (host.endsWith(".localhost")) return true;
    return false;
  } catch {
    const lower = rawUrl.trim().toLowerCase();
    return (
      lower.includes("://localhost") || lower.includes("://127.0.0.1") || lower.includes("://[::1]")
    );
  }
}

function isTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

function isLanHost(host: string): boolean {
  if (host.endsWith(".local")) return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  return false;
}

/** Infers transport classification from a server base URL. */
export function inferPairingTransport(rawUrl: string): PairingTransport {
  if (isLoopbackUrl(rawUrl)) return "loopback";
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host.endsWith(".ts.net") || isTailscaleIpv4(host)) return "tailscale";
    if (isLanHost(host)) return "lan";
    return "configured";
  } catch {
    return "configured";
  }
}

function inferHostLabel(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname;
    if (/^[\d.]+$|^\[/.test(host)) return host;
    return host.split(".")[0] ?? host;
  } catch {
    return "fkd";
  }
}

function labelForTransport(transport: string, rawUrl: string): string {
  switch (transport) {
    case "tailscale":
      try {
        const host = new URL(rawUrl).hostname;
        return /^[\d.]+$/.test(host) ? "Tailscale IP" : "Tailscale";
      } catch {
        return "Tailscale";
      }
    case "lan":
      return "LAN";
    case "loopback":
      return "Local";
    default:
      return "Current";
  }
}

/**
 * Builds the canonical Pitchfork Mobile pairing URI:
 * `pitchfork://pair?url=<encoded-base-url>[&name=<encoded-host-name>][&token=<encoded-token>]`
 */
export function buildPairingUri(input: BuildPairingUriInput): string {
  const url = normalizePairingBaseUrl(input.url);
  const params: string[] = [`url=${encodeURIComponent(url)}`];
  const hostName = input.hostName?.trim();
  if (hostName) params.push(`name=${encodeURIComponent(hostName)}`);
  const token = input.token?.trim();
  if (token) params.push(`token=${encodeURIComponent(token)}`);
  return `pitchfork://pair?${params.join("&")}`;
}

function uriHasToken(uri: string): boolean {
  const qIndex = uri.indexOf("?");
  if (qIndex < 0) return false;
  return /(?:^|&)token=[^&]+/.test(uri.slice(qIndex + 1));
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return normalizePairingBaseUrl(a) === normalizePairingBaseUrl(b);
  }
}

/**
 * Builds a fallback PairingInfo from Desktop's currently connected URL, host name,
 * and optional bearer token so pairing works even on daemons without `GET /api/v1/pair`.
 */
export function buildFallbackPairingInfo(input: BuildFallbackPairingInput): PairingInfo {
  const url = normalizePairingBaseUrl(input.serverUrl);
  const hostName = input.hostName?.trim() || inferHostLabel(url);
  const token = input.token?.trim() ?? "";
  const transport = inferPairingTransport(url);
  const uri = buildPairingUri({ url, hostName, ...(token ? { token } : {}) });
  const candidate: PairingCandidate = {
    label: labelForTransport(transport, url),
    url,
    uri,
    transport,
    recommended: transport !== "loopback",
  };
  return {
    uri,
    url,
    hostName,
    transport,
    requiresToken: token.length > 0,
    candidates: [candidate],
  };
}

function pickPreferredCandidate(
  candidates: PairingCandidate[],
  fallbackUrl: string,
): PairingCandidate | undefined {
  const tailscale = candidates.filter((c) => c.transport === "tailscale");
  if (tailscale.length > 0) {
    const rec = tailscale.find((c) => c.recommended);
    if (rec) return rec;
    const dns = tailscale.find((c) => {
      try {
        return !/^[\d.]+$/.test(new URL(c.url).hostname);
      } catch {
        return true;
      }
    });
    return dns ?? tailscale[0];
  }

  const normFallback = normalizePairingBaseUrl(fallbackUrl);
  if (normFallback && !isLoopbackUrl(normFallback)) {
    const current = candidates.find((c) => normalizePairingBaseUrl(c.url) === normFallback);
    if (current) return current;
  }

  return (
    candidates.find((c) => c.recommended) ??
    candidates.find((c) => c.transport !== "loopback" && !isLoopbackUrl(c.url)) ??
    candidates[0]
  );
}

/**
 * Merges an optional `GET /api/v1/pair` response with Desktop's connected server state.
 * Prefers the server's `tailscale` candidate if present, otherwise Desktop's non-loopback URL.
 */
export function mergePairingInfo(
  serverInfo: PairingInfo | null,
  fallbackInput: BuildFallbackPairingInput,
): PairingInfo {
  const fallback = buildFallbackPairingInfo(fallbackInput);
  if (!serverInfo) return fallback;

  const hostName = serverInfo.hostName?.trim() || fallback.hostName;
  const token = fallbackInput.token?.trim() ?? "";
  const requiresToken = Boolean(serverInfo.requiresToken || fallback.requiresToken);

  const byUrl = new Map<string, PairingCandidate>();
  const rawList: PairingCandidate[] = Array.isArray(serverInfo.candidates)
    ? [...serverInfo.candidates]
    : [];
  if (rawList.length === 0 && serverInfo.url) {
    rawList.push({
      label: labelForTransport(serverInfo.transport, serverInfo.url),
      url: serverInfo.url,
      uri: serverInfo.uri,
      transport: serverInfo.transport,
      recommended: true,
    });
  }

  for (const item of rawList) {
    const url = normalizePairingBaseUrl(item.url);
    if (!url || byUrl.has(url)) continue;
    const attachToken =
      Boolean(token) &&
      !uriHasToken(item.uri) &&
      (serverInfo.requiresToken || sameOrigin(url, fallback.url));
    const uri = attachToken
      ? buildPairingUri({ url, hostName, token })
      : item.uri || buildPairingUri({ url, hostName });
    const transport = item.transport || inferPairingTransport(url);
    byUrl.set(url, {
      label: item.label?.trim() || labelForTransport(transport, url),
      url,
      uri,
      transport,
      ...(item.recommended !== undefined ? { recommended: item.recommended } : {}),
    });
  }

  // Always offer Desktop's active non-loopback URL if missing from server candidates
  // (e.g. Desktop is on a Mac connected to the server over Tailscale).
  if (fallback.url && !isLoopbackUrl(fallback.url) && !byUrl.has(fallback.url)) {
    byUrl.set(fallback.url, {
      label: "Current",
      url: fallback.url,
      uri: fallback.uri,
      transport: fallback.transport,
      recommended: !Array.from(byUrl.values()).some((c) => c.transport === "tailscale"),
    });
  }

  const candidates = Array.from(byUrl.values());
  const preferred = pickPreferredCandidate(candidates, fallback.url) ?? fallback.candidates[0];
  if (!preferred) return fallback;

  const preferredTransport = inferPairingTransport(preferred.url);
  return {
    uri: preferred.uri,
    url: preferred.url,
    hostName,
    transport:
      preferred.transport === "tailscale" ||
      preferred.transport === "lan" ||
      preferred.transport === "loopback" ||
      preferred.transport === "configured"
        ? preferred.transport
        : preferredTransport,
    requiresToken,
    candidates,
  };
}
