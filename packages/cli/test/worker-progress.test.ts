import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearThreadLogTailCache,
  deriveWorkerProgress,
  loadDaemonConfig,
  readThreadLogTailEvents,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  ActiveTurnSnapshot,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  StatusBoardSnapshot,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

class StepwiseWorkerProvider implements ProviderAdapter {
  readonly #gates = new Map<string, () => void>();
  readonly #steps: CanonicalEvent[][];

  constructor(steps: CanonicalEvent[][]) {
    this.#steps = steps;
  }

  id(): string {
    return "mock";
  }

  capabilities(): ProviderCapabilities {
    return {
      nativeResume: true,
      streaming: true,
      thinkingDelta: false,
      toolStreaming: true,
      approvals: false,
      askUser: false,
      attachments: false,
      customMcp: false,
    };
  }

  async health() {
    return { status: "ok" as const };
  }

  async listModels() {
    return [{ id: "mock-model", label: "Mock Model" }];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: `seg_${Math.random().toString(36).slice(2, 10)}` as never,
      providerId: "mock",
      ownerId: config.ownerId,
      nativeSessionId: `nat_${Math.random().toString(36).slice(2, 10)}`,
    };
  }

  async resumeSegment(_nativeSessionId: string, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(segment: ActiveSegment, _input: TurnInput): AsyncIterable<CanonicalEvent> {
    if (segment.ownerId === "main") {
      yield { kind: "text_delta", text: "main ok" };
      yield { kind: "turn_completed", status: "completed", finalText: "main ok" };
      return;
    }

    for (let i = 0; i < this.#steps.length; i++) {
      for (const ev of this.#steps[i]!) {
        yield ev;
      }
      await new Promise<void>((resolve) => {
        this.#gates.set(`${segment.ownerId}:${i}`, resolve);
      });
    }

    const summary = "Implemented changes and verified tests.";
    yield { kind: "text_delta", text: summary };
    yield { kind: "turn_completed", status: "completed", finalText: summary };
  }

  async stopSegment(segment: ActiveSegment): Promise<void> {
    for (const [key, release] of this.#gates.entries()) {
      if (key.startsWith(`${segment.ownerId}:`)) {
        this.#gates.delete(key);
        release();
      }
    }
  }

  hasGate(ownerId: string, stepIndex: number): boolean {
    return this.#gates.has(`${ownerId}:${stepIndex}`);
  }

  advance(ownerId: string, stepIndex: number): void {
    const key = `${ownerId}:${stepIndex}`;
    const release = this.#gates.get(key);
    if (release) {
      this.#gates.delete(key);
      release();
    }
  }

  releaseAll(): void {
    for (const release of this.#gates.values()) release();
    this.#gates.clear();
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw lastErr ?? new Error("waitFor timed out");
}

afterEach(() => {
  clearThreadLogTailCache();
});

describe("deriveWorkerProgress", () => {
  it("returns empty progress for empty or non-actionable logs", () => {
    expect(deriveWorkerProgress([])).toEqual({});
    expect(
      deriveWorkerProgress([
        { kind: "message", actor: "supervisor", text: "Please fix the status board." },
        { kind: "thinking", text: "Let me plan my edits." },
      ]),
    ).toEqual({});
  });

  it("classifies researching tools and formats plain-English actions", () => {
    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "read_file", input: { Path: "/a/b/c/server.ts" } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading server.ts" });

    expect(
      deriveWorkerProgress([{ kind: "tool_call", tool: "grep", input: { query: "statusBoard" } }]),
    ).toEqual({ phase: "researching", currentAction: "Searching codebase" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "rg statusBoard src/" } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Searching code" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "list_dir",
          input: { DirectoryPath: "/workspace/packages/cli" },
        },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Browsing cli" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "ls -la packages/" } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Browsing files" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "run_command",
          input: { CommandLine: "head -n 40 /repo/packages/core/src/client.ts" },
        },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading client.ts" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "search_web", input: { query: "vitest coverage" } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Searching web" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "mcp_pitchfork_pitchfork_wiki_read",
          input: { path: "/projects/pitchfork/index.md" },
        },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading wiki" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "mcp__pitchfork__ledger_search", input: { query: "status" } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Searching ledger" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "mcp_pitchfork_pitchfork_ledger_read", input: { limit: 10 } },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading ledger" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "mcp_pitchfork_pitchfork_thread_read",
          input: { thread_id: "t1" },
        },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading thread" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "call_mcp_tool",
          input: {
            ServerName: "pitchfork_pitchfork",
            ToolName: "wiki_tree",
            Arguments: {},
          },
        },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading wiki" });
  });

  it("classifies building tools and formats plain-English actions", () => {
    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "edit_file",
          input: { Path: "/Users/dev/repo/apps/desktop/src/Composer.tsx" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Editing Composer.tsx" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "write_file",
          input: { file_path: "/a/b/Composer.tsx", content: "export {}" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Editing Composer.tsx" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "apply_patch",
          input: "*** Begin Patch\n*** Update File: packages/cli/src/status-board.ts\n@@\n",
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Editing status-board.ts" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "replace_file_content",
          input: { TargetFile: "/repo/packages/core/src/status-board.ts" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Editing status-board.ts" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "multi_replace_file_content",
          input: { TargetFile: "/repo/packages/cli/src/server.ts" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Editing server.ts" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "pnpm install" } },
      ]),
    ).toEqual({ phase: "building", currentAction: "Installing dependencies" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "mcp_pitchfork_pitchfork_pages_create",
          input: { title: "Spec" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Writing page" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "mcp__pitchfork__pages_edit", input: { id: "pg_1" } },
      ]),
    ).toEqual({ phase: "building", currentAction: "Writing page" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "mcp_pitchfork_pitchfork_wiki_propose",
          input: { path: "/a.md" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Updating wiki" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "mcp_pitchfork_pitchfork_designs_write_screen",
          input: { id: "des_1" },
        },
      ]),
    ).toEqual({ phase: "building", currentAction: "Updating design" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "designs_board_update", input: { id: "des_1" } },
      ]),
    ).toEqual({ phase: "building", currentAction: "Updating design" });
  });

  it("classifies testing commands and formats plain-English actions", () => {
    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "pnpm test" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running tests" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "bash", input: "npx vitest run packages/cli/test/foo.test.ts" },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running tests" });

    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "run_command",
          input: { CommandLine: "pnpm build && pnpm check" },
        },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running tests" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "shell", input: { cmd: "pytest tests/unit" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running tests" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "shell", input: { command: "cargo test --workspace" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running tests" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "pnpm build" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Building & typechecking" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "tsc --noEmit" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Building & typechecking" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "pnpm typecheck" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Building & typechecking" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "biome lint ." } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Running linter" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "npx playwright test" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Verifying UI screenshots" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "node scripts/qa.mjs" } },
      ]),
    ).toEqual({ phase: "testing", currentAction: "Verifying UI screenshots" });
  });

  it("classifies wrapping_up git commands and final assistant summary after edits/tests", () => {
    expect(
      deriveWorkerProgress([
        {
          kind: "tool_call",
          tool: "run_command",
          input: { CommandLine: 'git add -A && git commit -m "test: vitest fixture"' },
        },
      ]),
    ).toEqual({ phase: "wrapping_up", currentAction: "Committing changes" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "git status" } },
      ]),
    ).toEqual({ phase: "wrapping_up", currentAction: "Reviewing diff" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "git diff --stat" } },
      ]),
    ).toEqual({ phase: "wrapping_up", currentAction: "Reviewing diff" });

    expect(
      deriveWorkerProgress([
        { kind: "tool_call", tool: "run_command", input: { CommandLine: "git log -n 5" } },
      ]),
    ).toEqual({ phase: "wrapping_up", currentAction: "Reviewing git log" });

    // Assistant summary text AFTER edits/tests -> wrapping_up / Writing summary
    expect(
      deriveWorkerProgress([
        { kind: "tool_call", callId: "c1", tool: "edit_file", input: { Path: "/a/b/server.ts" } },
        { kind: "tool_result", callId: "c1", tool: "edit_file", ok: true, summary: "ok" },
        {
          kind: "tool_call",
          callId: "c2",
          tool: "run_command",
          input: { CommandLine: "pnpm test" },
        },
        { kind: "tool_result", callId: "c2", tool: "run_command", ok: true, summary: "passed" },
        { kind: "message", actor: "assistant", text: "Done! All tests pass." },
      ]),
    ).toEqual({ phase: "wrapping_up", currentAction: "Writing summary" });

    // Intermediate assistant note during pure research should NOT prematurely flip to wrapping_up
    expect(
      deriveWorkerProgress([
        { kind: "tool_call", callId: "c1", tool: "read_file", input: { Path: "/a/b/server.ts" } },
        { kind: "tool_result", callId: "c1", tool: "read_file", ok: true, summary: "ok" },
        { kind: "message", actor: "assistant", text: "Next I will inspect client.ts." },
      ]),
    ).toEqual({ phase: "researching", currentAction: "Reading server.ts" });
  });

  it("strips MCP prefixes and formats unknown tools cleanly without leaking raw JSON", () => {
    const unknownMcp = deriveWorkerProgress([
      {
        kind: "tool_call",
        tool: "mcp_pitchfork_pitchfork_board_post",
        input: { body: '{"raw":true,"nested":[1,2,3]}', topic: "handoff" },
      },
    ]);
    expect(unknownMcp.currentAction).toBe("Posting board");
    expect(unknownMcp.currentAction).not.toContain("mcp_");
    expect(unknownMcp.currentAction).not.toContain("{");

    const customMcp = deriveWorkerProgress([
      {
        kind: "tool_call",
        tool: "mcp__custom-server__sync_metrics",
        input: { payload: { a: 1, b: 2 } },
      },
    ]);
    expect(customMcp.currentAction).toBe("Syncing metrics");
    expect(customMcp.currentAction).not.toContain("mcp");
    expect(customMcp.currentAction).not.toContain("{");

    const nounOnly = deriveWorkerProgress([
      {
        kind: "tool_call",
        tool: "mcp_pitchfork_pitchfork_custom_widget",
        input: { complex: { json: [1, 2] } },
      },
    ]);
    expect(nounOnly.currentAction).toBe("Running custom widget");
    expect(nounOnly.currentAction).not.toContain("mcp_pitchfork");
    expect(nounOnly.currentAction).not.toContain("{");
  });

  it("incorporates live activeTurn pending tools and streaming summary text", () => {
    const activeTurnPending: ActiveTurnSnapshot = {
      ownerId: "thr_live" as never,
      provider: "mock",
      startedAt: new Date().toISOString(),
      streamingText: "",
      thinkingText: "",
      tools: [
        {
          callId: "c1",
          tool: "read_file",
          input: { Path: "/a/b/old.ts" },
          status: "success",
        },
        {
          callId: "c2",
          tool: "edit_file",
          input: { Path: "/a/b/Composer.tsx" },
          status: "pending",
        },
      ],
    };
    expect(deriveWorkerProgress([], activeTurnPending)).toEqual({
      phase: "building",
      currentAction: "Editing Composer.tsx",
    });

    const activeTurnSummarizing: ActiveTurnSnapshot = {
      ownerId: "thr_live" as never,
      provider: "mock",
      startedAt: new Date().toISOString(),
      streamingText: "All checks passed and changes are committed.",
      thinkingText: "",
      tools: [
        {
          callId: "c2",
          tool: "run_command",
          input: { CommandLine: "pnpm check" },
          status: "success",
        },
      ],
    };
    expect(deriveWorkerProgress([], activeTurnSummarizing)).toEqual({
      phase: "wrapping_up",
      currentAction: "Writing summary",
    });
  });
});

describe("readThreadLogTailEvents", () => {
  it("handles missing, empty, escaping, and large (>64KB) logs with mtime+size caching", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tail-"));
    try {
      // Missing log fallback
      expect(readThreadLogTailEvents(dataDir, "threads/2026/12/missing.jsonl")).toEqual([]);
      // Path traversal blocked
      expect(readThreadLogTailEvents(dataDir, "../outside.jsonl")).toEqual([]);

      const relPath = "threads/2026/12/thr_big.jsonl";
      const absPath = path.join(dataDir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });

      // Empty log fallback
      fs.writeFileSync(absPath, "");
      expect(readThreadLogTailEvents(dataDir, relPath)).toEqual([]);

      // Write > 64KB of early researching lines followed by a final testing line
      const filler = "x".repeat(1024);
      const lines: string[] = [];
      for (let i = 1; i <= 80; i++) {
        lines.push(
          JSON.stringify({
            seq: i,
            ts: "2026-12-26T00:00:00.000Z",
            kind: "tool_call",
            callId: `c_${i}`,
            tool: "read_file",
            input: { Path: `/repo/file_${i}.ts`, filler },
          }),
        );
      }
      lines.push(
        JSON.stringify({
          seq: 81,
          ts: "2026-12-26T00:01:00.000Z",
          kind: "tool_call",
          callId: "c_81",
          tool: "run_command",
          input: { CommandLine: "pnpm check" },
        }),
      );
      fs.writeFileSync(absPath, `${lines.join("\n")}\n`);
      expect(fs.statSync(absPath).size).toBeGreaterThan(64 * 1024);

      const tail1 = readThreadLogTailEvents(dataDir, relPath);
      expect(tail1.length).toBeGreaterThan(0);
      expect(tail1.length).toBeLessThan(81); // Only last ~32KB read
      expect(deriveWorkerProgress(tail1)).toEqual({
        phase: "testing",
        currentAction: "Running tests",
      });

      // Cache hit returns the exact same array reference when mtimeMs + size are unchanged
      const tail2 = readThreadLogTailEvents(dataDir, relPath);
      expect(tail2).toBe(tail1);

      // Appending a new event invalidates cache and updates progress
      fs.appendFileSync(
        absPath,
        `${JSON.stringify({
          seq: 82,
          ts: "2026-12-26T00:02:00.000Z",
          kind: "tool_call",
          callId: "c_82",
          tool: "run_command",
          input: { CommandLine: 'git commit -m "feat: progress"' },
        })}\n`,
      );
      const tail3 = readThreadLogTailEvents(dataDir, relPath);
      expect(tail3).not.toBe(tail1);
      expect(deriveWorkerProgress(tail3)).toEqual({
        phase: "wrapping_up",
        currentAction: "Committing changes",
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Status board live worker progress integration", () => {
  it("reports live phase and currentAction on GET /api/v1/status-board and emits status_board_updated", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-progress-daemon-"));
    const provider = new StepwiseWorkerProvider([
      [
        {
          kind: "tool_call",
          callId: "call_1",
          tool: "read_file",
          input: { Path: "/repo/packages/cli/src/server.ts" },
        },
      ],
      [
        { kind: "tool_result", callId: "call_1", tool: "read_file", ok: true, summary: "read" },
        {
          kind: "tool_call",
          callId: "call_2",
          tool: "edit_file",
          input: { Path: "/repo/packages/cli/src/status-board.ts" },
        },
      ],
      [
        { kind: "tool_result", callId: "call_2", tool: "edit_file", ok: true, summary: "edited" },
        {
          kind: "tool_call",
          callId: "call_3",
          tool: "run_command",
          input: { CommandLine: "pnpm test" },
        },
      ],
      [
        { kind: "tool_result", callId: "call_3", tool: "run_command", ok: true, summary: "ok" },
        {
          kind: "tool_call",
          callId: "call_4",
          tool: "run_command",
          input: { CommandLine: "git status" },
        },
      ],
    ]);
    const providers = new ProviderRegistry();
    providers.register(provider);
    const apiToken = "progress-test-token";
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = { Authorization: `Bearer ${apiToken}` };
    const ws = new WebSocket(`${daemon.baseUrl.replace(/^http/, "ws")}/api/ws?token=${apiToken}`);
    const wsEvents: Record<string, unknown>[] = [];
    ws.on("message", (raw) => {
      try {
        wsEvents.push(JSON.parse(String(raw)) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const worker = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Add status board worker progress",
          goal: "Derive live phase and action",
          role: "worker",
          prompt: "Implement worker progress",
          wikiPaths: ["/root.md"],
        },
      );

      const fetchRunning = async () => {
        const res = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
        expect(res.status).toBe(200);
        const board = (await res.json()) as StatusBoardSnapshot;
        return board.running.find((item) => item.threadId === worker.id);
      };

      // Step 0: researching (read_file)
      await waitFor(() => provider.hasGate(worker.id, 0));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));
      let item = await fetchRunning();
      expect(item?.phase).toBe("researching");
      expect(item?.currentAction).toBe("Reading server.ts");

      // Step 1: building (edit_file)
      wsEvents.length = 0;
      provider.advance(worker.id, 0);
      await waitFor(() => provider.hasGate(worker.id, 1));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));
      item = await fetchRunning();
      expect(item?.phase).toBe("building");
      expect(item?.currentAction).toBe("Editing status-board.ts");

      // Step 2: testing (run_command pnpm test)
      wsEvents.length = 0;
      provider.advance(worker.id, 1);
      await waitFor(() => provider.hasGate(worker.id, 2));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));
      item = await fetchRunning();
      expect(item?.phase).toBe("testing");
      expect(item?.currentAction).toBe("Running tests");

      // Step 3: wrapping_up (run_command git status)
      wsEvents.length = 0;
      provider.advance(worker.id, 2);
      await waitFor(() => provider.hasGate(worker.id, 3));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));
      item = await fetchRunning();
      expect(item?.phase).toBe("wrapping_up");
      expect(item?.currentAction).toBe("Reviewing diff");

      // Let worker finish cleanly
      provider.advance(worker.id, 3);
      await daemon.runtime.waitForThreads([worker.id], 5_000);
    } finally {
      provider.releaseAll();
      ws.close();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
