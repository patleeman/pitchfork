import type { OwnerId } from "./ids.js";

export type WakeTier = "silent" | "batched" | "urgent";
export type InboxPriority = 10 | 20 | 30 | 40;
export type InboxStatus = "queued" | "presented" | "snoozed" | "resolved" | "dismissed";
export type InboxReplyTier = "needs_reply" | "brief_update";
export type InboxReplyAction = "reply" | "approve" | "deny" | "done";

export function deriveInboxReplyTier(input: {
  readonly sourceKind: string;
  readonly priority: InboxPriority;
  readonly payload?: Record<string, unknown>;
  readonly explicitTier?: InboxReplyTier;
}): InboxReplyTier {
  if (input.explicitTier === "needs_reply" || input.explicitTier === "brief_update") {
    return input.explicitTier;
  }
  const explicitPayload = input.payload?.["replyTier"];
  if (explicitPayload === "needs_reply" || explicitPayload === "brief_update") {
    return explicitPayload;
  }
  if (
    input.sourceKind === "approval" ||
    input.sourceKind === "ask_human" ||
    input.sourceKind === "breaker" ||
    input.priority === 10
  ) {
    return "needs_reply";
  }
  if (input.payload?.["requiresReply"] === true || input.payload?.["waitingOnYou"] === true) {
    return "needs_reply";
  }
  return "brief_update";
}

export interface CanonicalInboxItem {
  readonly id: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly ownerId: OwnerId;
  readonly groupKey?: string;
  readonly priority: InboxPriority;
  readonly wakeTier: WakeTier;
  readonly replyTier?: InboxReplyTier;
  readonly title: string;
  readonly body: string;
  readonly payload: Record<string, unknown>;
  readonly status: InboxStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly presentedAt?: string;
  readonly resolvedAt?: string;
  readonly deferredUntil?: string;
  readonly repliedAt?: string;
  readonly repliedEntrySeq?: number;
}

export type WaitpointKind = "timer" | "human" | "quota" | "event";
export type WaitpointStatus = "waiting" | "resolved" | "expired" | "cancelled";

export interface WaitpointRecord {
  readonly tokenId: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly ownerId: OwnerId;
  readonly kind: WaitpointKind;
  readonly status: WaitpointStatus;
  readonly ttlAt: string;
  readonly resolvedPayload?: Record<string, unknown>;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export interface NewWaitpointInput {
  readonly tokenId?: string;
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly ownerId: OwnerId;
  readonly kind: WaitpointKind;
  readonly ttlAt: string;
  readonly createdAt?: string;
}

export type NewInboxItem = Pick<
  CanonicalInboxItem,
  "sourceKind" | "sourceId" | "priority" | "title"
> &
  Partial<
    Pick<
      CanonicalInboxItem,
      | "id"
      | "ownerId"
      | "groupKey"
      | "sourceVersion"
      | "wakeTier"
      | "replyTier"
      | "body"
      | "payload"
      | "createdAt"
    >
  >;

export interface InboxListFilter {
  readonly ownerId?: OwnerId;
  readonly statuses?: readonly InboxStatus[];
  readonly limit?: number;
}

export interface InboxClaimOptions {
  readonly ownerId?: OwnerId;
  readonly itemId?: string;
  readonly maxBundleSize?: number;
  readonly now?: string;
  readonly reason?: string;
  /** Runs synchronously under the write lock. False resolves a stale source. */
  readonly validate?: (item: CanonicalInboxItem) => boolean;
  /** Leave temporarily unverifiable candidates untouched and continue scanning. */
  readonly skip?: (item: CanonicalInboxItem) => boolean;
}

export interface InboxSummary {
  readonly blocking: number;
  readonly decision: number;
  readonly review: number;
  readonly fyi: number;
  readonly total: number;
}

export interface TasksSummary {
  readonly running: number;
  readonly queued: number;
  readonly needsYou?: number;
}

export const PRESENCE_FRESH_MAX_MS = 2 * 60_000;
export const DEFAULT_PRESENT_IDLE_MS = 60_000;

export interface MainAttention {
  readonly ownerId: OwnerId;
  readonly awaitingItemIds: string[];
  readonly awaitingSince?: string;
  readonly awaitingReason?: string;
  readonly lastHumanAt?: string;
  readonly lastPresentedAt?: string;
  readonly lastActiveAt?: string;
  readonly lastActiveSeq?: number;
  readonly awaySinceAt?: string;
  readonly awaySinceSeq?: number;
  readonly appFocused?: boolean;
  readonly clientIdleMs?: number;
  readonly presenceUpdatedAt?: string;
}

export interface HumanPresenceCheckOptions {
  readonly minIdleMs?: number;
  readonly maxAgeMs?: number;
  readonly isTyping?: boolean;
}

/**
 * Returns true only when a client reports active app focus with a fresh heartbeat,
 * the user is not currently typing, and idle duration exceeds `minIdleMs`.
 */
export function isHumanPresentAndIdle(
  attention: Pick<MainAttention, "appFocused" | "clientIdleMs" | "presenceUpdatedAt">,
  nowMs = Date.now(),
  opts?: HumanPresenceCheckOptions,
): boolean {
  if (opts?.isTyping) return false;
  if (attention.appFocused !== true) return false;
  if (typeof attention.clientIdleMs !== "number" || !Number.isFinite(attention.clientIdleMs)) {
    return false;
  }
  if (!attention.presenceUpdatedAt) return false;
  const updatedMs = Date.parse(attention.presenceUpdatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  const maxAgeMs = opts?.maxAgeMs ?? PRESENCE_FRESH_MAX_MS;
  const ageMs = nowMs - updatedMs;
  if (ageMs < -30_000 || ageMs > maxAgeMs) return false;
  const minIdleMs = opts?.minIdleMs ?? DEFAULT_PRESENT_IDLE_MS;
  return attention.clientIdleMs >= minIdleMs;
}

export interface ClientActivity {
  readonly clientId: string;
  readonly state: "typing" | "active" | "idle";
  readonly surface: "composer" | "inbox" | "selector";
}
