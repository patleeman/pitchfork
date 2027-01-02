import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActivityGroupRow,
  resetExpandedActivityGroups,
  toggleActivityGroup,
} from "../src/components/Transcript";
import { data } from "../src/lib/app";
import {
  ACTIVITY_LIVE_GRACE_MS,
  advanceActivityGraceState,
  buildMainTimeline,
  isStrictlySilentAssistantMessage,
  resolveActivityDrawerVisibility,
  searchTimelineItems,
  summarizeActivityGroup,
} from "../src/lib/timeline";
import type { LedgerEntry, ThreadRecord, Topic } from "../src/lib/types";

const NOW_MS = Date.parse("2026-12-31T22:30:00.000Z");
const isoAt = (deltaMs: number) => new Date(NOW_MS + deltaMs).toISOString();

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
    wikiCommit: "abc1234",
    wikiPaths: ["/root.md"],
    createdAt: isoAt(-600_000),
    updatedAt: isoAt(-300_000),
    ...overrides,
  };
}

afterEach(() => {
  resetExpandedActivityGroups();
  data.set({ threads: {}, ledger: [], models: {}, status: null });
});

describe("unified borderless Activity Drawer", () => {
  it("groups mixed consecutive operational events between conversation turns into one activity_group without collapsing messages, approvals, or reviewers", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_mono: makeThread({
        id: "thr_mono",
        title: "Internal monologue",
        role: "supervisor",
        origin: "monologue",
        status: "landed",
        sealedAt: isoAt(-300_000),
      }),
      thr_ready_1: makeThread({
        id: "thr_ready_1",
        title: "Borderless grid pass",
        status: "ready_to_land",
      }),
      thr_ready_2: makeThread({
        id: "thr_ready_2",
        title: "Rex ActivityGroup parity",
        status: "ready_to_land",
      }),
      thr_disc: makeThread({
        id: "thr_disc",
        title: "Field Manual distill",
        status: "discarded",
        sealedAt: isoAt(-240_000),
      }),
      thr_rev: makeThread({
        id: "thr_rev",
        title: "Hidden review pass",
        role: "reviewer",
        status: "active",
      }),
    };

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "m1",
        actor: "human",
        createdAt: isoAt(-420_000),
        refs: [],
        kind: "message",
        role: "human",
        text: "Clean up all those boxes.",
      },
      {
        seq: 2,
        id: "f_mono",
        actor: "main",
        createdAt: isoAt(-360_000),
        refs: [],
        kind: "thread_fork",
        origin: "monologue",
        threadId: "thr_mono",
        title: "Internal monologue",
        goal: "Check threads.",
        role: "supervisor",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "f_r1",
        actor: "main",
        createdAt: isoAt(-350_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_ready_1",
        title: "Borderless grid pass",
        goal: "Strip borders.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 4,
        id: "f_rev",
        actor: "main",
        createdAt: isoAt(-340_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_rev",
        title: "Hidden review pass",
        goal: "Audit.",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 5,
        id: "f_r2",
        actor: "main",
        createdAt: isoAt(-330_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_ready_2",
        title: "Rex ActivityGroup parity",
        goal: "Mirror group.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 6,
        id: "f_disc",
        actor: "main",
        createdAt: isoAt(-320_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_disc",
        title: "Field Manual distill",
        goal: "Prune docs.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 7,
        id: "d_disc",
        actor: "main",
        createdAt: isoAt(-240_000),
        refs: [],
        kind: "thread_discard",
        threadId: "thr_disc",
        reason: "Not needed.",
        discardedBy: "main",
      },
      {
        seq: 8,
        id: "w1",
        actor: "main",
        createdAt: isoAt(-200_000),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "111",
        paths: ["/projects/pitchfork/desktop.md"],
      },
      {
        seq: 9,
        id: "w2",
        actor: "main",
        createdAt: isoAt(-190_000),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "222",
        paths: ["/domains/design/visual-craft.md"],
      },
      {
        seq: 10,
        id: "apr1",
        actor: "main",
        createdAt: isoAt(-120_000),
        refs: [],
        kind: "approval",
        approvalId: "apr_1",
        threadId: "main",
        source: "ask_human",
        status: "requested",
        summary: "Ship borderless drawer?",
      },
      {
        seq: 11,
        id: "m2",
        actor: "main",
        createdAt: isoAt(-60_000),
        refs: [{ target: "m1", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Done.",
      },
    ];

    const timeline = buildMainTimeline({
      ledger,
      threads,
      now: new Date(NOW_MS),
    });

    const groups = timeline.filter((it) => it.type === "activity_group");
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    if (group.type !== "activity_group") return;

    // 1 monologue + 2 ready + 1 discarded + 2 wiki = 6 entries (reviewer excluded!)
    expect(group.entries).toHaveLength(6);
    expect(group.hasNonMonologue).toBe(true);
    expect(group.entries.some((e) => "title" in e && e.title === "Hidden review pass")).toBe(false);

    // Conversation & blocking approvals stay uncollapsed.
    expect(
      timeline.some((it) => it.type === "user" && it.text === "Clean up all those boxes."),
    ).toBe(true);
    expect(
      timeline.some((it) => it.type === "approval" && it.summary === "Ship borderless drawer?"),
    ).toBe(true);
    expect(timeline.some((it) => it.type === "assistant" && it.text === "Done.")).toBe(true);

    const summary = summarizeActivityGroup(group.entries, threads, group.timeRangeLabel);
    expect(summary.dotTone).toBe("ready");
    expect(summary.summaryText).toContain("2 ready");
    expect(summary.summaryText).toContain("1 discarded");
    expect(summary.summaryText).toContain("2 wiki");
    expect(summary.summaryText).toContain("Monologue");

    // Search stays intact across nested entries.
    expect(searchTimelineItems(timeline, "Rex ActivityGroup", "workers")).toEqual([group.key]);
    expect(searchTimelineItems(timeline, "visual-craft", "pages")).toEqual([group.key]);

    // Monologue-only timelines still collapse into an activity_group marked monologue-only.
    const monoOnlyTimeline = buildMainTimeline({
      ledger: [ledger[1]!],
      threads,
      now: new Date(NOW_MS),
    });
    const monoOnly = monoOnlyTimeline.find((it) => it.type === "activity_group");
    expect(monoOnly?.type).toBe("activity_group");
    if (monoOnly?.type === "activity_group") {
      expect(monoOnly.hasNonMonologue).toBe(false);
    }

    // Unread count excludes monologue AND reviewer entries (only seq 3,5,6,7,8,9,10,11 = 8).
    const withUnread = buildMainTimeline({
      ledger,
      threads,
      now: new Date(NOW_MS),
      lastSeenSeq: 1,
    });
    const unread = withUnread.find((it) => it.type === "unread");
    expect(unread && unread.type === "unread" ? unread.count : -1).toBe(8);
  });

  it("auto-shows live or recently finished entries for the 8s grace window and honors manual expand/collapse", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_run: makeThread({ id: "thr_run", title: "Streaming worker", status: "active" }),
      thr_done: makeThread({ id: "thr_done", title: "Just finished", status: "landed" }),
    };

    const activeEntries = [
      {
        type: "worker" as const,
        key: "w-run",
        seq: 1,
        at: isoAt(-20_000),
        timeLabel: "5:29 PM",
        threadId: "thr_run",
        title: "Streaming worker",
        goal: "Run checks",
        role: "worker",
      },
      {
        type: "wiki" as const,
        key: "wk-old",
        seq: 2,
        at: isoAt(-120_000),
        timeLabel: "5:28 PM",
        paths: ["/root.md"],
        commit: "abc",
      },
    ];

    // Active worker triggers live_preview (max 2 recent).
    const liveVis = resolveActivityDrawerVisibility({
      manualExpanded: null,
      entries: activeEntries,
      threads,
      nowMs: NOW_MS,
    });
    expect(liveVis.mode).toBe("live_preview");
    expect(liveVis.previewKeys).toEqual(["w-run"]);

    // Manual collapse overrides even live streaming.
    const forcedClosed = resolveActivityDrawerVisibility({
      manualExpanded: false,
      entries: activeEntries,
      threads,
      nowMs: NOW_MS,
    });
    expect(forcedClosed.mode).toBe("collapsed");
    expect(forcedClosed.previewKeys).toEqual([]);

    // Finished 2s ago stays visible in grace window with exact expiry deadline.
    const finishedAt = NOW_MS - 2_000;
    const graceEntries = [
      {
        type: "worker" as const,
        key: "w-done",
        seq: 1,
        at: isoAt(-30_000),
        timeLabel: "5:29 PM",
        threadId: "thr_done",
        title: "Just finished",
        goal: "Done",
        role: "worker",
        outcome: "landed" as const,
        outcomeAt: new Date(finishedAt).toISOString(),
      },
    ];
    const inGrace = resolveActivityDrawerVisibility({
      manualExpanded: null,
      entries: graceEntries,
      threads,
      nowMs: NOW_MS,
    });
    expect(inGrace.mode).toBe("live_preview");
    expect(inGrace.previewKeys).toEqual(["w-done"]);
    expect(inGrace.nextGraceExpiryMs).toBe(finishedAt + ACTIVITY_LIVE_GRACE_MS);

    // After 8s grace elapses, pulls cleanly into collapsed single-line drawer.
    const afterGrace = resolveActivityDrawerVisibility({
      manualExpanded: null,
      entries: graceEntries,
      threads,
      nowMs: finishedAt + ACTIVITY_LIVE_GRACE_MS + 10,
    });
    expect(afterGrace.mode).toBe("collapsed");
    expect(afterGrace.previewKeys).toEqual([]);

    // Manual expand persists even after grace elapses.
    const forcedOpen = resolveActivityDrawerVisibility({
      manualExpanded: true,
      entries: graceEntries,
      threads,
      nowMs: finishedAt + ACTIVITY_LIVE_GRACE_MS + 10_000,
    });
    expect(forcedOpen.mode).toBe("expanded");
  });

  it("renders settled ActivityGroupRow collapsed by default and reveals aligned borderless rows when expanded", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_r1: makeThread({ id: "thr_r1", title: "Ready worker one", status: "ready_to_land" }),
    };
    data.set({ threads });

    const groupItem = {
      type: "activity_group" as const,
      key: "act-100",
      seq: 100,
      at: isoAt(-600_000),
      timeLabel: "5:20 PM",
      active: false,
      hasNonMonologue: true,
      runCount: 1,
      timeRangeLabel: "5:10–5:20 PM",
      entries: [
        {
          type: "worker" as const,
          key: "e-100",
          seq: 100,
          at: isoAt(-600_000),
          timeLabel: "5:10 PM",
          threadId: "thr_r1",
          title: "Ready worker one",
          goal: "Finish",
          role: "worker",
        },
        {
          type: "wiki" as const,
          key: "e-101",
          seq: 101,
          at: isoAt(-540_000),
          timeLabel: "5:20 PM",
          paths: ["/projects/pitchfork/desktop.md"],
          commit: "deadbeef",
        },
      ],
    };

    const collapsed = renderToStaticMarkup(
      createElement(ActivityGroupRow, { item: groupItem, isPulsing: false }),
    );
    expect(collapsed).toContain('data-activity-group=""');
    expect(collapsed).toContain('data-drawer-mode="collapsed"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain("1 ready · 1 wiki update");
    expect(collapsed).not.toContain("Ready worker one");

    toggleActivityGroup("act-100", false);
    const expanded = renderToStaticMarkup(
      createElement(ActivityGroupRow, { item: groupItem, isPulsing: false }),
    );
    expect(expanded).toContain('data-drawer-mode="expanded"');
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("Ready worker one");
    expect(expanded).toContain("Open in Tab");
    expect(expanded).toContain("Desktop");
  });

  it("stays comfortably under the 16ms budget for a 5,000-entry ledger", () => {
    const ledger: LedgerEntry[] = [];
    for (let i = 1; i <= 5000; i++) {
      const at = isoAt((i - 5000) * 1_000);
      if (i % 7 === 0) {
        ledger.push({
          seq: i,
          id: `m_${i}`,
          actor: i % 14 === 0 ? "human" : "main",
          createdAt: at,
          refs: [],
          kind: "message",
          role: i % 14 === 0 ? "human" : "assistant",
          text: `Message ${i}`,
        });
      } else if (i % 3 === 0) {
        ledger.push({
          seq: i,
          id: `w_${i}`,
          actor: "main",
          createdAt: at,
          refs: [],
          kind: "wiki_commit",
          gitCommit: `abc${i}`,
          paths: ["/projects/pitchfork/desktop.md"],
        });
      } else {
        ledger.push({
          seq: i,
          id: `f_${i}`,
          actor: "main",
          createdAt: at,
          refs: [],
          kind: "thread_fork",
          threadId: `thr_${i}`,
          title: `Worker ${i}`,
          goal: `Goal ${i}`,
          role: "worker",
          provider: "antigravity",
          host: "local",
        });
      }
    }
    // Untimed JIT warmup, then take the best of 5 timed samples: a
    // single scheduler-preemption spike must not flake the frame
    // budget, while Math.min still catches any real algorithmic
    // regression (same approach as five-concept-redesign.test.ts).
    for (let warmup = 0; warmup < 5; warmup++) {
      buildMainTimeline({ ledger, threads: {}, now: new Date(NOW_MS) });
    }
    let out: ReturnType<typeof buildMainTimeline> = [];
    const samples: number[] = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      out = buildMainTimeline({ ledger, threads: {}, now: new Date(NOW_MS) });
      samples.push(performance.now() - t0);
    }
    const bestMs = Math.min(...samples);
    expect(out.some((it) => it.type === "activity_group")).toBe(true);
    expect(bestMs).toBeLessThan(16);
  });

  it("refreshes grace clock for repeated live-to-settled transitions and newly appended settled entries", () => {
    const baseWorker = {
      type: "worker" as const,
      key: "wk-repeat",
      seq: 10,
      at: isoAt(-60_000),
      timeLabel: "5:29 PM",
      threadId: "thr_repeat",
      title: "Repeat worker",
      goal: "Cycle state",
      role: "worker",
    };
    let state = {
      prevLiveKeys: new Set<string>(),
      seenKeys: new Set<string>(),
      finishedAtMsByKey: {} as Record<string, number>,
    };

    // 1. Live at t=0
    const step1 = advanceActivityGraceState(
      state,
      [baseWorker],
      { thr_repeat: { status: "active" } },
      NOW_MS,
    );
    state = step1.nextState;
    expect(state.prevLiveKeys.has("wk-repeat")).toBe(true);

    // 2. Settled at t=+10s
    const tFinish1 = NOW_MS + 10_000;
    const step2 = advanceActivityGraceState(
      state,
      [baseWorker],
      { thr_repeat: { status: "ready_to_land" } },
      tFinish1,
    );
    state = step2.nextState;
    expect(step2.dirty).toBe(true);
    expect(state.finishedAtMsByKey["wk-repeat"]).toBe(tFinish1);

    // 3. Back to live at t=+25s -> clears stale finish timestamp
    const step3 = advanceActivityGraceState(
      state,
      [baseWorker],
      { thr_repeat: { status: "active" } },
      NOW_MS + 25_000,
    );
    state = step3.nextState;
    expect(step3.dirty).toBe(true);
    expect("wk-repeat" in state.finishedAtMsByKey).toBe(false);

    // 4. Settled a SECOND time at t=+40s -> restarts grace window from tFinish2!
    const tFinish2 = NOW_MS + 40_000;
    const step4 = advanceActivityGraceState(
      state,
      [baseWorker],
      { thr_repeat: { status: "ready_to_land" } },
      tFinish2,
    );
    state = step4.nextState;
    expect(step4.dirty).toBe(true);
    expect(state.finishedAtMsByKey["wk-repeat"]).toBe(tFinish2);

    const vis = resolveActivityDrawerVisibility({
      manualExpanded: null,
      entries: [baseWorker],
      threads: { thr_repeat: { status: "ready_to_land" } },
      finishedAtMsByKey: state.finishedAtMsByKey,
      nowMs: tFinish2 + 2_000,
    });
    expect(vis.mode).toBe("live_preview");
    expect(vis.nextGraceExpiryMs).toBe(tFinish2 + ACTIVITY_LIVE_GRACE_MS);

    // 5. Brand-new settled entry appended at t=+60s flags dirty so nowMs refreshes
    const newWiki = {
      type: "wiki" as const,
      key: "wk-new-wiki",
      seq: 11,
      at: new Date(NOW_MS + 59_000).toISOString(),
      timeLabel: "5:31 PM",
      paths: ["/projects/pitchfork/desktop.md"],
      commit: "abc",
    };
    const step5 = advanceActivityGraceState(
      state,
      [baseWorker, newWiki],
      { thr_repeat: { status: "ready_to_land" } },
      NOW_MS + 60_000,
    );
    expect(step5.dirty).toBe(true);
    expect(step5.nextState.seenKeys.has("wk-new-wiki")).toBe(true);
  });

  it("keeps consecutive retained operational entries grouped under topic-filtered seams", () => {
    const topic: Topic = {
      id: "top_a",
      title: "Alpha",
      status: "active",
      summary: "Main",
      threadIds: ["thr_a1", "thr_a2"],
      pageIds: [],
      designIds: [],
      ledgerSeq: 1,
      updatedAt: isoAt(-60_000),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "h_other",
        actor: "human",
        createdAt: isoAt(-300_000),
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_b",
        text: "Unrelated topic prompt.",
      },
      {
        seq: 2,
        id: "f_a1",
        actor: "main",
        createdAt: isoAt(-240_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_a1",
        title: "Alpha worker one",
        goal: "Work one",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "f_a2",
        actor: "main",
        createdAt: isoAt(-180_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_a2",
        title: "Alpha worker two",
        goal: "Work two",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 4,
        id: "m_other",
        actor: "human",
        createdAt: isoAt(-120_000),
        refs: [],
        kind: "message",
        role: "human",
        topicId: "top_b",
        text: "Another unrelated turn.",
      },
    ];
    const items = buildMainTimeline({
      ledger,
      threads: {},
      topics: [topic],
      topicFilter: "top_a",
      collapseSeams: true,
      now: new Date(NOW_MS),
    });
    const groups = items.filter((it) => it.type === "activity_group");
    expect(groups).toHaveLength(1);
    if (groups[0]?.type === "activity_group") {
      expect(groups[0].entries).toHaveLength(2);
    }
    expect(items.filter((it) => it.type === "seam")).toHaveLength(2);
  });

  it("enforces strict search scopes for wiki/land/discard-only groups", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 10,
        id: "f1",
        actor: "main",
        createdAt: isoAt(-120_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_s1",
        title: "Reflow header grid",
        goal: "Fix alignment",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 11,
        id: "w1",
        actor: "main",
        createdAt: isoAt(-110_000),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "deadbeef",
        paths: ["/domains/design/visual-craft.md"],
      },
    ];
    const mixed = buildMainTimeline({ ledger, threads: {}, now: new Date(NOW_MS) });
    const grp = mixed.find((i) => i.type === "activity_group")!;
    expect(grp?.type).toBe("activity_group");

    // workers scope NEVER matches wiki paths; pages scope NEVER matches worker titles.
    expect(searchTimelineItems(mixed, "visual-craft", "workers")).toEqual([]);
    expect(searchTimelineItems(mixed, "Reflow header", "workers")).toEqual([grp.key]);
    expect(searchTimelineItems(mixed, "Reflow header", "pages")).toEqual([]);
    expect(searchTimelineItems(mixed, "visual-craft", "pages")).toEqual([grp.key]);

    // Wiki-only and orphan land/discard-only non-monologue entries still group into an activity_group.
    const wikiOnly = buildMainTimeline({
      ledger: [
        {
          seq: 20,
          id: "wo1",
          actor: "main",
          createdAt: isoAt(-90_000),
          refs: [],
          kind: "wiki_commit",
          gitCommit: "aaa",
          paths: ["/root.md"],
        },
        {
          seq: 21,
          id: "wo2",
          actor: "main",
          createdAt: isoAt(-80_000),
          refs: [],
          kind: "thread_land",
          threadId: "thr_orphan_old",
          summary: "Earlier task landed",
          landedBy: "main",
        },
      ],
      threads: {},
      now: new Date(NOW_MS),
    });
    const wikiGrp = wikiOnly.find((i) => i.type === "activity_group")!;
    expect(wikiGrp?.type).toBe("activity_group");
    if (wikiGrp?.type === "activity_group") {
      expect(wikiGrp.hasNonMonologue).toBe(true);
    }
  });

  it("hides leaked historical <silent> assistant messages (including <16ms / >=4.5:1) without splitting Activity Drawers while keeping prose mentions visible", () => {
    expect(isStrictlySilentAssistantMessage("<silent/>")).toBe(true);
    expect(isStrictlySilentAssistantMessage("<silent />")).toBe(true);
    expect(
      isStrictlySilentAssistantMessage(
        "<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast -> ok</silent>",
      ),
    ).toBe(true);
    expect(isStrictlySilentAssistantMessage("<silent>a<silent>b</silent>")).toBe(false);
    expect(isStrictlySilentAssistantMessage("<silent>a</silent><silent>b</silent>")).toBe(false);
    expect(
      isStrictlySilentAssistantMessage("You can reply `<silent/>` when nothing changed."),
    ).toBe(false);

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "m1",
        actor: "human",
        createdAt: isoAt(-300_000),
        refs: [],
        kind: "message",
        role: "human",
        text: "Run checks.",
      },
      {
        seq: 2,
        id: "w1",
        actor: "main",
        createdAt: isoAt(-290_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_s1",
        title: "Perf check",
        goal: "Verify <16ms.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "sil1",
        actor: "main",
        createdAt: isoAt(-280_000),
        refs: [],
        kind: "message",
        role: "assistant",
        text: "<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast</silent>",
      },
      {
        seq: 4,
        id: "sil2",
        actor: "main",
        createdAt: isoAt(-275_000),
        refs: [],
        kind: "message",
        role: "assistant",
        text: "  <SILENT />  ",
      },
      {
        seq: 5,
        id: "wk1",
        actor: "main",
        createdAt: isoAt(-270_000),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "abc",
        paths: ["/projects/pitchfork/desktop.md"],
      },
      {
        seq: 6,
        id: "m2",
        actor: "main",
        createdAt: isoAt(-260_000),
        refs: [],
        kind: "message",
        role: "assistant",
        text: "Tip: use `<silent/>` for quiet wakes.",
      },
      {
        seq: 7,
        id: "h2",
        actor: "human",
        createdAt: isoAt(-250_000),
        refs: [],
        kind: "message",
        role: "human",
        text: "<silent/>",
      },
    ];

    const items = buildMainTimeline({ ledger, threads: {}, now: new Date(NOW_MS) });
    expect(items.map((i) => i.type)).toEqual([
      "day",
      "user",
      "activity_group",
      "assistant",
      "user",
    ]);
    const grp = items.find((i) => i.type === "activity_group");
    expect(grp?.type === "activity_group" && grp.entries).toHaveLength(2);
    const assistant = items.find((i) => i.type === "assistant");
    expect(assistant?.type === "assistant" && assistant.text).toBe(
      "Tip: use `<silent/>` for quiet wakes.",
    );
  });

  it("hides strict ::silent / ::silent{reason=...} messages and strips leading ::silent before prose in timeline", () => {
    expect(isStrictlySilentAssistantMessage("::silent")).toBe(true);
    expect(isStrictlySilentAssistantMessage("  ::SILENT  ")).toBe(true);
    expect(isStrictlySilentAssistantMessage("::silent{}")).toBe(true);
    expect(
      isStrictlySilentAssistantMessage('::silent{reason="waiting on 2 siblings (<16ms)"}'),
    ).toBe(true);
    expect(isStrictlySilentAssistantMessage('::silent{reason="a \\"b\\" {c}"}')).toBe(true);
    expect(isStrictlySilentAssistantMessage('::silent{note="invalid"}')).toBe(false);
    expect(
      isStrictlySilentAssistantMessage('::silent{reason="Building packages/cli..."} Real update.'),
    ).toBe(false);
    expect(
      isStrictlySilentAssistantMessage('Use `::silent{reason="brief"}` when nothing changed.'),
    ).toBe(false);

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "m1",
        actor: "human",
        createdAt: isoAt(-300_000),
        refs: [],
        kind: "message",
        role: "human",
        text: "What's the status?",
      },
      {
        seq: 2,
        id: "w1",
        actor: "main",
        createdAt: isoAt(-290_000),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_s2",
        title: "Build",
        goal: "Build CLI.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "sil_dir1",
        actor: "main",
        createdAt: isoAt(-280_000),
        refs: [],
        kind: "message",
        role: "assistant",
        text: '::silent{reason="waiting on build"}',
      },
      {
        seq: 4,
        id: "wk1",
        actor: "main",
        createdAt: isoAt(-270_000),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "def",
        paths: ["/projects/pitchfork/index.md"],
      },
      {
        seq: 5,
        id: "m2",
        actor: "main",
        createdAt: isoAt(-260_000),
        refs: [],
        kind: "message",
        role: "assistant",
        text: '::silent{reason="Building packages/cli..."} Everything from this morning is now shipped.',
      },
    ];

    const items = buildMainTimeline({ ledger, threads: {}, now: new Date(NOW_MS) });
    expect(items.map((i) => i.type)).toEqual(["day", "user", "activity_group", "assistant"]);
    const grp = items.find((i) => i.type === "activity_group");
    expect(grp?.type === "activity_group" && grp.entries).toHaveLength(2);
    const assistant = items.find((i) => i.type === "assistant");
    expect(assistant?.type === "assistant" && assistant.text).toBe(
      "Everything from this morning is now shipped.",
    );
  });
});
