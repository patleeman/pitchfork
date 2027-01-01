import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ApprovalCard } from "../src/components/Transcript";
import { data } from "../src/lib/app";
import type { ApprovalRecord, WikiCullBatch } from "../src/lib/types";
import { normalizeRequest } from "../src/lib/types";
import {
  describeWikiCullActions,
  formatShortWikiName,
  resolveWikiCullApproval,
  stripCullBatchIds,
} from "../src/lib/wiki-cull";

beforeEach(() => {
  data.set({
    approvals: [],
    optimisticApprovals: {},
    wikiCullBatches: [],
    pendingWikiCullBatchId: null,
  });
});

describe("wiki-cull approval helpers", () => {
  it("strips legacy cull IDs and distinguishes delete vs trim/merge actions accurately", () => {
    expect(
      stripCullBatchIds("Wiki cull audit ready for review (cull_01MB4ZZRFDGXJY5W5G6FTK94H8): ok."),
    ).toBe("Wiki cull audit ready for review: ok.");

    const mixed = describeWikiCullActions([
      { action: "delete" },
      { action: "trim" },
      { action: "merge" },
    ]);
    expect(mixed.isDestructive).toBe(true);
    expect(mixed.primaryLabel).toBe("Apply deletions (1)");
    expect(mixed.confirmLabel).toBe("Confirm delete (1)");
    expect(mixed.helperNote).toContain("2 trim/merge suggestions");

    const trimOnly = describeWikiCullActions([{ action: "trim" }]);
    expect(trimOnly.isDestructive).toBe(false);
    expect(trimOnly.primaryLabel).toBe("Mark reviewed");
    expect(trimOnly.helperNote).toContain("No automatic deletions");

    const promoteOnly = describeWikiCullActions([{ action: "promote" }]);
    expect(promoteOnly.isDestructive).toBe(false);
    expect(promoteOnly.primaryLabel).toBe("Mark reviewed");
    expect(promoteOnly.helperNote).toContain("1 promote suggestion needs manual follow-up");

    const withPromote = describeWikiCullActions([
      { action: "delete" },
      { action: "trim" },
      { action: "promote" },
    ]);
    expect(withPromote.isDestructive).toBe(true);
    expect(withPromote.primaryLabel).toBe("Apply deletions (1)");
    expect(withPromote.helperNote).toContain("2 trim/merge/promote suggestions");

    expect(formatShortWikiName("/projects/example-stub/index.md")).toBe("Example Stub");
    expect(formatShortWikiName("/skills/example-skill.md")).toBe("Skills / Example Skill");
  });

  it("strictly matches structured metadata and legacy prefix (never arbitrary substrings) and sanitizes proposal reasons", () => {
    const batchId = "cull_01MB4ZZRFDGXJY5W5G6FTK94H8";
    const liveBatch: WikiCullBatch = {
      id: batchId,
      status: "pending_review",
      summary: "2 items need review.",
      proposals: [
        {
          path: "/projects/example-stub/index.md",
          action: "delete",
          reason: `Unused placeholder (${batchId})`,
        },
        {
          path: "/skills/example-skill.md",
          action: "trim",
          reason: "Overlaps native skill",
        },
      ],
      createdAt: "2026-12-31T00:00:00.000Z",
    };

    // Mid-sentence mention MUST NOT trigger a wiki-cull card
    const unrelatedApproval: Pick<ApprovalRecord, "source" | "request"> = {
      source: "ask_human",
      request: {
        kind: "user_question",
        question: `Should I mention ${batchId} in release notes?`,
        blocking: false,
      },
    };
    const unrelatedReq = normalizeRequest(unrelatedApproval);
    if (unrelatedReq.kind === "question") {
      expect(resolveWikiCullApproval(unrelatedApproval, unrelatedReq, "", [liveBatch])).toBeNull();
    }

    // Provider approval missing request.kind with legacy cull prefix MUST NOT coerce to question or link.
    const providerMissingKind: Pick<ApprovalRecord, "source" | "request"> = {
      source: "provider",
      request: {
        question: `Wiki cull audit ready for review (${batchId}): 2 items need review.`,
      },
    };
    const providerMissingKindReq = normalizeRequest(providerMissingKind);
    expect(providerMissingKindReq.kind).toBe("approval");

    // Provider approval with explicit user_question + wiki_cull_review metadata MUST NOT link.
    const providerWithKind: Pick<ApprovalRecord, "source" | "request"> = {
      source: "provider",
      request: {
        kind: "user_question",
        question: `Wiki cull audit ready for review (${batchId}): 2 items need review.`,
        metadata: { kind: "wiki_cull_review", cullBatchId: batchId },
      },
    };
    const providerWithKindReq = normalizeRequest(providerWithKind);
    if (providerWithKindReq.kind === "question") {
      expect(
        resolveWikiCullApproval(providerWithKind, providerWithKindReq, "", [liveBatch]),
      ).toBeNull();
    }

    // ask_human missing request.kind MUST NOT link to a live cull batch.
    const askHumanMissingKind: Pick<ApprovalRecord, "source" | "request"> = {
      source: "ask_human",
      request: {
        question: `Wiki cull audit ready for review (${batchId}): 2 items need review.`,
        blocking: false,
      },
    };
    const askHumanMissingKindReq = normalizeRequest(askHumanMissingKind);
    if (askHumanMissingKindReq.kind === "question") {
      expect(
        resolveWikiCullApproval(askHumanMissingKind, askHumanMissingKindReq, "", [liveBatch]),
      ).toBeNull();
    }

    const legacyApproval: Pick<ApprovalRecord, "source" | "request"> = {
      source: "ask_human",
      request: {
        kind: "user_question",
        question: `Wiki cull audit ready for review (${batchId}): 2 items need review. (2 proposal(s)). Review and apply or dismiss before any file is deleted.`,
        blocking: false,
      },
    };
    const legacyReq = normalizeRequest(legacyApproval);
    expect(legacyReq.kind).toBe("question");
    if (legacyReq.kind === "question") {
      expect(legacyReq.blocking).toBe(false);
      const resolved = resolveWikiCullApproval(legacyApproval, legacyReq, "", [liveBatch]);
      expect(resolved).not.toBeNull();
      expect(resolved?.batchId).toBe(batchId);
      expect(resolved?.summary).not.toContain(batchId);
      expect(resolved?.proposals[0]?.reason).not.toContain(batchId);
      expect(resolved?.hasLiveBatch).toBe(true);
    }
  });

  it("never renders Apply deletions for provider or missing-kind approvals matching a live cull batch", () => {
    const batchId = "cull_01PROVIDERBLOCK1234";
    const liveBatch: WikiCullBatch = {
      id: batchId,
      status: "pending_review",
      summary: "Live cull batch",
      proposals: [
        {
          path: "/projects/example-stub/index.md",
          action: "delete",
          reason: "Unused placeholder",
        },
      ],
      createdAt: "2026-12-31T00:00:00.000Z",
    };
    data.set({ wikiCullBatches: [liveBatch] });

    const cases: ApprovalRecord[] = [
      {
        id: "apr_prov_missing_kind",
        threadId: "main",
        source: "provider",
        status: "pending",
        request: {
          question: `Wiki cull audit ready for review (${batchId}): spoofed provider approval.`,
        },
        createdAt: "2026-12-31T00:00:00.000Z",
      },
      {
        id: "apr_prov_user_q",
        threadId: "main",
        source: "provider",
        status: "pending",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batchId}): spoofed provider question.`,
          metadata: { kind: "wiki_cull_review", cullBatchId: batchId },
        },
        createdAt: "2026-12-31T00:00:00.000Z",
      },
      {
        id: "apr_human_missing_kind",
        threadId: "main",
        source: "ask_human",
        status: "pending",
        request: {
          question: `Wiki cull audit ready for review (${batchId}): missing kind.`,
          blocking: false,
        },
        createdAt: "2026-12-31T00:00:00.000Z",
      },
    ];

    for (const approval of cases) {
      const html = renderToStaticMarkup(
        createElement(ApprovalCard, {
          item: {
            type: "approval",
            key: approval.id,
            seq: 10,
            at: approval.createdAt,
            approvalId: approval.id,
            source: approval.source,
            status: "pending",
            summary: "Approval requested",
          },
          approval,
          isPulsing: false,
        }),
      );
      expect(html, approval.id).not.toContain("Wiki cull review");
      expect(html, approval.id).not.toContain("Apply deletions");
      expect(html, approval.id).not.toContain("Mark reviewed");
    }
  });
});

describe("ApprovalCard rendering", () => {
  it("renders destructive Apply only when live batch is available and strips raw IDs from reasons", () => {
    const batchId = "cull_01TESTCARD123456789";
    const liveBatch: WikiCullBatch = {
      id: batchId,
      status: "pending_review",
      summary: "1 unused stub, 1 overlapping skill, and 1 doctrine promotion need review.",
      proposals: [
        {
          path: "/projects/example-stub/index.md",
          action: "delete",
          reason: `Zero-hit placeholder (${batchId})`,
        },
        {
          path: "/skills/example-skill.md",
          action: "trim",
          reason: "Duplicates native skill",
        },
        {
          path: "/projects/example-app/ui.md",
          action: "promote",
          targetPath: "/domains/doctrine.md",
          reason: "General rule repeated across projects",
        },
      ],
      createdAt: "2026-12-31T00:00:00.000Z",
    };
    const approval: ApprovalRecord = {
      id: "apr_cull_1",
      threadId: "main",
      source: "ask_human",
      status: "pending",
      request: {
        kind: "user_question",
        question: "Wiki cull audit ready: 2 proposals (1 to delete, 1 to trim/merge).",
        blocking: false,
        metadata: {
          kind: "wiki_cull_review",
          cullBatchId: batchId,
          summary: "1 unused stub and 1 overlapping skill need review.",
          proposals: liveBatch.proposals,
        },
      },
      createdAt: "2026-12-31T00:00:00.000Z",
    };

    // Without live batch: MUST NOT offer Apply deletions or Mark reviewed.
    const unavailableHtml = renderToStaticMarkup(
      createElement(ApprovalCard, {
        item: {
          type: "approval",
          key: "apr_cull_1",
          seq: 1,
          at: approval.createdAt,
          approvalId: approval.id,
          source: "ask_human",
          status: "pending",
          summary: "Wiki cull audit ready",
        },
        approval,
        isPulsing: false,
      }),
    );
    expect(unavailableHtml).toContain("Wiki cull review");
    expect(unavailableHtml).toContain("Review in Wiki");
    expect(unavailableHtml).toContain("Dismiss");
    expect(unavailableHtml).toContain("Live cull batch is unavailable");
    expect(unavailableHtml).not.toContain("Apply deletions");
    expect(unavailableHtml).not.toContain("Mark reviewed");
    expect(unavailableHtml.replace(/<[^>]+>/g, " ")).not.toContain(batchId);

    // With live batch: shows Apply deletions (1) and sanitized reason.
    data.set({ wikiCullBatches: [liveBatch] });
    const liveHtml = renderToStaticMarkup(
      createElement(ApprovalCard, {
        item: {
          type: "approval",
          key: "apr_cull_1",
          seq: 1,
          at: approval.createdAt,
          approvalId: approval.id,
          source: "ask_human",
          status: "pending",
          summary: "Wiki cull audit ready",
        },
        approval,
        isPulsing: false,
      }),
    );
    expect(liveHtml).toContain("Example Stub");
    expect(liveHtml).toContain("Skills / Example Skill");
    expect(liveHtml).toContain("promote");
    expect(liveHtml).toContain("Domains / Doctrine");
    expect(liveHtml).toContain("Apply deletions (1)");
    expect(liveHtml).toContain(
      "2 trim/merge/promote suggestions stay listed for manual follow-up.",
    );
    const visibleText = liveHtml.replace(/<[^>]+>/g, " ");
    expect(visibleText).not.toContain(batchId);
    expect(visibleText).not.toContain("Write an answer");
  });

  it("drops malformed, self-targeting, traversal, and protected-root embedded proposals", () => {
    const approval: Pick<ApprovalRecord, "source" | "request"> = {
      source: "ask_human",
      request: {
        kind: "user_question",
        question: "Wiki cull audit ready: proposals.",
        blocking: false,
        metadata: {
          kind: "wiki_cull_review",
          cullBatchId: "cull_01PROMOTEMISS1234",
          summary: "Check promotions",
          proposals: [
            {
              path: "/projects/a/index.md",
              action: "promote",
              reason: "Missing target",
            },
            {
              path: "/projects/a/index.md",
              action: "promote",
              targetPath: "projects/a/index.md",
              reason: "Normalized self-target promote",
            },
            {
              path: "/projects/a/index.md",
              action: "merge",
              targetPath: "/projects/a/index.md",
              reason: "Self-target merge",
            },
            {
              path: "/root.md",
              action: "promote",
              targetPath: "/domains/doctrine.md",
              reason: "Root cannot be promote source",
            },
            {
              path: "/root.md",
              action: "merge",
              targetPath: "/domains/doctrine.md",
              reason: "Root cannot be merge source",
            },
            {
              path: "/root.md",
              action: "delete",
              reason: "Root cannot be deleted",
            },
            {
              path: "/projects/a/index.md",
              action: "promote",
              targetPath: "/../escape.md",
              reason: "Traversal target",
            },
            {
              path: "/projects/a/index.md",
              action: "trim",
              targetPath: "/root.md",
              reason: "Root disallowed as trim target",
            },
            {
              path: "/projects/a/index.md",
              action: "trim",
              targetPath: "   ",
              reason: "Empty targetPath string",
            },
            {
              path: "/projects/b/index.md",
              action: "promote",
              targetPath: "domains/doctrine.md",
              reason: "Valid promotion",
            },
            {
              path: "projects/c/index.md",
              action: "promote",
              targetPath: "/root.md",
              reason: "Valid promotion to root",
            },
            {
              path: "/root.md",
              action: "trim",
              reason: "Valid trim on root",
            },
          ],
        },
      },
    };
    const req = normalizeRequest(approval);
    expect(req.kind).toBe("question");
    if (req.kind === "question") {
      const resolved = resolveWikiCullApproval(approval, req, "", []);
      expect(resolved?.proposals).toEqual([
        {
          path: "/projects/b/index.md",
          action: "promote",
          targetPath: "/domains/doctrine.md",
          reason: "Valid promotion",
        },
        {
          path: "/projects/c/index.md",
          action: "promote",
          targetPath: "/root.md",
          reason: "Valid promotion to root",
        },
        {
          path: "/root.md",
          action: "trim",
          reason: "Valid trim on root",
        },
      ]);
    }
  });

  it("disables empty Reply button and shows Dismiss on non-blocking questions", () => {
    const nonBlocking: ApprovalRecord = {
      id: "apr_q_1",
      threadId: "main",
      source: "ask_human",
      status: "pending",
      request: {
        kind: "user_question",
        question: "Keep quiet notifications enabled?",
        blocking: false,
      },
      createdAt: "2026-12-31T00:00:00.000Z",
    };

    const html = renderToStaticMarkup(
      createElement(ApprovalCard, {
        item: {
          type: "approval",
          key: "apr_q_1",
          seq: 2,
          at: nonBlocking.createdAt,
          approvalId: nonBlocking.id,
          source: "ask_human",
          status: "pending",
          summary: "Keep quiet notifications enabled?",
        },
        approval: nonBlocking,
        isPulsing: false,
      }),
    );

    expect(html).toContain("Question from agent");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Reply<\/button>/);
    expect(html).toContain(">Dismiss</button>");

    const blocking: ApprovalRecord = {
      ...nonBlocking,
      id: "apr_q_2",
      request: { kind: "user_question", question: "Which branch should I push?" },
    };
    const blockingHtml = renderToStaticMarkup(
      createElement(ApprovalCard, {
        item: {
          type: "approval",
          key: "apr_q_2",
          seq: 3,
          at: blocking.createdAt,
          approvalId: blocking.id,
          source: "ask_human",
          status: "pending",
          summary: "Which branch should I push?",
        },
        approval: blocking,
        isPulsing: false,
      }),
    );
    expect(blockingHtml).toMatch(/<button[^>]*disabled=""[^>]*>Reply<\/button>/);
    expect(blockingHtml).not.toContain(">Dismiss</button>");
  });
});
