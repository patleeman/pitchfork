import { describe, expect, it } from "vitest";
import { FkdClient } from "../src/lib/api";
import {
  countStatusBoardByTopic,
  deriveStatusBoard,
  filterStatusBoardByTopic,
  findUnreadDividerEntryIndex,
  partitionRecentlyDone,
} from "../src/lib/status-board";
import { buildMainTimeline } from "../src/lib/timeline";
import type { RawRequest, RawResponse } from "../src/lib/transport";
import type {
  ApprovalRecord,
  LedgerEntry,
  LedgerTag,
  QueuedMessage,
  StatusBoardItem,
  TaskRecord,
  ThreadRecord,
  Topic,
  WikiProposalRecord,
} from "../src/lib/types";

const t = (offsetMinutes: number) =>
  new Date(Date.parse("2026-12-26T18:00:00.000Z") + offsetMinutes * 60_000).toISOString();

const TOPICS: Topic[] = [
  {
    id: "top_desktop",
    title: "Pitchfork Desktop",
    status: "active",
    summary: "BB shell & Status tab",
    ledgerSeq: 10,
    threadIds: ["thr_run", "thr_ready", "thr_burst_1", "thr_burst_2", "thr_burst_3"],
    pageIds: [],
  },
  {
    id: "top_llm",
    title: "Local LLM",
    status: "active",
    summary: "Decision routing",
    ledgerSeq: 20,
    threadIds: ["thr_solo_done"],
    pageIds: [],
  },
];

const THREADS: ThreadRecord[] = [
  {
    id: "thr_run",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:11",
    title: "Active branch",
    goal: "Refine Status tab",
    role: "supervisor",
    status: "active",
    interactive: true,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: ["/projects/pitchfork/desktop.md"],
    createdAt: t(-15),
    updatedAt: t(-2),
  },
  {
    id: "thr_ready",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:12",
    title: "ready-worker",
    goal: "Ready to verify and land",
    role: "worker",
    status: "ready_to_land",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: ["/projects/pitchfork/desktop.md"],
    landSummary: "All checks green",
    createdAt: t(-20),
    updatedAt: t(-3),
  },
  {
    id: "thr_burst_1",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:14",
    title: "Contrast audit",
    goal: "Check dark/light tokens",
    role: "worker",
    status: "landed",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: t(-40),
    updatedAt: t(-30),
    sealedAt: t(-30),
  },
  {
    id: "thr_burst_2",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:14",
    title: "Scroll benchmark",
    goal: "Test 5k rows",
    role: "worker",
    status: "landed",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: t(-39.6),
    updatedAt: t(-29),
    sealedAt: t(-29),
  },
  {
    id: "thr_burst_3",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:14",
    title: "Keyboard audit",
    goal: "Verify shortcuts",
    role: "worker",
    status: "discarded",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: t(-39.2),
    updatedAt: t(-28),
    sealedAt: t(-28),
  },
  {
    id: "thr_solo_done",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:21",
    title: "Solo LLM benchmark",
    goal: "Measure Strata latency",
    role: "worker",
    status: "landed",
    interactive: false,
    host: "atlas",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: t(-120),
    updatedAt: t(-100),
    sealedAt: t(-100),
  },
];

const APPROVALS: ApprovalRecord[] = [
  {
    id: "apr_1",
    threadId: "thr_run",
    source: "provider",
    status: "pending",
    request: { tool: "run_command", command: "pnpm test" },
    createdAt: t(-5),
  },
];

const PROPOSALS: WikiProposalRecord[] = [
  {
    id: "prop_1",
    threadId: "thr_run",
    path: "/projects/pitchfork/desktop.md",
    action: "upsert",
    diffText: "+Rule",
    reason: "Add Status tab rule",
    status: "pending",
    createdAt: t(-6),
  },
];

const TASKS: TaskRecord[] = [
  {
    id: "tsk_open",
    title: "Wire iOS push notifications",
    notes: "Later",
    state: "open",
    priority: 2,
    ownerId: null,
    claimedBy: null,
    wikiPath: "/projects/pitchfork/desktop.md",
    queueOrder: 1,
    held: false,
    createdAt: t(-25),
    updatedAt: t(-25),
  },
  {
    id: "tsk_done",
    title: "Port BB theme.css",
    notes: "Done",
    state: "done",
    priority: 1,
    ownerId: "main",
    claimedBy: "main",
    wikiPath: null,
    queueOrder: null,
    held: false,
    createdAt: t(-90),
    updatedAt: t(-50),
  },
];

const LEDGER: LedgerEntry[] = [
  {
    seq: 22,
    id: "ent_22",
    actor: "human",
    createdAt: t(-4),
    refs: [],
    kind: "message",
    role: "human",
    text: "Remind me to benchmark Qwen4 batching later",
  },
];

const LEDGER_TAGS: Record<number, LedgerTag> = {
  22: {
    ledgerSeq: 22,
    topicId: "top_llm",
    routing: "capture_queued",
    confidence: 0.92,
    reason: "Parked LLM follow-up",
    source: "decision",
    updatedAt: t(-4),
  },
};

describe("deriveStatusBoard & topic filtering", () => {
  it("populates all 4 sections, rolls up parallel worker bursts, and respects triage settings", () => {
    const board = deriveStatusBoard({
      approvals: APPROVALS,
      proposals: PROPOSALS,
      threads: THREADS,
      tasks: TASKS,
      topics: TOPICS,
      ledger: LEDGER,
      ledgerTags: LEDGER_TAGS,
      settings: { triage: { mode: "auto_fork" } },
    });

    expect(board.triageMode).toBe("auto_fork");

    // Needs you: approval + wiki proposal + ready_to_land worker
    expect(board.needsYou.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["approval", "proposal", "worker"]),
    );
    expect(board.needsYou).toHaveLength(3);

    // Running: active branch
    expect(board.running).toHaveLength(1);
    expect(board.running[0]?.threadId).toBe("thr_run");
    expect(board.running[0]?.topicId).toBe("top_desktop");

    // Queued: explicit open task + auto-captured ledger tag
    expect(board.queued).toHaveLength(2);
    expect(board.queued.some((q) => q.taskId === "tsk_open")).toBe(true);
    expect(board.queued.some((q) => q.ledgerSeq === 22 && q.topicId === "top_llm")).toBe(true);

    // Recently done: 3 burst siblings rolled into 1 burst row + 1 solo worker + 1 done task
    const burst = board.recentlyDone.find((i) => i.kind === "burst");
    expect(burst).toBeDefined();
    expect(burst?.title).toContain("2/3 landed");
    expect(burst?.children).toHaveLength(3);
    expect(burst?.topicId).toBe("top_desktop");

    const solo = board.recentlyDone.find((i) => i.threadId === "thr_solo_done");
    expect(solo).toBeDefined();
    expect(solo?.kind).toBe("worker");
  });

  it("filters Status board cleanly by Topic and computes accurate topic counts", () => {
    const board = deriveStatusBoard({
      approvals: APPROVALS,
      proposals: PROPOSALS,
      threads: THREADS,
      tasks: TASKS,
      topics: TOPICS,
      ledger: LEDGER,
      ledgerTags: LEDGER_TAGS,
    });

    const counts = countStatusBoardByTopic(board);
    expect(counts.get("top_desktop")).toBe(6);
    expect(counts.get("top_llm")).toBe(2);

    const llmOnly = filterStatusBoardByTopic(board, "top_llm");
    expect(llmOnly.needsYou).toHaveLength(0);
    expect(llmOnly.running).toHaveLength(0);
    expect(llmOnly.queued).toHaveLength(1);
    expect(llmOnly.recentlyDone).toHaveLength(1);
    expect(llmOnly.recentlyDone[0]?.threadId).toBe("thr_solo_done");
  });
});

function boardItem(id: string, over: Partial<StatusBoardItem> = {}): StatusBoardItem {
  return {
    id,
    section: "running",
    kind: "worker",
    title: `Item ${id}`,
    status: "active",
    createdAt: t(-10),
    updatedAt: t(-1),
    ...over,
  };
}

describe("status board wire types", () => {
  it("carries live phase and plain-English currentAction on running items", () => {
    const item = boardItem("live", {
      phase: "building",
      currentAction: "Running tests",
    });
    expect(item.phase).toBe("building");
    expect(item.currentAction).toBe("Running tests");
  });

  it("carries triage grouping fields on queued messages", () => {
    const queued: QueuedMessage = {
      id: "q_1",
      text: "Follow up on benchmarks",
      createdAt: t(-2),
      groupId: "grp_1",
      triageDecision: {
        action: "sequence",
        topicId: "top_llm",
        topicTitle: "Local LLM",
        decidedAt: t(-2),
      },
    };
    expect(queued.groupId).toBe("grp_1");
    expect(queued.triageDecision?.action).toBe("sequence");
  });

  it("carries compact tool calls on assistant ledger entries", () => {
    const entry: LedgerEntry = {
      seq: 30,
      id: "ent_30",
      actor: "thr_1",
      createdAt: t(-1),
      refs: [],
      kind: "message",
      role: "assistant",
      text: "Done.",
      toolCalls: [{ name: "read", label: "Reading server.ts", ok: true }],
    };
    expect(entry.kind === "message" && entry.toolCalls?.[0]?.label).toBe("Reading server.ts");
  });
});

describe("Status Needs You inbox & task actions", () => {
  it("dispatches runTaskNow and markTaskDone through extension actions and falls back cleanly on 404", async () => {
    const seen: { method: string; url: string; body?: string }[] = [];
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: {
        async request(req: RawRequest): Promise<RawResponse> {
          seen.push({
            method: req.method,
            url: req.url,
            body: typeof req.body === "string" ? req.body : undefined,
          });
          if (req.url.endsWith("/actions/run_now")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: true, message: "Running tsk_1 now." }),
            };
          }
          if (req.url.endsWith("/actions/mark_done")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: false, message: "Task request changed" }),
            };
          }
          return {
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({ error: "Unknown API route" }),
          };
        },
      },
    });

    await client.runTaskNow("tsk_1");
    expect(seen[0]?.url).toBe("http://127.0.0.1:4790/api/v1/ext/tasks/actions/run_now");
    expect(JSON.parse(seen[0]?.body ?? "{}")).toEqual({ id: "tsk_1" });

    await expect(client.markTaskDone("tsk_1")).rejects.toThrow("Task request changed");

    // Older daemon without ext action route falls back to MCP tasks_pull.
    const fallbackSeen: string[] = [];
    const older = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: {
        async request(req: RawRequest): Promise<RawResponse> {
          fallbackSeen.push(`${req.method} ${req.url} ${String(req.body ?? "")}`);
          if (req.url.includes("/ext/tasks/actions/")) {
            return {
              status: 404,
              contentType: "application/json",
              body: JSON.stringify({ error: "Unknown API route" }),
            };
          }
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ result: { task: { id: "tsk_2" } } }),
          };
        },
      },
    });
    await older.runTaskNow("tsk_2");
    expect(fallbackSeen[1]).toContain("/api/v1/mcp/call");
    expect(fallbackSeen[1]).toContain('"tasks_pull"');
  });
});

describe("away watermark partitioning and unread divider placement", () => {
  const older = boardItem("older", {
    section: "done",
    kind: "worker",
    status: "landed",
    topicId: "top_llm",
    topicTitle: "Local LLM",
    updatedAt: t(-20),
  });
  const newer = boardItem("newer", {
    section: "done",
    kind: "worker",
    status: "landed",
    topicId: "top_desktop",
    topicTitle: "Pitchfork Desktop",
    updatedAt: t(-2),
  });

  it("partitions recentlyDone into sinceYouLeft vs earlier using server watermark", () => {
    const caughtUp = partitionRecentlyDone({
      recentlyDone: [newer, older],
      sinceYouLeftAt: null,
      sinceYouLeft: [],
    });
    expect(caughtUp.sinceYouLeft).toEqual([]);
    expect(caughtUp.earlier.map((i) => i.id)).toEqual(["newer", "older"]);
    expect(caughtUp.sinceYouLeftAt).toBeNull();

    const away = partitionRecentlyDone({
      recentlyDone: [newer, older],
      sinceYouLeftAt: t(-10),
      sinceYouLeft: [newer],
    });
    expect(away.sinceYouLeft.map((i) => i.id)).toEqual(["newer"]);
    expect(away.earlier.map((i) => i.id)).toEqual(["older"]);
    expect(away.sinceYouLeftAt).toBe(t(-10));

    // Timestamp fallback when server provides sinceYouLeftAt without precomputed array.
    const byTimestamp = partitionRecentlyDone({
      recentlyDone: [newer, older],
      sinceYouLeftAt: t(-10),
    });
    expect(byTimestamp.sinceYouLeft.map((i) => i.id)).toEqual(["newer"]);
    expect(byTimestamp.earlier.map((i) => i.id)).toEqual(["older"]);
  });

  it("filters sinceYouLeft when filtering StatusBoard by topic", () => {
    const filtered = filterStatusBoardByTopic(
      {
        needsYou: [],
        running: [],
        queued: [],
        recentlyDone: [newer, older],
        sinceYouLeftAt: t(-10),
        sinceYouLeftSeq: 2,
        sinceYouLeft: [newer, older],
        topics: TOPICS,
        ledgerTags: {},
        triageMode: "tag_only",
      },
      "top_desktop",
    );
    expect(filtered.sinceYouLeft?.map((i) => i.id)).toEqual(["newer"]);
    expect(filtered.recentlyDone.map((i) => i.id)).toEqual(["newer"]);
  });

  it("finds unread divider index and places server watermark divider in Main timeline", () => {
    const entries: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: t(-30),
        refs: [],
        kind: "message",
        role: "human",
        text: "Earlier question",
      },
      {
        seq: 2,
        id: "ent_2",
        actor: "main",
        createdAt: t(-5),
        refs: [],
        kind: "message",
        role: "assistant",
        text: "First reply while away",
      },
      {
        seq: 3,
        id: "ent_3",
        actor: "main",
        createdAt: t(-1),
        refs: [],
        kind: "message",
        role: "assistant",
        text: "Second reply while away",
      },
    ];

    expect(findUnreadDividerEntryIndex(entries, null)).toBe(-1);
    expect(findUnreadDividerEntryIndex(entries, undefined)).toBe(-1);
    expect(findUnreadDividerEntryIndex(entries, 3)).toBe(-1);
    expect(findUnreadDividerEntryIndex(entries, 1)).toBe(1);
    expect(findUnreadDividerEntryIndex(entries, 0)).toBe(0);

    const withWatermark = buildMainTimeline({
      ledger: entries,
      threads: {},
      sinceYouLeftSeq: 1,
      lastSeenSeq: 3,
    });
    const dividerIdx = withWatermark.findIndex((i) => i.type === "unread");
    expect(dividerIdx).toBeGreaterThan(-1);
    const divider = withWatermark[dividerIdx];
    expect(divider?.type).toBe("unread");
    if (divider?.type === "unread") {
      expect(divider.label).toBe("New since you left");
      expect(divider.fromServerWatermark).toBe(true);
      expect(divider.count).toBe(2);
      expect(divider.afterSeq).toBe(1);
    }
    const nextItem = withWatermark[dividerIdx + 1];
    expect(nextItem?.seq).toBe(2);

    // Explicitly caught up (null) suppresses divider even if local lastSeenSeq lags.
    const caughtUp = buildMainTimeline({
      ledger: entries,
      threads: {},
      sinceYouLeftSeq: null,
      lastSeenSeq: 1,
    });
    expect(caughtUp.some((i) => i.type === "unread")).toBe(false);
  });

  it("calls POST /api/v1/attention/catch-up via FkdClient.catchUpAttention", async () => {
    const seen: RawRequest[] = [];
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: {
        async request(req: RawRequest): Promise<RawResponse> {
          seen.push(req);
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              lastActiveAt: t(0),
              lastActiveSeq: 5,
              sinceYouLeftAt: null,
              sinceYouLeftSeq: null,
            }),
          };
        },
      },
    });
    const res = await client.catchUpAttention({ seq: 5 });
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("http://127.0.0.1:4790/api/v1/attention/catch-up");
    expect(JSON.parse(String(seen[0]?.body ?? "{}"))).toEqual({ seq: 5 });
    expect(res.ok).toBe(true);
    expect(res.sinceYouLeftAt).toBeNull();
  });
});
