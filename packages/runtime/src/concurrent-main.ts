import type { ActiveSegment, LedgerEntry, LedgerStore } from "@pitchfork/core";

export const MAX_PENDING_CONCURRENT_MERGES = 20;

export interface ConcurrentMainForkState {
  readonly turnId: string;
  readonly providerId: string;
  active?: ActiveSegment;
  interrupted: boolean;
}

export interface PendingConcurrentMerge {
  readonly userSeq: number;
  readonly userText: string;
  readonly replySeq?: number;
  readonly replySummary: string;
  readonly actions: readonly string[];
}

export function trimConcurrentLine(raw: string, max: number): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

/**
 * Tracks active concurrent Main forks and buffers compact merge summaries
 * absorbed on Primary Main's next turn. Handles overflow markers, error
 * reply sequence tracking, and crash-restart recovery from the ledger.
 */
export class ConcurrentMainTracker {
  readonly #activeForks = new Map<string, ConcurrentMainForkState>();
  readonly #pendingMerges: PendingConcurrentMerge[] = [];
  readonly #maxPendingMerges: number;
  #omittedCount = 0;

  constructor(maxPendingMerges = MAX_PENDING_CONCURRENT_MERGES) {
    this.#maxPendingMerges = Math.max(1, maxPendingMerges);
  }

  registerFork(turnId: string, state: ConcurrentMainForkState): void {
    this.#activeForks.set(turnId, state);
  }

  unregisterFork(turnId: string): void {
    this.#activeForks.delete(turnId);
  }

  getActiveForks(): ConcurrentMainForkState[] {
    return Array.from(this.#activeForks.values());
  }

  get activeForkCount(): number {
    return this.#activeForks.size;
  }

  clearActiveForks(): void {
    this.#activeForks.clear();
  }

  get pendingCount(): number {
    return this.#pendingMerges.length;
  }

  get omittedCount(): number {
    return this.#omittedCount;
  }

  recordMerge(entry: PendingConcurrentMerge): void {
    this.#pendingMerges.push(entry);
    if (this.#pendingMerges.length > this.#maxPendingMerges) {
      const overflow = this.#pendingMerges.length - this.#maxPendingMerges;
      this.#pendingMerges.splice(0, overflow);
      this.#omittedCount += overflow;
    }
  }

  /**
   * Formats and drains all buffered concurrent Main exchanges (including an
   * overflow marker when older exchanges were evicted) into a prompt prefix.
   */
  consumePendingPrefix(): string {
    if (this.#pendingMerges.length === 0 && this.#omittedCount === 0) {
      return "";
    }
    const omitted = this.#omittedCount;
    this.#omittedCount = 0;
    const merges = this.#pendingMerges.splice(0, this.#pendingMerges.length);
    const lines: string[] = [];
    if (omitted > 0) {
      lines.push(`[${omitted} earlier concurrent exchange${omitted === 1 ? "" : "s"} omitted]`);
    }
    for (const m of merges) {
      const actionSuffix = m.actions.length > 0 ? ` (actions: ${m.actions.join(", ")})` : "";
      const replyLabel = m.replySeq !== undefined ? `#${m.replySeq}` : "pending";
      lines.push(
        `- User (#${m.userSeq}): ${m.userText}`,
        `- Concurrent Main reply (${replyLabel})${actionSuffix}: ${m.replySummary}`,
      );
    }
    return `[Merged concurrent Main exchange(s) while you were busy:\n${lines.join("\n")}\n]\n\n`;
  }

  /**
   * Recovers recent unmerged concurrent Main replies from the immutable ledger
   * if `fkd` restarted mid-turn before Primary Main absorbed them.
   *
   * Detects assistant message entries that carry `replies_to` references (or
   * `replyToEntryId`) targeting a human message that overlapped another human
   * message on Main (unanswered or answered after the concurrent reply) and have
   * not yet been followed by a newer completed non-concurrent Main exchange.
   */
  recoverFromLedger(ledger: LedgerStore, lookbackLimit = 80): number {
    const entries = ledger.readTail(lookbackLimit);
    if (entries.length === 0) return 0;

    const messagesById = new Map<string, Extract<LedgerEntry, { readonly kind: "message" }>>();
    const messageEntries: Extract<LedgerEntry, { readonly kind: "message" }>[] = [];
    for (const entry of entries) {
      if (entry.kind === "message") {
        messagesById.set(entry.id, entry);
        messageEntries.push(entry);
      }
    }

    const replySeqByHumanId = new Map<string, number>();
    for (const msg of messageEntries) {
      if (msg.role !== "assistant") continue;
      const targetId = extractReplyTargetId(msg);
      if (targetId && !replySeqByHumanId.has(targetId)) {
        replySeqByHumanId.set(targetId, msg.seq);
      }
    }

    // Track human messages that are still open (either unanswered or answered later).
    const existingUserSeqs = new Set(this.#pendingMerges.map((m) => m.userSeq));
    const recovered: PendingConcurrentMerge[] = [];

    for (const msg of messageEntries) {
      if (msg.role !== "assistant") continue;
      const targetId = extractReplyTargetId(msg);
      if (!targetId) continue;
      const human = messagesById.get(targetId);
      if (!human || human.role !== "human") continue;
      if (existingUserSeqs.has(human.seq)) continue;

      // Did an earlier human message overlap this exchange?
      const overlappedEarlierHuman = messageEntries.some((other) => {
        if (other.role !== "human" || other.seq >= human.seq) return false;
        const otherReplySeq = replySeqByHumanId.get(other.id);
        // Unanswered (crashed mid-turn) or answered after this concurrent reply finished.
        return otherReplySeq === undefined || otherReplySeq > msg.seq;
      });
      if (!overlappedEarlierHuman) continue;

      // If a brand-new standalone sequential exchange already happened AFTER this
      // concurrent reply, Primary Main has already run again and absorbed it.
      const absorbedByLaterTurn = messageEntries.some((laterHuman) => {
        if (laterHuman.role !== "human" || laterHuman.seq <= msg.seq) return false;
        const laterReplySeq = replySeqByHumanId.get(laterHuman.id);
        return laterReplySeq !== undefined;
      });
      if (absorbedByLaterTurn) continue;

      recovered.push({
        userSeq: human.seq,
        userText: trimConcurrentLine(human.text, 240),
        replySeq: msg.seq,
        replySummary: trimConcurrentLine(msg.text || "[completed]", 400),
        actions: [],
      });
      existingUserSeqs.add(human.seq);
    }

    for (const item of recovered) {
      this.recordMerge(item);
    }
    return recovered.length;
  }
}

function extractReplyTargetId(
  msg: Extract<LedgerEntry, { readonly kind: "message" }>,
): string | undefined {
  const fromRef = msg.refs?.find((ref) => ref.relation === "replies_to")?.target;
  if (fromRef) return fromRef;
  const legacy = (msg as { readonly replyToEntryId?: unknown }).replyToEntryId;
  return typeof legacy === "string" && legacy.trim().length > 0 ? legacy.trim() : undefined;
}
