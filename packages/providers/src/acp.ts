import { lookup as dnsLookup } from "node:dns/promises";
import { promises as fsPromises } from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { BUNDLED_ACP_REGISTRY_SNAPSHOT } from "./acp-registry-snapshot.js";
import {
  AsyncEventQueue,
  buildHydratedTurnPrompt,
  classifyRecoveryHint,
  isRetryableTransportError,
  type ManagedProcess,
  runCliQuick,
  spawnManagedProcess,
  summarizeToolValue,
} from "./helpers.js";

export const ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const ACP_PROTOCOL_VERSION = 1;

export interface AcpCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export type AcpDistributionKind = "npx" | "uvx" | "binary";
export interface AcpDistribution {
  readonly kind: AcpDistributionKind;
  readonly package?: string;
  readonly cmd?: string;
  readonly platform?: string;
  readonly archive?: string;
  readonly sha256?: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}
export interface AcpRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly repository?: string;
  readonly website?: string;
  readonly license?: string;
  readonly icon?: string;
  readonly command: AcpCommand;
  readonly distribution?: AcpDistribution;
  readonly featured?: boolean;
  readonly source: "builtin" | "registry";
}

/** Curated offline fallback (no network, no personal data). Launch commands use only public binary names. */
export const KNOWN_ACP_AGENTS: readonly AcpRegistryEntry[] = [
  {
    id: "acp-gemini",
    name: "Gemini CLI",
    description: "Google Gemini via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "gemini", args: ["--acp"] },
  },
  {
    id: "acp-cursor",
    name: "Cursor Agent",
    description: "Cursor agent via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "cursor-agent", args: ["agent", "stdio"] },
  },
  {
    id: "acp-grok",
    name: "Grok Build",
    description: "xAI Grok Build via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "grok", args: ["agent", "stdio"] },
  },
  {
    id: "acp-copilot",
    name: "GitHub Copilot CLI",
    description: "GitHub Copilot CLI via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "copilot", args: ["--acp", "--stdio"] },
  },
  {
    id: "acp-goose",
    name: "Goose",
    description: "Goose via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "goose", args: ["acp"] },
  },
  {
    id: "acp-qwen",
    name: "Qwen Code",
    description: "Qwen Code via ACP.",
    featured: true,
    source: "builtin",
    command: { command: "qwen", args: ["--acp"] },
  },
  {
    id: "acp-kimi",
    name: "Kimi Code",
    description: "Kimi Code via ACP.",
    source: "builtin",
    command: { command: "kimi", args: ["--acp"] },
  },
  {
    id: "acp-mistral",
    name: "Mistral Vibe",
    description: "Mistral Vibe via ACP.",
    source: "builtin",
    command: { command: "vibe", args: ["--acp"] },
  },
  {
    id: "acp-omp",
    name: "omp",
    description: "omp via ACP.",
    source: "builtin",
    command: { command: "omp", args: ["acp"] },
  },
  {
    id: "acp-hermes",
    name: "Hermes Agent",
    description: "Hermes Agent via ACP.",
    source: "builtin",
    command: { command: "hermes", args: ["acp"] },
  },
  {
    id: "acp-opencode",
    name: "OpenCode (ACP)",
    description: "OpenCode via ACP.",
    source: "builtin",
    command: { command: "opencode", args: ["acp"] },
  },
];

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Env keys that must never come from untrusted registry JSON or segment overrides (process hijacking). */
export const ACP_DANGEROUS_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5LIB",
  "PERL5OPT",
  "RUBYLIB",
  "RUBYOPT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSH_COMMAND",
]);
const ACP_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACP_DANGEROUS_ENV_PREFIXES = ["LD_", "DYLD_", "PYTHON"] as const;
const SHELL_META_RE = /[\s;|&$`\\<>(){}*?!~#\0]/;
const NPM_PACKAGE_RE =
  /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._*+-]*)?$/;
const PYPI_PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:==[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
export const ACP_REGISTRY_MAX_BYTES = 2 * 1024 * 1024;

export interface DnsAddressRecord {
  readonly address: string;
  readonly family?: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddressRecord[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results;
};

/**
 * Parses any valid IPv6 literal (compressed `::`, expanded `0:0:0:0:0:0:0:1`,
 * zero-padded `0000:...`, or embedded dotted-quad IPv4 `::ffff:127.0.0.1`)
 * into exactly eight 16-bit numeric groups.
 */
function parseIpv6Groups(rawIp: string): number[] | null {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!ip || net.isIP(ip) !== 6) return null;

  // Handle trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1).
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(":");
  const tail = lastColon >= 0 ? normalized.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    if (net.isIP(tail) !== 4) return null;
    const octets = tail.split(".").map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const [a, b, c, d] = octets as [number, number, number, number];
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = normalized.split("::");
  if (dblParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (dblParts.length === 2) {
    const left = parsePart(dblParts[0] ?? "");
    const right = parsePart(dblParts[1] ?? "");
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const groups = parsePart(normalized);
  return groups && groups.length === 8 ? groups : null;
}

/**
 * Returns true strictly for globally routable public IPv4/IPv6 addresses.
 * Rejects loopback, RFC1918, CGNAT (100.64.0.0/10), link-local, multicast,
 * unspecified, ULA (fc00::/7), documentation, expanded IPv6 forms, and
 * IPv4-mapped / IPv4-compatible IPv6 addresses wrapping non-public IPv4.
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!ip) return false;
  const kind = net.isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && parts[2] === 100) return false;
    if (a === 203 && b === 0 && parts[2] === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (kind === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return false;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // Unspecified (::) and loopback (::1) in any compressed or expanded form.
    const prefixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    if (prefixZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return false;
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96).
    if (prefixZero && (g5 === 0xffff || g5 === 0)) {
      const ipv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
      return isPublicIpAddress(ipv4);
    }
    // Discard-only prefix (100::/64).
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
    // Documentation (2001:db8::/32) and Teredo (2001:0::/32).
    if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000)) return false;
    // 6to4 (2002::/16): validate embedded IPv4 address.
    if (g0 === 0x2002) {
      const ipv4 = `${(g1 >> 8) & 0xff}.${g1 & 0xff}.${(g2 >> 8) & 0xff}.${g2 & 0xff}`;
      return isPublicIpAddress(ipv4);
    }
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast).
    if ((g0 & 0xfe00) === 0xfc00) return false;
    if ((g0 & 0xffc0) === 0xfe80) return false;
    if ((g0 & 0xffc0) === 0xfec0) return false;
    if ((g0 & 0xff00) === 0xff00) return false;
    return true;
  }
  return false;
}

/**
 * Validates that a remote registry/metadata/archive URL uses HTTPS and does not
 * target loopback, private, link-local, or internal hosts (SSRF defense).
 * Normalizes trailing dots (e.g. `localhost.`) before hostname checks.
 */
export function isSafeRegistryUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  if (net.isIP(host) !== 0) {
    return isPublicIpAddress(host);
  }
  return true;
}

export interface ResolvedPinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/**
 * Validates URL syntax AND resolves DNS, rejecting hosts if ANY resolved address
 * is non-public (prevents DNS rebinding and private-network aliases).
 * Returns the validated URL and first pinned public IP for TOCTOU-free HTTPS requests.
 */
export async function assertSafePublicRegistryUrl(
  raw: string,
  options: { readonly dnsLookup?: DnsLookupFn; readonly checkDns?: boolean } = {},
): Promise<URL> {
  const res = await resolveSafePublicRegistryUrl(raw, options);
  return res.url;
}

async function resolveSafePublicRegistryUrl(
  raw: string,
  options: { readonly dnsLookup?: DnsLookupFn; readonly checkDns?: boolean } = {},
): Promise<{ readonly url: URL; readonly pinned?: ResolvedPinnedAddress }> {
  if (!isSafeRegistryUrl(raw)) {
    throw new Error(`Refusing unsafe URL '${raw}'`);
  }
  const parsed = new URL(raw);
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const ipKind = net.isIP(host);
  if (ipKind !== 0) {
    return {
      url: parsed,
      pinned: { address: host, family: ipKind === 6 ? 6 : 4 },
    };
  }
  const shouldCheckDns = options.checkDns ?? true;
  if (shouldCheckDns) {
    const lookupFn = options.dnsLookup ?? defaultDnsLookup;
    const addrs = await lookupFn(host);
    if (!addrs || addrs.length === 0) {
      throw new Error(`DNS resolution returned no addresses for '${host}'`);
    }
    let firstPinned: ResolvedPinnedAddress | undefined;
    for (const rec of addrs) {
      if (!isPublicIpAddress(rec.address)) {
        throw new Error(`Refusing non-public resolved address for '${host}'`);
      }
      if (!firstPinned) {
        const fam = net.isIP(rec.address);
        firstPinned = { address: rec.address, family: fam === 6 ? 6 : 4 };
      }
    }
    return { url: parsed, ...(firstPinned ? { pinned: firstPinned } : {}) };
  }
  return { url: parsed };
}

/**
 * Performs an HTTPS GET pinned strictly to the already-validated public IP address
 * (eliminates DNS-rebinding TOCTOU while keeping full TLS SNI and Host header checks).
 */
function performPinnedHttpsGet(
  parsedUrl: URL,
  pinned: ResolvedPinnedAddress,
  signal?: AbortSignal,
): Promise<AcpFetchResponse> {
  return new Promise<AcpFetchResponse>((resolve, reject) => {
    const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, "");
    const req = https.request(
      {
        protocol: "https:",
        hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        servername: hostname,
        headers: {
          Host: parsedUrl.host,
          Accept: "application/json",
        },
        lookup: (_host, opts, cb) => {
          if (typeof opts === "object" && opts && "all" in opts && opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
        ...(signal ? { signal } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const ok = status >= 200 && status < 300;
        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve({
          ok,
          status,
          headers: {
            get: (name: string) => {
              const raw = res.headers[name.toLowerCase()];
              if (Array.isArray(raw)) return raw[0] ?? null;
              return typeof raw === "string" ? raw : null;
            },
          },
          body: bodyStream,
          json: async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of res) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export async function fetchHttpsWithSafeRedirects<
  TRes extends {
    readonly ok: boolean;
    readonly status?: number;
    readonly headers?: { get(name: string): string | null };
    readonly body?: ReadableStream<Uint8Array> | null;
  },
>(
  url: string,
  options: {
    readonly fetcher?: (
      targetUrl: string,
      init?: { readonly signal?: AbortSignal; readonly redirect?: "manual" },
    ) => Promise<TRes>;
    readonly signal?: AbortSignal;
    readonly dnsLookup?: DnsLookupFn;
    readonly maxRedirects?: number;
  } = {},
): Promise<TRes> {
  const usingDefaultTransport = !options.fetcher;
  const checkDns = usingDefaultTransport || Boolean(options.dnsLookup);
  const maxRedirects = options.maxRedirects ?? 3;
  let currentUrl = url;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const resolved = await resolveSafePublicRegistryUrl(currentUrl, {
      checkDns,
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });
    const res = usingDefaultTransport
      ? ((await performPinnedHttpsGet(
          resolved.url,
          resolved.pinned!,
          options.signal,
        )) as unknown as TRes)
      : await options.fetcher!(currentUrl, {
          ...(options.signal ? { signal: options.signal } : {}),
          redirect: "manual",
        });
    const status = res.status ?? 0;
    const isRedirect =
      status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    if (!isRedirect) {
      return res;
    }
    if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel().catch((cancelErr: unknown) => {
        console.warn(
          `Redirect body cancel failed: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
        );
      });
    }
    const location = res.headers?.get?.("location");
    if (!location) {
      throw new Error(`Redirect response (${status}) missing Location header`);
    }
    if (hop >= maxRedirects) {
      throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`);
    }
    currentUrl = new URL(location, currentUrl).toString();
  }
  throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`);
}

export function sanitizeHttpsUrl(raw: unknown): string | undefined {
  const s = str(raw);
  if (!s) return undefined;
  return isSafeRegistryUrl(s) ? s : undefined;
}

export function isSafePackageName(pkg: string, kind?: "npx" | "uvx"): boolean {
  if (!pkg || pkg.startsWith("-") || pkg.includes("..") || SHELL_META_RE.test(pkg)) return false;
  if (kind === "npx") return NPM_PACKAGE_RE.test(pkg);
  if (kind === "uvx") return PYPI_PACKAGE_RE.test(pkg);
  return NPM_PACKAGE_RE.test(pkg) || PYPI_PACKAGE_RE.test(pkg);
}
export function isSafeArg(arg: string): boolean {
  return arg.length > 0 && !SHELL_META_RE.test(arg);
}
function isValidEnvKey(key: string): boolean {
  return ACP_ENV_KEY_RE.test(key);
}
function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    ACP_DANGEROUS_ENV_KEYS.has(upper) ||
    ACP_DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}
function hasDangerousEnv(env: Readonly<Record<string, string>> | undefined): boolean {
  if (!env) return false;
  return Object.entries(env).some(
    ([k, v]) =>
      !isValidEnvKey(k) || typeof v !== "string" || v.includes("\0") || isDangerousEnvKey(k),
  );
}
function assertValidEnv(env: Readonly<Record<string, string>> | undefined, label: string): void {
  if (!env) return;
  for (const [k, v] of Object.entries(env)) {
    if (!isValidEnvKey(k)) {
      throw new Error(`Invalid ACP ${label} env key '${k}'`);
    }
    if (typeof v !== "string" || v.includes("\0")) {
      throw new Error(`Invalid ACP ${label} env value for key '${k}'`);
    }
    if (isDangerousEnvKey(k)) {
      throw new Error(`Dangerous ACP ${label} env key '${k}' is not allowed`);
    }
  }
}
export function filterRegistryEnv(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && !v.includes("\0") && isValidEnvKey(k) && !isDangerousEnvKey(k)) {
      out[k] = v;
    }
  }
  return out;
}
function isSafeRunnerCommand(cmd: AcpCommand, expected?: AcpDistribution): boolean {
  if (hasDangerousEnv(cmd.env)) return false;
  if (expected) {
    if (
      (expected.kind !== "npx" && expected.kind !== "uvx") ||
      !expected.package ||
      !isSafePackageName(expected.package, expected.kind) ||
      !expected.args.every(isSafeArg) ||
      hasDangerousEnv(expected.env)
    ) {
      return false;
    }
    if (expected.kind === "npx") {
      return (
        cmd.command === "npx" &&
        cmd.args.length === 2 + expected.args.length &&
        cmd.args[0] === "-y" &&
        cmd.args[1] === expected.package &&
        expected.args.every((arg, i) => cmd.args[i + 2] === arg)
      );
    }
    return (
      cmd.command === "uvx" &&
      cmd.args.length === 1 + expected.args.length &&
      cmd.args[0] === expected.package &&
      expected.args.every((arg, i) => cmd.args[i + 1] === arg)
    );
  }
  if (cmd.command === "npx") {
    return (
      cmd.args.length >= 2 &&
      cmd.args[0] === "-y" &&
      isSafePackageName(cmd.args[1] ?? "", "npx") &&
      cmd.args.slice(2).every(isSafeArg)
    );
  }
  if (cmd.command === "uvx") {
    return (
      cmd.args.length >= 1 &&
      isSafePackageName(cmd.args[0] ?? "", "uvx") &&
      cmd.args.slice(1).every(isSafeArg)
    );
  }
  return false;
}
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
function parseAcpSessionId(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed !== v || hasControlChar(v)) return undefined;
  return v;
}
function assertValidAcpSpawnCommand(cmd: AcpCommand, requireSafeRunner: boolean): void {
  if (
    !cmd.command ||
    cmd.command.trim() !== cmd.command ||
    cmd.command.startsWith("-") ||
    cmd.command.includes("\0") ||
    cmd.args.some((a) => typeof a !== "string" || a.includes("\0"))
  ) {
    throw new Error(`Invalid ACP launch command '${cmd.command}'`);
  }
  assertValidEnv(cmd.env, "command");
  if (requireSafeRunner && !isSafeRunnerCommand(cmd)) {
    throw new Error(`ACP registry command '${cmd.command}' failed launch validation before spawn.`);
  }
}
/** Validates a binary ACP distribution descriptor (HTTPS archive, SHA-256 hex, safe cmd & args, safe env). */
export function isSafeBinaryDistribution(entry: AcpRegistryEntry): boolean {
  const d = entry.distribution;
  if (!d || d.kind !== "binary") return false;
  if (!d.cmd || d.cmd.includes("\0") || d.cmd.includes("\\") || d.cmd.includes("..")) return false;
  if (hasControlChar(d.cmd) || SHELL_META_RE.test(d.cmd)) return false;
  const stripped = d.cmd.replace(/^\.\//, "");
  if (
    !stripped ||
    stripped.startsWith("-") ||
    stripped.startsWith("/") ||
    /^[A-Za-z]:/.test(stripped)
  ) {
    return false;
  }
  if (!d.args.every(isSafeArg)) return false;
  if (d.archive !== undefined && !isSafeRegistryUrl(d.archive)) return false;
  if (d.sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(d.sha256)) return false;
  if (hasDangerousEnv(d.env)) return false;
  return true;
}

/** True only for validated npx/uvx runner forms (or builtins); binary downloads are not launchable. */
export function isSafeRegistryCommand(entry: AcpRegistryEntry): boolean {
  if (entry.source === "builtin") {
    return (
      entry.command.command.trim() === entry.command.command &&
      entry.command.command.length > 0 &&
      !entry.command.command.startsWith("-") &&
      !entry.command.command.includes("\0") &&
      entry.command.args.every(isSafeArg) &&
      !hasDangerousEnv(entry.command.env)
    );
  }
  const d = entry.distribution;
  if (!d) return false;
  return isSafeRunnerCommand(entry.command, d);
}

function platformKey(): string {
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const os =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  return `${os}-${arch}`;
}
/** Parse one entry's `distribution` (live schema) into a launch command, preferring npx/uvx. */
export function normalizeDistribution(
  rec: Record<string, unknown>,
): { command: AcpCommand; distribution: AcpDistribution } | undefined {
  const dist = asRecord(rec["distribution"]);
  if (!dist) return undefined;
  for (const kind of ["npx", "uvx"] as const) {
    const spec = asRecord(dist[kind]);
    const pkg = spec ? str(spec["package"]) : undefined;
    if (spec && pkg) {
      const args = strArray(spec["args"]);
      const env = filterRegistryEnv(asRecord(spec["env"]) ?? {});
      const command: AcpCommand =
        kind === "npx"
          ? {
              command: "npx",
              args: ["-y", pkg, ...args],
              ...(Object.keys(env).length ? { env } : {}),
            }
          : { command: "uvx", args: [pkg, ...args], ...(Object.keys(env).length ? { env } : {}) };
      return {
        command,
        distribution: { kind, package: pkg, args, ...(Object.keys(env).length ? { env } : {}) },
      };
    }
  }
  const binary = asRecord(dist["binary"]);
  const spec = binary ? asRecord(binary[platformKey()]) : undefined;
  const cmd = spec ? str(spec["cmd"]) : undefined;
  if (binary && spec && cmd) {
    const args = strArray(spec["args"]);
    const archive = sanitizeHttpsUrl(spec["archive"]);
    const sha256Raw = str(spec["sha256"]);
    const sha256 =
      sha256Raw && /^[0-9a-f]{64}$/i.test(sha256Raw) ? sha256Raw.toLowerCase() : undefined;
    // Binary entries describe a downloadable archive; treat the bare cmd as
    // untrusted until a caller explicitly opts in (see acpAdapterForEntry).
    const command: AcpCommand = { command: cmd.replace(/^\.\//, ""), args };
    return {
      command,
      distribution: {
        kind: "binary",
        cmd,
        platform: platformKey(),
        ...(archive ? { archive } : {}),
        ...(sha256 ? { sha256 } : {}),
        args,
      },
    };
  }
  return undefined;
}

export function parseAcpRegistryDocument(doc: unknown): AcpRegistryEntry[] {
  const root = asRecord(doc);
  const list: unknown[] = Array.isArray(doc)
    ? doc
    : Array.isArray(root?.["agents"])
      ? (root["agents"] as unknown[])
      : Array.isArray(root?.["entries"])
        ? (root["entries"] as unknown[])
        : [];
  const out: AcpRegistryEntry[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = str(rec["id"]) ?? str(rec["name"]);
    if (!id) continue;
    const normalized = normalizeDistribution(rec);
    if (!normalized) continue;
    const desc = str(rec["description"]);
    const version = str(rec["version"]);
    const repository = sanitizeHttpsUrl(rec["repository"]);
    const website = sanitizeHttpsUrl(rec["website"]);
    const license = str(rec["license"]);
    const icon = sanitizeHttpsUrl(rec["icon"]);
    out.push({
      id,
      name: str(rec["name"]) ?? id,
      ...(version !== undefined ? { version } : {}),
      ...(desc !== undefined ? { description: desc } : {}),
      ...(repository !== undefined ? { repository } : {}),
      ...(website !== undefined ? { website } : {}),
      ...(license !== undefined ? { license } : {}),
      ...(icon !== undefined ? { icon } : {}),
      command: normalized.command,
      distribution: normalized.distribution,
      source: "registry",
    });
  }
  return out;
}

/** Parsed bundled offline snapshot of the official ACP Registry (46 agents). */
export function getBundledAcpRegistryEntries(): readonly AcpRegistryEntry[] {
  return parseAcpRegistryDocument(BUNDLED_ACP_REGISTRY_SNAPSHOT);
}

export type AcpFetchResponse = {
  ok: boolean;
  status?: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text?: () => Promise<string>;
  json: () => Promise<unknown>;
};

export type AcpFetchFn = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: "manual" },
) => Promise<AcpFetchResponse>;

export interface AcpRegistryLoadOptions {
  readonly fetcher?: AcpFetchFn;
  readonly dnsLookup?: DnsLookupFn;
  readonly maxRedirects?: number;
  readonly url?: string;
  readonly cacheDir?: string;
  readonly offline?: boolean;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function readStreamWithLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  deadlineMs: number,
  controller: AbortController,
): Promise<{ text?: string; oversized: boolean }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        controller.abort();
        throw new Error("ACP registry fetch timed out");
      }
      const { done, value } = await withTimeout(reader.read(), remainingMs, "ACP registry fetch");
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await withTimeout(
          reader.cancel(),
          Math.min(250, Math.max(1, deadlineMs - Date.now())),
          "ACP registry stream cancel",
        ).catch((cancelErr: unknown) => {
          console.warn(
            `ACP registry stream cancel failed: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
          );
        });
        return { oversized: true };
      }
      chunks.push(value);
    }
  } catch (err) {
    controller.abort();
    void reader.cancel().catch((cancelErr: unknown) => {
      console.warn(
        `ACP registry stream cancel failed: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
      );
    });
    throw err;
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8").decode(merged), oversized: false };
}

async function readCacheText(
  cachePath: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<string | undefined> {
  const stat = await withTimeout(fsPromises.stat(cachePath), timeoutMs, "ACP registry cache read");
  if (stat.size > maxBytes) return undefined;
  return withTimeout(fsPromises.readFile(cachePath, "utf8"), timeoutMs, "ACP registry cache read");
}

/** Load registry, falling back to disk cache then builtins. Never throws (offline-safe). */
export async function loadAcpRegistry(
  options: AcpRegistryLoadOptions = {},
): Promise<readonly AcpRegistryEntry[]> {
  const url = options.url ?? ACP_REGISTRY_URL;
  const maxBytes = options.maxBytes ?? ACP_REGISTRY_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const cachePath = options.cacheDir ? path.join(options.cacheDir, "acp-registry.json") : undefined;
  if (!options.offline) {
    if (!isSafeRegistryUrl(url)) {
      console.warn(`Refusing unsafe ACP registry URL '${url}'; using cache/builtins`);
    } else {
      try {
        const controller = new AbortController();
        const deadlineMs = Date.now() + timeoutMs;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
          const res = await withTimeout(
            fetchHttpsWithSafeRedirects(url, {
              ...(options.fetcher ? { fetcher: options.fetcher } : {}),
              ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
              ...(options.maxRedirects !== undefined ? { maxRedirects: options.maxRedirects } : {}),
              signal: controller.signal,
            }),
            timeoutMs,
            "ACP registry fetch",
          );
          if (res.ok) {
            let rawText: string | undefined;
            let parsedDoc: unknown;
            let oversized = false;
            const clHeader = res.headers?.get?.("content-length");
            const contentLength = clHeader ? Number(clHeader) : Number.NaN;
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
              controller.abort();
              console.warn(`ACP registry payload exceeds ${maxBytes} bytes; using cache/builtins`);
              oversized = true;
            } else if (res.body && typeof res.body.getReader === "function") {
              const streamed = await readStreamWithLimit(
                res.body,
                maxBytes,
                deadlineMs,
                controller,
              );
              if (streamed.oversized) {
                console.warn(
                  `ACP registry payload exceeds ${maxBytes} bytes; using cache/builtins`,
                );
                oversized = true;
              } else {
                rawText = streamed.text;
              }
            } else if (typeof res.text === "function") {
              const remainingMs = deadlineMs - Date.now();
              if (remainingMs <= 0) {
                controller.abort();
                throw new Error(`ACP registry fetch timed out after ${timeoutMs}ms`);
              }
              rawText = await withTimeout(res.text(), remainingMs, "ACP registry fetch");
              if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
                controller.abort();
                console.warn(
                  `ACP registry payload exceeds ${maxBytes} bytes; using cache/builtins`,
                );
                oversized = true;
                rawText = undefined;
              }
            } else {
              const remainingMs = deadlineMs - Date.now();
              if (remainingMs <= 0) {
                controller.abort();
                throw new Error(`ACP registry fetch timed out after ${timeoutMs}ms`);
              }
              const doc = await withTimeout(res.json(), remainingMs, "ACP registry fetch");
              const serialized = JSON.stringify(doc);
              if (typeof serialized !== "string") {
                throw new Error("ACP registry JSON response is not serializable");
              }
              if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
                controller.abort();
                console.warn(
                  `ACP registry payload exceeds ${maxBytes} bytes; using cache/builtins`,
                );
                oversized = true;
              } else {
                rawText = serialized;
                parsedDoc = doc;
              }
            }
            const entries = oversized
              ? []
              : rawText !== undefined
                ? parseAcpRegistryDocument(
                    parsedDoc !== undefined ? parsedDoc : (JSON.parse(rawText) as unknown),
                  )
                : [];
            if (entries.length > 0) {
              if (cachePath && rawText !== undefined) {
                try {
                  await fsPromises.mkdir(options.cacheDir!, { recursive: true });
                  await fsPromises.writeFile(cachePath, rawText, "utf8");
                } catch (err) {
                  console.warn(
                    `ACP registry cache write failed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
              return entries;
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        console.warn(
          `ACP registry fetch failed, falling back: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  if (cachePath) {
    try {
      const text = await readCacheText(cachePath, maxBytes, timeoutMs);
      if (text !== undefined) {
        const cached = parseAcpRegistryDocument(JSON.parse(text) as unknown);
        if (cached.length > 0) return cached;
      }
    } catch (err) {
      console.warn(
        `ACP registry cache read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return KNOWN_ACP_AGENTS;
}

export function resolveAcpEntry(
  id: string,
  registry: readonly AcpRegistryEntry[],
): AcpRegistryEntry | undefined {
  return registry.find((e) => e.id === id || e.name.toLowerCase() === id.toLowerCase());
}

export function acpAdapterForCommand(
  id: string,
  command: AcpCommand,
  options?: Omit<AcpAdapterOptions, "command">,
): AcpProviderAdapter {
  return new AcpProviderAdapter({ ...options, id, command });
}

const SAFE_RUNNER_ADAPTERS = new WeakSet<AcpProviderAdapter>();

export function acpAdapterForEntry(
  entry: AcpRegistryEntry,
  options?: Omit<AcpAdapterOptions, "command" | "id">,
): AcpProviderAdapter {
  const enforceSafeRunner = entry.source === "registry" && !options?.allowUnverifiedRegistryCommand;
  if (enforceSafeRunner && !isSafeRegistryCommand(entry)) {
    throw new Error(
      `Registry entry '${entry.id}' uses an unverified launch form; pass allowUnverifiedRegistryCommand: true to run it, or use a validated npx/uvx entry.`,
    );
  }
  const clonedCommand: AcpCommand = {
    command: entry.command.command,
    args: [...entry.command.args],
    ...(entry.command.env ? { env: { ...entry.command.env } } : {}),
  };
  assertValidAcpSpawnCommand(clonedCommand, enforceSafeRunner);
  const adapter = new AcpProviderAdapter({ ...options, id: entry.id, command: clonedCommand });
  if (enforceSafeRunner) SAFE_RUNNER_ADAPTERS.add(adapter);
  return adapter;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string };

export interface AcpAdapterOptions {
  readonly id?: string;
  readonly command?: AcpCommand;
  /** Custom local command shortcut: { command, args, env }. */
  readonly customCommand?: AcpCommand;
  /** Explicit opt-in to run registry-derived commands that are not validated safe runner forms. */
  readonly allowUnverifiedRegistryCommand?: boolean;
  readonly runCli?: typeof runCliQuick;
  readonly handshakeTimeoutMs?: number;
}

export function buildAcpMcpServers(mcp: SegmentConfig["mcpServer"]): unknown[] {
  return [
    {
      type: "http",
      name: mcp.name || "pitchfork",
      url: mcp.url,
      ...(mcp.bearerToken
        ? { headers: [{ name: "Authorization", value: `Bearer ${mcp.bearerToken}` }] }
        : {}),
    },
  ];
}

export function buildAcpInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientInfo: { name: "pitchfork", version: "0.1.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  };
}

export function buildAcpSessionPromptParams(
  sessionId: string,
  text: string,
): Record<string, unknown> {
  return { sessionId, prompt: [{ type: "text", text }] };
}

export interface AcpTranslatorState {
  sessionId?: string;
  accumulatedText: string;
}

/** Pure translator for an ACP `session/update` notification. */
export function translateAcpSessionUpdate(
  params: Record<string, unknown>,
  state: AcpTranslatorState,
): { readonly events: CanonicalEvent[] } {
  const update = asRecord(params["update"]) ?? {};
  const events: CanonicalEvent[] = [];
  const sid = str(params["sessionId"]);
  if (sid && !state.sessionId) {
    state.sessionId = sid;
    events.push({ kind: "session_bound", nativeSessionId: sid, restorable: true });
  }
  const utype = str(update["sessionUpdate"]) ?? "";
  const content = asRecord(update["content"]) ?? {};
  if (utype === "agent_message_chunk") {
    const text = typeof content["text"] === "string" ? content["text"] : undefined;
    if (text) {
      state.accumulatedText += text;
      events.push({ kind: "text_delta", text });
    }
  } else if (utype === "agent_thought_chunk") {
    const text = typeof content["text"] === "string" ? content["text"] : undefined;
    if (text) events.push({ kind: "thinking_delta", text });
  } else if (utype === "tool_call") {
    const callId = str(update["toolCallId"]) ?? "acp_tc";
    const tool = str(update["title"]) ?? "tool";
    events.push({ kind: "tool_call", callId, tool, input: update["rawInput"] ?? {} });
    if (str(update["status"]) === "completed" || str(update["status"]) === "error") {
      const ok = str(update["status"]) === "completed";
      const out = asRecord(update["content"]) ? JSON.stringify(update["content"]) : "";
      events.push({
        kind: "tool_result",
        callId,
        tool,
        ok,
        summary: summarizeToolValue(out, ok),
        output: out,
      });
    }
  } else if (utype === "tool_call_update") {
    const callId = str(update["toolCallId"]) ?? "acp_tc";
    if (str(update["status"]) === "completed" || str(update["status"]) === "error") {
      const ok = str(update["status"]) === "completed";
      events.push({
        kind: "tool_result",
        callId,
        tool: str(update["title"]) ?? "tool",
        ok,
        summary: ok ? "ok" : "error",
      });
    }
  } else if (utype === "usage_update") {
    const used = Number(update["used"] ?? 0) || 0;
    const size = Number(update["size"] ?? 0) || 0;
    if (size > 0) events.push({ kind: "context_window", usedTokens: used, maxTokens: size });
  }
  return { events };
}

interface AcpSegmentState {
  config: SegmentConfig;
  sessionId?: string;
  sessionAttached: boolean;
  hydrationPending: boolean;
  managed: ManagedProcess | null;
  initialized: boolean;
  nextId: number;
  pending: Map<number | string, Pending>;
  pendingInteractions: Map<
    string,
    {
      rpcId: number | string;
      options: readonly { optionId: string; name?: string; kind?: string }[];
    }
  >;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
  activeTranslator: AcpTranslatorState | null;
  interruptPending: boolean;
  turnActive: boolean;
  exited: boolean;
}

export class AcpProviderAdapter implements ProviderAdapter {
  readonly #id: string;
  readonly #command: AcpCommand;
  readonly #runCli: typeof runCliQuick;
  readonly #handshakeTimeoutMs: number;
  readonly #segments = new Map<string, AcpSegmentState>();

  constructor(options: AcpAdapterOptions = {}) {
    this.#id = options.id ?? "acp";
    const cmd = options.command ??
      options.customCommand ?? { command: "acp", args: [] as string[] };
    this.#command = {
      command: cmd.command,
      args: [...cmd.args],
      ...(cmd.env ? { env: { ...cmd.env } } : {}),
    };
    assertValidEnv(this.#command.env, "command");
    this.#runCli = options.runCli ?? runCliQuick;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
  }

  id(): string {
    return this.#id;
  }
  capabilities(): ProviderCapabilities {
    return {
      supportsToolFreeReflection: false,
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: [],
    };
  }
  async listModels(): Promise<readonly ModelInfo[]> {
    return [];
  }

  #newState(config: SegmentConfig): AcpSegmentState {
    return {
      config,
      sessionAttached: false,
      hydrationPending: true,
      managed: null,
      initialized: false,
      nextId: 1,
      pending: new Map(),
      pendingInteractions: new Map(),
      activeQueue: null,
      activeTranslator: null,
      interruptPending: false,
      turnActive: false,
      exited: false,
    };
  }

  #request<T>(
    state: AcpSegmentState,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#handshakeTimeoutMs,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = state.nextId++;
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            state.pending.delete(id);
            reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      state.pending.set(id, {
        resolve: (v) => {
          if (timer !== undefined) clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          if (timer !== undefined) clearTimeout(timer);
          reject(e);
        },
        method,
      });
      if (!state.managed?.writeLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }))) {
        if (timer !== undefined) clearTimeout(timer);
        state.pending.delete(id);
        reject(new Error(`ACP process unavailable for ${method}`));
      }
    });
  }

  async #ensureProcess(state: AcpSegmentState): Promise<void> {
    if (state.managed && !state.exited) return;
    const requireSafeRunner = SAFE_RUNNER_ADAPTERS.has(this);
    assertValidAcpSpawnCommand(this.#command, requireSafeRunner);
    assertValidEnv(state.config.options.envVars, "segment");
    const managed = spawnManagedProcess({
      bin: this.#command.command,
      args: [...this.#command.args],
      cwd: state.config.cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...(this.#command.env ?? {}),
        ...(state.config.options.envVars ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      onStdoutLine: (line) => this.#onLine(state, line),
      onError: (err) => {
        if (state.managed === managed) this.#onExit(state, err.message);
      },
      onClose: (code) => {
        if (state.managed === managed)
          this.#onExit(
            state,
            code !== 0 ? `ACP process exited with code ${String(code)}` : undefined,
          );
      },
    });
    state.managed = managed;
    state.exited = false;
    state.initialized = false;
    state.sessionAttached = false;
    try {
      await this.#request(state, "initialize", buildAcpInitializeParams());
      state.initialized = true;
    } catch (err) {
      if (state.managed === managed) this.#kill(state);
      throw err;
    }
  }

  #onExit(state: AcpSegmentState, detail?: string): void {
    const message = detail ?? "ACP process exited (EOF)";
    state.exited = true;
    state.initialized = false;
    state.sessionAttached = false;
    state.managed = null;
    for (const [, p] of state.pending) p.reject(new Error(message));
    state.pending.clear();
    const q = state.activeQueue;
    if (state.pendingInteractions.size > 0) {
      for (const [interactionId] of state.pendingInteractions) {
        q?.push({ kind: "interaction_cancelled", interactionId, reason: message });
      }
      state.pendingInteractions.clear();
    }
    if (q) {
      if (state.interruptPending) {
        state.interruptPending = false;
        q.push({ kind: "turn_completed", status: "interrupted" });
      } else if (state.turnActive) {
        // Clean EOF mid-prompt is a failure, never a completed turn.
        const errMessage = detail ?? "ACP process exited before the turn completed";
        q.push({
          kind: "error",
          message: errMessage,
          retryable: isRetryableTransportError(errMessage),
        });
        q.push({ kind: "turn_completed", status: "failed" });
      }
      q.close();
    }
    state.turnActive = false;
    state.activeQueue = null;
  }

  #onLine(state: AcpSegmentState, line: string): void {
    if (!line.trim().startsWith("{")) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      console.warn(
        `Ignoring unparsable ACP line: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (msg["jsonrpc"] !== "2.0") return;
    const hasId = "id" in msg && (typeof msg["id"] === "number" || typeof msg["id"] === "string");
    const hasMethod = "method" in msg && typeof msg["method"] === "string";
    // Agent -> client request first: an agent request reusing our pending id
    // must never resolve a client -> agent request.
    if (hasMethod && hasId) {
      const rpcId = msg["id"] as string | number;
      const method = msg["method"] as string;
      const params = asRecord(msg["params"]) ?? {};
      if (method === "session/request_permission") {
        const reqSessionId = str(params["sessionId"]);
        if (!state.sessionId || !reqSessionId || reqSessionId !== state.sessionId) {
          state.managed?.writeLine(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpcId,
              result: { outcome: { outcome: "cancelled" } },
            }),
          );
          return;
        }
        const options = Array.isArray(params["options"])
          ? (params["options"] as Record<string, unknown>[])
          : [];
        const interactionId = `acp_req_${String(msg["id"])}`;
        state.pendingInteractions.set(interactionId, {
          rpcId,
          options: options.map((o) => {
            const n = str(o["name"]);
            const k = str(o["kind"]);
            return {
              optionId: String(o["optionId"] ?? ""),
              ...(n !== undefined ? { name: n } : {}),
              ...(k !== undefined ? { kind: k } : {}),
            };
          }),
        });
        state.activeQueue?.push({
          kind: "interaction_requested",
          interactionId,
          payload: {
            kind: "approval",
            subject: "permission_grant",
            title: "Approve permission?",
            detail: JSON.stringify(params).slice(0, 300),
            input: params,
          },
        });
      } else {
        state.managed?.writeLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32601, message: `Unsupported ACP method ${method}` },
          }),
        );
      }
      return;
    }
    // Response to a client -> agent request (no method).
    if (hasId && !hasMethod) {
      const rpcId = msg["id"] as string | number;
      const pending = state.pending.get(rpcId);
      if (pending) {
        state.pending.delete(rpcId);
        if (asRecord(msg["error"]))
          pending.reject(
            new Error(str(asRecord(msg["error"])?.["message"]) ?? "ACP request error"),
          );
        else pending.resolve(msg["result"] ?? {});
      }
      return;
    }
    // Notification.
    if (hasMethod && str(msg["method"]) === "session/update" && state.activeQueue) {
      const params = asRecord(msg["params"]) ?? {};
      // Ignore updates for a foreign session.
      const sid = str(params["sessionId"]);
      if (sid && state.sessionId && sid !== state.sessionId) return;
      if (!state.activeTranslator) state.activeTranslator = { accumulatedText: "" };
      const out = translateAcpSessionUpdate(params, state.activeTranslator);
      for (const ev of out.events) state.activeQueue.push(ev);
    }
  }

  async health(): Promise<HealthStatus> {
    const baseCmd = path.basename(this.#command.command).toLowerCase();
    // Do not probe generic runners (`npx`/`uvx`) as if they were the agent binary itself.
    if (baseCmd === "npx" || baseCmd === "uvx") {
      return {
        status: "unavailable",
        message: `Agent runs via '${baseCmd}' on demand; install the package explicitly or start a session to verify.`,
      };
    }
    const probe = await this.#runCli(this.#command.command, ["--version"]);
    if (!probe.ok && probe.code === "ENOENT")
      return {
        status: "missing_executable",
        message: `Binary '${this.#command.command}' not found on PATH. Pick an ACP agent from the registry or set a custom command.`,
      };
    // Try a real initialize handshake; some agents reject --version.
    const state = this.#newState({
      ownerId: "main",
      segmentId: `health-${Date.now()}`,
      role: "supervisor",
      systemInstructions: "",
      mcpServer: { name: "pitchfork", url: "", bearerToken: "" },
      options: {},
    } as SegmentConfig);
    try {
      await this.#ensureProcess(state);
      return { status: "ready", ...(probe.stdout.trim() ? { version: probe.stdout.trim() } : {}) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hint = classifyRecoveryHint(message);
      return { status: hint ? "needs_login" : "unavailable", message };
    } finally {
      // Always tear down the probe process, even on success or handshake failure.
      this.#kill(state);
    }
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    this.#kill(this.#segments.get(config.segmentId));
    const state = this.#newState(config);
    this.#segments.set(config.segmentId, state);
    try {
      await this.#ensureProcess(state);
      const res = (await this.#request(state, "session/new", {
        cwd: config.cwd ?? process.cwd(),
        mcpServers: config.readOnlyReflection ? [] : buildAcpMcpServers(config.mcpServer),
      })) as Record<string, unknown>;
      const sid = parseAcpSessionId(asRecord(res)?.["sessionId"]);
      if (!sid) {
        throw new Error("ACP session/new returned a missing or invalid sessionId");
      }
      state.sessionId = sid;
      state.sessionAttached = true;
    } catch (err) {
      this.#kill(state);
      this.#segments.delete(config.segmentId);
      throw err;
    }
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: this.#id,
      ...(state.sessionId ? { nativeSessionId: state.sessionId } : {}),
      restorable: !config.readOnlyReflection,
    };
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    if (!segment.nativeSessionId) throw new Error("ACP segment missing nativeSessionId for resume");
    this.#kill(this.#segments.get(config.segmentId));
    const state = this.#newState(config);
    state.sessionId = segment.nativeSessionId;
    state.hydrationPending = false;
    this.#segments.set(config.segmentId, state);
    try {
      await this.#ensureProcess(state);
      await this.#request(state, "session/load", {
        sessionId: segment.nativeSessionId,
        cwd: config.cwd ?? process.cwd(),
        mcpServers: config.readOnlyReflection ? [] : buildAcpMcpServers(config.mcpServer),
      });
      state.sessionAttached = true;
    } catch (err) {
      this.#kill(state);
      this.#segments.delete(config.segmentId);
      throw err;
    }
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: this.#id,
      nativeSessionId: segment.nativeSessionId,
      restorable: !config.readOnlyReflection,
    };
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) throw new Error(`No ACP segment state for ${segment.segmentId}`);
    const queue = new AsyncEventQueue<CanonicalEvent>();
    state.activeQueue = queue;
    state.turnActive = true;
    state.interruptPending = false;
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });
    const prompt = state.hydrationPending
      ? buildHydratedTurnPrompt(input.text, state.config.hydrationInput)
      : input.text;
    state.hydrationPending = false;
    state.activeTranslator = {
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      accumulatedText: "",
    };
    (async () => {
      try {
        await this.#ensureProcess(state);
        if (!state.sessionAttached) {
          if (state.sessionId) {
            try {
              await this.#request(state, "session/load", {
                sessionId: state.sessionId,
                cwd: state.config.cwd ?? process.cwd(),
                mcpServers: state.config.readOnlyReflection
                  ? []
                  : buildAcpMcpServers(state.config.mcpServer),
              });
              state.sessionAttached = true;
            } catch (loadErr) {
              console.warn(
                `ACP session/load failed after respawn, creating new session: ${loadErr instanceof Error ? loadErr.message : String(loadErr)}`,
              );
              const previousSessionId = state.sessionId;
              delete state.sessionId;
              const res = (await this.#request(state, "session/new", {
                cwd: state.config.cwd ?? process.cwd(),
                mcpServers: state.config.readOnlyReflection
                  ? []
                  : buildAcpMcpServers(state.config.mcpServer),
              })) as Record<string, unknown>;
              const sid = parseAcpSessionId(asRecord(res)?.["sessionId"]);
              if (!sid) {
                throw new Error(
                  "ACP session/new returned a missing or invalid sessionId during recovery",
                );
              }
              state.sessionId = sid;
              state.sessionAttached = true;
              queue.push({
                kind: "session_replaced",
                nativeSessionId: sid,
                reason: `Previous session '${previousSessionId}' could not be reloaded after respawn`,
                contextLost: true,
              });
            }
          } else {
            const res = (await this.#request(state, "session/new", {
              cwd: state.config.cwd ?? process.cwd(),
              mcpServers: state.config.readOnlyReflection
                ? []
                : buildAcpMcpServers(state.config.mcpServer),
            })) as Record<string, unknown>;
            const sid = parseAcpSessionId(asRecord(res)?.["sessionId"]);
            if (!sid) {
              throw new Error("ACP session/new returned a missing or invalid sessionId");
            }
            state.sessionId = sid;
            state.sessionAttached = true;
          }
          if (state.activeTranslator && state.sessionId) {
            state.activeTranslator.sessionId = state.sessionId;
          }
        }
        const res = (await this.#request(
          state,
          "session/prompt",
          buildAcpSessionPromptParams(state.sessionId ?? "", prompt),
          Number.POSITIVE_INFINITY,
        )) as Record<string, unknown>;
        if (state.activeQueue === queue) {
          state.turnActive = false;
          state.activeQueue = null;
        }
        const stop = str(res["stopReason"]) ?? "end_turn";
        if (state.interruptPending) {
          state.interruptPending = false;
          queue.push({ kind: "turn_completed", status: "interrupted" });
        } else if (stop === "refusal" || stop === "error") {
          const m = `ACP turn ended with ${stop}`;
          queue.push({ kind: "error", message: m, retryable: false });
          queue.push({ kind: "turn_completed", status: "failed" });
        } else
          queue.push({
            kind: "turn_completed",
            status: "completed",
            ...(state.activeTranslator?.accumulatedText
              ? { finalText: state.activeTranslator.accumulatedText }
              : {}),
          });
        queue.close();
      } catch (err) {
        if (state.activeQueue === queue) {
          state.turnActive = false;
          state.activeQueue = null;
        }
        if (state.interruptPending) {
          state.interruptPending = false;
          queue.push({ kind: "turn_completed", status: "interrupted" });
        } else {
          const m = err instanceof Error ? err.message : String(err);
          queue.push({ kind: "error", message: m, retryable: isRetryableTransportError(m) });
          queue.push({ kind: "turn_completed", status: "failed" });
        }
        queue.close();
      }
    })();
    return queue;
  }

  steerTurn(
    segment: ActiveSegment,
    input: TurnInput & { interrupt?: boolean },
  ): AsyncIterable<CanonicalEvent> {
    return this.sendTurn(segment, input);
  }

  async resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    const pending = state?.pendingInteractions.get(interactionId);
    if (!state || !pending) return;
    state.pendingInteractions.delete(interactionId);
    if (response.kind === "approval") {
      const pick = (kinds: readonly string[]): string | undefined =>
        pending.options.find(
          (o) => o.kind !== undefined && o.optionId.length > 0 && kinds.includes(o.kind),
        )?.optionId;
      const selected =
        response.decision === "deny"
          ? (pick(["reject_once"]) ?? pick(["reject_always"]))
          : response.decision === "allow_session"
            ? (pick(["allow_always"]) ?? pick(["allow_once"]))
            : pick(["allow_once"]);
      const result =
        selected === undefined
          ? { outcome: { outcome: "cancelled" } }
          : { outcome: { outcome: "selected", optionId: selected } };
      state.managed?.writeLine(JSON.stringify({ jsonrpc: "2.0", id: pending.rpcId, result }));
    } else {
      state.managed?.writeLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: pending.rpcId,
          result: { outcome: { outcome: "cancelled" } },
        }),
      );
    }
  }

  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    state.interruptPending = true;
    if (!state.managed || state.exited) {
      state.activeQueue?.push({ kind: "turn_completed", status: "interrupted" });
      state.activeQueue?.close();
      return;
    }
    // session/cancel is a notification: no id, no response awaited.
    state.managed.writeLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: state.sessionId ?? "" },
      }),
    );
  }

  #kill(state?: AcpSegmentState): void {
    if (!state) return;
    state.initialized = false;
    state.sessionAttached = false;
    state.exited = true;
    for (const [, pending] of state.pending) pending.reject(new Error("ACP process killed"));
    state.pending.clear();
    state.pendingInteractions.clear();
    if (!state.managed) return;
    state.managed.kill("SIGTERM");
    state.managed = null;
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    state.initialized = false;
    state.sessionAttached = false;
    state.exited = true;
    for (const [, pending] of state.pending) pending.reject(new Error("ACP segment stopped"));
    state.pending.clear();
    if (state.pendingInteractions.size > 0) {
      for (const [interactionId] of state.pendingInteractions) {
        state.activeQueue?.push({
          kind: "interaction_cancelled",
          interactionId,
          reason: "ACP segment stopped",
        });
      }
      state.pendingInteractions.clear();
    }
    if (state.managed) {
      state.managed.kill(intent === "interrupt" ? "SIGINT" : "SIGTERM");
      state.managed = null;
    }
    state.activeQueue?.close();
    this.#segments.delete(segment.segmentId);
  }
}
