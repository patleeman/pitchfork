import { performance } from "node:perf_hooks";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  isReviewerToolNode,
  nodesFromThreadEvents,
  summarizeToolTreeNodes,
  ToolTreeNodeRow,
  TurnToolTree,
} from "../src/components/transcript/ToolTree";
import { data } from "../src/lib/app";
import { buildMainTimeline, filterItemsCoveredByLiveTurns, type ItemOf } from "../src/lib/timeline";
import type { LedgerEntry, ThreadEvent, ThreadRecord } from "../src/lib/types";
import { buildThreadTranscriptItems } from "../src/tabs/ThreadTab";

const BASE_MS = Date.parse("2027-01-02T14:40:00.000Z");
const at = (deltaMin: number) => new Date(BASE_MS + deltaMin * 60_000).toISOString();

function makeThread(
  overrides: Partial<ThreadRecord> & { id: string; title: string },
): ThreadRecord {
  return {
    parentId: "main",
    rootAncestorId: overrides.id,
    depth: 1,
    forkRef: `fork_${overrides.id}`,
    goal: `${overrides.title} goal`,
    role: "worker",
    status: "landed",
    host: "local",
    wikiCommit: "abcdef1",
    wikiPaths: ["/projects/pitchfork/desktop.md"],
    createdAt: at(-10),
    updatedAt: at(-5),
    ...overrides,
  };
}

afterEach(() => {
  data.set({ threads: {}, ledger: [] });
});

describe("unified inline nested tool tree", () => {
  it("absorbs linked wiki_commit, thread_fork, and same-span thread_land into Main's assistant toolCalls with zero duplicate top-level strips", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_sup_1: makeThread({
        id: "thr_sup_1",
        title: "Unify runtime linkage",
        role: "supervisor",
        status: "landed",
      }),
      thr_rev_1: makeThread({
        id: "thr_rev_1",
        title: "Hidden review",
        role: "reviewer",
        status: "active",
      }),
    };

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: at(-12),
        refs: [],
        kind: "message",
        role: "human",
        text: "Unify the tool tree.",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: at(-11),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "1111111aaaaaaa",
        paths: ["/projects/pitchfork/desktop.md"],
        sourceEntries: ["e1"],
      },
      {
        seq: 3,
        id: "e3",
        actor: "main",
        createdAt: at(-10),
        refs: [],
        kind: "thread_fork",
        origin: "supervisor",
        threadId: "thr_sup_1",
        title: "Unify runtime linkage",
        goal: "Link calls",
        role: "supervisor",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 4,
        id: "e4",
        actor: "main",
        createdAt: at(-8),
        refs: [],
        kind: "thread_land",
        threadId: "thr_sup_1",
        summary: "All linked.",
        landedBy: "main",
      },
      {
        seq: 5,
        id: "e5",
        actor: "main",
        createdAt: at(-7),
        refs: [],
        kind: "thread_fork",
        origin: "supervisor",
        threadId: "thr_rev_1",
        title: "Hidden review",
        goal: "Check diff",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 6,
        id: "e6",
        actor: "assistant",
        createdAt: at(-6),
        refs: [{ target: "e1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        toolCalls: [
          { name: "read_file", label: "packages/runtime/src/trace.ts", ok: true },
          {
            name: "wiki_propose",
            label: "/projects/pitchfork/desktop.md",
            ok: true,
            wikiPath: "/projects/pitchfork/desktop.md",
            gitCommit: "1111111aaaaaaa",
          },
          {
            name: "thread_fork",
            label: "Unify runtime linkage",
            ok: true,
            threadId: "thr_sup_1",
          },
        ],
        text: "Done unifying the tree.",
      },
    ];

    const items = buildMainTimeline({ ledger, threads });
    expect(items.filter((i) => i.type === "wiki")).toHaveLength(0);
    expect(items.filter((i) => i.type === "worker")).toHaveLength(0);
    expect(items.filter((i) => i.type === "activity_group")).toHaveLength(0);

    const assistant = items.find((i) => i.type === "assistant") as ItemOf<"assistant">;
    expect(assistant).toBeDefined();
    expect(assistant.toolCalls).toHaveLength(3);
    expect(assistant.toolCalls?.[1]).toMatchObject({
      name: "wiki_propose",
      wikiPath: "/projects/pitchfork/desktop.md",
      gitCommit: "1111111aaaaaaa",
    });
    expect(assistant.toolCalls?.[2]).toMatchObject({
      name: "thread_fork",
      threadId: "thr_sup_1",
      role: "supervisor",
      outcome: "landed",
      outcomeSummary: "All linked.",
    });
  });

  it("falls back cleanly for historical ledger entries without explicit linkage fields", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_legacy: makeThread({ id: "thr_legacy", title: "Legacy worker", status: "landed" }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: at(-5),
        refs: [],
        kind: "message",
        role: "human",
        text: "Run legacy task.",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: at(-4),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "deadbeef1234",
        paths: ["/projects/pitchfork/index.md"],
        sourceEntries: ["e1"],
      },
      {
        seq: 3,
        id: "e3",
        actor: "main",
        createdAt: at(-3.5),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_legacy",
        title: "Legacy worker",
        goal: "Old format",
        role: "worker",
        provider: "opencode",
        host: "local",
      },
      {
        seq: 4,
        id: "e4",
        actor: "assistant",
        createdAt: at(-3),
        refs: [{ target: "e1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        toolCalls: [
          { name: "wiki_propose", label: "/projects/pitchfork/index.md", ok: true },
          { name: "thread_fork", label: "Legacy worker", ok: true },
        ],
        text: "Finished legacy run.",
      },
    ];

    const items = buildMainTimeline({ ledger, threads });
    expect(items.filter((i) => i.type === "activity_group")).toHaveLength(0);
    const assistant = items.find((i) => i.type === "assistant") as ItemOf<"assistant">;
    expect(assistant.toolCalls?.[0]?.wikiPath).toBe("/projects/pitchfork/index.md");
    expect(assistant.toolCalls?.[0]?.gitCommit).toBe("deadbeef1234");
    expect(assistant.toolCalls?.[1]?.threadId).toBe("thr_legacy");
  });

  it("keeps standalone monologue runs without a Main reply visible as a single collapsed activity_group", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_mono: makeThread({
        id: "thr_mono",
        title: "Internal monologue",
        origin: "monologue",
        role: "supervisor",
        status: "landed",
      }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "main",
        createdAt: at(-5),
        refs: [],
        kind: "thread_fork",
        origin: "monologue",
        threadId: "thr_mono",
        title: "Internal monologue",
        goal: "Check health",
        role: "supervisor",
        provider: "opencode",
        host: "local",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: at(-4),
        refs: [],
        kind: "thread_land",
        threadId: "thr_mono",
        summary: "Healthy",
        landedBy: "main",
      },
    ];
    const items = buildMainTimeline({ ledger, threads });
    const groups = items.filter((i) => i.type === "activity_group");
    expect(groups).toHaveLength(1);
    expect((groups[0] as ItemOf<"activity_group">).hasNonMonologue).toBe(false);
  });

  it("suppresses live mid-turn side effects already covered by an active turn's tool tree", () => {
    const baseItems = buildMainTimeline({
      ledger: [
        {
          seq: 1,
          id: "e1",
          actor: "main",
          createdAt: at(-1),
          refs: [],
          kind: "thread_fork",
          threadId: "thr_live",
          title: "Live worker",
          goal: "Work",
          role: "worker",
          provider: "opencode",
          host: "local",
        },
        {
          seq: 2,
          id: "e2",
          actor: "main",
          createdAt: at(-0.5),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "feedface",
          paths: ["/projects/pitchfork/desktop.md"],
          sourceEntries: [],
        },
      ],
      threads: {
        thr_live: makeThread({ id: "thr_live", title: "Live worker", status: "active" }),
      },
    });
    const filtered = filterItemsCoveredByLiveTurns(
      baseItems,
      new Set(["thr_live"]),
      new Set(["/projects/pitchfork/desktop.md"]),
      new Set(["feedface"]),
    );
    expect(
      filtered.filter(
        (i) => i.type === "worker" || i.type === "wiki" || i.type === "activity_group",
      ),
    ).toHaveLength(0);
  });

  it("pairs thread_fork events inline inside child thread event streams without detached duplication", () => {
    const events: ThreadEvent[] = [
      {
        seq: 1,
        ts: at(-5),
        kind: "tool_call",
        callId: "c1",
        tool: "read_file",
        input: { path: "a.ts" },
      },
      {
        seq: 2,
        ts: at(-4.9),
        kind: "tool_result",
        callId: "c1",
        tool: "read_file",
        ok: true,
        summary: "OK",
      },
      {
        seq: 3,
        ts: at(-4),
        kind: "tool_call",
        callId: "c2",
        tool: "thread_fork",
        input: { title: "Sub-worker A", role: "worker" },
      },
      {
        seq: 4,
        ts: at(-3.9),
        kind: "thread_fork",
        childId: "thr_sub_a",
        role: "worker",
        title: "Sub-worker A",
        goal: "Do work",
      },
      {
        seq: 5,
        ts: at(-3.8),
        kind: "tool_result",
        callId: "c2",
        tool: "thread_fork",
        ok: true,
        summary: "Started",
        threadId: "thr_sub_a",
      },
      { seq: 6, ts: at(-2), kind: "thread_land", childId: "thr_sub_a", summary: "Done" },
    ];
    const nodes = nodesFromThreadEvents(events);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.name).toBe("read_file");
    expect(nodes[1]).toMatchObject({
      name: "thread_fork",
      threadId: "thr_sub_a",
      role: "worker",
      outcome: "landed",
      outcomeSummary: "Done",
    });
  });

  it("summarizes supervisor forks and live descendants cleanly and enforces cycle guards", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_sup: makeThread({ id: "thr_sup", title: "Lead", role: "supervisor", status: "active" }),
    };
    const summary = summarizeToolTreeNodes(
      [
        { id: "1", name: "read_file", label: "a.ts", status: "success" },
        {
          id: "2",
          name: "thread_fork",
          label: "Lead",
          threadId: "thr_sup",
          role: "supervisor",
          status: "success",
        },
      ],
      threads,
    );
    expect(summary.anyRunning).toBe(true);
    expect(summary.text).toMatch(/supervisor/i);
    expect(summary.text).toMatch(/Running/);

    data.set({ threads });
    const cycleHtml = renderToStaticMarkup(
      createElement(ToolTreeNodeRow, {
        node: {
          id: "cyc",
          name: "thread_fork",
          label: "Lead",
          threadId: "thr_sup",
          role: "supervisor",
          status: "success",
        },
        depth: 0,
        visitedIds: new Set(["thr_sup"]),
      }),
    );
    expect(cycleHtml).toContain("(cycle)");
    expect(cycleHtml).not.toContain('data-tool-tree-toggle="agent"');

    const treeHtml = renderToStaticMarkup(
      createElement(TurnToolTree, {
        seq: 10,
        toolCalls: [
          { name: "read_file", label: "a.ts", ok: true },
          {
            name: "wiki_propose",
            label: "/projects/pitchfork/desktop.md",
            ok: true,
            wikiPath: "/projects/pitchfork/desktop.md",
          },
        ],
      }),
    );
    expect(treeHtml).toContain('data-tool-tree=""');
    expect(treeHtml).toContain("Read 1 file");
  });

  it("keeps buildMainTimeline under 16ms on a 5,000-entry ledger with absorbed tool calls", () => {
    const threads: Record<string, ThreadRecord> = {};
    const ledger: LedgerEntry[] = [];
    for (let i = 0; i < 1000; i++) {
      const seq = i * 5 + 1;
      const tid = `thr_perf_${i}`;
      threads[tid] = makeThread({ id: tid, title: `Worker ${i}`, status: "landed" });
      ledger.push(
        {
          seq,
          id: `h_${i}`,
          actor: "human",
          createdAt: at(-5000 + i),
          refs: [],
          kind: "message",
          role: "human",
          text: `Prompt ${i}`,
        },
        {
          seq: seq + 1,
          id: `w_${i}`,
          actor: "main",
          createdAt: at(-5000 + i),
          refs: [],
          kind: "wiki_commit",
          gitCommit: `sha${i}`,
          paths: ["/root.md"],
          sourceEntries: [],
        },
        {
          seq: seq + 2,
          id: `f_${i}`,
          actor: "main",
          createdAt: at(-5000 + i),
          refs: [],
          kind: "thread_fork",
          threadId: tid,
          title: `Worker ${i}`,
          goal: "g",
          role: "worker",
          provider: "opencode",
          host: "local",
        },
        {
          seq: seq + 3,
          id: `l_${i}`,
          actor: "main",
          createdAt: at(-5000 + i),
          refs: [],
          kind: "thread_land",
          threadId: tid,
          summary: "ok",
          landedBy: "main",
        },
        {
          seq: seq + 4,
          id: `a_${i}`,
          actor: "assistant",
          createdAt: at(-5000 + i),
          refs: [{ target: `h_${i}`, relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          toolCalls: [
            {
              name: "wiki_propose",
              label: "/root.md",
              ok: true,
              wikiPath: "/root.md",
              gitCommit: `sha${i}`,
            },
            { name: "thread_fork", label: `Worker ${i}`, ok: true, threadId: tid },
          ],
          text: `Reply ${i}`,
        },
      );
    }

    // Warm up once, then assert realistic warm median stays strictly below 16 ms.
    buildMainTimeline({ ledger, threads });
    const samples: number[] = [];
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      const out = buildMainTimeline({ ledger, threads });
      samples.push(performance.now() - start);
      expect(out.filter((i) => i.type === "assistant")).toHaveLength(1000);
      expect(out.filter((i) => i.type === "activity_group")).toHaveLength(0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    expect(medianMs).toBeLessThan(16);
  });

  it("never falls back to fuzzy title matching when an explicit threadId is missing from the current span", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_other: makeThread({ id: "thr_other", title: "Same title worker", status: "landed" }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: at(-10),
        refs: [],
        kind: "message",
        role: "human",
        text: "Run tasks",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: at(-9),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_other",
        title: "Same title worker",
        goal: "g",
        role: "worker",
        provider: "opencode",
        host: "local",
      },
      {
        seq: 3,
        id: "e3",
        actor: "main",
        createdAt: at(-8),
        refs: [],
        kind: "thread_land",
        threadId: "thr_other",
        summary: "Other worker outcome",
        landedBy: "main",
      },
      {
        seq: 4,
        id: "e4",
        actor: "assistant",
        createdAt: at(-7),
        refs: [{ target: "e1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        toolCalls: [
          {
            name: "thread_fork",
            label: "Same title worker",
            ok: true,
            threadId: "thr_missing",
          },
        ],
        text: "Done.",
      },
    ];
    const items = buildMainTimeline({ ledger, threads });
    const assistant = items.find((i) => i.type === "assistant") as ItemOf<"assistant">;
    expect(assistant.toolCalls?.[0]?.threadId).toBe("thr_missing");
    expect(assistant.toolCalls?.[0]?.outcomeSummary).toBeUndefined();
    expect(items.filter((i) => i.type === "worker")).toHaveLength(1);
  });

  it("hides reviewer tool calls encoded as serialized JSON arguments, keeps distinct live wiki commits, and surfaces displaced ThreadTab children", () => {
    expect(
      isReviewerToolNode(
        {
          id: "rev_json",
          name: "call_mcp_tool",
          input: JSON.stringify({
            ToolName: "thread_fork",
            Arguments: { role: "reviewer", title: "Audit diff" },
          }),
          status: "success",
        },
        {},
      ),
    ).toBe(true);

    const wikiItems = buildMainTimeline({
      ledger: [
        {
          seq: 1,
          id: "w1",
          actor: "main",
          createdAt: at(-2),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "commit_a",
          paths: ["/projects/pitchfork/desktop.md"],
          sourceEntries: [],
        },
        {
          seq: 2,
          id: "w2",
          actor: "main",
          createdAt: at(-1),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "commit_b",
          paths: ["/projects/pitchfork/desktop.md"],
          sourceEntries: [],
        },
      ],
      threads: {},
    });
    const kept = filterItemsCoveredByLiveTurns(
      wikiItems,
      new Set(),
      new Set(),
      new Set(["commit_a"]),
    );
    const remainingWikis = kept.flatMap((i) =>
      i.type === "wiki"
        ? [i.commit]
        : i.type === "activity_group"
          ? i.entries.flatMap((e) => (e.type === "wiki" ? [e.commit] : []))
          : [],
    );
    expect(remainingWikis).toEqual(["commit_b"]);

    const threadItems = buildThreadTranscriptItems([
      {
        seq: 1,
        ts: at(-5),
        kind: "tool_call",
        callId: "c1",
        tool: "thread_fork",
        input: { title: "Worker" },
      },
      {
        seq: 2,
        ts: at(-4),
        kind: "thread_fork",
        childId: "thr_provisional",
        role: "worker",
        title: "Worker",
        goal: "g",
      },
      {
        seq: 3,
        ts: at(-3),
        kind: "tool_result",
        callId: "c1",
        tool: "thread_fork",
        ok: true,
        summary: "Started",
        threadId: "thr_actual",
      },
    ]);
    const placedIds = new Set(
      threadItems.flatMap((i) => (i.kind === "tool" && i.threadId ? [i.threadId] : [])),
    );
    expect(placedIds.has("thr_actual")).toBe(true);
    expect(placedIds.has("thr_provisional")).toBe(false);
  });

  it("emits later thread_land rows after an absorbed worker fork instead of dropping them", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_later: makeThread({ id: "thr_later", title: "Async worker", status: "landed" }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: at(-10),
        refs: [],
        kind: "message",
        role: "human",
        text: "Start async worker",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: at(-9),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_later",
        title: "Async worker",
        goal: "Do work",
        role: "worker",
        provider: "opencode",
        host: "local",
      },
      {
        seq: 3,
        id: "e3",
        actor: "assistant",
        createdAt: at(-8),
        refs: [{ target: "e1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        toolCalls: [
          { name: "thread_fork", label: "Async worker", ok: true, threadId: "thr_later" },
        ],
        text: "Started async worker.",
      },
      {
        seq: 4,
        id: "e4",
        actor: "main",
        createdAt: at(-4),
        refs: [],
        kind: "thread_land",
        threadId: "thr_later",
        summary: "Async finished cleanly.",
        landedBy: "main",
      },
    ];
    const items = buildMainTimeline({ ledger, threads });
    expect(items.filter((i) => i.type === "land")).toHaveLength(1);
    expect((items.find((i) => i.type === "land") as ItemOf<"land">).summary).toBe(
      "Async finished cleanly.",
    );
  });

  it("hides reviewer toolCalls from Main Chat timeline and TurnToolTree summary counts", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_rev: makeThread({
        id: "thr_rev",
        title: "Secret review",
        role: "reviewer",
        status: "active",
      }),
      thr_wrk: makeThread({
        id: "thr_wrk",
        title: "Real worker",
        role: "worker",
        status: "landed",
      }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: at(-5),
        refs: [],
        kind: "message",
        role: "human",
        text: "Run work and review",
      },
      {
        seq: 2,
        id: "e2",
        actor: "assistant",
        createdAt: at(-4),
        refs: [{ target: "e1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        toolCalls: [
          { name: "thread_fork", label: "Real worker", ok: true, threadId: "thr_wrk" },
          { name: "thread_fork", label: "Secret review", ok: true, threadId: "thr_rev" },
        ],
        text: "All set.",
      },
    ];
    const items = buildMainTimeline({ ledger, threads });
    const assistant = items.find((i) => i.type === "assistant") as ItemOf<"assistant">;
    expect(assistant.toolCalls?.map((t) => t.threadId)).toEqual(["thr_wrk"]);

    data.set({ threads });
    const html = renderToStaticMarkup(
      createElement(TurnToolTree, {
        seq: 2,
        toolCalls: [
          { name: "thread_fork", label: "Real worker", ok: true, threadId: "thr_wrk" },
          {
            name: "thread_fork",
            label: "Secret review",
            ok: true,
            threadId: "thr_rev",
            role: "reviewer",
          },
        ],
      }),
    );
    expect(html).toContain("Started 1 worker");
    expect(html).not.toContain("Secret review");
    expect(html).not.toContain("Running");
  });

  it("preserves historical wiki commits when a live turn edits the same path, and matches parallel child forks by title", () => {
    const items = buildMainTimeline({
      ledger: [
        {
          seq: 1,
          id: "w_old",
          actor: "main",
          createdAt: at(-120),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "oldcommit111",
          paths: ["/projects/pitchfork/desktop.md"],
          sourceEntries: [],
        },
        {
          seq: 2,
          id: "m1",
          actor: "human",
          createdAt: at(-60),
          refs: [],
          kind: "message",
          role: "human",
          text: "Thanks!",
        },
        {
          seq: 3,
          id: "w_new",
          actor: "main",
          createdAt: at(-1),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "newcommit222",
          paths: ["/projects/pitchfork/desktop.md"],
          sourceEntries: [],
        },
      ],
      threads: {},
    });
    const filtered = filterItemsCoveredByLiveTurns(
      items,
      new Set(),
      new Set(["/projects/pitchfork/desktop.md"]),
      new Set(),
    );
    // Older commit before the human message must remain visible; trailing commit is suppressed.
    expect(filtered.filter((i) => i.type === "wiki")).toHaveLength(1);
    expect((filtered.find((i) => i.type === "wiki") as ItemOf<"wiki">).commit).toBe("oldcommit111");

    const parallelEvents: ThreadEvent[] = [
      {
        seq: 1,
        ts: at(-5),
        kind: "tool_call",
        callId: "c1",
        tool: "thread_fork",
        input: { title: "Alpha", role: "worker" },
      },
      {
        seq: 2,
        ts: at(-4.9),
        kind: "tool_call",
        callId: "c2",
        tool: "thread_fork",
        input: { title: "Beta", role: "worker" },
      },
      {
        seq: 3,
        ts: at(-4.8),
        kind: "thread_fork",
        childId: "thr_beta",
        role: "worker",
        title: "Beta",
        goal: "b",
      },
      {
        seq: 4,
        ts: at(-4.7),
        kind: "thread_fork",
        childId: "thr_alpha",
        role: "worker",
        title: "Alpha",
        goal: "a",
      },
      { seq: 5, ts: at(-2), kind: "thread_land", childId: "thr_beta", summary: "Beta done" },
    ];
    const nodes = nodesFromThreadEvents(parallelEvents);
    expect(nodes[0]).toMatchObject({ threadId: "thr_alpha" });
    expect(nodes[0]?.outcome).toBeUndefined();
    expect(nodes[1]).toMatchObject({
      threadId: "thr_beta",
      outcome: "landed",
      outcomeSummary: "Beta done",
    });
  });
});
