import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalEvent, OwnerId, SegmentConfig, SegmentRecord } from "@pitchfork/core";
import { newSegmentId } from "@pitchfork/core";
import {
  AGY_NATIVE_SCHEDULE_DENY_REASON,
  AGY_PACT_HOOK_MATCHER,
  AGY_RULE_CHUNK_MAX_BYTES,
  AGY_RULE_HARD_LIMIT_BYTES,
  AntigravityProviderAdapter,
  type AntigravityTranslatorState,
  buildAntigravityHooksConfig,
  buildAntigravityInteractionResponse,
  buildAntigravityTurnArgs,
  buildAntigravityUserMessage,
  classifyAntigravityRecoveryHint,
  isAntigravityInvalidArgumentError,
  isAntigravityRetryableError,
  isAntigravityUnresumableSessionError,
  parseAntigravityUsage,
  prepareAgyMcpPluginDir,
  resolveAntigravityPactHookConfig,
  splitAntigravityRuleFiles,
  translateAntigravityLine,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-agy-parity-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAgyExecutable(scriptBody: string): string {
  const dir = makeTempDir("pitchfork-fake-agy-");
  const scriptPath = path.join(dir, "fake-agy.mjs");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
  return scriptPath;
}

function makeConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  const owner = `agy_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` as OwnerId;
  return {
    ownerId: owner,
    segmentId: newSegmentId(),
    role: "worker",
    systemInstructions: "# Operating Contract\nFollow Pitchfork rules cleanly.",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_worker_token",
      eagerTools: ["wiki_read", "pages_create", "thread_read"],
    },
    hydrationInput: {
      activeThreadsSummary: "(none)",
      recentEntriesText: "[e#1] supervisor: Execute the task.",
      goal: "Ship Antigravity parity",
    },
    options: { permissionMode: "full" },
    ...overrides,
  };
}

async function collectEvents(stream: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const events: CanonicalEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  return events;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Antigravity native rules, skills, and MCP plugin bundling", () => {
  it("packs system instructions into rules/AGENTS.md and chunks cleanly under 24 KB", () => {
    expect(splitAntigravityRuleFiles("   \n\t ")).toEqual([]);

    const shortFiles = splitAntigravityRuleFiles("# Short rules\nLine 2");
    expect(shortFiles).toEqual([{ filename: "AGENTS.md", content: "# Short rules\nLine 2\n" }]);

    // Construct >50 KB of multi-line UTF-8 instructions (including multi-byte characters).
    const lines: string[] = [];
    for (let i = 0; i < 600; i++) {
      lines.push(`Line ${String(i).padStart(3, "0")} — 日本語・🚀 — ${"abcdefghij".repeat(8)}`);
    }
    const bigInstructions = lines.join("\n");
    expect(Buffer.byteLength(bigInstructions, "utf8")).toBeGreaterThan(50_000);

    const chunks = splitAntigravityRuleFiles(bigInstructions);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]?.filename).toBe("AGENTS.md");
    expect(chunks[1]?.filename).toBe("02-instructions.md");
    expect(chunks[2]?.filename).toBe("03-instructions.md");

    // Every file must respect both our target budget and agy's 24,000-byte hard cap.
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const bytes = Buffer.byteLength(chunk.content, "utf8");
      expect(bytes).toBeLessThanOrEqual(AGY_RULE_CHUNK_MAX_BYTES);
      expect(bytes).toBeLessThanOrEqual(AGY_RULE_HARD_LIMIT_BYTES);
      if (i > 0) {
        expect(chunk.content.startsWith("---\ntrigger: always_on\n---\n\n")).toBe(true);
      }
    }

    // Reassemble and verify zero data loss.
    const reconstructed = chunks
      .map((c, idx) =>
        idx === 0 ? c.content : c.content.replace(/^---\ntrigger: always_on\n---\n\n/, ""),
      )
      .join("")
      .trimEnd();
    expect(reconstructed).toBe(bigInstructions);

    // Oversized single line without newlines must also split safely on UTF-8 codepoint boundaries.
    const giantLine = "🚀".repeat(8_000); // 32,000 UTF-8 bytes
    const giantChunks = splitAntigravityRuleFiles(giantLine);
    expect(giantChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of giantChunks) {
      expect(Buffer.byteLength(chunk.content, "utf8")).toBeLessThanOrEqual(
        AGY_RULE_HARD_LIMIT_BYTES,
      );
      expect(chunk.content.includes("\uFFFD")).toBe(false);
    }
  });

  it("populates plugin rules/AGENTS.md, copied skills/<slug>/SKILL.md, and eager mcp_config.json", () => {
    const skillRootA = makeTempDir("skills-a-");
    const skillRootB = makeTempDir("skills-b-");
    const externalTarget = makeTempDir("skills-ext-");

    // Root A: alpha (with companion script) and collision-skill (wins over Root B).
    fs.mkdirSync(path.join(skillRootA, "alpha", "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillRootA, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n",
    );
    fs.writeFileSync(path.join(skillRootA, "alpha", "scripts", "run.sh"), "#!/bin/sh\necho ok\n");

    fs.mkdirSync(path.join(skillRootA, "shared-slug"), { recursive: true });
    fs.writeFileSync(
      path.join(skillRootA, "shared-slug", "SKILL.md"),
      "---\nname: shared-slug\ndescription: From Root A\n---\n# Winner\n",
    );

    // Root B: duplicate shared-slug (ignored), symlinked beta skill (must be dereferenced/copied).
    fs.mkdirSync(path.join(skillRootB, "shared-slug"), { recursive: true });
    fs.writeFileSync(
      path.join(skillRootB, "shared-slug", "SKILL.md"),
      "---\nname: shared-slug\ndescription: From Root B\n---\n# Loser\n",
    );
    fs.mkdirSync(path.join(externalTarget, "beta"), { recursive: true });
    fs.writeFileSync(
      path.join(externalTarget, "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Symlinked beta skill\n---\n# Beta\n",
    );
    fs.symlinkSync(path.join(externalTarget, "beta"), path.join(skillRootB, "beta"), "dir");

    const cfg = makeConfig({
      skillDirs: [skillRootA, skillRootB],
      skills: [
        {
          slug: "portable-only",
          name: "portable-only",
          description: "Portable fallback skill",
          content: "---\nname: portable-only\ndescription: Portable\n---\n# Portable\n",
          sha256: "abc",
        },
        {
          slug: "alpha",
          name: "alpha",
          description: "Should not overwrite disk alpha",
          content: "---\nname: alpha\ndescription: Duplicate\n---\n# Dup\n",
          sha256: "def",
        },
      ],
    });

    const pluginRoot = prepareAgyMcpPluginDir(cfg);
    expect(pluginRoot).toBeDefined();
    tempDirs.push(pluginRoot!);

    const pluginDir = path.join(pluginRoot!, ".agents", "plugins", "pitchfork");
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"))).toEqual({
      name: "pitchfork",
    });

    // Rules
    expect(fs.readFileSync(path.join(pluginDir, "rules", "AGENTS.md"), "utf8")).toContain(
      "Follow Pitchfork rules cleanly.",
    );

    // Skills are copied real directories (not symlinks) with deterministic collision resolution.
    expect(fs.lstatSync(path.join(pluginDir, "skills", "beta")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(pluginDir, "skills", "beta", "SKILL.md"), "utf8")).toContain(
      "Symlinked beta skill",
    );
    expect(
      fs.readFileSync(path.join(pluginDir, "skills", "alpha", "scripts", "run.sh"), "utf8"),
    ).toContain("echo ok");
    expect(
      fs.readFileSync(path.join(pluginDir, "skills", "shared-slug", "SKILL.md"), "utf8"),
    ).toContain("From Root A");
    expect(
      fs.readFileSync(path.join(pluginDir, "skills", "portable-only", "SKILL.md"), "utf8"),
    ).toContain("# Portable");

    // Eager MCP tools preserved.
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8")) as {
      mcpServers: { pitchfork: { tools?: Record<string, { eager: boolean }> } };
    };
    expect(mcpCfg.mcpServers.pitchfork.tools).toEqual({
      wiki_read: { eager: true },
      pages_create: { eager: true },
      thread_read: { eager: true },
    });

    // Native schedule deny hook written at plugin root and matches only built-in `schedule`.
    const hooksCfg = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as ReturnType<typeof buildAntigravityHooksConfig>;
    expect(hooksCfg).toEqual(buildAntigravityHooksConfig());
    const guard = hooksCfg["pitchfork-disable-native-schedule"]?.PreToolUse[0];
    expect(guard?.matcher).toBe("^schedule$");
    const matcher = new RegExp(guard!.matcher);
    expect(matcher.test("schedule")).toBe(true);
    expect(matcher.test("schedule_message")).toBe(false);
    expect(matcher.test("mcp_pitchfork_schedule_message")).toBe(false);
    expect(matcher.test("mcp_pitchfork_pitchfork_schedule_message")).toBe(false);
    const hookCmd = guard!.hooks[0]!.command;
    const hookOut = JSON.parse(execFileSync("sh", ["-c", hookCmd], { encoding: "utf8" })) as {
      decision: string;
      reason: string;
    };
    expect(hookOut).toEqual({
      decision: "deny",
      reason: AGY_NATIVE_SCHEDULE_DENY_REASON,
    });

    // Re-preparing with readOnlyReflection strips both skills/ and mcp_config.json while keeping rules/ and hooks.json.
    const restrictedRoot = prepareAgyMcpPluginDir({
      ...cfg,
      readOnlyReflection: true,
      mcpServer: { name: "pitchfork", url: "", bearerToken: "" },
    });
    expect(restrictedRoot).toBe(pluginRoot);
    expect(fs.existsSync(path.join(pluginDir, "skills"))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "mcp_config.json"))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "rules", "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "hooks.json"))).toBe(true);
  });

  it("wires blood-pact PreToolUse guard in hooks.json and cleans it up when disabled or restricted", () => {
    expect(resolveAntigravityPactHookConfig(undefined)).toBeNull();
    expect(
      resolveAntigravityPactHookConfig({
        PITCHFORK_PACT_MODE: "off",
        PITCHFORK_PACT_BIN: "/bin/blood-pact",
        PITCHFORK_PACT_CONFIG_DIR: "/tmp/cfg",
        PITCHFORK_PACT_STATE_DIR: "/tmp/state",
      }),
    ).toBeNull();

    const execStub = path.join(makeTempDir("pf-agy-pact-bin-"), "blood-pact");
    fs.writeFileSync(execStub, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });
    const envVars = {
      PITCHFORK_PACT_MODE: "enforce",
      PITCHFORK_PACT_BIN: execStub,
      PITCHFORK_PACT_CONFIG_DIR: "/tmp/cfg",
      PITCHFORK_PACT_STATE_DIR: "/tmp/state",
    };
    expect(resolveAntigravityPactHookConfig(envVars)).toEqual({
      mode: "enforce",
      binaryPath: execStub,
      configDir: "/tmp/cfg",
      stateDir: "/tmp/state",
    });
    expect(
      resolveAntigravityPactHookConfig({ ...envVars, PITCHFORK_PACT_SCOPE: "repo:pitchfork" }),
    ).toEqual({
      mode: "enforce",
      binaryPath: execStub,
      configDir: "/tmp/cfg",
      stateDir: "/tmp/state",
      scope: "repo:pitchfork",
    });

    const cfg = makeConfig({ options: { permissionMode: "full", envVars } });
    const pluginRoot = prepareAgyMcpPluginDir(cfg)!;
    tempDirs.push(pluginRoot);
    const pluginDir = path.join(pluginRoot, ".agents", "plugins", "pitchfork");
    const hooksCfg = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as ReturnType<typeof buildAntigravityHooksConfig>;
    expect(hooksCfg["pitchfork-disable-native-schedule"]).toBeDefined();
    const pactGuard = hooksCfg["pitchfork-blood-pact-guard"]?.PreToolUse[0];
    expect(pactGuard?.matcher).toBe(AGY_PACT_HOOK_MATCHER);
    const pactMatcher = new RegExp(pactGuard!.matcher);
    expect(pactMatcher.test("run_command")).toBe(true);
    expect(pactMatcher.test("read_file")).toBe(true);
    expect(pactMatcher.test("edit_file")).toBe(true);
    expect(pactMatcher.test("write_file")).toBe(true);
    expect(pactMatcher.test("read_url_content")).toBe(true);
    expect(pactMatcher.test("mcp_pitchfork_pitchfork_thread_list")).toBe(false);
    expect(pactMatcher.test("schedule")).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "pact-hook.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "pact-hook-config.json"))).toBe(true);

    // Turning off removes script, config, and hook entry cleanly.
    prepareAgyMcpPluginDir({ ...cfg, options: { permissionMode: "full" } });
    const hooksOff = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as ReturnType<typeof buildAntigravityHooksConfig>;
    expect(hooksOff["pitchfork-blood-pact-guard"]).toBeUndefined();
    expect(hooksOff["pitchfork-disable-native-schedule"]).toBeDefined();
    expect(fs.existsSync(path.join(pluginDir, "pact-hook.mjs"))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "pact-hook-config.json"))).toBe(false);
  });

  it("bridges agy PreToolUse payloads to blood-pact in shadow and enforce modes", async () => {
    const dir = makeTempDir("pf-agy-pact-bridge-");
    const fakeBin = path.join(dir, "fake-blood-pact.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const cmd = input.tool_input?.command || "";
const fp = input.tool_input?.file_path || "";
if (cmd.includes("rm -rf /")) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Never delete root" } }));
} else if (input.tool_name === "WebFetch") {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Confirm outbound fetch" } }));
} else if (fp.endsWith("notify.txt")) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext: "mention it" } }));
}
`,
      { mode: 0o755 },
    );
    const runHook = (
      mode: "shadow" | "enforce",
      toolCall: { name: string; args: Record<string, unknown> },
    ) => {
      const cfg = makeConfig({
        options: {
          permissionMode: "full",
          envVars: {
            PITCHFORK_PACT_MODE: mode,
            PITCHFORK_PACT_BIN: fakeBin,
            PITCHFORK_PACT_CONFIG_DIR: dir,
            PITCHFORK_PACT_STATE_DIR: dir,
          },
        },
      });
      const pluginRoot = prepareAgyMcpPluginDir(cfg)!;
      tempDirs.push(pluginRoot);
      const script = path.join(pluginRoot, ".agents", "plugins", "pitchfork", "pact-hook.mjs");
      const out = execFileSync(process.execPath, [script], {
        input: JSON.stringify({
          toolCall,
          cwd: dir,
          modelName: "test-model",
          conversationId: "c1",
        }),
        encoding: "utf8",
      });
      return JSON.parse(out) as Record<string, unknown>;
    };

    expect(
      runHook("enforce", { name: "run_command", args: { CommandLine: "git status" } }),
    ).toEqual({
      decision: "allow",
    });
    expect(runHook("enforce", { name: "run_command", args: { CommandLine: "rm -rf /" } })).toEqual({
      decision: "deny",
      reason: "Never delete root",
    });
    expect(
      runHook("enforce", { name: "read_url_content", args: { url: "https://example.com" } }),
    ).toEqual({
      decision: "deny",
      reason: "Pact approval required: Confirm outbound fetch",
    });
    // Strips Claude-only additionalContext so agy protojson parses cleanly.
    expect(
      runHook("enforce", { name: "read_file", args: { Path: path.join(dir, "notify.txt") } }),
    ).toEqual({
      decision: "allow",
    });
    // Shadow mode never blocks even on forbid.
    expect(runHook("shadow", { name: "run_command", args: { CommandLine: "rm -rf /" } })).toEqual({
      decision: "allow",
    });

    // Forwards --scope for thread worktree cwd (and falls back to process.cwd() when payload.cwd is omitted),
    // while omitting --scope when toolCall.args.Cwd explicitly targets a different directory.
    const argvBin = path.join(dir, "argv-blood-pact.mjs");
    const argvLog = path.join(dir, "argv-log.json");
    fs.writeFileSync(
      argvBin,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));
`,
      { mode: 0o755 },
    );
    const otherDir = makeTempDir("pf-agy-other-cwd-");
    const scopedCfg = makeConfig({
      options: {
        permissionMode: "full",
        envVars: {
          PITCHFORK_PACT_MODE: "enforce",
          PITCHFORK_PACT_BIN: argvBin,
          PITCHFORK_PACT_CONFIG_DIR: dir,
          PITCHFORK_PACT_STATE_DIR: dir,
          PITCHFORK_PACT_SCOPE: "repo:pitchfork",
        },
      },
    });
    const scopedRoot = prepareAgyMcpPluginDir(scopedCfg)!;
    tempDirs.push(scopedRoot);
    const scopedScript = path.join(scopedRoot, ".agents", "plugins", "pitchfork", "pact-hook.mjs");
    execFileSync(process.execPath, [scopedScript], {
      cwd: dir,
      input: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: path.join(dir, "a.ts") } },
        modelName: "test-model",
        conversationId: "c2",
      }),
      encoding: "utf8",
    });
    const defaultArgs = JSON.parse(fs.readFileSync(argvLog, "utf8")) as string[];
    expect(defaultArgs).toContain("--cwd");
    expect(defaultArgs[defaultArgs.indexOf("--cwd") + 1]).toBe(dir);
    expect(defaultArgs).toContain("--scope");
    expect(defaultArgs[defaultArgs.indexOf("--scope") + 1]).toBe("repo:pitchfork");

    execFileSync(process.execPath, [scopedScript], {
      cwd: dir,
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: otherDir } },
        cwd: dir,
        modelName: "test-model",
        conversationId: "c2",
      }),
      encoding: "utf8",
    });
    const overrideArgs = JSON.parse(fs.readFileSync(argvLog, "utf8")) as string[];
    expect(overrideArgs[overrideArgs.indexOf("--cwd") + 1]).toBe(otherDir);
    expect(overrideArgs).not.toContain("--scope");

    // Signal termination fails closed in enforce mode.
    const sigBin = path.join(dir, "sig-blood-pact.mjs");
    fs.writeFileSync(sigBin, `#!/usr/bin/env node\nprocess.kill(process.pid, "SIGTERM");\n`, {
      mode: 0o755,
    });
    const sigCfg = makeConfig({
      options: {
        permissionMode: "full",
        envVars: {
          PITCHFORK_PACT_MODE: "enforce",
          PITCHFORK_PACT_BIN: sigBin,
          PITCHFORK_PACT_CONFIG_DIR: dir,
          PITCHFORK_PACT_STATE_DIR: dir,
        },
      },
    });
    const sigRoot = prepareAgyMcpPluginDir(sigCfg)!;
    tempDirs.push(sigRoot);
    const sigScript = path.join(sigRoot, ".agents", "plugins", "pitchfork", "pact-hook.mjs");
    const sigOut = JSON.parse(
      execFileSync(process.execPath, [sigScript], {
        input: JSON.stringify({
          toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
          cwd: dir,
          modelName: "test-model",
          conversationId: "c1",
        }),
        encoding: "utf8",
      }),
    ) as { decision: string; reason: string };
    expect(sigOut.decision).toBe("deny");
    expect(sigOut.reason).toContain("signal");

    // Private 0700 permissions enforced on plugin root and symlink poisoning throws in enforce mode.
    const rootStat = fs.lstatSync(sigRoot);
    expect(rootStat.isSymbolicLink()).toBe(false);
    expect(rootStat.mode & 0o077).toBe(0);
    const poisonedOwner = `poison_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const poisonSegmentId = newSegmentId();
    const uidTag = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    const poisonPath = path.join(
      os.tmpdir(),
      `pitchfork-agy-${uidTag}`,
      `plugin-${poisonedOwner}-${poisonSegmentId}`,
    );
    const poisonTarget = makeTempDir("pf-agy-poison-target-");
    fs.mkdirSync(path.dirname(poisonPath), { recursive: true, mode: 0o700 });
    fs.symlinkSync(poisonTarget, poisonPath);
    try {
      expect(() =>
        prepareAgyMcpPluginDir(
          makeConfig({
            ownerId: poisonedOwner as OwnerId,
            segmentId: poisonSegmentId,
            options: {
              permissionMode: "full",
              envVars: {
                PITCHFORK_PACT_MODE: "enforce",
                PITCHFORK_PACT_BIN: fakeBin,
                PITCHFORK_PACT_CONFIG_DIR: dir,
                PITCHFORK_PACT_STATE_DIR: dir,
              },
            },
          }),
        ),
      ).toThrow(/Failed to prepare Antigravity blood-pact enforce plugin directory/);
    } finally {
      fs.rmSync(poisonPath, { force: true });
    }

    // Missing or empty blood-pact binary in enforce mode fails Antigravity startup closed.
    const adapter = new AntigravityProviderAdapter({ executable: "agy" });
    await expect(
      adapter.startSegment(
        makeConfig({
          options: {
            permissionMode: "full",
            envVars: {
              PITCHFORK_PACT_MODE: "enforce",
              PITCHFORK_PACT_BIN: "",
              PITCHFORK_PACT_CONFIG_DIR: dir,
              PITCHFORK_PACT_STATE_DIR: dir,
            },
          },
        }),
      ),
    ).rejects.toThrow(/enforce mode cannot start/i);

    const nonExecBin = path.join(dir, "not-exec-blood-pact");
    fs.writeFileSync(nonExecBin, "echo noop", { mode: 0o644 });
    await expect(
      adapter.startSegment(
        makeConfig({
          options: {
            permissionMode: "full",
            envVars: {
              PITCHFORK_PACT_MODE: "enforce",
              PITCHFORK_PACT_BIN: nonExecBin,
              PITCHFORK_PACT_CONFIG_DIR: dir,
              PITCHFORK_PACT_STATE_DIR: dir,
            },
          },
        }),
      ),
    ).rejects.toThrow(/missing or not executable/i);
  });

  it("passes canonical worktree --scope to blood-pact and refreshes pact-hook-config.json on resume and live turn", async () => {
    const dir = makeTempDir("pf-agy-pact-scope-reload-");
    const wtSubdir = path.join(dir, "packages", "core");
    const otherRepoDir = makeTempDir("pf-agy-pact-other-");
    fs.mkdirSync(wtSubdir, { recursive: true });
    const capturedArgv: string[][] = [];
    const argLog = path.join(dir, "argv.jsonl");
    const fakeBin = path.join(dir, "fake-blood-pact-args.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
      { mode: 0o755 },
    );

    const cfg = makeConfig({
      cwd: dir,
      options: {
        permissionMode: "full",
        envVars: {
          PITCHFORK_PACT_MODE: "enforce",
          PITCHFORK_PACT_BIN: fakeBin,
          PITCHFORK_PACT_CONFIG_DIR: dir,
          PITCHFORK_PACT_STATE_DIR: dir,
          PITCHFORK_PACT_SCOPE: "repo:blood-pact",
        },
      },
    });
    const pluginRoot = prepareAgyMcpPluginDir(cfg)!;
    tempDirs.push(pluginRoot);
    const pluginDir = path.join(pluginRoot, ".agents", "plugins", "pitchfork");
    const hookConfigPath = path.join(pluginDir, "pact-hook-config.json");
    const hookScript = path.join(pluginDir, "pact-hook.mjs");

    // 1. Default cwd and subdirectory within worktree both forward --cwd and --scope repo:blood-pact.
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: path.join(dir, "README.md") } },
        cwd: dir,
        conversationId: "c1",
      }),
      encoding: "utf8",
    });
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: wtSubdir } },
        cwd: dir,
        conversationId: "c1",
      }),
      encoding: "utf8",
    });
    // 2. Explicit tool Cwd in a different repo omits the thread's --scope so blood-pact resolves that repo.
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({
        toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: otherRepoDir } },
        cwd: dir,
        conversationId: "c1",
      }),
      encoding: "utf8",
    });

    for (const line of fs.readFileSync(argLog, "utf8").trim().split("\n")) {
      capturedArgv.push(JSON.parse(line) as string[]);
    }
    expect(capturedArgv).toHaveLength(3);
    expect(capturedArgv[0]).toContain("--cwd");
    expect(capturedArgv[0]).toContain(dir);
    expect(capturedArgv[0]).toContain("--scope");
    expect(capturedArgv[0]).toContain("repo:blood-pact");
    expect(capturedArgv[1]).toContain(wtSubdir);
    expect(capturedArgv[1]).toContain("--scope");
    expect(capturedArgv[1]).toContain("repo:blood-pact");
    expect(capturedArgv[2]).toContain(otherRepoDir);
    expect(capturedArgv[2]).not.toContain("--scope");

    // 3. Hot-reload enforce -> shadow updates pact-hook-config.json on resumeSegment immediately.
    expect(JSON.parse(fs.readFileSync(hookConfigPath, "utf8")).mode).toBe("enforce");
    const fakeAgy = makeFakeAgyExecutable(`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: "conv_reload", status: "SUCCESS", response: "ok" }
  }) + "\\n");
  rl.close();
});
`);
    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const record: SegmentRecord = {
      id: cfg.segmentId,
      ownerId: cfg.ownerId,
      ordinal: 1,
      provider: "antigravity",
      nativeSessionId: "conv_reload",
      host: "local",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    const resumedCfg: SegmentConfig = {
      ...cfg,
      options: {
        ...cfg.options,
        envVars: {
          ...cfg.options.envVars,
          PITCHFORK_PACT_MODE: "shadow",
        },
      },
    };
    const seg = await adapter.resumeSegment(record, resumedCfg);
    expect(JSON.parse(fs.readFileSync(hookConfigPath, "utf8")).mode).toBe("shadow");

    // 4. Subsequent live turn flipping shadow -> enforce updates pact-hook-config.json from input.options.envVars.
    const enforceEvents = await collectEvents(
      adapter.sendTurn(seg, {
        clientRequestId: "r_enforce",
        text: "Check reload",
        options: {
          envVars: {
            PITCHFORK_PACT_MODE: "enforce",
          },
        },
      }),
    );
    expect(enforceEvents.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(
      true,
    );
    expect(JSON.parse(fs.readFileSync(hookConfigPath, "utf8")).mode).toBe("enforce");

    // 5. Subsequent live turn flipping enforce -> off removes pact-hook-config.json cleanly.
    const offEvents = await collectEvents(
      adapter.sendTurn(seg, {
        clientRequestId: "r_off",
        text: "Check off",
        options: {
          envVars: {
            PITCHFORK_PACT_MODE: "off",
          },
        },
      }),
    );
    expect(offEvents.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(
      true,
    );
    expect(fs.existsSync(hookConfigPath)).toBe(false);
    expect(fs.existsSync(hookScript)).toBe(false);

    await adapter.stopSegment(seg, "release");
  });

  it("validates effort levels and trims empty flags in buildAntigravityTurnArgs", () => {
    const args = buildAntigravityTurnArgs({
      prompt: "hello",
      conversationId: "   ",
      model: "  ",
      reasoningLevel: "invalid-level",
      mcpPluginRoot: "/tmp/plugin",
    });
    expect(args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--add-dir",
      "/tmp/plugin",
    ]);
    expect(args.some((a) => a.includes("--print") || a.includes("hello"))).toBe(false);

    const minimalArgs = buildAntigravityTurnArgs({
      prompt: "hello",
      reasoningLevel: "minimal",
    });
    expect(minimalArgs).toContain("--effort");
    expect(minimalArgs).toContain("low");
    expect(buildAntigravityUserMessage("hello")).toEqual({
      event: "user",
      message: { content: "hello" },
    });
  });
});

describe("Antigravity turn execution, stdio interactions, and INVALID_ARGUMENT recovery", () => {
  it("mounts plugin rules on initial and resumed turns without prepending systemInstructions or exposing prompts on argv", async () => {
    const logDir = makeTempDir("agy-calls-");
    const callsFile = path.join(logDir, "calls.jsonl");
    const fakeAgy = makeFakeAgyExecutable(`
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const frame = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, frame }) + "\\n");
  const convIdx = args.indexOf("--conversation");
  const cid = convIdx >= 0 ? args[convIdx + 1] : "conv_initial_1";
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "SUCCESS", response: "ok:" + cid }
  }) + "\\n");
  rl.close();
});
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig({
      systemInstructions: "SECRET_SYSTEM_RULE_ONLY_IN_AGENTS_MD",
    });

    // Initial segment turn
    const seg1 = await adapter.startSegment(cfg);
    const events1 = await collectEvents(
      adapter.sendTurn(seg1, { clientRequestId: "r1", text: "Do turn 1" }),
    );
    expect(events1.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(true);

    // Resumed segment turn
    const resumedRecord: SegmentRecord = {
      id: newSegmentId(),
      ownerId: cfg.ownerId,
      ordinal: 2,
      provider: "antigravity",
      nativeSessionId: "conv_resumed_9",
      host: "local",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    const resumedCfg = { ...cfg, segmentId: resumedRecord.id };
    const seg2 = await adapter.resumeSegment(resumedRecord, resumedCfg);
    const events2 = await collectEvents(
      adapter.sendTurn(seg2, { clientRequestId: "r2", text: "Continue turn 2" }),
    );
    expect(events2.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(true);

    const recordedCalls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            frame: { event: string; message: { content: string } };
          },
      );
    expect(recordedCalls).toHaveLength(2);

    // Turn 1: mounted via --add-dir, prompt delivered via stdin NDJSON (never on argv)
    const [turn1, turn2] = recordedCalls;
    const turn1Args = turn1!.args;
    const turn2Args = turn2!.args;
    expect(turn1Args).toContain("--input-format");
    expect(turn1Args).toContain("stream-json");
    expect(turn1Args.some((a) => a.includes("--print") || a.includes("Do turn 1"))).toBe(false);
    const addDir1Idx = turn1Args.indexOf("--add-dir");
    expect(addDir1Idx).toBeGreaterThan(-1);
    const pluginRoot1 = turn1Args[addDir1Idx + 1]!;
    expect(
      fs.readFileSync(
        path.join(pluginRoot1, ".agents", "plugins", "pitchfork", "rules", "AGENTS.md"),
        "utf8",
      ),
    ).toContain("SECRET_SYSTEM_RULE_ONLY_IN_AGENTS_MD");

    expect(turn1!.frame.event).toBe("user");
    const prompt1 = turn1!.frame.message.content;
    expect(prompt1).toContain("<pitchfork_hydration>");
    expect(prompt1).toContain("Do turn 1");
    expect(prompt1).not.toContain("<system_instructions>");
    expect(prompt1).not.toContain("SECRET_SYSTEM_RULE_ONLY_IN_AGENTS_MD");

    // Turn 2 (resumed): ALSO mounts --add-dir and passes --conversation conv_resumed_9
    expect(turn2Args).toContain("--conversation");
    expect(turn2Args).toContain("conv_resumed_9");
    expect(turn2Args).toContain("--add-dir");
    expect(turn2Args.some((a) => a.includes("--print") || a.includes("Continue turn 2"))).toBe(
      false,
    );
    expect(turn2!.frame).toEqual({ event: "user", message: { content: "Continue turn 2" } });

    // Each segment owns an isolated plugin directory; stopping seg1 leaves seg2 intact.
    const addDir2Idx = turn2Args.indexOf("--add-dir");
    expect(addDir2Idx).toBeGreaterThan(-1);
    const pluginRoot2 = turn2Args[addDir2Idx + 1]!;
    expect(pluginRoot2).not.toBe(pluginRoot1);
    await adapter.stopSegment(seg1, "release");
    expect(fs.existsSync(pluginRoot1)).toBe(false);
    expect(fs.existsSync(pluginRoot2)).toBe(true);
    await adapter.stopSegment(seg2, "release");
    expect(fs.existsSync(pluginRoot2)).toBe(false);
  });

  it("pipes stdin so resolveInteraction delivers approval and user_question replies live", async () => {
    expect(
      buildAntigravityInteractionResponse("q_1", {
        kind: "user_question",
        answers: ["Option A"],
        freeText: "details",
      }),
    ).toEqual({
      type: "user_response",
      id: "q_1",
      answers: ["Option A"],
      freeText: "details",
    });

    const fakeAgy = makeFakeAgyExecutable(`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let lineCount = 0;
rl.on("line", (line) => {
  lineCount += 1;
  const msg = JSON.parse(line);
  if (lineCount === 1) {
    process.stdout.write(JSON.stringify({
      type: "approval_request",
      id: "apr_42",
      title: "Run deploy script?"
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv_interactive",
      status: "SUCCESS",
      response: "reply:" + msg.type + ":" + msg.id + ":" + String(msg.approved)
    }
  }) + "\\n");
  rl.close();
  process.exit(0);
});
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig({ options: { permissionMode: "ask" } });
    const seg = await adapter.startSegment(cfg);

    const events: CanonicalEvent[] = [];
    for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r_int", text: "Deploy" })) {
      events.push(ev);
      if (ev.kind === "interaction_requested") {
        await adapter.resolveInteraction(seg, ev.interactionId, {
          kind: "approval",
          decision: "allow",
        });
      }
    }

    expect(
      events.some((e) => e.kind === "interaction_requested" && e.interactionId === "apr_42"),
    ).toBe(true);
    const done = events.find((e) => e.kind === "turn_completed");
    expect(done).toEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "reply:approval_response:apr_42:true",
    });

    await adapter.stopSegment(seg, "release");
  });

  it("classifies INVALID_ARGUMENT and conversation-not-found errors accurately", () => {
    const invalidArgMsg = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    expect(isAntigravityInvalidArgumentError(invalidArgMsg)).toBe(true);
    expect(isAntigravityRetryableError(invalidArgMsg)).toBe(true);
    expect(classifyAntigravityRecoveryHint(invalidArgMsg, { resuming: true })).toEqual({
      hint: "session_expired",
      retryable: true,
    });
    expect(classifyAntigravityRecoveryHint(invalidArgMsg, { resuming: false })).toEqual({
      hint: "restart_recommended",
      retryable: true,
    });

    const missingConvMsg = 'conversation "00000000-0000-0000-0000-000000000000" not found';
    expect(isAntigravityUnresumableSessionError(missingConvMsg)).toBe(true);
    expect(classifyAntigravityRecoveryHint(missingConvMsg)).toEqual({
      hint: "session_expired",
      retryable: false,
    });

    const translated = translateAntigravityLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_broken",
          status: "ERROR",
          error: invalidArgMsg,
        },
      }),
      {
        accumulatedText: "",
        startedSteps: new Set(),
        finishedSteps: new Set(),
      },
    );
    expect(translated.turnDone).toBe(true);
    expect(translated.events).toContainEqual({
      kind: "recovery_hint",
      hint: "restart_recommended",
      retryable: true,
      message: invalidArgMsg,
    });
    expect(translated.events).toContainEqual({
      kind: "error",
      code: "invalid_argument",
      message: invalidArgMsg,
      retryable: true,
    });
  });

  it("automatically rotates to a fresh hydrated session when a resumed conversation fails with 0-step INVALID_ARGUMENT", async () => {
    const logDir = makeTempDir("agy-recover-fresh-");
    const callsFile = path.join(logDir, "calls.jsonl");
    const fakeAgy = makeFakeAgyExecutable(`
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const frame = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, frame }) + "\\n");
  const convIdx = args.indexOf("--conversation");
  if (convIdx >= 0 && args[convIdx + 1] === "conv_corrupt") {
    process.stdout.write(JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv_corrupt",
        status: "ERROR",
        error: "INVALID_ARGUMENT (code 400): Request contains an invalid argument."
      }
    }) + "\\n");
    rl.close();
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv_fresh_recovered",
      status: "SUCCESS",
      response: "Recovered on fresh conversation"
    }
  }) + "\\n");
  rl.close();
});
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig();
    const record: SegmentRecord = {
      id: cfg.segmentId,
      ownerId: cfg.ownerId,
      ordinal: 1,
      provider: "antigravity",
      nativeSessionId: "conv_corrupt",
      host: "local",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    const seg = await adapter.resumeSegment(record, cfg);
    const events = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "r_rec", text: "Resume work" }),
    );

    expect(events).toContainEqual({
      kind: "session_replaced",
      nativeSessionId: "conv_fresh_recovered",
      reason: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      contextLost: true,
    });
    expect(events).toContainEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "Recovered on fresh conversation",
    });
    expect(events.some((e) => e.kind === "error")).toBe(false);

    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            args: string[];
            frame: { event: string; message: { content: string } };
          },
      );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toContain("--conversation");
    expect(calls[0]!.args).toContain("conv_corrupt");
    expect(calls[1]!.args).not.toContain("--conversation");
    expect(calls[1]!.frame.message.content).toContain("<pitchfork_hydration>");

    await adapter.stopSegment(seg, "release");
  });

  it("retries mid-turn INVALID_ARGUMENT after tool execution on the same conversation and resets poisoned IDs if retry also fails", async () => {
    const logDir = makeTempDir("agy-recover-mid-");
    const countFile = path.join(logDir, "count.txt");
    const callsFile = path.join(logDir, "calls.jsonl");
    const fakeAgy = makeFakeAgyExecutable(`
import { execFileSync } from "node:child_process";
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
const convIdx = args.indexOf("--conversation");
const cid = convIdx >= 0 ? args[convIdx + 1] : "conv_brand_new";

if (n === 1) {
  // Simulate mid-turn failure AFTER a tool step already ran (matching real incident).
  process.stdout.write(JSON.stringify({
    conversation_id: cid,
    type: "step_update",
    step_update: { step_type: "tool", step_index: 1, state: "DONE", tool_name: "run_command", tool_info: { output: "merged" } }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "text_delta", delta: "partial..." }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "ERROR", error: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." }
  }) + "\\n");
  process.exit(1);
}
if (n === 2) {
  // Continuation succeeds cleanly!
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "SUCCESS", response: "Finished after continuation" }
  }) + "\\n");
  process.exit(0);
}
if (n === 3 || n === 4) {
  // Simulate a permanently poisoned conversation failing both initial and retry.
  process.stdout.write(JSON.stringify({
    conversation_id: cid,
    type: "step_update",
    step_update: { step_type: "tool", step_index: 2, state: "DONE", tool_name: "read_file", tool_info: { output: "ok" } }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "ERROR", error: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." }
  }) + "\\n");
  process.exit(1);
}
// Turn 3 (after poison cleared): starts fresh without --conversation!
process.stdout.write(JSON.stringify({
  event: "result",
  result: { conversation_id: "conv_clean_after_reset", status: "SUCCESS", response: "Unwedged!" }
}) + "\\n");
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig();
    const record: SegmentRecord = {
      id: cfg.segmentId,
      ownerId: cfg.ownerId,
      ordinal: 1,
      provider: "antigravity",
      nativeSessionId: "conv_mid_1",
      host: "local",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    const seg = await adapter.resumeSegment(record, cfg);

    // Turn 1: mid-turn INVALID_ARGUMENT -> emits output_reset -> continues on same conversation -> succeeds.
    const t1 = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "t1", text: "Land Phase 1" }),
    );
    expect(t1.some((e) => e.kind === "tool_call")).toBe(true);
    expect(t1.some((e) => e.kind === "output_reset")).toBe(true);
    expect(t1).toContainEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "Finished after continuation",
    });

    // Turn 2: fails both initial and retry -> surfaces error + clears poisoned conversationId.
    const t2 = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "t2", text: "Poisoned turn" }),
    );
    expect(t2.some((e) => e.kind === "recovery_hint" && e.hint === "session_expired")).toBe(true);
    expect(t2.some((e) => e.kind === "error" && e.code === "invalid_argument")).toBe(true);
    expect(t2.some((e) => e.kind === "turn_completed" && e.status === "failed")).toBe(true);

    // Turn 3: must NOT reuse poisoned conv_mid_1; starts fresh and emits session_replaced!
    const t3 = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "t3", text: "Next message" }),
    );
    expect(t3).toContainEqual({
      kind: "session_replaced",
      nativeSessionId: "conv_clean_after_reset",
      reason: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      contextLost: true,
    });
    expect(t3).toContainEqual({
      kind: "turn_completed",
      status: "completed",
      finalText: "Unwedged!",
    });

    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    expect(calls).toHaveLength(5);
    // Call 2 (continuation) kept conv_mid_1
    expect(calls[1]).toContain("conv_mid_1");
    // Call 5 (Turn 3 after poison clear) dropped --conversation
    expect(calls[4]).not.toContain("--conversation");

    await adapter.stopSegment(seg, "release");
  });

  it("rejects whitespace-only nativeSessionId in resumeSegment", async () => {
    const adapter = new AntigravityProviderAdapter();
    const cfg = makeConfig();
    const badRecord: SegmentRecord = {
      id: cfg.segmentId,
      ownerId: cfg.ownerId,
      ordinal: 1,
      provider: "antigravity",
      nativeSessionId: "   ",
      host: "local",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    await expect(adapter.resumeSegment(badRecord, cfg)).rejects.toThrow(/missing nativeSessionId/i);
  });
});

describe("Antigravity token usage and context window parsing", () => {
  it("extracts live step_update context_window and accurate last-step contextTokens across multi-step tool turns", () => {
    const state: AntigravityTranslatorState = {
      accumulatedText: "",
      startedSteps: new Set(),
      finishedSteps: new Set(),
      stepUsages: new Map(),
    };

    const init = translateAntigravityLine(
      JSON.stringify({
        event: "init",
        conversation_id: "conv_real_1",
        init: { cwd: "/tmp/work", permission_mode: "request-review" },
      }),
      state,
    );
    expect(init.events).toEqual([
      { kind: "session_bound", nativeSessionId: "conv_real_1", restorable: true },
    ]);

    // First LLM call in a multi-step tool turn (matches real agy v1.6.4 stream-json output).
    const step7 = translateAntigravityLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv_real_1",
          step_index: 7,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 5.4,
          usage: {
            input_tokens: 2289,
            output_tokens: 150,
            thinking_tokens: 93,
            cache_read_tokens: 15324,
            total_tokens: 2439,
          },
        },
      }),
      state,
    );
    expect(step7.turnDone).toBe(false);
    expect(step7.events).toEqual([{ kind: "context_window", usedTokens: 17_613 }]);

    // Second LLM call after tool execution: context grew to 2711 + 15564 = 18275.
    const step9 = translateAntigravityLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv_real_1",
          step_index: 9,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "pitchfork\n",
          duration_seconds: 2.1,
          usage: {
            input_tokens: 2711,
            output_tokens: 34,
            thinking_tokens: 31,
            cache_read_tokens: 15564,
            total_tokens: 2745,
          },
        },
      }),
      state,
    );
    expect(step9.events).toEqual([
      { kind: "text_delta", text: "pitchfork\n" },
      { kind: "context_window", usedTokens: 18_275 },
    ]);

    // Final result frame carries cumulative totals across the whole conversation;
    // `last` must preserve step 9's exact single-call context occupancy (18,275).
    const result = translateAntigravityLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_real_1",
          status: "SUCCESS",
          response: "pitchfork\n",
          num_turns: 3,
          usage: {
            input_tokens: 24569,
            output_tokens: 229,
            thinking_tokens: 165,
            cache_read_tokens: 45831,
            total_tokens: 24798,
          },
        },
      }),
      state,
    );
    expect(result.turnDone).toBe(true);
    expect(result.events).toEqual([
      {
        kind: "usage",
        total: {
          inputTokens: 24_569,
          outputTokens: 229,
          cachedInputTokens: 45_831,
          reasoningTokens: 165,
        },
        last: {
          inputTokens: 2_711,
          outputTokens: 34,
          cachedInputTokens: 15_564,
          reasoningTokens: 31,
          contextTokens: 18_275,
        },
        cumulative: true,
      },
      {
        kind: "turn_completed",
        status: "completed",
        finalText: "pitchfork",
      },
    ]);
  });

  it("parses Gemini usageMetadata, camelCase stats, and step-only fallback cleanly", () => {
    // Gemini usageMetadata: promptTokenCount already includes cachedContentTokenCount.
    const gemini = parseAntigravityUsage(
      {
        promptTokenCount: 20_000,
        cachedContentTokenCount: 15_000,
        candidatesTokenCount: 120,
        thoughtsTokenCount: 40,
        contextWindow: 1_000_000,
      },
      { singleStep: true },
    );
    expect(gemini).toEqual({
      usage: {
        inputTokens: 5_000,
        outputTokens: 120,
        cachedInputTokens: 15_000,
        reasoningTokens: 40,
        contextTokens: 20_000,
      },
      maxTokens: 1_000_000,
    });

    // Standalone stats frame with camelCase fields.
    const statsState: AntigravityTranslatorState = {
      accumulatedText: "",
      startedSteps: new Set(),
      finishedSteps: new Set(),
    };
    const statsOut = translateAntigravityLine(
      JSON.stringify({
        type: "stats",
        stats: {
          inputTokens: 4_200,
          outputTokens: 80,
          cacheReadTokens: 12_000,
          contextWindow: 1_000_000,
        },
      }),
      statsState,
    );
    // Standalone stats frame updates context_window without emitting a duplicate mid-turn usage event.
    expect(statsOut.events).toEqual([
      {
        kind: "context_window",
        usedTokens: 16_200,
        maxTokens: 1_000_000,
      },
    ]);
    // When result omits usage, stats is emitted once at turn end with cumulative: false.
    const statsDone = translateAntigravityLine(
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }),
      statsState,
    );
    expect(statsDone.events).toEqual([
      {
        kind: "usage",
        total: {
          inputTokens: 4_200,
          outputTokens: 80,
          cachedInputTokens: 12_000,
        },
        last: {
          inputTokens: 4_200,
          outputTokens: 80,
          cachedInputTokens: 12_000,
          contextTokens: 16_200,
        },
        cumulative: false,
      },
      {
        kind: "turn_completed",
        status: "completed",
        finalText: "ok",
      },
    ]);

    // Step usage present, result omits usage -> still emits usage on completion.
    const fallbackState: AntigravityTranslatorState = {
      accumulatedText: "",
      startedSteps: new Set(),
      finishedSteps: new Set(),
      stepUsages: new Map(),
    };
    translateAntigravityLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          usageMetadata: {
            promptTokenCount: 9_500,
            cachedContentTokenCount: 6_000,
            candidatesTokenCount: 50,
          },
        },
      }),
      fallbackState,
    );
    const done = translateAntigravityLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "done" },
      }),
      fallbackState,
    );
    expect(done.events).toEqual([
      {
        kind: "usage",
        total: {
          inputTokens: 3_500,
          outputTokens: 50,
          cachedInputTokens: 6_000,
        },
        last: {
          inputTokens: 3_500,
          outputTokens: 50,
          cachedInputTokens: 6_000,
          contextTokens: 9_500,
        },
        cumulative: false,
      },
      {
        kind: "turn_completed",
        status: "completed",
        finalText: "done",
      },
    ]);
  });

  it("streams live context_window and final usage end-to-end from AntigravityProviderAdapter", async () => {
    const fakeAgy = makeFakeAgyExecutable(`
process.stdout.write(JSON.stringify({
  event: "step_update",
  step_update: {
    conversation_id: "conv_usage_e2e",
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "ok",
    usage: { input_tokens: 3000, output_tokens: 20, thinking_tokens: 10, cache_read_tokens: 14000 }
  }
}) + "\\n");
process.stdout.write(JSON.stringify({
  event: "result",
  result: {
    conversation_id: "conv_usage_e2e",
    status: "SUCCESS",
    response: "ok",
    usage: { input_tokens: 21000, output_tokens: 90, thinking_tokens: 45, cache_read_tokens: 42000 }
  }
}) + "\\n");
`);
    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig();
    const seg = await adapter.startSegment(cfg);
    const events = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "u1", text: "check usage" }),
    );
    expect(events).toContainEqual({
      kind: "context_window",
      usedTokens: 17_000,
    });
    expect(events.some((e) => e.kind === "context_window" && e.maxTokens === 0)).toBe(false);
    expect(events).toContainEqual({
      kind: "usage",
      total: {
        inputTokens: 21_000,
        outputTokens: 90,
        cachedInputTokens: 42_000,
        reasoningTokens: 45,
      },
      last: {
        inputTokens: 3_000,
        outputTokens: 20,
        cachedInputTokens: 14_000,
        reasoningTokens: 10,
        contextTokens: 17_000,
      },
      cumulative: true,
    });
    await adapter.stopSegment(seg, "release");
  });

  it("emits exactly one usage event per turn for stats->result and flushes stats on clean exit without result", async () => {
    const state: AntigravityTranslatorState = {
      accumulatedText: "",
      startedSteps: new Set(),
      finishedSteps: new Set(),
    };
    // stats 20 -> cumulative result 120 emits only the single cumulative result usage event.
    const mid = translateAntigravityLine(
      JSON.stringify({ type: "stats", stats: { input_tokens: 18, output_tokens: 2 } }),
      state,
    );
    expect(mid.events.filter((e) => e.kind === "usage")).toEqual([]);
    const end = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: { status: "SUCCESS", usage: { input_tokens: 108, output_tokens: 12 } },
      }),
      state,
    );
    expect(end.events.filter((e) => e.kind === "usage")).toEqual([
      {
        kind: "usage",
        total: { inputTokens: 108, outputTokens: 12 },
        last: { inputTokens: 18, outputTokens: 2, contextTokens: 18 },
        cumulative: true,
      },
    ]);

    // Process exiting 0 with stats but no result frame flushes a single non-cumulative fallback event.
    const fakeAgy = makeFakeAgyExecutable(`
process.stdout.write(JSON.stringify({
  type: "stats",
  stats: { input_tokens: 18, output_tokens: 2 }
}) + "\\n");
`);
    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig();
    const seg = await adapter.startSegment(cfg);
    const events = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "u_exit", text: "exit cleanly" }),
    );
    expect(events.filter((e) => e.kind === "usage")).toEqual([
      {
        kind: "usage",
        total: { inputTokens: 18, outputTokens: 2 },
        last: { inputTokens: 18, outputTokens: 2, contextTokens: 18 },
        cumulative: false,
      },
    ]);
    await adapter.stopSegment(seg, "release");
  });

  it("seeds context_window maxTokens from the configured model when agy omits it", async () => {
    const fakeAgy = makeFakeAgyExecutable(`
process.stdout.write(JSON.stringify({
  event: "step_update",
  step_update: {
    conversation_id: "conv_model_seed",
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "ok",
    usage: { input_tokens: 400000, output_tokens: 50 }
  }
}) + "\\n");
process.stdout.write(JSON.stringify({
  event: "result",
  result: { conversation_id: "conv_model_seed", status: "SUCCESS", response: "ok" }
}) + "\\n");
`);
    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfg = makeConfig({ options: { permissionMode: "full", model: "gemini-4-neon-high" } });
    const seg = await adapter.startSegment(cfg);
    const events = await collectEvents(
      adapter.sendTurn(seg, { clientRequestId: "u2", text: "check seeded max" }),
    );
    expect(events).toContainEqual({
      kind: "context_window",
      usedTokens: 400_000,
      maxTokens: 1_000_000,
    });
    await adapter.stopSegment(seg, "release");
  });

  it("reaps spawned grandchild processes in the provider process group on stopSegment", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("agy-pg-reap-");
    const pidFile = path.join(dir, "grandchild.pid");
    const fakeAgy = makeFakeAgyExecutable(`
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.stdout.write(JSON.stringify({
  event: "result",
  result: { conversation_id: "conv_pg", status: "SUCCESS", response: "spawned" }
}) + "\\n");
setInterval(() => {}, 1000);
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const seg = await adapter.startSegment(makeConfig());
    await collectEvents(adapter.sendTurn(seg, { clientRequestId: "pg1", text: "spawn child" }));

    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    // Confirm grandchild is running before stopSegment.
    expect(() => process.kill(grandchildPid, 0)).not.toThrow();

    await adapter.stopSegment(seg, "release");

    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          alive = false;
          break;
        }
        throw err;
      }
    }
    expect(alive).toBe(false);
  });

  it("strips leading ::silent{reason=...} when a multi-step Antigravity turn resumes with prose while keeping strict silent turns intact", () => {
    // Case 1: step 1 emits ::silent{reason="..."}, tool runs, step 3 emits prose, result.response concatenates both.
    const state = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const step1 = translateAntigravityLine(
      JSON.stringify({
        type: "step_update",
        step_update: {
          step_index: 1,
          step_type: "text",
          text_delta: '::silent{reason="Building packages/cli..."}',
        },
      }),
      state,
    );
    expect(step1.events.filter((ev) => ev.kind === "text_delta")).toEqual([]);

    const step2 = translateAntigravityLine(
      JSON.stringify({
        type: "step_update",
        step_update: {
          step_index: 2,
          step_type: "tool",
          tool_name: "run_command",
          state: "DONE",
          tool_info: { output: "built" },
        },
      }),
      state,
    );
    expect(step2.events.some((ev) => ev.kind === "tool_result")).toBe(true);

    const step3 = translateAntigravityLine(
      JSON.stringify({
        type: "step_update",
        step_update: {
          step_index: 3,
          step_type: "text",
          text_delta: " Everything from this morning is now shipped.",
        },
      }),
      state,
    );
    expect(step3.events).toEqual([
      { kind: "text_delta", text: "Everything from this morning is now shipped." },
    ]);

    const done = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: {
          status: "SUCCESS",
          response:
            '::silent{reason="Building packages/cli..."} Everything from this morning is now shipped.',
        },
      }),
      state,
    );
    expect(done.turnDone).toBe(true);
    expect(done.events).toEqual([
      {
        kind: "turn_completed",
        status: "completed",
        finalText: "Everything from this morning is now shipped.",
      },
    ]);

    // Case 2: Strictly silent turn preserves ::silent{reason="..."} for runtime suppression.
    const silentState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const onlySilent = translateAntigravityLine(
      JSON.stringify({
        type: "step_update",
        step_update: {
          step_index: 1,
          step_type: "text",
          text_delta: '::silent{reason="Still waiting on task"}',
        },
      }),
      silentState,
    );
    expect(onlySilent.events).toEqual([]);
    const silentDone = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: { status: "SUCCESS" },
      }),
      silentState,
    );
    expect(silentDone.events).toEqual([
      {
        kind: "turn_completed",
        status: "completed",
        finalText: '::silent{reason="Still waiting on task"}',
      },
    ]);

    // Case 3: Legacy text_delta frame type with inline code mentioning ::silent stays untouched.
    const codeState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const codeEv = translateAntigravityLine(
      JSON.stringify({
        type: "text_delta",
        delta: 'Use `::silent{reason="brief"}` for quiet wakeups.',
      }),
      codeState,
    );
    expect(codeEv.events).toEqual([
      { kind: "text_delta", text: 'Use `::silent{reason="brief"}` for quiet wakeups.' },
    ]);
  });

  it("handles chunk split before }, mid-stream standalone ::silent lines, indented code, and multiline backtick spans", () => {
    // 1. Chunk split right after closing quote, before `}`.
    const splitState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const part1 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: '::silent{reason="ok"' }),
      splitState,
    );
    expect(part1.events).toEqual([]);
    const part2 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "} Shipped." }),
      splitState,
    );
    expect(part2.events).toEqual([{ kind: "text_delta", text: "Shipped." }]);

    // 4. Mid-stream standalone marker after initial prose: `First\n` + `::silent\n` + `Second`.
    const midState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const m1 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "First\n" }),
      midState,
    );
    const m2 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "::silent\n" }),
      midState,
    );
    const m3 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "Second" }),
      midState,
    );
    const streamedMid = [...m1.events, ...m2.events, ...m3.events]
      .filter((ev) => ev.kind === "text_delta")
      .map((ev) => ev.text)
      .join("");
    expect(streamedMid).toBe("First\nSecond");

    // 3. Indented code block stays verbatim at start of turn and mid-stream.
    const indentState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const ind = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "    ::silent\n    code" }),
      indentState,
    );
    expect(
      ind.events
        .filter((ev) => ev.kind === "text_delta")
        .map((ev) => ev.text)
        .join(""),
    ).toBe("    ::silent\n    code");

    // Multiline backtick code span keeps standalone ::silent line verbatim mid-stream.
    const spanState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const s1 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "Here is `open\n" }),
      spanState,
    );
    const s2 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "::silent\n" }),
      spanState,
    );
    const s3 = translateAntigravityLine(
      JSON.stringify({ type: "text_delta", delta: "close`" }),
      spanState,
    );
    expect(
      [...s1.events, ...s2.events, ...s3.events]
        .filter((ev) => ev.kind === "text_delta")
        .map((ev) => ev.text)
        .join(""),
    ).toBe("Here is `open\n::silent\nclose`");

    // 5. Result response with multiline legacy <silent>...\n...</silent> strips cleanly.
    const legacyState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const legacyDone = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: {
          status: "SUCCESS",
          response: "Before.\n\n<silent>\nline one\nline two\n</silent>\n\nAfter.",
        },
      }),
      legacyState,
    );
    expect(legacyDone.events).toEqual([
      { kind: "turn_completed", status: "completed", finalText: "Before.\n\nAfter." },
    ]);

    // 2. Provider completion preserves leading 4-space indentation on indented code blocks.
    const indentCompleteState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const indentResult = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: { status: "SUCCESS", response: "    ::silent\n    code" },
      }),
      indentCompleteState,
    );
    expect(indentResult.events).toEqual([
      { kind: "turn_completed", status: "completed", finalText: "    ::silent\n    code" },
    ]);

    // 3. Chunk split at EVERY boundary inside `::silent{reason = "ok"}`.
    const boundaryChunks = ["::silent{", "r", "eason", " ", "=", " ", '"ok"', " ", "}", " Done."];
    const boundaryState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const boundaryDeltas: string[] = [];
    for (const chunk of boundaryChunks) {
      const res = translateAntigravityLine(
        JSON.stringify({ type: "text_delta", delta: chunk }),
        boundaryState,
      );
      for (const ev of res.events) {
        if (ev.kind === "text_delta") boundaryDeltas.push(ev.text);
      }
    }
    expect(boundaryDeltas).toEqual(["Done."]);

    // 5b. Midstream multiline `::silent{reason="a\nb"}\nNext` and `<silent>\na\n</silent>\nNext` leak zero deltas.
    const multiDirState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const multiDirDeltas: string[] = [];
    for (const chunk of ["First\n", '::silent{reason="a\n', 'b"}\n', "Next"]) {
      const res = translateAntigravityLine(
        JSON.stringify({ type: "text_delta", delta: chunk }),
        multiDirState,
      );
      for (const ev of res.events) {
        if (ev.kind === "text_delta") multiDirDeltas.push(ev.text);
      }
    }
    expect(multiDirDeltas.join("")).toBe("First\nNext");

    const multiXmlState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const multiXmlDeltas: string[] = [];
    for (const chunk of ["First\n", "<silent>\n", "a\n", "</silent>\n", "Next"]) {
      const res = translateAntigravityLine(
        JSON.stringify({ type: "text_delta", delta: chunk }),
        multiXmlState,
      );
      for (const ev of res.events) {
        if (ev.kind === "text_delta") multiXmlDeltas.push(ev.text);
      }
    }
    expect(multiXmlDeltas.join("")).toBe("First\nNext");

    // 6. Malformed nested `<silent>\n<silent>x</silent>\n</silent>` keeps inner tags intact.
    const nestedResState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const nestedRes = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: {
          status: "SUCCESS",
          response: "Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter.",
        },
      }),
      nestedResState,
    );
    expect(nestedRes.events).toEqual([
      {
        kind: "turn_completed",
        status: "completed",
        finalText: "Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter.",
      },
    ]);

    const nestedStreamState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const nestedStreamDeltas: string[] = [];
    for (const chunk of [
      "Before.\n\n",
      "<silent>\n",
      "<silent>x</silent>\n",
      "</silent>\n",
      "After.",
    ]) {
      const res = translateAntigravityLine(
        JSON.stringify({ type: "text_delta", delta: chunk }),
        nestedStreamState,
      );
      for (const ev of res.events) {
        if (ev.kind === "text_delta") nestedStreamDeltas.push(ev.text);
      }
    }
    expect(nestedStreamDeltas.join("")).toBe(
      "Before.\n\n<silent>\n<silent>x</silent>\n</silent>\nAfter.",
    );

    // Leading blank line before indented code preserves blank line, indentation, and ::silent verbatim (streaming + completion).
    const blankIndentStreamState = {
      accumulatedText: "",
      startedSteps: new Set<number>(),
      finishedSteps: new Set<number>(),
    };
    const blankIndentDeltas: string[] = [];
    for (const chunk of ["\n", "    ::silent\n", "    code"]) {
      const res = translateAntigravityLine(
        JSON.stringify({ type: "text_delta", delta: chunk }),
        blankIndentStreamState,
      );
      for (const ev of res.events) {
        if (ev.kind === "text_delta") blankIndentDeltas.push(ev.text);
      }
    }
    expect(blankIndentDeltas.join("")).toBe("\n    ::silent\n    code");

    const blankIndentDone = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: { status: "SUCCESS", response: "\n    ::silent\n    code" },
      }),
      {
        accumulatedText: "",
        startedSteps: new Set<number>(),
        finishedSteps: new Set<number>(),
      },
    );
    expect(blankIndentDone.events).toEqual([
      { kind: "turn_completed", status: "completed", finalText: "\n    ::silent\n    code" },
    ]);

    // 8,000 repeated unclosed `<silent>` lines run strictly in O(n) (< 250ms).
    const unclosed8k = Array.from({ length: 8_000 }, () => "<silent>").join("\n");
    const unclosedStart = performance.now();
    const unclosedRes = translateAntigravityLine(
      JSON.stringify({
        type: "result",
        result: { status: "SUCCESS", response: unclosed8k },
      }),
      {
        accumulatedText: "",
        startedSteps: new Set<number>(),
        finishedSteps: new Set<number>(),
      },
    );
    expect(performance.now() - unclosedStart).toBeLessThan(250);
    expect(unclosedRes.events).toEqual([
      { kind: "turn_completed", status: "completed", finalText: unclosed8k },
    ]);
  });

  it("isolates plugin directories across concurrent main segments and removes each on stopSegment", async () => {
    const fakeAgy = makeFakeAgyExecutable(`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let seen = false;
rl.on("line", (line) => {
  if (seen) return;
  seen = true;
  const parsed = JSON.parse(line);
  const reply = parsed.message?.content ?? "ok";
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: "conv_" + process.pid, status: "SUCCESS", response: reply.slice(0, 20) }
  }) + "\\n");
});
`);

    const adapter = new AntigravityProviderAdapter({ executable: fakeAgy });
    const cfgA = makeConfig({
      ownerId: "main",
      role: "supervisor",
      mcpServer: {
        name: "pitchfork",
        url: "http://127.0.0.1:4770/mcp",
        bearerToken: "fk_main_primary",
        eagerTools: ["thread_fork"],
      },
    });
    const cfgB = makeConfig({
      ownerId: "main",
      role: "supervisor",
      mcpServer: {
        name: "pitchfork",
        url: "http://127.0.0.1:4770/mcp",
        bearerToken: "fk_main_fork",
        eagerTools: ["thread_steer"],
      },
    });
    expect(cfgA.segmentId).not.toBe(cfgB.segmentId);

    const rootA = prepareAgyMcpPluginDir(cfgA)!;
    const rootB = prepareAgyMcpPluginDir(cfgB)!;
    expect(rootA).not.toBe(rootB);
    expect(rootA).toContain(cfgA.segmentId);
    expect(rootB).toContain(cfgB.segmentId);

    const mcpA = JSON.parse(
      fs.readFileSync(
        path.join(rootA, ".agents", "plugins", "pitchfork", "mcp_config.json"),
        "utf8",
      ),
    ) as { mcpServers: { pitchfork: { headers: { Authorization: string } } } };
    const mcpB = JSON.parse(
      fs.readFileSync(
        path.join(rootB, ".agents", "plugins", "pitchfork", "mcp_config.json"),
        "utf8",
      ),
    ) as { mcpServers: { pitchfork: { headers: { Authorization: string } } } };
    expect(mcpA.mcpServers.pitchfork.headers.Authorization).toBe("Bearer fk_main_primary");
    expect(mcpB.mcpServers.pitchfork.headers.Authorization).toBe("Bearer fk_main_fork");

    const segA = await adapter.startSegment(cfgA);
    const segB = await adapter.startSegment(cfgB);
    await Promise.all([
      collectEvents(adapter.sendTurn(segA, { clientRequestId: "iso_a", text: "turn a" })),
      collectEvents(adapter.sendTurn(segB, { clientRequestId: "iso_b", text: "turn b" })),
    ]);

    // Stopping fork B removes only rootB; rootA stays intact while Primary Main runs.
    await adapter.stopSegment(segB, "release");
    expect(fs.existsSync(rootB)).toBe(false);
    expect(fs.existsSync(rootA)).toBe(true);

    // Stopping A cleans up rootA as well.
    await adapter.stopSegment(segA, "release");
    expect(fs.existsSync(rootA)).toBe(false);
  });

  it("refuses a pre-existing symlinked mcp_config.json or rules dir on resume without touching targets", async () => {
    const victimDir = makeTempDir("agy-symlink-victim-");
    const victimFile = path.join(victimDir, "victim.json");
    fs.writeFileSync(victimFile, '{"sentinel":"do-not-overwrite"}', { mode: 0o600 });

    const cfg = makeConfig({
      ownerId: "main",
      role: "supervisor",
      mcpServer: {
        name: "pitchfork",
        url: "http://127.0.0.1:4770/mcp",
        bearerToken: "fk_should_never_leak",
        eagerTools: ["thread_read"],
      },
    });
    const rootDir = prepareAgyMcpPluginDir(cfg)!;
    tempDirs.push(rootDir);
    const pluginDir = path.join(rootDir, ".agents", "plugins", "pitchfork");
    const mcpConfigPath = path.join(pluginDir, "mcp_config.json");
    fs.rmSync(mcpConfigPath, { force: true });
    fs.symlinkSync(victimFile, mcpConfigPath);

    const adapter = new AntigravityProviderAdapter({ executable: "agy" });
    const record: SegmentRecord = {
      id: cfg.segmentId,
      ownerId: "main",
      provider: "antigravity",
      nativeSessionId: "conv_resume_symlink",
      status: "active",
      startedAt: new Date().toISOString(),
    };
    await expect(adapter.resumeSegment(record, cfg)).rejects.toThrow(
      /Refusing unsafe non-regular file or symlink path/,
    );
    expect(fs.readFileSync(victimFile, "utf8")).toBe('{"sentinel":"do-not-overwrite"}');
    expect(fs.readdirSync(pluginDir).some((name) => name.endsWith(".tmp"))).toBe(false);

    // Replace mcp_config.json cleanly, then poison rules/ with a symlink.
    fs.rmSync(mcpConfigPath, { force: true });
    const rulesDir = path.join(pluginDir, "rules");
    fs.rmSync(rulesDir, { recursive: true, force: true });
    fs.symlinkSync(victimDir, rulesDir);
    await expect(adapter.resumeSegment(record, cfg)).rejects.toThrow(
      /Refusing unsafe non-directory or symlink path/,
    );
    expect(fs.readFileSync(victimFile, "utf8")).toBe('{"sentinel":"do-not-overwrite"}');
  });
});
