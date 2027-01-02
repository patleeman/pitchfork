import type {
  ApprovalId,
  BlobHash,
  EntryId,
  OwnerId,
  ProposalId,
  SegmentId,
  ThreadId,
} from "./ids.js";
import type { WakeTier } from "./inbox.js";
import type { ArtifactRef, VerificationRecord } from "./ledger.js";

export type AutomationTrigger = "schedule" | "manual";

export const MONOLOGUE_ORIGINS = ["monologue", "monologue_job"] as const;
export type MonologueOrigin = (typeof MONOLOGUE_ORIGINS)[number];

export function isMonologueOrigin(origin: string | undefined | null): origin is MonologueOrigin {
  return origin === "monologue" || origin === "monologue_job";
}

export function isMonologueWikiPath(wikiPath: string): boolean {
  const trimmed = wikiPath.trim().replace(/\\/g, "/");
  if (!trimmed) return false;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return normalized === "/monologue" || normalized.startsWith("/monologue/");
}

export function isMonologueTitleFallback(title: string | undefined | null): boolean {
  if (!title) return false;
  return /^internal\s+monologue$/i.test(title.trim());
}

export function isMonologueThread(
  thread: { readonly origin?: string | null; readonly title?: string | null } | undefined,
): boolean {
  if (!thread) return false;
  const origin = thread.origin?.trim();
  if (origin) return isMonologueOrigin(origin);
  // Historical fallback only when structured origin is completely absent.
  return isMonologueTitleFallback(thread.title);
}

export function isMonologueWikiCommit(
  entry: {
    readonly paths?: readonly string[];
    readonly sourceEntries?: readonly string[];
    readonly actor?: string;
  },
  monologueThreadIds?: ReadonlySet<string>,
  opts?: { readonly mode?: "strict" | "any" },
): boolean {
  const paths = entry.paths ?? [];
  if (paths.length > 0 && paths.every((p) => isMonologueWikiPath(p))) return true;
  if (opts?.mode === "strict") return false;
  if (paths.some((p) => isMonologueWikiPath(p))) return true;
  if (entry.sourceEntries?.some((s) => s.trim() === "extension:monologue")) return true;
  if (entry.actor && monologueThreadIds?.has(entry.actor)) return true;
  return false;
}

export type ThreadRole = "supervisor" | "worker" | "reviewer";

export type ThreadStatus =
  | "active"
  | "waiting_approval"
  | "waiting_human"
  | "waiting_children"
  | "suspended"
  | "ready_to_land"
  | "landed"
  | "discarded"
  | "interrupted"
  | "failed";

export type InvolvementLevel = "deep-pair" | "check-in" | "hands-off";

export interface ThreadRecord {
  readonly baseSha?: string;
  readonly interactive?: boolean;
  readonly wakeTier?: WakeTier;
  readonly origin?: string;
  readonly id: ThreadId;
  readonly parentId: OwnerId;
  readonly rootAncestorId: ThreadId;
  readonly depth: number;
  readonly forkRef: string;
  readonly title: string;
  readonly goal: string;
  readonly role: ThreadRole;
  readonly status: ThreadStatus;
  readonly cwd?: string;
  readonly host: string;
  readonly wikiCommit: string;
  readonly wikiPaths: readonly string[];
  /** Explicit mounts requested at fork time (persisted so auto-mounts never expand write scope after restart). */
  readonly explicitWikiPaths?: readonly string[];
  readonly involvement: InvolvementLevel;
  readonly logPath: string;
  readonly landSummary?: string;
  readonly verification?: VerificationRecord;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sealedAt?: string;
}

export interface NewThreadInput {
  readonly baseSha?: string;
  readonly interactive?: boolean;
  readonly wakeTier?: WakeTier;
  readonly origin?: string;
  readonly id?: ThreadId;
  readonly parentId: OwnerId;
  readonly forkRef: string;
  readonly title: string;
  readonly goal: string;
  readonly role: ThreadRole;
  readonly status?: ThreadStatus;
  readonly cwd?: string;
  readonly host?: string;
  readonly wikiCommit: string;
  readonly wikiPaths: readonly string[];
  /** Explicit mounts requested at fork time (persisted so auto-mounts never expand write scope after restart). */
  readonly explicitWikiPaths?: readonly string[];
  readonly involvement: InvolvementLevel;
  readonly logPath: string;
  readonly createdAt?: string;
}

export interface ThreadPatch {
  readonly wakeTier?: WakeTier;
  readonly origin?: string;
  readonly status?: ThreadStatus;
  readonly landSummary?: string;
  readonly verification?: VerificationRecord;
  readonly sealedAt?: string;
  readonly updatedAt?: string;
}

export type SegmentStatus = "active" | "sealed" | "failed";

export type SegmentSealReason =
  "provider_switch" | "manual_reset" | "session_error" | "resume_failed" | "thread_sealed";

export interface SegmentRecord {
  readonly id: SegmentId;
  readonly ownerId: OwnerId;
  readonly ordinal: number;
  readonly provider: string;
  readonly model?: string;
  readonly nativeSessionId?: string;
  readonly host: string;
  readonly cwd?: string;
  readonly status: SegmentStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly sealReason?: SegmentSealReason;
}

export interface NewSegmentInput {
  readonly id?: SegmentId;
  readonly ownerId: OwnerId;
  readonly provider: string;
  readonly model?: string;
  readonly nativeSessionId?: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly startedAt?: string;
}

export interface SegmentPatch {
  readonly model?: string;
  readonly nativeSessionId?: string;
  readonly status?: SegmentStatus;
  readonly endedAt?: string;
  readonly sealReason?: SegmentSealReason;
}

export type ApprovalSource = "provider" | "ask_human";
export type ApprovalStatus =
  "pending" | "approved" | "denied" | "answered" | "expired" | "cancelled";

export interface ApprovalRecord {
  readonly id: ApprovalId;
  readonly threadId: OwnerId;
  readonly segmentId?: SegmentId;
  readonly source: ApprovalSource;
  readonly status: ApprovalStatus;
  readonly request: Record<string, unknown>;
  readonly decision?: Record<string, unknown>;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export interface NewApprovalInput {
  readonly id?: ApprovalId;
  readonly threadId: OwnerId;
  readonly segmentId?: SegmentId;
  readonly source: ApprovalSource;
  readonly request: Record<string, unknown>;
  readonly createdAt?: string;
}

export type WikiProposalAction = "upsert" | "delete";
export type WikiProposalStatus = "pending" | "approved" | "rejected";

export interface WikiProposalRecord {
  readonly id: ProposalId;
  readonly threadId: OwnerId;
  readonly path: string;
  readonly action: WikiProposalAction;
  readonly diffText: string;
  readonly contentText?: string;
  readonly reason: string;
  readonly sourceEntries: readonly string[];
  readonly status: WikiProposalStatus;
  readonly gitCommit?: string;
  readonly rejectionReason?: string;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export interface NewWikiProposalInput {
  readonly id?: ProposalId;
  readonly threadId: OwnerId;
  readonly path: string;
  readonly action: WikiProposalAction;
  readonly diffText: string;
  readonly contentText?: string;
  readonly reason: string;
  readonly sourceEntries: readonly string[];
  readonly createdAt?: string;
}

export interface ExternalRefRecord {
  readonly uri: string;
  readonly provider: string;
  readonly title: string;
  readonly summary: string;
  readonly ledgerSeq: number;
  readonly attachedAt: string;
}

export interface NewExternalRefInput {
  readonly uri: string;
  readonly provider: string;
  readonly title: string;
  readonly summary: string;
  readonly ledgerSeq: number;
  readonly attachedAt?: string;
}

/**
 * Reference stored inside a Tier B JSONL event whenever a large payload
 * (> spill threshold) is offloaded to the content-addressed BlobStore.
 */
export interface BlobSpillRef {
  readonly blobHash: BlobHash;
  readonly bytes: number;
  readonly mime: string;
  readonly preview: string;
}

export type ThreadEventPayload =
  | {
      readonly kind: "message";
      readonly actor: "human" | "supervisor" | "assistant" | "system" | "peer";
      readonly text: string;
      readonly automationTrigger?: AutomationTrigger;
      readonly automationWorkspace?: string;
      readonly senderThreadId?: OwnerId;
      readonly spilledText?: BlobSpillRef;
      readonly attachmentBlobs?: readonly BlobHash[];
    }
  | {
      readonly kind: "thinking";
      readonly text: string;
      readonly spilledText?: BlobSpillRef;
    }
  | {
      readonly kind: "tool_call";
      readonly callId: string;
      readonly tool: string;
      readonly input: unknown;
      readonly spilledInput?: BlobSpillRef;
    }
  | {
      readonly kind: "tool_result";
      readonly callId: string;
      readonly tool: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly output?: string;
      readonly spilledOutput?: BlobSpillRef;
      readonly threadId?: string;
      readonly wikiPath?: string;
      readonly gitCommit?: string;
      readonly proposalId?: string;
    }
  | {
      readonly kind: "thread_fork";
      readonly childId: ThreadId;
      readonly role: ThreadRole;
      readonly title: string;
      readonly goal: string;
      readonly provider: string;
      readonly model?: string;
      readonly triggerEntryIds?: readonly EntryId[];
    }
  | {
      readonly kind: "thread_land";
      readonly childId: ThreadId;
      readonly summary: string;
      readonly verification?: VerificationRecord;
      readonly artifacts?: readonly ArtifactRef[];
    }
  | {
      readonly kind: "thread_discard";
      readonly childId: ThreadId;
      readonly reason: string;
    }
  | {
      readonly kind: "approval";
      readonly approvalId: ApprovalId;
      readonly source: ApprovalSource;
      readonly status: ApprovalStatus;
      readonly summary: string;
      readonly decision?: string;
    }
  | {
      readonly kind: "segment_sealed";
      readonly segmentId: SegmentId;
      readonly provider: string;
      readonly reason: SegmentSealReason;
      readonly nativeSessionId?: string;
    }
  | {
      readonly kind: "compaction";
      readonly summary?: string;
    }
  | {
      readonly kind: "error";
      readonly code?: string;
      readonly message: string;
      readonly retryable?: boolean;
    };

export type WorktreeMergeMode = "ff-only" | "squash" | "none";

export interface ThreadFinalMessageSummary {
  readonly text: string;
  readonly truncated: boolean;
}

export interface ThreadWorktreeStatus {
  readonly path: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly dirty: boolean;
  readonly aheadOfBase: number;
  readonly diffStat: string;
  readonly changedFiles: readonly string[];
}

export type ThreadEventKind = ThreadEventPayload["kind"];

export type ThreadEvent = {
  readonly seq: number;
  readonly ts: string;
  readonly segmentId?: SegmentId;
} & ThreadEventPayload;

export type NewThreadEvent = {
  readonly ts?: string;
  readonly segmentId?: SegmentId;
} & ThreadEventPayload;
