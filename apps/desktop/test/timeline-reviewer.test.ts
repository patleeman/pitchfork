import { describe, expect, it } from "vitest";
import { projectRowBlurb } from "../src/components/EaLeftRail";
import { buildMainLedgerTreeBase, filterMainLedgerTree } from "../src/components/MainLedgerView";
import { mergeThreadMeta } from "../src/lib/app/state";
import { countSubWorkers } from "../src/lib/format";
import { buildMainTimeline } from "../src/lib/timeline";
import type { LedgerEntry, ThreadRecord, Topic } from "../src/lib/types";

const BASE_TIME = Date.parse("2026-12-31T21:00:00.000Z");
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
    createdAt: iso(25),
    updatedAt: iso(10),
    ...overrides,
  };
}

describe("Reviewer thread visibility in Main Chat vs Ledger", () => {
  it("excludes reviewer fork/land/discard/running rows from Main Chat whether discovered via threads or thread_fork", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_worker_landed: makeThread({
        id: "thr_worker_landed",
        title: "Fix scroll jump",
        role: "worker",
        status: "landed",
        sealedAt: iso(18),
      }),
      thr_worker_discarded: makeThread({
        id: "thr_worker_discarded",
        title: "Experiment boxed reply",
        role: "worker",
        status: "discarded",
        sealedAt: iso(16),
      }),
      thr_sup_landed: makeThread({
        id: "thr_sup_landed",
        title: "Coordinate mobile layout",
        role: "supervisor",
        status: "landed",
        sealedAt: iso(14),
      }),
      thr_rev_via_thread: makeThread({
        id: "thr_rev_via_thread",
        title: "Audit from thread map",
        role: "reviewer",
        status: "active",
      }),
      thr_rev_running: makeThread({
        id: "thr_rev_running",
        title: "Live review pass",
        role: "reviewer",
        status: "active",
      }),
    };

    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "human",
        createdAt: iso(30),
        refs: [],
        kind: "message",
        role: "human",
        text: "Ship scroll fix.",
      },
      // Discovered ONLY via thread_fork (not in `threads` map)
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: iso(28),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_rev_via_fork_only",
        title: "Review pass 1 (changes requested)",
        goal: "Inspect diff.",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "e3",
        actor: "main",
        createdAt: iso(27),
        refs: [],
        kind: "thread_discard",
        threadId: "thr_rev_via_fork_only",
        reason: "Changes requested on empty day header.",
        discardedBy: "main",
      },
      // Discovered ONLY via live `threads` record (fork predated loaded slice)
      {
        seq: 4,
        id: "e4",
        actor: "main",
        createdAt: iso(26),
        refs: [],
        kind: "thread_land",
        threadId: "thr_rev_via_thread",
        summary: "Passed code review.",
        landedBy: "main",
      },
      // Running reviewer with fork + no land/discard yet
      {
        seq: 5,
        id: "e5",
        actor: "main",
        createdAt: iso(24),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_rev_running",
        title: "Live review pass",
        goal: "Check contrast.",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      // Normal worker (landed)
      {
        seq: 6,
        id: "e6",
        actor: "main",
        createdAt: iso(22),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_worker_landed",
        title: "Fix scroll jump",
        goal: "Clamp offset.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 7,
        id: "e7",
        actor: "main",
        createdAt: iso(18),
        refs: [],
        kind: "thread_land",
        threadId: "thr_worker_landed",
        summary: "Clamped scroll offset.",
        landedBy: "main",
      },
      // Normal worker (discarded)
      {
        seq: 8,
        id: "e8",
        actor: "main",
        createdAt: iso(17),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_worker_discarded",
        title: "Experiment boxed reply",
        goal: "Try box.",
        role: "worker",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 9,
        id: "e9",
        actor: "main",
        createdAt: iso(16),
        refs: [],
        kind: "thread_discard",
        threadId: "thr_worker_discarded",
        reason: "Visual clutter.",
        discardedBy: "main",
      },
      // Normal supervisor (landed)
      {
        seq: 10,
        id: "e10",
        actor: "main",
        createdAt: iso(15),
        refs: [],
        kind: "thread_fork",
        threadId: "thr_sup_landed",
        title: "Coordinate mobile layout",
        goal: "Sync postures.",
        role: "supervisor",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 11,
        id: "e11",
        actor: "main",
        createdAt: iso(14),
        refs: [],
        kind: "thread_land",
        threadId: "thr_sup_landed",
        summary: "Synced postures.",
        landedBy: "main",
      },
    ];

    const timeline = buildMainTimeline({
      ledger,
      threads,
      now: new Date(BASE_TIME),
      lastSeenSeq: 1,
    });

    const collectThreadIds = (items: typeof timeline): string[] => {
      const ids: string[] = [];
      for (const it of items) {
        if ("threadId" in it && typeof it.threadId === "string") ids.push(it.threadId);
        if (it.type === "activity_group") {
          for (const sub of it.entries) {
            if ("threadId" in sub && typeof sub.threadId === "string") ids.push(sub.threadId);
          }
        }
      }
      return ids;
    };

    const allThreadIds = collectThreadIds(timeline);

    expect(allThreadIds).not.toContain("thr_rev_via_fork_only");
    expect(allThreadIds).not.toContain("thr_rev_via_thread");
    expect(allThreadIds).not.toContain("thr_rev_running");

    expect(allThreadIds).toContain("thr_worker_landed");
    expect(allThreadIds).toContain("thr_worker_discarded");
    expect(allThreadIds).toContain("thr_sup_landed");

    // Unread count excludes all reviewer entries (only seq 6..11 visible -> 6 entries).
    const unread = timeline.find((it) => it.type === "unread");
    expect(unread && unread.type === "unread" ? unread.count : -1).toBe(6);

    // Works identically when using mergeThreadMeta output (as Transcript.tsx does).
    const meta = mergeThreadMeta({}, Object.values(threads));
    expect(meta.thr_rev_via_thread?.role).toBe("reviewer");
    const metaTimeline = buildMainTimeline({
      ledger,
      threads: meta,
      now: new Date(BASE_TIME),
    });
    const metaThreadIds = collectThreadIds(metaTimeline);
    expect(metaThreadIds).not.toContain("thr_rev_via_thread");
    expect(metaThreadIds).not.toContain("thr_rev_via_fork_only");
    expect(metaThreadIds).not.toContain("thr_rev_running");
  });

  it("does not split consecutive Monologue entries or create orphan day headers around reviewer runs", () => {
    const day1 = "2026-12-30T12:00:00.000Z";
    const day2Mono1 = "2026-12-31T10:00:00.000Z";
    const day2Rev = "2026-12-31T10:05:00.000Z";
    const day2Mono2 = "2026-12-31T10:10:00.000Z";

    const ledger: LedgerEntry[] = [
      // Day 1 has ONLY a reviewer thread -> must not emit a Day 1 header!
      {
        seq: 1,
        id: "e1",
        actor: "main",
        createdAt: day1,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_rev_day1",
        title: "Old day review",
        goal: "Check diff.",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 2,
        id: "e2",
        actor: "main",
        createdAt: day2Mono1,
        refs: [],
        kind: "thread_fork",
        origin: "monologue",
        threadId: "thr_mono_1",
        title: "Internal monologue",
        goal: "Check.",
        role: "supervisor",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 3,
        id: "e3",
        actor: "main",
        createdAt: day2Rev,
        refs: [],
        kind: "thread_fork",
        threadId: "thr_rev_mid",
        title: "Mid review",
        goal: "Check.",
        role: "reviewer",
        provider: "antigravity",
        host: "local",
      },
      {
        seq: 4,
        id: "e4",
        actor: "main",
        createdAt: day2Mono2,
        refs: [],
        kind: "thread_fork",
        origin: "monologue",
        threadId: "thr_mono_2",
        title: "Internal monologue",
        goal: "Check.",
        role: "supervisor",
        provider: "antigravity",
        host: "local",
      },
    ];

    const timeline = buildMainTimeline({
      ledger,
      threads: {},
      now: new Date("2026-12-31T21:00:00.000Z"),
    });
    const days = timeline.filter((it) => it.type === "day");
    expect(days).toHaveLength(1);
    const monoGroups = timeline.filter((it) => it.type === "activity_group");
    expect(monoGroups).toHaveLength(1);
    expect(monoGroups[0]?.type === "activity_group" ? monoGroups[0].runCount : 0).toBe(2);
  });

  it("keeps reviewer runs inspectable and labeled as Review in Ledger (both standalone and child rounds) and excludes them from left-rail running counts", () => {
    const parent = makeThread({
      id: "thr_parent",
      title: "Typography audit pass",
      role: "supervisor",
      status: "active",
    });
    const revDiscarded = makeThread({
      id: "thr_rev_1",
      parentId: "thr_parent",
      rootAncestorId: "thr_parent",
      depth: 2,
      title: "Code review pass 1",
      role: "reviewer",
      status: "discarded",
      sealedAt: iso(12),
    });
    const revLanded = makeThread({
      id: "thr_rev_2",
      parentId: "thr_parent",
      rootAncestorId: "thr_parent",
      depth: 2,
      title: "Code review pass 2",
      role: "reviewer",
      status: "landed",
      sealedAt: iso(8),
    });
    const standaloneRev = makeThread({
      id: "thr_rev_solo",
      parentId: "main",
      rootAncestorId: "thr_rev_solo",
      depth: 1,
      title: "Standalone security review",
      role: "reviewer",
      status: "active",
    });
    const topic: Topic = {
      id: "top_1",
      title: "Desktop",
      status: "active",
      summary: "UI shell",
      threadIds: [parent.id, revDiscarded.id, revLanded.id, standaloneRev.id],
      pageIds: [],
    };
    const threads = {
      [parent.id]: parent,
      [revDiscarded.id]: revDiscarded,
      [revLanded.id]: revLanded,
      [standaloneRev.id]: standaloneRev,
    };

    // Left rail counts only parent (non-reviewer active thread), not standaloneRev.
    expect(projectRowBlurb(topic, threads).text).toBe("1 worker running");

    const base = buildMainLedgerTreeBase(threads, [], [topic], [], BASE_TIME);
    const parentRow = base.find((i) => i.threadId === parent.id)!;
    // Strict role check on top-level rows: supervisor titled "audit" is NOT badged as Review.
    expect(parentRow.isReview).toBeUndefined();
    expect(parentRow.children.some((c) => c.threadId === revLanded.id && c.isReview)).toBe(true);
    expect(
      parentRow.discardedChildren.some((c) => c.threadId === revDiscarded.id && c.isReview),
    ).toBe(true);

    // Standalone reviewer remains visible at top level with isReview = true.
    const soloRow = base.find((i) => i.threadId === standaloneRev.id)!;
    expect(soloRow.isReview).toBe(true);

    // Searchable via "review".
    const filtered = filterMainLedgerTree(base, "all", "review");
    expect(filtered.some((i) => i.threadId === parent.id)).toBe(true);
    expect(filtered.some((i) => i.threadId === standaloneRev.id)).toBe(true);
  });

  it("excludes reviewers from Main Chat sub-worker counts and uses strict role check on child Review badges", () => {
    const supervisor = makeThread({
      id: "thr_sup_only_rev",
      title: "Ship header polish",
      role: "supervisor",
      status: "active",
    });
    const revChild = makeThread({
      id: "thr_rev_child",
      parentId: supervisor.id,
      rootAncestorId: supervisor.id,
      depth: 2,
      title: "Code review pass",
      role: "reviewer",
      status: "landed",
      sealedAt: iso(5),
    });
    const workerAuditChild = makeThread({
      id: "thr_worker_audit",
      parentId: supervisor.id,
      rootAncestorId: supervisor.id,
      depth: 2,
      title: "Typography audit",
      role: "worker",
      status: "discarded",
      sealedAt: iso(7),
    });

    // Supervisor with ONLY a reviewer child reports 0 sub-workers.
    expect(countSubWorkers([supervisor, revChild], supervisor.id)).toBe(0);
    // Supervisor with 1 reviewer child + 1 ordinary worker reports 1 sub-worker.
    expect(countSubWorkers([supervisor, revChild, workerAuditChild], supervisor.id)).toBe(1);

    // Discarded ordinary worker titled "Typography audit" must NOT be badged Review.
    const base = buildMainLedgerTreeBase(
      {
        [supervisor.id]: supervisor,
        [revChild.id]: revChild,
        [workerAuditChild.id]: workerAuditChild,
      },
      [],
      [],
      [],
      BASE_TIME,
    );
    const supRow = base.find((i) => i.threadId === supervisor.id)!;
    const landedRev = supRow.children.find((c) => c.threadId === revChild.id);
    const discardedWorker = supRow.discardedChildren.find(
      (c) => c.threadId === workerAuditChild.id,
    );
    expect(landedRev?.isReview).toBe(true);
    expect(discardedWorker?.isReview).toBe(false);
  });
});
