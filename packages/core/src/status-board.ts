import type { TriageMode } from "./settings.js";

export type LedgerTagRouting = "stay_main" | "route_branch" | "auto_fork" | "capture_queued";

export type LedgerTagSource = "decision" | "human";

export interface LedgerTag {
  readonly ledgerSeq: number;
  readonly topicId: string | null;
  readonly threadId: string | null;
  readonly routing: LedgerTagRouting;
  readonly confidence: number;
  readonly reason: string;
  readonly source: LedgerTagSource;
  readonly undone: boolean;
  readonly shadowRouting: string | null;
  readonly shadowForkTitle: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TopicStatus = "active" | "queued" | "parked" | "done" | "dropped";

export type TopicOwnershipMode = "pairing" | "delegated";

export type TopicDelegationState = "moving" | "waiting_on_you" | "healthy" | "stalled" | "done";

export interface TopicRecord {
  readonly id: string;
  readonly title: string;
  readonly status: TopicStatus;
  readonly priority?: number;
  readonly ownershipMode?: TopicOwnershipMode;
  readonly delegationState?: TopicDelegationState;
  readonly standingBar?: string | null;
  readonly checkIntervalMinutes?: number | null;
  readonly lastReconciledAt?: string | null;
  readonly summary: string;
  readonly nextAction: string | null;
  readonly ledgerSeq: number | null;
  readonly threadIds: readonly string[];
  readonly pageIds: readonly string[];
  readonly designIds: readonly string[];
  readonly wikiPaths?: readonly string[];
  readonly messageCount?: number;
  readonly unreadQuietCount?: number;
  readonly lastQuietReadAt?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTouchedAt: string;
  readonly nudgedAt: string | null;
}

export type StatusBoardSection = "needs_you" | "running" | "queued" | "done";

export type StatusBoardItemKind =
  "approval" | "proposal" | "worker" | "branch" | "task" | "review" | "alert" | "burst";

export type StatusBoardWorkerPhase = "researching" | "building" | "testing" | "wrapping_up";

export interface StatusBoardItem {
  readonly id: string;
  readonly section: StatusBoardSection;
  readonly kind: StatusBoardItemKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly status: string;
  readonly phase?: StatusBoardWorkerPhase;
  readonly currentAction?: string;
  readonly topicId?: string;
  readonly topicTitle?: string;
  readonly threadId?: string;
  readonly taskId?: string;
  readonly approvalId?: string;
  readonly proposalId?: string;
  readonly pageId?: string;
  readonly designId?: string;
  readonly ledgerSeq?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly children?: readonly StatusBoardItem[];
}

export interface StatusBoardSnapshot {
  readonly needsYou: readonly StatusBoardItem[];
  readonly running: readonly StatusBoardItem[];
  readonly queued: readonly StatusBoardItem[];
  readonly recentlyDone: readonly StatusBoardItem[];
  readonly sinceYouLeftAt?: string | null;
  readonly sinceYouLeftSeq?: number | null;
  readonly sinceYouLeft?: readonly StatusBoardItem[];
  readonly topics: readonly TopicRecord[];
  readonly ledgerTags: Readonly<Record<number, LedgerTag>>;
  readonly triageMode: TriageMode;
}
