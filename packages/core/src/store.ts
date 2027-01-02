import type {
  AttentionAction,
  AttentionItem,
  AttentionListFilter,
  AttentionOption,
  AttentionQueueCounts,
  AttentionResolution,
  AttentionStatus,
  CreateAttentionInput,
} from "./attention.js";
import type { MonologueJobState } from "./client.js";
import type {
  ApprovalId,
  BlobHash,
  EntryId,
  OwnerId,
  ProposalId,
  SegmentId,
  ThreadId,
} from "./ids.js";
import type {
  CanonicalInboxItem,
  InboxClaimOptions,
  InboxListFilter,
  MainAttention,
  NewInboxItem,
  NewWaitpointInput,
  WaitpointRecord,
  WaitpointStatus,
} from "./inbox.js";
import type { LedgerEntry, LedgerEntryKind, NewLedgerEntry } from "./ledger.js";
import type {
  ApprovalRecord,
  ApprovalStatus,
  ExternalRefRecord,
  NewApprovalInput,
  NewExternalRefInput,
  NewSegmentInput,
  NewThreadEvent,
  NewThreadInput,
  NewWikiProposalInput,
  SegmentPatch,
  SegmentRecord,
  ThreadEvent,
  ThreadPatch,
  ThreadRecord,
  ThreadStatus,
  WikiProposalRecord,
  WikiProposalStatus,
} from "./thread.js";

export interface LedgerReadOptions {
  readonly limit: number;
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
  readonly kinds?: readonly LedgerEntryKind[];
}

export interface ThreadListFilter {
  readonly parentId?: OwnerId;
  readonly rootAncestorId?: ThreadId;
  readonly statuses?: readonly ThreadStatus[];
  readonly limit?: number;
}

export interface ApprovalListOptions {
  readonly threadId?: OwnerId;
  readonly limit?: number;
}

export interface InboxProjectionResult {
  readonly live: Set<string>;
  readonly changed: boolean;
  readonly items: CanonicalInboxItem[];
}

export interface PruneSettledRecordsResult {
  readonly prunedInboxItems: number;
  readonly prunedApprovals: number;
}

export type LedgerListener = (entry: LedgerEntry) => void;

export interface LedgerStore {
  upsertInboxItem(input: NewInboxItem): CanonicalInboxItem;
  getInboxItem(id: string): CanonicalInboxItem | null;
  listInboxItems(filter?: InboxListFilter): CanonicalInboxItem[];
  listThreadInbox(): CanonicalInboxItem[];
  projectInbox(
    inputs: readonly NewInboxItem[],
    complete?: ReadonlySet<string>,
  ): InboxProjectionResult;
  setInboxStatus(
    id: string,
    status: "resolved" | "dismissed" | "snoozed",
    deferredUntil?: string,
    now?: string,
  ): CanonicalInboxItem;
  recordInboxReply(
    id: string,
    details: { readonly repliedAt?: string; readonly repliedEntrySeq?: number },
  ): CanonicalInboxItem;
  settleInboxReplyAtomic(input: {
    readonly id: string;
    readonly repliedAt?: string;
    readonly repliedEntrySeq?: number;
    readonly waitpointTokenId?: string;
    readonly waitpointPayload?: Record<string, unknown>;
  }): { readonly item: CanonicalInboxItem; readonly waitpoint?: WaitpointRecord };
  createWaitpoint(input: NewWaitpointInput): WaitpointRecord;
  getWaitpoint(tokenId: string): WaitpointRecord | null;
  getWaitpointByIdempotencyKey(idempotencyKey: string): WaitpointRecord | null;
  listWaitpoints(filter?: {
    readonly ownerId?: OwnerId;
    readonly runId?: string;
    readonly statuses?: readonly WaitpointStatus[];
    readonly limit?: number;
  }): WaitpointRecord[];
  resolveWaitpoint(
    tokenId: string,
    status: Exclude<WaitpointStatus, "waiting">,
    payload?: Record<string, unknown>,
    resolvedAt?: string,
  ): WaitpointRecord | null;
  expireWaitpoints(now?: string): WaitpointRecord[];
  getMainAttention(ownerId?: OwnerId): MainAttention;
  saveMainAttention(attention: MainAttention): MainAttention;
  claimInboxBundle(options?: InboxClaimOptions): CanonicalInboxItem[];
  pivotInbox(deferredUntil: string, now?: string, ownerId?: OwnerId): MainAttention;
  pruneSettledRecords(maxAgeDays?: number): PruneSettledRecordsResult;

  appendEntry(input: NewLedgerEntry): LedgerEntry;
  getEntryById(id: EntryId): LedgerEntry | null;
  getEntryBySeq(seq: number): LedgerEntry | null;
  getLatestSeq(): number;
  readTail(limit: number, kinds?: readonly LedgerEntryKind[]): LedgerEntry[];
  readRange(options: LedgerReadOptions): LedgerEntry[];
  subscribe(listener: LedgerListener): () => void;

  createThread(input: NewThreadInput): ThreadRecord;
  getThread(id: ThreadId): ThreadRecord | null;
  updateThread(id: ThreadId, patch: ThreadPatch): ThreadRecord;
  listThreads(filter?: ThreadListFilter): ThreadRecord[];
  listSubtree(rootAncestorId: ThreadId): ThreadRecord[];
  countActiveThreads(): number;
  countDescendants(rootAncestorId: ThreadId): number;

  createSegment(input: NewSegmentInput): SegmentRecord;
  getSegment(id: SegmentId): SegmentRecord | null;
  getActiveSegment(ownerId: OwnerId): SegmentRecord | null;
  listSegments(ownerId: OwnerId): SegmentRecord[];
  updateSegment(id: SegmentId, patch: SegmentPatch): SegmentRecord;

  createApproval(input: NewApprovalInput): ApprovalRecord;
  getApproval(id: ApprovalId): ApprovalRecord | null;
  listApprovals(status?: ApprovalStatus, options?: ApprovalListOptions): ApprovalRecord[];
  resolveApproval(
    id: ApprovalId,
    status: Exclude<ApprovalStatus, "pending">,
    decision?: Record<string, unknown>,
    resolvedAt?: string,
  ): ApprovalRecord;

  createAttentionItem(input: CreateAttentionInput): {
    readonly item: AttentionItem;
    readonly created: boolean;
    readonly deduped: boolean;
  };
  getAttentionItem(id: string): AttentionItem | null;
  getAttentionByLegacyRef(legacyRef: string): AttentionItem | null;
  getOpenAttentionByDedupeKey(dedupeKey: string): AttentionItem | null;
  getAttentionByDedupeKeyOrCooldown(dedupeKey: string, nowIso?: string): AttentionItem | null;
  listAttentionItems(filter?: AttentionListFilter): AttentionItem[];
  countOpenAttentionByTopic(): AttentionQueueCounts;
  updateAttentionItem(
    id: string,
    patch: {
      readonly title?: string;
      readonly body?: string;
      readonly urgent?: boolean;
      readonly topicId?: string | null;
      readonly anchorEntryId?: EntryId | null;
      readonly anchorEntrySeq?: number | null;
      readonly options?: readonly AttentionOption[] | null;
      readonly action?: AttentionAction | null;
      readonly cooldownUntil?: string | null;
      readonly occurrenceCount?: number;
    },
  ): AttentionItem | null;
  resolveAttentionItem(
    id: string,
    status: Exclude<AttentionStatus, "open">,
    resolution?: AttentionResolution,
    resolvedAt?: string,
  ): AttentionItem | null;
  cancelOpenBlockingAttentionForThread(threadId: ThreadId, reason?: string): AttentionItem[];
  expireOpenNoticesForThread(threadId: ThreadId, reason?: string): AttentionItem[];
  supersedeOpenChatDecisions(options?: {
    readonly excludeId?: string;
    readonly beforeSeq?: number;
    readonly reason?: string;
  }): AttentionItem[];
  sweepStaleAttentionItems(nowIso?: string): number;
  countAttentionNudgesToday(topicId: string, dayIso: string): number;

  createWikiProposal(
    input: NewWikiProposalInput,
    onSuperseded?: (proposal: WikiProposalRecord) => void,
  ): WikiProposalRecord;
  getWikiProposal(id: ProposalId): WikiProposalRecord | null;
  listWikiProposals(status?: WikiProposalStatus): WikiProposalRecord[];
  resolveWikiProposal(
    id: ProposalId,
    status: Exclude<WikiProposalStatus, "pending">,
    details?: {
      readonly gitCommit?: string;
      readonly rejectionReason?: string;
      readonly resolvedAt?: string;
    },
  ): WikiProposalRecord;

  attachExternalRef(input: NewExternalRefInput): ExternalRefRecord;
  getExternalRef(uri: string): ExternalRefRecord | null;
  listExternalRefs(limit?: number): ExternalRefRecord[];

  getMonologueJob(jobKey: string): MonologueJobState | null;
  listMonologueJobs(): MonologueJobState[];
  upsertMonologueJob(job: MonologueJobState): MonologueJobState;
  settleMonologueJob(input: SettleMonologueJobCasInput): MonologueJobState | null;
  deleteMonologueJob(jobKey: string): void;

  backup(destPath: string): void;
  close(): void;
}

export interface SettleMonologueJobCasInput {
  readonly jobKey: string;
  readonly expectedThreadId: ThreadId;
  readonly loopKey?: string | null;
  readonly loopRounds?: number;
  readonly haltedAt?: string | null;
  readonly haltReason?: string | null;
  readonly haltNotifiedAt?: string | null;
  readonly lastCompletedAt: string;
  readonly lastSucceededAt?: string | null;
  readonly lastOutcome: string;
  readonly consecutiveFailures: number;
  readonly backoffUntil: string | null;
  readonly lastSummary: string | null;
  readonly updatedAt: string;
}

export interface ThreadEventReadOptions {
  readonly fromSeq?: number;
  readonly limit?: number;
}

export interface ThreadLogStore {
  allocateLogPath(ownerId: OwnerId, segmentId?: SegmentId, createdAt?: Date): string;
  appendEvent(logPath: string, event: NewThreadEvent): ThreadEvent;
  readEvents(logPath: string, options?: ThreadEventReadOptions): ThreadEvent[];
  getEvent(logPath: string, seq: number): ThreadEvent | null;
  countEvents(logPath: string): number;
  seal(logPath: string): { readonly eventCount: number; readonly indexPath: string };
  isSealed(logPath: string): boolean;
}

export interface BlobPutResult {
  readonly blobHash: BlobHash;
  readonly bytes: number;
  readonly created: boolean;
}

export interface BlobStat {
  readonly blobHash: BlobHash;
  readonly bytes: number;
}

export interface BlobStore {
  put(data: Uint8Array | string): BlobPutResult;
  get(hash: BlobHash): Buffer | null;
  has(hash: BlobHash): boolean;
  stat(hash: BlobHash): BlobStat | null;
}

export type SearchDocKind = "ledger" | "thread_meta" | "thread_event";

export interface SearchOptions {
  readonly query: string;
  readonly scope?: "all" | "ledger" | "threads";
  readonly threadId?: ThreadId;
  readonly after?: string;
  readonly before?: string;
  readonly limit?: number;
}

export interface SearchHit {
  readonly docId: string;
  readonly docKind: SearchDocKind;
  readonly threadId?: ThreadId;
  readonly entrySeq?: number;
  readonly eventSeq?: number;
  readonly createdAt: string;
  readonly title: string;
  readonly snippet: string;
  readonly rank: number;
}

export interface SearchIndex {
  indexLedgerEntry(entry: LedgerEntry): void;
  indexThreadMeta(thread: ThreadRecord): void;
  indexThreadEvent(threadId: ThreadId, event: ThreadEvent): void;
  search(options: SearchOptions): SearchHit[];
  rebuild(ledger: LedgerStore, threadLogs: ThreadLogStore): { readonly indexedDocs: number };
  close(): void;
}
