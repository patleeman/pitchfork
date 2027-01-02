import type { ReviewNote } from "../api";
import { FkdClient } from "../api";
import { isMonologueThread } from "../core";
import { embedThemeFromSearch } from "../embed";
import type { AppearancePrefs, BenchSide, ReactionsPrefs, ThemeId } from "../prefs";
import { loadPrefs, type Prefs, savePrefs } from "../prefs";
import { createStore } from "../store";
import type { ThreadMeta } from "../timeline";
import { createAutoTransport } from "../transport";
import type {
  ActiveTurnTool,
  ApprovalRecord,
  AttentionItem,
  AttentionKind,
  ExtensionManifest,
  InboxSnapshot,
  InstalledSkill,
  LedgerEntry,
  LedgerItemSummary,
  LedgerTag,
  ModelInfo,
  ProviderStatus,
  QueuedMessage,
  StagedAttachment,
  StatusBoardResponse,
  StatusSnapshot,
  ThreadEvent,
  ThreadRecord,
  Topic,
  WikiCullBatch,
  WikiProposalRecord,
} from "../types";

export interface LiveTurn {
  turnId: string;
  ownerId: string;
  replyToEntryId?: string;
  concurrentFork?: boolean;
  topicIds?: string[];
  provider: string;
  model?: string;
  startedAt: string;
  text: string;
  thinking: string;
  tools: ActiveTurnTool[];
}

export function activeTurnsForOwner(turns: Record<string, LiveTurn>, ownerId: string): LiveTurn[] {
  return Object.values(turns)
    .filter((t) => t.ownerId === ownerId)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function isOwnerStreaming(turns: Record<string, LiveTurn>, ownerId: string): boolean {
  return Object.values(turns).some((t) => t.ownerId === ownerId);
}

export type { QueuedMessage, StagedAttachment };

export interface Notice {
  id: number;
  text: string;
  tone: "info" | "error";
}

export type ConnMode = "connecting" | "live" | "demo" | "disconnected";

export interface OptimisticApprovalState {
  decisionLabel: string;
  settledAt: string;
}

export interface DataState {
  mode: ConnMode;
  autoDemo: boolean;
  /** True after the initial snapshot hydration succeeds for the current connection. */
  hydrated: boolean;
  connError: string;
  wsState: "open" | "connecting" | "closed";
  latencyMs: number | null;
  host: string;
  baseUrl: string;
  status: StatusSnapshot | null;
  latestSeq: number;
  wikiCommit: string;
  ledger: LedgerEntry[];
  ledgerTags: Record<number, LedgerTag>;
  ledgerSummaries: Record<string, LedgerItemSummary>;
  statusBoard: StatusBoardResponse | null;
  optimisticApprovals: Record<string, OptimisticApprovalState>;
  hasMoreHistory: boolean;
  threads: Record<string, ThreadRecord>;
  /** Stable thread metadata (title + interactive) decoupled from live status heartbeats. */
  threadMeta: Record<string, ThreadMeta>;
  approvals: ApprovalRecord[];
  proposals: WikiProposalRecord[];
  inbox: InboxSnapshot | null;
  /** Open unified attention items (GET /api/v1/attention, kept live by SSE). */
  attention: AttentionItem[];
  providers: ProviderStatus[];
  providerUpdates: import("../types").ProviderUpdateInfo[];
  providerUpdateCount: number;
  providerUpdatesError: string | null;
  providerCatalog: import("../types").ProviderCatalogEntry[];
  providerCatalogSource: "live" | "cache" | "snapshot" | null;
  providerCatalogUpdatedAt: string | null;
  providerCatalogError: string | null;
  models: Record<string, ModelInfo[]>;
  /** Tracks providers whose model fetch succeeded (even if the returned list was empty). */
  modelsLoaded: Record<string, boolean>;
  /** Transient model-fetch error per provider; cleared on next retry or success. */
  modelsError: Record<string, string>;
  autoAdvance: boolean;
  topics: Topic[];
  monologueEnabled: boolean | null;
  installedSkills: InstalledSkill[];
  extensions: ExtensionManifest[];
  extensionsRegistryError: string;
  lastExtensionUpdate: { extensionId: string; viewId?: string; seq: number } | null;
  wikiCullBatches: WikiCullBatch[];
  pendingWikiCullBatchId: string | null;
  dismissedNoticeIds: Record<string, boolean>;
  resumedNoticeIds: Record<string, boolean>;
  context: Record<string, { used: number; max?: number }>;
  reasoning: Record<string, string>;
  attachments: Record<string, StagedAttachment[]>;
  branchId: string | null;
  branchEvents: ThreadEvent[];
  branchTotalEvents: number;
  branchLoading: boolean;
  queue: Record<string, QueuedMessage[]>;
  lastSeenSeq: number;
  settings: Record<string, unknown> | null;
  artifactsRev: number;
  notice: Notice | null;
  secretsRev: number;
}

/** Dedicated hot store for active streaming turns (60Hz deltas never notify `data`). */
export interface TurnsState {
  turns: Record<string, LiveTurn>;
}

export type TabKind =
  | "newtab"
  | "library"
  | "page"
  | "design"
  | "wiki"
  | "file"
  | "browser"
  | "settings"
  | "thread"
  | "ext_view"
  | "ext_panel";

export interface Tab {
  id: string;
  kind: TabKind;
  title: string;
  ref?: string;
  /** True when this tab occupies the single reusable system/reference slot. */
  systemSlot?: boolean;
}

/** Props every Workbench tab receives. `active` is false while the tab is hidden. */
export interface TabProps {
  tab: Tab;
  active: boolean;
}

export type BenchMode = "closed" | "docked" | "full";
export type MainSurface = "main" | "library" | "wiki";
export type MainViewMode = "chat" | "ledger";

export interface ReplyTarget {
  entryId: string;
  seq?: number;
  snippet: string;
}

export interface ThemePreviewState {
  themeId: ThemeId;
  appearance?: AppearancePrefs;
}

export interface UiState {
  bench: BenchMode;
  side: BenchSide;
  tabs: Tab[];
  activeTab: string | null;
  mainSurface: MainSurface;
  mainViewMode: MainViewMode;
  expandedSeams: Record<string, boolean>;
  /** Backwards-compatible primary topic filter: set iff exactly 1 topic is watched. */
  topicFilter: string | null;
  /** Active multi-topic watch filters (union). Empty array means All Topics. */
  topicFilters: string[];
  palette: boolean;
  findOpen: boolean;
  replyTo: ReplyTarget | null;
  /** Discuss tether: one item pinned above the composer until sent or cleared. */
  attentionDiscuss: { id: string; title: string; kind: AttentionKind } | null;
  overlayCount: number;
  jump: { key: string; nonce: number; originLabel?: string } | null;
  drafts: ReviewNote[];
  settingsSection: string | null;
  theme: ThemeId;
  appearance: AppearancePrefs | null;
  themePreview: ThemePreviewState | null;
  reactions: ReactionsPrefs;
}

/** Returns the effective watched Topic IDs, reconciling legacy `topicFilter` writes. */
export function effectiveTopicFilters(
  state: Pick<UiState, "topicFilter" | "topicFilters">,
): string[] {
  if (state.topicFilters.length > 0) return state.topicFilters;
  return state.topicFilter ? [state.topicFilter] : [];
}

const prefs: Prefs = loadPrefs();
const initialEmbedTheme =
  typeof window !== "undefined" ? embedThemeFromSearch(window.location.search) : null;

export const turnsStore = createStore<TurnsState>({
  turns: {},
});

export const data = createStore<DataState>({
  mode: "connecting",
  autoDemo: false,
  hydrated: false,
  connError: "",
  wsState: "connecting",
  latencyMs: null,
  host: "",
  baseUrl: prefs.serverUrl,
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
  lastExtensionUpdate: null,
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
  lastSeenSeq: prefs.lastSeenSeq,
  settings: null,
  artifactsRev: 0,
  notice: null,
  secretsRev: 0,
});

export const ui = createStore<UiState>({
  bench: "closed",
  side: prefs.benchSide,
  tabs: [],
  activeTab: null,
  mainSurface: "main",
  mainViewMode: "chat",
  expandedSeams: {},
  topicFilter: null,
  topicFilters: [],
  palette: false,
  findOpen: false,
  replyTo: null,
  attentionDiscuss: null,
  overlayCount: 0,
  jump: null,
  drafts: [],
  settingsSection: null,
  theme: initialEmbedTheme ?? prefs.theme,
  appearance: prefs.appearance ?? null,
  themePreview: null,
  reactions: prefs.reactions,
});

const openOverlays = new Set<string>();

// ----- back/forward navigation history ------------------------------------------------

/** Reactive mirror of `navHistory` so the Titlebar re-renders on every move. */

export function setAttentionDiscuss(tether: UiState["attentionDiscuss"]): void {
  ui.set({ attentionDiscuss: tether });
}
export function clearAttentionDiscuss(): void {
  ui.set({ attentionDiscuss: null });
}

export function setOverlayOpen(key: string, open: boolean): void {
  const before = openOverlays.size;
  if (open) openOverlays.add(key);
  else openOverlays.delete(key);
  if (openOverlays.size !== before) {
    ui.set({ overlayCount: openOverlays.size });
  }
}

export function hasFloatingOverlay(state: UiState): boolean {
  return state.palette || state.overlayCount > 0;
}

/** Mutable daemon-connection coordination state shared across `lib/app/*` modules. */
export const connRef = {
  client: new FkdClient({
    baseUrl: prefs.serverUrl,
    token: prefs.token,
    transport: createAutoTransport(),
  }),
  socket: null as { close(): void } | null,
  retryTimer: null as ReturnType<typeof setTimeout> | null,
  healthTimer: null as ReturnType<typeof setInterval> | null,
  inboxTimer: null as ReturnType<typeof setTimeout> | null,
  statusBoardTimer: null as ReturnType<typeof setTimeout> | null,
  connectGeneration: 0,
  branchReqGen: 0,
  attentionReqGen: 0,
  attentionMutationEpoch: 0,
  extensionsReqGen: 0,
  extensionsAbort: null as AbortController | null,
  noticeId: 0,
};

export function getPrefsRef(): Prefs {
  return prefs;
}

export function setClient(next: FkdClient): void {
  if (connRef.client && connRef.client !== next) {
    connRef.client.clearThumbnailCache();
  }
  connRef.client = next;
}

export function api(): FkdClient {
  return connRef.client;
}

export function getPrefs(): Prefs {
  return { ...prefs };
}

export function updatePrefs(patch: Partial<Prefs>): void {
  Object.assign(prefs, patch);
  savePrefs(prefs);
}

export function isDemo(): boolean {
  return data.get().mode === "demo";
}

export function notify(text: string, tone: Notice["tone"] = "info"): void {
  const id = ++connRef.noticeId;
  data.set({ notice: { id, text, tone } });
  setTimeout(() => {
    if (data.get().notice?.id === id) data.set({ notice: null });
  }, 4200);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs an action, surfacing failures as a quiet notice only if still on the same server connection. */
export async function attempt<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
  const gen = connRef.connectGeneration;
  try {
    return await run();
  } catch (error) {
    if (gen !== connRef.connectGeneration) return undefined;
    notify(`${label}: ${errorText(error)}`, "error");
    return undefined;
  }
}

export function mergeThreadMeta(
  prev: Record<string, ThreadMeta>,
  list: readonly ThreadRecord[],
): Record<string, ThreadMeta> {
  let next: Record<string, ThreadMeta> | null = null;
  for (const t of list) {
    const existing = prev[t.id];
    const isMono = isMonologueThread(t);
    const nextStatus = isMono ? t.status : undefined;
    const nextSealedAt = isMono ? t.sealedAt : undefined;
    if (
      !existing ||
      existing.title !== t.title ||
      existing.role !== t.role ||
      existing.interactive !== t.interactive ||
      existing.origin !== t.origin ||
      existing.status !== nextStatus ||
      existing.sealedAt !== nextSealedAt
    ) {
      if (!next) next = { ...prev };
      next[t.id] = {
        title: t.title,
        ...(t.role !== undefined ? { role: t.role } : {}),
        ...(t.interactive !== undefined ? { interactive: t.interactive } : {}),
        ...(t.origin !== undefined ? { origin: t.origin } : {}),
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(nextSealedAt !== undefined ? { sealedAt: nextSealedAt } : {}),
      };
    }
  }
  return next ?? prev;
}

export function indexThreads(
  list: readonly ThreadRecord[],
  into: Record<string, ThreadRecord> = {},
): Record<string, ThreadRecord> {
  const next = { ...into };
  for (const t of list) next[t.id] = t;
  return next;
}

export function mergeLedgerEntries(
  existing: readonly LedgerEntry[],
  incoming: readonly LedgerEntry[],
): LedgerEntry[] {
  if (incoming.length === 0) return existing as LedgerEntry[];
  const bySeq = new Map<number, LedgerEntry>();
  for (const e of existing) bySeq.set(e.seq, e);
  for (const e of incoming) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
export interface SendMessageOptions {
  mode?: "immediate" | "queue";
  topicId?: string | null;
  replyToEntryId?: string;
  quotedText?: string;
  /** Discuss tether: only sent on immediate main sends. */
  replyToAttentionId?: string;
}
