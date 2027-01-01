import { asBlobHash } from "@pitchfork/core";
import {
  CompactToolCallCollector,
  extractCompactToolCallsFromEvents,
  extractTraceTools,
  MAX_COMPACT_TOOL_CALLS,
  MAX_COMPACT_TOOL_TEXT_CHARS,
  parseTraceRef,
} from "@pitchfork/runtime";
import { describe, expect, it } from "vitest";

describe("CompactToolCallCollector and traceRef extraction", () => {
  it("caps compact toolCalls at 60 items and ~120 chars per label/summary", () => {
    const collector = new CompactToolCallCollector();
    for (let i = 0; i < 80; i++) {
      collector.recordCall(
        `c_${i}`,
        "read_file",
        { path: `src/very/long/path/${i}/${"segment/".repeat(25)}file.ts` },
        1_000 + i * 10,
      );
      collector.recordResult(
        `c_${i}`,
        "read_file",
        i % 2 === 0,
        `Summary ${i}: ${"word ".repeat(40)}`,
        1_000 + i * 10 + 42,
      );
    }

    const compact = collector.toCompactToolCalls();
    expect(compact).toHaveLength(MAX_COMPACT_TOOL_CALLS);
    for (const item of compact) {
      expect(item.label?.length ?? 0).toBeLessThanOrEqual(MAX_COMPACT_TOOL_TEXT_CHARS);
      expect(item.summary?.length ?? 0).toBeLessThanOrEqual(MAX_COMPACT_TOOL_TEXT_CHARS);
      expect(item.durationMs).toBe(42);
    }
    expect(compact[0]?.ok).toBe(true);
    expect(compact[1]?.ok).toBe(false);
  });

  it("parses valid traceRef strings and rejects malformed ones", () => {
    expect(parseTraceRef("segments/2026/12/seg_abc.jsonl#3-14")).toEqual({
      logPath: "segments/2026/12/seg_abc.jsonl",
      startSeq: 3,
      endSeq: 14,
    });
    expect(parseTraceRef("segments/2026/12/seg_abc.jsonl#5-5")).toEqual({
      logPath: "segments/2026/12/seg_abc.jsonl",
      startSeq: 5,
      endSeq: 5,
    });
    expect(parseTraceRef("segments/2026/12/seg_abc.jsonl#10-5")).toBeNull();
    expect(parseTraceRef("segments/2026/12/seg_abc.jsonl")).toBeNull();
    expect(parseTraceRef("#1-2")).toBeNull();
  });

  it("extracts both tool_call/tool_result and tool_start/tool_end shapes plus spilled blobs", () => {
    const hash = asBlobHash(`sha256:${"a".repeat(64)}`);
    const events = [
      {
        kind: "tool_start",
        id: "t1",
        name: "browser_eval",
        args: { script: "document.title" },
        ts: "2026-12-26T10:00:00.000Z",
      },
      {
        kind: "tool_end",
        id: "t1",
        name: "browser_eval",
        ok: true,
        summary: "Evaluated script",
        spilledOutput: {
          blobHash: hash,
          bytes: 40000,
          mime: "text/plain",
          preview: "preview...",
        },
        ts: "2026-12-26T10:00:00.125Z",
      },
    ];

    const detailed = extractTraceTools(events, (h) => (h === hash ? "FULL_SPILLED_OUTPUT" : null));
    expect(detailed).toEqual([
      {
        id: "t1",
        name: "browser_eval",
        args: { script: "document.title" },
        summary: "Evaluated script",
        output: "FULL_SPILLED_OUTPUT",
        ok: true,
        durationMs: 125,
      },
    ]);

    const compact = extractCompactToolCallsFromEvents(events);
    expect(compact).toEqual([
      {
        name: "browser_eval",
        label: "document.title",
        summary: "Evaluated script",
        ok: true,
        durationMs: 125,
      },
    ]);
  });
});
