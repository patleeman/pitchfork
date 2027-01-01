import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FkdClient, FkdError } from "../src/lib/api";
import {
  api,
  data,
  dismissStatusItem,
  effectiveTopicFilters,
  sendMessage,
  setTopicFilter,
  setTopicFilters,
  toggleTopicFilter,
  ui,
} from "../src/lib/app";
import { createDemoBackend } from "../src/lib/demo";
import { filterStatusBoardByTopic } from "../src/lib/status-board";
import {
  buildMainTimeline,
  isInterleavedReply,
  resolveInterleavedReply,
} from "../src/lib/timeline";
import {
  filterDesignsByTopicScope,
  filterPagesByTopicScope,
  formatTopicFiltersLabel,
  matchesTopicFilters,
  normalizeTopicFilters,
  toggleTopicFilterId,
} from "../src/lib/topics";
import type { RawRequest, RawResponse } from "../src/lib/transport";
import type {
  DesignSummary,
  LedgerEntry,
  LedgerTag,
  PageSummary,
  StatusBoardItem,
  StatusBoardResponse,
  Topic,
} from "../src/lib/types";

function makeMsg(
  seq: number,
  id: string,
  role: "human" | "assistant",
  text: string,
  opts?: {
    replyTo?: string;
    replyToEntryId?: string;
    concurrentFork?: boolean;
    createdAt?: string;
  },
): Extract<LedgerEntry, { kind: "message" }> {
  return {
    seq,
    id,
    actor: role === "human" ? "alex" : "assistant",
    createdAt: opts?.createdAt ?? `2026-12-28T10:00:${String(seq).padStart(2, "0")}.000Z`,
    refs: opts?.replyTo ? [{ target: opts.replyTo, relation: "replies_to" }] : [],
    kind: "message",
    role,
    text,
    ...(opts?.replyToEntryId ? { replyToEntryId: opts.replyToEntryId } : {}),
    ...(opts?.concurrentFork ? { concurrentFork: true } : {}),
  };
}

function makeTopic(id: string, title: string, patch?: Partial<Topic>): Topic {
  return {
    id,
    title,
    status: "active",
    summary: "",
    threadIds: [],
    pageIds: [],
    designIds: [],
    ...patch,
  };
}

describe("Feature 1: Interleaved / concurrent reply detection", () => {
  it("returns false for normal sequential replies and true for concurrent/out-of-order replies", () => {
    const ledger: LedgerEntry[] = [
      makeMsg(1, "ent_1", "human", "Explain how the queue works in detail."),
      makeMsg(2, "ent_2", "assistant", "Here is the normal sequential answer.", {
        replyTo: "ent_1",
      }),
      makeMsg(3, "ent_3", "human", "Also check the desktop titlebar padding."),
      makeMsg(4, "ent_4", "human", "And verify the build script."),
      makeMsg(5, "ent_5", "assistant", "Titlebar padding looks tight and aligned.", {
        replyTo: "ent_3",
      }),
      makeMsg(6, "ent_6", "assistant", "Build script passed cleanly.", {
        replyTo: "ent_4",
      }),
    ];

    // Sequential reply (ent_2 directly follows ent_1) stays plain & unboxed.
    expect(
      isInterleavedReply(
        ledger[1] as Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" },
        ledger,
      ),
    ).toBe(false);
    expect(
      resolveInterleavedReply(
        ledger[1] as Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" },
        ledger,
      ),
    ).toEqual({
      interleaved: false,
    });

    // Interleaved reply (ent_5 replies to ent_3 with ent_4 in between).
    const res5 = resolveInterleavedReply(
      ledger[4] as Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" },
      ledger,
    );
    expect(res5.interleaved).toBe(true);
    expect(res5.replyToEntryId).toBe("ent_3");
    expect(res5.replyToSeq).toBe(3);
    expect(res5.snippet).toBe("Also check the desktop titlebar padding.");

    // Interleaved reply (ent_6 replies to ent_4 with ent_5 in between).
    const res6 = resolveInterleavedReply(
      ledger[5] as Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" },
      ledger,
    );
    expect(res6.interleaved).toBe(true);
    expect(res6.replyToEntryId).toBe("ent_4");
    expect(res6.replyToSeq).toBe(4);
    expect(res6.snippet).toBe("And verify the build script.");
  });

  it("detects live concurrent ActiveTurn replies and explicit concurrentFork flags", () => {
    const ledger: LedgerEntry[] = [
      makeMsg(1, "ent_1", "human", "First question about routing."),
      makeMsg(2, "ent_2", "human", "Second quick question."),
    ];

    // Live turn replying to ent_2 (most recent human message) without concurrentFork -> sequential.
    expect(isInterleavedReply({ replyToEntryId: "ent_2" }, ledger)).toBe(false);

    // Live turn replying to ent_1 while ent_2 arrived after it -> interleaved.
    const liveOld = resolveInterleavedReply({ replyToEntryId: "ent_1" }, ledger);
    expect(liveOld).toEqual({
      interleaved: true,
      replyToEntryId: "ent_1",
      replyToSeq: 1,
      snippet: "First question about routing.",
    });

    // Live turn with explicit concurrentFork=true -> always interleaved with snippet.
    const liveFork = resolveInterleavedReply(
      { concurrentFork: true, replyToEntryId: "ent_2" },
      ledger,
    );
    expect(liveFork).toEqual({
      interleaved: true,
      replyToEntryId: "ent_2",
      replyToSeq: 2,
      snippet: "Second quick question.",
    });

    // Non-message ledger entries between human and assistant do not mark a sequential reply interleaved.
    const withWorkerFork: LedgerEntry[] = [
      makeMsg(1, "ent_1", "human", "Run the audit."),
      {
        seq: 2,
        id: "ent_2",
        actor: "assistant",
        createdAt: "2026-12-28T10:00:02.000Z",
        refs: [],
        kind: "thread_fork",
        threadId: "thr_audit",
        title: "Run audit",
        goal: "Audit codebase",
        role: "worker",
        provider: "mock",
        host: "local",
      },
      makeMsg(3, "ent_3", "assistant", "Started the audit worker.", { replyTo: "ent_1" }),
    ];
    expect(
      isInterleavedReply(
        withWorkerFork[2] as Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" },
        withWorkerFork,
      ),
    ).toBe(false);
  });

  it("flags concurrentReply and populates snippet in buildMainTimeline", () => {
    const ledger: LedgerEntry[] = [
      makeMsg(1, "ent_1", "human", "Sequential prompt"),
      makeMsg(2, "ent_2", "assistant", "Sequential answer", { replyTo: "ent_1" }),
      makeMsg(3, "ent_3", "human", "First concurrent prompt"),
      makeMsg(4, "ent_4", "human", "Second concurrent prompt"),
      makeMsg(5, "ent_5", "assistant", "Answer to first concurrent", { replyTo: "ent_3" }),
      makeMsg(6, "ent_6", "assistant", "Explicit fork answer", {
        replyToEntryId: "ent_4",
        concurrentFork: true,
      }),
    ];

    const items = buildMainTimeline({ ledger, threads: {}, now: new Date("2026-12-28T12:00:00Z") });
    const assistants = items.filter((i) => i.type === "assistant");
    expect(assistants).toHaveLength(3);
    expect(assistants[0]?.concurrentReply).toBeUndefined();
    expect(assistants[1]?.concurrentReply).toBe(true);
    expect(assistants[1]?.replyToSeq).toBe(3);
    expect(assistants[1]?.replyPreview).toBe("First concurrent prompt");
    expect(assistants[2]?.concurrentReply).toBe(true);
    expect(assistants[2]?.replyToSeq).toBe(4);
    expect(assistants[2]?.replyPreview).toBe("Second concurrent prompt");
  });
});

describe("Feature 2: Multi-Topic union filtering", () => {
  const topics: Topic[] = [
    makeTopic("top_desktop", "Desktop UI", {
      ledgerSeq: 1,
      pageIds: ["pg_desk"],
      designIds: ["dsn_desk"],
      threadIds: ["thr_desk"],
    }),
    makeTopic("top_jobs", "Job search", {
      ledgerSeq: 10,
      pageIds: ["pg_jobs"],
      designIds: ["dsn_jobs"],
      threadIds: ["thr_jobs"],
    }),
    makeTopic("top_notes", "Other notes", {
      ledgerSeq: 20,
      pageIds: ["pg_other"],
      designIds: ["dsn_other"],
      threadIds: ["thr_other"],
    }),
  ];

  const pages: PageSummary[] = [
    {
      id: "pg_desk",
      relPath: "desk.md",
      title: "Desktop plan",
      kind: "plan",
      status: "active",
      pinned: false,
      rev: "r1",
      createdAt: "2026-12-28T09:00:00Z",
      updatedAt: "2026-12-28T09:00:00Z",
      bodyPreview: "",
      openCommentCount: 0,
    },
    {
      id: "pg_jobs",
      relPath: "jobs.md",
      title: "Resume notes",
      kind: "note",
      status: "active",
      pinned: false,
      rev: "r1",
      createdAt: "2026-12-28T09:00:00Z",
      updatedAt: "2026-12-28T09:00:00Z",
      bodyPreview: "",
      openCommentCount: 0,
    },
    {
      id: "pg_other",
      relPath: "other.md",
      title: "Unrelated",
      kind: "note",
      status: "active",
      pinned: false,
      rev: "r1",
      createdAt: "2026-12-28T09:00:00Z",
      updatedAt: "2026-12-28T09:00:00Z",
      bodyPreview: "",
      openCommentCount: 0,
    },
  ];

  const designs: DesignSummary[] = [
    {
      id: "dsn_desk",
      title: "Desktop Canvas",
      status: "active",
      rev: "r1",
      updatedAt: "2026-12-28T09:00:00Z",
      rounds: [],
      screens: [],
      openCommentCount: 0,
      draftCommentCount: 0,
    },
    {
      id: "dsn_jobs",
      title: "Portfolio layout",
      status: "active",
      rev: "r1",
      updatedAt: "2026-12-28T09:00:00Z",
      rounds: [],
      screens: [],
      openCommentCount: 0,
      draftCommentCount: 0,
    },
    {
      id: "dsn_other",
      title: "Random board",
      status: "active",
      rev: "r1",
      updatedAt: "2026-12-28T09:00:00Z",
      rounds: [],
      screens: [],
      openCommentCount: 0,
      draftCommentCount: 0,
    },
  ];

  const makeBoardItem = (id: string, topicId?: string): StatusBoardItem => ({
    id,
    section: "running",
    kind: "worker",
    title: id,
    status: "active",
    ...(topicId ? { topicId } : {}),
    createdAt: "2026-12-28T09:00:00Z",
    updatedAt: "2026-12-28T09:00:00Z",
  });

  const board: StatusBoardResponse = {
    needsYou: [makeBoardItem("n_desk", "top_desktop"), makeBoardItem("n_other", "top_notes")],
    running: [
      makeBoardItem("r_jobs", "top_jobs"),
      makeBoardItem("r_none"),
      {
        ...makeBoardItem("r_burst"),
        children: [makeBoardItem("r_child", "top_desktop")],
      },
    ],
    queued: [makeBoardItem("q_jobs", "top_jobs"), makeBoardItem("q_other", "top_notes")],
    recentlyDone: [makeBoardItem("d_desk", "top_desktop"), makeBoardItem("d_jobs", "top_jobs")],
    topics,
    ledgerTags: {},
    triageMode: "off",
  };

  it("matches 0, 1, and 2+ topics across helpers, pages, designs, status, and timeline", () => {
    expect(matchesTopicFilters(undefined, [])).toBe(true);
    expect(matchesTopicFilters("top_desktop", [])).toBe(true);
    expect(matchesTopicFilters(undefined, ["top_desktop"])).toBe(false);
    expect(matchesTopicFilters("top_desktop", ["top_desktop"])).toBe(true);
    expect(matchesTopicFilters("top_jobs", ["top_desktop"])).toBe(false);
    expect(matchesTopicFilters("top_jobs", ["top_desktop", "top_jobs"])).toBe(true);
    expect(matchesTopicFilters(["top_notes", "top_jobs"], ["top_desktop", "top_jobs"])).toBe(true);
    expect(matchesTopicFilters(["top_notes"], ["top_desktop", "top_jobs"])).toBe(false);

    expect(normalizeTopicFilters([" top_a ", "top_b", "top_a", ""])).toEqual(["top_a", "top_b"]);
    expect(toggleTopicFilterId(["top_a"], "top_b")).toEqual(["top_a", "top_b"]);
    expect(toggleTopicFilterId(["top_a", "top_b"], "top_a")).toEqual(["top_b"]);

    expect(formatTopicFiltersLabel([], topics)).toBe("All Topics");
    expect(formatTopicFiltersLabel(["top_desktop"], topics)).toBe("# Desktop UI");
    expect(formatTopicFiltersLabel(["top_desktop", "top_jobs"], topics)).toBe(
      "# Desktop UI · # Job search",
    );
    expect(formatTopicFiltersLabel(["top_desktop", "top_jobs", "top_notes"], topics)).toBe(
      "# Desktop UI +2",
    );

    // Pages union
    expect(filterPagesByTopicScope(pages, [], topics).map((p) => p.id)).toEqual([
      "pg_desk",
      "pg_jobs",
      "pg_other",
    ]);
    expect(filterPagesByTopicScope(pages, ["top_jobs"], topics).map((p) => p.id)).toEqual([
      "pg_jobs",
    ]);
    expect(
      filterPagesByTopicScope(pages, ["top_desktop", "top_jobs"], topics).map((p) => p.id),
    ).toEqual(["pg_desk", "pg_jobs"]);

    // Designs union
    expect(filterDesignsByTopicScope(designs, [], topics).map((d) => d.id)).toEqual([
      "dsn_desk",
      "dsn_jobs",
      "dsn_other",
    ]);
    expect(filterDesignsByTopicScope(designs, ["top_desktop"], topics).map((d) => d.id)).toEqual([
      "dsn_desk",
    ]);
    expect(
      filterDesignsByTopicScope(designs, ["top_desktop", "top_jobs"], topics).map((d) => d.id),
    ).toEqual(["dsn_desk", "dsn_jobs"]);

    // Status board union
    expect(filterStatusBoardByTopic(board, []).running.map((i) => i.id)).toEqual([
      "r_jobs",
      "r_none",
      "r_burst",
    ]);
    expect(filterStatusBoardByTopic(board, ["top_jobs"]).running.map((i) => i.id)).toEqual([
      "r_jobs",
    ]);
    const dualBoard = filterStatusBoardByTopic(board, ["top_desktop", "top_jobs"]);
    expect(dualBoard.needsYou.map((i) => i.id)).toEqual(["n_desk"]);
    expect(dualBoard.running.map((i) => i.id)).toEqual(["r_jobs", "r_burst"]);
    expect(dualBoard.queued.map((i) => i.id)).toEqual(["q_jobs"]);
    expect(dualBoard.recentlyDone.map((i) => i.id)).toEqual(["d_desk", "d_jobs"]);

    // Timeline union
    const ledger: LedgerEntry[] = [
      makeMsg(2, "m_desk", "human", "Desktop question"),
      makeMsg(11, "m_jobs", "human", "Jobs question"),
      makeMsg(22, "m_other", "human", "Other question"),
    ];
    const ledgerTags: Record<number, LedgerTag> = {
      2: {
        ledgerSeq: 2,
        topicId: "top_desktop",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "2026-12-28T10:00:02Z",
      },
      11: {
        ledgerSeq: 11,
        topicId: "top_jobs",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "2026-12-28T10:00:11Z",
      },
      22: {
        ledgerSeq: 22,
        topicId: "top_notes",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "2026-12-28T10:00:22Z",
      },
    };
    const dualTimeline = buildMainTimeline({
      ledger,
      threads: {},
      topics,
      topicFilters: ["top_desktop", "top_jobs"],
      ledgerTags,
      now: new Date("2026-12-28T12:00:00Z"),
    });
    expect(dualTimeline.filter((i) => i.type === "user").map((i) => i.entryId)).toEqual([
      "m_desk",
      "m_jobs",
    ]);
  });

  it("keeps ui.topicFilter backwards-compatible with ui.topicFilters", () => {
    setTopicFilter(null);
    expect(ui.get().topicFilters).toEqual([]);
    expect(ui.get().topicFilter).toBeNull();
    expect(effectiveTopicFilters(ui.get())).toEqual([]);

    setTopicFilter("top_desktop");
    expect(ui.get().topicFilters).toEqual(["top_desktop"]);
    expect(ui.get().topicFilter).toBe("top_desktop");

    toggleTopicFilter("top_jobs");
    expect(ui.get().topicFilters).toEqual(["top_desktop", "top_jobs"]);
    expect(ui.get().topicFilter).toBeNull();

    toggleTopicFilter("top_desktop");
    expect(ui.get().topicFilters).toEqual(["top_jobs"]);
    expect(ui.get().topicFilter).toBe("top_jobs");

    setTopicFilters([]);
    expect(ui.get().topicFilters).toEqual([]);
    expect(ui.get().topicFilter).toBeNull();
  });
});

describe("Feature 3: sendMessage mode (immediate vs queue)", () => {
  beforeEach(() => {
    data.set({
      mode: "demo",
      branchId: null,
      queue: {},
      attachments: {},
      reasoning: {},
      notice: null,
    });
    ui.set({ replyTo: null, topicFilter: null, topicFilters: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards mode and topicId on FkdClient.sendMessage", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const client = new FkdClient({
      baseUrl: "http://fkd.local:4040",
      transport: {
        async request(req: RawRequest): Promise<RawResponse> {
          requests.push({
            url: req.url,
            body:
              typeof req.body === "string" ? (JSON.parse(req.body) as Record<string, unknown>) : {},
          });
          return {
            status: 202,
            contentType: "application/json",
            body: JSON.stringify({ accepted: true }),
          };
        },
      },
    });

    await client.sendMessage("main", "Run right now", {
      mode: "immediate",
      topicId: "top_desktop",
    });
    await client.sendMessage("main", "Park for later", {
      mode: "queue",
      topicId: "top_jobs",
    });

    expect(requests[0]?.url).toBe("http://fkd.local:4040/api/v1/main/message");
    expect(requests[0]?.body).toMatchObject({
      text: "Run right now",
      async: true,
      mode: "immediate",
      topicId: "top_desktop",
    });
    expect(requests[1]?.url).toBe("http://fkd.local:4040/api/v1/main/message");
    expect(requests[1]?.body).toMatchObject({
      text: "Park for later",
      async: true,
      mode: "queue",
      topicId: "top_jobs",
    });
  });

  it("queues a message via demo backend even when Main is idle when mode is 'queue'", async () => {
    const backend = createDemoBackend();
    const demoClient = new FkdClient({
      baseUrl: "http://demo.fkd",
      transport: backend.transport,
    });
    const res = await demoClient.sendMessage("main", "Hold this follow-up", { mode: "queue" });
    expect(res.action).toBe("queued");
    expect(res.queued).toBe(true);
    expect(res.item?.text).toBe("Hold this follow-up");
  });

  it("passes explicit mode and omits auto-topicId when 2+ topics are watched", async () => {
    const spy = vi.spyOn(api(), "sendMessage").mockResolvedValue({
      accepted: true,
      action: "queued",
      queued: true,
      item: { id: "q_1", text: "Later task", createdAt: "2026-12-28T10:00:00Z" },
    });

    setTopicFilters(["top_desktop", "top_jobs"]);
    const ok = await sendMessage("Later task", "main", { mode: "queue" });
    expect(ok).toBe(true);
    expect(spy).toHaveBeenCalledWith(
      "main",
      "Later task",
      expect.objectContaining({ mode: "queue" }),
    );
    expect(spy.mock.calls[0]?.[2]?.topicId).toBeUndefined();
    expect(data.get().queue.main?.[0]?.id).toBe("q_1");
  });
});

describe("Feature 4: 1-tap Dismiss on every Needs you card", () => {
  beforeEach(() => {
    data.set({
      mode: "demo",
      branchId: null,
      approvals: [
        {
          id: "apr_ask_1",
          threadId: "main",
          source: "ask_human",
          status: "pending",
          request: { kind: "user_question", question: "Keep or skip?" },
          createdAt: "2026-12-28T10:00:00Z",
        },
      ],
      proposals: [],
      statusBoard: {
        needsYou: [
          {
            id: "approval:apr_ask_1",
            section: "needs_you",
            kind: "approval",
            title: "Question for you",
            status: "pending",
            approvalId: "apr_ask_1",
            createdAt: "2026-12-28T10:00:00Z",
            updatedAt: "2026-12-28T10:00:00Z",
          },
          {
            id: "thread:thr_auto_1",
            section: "needs_you",
            kind: "worker",
            title: "Morning digest",
            status: "ready_to_land",
            threadId: "thr_auto_1",
            createdAt: "2026-12-28T10:00:00Z",
            updatedAt: "2026-12-28T10:00:00Z",
          },
        ],
        running: [],
        queued: [],
        recentlyDone: [],
        topics: [],
        ledgerTags: {},
        triageMode: "off",
      },
      notice: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls POST /api/v1/status/dismiss and optimistically removes the card from needsYou", async () => {
    const spy = vi.spyOn(api(), "dismissStatus").mockResolvedValue({
      ok: true,
      settled: ["approval:apr_ask_1"],
    });

    const item = data.get().statusBoard!.needsYou[0]!;
    const ok = await dismissStatusItem(item, "inb_ask_1");
    expect(ok).toBe(true);
    expect(spy).toHaveBeenCalledWith({
      itemId: "approval:apr_ask_1",
      inboxId: "inb_ask_1",
      approvalId: "apr_ask_1",
    });
    expect(data.get().statusBoard?.needsYou.map((i) => i.id)).toEqual(["thread:thr_auto_1"]);
    expect(data.get().approvals).toHaveLength(0);
  });

  it("falls back to resolveApproval on older daemons returning 404 Unknown API route", async () => {
    vi.spyOn(api(), "dismissStatus").mockRejectedValue(
      new FkdError("Unknown API route", 404, "POST /api/v1/status/dismiss"),
    );
    const resolveSpy = vi.spyOn(api(), "resolveApproval").mockResolvedValue({} as never);
    const inboxSpy = vi.spyOn(api(), "attentionAck").mockResolvedValue({} as never);

    const item = data.get().statusBoard!.needsYou[0]!;
    const ok = await dismissStatusItem(item, "inb_ask_1");
    expect(ok).toBe(true);
    expect(resolveSpy).toHaveBeenCalledWith("apr_ask_1", {
      kind: "user_question",
      answers: ["Dismissed"],
      freeText: "Dismissed",
    });
    // Legacy inbox IDs must never be sent to /api/v1/attention/:id/ack.
    expect(inboxSpy).not.toHaveBeenCalled();
    expect(data.get().statusBoard?.needsYou.map((i) => i.id)).toEqual(["thread:thr_auto_1"]);
  });
});
