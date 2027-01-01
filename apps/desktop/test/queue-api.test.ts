import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/app";
import {
  applyQueueOrder,
  buildQueueDisplayGroups,
  filterQueuedForTopics,
  forkQueueNow,
  groupQueue,
  pickQueueGroupDecision,
  reorderQueue,
  reorderQueueGroupIds,
  sendQueueNow,
  tagLedgerEntry,
  ungroupQueue,
} from "../src/lib/queue-api";
import type { LedgerTag, QueuedMessage, ThreadRecord } from "../src/lib/types";

function makeItem(id: string, text: string, extra: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id,
    text,
    createdAt: "2026-12-26T18:00:00.000Z",
    ...extra,
  };
}

const MOCK_THREAD: ThreadRecord = {
  id: "thr_fork_9",
  parentId: "main",
  rootAncestorId: "thr_fork_9",
  depth: 1,
  forkRef: "seq:90",
  title: "Investigate flaky test",
  goal: "Investigate flaky desktop test",
  role: "worker",
  status: "active",
  interactive: false,
  host: "atlas",
  wikiCommit: "abc1234",
  wikiPaths: ["/root.md"],
  createdAt: "2026-12-26T18:00:00.000Z",
  updatedAt: "2026-12-26T18:00:00.000Z",
};

const MOCK_TAG: LedgerTag = {
  ledgerSeq: 91,
  topicId: "top_composer",
  threadId: null,
  routing: "stay_main",
  confidence: 1,
  source: "human",
  updatedAt: "2026-12-26T18:01:00.000Z",
};

describe("buildQueueDisplayGroups", () => {
  it("returns an empty array for an empty queue", () => {
    expect(buildQueueDisplayGroups([])).toEqual([]);
  });

  it("keeps standalone items in order with isBatch false", () => {
    const items = [makeItem("q1", "First"), makeItem("q2", "Second"), makeItem("q3", "Third")];
    const groups = buildQueueDisplayGroups(items);
    expect(
      groups.map((g) => ({ key: g.key, ids: g.items.map((i) => i.id), isBatch: g.isBatch })),
    ).toEqual([
      { key: "q1", ids: ["q1"], isBatch: false },
      { key: "q2", ids: ["q2"], isBatch: false },
      { key: "q3", ids: ["q3"], isBatch: false },
    ]);
  });

  it("combines non-adjacent items with matching groupId at first occurrence", () => {
    const items = [
      makeItem("q1", "Solo A"),
      makeItem("q2", "Batch 1 - first", { groupId: "grp_1" }),
      makeItem("q3", "Solo B"),
      makeItem("q4", "Batch 1 - second", { groupId: "grp_1" }),
      makeItem("q5", "Batch 2 - first", { groupId: "grp_2" }),
      makeItem("q6", "Batch 2 - second", { groupId: "grp_2" }),
      makeItem("q7", "Batch 1 - third", { groupId: "grp_1" }),
    ];

    const groups = buildQueueDisplayGroups(items);
    expect(groups).toHaveLength(4);
    expect(groups[0]).toMatchObject({ key: "q1", isBatch: false });
    expect(groups[1]?.key).toBe("group:grp_1");
    expect(groups[1]?.groupId).toBe("grp_1");
    expect(groups[1]?.isBatch).toBe(true);
    expect(groups[1]?.items.map((i) => i.id)).toEqual(["q2", "q4", "q7"]);
    expect(groups[2]).toMatchObject({ key: "q3", isBatch: false });
    expect(groups[3]?.key).toBe("group:grp_2");
    expect(groups[3]?.isBatch).toBe(true);
    expect(groups[3]?.items.map((i) => i.id)).toEqual(["q5", "q6"]);
  });

  it("treats blank groupId as standalone and keeps single grouped item marked with groupId", () => {
    const items = [
      makeItem("q1", "Blank group", { groupId: "   " }),
      makeItem("q2", "Single grouped", { groupId: "grp_solo" }),
    ];

    const groups = buildQueueDisplayGroups(items);
    expect(groups[0]).toMatchObject({ key: "q1", isBatch: false });
    expect(groups[0]?.groupId).toBeUndefined();
    expect(groups[1]).toMatchObject({ key: "group:grp_solo", groupId: "grp_solo", isBatch: false });
  });
});

describe("pickQueueGroupDecision", () => {
  it("returns null when no items carry a badgeable triage decision", () => {
    const items = [
      makeItem("q1", "Plain"),
      makeItem("q2", "None", { triageDecision: { action: "none", decidedAt: "t" } }),
      makeItem("q3", "Steer", { triageDecision: { action: "steer", decidedAt: "t" } }),
    ];
    expect(pickQueueGroupDecision(items)).toBeNull();
  });

  it("prefers would_fork over auto_fork over sequence", () => {
    const seqItem = makeItem("q1", "Seq", {
      triageDecision: { action: "sequence", reason: "same topic", decidedAt: "t" },
    });
    const autoItem = makeItem("q2", "Auto", {
      triageDecision: {
        action: "auto_fork",
        forkedThreadId: "thr_fork_9",
        decidedAt: "t",
      },
    });
    const wouldItem = makeItem("q3", "Would", {
      triageDecision: { action: "would_fork", reason: "independent task", decidedAt: "t" },
    });

    expect(pickQueueGroupDecision([seqItem])?.item.id).toBe("q1");
    expect(pickQueueGroupDecision([seqItem, autoItem])?.item.id).toBe("q2");
    expect(pickQueueGroupDecision([seqItem, autoItem, wouldItem])?.item.id).toBe("q3");
  });
});

describe("reorderQueueGroupIds and applyQueueOrder", () => {
  const items = [
    makeItem("q1", "Solo A"),
    makeItem("q2", "Batch 1a", { groupId: "g1" }),
    makeItem("q3", "Batch 1b", { groupId: "g1" }),
    makeItem("q4", "Solo B"),
  ];

  it("moves a standalone item before or after a batch atomically", () => {
    expect(reorderQueueGroupIds(items, "q4", "group:g1", "before")).toEqual([
      "q1",
      "q4",
      "q2",
      "q3",
    ]);
    expect(reorderQueueGroupIds(items, "q1", "group:g1", "after")).toEqual([
      "q2",
      "q3",
      "q1",
      "q4",
    ]);
  });

  it("moves an entire batch while preserving intra-batch order", () => {
    expect(reorderQueueGroupIds(items, "group:g1", "q1", "before")).toEqual([
      "q2",
      "q3",
      "q1",
      "q4",
    ]);
    expect(reorderQueueGroupIds(items, "group:g1", "q4", "after")).toEqual([
      "q1",
      "q4",
      "q2",
      "q3",
    ]);
  });

  it("returns unchanged order when dragging onto self or unknown key", () => {
    expect(reorderQueueGroupIds(items, "q1", "q1", "after")).toEqual(["q1", "q2", "q3", "q4"]);
    expect(reorderQueueGroupIds(items, "missing", "q1", "before")).toEqual([
      "q1",
      "q2",
      "q3",
      "q4",
    ]);
  });

  it("applies orderedIds without duplicating or dropping unseen items", () => {
    const reordered = applyQueueOrder(items, ["q4", "q2", "q2", "unknown"]);
    expect(reordered.map((i) => i.id)).toEqual(["q4", "q2", "q1", "q3"]);
  });
});

describe("queue-api REST helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls each queue and ledger endpoint via api().post with encoded paths and payloads", async () => {
    const q1 = makeItem("q/1", "First");
    const postSpy = vi.spyOn(api(), "post").mockImplementation(async (path) => {
      if (path.endsWith("/send-now")) return { ok: true, dispatched: true, items: [] };
      if (path === "/api/v1/queue/reorder") return { ok: true, ownerId: "main", items: [q1] };
      if (path === "/api/v1/queue/group") {
        return { ok: true, ownerId: "main", groupId: "grp_1", items: [q1] };
      }
      if (path === "/api/v1/queue/ungroup") return { ok: true, ownerId: "main", items: [q1] };
      if (path.endsWith("/fork-now")) return { ok: true, thread: MOCK_THREAD, items: [] };
      if (path === "/api/v1/ledger/91/tag") return { ok: true, tag: MOCK_TAG };
      throw new Error(`Unexpected path: ${path}`);
    });

    expect((await sendQueueNow("q/1")).dispatched).toBe(true);
    expect((await reorderQueue(["q2", "q/1"], "main")).items).toEqual([q1]);
    expect((await groupQueue(["q/1", "q2"], "grp_1")).groupId).toBe("grp_1");
    expect((await ungroupQueue({ groupId: "grp_1" })).ok).toBe(true);
    expect((await ungroupQueue({ id: "q/1" })).ok).toBe(true);
    expect((await forkQueueNow("q/1")).thread.id).toBe("thr_fork_9");
    expect((await tagLedgerEntry(91, "top_composer")).tag?.topicId).toBe("top_composer");

    expect(postSpy.mock.calls).toEqual([
      ["/api/v1/queue/q%2F1/send-now", {}],
      ["/api/v1/queue/reorder", { orderedIds: ["q2", "q/1"], ownerId: "main" }],
      ["/api/v1/queue/group", { ids: ["q/1", "q2"], groupId: "grp_1" }],
      ["/api/v1/queue/ungroup", { groupId: "grp_1" }],
      ["/api/v1/queue/ungroup", { id: "q/1" }],
      ["/api/v1/queue/q%2F1/fork-now", {}],
      ["/api/v1/ledger/91/tag", { topicId: "top_composer" }],
    ]);
  });

  it("omits optional fields cleanly when not provided", async () => {
    const postSpy = vi.spyOn(api(), "post").mockResolvedValue({ ok: true, items: [] });

    await reorderQueue(["q1", "q2"]);
    await groupQueue(["q1", "q2"]);

    expect(postSpy.mock.calls).toEqual([
      ["/api/v1/queue/reorder", { orderedIds: ["q1", "q2"] }],
      ["/api/v1/queue/group", { ids: ["q1", "q2"] }],
    ]);
  });
});

describe("filterQueuedForTopics", () => {
  it("returns all items when unfiltered and strictly scopes items when filtered", () => {
    const items = [
      makeItem("q_job", "Prep interview notes", { topicId: "top_job" }),
      makeItem("q_llm", "Test NemoChonk on Radiance", {
        triageDecision: { action: "sequence", topicId: "top_llm", decidedAt: "t" },
      }),
      makeItem("q_untagged", "General inbox follow-up"),
    ];

    expect(filterQueuedForTopics(items, []).map((i) => i.id)).toEqual([
      "q_job",
      "q_llm",
      "q_untagged",
    ]);
    expect(filterQueuedForTopics(items, ["top_job"]).map((i) => i.id)).toEqual(["q_job"]);
    expect(filterQueuedForTopics(items, ["top_llm"]).map((i) => i.id)).toEqual(["q_llm"]);
    expect(filterQueuedForTopics(items, ["top_other"])).toEqual([]);
  });

  it("preserves hidden interleaved items when reordering a filtered subset", () => {
    const items = [
      makeItem("a1", "Job 1", { topicId: "top_job" }),
      makeItem("b1", "LLM 1", { topicId: "top_llm" }),
      makeItem("a2", "Job 2", { topicId: "top_job" }),
    ];
    const reorderedIds = reorderQueueGroupIds(items, "a2", "a1", "before");
    expect(reorderedIds).toEqual(["a2", "a1", "b1"]);
    expect(applyQueueOrder(items, reorderedIds).map((i) => i.id)).toEqual(["a2", "a1", "b1"]);
  });
});
