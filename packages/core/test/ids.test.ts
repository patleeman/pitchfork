import { describe, expect, it } from "vitest";
import {
  asBlobHash,
  generateUlid,
  isApprovalId,
  isBlobHash,
  isEntryId,
  isProposalId,
  isSegmentId,
  isThreadId,
  newApprovalId,
  newEntryId,
  newProposalId,
  newSegmentId,
  newThreadId,
} from "@pitchfork/core";

describe("@pitchfork/core ids", () => {
  it("generates strictly monotonic ULIDs even within the same millisecond", () => {
    const fixedMs = 1_798_160_000_000;
    const ids = Array.from({ length: 50 }, () => generateUlid(fixedMs));
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
    for (const id of ids) {
      expect(id).toHaveLength(26);
    }
  });

  it("prefixes and validates each entity ID kind accurately", () => {
    const ent = newEntryId();
    const thr = newThreadId();
    const seg = newSegmentId();
    const apr = newApprovalId();
    const prp = newProposalId();

    expect(isEntryId(ent)).toBe(true);
    expect(isThreadId(thr)).toBe(true);
    expect(isSegmentId(seg)).toBe(true);
    expect(isApprovalId(apr)).toBe(true);
    expect(isProposalId(prp)).toBe(true);

    expect(isEntryId(thr)).toBe(false);
    expect(isThreadId("thr_short")).toBe(false);
    expect(isSegmentId("seg_INVALID_LOWERCASE_000000")).toBe(false);
  });

  it("validates sha256 blob hashes strictly", () => {
    const valid = `sha256:${"a".repeat(64)}`;
    expect(isBlobHash(valid)).toBe(true);
    expect(asBlobHash(valid)).toBe(valid);
    expect(isBlobHash("sha256:not-hex")).toBe(false);
    expect(() => asBlobHash("md5:1234")).toThrow(/Invalid blob hash/);
  });
});
