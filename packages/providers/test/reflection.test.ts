import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newSegmentId, type SegmentConfig } from "@pitchfork/core";
import { CodexProviderAdapter, PiProviderAdapter } from "@pitchfork/providers";
import { expect, it } from "vitest";

function config(): SegmentConfig {
  return {
    segmentId: newSegmentId(),
    ownerId: "main",
    role: "worker",
    options: { permissionMode: "full" },
    systemInstructions: "Review",
    mcpServer: { name: "pitchfork", url: "http://example.invalid", bearerToken: "sentinel" },
  };
}

it("rejects restricted startup before spawning Codex", async () => {
  const adapter = new CodexProviderAdapter({ executable: "/nonexistent" });
  expect(adapter.capabilities().supportsToolFreeReflection).toBe(false);
  await expect(adapter.startSegment({ ...config(), readOnlyReflection: true })).rejects.toThrow(
    "Cannot verify tool-free",
  );
});

it.each(["eof", "missing", "unknown", "completed"])(
  "requires explicit Codex completion after text (%s)",
  async (scenario) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fk-adapter-"));
    const executable = path.join(dir, "fake.mjs");
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
import readline from "node:readline";
const send = value => console.log(JSON.stringify(value));
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,method} = JSON.parse(line);
  send({id,result:{thread:{id:"t"}}});
  if (method === "turn/start") {
    send({method:"item/agentMessage/delta",params:{delta:"fragment"}});
    if ("${scenario}" !== "eof") send({method:"turn/completed",params:{turn:${JSON.stringify(scenario === "missing" ? {} : { status: scenario })}}});
    process.stdin.destroy();
    break;
  }
}
`,
      { mode: 0o700 },
    );
    const adapter = new CodexProviderAdapter({ executable });
    try {
      const segment = await adapter.startSegment(config());
      const events = [];
      for await (const event of adapter.sendTurn(segment, { clientRequestId: "t", text: "Review" }))
        events.push(event);
      expect(events).toContainEqual({ kind: "text_delta", text: "fragment" });
      expect(events.filter((e) => e.kind === "turn_completed")).toEqual([
        scenario === "completed"
          ? { kind: "turn_completed", status: "completed", finalText: "fragment" }
          : { kind: "turn_completed", status: "failed" },
      ]);
      expect(events.some((e) => e.kind === "error")).toBe(scenario !== "completed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("verifies fresh Pi inventories before enabling each restricted session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fk-pi-test-"));
  const executable = path.join(dir, "fake.mjs");
  const scenario = path.join(dir, "scenario");
  const log = path.join(dir, "log");
  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const mode = fs.readFileSync(${JSON.stringify(scenario)}, "utf8");
const args = process.argv.slice(2);
const record = obj => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(obj) + "\\n");
if (args.includes("--help")) {
  if (mode === "help-fail") process.exit(1);
  if (mode === "help-no-tools-missing") {
    console.log("  --mode <mode>  Output mode\\n  --no-mcp  Disable MCP");
    process.exit(0);
  }
  if (mode === "help-no-mcp-missing") {
    console.log("  --no-tools, -nt  Disable all tools");
    process.exit(0);
  }
  console.log([
    "  --no-tools, -nt                Disable all tools by default (built-in and extension)",
    "  --exclude-tools, -xt <tools>   Comma-separated denylist of tool names or patterns (*)",
    "  --no-mcp                       Disable built-in MCP support",
  ].join("\\n"));
  process.exit(0);
}
const modelsPath = process.env.PI_CODING_AGENT_DIR ? process.env.PI_CODING_AGENT_DIR + "/models.json" : "";
const models = modelsPath && fs.existsSync(modelsPath) ? JSON.parse(fs.readFileSync(modelsPath, "utf8")) : null;
record({args, cwd:process.cwd(), agent:process.env.PI_CODING_AGENT_DIR,
  token:process.env.PITCHFORK_MCP_TOKEN, url:process.env.PITCHFORK_MCP_URL, injected:process.env.INJECTED,
  ...(models ? { models } : {})});
if (mode === "exit") process.exit(1);
if (mode !== "missing" && mode !== "normal") {
  const observer = await import(args[args.indexOf("-e")+1]);
  observer.default({
    on(event, fn) { if (event === "session_start") fn(); },
    getActiveTools: () => mode === "active" ? ["bash"] : [],
    getAllTools: () => mode === "registered" ? [{name:"read"}] : mode === "invalid" ? undefined : [],
    getCommands: () => mode === "command" ? ["cmd"] : []
  });
}
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,type} = JSON.parse(line);
  record(type);
  console.log(JSON.stringify({type:"response", id, command:type, success:mode !== "failed",
    data:{commands:mode === "rpc" ? ["external"] : [],sessionId:"normal"}}));
}
`,
    { mode: 0o700 },
  );
  const adapter = new PiProviderAdapter({ executable, sessionDir: dir });
  const cfg = {
    ...config(),
    readOnlyReflection: true,
    cwd: dir,
    options: { ...config().options, envVars: { INJECTED: "yes" } },
  };
  const run = (mode: string) => {
    fs.writeFileSync(scenario, mode);
    return adapter.startSegment({
      ...cfg,
      segmentId: newSegmentId(),
      readOnlyReflection: mode !== "normal",
    });
  };
  try {
    expect(adapter.capabilities().supportsToolFreeReflection).toBe(true);
    const segment = await run("empty");
    expect(segment.restorable).toBe(false);
    const [startup, request] = fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(startup).toEqual({
      args: expect.arrayContaining([
        "--offline",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-approve",
        "-e",
      ]),
      cwd: startup.agent,
      agent: expect.any(String),
    });
    expect(startup.cwd).not.toBe(dir);
    expect(startup.args[startup.args.indexOf("--exclude-tools") + 1]).toBe("*");
    expect(request).toBe("get_commands");
    expect(() => adapter.sendTurn(segment, { clientRequestId: "x", text: "/cmd" })).toThrow(
      "Commands",
    );
    await adapter.stopSegment(segment, "interrupt");
    for (const mode of [
      "active",
      "registered",
      "invalid",
      "command",
      "rpc",
      "failed",
      "missing",
      "exit",
      "help-fail",
      "help-no-tools-missing",
    ]) {
      await expect(run(mode), mode).rejects.toThrow("Cannot verify tool-free");
    }
    expect(fs.readFileSync(log, "utf8")).not.toContain('"prompt"');
    const noMcpFlagSeg = await run("help-no-mcp-missing");
    expect(noMcpFlagSeg.restorable).toBe(false);
    const noMcpLines = fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const noMcpStartup = noMcpLines.filter((l) => Array.isArray(l.args)).at(-1);
    expect(noMcpStartup.args).toContain("--no-tools");
    expect(noMcpStartup.args).not.toContain("--no-mcp");
    await adapter.stopSegment(noMcpFlagSeg, "interrupt");
    const normal = await run("normal");
    expect(normal.nativeSessionId).toBe("normal");
    expect(fs.readFileSync(log, "utf8")).toContain('"token":"sentinel"');
    await adapter.stopSegment(normal, "interrupt");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("fails closed if Pi cannot spawn", async () => {
  const adapter = new PiProviderAdapter({ executable: "/nonexistent" });
  await expect(adapter.startSegment({ ...config(), readOnlyReflection: true })).rejects.toThrow(
    "Cannot verify tool-free",
  );
});

it("fails closed if Pi cannot spawn", async () => {
  const adapter = new PiProviderAdapter({ executable: "/nonexistent" });
  await expect(adapter.startSegment({ ...config(), readOnlyReflection: true })).rejects.toThrow(
    "Cannot verify tool-free",
  );
});

it("copies only sanitized models.json entries into restricted Pi agent dirs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fk-pi-models-"));
  const agentDir = path.join(dir, "agent");
  const log = path.join(dir, "log");
  const executable = path.join(dir, "fake.mjs");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        safe: {
          name: "Safe Gateway",
          baseUrl: "http://127.0.0.1:4000/v1",
          api: "openai-completions",
          apiKey: "dummy",
          headers: { "X-Good": "ok", "X-Bad": "!whoami", "X-MCP-Token": "secret" },
          models: [{ id: "m1", name: "M1" }],
        },
        cmdProvider: {
          name: "Unsafe",
          baseUrl: "http://127.0.0.1:4001/v1",
          apiKey: "!cat /etc/passwd",
          models: [{ id: "bad", name: "Bad" }],
        },
      },
    }),
  );
  fs.writeFileSync(path.join(agentDir, "mcp.json"), '{"mcpServers":{"x":{"url":"http://bad"}}}');
  fs.writeFileSync(path.join(agentDir, "auth.json"), '{"secret":"nope"}');
  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("  --no-tools\\n  --exclude-tools\\n  --no-mcp");
  process.exit(0);
}
const agent = process.env.PI_CODING_AGENT_DIR;
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  files: fs.readdirSync(agent).sort(),
  models: fs.existsSync(path.join(agent, "models.json")) ? JSON.parse(fs.readFileSync(path.join(agent, "models.json"), "utf8")) : null,
}));
const observer = await import(args[args.indexOf("-e") + 1]);
observer.default({
  on(event, fn) { if (event === "session_start") fn(); },
  getActiveTools: () => [],
  getAllTools: () => [],
  getCommands: () => [],
});
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, type } = JSON.parse(line);
  console.log(JSON.stringify({ type: "response", id, command: type, success: true, data: { commands: [] } }));
}
`,
    { mode: 0o700 },
  );
  const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  const adapter = new PiProviderAdapter({ executable });
  try {
    const segment = await adapter.startSegment({
      ...config(),
      readOnlyReflection: true,
      options: { ...config().options, model: "safe/m1" },
    });
    const recorded = JSON.parse(fs.readFileSync(log, "utf8")) as {
      files: string[];
      models: { providers: Record<string, { headers?: Record<string, string> }> };
    };
    expect(recorded.files).not.toContain("mcp.json");
    expect(recorded.files).not.toContain("auth.json");
    expect(Object.keys(recorded.models.providers)).toEqual(["safe"]);
    expect(recorded.models.providers["safe"]?.headers).toEqual({ "X-Good": "ok" });
    await adapter.stopSegment(segment, "interrupt");
  } finally {
    if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.runIf(process.env["FK_TEST_PI_OFFLINE"] === "1")(
  "attests installed Pi offline without a prompt",
  async () => {
    // CI runners have no real `pi` binary; use a deterministic local stub
    // that advertises the same reflection flags and answers get_commands
    // the way an empty Pi inventory does, so the adapter assertions below
    // run identically with or without a real Pi install.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fk-pi-offline-"));
    const executable = path.join(dir, "pi");
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
import readline from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("  --no-tools, -nt                Disable all tools by default (built-in and extension)");
  console.log("  --exclude-tools, -xt <tools>   Comma-separated denylist of tool names or patterns (*)");
  console.log("  --no-mcp                       Disable built-in MCP support");
  process.exit(0);
}
const observer = await import(args[args.indexOf("-e") + 1]);
observer.default({
  on(event, fn) { if (event === "session_start") fn(); },
  getActiveTools: () => [],
  getAllTools: () => [],
  getCommands: () => [],
});
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, type } = JSON.parse(line);
  console.log(JSON.stringify({ type: "response", id, command: type, success: true, data: { commands: [] } }));
}
`,
      { mode: 0o700 },
    );
    const adapter = new PiProviderAdapter({ executable });
    try {
      const segment = await adapter.startSegment({ ...config(), readOnlyReflection: true });
      try {
        expect(segment.restorable).toBe(false);
        expect(segment.nativeSessionId).toBeUndefined();
      } finally {
        await adapter.stopSegment(segment, "interrupt");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
