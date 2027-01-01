import { describe, expect, it } from "vitest";
import {
  buildMainLedgerTree,
  buildMainLedgerTreeBase,
  filterMainLedgerTree,
  resolveLedgerEventDisplay,
  resolveLedgerStatusMeta,
} from "../src/components/MainLedgerView";
import { data } from "../src/lib/app";
import { handleEvent } from "../src/lib/app/turns-deltas";
import { ledgerFullTimestamp, ledgerTimestamp } from "../src/lib/format";
import type {
  DesignSummary,
  LedgerEntry,
  PageSummary,
  ThreadRecord,
  Topic,
} from "../src/lib/types";

const NOW = Date.parse("2026-12-30T15:00:00.000Z");

function makeThread(
  overrides: Partial<ThreadRecord> & { id: string; title: string },
): ThreadRecord {
  return {
    parentId: "main",
    rootAncestorId: overrides.id,
    depth: 1,
    forkRef: "seq:1",
    goal: "Complete task",
    role: "worker",
    status: "landed",
    host: "build-host",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: "2026-12-30T14:00:00.000Z",
    updatedAt: "2026-12-30T14:50:00.000Z",
    ...overrides,
  };
}

describe("MainLedgerView grouping, summarization, and status sync", () => {
  it("groups sibling reviewers under their workstream, folds discarded rounds, coalesces wiki bursts, and strips approval IDs", () => {
    const waveId = "thr_01TEST0000000000000000000A";
    const threads: Record<string, ThreadRecord> = {
      [waveId]: makeThread({
        id: waveId,
        role: "supervisor",
        title: "Rebuild Pitchfork Desktop five-concept UI & cleanup",
        landSummary:
          "Landed Wave 2 on commit 8ee01203: Orbit src/ui/ primitives, 7-rule lint gate, dark/light Chromium captures, mutations.ts:761 fixed.",
        sealedAt: "2026-12-30T14:54:00.000Z",
        updatedAt: "2026-12-30T14:54:00.000Z",
      }),
      thr_rev_c3: makeThread({
        id: "thr_rev_c3",
        role: "reviewer",
        title: "Codex v3 PASS check on Wave 2 Desktop UI",
        landSummary: `Codex cross-family tier-3 PASS confirmed on commit 8ee01203 of ${waveId}: all 6 repo gates passed.`,
        sealedAt: "2026-12-30T14:54:00.000Z",
        updatedAt: "2026-12-30T14:54:00.000Z",
      }),
      thr_rev_d2: makeThread({
        id: "thr_rev_d2",
        role: "reviewer",
        title: "Design v2 audit of Wave 2 Desktop UI",
        landSummary: `PASSED on commit 432af2c8 of ${waveId}: 5 distinct theme swatches, WCAG >= 4.5:1.`,
        sealedAt: "2026-12-30T14:51:00.000Z",
        updatedAt: "2026-12-30T14:51:00.000Z",
      }),
      thr_rev_p2: makeThread({
        id: "thr_rev_p2",
        role: "reviewer",
        title: "Perf v2 audit of Wave 2 Desktop UI",
        landSummary: `PASSED on commit 432af2c8 of ${waveId}: 5k-entry buildMainTimeline dropped to 4.90ms p50.`,
        sealedAt: "2026-12-30T14:49:00.000Z",
        updatedAt: "2026-12-30T14:49:00.000Z",
      }),
      thr_rev_c2: makeThread({
        id: "thr_rev_c2",
        role: "reviewer",
        status: "discarded",
        title: "Codex v2 code audit of Wave 2 Desktop UI",
        landSummary:
          "Discarded: Codex v2 confirmed 7 gates, leaving 2 tiny edge cases (mutations.ts:761, WikiTab.tsx:317-323).",
        sealedAt: "2026-12-30T14:47:00.000Z",
        updatedAt: "2026-12-30T14:47:00.000Z",
      }),
      thr_rev_p1: makeThread({
        id: "thr_rev_p1",
        role: "reviewer",
        status: "discarded",
        title: "Adversarial perf audit of Wave 2 Desktop UI",
        landSummary: "Discarded: Adversarial perf audit returned FAIL with blockers.",
        sealedAt: "2026-12-30T14:33:00.000Z",
        updatedAt: "2026-12-30T14:33:00.000Z",
      }),
      thr_rev_d1: makeThread({
        id: "thr_rev_d1",
        role: "reviewer",
        status: "discarded",
        title: "Adversarial design audit of Wave 2 Desktop UI",
        landSummary: "Discarded: Adversarial design audit returned FAIL with 5 blockers.",
        sealedAt: "2026-12-30T14:31:00.000Z",
        updatedAt: "2026-12-30T14:31:00.000Z",
      }),
      thr_cull: makeThread({
        id: "thr_cull",
        title: "Wiki cull audit",
        status: "ready_to_land",
        goal: "Audit wiki usage telemetry and propose a human-reviewed cull batch.",
        updatedAt: "2026-12-30T14:59:00.000Z",
      }),
    };

    const topics: Topic[] = [
      {
        id: "top_pitchfork",
        title: "Pitchfork",
        status: "active",
        summary: "Main repo",
        threadIds: Object.keys(threads),
        pageIds: [],
      },
    ];

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_w1",
        actor: "main",
        createdAt: "2026-12-30T14:58:00.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "c1",
        paths: ["/projects/pitchfork/index.md"],
      },
      {
        seq: 2,
        id: "ent_w2",
        actor: "main",
        createdAt: "2026-12-30T14:58:10.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "c2",
        paths: ["/projects/pitchfork/desktop.md"],
      },
      {
        seq: 3,
        id: "ent_w3",
        actor: "main",
        createdAt: "2026-12-30T14:58:25.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "c3",
        paths: ["/skills/wiki-maintenance.md"],
      },
      {
        seq: 4,
        id: "ent_w4",
        actor: "main",
        createdAt: "2026-12-30T14:58:40.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "c4",
        paths: ["/skills/swarm.md"],
      },
      {
        seq: 5,
        id: "ent_appr",
        actor: "main",
        createdAt: "2026-12-30T14:59:30.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_cull",
        threadId: "thr_cull",
        source: "ask_human",
        status: "requested",
        summary:
          "Wiki cull audit ready for review (cull_01TEST0000000000000000000C): After sampling 12 pages across the tree, only 4 pages warrant action. (4 proposal(s)). Review and apply or dismiss before any file is deleted.",
      },
    ];

    const items = buildMainLedgerTree(threads, ledger, topics, [], "all", "", {}, NOW);

    // Expect: 1 approval + 1 ready_to_land thread + 1 coalesced wiki group + 1 wave workstream = 4 rows!
    expect(items).toHaveLength(4);

    const appr = items.find((i) => i.kind === "approval")!;
    expect(appr.title).toBe("Wiki cull ready for review");
    expect(appr.title).not.toContain("cull_");
    expect(appr.summary).not.toContain("cull_");
    expect(appr.summary).toContain("4 proposals");
    expect(appr.bullets.join(" ")).toContain("12 pages");
    expect(appr.bullets.join(" ")).toContain("4 proposals");

    const cullThr = items.find((i) => i.kind === "thread" && i.threadId === "thr_cull")!;
    expect(cullThr.section).toBe("active");
    expect(cullThr.statusLabel).toBe("Ready to land");
    expect(cullThr.tone).toBe("warning");

    const wikiGrp = items.find((i) => i.kind === "wiki")!;
    expect(wikiGrp.title).toBe("Updated 4 wiki pages");
    expect(wikiGrp.wikiPages).toHaveLength(4);
    expect(wikiGrp.bullets).toEqual([]);

    const wave = items.find((i) => i.threadId === waveId)!;
    expect(wave.summary).not.toContain("8ee01203");
    expect(wave.summary).not.toContain("mutations.ts:761");
    expect(wave.bullets.length).toBeGreaterThanOrEqual(1);
    expect(wave.children).toHaveLength(3);
    expect(wave.discardedChildren).toHaveLength(3);
    expect(wave.rollupLabel).toBe("3 reviews · 3 prior");
  });

  it("attaches only thread-specific pages and designs instead of unrelated project docs", () => {
    const thrA = makeThread({
      id: "thr_worker_a",
      title: "Fix composer quote pills",
      landSummary: "Added multi-pill quotes. Verified dark and light themes.",
    });
    const thrB = makeThread({
      id: "thr_worker_b",
      title: "Fix triage filtering",
      landSummary: "Filtered quiet updates and referenced pg_ref_doc in notes.",
    });
    const thrSup = makeThread({
      id: "thr_supervisor",
      role: "supervisor",
      title: "Desktop redesign",
    });
    const thrChild = makeThread({
      id: "thr_child_worker",
      parentId: "thr_supervisor",
      rootAncestorId: "thr_supervisor",
      depth: 2,
      title: "Draft design mock",
    });

    const topics: Topic[] = [
      {
        id: "top_pitchfork",
        title: "Pitchfork",
        status: "active",
        summary: "Main repo",
        threadIds: [thrA.id, thrB.id, thrSup.id],
        pageIds: ["pg_proj_1", "pg_proj_2", "pg_ref_doc"],
        designIds: ["dsn_proj_1", "dsn_child_1"],
      },
    ];

    const pagesById: Record<string, PageSummary> = {
      pg_proj_1: {
        id: "pg_proj_1",
        relPath: "proj1.md",
        title: "Pages & Design Suite",
        kind: "spec",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T10:00:00.000Z",
        bodyPreview: "",
        openCommentCount: 0,
        threadId: "main",
        rootThreadId: "main",
      },
      pg_proj_2: {
        id: "pg_proj_2",
        relPath: "proj2.md",
        title: "Research: Messaging-Native",
        kind: "research",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T10:00:00.000Z",
        bodyPreview: "",
        openCommentCount: 0,
        threadId: "thr_someone_else",
        rootThreadId: "thr_someone_else",
      },
      pg_ref_doc: {
        id: "pg_ref_doc",
        relPath: "ref.md",
        title: "Triage Filter Spec",
        kind: "spec",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T10:00:00.000Z",
        bodyPreview: "",
        openCommentCount: 0,
        threadId: "thr_other",
        rootThreadId: "thr_other",
      },
    };

    const designsById: Record<string, DesignSummary> = {
      dsn_proj_1: {
        id: "dsn_proj_1",
        title: "Pitchfork UI Grokability Redesign",
        status: "active",
        rev: "1",
        updatedAt: "2026-12-30T10:00:00.000Z",
        rounds: [],
        screens: [],
        openCommentCount: 0,
        draftCommentCount: 0,
        threadId: "thr_someone_else",
        rootThreadId: "thr_someone_else",
      },
      dsn_child_1: {
        id: "dsn_child_1",
        title: "Composer Mock",
        status: "active",
        rev: "1",
        updatedAt: "2026-12-30T10:00:00.000Z",
        rounds: [],
        screens: [],
        openCommentCount: 0,
        draftCommentCount: 0,
        threadId: "thr_child_worker",
        rootThreadId: "thr_supervisor",
      },
    };

    const items = buildMainLedgerTreeBase(
      {
        [thrA.id]: thrA,
        [thrB.id]: thrB,
        [thrSup.id]: thrSup,
        [thrChild.id]: thrChild,
      },
      [],
      topics,
      [],
      NOW,
      {},
      pagesById,
      designsById,
    );

    const rowA = items.find((i) => i.threadId === thrA.id)!;
    const rowB = items.find((i) => i.threadId === thrB.id)!;
    const rowSup = items.find((i) => i.threadId === thrSup.id)!;

    // Thread A touched no docs -> zero project chips stamped on it.
    expect(rowA.pageIds).toEqual([]);
    expect(rowA.designIds).toEqual([]);

    // Thread B explicitly referenced pg_ref_doc -> only that doc attaches.
    expect(rowB.pageIds).toEqual(["pg_ref_doc"]);
    expect(rowB.designIds).toEqual([]);

    // Supervisor owns thr_child_worker -> child's design attaches cleanly.
    expect(rowSup.pageIds).toEqual([]);
    expect(rowSup.designIds).toEqual(["dsn_child_1"]);
  });

  it("attaches explicit page and design refs mentioned in a child thread's goal or verification notes", () => {
    const parent = makeThread({
      id: "thr_parent_refs",
      role: "supervisor",
      title: "Supervisor rollout",
    });
    const child = makeThread({
      id: "thr_child_refs",
      parentId: parent.id,
      rootAncestorId: parent.id,
      depth: 2,
      title: "Implement child slice",
      goal: "Follow pg_child_goal while updating layout.",
      verification: {
        notes: "Checked rendered preview against dsn_child_ver.",
      },
    });
    const pagesById: Record<string, PageSummary> = {
      pg_child_goal: {
        id: "pg_child_goal",
        relPath: "child-goal.md",
        title: "Child Goal Spec",
        kind: "spec",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T10:00:00.000Z",
        bodyPreview: "",
        openCommentCount: 0,
        threadId: "thr_other",
        rootThreadId: "thr_other",
      },
    };
    const designsById: Record<string, DesignSummary> = {
      dsn_child_ver: {
        id: "dsn_child_ver",
        title: "Child Verification Design",
        status: "active",
        rev: "1",
        updatedAt: "2026-12-30T10:00:00.000Z",
        rounds: [],
        screens: [],
        openCommentCount: 0,
        draftCommentCount: 0,
        threadId: "thr_other",
        rootThreadId: "thr_other",
      },
    };
    const items = buildMainLedgerTreeBase(
      { [parent.id]: parent, [child.id]: child },
      [],
      [],
      [],
      NOW,
      {},
      pagesById,
      designsById,
    );
    const parentRow = items.find((i) => i.threadId === parent.id)!;
    expect(parentRow.pageIds).toEqual(["pg_child_goal"]);
    expect(parentRow.designIds).toEqual(["dsn_child_ver"]);
  });

  it("keeps both threads visible on mutual reference cycles and never folds non-reviewer workers via worktree path", () => {
    const idA = "thr_01CYCLEA0000000000000000";
    const idB = "thr_01CYCLEB0000000000000000";
    const hostId = "thr_01WORKHOST00000000000000";
    const threads: Record<string, ThreadRecord> = {
      [idA]: makeThread({
        id: idA,
        role: "reviewer",
        title: "Reviewer A",
        verification: { reviewedThreadId: idB },
        cwd: `/tmp/worktrees/${idB}`,
      }),
      [idB]: makeThread({
        id: idB,
        role: "reviewer",
        title: "Reviewer B",
        verification: { reviewedThreadId: idA },
        cwd: `/tmp/worktrees/${idA}`,
      }),
      [hostId]: makeThread({
        id: hostId,
        role: "supervisor",
        title: "Host workstream",
      }),
      thr_worker_wt: makeThread({
        id: "thr_worker_wt",
        role: "worker",
        title: "Independent worker reusing worktree",
        cwd: `/tmp/worktrees/${hostId}`,
      }),
    };

    const items = buildMainLedgerTreeBase(threads, [], [], [], NOW);
    const topIds = new Set(items.map((i) => i.threadId));
    expect(topIds.has(idA)).toBe(true);
    expect(topIds.has(idB)).toBe(true);
    expect(topIds.has(hostId)).toBe(true);
    expect(topIds.has("thr_worker_wt")).toBe(true);
    expect(items).toHaveLength(4);
  });

  it("never leaves a thread in Active Now once a thread_land or thread_discard ledger entry exists", () => {
    const thr = makeThread({
      id: "thr_stale",
      title: "Wiki cull audit",
      status: "ready_to_land",
      updatedAt: "2026-12-30T14:55:00.000Z",
    });
    const ledger: LedgerEntry[] = [
      {
        seq: 10,
        id: "ent_land",
        actor: "main",
        createdAt: "2026-12-30T14:56:00.000Z",
        refs: [],
        kind: "thread_land",
        threadId: "thr_stale",
        summary: "Landed cleanly",
        landedBy: "main",
      },
    ];
    const items = buildMainLedgerTreeBase({ thr_stale: thr }, ledger, [], [], NOW);
    expect(items[0]?.section).toBe("today");
    expect(items[0]?.tone).toBe("info");
    expect(items[0]?.statusLabel).toBeUndefined();
  });

  it("optimistically seals threads on thread_land / thread_discard and stores live ledger_summary_updated", () => {
    const prev = data.get();
    try {
      const thr = makeThread({
        id: "thr_live_land",
        title: "Live test worker",
        status: "ready_to_land",
      });
      data.set({
        threads: { [thr.id]: thr },
        ledger: [],
        ledgerSummaries: {},
      });

      handleEvent({
        type: "ledger_entry",
        entry: {
          seq: 99,
          id: "ent_live_land",
          actor: "main",
          createdAt: "2026-12-30T15:00:00.000Z",
          refs: [],
          kind: "thread_land",
          threadId: thr.id,
          summary: "Finished cleanly",
          landedBy: "main",
        },
      });
      expect(data.get().threads[thr.id]?.status).toBe("landed");
      expect(data.get().threads[thr.id]?.sealedAt).toBe("2026-12-30T15:00:00.000Z");

      handleEvent({
        type: "ledger_summary_updated",
        summary: {
          key: `thr:${thr.id}`,
          kind: "thread",
          sourceHash: "abcd1234",
          headline: "Live test worker",
          summary: "Wrapped up cleanly.",
          source: "llm",
          model: "decision",
          updatedAt: "2026-12-30T15:00:01.000Z",
        },
      });
      expect(data.get().ledgerSummaries[`thr:${thr.id}`]?.summary).toBe("Wrapped up cleanly.");
    } finally {
      data.set({
        threads: prev.threads,
        ledger: prev.ledger,
        ledgerSummaries: prev.ledgerSummaries,
      });
    }
  });

  it("keeps buildMainLedgerTreeBase fast (<16ms median) at 5,000 entries and 200 projects", () => {
    const topics: Topic[] = Array.from({ length: 200 }, (_, i) => ({
      id: `top_${i}`,
      title: `Project ${i}`,
      status: "active",
      summary: "Synthetic project",
      threadIds: [`thr_${i}`],
      pageIds: [],
    }));
    const threads: Record<string, ThreadRecord> = {};
    for (let i = 0; i < 200; i += 1) {
      threads[`thr_${i}`] = makeThread({
        id: `thr_${i}`,
        title: `Task ${i}`,
        landSummary: `Completed task ${i} on commit 8ee01203.`,
        sealedAt: "2026-12-30T14:00:00.000Z",
        updatedAt: new Date(NOW - i * 60_000).toISOString(),
      });
    }
    const ledger: LedgerEntry[] = Array.from({ length: 5_000 }, (_, i) => {
      const ts = new Date(NOW - i * 15_000).toISOString();
      if (i % 5 === 0) {
        return {
          seq: i + 1,
          id: `ent_w_${i}`,
          actor: "main",
          createdAt: ts,
          refs: [],
          kind: "wiki_commit",
          gitCommit: `c${i}`,
          paths: [`/projects/p${i % 20}/index.md`],
        } satisfies LedgerEntry;
      }
      return {
        seq: i + 1,
        id: `ent_m_${i}`,
        actor: "assistant",
        createdAt: ts,
        refs: [],
        kind: "message",
        role: "assistant",
        text: `Assistant message ${i}`,
      } satisfies LedgerEntry;
    });

    // Warm up JIT once.
    buildMainLedgerTreeBase(threads, ledger, topics, [], NOW);

    const samples: number[] = [];
    for (let run = 0; run < 9; run += 1) {
      const t0 = performance.now();
      buildMainLedgerTreeBase(threads, ledger, topics, [], NOW);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    expect(medianMs).toBeLessThan(16);
  });

  it("formats fixed-width monospace ledger timestamps cleanly including local midnight and padding", () => {
    const localMorning = new Date(2026, 11, 4, 9, 5, 7);
    expect(ledgerTimestamp(localMorning.toISOString())).toBe("Dec 04 09:05:07");
    expect(ledgerTimestamp(localMorning.toISOString(), { compact: true })).toBe("Dec 04 09:05");

    // Local midnight must always render 00:xx:xx (hourCycle: "h23"), never 24:xx:xx.
    const localMidnight = new Date(2026, 0, 1, 0, 12, 3);
    expect(ledgerTimestamp(localMidnight.toISOString())).toBe("Jan 01 00:12:03");
    expect(ledgerTimestamp(localMidnight.toISOString(), { compact: true })).toBe("Jan 01 00:12");
    const fullMidnight = ledgerFullTimestamp(localMidnight.toISOString());
    expect(fullMidnight).toContain("00:12:03");
    expect(fullMidnight).not.toContain("24:12:03");
    expect(fullMidnight).not.toMatch(/\s{2,}/);
    expect(fullMidnight).toContain("2026");

    expect(ledgerTimestamp("not-a-date")).toBe("");
    expect(ledgerFullTimestamp("not-a-date")).toBe("");
  });

  it("filters Monologue entries, supports hideMonologue, and tags quiet monologue messages", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_work: makeThread({
        id: "thr_work",
        title: "Ship columnar ledger",
        landSummary: "Replaced narrow centered list with full-width log stream.",
        sealedAt: "2026-12-30T14:40:00.000Z",
        updatedAt: "2026-12-30T14:40:00.000Z",
      }),
      thr_mono: makeThread({
        id: "thr_mono",
        origin: "monologue",
        title: "Internal monologue",
        landSummary: "Verified daemon health and disk headroom across build hosts.",
        sealedAt: "2026-12-30T14:45:00.000Z",
        updatedAt: "2026-12-30T14:45:00.000Z",
      }),
    };
    const topics: Topic[] = [
      {
        id: "top_a",
        title: "Pitchfork",
        status: "active",
        summary: "Main repo",
        threadIds: ["thr_work", "thr_mono"],
        pageIds: [],
      },
      {
        id: "top_b",
        title: "Other",
        status: "active",
        summary: "Other repo",
        threadIds: [],
        pageIds: [],
      },
    ];
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_quiet_mono",
        actor: "assistant",
        createdAt: "2026-12-30T14:48:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        topicId: "top_a",
        text: "Internal monologue — [chief-of-staff] Checked 4 active threads; zero stuck approvals.",
      },
      {
        seq: 2,
        id: "ent_quiet_mono_other",
        actor: "assistant",
        createdAt: "2026-12-30T14:49:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        topicId: "top_b",
        text: "Internal monologue — [repo-scouting] Zero failing CI runs.",
      },
      {
        seq: 3,
        id: "ent_wiki_mono",
        actor: "main",
        createdAt: "2026-12-30T14:50:00.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "wm1",
        paths: ["/monologue/notes.md"],
      },
    ];

    const all = buildMainLedgerTreeBase(threads, ledger, topics, [], NOW);
    const monoOnly = filterMainLedgerTree(all, "monologue", "");
    expect(monoOnly).toHaveLength(4);
    expect(monoOnly.every((i) => i.isMonologue)).toBe(true);

    const hidden = filterMainLedgerTree(all, "all", "", { hideMonologue: true });
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.threadId).toBe("thr_work");

    // hideMonologue never empties the explicit Monologue tab.
    const monoStillVisible = filterMainLedgerTree(all, "monologue", "", { hideMonologue: true });
    expect(monoStillVisible).toHaveLength(4);

    // Works alongside search query and Project filter.
    const scoped = buildMainLedgerTreeBase(threads, ledger, topics, ["top_a"], NOW);
    const scopedMono = filterMainLedgerTree(scoped, "monologue", "chief-of-staff");
    expect(scopedMono).toHaveLength(1);
    expect(scopedMono[0]?.id).toBe("quiet:ent_quiet_mono");
  });

  it("extracts non-redundant inline previews for thread, wiki, monologue, and decision rows", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_detail: makeThread({
        id: "thr_detail",
        title: "Add monologue filter",
        landSummary: "Added Monologue tab and Hide monologue toggle beside search.",
        sealedAt: "2026-12-30T14:40:00.000Z",
        updatedAt: "2026-12-30T14:40:00.000Z",
      }),
      thr_bare: makeThread({
        id: "thr_bare",
        title: "Quiet completed job",
        goal: "",
        landSummary: undefined,
        status: "landed",
        sealedAt: "2026-12-30T14:35:00.000Z",
        updatedAt: "2026-12-30T14:35:00.000Z",
      }),
      thr_mono_bare: makeThread({
        id: "thr_mono_bare",
        origin: "monologue",
        title: "Internal monologue",
        landSummary: "Checked provider quota usage across all services.",
        sealedAt: "2026-12-30T14:38:00.000Z",
        updatedAt: "2026-12-30T14:38:00.000Z",
      }),
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_qm",
        actor: "assistant",
        createdAt: "2026-12-30T14:42:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        text: "Internal monologue — [wiki-distill] Consolidated duplicate design bullets.",
      },
      {
        seq: 2,
        id: "ent_wiki",
        actor: "main",
        createdAt: "2026-12-30T14:44:00.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "w1",
        paths: ["/projects/pitchfork/desktop.md", "/domains/design/visual-craft.md"],
      },
      {
        seq: 3,
        id: "ent_apr",
        actor: "main",
        createdAt: "2026-12-30T14:46:00.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_1",
        threadId: "thr_detail",
        source: "ask_human",
        status: "requested",
        summary: "Promote quiet Chat default: Ship compact drawers after pixel QA review.",
      },
    ];

    const items = buildMainLedgerTreeBase(threads, ledger, [], [], NOW);

    const thrDetail = items.find((i) => i.kind === "thread" && i.threadId === "thr_detail")!;
    const detailDisplay = resolveLedgerEventDisplay(thrDetail);
    expect(detailDisplay.headline).toBe("Add monologue filter");
    expect(detailDisplay.preview).toContain("Monologue tab");
    expect(resolveLedgerStatusMeta(thrDetail).label).toBe("Landed");

    // Generic status-only placeholder ("Completed") must not repeat the STATUS column.
    const thrBare = items.find((i) => i.threadId === "thr_bare")!;
    expect(resolveLedgerEventDisplay(thrBare).preview).toBe("");

    // Bracketed monologue tag becomes crisp headline; body becomes inline preview.
    const quietMono = items.find((i) => i.id === "quiet:ent_qm")!;
    const qmDisplay = resolveLedgerEventDisplay(quietMono);
    expect(qmDisplay.headline).toBe("wiki-distill");
    expect(qmDisplay.preview).toContain("Consolidated duplicate design bullets");
    expect(resolveLedgerStatusMeta(quietMono).label).toBe("Monologue");

    // Unbracketed monologue thread promotes outcome rather than repeating "Internal monologue",
    // with no trailing period on the promoted headline.
    const thrMono = items.find((i) => i.threadId === "thr_mono_bare")!;
    const tmDisplay = resolveLedgerEventDisplay(thrMono);
    expect(tmDisplay.headline).toBe("Checked provider quota usage across all services");
    expect(tmDisplay.preview).toBe("");

    // Wiki preview uses human labels, never raw .md paths.
    const wikiItem = items.find((i) => i.kind === "wiki")!;
    const wikiDisplay = resolveLedgerEventDisplay(wikiItem);
    expect(wikiDisplay.headline).toBe("Updated 2 wiki pages");
    expect(wikiDisplay.preview).toContain("Desktop");
    expect(wikiDisplay.preview).not.toContain(".md");
    expect(resolveLedgerStatusMeta(wikiItem).label).toBe("Wiki");

    // Decision row surfaces real prompt detail inline.
    const aprItem = items.find((i) => i.kind === "approval")!;
    const aprDisplay = resolveLedgerEventDisplay(aprItem);
    expect(aprDisplay.preview.length).toBeGreaterThan(0);
    expect(resolveLedgerStatusMeta(aprItem).label).toBe("Decision");

    // Truncated approval headline sharing an opening prefix with rawDetail suppresses echo preview.
    const dupAprDisplay = resolveLedgerEventDisplay({
      ...aprItem,
      title: "Promote the quiet Chat default after reviewing the before/after visual…",
      summary: "Waiting for your decision.",
      bullets: [],
      recap: undefined,
      rawDetail: "Promote the quiet Chat default after reviewing the before/after visual renders.",
    });
    expect(dupAprDisplay.preview).toBe("");

    // Truncated shorter preview prefix matching headline is still suppressed.
    const truncCandDisplay = resolveLedgerEventDisplay({
      ...thrDetail,
      title: "Promote the quiet Chat default after reviewing the before/after visual renders",
      summary: "Promote the quiet Chat default after reviewing the before/after visual…",
      bullets: [],
      recap: undefined,
    });
    expect(truncCandDisplay.preview).toBe("");

    // Untruncated shorter preview prefix is preserved instead of unconditionally suppressed.
    const untruncPrefixDisplay = resolveLedgerEventDisplay({
      ...thrDetail,
      title: "Verify dark and light pixel contrast across all themes",
      summary: "Verify dark and light pixel contrast",
      bullets: [],
      recap: undefined,
    });
    expect(untruncPrefixDisplay.preview).toBe("Verify dark and light pixel contrast");

    // Two distinct untruncated texts sharing a long opening phrase keep their preview intact.
    const distinctDisplay = resolveLedgerEventDisplay({
      ...thrDetail,
      title: "Sync desktop bundle manifest hash verification before activating updates",
      summary: "Sync desktop bundle manifest hash verification failed on stale signature header.",
    });
    expect(distinctDisplay.preview).toContain("failed on stale signature header");

    // Non-Latin previews are preserved instead of stripped by ASCII-only normalization.
    const nonLatinDisplay = resolveLedgerEventDisplay({
      ...thrDetail,
      title: "Localized release check",
      summary: "日本語の検証が正常に完了しました",
    });
    expect(nonLatinDisplay.preview).toBe("日本語の検証が正常に完了しました");
  });

  it("assigns older-than-yesterday entries to the earlier bucket instead of yesterday", () => {
    const oldThr = makeThread({
      id: "thr_old",
      title: "Old task",
      sealedAt: "2026-12-20T12:00:00.000Z",
      updatedAt: "2026-12-20T12:00:00.000Z",
    });
    const yestThr = makeThread({
      id: "thr_yest",
      title: "Yesterday task",
      sealedAt: "2026-12-29T18:00:00.000Z",
      updatedAt: "2026-12-29T18:00:00.000Z",
    });
    const items = buildMainLedgerTreeBase({ thr_old: oldThr, thr_yest: yestThr }, [], [], [], NOW);
    expect(items.find((i) => i.threadId === "thr_old")?.section).toBe("earlier");
    expect(items.find((i) => i.threadId === "thr_yest")?.section).toBe("yesterday");
  });
});
