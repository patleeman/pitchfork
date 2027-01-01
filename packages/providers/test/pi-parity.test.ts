import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type CanonicalEvent, newSegmentId, type SegmentConfig } from "@pitchfork/core";
import {
  buildPiBridgeExtensionSource,
  PI_MCP_TOKEN_ENV,
  PiProviderAdapter,
  parsePiModelSpec,
  translatePiRpcLine,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fk-pi-parity-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  return {
    segmentId: newSegmentId(),
    ownerId: "main",
    role: "worker",
    systemInstructions: "Follow repository rules.",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_secret_token_123",
      eagerTools: ["wiki_read", "pages_create"],
    },
    options: {
      permissionMode: "full",
    },
    ...overrides,
  };
}

function createFakePiExecutable(dir: string, logPath: string): string {
  const scriptPath = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log([
    "  --no-tools, -nt                Disable all tools by default (built-in and extension)",
    "  --exclude-tools, -xt <tools>   Comma-separated denylist of tool names or patterns (*)",
    "  --no-extensions, -ne           Disable extension discovery",
    "  --no-mcp                       Disable built-in MCP support",
  ].join("\\n"));
  process.exit(0);
}
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + "\\n");

function flagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function flagValues(flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) out.push(args[i + 1]);
  }
  return out;
}

const promptFlag = args.includes("--system-prompt")
  ? "--system-prompt"
  : args.includes("--append-system-prompt")
    ? "--append-system-prompt"
    : undefined;
const promptPath = promptFlag ? flagValue(promptFlag) : undefined;
const promptFileStat = promptPath && fs.existsSync(promptPath) ? fs.statSync(promptPath) : null;
const promptContent = promptPath && fs.existsSync(promptPath) ? fs.readFileSync(promptPath, "utf8") : null;

const extPaths = flagValues("-e");
const skillDirs = flagValues("--skill");
const registeredMcp = [];
const toolCallHandlers = [];
const extFileStats = [];
const extSources = [];
const tokenBeforeExt = process.env.PITCHFORK_MCP_TOKEN;

for (const extPath of extPaths) {
  if (fs.existsSync(extPath)) {
    extFileStats.push({ path: extPath, mode: fs.statSync(extPath).mode & 0o777 });
    extSources.push(fs.readFileSync(extPath, "utf8"));
  }
  const mod = await import(pathToFileURL(extPath).href);
  mod.default({
    registerMcpServer(name, cfg) {
      registeredMcp.push({ name, cfg });
    },
    on(event, handler) {
      if (event === "session_start") handler();
      if (event === "tool_call") toolCallHandlers.push(handler);
    },
    getActiveTools: () => [],
    getAllTools: () => [],
    getCommands: () => [],
  });
}

const tokenAfterExt = process.env.PITCHFORK_MCP_TOKEN;

log({
  kind: "startup",
  args,
  cwd: process.cwd(),
  agentDirEnv: process.env.PI_CODING_AGENT_DIR ?? null,
  promptFlag: promptFlag ?? null,
  promptPath: promptPath ?? null,
  promptMode: promptFileStat ? promptFileStat.mode & 0o777 : null,
  promptContent,
  skillDirs,
  extPaths,
  extFileStats,
  extSources,
  registeredMcp,
  toolCallHandlerCount: toolCallHandlers.length,
  tokenBeforeExt: tokenBeforeExt ?? null,
  tokenAfterExt: tokenAfterExt ?? null,
});

const failSetModel = process.env.FAKE_PI_FAIL_SET_MODEL === "1";
let currentModel = process.env.FAKE_PI_INITIAL_MODEL
  ? JSON.parse(process.env.FAKE_PI_INITIAL_MODEL)
  : { provider: "llmgw", id: "worker" };
let currentThinking = process.env.FAKE_PI_INITIAL_THINKING ?? "low";

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  log({ kind: "rpc", req });

  if (req.type === "get_commands") {
    console.log(JSON.stringify({
      type: "response",
      id: req.id,
      command: "get_commands",
      success: true,
      data: { commands: [] },
    }));
  } else if (req.type === "get_state") {
    console.log(JSON.stringify({
      type: "response",
      id: req.id,
      command: "get_state",
      success: true,
      data: {
        sessionId: "pi_sess_1",
        model: currentModel,
        thinkingLevel: currentThinking,
      },
    }));
  } else if (req.type === "get_available_models") {
    console.log(JSON.stringify({
      type: "response",
      id: req.id,
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "llmgw", id: "worker" },
          { provider: "anthropic", id: "claude-sonnet" },
        ],
      },
    }));
  } else if (req.type === "set_model") {
    if (failSetModel) {
      console.log(JSON.stringify({
        type: "response",
        id: req.id,
        command: "set_model",
        success: false,
        error: "Model not found: " + req.provider + "/" + req.modelId,
      }));
    } else {
      currentModel = { provider: req.provider, id: req.modelId };
      console.log(JSON.stringify({
        type: "response",
        id: req.id,
        command: "set_model",
        success: true,
        data: currentModel,
      }));
    }
  } else if (req.type === "set_thinking_level") {
    currentThinking = req.level;
    console.log(JSON.stringify({
      type: "response",
      id: req.id,
      command: "set_thinking_level",
      success: true,
    }));
  } else if (req.type === "prompt") {
    console.log(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "ok:" + currentModel.provider + "/" + currentModel.id + ":" + currentThinking },
    }));
    console.log(JSON.stringify({
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          stopReason: "toolUse",
          usage: { input: 100, output: 15, cacheRead: 40 },
        },
        {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 120, output: 25, cacheRead: 80, reasoning: 12 },
        },
      ],
    }));
  }
}
`,
    { mode: 0o700 },
  );
  return scriptPath;
}

describe("PiProviderAdapter parity (MCP, skills, system prompt, permissions, per-turn options, usage)", () => {
  it("reports supportsUsage=true and all permission modes in capabilities()", () => {
    const adapter = new PiProviderAdapter();
    expect(adapter.capabilities()).toMatchObject({
      supportsUsage: true,
      supportsResume: true,
      supportsToolFreeReflection: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
    });
  });

  it("parses Pi model specs cleanly", () => {
    expect(parsePiModelSpec("llmgw/worker")).toEqual({ provider: "llmgw", modelId: "worker" });
    expect(parsePiModelSpec("openrouter/qwen/qwen3:free")).toEqual({
      provider: "openrouter",
      modelId: "qwen/qwen3:free",
    });
    expect(parsePiModelSpec("claude-sonnet")).toEqual({ modelId: "claude-sonnet" });
  });

  it("builds an MCP bridge extension with deferred exposure, eager direct overrides, and immediate token stripping", async () => {
    const dir = makeTempDir();
    const extPath = path.join(dir, "bridge.mjs");
    const source = buildPiBridgeExtensionSource({
      mcpServer: {
        name: "pitchfork",
        url: "http://127.0.0.1:4770/mcp",
        eagerTools: ["wiki_read", "pages_create", "wiki_read", "  "],
        timeoutSec: 900,
      },
      permissionMode: "auto",
    });
    // Secret must never appear in the generated source file.
    expect(source).not.toContain("fk_super_secret");
    fs.writeFileSync(extPath, source, { mode: 0o600 });

    const prevToken = process.env[PI_MCP_TOKEN_ENV];
    process.env[PI_MCP_TOKEN_ENV] = "fk_super_secret";
    try {
      const mod = (await import(pathToFileURL(extPath).href)) as {
        default: (pi: unknown) => void;
      };
      const registrations: Array<{ name: string; config: Record<string, unknown> }> = [];
      const handlers: string[] = [];
      mod.default({
        registerMcpServer(name: string, config: Record<string, unknown>) {
          registrations.push({ name, config });
        },
        on(event: string) {
          handlers.push(event);
        },
      });

      // Env var is stripped immediately so child bash calls cannot read it.
      expect(Object.hasOwn(process.env, PI_MCP_TOKEN_ENV)).toBe(false);
      expect(registrations).toEqual([
        {
          name: "pitchfork",
          config: {
            url: "http://127.0.0.1:4770/mcp",
            exposure: "deferred",
            description: "Pitchfork orchestration, ledger, wiki, pages, and federated MCP tools",
            headers: { Authorization: "Bearer fk_super_secret" },
            toolExposure: {
              wiki_read: "direct",
              pages_create: "direct",
            },
            timeout: 900,
          },
        },
      ]);
      // `auto` mode should not register a confirmation tool_call hook.
      expect(handlers).toEqual([]);
    } finally {
      if (prevToken === undefined) {
        delete process.env[PI_MCP_TOKEN_ENV];
      } else {
        process.env[PI_MCP_TOKEN_ENV] = prevToken;
      }
    }
  });

  it("enforces ask and accept-edits permission modes via extension tool_call hook", async () => {
    const dir = makeTempDir();
    const askPath = path.join(dir, "ask.mjs");
    fs.writeFileSync(askPath, buildPiBridgeExtensionSource({ permissionMode: "ask" }), {
      mode: 0o600,
    });

    const askMod = (await import(pathToFileURL(askPath).href)) as {
      default: (pi: unknown) => void;
    };
    let askHandler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    askMod.default({
      on(event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
        if (event === "tool_call") askHandler = fn;
      },
      getAllTools: () => [
        { name: "mcp__pitchfork__wiki_read", annotations: { readOnlyHint: true } },
        { name: "mcp__pitchfork__pages_create", annotations: { readOnlyHint: false } },
      ],
    });
    expect(askHandler).toBeDefined();

    const confirmCalls: Array<{ title: string; detail: string }> = [];
    const allowCtx = {
      ui: {
        confirm: async (title: string, detail: string) => {
          confirmCalls.push({ title, detail });
          return true;
        },
      },
    };
    const denyCtx = {
      ui: {
        confirm: async () => false,
      },
    };

    // Read-only built-ins and readOnlyHint MCP tools skip confirmation.
    expect(
      await askHandler!({ toolName: "read", input: { path: "README.md" } }, denyCtx),
    ).toBeUndefined();
    expect(
      await askHandler!({ toolName: "tool_search", input: { query: "wiki" } }, denyCtx),
    ).toBeUndefined();
    expect(
      await askHandler!(
        { toolName: "mcp__pitchfork__wiki_read", input: { path: "/root.md" } },
        denyCtx,
      ),
    ).toBeUndefined();

    // Mutating tools require confirmation and block when denied.
    expect(await askHandler!({ toolName: "edit", input: { path: "a.ts" } }, denyCtx)).toEqual({
      block: true,
      reason: "edit was not approved",
    });
    expect(
      await askHandler!(
        { toolName: "mcp__pitchfork__pages_create", input: { title: "Plan" } },
        allowCtx,
      ),
    ).toBeUndefined();
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.title).toBe("Allow mcp__pitchfork__pages_create?");

    // `accept-edits` allows edit/write without prompting, but still confirms bash.
    const acceptPath = path.join(dir, "accept-edits.mjs");
    fs.writeFileSync(acceptPath, buildPiBridgeExtensionSource({ permissionMode: "accept-edits" }), {
      mode: 0o600,
    });
    const acceptMod = (await import(pathToFileURL(acceptPath).href)) as {
      default: (pi: unknown) => void;
    };
    let acceptHandler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    acceptMod.default({
      on(event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
        if (event === "tool_call") acceptHandler = fn;
      },
      getAllTools: () => [],
    });
    expect(await acceptHandler!({ toolName: "edit", input: {} }, denyCtx)).toBeUndefined();
    expect(await acceptHandler!({ toolName: "write", input: {} }, denyCtx)).toBeUndefined();
    expect(
      await acceptHandler!({ toolName: "bash", input: { command: "rm -rf /" } }, denyCtx),
    ).toEqual({
      block: true,
      reason: "bash was not approved",
    });
  });

  it("wires MCP extension, --skill dirs, 0o600 system prompt file, never overrides --agent-dir, and cleans up on close", async () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "pi.log");
    const fakePi = createFakePiExecutable(dir, logPath);
    const skillsA = path.join(dir, "skills-a");
    const skillsB = path.join(dir, "skills-b");
    fs.mkdirSync(skillsA, { recursive: true });
    fs.mkdirSync(skillsB, { recursive: true });

    const adapter = new PiProviderAdapter({ executable: fakePi });
    const segment = await adapter.startSegment(
      baseConfig({
        cwd: dir,
        systemInstructions: "--leading-dash-instruction\nStay concise.",
        instructionMode: "replace",
        skillDirs: [skillsA, skillsB, skillsA],
        toolTimeoutSec: 300,
        options: {
          permissionMode: "full",
          model: "llmgw/worker",
          reasoningLevel: "low",
        },
      }),
    );

    const records = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const startup = records.find((r) => r["kind"] === "startup")!;

    const args = startup["args"] as string[];
    // Never override --agent-dir or leak bearer token into argv.
    expect(args).not.toContain("--agent-dir");
    expect(args.join(" ")).not.toContain("fk_secret_token_123");
    expect(args).toContain("--approve");

    // System instructions passed via 0o600 temp file using --system-prompt for `replace` mode.
    expect(startup["promptFlag"]).toBe("--system-prompt");
    expect(startup["promptMode"]).toBe(0o600);
    expect(startup["promptContent"]).toBe("--leading-dash-instruction\nStay concise.");
    const promptPath = startup["promptPath"] as string;
    expect(fs.existsSync(promptPath)).toBe(true);

    // Skills passed via repeatable --skill flags in deterministic deduplicated order.
    expect(startup["skillDirs"]).toEqual([skillsA, skillsB]);

    // MCP bridge extension is 0o600, has no token on disk, registers deferred+direct tools, and strips env var.
    const extPaths = startup["extPaths"] as string[];
    expect(extPaths).toHaveLength(1);
    expect(startup["extFileStats"]).toEqual([{ path: extPaths[0], mode: 0o600 }]);
    expect((startup["extSources"] as string[])[0]).not.toContain("fk_secret_token_123");
    expect(startup["tokenBeforeExt"]).toBe("fk_secret_token_123");
    expect(startup["tokenAfterExt"]).toBeNull();
    expect(startup["registeredMcp"]).toEqual([
      {
        name: "pitchfork",
        cfg: {
          url: "http://127.0.0.1:4770/mcp",
          exposure: "deferred",
          description: "Pitchfork orchestration, ledger, wiki, pages, and federated MCP tools",
          headers: { Authorization: "Bearer fk_secret_token_123" },
          toolExposure: {
            wiki_read: "direct",
            pages_create: "direct",
          },
          timeout: 300,
        },
      },
    ]);

    await adapter.stopSegment(segment, "release");
    // Temp scratch files cleaned up on stop.
    expect(fs.existsSync(promptPath)).toBe(false);
    expect(fs.existsSync(extPaths[0]!)).toBe(false);
  });

  it("materializes portable SegmentConfig.skills when skillDirs is absent", async () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "pi-portable-skills.log");
    const fakePi = createFakePiExecutable(dir, logPath);
    const adapter = new PiProviderAdapter({ executable: fakePi });

    const segment = await adapter.startSegment(
      baseConfig({
        cwd: dir,
        skills: [
          {
            slug: "wiki-maintenance",
            name: "wiki-maintenance",
            description: "Maintain the Tree Wiki",
            content:
              "---\nname: wiki-maintenance\ndescription: Maintain the Tree Wiki\n---\n# Wiki\n",
            sha256: "abc123",
          },
        ],
        options: { permissionMode: "auto" },
      }),
    );

    const startup = JSON.parse(fs.readFileSync(logPath, "utf8").trim().split("\n")[0]!) as Record<
      string,
      unknown
    >;
    const skillDirs = startup["skillDirs"] as string[];
    expect(skillDirs).toHaveLength(1);
    const skillFile = path.join(skillDirs[0]!, "wiki-maintenance", "SKILL.md");
    expect(fs.existsSync(skillFile)).toBe(true);
    expect(fs.statSync(skillFile).mode & 0o777).toBe(0o600);
    expect(startup["args"] as string[]).toContain("--no-approve");

    await adapter.stopSegment(segment, "release");
    expect(fs.existsSync(skillFile)).toBe(false);
  });

  it("skips MCP extension and --skill flags in readOnlyReflection mode while isolating env and cleaning up", async () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "pi-reflection.log");
    const fakePi = createFakePiExecutable(dir, logPath);
    const skillsDir = path.join(dir, "skills");
    fs.mkdirSync(skillsDir, { recursive: true });

    const adapter = new PiProviderAdapter({ executable: fakePi });
    const segment = await adapter.startSegment(
      baseConfig({
        readOnlyReflection: true,
        systemInstructions: "--reflection-prompt",
        skillDirs: [skillsDir],
        options: { permissionMode: "full" },
      }),
    );

    const startup = JSON.parse(fs.readFileSync(logPath, "utf8").trim().split("\n")[0]!) as Record<
      string,
      unknown
    >;
    const args = startup["args"] as string[];
    expect(args).toContain("--no-mcp");
    expect(args).toContain("--no-skills");
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-approve");
    expect(args).not.toContain("--approve");
    expect(startup["skillDirs"]).toEqual([]);
    expect(startup["registeredMcp"]).toEqual([]);
    expect(startup["tokenBeforeExt"]).toBeNull();
    expect(startup["promptFlag"]).toBe("--append-system-prompt");
    expect(startup["promptContent"]).toBe("--reflection-prompt");
    expect(startup["promptMode"]).toBe(0o600);
    const promptPath = startup["promptPath"] as string;

    await adapter.stopSegment(segment, "interrupt");
    expect(fs.existsSync(promptPath)).toBe(false);
  });

  it("applies per-turn model and reasoningLevel overrides and emits aggregated usage", async () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "pi-turn.log");
    const fakePi = createFakePiExecutable(dir, logPath);
    const adapter = new PiProviderAdapter({ executable: fakePi });

    const segment = await adapter.startSegment(
      baseConfig({
        cwd: dir,
        options: {
          permissionMode: "auto",
          model: "llmgw/worker",
          reasoningLevel: "low",
        },
      }),
    );

    const events: CanonicalEvent[] = [];
    for await (const ev of adapter.sendTurn(segment, {
      clientRequestId: "turn_1",
      text: "Check status",
      options: {
        model: "anthropic/claude-sonnet",
        reasoningLevel: "high",
      },
    })) {
      events.push(ev);
    }

    expect(events).toContainEqual({
      kind: "text_delta",
      text: "ok:anthropic/claude-sonnet:high",
    });
    expect(events).toContainEqual({
      kind: "usage",
      total: {
        inputTokens: 220,
        outputTokens: 40,
        cachedInputTokens: 120,
        reasoningTokens: 12,
      },
      last: {
        inputTokens: 120,
        outputTokens: 25,
        cachedInputTokens: 80,
        reasoningTokens: 12,
      },
      cumulative: false,
    });
    expect(events).toContainEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "ok:anthropic/claude-sonnet:high",
    });

    const rpcTypes = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["kind"] === "rpc")
      .map((r) => (r["req"] as Record<string, unknown>)["type"]);
    expect(rpcTypes).toEqual(["get_state", "set_model", "set_thinking_level", "prompt"]);

    await adapter.stopSegment(segment, "release");
  });

  it("aligns initial model mismatch on resumeSegment and surfaces set_model errors cleanly", async () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "pi-resume.log");
    const fakePi = createFakePiExecutable(dir, logPath);
    const adapter = new PiProviderAdapter({ executable: fakePi });

    // Simulate a resumed session whose saved state had a different model/thinking level.
    const segment = await adapter.resumeSegment(
      {
        id: newSegmentId(),
        ownerId: "main",
        provider: "pi",
        nativeSessionId: "saved_sess_9",
        status: "closed",
        startedAt: new Date().toISOString(),
      },
      baseConfig({
        cwd: dir,
        options: {
          permissionMode: "auto",
          model: "anthropic/claude-sonnet",
          reasoningLevel: "high",
          envVars: {
            FAKE_PI_INITIAL_MODEL: JSON.stringify({ provider: "llmgw", id: "worker" }),
            FAKE_PI_INITIAL_THINKING: "low",
          },
        },
      }),
    );

    const rpcCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["kind"] === "rpc")
      .map((r) => r["req"] as Record<string, unknown>);
    expect(rpcCalls.map((c) => c["type"])).toEqual([
      "get_state",
      "set_model",
      "set_thinking_level",
    ]);
    expect(rpcCalls[1]).toMatchObject({ provider: "anthropic", modelId: "claude-sonnet" });
    expect(rpcCalls[2]).toMatchObject({ level: "high" });
    await adapter.stopSegment(segment, "release");

    // Verify per-turn set_model failure emits error + failed turn_completed.
    const failLog = path.join(dir, "pi-fail-model.log");
    const failFakePi = createFakePiExecutable(dir, failLog);
    const failAdapter = new PiProviderAdapter({ executable: failFakePi });
    const failSeg = await failAdapter.startSegment(
      baseConfig({
        cwd: dir,
        options: {
          permissionMode: "auto",
          model: "llmgw/worker",
          envVars: { FAKE_PI_FAIL_SET_MODEL: "1" },
        },
      }),
    );
    const failEvents: CanonicalEvent[] = [];
    for await (const ev of failAdapter.sendTurn(failSeg, {
      clientRequestId: "turn_bad_model",
      text: "Hello",
      options: { model: "missing/nope" },
    })) {
      failEvents.push(ev);
    }
    expect(failEvents).toContainEqual(
      expect.objectContaining({
        kind: "error",
        message: "Model not found: missing/nope",
        retryable: false,
      }),
    );
    expect(failEvents).toContainEqual({ kind: "turn_completed", status: "failed" });
    await failAdapter.stopSegment(failSeg, "release");
  });

  it("translates single-step and multi-step Pi usage cleanly", () => {
    const single = translatePiRpcLine(
      JSON.stringify({
        type: "agent_end",
        messages: [
          {
            role: "assistant",
            stopReason: "stop",
            usage: { input: 50, output: 10, cacheRead: 25 },
          },
        ],
      }),
      { accumulatedText: "done" },
    );
    expect(single.events[0]).toEqual({
      kind: "usage",
      total: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 25 },
      cumulative: false,
    });
  });
});
