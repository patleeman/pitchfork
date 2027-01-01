import {
  buildBulletsFromText,
  coalesceWikiCommits,
  computeLedgerSummaryHash,
  extractReviewedThreadTarget,
  extractSummaryBullets,
  humanWikiLabel,
  LEDGER_BULLET_MAX_CHARS,
  LEDGER_BULLETS_MAX_COUNT,
  LEDGER_HEADLINE_MAX_CHARS,
  LEDGER_RECAP_MAX_CHARS,
  LEDGER_SUMMARY_FORMAT_VERSION,
  LEDGER_SUMMARY_MAX_CHARS,
  resolveReviewerHostThread,
  sanitizeLlmLedgerSummary,
  stripMachineryText,
  summarizeLedgerItemDeterministic,
} from "@pitchfork/core";
import { describe, expect, it } from "vitest";

describe("ledger-summary deterministic sanitization", () => {
  it("strips commit SHAs, internal IDs, file:line traces, API routes, and raw paths while keeping real words", () => {
    const raw =
      "Built on commit 8ee01203 of thr_01TEST0000000000000000000A (cull_01TEST0000000000000000000C), fixed mutations.ts:761 and WikiTab.tsx:317-323 + turns-deltas.ts:417-424, hit /v1/systemone (pid 4821), and shipped /Applications/Pitchfork.app with clean feedback added on the facade.";
    const cleaned = stripMachineryText(raw);

    expect(cleaned).not.toMatch(/8ee01203/);
    expect(cleaned).not.toMatch(/thr_01TEST00/);
    expect(cleaned).not.toMatch(/cull_01TEST00/);
    expect(cleaned).not.toMatch(/mutations\.ts:761/);
    expect(cleaned).not.toMatch(/WikiTab\.tsx:317-323/);
    expect(cleaned).not.toMatch(/turns-deltas\.ts:417-424/);
    expect(cleaned).not.toMatch(/\/v1\/systemone/);
    expect(cleaned).not.toMatch(/pid\s*4821/i);
    expect(cleaned).not.toContain("/Applications/Pitchfork.app");
    expect(cleaned).toContain("Pitchfork.app");
    expect(cleaned).toContain("feedback");
    expect(cleaned).toContain("added");
    expect(cleaned).toContain("facade");
  });

  it("strips arbitrary and quoted Unix paths and generic all-letter hex SHAs while keeping English words and slash pairs", () => {
    const raw =
      "Updated \"/srv/app/config.toml\", '/usr/local/bin/tool', and `/etc/nginx/sites.conf` at abcdefab, cafebabe, deadbeef, and (8d2ab5b) with dark/light Chat/Ledger copy without leaving defaced, acceded, effaced, feedback, facade, or cabbage.";
    const cleaned = stripMachineryText(raw);

    expect(cleaned).not.toContain("/srv/app/config.toml");
    expect(cleaned).not.toContain("config.toml");
    expect(cleaned).not.toContain("/usr/local/bin/tool");
    expect(cleaned).not.toContain("/etc/nginx/sites.conf");
    expect(cleaned).not.toContain('""');
    expect(cleaned).not.toContain("abcdefab");
    expect(cleaned).not.toContain("cafebabe");
    expect(cleaned).not.toContain("deadbeef");
    expect(cleaned).not.toContain("8d2ab5b");
    expect(cleaned).toContain("dark/light");
    expect(cleaned).toContain("Chat/Ledger");
    expect(cleaned).toContain("defaced");
    expect(cleaned).toContain("acceded");
    expect(cleaned).toContain("effaced");
    expect(cleaned).toContain("feedback");
    expect(cleaned).toContain("facade");
    expect(cleaned).toContain("cabbage");
  });

  it("turns verbose wiki cull approval blobs into a crisp headline and one-line summary", () => {
    const result = summarizeLedgerItemDeterministic({
      key: "appr:apr_1",
      kind: "approval",
      title:
        "Wiki cull audit ready for review (cull_01TEST0000000000000000000C): After sampling 12 pages across the tree, most zero-hit nodes are freshly migrated substantive content, not obsolete. Only 4 pages warrant action: 2 native-skill duplicates, 1 explicit placeholder, and 1 overlapping skill page worth trimming. (4 proposal(s)). Review and apply or dismiss before any file is deleted.",
      status: "requested",
    });

    expect(result.headline).toBe("Wiki cull ready for review");
    expect(result.summary.length).toBeLessThanOrEqual(LEDGER_SUMMARY_MAX_CHARS);
    expect(result.summary).toContain("4 proposals");
    expect(result.summary).toContain("12 pages");
    expect(result.bullets).toBeDefined();
    expect(result.bullets!.length).toBeGreaterThanOrEqual(2);
    expect(result.bullets!.join(" ")).toContain("12 pages");
    expect(result.bullets!.join(" ")).toContain("4 proposals");
    expect(result.bullets!.join(" ")).toContain("Nothing is deleted");
    expect(result.headline).not.toContain("cull_");
    expect(result.summary).not.toContain("cull_");
    expect(result.recap).toBeDefined();
    expect(result.recap!.length).toBeLessThanOrEqual(LEDGER_RECAP_MAX_CHARS);
    expect(result.recap).not.toContain("cull_");
    expect(result.recap).not.toContain("proposal(s)");
  });

  it("produces plain-English bullets without repeating the headline or keeping internal shorthand", () => {
    const result = summarizeLedgerItemDeterministic({
      key: "thr:thr_jargon",
      kind: "thread",
      status: "landed",
      title: "Fix triage to exclude quiet updates and undone tags",
      outcome:
        "Quiet automation updates and undone tags are now filtered before they reach the LastProject view or recent triage context. Regression tests cover both cases.",
    });

    expect(result.headline).toContain("reverted tags");
    expect(result.bullets).toBeDefined();
    expect(result.bullets!.length).toBe(2);
    expect(result.bullets![0]).toContain("reverted tags");
    expect(result.bullets![0]).toContain("recent project");
    expect(result.bullets![0]).not.toContain("LastProject");
    expect(result.bullets![1]).toBe("Regression tests cover both cases.");
    for (const b of result.bullets!) {
      expect(b.length).toBeLessThanOrEqual(LEDGER_BULLET_MAX_CHARS);
    }

    const appResult = summarizeLedgerItemDeterministic({
      key: "thr:thr_app",
      kind: "thread",
      status: "landed",
      title: "Pitchfork.app built and staged on laptop for cutover",
      outcome:
        "Compiled the latest main branch on build-host, then strictly ad-hoc signed the bundle on laptop. Staged bundle is ready for an atomic cutover once the service restarts.",
    });
    expect(appResult.headline).toContain("for swap");
    expect(appResult.bullets!.join(" ")).toContain("locally signed");
    expect(appResult.bullets!.join(" ")).toContain("a clean swap");
    expect(appResult.bullets!.join(" ")).not.toMatch(/an clean swap|ad-hoc|atomic cutover/i);
  });

  it("preserves negative numbers and 4-digit years when cleaning bullet prefixes", () => {
    const result = summarizeLedgerItemDeterministic({
      key: "thr:thr_nums",
      kind: "thread",
      status: "landed",
      title: "Updated performance and annual metrics",
      outcome: ["-12% latency change.", "2026. Revenue rose.", "2. Verified charts rendered."].join(
        "\n",
      ),
    });

    expect(result.bullets).toEqual([
      "-12% latency change.",
      "2026. Revenue rose.",
      "Verified charts rendered.",
    ]);
    expect(buildBulletsFromText("2026. Revenue rose.")).toEqual(["2026. Revenue rose."]);
    expect(buildBulletsFromText("Shipped in 2026. Revenue rose.")).toEqual([
      "Shipped in 2026.",
      "Revenue rose.",
    ]);
  });

  it("deduplicates explicit headline echoes and never re-inserts them via legacy fallback", () => {
    expect(
      extractSummaryBullets({
        headline: "Fix triage filtering",
        bullets: ["Fix triage filtering", "Added regression coverage for quiet updates."],
      }),
    ).toEqual(["Added regression coverage for quiet updates."]);

    expect(
      extractSummaryBullets({
        headline: "Fix triage filtering",
        bullets: ["Fix triage filtering"],
        summary: "Fix triage filtering",
        recap: "Fix triage filtering",
      }),
    ).toEqual([]);
  });

  it("splits explicit bullet lists, deduplicates headline echoes, and extracts bullets from legacy recaps", () => {
    const listed = summarizeLedgerItemDeterministic({
      key: "thr:thr_list",
      kind: "thread",
      status: "landed",
      title: "Migrate ledger summaries to bullets",
      outcome: [
        "- Migrate ledger summaries to bullets",
        "- Updated the summary prompt to return action and outcome bullets",
        "- Bumped the cache hash version so old paragraphs regenerate automatically",
        "- Verified dark and light Desktop screenshots",
      ].join("\n"),
    });

    expect(listed.bullets).toHaveLength(3);
    expect(listed.bullets!.some((b) => b === "Migrate ledger summaries to bullets")).toBe(false);
    expect(listed.bullets!.length).toBeLessThanOrEqual(LEDGER_BULLETS_MAX_COUNT);

    // Legacy v1 cached summary with only recap text (no bullets array) still converts cleanly.
    const legacyBullets = extractSummaryBullets({
      headline: "Desktop rebuild",
      summary: "Built shared UI primitives.",
      recap: "Built shared UI primitives. Removed old card styles. Verified dark and light views.",
    });
    expect(legacyBullets).toEqual([
      "Built shared UI primitives.",
      "Removed old card styles.",
      "Verified dark and light views.",
    ]);
    expect(LEDGER_SUMMARY_FORMAT_VERSION).toBeGreaterThanOrEqual(2);
  });

  it("normalizes discarded review outcomes without leaking traces or redundant prefixes", () => {
    const result = summarizeLedgerItemDeterministic({
      key: "thr:thr_rev2",
      kind: "thread",
      role: "reviewer",
      status: "discarded",
      title: "Codex v2 code audit of Wave 2 Desktop UI",
      outcome:
        "Discarded: Codex v2 confirmed all 7 gates and 5/7 prior fixes passed, leaving 2 tiny edge cases (mutations.ts:761 missing-route rollback, WikiTab.tsx:317-323 + turns-deltas.ts:417-424 ready_to_land/interrupted & wiki-cull WS refresh). Holding until Design v2 and Perf v2 finish.",
    });

    expect(result.headline.length).toBeLessThanOrEqual(LEDGER_HEADLINE_MAX_CHARS);
    expect(result.summary.length).toBeLessThanOrEqual(LEDGER_SUMMARY_MAX_CHARS);
    expect(result.summary).not.toMatch(/^Discarded:/i);
    expect(result.summary).not.toContain("mutations.ts:761");
    expect(result.summary).not.toContain("WikiTab.tsx:317-323");
    expect(result.summary).not.toContain("turns-deltas.ts:417-424");
  });

  it("sanitizes LLM summary outputs if the model leaks raw IDs or SHAs", () => {
    const fallback = summarizeLedgerItemDeterministic({
      key: "thr:thr_demo",
      kind: "thread",
      title: "Ship Desktop",
      outcome: "Built packages and shipped Pitchfork.app.",
      status: "landed",
    });
    const sanitized = sanitizeLlmLedgerSummary(
      {
        headline: "Shipped Pitchfork.app (commit 432af2c8)",
        summary: "Updated thr_01TEST0000000000000000000A and fixed server.ts:412 cleanly.",
        bullets: [
          "- Built the app on build-host and strictly ad-hoc signed it",
          "• Shipped Pitchfork.app",
          "Updated thr_01TEST0000000000000000000A and prepared an atomic cutover.",
        ],
        recap: "All checks passed with zero regressions across packages.",
      },
      fallback,
      "decision",
    );

    expect(sanitized.source).toBe("llm");
    expect(sanitized.model).toBe("decision");
    expect(sanitized.headline).not.toContain("432af2c8");
    expect(sanitized.summary).not.toContain("thr_01MB4XA4");
    expect(sanitized.summary).not.toContain("server.ts:412");
    expect(sanitized.bullets).toHaveLength(2);
    expect(sanitized.bullets![0]).toContain("locally signed");
    expect(sanitized.bullets![0]).not.toMatch(/^[-•]/);
    expect(sanitized.bullets![1]).toContain("clean swap");
    expect(sanitized.bullets![1]).not.toContain("thr_01MB4XA4");
    expect(sanitized.sourceHash).toBe(
      computeLedgerSummaryHash({
        key: "thr:thr_demo",
        kind: "thread",
        title: "Ship Desktop",
        outcome: "Built packages and shipped Pitchfork.app.",
        status: "landed",
      }),
    );
  });
});

describe("work-unit grouping and wiki commit coalescing", () => {
  it("resolves reviewer host threads via verification, worktree cwd, text ref, and conservative title match", () => {
    const host = {
      id: "thr_01HOSTWORK00000000000000",
      parentId: "main",
      role: "supervisor",
      title: "Rebuild Pitchfork Desktop five-concept UI & cleanup",
      createdAt: "2026-12-30T10:00:00.000Z",
    };
    const unrelated = {
      id: "thr_01UNRELATED0000000000000",
      parentId: "main",
      role: "worker",
      title: "Build, migrate wiki & ship Pitchfork.app",
      createdAt: "2026-12-30T10:05:00.000Z",
    };
    const known = new Set([host.id, unrelated.id]);
    const top = [host, unrelated];

    expect(
      extractReviewedThreadTarget(
        {
          id: "thr_rev_ver",
          parentId: "main",
          role: "reviewer",
          title: "Code review",
          verification: { reviewedThreadId: host.id },
        },
        known,
      ),
    ).toBe(host.id);

    expect(
      extractReviewedThreadTarget(
        {
          id: "thr_rev_cwd",
          parentId: "main",
          role: "reviewer",
          title: "Perf audit",
          cwd: `/tmp/worktrees/${host.id}`,
        },
        known,
      ),
    ).toBe(host.id);

    expect(
      extractReviewedThreadTarget(
        {
          id: "thr_rev_sum",
          parentId: "main",
          role: "reviewer",
          title: "Codex v3 PASS check of Wave 2 Desktop UI",
          landSummary: `PASS on commit 8ee01203 of ${host.id}`,
        },
        known,
      ),
    ).toBe(host.id);

    expect(
      resolveReviewerHostThread(
        {
          id: "thr_rev_title",
          parentId: "main",
          role: "reviewer",
          title: "Adversarial design audit of Wave 2 Desktop UI",
          createdAt: "2026-12-30T10:15:00.000Z",
        },
        top,
        known,
      ),
    ).toBe(host.id);

    // Non-reviewer work items must not be falsely folded into another thread even if sharing a worktree or ref.
    expect(
      extractReviewedThreadTarget(
        {
          id: "thr_other_worker",
          parentId: "main",
          role: "worker",
          title: "Follow-up implementation",
          cwd: `/tmp/worktrees/${host.id}`,
          verification: { reviewedThreadId: host.id },
        },
        known,
      ),
    ).toBeUndefined();

    expect(
      resolveReviewerHostThread(
        {
          id: "thr_other_worker",
          parentId: "main",
          role: "worker",
          title: "Migrate Pitchfork Desktop fonts",
          cwd: `/tmp/worktrees/${host.id}`,
          createdAt: "2026-12-30T10:15:00.000Z",
        },
        top,
        known,
      ),
    ).toBeUndefined();

    // Mutual reviewer-to-reviewer references must never attach or form cycles.
    const revA = {
      id: "thr_01REVA0000000000000000000",
      parentId: "main",
      role: "reviewer",
      title: "Review A",
      verification: { reviewedThreadId: "thr_01REVB0000000000000000000" },
    };
    const revB = {
      id: "thr_01REVB0000000000000000000",
      parentId: "main",
      role: "reviewer",
      title: "Review B",
      verification: { reviewedThreadId: "thr_01REVA0000000000000000000" },
    };
    const revKnown = new Set([revA.id, revB.id]);
    expect(
      resolveReviewerHostThread(revA, [revA, revB], revKnown, undefined, new Map()),
    ).toBeUndefined();
    expect(
      resolveReviewerHostThread(revB, [revA, revB], revKnown, undefined, new Map()),
    ).toBeUndefined();

    // A nested reviewer (parentId !== "main") must also never become another reviewer's host.
    const nestedRev = {
      id: "thr_01NESTEDREV0000000000000",
      parentId: host.id,
      role: "reviewer",
      title: "Nested code reviewer",
    };
    const siblingRev = {
      id: "thr_01SIBLINGREV000000000000",
      parentId: "main",
      role: "reviewer",
      title: "Sibling reviewer pointing at nested reviewer",
      verification: { reviewedThreadId: nestedRev.id },
    };
    const allKnown = new Set([host.id, nestedRev.id, siblingRev.id]);
    const allMap = new Map([
      [host.id, host],
      [nestedRev.id, nestedRev],
      [siblingRev.id, siblingRev],
    ]);
    expect(
      resolveReviewerHostThread(
        siblingRev,
        [host, siblingRev],
        allKnown,
        undefined,
        new Map([[nestedRev.id, host.id]]),
        allMap,
      ),
    ).toBeUndefined();
  });

  it("coalesces bursts of wiki_commit entries within the time window and splits distant days", () => {
    const groups = coalesceWikiCommits([
      {
        id: "ent_1",
        seq: 10,
        createdAt: "2026-12-30T12:00:00.000Z",
        paths: ["/projects/pitchfork/index.md"],
      },
      {
        id: "ent_2",
        seq: 11,
        createdAt: "2026-12-30T12:00:20.000Z",
        paths: ["/projects/pitchfork/desktop.md"],
      },
      {
        id: "ent_3",
        seq: 12,
        createdAt: "2026-12-30T12:01:00.000Z",
        paths: ["/skills/wiki-maintenance.md"],
      },
      { id: "ent_4", seq: 13, createdAt: "2026-12-30T12:01:15.000Z", paths: ["/skills/swarm.md"] },
      { id: "ent_5", seq: 4, createdAt: "2026-12-29T09:00:00.000Z", paths: ["/root.md"] },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]?.headline).toBe("Updated 4 wiki pages");
    expect(groups[0]?.summary).toBe("Swarm, Wiki Maintenance, Desktop, Pitchfork");
    expect(groups[0]?.paths).toHaveLength(4);
    expect(groups[1]?.headline).toBe("Updated wiki page");
    expect(groups[1]?.summary).toBe("Operating Root");
    expect(humanWikiLabel("/projects/pitchfork/index.md")).toBe("Pitchfork");
  });
});
