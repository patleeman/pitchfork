import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendSplitButton } from "../src/components/composer/SendSplitButton";
import {
  activeTurnsForOwner,
  api,
  data,
  handleEvent,
  interruptTurn,
  turnsFromStatus,
  turnsStore,
} from "../src/lib/app";
import {
  filterLiveTurnsForTopics,
  liveTurnAttributionKey,
  resolveLiveTurnTopicIds,
} from "../src/lib/timeline";
import type { LedgerEntry, LedgerTag, StatusSnapshot, Topic } from "../src/lib/types";

const BASE_TIME = "2027-01-01T01:00:00.000Z";
const noop = () => undefined;

function makeTopic(overrides: Partial<Topic> & { id: string; title: string }): Topic {
  return {
    summary: "",
    status: "active",
    priority: 1,
    ownershipMode: "pairing",
    delegationState: "healthy",
    nextAction: "",
    threadIds: [],
    pageIds: [],
    designIds: [],
    lastTouchedAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function makeHumanEntry(seq: number, id: string, text: string, topicId?: string): LedgerEntry {
  return {
    seq,
    id,
    kind: "message",
    role: "human",
    actor: "human",
    text,
    createdAt: BASE_TIME,
    refs: [],
    ...(topicId ? { topicId } : {}),
  };
}

function makeTag(ledgerSeq: number, topicId: string | null, undone = false): LedgerTag {
  return {
    ledgerSeq,
    topicId,
    threadId: null,
    routing: "stay_main",
    confidence: 1,
    reason: "test",
    source: "decision",
    undone,
    updatedAt: BASE_TIME,
  };
}

const topics: Topic[] = [
  makeTopic({
    id: "top_journal",
    title: "Journal",
    threadIds: ["thr_journal_notes"],
  }),
  makeTopic({
    id: "top_pitchfork",
    title: "Pitchfork",
    threadIds: ["thr_pf_audit", "thr_pf_fix"],
  }),
];

describe("Live Main turn Project/Topic scoping", () => {
  beforeEach(() => {
    turnsStore.set({ turns: {} });
    data.set({
      ledger: [],
      ledgerTags: {},
      topics,
      branchId: null,
      latestSeq: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    turnsStore.set({ turns: {} });
  });

  it("shows all active Main turns when Main is unfiltered", () => {
    const turns = [
      { turnId: "t_pf", ownerId: "main", topicIds: ["top_pitchfork"] },
      { turnId: "t_journal", ownerId: "main", topicIds: ["top_journal"] },
      { turnId: "t_wake", ownerId: "main" },
    ];
    const visible = filterLiveTurnsForTopics(turns, {
      topicFilters: [],
      ledger: [],
      ledgerTags: {},
    });
    expect(visible.map((t) => t.turnId)).toEqual(["t_pf", "t_journal", "t_wake"]);
  });

  it("hides unrelated Pitchfork turns and untagged wakeups when filtered to Journal", () => {
    const turns = [
      {
        turnId: "t_pf",
        ownerId: "main",
        topicIds: ["top_pitchfork"],
      },
      {
        turnId: "t_untagged_wake",
        ownerId: "main",
      },
      {
        turnId: "t_journal_send",
        ownerId: "main",
        topicIds: ["top_journal"],
      },
      {
        turnId: "t_journal_wake",
        ownerId: "main",
        topicIds: ["top_journal"],
      },
    ];
    const visible = filterLiveTurnsForTopics(turns, {
      topicFilters: ["top_journal"],
      ledger: [],
      ledgerTags: {},
    });
    expect(visible.map((t) => t.turnId)).toEqual(["t_journal_send", "t_journal_wake"]);
  });

  it("re-attributes on live triage tags and human retags, and hides immediately when explicitly untagged", () => {
    const entry = makeHumanEntry(10, "ent_10", "Update the notes privacy guard", "top_journal");
    const turn = {
      turnId: "t_live",
      ownerId: "main",
      replyToEntryId: "ent_10",
    };

    // Untagged entry with direct topicId shows in Journal before triage tags it.
    expect(
      filterLiveTurnsForTopics([turn], {
        topicFilters: ["top_journal"],
        ledger: [entry],
        ledgerTags: {},
      }).map((t) => t.turnId),
    ).toEqual(["t_live"]);

    // Mid-stream triage tag arrives for Journal -> shown.
    const untaggedEntry = makeHumanEntry(11, "ent_11", "Draft check");
    const untaggedTurn = { turnId: "t_untagged", ownerId: "main", replyToEntryId: "ent_11" };
    expect(
      filterLiveTurnsForTopics([untaggedTurn], {
        topicFilters: ["top_journal"],
        ledger: [untaggedEntry],
        ledgerTags: {},
      }),
    ).toEqual([]);
    expect(
      filterLiveTurnsForTopics([untaggedTurn], {
        topicFilters: ["top_journal"],
        ledger: [untaggedEntry],
        ledgerTags: { 11: makeTag(11, "top_journal") },
      }).map((t) => t.turnId),
    ).toEqual(["t_untagged"]);

    // Human retags ent_10 to Pitchfork (even if server turn_started had Journal) -> moves to Pitchfork.
    const pinnedTurn = { ...turn, topicIds: ["top_journal"] };
    expect(
      filterLiveTurnsForTopics([pinnedTurn], {
        topicFilters: ["top_journal"],
        ledger: [entry],
        ledgerTags: { 10: makeTag(10, "top_pitchfork") },
      }),
    ).toEqual([]);
    expect(
      filterLiveTurnsForTopics([pinnedTurn], {
        topicFilters: ["top_pitchfork"],
        ledger: [entry],
        ledgerTags: { 10: makeTag(10, "top_pitchfork") },
      }).map((t) => t.turnId),
    ).toEqual(["t_live"]);

    // Explicitly undone tag returns [] and does NOT fall back to entry.topicId or turn.topicIds.
    expect(
      resolveLiveTurnTopicIds(pinnedTurn, {
        ledger: [entry],
        ledgerTags: { 10: makeTag(10, "top_journal", true) },
      }),
    ).toEqual([]);
    expect(
      filterLiveTurnsForTopics([pinnedTurn], {
        topicFilters: ["top_journal"],
        ledger: [entry],
        ledgerTags: { 10: makeTag(10, "top_journal", true) },
      }),
    ).toEqual([]);

    // Active tag with null topicId (explicitly cleared to general Main) also returns [].
    expect(
      resolveLiveTurnTopicIds(pinnedTurn, {
        ledger: [entry],
        ledgerTags: { 10: makeTag(10, null, false) },
      }),
    ).toEqual([]);
  });

  it("never infers Project attribution from tool_call inputs", () => {
    const turn = {
      turnId: "t_tool_only",
      ownerId: "main",
      tools: [{ tool: "thread_read", input: { thread_id: "thr_pf_audit" } }],
    };
    expect(resolveLiveTurnTopicIds(turn, { ledger: [], ledgerTags: {} })).toEqual([]);
    expect(
      filterLiveTurnsForTopics([turn], {
        topicFilters: ["top_pitchfork"],
        ledger: [],
        ledgerTags: {},
      }),
    ).toEqual([]);
  });

  it("preserves topicIds in turnsFromStatus and turn_started events", () => {
    const status: StatusSnapshot = {
      latestSeq: 10,
      wikiCommit: "abc",
      defaultProvider: "mock",
      activeMainSegment: null,
      activeThreads: [],
      activeTurns: [
        {
          ownerId: "main",
          turnId: "t_reconnect",
          topicIds: ["top_pitchfork"],
          provider: "mock",
          startedAt: BASE_TIME,
          streamingText: "Working on Pitchfork",
          thinkingText: "",
          tools: [],
        },
      ],
      pendingApprovalsCount: 0,
      pendingWikiProposalsCount: 0,
      providers: [],
    };
    const hydrated = turnsFromStatus(status);
    expect(hydrated["t_reconnect"]?.topicIds).toEqual(["top_pitchfork"]);

    handleEvent({
      type: "turn_started",
      ownerId: "main",
      turnId: "t_ws",
      topicIds: ["top_journal"],
      provider: "mock",
      startedAt: BASE_TIME,
    });
    expect(activeTurnsForOwner(turnsStore.get().turns, "main")[0]?.topicIds).toEqual([
      "top_journal",
    ]);
  });

  it("keeps liveTurnAttributionKey stable across unrelated changes and updates on topic/reply changes", () => {
    const base = {
      turnId: "t1",
      ownerId: "main",
      replyToEntryId: "ent_1",
      topicIds: ["top_journal"],
    };
    expect(liveTurnAttributionKey([base])).toBe(liveTurnAttributionKey([{ ...base }]));
    expect(liveTurnAttributionKey([base])).not.toBe(
      liveTurnAttributionKey([{ ...base, topicIds: ["top_pitchfork"] }]),
    );
    expect(liveTurnAttributionKey([base])).not.toBe(
      liveTurnAttributionKey([{ ...base, replyToEntryId: "ent_2" }]),
    );
  });

  it("renders calm resting send controls (no red Stop button) when Main is busy on a hidden Project", () => {
    // Empty draft in quiet filtered Project while another Project streams on Main.
    const emptyQuiet = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        showStop: false,
        canSend: false,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );
    expect(emptyQuiet).toContain('data-composer-actions="send"');
    expect(emptyQuiet).toContain('aria-label="Send message"');
    expect(emptyQuiet).toContain('disabled=""');
    expect(emptyQuiet).not.toContain("data-composer-stop");

    // Non-empty draft in quiet filtered Project: calm [↑ | ▾] split-send, Queue still available, no red Stop.
    const draftQuiet = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        showStop: false,
        canSend: true,
        dictating: false,
        allowQueue: true,
        defaultMenuOpen: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );
    expect(draftQuiet).toContain('data-composer-actions="split"');
    expect(draftQuiet).toContain("data-composer-split-send");
    expect(draftQuiet).toContain('aria-label="Send message"');
    expect(draftQuiet).not.toContain("data-composer-stop");

    // Matching filtered Project (or unfiltered Main) still renders the red Stop button.
    const visibleStreaming = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        showStop: true,
        canSend: false,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );
    expect(visibleStreaming).toContain('data-composer-actions="stop"');
    expect(visibleStreaming).toContain("data-composer-stop");
  });

  it("scopes interruptTurn to visible turnIds without interrupting hidden sibling Main turns", async () => {
    const spy = vi.spyOn(api(), "interrupt").mockResolvedValue({ interrupted: true });

    const concurrent = [
      { turnId: "t_journal", ownerId: "main", topicIds: ["top_journal"] },
      { turnId: "t_pf", ownerId: "main", topicIds: ["top_pitchfork"] },
    ];
    const slopIds = filterLiveTurnsForTopics(concurrent, {
      topicFilters: ["top_journal"],
      ledger: [],
      ledgerTags: {},
    }).map((t) => t.turnId);
    expect(slopIds).toEqual(["t_journal"]);

    // Filtered interrupt sends ONLY the visible project's turnId.
    await interruptTurn(slopIds);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("main", { turnIds: ["t_journal"] });

    // Empty filtered turnIds list is a safe no-op (never kills hidden Main turns).
    spy.mockClear();
    await interruptTurn([]);
    expect(spy).not.toHaveBeenCalled();

    // Unfiltered interrupt omits turnIds to preserve interrupt-all semantics.
    await interruptTurn();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("main", undefined);
  });
});
