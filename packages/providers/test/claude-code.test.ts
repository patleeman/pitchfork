import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalEvent, SegmentConfig } from "@pitchfork/core";
import { newSegmentId } from "@pitchfork/core";
import {
  buildClaudeCodeTurnArgs,
  buildClaudeMcpConfigContent,
  buildEmptyClaudeMcpConfigContent,
  ClaudeCodeProviderAdapter,
  createClaudeTranslatorState,
  isSafeNativeSessionId,
  mapClaudeEffort,
  mapClaudePermissionMode,
  translateClaudeCodeLine,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
function makeDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-claude-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
function baseConfig(): SegmentConfig {
  return {
    ownerId: "main",
    segmentId: newSegmentId(),
    role: "supervisor",
    systemInstructions: "Be brief.",
    mcpServer: { name: "pitchfork", url: "http://127.0.0.1:4770/mcp", bearerToken: "fk_test" },
    options: {},
  };
}
async function collect(
  adapter: ClaudeCodeProviderAdapter,
  seg: Awaited<ReturnType<ClaudeCodeProviderAdapter["startSegment"]>>,
  text = "hello",
): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = [];
  for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text })) out.push(ev);
  return out;
}
function writeFakeClaude(dir: string): string {
  const p = path.join(dir, "fake-claude.mjs");
  fs.writeFileSync(
    p,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_RECORD) fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ argv: args }));
if (args.includes("--version")) { console.log("2.0.0 (fake)"); process.exit(0); }
if (process.env.FAKE_CLAUDE_MODE === "auth") { console.error("Not logged in. Run \`claude login\`."); process.exit(1); }
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => { setTimeout(() => {
  const ri = args.indexOf("--resume");
  const sid = ri >= 0 ? args[ri + 1] : "claude_ses_1";
  const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  w({ type: "system", subtype: "init", session_id: sid, model: "opus" });
  w({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
  w({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "thinking..." } } });
  w({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "world" } } });
  w({ type: "assistant", message: { content: [{ type: "text", text: "Hello world" }, { type: "thinking", thinking: "thinking..." }, { type: "tool_use", id: "tc_1", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 10, output_tokens: 2 } } });
  w({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tc_1", content: "file1\\n" }] } });
  w({ type: "result", subtype: "success", session_id: sid, result: "Hello world", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 } });
}, 100); });
`,
    "utf8",
  );
  return p;
}
function wrapper(dir: string, script: string): string {
  const w = path.join(dir, "fake-claude");
  fs.writeFileSync(w, `#!/bin/sh\nexec ${process.execPath} ${script} "$@"\n`, "utf8");
  fs.chmodSync(w, 0o755);
  return w;
}

describe("Claude Code adapter", () => {
  it("maps permission modes and effort; read-only uses strict tool allowlist + strict MCP", () => {
    expect(mapClaudePermissionMode("full")).toBe("bypassPermissions");
    expect(mapClaudePermissionMode("accept-edits")).toBe("acceptEdits");
    expect(mapClaudePermissionMode("auto")).toBe("auto");
    expect(mapClaudePermissionMode("ask")).toBe("default");
    expect(mapClaudeEffort("high")).toBe("high");
    expect(mapClaudeEffort("ultra")).toBeUndefined();
    const ro = buildClaudeCodeTurnArgs({
      readOnlyReflection: true,
      mcpConfigPath: "/tmp/mcp.json",
    });
    expect(ro).toContain("--include-partial-messages");
    expect(ro).toContain("--tools");
    expect(ro[ro.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(ro).not.toContain("--disallowedTools");
    expect(ro).toContain("--strict-mcp-config");
    const normal = buildClaudeCodeTurnArgs({
      model: "opus",
      permissionMode: "full",
      mcpConfigPath: "/tmp/mcp.json",
    });
    expect(normal).toContain("--strict-mcp-config");
    expect(JSON.parse(buildEmptyClaudeMcpConfigContent())).toEqual({ mcpServers: {} });
    expect(
      JSON.parse(buildClaudeMcpConfigContent(baseConfig().mcpServer)).mcpServers.pitchfork.url,
    ).toBe("http://127.0.0.1:4770/mcp");
  });

  it("deduplicates text and thinking independently (streamed thinking does not drop full text)", () => {
    const state = createClaudeTranslatorState();
    translateClaudeCodeLine(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "T" } },
      }),
      state,
    );
    const assistant = translateClaudeCodeLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "FULL" },
            { type: "thinking", thinking: "T" },
          ],
        },
      }),
      state,
    );
    // Full text survives (no text delta yet); full thinking deduped.
    expect(assistant.events).toEqual([{ kind: "text_delta", text: "FULL" }]);
    const state2 = createClaudeTranslatorState();
    translateClaudeCodeLine(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "S" } },
      }),
      state2,
    );
    const a2 = translateClaudeCodeLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "S" },
            { type: "thinking", thinking: "FULL-THINK" },
          ],
        },
      }),
      state2,
    );
    expect(a2.events).toEqual([{ kind: "thinking_delta", text: "FULL-THINK" }]);
    // No post-hoc approval cards ever.
    const tool = translateClaudeCodeLine(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tc_1", name: "Bash", input: {} }] },
      }),
      state2,
      { permissionMode: "ask" },
    );
    expect(tool.events.map((e) => e.kind)).toEqual(["tool_call"]);
  });

  it("validates session ids and never overwrites a resumed session", () => {
    expect(isSafeNativeSessionId("abc-123_X")).toBe(true);
    expect(isSafeNativeSessionId("")).toBe(false);
    expect(isSafeNativeSessionId("bad id;rm")).toBe(false);
    const state = createClaudeTranslatorState("resumed_1");
    const out = translateClaudeCodeLine(
      JSON.stringify({ type: "system", subtype: "init", session_id: "other_9" }),
      state,
    );
    expect(out.events).toEqual([]);
    expect(state.sessionId).toBe("resumed_1");
  });

  it("streams a full turn via fake CLI; prompt on stdin not argv; MCP file removed after turn", async () => {
    const dir = makeDir();
    const record = path.join(dir, "argv.json");
    process.env.FAKE_CLAUDE_RECORD = record;
    try {
      const a = new ClaudeCodeProviderAdapter({ executable: wrapper(dir, writeFakeClaude(dir)) });
      const seg = await a.startSegment(baseConfig());
      const events = await collect(a, seg, "hello-prompt-secret");
      expect(events.map((e) => e.kind)).toContain("session_bound");
      expect(
        events
          .filter((e) => e.kind === "text_delta")
          .map((e) => (e as { text: string }).text)
          .join(""),
      ).toBe("Hello world");
      expect(events.some((e) => e.kind === "tool_call")).toBe(true);
      expect(events.some((e) => e.kind === "tool_result")).toBe(true);
      expect(events.some((e) => e.kind === "usage")).toBe(true);
      expect(events.at(-1)).toEqual({
        kind: "turn_completed",
        status: "completed",
        finalText: "Hello world",
      });
      const argv = JSON.parse(fs.readFileSync(record, "utf8")).argv as string[];
      expect(argv.join(" ")).not.toContain("hello-prompt-secret");
      const mcpIdx = argv.indexOf("--mcp-config");
      expect(argv[mcpIdx + 1]).toBeDefined();
      expect(fs.existsSync(argv[mcpIdx + 1])).toBe(false); // per-turn cleanup
      expect((await a.health()).status).toBe("ready");
      await a.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_CLAUDE_RECORD;
    }
  }, 15_000);

  it("auth failure surfaces error/failed; missing binary reported", async () => {
    expect(
      (
        await new ClaudeCodeProviderAdapter({
          executable: "definitely-not-a-real-claude-bin-xyz",
        }).health()
      ).status,
    ).toBe("missing_executable");
    const dir = makeDir();
    process.env.FAKE_CLAUDE_MODE = "auth";
    try {
      const a = new ClaudeCodeProviderAdapter({ executable: wrapper(dir, writeFakeClaude(dir)) });
      const seg = await a.startSegment(baseConfig());
      const events = await collect(a, seg);
      expect(events.some((e) => e.kind === "error")).toBe(true);
      expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });
      await a.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_CLAUDE_MODE;
    }
  }, 15_000);

  it("interrupt after first event reports interrupted; overlapping prior turn close does not break turn 2 and cleans up MCP configs", async () => {
    const dir = makeDir();
    const script = path.join(dir, "fake-overlap.mjs");
    const logPath = path.join(dir, "turns.jsonl");
    const closeT1File = path.join(dir, "close-t1");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const mcpIdx = args.indexOf("--mcp-config");
const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : "";
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const label = input.trim();
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ label, pid: process.pid, mcpPath }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_overlap_1", model: "opus" }) + "\\n");
  if (label === "follow-up") {
    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello world" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "claude_overlap_1", result: "Hello world" }) + "\\n");
    process.exit(0);
  }
  const timer = setInterval(() => {
    if (label === "turn1" && fs.existsSync(${JSON.stringify(closeT1File)})) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 15);
  process.on("SIGINT", () => {
    clearInterval(timer);
    process.exit(130);
  });
});
`,
      "utf8",
    );
    const readTurns = () =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { label: string; pid: number; mcpPath: string })
        : [];
    const waitFor = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const a = new ClaudeCodeProviderAdapter({ executable: wrapper(dir, script) });
    const seg = await a.startSegment(baseConfig());
    const it1 = a.sendTurn(seg, { clientRequestId: "r1", text: "turn1" })[Symbol.asyncIterator]();
    expect((await it1.next()).done).toBe(false);
    await waitFor(() => readTurns().some((t) => t.label === "turn1"), "turn1 launch");
    const t1 = readTurns().find((t) => t.label === "turn1")!;
    expect(isAlive(t1.pid)).toBe(true);
    expect(fs.existsSync(t1.mcpPath)).toBe(true);

    // Start turn 2 while turn 1's process is still alive (true overlap).
    const it2 = a.sendTurn(seg, { clientRequestId: "r2", text: "turn2" })[Symbol.asyncIterator]();
    expect((await it2.next()).done).toBe(false);
    await waitFor(() => readTurns().some((t) => t.label === "turn2"), "turn2 launch");
    const t2 = readTurns().find((t) => t.label === "turn2")!;
    expect(isAlive(t1.pid)).toBe(true);
    expect(isAlive(t2.pid)).toBe(true);
    expect(t2.mcpPath).not.toBe(t1.mcpPath);

    // Close turn 1 while turn 2 is active. Turn 1's mcp.json must be cleaned up,
    // turn 1's iterator must finish without hanging, and turn 2 must remain active and interruptible.
    fs.writeFileSync(closeT1File, "1", "utf8");
    await waitFor(() => !isAlive(t1.pid), "turn1 exit");
    await waitFor(() => !fs.existsSync(t1.mcpPath), "turn1 mcp cleanup");
    const rest1: CanonicalEvent[] = [];
    for (;;) {
      const n = await it1.next();
      if (n.done) break;
      rest1.push(n.value);
    }
    expect(rest1.at(-1)).toEqual({ kind: "turn_completed", status: "completed" });
    expect(isAlive(t2.pid)).toBe(true);
    expect(fs.existsSync(t2.mcpPath)).toBe(true);

    await a.interruptTurn(seg);
    const rest2: CanonicalEvent[] = [];
    for (;;) {
      const n = await it2.next();
      if (n.done) break;
      rest2.push(n.value);
    }
    expect(rest2.at(-1)).toEqual(
      expect.objectContaining({ kind: "turn_completed", status: "interrupted" }),
    );
    await waitFor(() => !fs.existsSync(t2.mcpPath), "turn2 mcp cleanup");

    // Next turn on same segment still works (close of prior process did not null the ref).
    const followUp = await collect(a, seg, "follow-up");
    expect(followUp.at(-1)).toEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "Hello world",
    });
    await a.stopSegment(seg, "release");
  }, 15_000);

  it("stopSegment deletes credential-bearing mcp.json even after clearing active process ref", async () => {
    const dir = makeDir();
    const script = path.join(dir, "fake-hold.mjs");
    const infoPath = path.join(dir, "info.json");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const mcpIdx = args.indexOf("--mcp-config");
const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : "";
fs.writeFileSync(${JSON.stringify(infoPath)}, JSON.stringify({ mcpPath, pid: process.pid }));
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_stop_1", model: "opus" }) + "\\n");
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 60));
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const a = new ClaudeCodeProviderAdapter({ executable: wrapper(dir, script) });
    const seg = await a.startSegment(baseConfig());
    const it = a.sendTurn(seg, { clientRequestId: "r1", text: "hold" })[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(false);
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(infoPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const info = JSON.parse(fs.readFileSync(infoPath, "utf8")) as { mcpPath: string; pid: number };
    expect(fs.existsSync(info.mcpPath)).toBe(true);
    expect(fs.readFileSync(info.mcpPath, "utf8")).toContain("fk_test");

    await a.stopSegment(seg, "release");
    expect(fs.existsSync(info.mcpPath)).toBe(false);
    expect(fs.existsSync(path.dirname(info.mcpPath))).toBe(false);
    // Drain closed stream and confirm temp dir stays gone after delayed child exit.
    for (;;) {
      const n = await it.next();
      if (n.done) break;
    }
    await new Promise((r) => setTimeout(r, 120));
    expect(fs.existsSync(path.dirname(info.mcpPath))).toBe(false);
  }, 15_000);
});
