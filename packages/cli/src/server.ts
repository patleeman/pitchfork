import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  BlobHash,
  ClientPresenceResponse,
  CompactToolCall,
  DesignComment,
  DesignFilter,
  HealthStatus,
  HostExecInput,
  HostExecResult,
  HostLiveEntry,
  HostSshEntry,
  InteractionResponse,
  LedgerEntry,
  LedgerEntryKind,
  ModelInfo,
  OwnerId,
  PageComment,
  ProactiveAttentionActionResponse,
  ProactiveAttentionResponse,
  ProviderUserSettings,
  ThreadId,
  ThreadStatus,
  TriageProvider,
} from "@pitchfork/core";
import {
  DEFAULT_AGENT_REPLIES,
  DEFAULT_ATTENTION,
  DEFAULT_MAIN_CONCURRENCY,
  DEFAULT_TRIAGE,
  generateUlid,
  isApprovalId,
  isAttentionId,
  isBlobHash,
  isDesignId,
  isProposalId,
  isRpcError,
  isThreadId,
} from "@pitchfork/core";
import {
  createSshProviderSpec,
  NativeExternalSessionResolver,
  RemoteProviderAdapter,
  StdioProviderAdapter,
} from "@pitchfork/providers";
import type { JsonRpcRequest, PitchforkExtension } from "@pitchfork/runtime";
import {
  ExtensionHost,
  extractCompactToolCallsFromEvents,
  extractTraceTools,
  loadExternalExtensions,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parseTraceRef,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { parseActivity, readInboxCompat } from "./attention-compat.js";
import type { PitchforkDaemonConfig } from "./config.js";
import { isLoopbackHost } from "./config.js";
import {
  daemonSocketPath,
  discoverRunningDaemon,
  ensureDaemonInstance,
  removeDaemonDiscovery,
  writeDaemonDiscovery,
} from "./daemon-control.js";
import { type DesignCommentSendRollback, DesignConflictError } from "./designs-store.js";
import { registerBuiltinExtensions } from "./extensions/builtins.js";
import {
  closeDesigns,
  designsStoreFor,
  designThumbnailsFor,
  dispatchDesign,
} from "./extensions/designs.js";
import type { LiveRemoteHostEntry } from "./extensions/hosts.js";
import { ledgerSummariesFor } from "./extensions/ledger-summaries.js";
import { monologueControllerFor } from "./extensions/monologue.js";
import { pactControllerFor } from "./extensions/pact.js";
import { closePages, pagesClient, pagesStoreFor } from "./extensions/pages.js";
import { buildDefaultProviderAdapters, ProviderCatalogService } from "./extensions/providers.js";
import { tasksStoreFor } from "./extensions/tasks.js";
import { topicsStoreFor } from "./extensions/topics.js";
import {
  isTriageProvider,
  testTriageConnection,
  triageControllerFor,
} from "./extensions/triage.js";
import { wikiCullStoreFor } from "./extensions/wiki-cull.js";
import { workbenchHubFor } from "./extensions/workbench.js";
import { resolveExtensionsRootStrict } from "./extensions-cli.js";
import { readHostFile, writeHostFile } from "./files-api.js";
import { parseForkRequest } from "./fork.js";
import { clampExecTimeout, type ExecResultFrame } from "./host-exec.js";
import { type HostSyncInput, type HostSyncResult, syncDirToHost } from "./host-sync.js";
import { dispatchPage } from "./pages-api.js";
import { atomicWrite } from "./pages-files.js";
import { type PageCommentSendRollback, PageConflictError } from "./pages-store.js";
import { discoverPairingEndpoints } from "./pair.js";
import { parseLanding, parseRevision, parseSteering } from "./review.js";
import {
  BodyTooLargeError,
  type DaemonRestartCancelResult,
  type DaemonRestartRequest,
  type DaemonRestartScheduleResult,
  decodeStrictBase64,
  HttpApiError,
  parseOptionalTurnIds,
  type RouteContext,
  readJsonBody,
  readRawBody,
  sendJson,
} from "./routes/context.js";
import {
  createDaemonRestartController,
  handleDaemonRestartRoutes,
} from "./routes/daemon-restart.js";
import { createDesktopBundleService, handleDesktopBundleRoutes } from "./routes/desktop-bundle.js";
import {
  handleExtensionManagementRoutes,
  isExtensionPanelPath,
  PANEL_SECURITY_HEADERS,
} from "./routes/extensions.js";
import { handleHostsRoutes } from "./routes/hosts.js";
import { handleProviderRoutes } from "./routes/providers.js";
import { handleStatusDismissRoutes } from "./routes/status-dismiss.js";
import { createThemeHandler } from "./routes/theme.js";
import { handleTopicsHubRoutes } from "./routes/topics-hub.js";
import { createTranscriptionHandler } from "./routes/transcription.js";
import { SettingsStore, SettingsValidationError } from "./settings.js";
import { type DetectHarnessesOptions, SUPPORTED_HARNESSES } from "./setup.js";
import { attachStatusBoardProgressListener, buildStatusBoard } from "./status-board.js";
import {
  detectAudioMimeType,
  detectVisualMimeType,
  parseByteRange,
  storeLocalAudioBlob,
  storeLocalVisualBlob,
} from "./visual-store.js";
import { createWebSocketFrameTransport } from "./ws-transport.js";

export type { DaemonRestartCancelResult, DaemonRestartRequest, DaemonRestartScheduleResult };

const TAILSCALE_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/;

interface OriginPolicy {
  readonly allowedOrigins?: readonly string[];
  readonly knownTailnetHosts?: ReadonlySet<string>;
  readonly requestHost?: string;
}

function extractRequestHostname(req: IncomingMessage): string {
  const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (!rawHost) return "";
  try {
    return new URL(`http://${rawHost}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function collectKnownTailnetHosts(config: PitchforkDaemonConfig): Set<string> {
  const hosts = new Set<string>();
  const addHost = (candidate: string | undefined) => {
    const clean = candidate?.trim().replace(/\.$/, "").toLowerCase();
    if (clean && TAILSCALE_HOST_RE.test(clean)) hosts.add(clean);
  };
  addHost(config.host);
  if (config.mcpPublicUrl) {
    try {
      addHost(new URL(config.mcpPublicUrl).hostname);
    } catch {
      // ignore invalid URL
    }
  }
  addHost(process.env["PITCHFORK_TAILSCALE_HOST"]);
  return hosts;
}

function isAllowedCorsOrigin(origin: string, policy: OriginPolicy): boolean {
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "null") return false;
  if (
    trimmed === "tauri://localhost" ||
    trimmed === "http://tauri.localhost" ||
    trimmed === "https://tauri.localhost"
  ) {
    return true;
  }
  const configured = policy.allowedOrigins;
  if (configured && configured.length > 0) {
    if (configured.some((allowed) => allowed.trim() === trimmed)) {
      return true;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.origin !== trimmed) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
      return true;
    }
    if (configured && configured.length > 0) {
      return false;
    }
    if (TAILSCALE_HOST_RE.test(host)) {
      const known = policy.knownTailnetHosts;
      if (known && known.size > 0) {
        return known.has(host);
      }
      return Boolean(policy.requestHost && policy.requestHost === host);
    }
    return false;
  } catch {
    return false;
  }
}

function checkBrowserOrigin(
  req: IncomingMessage,
  policy: OriginPolicy,
  requireAllowedOnRead: boolean,
): { ok: true } | { ok: false; reason: string } {
  const rawOrigin = req.headers["origin"];
  const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
  const secFetchSite =
    typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";
  const method = (req.method ?? "GET").toUpperCase();
  const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

  if (origin) {
    if (isAllowedCorsOrigin(origin, policy)) {
      return { ok: true };
    }
    if (isMutating || requireAllowedOnRead) {
      return { ok: false, reason: "Origin not allowed" };
    }
    return { ok: true };
  }

  if (secFetchSite === "cross-site" && (isMutating || requireAllowedOnRead)) {
    return { ok: false, reason: "Cross-site browser request blocked" };
  }

  return { ok: true };
}

function isCorsPath(pathname: string): boolean {
  return pathname === "/health" || pathname.startsWith("/api/") || pathname.startsWith("/ext/");
}

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  policy: OriginPolicy,
): void {
  if (!isCorsPath(pathname)) return;
  const origin = req.headers["origin"];
  if (typeof origin !== "string" || origin.length === 0) return;
  res.setHeader("Vary", "Origin");
  if (!isAllowedCorsOrigin(origin, policy)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Range");
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function parseInteractionResponse(body: Record<string, unknown>): InteractionResponse {
  const kind = body["kind"];
  if (kind === "approval") {
    const decision = body["decision"];
    if (decision !== "allow" && decision !== "allow_session" && decision !== "deny") {
      throw new HttpApiError(400, "Invalid approval decision");
    }
    const reason = body["reason"];
    if (reason !== undefined && typeof reason !== "string") {
      throw new HttpApiError(400, "Invalid approval reason");
    }
    return {
      kind: "approval",
      decision,
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  if (kind === "user_question") {
    const answers = body["answers"];
    if (!Array.isArray(answers) || !answers.every((a) => typeof a === "string")) {
      throw new HttpApiError(400, "user_question response requires string[] answers");
    }
    const freeText = body["freeText"];
    if (freeText !== undefined && typeof freeText !== "string") {
      throw new HttpApiError(400, "Invalid user_question freeText");
    }
    return {
      kind: "user_question",
      answers: answers as string[],
      ...(freeText !== undefined ? { freeText } : {}),
    };
  }
  throw new HttpApiError(400, "Interaction response requires kind ('approval' or 'user_question')");
}

interface ReviewReceipt {
  readonly ok: true;
  readonly reviewBatchId: string;
  readonly targetThreadId: "main" | ThreadId;
  readonly sentCount: number;
  readonly sentCommentIds: readonly string[];
  readonly fallbackToMain: boolean;
}

class ReviewBatchLedger {
  private readonly file: string;
  private readonly receipts = new Map<string, ReviewReceipt>();
  private readonly inFlight = new Set<string>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "ext", "reviews", "batches.json");
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === "object" && typeof item.reviewBatchId === "string") {
              this.receipts.set(item.reviewBatchId, item as ReviewReceipt);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt receipt cache; fresh receipts will overwrite cleanly.
    }
  }

  get(batchId: string): ReviewReceipt | undefined {
    return this.receipts.get(batchId);
  }

  tryStart(batchId: string): boolean {
    if (this.inFlight.has(batchId)) return false;
    this.inFlight.add(batchId);
    return true;
  }

  finish(batchId: string): void {
    this.inFlight.delete(batchId);
  }

  record(receipt: ReviewReceipt): void {
    this.receipts.set(receipt.reviewBatchId, receipt);
    // Keep bounded history (most recent 500 batches).
    if (this.receipts.size > 500) {
      const oldest = this.receipts.keys().next().value;
      if (oldest) this.receipts.delete(oldest);
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      atomicWrite(this.file, JSON.stringify([...this.receipts.values()], null, 2) + "\n");
    } catch {
      // Best-effort persistence for idempotent retries across restarts.
    }
  }

  forget(batchId: string): void {
    this.inFlight.delete(batchId);
    if (this.receipts.delete(batchId)) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        atomicWrite(this.file, JSON.stringify([...this.receipts.values()], null, 2) + "\n");
      } catch {
        // ignore
      }
    }
  }
}

function formatDesignCommentForReview(c: DesignComment): string {
  const bits: string[] = [`[${c.id}] Pin #${c.pin} on screen ${c.screenId} (${c.author})`];
  const elemParts: string[] = [];
  if (c.elementRole) elemParts.push(c.elementRole);
  if (c.elementName) elemParts.push(`"${c.elementName}"`);
  if (c.selector) elemParts.push(`(${c.selector})`);
  if (elemParts.length > 0) bits.push(`Element: ${elemParts.join(" ")}`);
  if (c.region) {
    const r = c.region;
    bits.push(
      `Region: (${(r.x1 * 100).toFixed(1)}%, ${(r.y1 * 100).toFixed(1)}%) to (${(r.x2 * 100).toFixed(1)}%, ${(r.y2 * 100).toFixed(1)}%)`,
    );
  } else if (c.anchor) {
    bits.push(`Point: (${(c.anchor.x * 100).toFixed(1)}%, ${(c.anchor.y * 100).toFixed(1)}%)`);
  }
  if (c.cropBlob) bits.push(`Crop: ${c.cropBlob}`);
  bits.push(c.body);
  return bits.join("\n");
}

function formatPageCommentForReview(c: PageComment): string {
  const headerBits = [`[${c.id}] ${c.author}`];
  if (c.sectionHeading) headerBits.push(`Section: ${c.sectionHeading}`);
  if (c.line) headerBits.push(`Line ${c.line}`);
  const lines = [headerBits.join(" · ")];
  if (c.quote) lines.push(c.quote.replace(/^/gm, "> "));
  lines.push(c.body);
  return lines.join("\n");
}

function constantTimeTokenMatch(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

function extractBearer(req: IncomingMessage, url: URL, allowQueryToken = false): string | null {
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim();
  }
  if (allowQueryToken) {
    const qToken = url.searchParams.get("token");
    return qToken && qToken.trim().length > 0 ? qToken.trim() : null;
  }
  return null;
}

const PROVIDER_LOGIN_HINTS: Readonly<Record<string, string>> = {
  codex: "Sign in with the Codex CLI",
  "claude-code": "Sign in with the Claude Code CLI",
  opencode: "Authenticate OpenCode providers",
  pi: "Configure API keys or models in Pi (~/.pi/agent/auth.json)",
  antigravity: "Sign in with the Antigravity CLI",
};

const PROVIDER_LOGIN_META: Readonly<
  Record<string, { readonly loginHint: string; readonly loginCommand: string }>
> = Object.fromEntries(
  SUPPORTED_HARNESSES.map((h) => [
    h.id,
    {
      loginHint: PROVIDER_LOGIN_HINTS[h.id] ?? `Sign in with ${h.displayName}`,
      loginCommand: h.loginCommand,
    },
  ]),
);

function loginMetaForProvider(
  id: string,
): { readonly loginHint: string; readonly loginCommand: string } | undefined {
  const direct = PROVIDER_LOGIN_META[id];
  if (direct) return direct;
  const colon = id.indexOf(":");
  if (colon > 0) {
    return PROVIDER_LOGIN_META[id.slice(colon + 1)];
  }
  return undefined;
}

function normalizeProviderHealth(raw: {
  readonly status: string;
  readonly version?: string;
  readonly message?: string;
}): HealthStatus {
  const status: HealthStatus["status"] =
    raw.status === "ready" || raw.status === "ok"
      ? "ready"
      : raw.status === "auth_required" || raw.status === "needs_login"
        ? "needs_login"
        : raw.status === "missing_executable"
          ? "missing_executable"
          : "unavailable";
  return {
    status,
    ...(raw.version !== undefined ? { version: raw.version } : {}),
    ...(raw.message !== undefined ? { message: raw.message } : {}),
  };
}

function sniffBlobContentType(data: Buffer): string {
  const visualMime = detectVisualMimeType(data);
  if (visualMime) return visualMime;
  const audioMime = detectAudioMimeType(data);
  if (audioMime) return audioMime;
  if (data.length >= 6) {
    const hdr = data.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") {
      return "image/gif";
    }
  }
  if (data.length >= 4) {
    let prefix = data
      .subarray(0, Math.min(data.length, 512))
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimStart();
    let changed = true;
    while (changed) {
      changed = false;
      if (prefix.startsWith("<?xml")) {
        const end = prefix.indexOf("?>");
        if (end >= 0) {
          prefix = prefix.slice(end + 2).trimStart();
          changed = true;
        }
      } else if (prefix.startsWith("<!--")) {
        const end = prefix.indexOf("-->");
        if (end >= 0) {
          prefix = prefix.slice(end + 3).trimStart();
          changed = true;
        }
      } else if (/^<!doctype\b/i.test(prefix)) {
        const end = prefix.indexOf(">");
        if (end >= 0) {
          prefix = prefix.slice(end + 1).trimStart();
          changed = true;
        }
      }
    }
    if (/^<svg(?:\s|>|\/)/i.test(prefix)) {
      return "image/svg+xml";
    }
  }
  return "application/octet-stream";
}

export interface PitchforkDaemon {
  readonly server: http.Server;
  readonly unixServer?: http.Server;
  readonly socketPath?: string;
  readonly runtime: PitchforkRuntime;
  readonly mcp: PitchforkMcpServer;
  readonly extensions: ExtensionHost;
  readonly port: number;
  readonly baseUrl: string;
  readonly instanceId: string;
  requestRestart(req?: DaemonRestartRequest): DaemonRestartScheduleResult;
  cancelRestart(): DaemonRestartCancelResult;
  close(): Promise<void>;
}

export interface StartPitchforkDaemonOptions {
  readonly config: PitchforkDaemonConfig;
  readonly providers?: ProviderRegistry;
  /**
   * When true, checks for an existing healthy daemon on `config.dataDir`, writes
   * `<dataDir>/daemon.json` for client discovery, and cleans it up on shutdown.
   */
  readonly registerDiscovery?: boolean;
  /**
   * Fall back to an ephemeral loopback port (`0`) if binding `config.port` hits `EADDRINUSE`.
   * Defaults to false so explicit `--port` / `PITCHFORK_PORT` / `settings.json` binds fail loudly.
   */
  readonly fallbackPortOnEaddrinuse?: boolean;
  /** Bind a Unix domain socket at `<dataDir>/fkd.sock` (default true on POSIX when registerDiscovery is true, or when explicitly set). */
  readonly enableUnixSocket?: boolean;
  /** Additional in-process extensions to register alongside built-ins and `<dataDir>/extensions/`. */
  readonly extensions?: readonly PitchforkExtension[];
  /** Load built-in extensions such as `automations` (default true). */
  readonly loadBuiltinExtensions?: boolean;
  /** Auto-load user extensions from `<dataDir>/extensions/` (default true). */
  readonly loadUserExtensions?: boolean;
  /** Optional hook invoked when a graceful restart finishes waiting for idle + delay. */
  readonly onRestart?: (info: {
    readonly whenIdle: boolean;
    readonly waitForWorkers: boolean;
    readonly delayMs: number;
  }) => Promise<void> | void;
  /** Polling interval for `whenIdle` restarts (default 250ms). */
  readonly restartPollIntervalMs?: number;
  /** Maximum time to wait for `whenIdle` restart before giving up (default 5 min). */
  readonly restartMaxWaitMs?: number;
  /** Backpressure threshold in bytes before evicting a slow UI WebSocket client (default 8 MiB). */
  readonly maxWsBufferedBytes?: number;
  /** Grace period in ms after sending WS close(4008, "resync") before terminating (default 250ms). */
  readonly wsEvictGraceMs?: number;
}

export interface DefaultProviderRegistryOptions {
  readonly providerSettings?: Readonly<Record<string, ProviderUserSettings>>;
  readonly detectOptions?: DetectHarnessesOptions;
}

export function createDefaultProviderRegistry(
  config: PitchforkDaemonConfig,
  options: DefaultProviderRegistryOptions = {},
): ProviderRegistry {
  const registry = new ProviderRegistry();
  for (const adapter of buildDefaultProviderAdapters(options)) {
    registry.register(adapter);
  }

  registry.registerExternalResolver(new NativeExternalSessionResolver());

  for (const [hostName, hostCfg] of Object.entries(config.sshHosts)) {
    for (const remoteProvider of hostCfg.providers) {
      const id = `${hostName}:${remoteProvider}`;
      registry.register(
        new StdioProviderAdapter(
          createSshProviderSpec({
            id,
            sshTarget: hostCfg.sshTarget,
            remoteProvider,
            ...(hostCfg.runnerBin !== undefined ? { remoteRunnerBin: hostCfg.runnerBin } : {}),
          }),
        ),
      );
    }
  }
  return registry;
}

/**
 * Fail-closed bind guard: a non-loopback host (0.0.0.0, ::, LAN/tailnet IPs) may only
 * bind when an API token is configured, or when the explicit unsafe escape hatch is on.
 * Loopback binds stay zero-friction without a token.
 */
export function assertDaemonBindAllowed(config: PitchforkDaemonConfig): void {
  if (isLoopbackHost(config.host)) return;
  if (config.apiToken?.trim()) return;
  if (config.allowUnauthenticatedNetwork === true) return;
  throw new Error(
    `Refusing to bind fkd on non-loopback host '${config.host}' without an API token. Set PITCHFORK_API_TOKEN or PITCHFORK_API_TOKEN_FILE (a non-empty token file), bind 127.0.0.1/::1/localhost, or pass --unsafe-allow-unauthenticated-network (PITCHFORK_UNSAFE_ALLOW_UNAUTHENTICATED_NETWORK=1) only for local testing.`,
  );
}

/**
 * Boots `fkd`: headless HTTP REST API, `/mcp` JSON-RPC server, `/api/ws` live stream,
 * and `/hosts/ws` outbound remote provider bridge.
 */
export async function startPitchforkDaemon(
  options: StartPitchforkDaemonOptions,
): Promise<PitchforkDaemon> {
  const { config } = options;
  assertDaemonBindAllowed(config);
  const startedAt = new Date().toISOString();

  if (options.registerDiscovery) {
    const existing = await discoverRunningDaemon(config.dataDir);
    if (existing) {
      throw new Error(
        `fkd is already running for ${config.dataDir} (pid ${existing.record.pid}, url ${existing.record.url})`,
      );
    }
  }

  const store = openDataStore(config.dataDir);
  const instance = ensureDaemonInstance(config.dataDir);
  const wiki = new GitWikiStore(path.join(config.dataDir, "wiki"));
  const settings = new SettingsStore(config.dataDir);
  const savedSettings = settings.read();
  const registerLocalViaExtension = !options.providers && options.loadBuiltinExtensions !== false;
  const providers =
    options.providers ??
    (() => {
      if (!registerLocalViaExtension) {
        return createDefaultProviderRegistry(config, {
          ...(savedSettings.providers !== undefined
            ? { providerSettings: savedSettings.providers }
            : {}),
        });
      }
      const registry = new ProviderRegistry();
      registry.registerExternalResolver(new NativeExternalSessionResolver());
      for (const [hostName, hostCfg] of Object.entries(config.sshHosts)) {
        for (const remoteProvider of hostCfg.providers) {
          const id = `${hostName}:${remoteProvider}`;
          registry.register(
            new StdioProviderAdapter(
              createSshProviderSpec({
                id,
                sshTarget: hostCfg.sshTarget,
                remoteProvider,
                ...(hostCfg.runnerBin !== undefined ? { remoteRunnerBin: hostCfg.runnerBin } : {}),
              }),
            ),
          );
        }
      }
      return registry;
    })();
  const rawDefaultProvider = savedSettings.defaultProvider ?? config.defaultProvider;
  const effectiveDefaultProvider =
    savedSettings.providers?.[rawDefaultProvider]?.enabled === false
      ? (providers
          .list()
          .find((p) => savedSettings.providers?.[p.id()]?.enabled !== false)
          ?.id() ?? rawDefaultProvider)
      : rawDefaultProvider;
  const effectiveDefaultModel = savedSettings.defaultModel ?? config.defaultModel;

  const tentativeMcpUrl =
    config.mcpPublicUrl ??
    `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}/mcp`;

  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({
      defaultProvider: effectiveDefaultProvider,
      ...(savedSettings.providers !== undefined ? { providers: savedSettings.providers } : {}),
      // Hold presentation until all providers have reconciled and MCP is listening.
      attention: { ...DEFAULT_ATTENTION, ...savedSettings.attention },
      agentReplies: { ...DEFAULT_AGENT_REPLIES, ...savedSettings.agentReplies },
      mainConcurrency: savedSettings.mainConcurrency ?? DEFAULT_MAIN_CONCURRENCY,
      mcpUrl: tentativeMcpUrl,
      maxDepth: savedSettings.runtime?.maxDepth ?? config.maxDepth,
      maxActiveThreads: savedSettings.runtime?.maxActiveThreads ?? config.maxActiveThreads,
      maxDescendantsPerTree:
        savedSettings.runtime?.maxDescendantsPerTree ?? config.maxDescendantsPerTree,
      ...(savedSettings.runtime?.maxPeerMessagesPerSubtree !== undefined
        ? { maxPeerMessagesPerSubtree: savedSettings.runtime.maxPeerMessagesPerSubtree }
        : {}),
      ...(savedSettings.runtime?.defaultPermissionMode !== undefined
        ? { defaultPermissionMode: savedSettings.runtime.defaultPermissionMode }
        : {}),
      ...(savedSettings.runtime?.autoWakeSupervisors !== undefined
        ? { autoWakeSupervisors: savedSettings.runtime.autoWakeSupervisors }
        : {}),
      ...(savedSettings.runtime?.wakeupDebounceMs !== undefined
        ? { wakeupDebounceMs: savedSettings.runtime.wakeupDebounceMs }
        : {}),
      ...(savedSettings.runtime?.hydrationEntryLimit !== undefined
        ? { hydrationEntryLimit: savedSettings.runtime.hydrationEntryLimit }
        : {}),
      ...(savedSettings.runtime?.hydrationCharBudget !== undefined
        ? { hydrationCharBudget: savedSettings.runtime.hydrationCharBudget }
        : {}),
      ...(effectiveDefaultModel !== undefined ? { defaultModel: effectiveDefaultModel } : {}),
      ...(savedSettings.runtime?.defaultCwd !== undefined
        ? { defaultCwd: savedSettings.runtime.defaultCwd }
        : config.defaultCwd !== undefined
          ? { defaultCwd: config.defaultCwd }
          : {}),
    }),
  });
  runtime.recoverOnStartup();

  const mcp = new PitchforkMcpServer(runtime);
  const wantUnixSocket = options.enableUnixSocket ?? options.registerDiscovery === true;
  const socketPath = wantUnixSocket ? daemonSocketPath(config.dataDir) : undefined;
  let unixServer: http.Server | undefined;

  const uiClients = new Set<WebSocket>();
  const workbenchHub = workbenchHubFor(runtime);
  const MAX_WS_BUFFERED_BYTES = options.maxWsBufferedBytes ?? 8 * 1024 * 1024;
  const WS_EVICT_CLOSE_CODE = 4008;
  const WS_EVICT_GRACE_MS = Math.max(10, Math.floor(options.wsEvictGraceMs ?? 250));
  const wsAlive = new WeakMap<WebSocket, boolean>();
  const evictUiClient = (ws: WebSocket, reason?: string) => {
    uiClients.delete(ws);
    workbenchHub.unregisterSocket(ws);
    if (reason === "resync") {
      try {
        if (ws.readyState === ws.OPEN) {
          ws.close(WS_EVICT_CLOSE_CODE, "resync");
          const graceTimer = setTimeout(() => {
            try {
              if (ws.readyState !== ws.CLOSED) {
                ws.terminate();
              }
            } catch {
              // ignore
            }
          }, WS_EVICT_GRACE_MS);
          graceTimer.unref?.();
          ws.once("close", () => clearTimeout(graceTimer));
          return;
        }
      } catch {
        // fall through to terminate
      }
    }
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  };

  // Bounded in-memory cache for hydrating compact `toolCalls` from historical `traceRef` slices.
  const MAX_TRACE_TOOL_CACHE_ENTRIES = 2_000;
  const traceToolCallsCache = new Map<string, readonly CompactToolCall[]>();
  const hydrateEntryToolCalls = (entry: LedgerEntry): LedgerEntry => {
    if (entry.kind !== "message" || entry.toolCalls !== undefined || !entry.traceRef) {
      return entry;
    }
    let cached = traceToolCallsCache.get(entry.traceRef);
    if (cached === undefined) {
      const parsed = parseTraceRef(entry.traceRef);
      if (parsed) {
        try {
          const count = Math.min(2_000, parsed.endSeq - parsed.startSeq + 1);
          const events = store.threadLogs.readEvents(parsed.logPath, {
            fromSeq: parsed.startSeq,
            limit: count,
          });
          cached = extractCompactToolCallsFromEvents(
            events as unknown as readonly Record<string, unknown>[],
          );
        } catch {
          cached = [];
        }
      } else {
        cached = [];
      }
      if (traceToolCallsCache.size >= MAX_TRACE_TOOL_CACHE_ENTRIES) {
        const oldestKey = traceToolCallsCache.keys().next().value;
        if (oldestKey !== undefined) traceToolCallsCache.delete(oldestKey);
      }
      traceToolCallsCache.set(entry.traceRef, cached);
    }
    return cached.length > 0 ? { ...entry, toolCalls: cached } : entry;
  };
  const broadcastUiEvent = (event: unknown) => {
    if (uiClients.size === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of Array.from(uiClients)) {
      if (ws.readyState !== ws.OPEN) {
        if (ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) {
          uiClients.delete(ws);
        }
        continue;
      }
      if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        evictUiClient(ws, "resync");
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        evictUiClient(ws);
      }
    }
  };
  const wsHeartbeatTimer = setInterval(() => {
    for (const ws of Array.from(uiClients)) {
      if (ws.readyState !== ws.OPEN) {
        uiClients.delete(ws);
        continue;
      }
      if (wsAlive.get(ws) === false) {
        evictUiClient(ws);
        continue;
      }
      wsAlive.set(ws, false);
      try {
        ws.ping();
      } catch {
        evictUiClient(ws);
      }
    }
  }, 30_000);
  wsHeartbeatTimer.unref?.();
  interface PendingHostExec {
    readonly hostName: string;
    readonly resolve: (result: HostExecResult) => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  interface LiveRemoteHostRecord {
    entry: LiveRemoteHostEntry;
    readonly transport: ReturnType<typeof createWebSocketFrameTransport>;
    readonly ws: WebSocket;
    readonly pendingExecs: Map<string, PendingHostExec>;
  }
  const liveRemoteHosts = new Map<string, LiveRemoteHostRecord>();
  const remoteHostListeners = new Set<() => void>();
  const notifyRemoteHostsChanged = () => {
    for (const fn of Array.from(remoteHostListeners)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
  const rejectPendingExecs = (record: LiveRemoteHostRecord, reason: string) => {
    for (const [id, pending] of record.pendingExecs.entries()) {
      record.pendingExecs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new HttpApiError(502, reason));
    }
  };
  const findShellHost = (hostName: string): LiveRemoteHostRecord | undefined => {
    const dedicated = liveRemoteHosts.get(`${hostName}:shell`);
    if (dedicated && dedicated.entry.shell && dedicated.ws.readyState === dedicated.ws.OPEN) {
      return dedicated;
    }
    let fallback: LiveRemoteHostRecord | undefined;
    for (const rec of liveRemoteHosts.values()) {
      if (rec.entry.hostName === hostName && rec.entry.shell && rec.ws.readyState === rec.ws.OPEN) {
        fallback = rec;
      }
    }
    return fallback;
  };
  const buildHostsPayload = (): {
    readonly live: HostLiveEntry[];
    readonly ssh: HostSshEntry[];
  } => {
    const live: HostLiveEntry[] = Array.from(liveRemoteHosts.values(), ({ entry }) => ({
      providerId: entry.providerId,
      hostName: entry.hostName,
      providerName: entry.providerName,
      transport: entry.transport,
      remoteAddress: entry.remoteAddress,
      connectedAt: entry.connectedAt,
      shell: entry.shell,
      ...(entry.platform !== undefined ? { platform: entry.platform } : {}),
      ...(entry.arch !== undefined ? { arch: entry.arch } : {}),
    }));
    const ssh: HostSshEntry[] = [];
    for (const [hostName, cfg] of Object.entries(config.sshHosts)) {
      for (const p of cfg.providers) {
        ssh.push({
          providerId: `${hostName}:${p}`,
          hostName,
          providerName: p,
          transport: "ssh",
          target: cfg.sshTarget,
        });
      }
    }
    return { live, ssh };
  };
  const execOnHost = (hostName: string, input: HostExecInput): Promise<HostExecResult> => {
    const targetHost = hostName.trim();
    if (!targetHost) {
      return Promise.reject(new HttpApiError(400, "host is required"));
    }
    const command = typeof input.command === "string" ? input.command : "";
    if (!command.trim()) {
      return Promise.reject(new HttpApiError(400, "command is required"));
    }
    const record = findShellHost(targetHost);
    if (!record) {
      return Promise.reject(
        new HttpApiError(
          404,
          `Remote host '${targetHost}' is not connected or does not support shell execution.`,
        ),
      );
    }
    const cwd =
      typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd.trim() : undefined;
    const timeoutMs = clampExecTimeout(input.timeoutMs);
    const id = `exec_${crypto.randomBytes(12).toString("hex")}`;

    return new Promise<HostExecResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!record.pendingExecs.delete(id)) return;
        try {
          record.transport.send({ type: "exec_cancel", id });
        } catch {
          // ignore
        }
        reject(
          new HttpApiError(
            504,
            `Remote host '${targetHost}' did not respond to exec within ${timeoutMs + 5_000}ms.`,
          ),
        );
      }, timeoutMs + 5_000);
      timer.unref?.();

      record.pendingExecs.set(id, {
        hostName: targetHost,
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      });

      try {
        record.transport.send({
          type: "exec_request",
          id,
          command,
          ...(cwd !== undefined ? { cwd } : {}),
          timeoutMs,
        });
      } catch (err) {
        if (record.pendingExecs.delete(id)) {
          clearTimeout(timer);
          reject(
            new HttpApiError(
              502,
              `Failed to send command to remote host '${targetHost}': ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      }
    });
  };
  const syncOnHost = (hostName: string, input: HostSyncInput): Promise<HostSyncResult> => {
    const targetHost = hostName.trim();
    if (!targetHost) {
      return Promise.reject(new HttpApiError(400, "host is required"));
    }
    if (!findShellHost(targetHost)) {
      return Promise.reject(
        new HttpApiError(
          404,
          `Remote host '${targetHost}' is not connected or does not support shell execution.`,
        ),
      );
    }
    return syncDirToHost(execOnHost, targetHost, input);
  };

  let closePromise: Promise<void> | null = null;

  const isDaemonIdleForRestart = (waitForWorkers: boolean): boolean => {
    if (runtime.listActiveTurns().length > 0) return false;
    if (waitForWorkers) {
      // Only wait for genuinely running/waiting-on-children threads; parked
      // ready_to_land, waiting_human, and waiting_approval threads are persisted
      // safely and must not stall graceful restarts until maxWaitMs.
      const inFlight = store.ledger.listThreads({ statuses: ["active", "waiting_children"] });
      if (inFlight.length > 0) return false;
    }
    return true;
  };

  const restartController = createDaemonRestartController({
    isIdle: isDaemonIdleForRestart,
    isClosing: () => closing,
    ...(options.restartPollIntervalMs !== undefined
      ? { pollIntervalMs: options.restartPollIntervalMs }
      : {}),
    ...(options.restartMaxWaitMs !== undefined
      ? { defaultMaxWaitMs: options.restartMaxWaitMs }
      : {}),
    ...(options.onRestart !== undefined ? { onRestart: options.onRestart } : {}),
  });
  const requestRestart = restartController.requestRestart;
  const cancelRestart = restartController.cancelRestart;

  mcp.registerTool(
    {
      name: "daemon_restart",
      description:
        "Schedule a graceful fkd self-restart (returns immediately while waiting for active turns and optional worker threads to finish).",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          when_idle: {
            type: "boolean",
            description: "Wait for active turns to finish before restarting (default true).",
          },
          wait_for_workers: {
            type: "boolean",
            description:
              "Also wait for active non-sealed worker threads to finish when when_idle is true (default true).",
          },
          delay_ms: {
            type: "integer",
            description:
              "Grace delay in ms after becoming idle before shutting down (default 1500).",
          },
        },
      },
    },
    (_claims, args) => {
      const whenIdle =
        typeof args["when_idle"] === "boolean"
          ? args["when_idle"]
          : typeof args["whenIdle"] === "boolean"
            ? args["whenIdle"]
            : true;
      const waitForWorkers =
        typeof args["wait_for_workers"] === "boolean"
          ? args["wait_for_workers"]
          : typeof args["waitForWorkers"] === "boolean"
            ? args["waitForWorkers"]
            : true;
      const rawDelay = args["delay_ms"] ?? args["delayMs"];
      const delayMs =
        typeof rawDelay === "number" && Number.isFinite(rawDelay) ? rawDelay : undefined;
      return requestRestart({
        whenIdle,
        waitForWorkers,
        ...(delayMs !== undefined ? { delayMs } : {}),
      });
    },
  );

  mcp.registerTool(
    {
      name: "visual_store",
      description:
        "Validate and store a local PNG, JPEG, or WebP image (up to 12 MiB) or short MP4/WebM motion clip (up to 25 MiB) in Pitchfork's durable content-addressed blobs/ store. Returns kind ('image' | 'video'), mimeType, sha256 blobHash, and /api/v1/blobs URL for inline ::visual{...} cards.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: {
            type: "string",
            description:
              "Local filesystem path to a PNG, JPEG, WebP image or MP4/WebM motion clip.",
          },
        },
      },
    },
    (_claims, args) => {
      const rawPath =
        typeof args["path"] === "string"
          ? args["path"]
          : typeof args["file_path"] === "string"
            ? args["file_path"]
            : typeof args["filePath"] === "string"
              ? args["filePath"]
              : "";
      return storeLocalVisualBlob(store.dataDir, store.blobs, rawPath);
    },
  );

  mcp.registerTool(
    {
      name: "audio_store",
      description:
        "Validate and store a local M4A/MP4, MP3, WAV, OGG, or WebM audio file (up to 25 MiB) in Pitchfork's durable content-addressed blobs/ store. Returns kind ('audio'), mimeType, sha256 blobHash, and /api/v1/blobs URL for inline ::audio{...} player cards.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: {
            type: "string",
            description: "Local filesystem path to an M4A/MP4, MP3, WAV, OGG, or WebM audio file.",
          },
        },
      },
    },
    (_claims, args) => {
      const rawPath =
        typeof args["path"] === "string"
          ? args["path"]
          : typeof args["file_path"] === "string"
            ? args["file_path"]
            : typeof args["filePath"] === "string"
              ? args["filePath"]
              : "";
      return storeLocalAudioBlob(store.dataDir, store.blobs, rawPath);
    },
  );

  let boundPort = config.port;

  const modelCache = new Map<
    string,
    { readonly fetchedAt: number; readonly models: readonly ModelInfo[] }
  >();
  const MODEL_CACHE_TTL_MS = 30_000;
  const listProviderModels = async (
    id: string,
    opts?: { readonly cwd?: string; readonly refresh?: boolean },
  ): Promise<readonly ModelInfo[]> => {
    const adapter = providers.get(id);
    const cwd = opts?.cwd;
    const cacheKey = `${id}::${cwd ?? ""}`;
    const cached = !opts?.refresh ? modelCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
      return cached.models;
    }
    const models = await adapter.listModels(cwd);
    if (models.length > 0) {
      modelCache.set(cacheKey, { fetchedAt: Date.now(), models });
    } else {
      modelCache.delete(cacheKey);
    }
    return models;
  };

  const extensions = new ExtensionHost({
    runtime,
    mcp,
    dataDir: config.dataDir,
    settings,
    getSocketPath: () => socketPath,
    resources: {
      listProjects: async () => {
        const store = topicsStoreFor(runtime);
        if (!store) return [];
        return store.listTopics().map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          ...(t.summary ? { summary: t.summary } : {}),
          ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        }));
      },
      getProject: async (id) => {
        const store = topicsStoreFor(runtime);
        if (!store) return null;
        const t = store.getTopic(id);
        if (!t) return null;
        return {
          id: t.id,
          title: t.title,
          status: t.status,
          ...(t.summary ? { summary: t.summary } : {}),
          ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        };
      },
      listPages: async () => {
        const rows = await pagesStoreFor(runtime).pagesList({});
        return rows.map((p) => ({
          id: p.id,
          relPath: p.relPath,
          title: p.title,
          kind: p.kind,
          status: p.status,
          updatedAt: p.updatedAt,
        }));
      },
      readPage: async (idOrPath) => {
        try {
          const p = await pagesStoreFor(runtime).pagesRead(
            idOrPath.startsWith("pg_") ? { id: idOrPath } : { path: idOrPath },
          );
          return {
            id: p.id,
            relPath: p.relPath,
            title: p.title,
            kind: p.kind,
            status: p.status,
            body: p.body,
            updatedAt: p.updatedAt,
          };
        } catch {
          return null;
        }
      },
      listDesigns: async () => {
        const rows = await designsStoreFor(runtime).designsList({});
        return rows.map((d) => ({
          id: d.id,
          title: d.title,
          status: d.status,
          updatedAt: d.updatedAt,
        }));
      },
      readDesign: async (id) => {
        try {
          const d = await designsStoreFor(runtime).designsRead({ id });
          return {
            id: d.id,
            title: d.title,
            status: d.status,
            updatedAt: d.updatedAt,
          };
        } catch {
          return null;
        }
      },
      listHosts: async () => {
        const payload = buildHostsPayload();
        const out = payload.live.map((h) => ({
          name: h.hostName,
          connected: true,
          providers: [h.providerName],
          kind: "live",
        }));
        const byName = new Map<string, string[]>();
        for (const s of payload.ssh) {
          const list = byName.get(s.hostName) ?? [];
          list.push(s.providerName);
          byName.set(s.hostName, list);
        }
        for (const [name, providersList] of byName) {
          out.push({ name, connected: false, providers: providersList, kind: "ssh" });
        }
        return out;
      },
      ...(config.defaultCwd ? { filesRoot: config.defaultCwd } : {}),
    },
  });

  const providerCatalog = new ProviderCatalogService({
    dataDir: config.dataDir,
    settings,
    getExtensionProviders: () => {
      const out: { id: string; extensionId: string }[] = [];
      for (const contrib of extensions.listContributions()) {
        for (const pid of contrib.providers ?? []) {
          out.push({ id: pid, extensionId: contrib.extensionId });
        }
      }
      return out;
    },
    hasRegisteredProvider: (id) => providers.has(id),
    onRegisterAdapter: (adapter) => {
      if (!providers.has(adapter.id())) {
        providers.register(adapter);
      }
    },
  });

  if (options.loadBuiltinExtensions !== false) {
    await registerBuiltinExtensions(extensions, {
      listProviderModels,
      providers: {
        service: providerCatalog,
        getProviderSettings: () => settings.read().providers ?? {},
        hasRegisteredProvider: (id) => providers.has(id),
      },
      hosts: {
        listLive: () => Array.from(liveRemoteHosts.values(), (h) => h.entry),
        listSsh: () => config.sshHosts,
        exec: execOnHost,
        sync: syncOnHost,
        getConnectUrlHint: () => {
          const host = os.hostname().split(".")[0] || "localhost";
          const port = boundPort > 0 && config.host !== "127.0.0.1" ? boundPort : 4790;
          return `ws://${host}:${port}/hosts/ws`;
        },
        onChange: (listener) => {
          remoteHostListeners.add(listener);
          return () => remoteHostListeners.delete(listener);
        },
      },
    });
    if (
      registerLocalViaExtension &&
      savedSettings.providers?.[rawDefaultProvider]?.enabled === false
    ) {
      const fallback = providers
        .list()
        .find((p) => settings.read().providers?.[p.id()]?.enabled !== false)
        ?.id();
      if (fallback && fallback !== rawDefaultProvider) {
        runtime.updateConfig({ defaultProvider: fallback });
      }
    }
  }
  providerCatalog.scheduleBackgroundUpdateCheck();
  if (options.extensions) {
    for (const ext of options.extensions) {
      await extensions.register(ext);
    }
  }
  const externalLoadErrors = new Map<string, string>();
  const loadedUserExtensionIds = new Set<string>();
  if (options.loadUserExtensions !== false) {
    let extRootSafe = true;
    const extRootPath = path.join(path.resolve(config.dataDir), "extensions");
    try {
      fs.lstatSync(extRootPath);
      resolveExtensionsRootStrict(config.dataDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        extRootSafe = false;
        const msg = err instanceof Error ? err.message : String(err);
        externalLoadErrors.set("extensions", msg);
      }
    }
    if (extRootSafe) {
      const extLoadRes = await loadExternalExtensions(extensions, { dataDir: config.dataDir });
      for (const id of extLoadRes.loaded) {
        loadedUserExtensionIds.add(id);
      }
      for (const err of extLoadRes.errors) {
        externalLoadErrors.set(err.entry, err.error);
      }
    }
  }

  // Generate `<dataDir>/settings.schema.json` covering core + all loaded extensions, and watch for live edits.
  try {
    settings.writeJsonSchema();
  } catch {
    // non-fatal
  }
  const unsubscribeSettings = settings.onChange((next) => {
    const patch: Record<string, unknown> = {
      attention: {
        ...DEFAULT_ATTENTION,
        ...next.attention,
      },
      agentReplies: {
        ...DEFAULT_AGENT_REPLIES,
        ...next.agentReplies,
      },
      mainConcurrency: next.mainConcurrency ?? DEFAULT_MAIN_CONCURRENCY,
    };
    patch["defaultProvider"] = next.defaultProvider ?? config.defaultProvider;
    patch["defaultModel"] = next.defaultModel ?? config.defaultModel;
    patch["providers"] = next.providers ?? {};
    if (next.runtime) {
      if (next.runtime.defaultCwd !== undefined) patch["defaultCwd"] = next.runtime.defaultCwd;
      if (next.runtime.defaultPermissionMode !== undefined) {
        patch["defaultPermissionMode"] = next.runtime.defaultPermissionMode;
      }
      if (next.runtime.maxDepth !== undefined) patch["maxDepth"] = next.runtime.maxDepth;
      if (next.runtime.maxActiveThreads !== undefined)
        patch["maxActiveThreads"] = next.runtime.maxActiveThreads;
      if (next.runtime.maxDescendantsPerTree !== undefined) {
        patch["maxDescendantsPerTree"] = next.runtime.maxDescendantsPerTree;
      }
      if (next.runtime.maxPeerMessagesPerSubtree !== undefined) {
        patch["maxPeerMessagesPerSubtree"] = next.runtime.maxPeerMessagesPerSubtree;
      }
      if (next.runtime.autoWakeSupervisors !== undefined) {
        patch["autoWakeSupervisors"] = next.runtime.autoWakeSupervisors;
      }
      if (next.runtime.wakeupDebounceMs !== undefined)
        patch["wakeupDebounceMs"] = next.runtime.wakeupDebounceMs;
      if (next.runtime.hydrationEntryLimit !== undefined) {
        patch["hydrationEntryLimit"] = next.runtime.hydrationEntryLimit;
      }
      if (next.runtime.hydrationCharBudget !== undefined) {
        patch["hydrationCharBudget"] = next.runtime.hydrationCharBudget;
      }
    }
    if (Object.keys(patch).length > 0) {
      runtime.updateConfig(patch);
    }
    runtime.emitExtensionUpdated("settings", "main");
    runtime.emitStatusBoardUpdated();
  });
  settings.watch();

  runtime.setInboxProjection(async () => {
    await readInboxCompat(runtime, extensions);
  });
  await runtime.refreshInbox();
  let closing = false;
  let refreshPending = false;
  let refreshing: Promise<void> | undefined;
  function scheduleRefresh() {
    refreshPending = true;
    refreshing ??= Promise.resolve()
      .then(async () => {
        while (refreshPending && !closing) {
          refreshPending = false;
          await runtime.refreshInbox();
        }
      })
      .catch((err) => console.error("Inbox refresh failed", err))
      .finally(() => {
        refreshing = undefined;
        if (refreshPending && !closing) scheduleRefresh();
      });
  }
  const unsubscribeEvents = runtime.onEvent((event) => {
    if (
      !closing &&
      [
        "approval_created",
        "approval_resolved",
        "wiki_proposal_created",
        "wiki_proposal_resolved",
        "extension_updated",
        "thread_updated",
      ].includes(event.type)
    ) {
      scheduleRefresh();
    }
    broadcastUiEvent(event);
  });
  const unsubscribeStatusBoardProgress = attachStatusBoardProgressListener(runtime);

  const reviewBatches = new ReviewBatchLedger(config.dataDir);
  const themeHandler = createThemeHandler({ dataDir: config.dataDir });
  const transcriptionHandler = createTranscriptionHandler();
  const desktopBundle = createDesktopBundleService({
    distDir: config.desktopDistDir,
    broadcast: broadcastUiEvent,
  });
  const routeCtx: RouteContext = {
    config,
    runtime,
    extensions,
    settings,
    requestRestart,
    cancelRestart,
    buildHostsPayload,
    hasShellHost: (hostName) => Boolean(findShellHost(hostName)),
    execOnHost,
    syncOnHost,
    desktopBundle,
  };

  const isAuthorized = (req: IncomingMessage, url: URL, allowQueryToken = false): boolean => {
    if (!config.apiToken) {
      // Defense in depth: a non-loopback bind without a token must never silently
      // permit unauthenticated requests, even if the bind guard was bypassed.
      return isLoopbackHost(config.host) || config.allowUnauthenticatedNetwork === true;
    }
    const token = extractBearer(req, url, allowQueryToken);
    return token !== null && constantTimeTokenMatch(config.apiToken, token);
  };

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    });
  });

  const wsUiServer = new WebSocketServer({ noServer: true });
  const wsHostServer = new WebSocketServer({ noServer: true });

  const knownTailnetHosts = collectKnownTailnetHosts(config);
  if (!process.env["VITEST"] && process.env["PITCHFORK_DISABLE_TAILSCALE_PROBE"] !== "1") {
    execFile("tailscale", ["status", "--json"], { timeout: 2_500 }, (err, stdout) => {
      if (err || !stdout) return;
      try {
        const parsed = JSON.parse(stdout) as { Self?: { DNSName?: string } };
        const dnsName = parsed.Self?.DNSName?.trim().replace(/\.$/, "").toLowerCase();
        if (dnsName && TAILSCALE_HOST_RE.test(dnsName)) {
          knownTailnetHosts.add(dnsName);
        }
      } catch {
        // ignore parse errors
      }
    });
  }

  const originPolicyFor = (req: IncomingMessage): OriginPolicy => ({
    ...(config.allowedOrigins ? { allowedOrigins: config.allowedOrigins } : {}),
    knownTailnetHosts,
    requestHost: extractRequestHostname(req),
  });

  const handleUpgrade = (
    req: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const originPolicy = originPolicyFor(req);
    // Block cross-site / untrusted browser WebSocket upgrades even in tokenless mode.
    const rawOrigin = req.headers["origin"];
    const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
    const secFetchSite =
      typeof req.headers["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].trim().toLowerCase()
        : "";
    if (
      (origin && !isAllowedCorsOrigin(origin, originPolicy)) ||
      (!origin && secFetchSite === "cross-site")
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isAuthorized(req, url, true)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname === "/api/ws") {
      wsUiServer.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        workbenchHub.registerSocket(ws);
        wsAlive.set(ws, true);
        ws.on("pong", () => {
          wsAlive.set(ws, true);
        });
        ws.on("message", (data) => {
          wsAlive.set(ws, true);
          try {
            const message = JSON.parse(data.toString());
            if (message && typeof message === "object" && !Array.isArray(message)) {
              const rec = message as Record<string, unknown>;
              if (rec["type"] === "client_activity") {
                runtime.reportClientActivity(parseActivity(rec["activity"] ?? rec));
                monologueControllerFor(runtime)?.evaluatePresenceAndSurface();
                return;
              }
              if (rec["type"] === "client_presence") {
                const payload =
                  rec["presence"] &&
                  typeof rec["presence"] === "object" &&
                  !Array.isArray(rec["presence"])
                    ? (rec["presence"] as Record<string, unknown>)
                    : rec;
                const appFocused = payload["appFocused"];
                const clientIdleMs = payload["clientIdleMs"];
                if (
                  typeof appFocused === "boolean" &&
                  typeof clientIdleMs === "number" &&
                  Number.isFinite(clientIdleMs) &&
                  clientIdleMs >= 0
                ) {
                  runtime.reportClientPresence({
                    appFocused,
                    clientIdleMs,
                  });
                }
                return;
              }
              workbenchHub.handleSocketMessage(ws, rec);
            }
          } catch {
            // Ignore malformed transient frames without echoing their contents.
          }
        });
        ws.on("error", () => {
          uiClients.delete(ws);
          workbenchHub.unregisterSocket(ws);
        });
        ws.on("close", () => {
          uiClients.delete(ws);
          workbenchHub.unregisterSocket(ws);
        });
      });
      return;
    }

    if (url.pathname === "/hosts/ws") {
      const hostName = url.searchParams.get("host")?.trim();
      const shellParam = url.searchParams.get("shell")?.trim().toLowerCase();
      const rawProvider = url.searchParams.get("provider")?.trim();
      const providerName =
        rawProvider || (shellParam === "1" || shellParam === "true" ? "shell" : "");
      if (!hostName || !providerName) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      const shellCapable = shellParam === "1" || shellParam === "true" || providerName === "shell";
      const platform = url.searchParams.get("platform")?.trim() || undefined;
      const arch = url.searchParams.get("arch")?.trim() || undefined;
      wsHostServer.handleUpgrade(req, socket, head, (ws) => {
        const providerId = `${hostName}:${providerName}`;
        const prev = liveRemoteHosts.get(providerId);
        if (prev) {
          rejectPendingExecs(
            prev,
            `Remote host '${hostName}' reconnected; previous command aborted.`,
          );
          try {
            prev.ws.close(1000, "replaced");
          } catch {
            // ignore
          }
        }
        const transport = createWebSocketFrameTransport(ws);
        const remoteAddress = req.socket.remoteAddress ?? "unknown";
        const entry: LiveRemoteHostEntry = {
          providerId,
          hostName,
          providerName,
          transport: "ws",
          remoteAddress,
          connectedAt: new Date().toISOString(),
          shell: shellCapable,
          ...(platform !== undefined ? { platform } : {}),
          ...(arch !== undefined ? { arch } : {}),
          disconnect() {
            try {
              ws.close(1000, "disconnected by user");
            } catch {
              // ignore
            }
          },
        };
        const record: LiveRemoteHostRecord = {
          entry,
          transport,
          ws,
          pendingExecs: new Map(),
        };
        liveRemoteHosts.set(providerId, record);

        transport.onFrame((frame) => {
          if (frame["type"] === "host_hello") {
            const nextShell =
              typeof frame["shell"] === "boolean" ? frame["shell"] : record.entry.shell;
            const nextPlatform =
              typeof frame["platform"] === "string" && frame["platform"].trim()
                ? frame["platform"].trim()
                : record.entry.platform;
            const nextArch =
              typeof frame["arch"] === "string" && frame["arch"].trim()
                ? frame["arch"].trim()
                : record.entry.arch;
            record.entry = {
              ...record.entry,
              shell: nextShell,
              ...(nextPlatform !== undefined ? { platform: nextPlatform } : {}),
              ...(nextArch !== undefined ? { arch: nextArch } : {}),
            };
            notifyRemoteHostsChanged();
            return;
          }
          if (frame["type"] === "exec_result" && typeof frame["id"] === "string") {
            const resFrame = frame as unknown as ExecResultFrame;
            const pending = record.pendingExecs.get(resFrame.id);
            if (!pending) return;
            record.pendingExecs.delete(resFrame.id);
            pending.resolve({
              host: pending.hostName,
              ok: Boolean(resFrame.ok),
              exitCode: typeof resFrame.exitCode === "number" ? resFrame.exitCode : null,
              stdout: typeof resFrame.stdout === "string" ? resFrame.stdout : "",
              stderr: typeof resFrame.stderr === "string" ? resFrame.stderr : "",
              truncated: Boolean(resFrame.truncated),
              durationMs: typeof resFrame.durationMs === "number" ? resFrame.durationMs : 0,
              ...(typeof resFrame.error === "string" ? { error: resFrame.error } : {}),
            });
          }
        });

        if (providerName !== "shell") {
          providers.replace(
            new RemoteProviderAdapter({
              id: providerId,
              connect: () => {
                const cur = liveRemoteHosts.get(providerId);
                if (!cur) throw new Error(`Remote host '${providerId}' is offline`);
                return cur.transport;
              },
            }),
          );
        }
        notifyRemoteHostsChanged();

        transport.onClose(() => {
          rejectPendingExecs(
            record,
            `Remote host '${hostName}' disconnected while executing command.`,
          );
          if (liveRemoteHosts.get(providerId) === record) {
            liveRemoteHosts.delete(providerId);
            if (providerName !== "shell") {
              providers.unregister(providerId);
            }
            notifyRemoteHostsChanged();
          }
        });
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  };

  server.on("upgrade", handleUpgrade);

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;
    const originPolicy = originPolicyFor(req);

    applyCorsHeaders(req, res, pathname, originPolicy);
    if (method === "OPTIONS" && isCorsPath(pathname)) {
      const rawOrigin = req.headers["origin"];
      const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
      if (origin && !isAllowedCorsOrigin(origin, originPolicy)) {
        sendJson(res, 403, { error: "Origin not allowed" });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. Health endpoint (unauthenticated liveness + discovery identity)
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        instanceId: instance.instanceId,
        pid: process.pid,
        dataDir: config.dataDir,
        ...(socketPath !== undefined ? { socketPath } : {}),
        startedAt,
        latestSeq: store.ledger.getLatestSeq(),
        wikiCommit: wiki.getHeadCommit(),
        activeThreads: store.ledger.countActiveThreads(),
        activeTurns: runtime.listActiveTurns().length,
        providers: providers.list().map((p) => p.id()),
      });
      return;
    }

    // 2. Scoped Streamable HTTP MCP endpoint (uses per-thread `fk_...` tokens)
    if (pathname === "/mcp") {
      const mcpOriginCheck = checkBrowserOrigin(req, originPolicy, !config.apiToken);
      if (!mcpOriginCheck.ok) {
        sendJson(res, 403, { error: mcpOriginCheck.reason });
        return;
      }
      if (method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET") {
        res.writeHead(405, { Allow: "POST, DELETE" });
        res.end();
        return;
      }
      if (method === "POST") {
        const token = extractBearer(req, url, false) ?? "";
        const body = (await readJsonBody(req)) as unknown as JsonRpcRequest;
        const isNotification = body.id === undefined;
        const rpcResp = await mcp.handleRequest(token, body);
        if (rpcResp.error?.code === -32001) {
          sendJson(res, 401, rpcResp);
          return;
        }
        if (isNotification) {
          res.writeHead(202);
          res.end();
          return;
        }
        const payload = JSON.stringify(rpcResp);
        const headers: Record<string, string | number> = {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
        };
        if (body.method === "initialize") {
          headers["Mcp-Session-Id"] = `fk_mcp_${crypto.randomBytes(8).toString("hex")}`;
        }
        res.writeHead(200, headers);
        res.end(payload);
        return;
      }
    }

    // 2b. Extension HTTP routes (`/ext/<extId>/<subPath>`); non-public routes require Bearer auth.
    const extRouteMatch = /^\/ext\/([^/]+)(\/.*)?$/.exec(pathname);
    if (extRouteMatch) {
      const extId = decodeURIComponent(extRouteMatch[1]!);
      const subPath = extRouteMatch[2] ?? "/";
      const route = extensions.findRoute(extId, method, subPath);
      if (route) {
        const extOriginCheck = checkBrowserOrigin(
          req,
          originPolicy,
          !route.public && !config.apiToken,
        );
        if (!extOriginCheck.ok) {
          sendJson(res, 403, { error: extOriginCheck.reason });
          return;
        }
        if (!route.public && !isAuthorized(req, url, false)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        let body: Record<string, unknown> = {};
        if (method !== "GET" && method !== "HEAD") {
          try {
            body = await readJsonBody(req);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isTooLarge = err instanceof BodyTooLargeError;
            sendJson(
              res,
              isTooLarge ? 413 : 400,
              { error: msg },
              isTooLarge ? { Connection: "close" } : undefined,
            );
            return;
          }
        }
        try {
          const caller = route.public
            ? ({ kind: "public" } as const)
            : config.apiToken
              ? ({ kind: "token" } as const)
              : ({ kind: "loopback" } as const);
          const out = await route.handler({
            method,
            subPath,
            query: url.searchParams,
            body,
            headers: req.headers,
            caller,
          });
          if (out.rawBody !== undefined) {
            const buf = Buffer.isBuffer(out.rawBody)
              ? out.rawBody
              : Buffer.from(out.rawBody, "utf8");
            res.writeHead(out.status ?? 200, {
              "Content-Type": out.contentType ?? "text/plain; charset=utf-8",
              "Content-Length": buf.byteLength,
              ...out.headers,
            });
            res.end(buf);
          } else {
            sendJson(res, out.status ?? 200, out.body ?? {}, out.headers);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, { error: msg });
        }
        return;
      }
    }

    // 3. Authenticated `/api/v1/*` control plane
    if (pathname.startsWith("/api/")) {
      const isPanelReq = isExtensionPanelPath(pathname, req.url);
      const secHeaders = isPanelReq ? PANEL_SECURITY_HEADERS : undefined;
      const apiOriginCheck = checkBrowserOrigin(req, originPolicy, !config.apiToken || isPanelReq);
      if (!apiOriginCheck.ok) {
        sendJson(res, 403, { error: apiOriginCheck.reason }, secHeaders);
        return;
      }
      if (isPanelReq && !config.apiToken && !isLoopbackHost(config.host)) {
        sendJson(res, 401, { error: "Unauthorized" }, secHeaders);
        return;
      }
      if (!isAuthorized(req, url, false)) {
        sendJson(res, 401, { error: "Unauthorized" }, secHeaders);
        return;
      }

      try {
        await routeApi(method, pathname, url, req, res);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJson(
            res,
            413,
            { error: error.message },
            { ...(secHeaders ?? {}), Connection: "close" },
          );
          return;
        }
        if (error instanceof HttpApiError) {
          sendJson(
            res,
            error.status,
            {
              error: error.message,
              ...(error.code ? { code: error.code } : {}),
              ...(error.details ? error.details : {}),
            },
            secHeaders,
          );
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 400, { error: message }, secHeaders);
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  async function routeApi(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (await handleDaemonRestartRoutes(routeCtx, method, pathname, req, res)) {
      return;
    }
    if (await handleDesktopBundleRoutes(routeCtx, method, pathname, req, res)) {
      return;
    }

    if (method === "GET" && pathname === "/api/v1/status") {
      const mainSeg = store.ledger.getActiveSegment("main");
      const currentSettings = settings.read();
      sendJson(res, 200, {
        instanceId: instance.instanceId,
        pid: process.pid,
        startedAt,
        latestSeq: store.ledger.getLatestSeq(),
        wikiCommit: wiki.getHeadCommit(),
        defaultProvider: currentSettings.defaultProvider ?? config.defaultProvider,
        activeMainSegment: mainSeg,
        activeThreads: store.ledger.listThreads({
          statuses: [
            "active",
            "waiting_approval",
            "waiting_human",
            "waiting_children",
            "ready_to_land",
          ],
          limit: 50,
        }),
        activeTurns: runtime.listActiveTurns(),
        contextUsage: runtime.listContextUsage(),
        usage: runtime.listUsage(),
        pendingApprovalsCount: store.ledger.listApprovals("pending").length,
        pendingWikiProposalsCount: store.ledger.listWikiProposals("pending").length,
        providers: providers.list().map((p) => ({ id: p.id(), capabilities: p.capabilities() })),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/snapshot") {
      const ledgerLimit = Number(url.searchParams.get("ledger_limit") ?? 80);
      const threadsLimit = Number(url.searchParams.get("threads_limit") ?? 50);
      const knownWikiCommit = url.searchParams.get("wiki_commit") ?? "";
      const includeSettings = url.searchParams.get("include_settings") === "1";
      const includeApprovals = url.searchParams.get("include_approvals") === "1";
      const includeProposals = url.searchParams.get("include_proposals") === "1";

      const statusBoard = await buildStatusBoard(runtime, extensions, settings);
      // Capture latestSeq AFTER building statusBoard to eliminate watermark skew.
      const latestSeq = store.ledger.getLatestSeq();
      const wikiCommit = wiki.getHeadCommit();
      const currentSettings = settings.read();
      const pendingApprovals = store.ledger.listApprovals("pending");
      const pendingProposals = store.ledger.listWikiProposals("pending");
      const status = {
        latestSeq,
        wikiCommit,
        defaultProvider: currentSettings.defaultProvider ?? config.defaultProvider,
        activeMainSegment: store.ledger.getActiveSegment("main"),
        activeThreads: store.ledger.listThreads({
          statuses: [
            "active",
            "waiting_approval",
            "waiting_human",
            "waiting_children",
            "ready_to_land",
          ],
          limit: 50,
        }),
        activeTurns: runtime.listActiveTurns(),
        contextUsage: runtime.listContextUsage(),
        usage: runtime.listUsage(),
        pendingApprovalsCount: pendingApprovals.length,
        pendingWikiProposalsCount: pendingProposals.length,
        providers: providers.list().map((p) => ({ id: p.id(), capabilities: p.capabilities() })),
      };

      const ledgerEntries = store.ledger
        .readRange({ beforeSeq: latestSeq + 1, limit: ledgerLimit })
        .map(hydrateEntryToolCalls);
      const threads = store.ledger.listThreads({ limit: threadsLimit });
      const needWiki = knownWikiCommit !== wikiCommit;
      const queuedMessages = tasksStoreFor(runtime)?.listAllQueuedMessages() ?? {};
      const summariesHandle = ledgerSummariesFor(runtime);
      // Fast indexed SQLite read only; backfill missing/stale rows off the snapshot request path.
      const ledgerSummaries = summariesHandle?.getMap() ?? {};
      summariesHandle?.scheduleSyncRecent({ enqueueLlm: true });

      sendJson(res, 200, {
        status,
        ...(includeSettings ? { settings: currentSettings } : {}),
        ledger: { entries: ledgerEntries, latestSeq },
        threads,
        ledgerTags: statusBoard.ledgerTags,
        ledgerSummaries,
        statusBoard,
        queuedMessages,
        usage: status.usage,
        ...(includeApprovals || pendingApprovals.length > 0 ? { approvals: pendingApprovals } : {}),
        ...(includeProposals || pendingProposals.length > 0 ? { proposals: pendingProposals } : {}),
        ...(needWiki ? { wiki: { wikiCommit, entries: wiki.buildTreeMap() } } : {}),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/ledger-summaries") {
      const storeHandle = ledgerSummariesFor(runtime);
      if (!storeHandle) {
        sendJson(res, 200, { summaries: {} });
        return;
      }
      const rawKeys = url.searchParams.get("keys");
      const keys = rawKeys
        ? rawKeys
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)
        : undefined;
      const summaries = keys && keys.length > 0 ? storeHandle.getMap(keys) : storeHandle.getMap();
      if (!keys || keys.length === 0) {
        storeHandle.scheduleSyncRecent({ enqueueLlm: true });
      }
      sendJson(res, 200, { summaries });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/ledger-summaries/refresh") {
      const storeHandle = ledgerSummariesFor(runtime);
      if (!storeHandle) {
        sendJson(res, 200, { count: 0, queued: 0, llmEnabled: false });
        return;
      }
      sendJson(res, 200, storeHandle.refresh());
      return;
    }

    if (method === "GET" && pathname === "/api/v1/status-board") {
      sendJson(res, 200, await buildStatusBoard(runtime, extensions, settings));
      return;
    }

    if (await handleTopicsHubRoutes(routeCtx, method, pathname, url, req, res)) {
      return;
    }

    if (method === "GET" && pathname === "/api/v1/pair") {
      const overrideUrl = url.searchParams.get("url")?.trim() || undefined;
      try {
        const info = await discoverPairingEndpoints({
          config,
          boundPort,
          ...(config.apiToken !== undefined ? { apiToken: config.apiToken } : {}),
          ...(overrideUrl !== undefined ? { overrideUrl } : {}),
        });
        sendJson(res, 200, info);
      } catch (err) {
        throw new HttpApiError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // TODO(attention-slice-2): legacy read-through adapter backed by attention_items.
    if (method === "GET" && pathname === "/api/v1/inbox") {
      sendJson(res, 200, await readInboxCompat(runtime, extensions));
      return;
    }

    // Unified Attention Queue REST contract (Slice 1).
    if (method === "GET" && pathname === "/api/v1/attention") {
      const topicId = url.searchParams.get("topic_id")?.trim() || undefined;
      const rawStatus = url.searchParams.get("status")?.trim() || "open";
      const validStatuses = new Set([
        "open",
        "answered",
        "acknowledged",
        "approved",
        "denied",
        "fulfilled",
        "cancelled",
        "expired",
        "all",
      ]);
      if (!validStatuses.has(rawStatus)) {
        throw new HttpApiError(400, `Invalid status filter: ${rawStatus}`);
      }
      const items = store.ledger.listAttentionItems({
        status: rawStatus as never,
        ...(topicId ? { topicId } : {}),
      });
      const counts = store.ledger.countOpenAttentionByTopic();
      sendJson(res, 200, {
        items,
        total: counts.total,
        perTopic: counts.perTopic,
      });
      return;
    }

    const attActionMatch =
      /^\/api\/v1\/attention\/([^/]+)\/(answer|approve|ack|action|secret|cancel)$/.exec(pathname);
    if (method === "POST" && attActionMatch) {
      const id = decodeURIComponent(attActionMatch[1]!);
      if (!isAttentionId(id)) {
        throw new HttpApiError(400, `Invalid attention id: ${id}`);
      }
      const op = attActionMatch[2]!;
      const body = await readJsonBody(req);
      try {
        if (op === "answer") {
          const optionId =
            typeof body["optionId"] === "string" && body["optionId"].trim()
              ? body["optionId"].trim()
              : undefined;
          const text =
            typeof body["text"] === "string" && body["text"].trim()
              ? body["text"].trim()
              : undefined;
          const item = await runtime.answerAttention(id, {
            ...(optionId ? { optionId } : {}),
            ...(text ? { text } : {}),
          });
          sendJson(res, 200, { item, counts: store.ledger.countOpenAttentionByTopic() });
          return;
        }
        if (op === "approve") {
          const rawDecision = body["decision"];
          if (
            rawDecision !== "allow" &&
            rawDecision !== "allow_session" &&
            rawDecision !== "deny"
          ) {
            throw new HttpApiError(
              400,
              "decision is required and must be 'allow', 'allow_session', or 'deny'",
            );
          }
          const decision: "allow" | "allow_session" | "deny" = rawDecision;
          const reason = typeof body["reason"] === "string" ? body["reason"].trim() : undefined;
          const item = await runtime.approveAttention(id, {
            decision,
            ...(reason ? { reason } : {}),
          });
          sendJson(res, 200, { item, counts: store.ledger.countOpenAttentionByTopic() });
          return;
        }
        if (op === "ack") {
          const item = await runtime.ackAttention(id);
          sendJson(res, 200, { item, counts: store.ledger.countOpenAttentionByTopic() });
          return;
        }
        if (op === "cancel") {
          const rawReason = body["reason"];
          if (rawReason !== undefined) {
            if (typeof rawReason !== "string") {
              throw new HttpApiError(400, "reason must be a string");
            }
            if (rawReason.length > 500) {
              throw new HttpApiError(400, "reason must be at most 500 characters");
            }
          }
          const reason =
            typeof rawReason === "string" && rawReason.trim() ? rawReason.trim() : undefined;
          const item = await runtime.cancelAttention(id, {
            ...(reason ? { reason } : {}),
          });
          sendJson(res, 200, { item, counts: store.ledger.countOpenAttentionByTopic() });
          return;
        }
        if (op === "action") {
          const result = await runtime.executeAttentionAction(id);
          sendJson(res, 200, {
            item: result.item,
            ...(result.summary ? { summary: result.summary } : {}),
            counts: store.ledger.countOpenAttentionByTopic(),
          });
          return;
        }
        if (op === "secret") {
          const value = typeof body["value"] === "string" ? body["value"] : "";
          if (!value) {
            throw new HttpApiError(400, "value is required");
          }
          const item = await runtime.fulfillAttentionSecret(id, value);
          sendJson(res, 200, { item, counts: store.ledger.countOpenAttentionByTopic() });
          return;
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (err.name === "AttentionConflictError" || (err as { status?: number }).status === 409)
        ) {
          throw new HttpApiError(409, err.message);
        }
        if (err instanceof Error && /not found/i.test(err.message)) {
          throw new HttpApiError(404, err.message);
        }
        throw err;
      }
    }

    if (method === "POST" && pathname === "/api/v1/client/activity") {
      const body = await readJsonBody(req);
      try {
        runtime.reportClientActivity(parseActivity(body));
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 400, { error: "Invalid client activity" });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/attention/presence") {
      const body = await readJsonBody(req);
      const appFocused = body["appFocused"];
      const clientIdleMs = body["clientIdleMs"];
      const rawAt = body["at"];
      if (typeof appFocused !== "boolean") {
        sendJson(res, 400, { error: "appFocused boolean is required" });
        return;
      }
      if (typeof clientIdleMs !== "number" || !Number.isFinite(clientIdleMs) || clientIdleMs < 0) {
        sendJson(res, 400, { error: "clientIdleMs non-negative number is required" });
        return;
      }
      if (rawAt !== undefined && (typeof rawAt !== "string" || Number.isNaN(Date.parse(rawAt)))) {
        sendJson(res, 400, { error: "Invalid at timestamp" });
        return;
      }
      const attention = runtime.reportClientPresence({
        appFocused,
        clientIdleMs,
        ...(typeof rawAt === "string" ? { at: rawAt } : {}),
      });
      const presentAndIdle = runtime.isHumanPresentAndIdle();
      const response: ClientPresenceResponse = { ok: true, attention, presentAndIdle, pill: null };
      sendJson(res, 200, response);
      return;
    }

    if (method === "GET" && pathname === "/api/v1/attention/proactive") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      const view = monologue.getProactiveView();
      const response: ProactiveAttentionResponse = {
        pill: null,
        pills: [],
        ambientEligible: false,
        presentAndIdle: view.presentAndIdle,
        activeWindow: view.status.activeWindow,
        status: view.status as unknown as Readonly<Record<string, unknown>>,
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === "POST" && pathname === "/api/v1/attention/proactive") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      const body = await readJsonBody(req);
      const pillId = typeof body["id"] === "string" ? body["id"].trim() : "";
      if (!pillId) {
        throw new HttpApiError(400, "id is required");
      }
      const rawAction = body["reason"] ?? body["action"];
      const reason =
        rawAction === "not_relevant"
          ? "not_relevant"
          : rawAction === "act" || rawAction === "acted"
            ? "acted"
            : "not_now";
      const pill = monologue.dismissPill(pillId, reason);
      if (!pill) {
        throw new HttpApiError(404, `Proactive pill not found: ${pillId}`, "NOT_FOUND");
      }
      const response: ProactiveAttentionActionResponse = { ok: true, pill };
      sendJson(res, 200, response);
      return;
    }

    const attentionDismissMatch = /^\/api\/v1\/attention\/proactive\/([^/]+)\/dismiss$/.exec(
      pathname,
    );
    if (method === "POST" && attentionDismissMatch) {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      const pillId = decodeURIComponent(attentionDismissMatch[1]!);
      const body = await readJsonBody(req);
      const rawReason = body["reason"];
      const reason =
        rawReason === "not_relevant" || rawReason === "acted" || rawReason === "not_now"
          ? rawReason
          : "not_now";
      const pill = monologue.dismissPill(pillId, reason);
      if (!pill) {
        throw new HttpApiError(404, `Proactive pill not found: ${pillId}`, "NOT_FOUND");
      }
      const response: ProactiveAttentionActionResponse = { ok: true, pill };
      sendJson(res, 200, response);
      return;
    }

    if (method === "GET" && pathname === "/api/v1/monologue/status") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      sendJson(res, 200, monologue.getStatus());
      return;
    }

    if (method === "POST" && pathname === "/api/v1/monologue/run") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      const body = await readJsonBody(req);
      const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
      const result = await monologue.triggerRun({
        trigger: "manual",
        ...(reason ? { reason } : {}),
      });
      sendJson(res, result.ok ? 200 : 409, result);
      return;
    }

    if (method === "GET" && pathname === "/api/v1/monologue/notices") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      sendJson(res, 200, {
        dismissedNoticeIds: monologue.listDismissedNoticeIds(),
        resumedNoticeIds: monologue.listResumedNoticeIds(),
      });
      return;
    }

    const monologueNoticeDismissMatch = /^\/api\/v1\/monologue\/notices\/([^/]+)\/dismiss$/.exec(
      pathname,
    );
    if (method === "POST" && monologueNoticeDismissMatch) {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      let noticeId: string;
      try {
        noticeId = decodeURIComponent(monologueNoticeDismissMatch[1]!);
      } catch {
        throw new HttpApiError(400, "Malformed notice ID encoding", "BAD_REQUEST");
      }
      const dismissed = monologue.dismissNotice(noticeId);
      if (!dismissed) {
        throw new HttpApiError(404, `Monologue notice not found: ${noticeId}`, "NOT_FOUND");
      }
      sendJson(res, 200, dismissed);
      return;
    }

    const monologueResumeMatch = /^\/api\/v1\/monologue\/loops\/([^/]+)\/resume$/.exec(pathname);
    if (method === "POST" && monologueResumeMatch) {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      let loopKey: string;
      try {
        loopKey = decodeURIComponent(monologueResumeMatch[1]!);
      } catch {
        throw new HttpApiError(400, "Malformed loop key encoding", "BAD_REQUEST");
      }
      try {
        const result = monologue.resumeLoop(loopKey);
        sendJson(res, 200, result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found/i.test(msg)) {
          throw new HttpApiError(404, msg, "NOT_FOUND");
        }
        if (/still active/i.test(msg)) {
          throw new HttpApiError(409, msg, "CONFLICT");
        }
        throw new HttpApiError(400, msg, "BAD_REQUEST");
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/monologue/proactive") {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      sendJson(res, 200, monologue.getProactiveView());
      return;
    }

    const monologueDismissMatch = /^\/api\/v1\/monologue\/proactive\/([^/]+)\/dismiss$/.exec(
      pathname,
    );
    if (method === "POST" && monologueDismissMatch) {
      const monologue = monologueControllerFor(runtime);
      if (!monologue) {
        throw new HttpApiError(503, "Monologue extension is not loaded");
      }
      const pillId = decodeURIComponent(monologueDismissMatch[1]!);
      const body = await readJsonBody(req);
      const rawReason = body["reason"];
      const reason =
        rawReason === "not_relevant" || rawReason === "acted" || rawReason === "not_now"
          ? rawReason
          : "not_now";
      const pill = monologue.dismissPill(pillId, reason);
      if (!pill) {
        throw new HttpApiError(404, `Proactive pill not found: ${pillId}`, "NOT_FOUND");
      }
      sendJson(res, 200, { ok: true, pill });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/attention/catch-up") {
      const body = await readJsonBody(req);
      const rawSeq = body["seq"];
      const rawAt = body["at"];
      const opts: { seq?: number; at?: string } = {};
      if (rawSeq !== undefined) {
        if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
          sendJson(res, 400, { error: "Invalid seq" });
          return;
        }
        opts.seq = rawSeq;
      }
      if (rawAt !== undefined) {
        if (typeof rawAt !== "string" || Number.isNaN(Date.parse(rawAt))) {
          sendJson(res, 400, { error: "Invalid at timestamp" });
          return;
        }
        opts.at = rawAt;
      }
      const saved = runtime.catchUpMain(opts);
      sendJson(res, 200, {
        ok: true,
        lastActiveAt: saved.lastActiveAt ?? null,
        lastActiveSeq: saved.lastActiveSeq ?? null,
        sinceYouLeftAt: null,
        sinceYouLeftSeq: null,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/inbox/claim") {
      const body = await readJsonBody(req);
      const itemId = typeof body["itemId"] === "string" ? body["itemId"] : undefined;
      const bundle = body["bundle"] === true;
      const reason = typeof body["reason"] === "string" ? body["reason"] : "inbox";
      const items = runtime.claimInbox("main", itemId, bundle, reason);
      sendJson(res, 200, { items });
      return;
    }

    const inboxClaimMatch = /^\/api\/v1\/inbox\/([^/]+)\/claim$/.exec(pathname);
    if (method === "POST" && inboxClaimMatch) {
      const id = decodeURIComponent(inboxClaimMatch[1]!);
      const body = await readJsonBody(req);
      const bundle = body["bundle"] === true;
      const reason = typeof body["reason"] === "string" ? body["reason"] : "inbox";
      const items = runtime.claimInbox("main", id, bundle, reason);
      sendJson(res, 200, { items });
      return;
    }

    if (await handleStatusDismissRoutes(routeCtx, method, pathname, req, res)) {
      return;
    }

    if (method === "GET" && pathname === "/api/v1/settings") {
      const sections = settings.listSections();
      const jsonSchema = settings.buildJsonSchema();
      sendJson(res, 200, {
        settings: settings.read(),
        resolved: settings.readResolved(),
        schema: {
          ...jsonSchema,
          sections,
        },
        sections,
        jsonSchema,
        filePath: settings.filePath,
        schemaPath: settings.schemaPath,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/settings/schema") {
      sendJson(res, 200, {
        filePath: settings.filePath,
        schemaPath: settings.schemaPath,
        sections: settings.listSections(),
        jsonSchema: settings.buildJsonSchema(),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/settings/raw") {
      try {
        sendJson(res, 200, {
          raw: settings.readRawText(),
          filePath: settings.filePath,
          schemaPath: settings.schemaPath,
          exists: fs.existsSync(settings.filePath),
        });
      } catch (err) {
        if (err instanceof SettingsValidationError) {
          sendJson(res, 409, { error: err.message, issues: err.issues });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === "PUT" && pathname === "/api/v1/settings/raw") {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      let rawText: string;
      if (contentType.includes("application/json") || contentType.includes("+json")) {
        const body = await readJsonBody(req);
        const candidate = body["raw"] ?? body["content"];
        if (typeof candidate !== "string") {
          sendJson(res, 400, {
            error: "Expected string 'raw' (or 'content') field",
            issues: [{ path: "raw", message: "Expected string" }],
          });
          return;
        }
        rawText = candidate;
      } else {
        rawText = (await readRawBody(req, 2 * 1024 * 1024)).toString("utf8");
      }
      try {
        const saved = settings.writeRawText(rawText);
        sendJson(res, 200, {
          ok: true,
          raw: saved.raw,
          settings: saved.settings,
          resolved: saved.resolved,
          filePath: settings.filePath,
        });
      } catch (err) {
        if (err instanceof SettingsValidationError) {
          sendJson(res, 400, { error: err.message, issues: err.issues });
          return;
        }
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : String(err),
          issues: [{ path: "$", message: err instanceof Error ? err.message : String(err) }],
        });
      }
      return;
    }

    if (method === "PATCH" && pathname === "/api/v1/settings") {
      const body = await readJsonBody(req);
      sendJson(res, 200, { settings: settings.update(body) });
      return;
    }

    if (method === "PUT" && pathname === "/api/v1/settings/path") {
      const body = await readJsonBody(req);
      const key = typeof body["key"] === "string" ? body["key"] : "";
      sendJson(res, 200, settings.setPath(key, body["value"]));
      return;
    }

    if (method === "DELETE" && pathname === "/api/v1/settings/path") {
      const key = url.searchParams.get("key") ?? "";
      sendJson(res, 200, { settings: settings.unsetPath(key) });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/pact/status") {
      const controller = pactControllerFor(runtime);
      if (!controller) {
        sendJson(res, 200, { mode: "off", available: false, error: "pact extension not loaded" });
        return;
      }
      sendJson(res, 200, await controller.getStatus());
      return;
    }

    if (method === "POST" && pathname === "/api/v1/triage/test") {
      const body = await readJsonBody(req);
      const current = triageControllerFor(runtime)?.getSettings() ?? {
        ...DEFAULT_TRIAGE,
        ...(settings.read().triage ?? {}),
      };
      let provider: TriageProvider = current.provider;
      let providerChanged = false;
      if (body["provider"] !== undefined) {
        if (!isTriageProvider(body["provider"])) {
          sendJson(res, 400, {
            ok: false,
            latencyMs: 0,
            model: "",
            endpoint: "",
            error: `Invalid triage provider: ${String(body["provider"])}`,
          });
          return;
        }
        providerChanged = body["provider"] !== current.provider;
        provider = body["provider"];
      }
      const endpoint =
        typeof body["endpoint"] === "string"
          ? body["endpoint"]
          : providerChanged
            ? ""
            : current.endpoint;
      const model = typeof body["model"] === "string" ? body["model"] : current.model;
      const apiKeyEnv =
        typeof body["apiKeyEnv"] === "string" ? body["apiKeyEnv"] : current.apiKeyEnv;
      const result = await testTriageConnection(
        {
          provider,
          endpoint,
          model,
          ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        },
        5_000,
      );
      sendJson(res, 200, result);
      return;
    }

    if (await handleHostsRoutes(routeCtx, method, pathname, req, res)) {
      return;
    }

    if (await handleProviderRoutes({ catalog: providerCatalog }, method, pathname, url, req, res)) {
      return;
    }

    if (method === "GET" && pathname === "/api/v1/providers") {
      const savedProviders = settings.read().providers ?? {};
      const cachedUpdates = providerCatalog.getCachedUpdateByProviderId();
      const results = await Promise.all(
        providers.list().map(async (p) => {
          const id = p.id();
          const userCfg = savedProviders[id];
          const loginMeta = loginMetaForProvider(id);
          const updateMeta = cachedUpdates[id];
          const rawHealth = await p
            .health()
            .catch((e) => ({ status: "unavailable" as const, message: String(e) }));
          return {
            id,
            capabilities: p.capabilities(),
            health: normalizeProviderHealth(rawHealth),
            enabled: userCfg?.enabled !== false,
            ...(updateMeta
              ? {
                  latestVersion: updateMeta.latestVersion,
                  updateAvailable: updateMeta.updateAvailable,
                }
              : {}),
            ...(userCfg?.defaultModel !== undefined ? { defaultModel: userCfg.defaultModel } : {}),
            ...(userCfg?.baseUrl !== undefined ? { baseUrl: userCfg.baseUrl } : {}),
            ...(userCfg?.apiKeyEnv !== undefined ? { apiKeyEnv: userCfg.apiKeyEnv } : {}),
            ...(loginMeta
              ? { loginHint: loginMeta.loginHint, loginCommand: loginMeta.loginCommand }
              : {}),
          };
        }),
      );
      sendJson(res, 200, { providers: results });
      return;
    }

    const modelsMatch = /^\/api\/v1\/providers\/([^/]+)\/models$/.exec(pathname);
    if (method === "GET" && modelsMatch) {
      const id = decodeURIComponent(modelsMatch[1]!);
      const cwd = url.searchParams.get("cwd") ?? undefined;
      const refresh = url.searchParams.get("refresh") === "1";
      const models = await listProviderModels(id, {
        ...(cwd !== undefined ? { cwd } : {}),
        refresh,
      });
      sendJson(res, 200, { provider: id, models });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/workbench/context") {
      sendJson(res, 200, workbenchHub.getActiveContext());
      return;
    }

    if (method === "POST" && pathname === "/api/v1/workbench/context") {
      const body = await readJsonBody(req);
      const clientId =
        typeof body["clientId"] === "string" && body["clientId"].trim().length > 0
          ? body["clientId"].trim()
          : "desktop-http";
      const rawState = body["state"] !== undefined ? body["state"] : body;
      try {
        const state = workbenchHub.updateHttpContext(clientId, rawState);
        sendJson(res, 200, { ok: true, clientId, state });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpApiError(400, msg);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/ledger") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const beforeSeq = url.searchParams.has("before_seq")
        ? Number(url.searchParams.get("before_seq"))
        : undefined;
      const afterSeq = url.searchParams.has("after_seq")
        ? Number(url.searchParams.get("after_seq"))
        : undefined;
      const rawKinds = url.searchParams.get("kinds");
      const kinds = rawKinds
        ? (rawKinds.split(",").filter(Boolean) as LedgerEntryKind[])
        : undefined;
      const entries = store.ledger
        .readRange({
          limit,
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(kinds !== undefined ? { kinds } : {}),
        })
        .map(hydrateEntryToolCalls);
      sendJson(res, 200, { entries, latestSeq: store.ledger.getLatestSeq() });
      return;
    }

    const ledgerTraceMatch = /^\/api\/v1\/ledger\/(\d+)\/trace$/.exec(pathname);
    if (method === "GET" && ledgerTraceMatch) {
      const seq = Number(ledgerTraceMatch[1]!);
      if (!Number.isSafeInteger(seq) || seq < 1) {
        throw new HttpApiError(400, "Invalid ledger sequence number");
      }
      const entry = store.ledger.getEntryBySeq(seq);
      if (!entry) {
        throw new HttpApiError(404, `Ledger entry #${seq} not found`);
      }
      if (entry.kind !== "message" || !entry.traceRef) {
        sendJson(res, 200, { seq, traceRef: null, tools: [] });
        return;
      }
      const parsed = parseTraceRef(entry.traceRef);
      if (!parsed) {
        sendJson(res, 200, { seq, traceRef: entry.traceRef, tools: [] });
        return;
      }
      const count = Math.min(2_000, parsed.endSeq - parsed.startSeq + 1);
      const events = store.threadLogs.readEvents(parsed.logPath, {
        fromSeq: parsed.startSeq,
        limit: count,
      });
      const tools = extractTraceTools(
        events as unknown as readonly Record<string, unknown>[],
        (hash) => store.blobs.get(hash)?.toString("utf8") ?? null,
      );
      sendJson(res, 200, { seq, traceRef: entry.traceRef, tools });
      return;
    }

    const ledgerTagMatch = /^\/api\/v1\/ledger\/(\d+)\/tag$/.exec(pathname);
    if (method === "POST" && ledgerTagMatch) {
      const seq = Number(ledgerTagMatch[1]!);
      if (!Number.isSafeInteger(seq) || seq < 1) {
        throw new HttpApiError(400, "Invalid ledger sequence number");
      }
      const entry = store.ledger.getEntryBySeq(seq);
      if (!entry) {
        throw new HttpApiError(404, `Ledger entry #${seq} not found`);
      }
      const topicsStore = topicsStoreFor(runtime);
      if (!topicsStore) {
        throw new HttpApiError(503, "Topics extension is not loaded");
      }
      const body = await readJsonBody(req);
      let topicId: string | null | undefined;
      if (Object.hasOwn(body, "topicId")) {
        const rawTopic = body["topicId"];
        if (rawTopic === null || rawTopic === "") {
          topicId = null;
        } else if (typeof rawTopic === "string" && rawTopic.trim().length > 0) {
          const cleanId = rawTopic.trim();
          if (!topicsStore.getTopic(cleanId)) {
            throw new HttpApiError(404, `Unknown topic: ${cleanId}`);
          }
          topicId = cleanId;
        } else {
          throw new HttpApiError(400, "topicId must be a string or null");
        }
      }
      const undone = typeof body["undone"] === "boolean" ? body["undone"] : undefined;
      const moveToMain = body["moveToMain"] === true;

      if (moveToMain) {
        const prevTag = topicsStore.getLedgerTag(seq);
        let discardedThreadId: string | undefined;
        if (prevTag?.threadId && isThreadId(prevTag.threadId)) {
          const child = store.ledger.getThread(prevTag.threadId);
          if (child && child.status !== "landed" && child.status !== "discarded") {
            await runtime.discardThread(
              { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
              child.id,
              "Undone auto-fork (moved to Main)",
            );
            discardedThreadId = child.id;
          }
        }
        const tag = topicsStore.overrideLedgerTag(seq, {
          ...(topicId !== undefined ? { topicId } : {}),
          threadId: null,
          routing: "stay_main",
          undone: true,
          reason: "Undone by human (moved to Main)",
        });
        runtime.emitLedgerTagged(tag);
        runtime.emitStatusBoardUpdated();

        let mainEntry: unknown;
        if (entry.kind === "message" && entry.text.trim().length > 0) {
          const replyRef = entry.refs.find((r) => r.relation === "replies_to")?.target;
          const sendOpts = {
            ...(replyRef !== undefined ? { replyToEntryId: replyRef } : {}),
            ...(entry.quotedText !== undefined ? { quotedText: entry.quotedText } : {}),
            ...(entry.attachmentBlobs && entry.attachmentBlobs.length > 0
              ? { attachmentBlobs: entry.attachmentBlobs }
              : {}),
          };
          const isAsync = body["async"] === true || url.searchParams.get("async") === "1";
          if (isAsync) {
            void runtime
              .sendMainMessage(entry.text, Object.keys(sendOpts).length > 0 ? sendOpts : undefined)
              .catch(() => {});
          } else {
            mainEntry = await runtime.sendMainMessage(
              entry.text,
              Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
            );
          }
        }
        sendJson(res, 200, {
          ok: true,
          tag,
          movedToMain: true,
          ...(discardedThreadId !== undefined ? { discardedThreadId } : {}),
          ...(mainEntry !== undefined ? { mainEntry } : {}),
        });
        return;
      }

      const tag = topicsStore.overrideLedgerTag(seq, {
        ...(topicId !== undefined ? { topicId } : {}),
        ...(undone !== undefined ? { undone } : {}),
      });
      runtime.emitLedgerTagged(tag);
      runtime.emitStatusBoardUpdated();
      sendJson(res, 200, { ok: true, tag });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/search") {
      const query = url.searchParams.get("q") ?? "";
      const scope = (url.searchParams.get("scope") ?? "all") as "all" | "ledger" | "threads";
      const limit = Number(url.searchParams.get("limit") ?? 25);
      const hits = store.search.search({ query, scope, limit });
      sendJson(res, 200, { hits });
      return;
    }

    if (method === "POST" && (pathname === "/api/v1/main/message" || pathname === "/api/v1/chat")) {
      const body = await readJsonBody(req);
      const text = typeof body["text"] === "string" ? body["text"].trim() : "";
      if (!text) throw new Error("text is required");
      if (text === "/new") {
        const segment = await runtime.resetSegment("main");
        sendJson(res, 200, { reset: true, action: "reset", segment });
        return;
      }
      const replyToAttentionId =
        typeof body["replyToAttentionId"] === "string" &&
        body["replyToAttentionId"].trim().length > 0
          ? body["replyToAttentionId"].trim()
          : undefined;
      if (replyToAttentionId && !isAttentionId(replyToAttentionId)) {
        throw new HttpApiError(400, `Invalid replyToAttentionId: ${replyToAttentionId}`);
      }
      const settleDiscussReply = async () => {
        if (!replyToAttentionId) return;
        await runtime.applyReplyToAttention(replyToAttentionId, text);
      };
      const provider = typeof body["provider"] === "string" ? body["provider"] : undefined;
      const hasModel = Object.hasOwn(body, "model");
      const model = hasModel && typeof body["model"] === "string" ? body["model"] : undefined;
      const reasoningLevel =
        typeof body["reasoningLevel"] === "string" ? body["reasoningLevel"] : undefined;
      const replyToEntryId =
        typeof body["replyToEntryId"] === "string" && body["replyToEntryId"].trim().length > 0
          ? body["replyToEntryId"].trim()
          : undefined;
      const quotedText =
        typeof body["quotedText"] === "string" && body["quotedText"].trim().length > 0
          ? body["quotedText"].trim().slice(0, 500)
          : undefined;
      let topicId: string | undefined;
      if (
        Object.hasOwn(body, "topicId") &&
        body["topicId"] !== undefined &&
        body["topicId"] !== null
      ) {
        if (typeof body["topicId"] !== "string" || body["topicId"].trim().length === 0) {
          throw new HttpApiError(400, "topicId must be a non-empty string");
        }
        topicId = body["topicId"].trim();
      }
      const attachmentBlobs = Array.isArray(body["attachmentBlobs"])
        ? body["attachmentBlobs"].filter((b): b is BlobHash => isBlobHash(b))
        : undefined;
      const msgOpts = {
        ...(provider !== undefined ? { provider } : {}),
        ...(hasModel ? { model: model ?? "" } : {}),
        ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
        ...(replyToEntryId !== undefined ? { replyToEntryId } : {}),
        ...(quotedText !== undefined ? { quotedText } : {}),
        ...(topicId !== undefined ? { topicId } : {}),
        ...(replyToAttentionId !== undefined ? { replyToAttentionId } : {}),
        ...(attachmentBlobs && attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
      };

      const mode =
        body["mode"] === "immediate" || body["mode"] === "queue" ? body["mode"] : undefined;
      const isAsync = body["async"] === true || url.searchParams.get("async") === "1";

      const triageCtrl = triageControllerFor(runtime);
      const tasksStore = tasksStoreFor(runtime);
      const mainBusy =
        runtime.hasActiveTurn("main") || (tasksStore?.hasUnheldQueuedMessages("main") ?? false);
      const effectiveMainConcurrency = runtime.config.mainConcurrency ?? DEFAULT_MAIN_CONCURRENCY;

      // Check harness availability BEFORE persisting, queueing, or dispatching a human turn
      // in BOTH idle and busy paths, so missing harnesses return a calm 503 instead of `spawn ... ENOENT`.
      {
        const activeMainSeg = store.ledger.getActiveSegment("main");
        const candidateProviderId = (
          provider?.trim() ||
          activeMainSeg?.provider ||
          runtime.config.defaultProvider
        ).trim();
        const candidateAdapter = providers.get(candidateProviderId);
        const candidateHealth = candidateAdapter
          ? normalizeProviderHealth(
              await candidateAdapter
                .health()
                .catch((err) => ({ status: "unavailable" as const, message: String(err) })),
            )
          : null;
        if (!candidateAdapter || candidateHealth?.status === "missing_executable") {
          const otherInstalled: string[] = [];
          await Promise.all(
            providers.list().map(async (p) => {
              const pid = p.id();
              if (pid === candidateProviderId) return;
              const h = normalizeProviderHealth(
                await p.health().catch(() => ({ status: "unavailable" as const })),
              );
              if (h.status !== "missing_executable" && h.status !== "unavailable") {
                otherInstalled.push(pid);
              }
            }),
          );
          if (otherInstalled.length === 0) {
            throw new HttpApiError(
              503,
              "No coding harness was found on this machine. Install Claude Code, Codex, or OpenCode, then run 'fk setup'.",
              "NO_HARNESS_FOUND",
            );
          }
          throw new HttpApiError(
            503,
            `Provider '${candidateProviderId}' is not installed on this machine. Install it, switch to an available provider (${otherInstalled.sort().join(", ")}), or run 'fk setup'.`,
            "PROVIDER_NOT_INSTALLED",
          );
        }
      }

      if (mode === "queue" && tasksStore) {
        const { item } = tasksStore.enqueueMessage("main", {
          text,
          ...msgOpts,
          triageDecision: {
            action: "none" as const,
            decidedAt: new Date().toISOString(),
          },
        });
        await settleDiscussReply();
        sendJson(res, 202, { accepted: true, action: "queued", queued: true, item });
        return;
      }

      if (mainBusy && effectiveMainConcurrency === "fork_and_merge") {
        const { entry, turnId, completion } = await runtime.dispatchConcurrentMainTurn(
          text,
          Object.keys(msgOpts).length > 0 ? msgOpts : undefined,
        );
        await settleDiscussReply();
        if (isAsync) {
          void completion.catch(() => {
            // Runtime already emits `turn_finished` with failure details to WS subscribers.
          });
          sendJson(res, 202, {
            accepted: true,
            action: "concurrent_forked",
            concurrentForked: true,
            entry,
            turnId,
          });
          return;
        }
        const replyEntry = await completion;
        sendJson(res, 200, {
          entry: replyEntry,
          userEntry: entry,
          action: "concurrent_forked",
          concurrentForked: true,
          turnId,
        });
        return;
      }

      if (mainBusy) {
        const triageDecision = {
          action: "none" as const,
          decidedAt: new Date().toISOString(),
        };
        if (triageCtrl) {
          const evalResult = await triageCtrl.evaluateBusyMessage({
            text,
            ...msgOpts,
            forceBusy: true,
          });
          if (evalResult.autoForked) {
            await settleDiscussReply();
            sendJson(res, 200, {
              action: "auto_forked",
              autoForked: true,
              entry: evalResult.autoForked.entry,
              thread: evalResult.autoForked.thread,
              tag: evalResult.autoForked.tag,
              triageDecision: evalResult.triageDecision,
            });
            return;
          }
          if (tasksStore) {
            const { item } = tasksStore.enqueueMessage("main", {
              text,
              ...msgOpts,
              triageDecision: evalResult.triageDecision,
            });
            await settleDiscussReply();
            sendJson(res, 202, { accepted: true, action: "queued", queued: true, item });
            return;
          }
        } else if (tasksStore) {
          const { item } = tasksStore.enqueueMessage("main", {
            text,
            ...msgOpts,
            triageDecision,
          });
          await settleDiscussReply();
          sendJson(res, 202, { accepted: true, action: "queued", queued: true, item });
          return;
        }
      } else if (triageCtrl && triageCtrl.getEffectiveMode() === "auto_fork") {
        const autoForked = await triageCtrl.tryPreDispatchAutoFork({
          text,
          ...msgOpts,
        });
        if (autoForked) {
          await settleDiscussReply();
          sendJson(res, 200, {
            action: "auto_forked",
            autoForked: true,
            entry: autoForked.entry,
            thread: autoForked.thread,
            tag: autoForked.tag,
          });
          return;
        }
      }

      if (isAsync) {
        // Settle Discuss reply ONLY when sendMainMessage succeeds; leave open on rejection.
        void runtime
          .sendMainMessage(text, Object.keys(msgOpts).length > 0 ? msgOpts : undefined)
          .then(
            () => settleDiscussReply(),
            (err) => {
              console.warn(
                "[chat] async Discuss send failed; leaving attention item open:",
                err instanceof Error ? err.message : String(err),
              );
            },
          );
        sendJson(res, 202, { accepted: true, action: "dispatched" });
        return;
      }
      const entry = await runtime.sendMainMessage(
        text,
        Object.keys(msgOpts).length > 0 ? msgOpts : undefined,
      );
      await settleDiscussReply();
      sendJson(res, 200, { entry, action: "dispatched" });
      return;
    }

    const parseQueueOwner = (raw: string | null | undefined): OwnerId => {
      const value = (raw ?? "main").trim() || "main";
      if (value === "main") return "main";
      if (isThreadId(value)) return value;
      throw new HttpApiError(400, `Invalid queue owner: ${value}`);
    };

    if (method === "GET" && pathname === "/api/v1/queue") {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const ownerId = parseQueueOwner(url.searchParams.get("owner"));
      const recentAutoForks = tasksStore.listRecentAutoForks();
      sendJson(res, 200, {
        ownerId,
        items: tasksStore.listQueuedMessages(ownerId),
        ...(recentAutoForks.length > 0 ? { recentAutoForks } : {}),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/queue") {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const body = await readJsonBody(req);
      const ownerId = parseQueueOwner(
        typeof body["ownerId"] === "string"
          ? body["ownerId"]
          : typeof body["owner"] === "string"
            ? body["owner"]
            : "main",
      );
      const text = typeof body["text"] === "string" ? body["text"].trim() : "";
      if (!text) throw new HttpApiError(400, "text is required");
      const provider = typeof body["provider"] === "string" ? body["provider"] : undefined;
      const hasModel = Object.hasOwn(body, "model");
      const model = hasModel && typeof body["model"] === "string" ? body["model"] : undefined;
      const reasoningLevel =
        typeof body["reasoningLevel"] === "string" ? body["reasoningLevel"] : undefined;
      const replyToEntryId =
        typeof body["replyToEntryId"] === "string" && body["replyToEntryId"].trim().length > 0
          ? body["replyToEntryId"].trim()
          : undefined;
      const quotedText =
        typeof body["quotedText"] === "string" && body["quotedText"].trim().length > 0
          ? body["quotedText"].trim().slice(0, 500)
          : undefined;
      const rawBlobs = Array.isArray(body["attachmentBlobs"])
        ? body["attachmentBlobs"]
        : Array.isArray(body["attachments"])
          ? body["attachments"]
          : undefined;
      const attachmentBlobs = rawBlobs
        ? rawBlobs.filter((b): b is BlobHash => isBlobHash(b))
        : undefined;
      const held = body["held"] === true;
      const groupId =
        typeof body["groupId"] === "string" && body["groupId"].trim().length > 0
          ? body["groupId"].trim()
          : undefined;
      let topicId: string | undefined;
      if (
        Object.hasOwn(body, "topicId") &&
        body["topicId"] !== undefined &&
        body["topicId"] !== null
      ) {
        if (typeof body["topicId"] !== "string" || body["topicId"].trim().length === 0) {
          throw new HttpApiError(400, "topicId must be a non-empty string");
        }
        topicId = body["topicId"].trim();
      }
      const out = tasksStore.enqueueMessage(ownerId, {
        text,
        ...(provider !== undefined ? { provider } : {}),
        ...(hasModel ? { model: model ?? "" } : {}),
        ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
        ...(replyToEntryId !== undefined ? { replyToEntryId } : {}),
        ...(quotedText !== undefined ? { quotedText } : {}),
        ...(attachmentBlobs && attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
        ...(held ? { held: true } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(topicId !== undefined ? { topicId } : {}),
      });
      sendJson(res, 200, { item: out.item, items: out.items });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/queue/reorder") {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const body = await readJsonBody(req);
      const rawIds = body["orderedIds"];
      if (!Array.isArray(rawIds) || !rawIds.every((x) => typeof x === "string")) {
        throw new HttpApiError(400, "orderedIds must be an array of strings");
      }
      const explicitOwner =
        typeof body["ownerId"] === "string"
          ? parseQueueOwner(body["ownerId"])
          : typeof body["owner"] === "string"
            ? parseQueueOwner(body["owner"])
            : undefined;
      try {
        const out = tasksStore.reorderQueuedMessages(rawIds, explicitOwner);
        sendJson(res, 200, { ok: true, ownerId: out.ownerId, items: out.items });
      } catch (err) {
        throw new HttpApiError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/queue/group") {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const body = await readJsonBody(req);
      const rawIds = body["ids"];
      if (!Array.isArray(rawIds) || !rawIds.every((x) => typeof x === "string")) {
        throw new HttpApiError(400, "ids must be an array of strings");
      }
      const groupId = typeof body["groupId"] === "string" ? body["groupId"] : undefined;
      try {
        const out = tasksStore.groupQueuedMessages(rawIds, groupId);
        sendJson(res, 200, {
          ok: true,
          ownerId: out.ownerId,
          groupId: out.groupId,
          items: out.items,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpApiError(msg.includes("not found") ? 404 : 400, msg);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/queue/ungroup") {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const body = await readJsonBody(req);
      const id = typeof body["id"] === "string" ? body["id"] : undefined;
      const groupId = typeof body["groupId"] === "string" ? body["groupId"] : undefined;
      const hasOwnerId = Object.hasOwn(body, "ownerId") && body["ownerId"] !== undefined;
      const hasOwner = Object.hasOwn(body, "owner") && body["owner"] !== undefined;
      let ownerId: OwnerId | undefined;
      if (hasOwnerId) {
        if (typeof body["ownerId"] !== "string" || body["ownerId"].trim().length === 0) {
          throw new HttpApiError(400, "ownerId must be a non-empty string");
        }
        ownerId = parseQueueOwner(body["ownerId"]);
      }
      if (hasOwner) {
        if (typeof body["owner"] !== "string" || body["owner"].trim().length === 0) {
          throw new HttpApiError(400, "owner must be a non-empty string");
        }
        const parsedOwner = parseQueueOwner(body["owner"]);
        if (ownerId !== undefined && ownerId !== parsedOwner) {
          throw new HttpApiError(400, "ownerId and owner must match");
        }
        ownerId = parsedOwner;
      }
      try {
        const out = tasksStore.ungroupQueuedMessages({
          ...(id !== undefined ? { id } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          ...(ownerId !== undefined ? { ownerId } : {}),
        });
        if (!out) throw new HttpApiError(404, "Queued item or group not found");
        sendJson(res, 200, { ok: true, ownerId: out.ownerId, items: out.items });
      } catch (err) {
        if (err instanceof HttpApiError) throw err;
        throw new HttpApiError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const queueItemMatch = /^\/api\/v1\/queue\/([^/]+)$/.exec(pathname);
    if ((method === "PATCH" || method === "DELETE") && queueItemMatch) {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const id = decodeURIComponent(queueItemMatch[1]!);
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (!text) throw new HttpApiError(400, "text is required");
        const out = tasksStore.editQueuedMessage(id, text);
        if (!out) throw new HttpApiError(404, `Queued message not found: ${id}`);
        sendJson(res, 200, { item: out.item, items: out.items });
        return;
      }
      const out = tasksStore.deleteQueuedMessage(id);
      if (!out || !out.ok) throw new HttpApiError(404, `Queued message not found: ${id}`);
      sendJson(res, 200, { ok: true, items: out.items });
      return;
    }

    const queueActionMatch = /^\/api\/v1\/queue\/([^/]+)\/(move-up|send-now|fork-now)$/.exec(
      pathname,
    );
    if (method === "POST" && queueActionMatch) {
      const tasksStore = tasksStoreFor(runtime);
      if (!tasksStore) throw new HttpApiError(503, "Tasks extension is not loaded");
      const id = decodeURIComponent(queueActionMatch[1]!);
      const action = queueActionMatch[2]!;
      if (action === "move-up") {
        const out = tasksStore.moveQueuedMessageUp(id);
        if (!out) throw new HttpApiError(404, `Queued message not found: ${id}`);
        sendJson(res, 200, { items: out.items });
        return;
      }
      if (action === "fork-now") {
        const out = await tasksStore.forkQueuedMessageNow(id);
        if (!out) throw new HttpApiError(404, `Queued message not found: ${id}`);
        sendJson(res, 200, { ok: true, thread: out.thread, items: out.items });
        return;
      }
      const out = await tasksStore.sendQueuedMessageNow(id);
      if (!out) throw new HttpApiError(404, `Queued message not found: ${id}`);
      sendJson(res, 200, {
        ok: true,
        dispatched: out.dispatched,
        ...(out.steered !== undefined ? { steered: out.steered } : {}),
        ...(out.batchSize !== undefined ? { batchSize: out.batchSize } : {}),
        items: out.items,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/main/switch") {
      const body = await readJsonBody(req);
      const provider = typeof body["provider"] === "string" ? body["provider"] : "";
      const model = typeof body["model"] === "string" ? body["model"] : undefined;
      const segment = await runtime.switchProvider("main", provider, model);
      sendJson(res, 200, { segment });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/main/reset") {
      const segment = await runtime.resetSegment("main");
      sendJson(res, 200, { segment });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/main/interrupt") {
      const body = await readJsonBody(req);
      const turnIds = parseOptionalTurnIds(body);
      sendJson(
        res,
        200,
        await runtime.interruptOwner(
          "main",
          undefined,
          turnIds !== undefined ? { turnIds } : undefined,
        ),
      );
      return;
    }

    if (method === "GET" && pathname === "/api/v1/threads") {
      const rawStatus = url.searchParams.get("status");
      const statuses = rawStatus
        ? (rawStatus.split(",").filter(Boolean) as ThreadStatus[])
        : undefined;
      const rawParent = url.searchParams.get("parent_id");
      const parentId =
        rawParent === "main" ? "main" : rawParent && isThreadId(rawParent) ? rawParent : undefined;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const threads = store.ledger.listThreads({
        limit,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(statuses !== undefined ? { statuses } : {}),
      });
      sendJson(res, 200, { threads });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/threads/fork") {
      const body = await readJsonBody(req);
      const thread = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        parseForkRequest(body),
      );
      sendJson(res, 200, { thread });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/threads/wait") {
      const body = await readJsonBody(req);
      const rawIds = Array.isArray(body["threadIds"]) ? body["threadIds"] : [];
      const threadIds = rawIds.filter(
        (id): id is ThreadId => typeof id === "string" && isThreadId(id),
      );
      const timeoutMs = typeof body["timeoutMs"] === "number" ? body["timeoutMs"] : 30_000;
      const threads = await runtime.waitForThreads(threadIds, timeoutMs);
      sendJson(res, 200, { threads });
      return;
    }

    const threadMatch = /^\/api\/v1\/threads\/([^/]+)$/.exec(pathname);
    if (method === "GET" && threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1]!);
      const fromEvent = url.searchParams.has("from_event")
        ? Number(url.searchParams.get("from_event"))
        : undefined;
      const limit = url.searchParams.has("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined;
      const detail = (url.searchParams.get("detail") ?? "tools") as "summary" | "tools" | "full";
      const eventId = url.searchParams.has("event_id")
        ? Number(url.searchParams.get("event_id"))
        : undefined;
      const result = await runtime.readThreadFormatted(threadId, {
        detail,
        ...(fromEvent !== undefined ? { fromEvent } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      });
      const subtree =
        !result.external && result.thread
          ? store.ledger.listSubtree(result.thread.rootAncestorId)
          : [];
      sendJson(res, 200, { ...result, subtree });
      return;
    }

    const reviewMatch = /^\/api\/v1\/threads\/([^/]+)\/(review|diff)$/.exec(pathname);
    if (method === "GET" && reviewMatch) {
      const id = decodeURIComponent(reviewMatch[1]!);
      if (!isThreadId(id)) throw new Error(`Invalid thread id: ${id}`);
      sendJson(
        res,
        200,
        reviewMatch[2] === "review"
          ? runtime.getThreadReview(id)
          : runtime.getThreadFileDiff(id, url.searchParams.get("path") ?? ""),
      );
      return;
    }

    const threadActionMatch =
      /^\/api\/v1\/threads\/([^/]+)\/(message|switch|reset|discard|land|close|interrupt|steer)$/.exec(
        pathname,
      );
    if (method === "POST" && threadActionMatch) {
      const rawId = decodeURIComponent(threadActionMatch[1]!);
      if (!isThreadId(rawId)) throw new Error(`Invalid thread id: ${rawId}`);
      const action = threadActionMatch[2]!;
      const body = await readJsonBody(req);

      if (action === "message") {
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (!text) throw new Error("text is required");
        if (text === "/new") {
          const segment = await runtime.resetSegment(rawId);
          sendJson(res, 200, { reset: true, action: "reset", segment });
          return;
        }
        const provider = typeof body["provider"] === "string" ? body["provider"] : undefined;
        const hasModel = Object.hasOwn(body, "model");
        const model = hasModel && typeof body["model"] === "string" ? body["model"] : undefined;
        const reasoningLevel =
          typeof body["reasoningLevel"] === "string" ? body["reasoningLevel"] : undefined;
        const attachmentBlobs = Array.isArray(body["attachmentBlobs"])
          ? body["attachmentBlobs"].filter((b): b is BlobHash => isBlobHash(b))
          : undefined;
        const msgOpts = {
          ...(provider !== undefined ? { provider } : {}),
          ...(hasModel ? { model: model ?? "" } : {}),
          ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
          ...(attachmentBlobs && attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
        };
        const tasksStore = tasksStoreFor(runtime);
        const thread = store.ledger.getThread(rawId);
        const threadBusy =
          Boolean(thread && thread.status !== "landed" && thread.status !== "discarded") &&
          (runtime.listActiveTurns().some((t) => t.ownerId === rawId) ||
            (tasksStore?.hasUnheldQueuedMessages(rawId) ?? false));
        if (threadBusy && tasksStore) {
          const { item } = tasksStore.enqueueMessage(rawId, { text, ...msgOpts });
          sendJson(res, 202, { accepted: true, action: "queued", queued: true, item });
          return;
        }
        const isAsync = body["async"] === true || url.searchParams.get("async") === "1";
        const event = await runtime.sendThreadMessage(
          rawId,
          text,
          msgOpts,
          isAsync ? "async" : "wait",
        );
        if (isAsync) sendJson(res, 202, { accepted: true, action: "dispatched" });
        else sendJson(res, 200, { event, action: "dispatched" });
        return;
      }
      if (action === "switch") {
        const provider = typeof body["provider"] === "string" ? body["provider"] : "";
        const model = typeof body["model"] === "string" ? body["model"] : undefined;
        const segment = await runtime.switchProvider(rawId, provider, model);
        sendJson(res, 200, { segment });
        return;
      }
      if (action === "reset") {
        const segment = await runtime.resetSegment(rawId);
        sendJson(res, 200, { segment });
        return;
      }
      if (action === "interrupt") {
        sendJson(res, 200, await runtime.interruptOwner(rawId));
        return;
      }
      if (action === "steer") {
        const { message, interrupt } = parseSteering(body);
        sendJson(
          res,
          200,
          await runtime.steerThread(
            { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
            rawId,
            message,
            interrupt,
          ),
        );
        return;
      }
      if (action === "discard") {
        const reason = typeof body["reason"] === "string" ? body["reason"] : "Discarded by user";
        const thread = await runtime.discardThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          rawId,
          reason,
          parseRevision(body),
        );
        sendJson(res, 200, { thread });
        return;
      }
      if (action === "close") {
        const summary = body["summary"];
        if (summary !== undefined && typeof summary !== "string")
          throw new Error("Invalid summary");
        const thread = await runtime.closeInteractiveThread(rawId, summary);
        sendJson(res, 200, { thread });
        return;
      }
      if (action === "land") {
        const thread = await runtime.landThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          { threadId: rawId, ...parseLanding(body) },
        );
        sendJson(res, 200, { thread });
        return;
      }
    }

    if (method === "GET" && pathname === "/api/v1/mcp/tools") {
      const tok = runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      try {
        const rpc = await mcp.handleRequest(tok, { jsonrpc: "2.0", id: 1, method: "tools/list" });
        sendJson(res, 200, (rpc.result as Record<string, unknown>) ?? { tools: [] });
      } finally {
        runtime.tokens.revokeToken(tok);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/mcp/call") {
      const body = await readJsonBody(req);
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      if (!name) throw new Error("name is required");
      const args =
        body["arguments"] && typeof body["arguments"] === "object"
          ? (body["arguments"] as Record<string, unknown>)
          : {};
      const tok = runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      try {
        const rpc = await mcp.handleRequest(tok, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        if (rpc.error) {
          sendJson(res, 400, { error: rpc.error.message });
          return;
        }
        const resObj = rpc.result as {
          isError?: boolean;
          content?: { text?: string }[];
          structuredContent?: unknown;
        };
        if (resObj?.isError) {
          sendJson(res, 400, { error: resObj.content?.[0]?.text ?? "MCP tool failed" });
          return;
        }
        sendJson(res, 200, {
          result: resObj?.structuredContent ?? resObj?.content?.[0]?.text ?? resObj,
        });
      } finally {
        runtime.tokens.revokeToken(tok);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/attach") {
      const body = await readJsonBody(req);
      const uri = String(body["uri"] ?? "");
      const provider = String(body["provider"] ?? "");
      const title = String(body["title"] ?? "");
      const summary = String(body["summary"] ?? "");
      if (!uri || !provider || !title) throw new Error("uri, provider, and title are required");
      sendJson(res, 200, runtime.attachExternalSession({ uri, provider, title, summary }));
      return;
    }

    if (method === "GET" && pathname === "/api/v1/approvals") {
      const status = url.searchParams.get("status") as
        | "pending"
        | "approved"
        | "denied"
        | "answered"
        | "expired"
        | "cancelled"
        | null;
      sendJson(res, 200, { approvals: store.ledger.listApprovals(status ?? undefined) });
      return;
    }

    const aprResolveMatch = /^\/api\/v1\/approvals\/([^/]+)\/resolve$/.exec(pathname);
    if (method === "POST" && aprResolveMatch) {
      const id = decodeURIComponent(aprResolveMatch[1]!);
      if (!isApprovalId(id)) throw new HttpApiError(400, `Invalid approval id: ${id}`);
      const body = await readJsonBody(req);
      const response = parseInteractionResponse(body);
      const approval = await runtime.resolveInteraction(id, response);
      sendJson(res, 200, { approval });
      return;
    }

    const aprDecisionMatch = /^\/api\/v1\/approvals\/([^/]+)\/(approve|deny)$/.exec(pathname);
    if (method === "POST" && aprDecisionMatch) {
      const id = decodeURIComponent(aprDecisionMatch[1]!);
      if (!isApprovalId(id)) throw new Error(`Invalid approval id: ${id}`);
      const action = aprDecisionMatch[2]!;
      const body = await readJsonBody(req);
      const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
      const decision =
        action === "deny"
          ? "deny"
          : body["decision"] === "allow_session"
            ? "allow_session"
            : "allow";
      const approval = await runtime.resolveInteraction(id, {
        kind: "approval",
        decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      sendJson(res, 200, { approval });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/files") {
      const rawPath = url.searchParams.get("path");
      const result = await readHostFile(rawPath, {
        dataDir: store.dataDir,
        lookupPageByPath: async ({ relPath, absolutePath }) => {
          const pagesDir = path.resolve(store.dataDir, "pages");
          if (!fs.existsSync(pagesDir)) return null;
          const page = await pagesStoreFor(runtime).pagesRead({ path: relPath });
          if (path.resolve(page.absolutePath) === absolutePath || page.relPath === relPath) {
            return { id: page.id, title: page.title };
          }
          return null;
        },
        lookupDesignBySlugOrId: async (slugOrId) => {
          const designsDir = path.resolve(store.dataDir, "designs");
          if (!fs.existsSync(designsDir)) return null;
          const design = await designsStoreFor(runtime).designsRead(
            isDesignId(slugOrId) ? { id: slugOrId } : { slug: slugOrId },
          );
          return { id: design.id };
        },
      });
      sendJson(res, result.status, result.body);
      return;
    }

    if (method === "PUT" && pathname === "/api/v1/files") {
      const body = await readJsonBody(req, 16 * 1024 * 1024);
      const result = writeHostFile(body);
      sendJson(res, result.status, result.body);
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/v1/pages/")) {
      const rawOperation = pathname.slice("/api/v1/pages/".length);
      const operation = rawOperation === "create" ? "pagesCreate" : rawOperation;
      try {
        const rawInput = await readJsonBody(req, 16 * 1024 * 1024);
        const input =
          operation === "pagesCreate" &&
          rawInput["topic_id"] !== undefined &&
          rawInput["topicId"] === undefined
            ? (() => {
                const { topic_id, ...rest } = rawInput;
                return { ...rest, topicId: topic_id };
              })()
            : rawInput;
        sendJson(res, 200, await dispatchPage(pagesClient(runtime), operation, input));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: error.message }, { Connection: "close" });
        } else if (error instanceof PageConflictError) {
          sendJson(res, 409, { error: error.message, latestRev: error.latestRev });
        } else {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/designs") {
      const filter: DesignFilter = {};
      const query = url.searchParams.get("query");
      const threadId = url.searchParams.get("threadId") ?? url.searchParams.get("thread_id");
      const rootThreadId =
        url.searchParams.get("rootThreadId") ?? url.searchParams.get("root_thread_id");
      const status = url.searchParams.get("status");
      const pinned = url.searchParams.get("pinned");
      const limit = url.searchParams.get("limit");
      if (query) filter.query = query;
      if (threadId) filter.threadId = threadId;
      if (rootThreadId) filter.rootThreadId = rootThreadId;
      if (status === "active" || status === "archived") filter.status = status;
      if (pinned === "true" || pinned === "1") filter.pinned = true;
      else if (pinned === "false" || pinned === "0") filter.pinned = false;
      if (limit) {
        const n = Number(limit);
        if (Number.isSafeInteger(n) && n >= 1) filter.limit = n;
      }
      const designs = await designsStoreFor(runtime).designsList(filter);
      sendJson(res, 200, { designs });
      return;
    }

    const designThumbMatch = /^\/api\/v1\/designs\/([^/]+)\/thumbnail$/.exec(pathname);
    if (method === "GET" && designThumbMatch) {
      const id = decodeURIComponent(designThumbMatch[1]!);
      if (!isDesignId(id)) {
        sendJson(res, 400, { error: "Invalid design id" });
        return;
      }
      const thumb = designThumbnailsFor(runtime).readThumbnail(id);
      if (!thumb) {
        sendJson(res, 404, { error: "Design thumbnail not available" });
        return;
      }
      const etag = `"${thumb.meta.thumbnailRev}"`;
      const requestedRev = url.searchParams.get("v");
      const cacheControl =
        requestedRev === thumb.meta.thumbnailRev
          ? "private, max-age=31536000, immutable"
          : "private, no-cache";
      const ifNoneMatch = req.headers["if-none-match"];
      const matchesEtag =
        typeof ifNoneMatch === "string" &&
        ifNoneMatch
          .split(",")
          .map((part) => part.trim())
          .some((part) => part === "*" || part === etag || part === `W/${etag}`);
      const commonHeaders = {
        ETag: etag,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
        "X-Design-Thumbnail-Rev": thumb.meta.thumbnailRev,
        "X-Design-Thumbnail-Screen": thumb.meta.screenId,
      };
      if (matchesEtag) {
        res.writeHead(304, commonHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...commonHeaders,
        "Content-Type": thumb.meta.contentType,
        "Content-Length": String(thumb.buffer.byteLength),
      });
      res.end(thumb.buffer);
      return;
    }

    const designReadMatch = /^\/api\/v1\/designs\/([^/]+)$/.exec(pathname);
    if (method === "GET" && designReadMatch) {
      const idOrSlug = decodeURIComponent(designReadMatch[1]!);
      try {
        const detail = await designsStoreFor(runtime).designsRead(
          isDesignId(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug },
          true,
        );
        sendJson(res, 200, detail);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const status = msg.includes("not found") ? 404 : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    const designBoardMatch = /^\/api\/v1\/designs\/([^/]+)\/board$/.exec(pathname);
    if (method === "POST" && designBoardMatch) {
      const designId = decodeURIComponent(designBoardMatch[1]!);
      try {
        const input = await readJsonBody(req, 16 * 1024 * 1024);
        sendJson(res, 200, await dispatchDesign(runtime, "board", { ...input, designId }));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: error.message }, { Connection: "close" });
          return;
        }
        if (error instanceof DesignConflictError) {
          sendJson(res, 409, { error: error.message, latestRev: error.latestRev });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        const isTooLarge = msg.includes("exceeds") && msg.includes("limit");
        const status = isTooLarge
          ? 413
          : msg.includes("not found") || msg.includes("Unknown design")
            ? 404
            : 400;
        sendJson(res, status, { error: msg }, isTooLarge ? { Connection: "close" } : undefined);
      }
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/v1/designs/")) {
      const operation = pathname.slice("/api/v1/designs/".length);
      try {
        const input = await readJsonBody(req, 16 * 1024 * 1024);
        sendJson(res, 200, await dispatchDesign(runtime, operation, input));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: error.message }, { Connection: "close" });
          return;
        }
        if (error instanceof DesignConflictError) {
          sendJson(res, 409, { error: error.message, latestRev: error.latestRev });
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        const isTooLarge = msg.includes("exceeds") && msg.includes("limit");
        const status = isTooLarge
          ? 413
          : msg.includes("not found") || msg.includes("Unknown design")
            ? 404
            : 400;
        sendJson(res, status, { error: msg }, isTooLarge ? { Connection: "close" } : undefined);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/v1/reviews/send") {
      const body = await readJsonBody(req);
      type ReviewItemInput = {
        artifactKind: "page" | "design";
        artifactId: string;
        commentIds?: string[];
      };
      let rawItems: ReviewItemInput[];
      if (Array.isArray(body["items"])) {
        rawItems = body["items"].map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new HttpApiError(400, "Invalid review item", "INVALID_REVIEW_REQUEST");
          }
          const rec = entry as Record<string, unknown>;
          const kind = rec["artifactKind"];
          const id = rec["artifactId"];
          if ((kind !== "page" && kind !== "design") || typeof id !== "string" || !id.trim()) {
            throw new HttpApiError(
              400,
              "Each review item requires artifactKind ('page'|'design') and artifactId",
              "INVALID_REVIEW_REQUEST",
            );
          }
          const cids = rec["commentIds"];
          if (
            cids !== undefined &&
            (!Array.isArray(cids) ||
              cids.length === 0 ||
              !cids.every((x) => typeof x === "string" && x.trim().length > 0))
          ) {
            throw new HttpApiError(
              400,
              "commentIds must be a non-empty array of comment ID strings",
              "INVALID_COMMENT_IDS",
            );
          }
          return {
            artifactKind: kind,
            artifactId: id.trim(),
            ...(cids !== undefined ? { commentIds: (cids as string[]).map((x) => x.trim()) } : {}),
          };
        });
      } else {
        const kind = body["artifactKind"];
        const id = body["artifactId"];
        if ((kind !== "page" && kind !== "design") || typeof id !== "string" || !id.trim()) {
          throw new HttpApiError(
            400,
            "Provide items[] or single-artifact artifactKind and artifactId",
            "INVALID_REVIEW_REQUEST",
          );
        }
        const cids = body["commentIds"];
        if (
          cids !== undefined &&
          (!Array.isArray(cids) ||
            cids.length === 0 ||
            !cids.every((x) => typeof x === "string" && x.trim().length > 0))
        ) {
          throw new HttpApiError(
            400,
            "commentIds must be a non-empty array of comment ID strings",
            "INVALID_COMMENT_IDS",
          );
        }
        rawItems = [
          {
            artifactKind: kind,
            artifactId: id.trim(),
            ...(cids !== undefined ? { commentIds: (cids as string[]).map((x) => x.trim()) } : {}),
          },
        ];
      }
      if (rawItems.length === 0) {
        throw new HttpApiError(
          400,
          "At least one review item is required",
          "INVALID_REVIEW_REQUEST",
        );
      }

      const rawBatchId = body["reviewBatchId"];
      if (rawBatchId !== undefined) {
        if (
          typeof rawBatchId !== "string" ||
          !/^rev_[A-Za-z0-9_-]{6,64}$/.test(rawBatchId.trim())
        ) {
          throw new HttpApiError(400, "Invalid reviewBatchId", "INVALID_REVIEW_BATCH_ID");
        }
      }
      const reviewBatchId =
        typeof rawBatchId === "string" ? rawBatchId.trim() : "rev_" + generateUlid();

      // Idempotent retry for an already delivered review batch.
      const priorReceipt = reviewBatches.get(reviewBatchId);
      if (priorReceipt) {
        sendJson(res, 200, priorReceipt);
        return;
      }
      if (!reviewBatches.tryStart(reviewBatchId)) {
        throw new HttpApiError(
          409,
          `Review batch ${reviewBatchId} is already in flight`,
          "REVIEW_BATCH_IN_FLIGHT",
          { reviewBatchId },
        );
      }

      const pStore = pagesStoreFor(runtime);
      const dStore = designsStoreFor(runtime);
      const sentAt = new Date().toISOString();
      const summary = typeof body["summary"] === "string" ? body["summary"].trim() : "";
      const requestedThreadId =
        typeof body["targetThreadId"] === "string" && body["targetThreadId"].trim()
          ? body["targetThreadId"].trim()
          : undefined;

      const resolvedPlan: Array<
        | { kind: "page"; artifactId: string; commentIds: string[]; threadId: string }
        | { kind: "design"; artifactId: string; commentIds: string[]; threadId: string }
      > = [];

      const pageRollbacks: PageCommentSendRollback[] = [];
      const designRollbacks: DesignCommentSendRollback[] = [];

      const revertBatch = async () => {
        if (pageRollbacks.length > 0) {
          await pStore.pagesRevertCommentsBatch(reviewBatchId, pageRollbacks).catch(() => {});
        }
        if (designRollbacks.length > 0) {
          await dStore.designsRevertCommentsBatch(reviewBatchId, designRollbacks).catch(() => {});
        }
        reviewBatches.forget(reviewBatchId);
      };

      try {
        // Phase 1: Validate all artifacts & explicit commentIds BEFORE mutating any state.
        for (const item of rawItems) {
          if (item.artifactKind === "page") {
            let page: Awaited<ReturnType<typeof pStore.pagesRead>>;
            try {
              page = await pStore.pagesRead({ id: item.artifactId }, true);
            } catch {
              throw new HttpApiError(
                404,
                `Page not found: ${item.artifactId}`,
                "ARTIFACT_NOT_FOUND",
                { artifactKind: "page", artifactId: item.artifactId },
              );
            }
            const allComments = await pStore.pagesComments({ pageId: item.artifactId });
            const byId = new Map(allComments.map((c) => [c.id, c]));
            let ids: string[];
            if (item.commentIds !== undefined) {
              const unique = [...new Set(item.commentIds)];
              const missing = unique.filter((cid) => !byId.has(cid));
              if (missing.length > 0) {
                throw new HttpApiError(
                  404,
                  `Comment not found on page ${item.artifactId}: ${missing.join(", ")}`,
                  "COMMENT_NOT_FOUND",
                  { artifactKind: "page", artifactId: item.artifactId, missingCommentIds: missing },
                );
              }
              ids = unique;
            } else {
              ids = allComments.filter((c) => c.state === "draft").map((c) => c.id);
            }
            resolvedPlan.push({
              kind: "page",
              artifactId: item.artifactId,
              commentIds: ids,
              threadId: page.threadId,
            });
          } else {
            let design: Awaited<ReturnType<typeof dStore.designsRead>>;
            try {
              design = await dStore.designsRead({ id: item.artifactId }, true);
            } catch {
              throw new HttpApiError(
                404,
                `Design not found: ${item.artifactId}`,
                "ARTIFACT_NOT_FOUND",
                { artifactKind: "design", artifactId: item.artifactId },
              );
            }
            const allComments = await dStore.designsComments({ designId: item.artifactId });
            const byId = new Map(allComments.map((c) => [c.id, c]));
            let ids: string[];
            if (item.commentIds !== undefined) {
              const unique = [...new Set(item.commentIds)];
              const missing = unique.filter((cid) => !byId.has(cid));
              if (missing.length > 0) {
                throw new HttpApiError(
                  404,
                  `Comment not found on design ${item.artifactId}: ${missing.join(", ")}`,
                  "COMMENT_NOT_FOUND",
                  {
                    artifactKind: "design",
                    artifactId: item.artifactId,
                    missingCommentIds: missing,
                  },
                );
              }
              ids = unique;
            } else {
              ids = allComments.filter((c) => c.state === "draft").map((c) => c.id);
            }
            resolvedPlan.push({
              kind: "design",
              artifactId: item.artifactId,
              commentIds: ids,
              threadId: design.threadId,
            });
          }
        }

        const sections: string[] = [];
        const sentCommentIds: string[] = [];
        let sentCount = 0;
        let hasPages = false;
        let hasDesigns = false;

        // Phase 2: Mark comments sent under each store lock with surgical rollback metadata.
        for (const step of resolvedPlan) {
          if (step.commentIds.length === 0) continue;
          if (step.kind === "page") {
            const marked = await pStore.pagesMarkCommentsSent({
              pageId: step.artifactId,
              commentIds: step.commentIds,
              reviewBatchId,
              sentAt,
            });
            pageRollbacks.push(...marked.rollbacks);
            if (marked.comments.length > 0) {
              hasPages = true;
              sentCount += marked.comments.length;
              sentCommentIds.push(...marked.comments.map((c) => c.id));
              sections.push(
                [
                  `## Page: ${marked.page.title} (${marked.page.id}, rev ${marked.page.rev.slice(0, 12)})`,
                  ...marked.comments.map(formatPageCommentForReview),
                ].join("\n\n"),
              );
            }
          } else {
            const marked = await dStore.designsMarkCommentsSent({
              designId: step.artifactId,
              commentIds: step.commentIds,
              reviewBatchId,
              sentAt,
            });
            designRollbacks.push(...marked.rollbacks);
            if (marked.comments.length > 0) {
              hasDesigns = true;
              sentCount += marked.comments.length;
              sentCommentIds.push(...marked.comments.map((c) => c.id));
              sections.push(
                [
                  `## Design: ${marked.design.title} (${marked.design.id}, rev ${marked.design.rev.slice(0, 12)})`,
                  ...marked.comments.map(formatDesignCommentForReview),
                ].join("\n\n"),
              );
            }
          }
        }

        if (sentCount === 0) {
          throw new HttpApiError(
            400,
            "No draft or open comments selected to send",
            "NO_SENDABLE_COMMENTS",
          );
        }

        const candidateThreadId = requestedThreadId ?? resolvedPlan[0]?.threadId ?? "main";
        let resolvedTargetId: "main" | ThreadId = "main";
        let fallbackToMain = false;
        if (candidateThreadId !== "main") {
          const thread = isThreadId(candidateThreadId)
            ? store.ledger.getThread(candidateThreadId)
            : null;
          if (
            thread &&
            !thread.sealedAt &&
            thread.status !== "landed" &&
            thread.status !== "discarded" &&
            !runtime.isScheduledReflection(thread)
          ) {
            resolvedTargetId = thread.id;
          } else {
            resolvedTargetId = "main";
            fallbackToMain = true;
          }
        }

        const toolHints: string[] = [];
        if (hasPages) {
          toolHints.push(
            "Use pages_read, pages_edit, pages_comment_reply, and pages_comment_resolve for Page feedback.",
          );
        }
        if (hasDesigns) {
          toolHints.push(
            "Use designs_read, designs_write_screen, designs_comment_reply, and designs_comment_resolve for Design feedback.",
          );
        }

        const message = [
          `Review feedback (${reviewBatchId}, ${sentCount} comment${sentCount === 1 ? "" : "s"}). ${toolHints.join(" ")}`,
          ...(summary ? [`Summary: ${summary}`] : []),
          ...sections,
        ].join("\n\n");

        const receipt: ReviewReceipt = {
          ok: true,
          reviewBatchId,
          targetThreadId: resolvedTargetId,
          sentCount,
          sentCommentIds,
          fallbackToMain,
        };

        // Phase 3: Deliver to Main or Target Thread without swallowing failures.
        const isAsync = body["async"] === true || url.searchParams.get("async") === "1";
        try {
          if (resolvedTargetId === "main") {
            if (isAsync) {
              const delivery = runtime.sendMainMessage(message);
              reviewBatches.record(receipt);
              void delivery.catch(async () => {
                await revertBatch();
              });
            } else {
              await runtime.sendMainMessage(message);
              reviewBatches.record(receipt);
            }
          } else {
            await runtime.sendThreadMessage(resolvedTargetId, message, undefined, "async");
            reviewBatches.record(receipt);
          }
        } catch (deliveryErr) {
          const msg = deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr);
          throw new HttpApiError(502, `Review delivery failed: ${msg}`, "DELIVERY_FAILED", {
            reviewBatchId,
          });
        }

        reviewBatches.finish(reviewBatchId);
        sendJson(res, 200, receipt);
      } catch (err) {
        await revertBatch();
        reviewBatches.finish(reviewBatchId);
        throw err;
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/library") {
      const query = url.searchParams.get("query") ?? url.searchParams.get("q") ?? undefined;
      const rawStatus = url.searchParams.get("status");
      const status = rawStatus === "active" || rawStatus === "archived" ? rawStatus : undefined;
      const rawKind = url.searchParams.get("kind") ?? "all";
      const pinnedParam = url.searchParams.get("pinned");
      const pinned = pinnedParam === "1" || pinnedParam === "true" ? true : undefined;
      const threadId = url.searchParams.get("thread_id") ?? undefined;
      const topicId = url.searchParams.get("topic_id") ?? undefined;

      const pStore = pagesStoreFor(runtime);
      const dStore = designsStoreFor(runtime);

      type TopicSummary = {
        id: string;
        title: string;
        status: string;
        summary: string;
        nextAction: string | null;
        threadIds: string[];
        pageIds: string[];
        designIds: string[];
        updatedAt: string;
      };
      let topics: TopicSummary[] = [];
      try {
        const topicRes = await extensions.invokeAction("topics", "list", {
          include_closed: url.searchParams.get("include_closed") === "1",
        });
        const rawTopics = (topicRes.data as { topics?: TopicSummary[] } | undefined)?.topics;
        if (Array.isArray(rawTopics)) topics = rawTopics;
      } catch {
        topics = [];
      }

      const pageTopicMap = new Map<string, string[]>();
      const designTopicMap = new Map<string, string[]>();
      for (const topic of topics) {
        for (const pid of topic.pageIds ?? []) {
          const list = pageTopicMap.get(pid) ?? [];
          list.push(topic.id);
          pageTopicMap.set(pid, list);
        }
        for (const did of topic.designIds ?? []) {
          const list = designTopicMap.get(did) ?? [];
          list.push(topic.id);
          designTopicMap.set(did, list);
        }
      }

      const rawPages =
        rawKind === "design"
          ? []
          : await pStore.pagesList({
              ...(query !== undefined ? { query } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(pinned !== undefined ? { pinned } : {}),
              ...(threadId !== undefined ? { threadId } : {}),
            });
      const rawDesigns =
        rawKind === "page"
          ? []
          : await dStore.designsList({
              ...(query !== undefined ? { query } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(pinned !== undefined ? { pinned } : {}),
              ...(threadId !== undefined ? { threadId } : {}),
            });

      const pages = await Promise.all(
        rawPages
          .filter((p) => !topicId || (pageTopicMap.get(p.id)?.includes(topicId) ?? false))
          .map(async (p) => {
            const comments = await pStore.pagesComments({ pageId: p.id });
            const hasAgentReply = comments.some(
              (c) => c.state !== "resolved" && c.replies.some((r) => r.author !== "human"),
            );
            const draftCount = p.draftCommentCount ?? 0;
            const openCount = p.openCommentCount;
            return {
              ...p,
              artifactKind: "page" as const,
              topicIds: pageTopicMap.get(p.id) ?? [],
              draftCommentCount: draftCount,
              draftCount,
              openCount,
              hasAgentReply,
            };
          }),
      );

      const designs = await Promise.all(
        rawDesigns
          .filter((d) => !topicId || (designTopicMap.get(d.id)?.includes(topicId) ?? false))
          .map(async (d) => {
            const comments = await dStore.designsComments({ designId: d.id });
            const hasAgentReply = comments.some(
              (c) => c.state !== "resolved" && c.replies.some((r) => r.author !== "human"),
            );
            const draftCount = d.draftCommentCount;
            const openCount = d.openCommentCount;
            return {
              ...d,
              artifactKind: "design" as const,
              topicIds: designTopicMap.get(d.id) ?? [],
              draftCount,
              openCount,
              hasAgentReply,
            };
          }),
      );

      const items = [
        ...pages.map((p) => ({
          artifactKind: "page" as const,
          id: p.id,
          title: p.title,
          kind: p.kind,
          status: p.status,
          pinned: p.pinned,
          threadId: p.threadId,
          rootThreadId: p.rootThreadId,
          wikiPaths: p.wikiPaths,
          topicIds: p.topicIds,
          draftCount: p.draftCount,
          openCount: p.openCount,
          hasAgentReply: p.hasAgentReply,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
          page: p,
        })),
        ...designs.map((d) => ({
          artifactKind: "design" as const,
          id: d.id,
          title: d.title,
          status: d.status,
          pinned: d.pinned,
          threadId: d.threadId,
          rootThreadId: d.rootThreadId,
          wikiPaths: d.wikiPaths,
          topicIds: d.topicIds,
          draftCount: d.draftCount,
          openCount: d.openCount,
          hasAgentReply: d.hasAgentReply,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          design: d,
        })),
      ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));

      const draftCount = items.reduce((sum, item) => sum + item.draftCount, 0);
      const openCount = items.reduce((sum, item) => sum + item.openCount, 0);

      sendJson(res, 200, {
        pages,
        designs,
        topics,
        items,
        draftCount,
        openCount,
        counts: {
          totalPages: pages.length,
          totalDesigns: designs.length,
          draftCount,
          openCount,
        },
      });
      return;
    }

    if (await themeHandler.handle(method, pathname, url, req, res)) {
      return;
    }
    if (await transcriptionHandler.handle(method, pathname, url, req, res)) {
      return;
    }

    if (method === "GET" && pathname === "/api/v1/skills") {
      const skills = runtime
        .listInstalledSkills()
        .map(({ slug, title, summary, source, path: skillPath }) => ({
          slug,
          title,
          summary,
          source,
          path: skillPath,
        }));
      sendJson(res, 200, { skills, skillDirs: runtime.getSkillDirs() });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/wiki/tree") {
      const prefix = url.searchParams.get("prefix") ?? undefined;
      const usageMap = wikiCullStoreFor(runtime)?.getUsageMap() ?? {};
      sendJson(res, 200, {
        wikiCommit: wiki.getHeadCommit(),
        entries: wiki.buildTreeMap(prefix).map((e) => ({
          ...e,
          usage: usageMap[e.path] ?? {
            path: e.path,
            reads: 0,
            mounts: 0,
            hints: 0,
            totalHits: 0,
            lastUsedAt: null,
            lastKind: null,
          },
        })),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/wiki/usage") {
      const cullStore = wikiCullStoreFor(runtime);
      if (!cullStore) {
        throw new HttpApiError(503, "Wiki usage telemetry extension is not loaded");
      }
      const zeroOnly =
        url.searchParams.get("zero_hits") === "1" || url.searchParams.get("zero_hits") === "true";
      const rows = zeroOnly
        ? cullStore.listUsage().filter((r) => r.path !== "/root.md" && r.totalHits === 0)
        : cullStore.listUsage();
      sendJson(res, 200, { count: rows.length, rows });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/wiki/usage") {
      const cullStore = wikiCullStoreFor(runtime);
      if (!cullStore) {
        throw new HttpApiError(503, "Wiki usage telemetry extension is not loaded");
      }
      const body = await readJsonBody(req);
      const wikiPath = typeof body["path"] === "string" ? body["path"].trim() : "";
      const kind =
        body["kind"] === "read" || body["kind"] === "mount" || body["kind"] === "hint"
          ? body["kind"]
          : "read";
      if (!wikiPath) throw new HttpApiError(400, "path is required");
      cullStore.recordUsage(wikiPath, kind);
      sendJson(res, 200, { ok: true, usage: cullStore.getUsageMap()[wikiPath] ?? null });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/wiki/cull") {
      const cullStore = wikiCullStoreFor(runtime);
      if (!cullStore) {
        throw new HttpApiError(503, "Wiki cull extension is not loaded");
      }
      const limit = Number(url.searchParams.get("limit") ?? 20);
      sendJson(res, 200, {
        batches: cullStore.listBatches(Number.isFinite(limit) ? limit : 20),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/wiki/cull") {
      const cullStore = wikiCullStoreFor(runtime);
      if (!cullStore) {
        throw new HttpApiError(503, "Wiki cull extension is not loaded");
      }
      const body = await readJsonBody(req);
      const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
      const result = await cullStore.triggerCullRun(reason ? { reason } : undefined);
      sendJson(res, 200, result);
      return;
    }

    const wikiCullMatch = /^\/api\/v1\/wiki\/cull\/([^/]+)\/(apply|dismiss)$/.exec(pathname);
    if (method === "POST" && wikiCullMatch) {
      const cullStore = wikiCullStoreFor(runtime);
      if (!cullStore) {
        throw new HttpApiError(503, "Wiki cull extension is not loaded");
      }
      const batchId = decodeURIComponent(wikiCullMatch[1]!);
      const action = wikiCullMatch[2]!;
      if (action === "apply") {
        try {
          const result = cullStore.applyBatch(batchId, { skipApprovalSync: true });
          await cullStore.resolveLinkedApprovals(batchId, "applied");
          sendJson(res, 200, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("not found")) throw new HttpApiError(404, msg, "NOT_FOUND");
          if (msg.includes("cannot be applied")) throw new HttpApiError(409, msg, "CONFLICT");
          throw err;
        }
      } else {
        try {
          const batch = cullStore.dismissBatch(batchId, { skipApprovalSync: true });
          if (!batch) throw new HttpApiError(404, `Cull batch not found: ${batchId}`, "NOT_FOUND");
          await cullStore.resolveLinkedApprovals(batchId, "dismissed");
          sendJson(res, 200, { batch });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("cannot be dismissed")) throw new HttpApiError(409, msg, "CONFLICT");
          throw err;
        }
      }
      return;
    }

    if (method === "GET" && pathname === "/api/v1/wiki/node") {
      const wikiPath = url.searchParams.get("path") ?? "/root.md";
      const node = wiki.readNode(wikiPath);
      if (!node) throw new HttpApiError(404, `Wiki node not found: ${wikiPath}`, "NOT_FOUND");
      sendJson(res, 200, { wikiCommit: wiki.getHeadCommit(), node });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/wiki/node") {
      const body = await readJsonBody(req);
      const wikiPath = typeof body["path"] === "string" ? body["path"].trim() : "";
      const content = typeof body["content"] === "string" ? body["content"] : "";
      const reason =
        typeof body["reason"] === "string" ? body["reason"] : "Edited directly by human";
      if (!wikiPath) throw new Error("path is required");
      const committed = runtime.writeWikiNodeHuman(wikiPath, content, reason);
      const node = wiki.readNode(committed.path);
      if (!node) throw new Error(`Wiki node missing after write: ${committed.path}`);
      sendJson(res, 200, {
        gitCommit: committed.gitCommit,
        node: {
          path: node.path,
          raw: node.raw,
          title: node.frontmatter.title,
          summary: node.frontmatter.summary,
        },
      });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/blobs") {
      const body = await readJsonBody(req, 16 * 1024 * 1024);
      const contentBase64 = typeof body["contentBase64"] === "string" ? body["contentBase64"] : "";
      if (!contentBase64) throw new HttpApiError(400, "contentBase64 is required");
      const { buffer: rawBuf } = decodeStrictBase64(contentBase64, {
        maxDecodedBytes: 12 * 1024 * 1024,
        fieldName: "contentBase64",
        rejectEmpty: true,
      });
      const put = store.blobs.put(rawBuf);
      const hex = put.blobHash.slice("sha256:".length);
      const blobPath = path.join(store.dataDir, "blobs", hex.slice(0, 2), hex);
      sendJson(res, 200, {
        hash: put.blobHash,
        sizeBytes: put.bytes,
        path: blobPath,
      });
      return;
    }

    const blobGetMatch = /^\/api\/v1\/blobs\/([^/]+)$/.exec(pathname);
    if ((method === "GET" || method === "HEAD") && blobGetMatch) {
      const rawHash = decodeURIComponent(blobGetMatch[1]!);
      if (!isBlobHash(rawHash)) {
        sendJson(res, 400, { error: "Invalid blob hash" });
        return;
      }
      const data = store.blobs.get(rawHash);
      if (!data) {
        sendJson(res, 404, { error: "Blob not found" });
        return;
      }
      const contentType = sniffBlobContentType(data);
      const baseHeaders: Record<string, string> = {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        ...(contentType === "image/svg+xml"
          ? { "Content-Security-Policy": "default-src 'none'; sandbox" }
          : {}),
      };
      const rangeHeader =
        typeof req.headers.range === "string" ? req.headers.range.trim() : undefined;
      if (rangeHeader) {
        const parsedRange = parseByteRange(rangeHeader, data.byteLength);
        if (parsedRange.kind === "unsatisfiable") {
          res.writeHead(416, {
            ...baseHeaders,
            "Content-Range": `bytes */${data.byteLength}`,
            "Content-Length": "0",
          });
          res.end();
          return;
        }
        const chunk = data.subarray(parsedRange.start, parsedRange.end + 1);
        res.writeHead(206, {
          ...baseHeaders,
          "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${data.byteLength}`,
          "Content-Length": String(chunk.byteLength),
        });
        res.end(method === "HEAD" ? undefined : chunk);
        return;
      }
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Length": String(data.byteLength),
      });
      res.end(method === "HEAD" ? undefined : data);
      return;
    }

    if (method === "GET" && pathname === "/api/v1/wiki/proposals") {
      const status = url.searchParams.get("status") as "pending" | "approved" | "rejected" | null;
      sendJson(res, 200, { proposals: store.ledger.listWikiProposals(status ?? undefined) });
      return;
    }

    const wikiPropMatch = /^\/api\/v1\/wiki\/proposals\/([^/]+)\/(approve|reject)$/.exec(pathname);
    if (method === "POST" && wikiPropMatch) {
      const id = decodeURIComponent(wikiPropMatch[1]!);
      if (!isProposalId(id)) throw new Error(`Invalid proposal id: ${id}`);
      const action = wikiPropMatch[2]!;
      if (action === "approve") {
        sendJson(res, 200, runtime.approveWikiProposal(id));
      } else {
        const body = await readJsonBody(req);
        const reason = typeof body["reason"] === "string" ? body["reason"] : "Rejected by user";
        sendJson(res, 200, { proposal: runtime.rejectWikiProposal(id, reason) });
      }
      return;
    }

    // Push notification device registration & test endpoints (delegated to `push-notifications` extension)
    if (pathname === "/api/v1/push/devices" && method === "GET") {
      const result = await extensions.invokeAction("push-notifications", "device_list", {});
      sendJson(res, 200, result.data ?? result);
      return;
    }

    if (pathname === "/api/v1/push/devices" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await extensions.invokeAction("push-notifications", "device_register", body);
      const data =
        result.data && typeof result.data === "object"
          ? (result.data as Record<string, unknown>)
          : undefined;
      if (!result.ok) {
        const status = typeof data?.["status"] === "number" ? data["status"] : 400;
        sendJson(res, status, {
          ok: false,
          error:
            typeof data?.["error"] === "string"
              ? data["error"]
              : (result.message ?? "Invalid push device registration"),
        });
        return;
      }
      sendJson(res, 200, data ?? result);
      return;
    }

    const pushDeviceDeleteMatch = /^\/api\/v1\/push\/devices\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && pushDeviceDeleteMatch) {
      let token: string;
      try {
        token = decodeURIComponent(pushDeviceDeleteMatch[1]!);
      } catch {
        throw new HttpApiError(400, "Invalid device token encoding");
      }
      const result = await extensions.invokeAction("push-notifications", "device_delete", {
        token,
      });
      const data =
        result.data && typeof result.data === "object"
          ? (result.data as Record<string, unknown>)
          : undefined;
      if (!result.ok) {
        const status = typeof data?.["status"] === "number" ? data["status"] : 404;
        sendJson(res, status, {
          ok: false,
          error:
            typeof data?.["error"] === "string"
              ? data["error"]
              : (result.message ?? "Device not found"),
        });
        return;
      }
      sendJson(res, 200, data ?? result);
      return;
    }

    if (pathname === "/api/v1/push/test" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await extensions.invokeAction("push-notifications", "device_test", body);
      const data =
        result.data && typeof result.data === "object"
          ? (result.data as Record<string, unknown>)
          : undefined;
      if (!result.ok) {
        const status = typeof data?.["status"] === "number" ? data["status"] : 400;
        sendJson(res, status, {
          ok: false,
          delivered: 0,
          results: [],
          error:
            typeof data?.["error"] === "string"
              ? data["error"]
              : (result.message ?? "Push test failed"),
        });
        return;
      }
      sendJson(res, 200, data ?? result);
      return;
    }

    // Extension framework endpoints (lifecycle, contributions, CSP web panels, views, actions, commands, custom routes)
    if (
      await handleExtensionManagementRoutes(
        {
          dataDir: config.dataDir,
          extensions,
          runtime,
          settings,
          externalLoadErrors,
          loadedUserExtensionIds,
        },
        method,
        pathname,
        req,
        res,
      )
    ) {
      return;
    }

    const extViewMatch = /^\/api\/v1\/ext\/([^/]+)\/views\/([^/]+)$/.exec(pathname);
    if (method === "GET" && extViewMatch) {
      const extId = decodeURIComponent(extViewMatch[1]!);
      const viewId = decodeURIComponent(extViewMatch[2]!);
      sendJson(res, 200, await extensions.getView(extId, viewId));
      return;
    }

    const extActionAliasMatch = /^\/api\/v1\/extensions\/([^/]+)\/action$/.exec(pathname);
    if (method === "POST" && extActionAliasMatch) {
      const extId = decodeURIComponent(extActionAliasMatch[1]!);
      const body = await readJsonBody(req);
      const rawAction =
        typeof body["action"] === "string"
          ? body["action"].trim()
          : typeof body["actionId"] === "string"
            ? body["actionId"].trim()
            : "";
      if (!rawAction) {
        throw new HttpApiError(400, "action is required");
      }
      const payload =
        body["payload"] && typeof body["payload"] === "object" && !Array.isArray(body["payload"])
          ? (body["payload"] as Record<string, unknown>)
          : body;
      sendJson(res, 200, await extensions.invokeAction(extId, rawAction, payload));
      return;
    }

    const extActionMatch = /^\/api\/v1\/ext\/([^/]+)\/actions\/([^/]+)$/.exec(pathname);
    if (method === "POST" && extActionMatch) {
      const extId = decodeURIComponent(extActionMatch[1]!);
      const actionId = decodeURIComponent(extActionMatch[2]!);
      const body = await readJsonBody(req);
      sendJson(res, 200, await extensions.invokeAction(extId, actionId, body));
      return;
    }

    const extCmdMatch = /^\/api\/v1\/ext\/([^/]+)\/commands\/([^/]+)$/.exec(pathname);
    if (method === "POST" && extCmdMatch) {
      const extId = decodeURIComponent(extCmdMatch[1]!);
      const cmdName = decodeURIComponent(extCmdMatch[2]!);
      const body = await readJsonBody(req);
      const args = Array.isArray(body["args"])
        ? body["args"].filter((a): a is string => typeof a === "string")
        : [];
      sendJson(res, 200, await extensions.runCommand(extId, cmdName, args));
      return;
    }

    const extRpcListMatch = /^\/api\/v1\/ext\/([^/]+)\/rpc$/.exec(pathname);
    if (method === "GET" && extRpcListMatch) {
      const extId = decodeURIComponent(extRpcListMatch[1]!);
      sendJson(res, 200, { methods: extensions.listRpcMethods(extId) });
      return;
    }

    const extRpcCallMatch = /^\/api\/v1\/ext\/([^/]+)\/rpc\/([^/]+)$/.exec(pathname);
    if (method === "POST" && extRpcCallMatch) {
      const extId = decodeURIComponent(extRpcCallMatch[1]!);
      const rpcMethod = decodeURIComponent(extRpcCallMatch[2]!);
      const body = await readJsonBody(req);
      const input = "input" in body ? body["input"] : body;
      try {
        const result = await extensions.invokeRpc(extId, rpcMethod, input, "http");
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        if (isRpcError(err)) {
          const status =
            err.code === "invalid"
              ? 400
              : err.code === "unauthorized"
                ? 401
                : err.code === "forbidden"
                  ? 403
                  : err.code === "not_found"
                    ? 404
                    : err.code === "conflict"
                      ? 409
                      : err.code === "timeout"
                        ? 504
                        : 500;
          sendJson(res, status, {
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
          });
          return;
        }
        throw err;
      }
      return;
    }

    const extSchedulesMatch = /^\/api\/v1\/extensions\/([^/]+)\/schedules$/.exec(pathname);
    if (method === "GET" && extSchedulesMatch) {
      const extId = decodeURIComponent(extSchedulesMatch[1]!);
      sendJson(res, 200, { schedules: extensions.listSchedules(extId) });
      return;
    }

    const extCustomRouteMatch = /^\/api\/v1\/ext\/([^/]+)\/routes(\/.*)?$/.exec(pathname);
    if (extCustomRouteMatch) {
      const extId = decodeURIComponent(extCustomRouteMatch[1]!);
      const subPath = extCustomRouteMatch[2] ?? "/";
      const route = extensions.findRoute(extId, method, subPath);
      if (!route) {
        sendJson(res, 404, { error: `Unknown extension route: ${method} ${pathname}` });
        return;
      }
      const body = method === "GET" || method === "HEAD" ? {} : await readJsonBody(req);
      const caller = config.apiToken
        ? ({ kind: "token" } as const)
        : ({ kind: "loopback" } as const);
      const out = await route.handler({
        method,
        subPath,
        query: url.searchParams,
        body,
        headers: req.headers,
        caller,
      });
      if (out.rawBody !== undefined) {
        const buf = Buffer.isBuffer(out.rawBody) ? out.rawBody : Buffer.from(out.rawBody, "utf8");
        res.writeHead(out.status ?? 200, {
          "Content-Type": out.contentType ?? "text/plain; charset=utf-8",
          "Content-Length": buf.byteLength,
          ...out.headers,
        });
        res.end(buf);
      } else {
        sendJson(res, out.status ?? 200, out.body, out.headers);
      }
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  const shouldFallbackPort =
    isLoopbackHost(config.host) && config.port !== 0 && options.fallbackPortOnEaddrinuse === true;
  await new Promise<void>((resolve, reject) => {
    const onInitialError = (err: NodeJS.ErrnoException) => {
      if (shouldFallbackPort && err.code === "EADDRINUSE") {
        process.stderr.write(
          `fkd: port ${config.port} on ${config.host} is already in use; falling back to an ephemeral port.\n`,
        );
        server.once("error", reject);
        server.listen(0, config.host, () => {
          server.off("error", reject);
          resolve();
        });
        return;
      }
      reject(err);
    };
    server.once("error", onInitialError);
    server.listen(config.port, config.host, () => {
      server.off("error", onInitialError);
      resolve();
    });
  });

  if (socketPath) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore if not present
    }
    unixServer = http.createServer((req, res) => {
      void handleHttpRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: msg });
      });
    });
    unixServer.on("upgrade", handleUpgrade);
    await new Promise<void>((resolve, reject) => {
      unixServer!.once("error", reject);
      unixServer!.listen(socketPath, () => {
        unixServer!.off("error", reject);
        resolve();
      });
    });
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // best effort on non-standard filesystems
    }
  }

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
  boundPort = actualPort;
  const baseUrl = `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${actualPort}`;
  if (!config.mcpPublicUrl) {
    runtime.setMcpUrl(`${baseUrl}/mcp`);
  }

  await extensions.startServices();
  runtime.updateConfig({ attention: { ...DEFAULT_ATTENTION, ...settings.read().attention } });

  if (options.registerDiscovery) {
    writeDaemonDiscovery({
      pid: process.pid,
      instanceId: instance.instanceId,
      ...(socketPath !== undefined ? { socketPath } : {}),
      url: baseUrl,
      host: config.host,
      port: actualPort,
      dataDir: config.dataDir,
      startedAt,
      version: "0.1.0",
    });
  }

  const closeDaemon = async (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      restartController.clearTimer();
      if (options.registerDiscovery) {
        removeDaemonDiscovery(config.dataDir, process.pid);
      }
      closing = true;
      clearInterval(wsHeartbeatTimer);
      await refreshing;
      settings.stopWatch();
      unsubscribeSettings();
      await extensions.stopAll();
      unsubscribeStatusBoardProgress();
      unsubscribeEvents();
      for (const ws of uiClients) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      uiClients.clear();
      workbenchHub.close();
      for (const h of liveRemoteHosts.values()) {
        rejectPendingExecs(h, "Daemon shutting down.");
        try {
          h.ws.close(1001, "daemon shutdown");
        } catch {
          // ignore
        }
      }
      liveRemoteHosts.clear();
      remoteHostListeners.clear();
      await runtime.shutdown();
      if (unixServer) {
        await new Promise<void>((resolve) => {
          unixServer!.close(() => resolve());
          unixServer!.closeAllConnections();
        });
        if (socketPath) {
          try {
            fs.unlinkSync(socketPath);
          } catch {
            // ignore
          }
        }
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      closePages(runtime);
      closeDesigns(runtime);
      store.close();
    })();
    return closePromise;
  };
  restartController.setCloseDaemon(closeDaemon);

  return {
    server,
    ...(unixServer !== undefined ? { unixServer } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    runtime,
    mcp,
    extensions,
    port: actualPort,
    baseUrl,
    instanceId: instance.instanceId,
    requestRestart,
    cancelRestart,
    close: closeDaemon,
  };
}
