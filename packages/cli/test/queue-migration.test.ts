import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BlobHash } from "@pitchfork/core";
import {
  CORE_WORKER_EAGER_MCP_TOOLS,
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { startPitchforkDaemon } from "../src/server.js";
import { createTasksExtension, tasksStoreFor } from "../src/extensions/tasks.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-queue-migration-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedLegacyTasksDb(dataDir: string, opts?: { includeMetaJson?: boolean }): string {
  const dbDir = path.join(dataDir, "ext", "tasks");
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, "tasks.db");
  const db = new DatabaseSync(dbPath);
  const includeMetaJson = opts?.includeMetaJson !== false;
  try {
    db.exec(`
      CREATE TABLE tasks (
        id               TEXT PRIMARY KEY,
        title            TEXT NOT NULL,
        notes            TEXT NOT NULL DEFAULT '',
        state            TEXT NOT NULL CHECK (state IN ('open', 'in_progress', 'needs_you', 'done')) DEFAULT 'open',
        priority         INTEGER NOT NULL DEFAULT 100,
        owner_id         TEXT NULL,
        claimed_by       TEXT NULL,
        wiki_path        TEXT NULL,
        parent_task_id   TEXT NULL,
        depends_on_json  TEXT NOT NULL DEFAULT '[]',
        queue_order      INTEGER NULL,
        held             INTEGER NOT NULL DEFAULT 0,
        ephemeral        INTEGER NOT NULL DEFAULT 0,
        ledger_seq       INTEGER NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        ${includeMetaJson ? "meta_json TEXT NOT NULL DEFAULT '{}'," : ""}
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        closed_at        TEXT NULL
      );
      CREATE INDEX idx_tasks_queue ON tasks(owner_id, state, held, queue_order, priority, created_at);
      CREATE INDEX idx_tasks_pool ON tasks(state, held, priority, created_at);

      CREATE TABLE queue_settings (
        owner_id         TEXT PRIMARY KEY,
        auto_advance     INTEGER NOT NULL DEFAULT 1,
        auto_pull_global INTEGER NOT NULL DEFAULT 0,
        paused_reason    TEXT NULL,
        active_task_id   TEXT NULL
      );
    `);

    const cols = includeMetaJson
      ? "(id, title, notes, state, priority, owner_id, queue_order, held, ephemeral, attachments_json, meta_json, created_at, updated_at)"
      : "(id, title, notes, state, priority, owner_id, queue_order, held, ephemeral, attachments_json, created_at, updated_at)";
    const insert = includeMetaJson
      ? db.prepare(`INSERT INTO tasks ${cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      : db.prepare(`INSERT INTO tasks ${cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    const blob = `sha256:${"a".repeat(64)}`;
    const insertRow = (
      id: string,
      title: string,
      notes: string,
      state: string,
      priority: number,
      ownerId: string | null,
      queueOrder: number | null,
      held: number,
      ephemeral: number,
      attachmentsJson: string,
      metaJson: string,
      ts: string,
    ) => {
      if (includeMetaJson) {
        insert.run(
          id,
          title,
          notes,
          state,
          priority,
          ownerId,
          queueOrder,
          held,
          ephemeral,
          attachmentsJson,
          metaJson,
          ts,
          ts,
        );
      } else {
        insert.run(
          id,
          title,
          notes,
          state,
          priority,
          ownerId,
          queueOrder,
          held,
          ephemeral,
          attachmentsJson,
          ts,
          ts,
        );
      }
    };

    // Valid open composer messages on main (out-of-order queue_order to test ordering).
    insertRow(
      "tsk_q2",
      "Second queued message",
      "Extra detail",
      "open",
      100,
      "main",
      10,
      1,
      1,
      JSON.stringify([blob]),
      JSON.stringify({ topicId: "top_alpha", quotedText: "quote line" }),
      "2027-01-01T00:02:00.000Z",
    );
    insertRow(
      "tsk_q1",
      "First queued message",
      "",
      "open",
      100,
      "main",
      2,
      0,
      1,
      "[]",
      JSON.stringify({ groupId: "grp_legacy" }),
      "2027-01-01T00:01:00.000Z",
    );
    // Valid open composer message on a thread owner.
    insertRow(
      "tsk_thr_q1",
      "Thread follow-up",
      "",
      "open",
      100,
      "thr_01TESTTHREAD000000000000",
      0,
      0,
      1,
      "[]",
      "{}",
      "2027-01-01T00:03:00.000Z",
    );
    // Legacy durable rows that must NEVER leak into composer trays.
    insertRow(
      "tsk_global",
      "Legacy global pool backlog",
      "Do later",
      "open",
      10,
      null,
      null,
      0,
      0,
      "[]",
      "{}",
      "2027-01-01T00:00:10.000Z",
    );
    insertRow(
      "tsk_owned_durable",
      "Legacy durable task parked on main",
      "",
      "open",
      50,
      "main",
      0,
      0,
      0,
      "[]",
      "{}",
      "2027-01-01T00:00:20.000Z",
    );
    insertRow(
      "tsk_needs_you",
      "Legacy needs_you task",
      "",
      "needs_you",
      10,
      "main",
      1,
      0,
      0,
      "[]",
      "{}",
      "2027-01-01T00:00:30.000Z",
    );
    insertRow(
      "tsk_done_eph",
      "Already finished ephemeral",
      "",
      "done",
      100,
      "main",
      null,
      0,
      1,
      "[]",
      "{}",
      "2027-01-01T00:00:40.000Z",
    );
    insertRow(
      "tsk_in_prog_eph",
      "In-flight ephemeral at crash",
      "",
      "in_progress",
      100,
      "main",
      null,
      0,
      1,
      "[]",
      "{}",
      "2027-01-01T00:00:50.000Z",
    );

    db.prepare(
      `INSERT INTO queue_settings (owner_id, auto_advance, auto_pull_global, paused_reason, active_task_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("main", 0, 1, "Legacy pause", "tsk_owned_durable");
    db.prepare(
      `INSERT INTO queue_settings (owner_id, auto_advance, auto_pull_global, paused_reason, active_task_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("thr_01TESTTHREAD000000000000", 1, 1, null, "tsk_thr_q1");
  } finally {
    db.close();
  }
  return dbPath;
}

async function openQueueHarness(dir: string) {
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  providers.register(
    new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  const mcp = new PitchforkMcpServer(runtime);
  const host = new ExtensionHost({ runtime, mcp, dataDir: dir });
  try {
    await host.register(createTasksExtension());
  } catch (err) {
    await host.stopAll();
    await runtime.shutdown();
    store.close();
    throw err;
  }
  return {
    store,
    runtime,
    mcp,
    host,
    close: async () => {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    },
  };
}

describe("composer queue migration and isolation", () => {
  it("atomically migrates open ephemeral messages, drops legacy pool rows, cleans queue_settings, and is restart-safe", async () => {
    const dir = makeTempDir();
    const dbPath = seedLegacyTasksDb(dir);

    const h1 = await openQueueHarness(dir);
    try {
      const qs = tasksStoreFor(h1.runtime)!;
      const mainItems = qs.listQueuedMessages("main");
      expect(mainItems.map((m) => m.id)).toEqual(["tsk_q1", "tsk_q2"]);
      expect(mainItems[0]).toMatchObject({
        id: "tsk_q1",
        text: "First queued message",
        groupId: "grp_legacy",
      });
      expect(mainItems[0]?.held).toBeUndefined();
      expect(mainItems[1]).toMatchObject({
        id: "tsk_q2",
        text: "Second queued message\n\nExtra detail",
        held: true,
        topicId: "top_alpha",
        quotedText: "quote line",
      });
      expect(mainItems[1]?.attachments).toEqual([`sha256:${"a".repeat(64)}`]);

      const thrItems = qs.listQueuedMessages("thr_01TESTTHREAD000000000000" as never);
      expect(thrItems.map((m) => m.id)).toEqual(["tsk_thr_q1"]);

      const all = qs.listAllQueuedMessages();
      expect(Object.keys(all).sort()).toEqual(["main", "thr_01TESTTHREAD000000000000"]);

      // Verify schema cleanup and orphaned active_task_id clearing.
      const db = new DatabaseSync(dbPath);
      try {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as { name: string }[];
        expect(tables.map((t) => t.name)).toContain("queued_messages");
        expect(tables.map((t) => t.name)).toContain("queue_settings");
        expect(tables.map((t) => t.name)).not.toContain("tasks");

        const settingsCols = db.prepare("PRAGMA table_info(queue_settings)").all() as {
          name: string;
        }[];
        expect(settingsCols.map((c) => c.name)).not.toContain("auto_pull_global");

        const mainSettings = db
          .prepare(
            "SELECT auto_advance, paused_reason, active_task_id FROM queue_settings WHERE owner_id = 'main'",
          )
          .get() as {
          auto_advance: number;
          paused_reason: string | null;
          active_task_id: string | null;
        };
        expect(mainSettings).toEqual({
          auto_advance: 0,
          paused_reason: "Legacy pause",
          active_task_id: null,
        });

        const thrSettings = db
          .prepare(
            "SELECT auto_advance, paused_reason, active_task_id FROM queue_settings WHERE owner_id = 'thr_01TESTTHREAD000000000000'",
          )
          .get() as {
          auto_advance: number;
          paused_reason: string | null;
          active_task_id: string | null;
        };
        expect(thrSettings).toEqual({
          auto_advance: 1,
          paused_reason: null,
          active_task_id: "tsk_thr_q1",
        });

        const orders = db
          .prepare(
            "SELECT id, queue_order FROM queued_messages WHERE owner_id = 'main' ORDER BY queue_order ASC",
          )
          .all() as { id: string; queue_order: number }[];
        expect(orders).toEqual([
          { id: "tsk_q1", queue_order: 0 },
          { id: "tsk_q2", queue_order: 1 },
        ]);
      } finally {
        db.close();
      }
    } finally {
      await h1.close();
    }

    // Reopen to confirm migration is idempotent across restarts.
    const h2 = await openQueueHarness(dir);
    try {
      const qs = tasksStoreFor(h2.runtime)!;
      expect(qs.listQueuedMessages("main").map((m) => m.id)).toEqual(["tsk_q1", "tsk_q2"]);
      expect(
        qs.listQueuedMessages("thr_01TESTTHREAD000000000000" as never).map((m) => m.id),
      ).toEqual(["tsk_thr_q1"]);
    } finally {
      await h2.close();
    }
  });

  it("migrates legacy tasks table without meta_json column cleanly", async () => {
    const dir = makeTempDir();
    seedLegacyTasksDb(dir, { includeMetaJson: false });

    const h = await openQueueHarness(dir);
    try {
      const qs = tasksStoreFor(h.runtime)!;
      expect(qs.listQueuedMessages("main").map((m) => m.id)).toEqual(["tsk_q1", "tsk_q2"]);
    } finally {
      await h.close();
    }
  });

  it("supports full composer queue lifecycle and unregisters all retired task-pool MCP tools", async () => {
    const dir = makeTempDir();
    const h = await openQueueHarness(dir);
    try {
      // No retired MCP tools or Global Tasks view.
      expect(CORE_WORKER_EAGER_MCP_TOOLS).not.toContain("tasks_update");
      const supTok = h.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const listRes = await h.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const toolNames = ((listRes.result as { tools: { name: string }[] }).tools ?? []).map(
        (t) => t.name,
      );
      for (const retired of [
        "tasks_list",
        "tasks_create",
        "tasks_update",
        "tasks_delete",
        "tasks_pull",
      ]) {
        expect(toolNames).not.toContain(retired);
      }

      const tasksManifest = h.host.listManifests().find((m) => m.id === "tasks");
      expect(tasksManifest?.views.some((v) => v.id === "tasks")).toBe(false);
      expect(tasksManifest?.views.some((v) => v.id === "queue")).toBe(true);

      const qs = tasksStoreFor(h.runtime)!;
      const blob = `sha256:${"b".repeat(64)}` as BlobHash;

      // Enqueue held messages, edit, move up, reorder, group, ungroup, delete.
      const a = qs.enqueueMessage("main", {
        text: "Alpha",
        held: true,
        attachmentBlobs: [blob],
      }).item;
      const b = qs.enqueueMessage("main", { text: "Beta", held: true }).item;
      const c = qs.enqueueMessage("main", { text: "Gamma", held: true }).item;
      expect(qs.hasUnheldQueuedMessages("main")).toBe(false);

      const edited = qs.editQueuedMessage(b.id, "Beta edited");
      expect(edited?.item.text).toBe("Beta edited");

      const moved = qs.moveQueuedMessageUp(c.id);
      expect(moved?.items.map((m) => m.id)).toEqual([a.id, c.id, b.id]);

      const reordered = qs.reorderQueuedMessages([b.id, a.id, c.id], "main");
      expect(reordered.items.map((m) => m.id)).toEqual([b.id, a.id, c.id]);

      const grouped = qs.groupQueuedMessages([b.id, c.id]);
      expect(grouped.groupId).toMatch(/^grp_/);
      expect(grouped.items.map((m) => m.id)).toEqual([b.id, c.id, a.id]);

      // Deleting one member of a 2-item group automatically clears groupId on the survivor.
      const del = qs.deleteQueuedMessage(b.id);
      expect(del?.ok).toBe(true);
      expect(del?.items.find((m) => m.id === c.id)?.groupId).toBeUndefined();

      // Re-group remaining 2 items and explicitly ungroup.
      const regrouped = qs.groupQueuedMessages([a.id, c.id]);
      const ungrouped = qs.ungroupQueuedMessages({ groupId: regrouped.groupId });
      expect(ungrouped?.items.every((m) => m.groupId === undefined)).toBe(true);

      // Pause / resume auto-advance cleanly.
      const paused = await h.host.invokeAction("tasks", "toggle_pause", {
        ownerId: "main",
        paused: true,
      });
      expect((paused.data as { settings: { autoAdvance: boolean } }).settings.autoAdvance).toBe(
        false,
      );
      const resumed = await h.host.invokeAction("tasks", "set_auto_advance", {
        ownerId: "main",
        autoAdvance: true,
      });
      expect((resumed.data as { settings: { autoAdvance: boolean } }).settings.autoAdvance).toBe(
        true,
      );

      // Fork a queued message into a worker thread and confirm it is removed from the queue.
      const forked = await qs.forkQueuedMessageNow(a.id);
      expect(forked?.thread.id).toBeTruthy();
      expect(qs.listQueuedMessages("main").map((m) => m.id)).toEqual([c.id]);

      // Send now dispatches and clears the item from the queue.
      const sent = await qs.sendQueuedMessageNow(c.id);
      expect(sent?.dispatched).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(qs.listQueuedMessages("main")).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("isolates ungroupQueuedMessages strictly per owner when two owners share a groupId", async () => {
    const dir = makeTempDir();
    const h = await openQueueHarness(dir);
    try {
      const qs = tasksStoreFor(h.runtime)!;
      const otherOwner = "thr_01OWNERB000000000000000000" as never;
      const sharedGroup = "grp_shared_collision";

      const m1 = qs.enqueueMessage("main", {
        text: "Main 1",
        held: true,
        groupId: sharedGroup,
      }).item;
      const m2 = qs.enqueueMessage("main", {
        text: "Main 2",
        held: true,
        groupId: sharedGroup,
      }).item;
      const t1 = qs.enqueueMessage(otherOwner, {
        text: "Thread 1",
        held: true,
        groupId: sharedGroup,
      }).item;
      const t2 = qs.enqueueMessage(otherOwner, {
        text: "Thread 2",
        held: true,
        groupId: sharedGroup,
      }).item;

      // Ambiguous cross-owner ungroup without ownerId must reject cleanly without mutating either owner.
      expect(() => qs.ungroupQueuedMessages({ groupId: sharedGroup })).toThrow(/multiple owners/i);
      expect(qs.listQueuedMessages("main").every((m) => m.groupId === sharedGroup)).toBe(true);
      expect(qs.listQueuedMessages(otherOwner).every((m) => m.groupId === sharedGroup)).toBe(true);

      // Explicit owner mismatch with id is scoped in SQL and returns null without mutating either owner.
      expect(qs.ungroupQueuedMessages({ id: m1.id, ownerId: otherOwner })).toBeNull();
      expect(qs.listQueuedMessages("main").find((m) => m.id === m1.id)?.groupId).toBe(sharedGroup);

      // Track queue_updated events to confirm only Main is emitted when ungrouping Main.
      const emittedOwners: string[] = [];
      const unsub = h.runtime.onEvent((ev) => {
        if (ev.type === "queue_updated") emittedOwners.push(ev.ownerId);
      });

      try {
        const res = qs.ungroupQueuedMessages({ groupId: sharedGroup, ownerId: "main" });
        expect(res?.ownerId).toBe("main");
        expect(res?.items.map((m) => m.id)).toEqual([m1.id, m2.id]);
        expect(res?.items.every((m) => m.groupId === undefined)).toBe(true);

        // Other owner's group must remain completely untouched.
        const otherItems = qs.listQueuedMessages(otherOwner);
        expect(otherItems.map((m) => m.id)).toEqual([t1.id, t2.id]);
        expect(otherItems.every((m) => m.groupId === sharedGroup)).toBe(true);
        expect(emittedOwners).toEqual(["main"]);
      } finally {
        unsub();
      }
    } finally {
      await h.close();
    }
  });

  it("rolls back legacy migration cleanly on mid-migration failure and succeeds on retry", async () => {
    const dir = makeTempDir();
    const dbPath = seedLegacyTasksDb(dir);

    // Pre-create queued_messages with a fault trigger that aborts on the 2nd inserted row.
    const faultDb = new DatabaseSync(dbPath);
    try {
      faultDb.exec(`
        CREATE TABLE queued_messages (
          id               TEXT PRIMARY KEY,
          owner_id         TEXT NOT NULL,
          text             TEXT NOT NULL,
          state            TEXT NOT NULL CHECK (state IN ('open', 'in_progress')) DEFAULT 'open',
          queue_order      INTEGER NOT NULL DEFAULT 0,
          held             INTEGER NOT NULL DEFAULT 0,
          attachments_json TEXT NOT NULL DEFAULT '[]',
          meta_json        TEXT NOT NULL DEFAULT '{}',
          created_at       TEXT NOT NULL,
          updated_at       TEXT NOT NULL
        );
        CREATE TRIGGER fault_on_second_row
        BEFORE INSERT ON queued_messages
        WHEN NEW.id = 'tsk_q2'
        BEGIN
          SELECT RAISE(ABORT, 'simulated disk/constraint failure');
        END;
      `);
    } finally {
      faultDb.close();
    }

    // First startup must fail and ROLLBACK cleanly.
    await expect(openQueueHarness(dir)).rejects.toThrow(/simulated disk\/constraint failure/);

    const verifyDb = new DatabaseSync(dbPath);
    try {
      const tables = verifyDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[];
      expect(tables.map((t) => t.name)).toContain("tasks");
      const legacyCount = (
        verifyDb.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }
      ).c;
      expect(legacyCount).toBe(8);
      const migratedCount = (
        verifyDb.prepare("SELECT COUNT(*) AS c FROM queued_messages").get() as { c: number }
      ).c;
      expect(migratedCount).toBe(0);

      // Clear the simulated fault so retry can proceed.
      verifyDb.exec("DROP TRIGGER fault_on_second_row");
    } finally {
      verifyDb.close();
    }

    // Retry must succeed atomically and preserve all open ephemeral composer messages.
    const h = await openQueueHarness(dir);
    try {
      const qs = tasksStoreFor(h.runtime)!;
      expect(qs.listQueuedMessages("main").map((m) => m.id)).toEqual(["tsk_q1", "tsk_q2"]);
      expect(
        qs.listQueuedMessages("thr_01TESTTHREAD000000000000" as never).map((m) => m.id),
      ).toEqual(["tsk_thr_q1"]);
    } finally {
      await h.close();
    }
  });

  it("rejects invalid ownerId/owner payloads on POST /api/v1/queue/ungroup with 400 and scopes id lookups by owner", async () => {
    const dir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
        apiToken: "ungroup-tok",
      }),
      providers,
      enableUnixSocket: false,
      loadUserExtensions: false,
    });
    const headers = {
      Authorization: "Bearer ungroup-tok",
      "Content-Type": "application/json",
    };

    try {
      const qs = tasksStoreFor(daemon.runtime)!;
      const otherOwner = "thr_01HWNERB000000000000000000" as never;
      const sharedGroup = "grp_http_shared";
      const m1 = qs.enqueueMessage("main", {
        text: "Main 1",
        held: true,
        groupId: sharedGroup,
      }).item;
      qs.enqueueMessage("main", { text: "Main 2", held: true, groupId: sharedGroup });
      qs.enqueueMessage(otherOwner, { text: "Thread 1", held: true, groupId: sharedGroup });
      qs.enqueueMessage(otherOwner, { text: "Thread 2", held: true, groupId: sharedGroup });

      for (const badBody of [
        { groupId: sharedGroup, ownerId: 123 },
        { groupId: sharedGroup, ownerId: true },
        { groupId: sharedGroup, ownerId: {} },
        { groupId: sharedGroup, ownerId: [] },
        { groupId: sharedGroup, ownerId: null },
        { groupId: sharedGroup, ownerId: "   " },
        { groupId: sharedGroup, owner: 42 },
        { groupId: sharedGroup, owner: "" },
        { groupId: sharedGroup, ownerId: "main", owner: otherOwner },
      ]) {
        const res = await fetch(`${daemon.baseUrl}/api/v1/queue/ungroup`, {
          method: "POST",
          headers,
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(400);
      }

      // Neither owner's group may be touched by rejected requests.
      expect(qs.listQueuedMessages("main").every((m) => m.groupId === sharedGroup)).toBe(true);
      expect(qs.listQueuedMessages(otherOwner).every((m) => m.groupId === sharedGroup)).toBe(true);

      // Mismatched (id, ownerId) lookup fails in SQL and returns 404 cleanly.
      const mismatchRes = await fetch(`${daemon.baseUrl}/api/v1/queue/ungroup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: m1.id, ownerId: otherOwner }),
      });
      expect(mismatchRes.status).toBe(404);
      expect(qs.listQueuedMessages("main").every((m) => m.groupId === sharedGroup)).toBe(true);

      // Scoped ungroup succeeds only for Main.
      const okRes = await fetch(`${daemon.baseUrl}/api/v1/queue/ungroup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ groupId: sharedGroup, ownerId: "main" }),
      });
      expect(okRes.status).toBe(200);
      expect(qs.listQueuedMessages("main").every((m) => m.groupId === undefined)).toBe(true);
      expect(qs.listQueuedMessages(otherOwner).every((m) => m.groupId === sharedGroup)).toBe(true);
    } finally {
      await daemon.close();
    }
  });
});
