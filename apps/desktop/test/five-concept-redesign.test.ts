import { describe, expect, it } from "vitest";
import appSource from "../src/App.tsx?raw";
import { buildSlashAutocompleteItems } from "../src/components/Composer";
import {
  isDelegatedProject,
  latestProjectActivityIso,
  partitionAndSortProjects,
  projectRowBlurb,
} from "../src/components/EaLeftRail";
import { buildMainLedgerTree } from "../src/components/MainLedgerView";
import {
  collapseModelEffortVariants,
  parseBakedEffortVariant,
} from "../src/components/ModelReasoningPicker";
import { FkdClient } from "../src/lib/api";
import { data, markProjectQuietRead, setClient } from "../src/lib/app";
import { handleEvent } from "../src/lib/app/turns-deltas";
import { buildMainTimeline } from "../src/lib/timeline";
import {
  buildTopicByDesignId,
  buildTopicByPageId,
  filterDesignsByTopicScope,
  filterPagesByTopicScope,
} from "../src/lib/topics";
import type { RawRequest, RawResponse, Transport } from "../src/lib/transport";
import type { LedgerEntry, ModelInfo, ThreadRecord, Topic } from "../src/lib/types";
import { mergeLibraryItems, stripMarkdownExcerpt } from "../src/tabs/LibraryTab";
import {
  extractWikiMetadata,
  formatWikiBreadcrumb,
  formatWikiDisplayName,
  formatWikiUsageSummary,
  shouldRefreshWikiCullForStatus,
  stripDuplicateLeadingH1,
  stripWikiFrontmatter,
} from "../src/tabs/WikiTab";

describe("collapsed model/reasoning picker", () => {
  const models: ModelInfo[] = [
    { id: "gemini-neon-low", label: "Gemini Neon (Low)", contextWindow: 1_000_000 },
    { id: "gemini-neon-medium", label: "Gemini Neon (Medium)", contextWindow: 1_000_000 },
    {
      id: "gemini-neon-high",
      label: "Gemini Neon (High)",
      contextWindow: 1_000_000,
      isDefault: true,
    },
    { id: "gemini-neon-xhigh", label: "Gemini Neon (XHigh)", contextWindow: 1_000_000 },
    { id: "gemini-helium-low", label: "Gemini Helium (Low)", contextWindow: 500_000 },
    { id: "gemini-helium-high", label: "Gemini Helium (High)", contextWindow: 500_000 },
  ];

  it("parses parenthetical baked effort suffixes cleanly", () => {
    expect(
      parseBakedEffortVariant(
        { id: "gemini-neon-high", label: "Gemini Neon (High)" },
        "antigravity",
      ),
    ).toEqual({
      baseLabel: "Gemini Neon",
      effort: "high",
    });
    expect(
      parseBakedEffortVariant(
        { id: "gemini-neon-xhigh", label: "Gemini Neon (XHigh)" },
        "antigravity",
      ),
    ).toEqual({
      baseLabel: "Gemini Neon",
      effort: "xhigh",
    });
    expect(
      parseBakedEffortVariant({ id: "claude-sonnet-4", label: "Claude Sonnet 4" }, "claude"),
    ).toEqual({
      baseLabel: "Sonnet 4",
      effort: null,
    });
  });

  it("collapses baked effort variants into one row per model family ordered by effort", () => {
    const groups = collapseModelEffortVariants(models, "antigravity");
    expect(groups).toHaveLength(2);
    expect(groups[0]?.baseLabel).toBe("Gemini Neon");
    expect(groups[0]?.reasoningLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(groups[0]?.variantsByLevel["xhigh"]?.id).toBe("gemini-neon-xhigh");
    expect(groups[0]?.defaultModel.id).toBe("gemini-neon-high");
    expect(groups[1]?.baseLabel).toBe("Gemini Helium");
    expect(groups[1]?.reasoningLevels).toEqual(["low", "high"]);
  });
});

describe("dynamic /<skill> composer autocomplete", () => {
  const skills = [
    {
      slug: "swarm",
      title: "Swarm",
      summary: "Run parallel workers on a shared board",
      source: "global",
    },
    {
      slug: "design",
      title: "Design",
      summary: "Visual critique and anti-slop checks",
      source: "global",
    },
  ];

  it("includes installed skills like /swarm and omits deleted Phase 4 commands", () => {
    const all = buildSlashAutocompleteItems(skills, "/");
    expect(all.some((i) => i.cmd === "/swarm" && i.isSkill)).toBe(true);
    expect(all.some((i) => i.cmd === "/design" && i.isSkill)).toBe(true);
    expect(all.some((i) => i.cmd === "/library")).toBe(true);
    expect(all.some((i) => i.cmd === "/wiki")).toBe(true);
    expect(all.some((i) => i.cmd === "/ledger")).toBe(true);

    // Deleted commands must not exist.
    expect(all.some((i) => i.cmd === "/status")).toBe(false);
    expect(all.some((i) => i.cmd === "/inbox")).toBe(false);
    expect(all.some((i) => i.cmd === "/tasks")).toBe(false);
    expect(all.some((i) => i.cmd === "/topics")).toBe(false);
    expect(all.some((i) => i.cmd === "/pages")).toBe(false);

    // Prefix filter narrows cleanly.
    const sw = buildSlashAutocompleteItems(skills, "/sw");
    expect(sw).toHaveLength(1);
    expect(sw[0]?.cmd).toBe("/swarm");

    // Once user starts typing arguments after space, autocomplete closes.
    expect(buildSlashAutocompleteItems(skills, "/swarm build dashboard")).toEqual([]);
  });
});

describe("async review submission", () => {
  it("passes async: true on POST /api/v1/reviews/send to prevent 20s timeout", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const transport: Transport = {
      async request(req: RawRequest): Promise<RawResponse> {
        if (req.url.endsWith("/api/v1/reviews/send")) {
          capturedBody = JSON.parse(typeof req.body === "string" ? req.body : "{}") as Record<
            string,
            unknown
          >;
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              reviewBatchId: "rev_test_1",
              targetThreadId: "main",
              sentCount: 1,
              sentCommentIds: ["pc_1"],
            }),
          };
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      },
    };
    const client = new FkdClient({ baseUrl: "http://example.test", transport });
    const res = await client.sendReview([
      {
        id: "draft_1",
        artifactKind: "page",
        artifactId: "pg_1",
        artifactTitle: "Spec",
        body: "Clarify scope",
        commentId: "pc_1",
      },
    ]);
    expect(capturedBody?.["async"]).toBe(true);
    expect(res.sentDraftIds).toEqual(["draft_1"]);
  });
});

describe("binary delegated Projects rail & sorting", () => {
  const threads: Record<string, ThreadRecord> = {
    thr_1: {
      id: "thr_1",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:1",
      title: "Card sync",
      goal: "Sync cards",
      role: "worker",
      status: "active",
      host: "worker-1",
      wikiCommit: "abc",
      wikiPaths: [],
      createdAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T12:00:00.000Z",
    },
  };
  const projects: Topic[] = [
    {
      id: "p_active_hi",
      title: "Pitchfork",
      status: "active",
      priority: 3,
      ownershipMode: "pairing",
      summary: "Redesign",
      threadIds: [],
      pageIds: [],
      updatedAt: "2026-12-30T11:00:00.000Z",
    },
    {
      id: "p_del",
      title: "Docs.site",
      status: "active",
      priority: 1,
      ownershipMode: "delegated",
      checkIntervalMinutes: 720,
      unreadQuietCount: 2,
      summary: "Daily check",
      threadIds: ["thr_1"],
      pageIds: [],
      updatedAt: "2026-12-30T11:30:00.000Z",
    },
    {
      id: "p_parked",
      title: "Pact",
      status: "parked",
      ownershipMode: "delegated",
      summary: "Put aside",
      threadIds: [],
      pageIds: [],
      updatedAt: "2026-12-29T10:00:00.000Z",
    },
    {
      id: "p_done",
      title: "Old Sprint",
      status: "done",
      ownershipMode: "pairing",
      summary: "Completed",
      threadIds: [],
      pageIds: [],
      updatedAt: "2026-12-20T10:00:00.000Z",
    },
  ];

  it("identifies delegated active projects only and partitions active / parked / older", () => {
    expect(isDelegatedProject(projects[0]!)).toBe(false);
    expect(isDelegatedProject(projects[1]!)).toBe(true);
    expect(isDelegatedProject(projects[2]!)).toBe(false); // parked stops delegation icon
    expect(isDelegatedProject(projects[3]!)).toBe(false);

    const byPriority = partitionAndSortProjects(projects, threads, "priority");
    expect(byPriority.active.map((p) => p.id)).toEqual(["p_active_hi", "p_del"]);
    expect(byPriority.parked.map((p) => p.id)).toEqual(["p_parked"]);
    expect(byPriority.older.map((p) => p.id)).toEqual(["p_done"]);

    const byRecent = partitionAndSortProjects(projects, threads, "recent");
    expect(byRecent.active.map((p) => p.id)).toEqual(["p_del", "p_active_hi"]);
    expect(latestProjectActivityIso(projects[1]!, threads)).toBe("2026-12-30T12:00:00.000Z");

    expect(projectRowBlurb(projects[1]!, threads)).toEqual({
      text: "Running, next update in 12h",
      tone: "default",
    });
    expect(projectRowBlurb(projects[2]!, threads)).toEqual({
      text: "Put aside",
      tone: "muted",
    });
  });
});

describe("quiet updates in Main timeline", () => {
  it("transforms quiet ledger entries into quiet_update items", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 10,
        id: "ent_10",
        actor: "system",
        createdAt: "2026-12-30T12:00:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        quiet: true,
        topicId: "top_docs",
        text: "Daily check — Build passed",
      },
    ];
    const items = buildMainTimeline({
      ledger,
      threads: {},
      topics: [
        {
          id: "top_docs",
          title: "Docs.site",
          status: "active",
          summary: "",
          threadIds: [],
          pageIds: [],
        },
      ],
      now: new Date("2026-12-30T13:00:00.000Z"),
    });
    expect(items.some((i) => i.type === "quiet_update" && i.topicTitle === "Docs.site")).toBe(true);
  });
});

describe("Main Ledger work tree", () => {
  it("groups active threads and child workers, filters decisions and search", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_root: {
        id: "thr_root",
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "seq:1",
        title: "Five-concept redesign",
        goal: "Rebuild Desktop UI",
        role: "supervisor",
        status: "active",
        host: "worker-1",
        wikiCommit: "abc",
        wikiPaths: [],
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T12:00:00.000Z",
      },
      thr_child: {
        id: "thr_child",
        parentId: "thr_root",
        rootAncestorId: "main",
        depth: 2,
        forkRef: "seq:2",
        title: "Build Wiki view",
        goal: "Telemetry and cull banner",
        role: "worker",
        status: "landed",
        host: "worker-1",
        wikiCommit: "abc",
        wikiPaths: [],
        createdAt: "2026-12-30T10:10:00.000Z",
        updatedAt: "2026-12-30T11:50:00.000Z",
      },
    };
    const ledger: LedgerEntry[] = [
      {
        seq: 5,
        id: "ent_appr",
        actor: "main",
        createdAt: "2026-12-30T11:00:00.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_1",
        threadId: "main",
        source: "ask_human",
        status: "requested",
        summary: "Drain GPUs for eval?",
      },
    ];
    const all = buildMainLedgerTree(threads, ledger, [], [], "all", "");
    expect(all).toHaveLength(2);
    const rootItem = all.find((i) => i.threadId === "thr_root");
    expect(rootItem?.children).toHaveLength(1);
    expect(rootItem?.children[0]?.title).toBe("Build Wiki view");

    const decisions = buildMainLedgerTree(threads, ledger, [], [], "decisions", "");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.kind).toBe("approval");

    const searched = buildMainLedgerTree(threads, ledger, [], [], "all", "wiki view");
    expect(searched).toHaveLength(1);
    expect(searched[0]?.threadId).toBe("thr_root");
  });
});

describe("unified Library and Wiki helpers", () => {
  it("strips Markdown syntax cleanly for Library excerpts and merges Pages + Designs", () => {
    expect(
      stripMarkdownExcerpt(
        "---\ntitle: Foo\n---\n## Heading\nHello **world** with `code` and [link](https://x.com)",
      ),
    ).toBe("Heading Hello world with code and link");
    const merged = mergeLibraryItems(
      [
        {
          id: "pg_1",
          relPath: "plan.md",
          title: "Plan",
          kind: "plan",
          status: "active",
          pinned: false,
          rev: "r1",
          createdAt: "2026-12-30T10:00:00.000Z",
          updatedAt: "2026-12-30T11:00:00.000Z",
          bodyPreview: "# Plan\nDetails here",
          openCommentCount: 0,
        },
      ],
      [
        {
          id: "dsn_1",
          title: "Mock",
          status: "active",
          rev: "r1",
          updatedAt: "2026-12-30T12:00:00.000Z",
          rounds: [],
          screens: [],
          openCommentCount: 0,
          draftCommentCount: 0,
        },
      ],
      [
        {
          id: "top_1",
          title: "Pitchfork",
          pageIds: ["pg_1"],
          designIds: ["dsn_1"],
        },
      ],
    );
    expect(merged[0]?.artifactKind).toBe("design");
    expect(merged[1]?.excerpt).toBe("Details here");
    expect(merged[1]?.projectLabel).toBe("Pitchfork");
  });

  it("never collapses unrelated model IDs that merely share a display label", () => {
    const distinct: ModelInfo[] = [
      { id: "vendor-a/custom-model", label: "Custom Model", contextWindow: 128_000 },
      { id: "vendor-b/custom-model", label: "Custom Model", contextWindow: 256_000 },
    ];
    const groups = collapseModelEffortVariants(distinct, "opencode");
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.defaultModel.id)).toEqual([
      "vendor-a/custom-model",
      "vendor-b/custom-model",
    ]);
  });

  it("keeps Project-filtered quiet updates strictly scoped and never leaks approvals or wiki commits", () => {
    const topics: Topic[] = [
      {
        id: "top_a",
        title: "Alpha",
        status: "active",
        summary: "",
        ledgerSeq: 1,
        threadIds: [],
        pageIds: [],
      },
      {
        id: "top_b",
        title: "Beta",
        status: "active",
        summary: "",
        ledgerSeq: 2,
        threadIds: [],
        pageIds: [],
      },
    ];
    const ledger: LedgerEntry[] = [
      {
        seq: 10,
        id: "q_alpha",
        actor: "system",
        createdAt: "2026-12-30T12:00:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        quiet: true,
        topicId: "top_a",
        text: "Alpha quiet update",
      },
      {
        seq: 11,
        id: "q_beta",
        actor: "system",
        createdAt: "2026-12-30T12:01:00.000Z",
        refs: [],
        kind: "message",
        role: "assistant",
        visibility: "quiet",
        quiet: true,
        topicId: "top_b",
        text: "Beta quiet update",
      },
      {
        seq: 12,
        id: "appr_untagged",
        actor: "main",
        createdAt: "2026-12-30T12:02:00.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_x",
        threadId: "main",
        source: "ask_human",
        status: "requested",
        summary: "Unrelated approval",
      },
      {
        seq: 13,
        id: "wiki_untagged",
        actor: "system",
        createdAt: "2026-12-30T12:03:00.000Z",
        refs: [],
        kind: "wiki_commit",
        gitCommit: "abc123",
        paths: ["/projects/other/index.md"],
      },
    ];
    const out = buildMainTimeline({
      ledger,
      threads: {},
      topics,
      topicFilter: "top_a",
      now: new Date("2026-12-30T13:00:00.000Z"),
    });
    expect(out.some((i) => i.type === "quiet_update" && i.text === "Alpha quiet update")).toBe(
      true,
    );
    expect(out.some((i) => i.type === "quiet_update" && i.text === "Beta quiet update")).toBe(
      false,
    );
    expect(out.some((i) => i.type === "approval")).toBe(false);
    expect(out.some((i) => i.type === "wiki")).toBe(false);
  });

  it("collapses resolved approval pairs out of Active Now in Main Ledger", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "main",
        createdAt: "2026-12-30T11:00:00.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_done",
        threadId: "main",
        source: "ask_human",
        status: "requested",
        summary: "Already resolved",
      },
      {
        seq: 2,
        id: "e2",
        actor: "human",
        createdAt: "2026-12-30T11:05:00.000Z",
        refs: [],
        kind: "approval",
        approvalId: "apr_done",
        threadId: "main",
        source: "ask_human",
        status: "resolved",
        decision: "allow",
        summary: "Already resolved",
      },
    ];
    const out = buildMainLedgerTree({}, ledger, [], [], "all", "");
    expect(out.some((i) => i.kind === "approval")).toBe(false);
  });

  it("rolls back optimistic unreadQuietCount when mark-read request fails", async () => {
    data.set({
      topics: [
        {
          id: "top_rollback",
          title: "Rollback Project",
          status: "active",
          summary: "",
          unreadQuietCount: 3,
          threadIds: [],
          pageIds: [],
        },
      ],
    });
    const transport: Transport = {
      async request(): Promise<RawResponse> {
        return {
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "boom" }),
        };
      },
    };
    data.set({ notice: null });
    setClient(new FkdClient({ baseUrl: "http://example.test", transport }));
    await markProjectQuietRead("top_rollback");
    expect(data.get().topics.find((t) => t.id === "top_rollback")?.unreadQuietCount).toBe(3);
    expect(data.get().notice?.tone).toBe("error");
    expect(data.get().notice?.text).toContain("Could not mark quiet updates read");
  });

  it("rolls back unreadQuietCount and notifies on 404 missing-route and network errors", async () => {
    const scenarios: Array<{ label: string; transport: Transport }> = [
      {
        label: "404 missing route",
        transport: {
          async request(): Promise<RawResponse> {
            return {
              status: 404,
              contentType: "application/json",
              body: JSON.stringify({ error: "Not found" }),
            };
          },
        },
      },
      {
        label: "network error",
        transport: {
          async request(): Promise<RawResponse> {
            throw new Error("network down");
          },
        },
      },
    ];

    for (const scenario of scenarios) {
      data.set({
        notice: null,
        topics: [
          {
            id: "top_rollback_err",
            title: "Rollback Project",
            status: "active",
            summary: "",
            unreadQuietCount: 4,
            threadIds: [],
            pageIds: [],
          },
        ],
      });
      setClient(new FkdClient({ baseUrl: "http://example.test", transport: scenario.transport }));
      await markProjectQuietRead("top_rollback_err");
      expect(
        data.get().topics.find((t) => t.id === "top_rollback_err")?.unreadQuietCount,
        scenario.label,
      ).toBe(4);
      expect(data.get().notice?.tone, scenario.label).toBe("error");
      expect(data.get().notice?.text, scenario.label).toContain(
        "Could not mark quiet updates read",
      );
    }
  });

  it("builds 5,000-entry / 200-project timeline under 16ms", () => {
    const topics: Topic[] = Array.from({ length: 200 }, (_, i) => ({
      id: `top_${i}`,
      title: `Project ${i}`,
      status: "active",
      summary: "",
      ledgerSeq: i * 25 + 1,
      threadIds: [],
      pageIds: [],
    }));
    const ledger: LedgerEntry[] = Array.from({ length: 5000 }, (_, i) => ({
      seq: i + 1,
      id: `ent_${i + 1}`,
      actor: i % 2 === 0 ? "human" : "assistant",
      createdAt: new Date(Date.parse("2026-12-30T00:00:00.000Z") + i * 10_000).toISOString(),
      refs: [],
      kind: "message",
      role: i % 2 === 0 ? "human" : "assistant",
      text: `Message ${i + 1}`,
    }));
    const now = new Date("2026-12-31T00:00:00.000Z");
    // Warm up caches with untimed runs, then take the best of 3 runs to avoid parallel-worker jitter.
    for (let warmup = 0; warmup < 3; warmup++) {
      buildMainTimeline({ ledger, threads: {}, topics, now });
    }
    let out = buildMainTimeline({ ledger, threads: {}, topics, now });
    let bestMs = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      out = buildMainTimeline({ ledger, threads: {}, topics, now });
      bestMs = Math.min(bestMs, performance.now() - start);
    }
    expect(out.length).toBeGreaterThan(5000);
    expect(bestMs).toBeLessThan(16);
  });

  it("restores reverse topic lookup and collection scope filtering helpers", () => {
    const topics: Topic[] = [
      {
        id: "top_pf",
        title: "Pitchfork",
        status: "active",
        summary: "",
        threadIds: ["thr_pf"],
        pageIds: ["pg_direct"],
        designIds: ["dsn_direct"],
      },
    ];
    const pages = [
      {
        id: "pg_direct",
        relPath: "direct.md",
        title: "Direct",
        kind: "note",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "",
        updatedAt: "",
        bodyPreview: "",
        openCommentCount: 0,
      },
      {
        id: "pg_thread",
        relPath: "thread.md",
        title: "Via Thread",
        kind: "note",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "",
        updatedAt: "",
        bodyPreview: "",
        openCommentCount: 0,
        threadId: "thr_pf",
      },
      {
        id: "pg_other",
        relPath: "other.md",
        title: "Other",
        kind: "note",
        status: "active",
        pinned: false,
        rev: "1",
        createdAt: "",
        updatedAt: "",
        bodyPreview: "",
        openCommentCount: 0,
      },
    ];
    const designs = [
      {
        id: "dsn_direct",
        title: "Direct Design",
        status: "active",
        rev: "1",
        updatedAt: "",
        rounds: [],
        screens: [],
        openCommentCount: 0,
        draftCommentCount: 0,
      },
      {
        id: "dsn_other",
        title: "Other Design",
        status: "active",
        rev: "1",
        updatedAt: "",
        rounds: [],
        screens: [],
        openCommentCount: 0,
        draftCommentCount: 0,
      },
    ];
    const pageMap = buildTopicByPageId(topics, pages);
    expect(pageMap.get("pg_direct")?.id).toBe("top_pf");
    expect(pageMap.get("pg_thread")?.id).toBe("top_pf");
    expect(pageMap.get("pg_other")).toBeUndefined();

    const designMap = buildTopicByDesignId(topics, designs);
    expect(designMap.get("dsn_direct")?.id).toBe("top_pf");
    expect(designMap.get("dsn_other")).toBeUndefined();

    expect(filterPagesByTopicScope(pages, ["top_pf"], topics).map((p) => p.id)).toEqual([
      "pg_direct",
      "pg_thread",
    ]);
    expect(filterDesignsByTopicScope(designs, ["top_pf"], topics).map((d) => d.id)).toEqual([
      "dsn_direct",
    ]);
  });

  it("formats readable Wiki labels/breadcrumbs without .md and strips duplicate leading H1", () => {
    expect(formatWikiDisplayName("/projects/pitchfork/index.md")).toBe("Pitchfork");
    expect(formatWikiBreadcrumb("/projects/pitchfork/desktop.md")).toBe(
      "Projects / Pitchfork / Desktop",
    );
    expect(stripDuplicateLeadingH1("# Operating Root\n\nRules here.", "Operating Root")).toBe(
      "Rules here.",
    );
    expect(
      stripDuplicateLeadingH1("# Pitchfork Operating Root\n\nRules here.", "Operating Root"),
    ).toBe("Rules here.");
    expect(stripDuplicateLeadingH1("# Different Heading\n\nRules here.", "Operating Root")).toBe(
      "# Different Heading\n\nRules here.",
    );
  });

  it("strips raw YAML sources frontmatter and formats live Wiki usage telemetry", () => {
    const raw =
      "---\ntitle: Pitchfork\nsummary: Rules\nsources:\n  - ledger:ent_123\n---\n# Body\nKeep clean.";
    expect(stripWikiFrontmatter(raw)).not.toContain("ledger:ent_123");
    expect(stripWikiFrontmatter(raw)).toContain("Keep clean.");

    const meta = extractWikiMetadata(
      {
        path: "/projects/pitchfork/index.md",
        raw,
        frontmatter: { title: "Pitchfork", summary: "Rules", involvement: "check-in" },
      },
      undefined,
    );
    expect(meta).toEqual({ title: "Pitchfork", summary: "Rules", involvement: "check-in" });

    expect(
      formatWikiUsageSummary({
        path: "/root.md",
        reads: 42,
        mounts: 18,
        hints: 7,
        totalHits: 67,
        lastUsedAt: null,
        lastKind: "read",
      }),
    ).toBe("42 reads · 18 mounts · 7 hints");
  });

  it("detects terminal/reviewable wiki-cull worker states including ready_to_land and interrupted", () => {
    for (const status of [
      "ready_to_land",
      "landed",
      "completed",
      "failed",
      "interrupted",
      "discarded",
    ]) {
      expect(shouldRefreshWikiCullForStatus(status), status).toBe(true);
    }
    for (const status of [
      "active",
      "waiting_approval",
      "waiting_human",
      "waiting_children",
      "suspended",
      null,
      undefined,
    ]) {
      expect(shouldRefreshWikiCullForStatus(status), String(status)).toBe(false);
    }
  });

  it("refreshes wikiCullBatches when wiki-cull extension_updated arrives over WebSocket", async () => {
    const requestedPaths: string[] = [];
    const expectedBatch = {
      id: "cull_live_1",
      threadId: "thr_cull_1",
      status: "pending_review" as const,
      summary: "2 stale notes found",
      proposals: [],
      createdAt: "2026-12-30T21:00:00.000Z",
    };
    const transport: Transport = {
      async request(req: RawRequest): Promise<RawResponse> {
        requestedPaths.push(new URL(req.url).pathname);
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ batches: [expectedBatch] }),
        };
      },
    };
    data.set({ wikiCullBatches: [] });
    setClient(new FkdClient({ baseUrl: "http://example.test", transport }));

    handleEvent({ type: "extension_updated", extensionId: "wiki-cull", viewId: "cull" });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(requestedPaths).toContain("/api/v1/wiki/cull");
    expect(data.get().wikiCullBatches).toEqual([expectedBatch]);
  });

  it("removes Phase 4 surfaces from App.tsx", () => {
    expect(appSource).not.toContain("StatusTab");
    expect(appSource).not.toContain("TopicsTab");
    expect(appSource).not.toContain("InboxSurface");
    expect(appSource).not.toContain("DelegatedPlateSurface");
    expect(appSource).toContain("LibraryView");
    expect(appSource).toContain("WikiView");
    expect(appSource).toContain("MainLedgerView");
    expect(appSource).toContain("ProjectHeaderStrip");
  });
});
