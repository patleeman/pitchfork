import {
  type ClientActivity,
  type ExtensionInboxItem,
  groupWikiProposals,
  type InboxSnapshot,
  isProvenanceOnly,
  type NewInboxItem,
  type ThreadId,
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
  if (runtime.store.ledger.getInboxItem(id)?.ownerId !== "main")
    throw new Error("Unknown Inbox item");
  if (status === "snoozed" && (!deferredUntil || !Number.isFinite(Date.parse(deferredUntil)))) {
    throw new Error("Invalid deferredUntil");
  }
  const item = runtime.store.ledger.setInboxStatus(id, status, deferredUntil);
  runtime.inboxChanged();
  return item;
}

// Coalesce queued readers, but never satisfy a new request from an already running provider scan.
const pending = new WeakMap<
  PitchforkRuntime,
  {
    result: Promise<InboxSnapshot>;
    host: ExtensionHost | undefined;
    started: boolean;
  }
>();
export function readInbox(
  runtime: PitchforkRuntime,
  extensions?: ExtensionHost,
): Promise<InboxSnapshot> {
  const previous = pending.get(runtime);
  if (previous && !previous.started && previous.host === extensions) return previous.result;
  const start = () => {
    entry.started = true;
    return project(runtime, extensions).catch((error) => {
      runtime.setVerifiedProviderItems(new Set());
      throw error;
    });
  };
  const result = (previous?.result ?? Promise.resolve()).then(start, start);
  const entry = { result, host: extensions, started: false };
  pending.set(runtime, entry);
  const done = () => {
    if (pending.get(runtime) === entry) pending.delete(runtime);
  };
  void result.then(done, done);
  return result;
}

function taskInboxPriority(item: ExtensionInboxItem): 10 | 20 | 30 {
  const rawPriority = item.meta?.["priority"];
  if (typeof rawPriority === "number" && Number.isFinite(rawPriority)) {
    if (rawPriority <= 20) return 10;
    if (rawPriority > 120) return 30;
    return 20;
  }
  const rawLabel =
    typeof item.meta?.["priorityLabel"] === "string"
      ? item.meta["priorityLabel"].trim().toLowerCase()
      : typeof rawPriority === "string"
        ? rawPriority.trim().toLowerCase()
        : undefined;
  if (rawLabel === "urgent" || rawLabel === "p0") return 10;
  if (rawLabel === "low" || rawLabel === "p3") return 30;
  if (
    rawLabel === "high" ||
    rawLabel === "normal" ||
    rawLabel === "medium" ||
    rawLabel === "p1" ||
    rawLabel === "p2"
  ) {
    return 20;
  }
  if (item.severity === "urgent") return 10;
  if (item.severity === "info") return 30;
  return 20;
}

async function project(
  runtime: PitchforkRuntime,
  extensions?: ExtensionHost,
): Promise<InboxSnapshot> {
  const snapshot = await extensions?.inboxSnapshot();
  const items = (snapshot?.items ?? []).filter(
    (item) =>
      item.extensionId !== "alerts" ||
      (item.severity !== "info" && item.category !== "thread_land"),
  );
  const ledger = runtime.store.ledger;
  const approvals = ledger.listApprovals("pending");
  const proposals = ledger.listWikiProposals("pending");
  const threads = ledger.listThreadInbox();
  const threadsChanged = runtime.reconcileThreadInbox(threads);
  const refs = new Set<string>([...approvals, ...proposals].map((p) => p.id));
  for (const row of threads) refs.add(row.sourceId);
  const inputs: NewInboxItem[] = [];
  for (const a of approvals) {
    const question = a.source === "ask_human";
    inputs.push({
      sourceKind: question ? "ask_human" : "approval",
      sourceId: a.id,
      priority: 10,
      replyTier: "needs_reply",
      title: question ? "Question for you" : "Approval required",
      body: String(a.request["question"] ?? a.request["message"] ?? a.request["title"] ?? a.source),
      payload: { ...a },
      createdAt: a.createdAt,
    });
  }
  for (const group of groupWikiProposals(proposals.filter((p) => !isProvenanceOnly(p)))) {
    const changes = group.kind === "wiki_changeset" ? group.changeset.proposals : [group.proposal];
    const first = changes[0]!;
    const proposalIds = changes.map((p) => p.id);
    inputs.push({
      sourceKind: "wiki",
      sourceId: group.kind === "wiki_changeset" ? group.changeset.id : first.id,
      sourceVersion: proposalIds.join(","),
      priority: 30,
      replyTier: "brief_update",
      title: group.kind === "wiki_changeset" ? group.changeset.title : first.path,
      body: first.reason,
      payload: { proposalIds, threadId: first.threadId },
      createdAt: first.createdAt,
    });
  }
  for (const item of items) {
    if (item.extensionId !== "alerts") {
      refs.add(item.id);
      if (item.refId) refs.add(item.refId);
    }
  }
  for (const item of items) {
    const alert = item.extensionId === "alerts";
    const task = item.extensionId === "tasks";
    const failure = /failed|failure|error/i.test(item.category);
    if (alert) {
      // Reconciliation owns every failure version for these threads, even after dismissal.
      if (item.category === "thread_failed" && item.refId) {
        const thread = ledger.getThread(item.refId as ThreadId);
        if (thread?.parentId === "main" && thread.wakeTier === "batched") continue;
      }
      if ([item.refId, ...(item.refIds ?? [])].some((id) => id && refs.has(id))) continue;
      if (["wiki_proposal", "approval"].includes(item.category)) continue;
    }
    const timestamp =
      item.timestamp && Number.isFinite(Date.parse(item.timestamp)) ? item.timestamp : undefined;
    const itemPriority = task
      ? taskInboxPriority(item)
      : failure || item.severity === "urgent"
        ? 10
        : 40;
    const isBreaker = item.category === "breaker" || item.category === "thrash_breaker";
    const metaReplyTier =
      item.meta?.["replyTier"] === "needs_reply" || item.meta?.["replyTier"] === "brief_update"
        ? (item.meta["replyTier"] as "needs_reply" | "brief_update")
        : undefined;
    const topLevelThreadId =
      typeof item.meta?.["threadId"] === "string" && item.meta["threadId"].trim()
        ? item.meta["threadId"].trim()
        : item.refId;
    const topLevelTopicId =
      typeof item.meta?.["topicId"] === "string" && item.meta["topicId"].trim()
        ? item.meta["topicId"].trim()
        : undefined;
    inputs.push({
      sourceKind: isBreaker ? "breaker" : task ? "task" : alert ? "alert" : "extension",
      sourceId: task ? (item.refId ?? item.id) : alert ? item.id : item.extensionId + ":" + item.id,
      ...(timestamp ? { sourceVersion: timestamp, createdAt: timestamp } : {}),
      groupKey: JSON.stringify([item.extensionId, item.category, item.severity]),
      priority: itemPriority,
      replyTier:
        metaReplyTier ??
        (isBreaker || itemPriority === 10 || failure ? "needs_reply" : "brief_update"),
      title: item.title,
      body: item.body,
      payload: {
        ...item,
        ...(topLevelThreadId ? { threadId: topLevelThreadId } : {}),
        ...(topLevelTopicId ? { topicId: topLevelTopicId } : {}),
      },
    });
  }
  const { items: after, live, changed } = ledger.projectInbox(inputs, snapshot?.complete);
  runtime.setVerifiedProviderItems(live, changed || threadsChanged);
  const now = Date.now();
  const visible = after
    .filter((i) => i.status !== "snoozed" || Date.parse(i.deferredUntil!) <= now)
    .sort((a, b) => {
      const ta = a.replyTier === "needs_reply" ? 0 : 1;
      const tb = b.replyTier === "needs_reply" ? 0 : 1;
      if (ta !== tb) return ta - tb;
      if (a.priority !== b.priority) return a.priority - b.priority;
      const timeDiff = a.createdAt.localeCompare(b.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
  const count = (priority: number) => visible.filter((i) => i.priority === priority).length;
  const tasks = snapshot?.tasksSummary ?? { running: 0, queued: 0 };
  const running = ledger.listThreads({ statuses: ["active"] });
  return {
    approvals,
    proposals,
    items,
    canonicalItems: visible,
    attention: ledger.getMainAttention(),
    tasksSummary: { ...tasks, running: tasks.running + running.length },
    summary: {
      blocking: count(10),
      decision: count(20),
      review: count(30),
      fyi: count(40),
      total: visible.length,
    },
  };
}
