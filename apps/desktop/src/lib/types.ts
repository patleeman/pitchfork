// Lean copies of the fkd wire shapes the desktop app reads. Exact-matching
// enums and records are re-exported from `@pitchfork/core` so wire types stay
// aligned without pulling Node-only types into the standalone Desktop build.
import type {
  CommentState,
  DesignRevision,
  LedgerItemSummary,
  LedgerSummaryItemKind,
  LedgerSummarySource,
  LedgerTagRouting,
  PageRevision,
  StatusBoardItemKind,
  StatusBoardSection,
  StatusBoardWorkerPhase,
  ThreadStatus,
  TriageMode,
} from "@pitchfork/core";

export interface InstalledSkill {
  slug: string;
  title: string;
  summary: string;
  source: string;
  path?: string;
}

export interface WikiUsageStats {
  path: string;
  reads: number;
  mounts: number;
  hints: number;
  totalHits: number;
  lastUsedAt: string | null;
  lastKind: "read" | "mount" | "hint" | null;
}

export type WikiCullBatchStatus = "running" | "pending_review" | "approved" | "rejected" | "failed";

export interface WikiCullProposal {
  path: string;
  action: "delete" | "merge" | "trim" | "promote";
  reason: string;
  targetPath?: string;
}

export interface WikiCullBatch {
  id: string;
  status: WikiCullBatchStatus;
  summary: string;
  proposals: WikiCullProposal[];
  threadId?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type {
  CommentState,
  DesignRevision,
  LedgerItemSummary,
  LedgerSummaryItemKind,
  LedgerSummarySource,
  LedgerTagRouting,
  PageRevision,
  StatusBoardItemKind,
  StatusBoardSection,
  StatusBoardWorkerPhase,
  ThreadStatus,
  TriageMode,
};

export type OwnerId = "main" | `thr_${string}`;

export type ThreadRole = "supervisor" | "worker" | "reviewer" | string;
export type MergeMode = "ff-only" | "squash" | "none";

export interface ThreadRecord {
  id: string;
  parentId: string;
  rootAncestorId: string;
  depth: number;
  forkRef: string;
  title: string;
  goal: string;
  role: ThreadRole;
  status: ThreadStatus;
  interactive?: boolean;
  origin?: string;
  cwd?: string;
  host: string;
  wikiCommit: string;
  wikiPaths: string[];
  landSummary?: string;
  verification?: {
    reviewedThreadId?: string;
    reviewerThreadId?: string;
    notes?: string;
  };
  createdAt: string;
  updatedAt: string;
  sealedAt?: string;
}

export interface SegmentRecord {
  id: string;
  ownerId: string;
  ordinal: number;
  provider: string;
  model?: string;
  host: string;
  cwd?: string;
  status: string;
  startedAt: string;
}

export interface LedgerTag {
  ledgerSeq: number;
  topicId?: string | null;
  threadId?: string | null;
  routing: LedgerTagRouting;
  confidence: number;
  reason?: string;
  source: "decision" | "explicit" | "human";
  undone?: boolean;
  shadowRouting?: string | null;
  shadowForkTitle?: string | null;
  updatedAt: string;
}

export interface StatusBoardItem {
  id: string;
  section: StatusBoardSection;
  kind: StatusBoardItemKind;
  title: string;
  subtitle?: string;
  status: string;
  /** Live phase of a running worker (researching → building → testing → wrapping up). */
  phase?: StatusBoardWorkerPhase;
  /** Dead-simple plain-English live activity, e.g. "Reading server.ts". */
  currentAction?: string;
  topicId?: string;
  topicTitle?: string;
  threadId?: string;
  taskId?: string;
  approvalId?: string;
  proposalId?: string;
  pageId?: string;
  designId?: string;
  ledgerSeq?: number;
  createdAt: string;
  updatedAt: string;
  children?: StatusBoardItem[];
}

export interface StatusBoardResponse {
  needsYou: StatusBoardItem[];
  running: StatusBoardItem[];
  queued: StatusBoardItem[];
  recentlyDone: StatusBoardItem[];
  sinceYouLeftAt?: string | null;
  sinceYouLeftSeq?: number | null;
  sinceYouLeft?: StatusBoardItem[];
  topics: Topic[];
  ledgerTags: Record<number, LedgerTag>;
  triageMode: TriageMode;
}

/** Compact tool-call record attached to assistant ledger entries. */
export interface CompactToolCall {
  name: string;
  label?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  /** Spawned child thread ID when this tool call invoked `thread_fork`. */
  threadId?: string;
  /** Committed or proposed wiki node path when this tool call invoked `wiki_propose`. */
  wikiPath?: string;
  /** Git commit SHA when this tool call invoked `wiki_propose` and committed. */
  gitCommit?: string;
  /** Proposal ID when this tool call created a pending wiki proposal. */
  proposalId?: string;
}

export type LedgerEntry = {
  seq: number;
  id: string;
  actor: string;
  createdAt: string;
  refs: { target: string; relation: string }[];
} & (
  | {
      kind: "message";
      role: "human" | "assistant";
      text: string;
      quotedText?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      provider?: string;
      model?: string;
      attachmentBlobs?: string[];
      toolCalls?: CompactToolCall[];
      visibility?: "normal" | "quiet";
      quiet?: boolean;
      topicId?: string;
      monologueNotice?: MonologueNoticeMeta;
    }
  | {
      kind: "thread_fork";
      origin?: string;
      threadId: string;
      title: string;
      goal: string;
      role: ThreadRole;
      provider: string;
      model?: string;
      host: string;
      cwd?: string;
    }
  | { kind: "thread_land"; threadId: string; summary: string; landedBy: string }
  | { kind: "thread_discard"; threadId: string; reason: string; discardedBy: string }
  | { kind: "thread_attach"; externalUri: string; title: string; summary: string; provider: string }
  | { kind: "segment_sealed"; segmentId: string; provider: string; model?: string; reason: string }
  | {
      kind: "approval";
      approvalId: string;
      threadId: string;
      source: "provider" | "ask_human";
      status: "requested" | "resolved" | "expired" | "cancelled";
      decision?: string;
      summary: string;
    }
  | {
      kind: "attention";
      attentionId: string;
      attentionKind: "decision" | "notice" | "approval" | "secret";
      threadId: string;
      topicId?: string;
      status: "opened" | "resolved" | "expired" | "cancelled";
      urgent?: boolean;
      summary: string;
      resolution?: string;
    }
  | {
      kind: "wiki_commit";
      gitCommit: string;
      paths: string[];
      sourceEntries?: string[];
      proposalId?: string;
    }
);

export type LedgerKind = LedgerEntry["kind"];

export type ThreadEvent = { seq: number; ts: string } & (
  | { kind: "message"; actor: string; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool_call"; callId: string; tool: string; input: unknown }
  | {
      kind: "tool_result";
      callId: string;
      tool: string;
      ok: boolean;
      summary: string;
      output?: string;
      threadId?: string;
      wikiPath?: string;
      gitCommit?: string;
      proposalId?: string;
    }
  | { kind: "thread_fork"; childId: string; role: ThreadRole; title: string; goal: string }
  | { kind: "thread_land"; childId: string; summary: string }
  | { kind: "thread_discard"; childId: string; reason: string }
  | { kind: "approval"; approvalId: string; status: string; summary: string; decision?: string }
  | { kind: "segment_sealed"; segmentId: string; provider: string; reason: string }
  | { kind: "compaction"; summary?: string }
  | { kind: "error"; message: string; code?: string }
);

export interface ApprovalRecord {
  id: string;
  threadId: string;
  source: "provider" | "ask_human";
  status: string;
  request: Record<string, unknown>;
  decision?: Record<string, unknown>;
  createdAt: string;
  resolvedAt?: string;
}

export interface WikiProposalRecord {
  id: string;
  threadId: string;
  path: string;
  action: "upsert" | "delete";
  diffText: string;
  contentText?: string;
  reason: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}

export interface ActiveTurnTool {
  callId: string;
  tool: string;
  input?: unknown;
  status: "pending" | "success" | "error";
  summary?: string;
  output?: string;
  threadId?: string;
  wikiPath?: string;
  gitCommit?: string;
  proposalId?: string;
}

export interface ActiveTurn {
  ownerId: string;
  turnId?: string;
  replyToEntryId?: string;
  concurrentFork?: boolean;
  topicIds?: string[];
  provider: string;
  model?: string;
  startedAt: string;
  streamingText: string;
  thinkingText: string;
  tools: ActiveTurnTool[];
}

export interface ContextUsage {
  ownerId: string;
  contextTokens: number;
  maxTokens?: number;
}

/** Persisted usage snapshot for one owner, keyed by owner id on `usage` maps. */
export interface OwnerUsageSnapshot {
  segmentId?: string;
  contextTokens?: number;
  maxTokens?: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  updatedAt?: string;
}

export type QueuedTriageAction = "sequence" | "auto_fork" | "would_fork" | "steer" | "none";

/** Triage decision recorded when a queued message was routed. */
export interface QueuedTriageDecision {
  action: QueuedTriageAction;
  reason?: string;
  confidence?: number;
  topicId?: string;
  topicTitle?: string;
  forkedThreadId?: string;
  decidedAt: string;
}

export interface ProviderCapabilities {
  steerMode?: string;
  reasoningLevels: string[];
  permissionModes?: string[];
}

export interface StatusSnapshot {
  latestSeq: number;
  wikiCommit: string;
  defaultProvider: string;
  activeMainSegment: SegmentRecord | null;
  activeThreads: ThreadRecord[];
  activeTurns?: ActiveTurn[];
  contextUsage?: ContextUsage[];
  /** Persisted per-owner usage keyed by owner id, e.g. `usage.main.contextTokens`. */
  usage?: Record<string, OwnerUsageSnapshot>;
  pendingApprovalsCount: number;
  pendingWikiProposalsCount: number;
  providers: { id: string; capabilities: ProviderCapabilities }[];
}

export interface StagedAttachment {
  hash: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface QueuedMessage {
  id: string;
  text: string;
  createdAt: string;
  reasoningLevel?: string;
  attachments?: string[];
  replyToEntryId?: string;
  quotedText?: string;
  held?: boolean;
  groupId?: string;
  topicId?: string;
  triageDecision?: QueuedTriageDecision;
}

export interface SendMessageResult {
  accepted?: boolean;
  action?: "dispatched" | "queued" | "auto_forked" | "concurrent_forked" | "reset";
  entry?: LedgerEntry;
  userEntry?: LedgerEntry;
  autoForked?: boolean;
  concurrentForked?: boolean;
  turnId?: string;
  thread?: ThreadRecord;
  tag?: LedgerTag;
  queued?: boolean;
  item?: QueuedMessage;
}

export interface SnapshotResponse {
  status: StatusSnapshot;
  settings?: Record<string, unknown>;
  ledger: { entries: LedgerEntry[]; latestSeq: number };
  threads: ThreadRecord[];
  approvals?: ApprovalRecord[];
  proposals?: WikiProposalRecord[];
  wiki?: { wikiCommit: string; entries: WikiTreeEntry[] };
  queuedMessages?: Record<string, QueuedMessage[]>;
  statusBoard?: StatusBoardResponse;
  ledgerTags?: Record<number, LedgerTag>;
  ledgerSummaries?: Record<string, LedgerItemSummary>;
  /** Persisted per-owner usage keyed by owner id. */
  usage?: Record<string, OwnerUsageSnapshot>;
}

export interface HealthResponse {
  ok: boolean;
  latestSeq: number;
  wikiCommit: string;
  activeThreads: number;
  activeTurns: number;
  providers: string[];
  startedAt?: string;
}

export type PairingTransport = "configured" | "tailscale" | "lan" | "loopback";

export interface PairingCandidate {
  label: string;
  url: string;
  uri: string;
  transport: string;
  recommended?: boolean;
}

export interface PairingInfo {
  uri: string;
  url: string;
  hostName: string;
  transport: PairingTransport;
  requiresToken: boolean;
  candidates: PairingCandidate[];
}

export interface ProviderStatus {
  id: string;
  displayName?: string;
  enabled?: boolean;
  defaultModel?: string;
  loginCommand?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  capabilities: ProviderCapabilities;
  health: { status: string; version?: string; message?: string; authenticated?: boolean };
}

export type ProviderCatalogKind = "native" | "acp" | "extension";
export type ProviderInstallMethodKind = "npm" | "uvx" | "brew" | "npx" | "manual";

export interface ProviderInstallSpec {
  kind: ProviderInstallMethodKind;
  package?: string;
  automatable: boolean;
  displayCommand: string;
  url?: string;
  archiveUrl?: string;
  sha256?: string;
}

export interface ProviderCatalogEntry {
  id: string;
  displayName: string;
  kind: ProviderCatalogKind;
  description: string;
  binary?: string;
  featured: boolean;
  source: "builtin" | "registry" | "extension";
  installed: boolean;
  enabled: boolean;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  binaryPath?: string;
  status?: string;
  healthMessage?: string;
  install: ProviderInstallSpec;
  loginCommand?: string;
  license?: string;
  website?: string;
  repository?: string;
  icon?: string;
  agentPrompt: string;
}

export interface ProviderCatalogResponse {
  providers: ProviderCatalogEntry[];
  updatedAt: string;
  source: "live" | "cache" | "snapshot";
  updateCount: number;
  registryUrl: string;
}

export interface ProviderUpdateInfo {
  providerId: string;
  displayName: string;
  kind: ProviderCatalogKind;
  installedVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  installMethod: ProviderInstallMethodKind;
  automatable: boolean;
  updateCommand: string;
  agentPrompt: string;
  source: "npm" | "pypi" | "acp-registry" | "none";
  checkedAt: string;
}

export interface ProviderUpdatesResponse {
  checkedAt: string;
  updateCount: number;
  updates: ProviderUpdateInfo[];
  providers: ProviderUpdateInfo[];
  fromCache: boolean;
  checking: boolean;
}

export interface ProviderInstallActionResult {
  ok: boolean;
  providerId: string;
  action: "install" | "update";
  manualRequired?: boolean;
  dryRun?: boolean;
  command?: string;
  previousVersion?: string;
  currentVersion?: string;
  agentPrompt: string;
  installUrl?: string;
  output?: string;
  message: string;
}

export interface SettingsRawResponse {
  raw: string;
  filePath: string;
  settings?: Record<string, unknown>;
}

export interface SettingsRawSaveResponse {
  ok?: boolean;
  raw?: string;
  settings?: Record<string, unknown>;
  issues?: { path: string; message: string }[];
}

export interface TriageTestRequest {
  provider?: string;
  endpoint: string;
  model: string;
  apiKeyEnv?: string;
}

export interface TriageTestResponse {
  ok: boolean;
  latencyMs?: number;
  model?: string;
  message?: string;
  error?: string;
}

export interface ModelInfo {
  id: string;
  label: string;
  contextWindow?: number;
  reasoningLevels?: string[];
  isDefault?: boolean;
}

export type InboxReplyTier = "needs_reply" | "brief_update";
export type InboxReplyAction = "reply" | "approve" | "deny" | "done";

export interface CanonicalInboxItem {
  id: string;
  sourceKind: string;
  sourceId: string;
  ownerId: string;
  priority: number;
  replyTier?: InboxReplyTier;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  status: string;
  createdAt: string;
  updatedAt: string;
  deferredUntil?: string;
  repliedAt?: string;
  repliedEntrySeq?: number;
}

export interface InboxReplyResult {
  ok: boolean;
  item: CanonicalInboxItem;
  route: string;
  entrySeq?: number;
  threadId?: string;
  resolvedWaitpointTokenId?: string;
}

export interface InboxSnapshot {
  approvals: ApprovalRecord[];
  proposals: WikiProposalRecord[];
  items: { extensionId: string; id: string; title: string; body?: string; severity?: string }[];
  canonicalItems: CanonicalInboxItem[];
  summary: { blocking: number; decision: number; review: number; fyi: number; total: number };
  tasksSummary: { running: number; queued: number; needsYou?: number };
}

export interface WikiTreeEntry {
  path: string;
  title: string;
  summary: string;
  involvement?: string;
  approvalPolicy?: string;
  hasVerification?: boolean;
  usage?: WikiUsageStats;
}

export interface WikiNode {
  path: string;
  raw: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  title?: string;
  summary?: string;
}

export interface SearchHit {
  docId: string;
  docKind: string;
  threadId?: string;
  entrySeq?: number;
  eventSeq?: number;
  createdAt: string;
  title: string;
  snippet: string;
  rank: number;
}

export type ExtensionActionFieldKind =
  "text" | "textarea" | "select" | "boolean" | "number" | "secret";

export interface ExtensionActionFieldChoice {
  value: string;
  label: string;
  description?: string;
}

export interface ExtensionActionFieldDef {
  name: string;
  label: string;
  kind: ExtensionActionFieldKind;
  required?: boolean;
  placeholder?: string;
  defaultValue?: string | number | boolean;
  options?: string[];
  choices?: ExtensionActionFieldChoice[];
  allowCustom?: boolean;
}

export interface ExtensionViewActionDef {
  id: string;
  label: string;
  key?: string;
  style?: "default" | "primary" | "danger";
  confirm?: string;
  fields?: ExtensionActionFieldDef[];
  payload?: Record<string, unknown>;
}

export interface ExtensionViewItem {
  id: string;
  label: string;
  badge?: string;
  description?: string;
  detailMarkdown?: string;
  actions?: ExtensionViewActionDef[];
}

export interface ExtensionListDetailViewPayload {
  kind: "list_detail";
  title: string;
  summary?: string;
  emptyMessage?: string;
  items: ExtensionViewItem[];
  globalActions?: ExtensionViewActionDef[];
}

export interface ExtensionTableViewPayload {
  kind: "table";
  title: string;
  summary?: string;
  columns: string[];
  rows: string[][];
  globalActions?: ExtensionViewActionDef[];
}

export interface ExtensionMarkdownViewPayload {
  kind: "markdown";
  title: string;
  summary?: string;
  markdown: string;
  globalActions?: ExtensionViewActionDef[];
}

export interface ExtensionKvViewPayload {
  kind: "kv";
  title: string;
  summary?: string;
  entries: { key: string; value: string }[];
  globalActions?: ExtensionViewActionDef[];
}

export type ExtensionViewPayload =
  | ExtensionListDetailViewPayload
  | ExtensionTableViewPayload
  | ExtensionMarkdownViewPayload
  | ExtensionKvViewPayload;

export interface ExtensionWebPanelDescriptor {
  id: string;
  title: string;
  description?: string;
  asset: string;
  fallbackViewId?: string;
  connectDomains?: string[];
}

export interface ExtensionDecisionProviderDescriptor {
  id: string;
  displayName: string;
  description: string;
}

export interface ExtensionRouteDescriptor {
  method: string;
  path: string;
  public?: boolean;
}

import type {
  ExtensionAiServiceDescriptor,
  ExtensionHookHealth,
  ExtensionIconDescriptor,
  ExtensionThemePack,
} from "@pitchfork/core";

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  views: { id: string; title: string; description: string; kind: string }[];
  commands: { name: string; description: string; usage?: string }[];
  tools: { name: string; description: string; supervisorOnly?: boolean }[];
  panels?: ExtensionWebPanelDescriptor[];
  decisionProviders?: ExtensionDecisionProviderDescriptor[];
  routes?: ExtensionRouteDescriptor[];
  icons?: ExtensionIconDescriptor[];
  themes?: ExtensionThemePack[];
  aiServices?: (ExtensionAiServiceDescriptor & { extensionId: string })[];
  hookHealth?: ExtensionHookHealth;
  source?: "user" | "builtin";
  loaded?: boolean;
  enabled?: boolean;
  approved?: boolean;
  capabilities?: string[];
  approvedCapabilities?: string[];
  escalatedCapabilities?: string[];
  status?: string;
  loadError?: string;
}

export interface ExtensionSnapshot {
  extensions: ExtensionManifest[];
  registryOk: boolean;
  registryError?: string;
}

export interface ExtensionActionResult {
  ok: boolean;
  message?: string;
  data?: unknown;
  refresh?: boolean;
}

export interface ExtensionCommandResult {
  ok: boolean;
  output?: string;
  data?: unknown;
  openView?: { extensionId: string; viewId: string };
}

export interface ExtensionLifecycleResult {
  ok: boolean;
  id: string;
  enabled: boolean;
  approved: boolean;
  loaded?: boolean;
  unloaded?: boolean;
  reason?: string;
  error?: string;
  approvedCapabilities?: string[];
  escalatedCapabilities?: string[];
}

export interface ExtensionReloadResult {
  loaded: string[];
  unloaded: string[];
  skipped?: string[];
  errors: { entry: string; error: string }[];
}

export type ProactivePillKind = "question" | "discovery";
export type ProactivePillDismissReason = "not_now" | "not_relevant" | "acted";
export type MonologueJobPriority = "P0" | "P1" | "P2" | "P3";
export type MonologueJobRole = "supervisor" | "worker";
export type MonologueJobWindowFilter = "day_only" | "night_only";

export interface MonologueRosterJob {
  key: string;
  priority: MonologueJobPriority;
  cadence: string;
  intervalMinutes: number | null;
  role: MonologueJobRole;
  paused: boolean;
  windowFilter?: MonologueJobWindowFilter;
  prompt: string;
  rawLine: string;
}

export interface MonologueJobState {
  jobKey: string;
  loopKey?: string | null;
  loopRounds?: number;
  haltedAt?: string | null;
  haltReason?: string | null;
  haltNotifiedAt?: string | null;
  lastDispatchedAt: string | null;
  lastCompletedAt: string | null;
  lastOutcome: string | null;
  consecutiveFailures: number;
  activeThreadId: string | null;
  backoffUntil: string | null;
  lastSummary: string | null;
  updatedAt: string;
}

export interface MonologueNoticeMeta {
  noticeId: string;
  tier: 2 | 3;
  kind: "loop_halted" | "deadline" | "warning" | "failure";
  severity: "warn" | "urgent";
  title: string;
  body: string;
  topicId?: string;
  loopKey?: string;
  dedupeKey?: string;
  nextAction?: string;
}

export interface MonologueNoticeAlertPayload {
  noticeId: string;
  tier: 3;
  kind: "loop_halted" | "deadline" | "warning" | "failure";
  severity: "urgent";
  title: string;
  body: string;
  tag: string;
  topicId?: string;
  loopKey?: string;
}

export interface MonologueHaltedLoop {
  loopKey: string;
  jobKey: string;
  loopRounds: number;
  haltedAt: string;
  haltReason: string;
  haltNotifiedAt: string | null;
  lastSummary: string | null;
}

export interface MonologueAwaitingSettleItem {
  jobKey: string;
  threadId: string;
  title: string;
  status: string;
  lastDispatchedAt: string | null;
}

export interface MonologueDueDelegatedProject {
  topicId: string;
  title: string;
  standingBar: string | null;
  checkIntervalMinutes: number;
  lastReconciledAt: string | null;
  overdueMinutes: number;
}

export interface MonologueConfig {
  enabled: boolean;
  dayIntervalMinutes: number;
  nightIntervalMinutes: number;
  dayStartHour: number;
  dayEndHour: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone: string;
  provider?: string;
  model?: string;
  maxAmbientPerDay: number;
  ambientCooldownMinutes: number;
  maxConcurrentDispatches: number;
  presentIdleMs: number;
  dailyTokenBudget: number;
}

export interface MonologueConfigPatch {
  enabled?: boolean;
  dayIntervalMinutes?: number;
  nightIntervalMinutes?: number;
  dayStartHour?: number;
  dayEndHour?: number;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  timezone?: string;
  provider?: string;
  model?: string;
  maxAmbientPerDay?: number;
  ambientCooldownMinutes?: number;
  maxConcurrentDispatches?: number;
  presentIdleMs?: number;
  dailyTokenBudget?: number;
}

export type PushNotifySeverity = "info" | "warn" | "urgent";

export interface PushNotificationsConfigPatch {
  minSeverity?: PushNotifySeverity;
  webhookUrl?: string;
  command?: string;
  quietStart?: string;
  quietEnd?: string;
  cooldownSec?: number;
  bell?: boolean;
}

export interface MonologueStatusResponse {
  enabled: boolean;
  running: boolean;
  activeThreadId: string | null;
  activeWindow: "day" | "night";
  currentIntervalMinutes: number;
  nextWakeAt: string;
  dayIntervalMinutes: number;
  nightIntervalMinutes: number;
  dayStartHour: number;
  dayEndHour: number;
  timezone: string;
  effectiveTimezone: string;
  maxAmbientPerDay: number;
  ambientCooldownMinutes: number;
  ambientSurfacedToday: number;
  maxConcurrentDispatches: number;
  activeDispatches: number;
  freeSlots: number;
  presentAndIdle: boolean;
  ambientEligible: boolean;
  queuedPillCount: number;
  jobs: MonologueJobState[];
  rosterJobs?: MonologueRosterJob[];
  haltedLoops?: MonologueHaltedLoop[];
  dismissedNoticeIds?: string[];
  resumedNoticeIds?: string[];
  dueJobs: MonologueRosterJob[];
  dueDelegatedProjects: MonologueDueDelegatedProject[];
  awaitingSettle: MonologueAwaitingSettleItem[];
  lastRun: Record<string, unknown> | null;
  recentRuns: Record<string, unknown>[];
  recentNotRelevant: { label: string; dedupeKey: string; dismissedAt: string }[];
  settings: Partial<MonologueConfig> & Record<string, unknown>;
}

export interface MonologueRunResult {
  ok: boolean;
  status?: string;
  runId?: string;
  threadId?: string;
  reason?: string;
  message?: string;
}

export interface ProactiveMonologuePill {
  id: string;
  kind: ProactivePillKind;
  label: string;
  prompt: string;
  topicId?: string;
  source?: string;
  status: "queued" | "surfaced" | "dismissed" | "acted" | "expired";
  createdAt: string;
  expiresAt: string;
  surfacedAt?: string;
}

export interface ClientPresenceReport {
  appFocused: boolean;
  clientIdleMs: number;
  at?: string;
}

export interface ClientActivityReport {
  clientId: string;
  state: "typing" | "active" | "idle";
  surface: "composer" | "inbox" | "selector";
}

export interface ClientPresenceResponse {
  ok: boolean;
  attention: {
    ownerId?: string;
    appFocused?: boolean;
    clientIdleMs?: number;
    presenceUpdatedAt?: string | null;
    [key: string]: unknown;
  };
  presentAndIdle: boolean;
  pill: ProactiveMonologuePill | null;
}

export interface ProactiveAttentionResponse {
  pill: ProactiveMonologuePill | null;
  pills: ProactiveMonologuePill[];
  ambientEligible: boolean;
  presentAndIdle: boolean;
  activeWindow: "day" | "night";
  status: Record<string, unknown>;
}

export interface ProactiveAttentionActionRequest {
  id: string;
  action?: "dismiss" | "act" | ProactivePillDismissReason;
  reason?: ProactivePillDismissReason;
}

export interface ProactiveAttentionActionResponse {
  ok: boolean;
  pill: ProactiveMonologuePill;
}

export type TopicOwnershipMode = "pairing" | "delegated";
export type TopicDelegationState = "moving" | "waiting_on_you" | "healthy" | "stalled" | "done";

export interface Topic {
  id: string;
  title: string;
  status: string;
  priority?: number;
  ownershipMode?: TopicOwnershipMode;
  delegationState?: TopicDelegationState;
  standingBar?: string | null;
  checkIntervalMinutes?: number | null;
  lastReconciledAt?: string | null;
  summary: string;
  nextAction?: string | null;
  ledgerSeq?: number | null;
  threadIds: string[];
  pageIds: string[];
  designIds?: string[];
  messageCount?: number;
  unreadQuietCount?: number;
  lastQuietReadAt?: string | null;
  updatedAt?: string;
  lastTouchedAt?: string;
}

export type TopicAssetKind = "page" | "design" | "thread";

export interface TopicHubAttachment {
  blobHash: string;
  seq: number;
  ts: string;
  messagePreview: string;
}

export interface TopicHubResponse {
  topic: Topic;
  pages: PageSummary[];
  designs: DesignSummary[];
  threads: ThreadRecord[];
  messages: LedgerEntry[];
  attachments: TopicHubAttachment[];
  /** Deduplicated, sorted Wiki paths linked through this Topic's Pages, Designs, and Threads. */
  wikiPaths?: string[];
}

export interface PageSummary {
  id: string;
  relPath: string;
  title: string;
  kind: string;
  status: string;
  pinned: boolean;
  rev: string;
  createdAt: string;
  updatedAt: string;
  bodyPreview: string;
  openCommentCount: number;
  threadId?: string;
  rootThreadId?: string;
  absolutePath?: string;
  wikiPaths?: string[];
}

export interface PageComment {
  id: string;
  pageId: string;
  body: string;
  quote?: string;
  sectionHeading?: string;
  author: string;
  status: CommentState;
  state?: CommentState;
  createdAt: string;
}

export interface PageDetail extends PageSummary {
  body: string;
  comments: PageComment[];
}

export type HostFileResolvedTarget =
  | { kind: "page"; id: string; title?: string }
  | { kind: "wiki"; path: string }
  | { kind: "design"; id: string };

export interface HostFileRecord {
  path: string;
  name: string;
  language: string;
  content: string | null;
  lineCount: number;
  sizeBytes: number;
  mtimeMs: number;
  binary: boolean;
  readonly: boolean;
  resolvedTarget?: HostFileResolvedTarget;
}

export interface HostFileWriteResult {
  ok: boolean;
  path: string;
  sizeBytes: number;
  lineCount: number;
  mtimeMs: number;
}

export interface DesignScreen {
  id: string;
  round: number;
  title: string;
  caption?: string;
  viewport: { width: number; height: number; preset?: string };
  version: number;
  htmlRev?: string;
  position?: { x: number; y: number };
  updatedAt: string;
}

export interface DesignComment {
  id: string;
  designId: string;
  screenId: string;
  body: string;
  pin: number;
  state: CommentState;
  anchor?: { x: number; y: number };
  region?: { x1: number; y1: number; x2: number; y2: number };
  createdAt: string;
}

export interface DesignSummary {
  id: string;
  title: string;
  status: string;
  rev: string;
  updatedAt: string;
  rounds: { round: number; title?: string }[];
  screens: DesignScreen[];
  openCommentCount: number;
  draftCommentCount: number;
  threadId?: string;
  rootThreadId?: string;
  wikiPaths?: string[];
  thumbnailUrl?: string;
  thumbnailRev?: string;
  thumbnailScreenId?: string;
}

export interface DesignDetail extends DesignSummary {
  comments: DesignComment[];
}

export type AttentionKind = "decision" | "notice" | "approval" | "secret";
export type AttentionStatus =
  | "open"
  | "answered"
  | "acknowledged"
  | "approved"
  | "denied"
  | "fulfilled"
  | "cancelled"
  | "expired";
export interface AttentionOption {
  id: string;
  label: string;
  detail?: string;
  style?: "primary" | "default" | "danger";
}
export interface AttentionAction {
  label: string;
  kind: "resume_monologue" | "retry_thread" | "open_url" | "custom_draft";
  target?: string;
}
export interface AttentionSecretMeta {
  name: string;
  envFile?: string;
  injectThreads: boolean;
}
export interface AttentionResolution {
  optionId?: string;
  text?: string;
  decision?: "allow" | "allow_session" | "deny";
  reason?: string;
  actor: string;
  method: string;
}
export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  source: string;
  threadKey: string;
  threadId: string | null;
  segmentId: string | null;
  topicId: string | null;
  anchorEntryId: string | null;
  anchorEntrySeq: number | null;
  title: string;
  body: string;
  options: readonly AttentionOption[] | null;
  action: AttentionAction | null;
  secretMeta: AttentionSecretMeta | null;
  blocking: boolean;
  urgent: boolean;
  dedupeKey: string | null;
  cooldownUntil: string | null;
  occurrenceCount: number;
  status: AttentionStatus;
  resolution: AttentionResolution | null;
  legacyRef: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}
export interface AttentionQueueCounts {
  total: number;
  perTopic: Record<string, number>;
}
export interface AttentionSnapshot {
  items: AttentionItem[];
  total: number;
  perTopic: Record<string, number>;
}
export interface AttentionMutationResult {
  item: AttentionItem;
  counts?: AttentionQueueCounts;
  summary?: string;
}

/** Events pushed over `WS /api/ws`. */
export type ServerEvent =
  | {
      type: "turn_started";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      topicIds?: string[];
      provider: string;
      model?: string;
      startedAt: string;
    }
  | {
      type: "turn_finished";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      status: "completed" | "failed" | "interrupted";
      error?: string;
    }
  | { type: "ledger_entry"; entry: LedgerEntry }
  | {
      type: "output_reset";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
    }
  | {
      type: "text_delta";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      text: string;
    }
  | {
      type: "thinking_delta";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      text: string;
    }
  | {
      type: "tool_call";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      callId: string;
      tool: string;
      input: unknown;
    }
  | {
      type: "tool_result";
      ownerId: string;
      turnId?: string;
      replyToEntryId?: string;
      concurrentFork?: boolean;
      callId: string;
      tool: string;
      ok: boolean;
      summary: string;
      output?: string;
      threadId?: string;
      wikiPath?: string;
      gitCommit?: string;
      proposalId?: string;
    }
  | { type: "context_window"; ownerId: string; usedTokens: number; maxTokens?: number }
  | { type: "usage"; ownerId: string }
  | { type: "thread_updated"; thread: ThreadRecord }
  | { type: "thread_event"; threadId: string; event: ThreadEvent }
  | { type: "approval_created"; approval: ApprovalRecord }
  | { type: "approval_resolved"; approval: ApprovalRecord }
  | { type: "wiki_proposal_created"; proposal: WikiProposalRecord }
  | { type: "wiki_proposal_resolved"; proposal: WikiProposalRecord }
  | { type: "inbox_updated" }
  | { type: "attention_created"; item: AttentionItem; counts: AttentionQueueCounts }
  | { type: "attention_updated"; item: AttentionItem; counts: AttentionQueueCounts }
  | { type: "attention_resolved"; item: AttentionItem; counts: AttentionQueueCounts }
  | { type: "pages_updated" }
  | { type: "designs_updated" }
  | { type: "ledger_tagged"; tag: LedgerTag }
  | { type: "ledger_summary_updated"; summary: LedgerItemSummary }
  | { type: "status_board_updated" }
  | { type: "queue_updated"; ownerId: string; items: QueuedMessage[] }
  | { type: "extension_updated"; extensionId: string; viewId?: string }
  | { type: "monologue_proactive_updated"; pill: ProactiveMonologuePill | null }
  | { type: "monologue_notice_alert"; alert: MonologueNoticeAlertPayload }
  | { type: "desktop_bundle_updated"; hash: string; builtAt?: string | null }
  | { type: "recovery_hint"; ownerId: string; hint: string; message: string };

export type InteractionResponse =
  | { kind: "approval"; decision: "allow" | "allow_session" | "deny"; reason?: string }
  | { kind: "user_question"; answers: string[]; freeText?: string };

/** One selectable answer on a structured provider question. */
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

/**
 * The normalized shape of an approval record's `request`, routed by `request.kind`
 * (like the TUI inbox selector) rather than by `source`: provider questions arrive
 * with `source: "provider"` and `kind: "user_question"`; `ask_human` questions carry
 * plain string options.
 */
export type NormalizedRequest =
  | {
      kind: "approval";
      title: string;
      subject?: string;
      detail?: string;
      tool?: string;
      input?: unknown;
    }
  | {
      kind: "question";
      question: string;
      options: QuestionOption[];
      multiSelect: boolean;
      detail?: string;
      blocking: boolean;
      metadata?: Record<string, unknown>;
    };

/** True only for a genuine `ask_human` `user_question` approval (never coerced from provider/missing kind). */
export function isStrictAskHumanQuestion(
  approval: Pick<ApprovalRecord, "source" | "request"> | undefined,
): boolean {
  return approval?.source === "ask_human" && approval?.request?.kind === "user_question";
}

export function normalizeRequest(
  approval: Pick<ApprovalRecord, "source" | "request"> | undefined,
  fallbackTitle = "Approval requested",
): NormalizedRequest {
  const req = approval?.request ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const isQuestion =
    req.kind === "user_question" ||
    (req.kind === undefined && approval?.source === "ask_human") ||
    (req.kind === undefined && approval?.source !== "provider" && typeof req.question === "string");
  if (isQuestion) {
    const rawOptions = Array.isArray(req.options) ? req.options : [];
    const options: QuestionOption[] = [];
    rawOptions.forEach((opt, index) => {
      if (typeof opt === "string") {
        if (opt.trim()) options.push({ id: opt, label: opt });
      } else if (opt && typeof opt === "object") {
        const o = opt as Record<string, unknown>;
        const label = str(o.label) ?? str(o.title) ?? str(o.id) ?? `Option ${index + 1}`;
        const id = str(o.id) ?? label;
        const description = str(o.description);
        options.push({ id, label, ...(description ? { description } : {}) });
      }
    });
    const detail = str(req.detail);
    const metadata =
      req.metadata && typeof req.metadata === "object" && !Array.isArray(req.metadata)
        ? (req.metadata as Record<string, unknown>)
        : undefined;
    return {
      kind: "question",
      question: str(req.question) ?? str(req.title) ?? fallbackTitle,
      options,
      multiSelect: req.multiSelect === true,
      blocking: req.blocking !== false,
      ...(detail ? { detail } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }
  const detail = str(req.detail) ?? str(req.command);
  const subject = str(req.subject);
  const tool = str(req.tool);
  return {
    kind: "approval",
    title: str(req.title) ?? (tool ? `Approve ${tool}` : fallbackTitle),
    ...(subject ? { subject } : {}),
    ...(detail ? { detail } : {}),
    ...(tool ? { tool } : {}),
    ...(req.input !== undefined ? { input: req.input } : {}),
  };
}

/** Threads actively executing or waiting on approval/input/children (excludes `ready_to_land`). */
export const RUNNING_STATUSES: readonly ThreadStatus[] = [
  "active",
  "waiting_approval",
  "waiting_human",
  "waiting_children",
];

export const ACTIVE_STATUSES: readonly ThreadStatus[] = [...RUNNING_STATUSES, "ready_to_land"];
