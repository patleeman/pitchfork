import { describe, expect, it } from "vitest";
import { buildMainLedgerTreeBase, filterMainLedgerTree } from "../src/components/MainLedgerView";
import { buildMainTimeline } from "../src/lib/timeline";
import type { LedgerEntry, ThreadRecord, Topic } from "../src/lib/types";

const BASE_TIME = Date.parse("2026-12-31T19:00:00.000Z");
const iso = (minsAgo: number) => new Date(BASE_TIME - minsAgo * 60_000).toISOString();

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
    createdAt: iso(20),
    updatedAt: iso(15),
    ...overrides,
  };
}

describe("Monologue visibility in Main Chat vs Ledger", () => {
  const topic: Topic = {
    id: "top_pf",
    title: "Pitchfork",
    status: "active",
    summary: "Main trunk",
    threadIds: ["thr_user"],
    pageIds: [],
    designIds: [],
    ledgerSeq: 1,
    updatedAt: iso(10),
  };

  const threads: Record<string, ThreadRecord> = {
    thr_user: makeThread({ id: "thr_user", title: "Fix mobile paste", origin: "supervisor" }),
    thr_mono_wake: makeThread({
      id: "thr_mono_wake",
      title: "Internal monologue",
      role: "supervisor",
      origin: "monologue",
      status: "landed",
      sealedAt: iso(15),
    }),
    thr_mono_job: makeThread({
      id: "thr_mono_job",
      title: "Morning brief sweep",
      origin: "monologue_job",
      status: "ready_to_land",
    }),
    thr_legacy_mono: makeThread({
      id: "thr_legacy_mono",
      title: "Internal monologue",
      role: "supervisor",
      origin: undefined,
      status: "landed",
      sealedAt: iso(14),
    }),
  };

  const ledger: LedgerEntry[] = [
    {
      seq: 1,
      id: "ent_1",
      actor: "human",
      createdAt: iso(30),
      refs: [],
      kind: "message",
      role: "human",
      text: "Check mobile paste.",
    },
    {
      seq: 2,
      id: "ent_2",
      actor: "assistant",
      createdAt: iso(29),
      refs: [{ target: "ent_1", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      text: "On it.",
    },
    {
      seq: 3,
      id: "ent_3",
      actor: "assistant",
      createdAt: iso(25),
      refs: [],
      kind: "thread_fork",
      origin: "supervisor",
      threadId: "thr_user",
      title: "Fix mobile paste",
      goal: "Single height authority.",
      role: "worker",
      provider: "antigravity",
      host: "local",
    },
    {
      seq: 4,
      id: "ent_4",
      actor: "assistant",
      createdAt: iso(22),
      refs: [],
      kind: "thread_fork",
      origin: "monologue",
      threadId: "thr_mono_wake",
      title: "Internal monologue",
      goal: "Periodic check.",
      role: "supervisor",
      provider: "antigravity",
      host: "local",
    },
    {
      seq: 5,
      id: "ent_5",
      actor: "assistant",
      createdAt: iso(21),
      refs: [],
      kind: "thread_fork",
      origin: "monologue_job",
      threadId: "thr_mono_job",
      title: "Morning brief sweep",
      goal: "Sweep open items.",
      role: "worker",
      provider: "antigravity",
      host: "local",
    },
    {
      seq: 6,
      id: "ent_6",
      actor: "assistant",
      createdAt: iso(20),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_legacy_mono",
      title: "Internal monologue",
      goal: "Legacy wake without origin.",
      role: "supervisor",
      provider: "antigravity",
      host: "local",
    },
    {
      seq: 7,
      id: "ent_7",
      actor: "thr_mono_wake",
      createdAt: iso(19),
      refs: [],
      kind: "wiki_commit",
      gitCommit: "111",
      paths: ["/monologue/notes.md"],
      sourceEntries: ["extension:monologue"],
    },
    {
      seq: 8,
      id: "ent_8",
      actor: "main",
      createdAt: iso(18),
      refs: [],
      kind: "wiki_commit",
      gitCommit: "222",
      paths: ["/projects/pitchfork/desktop.md"],
    },
    {
      seq: 9,
      id: "ent_9",
      actor: "main",
      createdAt: iso(15),
      refs: [],
      kind: "thread_land",
      threadId: "thr_mono_wake",
      summary: "Done.",
      landedBy: "main",
    },
    {
      seq: 10,
      id: "ent_10",
      actor: "monologue",
      createdAt: iso(12),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_pf",
      text: "Pitchfork health check — green.",
    },
    {
      seq: 11,
      id: "ent_11",
      actor: "thr_mono_wake",
      createdAt: iso(10),
      refs: [],
      kind: "approval",
      approvalId: "apr_1",
      threadId: "main",
      source: "ask_human",
      status: "requested",
      summary: "Drop legacy flag?",
    },
  ];

  it("collapses consecutive Monologue wakes, jobs, legacy wakes, and /monologue/* wiki edits into one quiet row in Main Chat while keeping quiet updates and approvals", () => {
    const timeline = buildMainTimeline({
      ledger,
      threads,
      topics: [topic],
      sinceYouLeftSeq: 2,
      now: new Date(BASE_TIME),
    });

    const titles = timeline.map((it) => ("title" in it ? it.title : it.type));
    expect(titles).not.toContain("Internal monologue");
    expect(titles).not.toContain("Morning brief sweep");

    const groups = timeline.filter((it) => it.type === "activity_group");
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    if (group.type === "activity_group") {
      expect(group.hasNonMonologue).toBe(true);
      expect(group.runCount).toBe(2);
      const monoEntry = group.entries.find((e) => e.type === "monologue");
      expect(monoEntry?.type).toBe("monologue");
      if (monoEntry?.type === "monologue") {
        expect(monoEntry.runCount).toBe(2);
        expect(monoEntry.active).toBe(false);
        // 1 wake (thr_mono_wake merged with thread_land) + 1 job + 1 legacy wake + 1 wiki edit = 4 entries
        expect(monoEntry.entries).toHaveLength(4);
      }
      const wikiEntries = group.entries.filter((e) => e.type === "wiki");
      expect(wikiEntries).toHaveLength(1);
      expect(wikiEntries[0]?.type === "wiki" ? wikiEntries[0].paths : []).toEqual([
        "/projects/pitchfork/desktop.md",
      ]);
      expect(
        group.entries.some((it) => it.type === "worker" && it.title === "Fix mobile paste"),
      ).toBe(true);
    }

    expect(timeline.some((it) => it.type === "quiet_update")).toBe(true);
    expect(
      timeline.some((it) => it.type === "approval" && it.summary === "Drop legacy flag?"),
    ).toBe(true);

    const unread = timeline.find((it) => it.type === "unread");
    // Unread count should only reflect visible non-monologue entries after seq 2 (ent_3, ent_8, ent_10, ent_11 = 4)
    expect(unread && "count" in unread ? unread.count : -1).toBe(4);
  });

  it("keeps Monologue items in Ledger with isMonologue flag and splits Monologue vs normal wiki commits", () => {
    const items = buildMainLedgerTreeBase(threads, ledger, [topic], [], BASE_TIME);

    const byTitle = new Map(items.map((it) => [it.title, it]));
    expect(byTitle.get("Internal monologue")?.isMonologue).toBe(true);
    expect(byTitle.get("Morning brief sweep")?.isMonologue).toBe(true);
    expect(byTitle.get("Fix mobile paste")?.isMonologue).toBeFalsy();

    const wikiRows = items.filter((it) => it.kind === "wiki");
    expect(wikiRows).toHaveLength(2);
    expect(
      wikiRows.some(
        (w) => w.isMonologue && w.wikiPages.some((p) => p.path === "/monologue/notes.md"),
      ),
    ).toBe(true);
    expect(
      wikiRows.some(
        (w) =>
          !w.isMonologue && w.wikiPages.some((p) => p.path === "/projects/pitchfork/desktop.md"),
      ),
    ).toBe(true);

    const monoFiltered = filterMainLedgerTree(items, "all", "monologue");
    expect(monoFiltered.every((it) => it.isMonologue)).toBe(true);
    expect(monoFiltered.length).toBeGreaterThanOrEqual(4);
  });

  it("never misclassifies a non-monologue thread titled 'Internal monologue editor' even when thread_fork lacks origin", () => {
    const customThreads: Record<string, ThreadRecord> = {
      thr_editor: makeThread({
        id: "thr_editor",
        title: "Internal monologue editor",
        origin: "supervisor",
        status: "landed",
      }),
      thr_editor_no_origin: makeThread({
        id: "thr_editor_no_origin",
        title: "Internal monologue editor",
        origin: undefined,
        status: "landed",
      }),
    };
    const customLedger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "assistant",
        createdAt: iso(10),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_editor",
        title: "Internal monologue editor",
        goal: "Build editor.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 2,
        id: "e2",
        actor: "assistant",
        createdAt: iso(9),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_editor_no_origin",
        title: "Internal monologue editor",
        goal: "Build editor 2.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "e3",
        actor: "assistant",
        createdAt: iso(8),
        refs: [],
        kind: "thread_fork",
        // Missing origin on fork, but resolved thread has explicit supervisor origin and exact title "Internal monologue".
        threadId: "thr_exact_human",
        title: "Internal monologue",
        goal: "Human-owned doc thread.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
    ];
    customThreads.thr_exact_human = makeThread({
      id: "thr_exact_human",
      title: "Internal monologue",
      origin: "supervisor",
      status: "landed",
    });

    const timeline = buildMainTimeline({
      ledger: customLedger,
      threads: customThreads,
      topics: [],
      now: new Date(BASE_TIME),
    });
    const grp = timeline.find((i) => i.type === "activity_group");
    expect(grp?.type).toBe("activity_group");
    if (grp?.type === "activity_group") {
      expect(grp.entries.filter((i) => i.type === "monologue")).toHaveLength(0);
      expect(grp.entries.filter((i) => i.type === "worker")).toHaveLength(3);
    }

    const ledgerItems = buildMainLedgerTreeBase(customThreads, customLedger, [], [], BASE_TIME);
    expect(ledgerItems.every((i) => !i.isMonologue)).toBe(true);
  });

  it("marks only actively running jobs (never finished jobs or wiki edits) as active on Monologue timeline entries", () => {
    const t: Record<string, ThreadRecord> = {
      thr_w: makeThread({
        id: "thr_w",
        title: "Internal monologue",
        role: "supervisor",
        origin: "monologue",
        status: "active",
      }),
      thr_j_done: makeThread({
        id: "thr_j_done",
        title: "Finished job",
        origin: "monologue_job",
        status: "landed",
        sealedAt: iso(1),
      }),
      thr_j_run: makeThread({
        id: "thr_j_run",
        title: "Live job",
        origin: "monologue_job",
        status: "active",
      }),
    };
    const l: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "assistant",
        createdAt: iso(5),
        refs: [],
        kind: "thread_fork",
        origin: "monologue",
        threadId: "thr_w",
        title: "Internal monologue",
        goal: "g",
        role: "supervisor",
        provider: "a",
        host: "h",
      },
      {
        seq: 2,
        id: "e2",
        actor: "assistant",
        createdAt: iso(4),
        refs: [],
        kind: "thread_fork",
        origin: "monologue_job",
        threadId: "thr_j_done",
        title: "Finished job",
        goal: "g",
        role: "worker",
        provider: "a",
        host: "h",
      },
      {
        seq: 3,
        id: "e3",
        actor: "assistant",
        createdAt: iso(3),
        refs: [],
        kind: "thread_fork",
        origin: "monologue_job",
        threadId: "thr_j_run",
        title: "Live job",
        goal: "g",
        role: "worker",
        provider: "a",
        host: "h",
      },
      {
        seq: 4,
        id: "e4",
        actor: "thr_w",
        createdAt: iso(2),
        refs: [],
        kind: "wiki_commit",
        gitCommit: "abc",
        paths: ["/monologue/notes.md"],
        sourceEntries: ["extension:monologue"],
      },
    ];
    const items = buildMainTimeline({
      ledger: l,
      threads: t,
      topics: [],
      now: new Date(BASE_TIME),
    });
    const grp = items.find((i) => i.type === "activity_group");
    expect(grp?.type).toBe("activity_group");
    if (grp?.type === "activity_group") {
      expect(grp.active).toBe(true);
      const mono = grp.entries.find((e) => e.type === "monologue");
      expect(mono?.type).toBe("monologue");
      if (mono?.type === "monologue") {
        const runningJobs = mono.entries.filter((e) => e.kind === "job" && e.active);
        expect(runningJobs).toHaveLength(1);
        expect(runningJobs[0]?.title).toBe("Live job");
      }
    }
  });

  it("never misclassifies a thread titled 'Internal monologue' when fork entry carries explicit non-monologue origin and thread lacks origin", () => {
    const t: Record<string, ThreadRecord> = {
      thr_sup_rev: {
        id: "thr_sup_rev",
        parentId: "main",
        rootAncestorId: "thr_sup_rev",
        depth: 1,
        forkRef: "f1",
        title: "Internal monologue",
        goal: "Human-requested supervisor thread",
        role: "worker",
        status: "landed",
        interactive: false,
        host: "h",
        wikiCommit: "head",
        wikiPaths: [],
        createdAt: iso(10),
        updatedAt: iso(9),
        sealedAt: iso(9),
      },
    };
    const l: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "assistant",
        createdAt: iso(10),
        refs: [],
        kind: "thread_fork",
        origin: "supervisor",
        threadId: "thr_sup_rev",
        title: "Internal monologue",
        goal: "Human-requested supervisor thread",
        role: "worker",
        provider: "a",
        host: "h",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: iso(9),
        refs: [],
        kind: "thread_land",
        threadId: "thr_sup_rev",
        summary: "Done.",
        landedBy: "main",
      },
    ];
    const items = buildMainTimeline({
      ledger: l,
      threads: t,
      topics: [],
      now: new Date(BASE_TIME),
    });
    expect(items.filter((i) => i.type === "activity_group")).toHaveLength(0);
    expect(items.filter((i) => i.type === "worker")).toHaveLength(1);
    expect(items.find((i) => i.type === "worker")?.title).toBe("Internal monologue");
  });

  it("routes historical monologueNotice entries through attention_anchor, never collapsing into Activity Drawer, and filters strictly by Project", () => {
    const projectA: Topic = {
      id: "top_a",
      title: "Project A",
      status: "active",
      summary: "",
      threadIds: [],
      pageIds: [],
      designIds: [],
      ledgerSeq: 1,
      updatedAt: iso(10),
    };
    const projectB: Topic = {
      id: "top_b",
      title: "Project B",
      status: "active",
      summary: "",
      threadIds: [],
      pageIds: [],
      designIds: [],
      ledgerSeq: 1,
      updatedAt: iso(10),
    };
    const l: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: iso(20),
        refs: [],
        kind: "message",
        role: "human",
        text: "Check status.",
      },
      {
        seq: 2,
        id: "e2",
        actor: "monologue",
        createdAt: iso(18),
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "normal",
        topicId: "top_a",
        text: "**Halted · wiki-to-core**",
        monologueNotice: {
          noticeId: "mnt_a",
          tier: 3,
          kind: "loop_halted",
          severity: "urgent",
          title: "Loop halted: wiki-to-core",
          body: "Failed twice.",
          topicId: "top_a",
          loopKey: "wiki-to-core",
        },
      },
      {
        seq: 3,
        id: "e3",
        actor: "monologue",
        createdAt: iso(15),
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "normal",
        text: "**Warning · Global check**",
        monologueNotice: {
          noticeId: "mnt_global",
          tier: 2,
          kind: "warning",
          severity: "warn",
          title: "Global warning",
          body: "Untagged notice stays out of project filters.",
        },
      },
    ];
    const unfiltered = buildMainTimeline({
      ledger: l,
      threads: {},
      topics: [projectA, projectB],
      now: new Date(BASE_TIME),
    });
    expect(unfiltered.filter((i) => i.type === "attention_anchor")).toHaveLength(2);
    expect(unfiltered.filter((i) => i.type === "activity_group")).toHaveLength(0);

    const filteredA = buildMainTimeline({
      ledger: l,
      threads: {},
      topics: [projectA, projectB],
      topicFilter: "top_a",
      now: new Date(BASE_TIME),
    });
    expect(
      filteredA.filter((i) => i.type === "attention_anchor").map((i) => i.attentionId),
    ).toEqual(["mnt_a"]);

    const filteredB = buildMainTimeline({
      ledger: l,
      threads: {},
      topics: [projectA, projectB],
      topicFilter: "top_b",
      now: new Date(BASE_TIME),
    });
    expect(filteredB.filter((i) => i.type === "attention_anchor")).toHaveLength(0);
  });
});
