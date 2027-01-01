import { describe, expect, it } from "vitest";
import {
  buildMainTimeline,
  buildThreadTimeline,
  extractArtifacts,
  extractDayAnchors,
  searchTimelineItems,
  topicWindows,
} from "../src/lib/timeline";
import type { LedgerEntry, LedgerTag, ThreadEvent, ThreadRecord, Topic } from "../src/lib/types";

const BASE_TIME = "2026-12-26T10:00:00.000Z";

const THREADS: Record<string, ThreadRecord> = {
  thr_br1: {
    id: "thr_br1",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:2",
    title: "Canvas zoom",
    goal: "Check zoom math",
    role: "supervisor",
    status: "active",
    interactive: true,
    host: "atlas",
    wikiCommit: "abc1234",
    wikiPaths: [],
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  },
  thr_wk1: {
    id: "thr_wk1",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:3",
    title: "Audit worker",
    goal: "Run checks",
    role: "worker",
    status: "ready_to_land",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc1234",
    wikiPaths: [],
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  },
};

const LEDGER: LedgerEntry[] = [
  {
    seq: 1,
    id: "e1",
    actor: "human",
    createdAt: BASE_TIME,
    refs: [],
    kind: "message",
    role: "human",
    text: "Start desktop build",
  },
  {
    seq: 2,
    id: "e2",
    actor: "main",
    createdAt: BASE_TIME,
    refs: [],
    kind: "thread_fork",
    threadId: "thr_br1",
    title: "Canvas zoom",
    goal: "Check zoom math",
    role: "supervisor",
    provider: "antigravity",
    host: "atlas",
  },
  {
    seq: 3,
    id: "e3",
    actor: "main",
    createdAt: BASE_TIME,
    refs: [],
    kind: "thread_fork",
    threadId: "thr_wk1",
    title: "Audit worker",
    goal: "Run checks",
    role: "worker",
    provider: "antigravity",
    host: "atlas",
  },
  {
    seq: 4,
    id: "e4",
    actor: "main",
    createdAt: BASE_TIME,
    refs: [],
    kind: "approval",
    approvalId: "apr_1",
    threadId: "main",
    source: "ask_human",
    status: "requested",
    summary: "Pick loader strategy",
  },
  {
    seq: 5,
    id: "e5",
    actor: "main",
    createdAt: BASE_TIME,
    refs: [],
    kind: "approval",
    approvalId: "apr_1",
    threadId: "main",
    source: "ask_human",
    status: "resolved",
    decision: "mcp",
    summary: "Pick loader strategy",
  },
];

describe("timeline classification", () => {
  it("builds Main timeline, distinguishes Branch vs Worker, and collapses approvals", () => {
    const topics: Topic[] = [
      {
        id: "t1",
        title: "Desktop",
        status: "active",
        summary: "UI",
        ledgerSeq: 1,
        threadIds: ["thr_br1"],
        pageIds: [],
      },
    ];
    const items = buildMainTimeline({
      ledger: LEDGER,
      threads: THREADS,
      topics,
      now: new Date(BASE_TIME),
    });

    expect(items.some((i) => i.type === "chapter")).toBe(true);
    expect(items.some((i) => i.type === "branch" && i.threadId === "thr_br1")).toBe(true);
    expect(items.some((i) => i.type === "worker" && i.threadId === "thr_wk1")).toBe(true);
    const approvals = items.filter((i) => i.type === "approval");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe("resolved");
  });

  it("merges tool_call and tool_result in thread timelines", () => {
    const events: ThreadEvent[] = [
      {
        seq: 1,
        ts: BASE_TIME,
        kind: "tool_call",
        callId: "c1",
        tool: "read_file",
        input: { path: "a.ts" },
      },
      {
        seq: 2,
        ts: BASE_TIME,
        kind: "tool_result",
        callId: "c1",
        tool: "read_file",
        ok: true,
        summary: "42 lines",
      },
    ];
    const items = buildThreadTimeline(events, new Date(BASE_TIME));
    const tools = items.filter((i) => i.type === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.status).toBe("success");
    expect(tools[0]?.summary).toBe("42 lines");
  });

  it("extracts page, design, and wiki artifacts without duplicates", () => {
    const refs = extractArtifacts(
      "Check pg_desktop_spec, dsn_workbench_v2, /projects/pitchfork/desktop.md and pg_desktop_spec again.",
    );
    expect(refs).toEqual([
      { kind: "page", id: "pg_desktop_spec" },
      { kind: "design", id: "dsn_workbench_v2" },
      { kind: "wiki", path: "/projects/pitchfork/desktop.md" },
    ]);
  });

  it("computes ordered topic windows", () => {
    const map = topicWindows([
      {
        id: "b",
        title: "B",
        status: "active",
        summary: "",
        ledgerSeq: 20,
        threadIds: [],
        pageIds: [],
      },
      {
        id: "a",
        title: "A",
        status: "active",
        summary: "",
        ledgerSeq: 5,
        threadIds: [],
        pageIds: [],
      },
    ]);
    expect(map.get("a")).toEqual([5, 20]);
    expect(map.get("b")).toEqual([20, Number.POSITIVE_INFINITY]);
  });

  it("supports ledgerTags, quoted replies, unread hairline, Topic Zoom, day anchors, and inline find", () => {
    const day1 = "2026-12-25T14:00:00.000Z";
    const day2 = "2026-12-26T10:00:00.000Z";
    const day2Later = "2026-12-26T10:45:00.000Z";

    const topics: Topic[] = [
      {
        id: "top_a",
        title: "Desktop Shell",
        status: "active",
        summary: "UI",
        ledgerSeq: 1,
        threadIds: ["thr_wk1"],
        pageIds: [],
      },
      {
        id: "top_b",
        title: "Local LLM",
        status: "active",
        summary: "Routing",
        ledgerSeq: 10,
        threadIds: [],
        pageIds: [],
      },
    ];

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: day1,
        refs: [],
        kind: "message",
        role: "human",
        text: "Draft desktop spec in pg_desktop_spec",
      },
      {
        seq: 2,
        id: "ent_2",
        actor: "main",
        createdAt: day2,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_wk1",
        title: "Audit worker",
        goal: "Run checks",
        role: "worker",
        provider: "antigravity",
        host: "atlas",
      },
      {
        seq: 3,
        id: "ent_3",
        actor: "human",
        createdAt: day2Later,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "human",
        quotedText: "Draft desktop spec",
        text: "Also verify Qwen4 decision latency",
      },
    ];

    const ledgerTags: Record<number, LedgerTag> = {
      3: {
        ledgerSeq: 3,
        topicId: "top_b",
        routing: "auto_fork",
        confidence: 0.91,
        source: "decision",
        updatedAt: day2Later,
      },
    };

    const allItems = buildMainTimeline({
      ledger,
      threads: THREADS,
      topics,
      ledgerTags,
      lastSeenSeq: 2,
      now: new Date(day2Later),
    });

    // Unread hairline inserted right before seq 3
    const unread = allItems.find((i) => i.type === "unread");
    expect(unread).toBeDefined();
    expect(unread?.type === "unread" && unread.count).toBe(1);

    // Quoted reply tether resolved target seq + preview + ledgerTag topic override
    const msg3 = allItems.find((i) => i.type === "user" && i.seq === 3);
    expect(msg3?.type).toBe("user");
    if (msg3?.type === "user") {
      expect(msg3.replyToSeq).toBe(1);
      expect(msg3.quotedText).toBe("Draft desktop spec");
      expect(msg3.topicId).toBe("top_b");
      expect(msg3.tag?.routing).toBe("auto_fork");
    }

    // Multi-day anchors extracted cleanly
    const days = extractDayAnchors(allItems);
    expect(days).toHaveLength(2);
    expect(days[0]?.label).toBe("Yesterday");
    expect(days[1]?.label).toBe("Today");

    // Topic Zoom filters down to top_b using ledgerTags even though seq 3 < top_b.ledgerSeq (10)
    const zoomed = buildMainTimeline({
      ledger,
      threads: THREADS,
      topics,
      ledgerTags,
      topicFilter: "top_b",
      now: new Date(day2Later),
    });
    const zoomedEntries = zoomed.filter((i) => i.type === "user" || i.type === "worker");
    expect(zoomedEntries).toHaveLength(1);
    expect(zoomedEntries[0]?.seq).toBe(3);

    // Inline find scope matching
    expect(searchTimelineItems(allItems, "audit", "workers")).toEqual(["e-2"]);
    expect(searchTimelineItems(allItems, "pg_desktop_spec", "pages")).toEqual(["e-1"]);
    expect(searchTimelineItems(allItems, "qwen4", "messages")).toEqual(["e-3"]);
  });

  it("suppresses automatic assistant replies_to tethers unless explicit quotedText is present", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: BASE_TIME,
        refs: [],
        kind: "message",
        role: "human",
        text: "Make sure everything runs cleanly.",
      },
      {
        seq: 2,
        id: "ent_2",
        actor: "main",
        createdAt: BASE_TIME,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Running the full suite now.",
      },
      {
        seq: 3,
        id: "ent_3",
        actor: "main",
        createdAt: BASE_TIME,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        quotedText: "everything runs cleanly",
        text: "Verified every check passes.",
      },
      {
        seq: 4,
        id: "ent_4",
        actor: "human",
        createdAt: BASE_TIME,
        refs: [{ target: "ent_2", relation: "replies_to" }],
        kind: "message",
        role: "human",
        text: "Great, keep going.",
      },
    ];

    const items = buildMainTimeline({
      ledger,
      threads: {},
      now: new Date(BASE_TIME),
    });

    const autoAssistant = items.find((i) => i.type === "assistant" && i.seq === 2);
    expect(autoAssistant?.type).toBe("assistant");
    if (autoAssistant?.type === "assistant") {
      expect(autoAssistant.replyPreview).toBeUndefined();
      expect(autoAssistant.replyToSeq).toBeUndefined();
      expect(autoAssistant.replyToEntryId).toBeUndefined();
    }

    const quotedAssistant = items.find((i) => i.type === "assistant" && i.seq === 3);
    expect(quotedAssistant?.type).toBe("assistant");
    if (quotedAssistant?.type === "assistant") {
      expect(quotedAssistant.quotedText).toBe("everything runs cleanly");
      expect(quotedAssistant.replyPreview).toBe("everything runs cleanly");
      expect(quotedAssistant.replyToSeq).toBe(1);
    }

    const humanReply = items.find((i) => i.type === "user" && i.seq === 4);
    expect(humanReply?.type).toBe("user");
    if (humanReply?.type === "user") {
      expect(humanReply.replyToSeq).toBe(2);
      expect(humanReply.replyPreview).toBe("Running the full suite now.");
    }
  });

  it("shows a reply tether only when the target is NOT the immediately preceding message", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: BASE_TIME,
        refs: [],
        kind: "message",
        role: "human",
        text: "Make sure everything runs cleanly.",
      },
      {
        seq: 2,
        id: "ent_2",
        actor: "main",
        createdAt: BASE_TIME,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Running the full suite now.",
      },
      {
        seq: 3,
        id: "ent_3",
        actor: "main",
        createdAt: BASE_TIME,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_wk1",
        title: "Audit worker",
        goal: "Run checks",
        role: "worker",
        provider: "antigravity",
        host: "atlas",
      },
      {
        seq: 4,
        id: "ent_4",
        actor: "main",
        createdAt: BASE_TIME,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "The audit worker finished cleanly.",
      },
    ];

    const items = buildMainTimeline({
      ledger,
      threads: THREADS,
      now: new Date(BASE_TIME),
    });

    // Adjacent assistant reply stays quiet.
    const adjacent = items.find((i) => i.type === "assistant" && i.seq === 2);
    if (adjacent?.type === "assistant") {
      expect(adjacent.replyPreview).toBeUndefined();
      expect(adjacent.replyToSeq).toBeUndefined();
    }

    // Non-adjacent reply (worker status between) gets a clickable tether.
    const separated = items.find((i) => i.type === "assistant" && i.seq === 4);
    if (separated?.type === "assistant") {
      expect(separated.replyToEntryId).toBe("ent_1");
      expect(separated.replyToSeq).toBe(1);
      expect(separated.replyPreview).toBe("Make sure everything runs cleanly.");
    }
  });

  it("pairs human questions with untagged assistant replies under Topic Zoom without bleeding fresh unrelated messages", () => {
    const now = new Date("2026-12-26T10:00:10.000Z");
    const old = "2026-12-26T09:00:00.000Z";
    const fresh = "2026-12-26T10:00:05.000Z";

    const topics: Topic[] = [
      {
        id: "top_x",
        title: "Scrolling",
        status: "active",
        summary: "Chat scroll fixes",
        ledgerSeq: 2,
        threadIds: [],
        pageIds: [],
      },
    ];

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: old,
        refs: [],
        kind: "message",
        role: "human",
        text: "Why does the chat jump when a card expands?",
      },
      {
        seq: 2,
        id: "ent_2",
        actor: "main",
        createdAt: old,
        refs: [{ target: "ent_1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Scroll anchoring was fighting the virtualizer.",
      },
      {
        seq: 3,
        id: "ent_3",
        actor: "human",
        createdAt: fresh,
        refs: [],
        kind: "message",
        role: "human",
        text: "Fresh untagged message sent outside this topic",
      },
      {
        seq: 4,
        id: "ent_4",
        actor: "human",
        createdAt: fresh,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_x",
        text: "Scoped send inside Scrolling appears immediately",
      },
    ];

    const ledgerTags: Record<number, LedgerTag> = {
      2: {
        ledgerSeq: 2,
        topicId: "top_x",
        routing: "stay_main",
        confidence: 1,
        source: "decision",
        updatedAt: old,
      },
    };

    const zoomed = buildMainTimeline({
      ledger,
      threads: THREADS,
      topics,
      ledgerTags,
      topicFilter: "top_x",
      now,
    });
    const seqs = zoomed
      .filter((i) => i.type === "user" || i.type === "assistant")
      .map((i) => i.seq);
    // Assistant matched the topic → its untagged human question is pulled in;
    // the fresh untagged human message does NOT bleed in; the scoped send DOES appear.
    expect(seqs).toEqual([1, 2, 4]);

    // Human-match direction: tagging only the question still includes its untagged reply.
    const ledgerTags2: Record<number, LedgerTag> = {
      1: {
        ledgerSeq: 1,
        topicId: "top_x",
        routing: "stay_main",
        confidence: 1,
        source: "decision",
        updatedAt: old,
      },
    };
    const zoomed2 = buildMainTimeline({
      ledger,
      threads: THREADS,
      topics,
      ledgerTags: ledgerTags2,
      topicFilter: "top_x",
      now,
    });
    const seqs2 = zoomed2
      .filter((i) => i.type === "user" || i.type === "assistant")
      .map((i) => i.seq);
    expect(seqs2).toEqual([1, 2, 4]);
    // Untagged assistant reply inherits its parent question's explicit topic instead of a later window.
    const reply2 = zoomed2.find((i) => i.type === "assistant" && i.seq === 2);
    expect(reply2?.type === "assistant" && reply2.topicId).toBe("top_x");
  });

  it("blocks cross-project recent grace, undone tags, tail Infinity windows, and cross-topic replies_to pull-in", () => {
    const now = new Date("2027-01-01T03:57:16.000Z");
    const older = "2027-01-01T03:40:00.000Z";
    const fresh = "2027-01-01T03:57:10.000Z";

    const topics: Topic[] = [
      {
        id: "top_a",
        title: "Job search",
        status: "active",
        summary: "",
        ledgerSeq: 1,
        threadIds: [],
        pageIds: [],
      },
      {
        id: "top_b",
        title: "docs.site",
        status: "active",
        summary: "",
        ledgerSeq: 20,
        threadIds: [],
        pageIds: [],
      },
    ];

    const ledger: LedgerEntry[] = [
      {
        seq: 2,
        id: "e_legacy",
        actor: "human",
        createdAt: older,
        refs: [],
        kind: "message",
        role: "human",
        text: "Bounded legacy message in Job search window [1, 20)",
      },
      {
        seq: 3,
        id: "e_undone",
        actor: "human",
        createdAt: older,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_a",
        text: "Undone tag must not fall back to entry.topicId or window",
      },
      {
        seq: 4,
        id: "e_cleared",
        actor: "human",
        createdAt: older,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_a",
        text: "Explicitly cleared tag must not fall back",
      },
      {
        seq: 5,
        id: "e_q_a",
        actor: "human",
        createdAt: older,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_a",
        text: "Question in Job search",
      },
      {
        seq: 6,
        id: "e_r_b",
        actor: "main",
        createdAt: older,
        refs: [{ target: "e_q_a", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Reply explicitly tagged to docs.site",
      },
      {
        seq: 7,
        id: "e_q_b",
        actor: "human",
        createdAt: older,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_b",
        text: "Question explicitly tagged to docs.site",
      },
      {
        seq: 8,
        id: "e_r_a",
        actor: "main",
        createdAt: older,
        refs: [{ target: "e_q_b", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Reply tagged to Job search",
      },
      {
        seq: 21,
        id: "e_fresh_b",
        actor: "human",
        createdAt: fresh,
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_b",
        text: "Fresh docs.site message (<15s old)",
      },
      {
        seq: 22,
        id: "e_fresh_untagged",
        actor: "human",
        createdAt: fresh,
        refs: [],
        kind: "message",
        role: "human",
        text: "Fresh untagged message after highest ledgerSeq 20",
      },
    ];

    const ledgerTags: Record<number, LedgerTag> = {
      3: {
        ledgerSeq: 3,
        topicId: "top_a",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        undone: true,
        updatedAt: older,
      },
      4: {
        ledgerSeq: 4,
        topicId: null,
        routing: "stay_main",
        confidence: 1,
        source: "human",
        undone: false,
        updatedAt: older,
      },
      6: {
        ledgerSeq: 6,
        topicId: "top_b",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: older,
      },
      8: {
        ledgerSeq: 8,
        topicId: "top_a",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: older,
      },
      21: {
        ledgerSeq: 21,
        topicId: "top_b",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: fresh,
      },
    };

    const viewA = buildMainTimeline({
      ledger,
      threads: {},
      topics,
      ledgerTags,
      topicFilter: "top_a",
      now,
    });
    const seqsA = viewA
      .filter((i) => i.type === "user" || i.type === "assistant")
      .map((i) => i.seq);
    expect(seqsA).toEqual([2, 5, 8]);

    const viewB = buildMainTimeline({
      ledger,
      threads: {},
      topics,
      ledgerTags,
      topicFilter: "top_b",
      now,
    });
    const seqsB = viewB
      .filter((i) => i.type === "user" || i.type === "assistant")
      .map((i) => i.seq);
    // e_fresh_untagged (seq 22) must NOT leak into top_b via [20, Infinity).
    expect(seqsB).toEqual([6, 7, 21]);

    // Unfiltered resolveTopic fails closed on deleted topicId, undone/cleared reply parent tags,
    // and open-ended [20, Infinity) tail windows.
    const unfiltered = buildMainTimeline({
      ledger: [
        ...ledger,
        {
          seq: 23,
          id: "e_deleted_topic",
          actor: "human",
          createdAt: fresh,
          refs: [],
          kind: "message",
          role: "human",
          topicId: "top_deleted",
          text: "Deleted topic message",
        },
        {
          seq: 24,
          id: "e_reply_to_undone",
          actor: "main",
          createdAt: fresh,
          refs: [{ target: "e_undone", relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          text: "Reply to undone parent",
        },
      ],
      threads: {},
      topics,
      ledgerTags,
      now,
    });
    const deletedItem = unfiltered.find((i) => i.seq === 23);
    expect(deletedItem?.type === "user" && deletedItem.topicId).toBeUndefined();
    const replyToUndone = unfiltered.find((i) => i.seq === 24);
    expect(replyToUndone?.type === "assistant" && replyToUndone.topicId).toBeUndefined();
    const freshUntagged = unfiltered.find((i) => i.seq === 22);
    expect(freshUntagged?.type === "user" && freshUntagged.topicId).toBeUndefined();
  });
});
