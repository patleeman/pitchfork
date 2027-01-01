// Typed helpers for Smart Queue REST endpoints and pure display/reorder logic.
// All requests flow through `api()` so auth tokens, baseUrl, and transport stay centralized.

import { api } from "./app";
import { normalizeTopicFilters } from "./topics";
import type { LedgerTag, QueuedMessage, QueuedTriageDecision, ThreadRecord } from "./types";

export interface SendQueueNowResponse {
  ok?: boolean;
  dispatched: boolean;
  steered?: boolean;
  batchSize?: number;
  items: QueuedMessage[];
}

export interface ReorderQueueResponse {
  ok?: boolean;
  ownerId?: string;
  items: QueuedMessage[];
}

export interface GroupQueueResponse {
  ok?: boolean;
  ownerId?: string;
  groupId: string;
  items: QueuedMessage[];
}

export interface UngroupQueueResponse {
  ok?: boolean;
  ownerId?: string;
  items: QueuedMessage[];
}

export interface ForkQueueNowResponse {
  ok?: boolean;
  thread: ThreadRecord;
  items: QueuedMessage[];
}

export interface TagLedgerEntryResponse {
  ok?: boolean;
  tag?: LedgerTag;
}

export interface QueueDisplayGroup {
  key: string;
  groupId?: string;
  items: QueuedMessage[];
  isBatch: boolean;
}

export function sendQueueNow(id: string): Promise<SendQueueNowResponse> {
  return api().post<SendQueueNowResponse>(`/api/v1/queue/${encodeURIComponent(id)}/send-now`, {});
}

export function reorderQueue(
  orderedIds: string[],
  ownerId?: string,
): Promise<ReorderQueueResponse> {
  return api().post<ReorderQueueResponse>("/api/v1/queue/reorder", {
    orderedIds,
    ...(ownerId ? { ownerId } : {}),
  });
}

export function groupQueue(ids: string[], groupId?: string): Promise<GroupQueueResponse> {
  return api().post<GroupQueueResponse>("/api/v1/queue/group", {
    ids,
    ...(groupId ? { groupId } : {}),
  });
}

export function ungroupQueue(opts: {
  id?: string;
  groupId?: string;
}): Promise<UngroupQueueResponse> {
  return api().post<UngroupQueueResponse>("/api/v1/queue/ungroup", {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    ...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
  });
}

export function forkQueueNow(id: string): Promise<ForkQueueNowResponse> {
  return api().post<ForkQueueNowResponse>(`/api/v1/queue/${encodeURIComponent(id)}/fork-now`, {});
}

export function tagLedgerEntry(seq: number, topicId: string): Promise<TagLedgerEntryResponse> {
  return api().post<TagLedgerEntryResponse>(`/api/v1/ledger/${seq}/tag`, { topicId });
}

/**
 * Groups queued items sharing a non-empty `groupId` into a single visual batch
 * anchored at the position of that group's first occurrence, while preserving
 * standalone items and intra-group item order.
 */
export function buildQueueDisplayGroups(items: readonly QueuedMessage[]): QueueDisplayGroup[] {
  const groups: QueueDisplayGroup[] = [];
  const byGroupId = new Map<string, QueueDisplayGroup>();

  for (const item of items) {
    const rawGroupId = typeof item.groupId === "string" ? item.groupId.trim() : "";
    if (!rawGroupId) {
      groups.push({
        key: item.id,
        items: [item],
        isBatch: false,
      });
      continue;
    }

    const existing = byGroupId.get(rawGroupId);
    if (existing) {
      existing.items.push(item);
      existing.isBatch = existing.items.length > 1;
      continue;
    }

    const group: QueueDisplayGroup = {
      key: `group:${rawGroupId}`,
      groupId: rawGroupId,
      items: [item],
      isBatch: false,
    };
    byGroupId.set(rawGroupId, group);
    groups.push(group);
  }

  return groups;
}

/**
 * Picks the highest-priority triage decision to display for a queued item or batch.
 */
export function pickQueueGroupDecision(
  items: readonly QueuedMessage[],
): { item: QueuedMessage; decision: QueuedTriageDecision } | null {
  const priority = (action: QueuedTriageDecision["action"]): number => {
    switch (action) {
      case "would_fork":
        return 3;
      case "auto_fork":
        return 2;
      case "sequence":
        return 1;
      default:
        return 0;
    }
  };

  let best: { item: QueuedMessage; decision: QueuedTriageDecision; rank: number } | null = null;
  for (const item of items) {
    const decision = item.triageDecision;
    if (!decision) continue;
    const rank = priority(decision.action);
    if (rank === 0) continue;
    if (!best || rank > best.rank) {
      best = { item, decision, rank };
    }
  }
  return best ? { item: best.item, decision: best.decision } : null;
}

/**
 * Computes a full flat ordered list of item IDs after moving a display group
 * (single item or batch) before or after a target display group.
 */
export function reorderQueueGroupIds(
  items: readonly QueuedMessage[],
  draggedGroupKey: string,
  targetGroupKey: string,
  position: "before" | "after" = "before",
): string[] {
  const groups = buildQueueDisplayGroups(items);
  const fromIdx = groups.findIndex((g) => g.key === draggedGroupKey);
  const targetIdx = groups.findIndex((g) => g.key === targetGroupKey);
  if (fromIdx < 0 || targetIdx < 0 || fromIdx === targetIdx) {
    return groups.flatMap((g) => g.items.map((item) => item.id));
  }

  const reordered = [...groups];
  const [moved] = reordered.splice(fromIdx, 1);
  if (!moved) return groups.flatMap((g) => g.items.map((item) => item.id));

  const nextTargetIdx = reordered.findIndex((g) => g.key === targetGroupKey);
  const insertIdx = position === "after" ? nextTargetIdx + 1 : nextTargetIdx;
  reordered.splice(insertIdx, 0, moved);
  return reordered.flatMap((g) => g.items.map((item) => item.id));
}

/** Applies a flat ordered list of IDs optimistically to the current queued items. */
export function applyQueueOrder(
  items: readonly QueuedMessage[],
  orderedIds: readonly string[],
): QueuedMessage[] {
  const byId = new Map<string, QueuedMessage>();
  for (const item of items) byId.set(item.id, item);

  const next: QueuedMessage[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    seen.add(id);
    next.push(item);
  }
  for (const item of items) {
    if (!seen.has(item.id)) next.push(item);
  }
  return next;
}

/**
 * Filters queued messages to the active Project/Topic scope.
 * Unfiltered Main returns all items; when one or more topic filters are active,
 * only items explicitly attributed to a matching topic (via `topicId` or
 * `triageDecision.topicId`) remain visible so unrelated items never bleed in.
 */
export function filterQueuedForTopics(
  items: readonly QueuedMessage[],
  topicFilters: readonly string[],
): QueuedMessage[] {
  const activeIds = normalizeTopicFilters(topicFilters);
  if (activeIds.length === 0) return [...items];
  const filterSet = new Set(activeIds);
  return items.filter((item) => {
    const topicId = item.topicId?.trim() || item.triageDecision?.topicId?.trim() || "";
    return Boolean(topicId && filterSet.has(topicId));
  });
}
