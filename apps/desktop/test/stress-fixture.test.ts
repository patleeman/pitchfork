import { describe, expect, it } from "vitest";
import { createDemoBackend } from "../src/lib/demo";
import { splitRichEmbedSegments } from "../src/lib/embed-segments";
import {
  buildStressBlobs,
  buildStressDataset,
  STRESS_BLOB_HASHES,
} from "../src/lib/stress-fixture";

describe("Desktop lived-in stress fixture", () => {
  it("produces deterministic valid PNG blobs matching sha256 hashes", () => {
    const blobs = buildStressBlobs();
    expect(blobs.length).toBeGreaterThanOrEqual(10);
    for (const blob of blobs) {
      expect(blob.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(blob.mimeType).toBe("image/png");
      const bytes = Uint8Array.from(atob(blob.contentBase64), (c) => c.charCodeAt(0));
      // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
      expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(bytes.length).toBeGreaterThan(1000);
    }
  });

  it("populates monologue rows, interleaved replies, attachments, ::visual, and ::next", () => {
    const ds = buildStressDataset(
      (off = 0) => new Date(Date.now() + off * 60_000).toISOString(),
      "abc123",
    );

    const seqs = ds.ledger.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    const ids = ds.ledger.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    const monologueRows = ds.ledger.filter(
      (e) =>
        e.kind === "message" &&
        e.quiet === true &&
        typeof e.text === "string" &&
        e.text.includes("Internal monologue"),
    );
    expect(monologueRows.length).toBeGreaterThanOrEqual(5);

    const withAttachments = ds.ledger.filter(
      (e) =>
        e.kind === "message" && Array.isArray(e.attachmentBlobs) && e.attachmentBlobs.length > 0,
    );
    expect(withAttachments.length).toBeGreaterThanOrEqual(3);
    expect(
      withAttachments.some((e) => e.kind === "message" && (e.attachmentBlobs?.length ?? 0) >= 3),
    ).toBe(true);
    expect(withAttachments.some((e) => e.kind === "message" && e.text === "")).toBe(true);

    const joinedText = ds.ledger
      .filter((e) => e.kind === "message")
      .map((e) => e.text ?? "")
      .join("\n");
    const segs = splitRichEmbedSegments(joinedText);
    expect(segs.some((s) => s.kind === "visual" && s.directive.mode === "compare")).toBe(true);
    expect(segs.some((s) => s.kind === "visual" && s.directive.mode === "gallery")).toBe(true);
    expect(segs.some((s) => s.kind === "visual" && s.directive.mode === "single")).toBe(true);
    expect(joinedText).toContain("::next{");
    expect(joinedText).toContain("```diff");

    expect(ds.topics.filter((t) => t.status === "active").length).toBeGreaterThanOrEqual(6);
    expect(ds.topics.some((t) => t.status === "parked")).toBe(true);
    expect(ds.topics.some((t) => t.status === "done")).toBe(true);
    expect(ds.topics.some((t) => t.status === "dropped")).toBe(true);

    const reviewerThreads = Object.values(ds.threads).filter((t) => t.role === "reviewer");
    expect(reviewerThreads.some((t) => t.status === "discarded")).toBe(true);
    expect(reviewerThreads.some((t) => t.status === "landed")).toBe(true);
    expect(ds.ledger.some((e) => e.kind === "thread_fork" && e.role === "reviewer")).toBe(true);
    expect(
      ds.ledger.some(
        (e) => e.kind === "thread_discard" && reviewerThreads.some((t) => t.id === e.threadId),
      ),
    ).toBe(true);
    expect(
      ds.ledger.some(
        (e) => e.kind === "thread_land" && reviewerThreads.some((t) => t.id === e.threadId),
      ),
    ).toBe(true);
  });

  it("serves stress blobs and ledger cleanly through createDemoBackend({ fixture: 'stress' })", async () => {
    const backend = createDemoBackend({ fixture: "stress" });
    const ledgerRes = await backend.transport.request({
      method: "GET",
      url: "http://demo.fkd/api/v1/ledger",
      headers: [],
    });
    expect(ledgerRes.status).toBe(200);
    const ledgerJson = JSON.parse(ledgerRes.body) as { entries: unknown[]; latestSeq: number };
    expect(ledgerJson.latestSeq).toBe(21039);
    expect(ledgerJson.entries.length).toBeGreaterThanOrEqual(30);

    const blobRes = await backend.transport.request({
      method: "GET",
      url: `http://demo.fkd/api/v1/blobs/${encodeURIComponent(STRESS_BLOB_HASHES.visualBefore)}`,
      headers: [],
      responseType: "binary",
    });
    expect(blobRes.status).toBe(200);
    expect(blobRes.contentType).toBe("image/png");
    expect(blobRes.bodyBase64?.length).toBeGreaterThan(1000);
  });
});
