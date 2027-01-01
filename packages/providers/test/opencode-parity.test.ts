import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newSegmentId } from "@pitchfork/core";
import type { CanonicalEvent, SegmentConfig, SegmentRecord } from "@pitchfork/core";
import {
  OpencodeProviderAdapter,
  buildOpencodeConfigContent,
  buildOpencodeTurnArgs,
  mapOpencodePermission,
} from "@pitchfork/providers";

interface CapturedInvocation {
  readonly argv: readonly string[];
  readonly configContent: string | null;
  readonly disableExternalSkills: string | null;
  readonly disableClaudeSkills: string | null;
  readonly instructionsFile?: {
    readonly path: string;
    readonly exists: boolean;
    readonly mode?: number;
    readonly dirMode?: number;
    readonly content?: string;
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-opencode-parity-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeOpencodeBinary(dir: string): {
  readonly executable: string;
  readonly captureFile: string;
  readCaptures(): CapturedInvocation[];
} {
  const executable = path.join(dir, "fake-opencode.mjs");
  const captureFile = path.join(dir, "captures.jsonl");
  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const captureFile = ${JSON.stringify(captureFile)};
const configContent = process.env.OPENCODE_CONFIG_CONTENT ?? null;
let instructionsFile;
if (configContent) {
  try {
    const parsed = JSON.parse(configContent);
    const firstPath = Array.isArray(parsed.instructions) ? parsed.instructions[0] : undefined;
    if (typeof firstPath === "string") {
      const exists = fs.existsSync(firstPath);
      instructionsFile = exists
        ? {
            path: firstPath,
            exists: true,
            mode: fs.statSync(firstPath).mode & 0o777,
            dirMode: fs.statSync(path.dirname(firstPath)).mode & 0o777,
            content: fs.readFileSync(firstPath, "utf8"),
          }
        : { path: firstPath, exists: false };
    }
  } catch {
    // ignore parse error in test fixture
  }
}

const record = {
  argv: process.argv.slice(2),
  configContent,
  disableExternalSkills: process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS ?? null,
  disableClaudeSkills: process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS ?? null,
  ...(instructionsFile ? { instructionsFile } : {}),
};
fs.appendFileSync(captureFile, JSON.stringify(record) + "\\n", "utf8");

const sessionIdx = process.argv.indexOf("--session");
const sessionID =
  sessionIdx !== -1 && process.argv[sessionIdx + 1] ? process.argv[sessionIdx + 1] : "oc_ses_1";

console.log(JSON.stringify({ type: "text", sessionID, part: { text: "ok" } }));
console.log(
  JSON.stringify({
    type: "step_finish",
    sessionID,
    part: { reason: "stop", tokens: { input: 12, output: 4, cache: { read: 6 } } },
  }),
);
`,
    { encoding: "utf8", mode: 0o700 },
  );

  return {
    executable,
    captureFile,
    readCaptures(): CapturedInvocation[] {
      if (!fs.existsSync(captureFile)) return [];
      return fs
        .readFileSync(captureFile, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as CapturedInvocation);
    },
  };
}

function makeConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  return {
    ownerId: "main",
    segmentId: newSegmentId(),
    role: "worker",
    systemInstructions: "# System Contract\nFollow Pitchfork rules.",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_secret_token_value",
      eagerTools: ["wiki_read", "thread_read"],
    },
    options: { permissionMode: "full" },
    ...overrides,
  };
}

async function collectTurn(
  adapter: OpencodeProviderAdapter,
  segment: Awaited<ReturnType<OpencodeProviderAdapter["startSegment"]>>,
  text: string,
  options?: SegmentConfig["options"],
): Promise<CanonicalEvent[]> {
  const events: CanonicalEvent[] = [];
  for await (const ev of adapter.sendTurn(segment, {
    clientRequestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    text,
    ...(options !== undefined ? { options } : {}),
  })) {
    events.push(ev);
  }
  return events;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("OpenCode parity pure builders", () => {
  it("maps permission modes with last-match-wins key order for OpenCode 1.19.6", () => {
    expect(mapOpencodePermission("full")).toEqual({ "*": "allow" });
    expect(mapOpencodePermission("ask")).toEqual({ "*": "ask" });

    const autoPerm = mapOpencodePermission("auto");
    expect(autoPerm).toEqual({ "*": "ask", edit: "allow" });
    expect(Object.keys(autoPerm ?? {})).toEqual(["*", "edit"]);

    const acceptEditsPerm = mapOpencodePermission("accept-edits");
    expect(acceptEditsPerm).toEqual({ "*": "ask", edit: "allow" });
    expect(Object.keys(acceptEditsPerm ?? {})).toEqual(["*", "edit"]);

    const planPerm = mapOpencodePermission("plan");
    expect(planPerm).toEqual({ "*": "ask", edit: "deny", bash: "deny" });
    expect(Object.keys(planPerm ?? {})).toEqual(["*", "edit", "bash"]);

    expect(mapOpencodePermission("read-only")).toEqual({ "*": "ask", edit: "deny", bash: "deny" });
    expect(mapOpencodePermission("full", true)).toEqual({ "*": "deny" });
    expect(mapOpencodePermission(undefined, false)).toBeUndefined();
  });

  it("builds OPENCODE_CONFIG_CONTENT with instructions, skills.paths, permission, mcp, and existing user config preserved", () => {
    const existingJson = JSON.stringify({
      theme: "dark",
      instructions: ["/user/global-rules.md"],
      skills: {
        paths: ["/user/skills", "/shared/skills"],
        urls: ["https://example.invalid/skills/"],
      },
      mcp: {
        other: { type: "local", command: ["echo", "hi"] },
      },
    });

    const parsed = JSON.parse(
      buildOpencodeConfigContent({
        mcpServer: {
          name: "pitchfork",
          url: "http://127.0.0.1:4770/mcp",
          bearerToken: "fk_tok_123",
        },
        toolTimeoutSec: 900,
        instructionsFiles: ["/tmp/pitchfork-oc-1/system.md", "/user/global-rules.md"],
        skillDirs: ["/shared/skills", "/runtime/skills/abc123"],
        permissionMode: "full",
        existingJson,
      }),
    ) as Record<string, unknown>;

    expect(parsed["theme"]).toBe("dark");
    expect(parsed["instructions"]).toEqual([
      "/user/global-rules.md",
      "/tmp/pitchfork-oc-1/system.md",
    ]);
    expect(parsed["skills"]).toEqual({
      paths: ["/user/skills", "/shared/skills", "/runtime/skills/abc123"],
      urls: ["https://example.invalid/skills/"],
    });
    expect(parsed["permission"]).toEqual({ "*": "allow" });
    expect(parsed["mcp"]).toEqual({
      other: { type: "local", command: ["echo", "hi"] },
      pitchfork: {
        type: "remote",
        url: "http://127.0.0.1:4770/mcp",
        headers: { Authorization: "Bearer fk_tok_123" },
        timeout: 900_000,
      },
    });
  });

  it("replaces inherited instructions when instructionMode is replace", () => {
    const parsed = JSON.parse(
      buildOpencodeConfigContent({
        instructionsFiles: ["/tmp/pitchfork-oc-2/system.md"],
        instructionMode: "replace",
        existingJson: JSON.stringify({ instructions: ["/user/old.md"] }),
      }),
    ) as Record<string, unknown>;

    expect(parsed["instructions"]).toEqual(["/tmp/pitchfork-oc-2/system.md"]);
  });

  it("enforces readOnlyReflection isolation in buildOpencodeConfigContent", () => {
    const parsed = JSON.parse(
      buildOpencodeConfigContent({
        mcpServer: {
          name: "pitchfork",
          url: "http://127.0.0.1:4770/mcp",
          bearerToken: "fk_should_not_appear",
        },
        instructionsFiles: ["/tmp/pitchfork-oc-ref/system.md"],
        skillDirs: ["/runtime/skills/abc123"],
        permissionMode: "full",
        readOnlyReflection: true,
        existingJson: JSON.stringify({
          theme: "dark",
          skills: { paths: ["/user/skills"] },
          mcp: { inherited: { type: "remote", url: "http://example.invalid/mcp" } },
        }),
      }),
    ) as Record<string, unknown>;

    expect(parsed["theme"]).toBe("dark");
    expect(parsed["instructions"]).toEqual(["/tmp/pitchfork-oc-ref/system.md"]);
    expect(parsed["skills"]).toBeUndefined();
    expect(parsed["mcp"]).toBeUndefined();
    expect(parsed["permission"]).toEqual({ "*": "deny" });
  });

  it("builds CLI turn args with --thinking, gated --auto, and --pure for readOnlyReflection", () => {
    const fullArgs = buildOpencodeTurnArgs({
      prompt: "Run tests",
      cwd: "/workspace/repo",
      model: "provider/model-1",
      sessionId: "oc_9",
      reasoningLevel: "high",
      permissionMode: "full",
    });
    expect(fullArgs).toEqual([
      "run",
      "--format",
      "json",
      "--thinking",
      "--dir",
      "/workspace/repo",
      "--model",
      "provider/model-1",
      "--session",
      "oc_9",
      "--variant",
      "high",
      "--auto",
      "--",
      "Run tests",
    ]);

    const askArgs = buildOpencodeTurnArgs({
      prompt: "Check status",
      permissionMode: "ask",
    });
    expect(askArgs).not.toContain("--auto");
    expect(askArgs).toContain("--thinking");

    const reflectionArgs = buildOpencodeTurnArgs({
      prompt: "Summarize",
      permissionMode: "full",
      readOnlyReflection: true,
    });
    expect(reflectionArgs).toContain("--pure");
    expect(reflectionArgs).not.toContain("--auto");
  });
});

describe("OpencodeProviderAdapter parity lifecycle", () => {
  it("reports parity capabilities (usage, permissionModes, reasoningLevels)", () => {
    const adapter = new OpencodeProviderAdapter();
    expect(adapter.capabilities()).toEqual({
      supportsToolFreeReflection: false,
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    });
  });

  it("passes instructions via 0o600 temp file, keeps turn-1 prompt clean, wires skills/mcp/permissions, and cleans up on stop", async () => {
    const dir = makeTempDir();
    const fake = createFakeOpencodeBinary(dir);
    const skillRoot = path.join(dir, "skills-bundle");
    fs.mkdirSync(path.join(skillRoot, "demo-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(skillRoot, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n",
      "utf8",
    );

    const prevEnvConfig = process.env["OPENCODE_CONFIG_CONTENT"];
    process.env["OPENCODE_CONFIG_CONTENT"] = JSON.stringify({ theme: "from-process-env" });

    const adapter = new OpencodeProviderAdapter({ executable: fake.executable });
    const config = makeConfig({
      cwd: dir,
      systemInstructions: "# Unique System Marker\nNever inline me into argv.",
      skillDirs: [skillRoot],
      toolTimeoutSec: 300,
      hydrationInput: {
        goal: "Verify parity",
        activeThreadsSummary: "(none)",
        recentEntriesText: "(new thread)",
      },
      options: {
        permissionMode: "full",
        model: "provider/model-alpha",
        reasoningLevel: "xhigh",
        envVars: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            theme: "from-opts-env",
            mcp: { userServer: { type: "local", command: ["node", "srv.js"] } },
          }),
        },
      },
    });

    try {
      const seg = await adapter.startSegment(config);
      expect(seg.restorable).toBe(true);

      const turn1Events = await collectTurn(adapter, seg, "Do turn one");
      expect(turn1Events.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(
        true,
      );

      const turn2Events = await collectTurn(adapter, seg, "Do turn two");
      expect(turn2Events.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(
        true,
      );

      const captures = fake.readCaptures();
      expect(captures).toHaveLength(2);

      const [first, second] = captures;
      if (!first || !second) {
        throw new Error("Expected two captured OpenCode invocations");
      }

      // Clean turn-1 prompt: includes hydration + user text, excludes systemInstructions and token.
      const firstPrompt = first.argv[first.argv.length - 1] ?? "";
      expect(firstPrompt).toContain("<pitchfork_hydration>");
      expect(firstPrompt).toContain("<goal>Verify parity</goal>");
      expect(firstPrompt).toContain("Do turn one");
      expect(firstPrompt).not.toContain("# Unique System Marker");
      expect(firstPrompt).not.toContain("Never inline me into argv.");
      expect(first.argv.join(" ")).not.toContain("fk_secret_token_value");
      expect(first.argv).toContain("--auto");
      expect(first.argv).toContain("--thinking");

      // Private 0o600 temp file inside 0o700 dir.
      expect(first.instructionsFile?.exists).toBe(true);
      expect(first.instructionsFile?.mode).toBe(0o600);
      expect(first.instructionsFile?.dirMode).toBe(0o700);
      expect(first.instructionsFile?.content).toBe(config.systemInstructions);

      // OPENCODE_CONFIG_CONTENT merges opts.envVars over process.env cleanly.
      const instructionsPath = first.instructionsFile?.path ?? "";
      expect(instructionsPath.length).toBeGreaterThan(0);
      const firstCfg = JSON.parse(first.configContent ?? "{}") as Record<string, unknown>;
      expect(firstCfg["theme"]).toBe("from-opts-env");
      expect(firstCfg["instructions"]).toEqual([instructionsPath]);
      expect(firstCfg["skills"]).toEqual({ paths: [skillRoot] });
      expect(firstCfg["permission"]).toEqual({ "*": "allow" });
      expect(firstCfg["mcp"]).toEqual({
        userServer: { type: "local", command: ["node", "srv.js"] },
        pitchfork: {
          type: "remote",
          url: "http://127.0.0.1:4770/mcp",
          headers: { Authorization: "Bearer fk_secret_token_value" },
          timeout: 300_000,
        },
      });

      // Turn 2 sends plain user text with --session and keeps native instructions file.
      const secondPrompt = second.argv[second.argv.length - 1] ?? "";
      expect(secondPrompt).toBe("Do turn two");
      expect(second.argv).toContain("--session");
      expect(second.argv).toContain("oc_ses_1");
      const secondCfg = JSON.parse(second.configContent ?? "{}") as Record<string, unknown>;
      expect(secondCfg["instructions"]).toEqual([instructionsPath]);

      // Temp file and parent directory exist before stopSegment, removed after stopSegment.
      const tempDir = path.dirname(instructionsPath);
      expect(fs.existsSync(instructionsPath)).toBe(true);
      await adapter.stopSegment(seg, "release");
      expect(fs.existsSync(instructionsPath)).toBe(false);
      expect(fs.existsSync(tempDir)).toBe(false);
    } finally {
      if (prevEnvConfig === undefined) {
        delete process.env["OPENCODE_CONFIG_CONTENT"];
      } else {
        process.env["OPENCODE_CONFIG_CONTENT"] = prevEnvConfig;
      }
    }
  });

  it("writes 0o600 instructions file and wires OPENCODE_CONFIG_CONTENT.instructions on resumed turns", async () => {
    const dir = makeTempDir();
    const fake = createFakeOpencodeBinary(dir);
    const adapter = new OpencodeProviderAdapter({ executable: fake.executable });
    const config = makeConfig({
      cwd: dir,
      systemInstructions: "# Resumed Contract\nUpdated wiki rules.",
      options: { permissionMode: "accept-edits" },
    });
    const record: SegmentRecord = {
      id: config.segmentId,
      ownerId: config.ownerId,
      provider: "opencode",
      host: "local",
      status: "active",
      nativeSessionId: "oc_resumed_42",
      startedAt: new Date().toISOString(),
    };

    const seg = await adapter.resumeSegment(record, config);
    await collectTurn(adapter, seg, "Continue work");

    const captures = fake.readCaptures();
    expect(captures).toHaveLength(1);
    const resumed = captures[0];
    if (!resumed) {
      throw new Error("Expected resumed OpenCode invocation");
    }

    expect(resumed.argv).toContain("--session");
    expect(resumed.argv).toContain("oc_resumed_42");
    expect(resumed.argv).not.toContain("--auto");
    expect(resumed.argv[resumed.argv.length - 1]).toBe("Continue work");

    expect(resumed.instructionsFile?.exists).toBe(true);
    expect(resumed.instructionsFile?.mode).toBe(0o600);
    expect(resumed.instructionsFile?.content).toBe(config.systemInstructions);

    const instructionsPath = resumed.instructionsFile?.path ?? "";
    expect(instructionsPath.length).toBeGreaterThan(0);
    const cfg = JSON.parse(resumed.configContent ?? "{}") as Record<string, unknown>;
    expect(cfg["instructions"]).toEqual([instructionsPath]);
    expect(cfg["permission"]).toEqual({ "*": "ask", edit: "allow" });
    expect(Object.keys(cfg["permission"] as Record<string, string>)).toEqual(["*", "edit"]);

    await adapter.stopSegment(seg, "release");
    expect(fs.existsSync(instructionsPath)).toBe(false);
  });

  it("materializes portable config.skills fallback when skillDirs is omitted and cleans up on stop", async () => {
    const dir = makeTempDir();
    const fake = createFakeOpencodeBinary(dir);
    const adapter = new OpencodeProviderAdapter({ executable: fake.executable });
    const config = makeConfig({
      cwd: dir,
      skills: [
        {
          slug: "portable-skill",
          name: "portable-skill",
          description: "Portable skill",
          content: "---\nname: portable-skill\ndescription: Portable skill\n---\n# Portable\n",
          sha256: "abc123",
        },
        {
          slug: "../escape",
          name: "bad",
          description: "Must be skipped",
          content: "bad",
          sha256: "def456",
        },
      ],
    });

    const seg = await adapter.startSegment(config);
    await collectTurn(adapter, seg, "Use portable skill");

    const [capture] = fake.readCaptures();
    const cfg = JSON.parse(capture?.configContent ?? "{}") as {
      skills?: { paths?: string[] };
    };
    expect(cfg.skills?.paths).toHaveLength(1);
    const skillsRoot = cfg.skills?.paths?.[0] ?? "";
    expect(skillsRoot.length).toBeGreaterThan(0);
    const skillFile = path.join(skillsRoot, "portable-skill", "SKILL.md");
    expect(fs.existsSync(skillFile)).toBe(true);
    expect(fs.statSync(skillFile).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(skillsRoot, "..", "escape"))).toBe(false);

    await adapter.stopSegment(seg, "release");
    expect(fs.existsSync(skillsRoot)).toBe(false);
  });

  it("isolates readOnlyReflection segments (no skills, no mcp, deny permissions, --pure, no --auto)", async () => {
    const dir = makeTempDir();
    const fake = createFakeOpencodeBinary(dir);
    const adapter = new OpencodeProviderAdapter({ executable: fake.executable });
    const config = makeConfig({
      cwd: dir,
      readOnlyReflection: true,
      systemInstructions: "# Reflection Only\nNo tools permitted.",
      skillDirs: ["/should/not/be/mounted"],
      options: {
        permissionMode: "full",
        envVars: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            skills: { paths: ["/user/skills"] },
            mcp: { leaked: { type: "remote", url: "http://example.invalid/mcp" } },
          }),
        },
      },
    });

    const seg = await adapter.startSegment(config);
    expect(seg.restorable).toBe(false);

    await collectTurn(adapter, seg, "Reflect on ledger");

    const [capture] = fake.readCaptures();
    if (!capture) {
      throw new Error("Expected reflection invocation");
    }
    expect(capture.argv).toContain("--pure");
    expect(capture.argv).not.toContain("--auto");
    expect(capture.disableExternalSkills).toBe("1");
    expect(capture.disableClaudeSkills).toBe("1");
    expect(capture.instructionsFile?.exists).toBe(true);
    expect(capture.instructionsFile?.mode).toBe(0o600);
    expect(capture.instructionsFile?.content).toBe(config.systemInstructions);

    const instructionsPath = capture.instructionsFile?.path ?? "";
    expect(instructionsPath.length).toBeGreaterThan(0);
    const cfg = JSON.parse(capture.configContent ?? "{}") as Record<string, unknown>;
    expect(cfg["instructions"]).toEqual([instructionsPath]);
    expect(cfg["skills"]).toBeUndefined();
    expect(cfg["mcp"]).toBeUndefined();
    expect(cfg["permission"]).toEqual({ "*": "deny" });

    await adapter.stopSegment(seg, "interrupt");
    expect(fs.existsSync(instructionsPath)).toBe(false);
  });
});
