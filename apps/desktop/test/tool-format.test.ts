import { describe, expect, it } from "vitest";
import {
  extractHumanSummaryFromRaw,
  extractMcpInnerToolName,
  extractToolSubject,
  formatToolCallDisplay,
  humanizeTool,
  looksLikeRawEntityId,
  sanitizeToolSubject,
  stripToolPrefixes,
  summarizeToolRun,
  type ToolEntityLookup,
} from "../src/lib/tool-format";

const LOOKUP: ToolEntityLookup = {
  threads: {
    thr_01MAX2S3000000000000000001: { title: "Rebuild Desktop with Phase 3 redesign" },
  },
  pages: {
    pg_01MAX9ABCD1234EFGH5678JKLM: { title: "Desktop Redesign Plan" },
  },
  designs: {
    dsn_01MAX9WXYZ1234QRST5678UVWX: { title: "Chat Tool Disclosure Sheet" },
  },
  topics: [{ id: "top_01MAS3K2000000000000000002", title: "Pitchfork Desktop & Mobile" }],
};

describe("tool-format", () => {
  it("strips provider and MCP prefixes", () => {
    expect(stripToolPrefixes("mcp_pitchfork_pitchfork_thread_fork")).toBe("thread_fork");
    expect(stripToolPrefixes("mcp__github__search_prs")).toBe("search_prs");
    expect(stripToolPrefixes("mcp_github_list_issues")).toBe("list_issues");
    expect(stripToolPrefixes("default_api:read_file")).toBe("read_file");
    expect(stripToolPrefixes("read_file")).toBe("read_file");
  });

  it("humanizes tool names into crisp verb labels with category keys", () => {
    expect(humanizeTool("thread_fork")).toEqual({ label: "Started worker", category: "worker" });
    expect(humanizeTool("thread_read")).toEqual({
      label: "Inspected worker",
      category: "worker",
    });
    expect(humanizeTool("thread_land")).toEqual({ label: "Landed worker", category: "worker" });
    expect(humanizeTool("thread_list")).toEqual({ label: "Checked workers", category: "worker" });
    expect(humanizeTool("topics_upsert")).toEqual({ label: "Updated topic", category: "topic" });
    expect(humanizeTool("topics_close")).toEqual({ label: "Closed topic", category: "topic" });
    expect(humanizeTool("topics_list")).toEqual({ label: "Checked topics", category: "topic" });
    expect(humanizeTool("pages_create")).toEqual({ label: "Created page", category: "page" });
    expect(humanizeTool("pages_edit")).toEqual({ label: "Edited page", category: "page" });
    expect(humanizeTool("pages_read")).toEqual({ label: "Read page", category: "page" });
    expect(humanizeTool("designs_create")).toEqual({ label: "Created design", category: "design" });
    expect(humanizeTool("designs_write_screen")).toEqual({
      label: "Updated design",
      category: "design",
    });
    expect(humanizeTool("designs_read")).toEqual({ label: "Read design", category: "design" });
    expect(humanizeTool("workbench_open")).toEqual({
      label: "Opened in Workbench",
      category: "tool",
    });
    expect(humanizeTool("workbench_state")).toEqual({
      label: "Checked Workbench",
      category: "tool",
    });
    expect(humanizeTool("ledger_read")).toEqual({ label: "Read ledger", category: "read" });
    expect(humanizeTool("inbox_list")).toEqual({ label: "Checked inbox", category: "read" });
    expect(humanizeTool("inbox_resolve")).toEqual({ label: "Resolved inbox", category: "tool" });
    expect(humanizeTool("host_exec")).toEqual({ label: "Ran on host", category: "shell" });
    expect(humanizeTool("wiki_propose")).toEqual({ label: "Updated wiki", category: "wiki" });
    expect(humanizeTool("read_file")).toEqual({ label: "Read", category: "read" });
    expect(humanizeTool("edit_file")).toEqual({ label: "Edited", category: "edit" });
    expect(humanizeTool("run_command")).toEqual({ label: "Ran", category: "shell" });
    // Prefixed names humanize identically.
    expect(humanizeTool("mcp_pitchfork_pitchfork_thread_fork").label).toBe("Started worker");
    expect(humanizeTool("mcp_pitchfork_pitchfork_topics_upsert").label).toBe("Updated topic");
    expect(humanizeTool("default_api:read_file").label).toBe("Read");
  });

  it("detects raw entity IDs without matching normal tool names", () => {
    expect(looksLikeRawEntityId("thr_01MAX2S3000000000000000001")).toBe(true);
    expect(looksLikeRawEntityId("pg_01MAX9ABCD1234EFGH5678JKLM")).toBe(true);
    expect(looksLikeRawEntityId("dsn_01MAX9WXYZ1234QRST5678UVWX")).toBe(true);
    expect(looksLikeRawEntityId("top_01MAS3K2000000000000000002")).toBe(true);
    expect(looksLikeRawEntityId("ent_01MAS3K2000000000000000002")).toBe(true);
    expect(looksLikeRawEntityId("inb_01MAS3K2XYEYDDCJV7J2GDWJGS")).toBe(true);
    expect(looksLikeRawEntityId("thread_read")).toBe(false);
    expect(looksLikeRawEntityId("topics_upsert")).toBe(false);
    expect(looksLikeRawEntityId("Pitchfork Desktop & Mobile")).toBe(false);
  });

  it("never leaks truncated raw JSON in extractHumanSummaryFromRaw or sanitizeToolSubject", () => {
    const truncatedThread =
      '{"threadId":"thr_01MAX2S3000000000000000001","external":false,"thread":{"id":"thr_01';
    const truncatedLand =
      '{"thread":{"id":"thr_01MAX2S3000000000000000001","parentId":"main","rootAncestorId';
    const truncatedTopic =
      '{"topic":{"id":"top_01MAS3K2000000000000000002","title":"Pitchfork Desktop & Mobile","s';
    const truncatedArray = '[{"id":"thr_01MAX2S3000000000000000001","title":"Audit layout';

    expect(extractHumanSummaryFromRaw(truncatedThread)).toBeUndefined();
    expect(extractHumanSummaryFromRaw(truncatedLand)).toBeUndefined();
    expect(extractHumanSummaryFromRaw(truncatedTopic)).toBe("Pitchfork Desktop & Mobile");
    expect(
      extractHumanSummaryFromRaw(truncatedTopic, { knownTitle: "Pitchfork Desktop & Mobile" }),
    ).toBeUndefined();
    expect(extractHumanSummaryFromRaw(truncatedArray)).toBeUndefined();
    expect(sanitizeToolSubject(truncatedThread)).toBe("");
    expect(sanitizeToolSubject('[{"id":"thr_123"}]')).toBe("");
    expect(sanitizeToolSubject("thr_01MAX2S3000000000000000001")).toBe("");
  });

  it("extracts useful human fields from valid and truncated JSON", () => {
    expect(
      extractHumanSummaryFromRaw('{"status":"ready_to_land","summary":"All tests passed"}'),
    ).toBe("All tests passed");
    expect(extractHumanSummaryFromRaw('{"status":"ready_to_land","id":"thr_123')).toBe(
      "ready to land",
    );
    expect(extractHumanSummaryFromRaw('{"error":"Timed out waiting for daemon","code":504')).toBe(
      "Timed out waiting for daemon",
    );
    expect(extractHumanSummaryFromRaw('{"status":"ok","external":false}')).toBeUndefined();
    expect(extractHumanSummaryFromRaw('{"path":"apps/desktop/src/lib/tool-format.ts"')).toBe(
      "apps/desktop/src/lib/tool-format.ts",
    );
    expect(extractHumanSummaryFromRaw("Read 42 lines")).toBe("Read 42 lines");
    expect(extractHumanSummaryFromRaw("thr_01MAX2S3000000000000000001")).toBeUndefined();
  });

  it("formats live screenshot tool rows with crisp verbs, resolved titles, and links", () => {
    expect(
      formatToolCallDisplay(
        {
          name: "thread_read",
          label: "thr_01MAX2S3000000000000000001",
          summary:
            '{"threadId":"thr_01MAX2S3000000000000000001","external":false,"thread":{"id":"thr_01',
          ok: true,
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Inspected worker",
      category: "worker",
      subject: "Rebuild Desktop with Phase 3 redesign",
      link: { kind: "thread", id: "thr_01MAX2S3000000000000000001" },
      failed: false,
    });

    expect(
      formatToolCallDisplay(
        {
          name: "thread_land",
          label: "thr_01MAX2S3000000000000000001",
          summary:
            '{"thread":{"id":"thr_01MAX2S3000000000000000001","parentId":"main","rootAncestorId',
          ok: true,
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Landed worker",
      category: "worker",
      subject: "Rebuild Desktop with Phase 3 redesign",
      link: { kind: "thread", id: "thr_01MAX2S3000000000000000001" },
      failed: false,
    });

    expect(
      formatToolCallDisplay(
        {
          name: "topics_upsert",
          label: "Pitchfork Desktop & Mobile",
          summary:
            '{"topic":{"id":"top_01MAS3K2000000000000000002","title":"Pitchfork Desktop & Mobile","s',
          ok: true,
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Updated topic",
      category: "topic",
      subject: "Pitchfork Desktop & Mobile",
      link: { kind: "topic", id: "top_01MAS3K2000000000000000002" },
      failed: false,
    });
  });

  it("resolves pg_, dsn_, top_, and thr_ IDs and falls back cleanly when lookup misses", () => {
    expect(
      formatToolCallDisplay(
        { name: "pages_edit", label: "pg_01MAX9ABCD1234EFGH5678JKLM", ok: true },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Edited page",
      category: "page",
      subject: "Desktop Redesign Plan",
      link: { kind: "page", id: "pg_01MAX9ABCD1234EFGH5678JKLM" },
      failed: false,
    });

    expect(
      formatToolCallDisplay(
        { name: "designs_write_screen", label: "dsn_01MAX9WXYZ1234QRST5678UVWX", ok: true },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Updated design",
      category: "design",
      subject: "Chat Tool Disclosure Sheet",
      link: { kind: "design", id: "dsn_01MAX9WXYZ1234QRST5678UVWX" },
      failed: false,
    });

    // Misses lookup, extracts title from truncated JSON.
    expect(
      formatToolCallDisplay({
        name: "topics_upsert",
        label: "top_01UNKNOWN0000000000000000",
        summary: '{"topic":{"id":"top_01UNKNOWN0000000000000000","title":"Mobile Pairing","s',
        ok: true,
      }),
    ).toEqual({
      verb: "Updated topic",
      category: "topic",
      subject: "Mobile Pairing",
      link: { kind: "topic", id: "top_01UNKNOWN0000000000000000" },
      failed: false,
    });

    // Misses lookup and JSON has no title -> omits raw ULID and raw JSON completely.
    expect(
      formatToolCallDisplay({
        name: "thread_read",
        label: "thr_01UNKNOWN0000000000000000",
        summary: '{"threadId":"thr_01UNKNOWN0000000000000000","external":false}',
        ok: true,
      }),
    ).toEqual({
      verb: "Inspected worker",
      category: "worker",
      link: { kind: "thread", id: "thr_01UNKNOWN0000000000000000" },
      failed: false,
    });
  });

  it("extracts title from JSON input/output for live calls before results arrive", () => {
    expect(
      formatToolCallDisplay(
        {
          name: "mcp_pitchfork_pitchfork_thread_read",
          input: { thread_id: "thr_01MAX2S3000000000000000001" },
          status: "pending",
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Inspected worker",
      category: "worker",
      subject: "Rebuild Desktop with Phase 3 redesign",
      link: { kind: "thread", id: "thr_01MAX2S3000000000000000001" },
      failed: false,
    });
  });

  it("keeps non-ID human label as subject alongside verb and surfaces short status detail", () => {
    expect(
      formatToolCallDisplay(
        {
          name: "thread_read",
          label: "thr_01MAX2S3000000000000000001",
          summary: '{"status":"ready_to_land","thread":{"id":"thr_01MAX2S3000000000000000001"}}',
          ok: true,
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Inspected worker",
      category: "worker",
      subject: "Rebuild Desktop with Phase 3 redesign",
      detail: "ready to land",
      link: { kind: "thread", id: "thr_01MAX2S3000000000000000001" },
      failed: false,
    });

    expect(formatToolCallDisplay({ name: "read", label: "Reading server.ts", ok: true })).toEqual({
      verb: "Read",
      category: "read",
      subject: "Reading server.ts",
      failed: false,
    });
  });

  it("extracts human subjects from JSON input and output", () => {
    expect(extractToolSubject({ path: "src/lib/timeline.ts" })).toBe("src/lib/timeline.ts");
    expect(extractToolSubject({ title: "Fix scrolling" })).toBe("Fix scrolling");
    expect(extractToolSubject({ command: "pnpm test" }, '{"summary":"42 lines"}')).toBe("42 lines");
    // Never dump raw id-only payloads as subjects.
    expect(extractToolSubject({ thread: { id: "thr_123" } })).toBeUndefined();
    expect(extractToolSubject(undefined, '{"thread":{"id":"thr_123"}}')).toBeUndefined();
  });

  it("never duplicates 'error error' in subjects", () => {
    expect(extractToolSubject(undefined, '{"summary":"error error: boom"}')).toBe("error: boom");
    expect(extractToolSubject({ summary: "error error" })).toBe("error");
  });

  it("summarizes tool runs with specific worker verbs and omits sub-500ms '0s'", () => {
    const tools = [
      { tool: "read_file" },
      { tool: "read_file" },
      { tool: "read_file" },
      { tool: "read_file" },
      { tool: "run_command" },
    ];
    expect(summarizeToolRun(tools, 1800)).toBe("Read 4 files, ran 1 command · 1.8s");
    expect(summarizeToolRun([{ tool: "read_file" }])).toBe("Read 1 file");
    expect(summarizeToolRun([{ tool: "read_file" }], 0)).toBe("Read 1 file");
    expect(summarizeToolRun([{ tool: "read_file" }], 499)).toBe("Read 1 file");
    expect(summarizeToolRun([{ tool: "read_file" }], 500)).toBe("Read 1 file · 0.5s");
    expect(summarizeToolRun([{ tool: "thread_fork" }, { tool: "wiki_propose" }])).toBe(
      "Started 1 worker, updated 1 wiki page",
    );
    expect(
      summarizeToolRun([
        { name: "thread_read" },
        { name: "thread_land" },
        { name: "topics_upsert" },
      ]),
    ).toBe("Inspected 1 worker, landed 1 worker, updated 1 topic");
    expect(summarizeToolRun([{ name: "thread_list" }])).toBe("Checked workers");
    expect(summarizeToolRun([{ name: "pages_create" }])).toBe("Created 1 page");
    expect(summarizeToolRun([{ name: "designs_write_screen" }])).toBe("Updated 1 design");
    expect(summarizeToolRun([{ name: "topics_close" }])).toBe("Closed 1 topic");
    // Durations sum from individual entries when no explicit total is given.
    expect(
      summarizeToolRun([
        { tool: "read_file", durationMs: 800 },
        { tool: "run_command", durationMs: 1000 },
      ]),
    ).toBe("Read 1 file, ran 1 command · 1.8s");
  });

  it("humanizes call_mcp_tool cleanly and resolves inner MCP tool names", () => {
    expect(humanizeTool("call_mcp_tool")).toEqual({ label: "Used tool", category: "tool" });
    expect(humanizeTool("default_api:call_mcp_tool")).toEqual({
      label: "Used tool",
      category: "tool",
    });
    expect(
      extractMcpInnerToolName({ ServerName: "pitchfork_pitchfork", ToolName: "pages_edit" }),
    ).toBe("pages_edit");
    expect(extractMcpInnerToolName(undefined, "designs_write_screen")).toBe("designs_write_screen");

    // Resolves input.ToolName and Arguments entity links.
    expect(
      formatToolCallDisplay(
        {
          name: "call_mcp_tool",
          input: {
            ServerName: "pitchfork_pitchfork",
            ToolName: "designs_write_screen",
            Arguments: { design_id: "dsn_01MAX9WXYZ1234QRST5678UVWX" },
          },
          ok: true,
        },
        LOOKUP,
      ),
    ).toEqual({
      verb: "Updated design",
      category: "design",
      subject: "Chat Tool Disclosure Sheet",
      link: { kind: "design", id: "dsn_01MAX9WXYZ1234QRST5678UVWX" },
      failed: false,
    });

    // Resolves from truncated JSON string input.
    expect(
      formatToolCallDisplay({
        name: "default_api:call_mcp_tool",
        input: '{"ServerName":"pitchfork","ToolName":"ledger_read","Arguments":{"limi',
        ok: true,
      }),
    ).toEqual({
      verb: "Read ledger",
      category: "read",
      failed: false,
    });

    // Resolves inner tool name from label without echoing raw snake_case as subject.
    expect(
      formatToolCallDisplay({
        name: "call_mcp_tool",
        label: "topics_upsert",
        ok: true,
      }),
    ).toEqual({
      verb: "Updated topic",
      category: "topic",
      failed: false,
    });

    // Bare call_mcp_tool never renders literal "Call Mcp Tool".
    expect(formatToolCallDisplay({ name: "call_mcp_tool", ok: true })).toEqual({
      verb: "Used tool",
      category: "tool",
      failed: false,
    });
    expect(
      formatToolCallDisplay({ name: "call_mcp_tool", label: "Call Mcp Tool", ok: true }),
    ).toEqual({
      verb: "Used tool",
      category: "tool",
      failed: false,
    });

    // Tool run summaries also unwrap call_mcp_tool labels when available.
    expect(summarizeToolRun([{ name: "call_mcp_tool", label: "workbench_open" }])).toBe(
      "Opened in Workbench",
    );
    expect(summarizeToolRun([{ name: "call_mcp_tool" }])).toBe("Ran 1 tool");
  });
});
