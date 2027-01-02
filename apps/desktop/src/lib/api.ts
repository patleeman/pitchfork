// Typed fkd client. Every call goes through one Transport, so demo mode swaps
// in an in-memory transport and the UI code paths stay identical.
//
// Newer routes (designs, reviews, library, transcribe) are tried first and fall
// back to MCP tool calls or older routes when a daemon answers 404.

import type { CitySelection, PlaceSuggestion } from "../theme/data-client";
import type { Sky } from "../theme/forest/sky";
import type { SkyView } from "../theme/tonight/projection";
import type { TonightSettings } from "../theme/tonight/settings";
import { bytesToBase64, type RawResponse, type Transport } from "./transport";
import type {
  ApprovalRecord,
  AttentionItem,
  AttentionMutationResult,
  AttentionSnapshot,
  ClientActivityReport,
  ClientPresenceReport,
  ClientPresenceResponse,
  DesignComment,
  DesignDetail,
  DesignRevision,
  DesignSummary,
  ExtensionActionResult,
  ExtensionCommandResult,
  ExtensionLifecycleResult,
  ExtensionManifest,
  ExtensionReloadResult,
  ExtensionSnapshot,
  ExtensionViewPayload,
  HealthResponse,
  HostFileRecord,
  HostFileWriteResult,
  InstalledSkill,
  InteractionResponse,
  LedgerEntry,
  LedgerItemSummary,
  LedgerTag,
  MergeMode,
  ModelInfo,
  MonologueConfigPatch,
  MonologueRunResult,
  MonologueStatusResponse,
  PageComment,
  PageDetail,
  PageRevision,
  PageSummary,
  PairingInfo,
  ProactiveAttentionActionRequest,
  ProactiveAttentionActionResponse,
  ProactiveAttentionResponse,
  ProviderStatus,
  PushNotificationsConfigPatch,
  QueuedMessage,
  SearchHit,
  SegmentRecord,
  SendMessageResult,
  SettingsRawResponse,
  SettingsRawSaveResponse,
  SnapshotResponse,
  StatusBoardResponse,
  StatusSnapshot,
  ThreadEvent,
  ThreadRecord,
  Topic,
  TopicAssetKind,
  TopicHubResponse,
  TriageTestRequest,
  TriageTestResponse,
  WikiCullBatch,
  WikiNode,
  WikiProposalRecord,
  WikiTreeEntry,
  WikiUsageStats,
} from "./types";

export class FkdError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly route: string,
    /** Parsed error body, e.g. `{ error, latestRev }` on a 409 page conflict. */
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "FkdError";
  }

  /** Latest revision reported by the daemon on an optimistic-concurrency conflict. */
  get latestRev(): string | undefined {
    return typeof this.body.latestRev === "string" ? this.body.latestRev : undefined;
  }

  /** The daemon is older than this client and does not know the route. */
  get missingRoute(): boolean {
    return this.status === 404 && /unknown api route|^not found$/i.test(this.message);
  }
}

export function isMissingRoute(error: unknown): boolean {
  return error instanceof FkdError && error.missingRoute;
}

export interface ReviewNote {
  id: string;
  /** Id of the draft comment persisted on fkd (state "draft"); absent until stored. */
  commentId?: string;
  /** Body that was last persisted, so edits after storing can be detected. */
  storedBody?: string;
  artifactKind: "page" | "design";
  artifactId: string;
  artifactTitle: string;
  body: string;
  quote?: string;
  sectionHeading?: string;
  screenId?: string;
  pin?: number;
  anchor?: { x: number; y: number };
  region?: { x1: number; y1: number; x2: number; y2: number };
}

export interface ThreadDetailResponse {
  threadId: string;
  thread?: ThreadRecord;
  segments?: SegmentRecord[];
  events: ThreadEvent[];
  totalEvents?: number;
  finalMessage?: { text: string; truncated: boolean };
  worktree?: {
    path: string;
    headSha?: string;
    dirty: boolean;
    aheadOfBase: number;
    diffStat: string;
    changedFiles: string[];
  };
  subtree: ThreadRecord[];
}

export interface ReviewSendResult {
  ok: boolean;
  via: "reviews" | "message";
  reviewBatchId?: string;
  targetThreadId?: string;
  sentCount: number;
  fallbackToMain?: boolean;
  /** Draft ids (ReviewNote.id) the daemon acknowledged; only these may be cleared. */
  sentDraftIds: string[];
}

export interface MessageOptions {
  provider?: string;
  model?: string;
  reasoningLevel?: string;
  attachmentBlobs?: string[];
  replyToEntryId?: string;
  quotedText?: string;
  topicId?: string;
  mode?: "immediate" | "queue";
  /** Discuss tether: resolves decision/notice on send, keeps approval/secret open. */
  replyToAttentionId?: string;
}

export interface TagLedgerPatch {
  topicId?: string | null;
  undone?: boolean;
  moveToMain?: boolean;
}

export interface BlobUpload {
  hash: string;
  sizeBytes: number;
  path?: string;
}

export interface BlobObjectUrl {
  url: string;
  contentType: string;
}

const BLOB_CACHE_MAX = 64;

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function sniffBlobContentType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8) {
    // PNG signature
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return "audio/wav";
  }
  if (
    bytes.length >= 16 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (brand === "M4A " || brand === "M4B " || brand === "M4P " || brand === "mp4a") {
      return "audio/mp4";
    }
    if (
      brand === "isom" ||
      brand === "iso2" ||
      brand === "iso4" ||
      brand === "iso5" ||
      brand === "iso6" ||
      brand === "avc1" ||
      brand === "mp41" ||
      brand === "mp42" ||
      brand === "qt  " ||
      brand === "hvc1" ||
      brand === "hev1" ||
      brand === "av01" ||
      brand === "vp09"
    ) {
      return "video/mp4";
    }
  }
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    const max = Math.min(bytes.length, 64);
    for (let i = 4; i + 4 <= max; i++) {
      if (
        bytes[i] === 0x77 &&
        bytes[i + 1] === 0x65 &&
        bytes[i + 2] === 0x62 &&
        bytes[i + 3] === 0x6d
      ) {
        return "video/webm";
      }
    }
  }
  if (
    bytes.length >= 27 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53 &&
    bytes[4] === 0x00
  ) {
    return "audio/ogg";
  }
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    (bytes[3] ?? 0xff) < 0xff &&
    (bytes[4] ?? 0xff) < 0xff
  ) {
    return "audio/mpeg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    ((bytes[1] ?? 0) & 0xe0) === 0xe0 &&
    (((bytes[1] ?? 0) >> 3) & 0x03) !== 0x01 &&
    (((bytes[1] ?? 0) >> 1) & 0x03) !== 0x00 &&
    (((bytes[2] ?? 0) >> 4) & 0x0f) !== 0x0f &&
    (((bytes[2] ?? 0) >> 2) & 0x03) !== 0x03
  ) {
    return "audio/mpeg";
  }
  return null;
}

export interface ClientOptions {
  baseUrl: string;
  token?: string;
  transport: Transport;
}

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export class FkdClient {
  readonly baseUrl: string;
  readonly token: string;
  private readonly transport: Transport;
  /** Routes this daemon answered 404 for; skipped on later calls. */
  private readonly missing = new Set<string>();
  /** Bounded LRU object-URL cache for authenticated blob thumbnails/lightboxes. */
  private readonly blobCache = new Map<string, BlobObjectUrl>();
  private readonly blobInflight = new Map<string, Promise<BlobObjectUrl>>();
  /** Bounded LRU object-URL cache for authenticated Design thumbnails, keyed by designId + rev. */
  private readonly designThumbCache = new Map<string, BlobObjectUrl>();
  private readonly designThumbInflight = new Map<string, Promise<BlobObjectUrl>>();
  private readonly designThumbLatestSeq = new Map<string, number>();
  private designThumbCacheGeneration = 0;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token?.trim() ?? "";
    this.transport = options.transport;
  }

  get host(): string {
    try {
      const host = new URL(this.baseUrl).hostname;
      return /^[\d.]+$|^\[/.test(host) ? host : (host.split(".")[0] ?? host);
    } catch {
      return "fkd";
    }
  }

  wsUrl(): string {
    const url = new URL(`${this.baseUrl}/api/ws`, "http://localhost");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.token) url.searchParams.set("token", this.token);
    return url.toString();
  }

  /**
   * Fetches a live design screen's HTML via authenticated `POST /api/v1/designs/screenHtml`
   * (falling back to `GET /ext/designs/screen/...` only on older daemons without the RPC).
   * The credential never enters a frame URL: callers render the result with `srcDoc` in a
   * sandboxed, opaque-origin iframe. `rev` is a history commit SHA from `designRevisions`.
   */
  async screenHtml(designId: string, screenId: string, rev?: string): Promise<string> {
    return this.withFallback(
      async () => {
        const res = await this.post<{ html?: string }>(
          "/api/v1/designs/screenHtml",
          {
            designId,
            screenId,
            ...(rev ? { rev } : {}),
          },
          20_000,
        );
        if (typeof res?.html !== "string") {
          throw new Error("Design screen HTML missing from response");
        }
        return res.html;
      },
      async () => {
        const q = rev ? `?rev=${encodeURIComponent(rev)}` : "";
        const path = `/ext/designs/screen/${encodeURIComponent(designId)}/${encodeURIComponent(screenId)}${q}`;
        const headers: [string, string][] = [["Accept", "text/html"]];
        if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
        const res = await this.transport.request({
          method: "GET",
          url: `${this.baseUrl}${path}`,
          headers,
          timeoutMs: 20_000,
        });
        if (res.status >= 400) throw new FkdError(`HTTP ${res.status}`, res.status, `GET ${path}`);
        return res.body;
      },
    );
  }

  async raw(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const headers: [string, string][] = [["Accept", "application/json"]];
    if (body !== undefined) headers.push(["Content-Type", "application/json"]);
    if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
    return this.transport.request({
      method,
      url: `${this.baseUrl}${path}`,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** Sends raw bytes (audio, files) with an explicit content type. */
  async rawBytes(
    path: string,
    bytes: Uint8Array,
    contentType: string,
    timeoutMs = 60_000,
  ): Promise<RawResponse> {
    const headers: [string, string][] = [
      ["Accept", "application/json"],
      ["Content-Type", contentType],
    ];
    if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
    return this.transport.request({
      method: "POST",
      url: `${this.baseUrl}${path}`,
      headers,
      body: bytes,
      timeoutMs,
    });
  }

  private parse<T>(res: RawResponse, routeKey: string): T {
    let parsed: unknown = null;
    if (res.body) {
      try {
        parsed = JSON.parse(res.body);
      } catch {
        parsed = res.body;
      }
    }
    if (res.status >= 400) {
      const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      const message =
        typeof obj.error === "string" && obj.error.trim()
          ? obj.error
          : typeof obj.reason === "string" && obj.reason.trim()
            ? obj.reason
            : "error" in obj && obj.error != null
              ? String(obj.error)
              : `HTTP ${res.status}`;
      const error = new FkdError(message, res.status, routeKey, obj);
      if (error.missingRoute) this.missing.add(routeKey);
      throw error;
    }
    if (res.status >= 300) {
      throw new FkdError(`Unexpected redirect (HTTP ${res.status})`, res.status, routeKey);
    }
    return parsed as T;
  }

  async call<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const routeKey = `${method} ${path.split("?")[0]}`;
    if (this.missing.has(routeKey)) throw new FkdError("Unknown API route", 404, routeKey);
    const res = await this.raw(method, path, body, timeoutMs, signal);
    return this.parse<T>(res, routeKey);
  }

  get<T>(path: string, timeoutMs?: number, signal?: AbortSignal) {
    return this.call<T>("GET", path, undefined, timeoutMs, signal);
  }

  post<T>(path: string, body: unknown = {}, timeoutMs?: number) {
    return this.call<T>("POST", path, body, timeoutMs);
  }

  /** Runs `primary`; when the daemon lacks that route, runs `fallback` instead. */
  async withFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      return await primary();
    } catch (error) {
      if (isMissingRoute(error)) return fallback();
      throw error;
    }
  }

  // ----- health & state -------------------------------------------------------

  async health(timeoutMs = 3500): Promise<HealthResponse & { latencyMs: number }> {
    const started = performance.now();
    const res = await this.get<HealthResponse>("/health", timeoutMs);
    return { ...res, latencyMs: Math.max(1, Math.round(performance.now() - started)) };
  }

  status() {
    return this.get<StatusSnapshot>("/api/v1/status");
  }

  /**
   * Fetches mobile pairing info from `GET /api/v1/pair`, returning `null` gracefully
   * when an older daemon answers 404 or the request fails.
   */
  async getPairingInfo(): Promise<PairingInfo | null> {
    try {
      const res = await this.get<PairingInfo>("/api/v1/pair", 4_000);
      if (!res || typeof res.url !== "string" || typeof res.uri !== "string") {
        return null;
      }
      return res;
    } catch {
      return null;
    }
  }

  snapshot(ledgerLimit = 240) {
    return this.get<SnapshotResponse>(
      `/api/v1/snapshot?ledger_limit=${ledgerLimit}&threads_limit=120&include_settings=1&include_approvals=1&include_proposals=1`,
    );
  }

  ledger(options: { beforeSeq?: number; afterSeq?: number; limit?: number } = {}) {
    const q = new URLSearchParams({ limit: String(options.limit ?? 120) });
    if (options.beforeSeq !== undefined) q.set("before_seq", String(options.beforeSeq));
    if (options.afterSeq !== undefined) q.set("after_seq", String(options.afterSeq));
    return this.get<{ entries: LedgerEntry[]; latestSeq: number }>(`/api/v1/ledger?${q}`);
  }

  /** Unified attention queue. `topic_id` scopes to one Project; `status` defaults to open. */
  attention(opts?: { topicId?: string; status?: string }) {
    const q = new URLSearchParams();
    if (opts?.topicId) q.set("topic_id", opts.topicId);
    if (opts?.status) q.set("status", opts.status);
    const suffix = q.toString() ? `?${q}` : "";
    return this.get<AttentionSnapshot>(`/api/v1/attention${suffix}`);
  }
  attentionAnswer(id: string, body: { optionId?: string; text?: string }) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/answer`,
      body,
    );
  }
  attentionApprove(id: string, decision: "allow" | "allow_session" | "deny", reason?: string) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/approve`,
      {
        decision,
        ...(reason ? { reason } : {}),
      },
    );
  }
  attentionAck(id: string) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/ack`,
      {},
    );
  }
  attentionCancel(id: string, reason?: string) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/cancel`,
      reason ? { reason } : {},
    );
  }
  attentionAction(id: string) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/action`,
      {},
    );
  }
  /** Secret values go only to the vault endpoint; never logged or kept in app state. */
  attentionSecret(id: string, value: string) {
    return this.post<AttentionMutationResult>(
      `/api/v1/attention/${encodeURIComponent(id)}/secret`,
      { value },
    );
  }

  statusBoard() {
    return this.get<StatusBoardResponse>("/api/v1/status-board");
  }

  async ledgerSummaries(
    keys?: readonly string[],
  ): Promise<{ summaries: Record<string, LedgerItemSummary> }> {
    const q = keys && keys.length > 0 ? `?keys=${encodeURIComponent(keys.join(","))}` : "";
    return this.withFallback(
      () =>
        this.get<{ summaries: Record<string, LedgerItemSummary> }>(`/api/v1/ledger-summaries${q}`),
      async () => ({ summaries: {} }),
    );
  }

  async skills(): Promise<{ skills: InstalledSkill[]; skillDirs: string[] }> {
    return this.withFallback(
      () => this.get<{ skills: InstalledSkill[]; skillDirs: string[] }>("/api/v1/skills"),
      async () => ({ skills: [], skillDirs: [] }),
    );
  }

  async wikiUsage(opts?: {
    zeroHits?: boolean;
  }): Promise<{ count: number; rows: WikiUsageStats[] }> {
    const q = opts?.zeroHits ? "?zero_hits=1" : "";
    return this.withFallback(
      () => this.get<{ count: number; rows: WikiUsageStats[] }>(`/api/v1/wiki/usage${q}`),
      async () => ({ count: 0, rows: [] }),
    );
  }

  recordWikiUsage(path: string, kind: "read" | "mount" | "hint" = "read") {
    return this.post<{ ok: boolean; usage: WikiUsageStats | null }>("/api/v1/wiki/usage", {
      path,
      kind,
    });
  }

  async wikiCullBatches(limit = 20): Promise<{ batches: WikiCullBatch[] }> {
    return this.withFallback(
      () =>
        this.get<{ batches: WikiCullBatch[] }>(
          `/api/v1/wiki/cull?limit=${encodeURIComponent(String(limit))}`,
        ),
      async () => ({ batches: [] }),
    );
  }

  triggerWikiCull(reason?: string) {
    return this.post<{
      batchId: string;
      threadId: string;
      status: string;
      message: string;
    }>("/api/v1/wiki/cull", reason ? { reason } : {});
  }

  applyWikiCullBatch(id: string) {
    return this.post<{
      batch: WikiCullBatch;
      deletedPaths: string[];
      skippedPaths: string[];
    }>(`/api/v1/wiki/cull/${encodeURIComponent(id)}/apply`);
  }

  dismissWikiCullBatch(id: string) {
    return this.post<{ batch: WikiCullBatch }>(
      `/api/v1/wiki/cull/${encodeURIComponent(id)}/dismiss`,
    );
  }

  markTopicQuietRead(topicId: string) {
    return this.post<{ topic: Topic }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/quiet-read`,
      {},
    );
  }

  createTopicQuietUpdate(topicId: string, text: string, actor?: string) {
    return this.post<{ entry: LedgerEntry }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/quiet-updates`,
      { text, ...(actor ? { actor } : {}) },
    );
  }

  mergeTopics(sourceId: string, targetId: string) {
    return this.post<{ topic: Topic }>("/api/v1/topics/merge", {
      sourceId,
      targetId,
    });
  }

  catchUpAttention(opts?: { seq?: number; at?: string }) {
    return this.post<{
      ok: boolean;
      lastActiveAt: string | null;
      lastActiveSeq: number | null;
      sinceYouLeftAt: null;
      sinceYouLeftSeq: null;
    }>("/api/v1/attention/catch-up", opts ?? {});
  }

  tagLedger(seq: number, patch: TagLedgerPatch) {
    return this.post<{ ok?: boolean; tag?: LedgerTag }>(`/api/v1/ledger/${seq}/tag`, patch);
  }

  createTopic(input: {
    title: string;
    summary?: string;
    standingBar?: string;
    status?: string;
    priority?: number;
    checkIntervalMinutes?: number | null;
    ownershipMode?: "pairing" | "delegated";
  }) {
    return this.post<{
      topic: Topic;
      monologueEnabled?: boolean;
      monologueWarning?: string;
    }>("/api/v1/topics", input);
  }

  patchTopic(
    id: string,
    patch: {
      title?: string;
      status?: string;
      priority?: number;
      ownershipMode?: "pairing" | "delegated";
      delegationState?: "moving" | "waiting_on_you" | "healthy" | "stalled" | "done";
      standingBar?: string | null;
      checkIntervalMinutes?: number | null;
      summary?: string;
      nextAction?: string | null;
    },
  ) {
    return this.call<{
      topic: Topic;
      monologueEnabled?: boolean;
      monologueWarning?: string;
    }>("PATCH", `/api/v1/topics/${encodeURIComponent(id)}`, patch);
  }

  dismissStatus(target: {
    itemId?: string;
    inboxId?: string;
    approvalId?: string;
    proposalId?: string;
    threadId?: string;
    taskId?: string;
  }) {
    return this.post<{ ok: boolean; settled?: string[] }>("/api/v1/status/dismiss", target);
  }

  async providers() {
    return (await this.get<{ providers: ProviderStatus[] }>("/api/v1/providers")).providers;
  }

  providerCatalog(opts?: { q?: string; kind?: string; installed?: boolean; refresh?: boolean }) {
    const q = new URLSearchParams();
    if (opts?.q) q.set("q", opts.q);
    if (opts?.kind) q.set("kind", opts.kind);
    if (opts?.installed) q.set("installed", "1");
    if (opts?.refresh) q.set("refresh", "1");
    const suffix = q.toString() ? `?${q.toString()}` : "";
    return this.get<import("./types").ProviderCatalogResponse>(
      `/api/v1/providers/catalog${suffix}`,
      15_000,
    );
  }

  providerUpdates(opts?: { refresh?: boolean; wait?: boolean }) {
    const q = new URLSearchParams();
    if (opts?.refresh) q.set("refresh", "1");
    if (opts?.wait) q.set("wait", "1");
    const suffix = q.toString() ? `?${q.toString()}` : "";
    return this.get<import("./types").ProviderUpdatesResponse>(
      `/api/v1/providers/updates${suffix}`,
      15_000,
    );
  }

  installProvider(id: string) {
    return this.post<import("./types").ProviderInstallActionResult>(
      `/api/v1/providers/${encodeURIComponent(id)}/install`,
      {},
      130_000,
    );
  }

  updateProvider(id: string) {
    return this.post<import("./types").ProviderInstallActionResult>(
      `/api/v1/providers/${encodeURIComponent(id)}/update`,
      {},
      130_000,
    );
  }

  async models(provider: string) {
    return (
      await this.get<{ models: ModelInfo[] }>(
        `/api/v1/providers/${encodeURIComponent(provider)}/models`,
        12_000,
      )
    ).models;
  }

  async search(query: string, limit = 30) {
    const q = new URLSearchParams({ q: query, limit: String(limit) });
    return (await this.get<{ hits: SearchHit[] }>(`/api/v1/search?${q}`)).hits;
  }

  settings() {
    return this.get<{ settings: Record<string, unknown>; filePath: string }>("/api/v1/settings");
  }

  patchSettings(patch: Record<string, unknown>) {
    return this.call<{ settings: Record<string, unknown> }>("PATCH", "/api/v1/settings", patch);
  }

  settingsRaw(): Promise<SettingsRawResponse> {
    return this.withFallback(
      () => this.get<SettingsRawResponse>("/api/v1/settings/raw"),
      async () => {
        const res = await this.settings();
        return {
          raw: JSON.stringify(res.settings, null, 2),
          filePath: res.filePath,
          settings: res.settings,
        };
      },
    );
  }

  putSettingsRaw(raw: string): Promise<SettingsRawSaveResponse> {
    return this.withFallback(
      () => this.call<SettingsRawSaveResponse>("PUT", "/api/v1/settings/raw", { raw }),
      async () => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const out = await this.patchSettings(parsed);
        return {
          ok: true,
          raw: JSON.stringify(out.settings, null, 2),
          settings: out.settings,
        };
      },
    );
  }

  testTriage(input: TriageTestRequest): Promise<TriageTestResponse> {
    return this.post<TriageTestResponse>("/api/v1/triage/test", input, 15_000);
  }

  monologueStatus(): Promise<MonologueStatusResponse> {
    return this.get<MonologueStatusResponse>("/api/v1/monologue/status");
  }

  /**
   * Persists Internal Monologue settings under `settings.extensions.monologue`.
   * The daemon deep-merges `extensions[extId]` via `PATCH /api/v1/settings`.
   */
  updateMonologueConfig(
    patch: MonologueConfigPatch,
  ): Promise<{ settings: Record<string, unknown> }> {
    return this.patchSettings({ extensions: { monologue: patch } });
  }

  /**
   * Persists unified push notification settings under `settings.extensions["push-notifications"]`.
   */
  updatePushNotificationsConfig(
    patch: PushNotificationsConfigPatch,
  ): Promise<{ settings: Record<string, unknown> }> {
    return this.patchSettings({ extensions: { "push-notifications": patch } });
  }

  runMonologue(reason?: string): Promise<MonologueRunResult> {
    return this.post<MonologueRunResult>("/api/v1/monologue/run", reason ? { reason } : {});
  }

  resumeMonologueLoop(
    loopKey: string,
  ): Promise<{ ok: boolean; loopKey: string; clearedKeys: string[] }> {
    return this.post<{ ok: boolean; loopKey: string; clearedKeys: string[] }>(
      `/api/v1/monologue/loops/${encodeURIComponent(loopKey)}/resume`,
      {},
    );
  }

  getMonologueNotices(): Promise<{ dismissedNoticeIds: string[]; resumedNoticeIds?: string[] }> {
    return this.get<{ dismissedNoticeIds: string[]; resumedNoticeIds?: string[] }>(
      "/api/v1/monologue/notices",
      8_000,
    );
  }

  dismissMonologueNotice(
    noticeId: string,
  ): Promise<{ ok: boolean; noticeId: string; dismissedAt: string }> {
    return this.post<{ ok: boolean; noticeId: string; dismissedAt: string }>(
      `/api/v1/monologue/notices/${encodeURIComponent(noticeId)}/dismiss`,
      {},
    );
  }

  postAttentionPresence(body: ClientPresenceReport): Promise<ClientPresenceResponse> {
    return this.post<ClientPresenceResponse>("/api/v1/attention/presence", body, 8_000);
  }

  postClientActivity(body: ClientActivityReport): Promise<{ ok: boolean }> {
    return this.post<{ ok: boolean }>("/api/v1/client/activity", body, 5_000);
  }

  getProactiveAttention(): Promise<ProactiveAttentionResponse> {
    return this.get<ProactiveAttentionResponse>("/api/v1/attention/proactive", 8_000);
  }

  actProactiveAttention(
    body: ProactiveAttentionActionRequest,
  ): Promise<ProactiveAttentionActionResponse> {
    return this.post<ProactiveAttentionActionResponse>("/api/v1/attention/proactive", body);
  }

  async extensionsSnapshot(options?: { signal?: AbortSignal }): Promise<ExtensionSnapshot> {
    const res = await this.get<Partial<ExtensionSnapshot>>(
      "/api/v1/extensions",
      undefined,
      options?.signal,
    );
    return {
      extensions: Array.isArray(res.extensions) ? res.extensions : [],
      registryOk: res.registryOk !== false,
      ...(typeof res.registryError === "string" ? { registryError: res.registryError } : {}),
    };
  }

  async extensions() {
    return (await this.extensionsSnapshot()).extensions;
  }

  reloadExtensions(): Promise<ExtensionReloadResult> {
    return this.post<ExtensionReloadResult>("/api/v1/extensions/reload", {});
  }

  enableExtension(extId: string): Promise<ExtensionLifecycleResult> {
    return this.post<ExtensionLifecycleResult>(
      `/api/v1/extensions/${encodeURIComponent(extId)}/enable`,
      {},
    );
  }

  disableExtension(extId: string): Promise<ExtensionLifecycleResult> {
    return this.post<ExtensionLifecycleResult>(
      `/api/v1/extensions/${encodeURIComponent(extId)}/disable`,
      {},
    );
  }

  approveExtension(extId: string, capabilities?: string[]): Promise<ExtensionLifecycleResult> {
    return this.post<ExtensionLifecycleResult>(
      `/api/v1/extensions/${encodeURIComponent(extId)}/approve`,
      capabilities !== undefined ? { capabilities } : {},
    );
  }

  extensionView(
    extId: string,
    viewId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ExtensionViewPayload> {
    return this.get<ExtensionViewPayload>(
      `/api/v1/ext/${encodeURIComponent(extId)}/views/${encodeURIComponent(viewId)}`,
      undefined,
      options?.signal,
    );
  }

  extensionAction(
    extId: string,
    actionId: string,
    payload: Record<string, unknown> = {},
  ): Promise<ExtensionActionResult> {
    return this.post<ExtensionActionResult>(
      `/api/v1/ext/${encodeURIComponent(extId)}/actions/${encodeURIComponent(actionId)}`,
      payload,
    );
  }

  extensionCommand(
    extId: string,
    cmdName: string,
    args: string[] = [],
  ): Promise<ExtensionCommandResult> {
    return this.post<ExtensionCommandResult>(
      `/api/v1/ext/${encodeURIComponent(extId)}/commands/${encodeURIComponent(cmdName)}`,
      { args },
    );
  }

  /**
   * Host-side authenticated proxy for Tier-B panel `route.fetch` RPC requests.
   * Keeps Bearer tokens strictly inside the Desktop host; credentials never enter iframes.
   */
  async extensionRouteFetch(
    extId: string,
    method: string,
    subPath: string,
    body?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; body: unknown }> {
    const cleanMethod = method.toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(cleanMethod)) {
      throw new Error(`Unsupported route method: ${method}`);
    }
    if (!extId || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(extId)) {
      throw new Error(`Invalid extension id: ${extId}`);
    }
    const rawSub = subPath.trim();
    if (
      !rawSub.startsWith("/") ||
      rawSub.startsWith("//") ||
      rawSub.includes("\\") ||
      rawSub.includes("\0")
    ) {
      throw new Error("Extension route path must be a relative path starting with '/'");
    }
    const lowerRaw = rawSub.toLowerCase();
    if (
      rawSub.includes("..") ||
      lowerRaw.includes("%2e") ||
      lowerRaw.includes("%2f") ||
      lowerRaw.includes("%5c") ||
      lowerRaw.includes("%00")
    ) {
      throw new Error("Extension route path contains disallowed traversal or encoded separators");
    }
    let decodedSub: string;
    try {
      decodedSub = decodeURIComponent(rawSub);
    } catch {
      throw new Error("Extension route path has malformed URL encoding");
    }
    if (
      decodedSub.includes("..") ||
      decodedSub.includes("\\") ||
      decodedSub.includes("\0") ||
      decodedSub.startsWith("//")
    ) {
      throw new Error("Extension route path escapes extension namespace");
    }
    const encodedExtId = encodeURIComponent(extId);
    const expectedPrefix = `/ext/${encodedExtId}/`;
    const base = new URL(this.baseUrl);
    const full = new URL(`/ext/${encodedExtId}${rawSub}`, base);
    if (
      full.origin !== base.origin ||
      (full.pathname !== `/ext/${encodedExtId}` && !full.pathname.startsWith(expectedPrefix))
    ) {
      throw new Error("Extension route path escapes extension namespace");
    }
    const headers: [string, string][] = [["Accept", "application/json, text/plain, */*"]];
    if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
    let encodedBody: string | undefined;
    if (body !== undefined && cleanMethod !== "GET") {
      headers.push(["Content-Type", "application/json"]);
      encodedBody = JSON.stringify(body);
    }
    const res = await this.transport.request({
      method: cleanMethod,
      url: full.toString(),
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
      timeoutMs: 15_000,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    let parsed: unknown = res.body;
    try {
      parsed = res.body ? JSON.parse(res.body) : null;
    } catch {
      parsed = res.body;
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body: parsed };
  }

  /**
   * Fetches a Tier-B sandboxed extension panel HTML document via Bearer auth header.
   * The credential never enters an iframe URL: callers render the returned HTML with
   * `srcDoc` inside a strict `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">`.
   */
  async extensionPanelHtml(
    extId: string,
    panelId: string,
    options?: { signal?: AbortSignal },
  ): Promise<string> {
    const path = `/api/v1/extensions/${encodeURIComponent(extId)}/panels/${encodeURIComponent(panelId)}`;
    const headers: [string, string][] = [["Accept", "text/html, */*"]];
    if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
    const res = await this.transport.request({
      method: "GET",
      url: `${this.baseUrl}${path}`,
      headers,
      timeoutMs: 15_000,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (res.status >= 400) {
      let message = `HTTP ${res.status}`;
      try {
        const obj = JSON.parse(res.body) as Record<string, unknown>;
        if (typeof obj.error === "string" && obj.error.trim()) message = obj.error;
      } catch {
        // leave HTTP status fallback
      }
      throw new FkdError(message, res.status, `GET ${path}`);
    }
    return res.body;
  }

  async mcp<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    return (await this.post<{ result: T }>("/api/v1/mcp/call", { name, arguments: args })).result;
  }

  // ----- conversation ------------------------------------------------------------

  sendMessage(owner: string, text: string, options: MessageOptions = {}) {
    const path =
      owner === "main"
        ? "/api/v1/main/message"
        : `/api/v1/threads/${encodeURIComponent(owner)}/message`;
    const extra: MessageOptions = {
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningLevel ? { reasoningLevel: options.reasoningLevel } : {}),
      ...(options.attachmentBlobs?.length ? { attachmentBlobs: options.attachmentBlobs } : {}),
      ...(options.replyToEntryId ? { replyToEntryId: options.replyToEntryId } : {}),
      ...(options.quotedText ? { quotedText: options.quotedText } : {}),
      ...(options.topicId ? { topicId: options.topicId } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.replyToAttentionId ? { replyToAttentionId: options.replyToAttentionId } : {}),
    };
    return this.post<SendMessageResult>(path, { text, async: true, ...extra });
  }

  queue(owner = "main") {
    return this.get<{ ownerId: string; items: QueuedMessage[] }>(
      `/api/v1/queue?owner=${encodeURIComponent(owner)}`,
    );
  }

  enqueueMessage(owner: string, text: string, options: MessageOptions = {}) {
    const extra: MessageOptions = {
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningLevel ? { reasoningLevel: options.reasoningLevel } : {}),
      ...(options.attachmentBlobs?.length ? { attachmentBlobs: options.attachmentBlobs } : {}),
      ...(options.replyToEntryId ? { replyToEntryId: options.replyToEntryId } : {}),
      ...(options.quotedText ? { quotedText: options.quotedText } : {}),
      ...(options.topicId ? { topicId: options.topicId } : {}),
    };
    return this.post<{ item: QueuedMessage; items: QueuedMessage[] }>("/api/v1/queue", {
      ownerId: owner,
      text,
      ...extra,
    });
  }

  editQueued(id: string, text: string) {
    return this.call<{ item: QueuedMessage; items: QueuedMessage[] }>(
      "PATCH",
      `/api/v1/queue/${encodeURIComponent(id)}`,
      { text },
    );
  }

  deleteQueued(id: string) {
    return this.call<{ ok: boolean; items: QueuedMessage[] }>(
      "DELETE",
      `/api/v1/queue/${encodeURIComponent(id)}`,
    );
  }

  moveQueuedUp(id: string) {
    return this.post<{ items: QueuedMessage[] }>(`/api/v1/queue/${encodeURIComponent(id)}/move-up`);
  }

  sendQueuedNow(id: string) {
    return this.post<{ dispatched: boolean; items: QueuedMessage[] }>(
      `/api/v1/queue/${encodeURIComponent(id)}/send-now`,
    );
  }

  /** Stores a file in the content-addressed blob store; returns its `sha256:` hash. */
  uploadBlob(contentBase64: string, filename?: string, mimeType?: string) {
    return this.post<BlobUpload>(
      "/api/v1/blobs",
      {
        contentBase64,
        ...(filename ? { filename } : {}),
        ...(mimeType ? { mimeType } : {}),
      },
      60_000,
    );
  }

  /**
   * Fetches raw authenticated blob bytes from `GET /api/v1/blobs/:hash` without
   * registering an object URL in the shared LRU cache (used by ref-counted media pools).
   */
  async fetchBlobData(
    hash: string,
    signal?: AbortSignal,
  ): Promise<{ readonly blob: Blob; readonly contentType: string }> {
    const key = hash.trim();
    if (!key) throw new Error("Empty blob hash");
    const path = `/api/v1/blobs/${encodeURIComponent(key)}`;
    const headers: [string, string][] = [["Accept", "*/*"]];
    if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
    const res = await this.transport.request({
      method: "GET",
      url: `${this.baseUrl}${path}`,
      headers,
      timeoutMs: 30_000,
      idempotent: true,
      responseType: "binary",
      ...(signal ? { signal } : {}),
    });
    if (res.status >= 400) {
      throw new FkdError(`HTTP ${res.status}`, res.status, `GET ${path}`);
    }
    const rawType = res.contentType?.split(";")[0]?.trim() || "";
    const bytes = res.bodyBase64
      ? base64ToBytes(res.bodyBase64)
      : new TextEncoder().encode(res.body ?? "");
    const contentType =
      rawType && rawType !== "application/octet-stream"
        ? rawType
        : (sniffBlobContentType(bytes) ?? rawType) || "application/octet-stream";
    return {
      blob: new Blob([bytes.slice().buffer], { type: contentType }),
      contentType,
    };
  }

  /**
   * Fetches a blob from `GET /api/v1/blobs/:hash` using Bearer auth headers,
   * returns an object URL cached in a bounded in-memory LRU cache, and
   * deduplicates concurrent requests for the same hash.
   */
  fetchBlobObjectUrl(hash: string): Promise<BlobObjectUrl> {
    const key = hash.trim();
    if (!key) return Promise.reject(new Error("Empty blob hash"));
    const cached = this.blobCache.get(key);
    if (cached) {
      // Refresh LRU order.
      this.blobCache.delete(key);
      this.blobCache.set(key, cached);
      return Promise.resolve(cached);
    }
    const existing = this.blobInflight.get(key);
    if (existing) return existing;

    const promise = (async (): Promise<BlobObjectUrl> => {
      const { blob, contentType } = await this.fetchBlobData(key);
      const url = URL.createObjectURL(blob);
      const entry: BlobObjectUrl = { url, contentType };
      if (this.blobCache.size >= BLOB_CACHE_MAX) {
        const oldestKey = this.blobCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = this.blobCache.get(oldestKey);
          this.blobCache.delete(oldestKey);
          if (oldest && typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(oldest.url);
          }
        }
      }
      this.blobCache.set(key, entry);
      return entry;
    })().finally(() => {
      this.blobInflight.delete(key);
    });

    this.blobInflight.set(key, promise);
    return promise;
  }

  /**
   * Fetches a Design board's rendered cover thumbnail using Bearer auth headers,
   * caches its object URL in a bounded LRU map keyed by `(designId, thumbnailRev)`,
   * and prunes superseded revisions for the same design automatically.
   */
  fetchDesignThumbnailObjectUrl(
    designId: string,
    thumbnailUrl?: string,
    thumbnailRev?: string,
  ): Promise<BlobObjectUrl> {
    const id = designId.trim();
    if (!id) return Promise.reject(new Error("Empty design id"));
    const rev = thumbnailRev?.trim() ?? "";
    const key = `${id}\0${rev}`;
    const cached = this.designThumbCache.get(key);
    if (cached) {
      this.designThumbCache.delete(key);
      this.designThumbCache.set(key, cached);
      return Promise.resolve(cached);
    }
    const existing = this.designThumbInflight.get(key);
    if (existing) return existing;

    const safePath =
      thumbnailUrl && /^\/(?:api|ext)\//.test(thumbnailUrl) && !thumbnailUrl.startsWith("//")
        ? thumbnailUrl
        : `/api/v1/designs/${encodeURIComponent(id)}/thumbnail${rev ? `?v=${encodeURIComponent(rev)}` : ""}`;

    const generation = this.designThumbCacheGeneration;
    const seq = (this.designThumbLatestSeq.get(id) ?? 0) + 1;
    this.designThumbLatestSeq.set(id, seq);
    let promise!: Promise<BlobObjectUrl>;
    promise = (async (): Promise<BlobObjectUrl> => {
      const headers: [string, string][] = [["Accept", "image/png, image/*"]];
      if (this.token) headers.push(["Authorization", `Bearer ${this.token}`]);
      const res = await this.transport.request({
        method: "GET",
        url: `${this.baseUrl}${safePath}`,
        headers,
        timeoutMs: 20_000,
        idempotent: true,
        responseType: "binary",
      });
      if (res.status >= 400) {
        throw new FkdError(`HTTP ${res.status}`, res.status, `GET ${safePath}`);
      }
      const rawType = res.contentType?.split(";")[0]?.trim() || "";
      const bytes = res.bodyBase64
        ? base64ToBytes(res.bodyBase64)
        : new TextEncoder().encode(res.body ?? "");
      const contentType =
        rawType && rawType !== "application/octet-stream"
          ? rawType
          : (sniffBlobContentType(bytes) ?? rawType) || "image/png";
      const blob = new Blob([bytes.slice().buffer], { type: contentType });
      const url = URL.createObjectURL(blob);
      if (generation !== this.designThumbCacheGeneration) {
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(url);
        }
        throw new Error("Design thumbnail cache was cleared while request was in flight");
      }
      if (seq < (this.designThumbLatestSeq.get(id) ?? 0)) {
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(url);
        }
        throw new Error("Design thumbnail request was superseded by a newer revision");
      }
      const entry: BlobObjectUrl = { url, contentType };
      // Prune and revoke superseded cached revisions for this same design.
      const prefix = `${id}\0`;
      for (const [k, old] of this.designThumbCache.entries()) {
        if (k.startsWith(prefix) && k !== key) {
          this.designThumbCache.delete(k);
          if (typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(old.url);
          }
        }
      }
      if (this.designThumbCache.size >= BLOB_CACHE_MAX) {
        const oldestKey = this.designThumbCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = this.designThumbCache.get(oldestKey);
          this.designThumbCache.delete(oldestKey);
          if (oldest && typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(oldest.url);
          }
        }
      }
      this.designThumbCache.set(key, entry);
      return entry;
    })().finally(() => {
      if (this.designThumbInflight.get(key) === promise) {
        this.designThumbInflight.delete(key);
      }
    });

    this.designThumbInflight.set(key, promise);
    return promise;
  }

  /** Invalidates and revokes cached Design thumbnail object URLs and bumps the cache generation. */
  clearThumbnailCache(): void {
    this.designThumbCacheGeneration += 1;
    for (const entry of this.designThumbCache.values()) {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(entry.url);
      }
    }
    this.designThumbCache.clear();
    this.designThumbInflight.clear();
    this.designThumbLatestSeq.clear();
  }

  /** Revokes and clears cached blob and design thumbnail object URLs. */
  clearBlobCache(): void {
    for (const entry of this.blobCache.values()) {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(entry.url);
      }
    }
    this.blobCache.clear();
    this.blobInflight.clear();
    this.clearThumbnailCache();
  }

  switchModel(owner: string, provider: string, model?: string) {
    const path =
      owner === "main"
        ? "/api/v1/main/switch"
        : `/api/v1/threads/${encodeURIComponent(owner)}/switch`;
    return this.post(path, { provider, ...(model ? { model } : {}) });
  }

  resetSession(owner: string) {
    return this.post(
      owner === "main"
        ? "/api/v1/main/reset"
        : `/api/v1/threads/${encodeURIComponent(owner)}/reset`,
    );
  }

  interrupt(owner: string, options?: { turnIds?: readonly string[] }) {
    return this.post(
      owner === "main"
        ? "/api/v1/main/interrupt"
        : `/api/v1/threads/${encodeURIComponent(owner)}/interrupt`,
      owner === "main" && options?.turnIds !== undefined
        ? { turnIds: [...options.turnIds] }
        : undefined,
    );
  }

  // ----- threads -----------------------------------------------------------------

  async threads(limit = 120) {
    return (await this.get<{ threads: ThreadRecord[] }>(`/api/v1/threads?limit=${limit}`)).threads;
  }

  thread(
    id: string,
    detail: "summary" | "tools" | "full" = "full",
    limit = 400,
    fromEvent?: number,
  ) {
    const from = fromEvent !== undefined ? `&from_event=${fromEvent}` : "";
    return this.get<ThreadDetailResponse>(
      `/api/v1/threads/${encodeURIComponent(id)}?detail=${detail}&limit=${limit}${from}`,
    );
  }

  async forkBranch(input: {
    title?: string;
    prompt?: string;
    goal?: string;
    role?: "supervisor" | "worker";
  }) {
    return (
      await this.post<{ thread: ThreadRecord }>("/api/v1/threads/fork", {
        interactive: input.role !== "worker",
        ...input,
      })
    ).thread;
  }

  steer(id: string, message: string, interrupt = false) {
    return this.post(`/api/v1/threads/${encodeURIComponent(id)}/steer`, { message, interrupt });
  }

  threadReview(id: string) {
    return this.get<{ revision?: string; summary?: string }>(
      `/api/v1/threads/${encodeURIComponent(id)}/review`,
    );
  }

  land(id: string, summary: string, merge: MergeMode, expectedRevision?: string) {
    return this.post<{ thread: ThreadRecord }>(`/api/v1/threads/${encodeURIComponent(id)}/land`, {
      summary,
      merge,
      ...(expectedRevision ? { expectedRevision } : {}),
    });
  }

  discard(id: string, reason: string, expectedRevision?: string) {
    return this.post<{ thread: ThreadRecord }>(
      `/api/v1/threads/${encodeURIComponent(id)}/discard`,
      { reason, ...(expectedRevision ? { expectedRevision } : {}) },
    );
  }

  closeBranch(id: string, summary?: string) {
    return this.post<{ thread: ThreadRecord }>(`/api/v1/threads/${encodeURIComponent(id)}/close`, {
      ...(summary ? { summary } : {}),
    });
  }

  // ----- approvals & wiki --------------------------------------------------------

  async approvals(status = "pending") {
    return (await this.get<{ approvals: ApprovalRecord[] }>(`/api/v1/approvals?status=${status}`))
      .approvals;
  }

  resolveApproval(id: string, response: InteractionResponse) {
    return this.post(`/api/v1/approvals/${encodeURIComponent(id)}/resolve`, response);
  }

  async wikiTree() {
    return this.get<{ wikiCommit: string; entries: WikiTreeEntry[] }>("/api/v1/wiki/tree");
  }

  async wikiNode(path: string) {
    return (
      await this.get<{ node: WikiNode }>(`/api/v1/wiki/node?path=${encodeURIComponent(path)}`)
    ).node;
  }

  // ----- host files --------------------------------------------------------------

  readHostFile(path: string, timeoutMs = 15_000): Promise<HostFileRecord> {
    return this.get<HostFileRecord>(`/api/v1/files?path=${encodeURIComponent(path)}`, timeoutMs);
  }

  writeHostFile(
    path: string,
    content: string,
    expectedMtimeMs?: number,
    timeoutMs = 15_000,
  ): Promise<HostFileWriteResult> {
    return this.call<HostFileWriteResult>(
      "PUT",
      "/api/v1/files",
      {
        path,
        content,
        ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
      },
      timeoutMs,
    );
  }

  writeWikiNode(path: string, content: string, reason: string) {
    return this.post<{ gitCommit: string }>("/api/v1/wiki/node", { path, content, reason });
  }

  async proposals(status = "pending") {
    return (
      await this.get<{ proposals: WikiProposalRecord[] }>(`/api/v1/wiki/proposals?status=${status}`)
    ).proposals;
  }

  approveProposal(id: string) {
    return this.post(`/api/v1/wiki/proposals/${encodeURIComponent(id)}/approve`);
  }

  rejectProposal(id: string, reason: string) {
    return this.post(`/api/v1/wiki/proposals/${encodeURIComponent(id)}/reject`, { reason });
  }

  // ----- queue & topics ----------------------------------------------------------

  tasksAction(actionId: string, payload: Record<string, unknown>) {
    return this.post<{ ok?: boolean; message?: string; data?: Record<string, unknown> }>(
      `/api/v1/ext/tasks/actions/${encodeURIComponent(actionId)}`,
      payload,
    );
  }

  /**
   * Pauses or resumes queue auto-advance. Matches the tasks extension's `toggle_pause`
   * action (`ownerId`, `paused`); throws when the extension reports failure.
   */
  async setQueuePaused(paused: boolean, ownerId = "main") {
    const out = await this.tasksAction("toggle_pause", { ownerId, paused });
    if (out && out.ok === false) throw new Error(out.message ?? "Queue update failed");
    return out;
  }

  async topicsWithMeta(
    includeClosed = true,
  ): Promise<{ topics: Topic[]; monologueEnabled?: boolean }> {
    try {
      const qs = includeClosed ? "?include_closed=1" : "";
      const out = await this.get<{ topics: Topic[]; monologueEnabled?: boolean }>(
        `/api/v1/topics${qs}`,
      );
      return {
        topics: out.topics ?? [],
        ...(typeof out.monologueEnabled === "boolean"
          ? { monologueEnabled: out.monologueEnabled }
          : {}),
      };
    } catch (err) {
      if (!isMissingRoute(err)) throw err;
      const out = await this.mcp<{ topics: Topic[] }>(
        "topics_list",
        includeClosed ? { include_closed: true } : {},
      );
      return { topics: out.topics ?? [] };
    }
  }

  async topics(includeClosed = true): Promise<Topic[]> {
    return (await this.topicsWithMeta(includeClosed)).topics;
  }

  topicHub(id: string): Promise<TopicHubResponse> {
    return this.get<TopicHubResponse>(`/api/v1/topics/${encodeURIComponent(id)}/hub`);
  }

  setTopicAsset(
    topicId: string,
    kind: TopicAssetKind,
    assetId: string,
    action: "attach" | "detach" = "attach",
  ): Promise<{ topic: Topic }> {
    return this.post<{ topic: Topic }>(`/api/v1/topics/${encodeURIComponent(topicId)}/assets`, {
      kind,
      assetId,
      action,
    });
  }

  upsertTopic(input: {
    id?: string;
    title: string;
    status?: string;
    summary?: string;
    nextAction?: string;
  }): Promise<{ topic: Topic }> {
    return this.mcp<{ topic: Topic }>("topics_upsert", {
      ...(input.id ? { id: input.id } : {}),
      title: input.title,
      ...(input.status ? { status: input.status } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.nextAction !== undefined ? { next_action: input.nextAction } : {}),
    });
  }

  updateTopic(input: {
    id: string;
    title?: string;
    status?: string;
    summary?: string;
    nextAction?: string;
  }): Promise<{ topic: Topic }> {
    return this.mcp<{ topic: Topic }>("topics_update", {
      id: input.id,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.nextAction !== undefined ? { next_action: input.nextAction } : {}),
    });
  }

  // ----- pages -------------------------------------------------------------------

  pages<T>(method: string, input: Record<string, unknown>) {
    return this.post<T>(`/api/v1/pages/${method}`, input);
  }

  listPages(query?: string) {
    return this.pages<PageSummary[]>("pagesList", { ...(query ? { query } : {}), limit: 100 });
  }

  readPage(id: string) {
    return this.pages<PageDetail>("pagesRead", { id });
  }

  createPage(title: string, body: string, topicId?: string) {
    return this.pages<PageDetail>("pagesCreate", {
      title,
      body,
      kind: "note",
      ...(topicId ? { topicId } : {}),
    });
  }

  editPage(id: string, expectedRev: string, body: string, title?: string) {
    return this.pages<PageDetail>("pagesEdit", {
      id,
      expectedRev,
      body,
      ...(title ? { title } : {}),
    });
  }

  pageRevisions(id: string) {
    return this.pages<PageRevision[]>("pagesRevisions", { id });
  }

  pageDiff(id: string, fromSha?: string, toSha?: string) {
    return this.pages<{ diff: string }>("pagesDiff", {
      id,
      ...(fromSha ? { fromSha } : {}),
      ...(toSha ? { toSha } : {}),
    });
  }

  restorePage(id: string, sha: string) {
    return this.pages<PageDetail>("pagesRestore", { id, sha });
  }

  addPageComment(input: {
    pageId: string;
    body: string;
    quote?: string;
    sectionHeading?: string;
    state?: "draft" | "open";
  }) {
    return this.pages<PageComment>("pagesCommentAdd", input);
  }

  updatePageComment(input: { pageId: string; commentId: string; body?: string }) {
    return this.pages<PageComment>("pagesCommentUpdate", input);
  }

  deletePageComment(input: { pageId: string; commentId: string }) {
    return this.pages<unknown>("pagesCommentDelete", input);
  }

  // ----- designs (new routes, MCP fallback) --------------------------------------

  designs<T>(method: string, input: Record<string, unknown>): Promise<T> {
    return this.withFallback(
      () => this.post<T>(`/api/v1/designs/${method}`, input),
      () => this.mcp<T>(snake(method), input),
    );
  }

  async listDesigns(): Promise<DesignSummary[]> {
    const out = await this.designs<DesignSummary[] | { designs: DesignSummary[] }>(
      "designsList",
      {},
    );
    return Array.isArray(out) ? out : (out.designs ?? []);
  }

  readDesign(id: string) {
    return this.designs<DesignDetail>("designsRead", { id });
  }

  createDesign(title: string, topicId?: string) {
    return this.designs<DesignDetail>("designsCreate", {
      title,
      ...(topicId ? { topicId } : {}),
    });
  }

  /** History commits for a design (optionally one screen); `sha` feeds `screenHtml(…, rev)`. */
  async designRevisions(id: string, screenId?: string): Promise<DesignRevision[]> {
    const out = await this.designs<DesignRevision[] | { revisions: DesignRevision[] }>(
      "designsRevisions",
      { id, ...(screenId ? { screenId } : {}) },
    );
    return Array.isArray(out) ? out : (out.revisions ?? []);
  }

  addDesignComment(input: {
    designId: string;
    screenId: string;
    body: string;
    state?: "draft" | "open";
    anchor?: { x: number; y: number };
    region?: { x1: number; y1: number; x2: number; y2: number };
  }) {
    return this.designs<DesignComment>("designsCommentAdd", input);
  }

  updateDesignComment(input: { designId: string; commentId: string; body?: string }) {
    return this.designs<DesignComment>("designsCommentUpdate", input);
  }

  deleteDesignComment(input: { designId: string; commentId: string }) {
    return this.designs<unknown>("designsCommentDelete", input);
  }

  // ----- reviews, library, audio --------------------------------------------------

  /**
   * Persists one review note on fkd as a draft comment and returns its stored id.
   * Page notes go through `pagesCommentAdd`, Design pins through `designsCommentAdd`.
   */
  async persistDraft(note: ReviewNote): Promise<string> {
    if (note.artifactKind === "page") {
      const c = await this.addPageComment({
        pageId: note.artifactId,
        body: note.body,
        state: "draft",
        ...(note.quote ? { quote: note.quote } : {}),
        ...(note.sectionHeading ? { sectionHeading: note.sectionHeading } : {}),
      });
      return c.id;
    }
    const c = await this.addDesignComment({
      designId: note.artifactId,
      screenId: note.screenId ?? "",
      body: note.body,
      state: "draft",
      ...(note.anchor ? { anchor: note.anchor } : {}),
      ...(note.region ? { region: note.region } : {}),
    });
    return c.id;
  }

  /**
   * Sends stored draft comments to the agent via `POST /api/v1/reviews/send` using the
   * daemon's `items[]` contract: one item per artifact with its exact `commentIds`.
   * Notes without a stored `commentId` are persisted first. On daemons without the
   * unified route, falls back to a Main message that cites every note.
   */
  async sendReview(
    notes: ReviewNote[],
    targetThreadId = "main",
    options?: { async?: boolean },
  ): Promise<ReviewSendResult> {
    const useAsync = options?.async !== false;
    return this.withFallback<ReviewSendResult>(
      async () => {
        const stored: { note: ReviewNote; commentId: string }[] = [];
        for (const note of notes) {
          const commentId = note.commentId ?? (await this.persistDraft(note));
          stored.push({ note, commentId });
        }
        const byArtifact = new Map<
          string,
          { artifactKind: "page" | "design"; artifactId: string; commentIds: string[] }
        >();
        for (const { note, commentId } of stored) {
          const key = `${note.artifactKind}:${note.artifactId}`;
          const item = byArtifact.get(key) ?? {
            artifactKind: note.artifactKind,
            artifactId: note.artifactId,
            commentIds: [],
          };
          item.commentIds.push(commentId);
          byArtifact.set(key, item);
        }
        const out = await this.post<{
          ok?: boolean;
          reviewBatchId?: string;
          targetThreadId?: string;
          sentCount?: number;
          sentCommentIds?: string[];
          fallbackToMain?: boolean;
        }>("/api/v1/reviews/send", {
          targetThreadId,
          async: useAsync,
          items: [...byArtifact.values()],
        });
        const sentCount = Number(out?.sentCount ?? 0);
        const confirmedIds = new Set(Array.isArray(out?.sentCommentIds) ? out.sentCommentIds : []);
        const sentDraftIds = stored
          .filter((s) => confirmedIds.has(s.commentId))
          .map((s) => s.note.id);
        if (out?.ok === false || sentCount <= 0 || sentDraftIds.length === 0) {
          throw new Error("Daemon confirmed no review comments");
        }
        return {
          ok: true,
          via: "reviews",
          sentCount,
          sentDraftIds,
          ...(out.reviewBatchId ? { reviewBatchId: out.reviewBatchId } : {}),
          ...(out.targetThreadId ? { targetThreadId: out.targetThreadId } : {}),
          ...(out.fallbackToMain !== undefined ? { fallbackToMain: out.fallbackToMain } : {}),
        };
      },
      async () => {
        await this.sendMessage(targetThreadId, formatReviewMessage(notes));
        return {
          ok: true,
          via: "message",
          sentCount: notes.length,
          sentDraftIds: notes.map((n) => n.id),
        };
      },
    );
  }

  async library(): Promise<{ pages: PageSummary[]; designs: DesignSummary[] }> {
    return this.withFallback(
      () => this.get<{ pages: PageSummary[]; designs: DesignSummary[] }>("/api/v1/library"),
      async () => {
        const [pages, designs] = await Promise.all([
          this.listPages().catch(() => []),
          this.listDesigns().catch(() => []),
        ]);
        return { pages, designs };
      },
    );
  }

  /**
   * Uploads a recording to `POST /api/v1/audio/transcribe` as real bytes: the body is
   * the raw audio with its MIME type as Content-Type (and `?mimeType=`), which fkd
   * forwards upstream as multipart. Daemons that only understand the JSON envelope
   * (`{ audioBase64, mimeType, filename }`) get a retry in that shape on 400/415.
   * Throws a missing-route FkdError on daemons without transcription.
   */
  async transcribe(audio: Blob | Uint8Array, mimeType = "audio/webm"): Promise<string> {
    const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(await audio.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error("Empty recording");
    const type = (audio instanceof Blob && audio.type) || mimeType;
    const filename = `dictation.${audioExt(type)}`;
    const route = `/api/v1/audio/transcribe?mimeType=${encodeURIComponent(type)}`;
    const routeKey = "POST /api/v1/audio/transcribe";
    if (this.missing.has(routeKey)) throw new FkdError("Unknown API route", 404, routeKey);
    try {
      const res = await this.rawBytes(route, bytes, type);
      return this.parse<{ text?: string }>(res, routeKey)?.text ?? "";
    } catch (error) {
      if (!(error instanceof FkdError) || (error.status !== 400 && error.status !== 415)) {
        throw error;
      }
      const out = await this.post<{ text?: string }>(
        "/api/v1/audio/transcribe",
        { audioBase64: bytesToBase64(bytes), mimeType: type, filename },
        60_000,
      );
      return out?.text ?? "";
    }
  }

  async themeWeather(timeZone: string | null): Promise<Sky> {
    const qs = timeZone ? `?tz=${encodeURIComponent(timeZone)}` : "";
    try {
      const res = await this.get<Sky>(`/api/v1/theme/weather${qs}`);
      return res ?? { place: null, weather: null };
    } catch (err) {
      if (isMissingRoute(err)) return { place: null, weather: null };
      throw err;
    }
  }

  async themeWeatherSearch(query: string): Promise<PlaceSuggestion[]> {
    try {
      const res = await this.get<{ results?: PlaceSuggestion[] }>(
        `/api/v1/theme/weather/search?q=${encodeURIComponent(query)}`,
      );
      return res?.results ?? [];
    } catch (err) {
      if (isMissingRoute(err)) return [];
      throw err;
    }
  }

  async themeWeatherSetCity(city: CitySelection): Promise<Sky> {
    const payload =
      city === null || typeof city === "string"
        ? { city }
        : {
            name: city.name,
            latitude: city.latitude,
            longitude: city.longitude,
            ...(city.admin1 ? { admin1: city.admin1 } : {}),
            ...(city.country ? { country: city.country } : {}),
          };
    const res = await this.post<Sky>("/api/v1/theme/weather/city", payload);
    return res ?? { place: null, weather: null };
  }

  async themeSky(timeZone: string | null): Promise<TonightSettings> {
    const qs = timeZone ? `?tz=${encodeURIComponent(timeZone)}` : "";
    try {
      const res = await this.get<TonightSettings>(`/api/v1/theme/sky${qs}`);
      return res ?? { place: null, view: "follow", previewAt: null };
    } catch (err) {
      if (isMissingRoute(err)) return { place: null, view: "follow", previewAt: null };
      throw err;
    }
  }

  async themeSkySetOptions(patch: {
    view?: SkyView;
    previewAt?: number | null;
  }): Promise<TonightSettings> {
    const res = await this.post<TonightSettings>("/api/v1/theme/sky", patch);
    return res ?? { place: null, view: patch.view ?? "follow", previewAt: patch.previewAt ?? null };
  }
}

function audioExt(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.includes("wav")) return "wav";
  if (base.includes("mp4") || base.includes("m4a") || base.includes("aac")) return "m4a";
  if (base.includes("mpeg") || base.includes("mp3")) return "mp3";
  if (base.includes("ogg")) return "ogg";
  return "webm";
}

export function formatReviewMessage(notes: ReviewNote[]): string {
  const lines = [`Review notes (${notes.length}):`];
  const byArtifact = new Map<string, ReviewNote[]>();
  for (const note of notes) {
    const key = `${note.artifactKind}:${note.artifactId}`;
    byArtifact.set(key, [...(byArtifact.get(key) ?? []), note]);
  }
  for (const group of byArtifact.values()) {
    const first = group[0];
    if (!first) continue;
    lines.push(
      "",
      `${first.artifactKind === "page" ? "Page" : "Design"} ${first.artifactId} · ${first.artifactTitle}`,
    );
    for (const note of group) {
      const where = note.quote
        ? `“${note.quote}”`
        : note.pin !== undefined
          ? `pin ${note.pin}${note.screenId ? ` on ${note.screenId}` : ""}`
          : "general";
      lines.push(`- ${where}: ${note.body}`);
    }
  }
  return lines.join("\n");
}
