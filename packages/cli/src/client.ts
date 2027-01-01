import http from "node:http";
import path from "node:path";
import type {
  ApprovalRecord,
  BlobHash,
  CanonicalInboxItem,
  ExtensionActionResult,
  ExtensionCommandResult,
  ExtensionManifest,
  ExtensionReloadResult,
  ExtensionViewPayload,
  ExternalRefRecord,
  HostExecInput,
  HostExecResult,
  HostsListResult,
  InboxReplyRequest,
  InboxReplyResult,
  InboxSnapshot,
  LedgerEntry,
  ModelInfo,
  PitchforkClient,
  PitchforkClientEvent,
  PitchforkProviderStatus,
  PitchforkSettings,
  PitchforkSnapshotRequest,
  PitchforkSnapshotResponse,
  PitchforkStatusSnapshot,
  PitchforkThreadDetail,
  PitchforkWikiNodeDetail,
  PitchforkWikiTreeEntry,
  SearchHit,
  SegmentRecord,
  SendMainResult,
  SendThreadResult,
  ThreadFileDiff,
  ThreadRecord,
  ThreadReview,
  WikiProposalRecord,
} from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";
import WebSocket from "ws";
import { changeInbox, parseActivity, readInboxCompat } from "./attention-compat.js";
import type { PitchforkDaemonConfig } from "./config.js";
import { loadDaemonConfig } from "./config.js";
import { closePages, pagesClient } from "./extensions/pages.js";
import { tasksStoreFor } from "./extensions/tasks.js";
import { triageControllerFor } from "./extensions/triage.js";
import { pagesTransport } from "./pages-api.js";
import { startPitchforkDaemon } from "./server.js";
import { SettingsStore } from "./settings.js";

const MODEL_CACHE_TTL_MS = 30_000;

/**
 * Wraps a live in-process `PitchforkRuntime` as a `PitchforkClient` with zero HTTP serialization overhead.
 */
export function createDirectPitchforkClient(
  runtime: PitchforkRuntime,
  options: {
    readonly defaultProvider: string;
    readonly dataDir?: string;
    readonly extensions?: ExtensionHost;
    readonly onClose?: () => Promise<void>;
  },
): PitchforkClient {
  const modelCache = new Map<
    string,
    { readonly fetchedAt: number; readonly models: readonly ModelInfo[] }
  >();
  const settingsStore = options.dataDir ? new SettingsStore(options.dataDir) : null;
  let memorySettings: PitchforkSettings = {};

  return {
    ...pagesClient(runtime),
    async status(): Promise<PitchforkStatusSnapshot> {
      const currentSettings = settingsStore ? settingsStore.read() : memorySettings;
      return {
        latestSeq: runtime.store.ledger.getLatestSeq(),
        wikiCommit: runtime.wiki.getHeadCommit(),
        defaultProvider: currentSettings.defaultProvider ?? options.defaultProvider,
        activeMainSegment: runtime.store.ledger.getActiveSegment("main"),
        activeThreads: runtime.store.ledger.listThreads({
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
        pendingApprovalsCount: runtime.store.ledger.listApprovals("pending").length,
        pendingWikiProposalsCount: runtime.store.ledger.listWikiProposals("pending").length,
        providers: runtime.providers
          .list()
          .map((p) => ({ id: p.id(), capabilities: p.capabilities() })),
      };
    },

    async snapshot(opts?: PitchforkSnapshotRequest): Promise<PitchforkSnapshotResponse> {
      const currentSettings = settingsStore ? settingsStore.read() : memorySettings;
      const latestSeq = runtime.store.ledger.getLatestSeq();
      const wikiCommit = runtime.wiki.getHeadCommit();
      const pendingApprovals = runtime.store.ledger.listApprovals("pending");
      const pendingProposals = runtime.store.ledger.listWikiProposals("pending");
      const usage = runtime.listUsage();
      const status: PitchforkStatusSnapshot = {
        latestSeq,
        wikiCommit,
        defaultProvider: currentSettings.defaultProvider ?? options.defaultProvider,
        activeMainSegment: runtime.store.ledger.getActiveSegment("main"),
        activeThreads: runtime.store.ledger.listThreads({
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
        usage,
        pendingApprovalsCount: pendingApprovals.length,
        pendingWikiProposalsCount: pendingProposals.length,
        providers: runtime.providers
          .list()
          .map((p) => ({ id: p.id(), capabilities: p.capabilities() })),
      };
      const entries = runtime.store.ledger.readRange({ limit: opts?.ledgerLimit ?? 80 });
      const threads = runtime.store.ledger.listThreads({ limit: opts?.threadsLimit ?? 50 });
      const needWiki = opts?.knownWikiCommit !== wikiCommit;
      const queuedMessages = tasksStoreFor(runtime)?.listAllQueuedMessages() ?? {};
      return {
        status,
        ...(opts?.includeSettings ? { settings: currentSettings } : {}),
        ledger: { entries, latestSeq },
        threads,
        queuedMessages,
        usage,
        ...(opts?.includeApprovals || pendingApprovals.length > 0
          ? { approvals: pendingApprovals }
          : {}),
        ...(opts?.includeProposals || pendingProposals.length > 0
          ? { proposals: pendingProposals }
          : {}),
        ...(needWiki
          ? {
              wiki: {
                wikiCommit,
                entries: runtime.wiki.buildTreeMap().map((e) => ({
                  path: e.path,
                  title: e.title,
                  summary: e.summary,
                  involvement: e.involvement,
                })),
              },
            }
          : {}),
      };
    },

    async getSettings(): Promise<PitchforkSettings> {
      return settingsStore ? settingsStore.read() : memorySettings;
    },

    async updateSettings(patch: Partial<PitchforkSettings>): Promise<PitchforkSettings> {
      const next = settingsStore
        ? settingsStore.update(patch)
        : {
            ...memorySettings,
            ...patch,
            ...(patch.attention
              ? { attention: { ...memorySettings.attention, ...patch.attention } }
              : {}),
          };
      if (!settingsStore) memorySettings = next;
      if (patch.attention)
        runtime.updateConfig({ attention: { ...runtime.config.attention, ...next.attention } });
      return next;
    },

    async providers(): Promise<readonly PitchforkProviderStatus[]> {
      const savedProviders =
        (settingsStore ? settingsStore.read() : memorySettings).providers ?? {};
      return Promise.all(
        runtime.providers.list().map(async (p) => {
          const id = p.id();
          const userCfg = savedProviders[id];
          const rawHealth = await p
            .health()
            .catch((e) => ({ status: "unavailable" as const, message: String(e) }));
          const status =
            rawHealth.status === "ready" || (rawHealth.status as string) === "ok"
              ? ("ready" as const)
              : rawHealth.status === "auth_required" || rawHealth.status === "needs_login"
                ? ("needs_login" as const)
                : ("unavailable" as const);
          return {
            id,
            capabilities: p.capabilities(),
            health: {
              status,
              ...("version" in rawHealth && rawHealth.version !== undefined
                ? { version: rawHealth.version }
                : {}),
              ...(rawHealth.message !== undefined ? { message: rawHealth.message } : {}),
            },
            enabled: userCfg?.enabled !== false,
            ...(userCfg?.defaultModel !== undefined ? { defaultModel: userCfg.defaultModel } : {}),
            ...(userCfg?.baseUrl !== undefined ? { baseUrl: userCfg.baseUrl } : {}),
            ...(userCfg?.apiKeyEnv !== undefined ? { apiKeyEnv: userCfg.apiKeyEnv } : {}),
          };
        }),
      );
    },

    async listModels(provider, opts) {
      const adapter = runtime.providers.get(provider);
      const cacheKey = `${provider}::${opts?.cwd ?? ""}`;
      const cached = !opts?.refresh ? modelCache.get(cacheKey) : undefined;
      if (cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
        return cached.models;
      }
      const models = await adapter.listModels(opts?.cwd);
      modelCache.set(cacheKey, { fetchedAt: Date.now(), models });
      return models;
    },

    async readLedger(opts) {
      const entries = runtime.store.ledger.readRange({
        limit: opts?.limit ?? 60,
        ...(opts?.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        ...(opts?.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        ...(opts?.kinds !== undefined ? { kinds: opts.kinds } : {}),
      });
      return { entries, latestSeq: runtime.store.ledger.getLatestSeq() };
    },

    async search(query, opts) {
      return runtime.store.search.search({
        query,
        scope: opts?.scope ?? "all",
        limit: opts?.limit ?? 25,
      });
    },

    async sendMain(text, opts): Promise<SendMainResult> {
      const trimmed = text.trim();
      if (!trimmed) throw new Error("text is required");
      if (trimmed === "/new") {
        const segment = await runtime.resetSegment("main");
        return { reset: true, action: "reset", segment };
      }
      const hasModel = opts !== undefined && Object.hasOwn(opts, "model");
      const msgOpts = {
        ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
        ...(hasModel ? { model: opts.model ?? "" } : {}),
        ...(opts?.reasoningLevel !== undefined ? { reasoningLevel: opts.reasoningLevel } : {}),
        ...(opts?.replyToEntryId !== undefined ? { replyToEntryId: opts.replyToEntryId } : {}),
        ...(opts?.quotedText !== undefined ? { quotedText: opts.quotedText } : {}),
        ...(opts?.attachmentBlobs && opts.attachmentBlobs.length > 0
          ? { attachmentBlobs: opts.attachmentBlobs }
          : {}),
      };
      const triageCtrl = triageControllerFor(runtime);
      const tasksStore = tasksStoreFor(runtime);
      const mainBusy =
        runtime.hasActiveTurn("main") || (tasksStore?.hasUnheldQueuedMessages("main") ?? false);
      const effectiveMainConcurrency = runtime.config.mainConcurrency ?? "fork_and_merge";

      if (opts?.mode === "queue" && tasksStore) {
        const { item } = tasksStore.enqueueMessage("main", { text: trimmed, ...msgOpts });
        return { accepted: true, action: "queued", queued: true, item };
      }

      if (mainBusy && effectiveMainConcurrency === "fork_and_merge") {
        const { entry, turnId, completion } = await runtime.dispatchConcurrentMainTurn(
          trimmed,
          Object.keys(msgOpts).length > 0 ? msgOpts : undefined,
        );
        if (opts?.async) {
          void completion.catch(() => {});
          return {
            accepted: true,
            action: "concurrent_forked",
            concurrentForked: true,
            entry,
            turnId,
          };
        }
        const replyEntry = await completion;
        return {
          entry: replyEntry,
          userEntry: entry,
          action: "concurrent_forked",
          concurrentForked: true,
          turnId,
        };
      }

      if (mainBusy) {
        if (triageCtrl && triageCtrl.getEffectiveMode() === "auto_fork") {
          const autoForked = await triageCtrl.tryPreDispatchAutoFork({
            text: trimmed,
            ...msgOpts,
            forceBusy: true,
          });
          if (autoForked) {
            return {
              action: "auto_forked",
              autoForked: true,
              entry: autoForked.entry,
              thread: autoForked.thread,
              tag: autoForked.tag,
            };
          }
        }
        if (tasksStore) {
          const { item } = tasksStore.enqueueMessage("main", { text: trimmed, ...msgOpts });
          return { accepted: true, action: "queued", queued: true, item };
        }
      } else if (triageCtrl && triageCtrl.getEffectiveMode() === "auto_fork") {
        const autoForked = await triageCtrl.tryPreDispatchAutoFork({
          text: trimmed,
          ...msgOpts,
        });
        if (autoForked) {
          return {
            action: "auto_forked",
            autoForked: true,
            entry: autoForked.entry,
            thread: autoForked.thread,
            tag: autoForked.tag,
          };
        }
      }

      if (opts?.async) {
        void runtime
          .sendMainMessage(trimmed, Object.keys(msgOpts).length > 0 ? msgOpts : undefined)
          .catch(() => {});
        return { accepted: true, action: "dispatched" };
      }
      const entry = await runtime.sendMainMessage(
        trimmed,
        Object.keys(msgOpts).length > 0 ? msgOpts : undefined,
      );
      return { entry, action: "dispatched" };
    },

    async switchMain(provider, model) {
      return runtime.switchProvider("main", provider, model);
    },

    async resetMain() {
      return runtime.resetSegment("main");
    },

    async interrupt(ownerId = "main", options) {
      return runtime.interruptOwner(ownerId, undefined, options);
    },

    async listThreads(opts) {
      return runtime.store.ledger.listThreads({
        limit: opts?.limit ?? 50,
        ...(opts?.parentId !== undefined ? { parentId: opts.parentId } : {}),
        ...(opts?.statuses !== undefined ? { statuses: opts.statuses } : {}),
      });
    },

    async readThread(threadId, opts): Promise<PitchforkThreadDetail> {
      const res = await runtime.readThreadFormatted(threadId, {
        detail: opts?.detail ?? "tools",
        ...(opts?.fromEvent !== undefined ? { fromEvent: opts.fromEvent } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.eventId !== undefined ? { eventId: opts.eventId } : {}),
      });
      const subtree =
        !res.external && res.thread
          ? runtime.store.ledger.listSubtree(res.thread.rootAncestorId)
          : [];
      return { ...res, subtree };
    },

    async sendThread(threadId, text, opts): Promise<SendThreadResult> {
      const trimmed = text.trim();
      if (!trimmed) throw new Error("text is required");
      if (trimmed === "/new") {
        const segment = await runtime.resetSegment(threadId);
        return { reset: true, action: "reset", segment };
      }
      const hasModel = opts !== undefined && Object.hasOwn(opts, "model");
      const msgOpts = {
        ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
        ...(hasModel ? { model: opts.model ?? "" } : {}),
        ...(opts?.reasoningLevel !== undefined ? { reasoningLevel: opts.reasoningLevel } : {}),
        ...(opts?.replyToEntryId !== undefined ? { replyToEntryId: opts.replyToEntryId } : {}),
        ...(opts?.quotedText !== undefined ? { quotedText: opts.quotedText } : {}),
        ...(opts?.attachmentBlobs && opts.attachmentBlobs.length > 0
          ? { attachmentBlobs: opts.attachmentBlobs }
          : {}),
      };
      const tasksStore = tasksStoreFor(runtime);
      const thread = runtime.store.ledger.getThread(threadId);
      const threadBusy =
        Boolean(thread && thread.status !== "landed" && thread.status !== "discarded") &&
        (runtime.listActiveTurns().some((t) => t.ownerId === threadId) ||
          (tasksStore?.hasUnheldQueuedMessages(threadId) ?? false));
      if (threadBusy && tasksStore) {
        const { item } = tasksStore.enqueueMessage(threadId, { text: trimmed, ...msgOpts });
        return { accepted: true, action: "queued", queued: true, item };
      }
      const event = await runtime.sendThreadMessage(
        threadId,
        trimmed,
        msgOpts,
        opts?.async ? "async" : "wait",
      );
      return opts?.async
        ? { accepted: true, action: "dispatched" }
        : { event, action: "dispatched" };
    },

    async switchThread(threadId, provider, model) {
      return runtime.switchProvider(threadId, provider, model);
    },

    async resetThread(threadId) {
      return runtime.resetSegment(threadId);
    },

    async forkThread(input) {
      return runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { ...input, wikiPaths: input.wikiPaths ?? ["/root.md"] },
      );
    },

    getThreadReview: async (id) => runtime.getThreadReview(id),
    getThreadFileDiff: async (id, filePath) => runtime.getThreadFileDiff(id, filePath),
    steerThread: (id, message, opts) =>
      runtime.steerThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        id,
        message,
        opts?.interrupt,
      ),
    closeInteractiveThread: (threadId, summary) =>
      runtime.closeInteractiveThread(threadId, summary),
    async landThread(threadId, summary, opts) {
      return runtime.landThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { threadId, summary, ...opts },
      );
    },

    async waitThreads(threadIds, timeoutMs) {
      return runtime.waitForThreads(threadIds, timeoutMs);
    },

    async discardThread(threadId, reason, opts) {
      return runtime.discardThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        threadId,
        reason,
        opts,
      );
    },

    getInbox: () => readInboxCompat(runtime, options.extensions),
    reportClientActivity: async (activity) => runtime.reportClientActivity(parseActivity(activity)),
    snoozeInboxItem: async (id, until) => changeInbox(runtime, id, "snoozed", until),
    dismissInboxItem: async (id) => changeInbox(runtime, id, "dismissed"),
    resolveInboxItem: async (id) => changeInbox(runtime, id, "resolved"),

    async listApprovals(status) {
      return runtime.store.ledger.listApprovals(status);
    },

    async resolveApproval(approvalId, response) {
      return runtime.resolveInteraction(approvalId, response);
    },

    async wikiTree() {
      const entries: PitchforkWikiTreeEntry[] = runtime.wiki.buildTreeMap().map((e) => ({
        path: e.path,
        title: e.title,
        summary: e.summary,
        involvement: e.involvement,
      }));
      return { wikiCommit: runtime.wiki.getHeadCommit(), entries };
    },

    async wikiRead(wikiPath): Promise<PitchforkWikiNodeDetail> {
      const node = runtime.wiki.readNode(wikiPath);
      if (!node) throw new Error(`Wiki node not found: ${wikiPath}`);
      return {
        path: node.path,
        raw: node.raw,
        title: node.frontmatter.title,
        summary: node.frontmatter.summary,
      };
    },

    async wikiWrite(wikiPath, content, reason) {
      const committed = runtime.writeWikiNodeHuman(wikiPath, content, reason);
      const node = runtime.wiki.readNode(committed.path);
      if (!node) throw new Error(`Wiki node missing after write: ${committed.path}`);
      return {
        gitCommit: committed.gitCommit,
        node: {
          path: node.path,
          raw: node.raw,
          title: node.frontmatter.title,
          summary: node.frontmatter.summary,
        },
      };
    },

    async uploadBlob(input) {
      const buf = Buffer.from(input.contentBase64, "base64");
      const put = runtime.store.blobs.put(buf);
      const hex = put.blobHash.slice("sha256:".length);
      return {
        hash: put.blobHash,
        sizeBytes: put.bytes,
        path: path.join(runtime.store.dataDir, "blobs", hex.slice(0, 2), hex),
      };
    },

    async wikiProposals(status) {
      return runtime.store.ledger.listWikiProposals(status);
    },

    async approveWikiProposal(proposalId) {
      return runtime.approveWikiProposal(proposalId);
    },

    async rejectWikiProposal(proposalId, reason) {
      return runtime.rejectWikiProposal(proposalId, reason);
    },

    async attachSession(input) {
      return runtime.attachExternalSession(input);
    },

    async listExtensions(): Promise<readonly ExtensionManifest[]> {
      return options.extensions ? options.extensions.listManifests() : [];
    },

    async getExtensionView(extensionId, viewId): Promise<ExtensionViewPayload> {
      if (!options.extensions) throw new Error("Extensions host not available");
      return options.extensions.getView(extensionId, viewId);
    },

    async invokeExtensionAction(extensionId, actionId, payload): Promise<ExtensionActionResult> {
      if (!options.extensions) throw new Error("Extensions host not available");
      return options.extensions.invokeAction(extensionId, actionId, payload);
    },

    async runExtensionCommand(extensionId, command, args): Promise<ExtensionCommandResult> {
      if (!options.extensions) throw new Error("Extensions host not available");
      return options.extensions.runCommand(extensionId, command, args);
    },

    async reloadExtensions(): Promise<ExtensionReloadResult> {
      if (!options.extensions) throw new Error("Extensions host not available");
      return options.extensions.reloadUserExtensions();
    },

    subscribe(listener) {
      return runtime.onEvent((event) => {
        listener(event as PitchforkClientEvent);
      });
    },

    async close() {
      if (options.onClose) {
        await options.onClose();
      } else {
        await runtime.shutdown();
      }
      closePages(runtime);
    },
  };
}

/**
 * Starts an embedded in-process Pitchfork instance (with an ephemeral loopback `/mcp` server on
 * `127.0.0.1:0` so child providers can call Pitchfork MCP tools) and returns a `PitchforkClient`.
 */
export async function startEmbeddedPitchforkClient(
  overrides: Partial<PitchforkDaemonConfig> = {},
): Promise<{
  readonly client: PitchforkClient;
  readonly dataDir: string;
  readonly mcpUrl: string;
}> {
  const config = loadDaemonConfig({
    ...overrides,
    host: "127.0.0.1",
    port: 0,
  });
  const daemon = await startPitchforkDaemon({ config });
  const client = createDirectPitchforkClient(daemon.runtime, {
    defaultProvider: config.defaultProvider,
    dataDir: config.dataDir,
    extensions: daemon.extensions,
    onClose: () => daemon.close(),
  });
  return {
    client,
    dataDir: config.dataDir,
    mcpUrl: `${daemon.baseUrl}/mcp`,
  };
}

export interface HttpPitchforkClientOptions {
  /** Unix domain socket path for local `fkd` (preferred when present). */
  readonly socketPath?: string;
  /** Remote or loopback HTTP base URL (used when `socketPath` is not set). */
  readonly baseUrl?: string;
  readonly apiToken?: string;
}

/**
 * Connects to a running `fkd` daemon over a local Unix domain socket (`fkd.sock`, keep-alive HTTP + `ws+unix://`)
 * or over remote HTTP REST + WebSocket (`--url`).
 */
export function createHttpPitchforkClient(options: HttpPitchforkClientOptions): PitchforkClient {
  const socketPath = options.socketPath;
  const baseUrl = options.baseUrl?.replace(/\/$/, "");
  if (!socketPath && !baseUrl) {
    throw new Error("createHttpPitchforkClient requires either socketPath or baseUrl");
  }
  const unixAgent = socketPath ? new http.Agent({ keepAlive: true, maxSockets: 8 }) : null;
  const listeners = new Set<(event: PitchforkClientEvent) => void>();
  let ws: WebSocket | null = null;
  let hasConnectedOnce = false;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function reqOverUnix<T>(route: string, init?: RequestInit): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      const headers: Record<string, string | number> = {
        "Content-Type": "application/json",
        ...(options.apiToken ? { Authorization: `Bearer ${options.apiToken}` } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      };
      if (bodyStr !== undefined) {
        headers["Content-Length"] = Buffer.byteLength(bodyStr, "utf8");
      }

      const request = http.request(
        {
          socketPath: socketPath!,
          path: route,
          method: init?.method ?? "GET",
          headers,
          agent: unixAgent ?? undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              const text = Buffer.concat(chunks).toString("utf8");
              const data = (text ? JSON.parse(text) : {}) as T & { error?: string };
              const status = res.statusCode ?? 500;
              if (status < 200 || status >= 300) {
                reject(new Error(data.error ?? `HTTP ${status}`));
                return;
              }
              resolve(data);
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      request.on("error", reject);
      if (bodyStr !== undefined) {
        request.write(bodyStr);
      }
      request.end();
    });
  }

  async function inboxAction(id: string, action: string, deferredUntil?: string) {
    return (
      await req<{ item: CanonicalInboxItem }>(`/api/v1/inbox/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
        body: JSON.stringify({ deferredUntil }),
      })
    ).item;
  }

  async function req<T>(route: string, init?: RequestInit): Promise<T> {
    if (socketPath) {
      return reqOverUnix<T>(route, init);
    }
    const res = await fetch(`${baseUrl!}${route}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(options.apiToken ? { Authorization: `Bearer ${options.apiToken}` } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const text = await res.text();
    const data = (text ? JSON.parse(text) : {}) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    return data;
  }

  function ensureWsConnected(): void {
    if (closed || ws || listeners.size === 0) return;
    const qs = options.apiToken ? `?token=${encodeURIComponent(options.apiToken)}` : "";
    const wsUrl = socketPath
      ? `ws+unix://${socketPath}:/api/ws${qs}`
      : `${baseUrl!.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:")}/api/ws${qs}`;
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.on("open", () => {
      if (hasConnectedOnce) {
        for (const listener of listeners) {
          try {
            listener({ type: "reconnected" });
          } catch {
            // isolate subscriber errors
          }
        }
      }
      hasConnectedOnce = true;
    });

    socket.on("message", (raw) => {
      try {
        const event = JSON.parse(raw.toString("utf8")) as PitchforkClientEvent;
        for (const listener of listeners) {
          try {
            listener(event);
          } catch {
            // isolate subscriber errors
          }
        }
      } catch {
        // ignore malformed frames
      }
    });

    const scheduleReconnect = () => {
      if (ws === socket) ws = null;
      if (closed || listeners.size === 0) return;
      if (reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureWsConnected();
      }, 1_000);
    };

    socket.on("close", scheduleReconnect);
    socket.on("error", () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    });
  }

  return {
    ...pagesTransport((method, input) =>
      req(`/api/v1/pages/${method}`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    ),
    status: () => req<PitchforkStatusSnapshot>("/api/v1/status"),
    snapshot: (opts) => {
      const qs = new URLSearchParams();
      if (opts?.ledgerLimit !== undefined) qs.set("ledger_limit", String(opts.ledgerLimit));
      if (opts?.threadsLimit !== undefined) qs.set("threads_limit", String(opts.threadsLimit));
      if (opts?.knownWikiCommit !== undefined) qs.set("wiki_commit", opts.knownWikiCommit);
      if (opts?.includeSettings) qs.set("include_settings", "1");
      if (opts?.includeApprovals) qs.set("include_approvals", "1");
      if (opts?.includeProposals) qs.set("include_proposals", "1");
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return req<PitchforkSnapshotResponse>(`/api/v1/snapshot${suffix}`);
    },
    getSettings: async () =>
      (await req<{ settings: PitchforkSettings }>("/api/v1/settings")).settings,
    updateSettings: async (patch) =>
      (
        await req<{ settings: PitchforkSettings }>("/api/v1/settings", {
          method: "PATCH",
          body: JSON.stringify(patch),
        })
      ).settings,
    providers: async () =>
      (await req<{ providers: PitchforkProviderStatus[] }>("/api/v1/providers")).providers,
    listModels: async (provider, opts) => {
      const qs = new URLSearchParams();
      if (opts?.refresh) qs.set("refresh", "1");
      if (opts?.cwd) qs.set("cwd", opts.cwd);
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      const res = await req<{ models: ModelInfo[] }>(
        `/api/v1/providers/${encodeURIComponent(provider)}/models${suffix}`,
      );
      return res.models;
    },
    readLedger: (opts) => {
      const qs = new URLSearchParams({ limit: String(opts?.limit ?? 60) });
      if (opts?.beforeSeq !== undefined) qs.set("before_seq", String(opts.beforeSeq));
      if (opts?.afterSeq !== undefined) qs.set("after_seq", String(opts.afterSeq));
      if (opts?.kinds && opts.kinds.length > 0) qs.set("kinds", opts.kinds.join(","));
      return req<{ entries: LedgerEntry[]; latestSeq: number }>(`/api/v1/ledger?${qs.toString()}`);
    },
    search: async (query, opts) => {
      const qs = new URLSearchParams({ q: query });
      if (opts?.scope) qs.set("scope", opts.scope);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      return (await req<{ hits: SearchHit[] }>(`/api/v1/search?${qs.toString()}`)).hits;
    },
    sendMain: (text, opts) =>
      req<SendMainResult>("/api/v1/main/message", {
        method: "POST",
        body: JSON.stringify({ text, ...(opts ?? {}) }),
      }),
    switchMain: async (provider, model) =>
      (
        await req<{ segment: SegmentRecord }>("/api/v1/main/switch", {
          method: "POST",
          body: JSON.stringify({ provider, ...(model !== undefined ? { model } : {}) }),
        })
      ).segment,
    resetMain: async () =>
      (await req<{ segment: SegmentRecord }>("/api/v1/main/reset", { method: "POST" })).segment,
    interrupt: (ownerId = "main", options) =>
      ownerId === "main"
        ? req<{ interrupted: boolean }>("/api/v1/main/interrupt", {
            method: "POST",
            ...(options?.turnIds !== undefined
              ? { body: JSON.stringify({ turnIds: options.turnIds }) }
              : {}),
          })
        : req<{ interrupted: boolean }>(
            `/api/v1/threads/${encodeURIComponent(ownerId)}/interrupt`,
            {
              method: "POST",
            },
          ),
    listThreads: async (opts) => {
      const qs = new URLSearchParams();
      if (opts?.statuses && opts.statuses.length > 0) qs.set("status", opts.statuses.join(","));
      if (opts?.parentId !== undefined) qs.set("parent_id", opts.parentId);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
      return (await req<{ threads: ThreadRecord[] }>(`/api/v1/threads${suffix}`)).threads;
    },
    readThread: (threadId, opts) => {
      const qs = new URLSearchParams({ detail: opts?.detail ?? "tools" });
      if (opts?.fromEvent !== undefined) qs.set("from_event", String(opts.fromEvent));
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      if (opts?.eventId !== undefined) qs.set("event_id", String(opts.eventId));
      return req<PitchforkThreadDetail>(
        `/api/v1/threads/${encodeURIComponent(threadId)}?${qs.toString()}`,
      );
    },
    sendThread: (threadId, text, opts) =>
      req<SendThreadResult>(`/api/v1/threads/${encodeURIComponent(threadId)}/message`, {
        method: "POST",
        body: JSON.stringify({ text, ...(opts ?? {}) }),
      }),
    switchThread: async (threadId, provider, model) =>
      (
        await req<{ segment: SegmentRecord }>(
          `/api/v1/threads/${encodeURIComponent(threadId)}/switch`,
          {
            method: "POST",
            body: JSON.stringify({ provider, ...(model !== undefined ? { model } : {}) }),
          },
        )
      ).segment,
    resetThread: async (threadId) =>
      (
        await req<{ segment: SegmentRecord }>(
          `/api/v1/threads/${encodeURIComponent(threadId)}/reset`,
          {
            method: "POST",
          },
        )
      ).segment,
    forkThread: async (input) =>
      (
        await req<{ thread: ThreadRecord }>("/api/v1/threads/fork", {
          method: "POST",
          body: JSON.stringify(input),
        })
      ).thread,
    getThreadReview: (id) => req<ThreadReview>(`/api/v1/threads/${encodeURIComponent(id)}/review`),
    getThreadFileDiff: (id, filePath) =>
      req<ThreadFileDiff>(
        `/api/v1/threads/${encodeURIComponent(id)}/diff?path=${encodeURIComponent(filePath)}`,
      ),
    steerThread: (id, message, opts) =>
      req<{ steered: boolean }>(`/api/v1/threads/${encodeURIComponent(id)}/steer`, {
        method: "POST",
        body: JSON.stringify({ message, ...opts }),
      }),
    closeInteractiveThread: async (threadId, summary) =>
      (
        await req<{ thread: ThreadRecord }>(
          `/api/v1/threads/${encodeURIComponent(threadId)}/close`,
          {
            method: "POST",
            body: JSON.stringify({ summary }),
          },
        )
      ).thread,
    landThread: async (threadId, summary, opts) =>
      (
        await req<{ thread: ThreadRecord }>(
          `/api/v1/threads/${encodeURIComponent(threadId)}/land`,
          {
            method: "POST",
            body: JSON.stringify({ summary, ...opts }),
          },
        )
      ).thread,
    waitThreads: async (threadIds, timeoutMs) =>
      (
        await req<{ threads: ThreadRecord[] }>("/api/v1/threads/wait", {
          method: "POST",
          body: JSON.stringify({ threadIds, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),
        })
      ).threads,
    discardThread: async (threadId, reason, opts) =>
      (
        await req<{ thread: ThreadRecord }>(
          `/api/v1/threads/${encodeURIComponent(threadId)}/discard`,
          {
            method: "POST",
            body: JSON.stringify({ reason, ...opts }),
          },
        )
      ).thread,
    getInbox: () => req<InboxSnapshot>("/api/v1/inbox"),
    reportClientActivity: async (activity) => {
      await req("/api/v1/client/activity", {
        method: "POST",
        body: JSON.stringify(parseActivity(activity)),
      });
    },
    snoozeInboxItem: (id, deferredUntil) => inboxAction(id, "snooze", deferredUntil),
    resolveInboxItem: (id) => inboxAction(id, "resolve"),
    dismissInboxItem: (id) => inboxAction(id, "dismiss"),
    replyInboxItem: (id, input: InboxReplyRequest) =>
      req<InboxReplyResult>(`/api/v1/inbox/${encodeURIComponent(id)}/reply`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    mcpListTools: async () =>
      (
        await req<{
          tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
        }>("/api/v1/mcp/tools")
      ).tools,
    mcpCallTool: async (name, args) =>
      (
        await req<{ result: unknown }>("/api/v1/mcp/call", {
          method: "POST",
          body: JSON.stringify({ name, arguments: args ?? {} }),
        })
      ).result,
    listApprovals: async (status) => {
      const qs = status ? `?status=${encodeURIComponent(status)}` : "";
      return (await req<{ approvals: ApprovalRecord[] }>(`/api/v1/approvals${qs}`)).approvals;
    },
    resolveApproval: async (approvalId, response) =>
      (
        await req<{ approval: ApprovalRecord }>(
          `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
          {
            method: "POST",
            body: JSON.stringify(response),
          },
        )
      ).approval,
    wikiTree: () =>
      req<{ wikiCommit: string; entries: PitchforkWikiTreeEntry[] }>("/api/v1/wiki/tree"),
    wikiRead: async (wikiPath) =>
      (
        await req<{ node: PitchforkWikiNodeDetail }>(
          `/api/v1/wiki/node?path=${encodeURIComponent(wikiPath)}`,
        )
      ).node,
    wikiWrite: (wikiPath, content, reason) =>
      req<{ gitCommit: string; node: PitchforkWikiNodeDetail }>("/api/v1/wiki/node", {
        method: "POST",
        body: JSON.stringify({
          path: wikiPath,
          content,
          ...(reason !== undefined ? { reason } : {}),
        }),
      }),
    uploadBlob: (input) =>
      req<{ hash: BlobHash; sizeBytes: number; path: string }>("/api/v1/blobs", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    wikiProposals: async (status) => {
      const qs = status ? `?status=${encodeURIComponent(status)}` : "";
      return (await req<{ proposals: WikiProposalRecord[] }>(`/api/v1/wiki/proposals${qs}`))
        .proposals;
    },
    approveWikiProposal: (proposalId) =>
      req<{ proposal: WikiProposalRecord; gitCommit: string }>(
        `/api/v1/wiki/proposals/${encodeURIComponent(proposalId)}/approve`,
        { method: "POST" },
      ),
    rejectWikiProposal: async (proposalId, reason) =>
      (
        await req<{ proposal: WikiProposalRecord }>(
          `/api/v1/wiki/proposals/${encodeURIComponent(proposalId)}/reject`,
          {
            method: "POST",
            body: JSON.stringify({ reason }),
          },
        )
      ).proposal,
    attachSession: (input) =>
      req<{ entry: LedgerEntry; externalRef: ExternalRefRecord }>("/api/v1/attach", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    listExtensions: async () =>
      (await req<{ extensions: ExtensionManifest[] }>("/api/v1/extensions")).extensions,
    getExtensionView: (extensionId, viewId) =>
      req<ExtensionViewPayload>(
        `/api/v1/ext/${encodeURIComponent(extensionId)}/views/${encodeURIComponent(viewId)}`,
      ),
    invokeExtensionAction: (extensionId, actionId, payload) =>
      req<ExtensionActionResult>(
        `/api/v1/ext/${encodeURIComponent(extensionId)}/actions/${encodeURIComponent(actionId)}`,
        {
          method: "POST",
          body: JSON.stringify(payload ?? {}),
        },
      ),
    runExtensionCommand: (extensionId, command, args) =>
      req<ExtensionCommandResult>(
        `/api/v1/ext/${encodeURIComponent(extensionId)}/commands/${encodeURIComponent(command)}`,
        {
          method: "POST",
          body: JSON.stringify({ args: args ?? [] }),
        },
      ),
    reloadExtensions: () =>
      req<ExtensionReloadResult>("/api/v1/extensions/reload", { method: "POST" }),
    listHosts: () => req<HostsListResult>("/api/v1/hosts"),
    execHost: (host, input: HostExecInput) =>
      req<HostExecResult>(`/api/v1/hosts/${encodeURIComponent(host)}/exec`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    subscribe(listener) {
      listeners.add(listener);
      ensureWsConnected();
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      if (unixAgent) {
        unixAgent.destroy();
      }
      listeners.clear();
    },
  };
}
