import { newThreadId, parseHumanOverride, parseVerification } from "@pitchfork/core";
import { describe, expect, it } from "vitest";

const VALID_REVIEWER = newThreadId();
const VALID_REVIEWED = newThreadId();
const BASE_TREE = "a".repeat(40);
const CANDIDATE_TREE = "b".repeat(40);

describe("parseVerification", () => {
  it("returns undefined when input is omitted", () => {
    expect(parseVerification(undefined)).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["string", "ok"],
    ["number", 42],
    ["boolean", true],
    ["array", []],
  ])("rejects invalid root value (%s)", (_label, raw) => {
    expect(() => parseVerification(raw)).toThrow("Invalid verification object");
  });

  it("defaults omitted checks and wikiPaths to empty arrays", () => {
    expect(parseVerification({})).toEqual({
      checks: [],
      wikiPaths: [],
    });
  });

  it("parses passing and failing checks with optional metadata and strips unknown keys", () => {
    const parsed = parseVerification({
      checks: [
        { name: "pnpm build", passed: true, extra: "ignored" },
        {
          name: "pnpm test",
          passed: false,
          detail: "2 failed",
          outputRef: "blob_abc123",
          unknown: 99,
        },
      ],
      wikiPaths: ["/projects/pitchfork/index.md"],
      notes: "Re-run after fixing race.",
      unrelatedRootField: true,
    });

    expect(parsed).toEqual({
      checks: [
        { name: "pnpm build", passed: true },
        { name: "pnpm test", passed: false, detail: "2 failed", outputRef: "blob_abc123" },
      ],
      wikiPaths: ["/projects/pitchfork/index.md"],
      notes: "Re-run after fixing race.",
    });
  });

  it.each([
    ["non-array checks", { checks: "yes" }, "Invalid verification checks or wikiPaths"],
    ["non-array wikiPaths", { wikiPaths: "/root.md" }, "Invalid verification checks or wikiPaths"],
    [
      "non-string wikiPath item",
      { wikiPaths: ["/root.md", 123] },
      "Invalid verification checks or wikiPaths",
    ],
    ["null check item", { checks: [null] }, "Invalid verification object"],
    ["array check item", { checks: [[]] }, "Invalid verification object"],
    ["missing check name", { checks: [{ passed: true }] }, "Invalid verification check"],
    ["blank check name", { checks: [{ name: "   ", passed: true }] }, "Invalid verification check"],
    [
      "non-string check name",
      { checks: [{ name: 7, passed: true }] },
      "Invalid verification check",
    ],
    [
      "non-boolean passed",
      { checks: [{ name: "lint", passed: "true" }] },
      "Invalid verification check",
    ],
    [
      "non-string detail",
      { checks: [{ name: "lint", passed: true, detail: 123 }] },
      "Invalid verification field: detail",
    ],
    [
      "non-string outputRef",
      { checks: [{ name: "lint", passed: true, outputRef: {} }] },
      "Invalid verification field: outputRef",
    ],
    [
      "invalid reviewerThreadId format",
      { reviewerThreadId: "not_a_thread" },
      "Invalid reviewerThreadId in verification",
    ],
    [
      "non-string reviewerThreadId",
      { reviewerThreadId: 123 },
      "Invalid reviewerThreadId in verification",
    ],
    [
      "invalid reviewedThreadId format",
      { reviewedThreadId: "bad_id", reviewedRevision: "abc123" },
      "Invalid reviewedThreadId in verification",
    ],
    [
      "non-string reviewedThreadId",
      { reviewedThreadId: false, reviewedRevision: "abc123" },
      "Invalid reviewedThreadId in verification",
    ],
    [
      "non-string reviewedRevision",
      { reviewedThreadId: VALID_REVIEWED, reviewedRevision: 42 },
      "Invalid verification field: reviewedRevision",
    ],
    [
      "reviewedThreadId without reviewedRevision",
      { reviewedThreadId: VALID_REVIEWED },
      "Provide reviewedThreadId and reviewedRevision together in verification",
    ],
    [
      "reviewedRevision without reviewedThreadId",
      { reviewedRevision: "abc123" },
      "Provide reviewedThreadId and reviewedRevision together in verification",
    ],
    [
      "empty reviewedRevision with reviewedThreadId",
      { reviewedThreadId: VALID_REVIEWED, reviewedRevision: "" },
      "Provide reviewedThreadId and reviewedRevision together in verification",
    ],
    [
      "whitespace reviewedRevision with reviewedThreadId",
      { reviewedThreadId: VALID_REVIEWED, reviewedRevision: "   " },
      "Provide reviewedThreadId and reviewedRevision together in verification",
    ],
    [
      "reviewedBaseTree without reviewedTree",
      {
        reviewedThreadId: VALID_REVIEWED,
        reviewedRevision: "rev1",
        reviewedBaseTree: BASE_TREE,
      },
      "Provide reviewedBaseTree and reviewedTree together in verification",
    ],
    [
      "invalid reviewedBaseTree SHA",
      {
        reviewedThreadId: VALID_REVIEWED,
        reviewedRevision: "rev1",
        reviewedBaseTree: "not-a-sha",
        reviewedTree: CANDIDATE_TREE,
      },
      "Invalid verification field: reviewedBaseTree",
    ],
    [
      "invalid reviewedTree SHA",
      {
        reviewedThreadId: VALID_REVIEWED,
        reviewedRevision: "rev1",
        reviewedBaseTree: BASE_TREE,
        reviewedTree: "bad",
      },
      "Invalid verification field: reviewedTree",
    ],
    [
      "tree SHAs without reviewedThreadId",
      { reviewedBaseTree: BASE_TREE, reviewedTree: CANDIDATE_TREE },
      "Provide reviewedThreadId and reviewedRevision with reviewed tree SHAs",
    ],
    [
      "agent-supplied waivedByHuman string",
      { waivedByHuman: "approved" },
      "Agent-supplied waivedByHuman is no longer supported",
    ],
    [
      "agent-supplied empty waivedByHuman",
      { waivedByHuman: "" },
      "Agent-supplied waivedByHuman is no longer supported",
    ],
    [
      "agent-supplied humanOverride inside verification",
      {
        humanOverride: {
          revision: "rev1",
          action: "agent.land",
          reason: "hotfix",
          actor: "human",
        },
      },
      "humanOverride must be supplied out-of-band",
    ],
    ["non-string notes", { notes: ["a"] }, "Invalid verification field: notes"],
  ])("rejects %s", (_label, raw, expectedMessage) => {
    expect(() => parseVerification(raw)).toThrow(expectedMessage);
  });

  it("accepts paired reviewedThreadId, reviewedRevision, and reviewed tree SHAs", () => {
    const parsed = parseVerification({
      reviewerThreadId: VALID_REVIEWER,
      reviewedThreadId: VALID_REVIEWED,
      reviewedRevision: "deadbeef1234",
      reviewedBaseTree: BASE_TREE,
      reviewedTree: CANDIDATE_TREE,
      checks: [{ name: "review", passed: true }],
      wikiPaths: ["/projects/pitchfork/index.md"],
    });

    expect(parsed).toEqual({
      checks: [{ name: "review", passed: true }],
      wikiPaths: ["/projects/pitchfork/index.md"],
      reviewerThreadId: VALID_REVIEWER,
      reviewedThreadId: VALID_REVIEWED,
      reviewedRevision: "deadbeef1234",
      reviewedBaseTree: BASE_TREE,
      reviewedTree: CANDIDATE_TREE,
    });
  });

  it("clones wikiPaths so mutating the input array does not affect the result", () => {
    const wikiPaths = ["/root.md"];
    const parsed = parseVerification({ wikiPaths });
    wikiPaths.push("/mutated.md");

    expect(parsed?.wikiPaths).toEqual(["/root.md"]);
  });
});

describe("parseHumanOverride", () => {
  it("parses a valid structured override record", () => {
    const parsed = parseHumanOverride({
      revision: "rev123",
      action: "agent.land",
      reason: "urgent outage rollback",
      actor: "human:cli",
      recordedAt: "2026-12-29T12:00:00.000Z",
    });
    expect(parsed).toEqual({
      revision: "rev123",
      action: "agent.land",
      reason: "urgent outage rollback",
      actor: "human:cli",
      recordedAt: "2026-12-29T12:00:00.000Z",
    });
  });

  it("rejects missing required fields and bad timestamps", () => {
    expect(() =>
      parseHumanOverride({ revision: "rev1", action: "agent.land", reason: "ok" }),
    ).toThrow("Invalid human override field: actor");
    expect(() =>
      parseHumanOverride({
        revision: "rev1",
        action: "agent.land",
        reason: "ok",
        actor: "human",
        expiresAt: "not-a-date",
      }),
    ).toThrow("Invalid human override field: expiresAt");
  });
});
