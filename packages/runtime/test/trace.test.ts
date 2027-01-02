import { asBlobHash } from "@pitchfork/core";
import {
  CompactToolCallCollector,
  extractCompactToolCallsFromEvents,
  extractToolLinkage,
  extractTraceTools,
  MAX_COMPACT_TOOL_CALLS,
  MAX_COMPACT_TOOL_TEXT_CHARS,
  parseTraceRef,
  resolveCanonicalToolName,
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

  it("extracts thread_fork and wiki_propose linkage across direct, MCP-prefixed, and call_mcp_tool forms", () => {
    expect(resolveCanonicalToolName("mcp_pitchfork_pitchfork_thread_fork")).toBe("thread_fork");
    expect(
      resolveCanonicalToolName("call_mcp_tool", {
        ToolName: "mcp_pitchfork_pitchfork_wiki_propose",
        Arguments: { path: "/projects/pitchfork/desktop.md" },
      }),
    ).toBe("wiki_propose");

    expect(
      extractToolLinkage(
        "mcp_pitchfork_pitchfork_thread_fork",
        { title: "Build tool tree", role: "supervisor" },
        "Launched background thread",
        JSON.stringify({
          ok: true,
          thread: { id: "thr_01TESTSUPERVISOR123", title: "Build tool tree" },
        }),
        true,
      ),
    ).toEqual({ threadId: "thr_01TESTSUPERVISOR123" });

    expect(
      extractToolLinkage(
        "call_mcp_tool",
        {
          ToolName: "wiki_propose",
          Arguments: { path: "/projects/pitchfork/desktop.md", action: "upsert" },
        },
        "Committed wiki update",
        JSON.stringify({
          ok: true,
          status: "committed",
          preview: { path: "/projects/pitchfork/desktop.md" },
          gitCommit: "abcdef1234567890",
        }),
        true,
      ),
    ).toEqual({
      wikiPath: "/projects/pitchfork/desktop.md",
      gitCommit: "abcdef1234567890",
    });

    const collector = new CompactToolCallCollector();
    collector.recordCall("c_fork", "thread_fork", { title: "Sub-task" }, 1_000);
    collector.recordResult("c_fork", "thread_fork", true, "Started", 1_500, {
      threadId: "thr_01TESTWORKER999",
    });
    collector.recordCall("c_wiki", "wiki_propose", { path: "/root.md" }, 1_600);
    collector.recordResult("c_wiki", "wiki_propose", true, "Committed", 1_900, {
      wikiPath: "/root.md",
      gitCommit: "1234567890abcdef",
    });

    expect(collector.toCompactToolCalls()).toEqual([
      {
        name: "thread_fork",
        label: "Sub-task",
        summary: "Started",
        ok: true,
        durationMs: 500,
        threadId: "thr_01TESTWORKER999",
      },
      {
        name: "wiki_propose",
        label: "/root.md",
        summary: "Committed",
        ok: true,
        durationMs: 300,
        wikiPath: "/root.md",
        gitCommit: "1234567890abcdef",
      },
    ]);
  });

  it("preserves explicit linkage fields from persisted tool_result events when hydrating traces", () => {
    const events = [
      {
        kind: "tool_call",
        callId: "c1",
        tool: "thread_fork",
        input: { title: "Nested worker" },
        ts: "2027-01-02T14:00:00.000Z",
      },
      {
        kind: "tool_result",
        callId: "c1",
        tool: "thread_fork",
        ok: true,
        summary: "Started",
        threadId: "thr_01LINKEDCHILD",
        ts: "2027-01-02T14:00:00.400Z",
      },
    ];
    expect(extractCompactToolCallsFromEvents(events)).toEqual([
      {
        name: "thread_fork",
        label: "Nested worker",
        summary: "Started",
        ok: true,
        durationMs: 400,
        threadId: "thr_01LINKEDCHILD",
      },
    ]);
  });

  it("handles mcp__server_with_underscores__, rejects truncated/nested call_mcp_tool JSON, lint_failed, and failed tool_results", () => {
    expect(resolveCanonicalToolName("mcp__pitchfork_pitchfork__thread_fork")).toBe("thread_fork");

    // Truncated call_mcp_tool input must NOT unwrap via regex or extract wiki linkage.
    const truncatedCallInput =
      '{"ToolName":"mcp_pitchfork_pitchfork_wiki_propose","Arguments":{"path":"/projects/pitchfork/desktop.md","content":"truncated';
    expect(resolveCanonicalToolName("call_mcp_tool", truncatedCallInput)).toBe("call_mcp_tool");
    expect(
      extractToolLinkage(
        "call_mcp_tool",
        truncatedCallInput,
        "Committed",
        JSON.stringify({
          ok: true,
          status: "committed",
          preview: { path: "/projects/pitchfork/desktop.md" },
          gitCommit: "abcdef1234567890",
        }),
        true,
      ),
    ).toBeUndefined();

    // Nested Arguments.ToolName without a top-level ToolName must NOT unwrap or produce thread linkage.
    const nestedOnlyInput = {
      Arguments: { ToolName: "thread_fork", title: "Wrong fork" },
    };
    expect(resolveCanonicalToolName("call_mcp_tool", nestedOnlyInput)).toBe("call_mcp_tool");
    expect(
      extractToolLinkage(
        "call_mcp_tool",
        nestedOnlyInput,
        "Started",
        JSON.stringify({ ok: true, thread: { id: "thr_wrong" } }),
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "call_mcp_tool",
        JSON.stringify(nestedOnlyInput),
        "Started",
        JSON.stringify({ ok: true, thread: { id: "thr_wrong" } }),
        true,
      ),
    ).toBeUndefined();

    // Failed wiki_propose / lint_failed must never attach bogus linkage.
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Lint failed",
        JSON.stringify({
          status: "lint_failed",
          preview: { path: "/projects/pitchfork/desktop.md" },
        }),
      ),
    ).toBeUndefined();

    const failedTrace = [
      {
        kind: "tool_call",
        callId: "f1",
        tool: "thread_fork",
        input: { title: "Bad fork" },
        ts: "2027-01-02T14:00:00.000Z",
      },
      {
        kind: "tool_result",
        callId: "f1",
        tool: "thread_fork",
        ok: false,
        summary: "Duplicate of thr_01OTHERTHREAD",
        output: "Cannot fork; already running thr_01OTHERTHREAD",
        ts: "2027-01-02T14:00:00.100Z",
      },
    ];
    expect(extractCompactToolCallsFromEvents(failedTrace)[0]?.threadId).toBeUndefined();

    // Direct extractToolLinkage must strictly fail closed on missing ok, statusless wiki commits,
    // unknown statuses, lint_failed, and truncated JSON containing success markers.
    expect(
      extractToolLinkage(
        "thread_fork",
        { title: "Bad fork" },
        "Error referencing thr_01OTHERTHREAD",
        JSON.stringify({ ok: true, thread: { id: "thr_01OTHERTHREAD" } }),
        false,
      ),
    ).toBeUndefined();
    // (a) Missing ok argument or missing parsed.ok === true
    expect(
      extractToolLinkage(
        "thread_fork",
        { title: "Fork missing ok arg" },
        "Started",
        JSON.stringify({ ok: true, thread: { id: "thr_01NOOKARG1234" } }),
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "thread_fork",
        { title: "Fork missing parsed ok" },
        "Started",
        JSON.stringify({ thread: { id: "thr_01NOPARSEDOK12" } }),
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Committed",
        JSON.stringify({
          status: "committed",
          preview: { path: "/projects/pitchfork/desktop.md" },
          gitCommit: "abcdef1234567890",
        }),
        true,
      ),
    ).toBeUndefined();
    // Missing ev.ok in persisted tool_result events must not link or report ok: true
    const missingOkEvents = [
      {
        kind: "tool_call",
        callId: "m1",
        tool: "thread_fork",
        input: { title: "Missing ok" },
        ts: "2027-01-02T14:00:00.000Z",
      },
      {
        kind: "tool_result",
        callId: "m1",
        tool: "thread_fork",
        summary: "Started",
        output: JSON.stringify({ ok: true, thread: { id: "thr_01MISSINGEVOK" } }),
        ts: "2027-01-02T14:00:00.100Z",
      },
    ];
    const missingOkCompact = extractCompactToolCallsFromEvents(missingOkEvents);
    expect(missingOkCompact[0]?.ok).toBe(false);
    expect(missingOkCompact[0]?.threadId).toBeUndefined();
    // (b) Statusless or unknown-status wiki_propose commit
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Updated",
        JSON.stringify({
          ok: true,
          preview: { path: "/projects/pitchfork/desktop.md" },
          gitCommit: "abcdef1234567890",
        }),
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Updated",
        JSON.stringify({
          ok: true,
          status: "queued",
          preview: { path: "/projects/pitchfork/desktop.md" },
          gitCommit: "abcdef1234567890",
        }),
        true,
      ),
    ).toBeUndefined();
    // (c) Truncated JSON containing "ok":true / "status":"committed" / lint_failed
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Committed",
        '{"ok":true,"status":"committed","gitCommit":"abcdef1234567890","preview":{"path":"/projects/pitchfork/desktop.md"',
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "thread_fork",
        { title: "Truncated fork" },
        "Started",
        '{"ok":true,"thread":{"id":"thr_01TRUNCATED123"',
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Lint failed",
        '{"status":"lint_failed","preview":{"path":"/projects/pitchfork/desktop.md"',
        true,
      ),
    ).toBeUndefined();
    expect(
      extractToolLinkage(
        "wiki_propose",
        { path: "/projects/pitchfork/desktop.md" },
        "Partial response",
        '{"preview":{"path":"/projects/pitchfork/desktop.md"',
        true,
      ),
    ).toBeUndefined();
  });
});
