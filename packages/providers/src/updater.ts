import { execFile } from "node:child_process";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { type DnsLookupFn, fetchHttpsWithSafeRedirects } from "./acp.js";
import {
  ALLOWED_VERSION_PROBE_BINARIES,
  buildSafePackageCommand,
  extractBasePackageName,
  GENERIC_RUNNER_BINARIES,
  isNewerVersion,
  isSafeBinaryBasename,
  type ProviderCatalogEntry,
  type ProviderUpdateInfo,
  parseVersionString,
  SAFE_NPM_PACKAGE_NAME_RE,
  SAFE_PYPI_PACKAGE_NAME_RE,
} from "./catalog.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_UPDATE_CHECK_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 4_000;
export const DEFAULT_UPSTREAM_MAX_BYTES = 128 * 1024;
export const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;

export type UpstreamFetchFn = (
  url: string,
  init?: { readonly signal?: AbortSignal; readonly redirect?: "manual" },
) => Promise<{
  readonly ok: boolean;
  readonly status?: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
}>;

export interface CachedProviderVersionEntry {
  readonly latestVersion: string;
  readonly source: "npm" | "pypi" | "acp-registry";
  readonly checkedAt: string;
}

export interface ProviderUpdateCacheFile {
  readonly version: 1;
  readonly checkedAt: string;
  readonly packages: Record<string, CachedProviderVersionEntry>;
}

export interface ExecFileRunnerResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string;
}

export type ExecFileRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv },
) => Promise<ExecFileRunnerResult>;

const SAFE_ENV_EXACT_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "UV_CACHE_DIR",
  "UV_TOOL_DIR",
  "UV_TOOL_BIN_DIR",
  "HOMEBREW_NO_AUTO_UPDATE",
]);
const SENSITIVE_ENV_NAME_RE = /(?:token|auth|secret|key|password|credential|header)/i;

/**
 * Builds a minimal, secret-free environment for child package-manager
 * processes (`npm`, `uv`, `brew`) so daemon API keys and tokens never leak.
 */
export function buildSafeInstallerEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== "string") continue;
    if (
      SAFE_ENV_EXACT_KEYS.has(k) ||
      (k.startsWith("XDG_") && !SENSITIVE_ENV_NAME_RE.test(k)) ||
      (k.toLowerCase().startsWith("npm_config_") && !SENSITIVE_ENV_NAME_RE.test(k))
    ) {
      out[k] = v;
    }
  }
  return out;
}

const REDACT_PATTERNS: readonly [RegExp, string][] = [
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***:***@"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [
    /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    "[REDACTED]",
  ],
  // JSON-formatted secret fields, e.g. {"token":"dummycredential"}, {"apiKey":"..."}
  [
    /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|id[_-]?token|token|secret|password|authorization)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    "$1[REDACTED]$3",
  ],
  [
    /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|id[_-]?token|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}]+/gi,
    "$1[REDACTED]",
  ],
];

/** Scrubs common credentials/tokens from command stdout/stderr before returning over HTTP. */
export function redactSensitiveOutput(raw: string): string {
  let out = raw;
  for (const [re, replacement] of REDACT_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export const defaultExecFileRunner: ExecFileRunner = async (command, args, options) => {
  try {
    const res = await execFileAsync(command, [...args], {
      shell: false,
      timeout: options?.timeoutMs ?? 5_000,
      maxBuffer: 1024 * 1024,
      env: options?.env ?? buildSafeInstallerEnv(process.env),
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? String(err),
      ...(e.code !== undefined ? { code: e.code } : {}),
    };
  }
};

function sanitizeOutputSnippet(raw: string, maxChars = 600): string {
  const redacted = redactSensitiveOutput(raw.trim());
  if (redacted.length <= maxChars) return redacted;
  return `…${redacted.slice(-maxChars)}`;
}

async function readStreamWithByteLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  controller: AbortController,
): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await reader.cancel().catch((cancelErr: unknown) => {
          console.warn(
            `Upstream stream cancel failed: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
          );
        });
        throw new Error(`Upstream version response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

async function fetchJsonWithLimit(
  url: string,
  fetcher: UpstreamFetchFn | undefined,
  timeoutMs: number,
  maxBytes: number,
  dnsLookup?: DnsLookupFn,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchHttpsWithSafeRedirects(url, {
      ...(fetcher ? { fetcher } : {}),
      ...(dnsLookup ? { dnsLookup } : {}),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Upstream version check returned non-OK status`);
    }
    const clHeader = res.headers?.get?.("content-length");
    const cl = clHeader ? Number(clHeader) : Number.NaN;
    if (Number.isFinite(cl) && cl > maxBytes) {
      controller.abort();
      throw new Error(`Upstream version response exceeded ${maxBytes} bytes`);
    }
    if (res.body && typeof res.body.getReader === "function") {
      const text = await readStreamWithByteLimit(res.body, maxBytes, controller);
      return JSON.parse(text) as unknown;
    }
    if (typeof res.text === "function") {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`Upstream version response exceeded ${maxBytes} bytes`);
      }
      return JSON.parse(text) as unknown;
    }
    if (typeof res.json === "function") {
      const doc = await res.json();
      const serialized = JSON.stringify(doc);
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        throw new Error(`Upstream version response exceeded ${maxBytes} bytes`);
      }
      return doc;
    }
    throw new Error("Upstream response lacks stream/text/json reader");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches the latest published version of an npm package from registry.npmjs.org
 * using strict package validation, HTTPS-only manual-redirect SSRF check, timeout, and streaming size cap.
 */
export async function fetchLatestNpmVersion(
  pkg: string,
  options: {
    readonly fetcher?: UpstreamFetchFn;
    readonly dnsLookup?: DnsLookupFn;
    readonly timeoutMs?: number;
    readonly maxBytes?: number;
  } = {},
): Promise<string | undefined> {
  const base = extractBasePackageName(pkg, "npm");
  if (!base || !SAFE_NPM_PACKAGE_NAME_RE.test(base)) return undefined;
  const url = `https://registry.npmjs.org/${encodeURIComponent(base)}/latest`;
  const doc = await fetchJsonWithLimit(
    url,
    options.fetcher,
    options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
    options.maxBytes ?? DEFAULT_UPSTREAM_MAX_BYTES,
    options.dnsLookup,
  );
  if (!doc || typeof doc !== "object") return undefined;
  const ver = (doc as Record<string, unknown>)["version"];
  return typeof ver === "string" ? parseVersionString(ver)?.normalized : undefined;
}

/**
 * Fetches the latest published version of a PyPI package from pypi.org
 * using strict package validation, HTTPS-only manual-redirect SSRF check, timeout, and streaming size cap.
 */
export async function fetchLatestPypiVersion(
  pkg: string,
  options: {
    readonly fetcher?: UpstreamFetchFn;
    readonly dnsLookup?: DnsLookupFn;
    readonly timeoutMs?: number;
    readonly maxBytes?: number;
  } = {},
): Promise<string | undefined> {
  const base = extractBasePackageName(pkg, "uvx");
  if (!base || !SAFE_PYPI_PACKAGE_NAME_RE.test(base)) return undefined;
  const url = `https://pypi.org/pypi/${encodeURIComponent(base)}/json`;
  const doc = await fetchJsonWithLimit(
    url,
    options.fetcher,
    options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
    options.maxBytes ?? DEFAULT_UPSTREAM_MAX_BYTES,
    options.dnsLookup,
  );
  if (!doc || typeof doc !== "object") return undefined;
  const info = (doc as Record<string, unknown>)["info"];
  if (!info || typeof info !== "object") return undefined;
  const ver = (info as Record<string, unknown>)["version"];
  return typeof ver === "string" ? parseVersionString(ver)?.normalized : undefined;
}

/** Probes an installed CLI's version via non-shell `execFile`. Enforces strict basename allowlist. */
export async function probeCliVersion(
  binaryPath: string,
  args: readonly string[] = ["--version"],
  runner: ExecFileRunner = defaultExecFileRunner,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  if (
    !binaryPath ||
    binaryPath.startsWith("-") ||
    binaryPath.includes("\0") ||
    binaryPath.includes("..")
  ) {
    return undefined;
  }
  const base = path.basename(binaryPath);
  if (
    !isSafeBinaryBasename(base) ||
    GENERIC_RUNNER_BINARIES.has(base.toLowerCase()) ||
    !ALLOWED_VERSION_PROBE_BINARIES.has(base)
  ) {
    return undefined;
  }
  const res = await runner(binaryPath, args, {
    timeoutMs,
    env: buildSafeInstallerEnv(process.env),
  });
  const combined = `${res.stdout}\n${res.stderr}`;
  const parsed = parseVersionString(combined);
  return parsed?.normalized;
}

export async function readUpdateCache(cachePath: string): Promise<ProviderUpdateCacheFile | null> {
  try {
    const raw = await fsPromises.readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (rec["version"] !== 1 || typeof rec["checkedAt"] !== "string") return null;
    const pkgs = rec["packages"];
    if (!pkgs || typeof pkgs !== "object" || Array.isArray(pkgs)) return null;
    return {
      version: 1,
      checkedAt: rec["checkedAt"],
      packages: pkgs as Record<string, CachedProviderVersionEntry>,
    };
  } catch {
    return null;
  }
}

export async function writeUpdateCache(
  cachePath: string,
  cache: ProviderUpdateCacheFile,
): Promise<void> {
  try {
    await fsPromises.mkdir(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
    await fsPromises.writeFile(tmp, JSON.stringify(cache, null, 2), "utf8");
    await fsPromises.rename(tmp, cachePath);
  } catch (err) {
    console.warn(
      `Provider update cache write failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface CheckProviderUpdatesOptions {
  readonly entries: readonly ProviderCatalogEntry[];
  readonly cachePath?: string;
  readonly ttlMs?: number;
  readonly fetcher?: UpstreamFetchFn;
  readonly runner?: ExecFileRunner;
  readonly force?: boolean;
  readonly timeoutMs?: number;
}

export interface ProviderUpdatesReport {
  readonly checkedAt: string;
  readonly updateCount: number;
  readonly updates: readonly ProviderUpdateInfo[];
  readonly providers: readonly ProviderUpdateInfo[];
  readonly fromCache: boolean;
}

/**
 * Checks installed provider CLI versions against upstream npm/PyPI/ACP registry
 * metadata with disk caching and bounded concurrency.
 */
export async function checkProviderUpdates(
  options: CheckProviderUpdatesOptions,
): Promise<ProviderUpdatesReport> {
  const ttlMs = options.ttlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS;
  const nowMs = Date.now();
  const cached = options.cachePath ? await readUpdateCache(options.cachePath) : null;
  const cacheFresh =
    !options.force &&
    cached !== null &&
    Number.isFinite(Date.parse(cached.checkedAt)) &&
    nowMs - Date.parse(cached.checkedAt) < ttlMs;

  const pkgCache: Record<string, CachedProviderVersionEntry> = cached ? { ...cached.packages } : {};
  let anyFetched = false;
  const installedEntries = options.entries.filter((e) => e.installed);

  const checkOneUpstream = async (
    entry: ProviderCatalogEntry,
  ): Promise<CachedProviderVersionEntry | undefined> => {
    const pkg = entry.install.package;
    const cacheKey = pkg ? `${entry.install.kind}:${pkg}` : undefined;
    if (cacheFresh && cacheKey && pkgCache[cacheKey]) {
      return pkgCache[cacheKey];
    }
    if (!options.force && cacheKey && pkgCache[cacheKey]) {
      const age = nowMs - Date.parse(pkgCache[cacheKey]!.checkedAt);
      if (Number.isFinite(age) && age < ttlMs) return pkgCache[cacheKey];
    }
    if (entry.install.kind === "npm" && pkg) {
      try {
        const latest = await fetchLatestNpmVersion(pkg, {
          ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        });
        if (latest) {
          const item: CachedProviderVersionEntry = {
            latestVersion: latest,
            source: "npm",
            checkedAt: new Date().toISOString(),
          };
          if (cacheKey) pkgCache[cacheKey] = item;
          anyFetched = true;
          return item;
        }
      } catch (err) {
        console.warn(
          `npm version check failed for '${pkg}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (entry.install.kind === "uvx" && pkg) {
      try {
        const latest = await fetchLatestPypiVersion(pkg, {
          ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        });
        if (latest) {
          const item: CachedProviderVersionEntry = {
            latestVersion: latest,
            source: "pypi",
            checkedAt: new Date().toISOString(),
          };
          if (cacheKey) pkgCache[cacheKey] = item;
          anyFetched = true;
          return item;
        }
      } catch (err) {
        console.warn(
          `PyPI version check failed for '${pkg}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (entry.latestVersion) {
      return {
        latestVersion: entry.latestVersion,
        source: "acp-registry",
        checkedAt: new Date().toISOString(),
      };
    }
    return undefined;
  };

  // Bounded concurrency (max 4 simultaneous checks).
  const results: ProviderUpdateInfo[] = [];
  const queue = [...installedEntries];
  const workerCount = Math.min(4, queue.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const entry = queue.shift();
        if (!entry) break;
        const localVer =
          entry.installedVersion ??
          (entry.binaryPath
            ? await probeCliVersion(entry.binaryPath, ["--version"], options.runner)
            : undefined);
        const upstream = await checkOneUpstream(entry);
        const latestVer = upstream?.latestVersion ?? entry.latestVersion;
        if (!localVer && !latestVer) continue;
        const updateAvailable = Boolean(
          localVer && latestVer && isNewerVersion(localVer, latestVer),
        );
        const argvCmd = buildSafePackageCommand(entry.install, "update");
        results.push({
          providerId: entry.id,
          displayName: entry.displayName,
          kind: entry.kind,
          installedVersion: localVer ?? "unknown",
          latestVersion: latestVer ?? localVer ?? "unknown",
          updateAvailable,
          installMethod: entry.install.kind,
          automatable: entry.install.automatable && Boolean(argvCmd),
          updateCommand: argvCmd?.displayCommand ?? entry.install.displayCommand,
          agentPrompt: entry.agentPrompt,
          source: upstream?.source ?? "none",
          checkedAt: upstream?.checkedAt ?? new Date().toISOString(),
        });
      }
    }),
  );

  results.sort((a, b) => {
    if (a.updateAvailable !== b.updateAvailable) return a.updateAvailable ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  const checkedAt = anyFetched || !cached ? new Date().toISOString() : cached.checkedAt;
  if (options.cachePath && (anyFetched || !cached)) {
    await writeUpdateCache(options.cachePath, {
      version: 1,
      checkedAt,
      packages: pkgCache,
    });
  }

  const updates = results.filter((r) => r.updateAvailable);
  return {
    checkedAt,
    updateCount: updates.length,
    updates,
    providers: results,
    fromCache: cacheFresh && !anyFetched,
  };
}

export interface InstallOrUpdateResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly action: "install" | "update";
  readonly inProgress?: boolean;
  readonly manualRequired?: boolean;
  readonly dryRun?: boolean;
  readonly command?: string;
  readonly previousVersion?: string;
  readonly currentVersion?: string;
  readonly agentPrompt: string;
  readonly installUrl?: string;
  readonly output?: string;
  readonly message: string;
}

/**
 * Safely installs or updates a catalog provider via strict allowlisted `execFile`
 * (`shell: false`). Never executes shell scripts or untrusted registry commands.
 */
export async function executeProviderPackageAction(
  entry: ProviderCatalogEntry,
  action: "install" | "update",
  options: {
    readonly runner?: ExecFileRunner;
    readonly dryRun?: boolean;
    readonly timeoutMs?: number;
    readonly previousVersion?: string;
    readonly probeAfter?: (binary: string) => Promise<string | undefined>;
  } = {},
): Promise<InstallOrUpdateResult> {
  const argvCmd = buildSafePackageCommand(entry.install, action);
  if (!argvCmd) {
    return {
      ok: false,
      providerId: entry.id,
      action,
      manualRequired: true,
      command: entry.install.displayCommand,
      agentPrompt: entry.agentPrompt,
      ...(entry.install.url ? { installUrl: entry.install.url } : {}),
      message: `${entry.displayName} cannot be safely ${action}ed automatically. Use the command or give the prompt to your agent.`,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      providerId: entry.id,
      action,
      dryRun: true,
      command: argvCmd.displayCommand,
      ...(options.previousVersion ? { previousVersion: options.previousVersion } : {}),
      agentPrompt: entry.agentPrompt,
      message: `Would run: ${argvCmd.displayCommand}`,
    };
  }

  const runner = options.runner ?? defaultExecFileRunner;
  const runRes = await runner(argvCmd.command, argvCmd.args, {
    timeoutMs: options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    env: buildSafeInstallerEnv(process.env),
  });

  if (!runRes.ok) {
    const detail = sanitizeOutputSnippet(runRes.stderr || runRes.stdout || "command failed");
    return {
      ok: false,
      providerId: entry.id,
      action,
      command: argvCmd.displayCommand,
      ...(options.previousVersion ? { previousVersion: options.previousVersion } : {}),
      agentPrompt: entry.agentPrompt,
      ...(entry.install.url ? { installUrl: entry.install.url } : {}),
      output: detail,
      message: `${entry.displayName} ${action} failed: ${detail}`,
    };
  }

  let currentVersion: string | undefined;
  if (entry.binary && options.probeAfter) {
    currentVersion = await options.probeAfter(entry.binary);
  }
  const output = sanitizeOutputSnippet(runRes.stdout || runRes.stderr);
  const versionSummary =
    options.previousVersion && currentVersion && options.previousVersion !== currentVersion
      ? ` (v${options.previousVersion} → v${currentVersion})`
      : currentVersion
        ? ` (v${currentVersion})`
        : "";
  return {
    ok: true,
    providerId: entry.id,
    action,
    command: argvCmd.displayCommand,
    ...(options.previousVersion ? { previousVersion: options.previousVersion } : {}),
    ...(currentVersion ? { currentVersion } : {}),
    agentPrompt: entry.agentPrompt,
    ...(output ? { output } : {}),
    message: `${entry.displayName} ${action === "install" ? "installed" : "updated"}${versionSummary}.`,
  };
}
