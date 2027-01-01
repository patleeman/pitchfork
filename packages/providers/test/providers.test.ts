import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalEvent } from "@pitchfork/core";
import { newSegmentId } from "@pitchfork/core";
import {
  buildAntigravityMcpConfig,
  buildAntigravityTurnArgs,
  buildCodexApprovalResponse,
  buildOpencodeConfigContent,
  createSshProviderSpec,
  isRetryableTransportError,
  NativeExternalSessionResolver,
  parseAntigravityModelsOutput,
  parseCodexModelList,
  parseOpencodeModelsOutput,
  parsePiModelsOutput,
  prepareAgyMcpPluginDir,
  RemoteProviderAdapter,
  StdioProviderAdapter,
  translateAntigravityLine,
  translateCodexNotification,
  translateOpencodeLine,
  translatePiRpcLine,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-providers-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@pitchfork/providers transport error classification", () => {
  it("classifies transient local engine crashes as retryable", () => {
    expect(
      isRetryableTransportError("mtp draft step: an illegal memory access was encountered"),
    ).toBe(true);
    expect(
      isRetryableTransportError(
        "the engine stopped unexpectedly (exit code 1): cuda launch failed: ... the next request restarts it",
      ),
    ).toBe(true);
    expect(isRetryableTransportError("hip error: invalid device function")).toBe(true);
    expect(isRetryableTransportError("cuda error: out of memory")).toBe(true);
    expect(isRetryableTransportError("upstream error: connection refused")).toBe(true);
    expect(isRetryableTransportError("socket hang up")).toBe(true);
    expect(isRetryableTransportError("connection reset by peer")).toBe(true);
  });

  it("classifies transient gateway and overload failures as retryable", () => {
    expect(isRetryableTransportError("HTTP 502 bad gateway")).toBe(true);
    expect(isRetryableTransportError("HTTP 503 service unavailable")).toBe(true);
    expect(isRetryableTransportError("HTTP 504 gateway timeout")).toBe(true);
    expect(isRetryableTransportError("429 rate limit exceeded")).toBe(true);
    expect(isRetryableTransportError("server overloaded, try again")).toBe(true);
    expect(isRetryableTransportError("request timeout")).toBe(true);
    expect(isRetryableTransportError("ECONNRESET")).toBe(true);
  });

  it("keeps genuine permanent errors non-retryable", () => {
    expect(isRetryableTransportError("invalid API key")).toBe(false);
    expect(isRetryableTransportError("HTTP 401 unauthorized")).toBe(false);
    expect(isRetryableTransportError("invalid model: gpt-9-turbo")).toBe(false);
    expect(isRetryableTransportError("model not found")).toBe(false);
    expect(isRetryableTransportError("authentication required")).toBe(false);
    expect(isRetryableTransportError("forbidden")).toBe(false);
  });

  it("does not let transient keywords resurrect permanent errors", () => {
    // A permanent auth/model error whose message mentions a restart keyword.
    expect(
      isRetryableTransportError(
        "invalid model: the engine stopped unexpectedly and the next request restarts it",
      ),
    ).toBe(false);
  });
});

describe("@pitchfork/providers dialect translators", () => {
  it("translates Pi RPC frames (deltas, tools, compaction, approvals, agent_end)", () => {
    const state = { accumulatedText: "" };

    const delta = translatePiRpcLine(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hello from Pi" },
      }),
      state,
    );
    expect(delta.events).toEqual([{ kind: "text_delta", text: "Hello from Pi" }]);

    const toolStart = translatePiRpcLine(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "tc_1",
        toolName: "bash",
        args: { cmd: "ls" },
      }),
      state,
    );
    expect(toolStart.events[0]?.kind).toBe("tool_call");

    const uiReq = translatePiRpcLine(
      JSON.stringify({
        type: "extension_ui_request",
        id: "ui_1",
        method: "confirm",
        title: "Approve edit?",
      }),
      state,
    );
    expect(uiReq.events[0]?.kind).toBe("interaction_requested");

    const compacted = translatePiRpcLine(JSON.stringify({ type: "compaction_end" }), state);
    expect(compacted.events).toEqual([{ kind: "native_compacted" }]);

    const end = translatePiRpcLine(
      JSON.stringify({
        type: "agent_end",
        messages: [
          {
            role: "assistant",
            stopReason: "stop",
            usage: { input: 100, output: 20, cacheRead: 50 },
          },
        ],
      }),
      state,
    );
    expect(end.turnDone).toBe(true);
    expect(end.events.map((e) => e.kind)).toEqual(["usage", "turn_completed"]);
  });

  it.each([
    { messages: [] },
    { messages: [{ role: "assistant" }] },
    { messages: [{ role: "assistant", stopReason: "length" }] },
    { messages: [{ role: "assistant", stopReason: "toolUse" }] },
    { messages: [{ role: "assistant", stopReason: "unknown" }] },
  ])("fails incomplete Pi agent_end with $messages", ({ messages }) => {
    const end = translatePiRpcLine(JSON.stringify({ type: "agent_end", messages }), {
      accumulatedText: "Choose betw",
    });
    expect(end.turnDone).toBe(true);
    expect(end.events).toEqual([
      expect.objectContaining({ kind: "error" }),
      { kind: "turn_completed", status: "failed" },
    ]);
  });

  it("translates Codex app-server notifications (session_bound, text, tools, recovery_hint)", () => {
    const state: { accumulatedText: string; activeTurnId?: string; codexThreadId?: string } = {
      accumulatedText: "",
    };

    const started = translateCodexNotification(
      "thread/started",
      { thread: { id: "cdx_1" } },
      state,
    );
    expect(started.events).toEqual([
      { kind: "session_bound", nativeSessionId: "cdx_1", restorable: true },
    ]);

    const delta = translateCodexNotification(
      "item/agentMessage/delta",
      { delta: "Codex ok" },
      state,
    );
    expect(delta.events).toEqual([{ kind: "text_delta", text: "Codex ok" }]);

    // Separate multiple agentMessage items in a single turn with a blank line.
    const nextMsg = translateCodexNotification(
      "item/started",
      { item: { type: "agentMessage", id: "msg_2" } },
      state,
    );
    expect(nextMsg.events).toEqual([{ kind: "text_delta", text: "\n\n" }]);
    translateCodexNotification("item/agentMessage/delta", { delta: "Done." }, state);
    expect(state.accumulatedText).toBe("Codex ok\n\nDone.");

    const failed = translateCodexNotification(
      "turn/completed",
      { turn: { status: "failed", error: { message: "HTTP 429 rate limit exceeded" } } },
      state,
    );
    expect(failed.turnDone).toBe(true);
    expect(failed.events[0]?.kind).toBe("recovery_hint");

    // Verify native Codex approval response shapes per server RPC method.
    expect(
      buildCodexApprovalResponse(
        "mcpServer/elicitation/request",
        {},
        { kind: "approval", decision: "allow" },
      ),
    ).toEqual({ action: "accept", content: {} });
    expect(
      buildCodexApprovalResponse(
        "mcpServer/elicitation/request",
        {},
        { kind: "approval", decision: "deny" },
      ),
    ).toEqual({ action: "decline" });
    expect(
      buildCodexApprovalResponse(
        "item/permissions/requestApproval",
        { permissions: { network: true } },
        { kind: "approval", decision: "allow" },
      ),
    ).toEqual({ permissions: { network: true }, scope: "turn" });
    expect(
      buildCodexApprovalResponse(
        "item/commandExecution/requestApproval",
        {},
        { kind: "approval", decision: "allow" },
      ),
    ).toEqual({ decision: "accept" });
  });

  it("translates Antigravity NDJSON stream-json frames (step_update tools, approvals, result)", () => {
    const state = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };

    const stepTool = translateAntigravityLine(
      JSON.stringify({
        conversation_id: "agy_conv_7",
        type: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 3,
          state: "DONE",
          tool_name: "read_file",
          tool_info: { parameters: { path: "README.md" }, output: "ok" },
        },
      }),
      state,
    );
    expect(stepTool.events.map((e) => e.kind)).toEqual([
      "session_bound",
      "tool_call",
      "tool_result",
    ]);

    const apr = translateAntigravityLine(
      JSON.stringify({ type: "approval_request", id: "apr_9", title: "Allow command?" }),
      state,
    );
    expect(apr.events[0]?.kind).toBe("interaction_requested");

    const done = translateAntigravityLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "agy_conv_7",
          status: "SUCCESS",
          response: "All done\n",
          usage: {
            input_tokens: 100,
            output_tokens: 12,
            cache_read_tokens: 40,
            thinking_tokens: 5,
          },
        },
      }),
      state,
    );
    expect(done.turnDone).toBe(true);
    expect(done.events.map((e) => e.kind)).toEqual(["usage", "turn_completed"]);
    expect(done.events[1]).toEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "All done",
    });

    // Verify stdin stream-json delivery (no `--print=` on argv) and tier-safe `--effort` suppression.
    const args = buildAntigravityTurnArgs({
      prompt: "Hello world",
      model: "gemini-4-neon-low",
      reasoningLevel: "high",
      conversationId: "conv_1",
      mcpPluginRoot: "/tmp/pitchfork-agy-plugin-main",
    });
    expect(args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--conversation",
      "conv_1",
      "--model",
      "gemini-4-neon-low",
      "--add-dir",
      "/tmp/pitchfork-agy-plugin-main",
    ]);
    expect(args.some((a) => a.includes("--print") || a.includes("Hello world"))).toBe(false);

    // Verify Antigravity plugin mcp_config.json eager tool wiring.
    const eagerCfg = buildAntigravityMcpConfig({
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_supervisor",
      eagerTools: ["thread_fork", "thread_read", "thread_land"],
    });
    expect(eagerCfg).toEqual({
      mcpServers: {
        pitchfork: {
          url: "http://127.0.0.1:4770/mcp",
          headers: { Authorization: "Bearer fk_supervisor" },
          tools: {
            thread_fork: { eager: true },
            thread_read: { eager: true },
            thread_land: { eager: true },
          },
        },
      },
    });

    const lazyCfg = buildAntigravityMcpConfig({
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_worker",
    });
    expect(lazyCfg.mcpServers["pitchfork"]?.tools).toBeUndefined();

    const pluginOwner = `test_eager_${Date.now()}` as unknown as "main";
    const pluginRoot = prepareAgyMcpPluginDir({
      ownerId: pluginOwner,
      segmentId: newSegmentId(),
      role: "supervisor",
      systemInstructions: "test",
      mcpServer: {
        name: "pitchfork",
        url: "http://127.0.0.1:4770/mcp",
        bearerToken: "fk_supervisor",
        eagerTools: ["thread_fork", "inbox_list"],
      },
      options: {},
    });
    expect(pluginRoot).toBeDefined();
    tempDirs.push(pluginRoot!);
    const writtenConfig = JSON.parse(
      fs.readFileSync(
        path.join(pluginRoot!, ".agents", "plugins", "pitchfork", "mcp_config.json"),
        "utf8",
      ),
    ) as { mcpServers: { pitchfork: { tools?: Record<string, { eager: boolean }> } } };
    expect(writtenConfig.mcpServers.pitchfork.tools).toEqual({
      thread_fork: { eager: true },
      inbox_list: { eager: true },
    });
  });

  it("translates OpenCode JSON frames and safely merges OPENCODE_CONFIG_CONTENT", () => {
    const merged = JSON.parse(
      buildOpencodeConfigContent(
        "http://127.0.0.1:4770/mcp",
        "fk_tok",
        JSON.stringify({ theme: "dark", mcp: { other: { type: "local" } } }),
      ),
    ) as Record<string, unknown>;
    expect(merged["theme"]).toBe("dark");
    expect((merged["mcp"] as Record<string, unknown>)["other"]).toBeDefined();
    expect((merged["mcp"] as Record<string, Record<string, unknown>>)["pitchfork"]?.["url"]).toBe(
      "http://127.0.0.1:4770/mcp",
    );

    const state = { accumulatedText: "" };
    const text = translateOpencodeLine(
      JSON.stringify({ type: "text", sessionID: "oc_1", part: { text: "OpenCode hi" } }),
      state,
    );
    expect(text.events.map((e) => e.kind)).toEqual(["session_bound", "text_delta"]);

    const finish = translateOpencodeLine(
      JSON.stringify({
        type: "step_finish",
        sessionID: "oc_1",
        part: { reason: "stop", tokens: { input: 10, output: 5, cache: { read: 4 } } },
      }),
      state,
    );
    expect(finish.turnDone).toBe(true);
    expect(finish.events.map((e) => e.kind)).toEqual(["usage", "turn_completed"]);
    expect(finish.events[0]).toEqual({
      kind: "usage",
      total: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 4 },
      cumulative: false,
    });

    const nestedErr = translateOpencodeLine(
      JSON.stringify({
        type: "error",
        sessionID: "oc_1",
        error: { name: "APIError", data: { message: "Upstream 429 rate limit" } },
      }),
      { accumulatedText: "" },
    );
    expect(nestedErr.turnDone).toBe(true);
    expect(
      nestedErr.events.some((e) => e.kind === "error" && e.message === "Upstream 429 rate limit"),
    ).toBe(true);
  });

  it("parses live model discovery outputs across all 4 providers with no hardcoded lists", () => {
    const codexModels = parseCodexModelList({
      data: [
        {
          id: "gpt-6.3-astra",
          model: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          hidden: false,
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        },
        { id: "hidden-internal", hidden: true },
      ],
    });
    expect(codexModels).toEqual([
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        isDefault: true,
        reasoningLevels: ["low", "high"],
      },
    ]);

    const agyModels = parseAntigravityModelsOutput(
      "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
    );
    expect(agyModels).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ]);

    const piModels = parsePiModelsOutput(
      "provider         model            context\nllmgw            qwen4-35b-a3b    311.3K\n",
    );
    expect(piModels).toEqual([{ id: "llmgw/qwen4-35b-a3b", label: "llmgw/qwen4-35b-a3b" }]);

    const ocModels = parseOpencodeModelsOutput("opencode/claude-opus-5-6\nnot-a-model\n");
    expect(ocModels).toEqual([
      { id: "opencode/claude-opus-5-6", label: "opencode/claude-opus-5-6" },
    ]);
  });
});

describe("StdioProviderAdapter, SSH spec, and NativeExternalSessionResolver", () => {
  it("builds a clean Tailscale SSH command spec for remote hosts like Builder", () => {
    const spec = createSshProviderSpec({
      id: "builder:codex",
      sshTarget: "builder",
      remoteProvider: "codex",
    });
    expect(spec.command).toBe("ssh");
    expect(spec.args).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "builder",
      "fk-runner",
      "--provider",
      "codex",
    ]);
  });

  it("executes a full NDJSON round-trip over stdio pipes with a child process", async () => {
    const dir = makeTempDir();
    const fakePluginScript = path.join(dir, "fake-stdio-provider.mjs");
    fs.writeFileSync(
      fakePluginScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "health") {
    write({ type: "response", id: req.id, result: { status: "ready", version: "fake-1.0" } });
  } else if (req.method === "startSegment") {
    write({
      type: "response",
      id: req.id,
      result: {
        segmentId: req.params.config.segmentId,
        ownerId: req.params.config.ownerId,
        provider: "fake-stdio",
        nativeSessionId: "remote_ses_42",
        restorable: true,
      },
    });
  } else if (req.method === "sendTurn") {
    write({ type: "event", id: req.id, event: { kind: "turn_accepted", clientRequestId: req.params.input.clientRequestId } });
    write({ type: "event", id: req.id, event: { kind: "text_delta", text: "remote hello: " + req.params.input.text } });
    write({ type: "event", id: req.id, event: { kind: "turn_completed", status: "completed", finalText: "remote hello: " + req.params.input.text } });
    write({ type: "stream_end", id: req.id });
  } else if (req.method === "stopSegment") {
    write({ type: "response", id: req.id, result: { ok: true } });
  }
});
`,
      "utf8",
    );

    const adapter = new StdioProviderAdapter({
      id: "fake-stdio",
      command: process.execPath,
      args: [fakePluginScript],
    });

    const health = await adapter.health();
    expect(health.status).toBe("ready");

    const active = await adapter.startSegment({
      ownerId: "main",
      segmentId: newSegmentId(),
      role: "supervisor",
      systemInstructions: "Test instructions",
      mcpServer: { name: "pitchfork", url: "http://127.0.0.1:4770/mcp", bearerToken: "fk_test" },
      options: {},
    });
    expect(active.nativeSessionId).toBe("remote_ses_42");

    const received: CanonicalEvent[] = [];
    for await (const ev of adapter.sendTurn(active, { clientRequestId: "r1", text: "ping" })) {
      received.push(ev);
    }
    expect(received.map((e) => e.kind)).toEqual(["turn_accepted", "text_delta", "turn_completed"]);
    expect(received[1]?.kind === "text_delta" && received[1].text).toBe("remote hello: ping");

    await adapter.stopSegment(active, "release");
    adapter.closeProcess();
  });

  it("resolves external native Pi/JSONL session files via NativeExternalSessionResolver", async () => {
    const dir = makeTempDir();
    const sessionFile = path.join(dir, "pi-session.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-24T12:00:00Z",
          message: { role: "user", content: [{ type: "text", text: "Fix nginx config" }] },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-24T12:00:05Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Updated nginx.conf cleanly." }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const resolver = new NativeExternalSessionResolver();
    const uri = `external:pi:${sessionFile}`;
    expect(resolver.canResolve(uri)).toBe(true);

    const events = await resolver.readEvents(uri);
    expect(events).toHaveLength(2);
    expect(events[0]?.kind === "message" && events[0].actor).toBe("human");
    expect(events[1]?.kind === "message" && events[1].text).toBe("Updated nginx.conf cleanly.");
  });

  it("times out unary RemoteProviderAdapter RPC calls when a remote host stalls half-open", async () => {
    const adapter = new RemoteProviderAdapter({
      id: "stalled:codex",
      callTimeoutMs: 60,
      connect: () => ({
        send() {},
        onFrame() {
          return () => {};
        },
        onClose() {
          return () => {};
        },
        close() {},
      }),
    });

    await expect(adapter.health()).rejects.toThrow("timed out on health after 60ms");
    adapter.closeTransport();
  });
});
