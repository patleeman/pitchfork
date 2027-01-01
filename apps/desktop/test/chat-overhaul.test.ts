import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import { WorkerCard } from "../src/components/Transcript";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import { AssistantMessageContent } from "../src/components/transcript/shared";
import { data } from "../src/lib/app";
import {
  resolveActiveDecisionTray,
  resolveActiveDecisionTrayFromLedger,
  resolveLatestBtwKey,
  resolveTranscriptMessageMeta,
} from "../src/lib/next-tray";
import { buildMainTimeline, buildThreadTimeline, searchTimelineItems } from "../src/lib/timeline";
import type { LedgerEntry, ThreadEvent } from "../src/lib/types";
import shellCss from "../src/styles/shell.css?raw";

const T0 = "2026-12-28T10:00:00.000Z";
const T1 = "2026-12-28T10:02:00.000Z";
const T2 = "2026-12-28T10:05:00.000Z";
const T_GAP = "2026-12-28T11:00:00.000Z";

afterEach(() => {
  data.set({ threads: {}, ledger: [] });
});

describe("conversational Desktop chat overhaul", () => {
  it("pins unanswered ::next decision chips above composer and clears on reply, dismiss, or newer chips", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "m1",
        actor: "human",
        createdAt: T0,
        refs: [],
        kind: "message",
        role: "human",
        text: "How should we ship?",
      },
      {
        seq: 2,
        id: "m2",
        actor: "main",
        createdAt: T1,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'Ready to ship.\n::next{reply="Ship now | Hold" do="Add notes"}',
      },
    ];

    const tray = resolveActiveDecisionTrayFromLedger(ledger);
    expect(tray?.key).toBe("e-2");
    expect(tray?.replies.map((c) => c.label)).toEqual(["Ship now", "Hold"]);
    expect(tray?.asks.map((c) => c.label)).toEqual(["Add notes"]);

    // Dismissing hides the active tray.
    expect(resolveActiveDecisionTrayFromLedger(ledger, "e-2")).toBeNull();

    // Quiet assistant follow-up with no fresh chips keeps the unanswered tray visible.
    const withQuietFollowUp: LedgerEntry[] = [
      ...ledger,
      {
        seq: 3,
        id: "m3",
        actor: "main",
        createdAt: T2,
        refs: [],
        kind: "message",
        role: "assistant",
        text: "Checking status quietly.",
      },
    ];
    expect(resolveActiveDecisionTrayFromLedger(withQuietFollowUp)?.key).toBe("e-2");

    // Newer assistant turn with fresh chips replaces the dismissed older tray.
    const withFreshChips: LedgerEntry[] = [
      ...withQuietFollowUp,
      {
        seq: 4,
        id: "m4",
        actor: "main",
        createdAt: T2,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'Updated options.\n::next{reply="Deploy A | Deploy B"}',
      },
    ];
    expect(resolveActiveDecisionTrayFromLedger(withFreshChips, "e-2")?.key).toBe("e-4");
    expect(
      resolveActiveDecisionTrayFromLedger(withFreshChips, "e-2")?.replies.map((c) => c.label),
    ).toEqual(["Deploy A", "Deploy B"]);

    // Replying as the user clears the tray completely.
    const answered: LedgerEntry[] = [
      ...withFreshChips,
      {
        seq: 5,
        id: "m5",
        actor: "human",
        createdAt: T2,
        refs: [],
        kind: "message",
        role: "human",
        text: "Deploy A",
      },
    ];
    expect(resolveActiveDecisionTrayFromLedger(answered)).toBeNull();
    expect(
      resolveActiveDecisionTray(buildMainTimeline({ ledger: answered, threads: {} })),
    ).toBeNull();
  });

  it("hides superseded btw notes once a newer btw turn or human reply follows", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "m1",
        actor: "main",
        createdAt: T0,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'First update.\n::next{btw="Older note -> Keep"}',
      },
      {
        seq: 2,
        id: "m2",
        actor: "main",
        createdAt: T1,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'Second update.\n::next{btw="Latest note -> Revert"}',
      },
    ];

    const timeline = buildMainTimeline({ ledger, threads: {} });
    expect(resolveLatestBtwKey(timeline)).toBe("e-2");

    const afterReply = buildMainTimeline({
      ledger: [
        ...ledger,
        {
          seq: 3,
          id: "m3",
          actor: "human",
          createdAt: T2,
          refs: [],
          kind: "message",
          role: "human",
          text: "Sounds good",
        },
      ],
      threads: {},
    });
    expect(resolveLatestBtwKey(afterReply)).toBeNull();
  });

  it("merges thread_fork + thread_land and thread_discard into ONE worker row per threadId", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "f1",
        actor: "main",
        createdAt: T0,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_landed",
        title: "Polish Desktop chat",
        goal: "Remove noise",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 2,
        id: "f2",
        actor: "main",
        createdAt: T0,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_discarded",
        title: "Unused experiment",
        goal: "Test idea",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "l1",
        actor: "main",
        createdAt: T1,
        refs: [],
        kind: "thread_land",
        threadId: "thr_landed",
        summary: "Merged cleanly with quiet row",
        landedBy: "main",
      },
      {
        seq: 4,
        id: "d1",
        actor: "main",
        createdAt: T2,
        refs: [],
        kind: "thread_discard",
        threadId: "thr_discarded",
        reason: "No longer needed",
        discardedBy: "main",
      },
      // Orphan land row whose fork is outside the loaded ledger window stays visible.
      {
        seq: 5,
        id: "l_orphan",
        actor: "main",
        createdAt: T2,
        refs: [],
        kind: "thread_land",
        threadId: "thr_older",
        summary: "Earlier work",
        landedBy: "main",
      },
    ];

    const items = buildMainTimeline({ ledger, threads: {}, now: new Date(T2) });
    const grp = items.find((i) => i.type === "activity_group");
    expect(grp?.type).toBe("activity_group");
    if (grp?.type === "activity_group") {
      expect(grp.entries.filter((i) => i.type === "worker")).toHaveLength(2);
      expect(grp.entries.filter((i) => i.type === "land")).toHaveLength(1);
      expect(grp.entries.filter((i) => i.type === "discard")).toHaveLength(0);

      const landedWorker = grp.entries.find(
        (i) => i.type === "worker" && i.threadId === "thr_landed",
      );
      expect(landedWorker?.type).toBe("worker");
      if (landedWorker?.type === "worker") {
        expect(landedWorker.outcome).toBe("landed");
        expect(landedWorker.outcomeSummary).toBe("Merged cleanly with quiet row");
        const html = renderToStaticMarkup(
          createElement(WorkerCard, { item: landedWorker, timeText: "10:00 AM", isPulsing: false }),
        );
        expect(html).toContain('data-worker-status="landed"');
        expect(html).toContain("Landed");
        expect(html).toContain("Polish Desktop chat");
      }

      const discardedWorker = grp.entries.find(
        (i) => i.type === "worker" && i.threadId === "thr_discarded",
      );
      if (discardedWorker?.type === "worker") {
        expect(discardedWorker.outcome).toBe("discarded");
        expect(discardedWorker.outcomeSummary).toBe("No longer needed");
      }
    }

    // Search still finds text inside merged outcomeSummary nested in activity_group.
    expect(searchTimelineItems(items, "quiet row", "workers")).toEqual([grp?.key]);

    // Thread timelines also merge fork + land for child workers.
    const events: ThreadEvent[] = [
      {
        seq: 1,
        ts: T0,
        kind: "thread_fork",
        childId: "thr_child",
        title: "Sub-task",
        goal: "Run checks",
        role: "worker",
      },
      {
        seq: 2,
        ts: T1,
        kind: "thread_land",
        childId: "thr_child",
        summary: "All good",
      },
    ];
    const threadItems = buildThreadTimeline(events, new Date(T1));
    expect(threadItems.filter((i) => i.type === "worker")).toHaveLength(1);
    expect(threadItems.filter((i) => i.type === "land")).toHaveLength(0);

    // All operational activity rows stay borderless on the canvas in shell.css.
    expect(shellCss).toContain(".pf-activity-strip {");
    expect(shellCss).toContain("border: 0;");
    expect(shellCss).not.toContain("border-color: var(--pf-strip-border);");
  });

  it("hides settled ToolTombstone rows by default and exposes them behind hover toggle", () => {
    const html = renderToStaticMarkup(
      createElement(AssistantMessageContent, {
        item: {
          type: "assistant",
          key: "e-10",
          seq: 10,
          at: T0,
          text: '::next{reply="Great"}',
          toolCalls: [{ name: "run_command", ok: true, summary: "ran 1 command" }],
        },
        inMain: true,
        timeText: "10:00 AM",
        showBtw: false,
        traceNode: () => createElement("div", { "data-trace-probe": "1" }, "Ran 1 command"),
        onFork: () => undefined,
      }),
    );

    expect(html).not.toContain("data-trace-probe");
    expect(html).not.toContain("Ran 1 command");
    expect(html).not.toContain("Great");
    expect(html).toContain('data-toggle-tool-trace=""');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("opacity-0 transition-opacity group-hover/message:opacity-100");
    expect(transcriptSrc).not.toMatch(/^\s*<ToolTombstone /m);
  });

  it("shows model metadata only when model changes, sparse >30m time gaps, and uses split send button when busy", () => {
    const items = buildMainTimeline({
      ledger: [
        {
          seq: 1,
          id: "a1",
          actor: "main",
          createdAt: T0,
          refs: [],
          kind: "message",
          role: "assistant",
          model: "gemini-4-neon-high",
          provider: "antigravity",
          text: "First",
        },
        {
          seq: 2,
          id: "a2",
          actor: "main",
          createdAt: T1,
          refs: [],
          kind: "message",
          role: "assistant",
          model: "gemini-4-neon-high",
          provider: "antigravity",
          text: "Second (same model, 2m gap)",
        },
        {
          seq: 3,
          id: "a3",
          actor: "main",
          createdAt: T_GAP,
          refs: [],
          kind: "message",
          role: "assistant",
          model: "claude-opus-5-6",
          provider: "opencode",
          text: "Third (model switch + 58m gap)",
        },
      ],
      threads: {},
      now: new Date(T_GAP),
    });

    const meta = resolveTranscriptMessageMeta(items);
    expect([...meta.modelChangedKeys]).toEqual(["e-3"]);
    expect([...meta.timeGapKeys]).toEqual(["e-3"]);

    expect(composerSrc).toContain("<NextDecisionTray");
    expect(composerSrc).toContain("<SendSplitButton");
    expect(composerSrc).not.toContain("data-send-mode-toggle");
    expect(composerSrc).not.toContain("setSendMode");
  });

  it("scopes pinned ::next decision trays to the active Project filter", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "a1",
        actor: "main",
        createdAt: T0,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'Job search options.\n::next{reply="Apply | Wait"}',
      },
      {
        seq: 2,
        id: "b1",
        actor: "main",
        createdAt: T1,
        refs: [],
        kind: "message",
        role: "assistant",
        text: 'Docs options.\n::next{reply="Give card | Keep invite"}',
      },
      {
        seq: 3,
        id: "b2",
        actor: "human",
        createdAt: T2,
        refs: [],
        kind: "message",
        role: "human",
        text: "Give card",
      },
    ];
    const ledgerTags = {
      1: {
        ledgerSeq: 1,
        topicId: "top_job",
        routing: "stay_main" as const,
        confidence: 1,
        source: "human" as const,
        updatedAt: T0,
      },
      2: {
        ledgerSeq: 2,
        topicId: "top_docs",
        routing: "stay_main" as const,
        confidence: 1,
        source: "human" as const,
        updatedAt: T1,
      },
      3: {
        ledgerSeq: 3,
        topicId: "top_docs",
        routing: "stay_main" as const,
        confidence: 1,
        source: "human" as const,
        updatedAt: T2,
      },
    };

    // Unfiltered Main sees answered (null) after seq 3.
    expect(resolveActiveDecisionTrayFromLedger(ledger, null)).toBeNull();

    // Job search still sees its own unanswered tray; docs.site turn/reply does not bleed or clear it.
    const jobTray = resolveActiveDecisionTrayFromLedger(ledger, null, {
      topicFilters: ["top_job"],
      ledgerTags,
    });
    expect(jobTray?.key).toBe("e-1");
    expect(jobTray?.replies.map((c) => c.label)).toEqual(["Apply", "Wait"]);

    // Topic with no matching tray sees null even when another topic has fresh chips.
    expect(
      resolveActiveDecisionTrayFromLedger(ledger.slice(0, 2), null, {
        topicFilters: ["top_other"],
        ledgerTags,
      }),
    ).toBeNull();

    // Undone tag hides the tray instead of falling back to entry.topicId.
    const undoneTags = {
      1: { ...ledgerTags[1], undone: true },
    };
    const withDirectTopic: LedgerEntry = {
      seq: 1,
      id: "a1",
      actor: "main",
      createdAt: T0,
      refs: [],
      kind: "message",
      role: "assistant",
      topicId: "top_job",
      text: 'Job search options.\n::next{reply="Apply | Wait"}',
    };
    expect(
      resolveActiveDecisionTrayFromLedger([withDirectTopic], null, {
        topicFilters: ["top_job"],
        ledgerTags: undoneTags,
      }),
    ).toBeNull();
    // Composer clears queuedFeedback and guards post-await tray dismissal on owner/topic scope changes.
    expect(composerSrc).toContain("}, [owner, topicFiltersKey]);");
    expect(composerSrc).toContain(
      'effectiveTopicFilters(ui.get()).join("\\0") === submitTopicFiltersKey',
    );
  });
});
