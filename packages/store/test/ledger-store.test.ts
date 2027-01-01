import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LedgerEntry, ThreadId } from "@pitchfork/core";
import { newThreadId } from "@pitchfork/core";
import { openDataStore, SqliteLedgerStore } from "@pitchfork/store";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ledger-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SqliteLedgerStore", () => {
  it("appends gap-free monotonic entries, notifies subscribers, and enforces immutability", () => {
    const dir = makeTempDir();
    const store = new SqliteLedgerStore(path.join(dir, "ledger.db"));

    const observed: LedgerEntry[] = [];
    const unsubscribe = store.subscribe((entry) => observed.push(entry));

    const humanMsg = store.appendEntry({
      kind: "message",
      role: "human",
      actor: "human",
      text: "Check why box5 backups failed.",
    });

    const assistantMsg = store.appendEntry({
      kind: "message",
      role: "assistant",
      actor: "assistant",
      text: "Forking a worker on box5 now.",
      provider: "antigravity",
      model: "gemini-neon",
      refs: [{ target: humanMsg.id, relation: "replies_to" }],
    });

    unsubscribe();

    const third = store.appendEntry({
      kind: "wiki_commit",
      actor: "human",
      gitCommit: "abc123def",
      paths: ["/domains/infra/box5.md"],
      sourceEntries: [humanMsg.id],
    });

    expect(humanMsg.seq).toBe(1);
    expect(assistantMsg.seq).toBe(2);
    expect(third.seq).toBe(3);
    expect(store.getLatestSeq()).toBe(3);
    expect(observed.map((e) => e.seq)).toEqual([1, 2]);

    const fetched = store.getEntryById(assistantMsg.id);
    expect(fetched).toEqual(assistantMsg);

    // Append-only triggers forbid mutation or deletion even via raw SQL.
    expect(() =>
      store.rawDatabase.prepare("UPDATE ledger_entries SET actor = 'tampered' WHERE seq = 1").run(),
    ).toThrow(/append-only/);
    expect(() =>
      store.rawDatabase.prepare("DELETE FROM ledger_entries WHERE seq = 1").run(),
    ).toThrow(/append-only/);

    store.close();
  });

  it("paginates strictly by cursor (beforeSeq, afterSeq, kinds) in chronological order", () => {
    const store = new SqliteLedgerStore(":memory:");

    for (let i = 1; i <= 10; i++) {
      if (i % 3 === 0) {
        store.appendEntry({
          kind: "thread_attach",
          actor: "human",
          externalUri: `external:codex:ses_${i}`,
          title: `External ${i}`,
          summary: `Attached session ${i}`,
          provider: "codex",
        });
      } else {
        store.appendEntry({
          kind: "message",
          role: i % 2 === 0 ? "assistant" : "human",
          actor: i % 2 === 0 ? "assistant" : "human",
          text: `Message ${i}`,
        });
      }
    }

    expect(store.readTail(3).map((e) => e.seq)).toEqual([8, 9, 10]);
    expect(store.readRange({ beforeSeq: 8, limit: 3 }).map((e) => e.seq)).toEqual([5, 6, 7]);
    expect(store.readRange({ afterSeq: 4, limit: 3 }).map((e) => e.seq)).toEqual([5, 6, 7]);
    expect(
      store
        .readRange({ afterSeq: 2, beforeSeq: 9, limit: 10, kinds: ["thread_attach"] })
        .map((e) => e.seq),
    ).toEqual([3, 6]);

    store.close();
  });

  it("tracks arbitrary-depth recursive threads and enforces foreign keys and sealed immutability", () => {
    const store = new SqliteLedgerStore(":memory:");

    const programLead = store.createThread({
      parentId: "main",
      forkRef: "ledger#1",
      title: "Rebuild storage",
      goal: "Build core and store packages",
      role: "supervisor",
      cwd: "/workspace/pitchfork",
      wikiCommit: "head0001",
      wikiPaths: ["/projects/pitchfork/index.md"],
      involvement: "deep-pair",
      logPath: "threads/2026/12/thr_lead.jsonl",
    });

    const backendLead = store.createThread({
      parentId: programLead.id,
      forkRef: `${programLead.id}#4`,
      title: "SQLite backend",
      wakeTier: "silent",
      origin: "reflection",
      goal: "Write migrations and LedgerStore",
      role: "supervisor",
      wikiCommit: "head0001",
      wikiPaths: ["/projects/pitchfork/index.md"],
      involvement: "check-in",
      logPath: "threads/2026/12/thr_backend.jsonl",
    });

    expect(programLead.wakeTier).toBe("urgent");
    expect(backendLead).toMatchObject({ wakeTier: "silent", origin: "reflection" });
    expect(store.updateThread(backendLead.id, { wakeTier: "batched" })).toMatchObject({
      wakeTier: "batched",
      origin: "reflection",
    });

    const worker = store.createThread({
      parentId: backendLead.id,
      forkRef: `${backendLead.id}#2`,
      title: "Migrations worker",
      goal: "Implement 001_initial migration",
      role: "worker",
      host: "builder",
      wikiCommit: "head0001",
      wikiPaths: ["/projects/pitchfork/index.md", "/roles/worker.md"],
      involvement: "hands-off",
      logPath: "threads/2026/12/thr_worker.jsonl",
    });

    expect(programLead.depth).toBe(1);
    expect(programLead.rootAncestorId).toBe(programLead.id);
    expect(backendLead.depth).toBe(2);
    expect(backendLead.rootAncestorId).toBe(programLead.id);
    expect(worker.depth).toBe(3);
    expect(worker.rootAncestorId).toBe(programLead.id);
    expect(worker.host).toBe("builder");

    expect(store.countActiveThreads()).toBe(3);
    expect(store.countDescendants(programLead.id)).toBe(3);
    expect(store.listSubtree(programLead.id).map((t) => t.id)).toEqual([
      programLead.id,
      backendLead.id,
      worker.id,
    ]);

    // Land worker with structured verification record.
    const landed = store.updateThread(worker.id, {
      status: "landed",
      landSummary: "Implemented migration 001 with FK checks.",
      verification: {
        checks: [{ name: "pnpm test", passed: true, detail: "12 passed" }],
        wikiPaths: ["/projects/pitchfork/index.md"],
      },
    });
    expect(landed.status).toBe("landed");
    expect(landed.sealedAt).toBeDefined();
    expect(landed.verification?.checks[0]?.passed).toBe(true);
    expect(store.countActiveThreads()).toBe(2);

    // Sealed threads reject further updates.
    expect(() => store.updateThread(worker.id, { status: "active" })).toThrow(
      /Cannot mutate sealed thread/,
    );

    // Nonexistent parent fails cleanly.
    const ghostParent = newThreadId();
    expect(() =>
      store.createThread({
        parentId: ghostParent,
        forkRef: "ghost#1",
        title: "Orphan",
        goal: "Should fail",
        role: "worker",
        wikiCommit: "head0001",
        wikiPaths: [],
        involvement: "hands-off",
        logPath: "threads/2026/12/orphan.jsonl",
      }),
    ).toThrow(/Parent thread does not exist/);

    store.close();
  });

  it("manages segments, approvals, wiki proposals, external refs, and online backups", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "ledger.db");
    const store = new SqliteLedgerStore(dbPath);

    // Main segments with provider switch
    const seg1 = store.createSegment({
      ownerId: "main",
      provider: "antigravity",
      model: "gemini-neon",
      nativeSessionId: "agy_conv_1",
    });
    expect(seg1.ordinal).toBe(1);
    expect(store.getActiveSegment("main")?.id).toBe(seg1.id);

    store.updateSegment(seg1.id, { status: "sealed", sealReason: "provider_switch" });
    const seg2 = store.createSegment({
      ownerId: "main",
      provider: "codex",
      model: "gpt-5.4",
      nativeSessionId: "codex_thr_2",
    });
    expect(seg2.ordinal).toBe(2);
    expect(store.listSegments("main").map((s) => s.provider)).toEqual(["antigravity", "codex"]);

    // Foreign key check on thread_segments for bogus thread id
    expect(() =>
      store.createSegment({
        ownerId: "thr_01J00000000000000000000000" as ThreadId,
        provider: "pi",
      }),
    ).toThrow(/FOREIGN KEY/);

    // Approvals lifecycle
    const approval = store.createApproval({
      threadId: "main",
      segmentId: seg2.id,
      source: "provider",
      request: { kind: "approval", subject: "command", title: "Run deploy" },
    });
    expect(store.listApprovals("pending")).toHaveLength(1);
    const resolvedApproval = store.resolveApproval(approval.id, "approved", { decision: "allow" });
    expect(resolvedApproval.status).toBe("approved");
    expect(() => store.resolveApproval(approval.id, "denied")).toThrow(/already resolved/);

    // Wiki proposals lifecycle
    const proposal = store.createWikiProposal({
      threadId: "main",
      path: "/domains/infra/box5.md",
      action: "upsert",
      diffText: "+ Use install -m 0755",
      contentText: "---\ntitle: Box5\n---",
      reason: "Learned from deploy fix",
      sourceEntries: ["ent_01J00000000000000000000001"],
    });
    expect(store.listWikiProposals("pending")).toHaveLength(1);
    const approvedProposal = store.resolveWikiProposal(proposal.id, "approved", {
      gitCommit: "99aabb",
    });
    expect(approvedProposal.gitCommit).toBe("99aabb");

    // External session attachment linked by FK to ledger seq
    const attachEntry = store.appendEntry({
      kind: "thread_attach",
      actor: "human",
      externalUri: "external:pi:ses_99",
      title: "Manual Pi session",
      summary: "Debugged TLS cert",
      provider: "pi",
    });
    const ext = store.attachExternalRef({
      uri: "external:pi:ses_99",
      provider: "pi",
      title: "Manual Pi session",
      summary: "Debugged TLS cert",
      ledgerSeq: attachEntry.seq,
    });
    expect(store.getExternalRef(ext.uri)?.ledgerSeq).toBe(attachEntry.seq);

    // Online backup produces an intact readable copy
    const backupPath = path.join(dir, "backups", "ledger-backup.db");
    store.backup(backupPath);
    store.close();

    const reopened = new SqliteLedgerStore(backupPath);
    expect(reopened.getLatestSeq()).toBe(1);
    expect(reopened.listSegments("main")).toHaveLength(2);
    expect(reopened.getExternalRef("external:pi:ses_99")?.title).toBe("Manual Pi session");
    reopened.close();
  });
});

describe("canonical inbox", () => {
  const now = "2026-12-25T12:00:00.000Z";
  const later = "2026-12-25T12:05:00.000Z";
  const source = (id: string) => ({
    id,
    sourceKind: "task",
    sourceId: id,
    priority: 20 as const,
    title: id,
    createdAt: now,
  });

  it("upgrades an existing version 4 database with urgent behavior and no pending attention", () => {
    const db = path.join(makeTempDir(), "ledger.db");
    const store = new SqliteLedgerStore(db);
    const thread = store.createThread({
      parentId: "main",
      forkRef: "ledger#1",
      title: "Existing worker",
      goal: "Review",
      role: "worker",
      wikiCommit: "head",
      wikiPaths: [],
      involvement: "check-in",
      logPath: "old.jsonl",
    });
    store.close();
    // Restore the previous schema with a real thread present.
    const previous = new DatabaseSync(db);
    previous.exec(`
      DROP TABLE main_attention;
      DROP TABLE inbox_items;
      ALTER TABLE threads DROP COLUMN wake_tier;
      ALTER TABLE threads DROP COLUMN origin;
      ALTER TABLE threads DROP COLUMN interactive;
      ALTER TABLE threads DROP COLUMN base_sha;
      DELETE FROM schema_migrations WHERE version >= 5;
    `);
    previous.close();
    const upgraded = new SqliteLedgerStore(db);
    expect(upgraded.getThread(thread.id)).toEqual({ ...thread, wakeTier: "urgent" });
    expect(upgraded.getMainAttention()).toEqual({ ownerId: "main", awaitingItemIds: [] });
    expect(upgraded.listInboxItems()).toEqual([]);
    upgraded.close();
  });

  it("preserves identity, user actions and owner across projection refreshes", () => {
    const store = new SqliteLedgerStore(":memory:");
    const item = store.upsertInboxItem(source("a"));
    expect(store.upsertInboxItem({ ...source("a"), id: "new" })).toEqual(item);
    store.setInboxStatus("a", "dismissed", undefined, now);
    expect(
      store.upsertInboxItem({ ...source("a"), title: "changed", payload: { ref: 1 } }),
    ).toMatchObject({
      id: "a",
      status: "dismissed",
      title: "changed",
      payload: { ref: 1 },
      resolvedAt: now,
    });
    expect(() => store.upsertInboxItem({ ...source("a"), ownerId: newThreadId() })).toThrow(
      /owner/,
    );
    store.upsertInboxItem({ ...source("a"), id: "b", sourceVersion: "2" });
    expect(store.listInboxItems({ statuses: ["queued"] }).map((i) => i.id)).toEqual(["b"]);
    store.close();
  });

  it("rolls back failed validation and rechecks stale sources in priority order", () => {
    const store = new SqliteLedgerStore(":memory:");
    for (const id of ["b", "a", "c"]) store.upsertInboxItem({ ...source(id), groupKey: "g" });
    store.upsertInboxItem({ ...source("stale"), priority: 10 });
    store.upsertInboxItem({ ...source("silent"), priority: 10, wakeTier: "silent" });
    store.upsertInboxItem({ ...source("other"), priority: 10, ownerId: newThreadId() });
    expect(() =>
      store.claimInboxBundle({
        now,
        validate: (item) => {
          if (item.id === "b") throw new Error("offline");
          return item.id !== "stale";
        },
      }),
    ).toThrow("offline");
    expect(store.listInboxItems({ statuses: ["queued"] })).toHaveLength(6);
    expect(store.getMainAttention().awaitingItemIds).toEqual([]);
    const items = store.claimInboxBundle({
      now,
      maxBundleSize: 2,
      validate: (item) => item.id !== "stale",
    });
    expect(items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(store.getInboxItem("stale")).toMatchObject({ status: "resolved", resolvedAt: now });
    expect(store.getInboxItem("a")).toMatchObject({ status: "presented", presentedAt: now });
    store.close();
  });

  it("keeps one bundle across connections and restart, then pivots only remaining items", () => {
    const db = path.join(makeTempDir(), "ledger.db");
    const store = new SqliteLedgerStore(db);
    const second = new SqliteLedgerStore(db);
    for (const id of ["a", "b", "c", "d"]) store.upsertInboxItem({ ...source(id), groupKey: "g" });
    store.upsertInboxItem({ ...source("early"), createdAt: "2026-12-24" });
    expect(store.claimInboxBundle({ itemId: "c", now }).map((i) => i.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
    expect(second.claimInboxBundle({ now })).toEqual([]);
    second.setInboxStatus("a", "snoozed", later, now);
    store.setInboxStatus("b", "resolved", undefined, now);
    store.setInboxStatus("c", "dismissed", undefined, now);
    second.close();
    store.close();

    const resumed = new SqliteLedgerStore(db);
    expect(resumed.getMainAttention()).toMatchObject({
      awaitingItemIds: ["d"],
      awaitingSince: now,
    });
    expect(resumed.claimInboxBundle({ now })).toEqual([]);
    expect(resumed.pivotInbox(later, now)).toEqual({
      ownerId: "main",
      awaitingItemIds: [],
      lastHumanAt: now,
      lastPresentedAt: now,
    });
    expect(resumed.getInboxItem("d")).toMatchObject({ status: "queued", deferredUntil: later });
    expect(resumed.claimInboxBundle({ now }).map((i) => i.id)).toEqual(["early"]);
    resumed.setInboxStatus("early", "resolved", undefined, now);
    expect(resumed.claimInboxBundle({ now })).toEqual([]);
    expect(resumed.claimInboxBundle({ now: later }).map((i) => i.id)).toEqual(["a", "d"]);
    expect(resumed.getMainAttention().lastHumanAt).toBe(now);
    resumed.close();
  });

  it("upgrades v8 main_attention cleanly and persists/clears away watermarks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-watermark-"));
    const db = path.join(dir, "ledger.db");
    const store = new SqliteLedgerStore(db);
    store.close();

    // Simulate a pre-v9 schema with an existing main_attention row.
    const legacy = new DatabaseSync(db);
    legacy.exec(`
      DROP TABLE main_attention;
      CREATE TABLE main_attention (
        owner_id               TEXT PRIMARY KEY NOT NULL,
        awaiting_item_ids_json TEXT NOT NULL DEFAULT '[]',
        awaiting_since         TEXT,
        awaiting_reason        TEXT,
        last_human_at          TEXT,
        last_presented_at      TEXT
      );
      INSERT INTO main_attention (owner_id, awaiting_item_ids_json, last_human_at)
      VALUES ('main', '["inb_1"]', '2026-12-25T10:00:00.000Z');
      DELETE FROM schema_migrations WHERE version >= 9;
    `);
    legacy.close();

    const upgraded = new SqliteLedgerStore(db);
    expect(upgraded.getMainAttention()).toEqual({
      ownerId: "main",
      awaitingItemIds: ["inb_1"],
      lastHumanAt: "2026-12-25T10:00:00.000Z",
    });

    const saved = upgraded.saveMainAttention({
      ownerId: "main",
      awaitingItemIds: ["inb_1"],
      lastHumanAt: "2026-12-25T10:00:00.000Z",
      lastActiveAt: "2026-12-25T10:05:00.000Z",
      lastActiveSeq: 0,
      awaySinceAt: "2026-12-25T10:05:00.000Z",
      awaySinceSeq: 0,
    });
    expect(saved).toEqual({
      ownerId: "main",
      awaitingItemIds: ["inb_1"],
      lastHumanAt: "2026-12-25T10:00:00.000Z",
      lastActiveAt: "2026-12-25T10:05:00.000Z",
      lastActiveSeq: 0,
      awaySinceAt: "2026-12-25T10:05:00.000Z",
      awaySinceSeq: 0,
    });
    upgraded.close();

    // Watermark survives reopen and clears cleanly when away fields are omitted.
    const reopened = new SqliteLedgerStore(db);
    expect(reopened.getMainAttention()).toEqual(saved);
    const cleared = reopened.saveMainAttention({
      ownerId: "main",
      awaitingItemIds: ["inb_1"],
      lastHumanAt: "2026-12-25T10:00:00.000Z",
      lastActiveAt: "2026-12-25T10:30:00.000Z",
      lastActiveSeq: 4,
    });
    expect(cleared).toEqual({
      ownerId: "main",
      awaitingItemIds: ["inb_1"],
      lastHumanAt: "2026-12-25T10:00:00.000Z",
      lastActiveAt: "2026-12-25T10:30:00.000Z",
      lastActiveSeq: 4,
    });
    expect(cleared.awaySinceAt).toBeUndefined();
    expect(cleared.awaySinceSeq).toBeUndefined();
    reopened.close();
  });

  it("filters approvals by threadId and limit via SQL and resolves approvals atomically", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const ledger = store.ledger;
    const t1 = ledger.createThread({
      parentId: "main",
      forkRef: "ledger#1",
      title: "Worker one",
      goal: "Test approval filter",
      role: "worker",
      wikiCommit: "head",
      wikiPaths: [],
      involvement: "check-in",
      logPath: "t1.jsonl",
    });
    const t2 = ledger.createThread({
      parentId: "main",
      forkRef: "ledger#2",
      title: "Worker two",
      goal: "Test approval filter",
      role: "worker",
      wikiCommit: "head",
      wikiPaths: [],
      involvement: "check-in",
      logPath: "t2.jsonl",
    });

    const a1 = ledger.createApproval({
      threadId: "main",
      source: "provider",
      request: { kind: "approval", title: "Main 1" },
      createdAt: "2026-12-20T00:00:01.000Z",
    });
    const a2 = ledger.createApproval({
      threadId: t1.id,
      source: "provider",
      request: { kind: "approval", title: "T1 1" },
      createdAt: "2026-12-20T00:00:02.000Z",
    });
    const a3 = ledger.createApproval({
      threadId: t1.id,
      source: "ask_human",
      request: { kind: "ask_human", title: "T1 2" },
      createdAt: "2026-12-20T00:00:03.000Z",
    });
    ledger.createApproval({
      threadId: t2.id,
      source: "provider",
      request: { kind: "approval", title: "T2 1" },
      createdAt: "2026-12-20T00:00:04.000Z",
    });

    expect(ledger.listApprovals("pending", { threadId: "main" }).map((a) => a.id)).toEqual([a1.id]);
    expect(ledger.listApprovals("pending", { threadId: t1.id }).map((a) => a.id)).toEqual([
      a2.id,
      a3.id,
    ]);
    expect(ledger.listApprovals(undefined, { threadId: t1.id, limit: 1 }).map((a) => a.id)).toEqual(
      [a2.id],
    );
    expect(ledger.listApprovals("pending", { limit: 0 })).toEqual([]);

    const resolved = ledger.resolveApproval(a2.id, "approved", { decision: "allow" });
    expect(resolved.status).toBe("approved");
    expect(resolved.decision).toEqual({ decision: "allow" });
    expect(ledger.listApprovals("pending", { threadId: t1.id }).map((a) => a.id)).toEqual([a3.id]);
    expect(ledger.listApprovals("approved", { threadId: t1.id }).map((a) => a.id)).toEqual([a2.id]);
    expect(() => ledger.resolveApproval(a2.id, "denied")).toThrow(/already resolved \(approved\)/);
    expect(() => ledger.resolveApproval("apr_missing" as never, "denied")).toThrow(
      /does not exist/,
    );

    // Verify openDataStore exposes listThreadInbox/projectInbox directly on LedgerStore.
    expect(ledger.listThreadInbox()).toEqual([]);
    const projected = ledger.projectInbox([]);
    expect(projected.changed).toBe(false);
    expect(projected.items).toEqual([]);

    store.close();
  });

  it("canonicalizes JSON keys in projectInbox so key-order differences do not churn inbox", () => {
    const store = new SqliteLedgerStore(":memory:");
    const baseItem = {
      sourceKind: "extension",
      sourceId: "ext_1",
      priority: 20 as const,
      title: "Extension alert",
      body: "Check status",
      payload: { extensionId: "ext", nested: { b: 2, a: 1 }, z: true, a: [1, { d: 4, c: 3 }] },
    };

    const first = store.projectInbox([baseItem], new Set(["ext"]));
    expect(first.changed).toBe(true);
    expect(first.items).toHaveLength(1);
    const updatedAtBefore = first.items[0]!.updatedAt;

    const reordered = store.projectInbox(
      [
        {
          ...baseItem,
          payload: { a: [1, { c: 3, d: 4 }], z: true, nested: { a: 1, b: 2 }, extensionId: "ext" },
        },
      ],
      new Set(["ext"]),
    );
    expect(reordered.changed).toBe(false);
    expect(reordered.items[0]!.updatedAt).toBe(updatedAtBefore);

    // Pre-existing row stored with unsorted keys should also compare equal.
    store.rawDatabase
      .prepare("UPDATE inbox_items SET payload_json = ? WHERE id = ?")
      .run(
        '{"z":true,"a":[1,{"d":4,"c":3}],"nested":{"b":2,"a":1},"extensionId":"ext"}',
        first.items[0]!.id,
      );
    const afterRaw = store.projectInbox([baseItem], new Set(["ext"]));
    expect(afterRaw.changed).toBe(false);

    // Real value change still updates.
    const changed = store.projectInbox(
      [{ ...baseItem, payload: { ...baseItem.payload, z: false } }],
      new Set(["ext"]),
    );
    expect(changed.changed).toBe(true);
    expect(changed.items[0]!.payload["z"]).toBe(false);
    store.close();
  });

  it("bounds listInboxItems by default (500) and honors explicit limits", () => {
    const store = new SqliteLedgerStore(":memory:");
    const total = 505;
    for (let i = 0; i < total; i++) {
      store.upsertInboxItem({
        id: `inb_${String(i).padStart(4, "0")}`,
        sourceKind: "task",
        sourceId: `task_${i}`,
        priority: 30,
        title: `Task ${i}`,
        createdAt: now,
      });
    }

    expect(store.listInboxItems()).toHaveLength(500);
    expect(store.listInboxItems({ limit: 12 })).toHaveLength(12);
    expect(store.listInboxItems({ limit: 0 })).toEqual([]);
    expect(store.listInboxItems({ limit: 600 })).toHaveLength(total);
    store.close();
  });

  it("prunes only old settled inbox items and approvals while preserving active and recent rows", () => {
    const store = new SqliteLedgerStore(":memory:");
    const oldTs = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const recentTs = new Date(Date.now() - 5 * 86_400_000).toISOString();

    store.upsertInboxItem({ ...source("old_resolved"), createdAt: oldTs });
    store.setInboxStatus("old_resolved", "resolved", undefined, oldTs);
    store.upsertInboxItem({ ...source("old_dismissed"), createdAt: oldTs });
    store.setInboxStatus("old_dismissed", "dismissed", undefined, oldTs);
    store.upsertInboxItem({ ...source("recent_resolved"), createdAt: recentTs });
    store.setInboxStatus("recent_resolved", "resolved", undefined, recentTs);
    store.upsertInboxItem({ ...source("still_queued"), createdAt: oldTs });
    store.upsertInboxItem({ ...source("old_snoozed"), createdAt: oldTs });
    store.setInboxStatus(
      "old_snoozed",
      "snoozed",
      new Date(Date.now() + 86_400_000).toISOString(),
      oldTs,
    );

    const oldApr = store.createApproval({
      threadId: "main",
      source: "provider",
      request: { title: "Old resolved" },
      createdAt: oldTs,
    });
    store.resolveApproval(oldApr.id, "approved", { decision: "allow" }, oldTs);

    const recentApr = store.createApproval({
      threadId: "main",
      source: "provider",
      request: { title: "Recent resolved" },
      createdAt: recentTs,
    });
    store.resolveApproval(recentApr.id, "denied", { decision: "deny" }, recentTs);

    const pendingApr = store.createApproval({
      threadId: "main",
      source: "ask_human",
      request: { title: "Old pending" },
      createdAt: oldTs,
    });

    expect(() => store.pruneSettledRecords(-1)).toThrow(/Invalid maxAgeDays/);
    expect(() => store.pruneSettledRecords(Number.NaN)).toThrow(/Invalid maxAgeDays/);

    const pruned = store.pruneSettledRecords(30);
    expect(pruned).toEqual({ prunedInboxItems: 2, prunedApprovals: 1 });

    expect(store.getInboxItem("old_resolved")).toBeNull();
    expect(store.getInboxItem("old_dismissed")).toBeNull();
    expect(store.getInboxItem("recent_resolved")?.status).toBe("resolved");
    expect(store.getInboxItem("still_queued")?.status).toBe("queued");
    expect(store.getInboxItem("old_snoozed")?.status).toBe("snoozed");

    expect(store.getApproval(oldApr.id)).toBeNull();
    expect(store.getApproval(recentApr.id)?.status).toBe("denied");
    expect(store.getApproval(pendingApr.id)?.status).toBe("pending");
    store.close();
  });

  it("preserves unmodified fields across sequential partial thread and segment updates", () => {
    const store = new SqliteLedgerStore(":memory:");
    const thread = store.createThread({
      parentId: "main",
      forkRef: "ledger#1",
      title: "Patch worker",
      goal: "Test transactional patches",
      role: "worker",
      wakeTier: "batched",
      origin: "manual",
      wikiCommit: "head",
      wikiPaths: [],
      involvement: "check-in",
      logPath: "patch.jsonl",
    });

    store.updateThread(thread.id, { wakeTier: "urgent" });
    const afterOrigin = store.updateThread(thread.id, { origin: "reflection" });
    expect(afterOrigin.wakeTier).toBe("urgent");
    expect(afterOrigin.origin).toBe("reflection");

    const seg = store.createSegment({
      ownerId: thread.id,
      provider: "codex",
      model: "model-a",
    });
    store.updateSegment(seg.id, { nativeSessionId: "ses_1" });
    const afterSeal = store.updateSegment(seg.id, { status: "sealed", sealReason: "manual" });
    expect(afterSeal.model).toBe("model-a");
    expect(afterSeal.nativeSessionId).toBe("ses_1");
    expect(afterSeal.status).toBe("sealed");
    expect(afterSeal.sealReason).toBe("manual");
    expect(afterSeal.endedAt).toBeDefined();
    store.close();
  });

  it("rolls back a failed duplicate wiki proposal replacement and suppresses onSuperseded callbacks", () => {
    const store = new SqliteLedgerStore(":memory:");
    const base = {
      threadId: "main" as const,
      action: "upsert" as const,
      diffText: "+line",
      contentText: "content",
      reason: "test",
      sourceEntries: ["ent_1"],
    };
    const old = store.createWikiProposal({ ...base, path: "/a.md" });
    const other = store.createWikiProposal({ ...base, path: "/b.md" });
    const onSuperseded = vi.fn();

    expect(() =>
      store.createWikiProposal({ ...base, path: "/a.md", id: other.id }, onSuperseded),
    ).toThrow(/UNIQUE/);
    expect(onSuperseded).not.toHaveBeenCalled();
    expect(store.getWikiProposal(old.id)).toEqual(old);

    const replacement = store.createWikiProposal(
      { ...base, path: "/a.md", diffText: "+corrected" },
      onSuperseded,
    );
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ id: old.id, status: "rejected" }),
    );
    expect(store.getWikiProposal(old.id)?.status).toBe("rejected");
    expect(store.getWikiProposal(replacement.id)?.status).toBe("pending");
    store.close();
  });
});
