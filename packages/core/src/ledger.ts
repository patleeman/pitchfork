import type { ProactiveMonologuePill } from "./client.js";
import type {
  ApprovalId,
  AttentionId,
  BlobHash,
  EntryId,
  ProposalId,
  SegmentId,
  ThreadId,
} from "./ids.js";
import type {
  AutomationTrigger,
  SegmentSealReason,
  ThreadRole,
  WorktreeMergeMode,
} from "./thread.js";

export type EntryRefRelation = "supersedes" | "replies_to" | "evidence" | "forked_from";

export interface EntryRef {
  readonly target: string;
  readonly relation: EntryRefRelation;
}

export interface VerificationCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly outputRef?: string;
  readonly detail?: string;
}

export interface HumanOverrideRecord {
  readonly revision: string;
  readonly action: string;
  readonly reason: string;
  readonly actor: string;
  readonly recordedAt: string;
  readonly expiresAt?: string;
}

export interface VerificationRecord {
  readonly checks: readonly VerificationCheck[];
  readonly reviewerThreadId?: ThreadId;
  readonly reviewedThreadId?: ThreadId;
  /** Target revision inspected by the reviewer and validated at landing. */
  readonly reviewedRevision?: string;
  /** Base Git tree SHA inspected by the reviewer (bound with reviewedTree). */
  readonly reviewedBaseTree?: string;
  /** Candidate Git tree SHA inspected by the reviewer (including untracked files). */
  readonly reviewedTree?: string;
  readonly wikiPaths: readonly string[];
  /** Out-of-band human override recorded explicitly as an override (never a passing check). */
  readonly humanOverride?: HumanOverrideRecord;
  /** @deprecated Historical ledger events only; rejected from agents and ignored as a bypass. */
  readonly waivedByHuman?: string;
  readonly notes?: string;
}

export interface ArtifactRef {
  readonly kind: "commit" | "file" | "blob" | "url";
  readonly value: string;
  readonly label?: string;
}

export interface CompactToolCall {
  readonly name: string;
  readonly label?: string;
  readonly summary?: string;
  readonly ok: boolean;
  readonly durationMs?: number;
  /** Spawned child thread ID when this tool call invoked `thread_fork`. */
  readonly threadId?: string;
  /** Committed or proposed wiki node path when this tool call invoked `wiki_propose`. */
  readonly wikiPath?: string;
  /** Git commit SHA when this tool call invoked `wiki_propose` and committed. */
  readonly gitCommit?: string;
  /** Proposal ID when this tool call created a pending wiki proposal. */
  readonly proposalId?: string;
}

export interface MonologueNoticeMeta {
  readonly noticeId: string;
  readonly tier: 2 | 3;
  readonly kind: "loop_halted" | "deadline" | "warning" | "failure";
  readonly severity: "warn" | "urgent";
  readonly title: string;
  readonly body: string;
  readonly topicId?: string;
  readonly loopKey?: string;
  readonly dedupeKey?: string;
  readonly nextAction?: string;
}

export type LedgerEntryPayload =
  | {
      readonly kind: "message";
      readonly role: "human" | "assistant";
      readonly text: string;
      readonly quotedText?: string;
      readonly attachmentBlobs?: readonly BlobHash[];
      readonly segmentId?: SegmentId;
      readonly provider?: string;
      readonly model?: string;
      readonly traceRef?: string;
      readonly toolCalls?: readonly CompactToolCall[];
      readonly visibility?: "normal" | "quiet";
      readonly quiet?: boolean;
      readonly topicId?: string;
      /** Tethered Discuss target when this human message was sent from an attention card. */
      readonly replyToAttentionId?: string;
      /** Deprecated historical field preserved solely for reading legacy ledger rows. */
      readonly proactivePill?: ProactiveMonologuePill;
      readonly monologueNotice?: MonologueNoticeMeta;
    }
  | {
      readonly kind: "thread_fork";
      readonly automationTrigger?: AutomationTrigger;
      readonly origin?: string;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly goal: string;
      readonly role: ThreadRole;
      readonly provider: string;
      readonly model?: string;
      readonly cwd?: string;
      readonly host: string;
      readonly wikiCommit: string;
      readonly wikiPaths: readonly string[];
      readonly triggerEntryIds?: readonly EntryId[];
    }
  | {
      readonly kind: "thread_land";
      readonly threadId: ThreadId;
      readonly summary: string;
      readonly verification?: VerificationRecord;
      readonly artifacts?: readonly ArtifactRef[];
      readonly mergeMode?: WorktreeMergeMode;
      readonly landedBy: string;
    }
  | {
      readonly kind: "thread_discard";
      readonly threadId: ThreadId;
      readonly reason: string;
      readonly discardedBy: string;
    }
  | {
      readonly kind: "thread_attach";
      readonly externalUri: string;
      readonly title: string;
      readonly summary: string;
      readonly provider: string;
    }
  | {
      readonly kind: "segment_sealed";
      readonly segmentId: SegmentId;
      readonly provider: string;
      readonly model?: string;
      readonly reason: SegmentSealReason;
      readonly nativeSessionId?: string;
    }
  | {
      readonly kind: "approval";
      readonly approvalId: ApprovalId;
      readonly threadId: ThreadId | "main";
      readonly source: "provider" | "ask_human";
      readonly status: "requested" | "resolved" | "expired" | "cancelled";
      readonly decision?: string;
      readonly summary: string;
    }
  | {
      readonly kind: "attention";
      readonly attentionId: AttentionId;
      readonly attentionKind: "decision" | "notice" | "approval" | "secret";
      readonly threadId: ThreadId | "main";
      readonly topicId?: string;
      readonly status: "opened" | "resolved" | "expired" | "cancelled";
      readonly urgent?: boolean;
      readonly summary: string;
      readonly resolution?: string;
    }
  | {
      readonly kind: "wiki_commit";
      readonly gitCommit: string;
      readonly paths: readonly string[];
      readonly proposalId?: ProposalId;
      readonly sourceEntries: readonly string[];
    };

export type LedgerEntryKind = LedgerEntryPayload["kind"];

export type LedgerEntry = {
  readonly seq: number;
  readonly id: EntryId;
  readonly actor: string;
  readonly createdAt: string;
  readonly refs: readonly EntryRef[];
} & LedgerEntryPayload;

export type MessageEntry = Extract<LedgerEntry, { readonly kind: "message" }>;

export type NewLedgerEntry = {
  readonly actor: string;
  readonly createdAt?: string;
  readonly refs?: readonly EntryRef[];
} & LedgerEntryPayload;
