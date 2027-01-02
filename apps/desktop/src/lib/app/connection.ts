import { invoke } from "@tauri-apps/api/core";
import { syncExtensionThemes } from "../../theme/registry";
import { FkdClient, FkdError, isMissingRoute } from "../api";
import type { TourBackendControls } from "../demo";
import { isEmbedRequest, type TourScenario, wantsDemoMode } from "../embed";
import {
  addRecentHost,
  hydratePrefsToken,
  LOOPBACK_URL,
  type Prefs,
  saveConnectionSecrets,
  savePrefs,
} from "../prefs";
import { resetAttentionState } from "../presence";
import {
  deleteServerToken,
  LOCAL_SERVER_ID,
  loadServerToken,
  removeServerProfile,
  type SavedServerProfile,
  type SecretBridge,
  saveServerToken,
  touchServerProfile,
  upsertServerProfile,
  validateServerUrl,
} from "../servers";
import { deriveStatusBoard } from "../status-board";
import { createTourPlayer, type TourPlayer, type TourPlayerState } from "../tour-player";
import { createAutoTransport, isTauri } from "../transport";
import type { ServerEvent, StatusBoardResponse } from "../types";
import { syncDesktopBundleFromServer } from "../ui-bundle";
import { setCachedDesigns, setCachedPages } from "./caches";
import { loadBranch, setMainSurface, setMainViewMode } from "./mutations";
import { openArtifact } from "./nav";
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
  resetNotifiedAttentionIds,
  seedNotifiedAttentionIds,
  turnsFromStatus,
} from "./turns-deltas";

const prefs = getPrefsRef();
let activeTourBackend: TourBackendControls | null = null;
let activeTourPlayer: TourPlayer | null = null;
let tourStateListener: ((state: TourPlayerState) => void) | null = null;
let tourBenchPctHandler: ((pct: number | null) => void) | null = null;
let tourBeatReqGen = 0;

export function setTourStateListener(
  listener: ((state: TourPlayerState) => void) | null,
  onBenchPct?: (pct: number | null) => void,
): void {
  tourStateListener = listener;
  tourBenchPctHandler = onBenchPct ?? null;
  if (listener && activeTourPlayer) listener(activeTourPlayer.getState());
}

export function playTour(beat?: TourScenario): void {
  if (!activeTourPlayer) return;
  activeTourPlayer.play(beat);
}

export function pauseTour(): void {
  activeTourPlayer?.pause();
}

export function replayTour(beat?: TourScenario): void {
  activeTourPlayer?.replay(beat);
}

export function selectTourBeat(beat: TourScenario, opts?: { autoplay?: boolean }): void {
  if (!activeTourPlayer) return;
  activeTourPlayer.selectBeat(beat, opts);
}

export function destroyTourPlayer(): void {
  activeTourPlayer?.destroy();
  activeTourPlayer = null;
  tourStateListener = null;
  tourBenchPctHandler = null;
}

export function notifyTourDecisionResolved(id: string, optionId?: string): void {
  if (!activeTourPlayer || id !== "att_tour_ship_webhook") return;
  const label =
    optionId === "ship" ? "Ship now" : optionId === "hold" ? "Hold for Monday" : undefined;
  activeTourPlayer.markDecisionResolved(label);
}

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
  if (connRef.statusBoardTimer) clearTimeout(connRef.statusBoardTimer);
  connRef.retryTimer = null;
  connRef.inboxTimer = null;
  connRef.healthTimer = null;
  connRef.statusBoardTimer = null;
  connRef.extensionsAbort?.abort();
  connRef.extensionsAbort = null;
  activeTourPlayer?.pause();
  clearPendingDeltas();
  resetAttentionState();
}

const SERVER_BOUND_TAB_KINDS = new Set([
  "page",
  "design",
  "wiki",
  "file",
  "thread",
  "ext_view",
  "ext_panel",
]);

/**
 * Atomically clears all server-scoped client state during a live server switch
 * so zero rows, attention items, Discuss tethers, caches, API clients, or tabs
 * from Server A ever bleed into Server B.
 */
export function resetServerScopedState(nextBaseUrl: string): void {
  connRef.connectGeneration += 1;
  connRef.attentionMutationEpoch += 1;
  connRef.attentionReqGen += 1;
  connRef.branchReqGen += 1;
  connRef.extensionsReqGen += 1;
  tourBeatReqGen += 1;
  monologueStatusSeq += 1;
  appliedMonologueStatusSeq = monologueStatusSeq;
  activeTourPlayer?.destroy();
  activeTourPlayer = null;
  activeTourBackend = null;
  stopConnection();
  resetNotifiedAttentionIds();
  modelsInFlight.clear();
  // Immediately swap out the previous server's client so no request issued before
  // connect() resolves can ever hit Server A with Server A's token.
  setClient(
    new FkdClient({
      baseUrl: nextBaseUrl,
      token: "",
      transport: createAutoTransport(),
    }),
  );
  turnsStore.set({ turns: {} });
  setCachedPages([]);
  setCachedDesigns([]);
  data.set((s) => ({
    mode: "connecting",
    autoDemo: false,
    hydrated: false,
    connError: "",
    wsState: "connecting",
    latencyMs: null,
    host: "",
    baseUrl: nextBaseUrl,
    status: null,
    latestSeq: 0,
    wikiCommit: "",
    ledger: [],
    ledgerTags: {},
    ledgerSummaries: {},
    statusBoard: null,
    optimisticApprovals: {},
    hasMoreHistory: false,
    threads: {},
    threadMeta: {},
    approvals: [],
    proposals: [],
    inbox: null,
    attention: [],
    providers: [],
    providerUpdates: [],
    providerUpdateCount: 0,
    providerUpdatesError: null,
    providerCatalog: [],
    providerCatalogSource: null,
    providerCatalogUpdatedAt: null,
    providerCatalogError: null,
    models: {},
    modelsLoaded: {},
    modelsError: {},
    autoAdvance: true,
    topics: [],
    monologueEnabled: null,
    installedSkills: [],
    extensions: [],
    extensionsRegistryError: "",
    wikiCullBatches: [],
    pendingWikiCullBatchId: null,
    dismissedNoticeIds: {},
    resumedNoticeIds: {},
    context: {},
    reasoning: {},
    attachments: {},
    branchId: null,
    branchEvents: [],
    branchTotalEvents: 0,
    branchLoading: false,
    queue: {},
    settings: null,
    artifactsRev: s.artifactsRev + 1,
    secretsRev: s.secretsRev + 1,
  }));
  const uiState = ui.get();
  const keptTabs = uiState.tabs.filter((t) => !SERVER_BOUND_TAB_KINDS.has(t.kind));
  const activeStillKept =
    uiState.activeTab !== null && keptTabs.some((t) => t.id === uiState.activeTab);
  ui.set({
    attentionDiscuss: null,
    replyTo: null,
    topicFilter: null,
    topicFilters: [],
    drafts: [],
    tabs: keptTabs,
    activeTab: activeStillKept ? uiState.activeTab : (keptTabs[0]?.id ?? null),
  });
}

let secretsHydrated = false;

function notifyBundleSyncError(message: string) {
  const compact = message.length > 180 ? `${message.slice(0, 179)}…` : message;
  notify(`UI update sync failed: ${compact}`, "error");
}

async function discoverLocalDaemonUrl(defaultUrl: string): Promise<string> {
  if (!isTauri()) return defaultUrl;
  if (prefs.activeServerId !== LOCAL_SERVER_ID || defaultUrl !== LOOPBACK_URL) return defaultUrl;
  try {
    const discovered = await invoke<string | null>("discover_local_daemon_url");
    if (typeof discovered === "string" && discovered.trim()) {
      const validated = validateServerUrl(discovered);
      if (validated) return validated;
    }
  } catch {
    // Non-fatal: fall back to the default loopback URL.
  }
  return defaultUrl;
}

export async function resolveTokenForTarget(
  rawTargetUrl: string,
  targetUrl: string,
  explicitToken: string | undefined,
  options: {
    prefsToken?: string;
    savedServers?: readonly SavedServerProfile[];
    loadToken?: (id: string, url: string) => Promise<string>;
  } = {},
): Promise<string> {
  const rawOrigin = validateServerUrl(rawTargetUrl);
  const targetOrigin = validateServerUrl(targetUrl);
  // Same origin as configured target: safe to use explicit token or already-hydrated prefs token.
  if (rawOrigin && targetOrigin && rawOrigin === targetOrigin) {
    return explicitToken ?? options.prefsToken ?? prefs.token;
  }
  // Discovered a different local port/origin: never forward a token from another origin.
  const profiles = options.savedServers ?? prefs.savedServers;
  const matchingProfile = targetOrigin
    ? profiles.find((p) => validateServerUrl(p.url) === targetOrigin)
    : undefined;
  if (matchingProfile) {
    const loader = options.loadToken ?? loadServerToken;
    return loader(matchingProfile.id, matchingProfile.url);
  }
  return "";
}

/**
 * Returns true only when an auth error (401/403) should transition to `"live"`
 * auth-error state. Unverified discovered endpoints MUST stay `"disconnected"`.
 */
export function shouldEnterLiveOnAuthError(opts: {
  discoveredDifferentOrigin: boolean;
  verifiedDaemon: boolean;
}): boolean {
  return !opts.discoveredDifferentOrigin || opts.verifiedDaemon;
}

/** Confirms a discovered local port actually speaks Pitchfork's status API. */
async function verifyPitchforkDaemon(candidate: FkdClient): Promise<boolean> {
  const status = await candidate.status();
  return (
    typeof status?.latestSeq === "number" &&
    typeof status?.wikiCommit === "string" &&
    Array.isArray(status?.providers)
  );
}

/** Explicitly enters demo mode when the user chooses "Explore demo instead". */
export async function enterDemoMode(): Promise<void> {
  connRef.connectGeneration += 1;
  stopConnection();
  await startDemo(false, "");
}

/** Retries connecting to the configured daemon (re-running local daemon.json discovery if local). */
export async function retryConnection(): Promise<void> {
  await connect();
}

export async function connect(
  url?: string,
  token?: string,
  existingGeneration?: number,
): Promise<void> {
  if (existingGeneration !== undefined && existingGeneration !== connRef.connectGeneration) {
    return;
  }
  const generation = existingGeneration ?? ++connRef.connectGeneration;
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
  const rawTargetUrl = url ?? prefs.serverUrl;
  const targetUrl =
    !forceDemo && url === undefined ? await discoverLocalDaemonUrl(rawTargetUrl) : rawTargetUrl;
  if (generation !== connRef.connectGeneration) return;
  const discoveredDifferentOrigin =
    validateServerUrl(targetUrl) !== validateServerUrl(rawTargetUrl);
  const targetToken = await resolveTokenForTarget(rawTargetUrl, targetUrl, token);
  if (generation !== connRef.connectGeneration) return;
  if (forceDemo) return startDemo(false, "");
  data.set({ mode: "connecting", hydrated: false, baseUrl: targetUrl, host: "", connError: "" });
  const candidate = new FkdClient({
    baseUrl: targetUrl,
    token: targetToken,
    transport: createAutoTransport(),
  });
  let verifiedDaemon = !discoveredDifferentOrigin;
  try {
    const health = await candidate.health();
    if (generation !== connRef.connectGeneration) return;
    if (discoveredDifferentOrigin) {
      const isPitchfork = await verifyPitchforkDaemon(candidate);
      if (generation !== connRef.connectGeneration) return;
      if (!isPitchfork) {
        throw new Error(`Endpoint at ${targetUrl} did not match a Pitchfork daemon.`);
      }
      verifiedDaemon = true;
    }
    setClient(candidate);
    turnsStore.set({ turns: {} });
    data.set({
      mode: "live",
      autoDemo: false,
      hydrated: false,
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
    // Only enter `"live"` on 401/403 when the endpoint origin matches or is a verified Pitchfork daemon.
    if (
      error instanceof FkdError &&
      (error.status === 401 || error.status === 403) &&
      shouldEnterLiveOnAuthError({ discoveredDifferentOrigin, verifiedDaemon })
    ) {
      setClient(candidate);
      data.set({
        mode: "live",
        autoDemo: false,
        hydrated: false,
        host: candidate.host,
        baseUrl: candidate.baseUrl,
        wsState: "closed",
        connError: `Authentication failed (${error.status}): check your fkd bearer token in Settings.`,
      });
      notify("Authentication failed — check bearer token in Settings", "error");
      return;
    }
    // Never silently dump first-time users into fake demo data.
    setClient(candidate);
    data.set({
      mode: "disconnected",
      autoDemo: false,
      hydrated: false,
      host: candidate.host,
      baseUrl: candidate.baseUrl,
      wsState: "closed",
      latencyMs: null,
      connError: errorText(error),
    });
    // Always probe against the configured base target so a restarted fkd on a new port re-discovers cleanly.
    connRef.retryTimer = setTimeout(
      () => void probeAndSwitch(rawTargetUrl, token, generation),
      6000,
    );
  }
}

async function probeAndSwitch(
  baseUrl: string,
  explicitToken: string | undefined,
  generation: number,
) {
  if (generation !== connRef.connectGeneration) return;
  const candidateUrl =
    prefs.activeServerId === LOCAL_SERVER_ID && baseUrl === LOOPBACK_URL
      ? await discoverLocalDaemonUrl(baseUrl)
      : baseUrl;
  if (generation !== connRef.connectGeneration) return;
  const discoveredDifferentOrigin = validateServerUrl(candidateUrl) !== validateServerUrl(baseUrl);
  const candidateToken = await resolveTokenForTarget(baseUrl, candidateUrl, explicitToken);
  if (generation !== connRef.connectGeneration) return;
  const candidate = new FkdClient({
    baseUrl: candidateUrl,
    token: candidateToken,
    transport: createAutoTransport(),
  });
  try {
    await candidate.health(2500);
    if (generation !== connRef.connectGeneration) return;
    if (discoveredDifferentOrigin) {
      const isPitchfork = await verifyPitchforkDaemon(candidate);
      if (generation !== connRef.connectGeneration) return;
      if (!isPitchfork) throw new Error("Not a Pitchfork daemon");
    }
    await connect(candidateUrl, candidateToken);
  } catch {
    if (generation !== connRef.connectGeneration) return;
    connRef.retryTimer = setTimeout(
      () => void probeAndSwitch(baseUrl, explicitToken, generation),
      8000,
    );
  }
}

async function startDemo(auto: boolean, reason: string) {
  const generation = connRef.connectGeneration;
  const demo = await import("../demo");
  if (generation !== connRef.connectGeneration) return;
  const backend = demo.createDemoBackend();
  activeTourPlayer?.destroy();
  activeTourPlayer = null;
  activeTourBackend = backend.tourControls ?? null;
  if (backend.tourControls) {
    const controls = backend.tourControls;
    activeTourPlayer = createTourPlayer({
      backend: {
        resetTourState(beat, empty = false) {
          controls.resetTourState(beat, empty);
          clearPendingDeltas();
          turnsStore.set({ turns: {} });
          ui.set({
            jump: null,
            replyTo: null,
            attentionDiscuss: null,
            drafts: [],
            findOpen: false,
          });
          if (empty) {
            data.set({
              ledger: [],
              ledgerTags: {},
              threads: {},
              approvals: [],
              proposals: [],
              attention: [],
              lastSeenSeq: 0,
              latestSeq: 0,
            });
          } else {
            void switchTourBeat(beat, { skipPlayerCancel: true });
          }
        },
        pushLedgerEntry: (entry) => controls.pushLedgerEntry(entry),
        upsertThread: (thread, events) => controls.upsertThread(thread, events),
        appendThreadEvent: (threadId, event) => controls.appendThreadEvent(threadId, event),
        setAttention: (items) => {
          controls.setAttention(items);
          data.set({ attention: items.filter((i) => i.status === "open") });
        },
        setTopics: (nextTopics) => {
          controls.setTopics(nextTopics);
          data.set({ topics: [...nextTopics] });
        },
        getLatestSeq: () => controls.getLatestSeq(),
      },
      ui: {
        openWiki(path, title) {
          openArtifact("wiki", path, title);
          tourBenchPctHandler?.(60);
        },
        closeBench() {
          ui.set({ bench: "closed" });
          tourBenchPctHandler?.(null);
        },
        showMainChat() {
          setMainSurface("main");
          setMainViewMode("chat");
        },
        onStateChange(next) {
          tourStateListener?.(next);
        },
      },
    });
  }
  setClient(new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport }));
  // Subscribe before initial async hydration so an overlapping switchTourBeat()
  // cannot abort connection setup before live demo events are wired.
  connRef.socket = backend.subscribe(handleEvent);
  turnsStore.set({ turns: {} });
  data.set({
    mode: "demo",
    autoDemo: auto,
    connError: reason,
    host: backend.setTourBeat ? "local" : "atlas",
    latencyMs: 4,
    wsState: "open",
    baseUrl: auto ? prefs.serverUrl : "demo",
    ledgerTags: {},
    ledgerSummaries: {},
    statusBoard: null,
    optimisticApprovals: {},
    queue: {},
    attachments: {},
  });
  await hydrate(generation);
}

/** Switches the isolated `?embed=1&tour=1` walkthrough backend to a clean beat snapshot. */
export async function switchTourBeat(
  beat: TourScenario,
  opts?: { skipPlayerCancel?: boolean },
): Promise<boolean> {
  if (!activeTourBackend) return false;
  if (!opts?.skipPlayerCancel) activeTourPlayer?.pause();
  const reqGen = ++tourBeatReqGen;
  const generation = ++connRef.connectGeneration;
  connRef.attentionMutationEpoch += 1;
  connRef.attentionReqGen += 1;
  connRef.branchReqGen += 1;
  activeTourBackend.setTourBeat(beat);
  clearPendingDeltas();
  turnsStore.set({ turns: {} });
  ui.set({ jump: null, replyTo: null, attentionDiscuss: null, drafts: [], findOpen: false });
  data.set({
    ledger: [],
    ledgerTags: {},
    threads: {},
    approvals: [],
    proposals: [],
    attention: [],
    wikiCullBatches: [],
    pendingWikiCullBatchId: null,
    lastSeenSeq: 0,
  });
  await hydrate(generation);
  return reqGen === tourBeatReqGen && generation === connRef.connectGeneration;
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
      hydrated: true,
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
    refreshProviders(generation),
    refreshTasks(generation),
    refreshTopics(generation),
    refreshStatusBoard(generation),
    refreshInstalledSkills(generation),
    refreshExtensions(generation),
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

export async function refreshStatusBoard(generation = connRef.connectGeneration) {
  try {
    const board = await api().statusBoard();
    if (generation !== connRef.connectGeneration) return;
    data.set((s) => ({
      statusBoard: board,
      ledgerTags: { ...s.ledgerTags, ...board.ledgerTags },
    }));
  } catch (error) {
    if (generation !== connRef.connectGeneration) return;
    // Older fkd (404) or transient failure: seamlessly derive the exact same contract client-side.
    if (isMissingRoute(error) || !data.get().statusBoard) {
      data.set((s) => ({ statusBoard: buildFallbackStatusBoard(s) }));
    }
  }
}

export function scheduleStatusBoardRefresh() {
  if (connRef.statusBoardTimer) clearTimeout(connRef.statusBoardTimer);
  const generation = connRef.connectGeneration;
  connRef.statusBoardTimer = setTimeout(() => void refreshStatusBoard(generation), 220);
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
    // Seed already-existing open attention items & watermark so reconnect replay never duplicates OS notifications.
    seedNotifiedAttentionIds(
      nextOpen.map((i) => i.id),
      nextOpen.map((i) => i.createdAt),
    );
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
  const generation = connRef.connectGeneration;
  connRef.inboxTimer = setTimeout(() => {
    if (generation !== connRef.connectGeneration) return;
    void refreshAttention(generation);
    void refreshStatusBoard(generation);
  }, 250);
}

const modelsInFlight = new Set<string>();

export async function refreshProviders(generation = connRef.connectGeneration) {
  try {
    const providers = await api().providers();
    if (generation !== connRef.connectGeneration) return;
    data.set({ providers });
    const active = data.get().status?.activeMainSegment?.provider;
    if (active) void loadModels(active, generation, { force: true });
    void refreshProviderUpdates(undefined, generation);
  } catch {
    // keep previous
  }
}

let providerUpdatesReqSeq = 0;
let providerCatalogReqSeq = 0;

export async function refreshProviderUpdates(
  opts?: { refresh?: boolean; wait?: boolean },
  generation = connRef.connectGeneration,
): Promise<{ ok: boolean; error?: string }> {
  const reqSeq = ++providerUpdatesReqSeq;
  try {
    const res = await api().providerUpdates(opts);
    if (generation !== connRef.connectGeneration || reqSeq !== providerUpdatesReqSeq) {
      return { ok: true };
    }
    const list = Array.isArray(res.providers) ? res.providers : [];
    const updatesCount =
      typeof res.updateCount === "number"
        ? res.updateCount
        : list.filter((item) => item.updateAvailable).length;
    data.set({
      providerUpdates: list,
      providerUpdateCount: updatesCount,
      providerUpdatesError: null,
    });
    return { ok: true };
  } catch (err) {
    if (generation !== connRef.connectGeneration || reqSeq !== providerUpdatesReqSeq) {
      return { ok: false };
    }
    const msg = err instanceof Error ? err.message : "Could not check provider updates";
    // Older daemons without /api/v1/providers/updates stay quiet with zero badge.
    data.set({ providerUpdatesError: msg });
    return { ok: false, error: msg };
  }
}

export async function refreshProviderCatalog(
  opts?: { q?: string; kind?: string; installed?: boolean; refresh?: boolean },
  generation = connRef.connectGeneration,
) {
  const isUnfiltered = !opts?.q && (!opts?.kind || opts.kind === "all") && !opts?.installed;
  const reqSeq = isUnfiltered ? ++providerCatalogReqSeq : providerCatalogReqSeq;
  try {
    const res = await api().providerCatalog(opts);
    if (generation !== connRef.connectGeneration) return null;
    if (isUnfiltered) {
      if (reqSeq !== providerCatalogReqSeq) return null;
      data.set({
        providerCatalog: res.providers,
        providerCatalogSource: res.source,
        providerCatalogUpdatedAt: res.updatedAt,
        providerUpdateCount: res.updateCount,
        providerCatalogError: null,
      });
    }
    return res;
  } catch (err) {
    if (
      isUnfiltered &&
      generation === connRef.connectGeneration &&
      reqSeq === providerCatalogReqSeq
    ) {
      data.set({
        providerCatalogError:
          err instanceof Error ? err.message : "Could not load provider catalog",
      });
    }
    return null;
  }
}

export async function loadModels(
  provider: string,
  generation = connRef.connectGeneration,
  opts?: { force?: boolean },
) {
  if (!provider) return;
  const state = data.get();
  const cached = state.models[provider];
  // Never permanently lock a provider into an empty `[]` cache: real providers
  // (e.g. opencode, antigravity) can return `[]` on transient failures.
  if (!opts?.force && cached && cached.length > 0) {
    return;
  }
  const flightKey = `${generation}:${provider}`;
  if (modelsInFlight.has(flightKey)) return;
  modelsInFlight.add(flightKey);
  try {
    const models = await api().models(provider);
    if (generation !== connRef.connectGeneration) return;
    data.set((s) => {
      const nextError = { ...s.modelsError };
      delete nextError[provider];
      const nextLoaded = { ...s.modelsLoaded };
      if (models.length > 0) {
        nextLoaded[provider] = true;
      } else {
        delete nextLoaded[provider];
      }
      return {
        models: { ...s.models, [provider]: models },
        modelsLoaded: nextLoaded,
        modelsError: nextError,
      };
    });
  } catch (err) {
    if (generation !== connRef.connectGeneration) return;
    data.set((s) => {
      const nextModels = { ...s.models };
      // Drop any empty placeholder so the next picker open / provider select retries cleanly.
      if (!nextModels[provider] || nextModels[provider].length === 0) {
        delete nextModels[provider];
      }
      const nextLoaded = { ...s.modelsLoaded };
      delete nextLoaded[provider];
      return {
        models: nextModels,
        modelsLoaded: nextLoaded,
        modelsError: { ...s.modelsError, [provider]: errorText(err) },
      };
    });
  } finally {
    modelsInFlight.delete(flightKey);
  }
}

export async function refreshTasks(generation = connRef.connectGeneration) {
  try {
    const out = await api().tasksAction("queue_state", { ownerId: "main" });
    if (generation !== connRef.connectGeneration) return;
    const settings = out?.data?.settings as { autoAdvance?: boolean } | undefined;
    if (typeof settings?.autoAdvance === "boolean") {
      data.set({ autoAdvance: settings.autoAdvance });
    }
  } catch {
    // The queue extension may be disabled.
  }
}

let monologueStatusSeq = 0;
let appliedMonologueStatusSeq = 0;

export function claimMonologueStatusSeq(): number {
  monologueStatusSeq += 1;
  return monologueStatusSeq;
}

export function applyMonologueEnabledIfLatest(
  generation: number,
  seq: number,
  enabled: boolean | undefined,
): boolean {
  if (generation !== connRef.connectGeneration) return false;
  if (typeof enabled !== "boolean") return false;
  if (seq < appliedMonologueStatusSeq) return false;
  appliedMonologueStatusSeq = seq;
  data.set({ monologueEnabled: enabled });
  return true;
}

export async function refreshTopics(generation = connRef.connectGeneration) {
  const monoSeq = claimMonologueStatusSeq();
  try {
    const out = await api().topicsWithMeta();
    if (generation !== connRef.connectGeneration) return;
    data.set({ topics: out.topics });
    applyMonologueEnabledIfLatest(generation, monoSeq, out.monologueEnabled);
  } catch {
    // The topics extension may be disabled.
  }
}

export async function refreshMonologueStatus(generation = connRef.connectGeneration) {
  const monoSeq = claimMonologueStatusSeq();
  try {
    const status = await api().monologueStatus();
    if (generation !== connRef.connectGeneration) return;
    applyMonologueEnabledIfLatest(generation, monoSeq, Boolean(status.enabled));
  } catch (err) {
    if (generation !== connRef.connectGeneration || monoSeq < appliedMonologueStatusSeq) return;
    if (!isMissingRoute(err)) console.debug("refreshMonologueStatus failed:", err);
  }
}

export async function enableMonologue(): Promise<boolean> {
  const generation = connRef.connectGeneration;
  try {
    await api().updateMonologueConfig({ enabled: true });
    if (generation !== connRef.connectGeneration) {
      return false;
    }
    const confirmSeq = claimMonologueStatusSeq();
    const status = await api().monologueStatus();
    if (generation !== connRef.connectGeneration || confirmSeq < appliedMonologueStatusSeq) {
      return false;
    }
    const enabled = Boolean(status.enabled);
    applyMonologueEnabledIfLatest(generation, confirmSeq, enabled);
    notify(
      enabled
        ? "Background Monologue enabled"
        : "Could not confirm Background Monologue is enabled",
    );
    return enabled;
  } catch (err) {
    if (generation !== connRef.connectGeneration) {
      return false;
    }
    notify(
      `Could not enable Monologue: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
    return false;
  }
}

export async function refreshInstalledSkills(generation = connRef.connectGeneration) {
  try {
    const res = await api().skills();
    if (generation !== connRef.connectGeneration) return;
    data.set({ installedSkills: Array.isArray(res.skills) ? res.skills : [] });
  } catch (err) {
    if (generation !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshInstalledSkills failed:", err);
  }
}

export async function refreshExtensions(generation = connRef.connectGeneration) {
  const reqGen = ++connRef.extensionsReqGen;
  connRef.extensionsAbort?.abort();
  const controller = new AbortController();
  connRef.extensionsAbort = controller;
  try {
    const snap = await api().extensionsSnapshot({ signal: controller.signal });
    if (
      controller.signal.aborted ||
      generation !== connRef.connectGeneration ||
      reqGen !== connRef.extensionsReqGen
    ) {
      return;
    }
    const extThemes = snap.extensions.flatMap((ext) => ext.themes ?? []);
    syncExtensionThemes(extThemes);
    data.set({
      extensions: snap.extensions,
      extensionsRegistryError: snap.registryError ?? "",
    });
  } catch (err) {
    if (
      controller.signal.aborted ||
      generation !== connRef.connectGeneration ||
      reqGen !== connRef.extensionsReqGen
    ) {
      return;
    }
    if (!isMissingRoute(err)) console.debug("refreshExtensions failed:", err);
  } finally {
    if (connRef.extensionsAbort === controller) {
      connRef.extensionsAbort = null;
    }
  }
}

export async function refreshWikiCullBatches(generation = connRef.connectGeneration) {
  try {
    const res = await api().wikiCullBatches();
    if (generation !== connRef.connectGeneration) return;
    data.set({ wikiCullBatches: Array.isArray(res.batches) ? res.batches : [] });
  } catch (err) {
    if (generation !== connRef.connectGeneration) return;
    if (!isMissingRoute(err)) console.debug("refreshWikiCullBatches failed:", err);
  }
}

export async function refreshMonologueNotices(generation = connRef.connectGeneration) {
  try {
    const res = await api().getMonologueNotices();
    if (generation !== connRef.connectGeneration) return;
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
    if (generation !== connRef.connectGeneration) return;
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

export async function refreshThreads(generation = connRef.connectGeneration) {
  try {
    const threads = await api().threads();
    if (generation !== connRef.connectGeneration) return;
    data.set((s) => ({
      threads: indexThreads(threads, s.threads),
      threadMeta: mergeThreadMeta(s.threadMeta, threads),
    }));
  } catch {
    // keep previous
  }
}

export async function loadOlderHistory(generation = connRef.connectGeneration) {
  const first = data.get().ledger[0];
  if (!first) return;
  const older = await api().ledger({ beforeSeq: first.seq, limit: 160 });
  if (generation !== connRef.connectGeneration) return;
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
  const validated = validateServerUrl(url);
  if (!validated) {
    throw new Error("Server URL must start with http:// or https:// and include a host.");
  }
  const existingMatch = prefs.savedServers.find((p) => p.url === validated);
  const upserted = upsertServerProfile(prefs.savedServers, {
    ...(existingMatch ? { id: existingMatch.id, name: existingMatch.name } : { name: "" }),
    url: validated,
  });
  if ("error" in upserted) throw new Error(upserted.error);
  const withProfiles: Prefs = {
    ...prefs,
    savedServers: upserted.profiles,
    activeServerId: upserted.saved.id,
    recentHosts: addRecentHost(prefs.recentHosts, validated),
  };
  const next = await saveConnectionSecrets(withProfiles, validated, token, {
    profileId: upserted.saved.id,
  });
  Object.assign(prefs, next);
  secretsHydrated = true;
  resetServerScopedState(next.serverUrl);
  await connect(next.serverUrl, next.token);
}

/**
 * Switches the active daemon profile atomically:
 * synchronously invalidates the outgoing connection & API client, persists outgoing
 * `lastSeenSeq`, loads ONLY the target server's isolated token, guards against
 * concurrent switches via `connectGeneration`, and opens a fresh snapshot + WebSocket.
 */
export async function switchServer(
  id: string,
  options: { tauriRuntime?: boolean; bridge?: SecretBridge } = {},
): Promise<boolean> {
  if (isEmbedRequest()) return false;
  const target = prefs.savedServers.find((p) => p.id === id);
  if (!target) return false;

  const outgoingId = prefs.activeServerId;
  const outgoingSeq = data.get().latestSeq;
  const updatedProfiles = touchServerProfile(
    touchServerProfile(prefs.savedServers, outgoingId, {
      ...(outgoingSeq > 0 ? { lastSeenSeq: outgoingSeq } : {}),
    }),
    target.id,
    { lastConnectedAt: new Date().toISOString() },
  );

  // Synchronously invalidate the outgoing connection, close its socket, clear
  // server-scoped state, and swap out the old API client BEFORE awaiting Keychain.
  prefs.savedServers = updatedProfiles;
  prefs.activeServerId = target.id;
  prefs.serverUrl = target.url;
  prefs.token = "";
  prefs.lastSeenSeq = target.lastSeenSeq ?? 0;
  savePrefs(prefs, options.tauriRuntime);
  secretsHydrated = true;
  resetServerScopedState(target.url);
  const myGen = connRef.connectGeneration;

  const isolatedToken = await loadServerToken(target.id, target.url, options);
  if (myGen !== connRef.connectGeneration) return false;

  prefs.token = isolatedToken;
  await connect(target.url, isolatedToken, myGen);
  return myGen === connRef.connectGeneration;
}

/**
 * Adds or updates a saved server profile with strictly isolated per-server token storage.
 * When editing a profile whose URL changed, the old URL's bearer token is NEVER carried
 * over to the new URL — it stays empty unless the caller explicitly provides a new token.
 */
export async function saveServerProfile(
  input: {
    id?: string;
    name: string;
    url: string;
    token?: string;
    /** When true, clears or overwrites the stored token. When false, leaves existing token untouched. */
    updateToken?: boolean;
    switchAfterSave?: boolean;
  },
  options: { tauriRuntime?: boolean; bridge?: SecretBridge } = {},
): Promise<SavedServerProfile> {
  if (isEmbedRequest()) {
    throw new Error("Server management is disabled in embedded demo mode.");
  }
  const existing = input.id ? prefs.savedServers.find((p) => p.id === input.id) : undefined;
  const upserted = upsertServerProfile(prefs.savedServers, {
    ...(input.id ? { id: input.id } : {}),
    name: input.name,
    url: input.url,
  });
  if ("error" in upserted) throw new Error(upserted.error);

  const urlChanged = Boolean(existing && existing.url !== upserted.saved.url);
  if (urlChanged && existing) {
    // Scrub the previous URL/profile token slot only if explicitly replacing it without keeping old host.
    const stillUsedByAnother = upserted.profiles.some(
      (p) => p.id !== upserted.saved.id && p.url === existing.url,
    );
    if (!stillUsedByAnother) {
      await deleteServerToken(existing.id, existing.url, options);
    }
  }

  if (input.updateToken !== false && input.token !== undefined) {
    await saveServerToken(upserted.saved.id, upserted.saved.url, input.token, options);
  } else if (urlChanged) {
    // Never retain the old URL's token under the same profile ID after a URL change.
    await saveServerToken(upserted.saved.id, upserted.saved.url, "", options);
  }

  prefs.savedServers = upserted.profiles;
  prefs.recentHosts = addRecentHost(prefs.recentHosts, upserted.saved.url);
  savePrefs(prefs, options.tauriRuntime);
  data.set((s) => ({ secretsRev: s.secretsRev + 1 }));

  if (input.switchAfterSave) {
    await switchServer(upserted.saved.id, options);
  } else if (prefs.activeServerId === upserted.saved.id) {
    resetServerScopedState(upserted.saved.url);
    const myGen = connRef.connectGeneration;
    const freshToken = await loadServerToken(upserted.saved.id, upserted.saved.url, options);
    if (myGen !== connRef.connectGeneration) return upserted.saved;
    prefs.serverUrl = upserted.saved.url;
    prefs.token = freshToken;
    savePrefs(prefs, options.tauriRuntime);
    await connect(upserted.saved.url, freshToken, myGen);
  }
  return upserted.saved;
}

/**
 * Deletes a saved server profile and scrubs its isolated bearer token slot completely.
 * Propagates Keychain deletion failures instead of silently claiming success.
 * If the removed server was active, switches cleanly to the next available profile.
 */
export async function deleteServerProfile(
  id: string,
  options: { tauriRuntime?: boolean; bridge?: SecretBridge } = {},
): Promise<boolean> {
  if (isEmbedRequest()) return false;
  const outcome = removeServerProfile(prefs.savedServers, prefs.activeServerId, id);
  if (!outcome.removed) return false;

  // Must succeed BEFORE removing the profile entry so credentials never linger orphaned.
  await deleteServerToken(outcome.removed.id, outcome.removed.url, options);
  prefs.savedServers = outcome.profiles;
  prefs.recentHosts = prefs.recentHosts.filter(
    (u) => validateServerUrl(u) !== outcome.removed!.url,
  );
  if (outcome.activeChanged) {
    prefs.token = "";
  }
  savePrefs(prefs, options.tauriRuntime);
  data.set((s) => ({ secretsRev: s.secretsRev + 1 }));

  if (outcome.activeChanged) {
    await switchServer(outcome.activeServerId, options);
  }
  return true;
}

export { isMissingRoute };
