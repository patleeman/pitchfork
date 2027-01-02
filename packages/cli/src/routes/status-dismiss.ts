import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AttentionItem,
  CanonicalInboxItem,
  InboxReplyAction,
  InboxReplyResult,
  ThreadId,
} from "@pitchfork/core";
import { isApprovalId, isProposalId, isThreadId } from "@pitchfork/core";
import { changeInbox } from "../attention-compat.js";
import { tasksStoreFor } from "../extensions/tasks.js";
import type { RouteContext } from "./context.js";
import { HttpApiError, readJsonBody, sendJson } from "./context.js";

const inFlightInboxReplies = new WeakMap<object, Set<string>>();

function claimInFlightReply(runtime: object, id: string): boolean {
  let set = inFlightInboxReplies.get(runtime);
  if (!set) {
    set = new Set<string>();
    inFlightInboxReplies.set(runtime, set);
  }
  if (set.has(id)) return false;
  set.add(id);
  return true;
}

function releaseInFlightReply(runtime: object, id: string): void {
  inFlightInboxReplies.get(runtime)?.delete(id);
}

function readMetaString(payload: Record<string, unknown>, key: string): string | undefined {
  const direct = payload[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const meta = payload["meta"];
  if (meta && typeof meta === "object") {
    const nested = (meta as Record<string, unknown>)[key];
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return undefined;
}

export interface DismissStepFailure {
  readonly step: string;
  readonly code: string;
  readonly message: string;
}

export interface DismissStatusResult {
  readonly item: ReturnType<typeof changeInbox> | null;
  readonly settled: string[];
  readonly failed: DismissStepFailure[];
}

function sanitizeStepError(err: unknown): { code: string; message: string } {
  if (err instanceof HttpApiError) {
    return {
      code:
        err.code ??
        (err.status === 404 ? "NOT_FOUND" : err.status === 409 ? "CONFLICT" : "STEP_FAILED"),
      message: err.message.split("\n")[0]?.slice(0, 240) || "Step failed",
    };
  }
  const raw = err instanceof Error ? err.message : "Step failed";
  const firstLine = raw.split("\n")[0]?.trim().slice(0, 240) || "Step failed";
  const lower = firstLine.toLowerCase();
  let code = "STEP_FAILED";
  if (lower.includes("not found") || lower.includes("unknown")) code = "NOT_FOUND";
  else if (
    lower.includes("already") ||
    lower.includes("conflict") ||
    lower.includes("cannot mutate")
  ) {
    code = "CONFLICT";
  } else if (lower.includes("invalid")) code = "INVALID_STATE";
  return { code, message: firstLine };
}

export async function dismissStatusTarget(
  ctx: Pick<RouteContext, "runtime" | "extensions">,
  input: {
    itemId?: string | undefined;
    inboxId?: string | undefined;
    approvalId?: string | undefined;
    proposalId?: string | undefined;
    threadId?: string | undefined;
    taskId?: string | undefined;
  },
): Promise<DismissStatusResult> {
  const { runtime } = ctx;
  const store = runtime.store;

  let inboxId = input.inboxId?.trim() || undefined;
  let approvalId = input.approvalId?.trim() || undefined;
  let proposalId = input.proposalId?.trim() || undefined;
  let threadId = input.threadId?.trim() || undefined;
  let taskId = input.taskId?.trim() || undefined;
  const proposalIds = new Set<string>();

  const rawItemId = input.itemId?.trim() || "";
  if (rawItemId.startsWith("approval:")) {
    approvalId ??= rawItemId.slice("approval:".length);
  } else if (rawItemId.startsWith("proposal:")) {
    proposalId ??= rawItemId.slice("proposal:".length);
  } else if (rawItemId.startsWith("task:")) {
    taskId ??= rawItemId.slice("task:".length);
  } else if (rawItemId.startsWith("alert:")) {
    inboxId ??= rawItemId.slice("alert:".length);
  } else if (rawItemId.startsWith("thread:")) {
    threadId ??= rawItemId.slice("thread:".length);
  } else if (rawItemId.startsWith("worker:")) {
    threadId ??= rawItemId.slice("worker:".length);
  } else if (rawItemId.startsWith("branch:")) {
    threadId ??= rawItemId.slice("branch:".length);
  }

  const settled: string[] = [];
  const failed: DismissStepFailure[] = [];
  const settledSourceIds = new Set<string>();
  let dismissedInboxItem: ReturnType<typeof changeInbox> | null = null;

  const recordFailure = (step: string, err: unknown) => {
    const sanitized = sanitizeStepError(err);
    failed.push({ step, code: sanitized.code, message: sanitized.message });
  };

  // Inspect and dismiss matching unified attention_items row first (if present),
  // falling back cleanly to legacy inbox_items rows for backward compatibility.
  // Never inherit `threadId` from an attention item or silently discard a live thread!
  if (inboxId) {
    try {
      const existingAttention = store.ledger.getAttentionItem(inboxId);
      if (existingAttention) {
        if (existingAttention.status === "open") {
          if (existingAttention.kind === "approval") {
            await runtime.resolveAttention(existingAttention.id, "denied", {
              decision: "deny",
              reason: "Dismissed",
              actor: "human",
              method: "dismiss",
            });
          } else if (existingAttention.kind === "decision") {
            await runtime.resolveAttention(existingAttention.id, "answered", {
              text: "Dismissed",
              actor: "human",
              method: "dismiss",
            });
          } else if (existingAttention.kind === "secret") {
            await runtime.resolveAttention(existingAttention.id, "cancelled", {
              actor: "human",
              method: "dismiss",
            });
          } else {
            await runtime.ackAttention(existingAttention.id, {
              actor: "human",
              method: "dismiss",
            });
          }
        }
        settled.push(`attention:${existingAttention.id}`);
        runtime.inboxChanged();
        runtime.emitStatusBoardUpdated();
        return { item: dismissedInboxItem, settled, failed };
      }
    } catch (err) {
      recordFailure(`attention:${inboxId}`, err);
      runtime.emitStatusBoardUpdated();
      return { item: dismissedInboxItem, settled, failed };
    }
    try {
      const existingInbox = store.ledger.getInboxItem(inboxId);
      if (existingInbox) {
        const payload = existingInbox.payload ?? {};
        if (existingInbox.sourceKind === "ask_human" || existingInbox.sourceKind === "approval") {
          approvalId ??= existingInbox.sourceId;
        } else if (existingInbox.sourceKind === "wiki_proposal") {
          proposalId ??= existingInbox.sourceId;
        } else if (existingInbox.sourceKind === "wiki") {
          const rawIds = payload["proposalIds"];
          if (Array.isArray(rawIds)) {
            for (const pid of rawIds) {
              if (typeof pid === "string" && pid.trim()) proposalIds.add(pid.trim());
            }
          }
        } else if (existingInbox.sourceKind === "task") {
          taskId ??= existingInbox.sourceId;
        } else if (existingInbox.sourceKind === "thread") {
          threadId ??= existingInbox.sourceId;
        } else {
          const refId = typeof payload["refId"] === "string" ? payload["refId"].trim() : "";
          if (!threadId && refId && isThreadId(refId)) {
            const maybeThread = store.ledger.getThread(refId);
            if (
              maybeThread &&
              (maybeThread.status === "failed" ||
                maybeThread.status === "waiting_human" ||
                maybeThread.status === "ready_to_land")
            ) {
              threadId = refId;
            }
          }
        }
        if (existingInbox.status !== "dismissed" && existingInbox.status !== "resolved") {
          dismissedInboxItem = changeInbox(runtime, inboxId, "dismissed");
          settled.push(`inbox:${inboxId}`);
        } else {
          dismissedInboxItem = existingInbox;
        }
      }
    } catch (err) {
      recordFailure(`inbox:${inboxId}`, err);
    }
  }

  if (proposalId) proposalIds.add(proposalId);

  // 1. Settle pending approval or ask_human question cleanly.
  if (approvalId && isApprovalId(approvalId)) {
    try {
      const approval = store.ledger.getApproval(approvalId);
      if (approval && approval.status === "pending") {
        const isQuestion =
          approval.source === "ask_human" || approval.request["kind"] === "user_question";
        await runtime.resolveInteraction(
          approvalId,
          isQuestion
            ? { kind: "user_question", answers: ["Dismissed"], freeText: "Dismissed" }
            : { kind: "approval", decision: "deny", reason: "Dismissed" },
        );
        settled.push(`approval:${approvalId}`);
        settledSourceIds.add(approvalId);
      }
    } catch (err) {
      recordFailure(`approval:${approvalId}`, err);
    }
  }

  // 2. Reject any pending wiki proposals.
  for (const pid of proposalIds) {
    if (!isProposalId(pid)) continue;
    try {
      const proposal = store.ledger.getWikiProposal(pid);
      if (proposal && proposal.status === "pending") {
        runtime.rejectWikiProposal(pid, "Dismissed");
        settled.push(`proposal:${pid}`);
        settledSourceIds.add(pid);
      }
    } catch (err) {
      recordFailure(`proposal:${pid}`, err);
    }
  }

  // 3. Settle attention-state threads (acknowledge automation ready_to_land, discard others).
  if (threadId && isThreadId(threadId)) {
    try {
      const thread = store.ledger.getThread(threadId);
      if (thread) {
        const caller = {
          ownerId: "main" as const,
          role: "supervisor" as const,
          ownedWikiScopes: ["/"],
        };
        if (thread.status === "ready_to_land" && thread.origin === "automation") {
          await runtime.acknowledgeAutomationThread(threadId, "Dismissed / acknowledged");
          settled.push(`thread:${threadId}`);
          settledSourceIds.add(threadId);
        } else if (
          thread.status === "failed" ||
          thread.status === "waiting_human" ||
          thread.status === "ready_to_land"
        ) {
          await runtime.discardThread(caller, threadId, "Dismissed by user");
          settled.push(`thread:${threadId}`);
          settledSourceIds.add(threadId);
        }
      }
    } catch (err) {
      recordFailure(`thread:${threadId}`, err);
    }
  }

  // 4. Dismiss a queued composer message cleanly if present.
  if (taskId) {
    try {
      const tasksHandle = tasksStoreFor(runtime);
      const removed = tasksHandle?.deleteQueuedMessage(taskId);
      if (removed?.ok) {
        settled.push(`task:${taskId}`);
        settledSourceIds.add(taskId);
      }
    } catch (err) {
      recordFailure(`task:${taskId}`, err);
    }
  }

  // 5. Dismiss any remaining open canonical Inbox rows matching settled sources.
  if (settledSourceIds.size > 0 || (rawItemId && !dismissedInboxItem)) {
    try {
      const openRows = store.ledger.listInboxItems({
        ownerId: "main",
        statuses: ["queued", "presented", "snoozed"],
      });
      for (const row of openRows) {
        if (row.id === inboxId) continue;
        const payloadIds = Array.isArray(row.payload?.["proposalIds"])
          ? row.payload["proposalIds"].filter((x): x is string => typeof x === "string")
          : [];
        const refId = typeof row.payload?.["refId"] === "string" ? row.payload["refId"] : undefined;
        const matches =
          settledSourceIds.has(row.sourceId) ||
          (refId !== undefined && settledSourceIds.has(refId)) ||
          payloadIds.some((pid) => settledSourceIds.has(pid));
        if (matches) {
          try {
            changeInbox(runtime, row.id, "dismissed");
            settled.push(`inbox:${row.id}`);
          } catch (err) {
            recordFailure(`inbox:${row.id}`, err);
          }
        }
      }
    } catch (err) {
      recordFailure("inbox:sweep", err);
    }
  }

  runtime.emitStatusBoardUpdated();
  return { item: dismissedInboxItem, settled, failed };
}

function attentionToLegacyReplyItem(item: AttentionItem): CanonicalInboxItem {
  const priority: CanonicalInboxItem["priority"] =
    item.urgent || item.kind === "approval"
      ? 10
      : item.kind === "decision" || item.source === "tasks"
        ? 20
        : 40;
  return {
    id: item.id,
    sourceKind: item.kind === "approval" ? "approval" : item.source,
    sourceId:
      item.source === "tasks" && item.dedupeKey?.startsWith("task:")
        ? item.dedupeKey.slice("task:".length)
        : (item.legacyRef ?? item.id),
    sourceVersion: item.updatedAt,
    ownerId: item.threadKey,
    priority,
    wakeTier: item.urgent ? ("urgent" as const) : ("batched" as const),
    replyTier:
      item.blocking || item.kind === "approval" || item.kind === "decision"
        ? ("needs_reply" as const)
        : ("brief_update" as const),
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
    status: item.status === "open" ? ("queued" as const) : ("resolved" as const),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.resolvedAt ? { resolvedAt: item.resolvedAt, repliedAt: item.resolvedAt } : {}),
  };
}

export async function handleStatusDismissRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "POST" && pathname === "/api/v1/status/dismiss") {
    const body = await readJsonBody(req);
    const str = (key: string) =>
      typeof body[key] === "string" && body[key].trim() ? body[key].trim() : undefined;
    const result = await dismissStatusTarget(ctx, {
      itemId: str("itemId"),
      inboxId: str("inboxId"),
      approvalId: str("approvalId"),
      proposalId: str("proposalId"),
      threadId: str("threadId"),
      taskId: str("taskId"),
    });
    const ok = result.failed.length === 0;
    sendJson(res, ok ? 200 : 207, { ok, ...result });
    return true;
  }

  const inboxReplyMatch = /^\/api\/v1\/inbox\/([^/]+)\/reply$/.exec(pathname);
  if (method === "POST" && inboxReplyMatch) {
    const id = decodeURIComponent(inboxReplyMatch[1]!);
    const body = await readJsonBody(req);
    const rawText = typeof body["text"] === "string" ? body["text"].trim() : "";
    const rawAction = body["action"];
    const action: InboxReplyAction =
      rawAction === "approve" || rawAction === "deny" || rawAction === "done" ? rawAction : "reply";
    if (action === "reply" && !rawText) {
      throw new HttpApiError(400, "text is required for reply action");
    }

    const store = ctx.runtime.store;
    const existingAttention = store.ledger.getAttentionItem(id);
    if (existingAttention) {
      if (existingAttention.kind === "approval" && action !== "approve" && action !== "deny") {
        throw new HttpApiError(
          400,
          "Approvals require explicit action: 'approve' or 'deny'.",
          "EXPLICIT_APPROVAL_ACTION_REQUIRED",
        );
      }
      if (existingAttention.kind === "secret") {
        throw new HttpApiError(
          400,
          "Secret requests must be fulfilled via /api/v1/attention/:id/secret.",
          "SECRET_ENDPOINT_REQUIRED",
        );
      }
      if (
        (existingAttention.kind === "decision" || existingAttention.kind === "notice") &&
        (action === "approve" || action === "deny")
      ) {
        throw new HttpApiError(
          400,
          `${existingAttention.kind === "decision" ? "Decision" : "Notice"} items accept 'reply' or 'done', not '${action}'.`,
          existingAttention.kind === "decision"
            ? "INVALID_ACTION_FOR_DECISION"
            : "INVALID_ACTION_FOR_NOTICE",
        );
      }
      if (existingAttention.status !== "open") {
        throw new HttpApiError(409, "Inbox item already handled", "CONFLICT");
      }
      if (!claimInFlightReply(ctx.runtime, id)) {
        throw new HttpApiError(409, "Reply already in flight for this Inbox item", "CONFLICT");
      }
      let route: InboxReplyResult["route"] = "done";
      let entrySeq: number | undefined;
      let resolved: AttentionItem;
      try {
        if (existingAttention.kind === "approval") {
          const decision = action === "approve" ? "allow" : "deny";
          resolved = await ctx.runtime.approveAttention(id, {
            decision,
            reason: rawText || (decision === "allow" ? "Approved in Inbox" : "Denied in Inbox"),
          });
          route = "approval";
        } else if (existingAttention.kind === "decision") {
          resolved = await ctx.runtime.answerAttention(id, {
            text: rawText || "Done",
            actor: "human",
            method: action === "done" ? "done" : "reply",
          });
          route = "ask_human";
        } else {
          resolved = await ctx.runtime.ackAttention(id, {
            actor: "human",
            method: action === "done" ? "done" : "reply",
          });
          if (rawText) {
            const humanEntry = ctx.runtime.appendMainHumanEntry(
              `[Re: ${existingAttention.title}] ${rawText}`,
              existingAttention.topicId ? { topicId: existingAttention.topicId } : undefined,
            );
            entrySeq = humanEntry.seq;
            route = "main";
          } else {
            route = "done";
          }
        }
      } catch (err) {
        if (err instanceof HttpApiError) throw err;
        const sanitized = sanitizeStepError(err);
        throw new HttpApiError(
          sanitized.code === "CONFLICT" ? 409 : 400,
          sanitized.message,
          sanitized.code,
        );
      } finally {
        releaseInFlightReply(ctx.runtime, id);
      }
      const nowIso = new Date().toISOString();
      if (typeof ctx.runtime.recordHumanActivity === "function") {
        ctx.runtime.recordHumanActivity({
          at: nowIso,
          ...(entrySeq !== undefined ? { seq: entrySeq } : {}),
        });
      }
      ctx.runtime.inboxChanged();
      ctx.runtime.emitStatusBoardUpdated();
      const result: InboxReplyResult = {
        ok: true,
        item: attentionToLegacyReplyItem(resolved),
        route,
        ...(entrySeq !== undefined ? { entrySeq } : {}),
      };
      sendJson(res, 200, result);
      return true;
    }

    const existing = store.ledger.getInboxItem(id);
    if (!existing || existing.ownerId !== "main") {
      throw new HttpApiError(404, "Unknown Inbox item", "NOT_FOUND");
    }

    // Defect 1: plain-text replies MUST NEVER implicitly grant approvals.
    if (existing.sourceKind === "approval" && action !== "approve" && action !== "deny") {
      throw new HttpApiError(
        400,
        "Approvals require explicit action: 'approve' or 'deny'.",
        "EXPLICIT_APPROVAL_ACTION_REQUIRED",
      );
    }

    // Defect 2: reject already-handled items and claim atomically before routing side effects.
    if (
      existing.status === "resolved" ||
      existing.status === "dismissed" ||
      existing.repliedAt !== undefined
    ) {
      throw new HttpApiError(409, "Inbox item already handled", "CONFLICT");
    }
    if (!claimInFlightReply(ctx.runtime, id)) {
      throw new HttpApiError(409, "Reply already in flight for this Inbox item", "CONFLICT");
    }

    const nowIso = new Date().toISOString();
    const payload = existing.payload ?? {};
    const topicId = readMetaString(payload, "topicId");
    const wpToken = readMetaString(payload, "waitpointTokenId");

    // Defect 2 (re-review): validate linked waitpoint TTL & status BEFORE any routing side effects.
    if (wpToken) {
      store.ledger.expireWaitpoints(nowIso);
      const wp = store.ledger.getWaitpoint(wpToken);
      if (!wp) {
        releaseInFlightReply(ctx.runtime, id);
        throw new HttpApiError(404, "Linked waitpoint not found", "NOT_FOUND");
      }
      if (wp.status === "expired") {
        releaseInFlightReply(ctx.runtime, id);
        throw new HttpApiError(410, "Linked waitpoint has expired", "WAITPOINT_EXPIRED");
      }
      if (wp.status !== "waiting") {
        releaseInFlightReply(ctx.runtime, id);
        throw new HttpApiError(409, "Linked waitpoint is already settled", "CONFLICT");
      }
    }

    let route: InboxReplyResult["route"] = "done";
    let entrySeq: number | undefined;
    let routedThreadId: ThreadId | undefined;
    let resolvedWaitpointTokenId: string | undefined;
    let updated: ReturnType<typeof store.ledger.recordInboxReply>;

    const resumeAndSteer = async (targetId: ThreadId, text: string): Promise<void> => {
      const thread = store.ledger.getThread(targetId);
      if (!thread) return;
      // Do NOT flip 'suspended' -> 'active' here: let `runtime.steerThread` enforce
      // concurrency capacity limits while the thread is still 'suspended'.
      if (text) {
        routedThreadId = targetId;
        await ctx.runtime.steerThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          targetId,
          text,
        );
      }
    };

    try {
      // 1. Route side effects FIRST while holding the atomic in-flight claim.
      if (action === "done" && !rawText) {
        route = "done";
      } else if (existing.sourceKind === "approval" && isApprovalId(existing.sourceId)) {
        const approval = store.ledger.getApproval(existing.sourceId);
        if (approval && approval.status === "pending") {
          const isApprove = action === "approve";
          await ctx.runtime.resolveInteraction(existing.sourceId, {
            kind: "approval",
            decision: isApprove ? "allow" : "deny",
            reason: rawText || (isApprove ? "Approved in Inbox" : "Denied in Inbox"),
          });
        }
        route = "approval";
      } else if (existing.sourceKind === "ask_human" && isApprovalId(existing.sourceId)) {
        const approval = store.ledger.getApproval(existing.sourceId);
        if (approval && approval.status === "pending") {
          const replyText = rawText || (action === "done" ? "Done" : "");
          await ctx.runtime.resolveInteraction(existing.sourceId, {
            kind: "user_question",
            answers: [replyText],
            freeText: replyText,
          });
        }
        route = "ask_human";
      } else if (existing.sourceKind === "thread" || existing.sourceKind === "worker") {
        const candidateRaw = isThreadId(existing.sourceId)
          ? existing.sourceId
          : readMetaString(payload, "threadId");
        const candidate =
          candidateRaw && isThreadId(candidateRaw) ? (candidateRaw as ThreadId) : undefined;
        if (candidate) {
          await resumeAndSteer(candidate, rawText);
          route = "thread";
        }
      } else if (existing.sourceKind === "task") {
        const tasksHandle = tasksStoreFor(ctx.runtime);
        if (tasksHandle && action === "done") {
          tasksHandle.deleteQueuedMessage(existing.sourceId);
        }
        if (rawText) {
          const humanEntry = ctx.runtime.appendMainHumanEntry(
            `[Re: ${existing.title}] ${rawText}`,
            topicId ? { topicId } : undefined,
          );
          entrySeq = humanEntry.seq;
        }
        route = "task";
      } else {
        // Defect 5: read breaker threadId from top-level payload OR payload.meta.threadId.
        const rawThreadCandidate = readMetaString(payload, "threadId");
        const threadCandidate =
          rawThreadCandidate && isThreadId(rawThreadCandidate)
            ? (rawThreadCandidate as ThreadId)
            : undefined;
        if (threadCandidate && existing.sourceKind === "breaker") {
          await resumeAndSteer(threadCandidate, rawText);
        }
        if (rawText) {
          const humanEntry = ctx.runtime.appendMainHumanEntry(
            `[Re: ${existing.title}] ${rawText}`,
            topicId ? { topicId } : undefined,
          );
          entrySeq = humanEntry.seq;
        }
        route = routedThreadId ? "thread" : "main";
      }

      // 2. Atomically resolve optional linked waitpoint AND settle Inbox reply in ONE SQLite transaction.
      const settled = store.ledger.settleInboxReplyAtomic({
        id,
        repliedAt: nowIso,
        ...(entrySeq !== undefined ? { repliedEntrySeq: entrySeq } : {}),
        ...(wpToken
          ? {
              waitpointTokenId: wpToken,
              waitpointPayload: { action, text: rawText, inboxId: id },
            }
          : {}),
      });
      updated = settled.item;
      if (settled.waitpoint) {
        resolvedWaitpointTokenId = settled.waitpoint.tokenId;
        if (route === "done" || route === "main") {
          route = "waitpoint";
        }
      }
    } catch (err) {
      if (err instanceof HttpApiError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("WAITPOINT_EXPIRED:")) {
        store.ledger.expireWaitpoints(nowIso);
        throw new HttpApiError(
          410,
          "Linked waitpoint expired before reply completed",
          "WAITPOINT_EXPIRED",
        );
      }
      if (msg.startsWith("WAITPOINT_NOT_FOUND:")) {
        throw new HttpApiError(404, "Linked waitpoint not found", "NOT_FOUND");
      }
      if (msg.startsWith("WAITPOINT_CONFLICT:")) {
        throw new HttpApiError(409, "Linked waitpoint is already settled", "CONFLICT");
      }
      if (/Active thread limit reached/i.test(msg)) {
        throw new HttpApiError(429, msg, "THREAD_CAPACITY_LIMIT");
      }
      const sanitized = sanitizeStepError(err);
      const status = sanitized.code === "CONFLICT" ? 409 : 400;
      throw new HttpApiError(status, sanitized.message, sanitized.code);
    } finally {
      releaseInFlightReply(ctx.runtime, id);
    }

    if (typeof ctx.runtime.recordHumanActivity === "function") {
      ctx.runtime.recordHumanActivity({
        at: nowIso,
        ...(entrySeq !== undefined ? { seq: entrySeq } : {}),
      });
    }
    ctx.runtime.inboxChanged();
    ctx.runtime.emitStatusBoardUpdated();
    const result: InboxReplyResult = {
      ok: true,
      item: updated,
      route,
      ...(entrySeq !== undefined ? { entrySeq } : {}),
      ...(routedThreadId !== undefined ? { threadId: routedThreadId } : {}),
      ...(resolvedWaitpointTokenId !== undefined ? { resolvedWaitpointTokenId } : {}),
    };
    sendJson(res, 200, result);
    return true;
  }

  const inboxAction = /^\/api\/v1\/inbox\/([^/]+)\/(snooze|dismiss|resolve)$/.exec(pathname);
  if (method === "POST" && inboxAction) {
    const body = await readJsonBody(req);
    const id = decodeURIComponent(inboxAction[1]!);
    const action = inboxAction[2]!;
    if (action === "dismiss") {
      const result = await dismissStatusTarget(ctx, { inboxId: id });
      if (!result.item && result.settled.length === 0 && result.failed.length === 0) {
        throw new HttpApiError(404, "Unknown Inbox item", "NOT_FOUND");
      }
      const ok = result.failed.length === 0;
      sendJson(res, ok ? 200 : 207, { ok, ...result });
      return true;
    }
    const existingAttention = ctx.runtime.store.ledger.getAttentionItem(id);
    if (existingAttention) {
      if (action === "snooze") {
        throw new HttpApiError(
          409,
          "Unified attention items do not support snoozing; acknowledge or answer instead.",
          "SNOOZE_UNSUPPORTED",
        );
      }
      if (existingAttention.kind === "approval" || existingAttention.kind === "secret") {
        throw new HttpApiError(
          400,
          `Cannot resolve '${existingAttention.kind}' item directly; use /reply with explicit action or /api/v1/attention/${id}/${existingAttention.kind === "approval" ? "approve" : "secret"}.`,
          "EXPLICIT_APPROVAL_ACTION_REQUIRED",
        );
      }
      try {
        const resolved =
          existingAttention.kind === "decision"
            ? await ctx.runtime.resolveAttention(id, "answered", {
                text: "Resolved",
                actor: "human",
                method: "resolve",
              })
            : await ctx.runtime.ackAttention(id, {
                actor: "human",
                method: "resolve",
              });
        ctx.runtime.inboxChanged();
        ctx.runtime.emitStatusBoardUpdated();
        sendJson(res, 200, { item: attentionToLegacyReplyItem(resolved) });
      } catch (err) {
        const sanitized = sanitizeStepError(err);
        throw new HttpApiError(
          sanitized.code === "NOT_FOUND" ? 404 : sanitized.code === "CONFLICT" ? 409 : 400,
          sanitized.message,
          sanitized.code,
        );
      }
      return true;
    }
    const status = action === "snooze" ? "snoozed" : "resolved";
    try {
      const item = changeInbox(
        ctx.runtime,
        id,
        status,
        typeof body["deferredUntil"] === "string" ? body["deferredUntil"] : undefined,
      );
      ctx.runtime.emitStatusBoardUpdated();
      sendJson(res, 200, { item });
    } catch (err) {
      const sanitized = sanitizeStepError(err);
      throw new HttpApiError(
        sanitized.code === "NOT_FOUND" ? 404 : 400,
        sanitized.message,
        sanitized.code,
      );
    }
    return true;
  }

  return false;
}
