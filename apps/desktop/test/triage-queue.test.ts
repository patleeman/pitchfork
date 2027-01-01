import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FkdClient } from "../src/lib/api";
import {
  api,
  data,
  editQueued,
  enqueueMessage,
  handleEvent,
  moveQueuedUp,
  removeQueued,
  sendMessage,
  sendQueuedNow,
  setReplyTo,
  turnsStore,
  ui,
} from "../src/lib/app";
import { createDemoBackend } from "../src/lib/demo";
import type { RawRequest, Transport } from "../src/lib/transport";
import type { LedgerEntry, LedgerTag, QueuedMessage, ThreadRecord } from "../src/lib/types";

const MOCK_THREAD: ThreadRecord = {
  id: "thr_autofork_1",
  parentId: "main",
  rootAncestorId: "thr_autofork_1",
  depth: 1,
  forkRef: "seq:42",
  title: "Audit CI caches",
  goal: "Audit all CI cache retention settings",
  role: "worker",
  status: "active",
  interactive: false,
  host: "atlas",
  wikiCommit: "abc1234",
  wikiPaths: ["/root.md"],
  createdAt: "2026-12-26T18:00:00.000Z",
  updatedAt: "2026-12-26T18:00:00.000Z",
};

const MOCK_ENTRY: LedgerEntry = {
  seq: 42,
  id: "ent_42",
  actor: "human",
  createdAt: "2026-12-26T18:00:00.000Z",
  refs: [],
  kind: "message",
  role: "human",
  text: "Separately audit all CI cache retention settings.",
};

const MOCK_TAG: LedgerTag = {
  ledgerSeq: 42,
  topicId: null,
  threadId: "thr_autofork_1",
  routing: "auto_fork",
  confidence: 0.94,
  reason: "independent task",
  source: "decision",
  updatedAt: "2026-12-26T18:00:00.000Z",
};

const MOCK_QUEUED: QueuedMessage = {
  id: "tsk_q_1",
  text: "Follow up on current turn",
  createdAt: "2026-12-26T18:00:00.000Z",
  reasoningLevel: "high",
  attachments: ["sha256:deadbeef"],
};

describe("FkdClient unified sendMessage and server queue routes", () => {
  it("routes queue CRUD and send-now cleanly against /api/v1/queue", async () => {
    const requests: RawRequest[] = [];
    const items: QueuedMessage[] = [MOCK_QUEUED];
    const transport: Transport = {
      async request(req) {
        requests.push(req);
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/queue" && req.method === "GET") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ownerId: "main", items }),
          };
        }
        if (url.pathname === "/api/v1/queue" && req.method === "POST") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ item: MOCK_QUEUED, items }),
          };
        }
        if (url.pathname === "/api/v1/queue/tsk_q_1" && req.method === "PATCH") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ item: { ...MOCK_QUEUED, text: "Edited" }, items }),
          };
        }
        if (url.pathname === "/api/v1/queue/tsk_q_1/move-up") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items }),
          };
        }
        if (url.pathname === "/api/v1/queue/tsk_q_1/send-now") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ dispatched: true, items: [] }),
          };
        }
        if (url.pathname === "/api/v1/queue/tsk_q_1" && req.method === "DELETE") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, items: [] }),
          };
        }
        return { status: 404, contentType: "application/json", body: "{}" };
      },
    };

    const client = new FkdClient({ baseUrl: "http://127.0.0.1:4790", transport });
    expect((await client.queue("main")).items).toEqual(items);
    expect(
      (await client.enqueueMessage("main", "Follow up", { reasoningLevel: "high" })).item.id,
    ).toBe("tsk_q_1");
    expect((await client.editQueued("tsk_q_1", "Edited")).item.text).toBe("Edited");
    expect((await client.moveQueuedUp("tsk_q_1")).items).toEqual(items);
    expect((await client.sendQueuedNow("tsk_q_1")).dispatched).toBe(true);
    expect((await client.deleteQueued("tsk_q_1")).ok).toBe(true);
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /api/v1/queue",
      "POST /api/v1/queue",
      "PATCH /api/v1/queue/tsk_q_1",
      "POST /api/v1/queue/tsk_q_1/move-up",
      "POST /api/v1/queue/tsk_q_1/send-now",
      "DELETE /api/v1/queue/tsk_q_1",
    ]);
  });

  it("supports server-owned queue CRUD end-to-end inside DemoBackend", async () => {
    const demo = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: demo.transport });
    const events: unknown[] = [];
    const sub = demo.subscribe((ev) => events.push(ev));

    try {
      const a = await client.enqueueMessage("main", "Draft A");
      const b = await client.enqueueMessage("main", "Draft B");
      expect(b.items.map((i) => i.text)).toEqual(["Draft A", "Draft B"]);

      const edited = await client.editQueued(b.item.id, "Draft B edited");
      expect(edited.items.map((i) => i.text)).toEqual(["Draft A", "Draft B edited"]);

      const moved = await client.moveQueuedUp(b.item.id);
      expect(moved.items.map((i) => i.text)).toEqual(["Draft B edited", "Draft A"]);

      const deleted = await client.deleteQueued(a.item.id);
      expect(deleted.items.map((i) => i.text)).toEqual(["Draft B edited"]);

      const sent = await client.sendQueuedNow(b.item.id);
      expect(sent.dispatched).toBe(true);
      expect(sent.items).toEqual([]);
      expect(events.some((e) => (e as { type?: string }).type === "queue_updated")).toBe(true);
    } finally {
      sub.close();
    }
  });
});

describe("Desktop thin-client sendMessage and queue_updated WS sync", () => {
  beforeEach(() => {
    turnsStore.set({
      turns: {
        main: {
          turnId: "t_busy",
          ownerId: "main",
          provider: "codex",
          startedAt: "2026-12-26T18:00:00.000Z",
          text: "working...",
          thinking: "",
          tools: [],
        },
      },
    });
    data.set({
      mode: "demo",
      branchId: null,
      queue: {},
      attachments: {},
      threads: {},
      threadMeta: {},
      ledgerTags: {},
      notice: null,
    });
    ui.set({ replyTo: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    turnsStore.set({ turns: {} });
    data.set({ queue: {}, attachments: {}, notice: null });
    ui.set({ replyTo: null });
  });

  it("delegates directly to client.sendMessage and handles auto_forked cleanly", async () => {
    const sendSpy = vi.spyOn(api(), "sendMessage").mockResolvedValue({
      action: "auto_forked",
      autoForked: true,
      entry: MOCK_ENTRY,
      thread: MOCK_THREAD,
      tag: MOCK_TAG,
    });
    vi.spyOn(api(), "threads").mockResolvedValue([MOCK_THREAD]);
    vi.spyOn(api(), "statusBoard").mockRejectedValue(new Error("skip"));

    data.set({
      attachments: {
        main: [
          {
            hash: "sha256:deadbeef",
            filename: "spec.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      },
    });
    setReplyTo({ entryId: "ent_1", seq: 1, snippet: "context" });

    const ok = await sendMessage("Separately audit all CI cache retention settings.", "main");
    expect(ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith(
      "main",
      "Separately audit all CI cache retention settings.",
      expect.objectContaining({
        attachmentBlobs: ["sha256:deadbeef"],
        replyToEntryId: "ent_1",
        quotedText: "context",
      }),
    );
    expect(data.get().queue.main ?? []).toHaveLength(0);
    expect(data.get().attachments.main ?? []).toHaveLength(0);
    expect(ui.get().replyTo).toBeNull();
    expect(data.get().threads["thr_autofork_1"]?.title).toBe("Audit CI caches");
    expect(data.get().ledgerTags[42]?.routing).toBe("auto_fork");
    expect(data.get().notice?.text).toBe('Auto-forked "Audit CI caches" — Main stays open');
  });

  it("handles server-queued response and deduplicates against WS queue_updated events", async () => {
    vi.spyOn(api(), "sendMessage").mockResolvedValue({
      accepted: true,
      action: "queued",
      queued: true,
      item: MOCK_QUEUED,
    });

    const ok = await sendMessage("Follow up on current turn", "main");
    expect(ok).toBe(true);
    expect(data.get().queue.main).toEqual([MOCK_QUEUED]);

    // WS queue_updated from another client (e.g. TUI) replaces queue authoritatively.
    handleEvent({
      type: "queue_updated",
      ownerId: "main",
      items: [
        { ...MOCK_QUEUED, text: "Edited from TUI" },
        { id: "tsk_q_2", text: "Added from TUI", createdAt: "2026-12-26T18:01:00.000Z" },
      ],
    });
    expect(data.get().queue.main?.map((q) => q.text)).toEqual([
      "Edited from TUI",
      "Added from TUI",
    ]);

    // turn_finished never triggers client-side draining (fkd owns draining).
    const drainSpy = vi.spyOn(api(), "sendMessage");
    handleEvent({ type: "turn_finished", ownerId: "main", status: "completed" });
    expect(drainSpy).toHaveBeenCalledTimes(1); // Only the initial call above
  });

  it("forwards queue mutations (enqueue, edit, move-up, remove, send-now) to fkd client", async () => {
    const itemA: QueuedMessage = { id: "tsk_a", text: "A", createdAt: "2026-12-26T18:00:00.000Z" };
    const itemB: QueuedMessage = { id: "tsk_b", text: "B", createdAt: "2026-12-26T18:01:00.000Z" };
    vi.spyOn(api(), "enqueueMessage").mockResolvedValue({ item: itemA, items: [itemA, itemB] });
    vi.spyOn(api(), "editQueued").mockResolvedValue({
      item: { ...itemB, text: "B2" },
      items: [itemA, { ...itemB, text: "B2" }],
    });
    vi.spyOn(api(), "moveQueuedUp").mockResolvedValue({
      items: [{ ...itemB, text: "B2" }, itemA],
    });
    vi.spyOn(api(), "deleteQueued").mockResolvedValue({ ok: true, items: [itemA] });
    vi.spyOn(api(), "sendQueuedNow").mockResolvedValue({ dispatched: true, items: [] });

    expect(await enqueueMessage("main", "A")).toBe(true);
    expect(data.get().queue.main?.map((q) => q.id)).toEqual(["tsk_a", "tsk_b"]);

    expect(await editQueued("main", "tsk_b", "B2")).toBe(true);
    expect(data.get().queue.main?.map((q) => q.text)).toEqual(["A", "B2"]);

    expect(await moveQueuedUp("main", "tsk_b")).toBe(true);
    expect(data.get().queue.main?.map((q) => q.id)).toEqual(["tsk_b", "tsk_a"]);

    expect(await removeQueued("main", "tsk_b")).toBe(true);
    expect(data.get().queue.main?.map((q) => q.id)).toEqual(["tsk_a"]);

    expect(await sendQueuedNow("main", "tsk_a")).toBe(true);
    expect(data.get().queue.main).toEqual([]);
  });
});
