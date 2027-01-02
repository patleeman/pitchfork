import type { AttentionItem, AttentionKind } from "./types";

/** Priority rank for dock ordering: urgent first, then hard gates, then notices/decisions. */
export function attentionPriority(item: Pick<AttentionItem, "kind" | "urgent">): number {
  if (item.urgent) return 0;
  if (item.kind === "approval" || item.kind === "secret") return 1;
  if (item.kind === "notice") return 2;
  return 3;
}

/** Open items sorted for the dock: urgent first, then kind rank, then oldest first. */
export function sortAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items]
    .filter((i) => i.status === "open")
    .sort(
      (a, b) =>
        attentionPriority(a) - attentionPriority(b) || a.createdAt.localeCompare(b.createdAt),
    );
}

/** `Got it` (ack) is allowed for notices and non-blocking decisions only. */
export function canAck(item: Pick<AttentionItem, "kind" | "blocking">): boolean {
  return item.kind === "notice" || (item.kind === "decision" && !item.blocking);
}

/** `Cancel`/`Dismiss` is allowed for secret and decision prompts (approvals stay fail-closed). */
export function canCancel(item: Pick<AttentionItem, "kind">): boolean {
  return item.kind === "secret" || item.kind === "decision";
}

/** Discuss tether keeps approval/secret open; it resolves decision/notice. */
export function discussResolves(item: Pick<AttentionItem, "kind">): boolean {
  return item.kind === "decision" || item.kind === "notice";
}

export function attentionKindLabel(kind: AttentionKind): string {
  switch (kind) {
    case "approval":
      return "Approval";
    case "secret":
      return "Secret";
    case "notice":
      return "Notice";
    case "decision":
      return "Decision";
  }
}

/** Applies one SSE attention event to the open-item list (pure, testable). */
export function applyAttentionEvent(
  items: readonly AttentionItem[],
  event:
    | { type: "attention_created"; item: AttentionItem }
    | { type: "attention_updated"; item: AttentionItem }
    | { type: "attention_resolved"; item: AttentionItem },
): AttentionItem[] {
  const next = items.filter((i) => i.id !== event.item.id);
  if (event.type === "attention_resolved" || event.item.status !== "open") return next;
  return [...next, event.item];
}

/** Resolves the active item index from a stable item ID, defaulting to 0 if absent. */
export function resolveActiveAttentionIndex(
  items: readonly AttentionItem[],
  activeId: string | null,
): number {
  if (items.length === 0) return -1;
  if (!activeId) return 0;
  const idx = items.findIndex((i) => i.id === activeId);
  return idx >= 0 ? idx : 0;
}

/** Drops secret draft values for any item ID that is no longer open. */
export function pruneSecretDrafts(
  drafts: Readonly<Record<string, string>>,
  openIds: ReadonlySet<string>,
): { next: Record<string, string>; changed: boolean } {
  let changed = false;
  const next: Record<string, string> = {};
  for (const [id, val] of Object.entries(drafts)) {
    if (openIds.has(id)) next[id] = val;
    else changed = true;
  }
  return changed ? { next, changed: true } : { next: { ...drafts }, changed: false };
}

/** Topic-filter scope: empty filters show all; otherwise only matching topicId items. */
export function filterAttentionByTopics(
  items: readonly AttentionItem[],
  topicFilters: readonly string[],
): AttentionItem[] {
  if (topicFilters.length === 0) return [...items];
  const set = new Set(topicFilters);
  return items.filter((i) => i.topicId !== null && set.has(i.topicId));
}
