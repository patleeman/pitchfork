import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { DEFAULT_DAEMON_PORT, type PitchforkDaemonConfig } from "./config.js";
import { isValidInstanceId, isValidProfileAccent, PROFILE_ACCENTS } from "./servers-store.js";

export type PairingTransport = "configured" | "tailscale" | "lan" | "loopback";

export interface PairingCandidate {
  readonly label: string;
  readonly url: string;
  readonly uri: string;
  readonly transport: PairingTransport;
  readonly recommended: boolean;
}

export interface PairingInfo {
  readonly uri: string;
  readonly url: string;
  readonly hostName: string;
  readonly transport: PairingTransport;
  readonly requiresToken: boolean;
  readonly candidates: readonly PairingCandidate[];
}

export interface BuildPairingUriInput {
  readonly url: string;
  readonly hostName?: string;
  readonly token?: string;
  readonly accent?: string;
  readonly instanceId?: string;
}

export interface ParsedPairingUri {
  readonly url: string;
  readonly hostName?: string;
  readonly token?: string;
  readonly accent?: string;
  readonly instanceId?: string;
}

export interface DiscoverPairingEndpointsOptions {
  readonly config: Pick<PitchforkDaemonConfig, "host" | "port">;
  readonly boundPort: number;
  readonly apiToken?: string;
  readonly overrideUrl?: string;
}

export type QrErrorCorrectionLevel = "L" | "M";

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly ecc: QrErrorCorrectionLevel;
  readonly mask: number;
  /** `modules[row][col]` is `true` for a dark module and `false` for a light module. */
  readonly modules: readonly (readonly boolean[])[];
}

const DEFAULT_PROXY_PORT = DEFAULT_DAEMON_PORT;
const TAILSCALE_TIMEOUT_MS = 1_500;
const TCP_PROBE_TIMEOUT_MS = 250;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Pairing URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid pairing URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Pairing URL must use http or https scheme: ${trimmed}`);
  }
  if (!parsed.hostname) {
    throw new Error(`Pairing URL is missing host: ${trimmed}`);
  }
  return trimmed.replace(/\/+$/, "");
}

function tryNormalizeBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    return normalizeBaseUrl(trimmed);
  } catch {
    return undefined;
  }
}

function validatePairingAccent(raw: string, context: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !isValidProfileAccent(trimmed)) {
    throw new Error(
      `Invalid pairing URI accent '${raw}' (${context}; expected ${PROFILE_ACCENTS.join(" | ")})`,
    );
  }
  return trimmed;
}

function validatePairingInstanceId(raw: string, context: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !isValidInstanceId(trimmed)) {
    throw new Error(`Invalid pairing URI instanceId '${raw}' (${context})`);
  }
  return trimmed;
}

export function buildPairingUri(input: BuildPairingUriInput): string {
  const cleanUrl = normalizeBaseUrl(input.url);
  const parts = [`url=${encodeURIComponent(cleanUrl)}`];
  const hostName = input.hostName?.trim();
  if (hostName) {
    parts.push(`name=${encodeURIComponent(hostName)}`);
  }
  const token = input.token?.trim();
  if (token) {
    parts.push(`token=${encodeURIComponent(token)}`);
  }
  if (input.accent !== undefined) {
    const accent = validatePairingAccent(input.accent, "buildPairingUri");
    parts.push(`accent=${encodeURIComponent(accent)}`);
  }
  if (input.instanceId !== undefined) {
    const instanceId = validatePairingInstanceId(input.instanceId, "buildPairingUri");
    parts.push(`instanceId=${encodeURIComponent(instanceId)}`);
  }
  return `pitchfork://pair?${parts.join("&")}`;
}

export function parsePairingUri(raw: string): ParsedPairingUri {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid pairing URI: ${raw}`);
  }
  if (parsed.protocol !== "pitchfork:") {
    throw new Error(`Invalid pairing URI scheme: ${parsed.protocol}`);
  }
  if (parsed.hostname !== "pair" || (parsed.pathname !== "" && parsed.pathname !== "/")) {
    throw new Error(`Invalid pairing URI host or path: ${parsed.hostname}${parsed.pathname}`);
  }
  const rawUrl = parsed.searchParams.get("url")?.trim();
  if (!rawUrl) {
    throw new Error("Pairing URI is missing required 'url' parameter");
  }
  const url = normalizeBaseUrl(rawUrl);
  const hostName = parsed.searchParams.get("name")?.trim() || undefined;
  const token = parsed.searchParams.get("token")?.trim() || undefined;
  const accent = parsed.searchParams.has("accent")
    ? validatePairingAccent(parsed.searchParams.get("accent") ?? "", "parsePairingUri")
    : undefined;
  const instanceId = parsed.searchParams.has("instanceId")
    ? validatePairingInstanceId(parsed.searchParams.get("instanceId") ?? "", "parsePairingUri")
    : undefined;
  return {
    url,
    ...(hostName ? { hostName } : {}),
    ...(token ? { token } : {}),
    ...(accent ? { accent } : {}),
    ...(instanceId ? { instanceId } : {}),
  };
}

interface TailscaleSelfInfo {
  readonly dnsName?: string;
  readonly ipv4?: string;
}

function isValidIpv4(ip: string): boolean {
  if (!IPV4_RE.test(ip)) return false;
  return ip.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function detectTailscale(): Promise<TailscaleSelfInfo> {
  return new Promise((resolve) => {
    execFile(
      "tailscale",
      ["status", "--json"],
      { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
          };
          const rawDns = typeof parsed.Self?.DNSName === "string" ? parsed.Self.DNSName : "";
          const dnsName = rawDns.trim().replace(/\.+$/, "") || undefined;
          const ips = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
          const ipv4 = ips.find(
            (item): item is string => typeof item === "string" && isValidIpv4(item.trim()),
          );
          resolve({
            ...(dnsName ? { dnsName } : {}),
            ...(ipv4 ? { ipv4: ipv4.trim() } : {}),
          });
        } catch {
          resolve({});
        }
      },
    );
  });
}

function probeTcpOpen(
  host: string,
  port: number,
  timeoutMs = TCP_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const socket = new net.Socket();
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    try {
      socket.connect(port, host);
    } catch {
      done(false);
    }
  });
}

function isLoopbackHost(host: string): boolean {
  const clean = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function isWildcardHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return clean === "0.0.0.0" || clean === "::" || clean === "";
}

function isPrivateRfc1918(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isCarrierGradeNat(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 100 && b >= 64 && b <= 127;
}

function discoverLanIpv4(excludeIp?: string): string | undefined {
  const interfaces = os.networkInterfaces();
  const preferred: string[] = [];
  const fallback: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== "IPv4") continue;
      const addr = entry.address.trim();
      if (!isValidIpv4(addr)) continue;
      if (addr.startsWith("169.254.")) continue;
      if (excludeIp && addr === excludeIp) continue;
      if (isCarrierGradeNat(addr)) continue;
      if (isPrivateRfc1918(addr)) {
        preferred.push(addr);
      } else {
        fallback.push(addr);
      }
    }
  }
  return preferred[0] ?? fallback[0];
}

function formatHostForUrl(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

function readProxyPort(): number {
  const raw = process.env["PITCHFORK_PROXY_PORT"]?.trim();
  if (!raw) return DEFAULT_PROXY_PORT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_PROXY_PORT;
}

export async function discoverPairingEndpoints(
  options: DiscoverPairingEndpointsOptions,
): Promise<PairingInfo> {
  const { config, boundPort } = options;
  const token = options.apiToken?.trim() || undefined;
  const requiresToken = Boolean(token);
  const hostName = os.hostname().replace(/\.+$/, "").split(".")[0] || "pitchfork";

  const explicitOverride = options.overrideUrl?.trim();
  const configuredUrl = explicitOverride
    ? normalizeBaseUrl(explicitOverride)
    : tryNormalizeBaseUrl(process.env["PITCHFORK_PUBLIC_URL"]);

  const tailscale = await detectTailscale();

  const hasExplicitProxyPort = Boolean(process.env["PITCHFORK_PROXY_PORT"]?.trim());
  const effectivePort = boundPort > 0 ? boundPort : config.port;
  let reachablePort: number | undefined;
  if (!isLoopbackHost(config.host)) {
    reachablePort = effectivePort > 0 ? effectivePort : undefined;
  } else if (tailscale.ipv4) {
    const proxyPort = readProxyPort();
    // Only probe the Tailscale proxy port when explicitly configured or when this
    // daemon itself is bound to that same port, so an unrelated service on :4790
    // is never advertised for a daemon listening on another port.
    if (
      (hasExplicitProxyPort || (effectivePort > 0 && effectivePort === proxyPort)) &&
      (await probeTcpOpen(tailscale.ipv4, proxyPort))
    ) {
      reachablePort = proxyPort;
    }
  }

  const seenUrls = new Set<string>();
  const rawCandidates: Array<{
    readonly label: string;
    readonly url: string;
    readonly uri: string;
    readonly transport: PairingTransport;
  }> = [];

  const addCandidate = (label: string, url: string, transport: PairingTransport) => {
    const normalized = url.replace(/\/+$/, "");
    if (seenUrls.has(normalized)) return;
    seenUrls.add(normalized);
    rawCandidates.push({
      label,
      url: normalized,
      uri: buildPairingUri({
        url: normalized,
        hostName,
        ...(token ? { token } : {}),
      }),
      transport,
    });
  };

  if (configuredUrl) {
    addCandidate("Configured", configuredUrl, "configured");
  }

  if (reachablePort !== undefined) {
    if (tailscale.dnsName) {
      addCandidate("Tailscale", `http://${tailscale.dnsName}:${reachablePort}`, "tailscale");
    }
    if (tailscale.ipv4) {
      addCandidate("Tailscale IP", `http://${tailscale.ipv4}:${reachablePort}`, "tailscale");
    }
    const lanIp = discoverLanIpv4(tailscale.ipv4);
    if (lanIp) {
      addCandidate("LAN", `http://${lanIp}:${reachablePort}`, "lan");
    }
  }

  const loopbackHost = isWildcardHost(config.host) ? "127.0.0.1" : config.host;
  const loopbackPort = effectivePort > 0 ? effectivePort : DEFAULT_PROXY_PORT;
  if (rawCandidates.length === 0) {
    addCandidate(
      "Loopback",
      `http://${formatHostForUrl(loopbackHost)}:${loopbackPort}`,
      "loopback",
    );
  }

  const recommendedIdx = (() => {
    const configuredIdx = rawCandidates.findIndex((c) => c.transport === "configured");
    if (configuredIdx >= 0) return configuredIdx;
    const tsDnsIdx = rawCandidates.findIndex((c) => c.label === "Tailscale");
    if (tsDnsIdx >= 0) return tsDnsIdx;
    const tsIpIdx = rawCandidates.findIndex((c) => c.label === "Tailscale IP");
    if (tsIpIdx >= 0) return tsIpIdx;
    const lanIdx = rawCandidates.findIndex((c) => c.transport === "lan");
    if (lanIdx >= 0) return lanIdx;
    return 0;
  })();

  const candidates: PairingCandidate[] = rawCandidates.map((c, idx) => ({
    ...c,
    recommended: idx === recommendedIdx,
  }));
  const primary = candidates[recommendedIdx]!;

  return {
    uri: primary.uri,
    url: primary.url,
    hostName,
    transport: primary.transport,
    requiresToken,
    candidates,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency ISO/IEC 18004 QR Code encoder (byte mode, V1-V10, ECC L / M)
// ---------------------------------------------------------------------------

interface QrVersionSpec {
  readonly totalDataCodewords: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1Data: number;
  readonly g2Blocks: number;
  readonly g2Data: number;
}

// ISO/IEC 18004 Table 9 — Versions 1..10 (index 0 = version 1)
const QR_SPECS: Record<QrErrorCorrectionLevel, readonly QrVersionSpec[]> = {
  L: [
    { totalDataCodewords: 19, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 34, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 55, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 80, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 108, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 136, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 156, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 194, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 232, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 274, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69 },
  ],
  M: [
    { totalDataCodewords: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0 },
    { totalDataCodewords: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39 },
    { totalDataCodewords: 182, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37 },
    { totalDataCodewords: 216, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44 },
  ],
};

// ISO/IEC 18004 Table E.1 — Alignment pattern center coordinates for Versions 1..10
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// ECC level format indicator bits (ISO/IEC 18004 Table 12)
const ECC_FORMAT_BITS: Record<QrErrorCorrectionLevel, number> = {
  L: 0b01,
  M: 0b00,
};

// Remainder bits for Versions 1..10 (ISO/IEC 18004 Table 1)
const REMAINDER_BITS: readonly number[] = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0];

// GF(256) log/exp tables with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: readonly number[], ecLen: number): number[] {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
      }
    }
  }
  return Array.from(rem);
}

function countIndicatorBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function chooseVersion(byteLen: number, ecc: QrErrorCorrectionLevel): number {
  const specs = QR_SPECS[ecc];
  for (let version = 1; version <= specs.length; version++) {
    const spec = specs[version - 1]!;
    const capacityBits = spec.totalDataCodewords * 8;
    const headerBits = 4 + countIndicatorBits(version);
    if (headerBits + byteLen * 8 <= capacityBits) {
      return version;
    }
  }
  throw new Error(`QR payload (${byteLen} bytes) exceeds Version 10 capacity at ECC level ${ecc}`);
}

function pushBits(out: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i--) {
    out.push((value >>> i) & 1);
  }
}

function encodeDataBits(bytes: Uint8Array, version: number, ecc: QrErrorCorrectionLevel): number[] {
  const spec = QR_SPECS[ecc][version - 1]!;
  const bits: number[] = [];

  // Byte mode indicator: 0100
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, countIndicatorBits(version));
  for (const b of bytes) {
    pushBits(bits, b, 8);
  }

  const maxBits = spec.totalDataCodewords * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) {
    bits.push(0);
  }
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataBytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) {
      val = (val << 1) | bits[i + j]!;
    }
    dataBytes.push(val);
  }

  let padToggle = 0;
  while (dataBytes.length < spec.totalDataCodewords) {
    dataBytes.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }

  // Split into RS blocks
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const block = dataBytes.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const block = dataBytes.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }

  // Interleave data codewords, then EC codewords
  const interleaved: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let col = 0; col < maxDataLen; col++) {
    for (const block of dataBlocks) {
      if (col < block.length) {
        interleaved.push(block[col]!);
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const block of eccBlocks) {
      interleaved.push(block[col]!);
    }
  }

  const stream: number[] = [];
  for (const byte of interleaved) {
    pushBits(stream, byte, 8);
  }
  const remainder = REMAINDER_BITS[version - 1]!;
  for (let i = 0; i < remainder; i++) {
    stream.push(0);
  }
  return stream;
}

function bchRemainder(value: number, generator: number, generatorDegree: number): number {
  let rem = value << generatorDegree;
  for (let i = 31; i >= generatorDegree; i--) {
    if ((rem >>> i) & 1) {
      rem ^= generator << (i - generatorDegree);
    }
  }
  return rem;
}

function computeFormatBits(ecc: QrErrorCorrectionLevel, mask: number): number {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | (mask & 0b111);
  const bch = (data << 10) | bchRemainder(data, 0x537, 10);
  return bch ^ 0x5412;
}

function computeVersionBits(version: number): number {
  return (version << 12) | bchRemainder(version, 0x1f25, 12);
}

function applyMaskPredicate(mask: number, r: number, c: number): boolean {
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
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function createBaseMatrix(version: number): {
  modules: boolean[][];
  isFunction: boolean[][];
  size: number;
} {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns + 1-module white separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isDark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, isDark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns (skip corners overlapping finder patterns)
  const centers = ALIGNMENT_CENTERS[version - 1]!;
  for (const rCenter of centers) {
    for (const cCenter of centers) {
      if (isFunction[rCenter]![cCenter]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(rCenter + dr, cCenter + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!isFunction[6]![i]) setFn(6, i, dark);
    if (!isFunction[i]![6]) setFn(i, 6, dark);
  }

  // Fixed dark module
  setFn(4 * version + 9, 8, true);

  // Reserve format info modules
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunction[8]![i]) setFn(8, i, false);
      if (!isFunction[i]![8]) setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunction[8]![size - 1 - i]) setFn(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    if (!isFunction[size - 1 - i]![8]) setFn(size - 1 - i, 8, false);
  }

  // Reserve and draw version info modules (V >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }

  return { modules, isFunction, size };
}

function drawFormatInfo(
  modules: boolean[][],
  size: number,
  ecc: QrErrorCorrectionLevel,
  mask: number,
): void {
  const bits = computeFormatBits(ecc, mask);
  const bitAt = (i: number) => ((bits >>> i) & 1) === 1;

  // Copy 1 around top-left finder
  for (let i = 0; i <= 5; i++) modules[8]![i] = bitAt(14 - i);
  modules[8]![7] = bitAt(8);
  modules[8]![8] = bitAt(7);
  modules[7]![8] = bitAt(6);
  for (let i = 9; i <= 14; i++) modules[14 - i]![8] = bitAt(14 - i);

  // Copy 2 split across bottom-left and top-right
  for (let i = 0; i <= 6; i++) modules[size - 1 - i]![8] = bitAt(14 - i);
  for (let i = 0; i <= 7; i++) modules[8]![size - 8 + i] = bitAt(7 - i);
}

function placeDataBits(
  modules: boolean[][],
  isFunction: boolean[][],
  bits: readonly number[],
): void {
  const size = modules.length;
  let bitIdx = 0;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFunction[r]![c]) continue;
        modules[r]![c] = bitIdx < bits.length ? bits[bitIdx]! === 1 : false;
        bitIdx++;
      }
    }
    upward = !upward;
  }
}

function penaltyN3Line(line: readonly boolean[]): number {
  let penalty = 0;
  const n = line.length;
  for (let i = 0; i <= n - 11; i++) {
    // 10111010000
    const p1 =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    // 00001011101
    const p2 =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (p1 || p2) penalty += 40;
  }
  return penalty;
}

function computePenalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let score = 0;

  // Rule N1: consecutive runs of >= 5 identical modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runLen = 1;
    let prev = modules[r]![0]!;
    for (let c = 1; c < size; c++) {
      const cur = modules[r]![c]!;
      if (cur === prev) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        prev = cur;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runLen = 1;
    let prev = modules[0]![c]!;
    for (let r = 1; r < size; r++) {
      const cur = modules[r]![c]!;
      if (cur === prev) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        prev = cur;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule N2: 2x2 blocks of identical color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r]![c]!;
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }

  // Rule N3: finder-like 1:1:3:1:1 patterns next to 4 light modules
  const colLine = new Array<boolean>(size);
  for (let r = 0; r < size; r++) {
    score += penaltyN3Line(modules[r]!);
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) {
      colLine[r] = modules[r]![c]!;
    }
    score += penaltyN3Line(colLine);
  }

  // Rule N4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) darkCount++;
    }
  }
  const total = size * size;
  const percent = (darkCount * 100) / total;
  const prevMultiple = Math.floor(percent / 5) * 5;
  const nextMultiple = Math.ceil(percent / 5) * 5;
  const k = Math.min(Math.abs(prevMultiple - 50) / 5, Math.abs(nextMultiple - 50) / 5);
  score += k * 10;

  return score;
}

export function encodeQrMatrix(text: string, ecc: QrErrorCorrectionLevel = "M"): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = chooseVersion(bytes.length, ecc);
  const dataBits = encodeDataBits(bytes, version, ecc);
  const { modules: base, isFunction, size } = createBaseMatrix(version);
  placeDataBits(base, isFunction, dataBits);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r]![c] && applyMaskPredicate(mask, r, c)) {
          candidate[r]![c] = !candidate[r]![c];
        }
      }
    }
    drawFormatInfo(candidate, size, ecc, mask);
    const score = computePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version,
    size,
    ecc,
    mask: bestMask,
    modules: bestModules,
  };
}

/**
 * Renders a QR code using UTF-8 half-block characters (`▀`, `▄`, `█`, ` `) with a
 * 2-module quiet zone. Light modules use `█` so dark-background terminals display crisp
 * dark modules inside a solid light quiet zone that phone cameras scan reliably.
 */
export function renderTerminalQr(text: string, quietZone = 2): string {
  const matrix = (() => {
    try {
      return encodeQrMatrix(text, "M");
    } catch {
      return encodeQrMatrix(text, "L");
    }
  })();

  const size = matrix.size;
  const padded = size + quietZone * 2;
  const isLight = (r: number, c: number): boolean => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) {
      return true;
    }
    return !matrix.modules[mr]![mc];
  };

  const lines: string[] = [];
  for (let r = 0; r < padded; r += 2) {
    let line = "";
    for (let c = 0; c < padded; c++) {
      const top = isLight(r, c);
      const bottom = r + 1 < padded ? isLight(r + 1, c) : true;
      if (top && bottom) {
        line += "█";
      } else if (top) {
        line += "▀";
      } else if (bottom) {
        line += "▄";
      } else {
        line += " ";
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}
