import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AttentionId,
  type AttentionItem,
  type AttentionKind,
  type AttentionSecretMeta,
  type AttentionStatus,
  newThreadId,
  type ThreadId,
} from "@pitchfork/core";
import { type DataStore, openDataStore } from "@pitchfork/store";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * FV-3 deterministic Quint ITF trace replay against Pitchfork's REAL SQLite v16
 * `attention_items` store (`openDataStore`).
 *
 * Package DAG note: `@pitchfork/store` is layer 1 (below `@pitchfork/runtime`
 * layer 2, enforced by `scripts/check-repo.mjs`), so this test cannot import
 * `engine.ts` directly. Instead it drives real `SqliteLedgerStore` methods and
 * raw SQLite constraints while mirroring `engine.ts`'s resolution guard rules
 * (`applyReplyToAttention`, `ackAttention`, `answerAttention`,
 * `approveAttention`, `fulfillAttentionSecret`, `evaluateAttentionUrgency`).
 * End-to-end runtime `fulfillAttentionSecret` vault handling is covered in
 * `@pitchfork/cli`.
 *
 * Clock note: `vi.useFakeTimers({ toFake: ["Date"] })` aligns internal
 * `new Date().toISOString()` calls inside `updateAttentionItem` and
 * `cancelOpenBlockingAttentionForThread` to Quint's logical clock so exact
 * `createdAt`, `updatedAt`, and `resolvedAt` equality is verified on every step.
 */

const TRACE_PATH = path.resolve(
  import.meta.dirname,
  "../../../formal/traces/attention-queue.itf.json",
);
const BASE_EPOCH_MS = Date.UTC(2027, 0, 1, 0, 0, 0);
const HOUR_MS = 3_600_000;

const TERMINAL_STATUSES = new Set<AttentionStatus>([
  "answered",
  "acknowledged",
  "approved",
  "denied",
  "fulfilled",
  "cancelled",
  "expired",
]);

const ALLOWED_TERMINAL_BY_KIND: Record<AttentionKind, ReadonlySet<AttentionStatus>> = {
  approval: new Set(["approved", "denied", "cancelled", "expired"]),
  secret: new Set(["fulfilled", "cancelled", "expired"]),
  decision: new Set(["answered", "acknowledged", "cancelled", "expired"]),
  notice: new Set(["answered", "acknowledged", "cancelled", "expired"]),
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-attention-quint-"));
  tempDirs.push(dir);
  return dir;
}

function tickToIso(tick: number): string {
  return new Date(BASE_EPOCH_MS + tick * HOUR_MS).toISOString();
}

function itemIdFor(n: number): AttentionId {
  return `att_quint_${n}` as AttentionId;
}

function parseItfBigInt(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "object" && raw !== null && "#bigint" in raw) {
    return Number((raw as { "#bigint": string })["#bigint"]);
  }
  throw new Error(`Unexpected ITF integer: ${JSON.stringify(raw)}`);
}

interface ItfItem {
  readonly id: number;
  readonly kind: AttentionKind;
  readonly threadKey: "main" | "thr_1" | "thr_2";
  readonly blocking: boolean;
  readonly urgent: boolean;
  readonly dedupeKey: string;
  readonly legacyRef: string;
  readonly cooldownUntil: number;
  readonly expiresAt: number;
  readonly occurrenceCount: number;
  readonly status: AttentionStatus;
  readonly resolution: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number;
}

interface ItfLastOp {
  readonly op: string;
  readonly kind: string;
  readonly threadKey: string;
  readonly blocking: boolean;
  readonly urgent: boolean;
  readonly dedupeKey: string;
  readonly legacyRef: string;
  readonly cooldownTicks: number;
  readonly ttlTicks: number;
  readonly targetId: number;
  readonly decision: string;
  readonly resultId: number;
  readonly created: boolean;
  readonly deduped: boolean;
  readonly resolved: boolean;
}

interface ItfState {
  readonly items: Map<number, ItfItem>;
  readonly now: number;
  readonly lastSweptAt: number;
  readonly lastOp: ItfLastOp;
}

function parseItfItem(raw: Record<string, unknown>): ItfItem {
  return {
    id: parseItfBigInt(raw.id),
    kind: raw.kind as AttentionKind,
    threadKey: raw.threadKey as "main" | "thr_1" | "thr_2",
    blocking: Boolean(raw.blocking),
    urgent: Boolean(raw.urgent),
    dedupeKey: String(raw.dedupeKey),
    legacyRef: String(raw.legacyRef),
    cooldownUntil: parseItfBigInt(raw.cooldownUntil),
    expiresAt: parseItfBigInt(raw.expiresAt),
    occurrenceCount: parseItfBigInt(raw.occurrenceCount),
    status: raw.status as AttentionStatus,
    resolution: String(raw.resolution),
    createdAt: parseItfBigInt(raw.createdAt),
    updatedAt: parseItfBigInt(raw.updatedAt),
    resolvedAt: parseItfBigInt(raw.resolvedAt),
  };
}

function parseItfLastOp(raw: Record<string, unknown>): ItfLastOp {
  return {
    op: String(raw.op),
    kind: String(raw.kind),
    threadKey: String(raw.threadKey),
    blocking: Boolean(raw.blocking),
    urgent: Boolean(raw.urgent),
    dedupeKey: String(raw.dedupeKey),
    legacyRef: String(raw.legacyRef),
    cooldownTicks: parseItfBigInt(raw.cooldownTicks),
    ttlTicks: parseItfBigInt(raw.ttlTicks),
    targetId: parseItfBigInt(raw.targetId),
    decision: String(raw.decision),
    resultId: parseItfBigInt(raw.resultId),
    created: Boolean(raw.created),
    deduped: Boolean(raw.deduped),
    resolved: Boolean(raw.resolved),
  };
}

function loadItfTrace(filePath: string): ItfState[] {
  const doc = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
    states: Array<Record<string, unknown>>;
  };
  return doc.states.map((raw) => {
    const rawMap = raw.items as { "#map": Array<[unknown, Record<string, unknown>]> };
    const items = new Map<number, ItfItem>();
    for (const [k, v] of rawMap["#map"]) {
      const id = parseItfBigInt(k);
      items.set(id, parseItfItem(v));
    }
    return {
      items,
      now: parseItfBigInt(raw.now),
      lastSweptAt: parseItfBigInt(raw.lastSweptAt),
      lastOp: parseItfLastOp(raw.lastOp as Record<string, unknown>),
    };
  });
}

function seedChildThreads(store: DataStore): {
  readonly thr1: ThreadId;
  readonly thr2: ThreadId;
  readonly byKey: Map<"thr_1" | "thr_2", ThreadId>;
} {
  const make = (key: "thr_1" | "thr_2"): ThreadId => {
    const id = newThreadId();
    store.ledger.createThread({
      id,
      parentId: "main",
      forkRef: `entry_replay_${key}`,
      role: "worker",
      title: `Replay fixture ${key}`,
      goal: "Verify Quint FV-3 attention_items trace replay",
      status: "active",
      cwd: "/tmp",
      host: "local",
      wikiCommit: "0000000",
      wikiPaths: [],
      involvement: "hands-off",
      wakeTier: "batched",
      logPath: `threads/${id}.jsonl`,
    });
    return id;
  };
  const thr1 = make("thr_1");
  const thr2 = make("thr_2");
  return {
    thr1,
    thr2,
    byKey: new Map<"thr_1" | "thr_2", ThreadId>([
      ["thr_1", thr1],
      ["thr_2", thr2],
    ]),
  };
}

function mapOwnerId(
  threadKey: string,
  threadIds: ReadonlyMap<"thr_1" | "thr_2", ThreadId>,
): "main" | ThreadId {
  if (threadKey === "main") return "main";
  const mapped = threadIds.get(threadKey as "thr_1" | "thr_2");
  if (!mapped) throw new Error(`Unknown threadKey in trace: ${threadKey}`);
  return mapped;
}

function assertStoreInvariants(params: {
  readonly stepIndex: number;
  readonly store: DataStore;
  readonly prevRows: ReadonlyMap<string, AttentionItem>;
  readonly currRows: ReadonlyMap<string, AttentionItem>;
  readonly expiresByItemId: ReadonlyMap<string, number>;
  readonly lastSweptAt: number;
  readonly lastOp: ItfLastOp;
  readonly lastOpResolved: boolean;
  readonly targetStoreId: string | null;
}): void {
  const {
    stepIndex,
    store,
    prevRows,
    currRows,
    expiresByItemId,
    lastSweptAt,
    lastOp,
    lastOpResolved,
    targetStoreId,
  } = params;
  const ctx = `step ${stepIndex} (${lastOp.op})`;

  // invNoDuplicateOpenDedupeKey & invUniqueLegacyRef
  const openDedupeKeys = new Set<string>();
  const legacyRefs = new Set<string>();
  let openCount = 0;

  for (const item of currRows.values()) {
    // invApprovalAlwaysBlocking
    if (item.kind === "approval") {
      expect(item.blocking, `${ctx}: approval ${item.id} must be blocking`).toBe(true);
    }

    // invAllowedTerminalForKind + resolvedAt alignment
    if (item.status === "open") {
      openCount++;
      expect(item.resolvedAt, `${ctx}: open ${item.id} must have null resolvedAt`).toBeNull();
      if (item.dedupeKey) {
        expect(
          openDedupeKeys.has(item.dedupeKey),
          `${ctx}: duplicate open dedupe_key ${item.dedupeKey}`,
        ).toBe(false);
        openDedupeKeys.add(item.dedupeKey);
      }
    } else {
      expect(TERMINAL_STATUSES.has(item.status), `${ctx}: unknown status ${item.status}`).toBe(
        true,
      );
      expect(item.resolvedAt, `${ctx}: terminal ${item.id} must have resolvedAt`).not.toBeNull();
      expect(
        ALLOWED_TERMINAL_BY_KIND[item.kind].has(item.status),
        `${ctx}: invalid terminal status ${item.status} for kind ${item.kind}`,
      ).toBe(true);
    }

    if (item.legacyRef) {
      expect(legacyRefs.has(item.legacyRef), `${ctx}: duplicate legacy_ref ${item.legacyRef}`).toBe(
        false,
      );
      legacyRefs.add(item.legacyRef);
    }

    // invNoExpiredOpenItemsAfterSweep
    const expiresAt = expiresByItemId.get(item.id) ?? 0;
    if (item.status === "open" && expiresAt > 0) {
      expect(
        expiresAt > lastSweptAt,
        `${ctx}: open item ${item.id} has expiresAt=${expiresAt} <= lastSweptAt=${lastSweptAt}`,
      ).toBe(true);
    }
  }

  expect(store.ledger.countOpenAttentionByTopic().total, `${ctx}: open count mismatch`).toBe(
    openCount,
  );

  // invTerminalStatesImmutable
  for (const [id, prev] of prevRows.entries()) {
    const curr = currRows.get(id);
    expect(curr, `${ctx}: item ${id} disappeared`).toBeDefined();
    if (!curr) continue;
    if (TERMINAL_STATUSES.has(prev.status)) {
      expect(curr.status, `${ctx}: terminal status mutated for ${id}`).toBe(prev.status);
      expect(curr.resolution, `${ctx}: terminal resolution mutated for ${id}`).toEqual(
        prev.resolution,
      );
      expect(curr.resolvedAt, `${ctx}: terminal resolvedAt mutated for ${id}`).toBe(
        prev.resolvedAt,
      );
      expect(curr.kind, `${ctx}: terminal kind mutated for ${id}`).toBe(prev.kind);
      expect(curr.threadKey, `${ctx}: terminal threadKey mutated for ${id}`).toBe(prev.threadKey);
      expect(curr.blocking, `${ctx}: terminal blocking mutated for ${id}`).toBe(prev.blocking);
      expect(curr.dedupeKey, `${ctx}: terminal dedupeKey mutated for ${id}`).toBe(prev.dedupeKey);
      expect(curr.legacyRef, `${ctx}: terminal legacyRef mutated for ${id}`).toBe(prev.legacyRef);
      expect(
        curr.occurrenceCount >= prev.occurrenceCount,
        `${ctx}: terminal occurrenceCount regressed for ${id}`,
      ).toBe(true);
    }
  }

  // invDiscussResolvesMatchingOpenItem
  if (lastOp.op === "discuss" && targetStoreId) {
    expect(currRows.size, `${ctx}: discuss must not create or delete rows`).toBe(prevRows.size);
    for (const [id, prev] of prevRows.entries()) {
      const curr = currRows.get(id);
      expect(curr, `${ctx}: discuss dropped item ${id}`).toBeDefined();
      if (!curr) continue;
      if (id !== targetStoreId) {
        expect(curr, `${ctx}: discuss mutated unrelated item ${id}`).toEqual(prev);
      } else if (prev.status !== "open" || prev.kind === "approval" || prev.kind === "secret") {
        expect(curr, `${ctx}: discuss mutated gated/terminal item ${id}`).toEqual(prev);
        expect(lastOpResolved, `${ctx}: discuss must report resolved=false`).toBe(false);
      } else if (prev.kind === "decision") {
        expect(curr.status, `${ctx}: discuss must answer open decision`).toBe("answered");
        expect(curr.resolution?.method).toBe("discuss");
        expect(lastOpResolved).toBe(true);
      } else {
        expect(curr.status, `${ctx}: discuss must acknowledge open notice`).toBe("acknowledged");
        expect(curr.resolution?.method).toBe("discuss");
        expect(lastOpResolved).toBe(true);
      }
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("FV-3 Quint AttentionQueue ITF trace replay against SQLite v16", () => {
  it("replays formal/traces/attention-queue.itf.json with exact timestamp equivalence and full gate coverage", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const states = loadItfTrace(TRACE_PATH);
    expect(states.length).toBeGreaterThanOrEqual(40);

    const dir = makeTempDir();
    let store = openDataStore(dir);
    try {
      const seeded = seedChildThreads(store);
      const idByThreadKey = new Map<string, "main" | "thr_1" | "thr_2">([
        ["main", "main"],
        [seeded.thr1, "thr_1"],
        [seeded.thr2, "thr_2"],
      ]);

      const expiresByItemId = new Map<string, number>();
      let nextStoreId = 1;
      let restartCount = 0;
      let discussOpenApprovalCount = 0;
      let discussOpenSecretCount = 0;
      let discussNoticeResolved = 0;
      let discussResolvedCount = 0;
      let urgencyUpgradesExecuted = 0;
      let openDedupeHits = 0;
      let terminalCooldownHits = 0;
      let expiredSweeps = 0;
      let cancelledThreads = 0;

      for (let i = 1; i < states.length; i++) {
        const st = states[i];
        if (!st) continue;
        const nowIso = tickToIso(st.now);
        vi.setSystemTime(new Date(BASE_EPOCH_MS + st.now * HOUR_MS));

        const op = st.lastOp;
        const prevRows = new Map(
          store.ledger.listAttentionItems({ status: "all" }).map((row) => [row.id, row]),
        );

        let lastOpResolved = false;
        let targetStoreId: string | null = op.targetId > 0 ? itemIdFor(op.targetId) : null;

        switch (op.op) {
          case "create": {
            const candidateId = itemIdFor(nextStoreId);
            const result = store.ledger.createAttentionItem({
              id: candidateId,
              kind: op.kind as AttentionKind,
              source: op.kind === "secret" ? "secrets" : "ask_human",
              threadId: mapOwnerId(op.threadKey, seeded.byKey),
              title: `FV-3 item ${op.kind}`,
              body: "Replay body",
              ...(op.kind === "secret"
                ? { secretMeta: { name: "REPLAY_TOKEN", injectThreads: false } }
                : {}),
              blocking: op.blocking,
              urgent: op.urgent,
              dedupeKey: op.dedupeKey || null,
              legacyRef: op.legacyRef || null,
              ...(op.cooldownTicks > 0 ? { cooldownHours: op.cooldownTicks } : {}),
              createdAt: nowIso,
            });
            expect(result.created, `step ${i}: created mismatch`).toBe(op.created);
            expect(result.deduped, `step ${i}: deduped mismatch`).toBe(op.deduped);
            expect(result.item.id, `step ${i}: resultId mismatch`).toBe(itemIdFor(op.resultId));
            if (result.created) {
              nextStoreId++;
              if (op.ttlTicks > 0) {
                expiresByItemId.set(result.item.id, st.now + op.ttlTicks);
              }
            } else if (result.deduped) {
              const prevHit = prevRows.get(result.item.id);
              if (prevHit && (!op.legacyRef || prevHit.legacyRef !== op.legacyRef)) {
                if (prevHit.status === "open") {
                  openDedupeHits++;
                } else {
                  terminalCooldownHits++;
                  expect(result.item.status, `step ${i}: cooldown mutated status`).toBe(
                    prevHit.status,
                  );
                  expect(result.item.resolution, `step ${i}: cooldown mutated resolution`).toEqual(
                    prevHit.resolution,
                  );
                  expect(result.item.resolvedAt, `step ${i}: cooldown mutated resolvedAt`).toBe(
                    prevHit.resolvedAt,
                  );
                  expect(result.item.occurrenceCount, `step ${i}: cooldown bump`).toBe(
                    prevHit.occurrenceCount + 1,
                  );
                  expect(result.item.updatedAt, `step ${i}: cooldown updatedAt`).toBe(nowIso);
                }
              }
            }
            break;
          }
          case "upgradeUrgent": {
            const id = itemIdFor(op.targetId);
            const existing = store.ledger.getAttentionItem(id);
            if (existing && existing.status === "open" && !existing.urgent) {
              const updated = store.ledger.updateAttentionItem(id, { urgent: true });
              expect(updated?.urgent).toBe(true);
              expect(updated?.updatedAt, `step ${i}: upgradeUrgent updatedAt`).toBe(nowIso);
              urgencyUpgradesExecuted++;
            }
            break;
          }
          case "discuss": {
            const id = itemIdFor(op.targetId);
            targetStoreId = id;
            const existing = store.ledger.getAttentionItem(id);
            if (existing?.status === "open") {
              if (existing.kind === "approval") discussOpenApprovalCount++;
              if (existing.kind === "secret") discussOpenSecretCount++;
            }
            // Mirrors `engine.ts` applyReplyToAttention guard (see package DAG note above).
            if (
              existing &&
              existing.status === "open" &&
              existing.kind !== "approval" &&
              existing.kind !== "secret"
            ) {
              const nextStatus = existing.kind === "decision" ? "answered" : "acknowledged";
              const resolved = store.ledger.resolveAttentionItem(
                id,
                nextStatus,
                { text: "discuss reply", actor: "human", method: "discuss" },
                nowIso,
              );
              expect(resolved).not.toBeNull();
              lastOpResolved = true;
              discussResolvedCount++;
              if (existing.kind === "notice") {
                discussNoticeResolved++;
              }
            }
            expect(lastOpResolved, `step ${i}: discuss resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "ack": {
            const id = itemIdFor(op.targetId);
            const existing = store.ledger.getAttentionItem(id);
            if (
              existing &&
              existing.status === "open" &&
              existing.kind !== "approval" &&
              existing.kind !== "secret" &&
              !(existing.kind === "decision" && existing.blocking)
            ) {
              const resolved = store.ledger.resolveAttentionItem(
                id,
                "acknowledged",
                { actor: "human", method: "ack" },
                nowIso,
              );
              expect(resolved).not.toBeNull();
              lastOpResolved = true;
            }
            expect(lastOpResolved, `step ${i}: ack resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "answer": {
            const id = itemIdFor(op.targetId);
            const existing = store.ledger.getAttentionItem(id);
            if (
              existing &&
              existing.status === "open" &&
              existing.kind !== "approval" &&
              existing.kind !== "secret"
            ) {
              const resolved = store.ledger.resolveAttentionItem(
                id,
                "answered",
                { text: "answer text", actor: "human", method: "answer" },
                nowIso,
              );
              expect(resolved).not.toBeNull();
              lastOpResolved = true;
            }
            expect(lastOpResolved, `step ${i}: answer resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "approve": {
            const id = itemIdFor(op.targetId);
            const existing = store.ledger.getAttentionItem(id);
            if (existing && existing.status === "open" && existing.kind === "approval") {
              const nextStatus = op.decision === "deny" ? "denied" : "approved";
              const decision = op.decision as "allow" | "allow_session" | "deny";
              const resolved = store.ledger.resolveAttentionItem(
                id,
                nextStatus,
                { decision, actor: "human", method: "approve" },
                nowIso,
              );
              expect(resolved).not.toBeNull();
              lastOpResolved = true;
            }
            expect(lastOpResolved, `step ${i}: approve resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "fulfillSecret": {
            const id = itemIdFor(op.targetId);
            const existing = store.ledger.getAttentionItem(id);
            if (existing && existing.status === "open" && existing.kind === "secret") {
              const resolved = store.ledger.resolveAttentionItem(
                id,
                "fulfilled",
                { actor: "human", method: "secret_saved" },
                nowIso,
              );
              expect(resolved).not.toBeNull();
              lastOpResolved = true;
            }
            expect(lastOpResolved, `step ${i}: fulfillSecret resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "cancelThread": {
            const tid = mapOwnerId(op.threadKey, seeded.byKey);
            if (tid === "main") throw new Error("cancelThread only targets child threads");
            const cancelled = store.ledger.cancelOpenBlockingAttentionForThread(
              tid,
              "thread_settled",
            );
            lastOpResolved = cancelled.length > 0;
            if (lastOpResolved) cancelledThreads++;
            for (const item of cancelled) {
              expect(item.resolvedAt, `step ${i}: cancelThread resolvedAt`).toBe(nowIso);
              expect(item.updatedAt, `step ${i}: cancelThread updatedAt`).toBe(nowIso);
            }
            expect(lastOpResolved, `step ${i}: cancelThread resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "sweepExpired": {
            const openItems = store.ledger.listAttentionItems({ status: "open" });
            let expiredAny = false;
            for (const row of openItems) {
              const expiresAt = expiresByItemId.get(row.id) ?? 0;
              if (expiresAt > 0 && expiresAt <= st.now) {
                const resolved = store.ledger.resolveAttentionItem(
                  row.id,
                  "expired",
                  { actor: "reconciler", method: "expiry_sweep" },
                  nowIso,
                );
                expect(resolved).not.toBeNull();
                expiredAny = true;
              }
            }
            lastOpResolved = expiredAny;
            if (expiredAny) expiredSweeps++;
            expect(lastOpResolved, `step ${i}: sweepExpired resolved mismatch`).toBe(op.resolved);
            break;
          }
          case "tick": {
            break;
          }
          case "restart": {
            store.close();
            store = openDataStore(dir);
            restartCount++;
            break;
          }
          default:
            throw new Error(`Unsupported Quint op in trace: ${op.op}`);
        }

        const currRows = new Map(
          store.ledger.listAttentionItems({ status: "all" }).map((row) => [row.id, row]),
        );

        assertStoreInvariants({
          stepIndex: i,
          store,
          prevRows,
          currRows,
          expiresByItemId,
          lastSweptAt: st.lastSweptAt,
          lastOp: op,
          lastOpResolved,
          targetStoreId,
        });

        // Assert exact field-for-field equivalence between Quint model and real SQLite v16 store,
        // including createdAt, updatedAt, and resolvedAt on every transition.
        expect(currRows.size, `step ${i}: row count mismatch`).toBe(st.items.size);
        for (const [qId, qItem] of st.items.entries()) {
          const actual = currRows.get(itemIdFor(qId));
          expect(actual, `step ${i}: missing row for Quint item ${qId}`).toBeDefined();
          if (!actual) continue;

          expect(actual.kind, `step ${i} item ${qId}: kind`).toBe(qItem.kind);
          expect(idByThreadKey.get(actual.threadKey), `step ${i} item ${qId}: threadKey`).toBe(
            qItem.threadKey,
          );
          expect(actual.blocking, `step ${i} item ${qId}: blocking`).toBe(qItem.blocking);
          expect(actual.urgent, `step ${i} item ${qId}: urgent`).toBe(qItem.urgent);
          expect(actual.dedupeKey ?? "", `step ${i} item ${qId}: dedupeKey`).toBe(qItem.dedupeKey);
          expect(actual.legacyRef ?? "", `step ${i} item ${qId}: legacyRef`).toBe(qItem.legacyRef);
          expect(actual.cooldownUntil, `step ${i} item ${qId}: cooldownUntil`).toBe(
            qItem.cooldownUntil > 0 ? tickToIso(qItem.cooldownUntil) : null,
          );
          expect(actual.occurrenceCount, `step ${i} item ${qId}: occurrenceCount`).toBe(
            qItem.occurrenceCount,
          );
          expect(actual.status, `step ${i} item ${qId}: status`).toBe(qItem.status);
          expect(actual.createdAt, `step ${i} item ${qId}: createdAt`).toBe(
            tickToIso(qItem.createdAt),
          );
          expect(actual.updatedAt, `step ${i} item ${qId}: updatedAt`).toBe(
            tickToIso(qItem.updatedAt),
          );

          const expectedMethod =
            qItem.resolution === "approve" || qItem.resolution === "deny"
              ? "approve"
              : qItem.resolution || null;
          expect(actual.resolution?.method ?? null, `step ${i} item ${qId}: resolution`).toBe(
            expectedMethod,
          );
          if (qItem.status === "open") {
            expect(actual.resolvedAt, `step ${i} item ${qId}: open resolvedAt`).toBeNull();
          } else {
            expect(actual.resolvedAt, `step ${i} item ${qId}: resolvedAt`).toBe(
              tickToIso(qItem.resolvedAt),
            );
          }
        }
      }

      // Guard against silent trace regressions: confirm all critical R1/R2 branches actually fired.
      expect(discussOpenApprovalCount).toBeGreaterThanOrEqual(1);
      expect(discussOpenSecretCount).toBeGreaterThanOrEqual(1);
      expect(discussNoticeResolved).toBeGreaterThanOrEqual(1);
      expect(discussResolvedCount).toBeGreaterThanOrEqual(1);
      expect(urgencyUpgradesExecuted).toBeGreaterThanOrEqual(1);
      expect(openDedupeHits).toBeGreaterThanOrEqual(1);
      expect(terminalCooldownHits).toBeGreaterThanOrEqual(1);
      expect(expiredSweeps).toBeGreaterThanOrEqual(1);
      expect(cancelledThreads).toBeGreaterThanOrEqual(1);
      expect(restartCount).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
    }
  });

  it("enforces durable cooldown suppression across restart without mutating terminal resolution", () => {
    const dir = makeTempDir();
    let store = openDataStore(dir);
    try {
      const first = store.ledger.createAttentionItem({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Disk nearly full",
        dedupeKey: "dk_disk",
        cooldownHours: 4,
        createdAt: tickToIso(1),
      });
      expect(first.created).toBe(true);
      expect(first.item.cooldownUntil).toBe(tickToIso(5));

      // Duplicate while open upgrades urgent and increments occurrenceCount.
      const openDup = store.ledger.createAttentionItem({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Disk nearly full",
        urgent: true,
        dedupeKey: "dk_disk",
        createdAt: tickToIso(2),
      });
      expect(openDup.created).toBe(false);
      expect(openDup.deduped).toBe(true);
      expect(openDup.item.id).toBe(first.item.id);
      expect(openDup.item.occurrenceCount).toBe(2);
      expect(openDup.item.urgent).toBe(true);
      expect(openDup.item.cooldownUntil).toBe(tickToIso(5));
      expect(openDup.item.updatedAt).toBe(tickToIso(2));

      const resolved = store.ledger.resolveAttentionItem(
        first.item.id,
        "acknowledged",
        { actor: "human", method: "ack" },
        tickToIso(2),
      );
      expect(resolved?.status).toBe("acknowledged");

      // Terminal rows cannot be re-resolved.
      expect(
        store.ledger.resolveAttentionItem(
          first.item.id,
          "answered",
          { actor: "human", method: "answer" },
          tickToIso(3),
        ),
      ).toBeNull();

      // Restart SQLite store completely; cooldown suppression must survive.
      store.close();
      store = openDataStore(dir);

      const suppressed = store.ledger.createAttentionItem({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Disk nearly full",
        dedupeKey: "dk_disk",
        cooldownHours: 4,
        createdAt: tickToIso(4),
      });
      expect(suppressed.created).toBe(false);
      expect(suppressed.deduped).toBe(true);
      expect(suppressed.item.id).toBe(first.item.id);
      expect(suppressed.item.status).toBe("acknowledged");
      expect(suppressed.item.resolution).toEqual({ actor: "human", method: "ack" });
      expect(suppressed.item.resolvedAt).toBe(tickToIso(2));
      expect(suppressed.item.updatedAt).toBe(tickToIso(4));
      expect(suppressed.item.occurrenceCount).toBe(3);

      // Once clock reaches cooldown_until, a new open item is allowed.
      const afterCooldown = store.ledger.createAttentionItem({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Disk nearly full again",
        dedupeKey: "dk_disk",
        cooldownHours: 4,
        createdAt: tickToIso(5),
      });
      expect(afterCooldown.created).toBe(true);
      expect(afterCooldown.deduped).toBe(false);
      expect(afterCooldown.item.id).not.toBe(first.item.id);
      expect(afterCooldown.item.status).toBe("open");
    } finally {
      store.close();
    }
  });

  it("drops smuggled secretMeta values and enforces raw SQLite partial unique indexes", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    try {
      const seeded = seedChildThreads(store);
      const canarySecret = "pf_canary_secret_98765";

      // Pass an actual canary value inside `secretMeta` via a widened cast:
      // `createAttentionItem` must allowlist only { name, envFile?, injectThreads }
      // so the canary never persists in `attention_items` or `ledger`.
      const secretMetaWithCanary = {
        name: "DEMO_API_KEY",
        injectThreads: false,
        value: canarySecret,
      } as unknown as AttentionSecretMeta;

      const secret = store.ledger.createAttentionItem({
        kind: "secret",
        source: "secrets",
        threadId: "main",
        title: "Add API key",
        secretMeta: secretMetaWithCanary,
        blocking: true,
        createdAt: tickToIso(1),
      }).item;

      const fulfilled = store.ledger.resolveAttentionItem(
        secret.id,
        "fulfilled",
        { actor: "human", method: "secret_saved" },
        tickToIso(2),
      );
      expect(fulfilled?.status).toBe("fulfilled");
      expect(fulfilled?.secretMeta).toEqual({ name: "DEMO_API_KEY", injectThreads: false });

      const rawDb = store.ledger.rawDatabase;
      const allAttentionRows = rawDb.prepare("SELECT * FROM attention_items").all();
      const allLedgerRows = rawDb.prepare("SELECT * FROM ledger_entries").all();
      expect(allAttentionRows.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(allAttentionRows)).not.toContain(canarySecret);
      expect(JSON.stringify(allLedgerRows)).not.toContain(canarySecret);

      // Verify `uq_attention_dedupe_open` directly at the SQLite layer via raw INSERTs.
      const insertRaw = rawDb.prepare(
        `INSERT INTO attention_items (
           id, kind, source, thread_key, thread_id, title, body,
           blocking, urgent, dedupe_key, occurrence_count, status,
           legacy_ref, created_at, updated_at, resolved_at
         ) VALUES (?, 'decision', 'ask_human', 'main', NULL, 'Raw', '', 0, 0, ?, 1, ?, ?, ?, ?, ?)`,
      );
      const t1 = tickToIso(3);

      insertRaw.run("att_raw_open_1", "dk_raw_partial", "open", "apr_raw_1", t1, t1, null);
      expect(() => {
        insertRaw.run("att_raw_open_2", "dk_raw_partial", "open", null, t1, t1, null);
      }).toThrow(/UNIQUE constraint failed: attention_items\.dedupe_key/);

      // Terminal rows sharing the same `dedupe_key` must succeed, proving the index is partial on `status = 'open'`.
      expect(() => {
        insertRaw.run("att_raw_ack_1", "dk_raw_partial", "acknowledged", null, t1, t1, t1);
        insertRaw.run("att_raw_ack_2", "dk_raw_partial", "acknowledged", null, t1, t1, t1);
      }).not.toThrow();

      // Verify `uq_attention_legacy_ref` rejects duplicate legacy_ref across distinct statuses.
      expect(() => {
        insertRaw.run("att_raw_leg_dup", null, "acknowledged", "apr_raw_1", t1, t1, t1);
      }).toThrow(/UNIQUE constraint failed: attention_items\.legacy_ref/);

      // Confirm child-thread cancellation only hits open blocking items on the target thread.
      const decision = store.ledger.createAttentionItem({
        kind: "decision",
        source: "ask_directive",
        threadId: seeded.thr1,
        title: "Pick strategy",
        blocking: true,
        createdAt: tickToIso(1),
      }).item;
      const notice = store.ledger.createAttentionItem({
        kind: "notice",
        source: "usage",
        threadId: seeded.thr2,
        title: "Quota notice",
        blocking: false,
        createdAt: tickToIso(1),
      }).item;
      const approval = store.ledger.createAttentionItem({
        kind: "approval",
        source: "provider",
        threadId: seeded.thr1,
        title: "Approve write",
        blocking: false, // SQLite forces blocking = true for approvals.
        createdAt: tickToIso(1),
      }).item;
      expect(approval.blocking).toBe(true);

      const answered = store.ledger.resolveAttentionItem(
        decision.id,
        "answered",
        { text: "Option A", actor: "human", method: "answer" },
        tickToIso(2),
      );
      expect(answered?.status).toBe("answered");

      const cancelled = store.ledger.cancelOpenBlockingAttentionForThread(
        seeded.thr1,
        "thread_settled",
      );
      expect(cancelled.map((item) => item.id)).toEqual([approval.id]);
      expect(store.ledger.getAttentionItem(decision.id)?.status).toBe("answered");
      expect(store.ledger.getAttentionItem(notice.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(secret.id)?.status).toBe("fulfilled");
    } finally {
      store.close();
    }
  });
});
