import type {
  AttentionItem,
  CanonicalInboxItem,
  ClientActivity,
  InboxSnapshot,
} from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";

export function parseActivity(input: unknown): ClientActivity {
  const { clientId, state, surface } = (input ?? {}) as Partial<ClientActivity>;
  if (
    typeof clientId !== "string" ||
    !clientId.trim() ||
    clientId.length > 128 ||
    !(state === "typing" || state === "active" || state === "idle") ||
    !(surface === "composer" || surface === "inbox" || surface === "selector")
  ) {
    throw new Error("Invalid client activity");
  }
  return { clientId, state, surface };
}

export function changeInbox(
  runtime: PitchforkRuntime,
  id: string,
  status: "snoozed" | "resolved" | "dismissed",
  deferredUntil?: string,
) {
  if (runtime.store.ledger.getInboxItem(id)?.ownerId !== "main") {
    throw new Error("Unknown Inbox item");
  }
  if (status === "snoozed" && (!deferredUntil || !Number.isFinite(Date.parse(deferredUntil)))) {
    throw new Error("Invalid deferredUntil");
  }
  const item = runtime.store.ledger.setInboxStatus(id, status, deferredUntil);
  runtime.inboxChanged();
  return item;
}

function attentionToCanonicalInboxItem(item: AttentionItem): CanonicalInboxItem {
  return {
    id: item.id,
    sourceKind: item.kind === "approval" ? "approval" : item.source,
    sourceId:
      item.source === "tasks" && item.dedupeKey?.startsWith("task:")
        ? item.dedupeKey.slice("task:".length)
        : (item.legacyRef ?? item.id),
    sourceVersion: item.updatedAt,
    ownerId: item.threadKey,
    priority:
      item.urgent || item.kind === "approval"
        ? 10
        : item.kind === "decision" || item.source === "tasks"
          ? 20
          : 40,
    wakeTier: item.urgent ? "urgent" : "batched",
    replyTier:
      item.blocking || item.kind === "approval" || item.kind === "decision"
        ? "needs_reply"
        : "brief_update",
    title: item.title,
    body: item.body,
    payload: {
      attentionId: item.id,
      kind: item.kind,
      source: item.source,
      ...(item.topicId ? { topicId: item.topicId } : {}),
      ...(item.threadId ? { threadId: item.threadId } : {}),
      ...(item.options ? { options: item.options } : {}),
      ...(item.action ? { action: item.action } : {}),
      ...(item.secretMeta ? { secretMeta: item.secretMeta } : {}),
      blocking: item.blocking,
      urgent: item.urgent,
    },
    status: item.status === "open" ? "queued" : "resolved",
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.resolvedAt ? { resolvedAt: item.resolvedAt } : {}),
  };
}

// TODO(attention-slice-2): remove legacy read-through adapter once Desktop/Mobile/Rex migrate to /api/v1/attention.
export async function readInboxCompat(
  runtime: PitchforkRuntime,
  extensions?: ExtensionHost,
): Promise<InboxSnapshot> {
  const ledger = runtime.store.ledger;
  const approvals = ledger.listApprovals("pending");
  const proposals = ledger.listWikiProposals("pending");
  const openAttention = ledger.listAttentionItems({ status: "open" });
  const canonicalItems = openAttention.map(attentionToCanonicalInboxItem);
  const count = (priority: number) => canonicalItems.filter((i) => i.priority === priority).length;
  const tasks = extensions?.getTasksSummary() ?? { running: 0, queued: 0 };
  const running = ledger.listThreads({ statuses: ["active"] });
  return {
    approvals,
    proposals,
    items: [],
    canonicalItems,
    attention: ledger.getMainAttention(),
    tasksSummary: { ...tasks, running: tasks.running + running.length },
    summary: {
      blocking: count(10),
      decision: count(20),
      review: count(30),
      fyi: count(40),
      total: canonicalItems.length,
    },
  };
}
