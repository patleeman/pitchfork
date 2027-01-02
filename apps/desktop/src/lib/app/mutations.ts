import { isMissingRoute, type MessageOptions, type ReviewNote, type TagLedgerPatch } from "../api";
import {
  ACTIVE_STATUSES,
  type ExtensionCommandResult,
  type ExtensionManifest,
  type InteractionResponse,
  type LedgerTag,
  type MergeMode,
  type StagedAttachment,
  type StatusBoardItem,
  type ThreadEvent,
  type ThreadRecord,
} from "../types";
import {
  applyMonologueEnabledIfLatest,
  claimMonologueStatusSeq,
  notifyTourDecisionResolved,
  refreshAttention,
  refreshStatusBoard,
  refreshTasks,
  refreshThreads,
  refreshTopics,
  refreshWikiCullBatches,
  scheduleAttentionRefresh,
  scheduleStatusBoardRefresh,
} from "./connection";
import { openExtensionPanel, openExtensionView, openThreadTab } from "./nav";
import {
  api,
  attempt,
  clearAttentionDiscuss,
  connRef,
  data,
  effectiveTopicFilters,
  errorText,
  mergeThreadMeta,
  notify,
  type ReplyTarget,
  type SendMessageOptions,
  ui,
  updatePrefs,
} from "./state";

export function currentOwner(): string {
  return data.get().branchId ?? "main";
}

export function setReasoningLevel(owner: string, level: string) {
  data.set((s) => ({ reasoning: { ...s.reasoning, [owner]: level } }));
}

export function cycleReasoningLevel(owner = currentOwner()): string {
  const levels = ["low", "medium", "high", "xhigh"];
  const current = data.get().reasoning[owner] ?? "medium";
  const next = levels[(levels.indexOf(current) + 1) % levels.length] ?? "medium";
  setReasoningLevel(owner, next);
  notify(`Reasoning level: ${next}`);
  return next;
}

export async function attachFile(
  file: File,
  owner = currentOwner(),
): Promise<StagedAttachment | null> {
  const gen = connRef.connectGeneration;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (gen !== connRef.connectGeneration) return null;
    const { bytesToBase64 } = await import("../transport");
    const filename = file.name || `image-${Date.now().toString(36)}.png`;
    const mimeType = file.type || "application/octet-stream";
    const uploaded = await api().uploadBlob(bytesToBase64(bytes), filename, mimeType);
    if (gen !== connRef.connectGeneration) return null;
    const item: StagedAttachment = {
      hash: uploaded.hash,
      filename,
      mimeType,
      sizeBytes: uploaded.sizeBytes || bytes.byteLength,
    };
    data.set((s) => ({
      attachments: {
        ...s.attachments,
        [owner]: [...(s.attachments[owner] ?? []).filter((a) => a.hash !== item.hash), item],
      },
    }));
    notify(`Attached ${filename}`);
    return item;
  } catch (error) {
    if (gen !== connRef.connectGeneration) return null;
    notify(`Attach failed: ${errorText(error)}`, "error");
    return null;
  }
}

export function removeAttachment(owner: string, hash: string) {
  data.set((s) => ({
    attachments: {
      ...s.attachments,
      [owner]: (s.attachments[owner] ?? []).filter((a) => a.hash !== hash),
    },
  }));
}

export function clearAttachments(owner = currentOwner()) {
  data.set((s) => ({ attachments: { ...s.attachments, [owner]: [] } }));
}

export async function sendMessage(
  text: string,
  targetOwner = currentOwner(),
  extraOptions?: SendMessageOptions,
): Promise<boolean> {
  const owner = targetOwner;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const state = data.get();
  const activeReply = owner === "main" ? ui.get().replyTo : null;
  const activeFilters = effectiveTopicFilters(ui.get());
  const defaultTopicId =
    owner === "main" && activeFilters.length === 1 ? (activeFilters[0] ?? null) : null;
  const activeTopicId = extraOptions?.topicId !== undefined ? extraOptions.topicId : defaultTopicId;
  const reasoningLevel = state.reasoning[owner];
  const staged = state.attachments[owner] ?? [];
  const replyToEntryId = extraOptions?.replyToEntryId ?? activeReply?.entryId;
  const quotedText = extraOptions?.quotedText ?? activeReply?.snippet;
  const options: MessageOptions = {
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(staged.length ? { attachmentBlobs: staged.map((a) => a.hash) } : {}),
    ...(replyToEntryId ? { replyToEntryId } : {}),
    ...(quotedText ? { quotedText } : {}),
    ...(activeTopicId ? { topicId: activeTopicId } : {}),
    ...(extraOptions?.mode ? { mode: extraOptions.mode } : {}),
    ...(extraOptions?.replyToAttentionId
      ? { replyToAttentionId: extraOptions.replyToAttentionId }
      : {}),
  };

  const gen = connRef.connectGeneration;
  const res = await attempt("Send failed", () => api().sendMessage(owner, trimmed, options));
  if (res === undefined || gen !== connRef.connectGeneration) return false;
  if (staged.length) clearAttachments(owner);
  if (activeReply) ui.set({ replyTo: null });

  if (res.action === "auto_forked" && res.thread) {
    const thread = res.thread;
    const tag = res.tag;
    data.set((s) => ({
      threads: { ...s.threads, [thread.id]: thread },
      threadMeta: mergeThreadMeta(s.threadMeta, [thread]),
      ...(tag ? { ledgerTags: { ...s.ledgerTags, [tag.ledgerSeq]: tag } } : {}),
    }));
    void refreshThreads(gen);
    scheduleStatusBoardRefresh();
    notify(`Auto-forked "${thread.title}" — Main stays open`);
  } else if (res.action === "concurrent_forked") {
    // Immediate concurrent Main fork: no queued toast, reply streams live alongside Primary Main.
  } else if (res.action === "queued" && res.item) {
    const item = res.item;
    data.set((s) => {
      const current = s.queue[owner] ?? [];
      if (current.some((q) => q.id === item.id)) return {};
      return { queue: { ...s.queue, [owner]: [...current, item] } };
    });
  }
  return true;
}

export async function enqueueMessage(
  owner: string,
  text: string,
  reply?: ReplyTarget | null,
): Promise<boolean> {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const state = data.get();
  const staged = state.attachments[owner] ?? [];
  const reasoningLevel = state.reasoning[owner];
  const activeFilters = effectiveTopicFilters(ui.get());
  const defaultTopicId =
    owner === "main" && activeFilters.length === 1 ? (activeFilters[0] ?? null) : null;
  const options: MessageOptions = {
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(staged.length ? { attachmentBlobs: staged.map((a) => a.hash) } : {}),
    ...(reply?.entryId ? { replyToEntryId: reply.entryId } : {}),
    ...(reply?.snippet ? { quotedText: reply.snippet } : {}),
    ...(defaultTopicId ? { topicId: defaultTopicId } : {}),
  };
  const gen = connRef.connectGeneration;
  const out = await attempt("Queue failed", () => api().enqueueMessage(owner, trimmed, options));
  if (!out || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({
    queue: { ...s.queue, [owner]: out.items },
    ...(staged.length ? { attachments: { ...s.attachments, [owner]: [] } } : {}),
  }));
  if (reply) ui.set({ replyTo: null });
  return true;
}

export async function sendQueuedNow(owner: string, id?: string): Promise<boolean> {
  const targetId = id ?? data.get().queue[owner]?.[0]?.id;
  if (!targetId) return false;
  const gen = connRef.connectGeneration;
  const out = await attempt("Send failed", () => api().sendQueuedNow(targetId));
  if (!out || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({ queue: { ...s.queue, [owner]: out.items } }));
  return out.dispatched;
}

export async function editQueued(owner: string, id: string, text: string): Promise<boolean> {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const gen = connRef.connectGeneration;
  const out = await attempt("Edit queue failed", () => api().editQueued(id, trimmed));
  if (!out || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({ queue: { ...s.queue, [owner]: out.items } }));
  return true;
}

export async function removeQueued(owner: string, id: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const out = await attempt("Remove queued failed", () => api().deleteQueued(id));
  if (!out || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({ queue: { ...s.queue, [owner]: out.items } }));
  return true;
}

export async function moveQueuedUp(owner: string, id: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const out = await attempt("Reorder queue failed", () => api().moveQueuedUp(id));
  if (!out || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({ queue: { ...s.queue, [owner]: out.items } }));
  return true;
}

export async function interruptTurn(turnIds?: readonly string[]): Promise<void> {
  const owner = currentOwner();
  if (owner === "main" && turnIds !== undefined && turnIds.length === 0) return;
  await attempt("Interrupt failed", () =>
    api().interrupt(owner, turnIds !== undefined ? { turnIds } : undefined),
  );
}

export async function switchModel(provider: string, model?: string): Promise<void> {
  const gen = connRef.connectGeneration;
  const owner = currentOwner();
  const result = await attempt("Switch failed", () => api().switchModel(owner, provider, model));
  if (result === undefined || gen !== connRef.connectGeneration) return;
  try {
    const nextStatus = await api().status();
    if (gen !== connRef.connectGeneration) return;
    data.set({ status: nextStatus });
  } catch {
    // status refresh is best effort
  }
}

export async function resetSession(): Promise<void> {
  const gen = connRef.connectGeneration;
  const ok = await attempt("Reset failed", () => api().resetSession(currentOwner()));
  if (ok !== undefined && gen === connRef.connectGeneration) notify("Session reset");
}

// ----- branches & workers --------------------------------------------------------------

export async function loadBranch(id: string, gen: number) {
  const connGen = connRef.connectGeneration;
  try {
    const detail = await api().thread(id, "full", 400);
    if (
      connGen !== connRef.connectGeneration ||
      gen !== connRef.branchReqGen ||
      data.get().branchId !== id
    ) {
      return;
    }
    data.set((s) => {
      // Merge any live thread_events that arrived while the fetch was in flight.
      const bySeq = new Map<number, ThreadEvent>();
      for (const e of detail.events) bySeq.set(e.seq, e);
      for (const e of s.branchEvents) bySeq.set(e.seq, e);
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      return {
        branchEvents: merged,
        branchTotalEvents: detail.totalEvents ?? merged.length,
        branchLoading: false,
        threads: detail.thread ? { ...s.threads, [id]: detail.thread } : s.threads,
        threadMeta: detail.thread ? mergeThreadMeta(s.threadMeta, [detail.thread]) : s.threadMeta,
      };
    });
  } catch (error) {
    if (connGen !== connRef.connectGeneration || gen !== connRef.branchReqGen) return;
    data.set({ branchLoading: false });
    notify(`Could not open Branch: ${errorText(error)}`, "error");
  }
}

export async function loadMoreBranchEvents(): Promise<void> {
  const connGen = connRef.connectGeneration;
  const state = data.get();
  const id = state.branchId;
  if (!id || state.branchLoading) return;
  const lastSeq = state.branchEvents[state.branchEvents.length - 1]?.seq ?? 0;
  const gen = connRef.branchReqGen;
  const detail = await attempt("Load more branch events failed", () =>
    api().thread(id, "full", 400, lastSeq + 1),
  );
  if (
    !detail ||
    connGen !== connRef.connectGeneration ||
    gen !== connRef.branchReqGen ||
    data.get().branchId !== id
  ) {
    return;
  }
  data.set((s) => {
    const bySeq = new Map<number, ThreadEvent>();
    for (const e of s.branchEvents) bySeq.set(e.seq, e);
    for (const e of detail.events) bySeq.set(e.seq, e);
    return {
      branchEvents: [...bySeq.values()].sort((a, b) => a.seq - b.seq),
      branchTotalEvents: detail.totalEvents ?? s.branchTotalEvents,
    };
  });
}

export function stepIntoBranch(id: string): void {
  openThreadTab(id);
}

export function stepOut(): void {
  if (!data.get().branchId) return;
  ++connRef.branchReqGen;
  data.set({ branchId: null, branchEvents: [], branchTotalEvents: 0, branchLoading: false });
}

export async function forkBranch(
  prompt?: string,
  title?: string,
  role: "supervisor" | "worker" = "supervisor",
): Promise<void> {
  const gen = connRef.connectGeneration;
  const thread = await attempt("Fork failed", () =>
    api().forkBranch({
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      role,
    }),
  );
  if (!thread || gen !== connRef.connectGeneration) return;
  data.set((s) => ({
    threads: { ...s.threads, [thread.id]: thread },
    threadMeta: mergeThreadMeta(s.threadMeta, [thread]),
  }));
  // Keep Main pinned to the latest entry for a newly forked thread instead of
  // jumping upward to the historical fork point.
  openThreadTab(thread.id, undefined, { syncFork: false });
}

export async function closeBranch(id: string): Promise<void> {
  const gen = connRef.connectGeneration;
  const out = await attempt("Close failed", () => api().closeBranch(id));
  if (out && gen === connRef.connectGeneration) {
    data.set((s) => ({
      threads: { ...s.threads, [id]: out.thread },
      threadMeta: mergeThreadMeta(s.threadMeta, [out.thread]),
    }));
    stepOut();
  }
}

export async function steerWorker(id: string, message: string): Promise<void> {
  const gen = connRef.connectGeneration;
  const ok = await attempt("Steer failed", () => api().steer(id, message));
  if (ok !== undefined && gen === connRef.connectGeneration) notify("Steering sent");
}

export async function landWorker(
  id: string,
  summary: string,
  merge: MergeMode,
  expectedRevision?: string,
): Promise<void> {
  const gen = connRef.connectGeneration;
  let revision = expectedRevision;
  if (!revision) {
    const review = await api()
      .threadReview(id)
      .catch(() => null);
    if (gen !== connRef.connectGeneration) return;
    if (review?.revision) revision = review.revision;
  }
  const out = await attempt("Land failed", () => api().land(id, summary, merge, revision));
  if (out && gen === connRef.connectGeneration) {
    data.set((s) => ({
      threads: { ...s.threads, [id]: out.thread },
      threadMeta: mergeThreadMeta(s.threadMeta, [out.thread]),
    }));
    notify(`Landed · ${out.thread.title}`);
  }
}

export async function discardWorker(
  id: string,
  reason = "Discarded from Desktop",
  expectedRevision?: string,
): Promise<void> {
  const gen = connRef.connectGeneration;
  let revision = expectedRevision;
  if (!revision) {
    const review = await api()
      .threadReview(id)
      .catch(() => null);
    if (gen !== connRef.connectGeneration) return;
    if (review?.revision) revision = review.revision;
  }
  const out = await attempt("Discard failed", () => api().discard(id, reason, revision));
  if (out && gen === connRef.connectGeneration) {
    data.set((s) => ({
      threads: { ...s.threads, [id]: out.thread },
      threadMeta: mergeThreadMeta(s.threadMeta, [out.thread]),
    }));
  }
}

export function activeWorkers(threads: Record<string, ThreadRecord>): ThreadRecord[] {
  return Object.values(threads).filter((t) => ACTIVE_STATUSES.includes(t.status));
}

// ----- unified attention queue -------------------------------------------------------------
// Mutations update local state from the server response and refresh the queue;
// SSE attention_* events keep it live between mutations. Secret values are
// passed straight through and never stored in app state.
function settleAttention(res: { item: import("../types").AttentionItem }, gen: number) {
  if (gen !== connRef.connectGeneration) return;
  connRef.attentionMutationEpoch += 1;
  data.set((s) => ({ attention: s.attention.filter((i) => i.id !== res.item.id) }));
  if (ui.get().attentionDiscuss?.id === res.item.id) {
    clearAttentionDiscuss();
  }
  scheduleAttentionRefresh();
}

export async function answerAttention(id: string, body: { optionId?: string; text?: string }) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not answer", () => api().attentionAnswer(id, body));
  if (res) {
    settleAttention(res, gen);
    if (gen === connRef.connectGeneration) notifyTourDecisionResolved(id, body.optionId);
  }
  return res !== undefined && gen === connRef.connectGeneration;
}
export async function approveAttention(
  id: string,
  decision: "allow" | "allow_session" | "deny",
  reason?: string,
) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not approve", () =>
    api().attentionApprove(id, decision, reason),
  );
  if (res) settleAttention(res, gen);
  return res !== undefined && gen === connRef.connectGeneration;
}
export async function ackAttention(id: string) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not acknowledge", () => api().attentionAck(id));
  if (res) settleAttention(res, gen);
  return res !== undefined && gen === connRef.connectGeneration;
}
export async function cancelAttention(id: string, reason?: string) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not dismiss", () => api().attentionCancel(id, reason));
  if (res) settleAttention(res, gen);
  return res !== undefined && gen === connRef.connectGeneration;
}
export async function runAttentionAction(id: string) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not run action", () => api().attentionAction(id));
  if (res) settleAttention(res, gen);
  return res !== undefined && gen === connRef.connectGeneration;
}
export async function submitAttentionSecret(id: string, value: string) {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not save secret", () => api().attentionSecret(id, value));
  if (res) settleAttention(res, gen);
  return res !== undefined && gen === connRef.connectGeneration;
}

// ----- approvals, wiki --------------------------------------------------------------

function decisionAuditLabel(response: InteractionResponse): string {
  if (response.kind === "user_question") {
    const joined = [...response.answers, response.freeText ?? ""].join(" ").trim().toLowerCase();
    if (joined === "dismissed" || joined === "dismiss") return "Dismissed";
    if (joined === "applied" || joined === "apply") return "Applied";
    return "Replied";
  }
  if (response.decision === "deny") return "Denied";
  if (response.decision === "allow_session") return "Approved (session)";
  return "Approved";
}

export async function resolveApproval(id: string, response: InteractionResponse): Promise<void> {
  if (data.get().optimisticApprovals[id]) return;
  const settledAt = new Date().toISOString();
  const decisionLabel = decisionAuditLabel(response);
  data.set((s) => ({
    optimisticApprovals: {
      ...s.optimisticApprovals,
      [id]: { decisionLabel, settledAt },
    },
  }));
  const gen = connRef.connectGeneration;
  const ok = await attempt("Could not answer", () => api().resolveApproval(id, response));
  if (gen !== connRef.connectGeneration) return;
  if (ok === undefined) {
    data.set((s) => {
      const next = { ...s.optimisticApprovals };
      delete next[id];
      return { optimisticApprovals: next };
    });
    return;
  }
  data.set((s) => ({ approvals: s.approvals.filter((a) => a.id !== id) }));
  scheduleAttentionRefresh();
}

export async function tagLedgerEntry(seq: number, patch: TagLedgerPatch): Promise<boolean> {
  const prev = data.get().ledgerTags[seq];
  const optimistic: LedgerTag = {
    ledgerSeq: seq,
    topicId: patch.topicId !== undefined ? patch.topicId : (prev?.topicId ?? null),
    threadId: patch.moveToMain ? null : (prev?.threadId ?? null),
    routing: patch.moveToMain ? "stay_main" : (prev?.routing ?? "stay_main"),
    confidence: 1,
    reason: prev?.reason,
    source: "human",
    undone: patch.undone ?? prev?.undone ?? false,
    updatedAt: new Date().toISOString(),
  };
  data.set((s) => ({
    ledgerTags: { ...s.ledgerTags, [seq]: optimistic },
  }));
  const gen = connRef.connectGeneration;
  try {
    const out = await api().tagLedger(seq, patch);
    if (gen !== connRef.connectGeneration) return false;
    if (out?.tag) {
      data.set((s) => ({
        ledgerTags: { ...s.ledgerTags, [seq]: out.tag as LedgerTag },
      }));
    }
    scheduleStatusBoardRefresh();
    return true;
  } catch (error) {
    if (gen !== connRef.connectGeneration) return false;
    if (isMissingRoute(error)) {
      scheduleStatusBoardRefresh();
      return true;
    }
    data.set((s) => {
      const next = { ...s.ledgerTags };
      if (prev) next[seq] = prev;
      else delete next[seq];
      return { ledgerTags: next };
    });
    notify(`Tag update failed: ${errorText(error)}`, "error");
    return false;
  }
}

export async function decideProposal(
  id: string,
  approve: boolean,
  reason = "Rejected from Desktop",
) {
  const gen = connRef.connectGeneration;
  const ok = await attempt(approve ? "Approve failed" : "Reject failed", () =>
    approve ? api().approveProposal(id) : api().rejectProposal(id, reason),
  );
  if (ok === undefined || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({ proposals: s.proposals.filter((p) => p.id !== id) }));
  scheduleAttentionRefresh();
  return true;
}

/**
 * Dismisses a `Needs you` Status Board item and settles its underlying source
 * (approval / ask_human question / wiki proposal / thread / task / inbox alert)
 * so it never reappears on refresh. Falls back to legacy routes on older daemons.
 */
export async function dismissStatusItem(
  item: Pick<StatusBoardItem, "id" | "kind" | "status"> &
    Partial<Pick<StatusBoardItem, "approvalId" | "proposalId" | "threadId" | "taskId">>,
  canonicalInboxId?: string | null,
): Promise<boolean> {
  const prevBoard = data.get().statusBoard;
  const prevApprovals = data.get().approvals;
  const prevProposals = data.get().proposals;

  // Optimistically remove from Needs you, approvals, and proposals immediately.
  data.set((s) => ({
    ...(s.statusBoard
      ? {
          statusBoard: {
            ...s.statusBoard,
            needsYou: s.statusBoard.needsYou.filter((row) => row.id !== item.id),
          },
        }
      : {}),
    ...(item.approvalId ? { approvals: s.approvals.filter((a) => a.id !== item.approvalId) } : {}),
    ...(item.proposalId ? { proposals: s.proposals.filter((p) => p.id !== item.proposalId) } : {}),
  }));

  const gen = connRef.connectGeneration;
  try {
    await api().dismissStatus({
      itemId: item.id,
      ...(canonicalInboxId ? { inboxId: canonicalInboxId } : {}),
      ...(item.approvalId ? { approvalId: item.approvalId } : {}),
      ...(item.proposalId ? { proposalId: item.proposalId } : {}),
      ...(item.threadId ? { threadId: item.threadId } : {}),
      ...(item.taskId ? { taskId: item.taskId } : {}),
    });
  } catch (error) {
    if (gen !== connRef.connectGeneration) return false;
    if (!isMissingRoute(error)) {
      data.set({
        ...(prevBoard ? { statusBoard: prevBoard } : {}),
        approvals: prevApprovals,
        proposals: prevProposals,
      });
      notify(`Dismiss failed: ${errorText(error)}`, "error");
      return false;
    }
    // Older daemon without /api/v1/status/dismiss — settle via existing routes.
    const fallbackOk = await attempt("Dismiss failed", async () => {
      if (item.approvalId) {
        const approval = prevApprovals.find((a) => a.id === item.approvalId);
        const isQuestion =
          approval?.source === "ask_human" ||
          approval?.request?.kind === "user_question" ||
          item.status === "question";
        await api().resolveApproval(
          item.approvalId,
          isQuestion
            ? { kind: "user_question", answers: ["Dismissed"], freeText: "Dismissed" }
            : { kind: "approval", decision: "deny", reason: "Dismissed" },
        );
      } else if (item.proposalId) {
        await api().rejectProposal(item.proposalId, "Dismissed");
      } else if (item.threadId) {
        await api().discard(item.threadId, "Dismissed by user");
      }
      return true;
    });
    if (gen !== connRef.connectGeneration) return false;
    if (!fallbackOk) {
      data.set({
        ...(prevBoard ? { statusBoard: prevBoard } : {}),
        approvals: prevApprovals,
        proposals: prevProposals,
      });
      return false;
    }
  }
  if (gen !== connRef.connectGeneration) return false;

  scheduleAttentionRefresh();
  scheduleStatusBoardRefresh();
  return true;
}

export function markSeen(seq: number): void {
  if (seq <= data.get().lastSeenSeq) return;
  data.set({ lastSeenSeq: seq });
  updatePrefs({ lastSeenSeq: seq });
}

export async function markCaughtUp(opts?: { seq?: number; at?: string }): Promise<boolean> {
  const prevBoard = data.get().statusBoard;
  const targetSeq = opts?.seq ?? data.get().latestSeq;
  if (targetSeq > data.get().lastSeenSeq) {
    data.set({ lastSeenSeq: targetSeq });
    updatePrefs({ lastSeenSeq: targetSeq });
  }
  if (prevBoard) {
    data.set({
      statusBoard: {
        ...prevBoard,
        sinceYouLeftAt: null,
        sinceYouLeftSeq: null,
        sinceYouLeft: [],
      },
    });
  }
  const gen = connRef.connectGeneration;
  const ok = await attempt("Mark caught up failed", () => api().catchUpAttention(opts));
  if (gen !== connRef.connectGeneration) return false;
  if (ok === undefined) {
    if (prevBoard) {
      data.set({ statusBoard: prevBoard });
    }
    return false;
  }
  scheduleStatusBoardRefresh();
  return true;
}

// ----- reviews ------------------------------------------------------------------------------

const draftSaves = new Map<string, Promise<void>>();

function patchDraft(id: string, patch: Partial<ReviewNote>) {
  ui.set((s) => ({ drafts: s.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)) }));
}

/** Persists (or re-syncs) one draft on fkd as a `state: "draft"` comment; serialized per draft. */
function syncDraft(id: string, expectedGen = connRef.connectGeneration): Promise<void> {
  const previous = draftSaves.get(id) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      if (expectedGen !== connRef.connectGeneration) return;
      const draft = ui.get().drafts.find((d) => d.id === id);
      if (!draft || !draft.body.trim()) return;
      if (!draft.commentId) {
        const commentId = await api().persistDraft(draft);
        if (expectedGen !== connRef.connectGeneration) return;
        patchDraft(id, { commentId, storedBody: draft.body });
        const latest = ui.get().drafts.find((d) => d.id === id);
        if (latest && latest.body !== draft.body) {
          await syncDraftBody(latest, commentId, expectedGen);
        }
        return;
      }
      if (draft.body !== draft.storedBody) {
        await syncDraftBody(draft, draft.commentId, expectedGen);
      }
    });
  draftSaves.set(id, next);
  void next.finally(() => {
    if (draftSaves.get(id) === next) draftSaves.delete(id);
  });
  return next;
}

async function syncDraftBody(
  draft: ReviewNote,
  commentId: string,
  expectedGen = connRef.connectGeneration,
) {
  if (expectedGen !== connRef.connectGeneration) return;
  if (draft.artifactKind === "page") {
    await api().updatePageComment({ pageId: draft.artifactId, commentId, body: draft.body });
  } else {
    await api().updateDesignComment({ designId: draft.artifactId, commentId, body: draft.body });
  }
  if (expectedGen !== connRef.connectGeneration) return;
  patchDraft(draft.id, { storedBody: draft.body });
}

export function addDraft(note: Omit<ReviewNote, "id">): ReviewNote {
  const gen = connRef.connectGeneration;
  const draft: ReviewNote = {
    ...note,
    id: `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
  };
  ui.set((s) => ({ drafts: [...s.drafts, draft] }));
  void syncDraft(draft.id, gen).catch(() => undefined);
  return draft;
}

let draftBodyTimer: ReturnType<typeof setTimeout> | null = null;

export function updateDraft(id: string, body: string) {
  const gen = connRef.connectGeneration;
  patchDraft(id, { body });
  if (draftBodyTimer) clearTimeout(draftBodyTimer);
  draftBodyTimer = setTimeout(() => {
    if (gen !== connRef.connectGeneration) return;
    void syncDraft(id, gen).catch(() => undefined);
  }, 500);
}

export function removeDraft(id: string) {
  const gen = connRef.connectGeneration;
  const draft = ui.get().drafts.find((d) => d.id === id);
  ui.set((s) => ({ drafts: s.drafts.filter((d) => d.id !== id) }));
  const saving = draftSaves.get(id) ?? Promise.resolve();
  void saving
    .catch(() => undefined)
    .then(async () => {
      if (gen !== connRef.connectGeneration) return;
      const commentId = draft?.commentId;
      if (!draft || !commentId) return;
      await (draft.artifactKind === "page"
        ? api().deletePageComment({ pageId: draft.artifactId, commentId })
        : api().deleteDesignComment({ designId: draft.artifactId, commentId }));
      if (gen !== connRef.connectGeneration) return;
    })
    .catch(() => undefined);
}

let sendingDraftsGen: number | null = null;

export async function sendDrafts(): Promise<void> {
  const gen = connRef.connectGeneration;
  if (sendingDraftsGen === gen) return;
  const candidates = ui.get().drafts.filter((d) => d.body.trim());
  if (!candidates.length) return;
  if (draftBodyTimer) {
    clearTimeout(draftBodyTimer);
    draftBodyTimer = null;
  }
  sendingDraftsGen = gen;
  try {
    const syncResults = await Promise.allSettled(candidates.map((d) => syncDraft(d.id, gen)));
    if (gen !== connRef.connectGeneration) return;
    const failed = syncResults.find(
      (r): r is PromiseRejectedResult => r.status === "rejected" && !isMissingRoute(r.reason),
    );
    if (failed) {
      notify(`Could not save review draft: ${errorText(failed.reason)}`, "error");
      return;
    }
    const drafts = ui
      .get()
      .drafts.filter((d) => candidates.some((c) => c.id === d.id) && d.body.trim());
    if (!drafts.length) return;
    const snapshot = new Map(drafts.map((d) => [d.id, d.body]));
    const target = currentOwner();
    const out = await attempt("Send review failed", () =>
      api().sendReview(drafts, target, { async: true }),
    );
    if (!out || gen !== connRef.connectGeneration) return;
    const acked = new Set(out.sentDraftIds);
    ui.set((s) => ({
      drafts: s.drafts.filter((d) => !(acked.has(d.id) && snapshot.get(d.id) === d.body)),
    }));
    data.set((s) => ({ artifactsRev: s.artifactsRev + 1 }));
    const where = out.fallbackToMain ? " (Branch closed, sent to Main)" : "";
    const remaining = drafts.length - out.sentDraftIds.length;
    if (remaining > 0) {
      notify(
        `Sent ${out.sentDraftIds.length} of ${drafts.length} review notes${where}; ${remaining} unsent`,
        "error",
      );
    } else {
      notify(`Sent ${out.sentCount} review ${out.sentCount === 1 ? "note" : "notes"}${where}`);
    }
  } finally {
    if (sendingDraftsGen === gen) {
      sendingDraftsGen = null;
    }
  }
}

export async function setQueuePaused(paused: boolean): Promise<void> {
  const gen = connRef.connectGeneration;
  const ok = await attempt("Queue update failed", () => api().setQueuePaused(paused));
  if (ok !== undefined && gen === connRef.connectGeneration) await refreshTasks(gen);
}

// ----- Five-Concept Navigation & Projects --------------------------------------------------

export function setMainSurface(surface: "main" | "library" | "wiki"): void {
  ui.set({ mainSurface: surface });
}

export function setMainViewMode(mode: "chat" | "ledger"): void {
  ui.set({ mainSurface: "main", mainViewMode: mode });
}

export async function markProjectQuietRead(topicId: string): Promise<void> {
  const gen = connRef.connectGeneration;
  const target = data.get().topics.find((t) => t.id === topicId);
  const prevCount = target?.unreadQuietCount ?? 0;
  if (!target || prevCount <= 0) return;
  data.set((s) => ({
    topics: s.topics.map((t) => (t.id === topicId ? { ...t, unreadQuietCount: 0 } : t)),
  }));
  try {
    await api().markTopicQuietRead(topicId);
  } catch (err) {
    if (gen !== connRef.connectGeneration) return;
    data.set((s) => ({
      topics: s.topics.map((t) => (t.id === topicId ? { ...t, unreadQuietCount: prevCount } : t)),
    }));
    notify(`Could not mark quiet updates read: ${errorText(err)}`, "error");
  }
}

export function focusProject(topicId: string | null): void {
  if (topicId === null) {
    ui.set({ mainSurface: "main", topicFilter: null, topicFilters: [] });
    return;
  }
  ui.set({ mainSurface: "main", topicFilter: topicId, topicFilters: [topicId] });
  void markProjectQuietRead(topicId);
}

export function toggleSeam(seamKey: string): void {
  ui.set((s) => ({
    expandedSeams: {
      ...s.expandedSeams,
      [seamKey]: !s.expandedSeams[seamKey],
    },
  }));
}

export async function createProject(input: {
  title: string;
  summary?: string;
  standingBar?: string;
  status?: string;
  priority?: number;
  checkIntervalMinutes?: number | null;
  ownershipMode?: "pairing" | "delegated";
}): Promise<boolean> {
  const title = input.title.trim();
  if (!title) return false;
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not create project", () =>
    api().createTopic({
      title,
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
      ...(input.standingBar?.trim() ? { standingBar: input.standingBar.trim() } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.checkIntervalMinutes !== undefined
        ? { checkIntervalMinutes: input.checkIntervalMinutes }
        : {}),
      ownershipMode: input.ownershipMode ?? "pairing",
    }),
  );
  if (!res || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({
    topics: [res.topic, ...s.topics.filter((t) => t.id !== res.topic.id)],
  }));
  scheduleStatusBoardRefresh();
  notify(`Created project: ${res.topic.title}`);
  return true;
}

export async function updateProject(
  id: string,
  patch: {
    title?: string;
    status?: string;
    priority?: number;
    ownershipMode?: "pairing" | "delegated";
    delegationState?: "moving" | "waiting_on_you" | "healthy" | "stalled" | "done";
    standingBar?: string | null;
    checkIntervalMinutes?: number | null;
    summary?: string;
    nextAction?: string | null;
  },
): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const monoSeq = claimMonologueStatusSeq();
  const res = await attempt("Could not update project", () => api().patchTopic(id, patch));
  if (!res || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({
    topics: s.topics.map((t) => (t.id === id ? { ...t, ...res.topic } : t)),
  }));
  applyMonologueEnabledIfLatest(gen, monoSeq, res.monologueEnabled);
  scheduleStatusBoardRefresh();
  if (res.monologueWarning) {
    notify(res.monologueWarning);
  }
  return true;
}

export async function mergeProjects(sourceId: string, targetId: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const res = await attempt("Could not merge projects", () =>
    api().mergeTopics(sourceId, targetId),
  );
  if (!res || gen !== connRef.connectGeneration) return false;
  data.set((s) => ({
    topics: s.topics
      .filter((t) => t.id !== sourceId)
      .map((t) => (t.id === targetId ? { ...t, ...res.topic } : t)),
  }));
  focusProject(targetId);
  scheduleStatusBoardRefresh();
  notify(`Merged into ${res.topic.title}`);
  return true;
}

export async function triggerWikiCullAudit(reason?: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const res = await attempt("Wiki cull audit failed", () => api().triggerWikiCull(reason));
  if (!res || gen !== connRef.connectGeneration) return false;
  await refreshWikiCullBatches(gen);
  notify("Started wiki cull audit");
  return true;
}

const LEGACY_CULL_QUESTION_PREFIX_RE =
  /^Wiki cull audit ready for review \((cull_[A-Za-z0-9]{10,})\):/;

function removeLinkedCullApprovals(batchId: string, decisionLabel: string): void {
  const settledAt = new Date().toISOString();
  const s = data.get();
  const matchedIds = s.approvals
    .filter((a) => {
      if (a.source !== "ask_human") return false;
      const req = a.request ?? {};
      if (req.kind !== "user_question") return false;
      const meta =
        req.metadata && typeof req.metadata === "object" && !Array.isArray(req.metadata)
          ? (req.metadata as Record<string, unknown>)
          : undefined;
      if (meta?.kind === "wiki_cull_review" && meta.cullBatchId === batchId) return true;
      const question = typeof req.question === "string" ? req.question.trim() : "";
      const match = LEGACY_CULL_QUESTION_PREFIX_RE.exec(question);
      return match?.[1] === batchId;
    })
    .map((a) => a.id);
  if (matchedIds.length === 0) return;
  const matchedSet = new Set(matchedIds);
  const nextOptimistic = { ...s.optimisticApprovals };
  for (const id of matchedIds) {
    nextOptimistic[id] = { decisionLabel, settledAt };
  }
  data.set({
    approvals: s.approvals.filter((a) => !matchedSet.has(a.id)),
    optimisticApprovals: nextOptimistic,
  });
}

export function clearPendingWikiCullBatchId(): void {
  data.set({ pendingWikiCullBatchId: null });
}

export async function applyWikiCullBatch(batchId: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const res = await attempt("Apply wiki cull failed", () => api().applyWikiCullBatch(batchId));
  if (!res || gen !== connRef.connectGeneration) return false;
  removeLinkedCullApprovals(batchId, "Applied");
  await refreshWikiCullBatches(gen);
  if (gen !== connRef.connectGeneration) return false;
  scheduleAttentionRefresh();
  const deleted = res.deletedPaths.length;
  if (deleted > 0) {
    notify(`Applied wiki cull (${deleted} ${deleted === 1 ? "page" : "pages"} deleted)`);
  } else {
    notify("Marked wiki cull batch reviewed (no automatic deletions)");
  }
  return true;
}

export async function dismissWikiCullBatch(batchId: string): Promise<boolean> {
  const gen = connRef.connectGeneration;
  const res = await attempt("Dismiss wiki cull failed", () => api().dismissWikiCullBatch(batchId));
  if (!res || gen !== connRef.connectGeneration) return false;
  removeLinkedCullApprovals(batchId, "Dismissed");
  await refreshWikiCullBatches(gen);
  if (gen !== connRef.connectGeneration) return false;
  scheduleAttentionRefresh();
  notify("Dismissed wiki cull batch");
  return true;
}

export type CommandOpenTarget =
  | {
      readonly kind: "view";
      readonly extensionId: string;
      readonly id: string;
      readonly title: string;
    }
  | {
      readonly kind: "panel";
      readonly extensionId: string;
      readonly id: string;
      readonly title: string;
    };

/**
 * Resolves a validated open target from an `ExtensionCommandResult`.
 * Only honors `openView` when the command succeeded AND `(extensionId, viewId)`
 * matches a loaded, enabled extension view or panel.
 */
export function resolveCommandOpenTarget(
  res: ExtensionCommandResult,
  extensions: readonly ExtensionManifest[],
): CommandOpenTarget | null {
  if (res.ok !== true) return null;
  const req = res.openView;
  if (!req?.extensionId || !req?.viewId) return null;
  const ext = extensions.find(
    (e) => e.id === req.extensionId && e.loaded !== false && e.enabled !== false,
  );
  if (!ext) return null;
  const view = (ext.views ?? []).find((v) => v.id === req.viewId);
  if (view) {
    return { kind: "view", extensionId: ext.id, id: view.id, title: view.title };
  }
  const panel = (ext.panels ?? []).find((p) => p.id === req.viewId);
  if (panel) {
    return { kind: "panel", extensionId: ext.id, id: panel.id, title: panel.title };
  }
  return null;
}

export async function runExtensionCommand(
  extId: string,
  cmdName: string,
  args: string[] = [],
): Promise<boolean> {
  const gen = connRef.connectGeneration;
  try {
    const res = await api().extensionCommand(extId, cmdName, args);
    // Discard stale responses if the user switched servers while the command was in flight.
    if (gen !== connRef.connectGeneration) return false;
    if (res.output) {
      notify(res.output, res.ok ? "info" : "error");
    } else if (!res.ok) {
      notify(`Command /${cmdName.replace(/^\//, "")} failed`, "error");
    }
    const target = resolveCommandOpenTarget(res, data.get().extensions);
    if (target?.kind === "view") {
      openExtensionView(target.extensionId, target.id, target.title);
    } else if (target?.kind === "panel") {
      openExtensionPanel(target.extensionId, target.id, target.title);
    }
    return res.ok;
  } catch (err) {
    if (gen !== connRef.connectGeneration) return false;
    notify(err instanceof Error ? err.message : String(err), "error");
    return false;
  }
}

// ----- layout -------------------------------------------------------------------------------
