import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newSegmentId, newThreadId } from "@pitchfork/core";
import { FileBlobStore, FileThreadLogStore } from "@pitchfork/store";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-threadlog-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("FileBlobStore and FileThreadLogStore", () => {
  it("deduplicates blobs by sha256 and rejects invalid hashes", () => {
    const dir = makeTempDir();
    const blobs = new FileBlobStore(dir);

    const first = blobs.put("hello world");
    const second = blobs.put("hello world");
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.blobHash).toBe(first.blobHash);
    expect(blobs.has(first.blobHash)).toBe(true);
    expect(blobs.get(first.blobHash)?.toString("utf8")).toBe("hello world");
    expect(blobs.stat(first.blobHash)?.bytes).toBe(11);

    expect(() => blobs.get("../etc/passwd" as never)).toThrow(/Invalid blob hash/);
  });

  it("allocates monthly partitioned paths and rejects directory escapes", () => {
    const dir = makeTempDir();
    const blobs = new FileBlobStore(dir);
    const logs = new FileThreadLogStore(dir, blobs);

    const thr = newThreadId();
    const seg = newSegmentId();
    const fixedDate = new Date("2026-12-24T20:00:00.000Z");

    expect(logs.allocateLogPath(thr, undefined, fixedDate)).toBe(`threads/2026/12/${thr}.jsonl`);
    expect(logs.allocateLogPath("main", seg, fixedDate)).toBe(`segments/2026/12/${seg}.jsonl`);
    expect(() => logs.allocateLogPath("main")).toThrow(/segmentId is required/);

    expect(() =>
      logs.appendEvent("../escape.jsonl", { kind: "message", actor: "human", text: "nope" }),
    ).toThrow(/escapes data directory/);
  });

  it("spills oversized tool outputs to BlobStore and keeps compact preview in JSONL", () => {
    const dir = makeTempDir();
    const blobs = new FileBlobStore(dir);
    const logs = new FileThreadLogStore(dir, blobs, { spillThresholdBytes: 256 });

    const thr = newThreadId();
    const logPath = logs.allocateLogPath(thr);
    const bigStdout = "PASS test_case\n".repeat(100); // 1500 bytes > 256

    const appended = logs.appendEvent(logPath, {
      kind: "tool_result",
      callId: "tc_1",
      tool: "bash",
      ok: true,
      summary: "exit 0 (100 passed)",
      output: bigStdout,
    });

    expect(appended.kind).toBe("tool_result");
    if (appended.kind !== "tool_result") throw new Error("unexpected kind");
    expect(appended.output).toBeUndefined();
    expect(appended.spilledOutput).toBeDefined();
    expect(appended.spilledOutput?.bytes).toBe(Buffer.byteLength(bigStdout, "utf8"));

    const rawBlob = blobs.get(appended.spilledOutput!.blobHash);
    expect(rawBlob?.toString("utf8")).toBe(bigStdout);
  });

  it("seals logs with an 8-byte offset index for O(1) slice reads and blocks later appends", () => {
    const dir = makeTempDir();
    const blobs = new FileBlobStore(dir);
    const logs = new FileThreadLogStore(dir, blobs);

    const thr = newThreadId();
    const logPath = logs.allocateLogPath(thr);

    for (let i = 1; i <= 500; i++) {
      logs.appendEvent(logPath, {
        kind: "message",
        actor: i % 2 === 0 ? "assistant" : "human",
        text: `Turn event number ${i}`,
      });
    }

    // Verify recovery of sequence numbering across a fresh store instance before sealing.
    const restartedLogs = new FileThreadLogStore(dir, blobs);
    const e501 = restartedLogs.appendEvent(logPath, {
      kind: "message",
      actor: "assistant",
      text: "Turn event number 501",
    });
    expect(e501.seq).toBe(501);
    expect(restartedLogs.countEvents(logPath)).toBe(501);

    const sealed = restartedLogs.seal(logPath);
    expect(sealed.eventCount).toBe(501);
    expect(restartedLogs.isSealed(logPath)).toBe(true);

    // Binary .idx file must be exactly 501 * 8 bytes.
    const idxStat = fs.statSync(path.join(dir, sealed.indexPath));
    expect(idxStat.size).toBe(501 * 8);

    // O(1) indexed range read from the middle and end of the sealed log.
    const middle = restartedLogs.readEvents(logPath, { fromSeq: 250, limit: 5 });
    expect(middle.map((e) => e.seq)).toEqual([250, 251, 252, 253, 254]);
    expect(middle[0]?.kind === "message" && middle[0].text).toBe("Turn event number 250");

    const last = restartedLogs.getEvent(logPath, 501);
    expect(last?.seq).toBe(501);
    expect(restartedLogs.getEvent(logPath, 502)).toBeNull();

    // Sealed logs reject new appends.
    expect(() =>
      restartedLogs.appendEvent(logPath, { kind: "message", actor: "human", text: "late" }),
    ).toThrow(/Cannot append to sealed thread log/);
  });
});
