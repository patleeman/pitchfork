import type { AttentionItem, AttentionQueueCounts } from "./attention.js";
import type {
  ExtensionActionResult,
  ExtensionCommandResult,
  ExtensionInboxItem,
  ExtensionManifest,
  ExtensionReloadResult,
  ExtensionViewPayload,
} from "./extension.js";
import type { ApprovalId, BlobHash, OwnerId, ProposalId, SegmentId, ThreadId } from "./ids.js";
import type {
  CanonicalInboxItem,
  ClientActivity,
  InboxReplyAction,
  InboxSummary,
  MainAttention,
  TasksSummary,
} from "./inbox.js";
import type { ArtifactRef, LedgerEntry, LedgerEntryKind, VerificationRecord } from "./ledger.js";
import type { LedgerItemSummary } from "./ledger-summary.js";
import type { PagesClient } from "./pages.js";
import type {
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  ProviderCapabilities,
  TokenUsage,
} from "./provider.js";
import type { PitchforkSettings } from "./settings.js";
import type { LedgerTag, StatusBoardSnapshot } from "./status-board.js";
import type { SearchHit } from "./store.js";
import type {
  ApprovalRecord,
  ApprovalStatus,
  ExternalRefRecord,
  SegmentRecord,
  ThreadEvent,
  ThreadFinalMessageSummary,
  ThreadRecord,
  ThreadRole,
  ThreadStatus,
  ThreadWorktreeStatus,
  WikiProposalRecord,
  WikiProposalStatus,
} from "./thread.js";

export type { PinnedModel, PitchforkSettings, ProviderUserSettings } from "./settings.js";
export type {
  StatusBoardItem,
  StatusBoardSnapshot,
  StatusBoardWorkerPhase,
} from "./status-board.js";

export interface ActiveTurnToolSnapshot {
  readonly callId: string;
  readonly tool: string;
  readonly input?: unknown;
  readonly status: "pending" | "success" | "error";
  readonly summary?: string;
  readonly output?: string;
  readonly threadId?: string;
  readonly wikiPath?: string;
  readonly gitCommit?: string;
  readonly proposalId?: string;
}

export interface ActiveTurnSnapshot {
  readonly ownerId: OwnerId;
  readonly turnId?: string;
  readonly replyToEntryId?: string;
  readonly concurrentFork?: boolean;
  readonly topicIds?: readonly string[];
  readonly provider: string;
  readonly model?: string;
  readonly startedAt: string;
  readonly streamingText: string;
  readonly thinkingText: string;
  readonly tools: readonly ActiveTurnToolSnapshot[];
}

export interface ContextUsageSnapshot {
  readonly ownerId: OwnerId;
  readonly segmentId?: SegmentId;
  readonly contextTokens: number;
  readonly maxTokens?: number;
}

export interface OwnerUsageSnapshot {
  readonly segmentId?: SegmentId;
  readonly contextTokens?: number;
  readonly maxTokens?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly updatedAt?: string;
}

export interface PitchforkStatusSnapshot {
  readonly latestSeq: number;
  readonly wikiCommit: string;
  readonly defaultProvider: string;
  readonly activeMainSegment: SegmentRecord | null;
  readonly activeThreads: readonly ThreadRecord[];
  readonly activeTurns?: readonly ActiveTurnSnapshot[];
  readonly contextUsage?: readonly ContextUsageSnapshot[];
  readonly usage?: Readonly<Record<string, OwnerUsageSnapshot>>;
  readonly pendingApprovalsCount: number;
  readonly pendingWikiProposalsCount: number;
  readonly providers: readonly {
    readonly id: string;
    readonly capabilities: ProviderCapabilities;
  }[];
}

export interface PitchforkProviderStatus {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  readonly health: HealthStatus;
  readonly enabled?: boolean;
  readonly defaultModel?: string;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  readonly loginHint?: string;
  readonly loginCommand?: string;
}

export interface PitchforkThreadDetail {
  readonly threadId: string;
  readonly external: boolean;
  readonly thread?: ThreadRecord;
  readonly segments?: readonly SegmentRecord[];
  readonly totalEvents?: number;
  readonly finalMessage?: ThreadFinalMessageSummary;
  readonly worktree?: ThreadWorktreeStatus;
  readonly events: readonly Record<string, unknown>[];
  readonly subtree: readonly ThreadRecord[];
}

export interface PitchforkWikiTreeEntry {
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly involvement: string;
}

export interface PitchforkWikiNodeDetail {
  readonly path: string;
  readonly raw: string;
  readonly title: string;
  readonly summary: string;
}

export type PitchforkForkOptions = {
  readonly wikiPaths?: readonly string[];
  readonly cwd?: string;
  readonly workspace?: "shared" | "worktree" | "private";
  readonly host?: string;
  readonly provider?: string;
  readonly model?: string;
} & (
  | {
      readonly interactive: true;
      readonly title?: string;
      readonly goal?: string;
      readonly role?: ThreadRole;
      readonly prompt?: string;
    }
  | {
      readonly interactive?: boolean;
      readonly title: string;
      readonly goal: string;
      readonly role: ThreadRole;
      readonly prompt: string;
    }
);

export interface PitchforkSendOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly attachmentBlobs?: readonly BlobHash[];
  readonly replyToEntryId?: string;
  readonly replyToAttentionId?: string;
  readonly quotedText?: string;
  /** Deterministic topic tag attached to the human message, bypassing LLM topic guessing. */
  readonly topicId?: string;
  readonly mode?: "immediate" | "queue";
  /** When true, returns immediately once queued on the daemon while streaming events arrive over subscribe(). */
  readonly async?: boolean;
}

export interface InboxReplyRequest {
  readonly text: string;
  readonly action?: InboxReplyAction;
}

export interface InboxReplyResult {
  readonly ok: boolean;
  readonly item: CanonicalInboxItem;
  readonly route: "approval" | "ask_human" | "thread" | "waitpoint" | "task" | "main" | "done";
  readonly entrySeq?: number;
  readonly threadId?: string;
  readonly resolvedWaitpointTokenId?: string;
}

export interface WorkbenchTabContext {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly artifactId?: string;
  readonly path?: string;
  readonly url?: string;
}

export interface WorkbenchContextState {
  readonly open: boolean;
  readonly side: "left" | "right";
  readonly activeTab?: WorkbenchTabContext;
  readonly tabs: readonly WorkbenchTabContext[];
  readonly selectionText?: string;
  readonly selectedElementIds?: readonly string[];
  readonly browserTitle?: string;
  readonly browserUrl?: string;
  readonly updatedAt: string;
}

export type QueuedTriageAction = "sequence" | "auto_fork" | "would_fork" | "steer" | "none";

export interface QueuedTriageDecision {
  readonly action: QueuedTriageAction;
  readonly reason?: string;
  readonly confidence?: number;
  readonly topicId?: string;
  readonly topicTitle?: string;
  readonly forkedThreadId?: string;
  readonly decidedAt: string;
}

export interface RecentAutoForkRecord {
  readonly entrySeq: number;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly text: string;
  readonly reason?: string;
  readonly confidence?: number;
  readonly topicId?: string;
  readonly topicTitle?: string;
  readonly decidedAt: string;
}

export interface QueuedMessageItem {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly reasoningLevel?: string;
  readonly attachments?: readonly BlobHash[];
  readonly replyToEntryId?: string;
  readonly replyToAttentionId?: string;
  readonly quotedText?: string;
  readonly held?: boolean;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface SendMainResult {
  readonly accepted?: boolean;
  readonly action?: "dispatched" | "queued" | "auto_forked" | "concurrent_forked" | "reset";
  readonly entry?: LedgerEntry;
  readonly userEntry?: LedgerEntry;
  readonly reset?: boolean;
  readonly segment?: SegmentRecord;
  readonly autoForked?: boolean;
  readonly concurrentForked?: boolean;
  readonly turnId?: string;
  readonly thread?: ThreadRecord;
  readonly tag?: LedgerTag;
  readonly queued?: boolean;
  readonly item?: QueuedMessageItem;
}

export interface SendThreadResult {
  readonly accepted?: boolean;
  readonly action?: "dispatched" | "queued" | "reset";
  readonly event?: ThreadEvent;
  readonly reset?: boolean;
  readonly segment?: SegmentRecord;
  readonly queued?: boolean;
  readonly item?: QueuedMessageItem;
}

export type PitchforkClientEvent =
  | {
      readonly type: "turn_started";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly topicIds?: readonly string[];
      readonly provider: string;
      readonly model?: string;
      readonly startedAt: string;
    }
  | {
      readonly type: "turn_finished";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly status: "completed" | "failed" | "interrupted";
      readonly inboxPresentation?: true;
      readonly error?: string;
    }
  | { readonly type: "reconnected" }
  | { readonly type: "ledger_entry"; readonly entry: LedgerEntry }
  | {
      readonly type: "output_reset";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
    }
  | {
      readonly type: "text_delta";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly text: string;
    }
  | {
      readonly type: "thinking_delta";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly text: string;
    }
  | {
      readonly type: "tool_call";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly callId: string;
      readonly tool: string;
      readonly input: unknown;
    }
  | {
      readonly type: "tool_result";
      readonly ownerId: OwnerId;
      readonly turnId?: string;
      readonly replyToEntryId?: string;
      readonly concurrentFork?: boolean;
      readonly callId: string;
      readonly tool: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly output?: string;
      readonly threadId?: string;
      readonly wikiPath?: string;
      readonly gitCommit?: string;
      readonly proposalId?: string;
    }
  | {
      readonly type: "usage";
      readonly ownerId: OwnerId;
      readonly cumulativeSegment?: string;
      readonly total: TokenUsage;
      readonly last?: TokenUsage;
    }
  | {
      readonly type: "context_window";
      readonly ownerId: OwnerId;
      readonly usedTokens: number;
      readonly maxTokens?: number;
    }
  | { readonly type: "thread_updated"; readonly thread: ThreadRecord }
  | { readonly type: "thread_event"; readonly threadId: ThreadId; readonly event: ThreadEvent }
  | { readonly type: "approval_created"; readonly approval: ApprovalRecord }
  | { readonly type: "approval_resolved"; readonly approval: ApprovalRecord }
  | {
      readonly type: "attention_created";
      readonly item: AttentionItem;
      readonly counts: AttentionQueueCounts;
    }
  | {
      readonly type: "attention_updated";
      readonly item: AttentionItem;
      readonly counts: AttentionQueueCounts;
    }
  | {
      readonly type: "attention_resolved";
      readonly item: AttentionItem;
      readonly counts: AttentionQueueCounts;
    }
  | { readonly type: "wiki_proposal_created"; readonly proposal: WikiProposalRecord }
  | { readonly type: "wiki_proposal_resolved"; readonly proposal: WikiProposalRecord }
  | { readonly type: "inbox_updated" }
  | { readonly type: "pages_updated" }
  | { readonly type: "designs_updated"; readonly designId?: string }
  | { readonly type: "ledger_tagged"; readonly tag: LedgerTag }
  | { readonly type: "ledger_summary_updated"; readonly summary: LedgerItemSummary }
  | { readonly type: "status_board_updated" }
  | {
      readonly type: "queue_updated";
      readonly ownerId: OwnerId;
      readonly items: readonly QueuedMessageItem[];
    }
  | {
      readonly type: "queue_auto_forked";
      readonly ownerId: OwnerId;
      readonly record: RecentAutoForkRecord;
    }
  | { readonly type: "extension_updated"; readonly extensionId: string; readonly viewId?: string }
  | { readonly type: "monologue_proactive_updated"; readonly pill: ProactiveMonologuePill | null }
  | {
      readonly type: "monologue_notice_alert";
      readonly alert: MonologueNoticeAlertPayload;
    }
  | {
      readonly type: "recovery_hint";
      readonly ownerId: OwnerId;
      readonly hint: string;
      readonly message: string;
    };

export type ProactivePillKind = "question" | "discovery";

export type ProactivePillDismissReason = "not_now" | "not_relevant" | "acted";

export type MonologueJobPriority = "P0" | "P1" | "P2" | "P3";

export type MonologueJobRole = "supervisor" | "worker";

export type MonologueJobOutcome = "ok" | "failed" | "blocked" | "review_failed" | "held";

export type MonologueJobWindowFilter = "day_only" | "night_only";

export interface MonologueRosterJob {
  readonly key: string;
  readonly priority: MonologueJobPriority;
  readonly cadence: string;
  /** `null` when cadence is `every_wake`. */
  readonly intervalMinutes: number | null;
  readonly role: MonologueJobRole;
  readonly paused: boolean;
  readonly windowFilter?: MonologueJobWindowFilter;
  readonly prompt: string;
  readonly rawLine: string;
}

export interface MonologueJobState {
  readonly jobKey: string;
  readonly loopKey?: string | null;
  readonly loopRounds?: number;
  readonly haltedAt?: string | null;
  readonly haltReason?: string | null;
  readonly haltNotifiedAt?: string | null;
  readonly lastDispatchedAt: string | null;
  readonly lastCompletedAt: string | null;
  readonly lastSucceededAt?: string | null;
  readonly lastOutcome: string | null;
  readonly consecutiveFailures: number;
  readonly activeThreadId: ThreadId | null;
  readonly backoffUntil: string | null;
  readonly lastSummary: string | null;
  readonly updatedAt: string;
}

export interface MonologueNoticeAlertPayload {
  readonly noticeId: string;
  readonly tier: 3;
  readonly kind: "loop_halted" | "deadline" | "warning" | "failure";
  readonly severity: "urgent";
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly topicId?: string;
  readonly loopKey?: string;
}

export interface MonologueHaltedLoop {
  readonly loopKey: string;
  readonly jobKey: string;
  readonly loopRounds: number;
  readonly haltedAt: string;
  readonly haltReason: string;
  readonly haltNotifiedAt: string | null;
  readonly lastSummary: string | null;
}

export interface MonologueAwaitingSettleItem {
  readonly jobKey: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly status: string;
  readonly lastDispatchedAt: string | null;
}

export interface MonologueDueDelegatedProject {
  readonly topicId: string;
  readonly title: string;
  readonly standingBar: string | null;
  readonly checkIntervalMinutes: number;
  readonly lastReconciledAt: string | null;
  readonly overdueMinutes: number;
}

export interface MonologueStatusResponse {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly activeThreadId: ThreadId | null;
  readonly activeWindow: "day" | "night";
  readonly currentIntervalMinutes: number;
  readonly nextWakeAt: string;
  readonly dayIntervalMinutes: number;
  readonly nightIntervalMinutes: number;
  readonly dayStartHour: number;
  readonly dayEndHour: number;
  readonly timezone: string;
  readonly effectiveTimezone: string;
  readonly maxAmbientPerDay: number;
  readonly ambientCooldownMinutes: number;
  readonly ambientSurfacedToday: number;
  readonly maxConcurrentDispatches: number;
  readonly activeDispatches: number;
  readonly freeSlots: number;
  readonly presentAndIdle: boolean;
  readonly ambientEligible: boolean;
  readonly queuedPillCount: number;
  readonly jobs: readonly MonologueJobState[];
  readonly rosterJobs?: readonly MonologueRosterJob[];
  readonly haltedLoops?: readonly MonologueHaltedLoop[];
  readonly dismissedNoticeIds?: readonly string[];
  readonly resumedNoticeIds?: readonly string[];
  readonly dueJobs: readonly MonologueRosterJob[];
  readonly dueDelegatedProjects: readonly MonologueDueDelegatedProject[];
  readonly awaitingSettle: readonly MonologueAwaitingSettleItem[];
  readonly lastRun: Readonly<Record<string, unknown>> | null;
  readonly recentRuns: readonly Readonly<Record<string, unknown>>[];
  readonly recentNotRelevant: readonly {
    readonly label: string;
    readonly dedupeKey: string;
    readonly dismissedAt: string;
  }[];
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface ProactiveMonologuePill {
  readonly id: string;
  readonly kind: ProactivePillKind;
  readonly label: string;
  readonly prompt: string;
  readonly topicId?: string;
  readonly source?: string;
  readonly status: "queued" | "surfaced" | "dismissed" | "acted" | "expired";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly surfacedAt?: string;
}

export interface ClientPresenceReport {
  readonly appFocused: boolean;
  readonly clientIdleMs: number;
  readonly at?: string;
}

export interface ClientPresenceResponse {
  readonly ok: boolean;
  readonly attention: MainAttention;
  readonly presentAndIdle: boolean;
  readonly pill: ProactiveMonologuePill | null;
}

export interface ProactiveAttentionResponse {
  readonly pill: ProactiveMonologuePill | null;
  readonly pills: readonly ProactiveMonologuePill[];
  readonly ambientEligible: boolean;
  readonly presentAndIdle: boolean;
  readonly activeWindow: "day" | "night";
  readonly status: Readonly<Record<string, unknown>>;
}

export interface ProactiveAttentionActionRequest {
  readonly id: string;
  readonly action?: "dismiss" | "act" | ProactivePillDismissReason;
  readonly reason?: ProactivePillDismissReason;
}

export interface ProactiveAttentionActionResponse {
  readonly ok: boolean;
  readonly pill: ProactiveMonologuePill;
}

export interface InboxSnapshot {
  readonly approvals: readonly ApprovalRecord[];
  readonly proposals: readonly WikiProposalRecord[];
  readonly items: readonly ExtensionInboxItem[];
  readonly canonicalItems: readonly CanonicalInboxItem[];
  readonly summary: InboxSummary;
  readonly attention: MainAttention;
  readonly tasksSummary: TasksSummary;
}

export interface PitchforkSnapshotRequest {
  readonly ledgerLimit?: number;
  readonly threadsLimit?: number;
  readonly knownWikiCommit?: string;
  readonly includeSettings?: boolean;
  readonly includeApprovals?: boolean;
  readonly includeProposals?: boolean;
}

export interface PitchforkSnapshotResponse {
  readonly status: PitchforkStatusSnapshot;
  readonly settings?: PitchforkSettings;
  readonly ledger: { readonly entries: readonly LedgerEntry[]; readonly latestSeq: number };
  readonly threads: readonly ThreadRecord[];
  readonly approvals?: readonly ApprovalRecord[];
  readonly proposals?: readonly WikiProposalRecord[];
  readonly ledgerTags?: Readonly<Record<number, LedgerTag>>;
  readonly statusBoard?: StatusBoardSnapshot;
  readonly queuedMessages?: Readonly<Record<string, readonly QueuedMessageItem[]>>;
  readonly usage?: Readonly<Record<string, OwnerUsageSnapshot>>;
  readonly wiki?: {
    readonly wikiCommit: string;
    readonly entries: readonly PitchforkWikiTreeEntry[];
  };
}

/**
 * Shared client contract implemented identically by:
 * - in-process embedded runtime (`createDirectPitchforkClient`),
 * - remote `fkd` HTTP + WebSocket client (`createHttpPitchforkClient`), and
 * - stdio NDJSON RPC client (`createStdioRpcClient`).
 */
export interface HostExecInput {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface HostExecResult {
  readonly host: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly error?: string;
}

export interface HostLiveEntry {
  readonly providerId: string;
  readonly hostName: string;
  readonly providerName: string;
  readonly transport: "ws";
  readonly remoteAddress: string;
  readonly connectedAt: string;
  readonly shell: boolean;
  readonly platform?: string;
  readonly arch?: string;
}

export interface HostSshEntry {
  readonly providerId: string;
  readonly hostName: string;
  readonly providerName: string;
  readonly transport: "ssh";
  readonly target: string;
}

export interface HostsListResult {
  readonly live: readonly HostLiveEntry[];
  readonly ssh: readonly HostSshEntry[];
}

export interface PitchforkClient extends PagesClient {
  status(): Promise<PitchforkStatusSnapshot>;
  /** Optional single-RTT batched snapshot used by the TUI to avoid multi-request refresh waterfalls. */
  snapshot?(options?: PitchforkSnapshotRequest): Promise<PitchforkSnapshotResponse>;
  getSettings(): Promise<PitchforkSettings>;
  updateSettings(patch: Partial<PitchforkSettings>): Promise<PitchforkSettings>;
  providers(): Promise<readonly PitchforkProviderStatus[]>;
  listModels(
    provider: string,
    options?: { readonly refresh?: boolean; readonly cwd?: string },
  ): Promise<readonly ModelInfo[]>;
  readLedger(options?: {
    readonly limit?: number;
    readonly beforeSeq?: number;
    readonly afterSeq?: number;
    readonly kinds?: readonly LedgerEntryKind[];
  }): Promise<{ readonly entries: readonly LedgerEntry[]; readonly latestSeq: number }>;
  search(
    query: string,
    options?: { readonly scope?: "all" | "ledger" | "threads"; readonly limit?: number },
  ): Promise<readonly SearchHit[]>;
  sendMain(text: string, options?: PitchforkSendOptions): Promise<SendMainResult>;
  switchMain(provider: string, model?: string): Promise<SegmentRecord>;
  resetMain(): Promise<SegmentRecord>;
  interrupt(
    ownerId?: OwnerId,
    options?: { readonly turnIds?: readonly string[] },
  ): Promise<{ readonly interrupted: boolean }>;
  listThreads(options?: {
    readonly statuses?: readonly ThreadStatus[];
    readonly parentId?: OwnerId;
    readonly limit?: number;
  }): Promise<readonly ThreadRecord[]>;
  readThread(
    threadId: string,
    options?: {
      readonly detail?: "summary" | "tools" | "full";
      readonly fromEvent?: number;
      readonly limit?: number;
      readonly eventId?: number;
    },
  ): Promise<PitchforkThreadDetail>;
  sendThread(
    threadId: ThreadId,
    text: string,
    options?: PitchforkSendOptions,
  ): Promise<SendThreadResult>;
  switchThread(threadId: ThreadId, provider: string, model?: string): Promise<SegmentRecord>;
  resetThread(threadId: ThreadId): Promise<SegmentRecord>;
  forkThread?(input: PitchforkForkOptions): Promise<ThreadRecord>;
  closeInteractiveThread?(threadId: ThreadId, summary?: string): Promise<ThreadRecord>;
  getThreadReview?(threadId: ThreadId): Promise<ThreadReview>;
  getThreadFileDiff?(threadId: ThreadId, filePath: string): Promise<ThreadFileDiff>;
  steerThread?(
    threadId: ThreadId,
    message: string,
    options?: { readonly interrupt?: boolean },
  ): Promise<{ readonly steered: boolean }>;
  landThread?(
    threadId: ThreadId,
    summary: string,
    options?: {
      readonly expectedRevision?: string;
      readonly verification?: VerificationRecord;
      readonly artifacts?: readonly ArtifactRef[];
    },
  ): Promise<ThreadRecord>;
  waitThreads?(
    threadIds: readonly ThreadId[],
    timeoutMs?: number,
  ): Promise<readonly ThreadRecord[]>;
  discardThread(
    threadId: ThreadId,
    reason: string,
    options?: { readonly expectedRevision?: string },
  ): Promise<ThreadRecord>;
  getInbox?(): Promise<InboxSnapshot>;
  reportClientActivity?(activity: ClientActivity): Promise<void>;
  snoozeInboxItem?(id: string, deferredUntil: string): Promise<CanonicalInboxItem>;
  dismissInboxItem?(id: string): Promise<CanonicalInboxItem>;
  resolveInboxItem?(id: string): Promise<CanonicalInboxItem>;
  mcpListTools?(): Promise<
    readonly {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: Record<string, unknown>;
    }[]
  >;
  mcpCallTool?(name: string, args?: Record<string, unknown>): Promise<unknown>;
  listApprovals(status?: ApprovalStatus): Promise<readonly ApprovalRecord[]>;
  resolveApproval(approvalId: ApprovalId, response: InteractionResponse): Promise<ApprovalRecord>;
  wikiTree(): Promise<{
    readonly wikiCommit: string;
    readonly entries: readonly PitchforkWikiTreeEntry[];
  }>;
  wikiRead(wikiPath: string): Promise<PitchforkWikiNodeDetail>;
  wikiWrite?(
    wikiPath: string,
    content: string,
    reason?: string,
  ): Promise<{ readonly gitCommit: string; readonly node: PitchforkWikiNodeDetail }>;
  uploadBlob?(input: {
    readonly contentBase64: string;
    readonly mimeType?: string;
    readonly filename?: string;
  }): Promise<{ readonly hash: BlobHash; readonly sizeBytes: number; readonly path: string }>;
  wikiProposals(status?: WikiProposalStatus): Promise<readonly WikiProposalRecord[]>;
  approveWikiProposal(
    proposalId: ProposalId,
  ): Promise<{ readonly proposal: WikiProposalRecord; readonly gitCommit: string }>;
  rejectWikiProposal(proposalId: ProposalId, reason: string): Promise<WikiProposalRecord>;
  attachSession(input: {
    readonly uri: string;
    readonly provider: string;
    readonly title: string;
    readonly summary: string;
  }): Promise<{ readonly entry: LedgerEntry; readonly externalRef: ExternalRefRecord }>;
  listExtensions?(): Promise<readonly ExtensionManifest[]>;
  getExtensionView?(extensionId: string, viewId: string): Promise<ExtensionViewPayload>;
  invokeExtensionAction?(
    extensionId: string,
    actionId: string,
    payload?: Record<string, unknown>,
  ): Promise<ExtensionActionResult>;
  runExtensionCommand?(
    extensionId: string,
    command: string,
    args?: readonly string[],
  ): Promise<ExtensionCommandResult>;
  reloadExtensions?(): Promise<ExtensionReloadResult>;
  replyInboxItem?(id: string, input: InboxReplyRequest): Promise<InboxReplyResult>;
  listHosts?(): Promise<HostsListResult>;
  execHost?(host: string, input: HostExecInput): Promise<HostExecResult>;
  subscribe(listener: (event: PitchforkClientEvent) => void): () => void;
  close(): Promise<void>;
}

/**
 * Stdio NDJSON RPC wire protocol (`fk --mode rpc`).
 */
export interface PitchforkRpcRequest {
  readonly id?: string | number;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PitchforkRpcResponseFrame {
  readonly type: "response";
  readonly id?: string | number;
  readonly command: string;
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: string;
}

export interface PitchforkRpcEventFrame {
  readonly type: "event";
  readonly event: PitchforkClientEvent;
}

export type PitchforkRpcOutputFrame = PitchforkRpcResponseFrame | PitchforkRpcEventFrame;

export interface ThreadReviewFile {
  /** Intermediate changes use an opaque getThreadFileDiff key instead of the working path. */
  readonly previewKey?: string;
  readonly version?: "staged" | "committed";
  readonly path: string;
  readonly status: "A" | "M" | "D" | "R" | "?" | "B";
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export interface ThreadReview {
  readonly thread: ThreadRecord;
  readonly verification?: VerificationRecord;
  readonly summary?: string;
  readonly worktreeNote: string;
  readonly revision: string;
  /** Base Git tree SHA for managed worktree reviews. */
  readonly baseTree?: string;
  /** Candidate Git tree SHA (including untracked files) for managed worktree reviews. */
  readonly candidateTree?: string;
  readonly files: readonly ThreadReviewFile[];
}

export interface ThreadFileDiff {
  readonly path: string;
  readonly revision: string;
  readonly diff: string;
  readonly truncated: boolean;
  readonly binary: boolean;
}
