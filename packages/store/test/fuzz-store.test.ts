import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newThreadId } from "@pitchfork/core";
import { buildSafeFtsQuery, openDataStore } from "@pitchfork/store";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-fuzz-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@pitchfork/store adversarial fuzz & crash-recovery tests", () => {
  it("recovers cleanly from a truncated trailing JSONL line left by abrupt crash before and during seal()", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    try {
      const tid = newThreadId();
      const logPath = store.threadLogs.allocateLogPath(tid);

      store.threadLogs.appendEvent(logPath, {
        kind: "message",
        actor: "human",
        text: "first event",
      });
      store.threadLogs.appendEvent(logPath, {
        kind: "message",
        actor: "assistant",
        text: "second event",
      });
      store.threadLogs.appendEvent(logPath, {
        kind: "message",
        actor: "assistant",
        text: "third event",
      });

      // Simulate abrupt power loss mid-write: append truncated invalid JSON tail.
      const absLog = path.join(dir, logPath);
      fs.appendFileSync(absLog, '{"seq":4,"kind":"message","text":"half-written', "utf8");

      // Unsealed reads must skip corrupted tail cleanly and return all 3 valid events.
      const beforeSeal = store.threadLogs.readEvents(logPath, { fromSeq: 1, limit: 10 });
      expect(beforeSeal.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(store.threadLogs.countEvents(logPath)).toBe(3);

      // Appending a new event after a crash-truncated tail must truncate the partial bytes first so seq 4 is valid!
      const recovered4 = store.threadLogs.appendEvent(logPath, {
        kind: "message",
        actor: "assistant",
        text: "fourth event after crash tail",
      });
      expect(recovered4.seq).toBe(4);
      expect(store.threadLogs.getEvent(logPath, 4)?.kind).toBe("message");

      // External append directly to the JSONL file is detected incrementally by the live offset index.
      fs.appendFileSync(
        absLog,
        `${JSON.stringify({ seq: 5, ts: new Date().toISOString(), kind: "message", actor: "agent", text: "external line" })}\n`,
        "utf8",
      );
      expect(store.threadLogs.countEvents(logPath)).toBe(5);
      expect(store.threadLogs.getEvent(logPath, 5)?.seq).toBe(5);

      // Add another truncated crash fragment right before seal() to confirm seal() cleans it up too.
      fs.appendFileSync(absLog, '{"seq":6,"kind":"message","text":"corrupt', "utf8");

      // seal() must truncate the corrupt trailing fragment and build an exact 5-event .idx.
      const sealed = store.threadLogs.seal(logPath);
      expect(sealed.eventCount).toBe(5);

      // Indexed O(1) reads after sealing must match all 5 events exactly.
      expect(store.threadLogs.getEvent(logPath, 1)?.kind).toBe("message");
      expect(store.threadLogs.getEvent(logPath, 5)?.seq).toBe(5);
      expect(store.threadLogs.getEvent(logPath, 6)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("matches O(1) .idx slice reads against sequential reads across 200 randomized windows and 32 KB blob spill boundaries", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    try {
      const tid = newThreadId();
      const logPath = store.threadLogs.allocateLogPath(tid);
      const expectedPayloads = new Map<number, string>();

      for (let i = 1; i <= 120; i++) {
        // Alternate sizes right around and above the 32 KiB spill threshold.
        const size = i % 15 === 0 ? 45_000 : i % 10 === 0 ? 32_768 : 64 + i * 17;
        const payload = `ev-${i}-` + "A".repeat(size);
        const saved = store.threadLogs.appendEvent(logPath, {
          kind: "tool_result",
          callId: `c_${i}`,
          tool: "bash",
          ok: i % 4 !== 0,
          summary: `summary ${i}`,
          output: payload,
        });
        expectedPayloads.set(saved.seq, payload);
      }

      const unsealedAll = store.threadLogs.readEvents(logPath, { fromSeq: 1, limit: 200 });
      expect(unsealedAll).toHaveLength(120);

      const sealed = store.threadLogs.seal(logPath);
      expect(sealed.eventCount).toBe(120);

      // Verify randomized slice windows match sequential snapshot 100%.
      let state = 1337;
      const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
      };
      for (let trial = 0; trial < 200; trial++) {
        const fromSeq = 1 + Math.floor(next() * 125);
        const limit = Math.floor(next() * 25);
        const indexedSlice = store.threadLogs.readEvents(logPath, { fromSeq, limit });
        const expectedSlice = unsealedAll.slice(fromSeq - 1, fromSeq - 1 + limit);
        expect(indexedSlice).toEqual(expectedSlice);
      }

      // Verify spilled blobs round-trip byte-for-byte with SHA-256 deduplication.
      for (const ev of unsealedAll) {
        if (ev.kind === "tool_result" && ev.spilledOutput) {
          const recovered = store.blobs.get(ev.spilledOutput.blobHash)?.toString("utf8");
          expect(recovered).toBe(expectedPayloads.get(ev.seq));
        }
      }
    } finally {
      store.close();
    }
  });

  it("enforces SQLite single-active-segment partial unique index and escapes adversarial FTS5 queries", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    try {
      const seg1 = store.ledger.createSegment({ ownerId: "main", provider: "codex" });
      expect(seg1.status).toBe("active");

      // Attempting to insert a second active segment for `main` must fail at SQLite constraint level!
      expect(() =>
        store.ledger.createSegment({ ownerId: "main", provider: "antigravity" }),
      ).toThrow();

      // After sealing seg1, creating seg2 succeeds cleanly.
      store.ledger.updateSegment(seg1.id, { status: "sealed", sealReason: "provider_switch" });
      const seg2 = store.ledger.createSegment({ ownerId: "main", provider: "antigravity" });
      expect(seg2.ordinal).toBe(2);

      const e = store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Fix C++ std::vector<int> --flag=1 (foo/bar:baz) NOT OR AND * ^ $",
      });
      store.search.indexLedgerEntry(e);

      const adversarialQueries = [
        "",
        "   ",
        "***",
        '"""',
        "NOT OR AND NEAR",
        "std::vector<int>",
        "--flag=1",
        "(foo/bar:baz)",
        'unterminated "quote here',
        "vec*",
        "a-b-c:d^e+f",
        "sqlite OR 1=1; DROP TABLE search_docs;--",
      ];

      for (const q of adversarialQueries) {
        expect(() => buildSafeFtsQuery(q)).not.toThrow();
        expect(() => store.search.search({ query: q })).not.toThrow();
      }
      expect(store.search.search({ query: "vec*" })).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
