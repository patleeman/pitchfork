import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWorkerPeekItems,
  formatWorkerStripStatus,
  groupWorkerPeekItems,
  isNearScrollBottom,
  LandedRow,
  resetExpandedWorkerCards,
  toggleWorkerCard,
  WorkerAssignmentPromptDisclosure,
  WorkerCard,
  WorkerTranscriptPeek,
} from "../src/components/Transcript";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import { ToolTreeNodeRow } from "../src/components/transcript/ToolTree";
import workerTranscriptPeekSrc from "../src/components/transcript/WorkerTranscriptPeek.tsx?raw";
import { data } from "../src/lib/app";
import {
  computeWorkerStats,
  formatFriendlyModelName,
  formatSubWorkerCount,
  formatThreadDuration,
  formatTokenUsage,
  formatWallDuration,
  getChildThreads,
  splitAssignmentPrompt,
} from "../src/lib/format";
import type {
  LedgerEntry,
  SegmentRecord,
  ThreadEvent,
  ThreadRecord,
  ThreadStatus,
} from "../src/lib/types";
import shellCss from "../src/styles/shell.css?raw";
import threadTabSrc from "../src/tabs/ThreadTab.tsx?raw";

function makeThread(status: ThreadStatus): ThreadRecord {
  return {
    id: `thr_${status}`,
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:10",
    title: `Worker ${status}`,
    goal: "Audit desktop worker strip UX",
    role: "worker",
    status,
    host: "local",
    wikiCommit: "abcdef1234567",
    wikiPaths: [],
    createdAt: "2026-12-27T20:00:00.000Z",
    updatedAt: "2026-12-27T20:05:00.000Z",
  };
}

afterEach(() => {
  resetExpandedWorkerCards();
  data.set({ threads: {}, ledger: [], models: {}, status: null });
});

describe("compact expandable Worker activity strips & live transcript peek", () => {
  it("renders all worker states as collapsed 1-line strips with zero inline Steer/Land/Discard forms", () => {
    const statuses: ThreadStatus[] = [
      "active",
      "ready_to_land",
      "landed",
      "failed",
      "discarded",
      "waiting_approval",
    ];
    const threads: Record<string, ThreadRecord> = {};
    for (const status of statuses) {
      threads[`thr_${status}`] = makeThread(status);
    }
    data.set({ threads });

    for (const status of statuses) {
      const html = renderToStaticMarkup(
        createElement(WorkerCard, {
          item: {
            type: "worker",
            key: `wk-${status}`,
            seq: 10,
            at: "2026-12-27T20:05:00.000Z",
            threadId: `thr_${status}`,
            title: `Worker ${status}`,
            goal: "Audit desktop worker strip UX",
            role: "worker",
          },
          timeText: "8:05 PM",
          isPulsing: false,
        }),
      );

      expect(html).toContain("pf-activity-strip");
      expect(html).not.toContain("pf-need-card");
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain("Open in Tab");
      expect(html).toContain("data-open-worker-tab");
      expect(html).toContain(formatWorkerStripStatus(status).label);

      // Zero inline steer, merge selector, land, or discard controls on any state (including ready_to_land).
      expect(html).not.toContain("Steer worker");
      expect(html).not.toContain("ff-only");
      expect(html).not.toContain("Merge strategy");
      expect(html).not.toContain(">Steer</button>");
      expect(html).not.toContain(">Land</button>");
      expect(html).not.toContain(">Discard</button>");
      expect(html).not.toContain("data-worker-peek");
    }
  });

  it("expands inline WorkerTranscriptPeek when the strip is toggled and keeps Open in Tab inline", () => {
    data.set({ threads: { thr_ready: makeThread("ready_to_land") } });
    const props = {
      item: {
        type: "worker" as const,
        key: "wk-toggle-test",
        seq: 11,
        at: "2026-12-27T20:06:00.000Z",
        threadId: "thr_ready",
        title: "Verify worker peek expansion",
        goal: "Check inline lazy transcript peek",
        role: "worker",
      },
      timeText: "8:06 PM",
      isPulsing: false,
    };

    const collapsed = renderToStaticMarkup(createElement(WorkerCard, props));
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).not.toContain("data-worker-peek");

    toggleWorkerCard("wk-toggle-test", false);
    const expanded = renderToStaticMarkup(createElement(WorkerCard, props));
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('data-worker-peek="thr_ready"');
    expect(expanded).toContain("pf-worker-peek");
    expect(expanded).toContain("pf-worker-peek-scroll");
    expect(expanded).toContain("max-h-[460px]");
    expect(expanded).not.toContain("max-h-[280px]");
    expect(expanded).toContain("overflow-y-auto");
    expect(expanded).toContain("Loading worker transcript…");
    expect(expanded).toContain("Open in Tab");
    expect(expanded).not.toContain("Steer worker");
    expect(expanded).not.toContain("ff-only");
    expect(expanded).not.toContain(">Land</button>");
    expect(expanded).not.toContain(">Discard</button>");
  });

  it("uses border-top divider without nested 4-sided box border, radius, or left stripe", () => {
    const html = renderToStaticMarkup(
      createElement(WorkerTranscriptPeek, {
        threadId: "thr_demo",
        goal: "Summarize the failing test suite",
        onOpenTab: () => undefined,
      }),
    );

    expect(html).toContain("Summarize the failing test suite");
    expect(html).toContain("Loading worker transcript…");
    expect(html).toContain("Open in Tab");
    expect(html).toContain("max-h-[460px]");

    const peekStart = shellCss.indexOf(".pf-worker-peek {");
    expect(peekStart).toBeGreaterThan(-1);
    const peekRule = shellCss.slice(peekStart, shellCss.indexOf("}", peekStart));
    expect(peekRule).toContain("border-top: 1px solid var(--border-seam)");
    expect(peekRule).not.toMatch(/(?:^|[\s;])border\s*:/);
    expect(peekRule).not.toContain("border-radius");
    expect(peekRule).not.toContain("border-left");

    const scrollStart = shellCss.indexOf(".pf-worker-peek-scroll {");
    expect(scrollStart).toBeGreaterThan(-1);
    const scrollRule = shellCss.slice(scrollStart, shellCss.indexOf("}", scrollStart));
    expect(scrollRule).toContain("padding: 10px 12px");
  });

  it("collapses initial supervisor assignment prompt behind closed Assignment prompt disclosure", () => {
    const events: ThreadEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T20:00:00Z",
        kind: "message",
        actor: "supervisor",
        text: "### Long Assignment\n\nUpgrade **WorkerTranscriptPeek** carefully.",
      },
      {
        seq: 2,
        ts: "2026-12-27T20:00:05Z",
        kind: "message",
        actor: "supervisor",
        text: "Follow-up steer stays in stream.",
      },
      {
        seq: 3,
        ts: "2026-12-27T20:00:10Z",
        kind: "message",
        actor: "assistant",
        text: "Done! Updated peek.",
      },
    ];

    const peekItems = buildWorkerPeekItems(events);
    const { assignmentPrompt, streamItems } = splitAssignmentPrompt(peekItems);
    expect(assignmentPrompt).toMatchObject({ kind: "message", seq: 1, actor: "supervisor" });
    expect(streamItems).toHaveLength(2);
    expect(streamItems[0]).toMatchObject({ seq: 2, text: "Follow-up steer stays in stream." });
    expect(streamItems[1]).toMatchObject({ seq: 3, actor: "assistant" });

    // Assistant-first streams do not tuck anything into Assignment prompt.
    const assistantFirst = splitAssignmentPrompt([
      { seq: 1, kind: "message", actor: "assistant", text: "Starting immediately." },
    ]);
    expect(assistantFirst.assignmentPrompt).toBeNull();
    expect(assistantFirst.streamItems).toHaveLength(1);

    // Closed disclosure renders the quiet button without dumping raw prompt text.
    const disclosureHtml = renderToStaticMarkup(
      createElement(WorkerAssignmentPromptDisclosure, {
        text: "### Long Assignment\n\nUpgrade **WorkerTranscriptPeek** carefully.",
      }),
    );
    expect(disclosureHtml).toContain('aria-expanded="false"');
    expect(disclosureHtml).toContain("Assignment prompt");
    expect(disclosureHtml).not.toContain("Long Assignment");
    expect(disclosureHtml).not.toContain("Upgrade **WorkerTranscriptPeek**");

    // ThreadTab applies assignment prompt splitting only to read-only Worker/Supervisor tabs.
    expect(threadTabSrc).toContain("if (isBranch)");
    expect(threadTabSrc).toContain("splitAssignmentPrompt(items)");
    expect(threadTabSrc).toContain("Assignment prompt");
  });

  it("evaluates isNearScrollBottom tail-follow threshold accurately", () => {
    expect(isNearScrollBottom(1000, 540, 460)).toBe(true); // exactly at bottom
    expect(isNearScrollBottom(1000, 508, 460)).toBe(true); // 32px from bottom (inclusive)
    expect(isNearScrollBottom(1000, 507, 460)).toBe(false); // 33px from bottom
    expect(isNearScrollBottom(1000, 0, 460)).toBe(false); // scrolled to top
    expect(isNearScrollBottom(400, 0, 460)).toBe(true); // fits inside viewport
    expect(isNearScrollBottom(1000, 480, 460, 64)).toBe(true); // custom threshold
    expect(isNearScrollBottom(1000, 470, 460, 64)).toBe(false);
    expect(workerTranscriptPeekSrc).toContain("↓ Latest");
  });

  it("groups consecutive settled tool calls while leaving pending/error tools visible", () => {
    const events: ThreadEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T20:01:00Z",
        kind: "tool_call",
        callId: "c1",
        tool: "read_file",
        input: { Path: "a.ts" },
      },
      {
        seq: 2,
        ts: "2026-12-27T20:01:01Z",
        kind: "tool_result",
        callId: "c1",
        tool: "read_file",
        ok: true,
        summary: "Read a.ts",
      },
      {
        seq: 3,
        ts: "2026-12-27T20:01:02Z",
        kind: "tool_call",
        callId: "c2",
        tool: "edit_file",
        input: { Path: "a.ts" },
      },
      {
        seq: 4,
        ts: "2026-12-27T20:01:03Z",
        kind: "tool_result",
        callId: "c2",
        tool: "edit_file",
        ok: true,
        summary: "Edited a.ts",
      },
      {
        seq: 5,
        ts: "2026-12-27T20:01:04Z",
        kind: "tool_call",
        callId: "c3",
        tool: "run_command",
        input: { CommandLine: "pnpm test" },
      },
      {
        seq: 6,
        ts: "2026-12-27T20:01:05Z",
        kind: "message",
        actor: "assistant",
        text: "Running **tests** now.",
      },
    ];

    const grouped = groupWorkerPeekItems(buildWorkerPeekItems(events));
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toMatchObject({ kind: "tool_group" });
    if (grouped[0]?.kind === "tool_group") {
      expect(grouped[0].tools).toHaveLength(2);
    }
    expect(grouped[1]).toMatchObject({ kind: "tool", status: "pending", callId: "c3" });
    expect(grouped[2]).toMatchObject({ kind: "message", actor: "assistant" });
  });

  it("projects ThreadEvents cleanly for peek display (pairs tool calls, sorts, omits blank thinking)", () => {
    const events: ThreadEvent[] = [
      {
        seq: 3,
        ts: "2026-12-27T20:01:02Z",
        kind: "tool_result",
        callId: "c1",
        tool: "read_file",
        ok: true,
        summary: "Read Composer.tsx",
      },
      { seq: 1, ts: "2026-12-27T20:01:00Z", kind: "thinking", text: "   " },
      {
        seq: 2,
        ts: "2026-12-27T20:01:01Z",
        kind: "tool_call",
        callId: "c1",
        tool: "read_file",
        input: { Path: "apps/desktop/src/components/Composer.tsx" },
      },
      {
        seq: 4,
        ts: "2026-12-27T20:01:03Z",
        kind: "message",
        actor: "assistant",
        text: "Patched the WKWebView arrow guard.",
      },
    ];

    const items = buildWorkerPeekItems(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "tool",
      tool: "read_file",
      status: "success",
      summary: "Read Composer.tsx",
    });
    expect(items[1]).toMatchObject({
      kind: "message",
      actor: "assistant",
      text: "Patched the WKWebView arrow guard.",
    });
  });

  it("keeps inline steer/land/discard handlers out of Transcript.tsx and wires them in ThreadTab.tsx", () => {
    expect(transcriptSrc).not.toContain("Steer worker");
    expect(transcriptSrc).not.toContain("ff-only");
    expect(transcriptSrc).not.toContain("steerWorker(");
    expect(transcriptSrc).not.toContain("landWorker(");
    expect(transcriptSrc).not.toContain("discardWorker(");
    expect(transcriptSrc).not.toContain("border-l-2");
    expect(transcriptSrc).not.toContain("border-l-[3px]");
    expect(threadTabSrc).toContain("steerWorker(");
    expect(threadTabSrc).toContain("landWorker(");
    expect(threadTabSrc).toContain("discardWorker(");
    expect(threadTabSrc).toContain("Tell Main");
  });
});

describe("Worker execution stats & de-boxed metadata lines", () => {
  it("formats friendly model names, durations, and token counts cleanly", () => {
    expect(formatFriendlyModelName("gemini-helium-high", "antigravity")).toBe(
      "Gemini Helium (High)",
    );
    expect(formatFriendlyModelName("gemini-4-neon-high", "antigravity")).toBe("Gemini Neon (High)");
    expect(formatFriendlyModelName("gpt-6.3-astra", "codex")).toBe("GPT-6.3-Astra");
    expect(formatFriendlyModelName("opencode/claude-opus-5-6", "opencode")).toBe("Claude Opus 5.6");
    expect(formatFriendlyModelName("llmgw/worker", "llmgw")).toBe("Qwen4 Worker");
    expect(formatFriendlyModelName("custom-local-model", "pi")).toBe("custom-local-model");
    expect(
      formatFriendlyModelName("gemini-4-neon-high", "antigravity", {
        antigravity: [{ id: "gemini-4-neon-high", label: "Gemini Neon Pro (High)" }],
      }),
    ).toBe("Gemini Neon Pro (High)");

    expect(formatWallDuration(900)).toBe("");
    expect(formatWallDuration(42_000)).toBe("42s");
    expect(formatWallDuration((4 * 60 + 34) * 1000)).toBe("4m 34s");
    expect(formatWallDuration((1 * 3600 + 12 * 60) * 1000)).toBe("1h 12m");

    expect(formatTokenUsage(0)).toBe("");
    expect(formatTokenUsage(950)).toBe("950 tok");
    expect(formatTokenUsage(38_200)).toBe("38.2k tok");
    expect(formatTokenUsage(1_200_000)).toBe("1.2M tok");
  });

  it("computes wall duration from sealedAt, updatedAt (ready_to_land), or live now", () => {
    expect(
      formatThreadDuration({
        status: "landed",
        createdAt: "2026-12-27T20:00:00.000Z",
        updatedAt: "2026-12-27T20:10:00.000Z",
        sealedAt: "2026-12-27T20:04:34.000Z",
      }),
    ).toBe("4m 34s");

    expect(
      formatThreadDuration({
        status: "ready_to_land",
        createdAt: "2026-12-27T20:00:00.000Z",
        updatedAt: "2026-12-27T20:00:42.000Z",
      }),
    ).toBe("42s");

    expect(
      formatThreadDuration(
        {
          status: "active",
          createdAt: "2026-12-27T20:00:00.000Z",
          updatedAt: "2026-12-27T20:00:05.000Z",
        },
        Date.parse("2026-12-27T21:12:10.000Z"),
      ),
    ).toBe("1h 12m");
  });

  it("assembles complete computeWorkerStats parts, skipping local host and redundant provider", () => {
    const thread: ThreadRecord = {
      ...makeThread("landed"),
      role: "supervisor",
      host: "local",
      createdAt: "2026-12-27T20:00:00.000Z",
      updatedAt: "2026-12-27T20:04:34.000Z",
      sealedAt: "2026-12-27T20:04:34.000Z",
    };
    const segments: SegmentRecord[] = [
      {
        id: "seg_1",
        ownerId: thread.id,
        ordinal: 1,
        provider: "antigravity",
        model: "gemini-helium-high",
        host: "local",
        status: "sealed",
        startedAt: "2026-12-27T20:00:00.000Z",
      },
    ];
    const events: (ThreadEvent & {
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    })[] = [
      {
        seq: 1,
        ts: "2026-12-27T20:00:05Z",
        kind: "tool_call",
        callId: "c1",
        tool: "read_file",
        input: {},
        usage: { inputTokens: 12000, outputTokens: 200 },
      },
      {
        seq: 2,
        ts: "2026-12-27T20:00:10Z",
        kind: "message",
        actor: "assistant",
        text: "Done",
        usage: { totalTokens: 26000 },
      },
    ];

    const stats = computeWorkerStats(thread, segments, events);
    expect(stats.parts).toEqual([
      "Supervisor",
      "Gemini Helium (High)",
      "antigravity",
      "4m 34s",
      "1 tool",
      "38.2k tok",
    ]);
    expect(stats.host).toBeNull();

    // Non-local host appears; redundant provider is omitted; interactive branch omits role.
    const branchStats = computeWorkerStats(
      { ...thread, interactive: true, host: "build-host", role: "worker" },
      [{ ordinal: 1, provider: "codex", model: "gpt-5.4-codex", host: "build-host" }],
      [],
    );
    expect(branchStats.role).toBeNull();
    expect(branchStats.provider).toBeNull();
    expect(branchStats.host).toBe("build-host");
    expect(branchStats.parts).toEqual(["GPT-5.4-Codex", "4m 34s", "build-host"]);

    // Multiple tools pluralize properly and zero tools are omitted.
    const multiToolStats = computeWorkerStats(
      { ...thread, role: "worker", host: "build-host" },
      [{ ordinal: 1, provider: "llmgw", model: "llmgw/worker", host: "build-host" }],
      [{ kind: "tool_call" }, { kind: "tool_call" }],
    );
    expect(multiToolStats.parts).toEqual([
      "Worker",
      "Qwen4 Worker",
      "llmgw",
      "4m 34s",
      "2 tools",
      "build-host",
    ]);
  });

  it("renders de-boxed stats line inside WorkerTranscriptPeek and duration on collapsed Landed/Ready strips", () => {
    const landedThread: ThreadRecord = {
      ...makeThread("landed"),
      id: "thr_landed_stats",
      role: "supervisor",
      host: "build-host",
      createdAt: "2026-12-27T20:00:00.000Z",
      updatedAt: "2026-12-27T20:04:34.000Z",
      sealedAt: "2026-12-27T20:04:34.000Z",
    };
    const forkEntry: LedgerEntry = {
      seq: 42,
      id: "ent_42",
      actor: "assistant",
      createdAt: "2026-12-27T20:00:00.000Z",
      refs: [],
      kind: "thread_fork",
      threadId: landedThread.id,
      title: landedThread.title,
      goal: landedThread.goal,
      role: "supervisor",
      provider: "antigravity",
      model: "gemini-helium-high",
      host: "build-host",
    };
    data.set({
      threads: { [landedThread.id]: landedThread },
      ledger: [forkEntry],
    });

    const peekHtml = renderToStaticMarkup(
      createElement(WorkerTranscriptPeek, {
        threadId: landedThread.id,
        goal: landedThread.goal,
        onOpenTab: () => undefined,
      }),
    );
    expect(peekHtml).toContain("data-worker-stats");
    expect(peekHtml).toContain("Supervisor");
    expect(peekHtml).toContain("Gemini Helium (High)");
    expect(peekHtml).toContain("antigravity");
    expect(peekHtml).toContain("4m 34s");
    expect(peekHtml).toContain("build-host");
    expect(peekHtml).not.toContain("rounded-full");
    expect(peekHtml).not.toContain("border-l-");
    // Goal appears strictly before stats line, which appears above prompt/loading.
    expect(peekHtml.indexOf(landedThread.goal)).toBeLessThan(peekHtml.indexOf("data-worker-stats"));
    expect(peekHtml.indexOf("data-worker-stats")).toBeLessThan(
      peekHtml.indexOf("Loading worker transcript…"),
    );

    const landedStripHtml = renderToStaticMarkup(
      createElement(LandedRow, {
        item: {
          type: "land",
          key: "land-stats",
          seq: 50,
          at: "2026-12-27T20:04:34.000Z",
          threadId: landedThread.id,
          title: landedThread.title,
          summary: "All checks green",
        },
        timeText: "8:04 PM",
        isPulsing: false,
      }),
    );
    expect(landedStripHtml).toContain("4m 34s · 8:04 PM");

    const readyThread: ThreadRecord = {
      ...makeThread("ready_to_land"),
      id: "thr_ready_dur",
      createdAt: "2026-12-27T20:00:00.000Z",
      updatedAt: "2026-12-27T20:00:42.000Z",
    };
    data.set({ threads: { [readyThread.id]: readyThread } });
    const readyStripHtml = renderToStaticMarkup(
      createElement(WorkerCard, {
        item: {
          type: "worker",
          key: "wk-ready-dur",
          seq: 51,
          at: "2026-12-27T20:00:42.000Z",
          threadId: readyThread.id,
          title: readyThread.title,
          goal: readyThread.goal,
          role: "worker",
        },
        timeText: "8:00 PM",
        isPulsing: false,
      }),
    );
    expect(readyStripHtml).toContain("42s · 8:00 PM");
  });
});

describe("nested child sub-workers", () => {
  function makeChild(id: string, overrides: Partial<ThreadRecord> = {}): ThreadRecord {
    return {
      ...makeThread("active"),
      id,
      parentId: "thr_parent",
      rootAncestorId: "main",
      depth: 2,
      title: `Child ${id}`,
      createdAt: "2026-12-27T20:00:00.000Z",
      ...overrides,
    };
  }

  it("getChildThreads returns only direct children sorted ascending by createdAt", () => {
    const threads: ThreadRecord[] = [
      makeChild("thr_c_late", { createdAt: "2026-12-27T20:05:00.000Z" }),
      makeChild("thr_c_early", { createdAt: "2026-12-27T20:01:00.000Z" }),
      makeChild("thr_c_mid", { createdAt: "2026-12-27T20:03:00.000Z" }),
      // Grandchild: belongs to a child, not the parent → must be excluded.
      { ...makeChild("thr_grandchild"), parentId: "thr_c_mid" },
      // Unrelated thread → excluded.
      { ...makeChild("thr_other"), parentId: "main" },
    ];

    const children = getChildThreads(threads, "thr_parent");
    expect(children.map((t) => t.id)).toEqual(["thr_c_early", "thr_c_mid", "thr_c_late"]);
    expect(getChildThreads(threads, "thr_missing")).toEqual([]);
  });

  it("formats the quiet sub-worker count label", () => {
    expect(formatSubWorkerCount(1)).toBe("1 sub-worker");
    expect(formatSubWorkerCount(2)).toBe("2 sub-workers");
    expect(formatSubWorkerCount(7)).toBe("7 sub-workers");
  });

  it("shows a quiet N sub-worker(s) count on collapsed Worker, Landed, and Discarded strips", () => {
    const parent: ThreadRecord = { ...makeThread("active"), id: "thr_parent" };
    data.set({
      threads: {
        thr_parent: parent,
        thr_c1: makeChild("thr_c1", { status: "landed", createdAt: "2026-12-27T20:01:00.000Z" }),
        thr_c2: makeChild("thr_c2", { status: "active", createdAt: "2026-12-27T20:02:00.000Z" }),
      },
    });

    const workerHtml = renderToStaticMarkup(
      createElement(WorkerCard, {
        item: {
          type: "worker",
          key: "wk-parent",
          seq: 60,
          at: "2026-12-27T20:05:00.000Z",
          threadId: "thr_parent",
          title: "Supervisor thread",
          goal: "Coordinate children",
          role: "supervisor",
        },
        timeText: "8:05 PM",
        isPulsing: false,
      }),
    );
    expect(workerHtml).toContain("2 sub-workers");
    // Quiet count: no pill border or box around the badge.
    expect(workerHtml).not.toContain("rounded-full border");

    const landedHtml = renderToStaticMarkup(
      createElement(LandedRow, {
        item: {
          type: "land",
          key: "land-parent",
          seq: 61,
          at: "2026-12-27T20:05:00.000Z",
          threadId: "thr_parent",
          title: "Supervisor thread",
          summary: "Children landed",
        },
        timeText: "8:05 PM",
        isPulsing: false,
      }),
    );
    expect(landedHtml).toContain("2 sub-workers");

    // Single child uses the singular label; threads without children show none.
    data.set({ threads: { thr_parent: parent, thr_c1: makeChild("thr_c1") } });
    const singleHtml = renderToStaticMarkup(
      createElement(WorkerCard, {
        item: {
          type: "worker",
          key: "wk-parent-single",
          seq: 62,
          at: "2026-12-27T20:05:00.000Z",
          threadId: "thr_parent",
          title: "Supervisor thread",
          goal: "Coordinate children",
          role: "supervisor",
        },
        timeText: "8:05 PM",
        isPulsing: false,
      }),
    );
    expect(singleHtml).toContain("1 sub-worker");
    expect(singleHtml).not.toContain("1 sub-workers");

    const childHtml = renderToStaticMarkup(
      createElement(WorkerCard, {
        item: {
          type: "worker",
          key: "wk-child",
          seq: 63,
          at: "2026-12-27T20:05:00.000Z",
          threadId: "thr_c1",
          title: "Child thr_c1",
          goal: "Do work",
          role: "worker",
        },
        timeText: "8:05 PM",
        isPulsing: false,
      }),
    );
    expect(childHtml).not.toContain("sub-worker");
  });

  it("WorkerTranscriptPeek renders the Sub-workers section with child titles and Open in Tab actions", () => {
    const parent: ThreadRecord = { ...makeThread("active"), id: "thr_parent" };
    const childA = makeChild("thr_c_a", {
      title: "Audit storage layer",
      status: "landed",
      role: "worker",
      createdAt: "2026-12-27T20:01:00.000Z",
      updatedAt: "2026-12-27T20:02:00.000Z",
      sealedAt: "2026-12-27T20:02:00.000Z",
    });
    const childB = makeChild("thr_c_b", {
      title: "Review the diff",
      status: "ready_to_land",
      role: "reviewer",
      createdAt: "2026-12-27T20:03:00.000Z",
      updatedAt: "2026-12-27T20:04:00.000Z",
    });
    data.set({ threads: { thr_parent: parent, thr_c_a: childA, thr_c_b: childB } });

    const html = renderToStaticMarkup(
      createElement(WorkerTranscriptPeek, {
        threadId: "thr_parent",
        goal: parent.goal,
        onOpenTab: () => undefined,
      }),
    );

    // Detached Sub-workers header box was replaced by inline ToolTreeNodeRow placement inside the event stream.
    expect(html).not.toContain("Sub-workers (2)");
    expect(html).not.toContain("data-sub-workers");
    expect(html).toContain("Loading worker transcript…");
    expect(html).toContain("Open in Tab");
    expect(html).not.toContain("border-l-");
  });

  it("ToolTreeNodeRow renders inline child thread rows with role label, duration, and Open in Tab action", () => {
    const childA = makeChild("thr_c_a", {
      title: "Audit storage layer",
      status: "landed",
      role: "worker",
      createdAt: "2026-12-27T20:01:00.000Z",
      updatedAt: "2026-12-27T20:02:00.000Z",
      sealedAt: "2026-12-27T20:02:00.000Z",
    });
    const childB = makeChild("thr_c_b", {
      title: "Coordinate fix",
      status: "ready_to_land",
      role: "supervisor",
      createdAt: "2026-12-27T20:03:00.000Z",
      updatedAt: "2026-12-27T20:04:00.000Z",
    });
    data.set({ threads: { thr_c_a: childA, thr_c_b: childB } });
    const items = buildWorkerPeekItems([
      {
        seq: 1,
        ts: "2026-12-27T20:01:00.000Z",
        kind: "thread_fork",
        childId: "thr_c_a",
        role: "worker",
        title: "Audit storage layer",
        goal: "Check storage",
      },
      {
        seq: 2,
        ts: "2026-12-27T20:03:00.000Z",
        kind: "thread_fork",
        childId: "thr_c_b",
        role: "supervisor",
        title: "Coordinate fix",
        goal: "Lead fix",
      },
    ]);
    expect(items).toHaveLength(2);
    const html = items
      .map((ev) =>
        ev.kind === "tool"
          ? renderToStaticMarkup(
              createElement(ToolTreeNodeRow, {
                node: {
                  id: ev.key,
                  name: ev.tool,
                  input: ev.input,
                  status: ev.status,
                  threadId: ev.threadId,
                  role: ev.role,
                },
                depth: 1,
                visitedIds: new Set(["thr_parent"]),
              }),
            )
          : "",
      )
      .join("");
    expect(html).toContain("Audit storage layer");
    expect(html).toContain("Coordinate fix");
    expect(html).toContain("Started worker");
    expect(html).toContain("Started supervisor");
    expect(html).toContain("1m");
    expect(html).toContain("Open in Tab");
    expect(html).toContain("data-open-worker-tab");
  });

  it("ThreadTab renders spawned child threads inline via ToolTreeNodeRow with unplacedChildThreads fallback", () => {
    expect(threadTabSrc).toContain("ToolTreeNodeRow");
    expect(threadTabSrc).toContain("unplacedChildThreads");
    expect(threadTabSrc).not.toContain("data-sub-workers");
    expect(threadTabSrc).not.toContain("Sub-workers (");
  });
});
