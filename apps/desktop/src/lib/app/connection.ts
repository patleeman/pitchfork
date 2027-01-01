import { FkdClient, FkdError, isMissingRoute } from "../api";
import { isEmbedRequest, wantsDemoMode } from "../embed";
import { addRecentHost, hydratePrefsToken, type Prefs, saveConnectionSecrets } from "../prefs";
import { resetAttentionState } from "../presence";
import { deriveStatusBoard } from "../status-board";
import { createAutoTransport } from "../transport";
import type { ServerEvent, StatusBoardResponse } from "../types";
import { syncDesktopBundleFromServer } from "../ui-bundle";
import { setCachedDesigns, setCachedPages } from "./caches";
import { loadBranch } from "./mutations";
import {
  api,
  clearAttentionDiscuss,
  connRef,
  type DataState,
  data,
  errorText,
  getPrefsRef,
  indexThreads,
  mergeLedgerEntries,
  mergeThreadMeta,
  notify,
  setClient,
  turnsStore,
  ui,
} from "./state";
import {
  clearPendingDeltas,
  contextFromStatus,
  handleEvent,
  turnsFromStatus,
} from "./turns-deltas";

const prefs = getPrefsRef();

function wantsDemo(): boolean {
  try {
    return wantsDemoMode(window.location.search);
  } catch {
    return false;
  }
}

export function stopConnection() {
  connRef.socket?.close();
  connRef.socket = null;
  if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
  if (connRef.inboxTimer) clearTimeout(connRef.inboxTimer);
  if (connRef.healthTimer) clearInterval(connRef.healthTimer);
  connRef.retryTimer = null;
  connRef.healthTimer = null;
  clearPendingDeltas();
  resetAttentionState();
}

let secretsHydrated = false;

function notifyBundleSyncError(message: string) {
  const compact = message.length > 180 ? `${message.slice(0, 179)}…` : message;
  notify(`UI update sync failed: ${compact}`, "error");
}

export async function connect(url?: string, token?: string): Promise<void> {
  const generation = ++connRef.connectGeneration;
  stopConnection();
  const forceDemo = wantsDemo();
  if (!forceDemo && !secretsHydrated && url === undefined && token === undefined) {
    secretsHydrated = true;
    const loadedToken = await hydratePrefsToken(prefs);
    if (generation !== connRef.connectGeneration) return;
    if (loadedToken !== prefs.token) {
      prefs.token = loadedToken;
      data.set((s) => ({ secretsRev: s.secretsRev + 1 }));
    }
  }
  const targetUrl = url ?? prefs.serverUrl;
  const targetToken = token ?? prefs.token;
  if (forceDemo) return startDemo(false, "");
  data.set({ mode: "connecting", baseUrl: targetUrl, host: "", connError: "" });
  const candidate = new FkdClient({
    baseUrl: targetUrl,
    token: targetToken,
    transport: createAutoTransport(),
  });
  try {
    const health = await candidate.health();
    if (generation !== connRef.connectGeneration) return;
    setClient(candidate);
    turnsStore.set({ turns: {} });
    data.set({
      mode: "live",
      autoDemo: false,
      host: candidate.host,
      latencyMs: health.latencyMs,
      latestSeq: health.latestSeq,
      wikiCommit: health.wikiCommit,
      ledger: [],
      ledgerTags: {},
      ledgerSummaries: {},
      statusBoard: null,
      optimisticApprovals: {},
      threads: {},
      threadMeta: {},
      queue: {},
      attachments: {},
      branchId: null,
      branchEvents: [],
      branchTotalEvents: 0,
    });
    await hydrate(generation);
    if (generation !== connRef.connectGeneration) return;
    // Start bundle sync before opening the socket so lastServerRef is ready for early
    // `desktop_bundle_updated` events.
    void syncDesktopBundleFromServer(candidate.baseUrl, candidate.token, undefined, {
      onError: notifyBundleSyncError,
    });
    openSocket(generation);
    startHealthTimer(generation);
  } catch (error) {
    if (generation !== connRef.connectGeneration) return;
    // Never silently swallow auth errors into demo mode.
    if (error instanceof FkdError && (error.status === 401 || error.status === 403)) {
      setClient(candidate);
      data.set({
        mode: "live",
        autoDemo: false,
        host: candidate.host,
        baseUrl: candidate.baseUrl,
        wsState: "closed",
        connError: `Authentication failed (${error.status}): check your fkd bearer token in Settings.`,
      });
      notify("Authentication failed — check bearer token in Settings", "error");
      return;
    }
    await startDemo(true, errorText(error));
    // Keep probing the daemon quietly; switch to live the moment it answers.
    connRef.retryTimer = setTimeout(
      () => void probeAndSwitch(targetUrl, targetToken, generation),
      6000,
    );
  }
}

async function probeAndSwitch(url: string, token: string, generation: number) {
  if (generation !== connRef.connectGeneration) return;
  const candidate = new FkdClient({ baseUrl: url, token, transport: createAutoTransport() });
  try {
    await candidate.health(2500);
    if (generation === connRef.connectGeneration) await connect(url, token);
  } catch {
    connRef.retryTimer = setTimeout(() => void probeAndSwitch(url, token, generation), 8000);
  }
}

async function startDemo(auto: boolean, reason: string) {
  const generation = connRef.connectGeneration;
  const demo = await import("../demo");
  if (generation !== connRef.connectGeneration) return;
  const backend = demo.createDemoBackend();
  setClient(new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport }));
  turnsStore.set({ turns: {} });
  data.set({
    mode: "demo",
    autoDemo: auto,
    connError: reason,
    host: "atlas",
    latencyMs: 4,
    baseUrl: auto ? prefs.serverUrl : "demo",
    ledgerTags: {},
    ledgerSummaries: {},
    statusBoard: null,
    optimisticApprovals: {},
    queue: {},
    attachments: {},
  });
  await hydrate(generation);
  if (generation !== connRef.connectGeneration) return;
  connRef.socket = backend.subscribe(handleEvent);
  data.set({ wsState: "open" });
}

function startHealthTimer(generation: number) {
  connRef.healthTimer = setInterval(async () => {
    if (generation !== connRef.connectGeneration) return;
    try {
      const health = await api().health(4000);
      if (generation !== connRef.connectGeneration) return;
      const state = data.get();
      data.set({ latencyMs: health.latencyMs, wikiCommit: health.wikiCommit });
      const activeTurnCount = Object.keys(turnsStore.get().turns).length;
      if (health.latestSeq > state.latestSeq || health.activeTurns !== activeTurnCount) {
        void resyncAfterReconnect(generation);
      }
    } catch {
      if (generation === connRef.connectGeneration) data.set({ latencyMs: null });
    }
  }, 15_000);
}

function openSocket(generation: number, attemptNo = 0) {
  if (generation !== connRef.connectGeneration) return;
  data.set({ wsState: "connecting" });
  let ws: WebSocket;
  try {
    ws = new WebSocket(api().wsUrl());
  } catch {
    data.set({ wsState: "closed" });
    return;
  }
  let closedByUs = false;
  connRef.socket = {
    close() {
      closedByUs = true;
      ws.close();
    },
  };
  ws.onopen = () => {
    if (generation !== connRef.connectGeneration) return;
    data.set({ wsState: "open" });
    // On reconnect, resync incrementally by latestSeq so scrolled history is preserved.
    if (attemptNo > 0) void resyncAfterReconnect(generation);
  };
  ws.onmessage = (message) => {
    if (generation !== connRef.connectGeneration) return;
    try {
      handleEvent(JSON.parse(String(message.data)) as ServerEvent);
    } catch (err) {
      console.debug("Ignoring malformed WebSocket frame:", err);
    }
  };
  ws.onclose = () => {
    if (closedByUs || generation !== connRef.connectGeneration) return;
    data.set({ wsState: "closed" });
    const delay = Math.min(15_000, 800 * 2 ** Math.min(attemptNo, 4));
    connRef.retryTimer = setTimeout(() => openSocket(generation, attemptNo + 1), delay);
  };
}

export async function resyncAfterReconnect(generation: number) {
  if (generation !== connRef.connectGeneration) return;
  if (data.get().mode === "live") {
    const activeClient = api();
    void syncDesktopBundleFromServer(activeClient.baseUrl, activeClient.token, undefined, {
      onError: notifyBundleSyncError,
    });
  }
  try {
    const state = data.get();
    const afterSeq = state.latestSeq;
    const owner = state.branchId ?? "main";
    const [delta, statusRes, approvals, proposals, threads, queueRes, summariesRes] =
      await Promise.all([
        api().ledger({ afterSeq, limit: 240 }),
        api()
          .status()
          .catch(() => null),
        api()
          .approvals()
          .catch(() => null),
        api()
          .proposals()
          .catch(() => null),
        api()
          .threads()
          .catch(() => null),
        api()
          .queue(owner)
          .catch(() => null),
        api()
          .ledgerSummaries()
          .catch(() => null),
      ]);
    if (generation !== connRef.connectGeneration) return;
    if (statusRes) {
      clearPendingDeltas();
      turnsStore.set({ turns: turnsFromStatus(statusRes) });
    }
    data.set((s) => {
      const merged = mergeLedgerEntries(s.ledger, delta.entries);
      const nextThreads = threads ? indexThreads(threads, s.threads) : s.threads;
      const nextMeta = threads ? mergeThreadMeta(s.threadMeta, threads) : s.threadMeta;
      return {
        ledger: merged,
        latestSeq: Math.max(s.latestSeq, delta.latestSeq, statusRes?.latestSeq ?? 0),
        ...(statusRes
          ? {
              status: statusRes,
              wikiCommit: statusRes.wikiCommit,
              context: contextFromStatus(statusRes),
            }
          : {}),
        ...(approvals ? { approvals } : {}),
        ...(proposals ? { proposals } : {}),
        ...(queueRes ? { queue: { ...s.queue, [queueRes.ownerId]: queueRes.items } } : {}),
        ...(summariesRes?.summaries
          ? { ledgerSummaries: { ...s.ledgerSummaries, ...summariesRes.summaries } }
          : {}),
        threads: nextThreads,
        threadMeta: nextMeta,
      };
    });
    await Promise.all([
      refreshAttention(generation),
      data.get().branchId
        ? loadBranch(data.get().branchId as string, ++connRef.branchReqGen)
        : Promise.resolve(),
    ]);
  } catch {
    // Fallback to full hydrate if incremental sync fails.
    if (generation === connRef.connectGeneration) await hydrate(generation);
  }
}

async function hydrate(generation = connRef.connectGeneration) {
  const snapshot = await api().snapshot();
  if (generation !== connRef.connectGeneration) return;
  const turns = turnsFromStatus(snapshot.status);
  const context = contextFromStatus(
    snapshot.status.usage ? snapshot.status : { ...snapshot.status, usage: snapshot.usage },
  );
  const entries = [...snapshot.ledger.entries].sort((a, b) => a.seq - b.seq);
  const allThreads = [...snapshot.threads, ...snapshot.status.activeThreads];
  turnsStore.set({ turns });
  data.set((s) => {
    const nextLedgerTags = {
      ...(snapshot.statusBoard?.ledgerTags ?? {}),
      ...(snapshot.ledgerTags ?? {}),
    };
    return {
      status: snapshot.status,
      latestSeq: snapshot.ledger.latestSeq,
      wikiCommit: snapshot.status.wikiCommit,
      ledger: entries,
      ledgerTags: Object.keys(nextLedgerTags).length > 0 ? nextLedgerTags : s.ledgerTags,
      ledgerSummaries: snapshot.ledgerSummaries
        ? { ...s.ledgerSummaries, ...snapshot.ledgerSummaries }
        : s.ledgerSummaries,
      ...(snapshot.statusBoard ? { statusBoard: snapshot.statusBoard } : {}),
      hasMoreHistory: (entries[0]?.seq ?? 1) > 1,
      threads: indexThreads(allThreads, s.threads),
      threadMeta: mergeThreadMeta(s.threadMeta, allThreads),
      approvals: snapshot.approvals ?? [],
      proposals: snapshot.proposals ?? [],
      settings: snapshot.settings ?? s.settings,
      context,
      queue: snapshot.queuedMessages ? { ...snapshot.queuedMessages } : {},
      lastSeenSeq: s.lastSeenSeq || Math.max(0, snapshot.ledger.latestSeq - 6),
    };
  });
  await Promise.all([
    refreshAttention(generation),
    refreshProviders(),
    refreshTasks(),
    refreshTopics(),
    refreshStatusBoard(),
    refreshInstalledSkills(),
    refreshWikiCullBatches(),
    refreshMonologueNotices(),
    refreshLibraryCache(),
    data.get().branchId
      ? loadBranch(data.get().branchId as string, ++connRef.branchReqGen)
      : Promise.resolve(),
  ]);
}

const fallbackBoardCache = new WeakMap<DataState, StatusBoardResponse>();

function buildFallbackStatusBoard(state: DataState): StatusBoardResponse {
  const cached = fallbackBoardCache.get(state);
  if (cached) return cached;
  const computed = deriveStatusBoard({
    approvals: state.approvals,
    proposals: state.proposals,
    inbox: state.inbox,
    threads: state.threads,
    topics: state.topics,
    ledger: state.ledger,
    ledgerTags: state.ledgerTags,
    settings: state.settings,
  });
  fallbackBoardCache.set(state, computed);
  return computed;
}

export function effectiveStatusBoard(state: DataState): StatusBoardResponse {
  return state.statusBoard ?? buildFallbackStatusBoard(state);
}

export async function refreshStatusBoard() {
  try {
    const board = await api().statusBoard();
    data.set((s) => ({
      statusBoard: board,
      ledgerTags: { ...s.ledgerTags, ...board.ledgerTags },
    }));
  } catch (error) {
    // Older fkd (404) or transient failure: seamlessly derive the exact same contract client-side.
    if (isMissingRoute(error) || !data.get().statusBoard) {
      data.set((s) => ({ statusBoard: buildFallbackStatusBoard(s) }));
    }
  }
}

export function scheduleStatusBoardRefresh() {
  if (connRef.statusBoardTimer) clearTimeout(connRef.statusBoardTimer);
  connRef.statusBoardTimer = setTimeout(() => void refreshStatusBoard(), 220);
}

/** Loads the unified attention queue (replaces the legacy inbox poll). */
export async function refreshAttention(generation = connRef.connectGeneration) {
  const reqGen = ++connRef.attentionReqGen;
  const startEpoch = connRef.attentionMutationEpoch;
  try {
    const snap = await api().attention();
    if (generation !== connRef.connectGeneration || reqGen !== connRef.attentionReqGen) return;
    if (connRef.attentionMutationEpoch !== startEpoch) {
      // A live SSE attention event or local attention mutation ran while this fetch was in flight;
      // skip overwriting state with the stale snapshot and coalesce one fresh refresh.
      scheduleAttentionRefresh();
      return;
    }
    const incoming = Array.isArray(snap?.items) ? snap.items : [];
    const nextOpen = incoming.filter((i) => i.status === "open");
    data.set({ attention: nextOpen });
    const discuss = ui.get().attentionDiscuss;
    if (discuss && !nextOpen.some((i) => i.id === discuss.id)) {
      clearAttentionDiscuss();
    }
  } catch {
    // Older daemons or transient errors leave the previous queue in place.
  }
}

export function scheduleAttentionRefresh() {
  if (connRef.inboxTimer) clearTimeout(connRef.inboxTimer);
  connRef.inboxTimer = setTimeout(() => {
    void refreshAttention();
    void refreshStatusBoard();
  }, 250);
}

export async function refreshProviders() {
  try {
    const providers = await api().providers();
    data.set({ providers });
    const active = data.get().status?.activeMainSegment?.provider;
    if (active) void loadModels(active);
  } catch {
    // keep previous
  }
}

export async function loadModels(provider: string) {
  if (data.get().models[provider]) return;
  try {
    const models = await api().models(provider);
    data.set((s) => ({ models: { ...s.models, [provider]: models } }));
  } catch {
    data.set((s) => ({ models: { ...s.models, [provider]: [] } }));
  }
}

export async function refreshTasks() {
  try {
    const out = await api().tasksAction("queue_state", { ownerId: "main" });
    const settings = out?.data?.settings as { autoAdvance?: boolean } | undefined;
    if (typeof settings?.autoAdvance === "boolean") {
      data.set({ autoAdvance: settings.autoAdvance });
    }
  } catch {
    // The queue extension may be disabled.
  }
}

export async function refreshTopics() {
  try {
    data.set({ topics: await api().topics() });
  } catch {
    // The topics extension may be disabled.
  }
}

export async function refreshInstalledSkills() {
  const gen = connRef.connectGeneration;
  try {
    const res = await api().skills();
    if (gen !== connRef.connectGeneration) return;
    data.set({ installedSkills: Array.isArray(res.skills) ? res.skills : [] });
  } catch (err) {
    if (gen !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshInstalledSkills failed:", err);
  }
}

export async function refreshWikiCullBatches() {
  const gen = connRef.connectGeneration;
  try {
    const res = await api().wikiCullBatches();
    if (gen !== connRef.connectGeneration) return;
    data.set({ wikiCullBatches: Array.isArray(res.batches) ? res.batches : [] });
  } catch (err) {
    if (gen !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshWikiCullBatches failed:", err);
  }
}

export async function refreshMonologueNotices() {
  const gen = connRef.connectGeneration;
  try {
    const res = await api().getMonologueNotices();
    if (gen !== connRef.connectGeneration) return;
    const ids = Array.isArray(res.dismissedNoticeIds) ? res.dismissedNoticeIds : [];
    const resumedIds = Array.isArray(res.resumedNoticeIds) ? res.resumedNoticeIds : [];
    const nextDismissed: Record<string, boolean> = {};
    for (const id of ids) {
      if (typeof id === "string" && id) nextDismissed[id] = true;
    }
    const nextResumed: Record<string, boolean> = {};
    for (const id of resumedIds) {
      if (typeof id === "string" && id) {
        nextResumed[id] = true;
        nextDismissed[id] = true;
      }
    }
    data.set({ dismissedNoticeIds: nextDismissed, resumedNoticeIds: nextResumed });
  } catch (err) {
    if (gen !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshMonologueNotices failed:", err);
  }
}

export async function refreshLibraryCache() {
  const gen = connRef.connectGeneration;
  try {
    const res = await api().library();
    if (gen !== connRef.connectGeneration) return;
    setCachedPages(res.pages ?? []);
    setCachedDesigns(res.designs ?? []);
  } catch (err) {
    if (gen !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshLibraryCache failed:", err);
  }
}

export async function refreshThreads() {
  try {
    const threads = await api().threads();
    data.set((s) => ({
      threads: indexThreads(threads, s.threads),
      threadMeta: mergeThreadMeta(s.threadMeta, threads),
    }));
  } catch {
    // keep previous
  }
}

export async function loadOlderHistory() {
  const first = data.get().ledger[0];
  if (!first) return;
  const older = await api().ledger({ beforeSeq: first.seq, limit: 160 });
  const entries = [...older.entries].sort((a, b) => a.seq - b.seq);
  data.set((s) => ({
    ledger: [...entries.filter((e) => e.seq < first.seq), ...s.ledger],
    hasMoreHistory: entries.length > 0 && (entries[0]?.seq ?? 1) > 1,
  }));
}

// ----- events -----------------------------------------------------------------------

export async function testConnection(url: string, token: string) {
  if (isEmbedRequest()) {
    return { ok: true, latencyMs: 0, latestSeq: data.get().ledger.at(-1)?.seq ?? 0 };
  }
  const candidate = new FkdClient({ baseUrl: url, token, transport: createAutoTransport() });
  return candidate.health(5000);
}

export async function saveConnection(url: string, token: string) {
  if (isEmbedRequest()) return;
  const withRecent: Prefs = {
    ...prefs,
    recentHosts: addRecentHost(prefs.recentHosts, url),
  };
  const next = await saveConnectionSecrets(withRecent, url, token);
  Object.assign(prefs, next);
  secretsHydrated = true;
  // Transition to "connecting" atomically with secretsRev so subscribers never
  // combine the previous host's pairing candidates/client with the new token.
  data.set((s) => ({
    secretsRev: s.secretsRev + 1,
    mode: "connecting",
    baseUrl: next.serverUrl,
    host: "",
    connError: "",
  }));
  await connect(next.serverUrl, next.token);
}

export { isMissingRoute };
