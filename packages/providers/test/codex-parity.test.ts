import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newSegmentId, type SegmentConfig, type SegmentRecord } from "@pitchfork/core";
import {
  CODEX_MCP_BEARER_TOKEN_ENV_VAR,
  CodexProviderAdapter,
  DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC,
  buildCodexInstructionParams,
  buildCodexSpawnEnv,
  buildCodexThreadConfig,
  buildCodexThreadParams,
  mapCodexApprovalPolicy,
  mapCodexSandboxMode,
  normalizeCodexServiceTier,
  normalizeCodexSkillDirs,
  resolveCodexGitWritableRoots,
} from "@pitchfork/providers";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-codex-parity-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedSession {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly messages: readonly Record<string, unknown>[];
}

function createFakeCodexServer(options?: { readonly rejectSkillsExtraRoots?: boolean }): {
  readonly executable: string;
  readonly readRecord: () => RecordedSession;
} {
  const dir = makeTempDir("fk-fake-codex-");
  const executable = path.join(dir, "fake-codex.mjs");
  const logFile = path.join(dir, "record.jsonl");
  const rejectSkills = options?.rejectSkillsExtraRoots === true;

  fs.writeFileSync(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const rejectSkills = ${JSON.stringify(rejectSkills)};
const append = (obj) => fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

append({
  type: "startup",
  argv: process.argv.slice(2),
  env: {
    PITCHFORK_MCP_TOKEN: process.env.PITCHFORK_MCP_TOKEN,
    PITCHFORK_WORKSPACE: process.env.PITCHFORK_WORKSPACE,
    CUSTOM_FLAG: process.env.CUSTOM_FLAG,
  },
});

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  append({ type: "rpc", msg });
  if (msg.id === undefined) continue;

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.180.0" } });
  } else if (msg.method === "skills/extraRoots/set") {
    if (rejectSkills) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found: skills/extraRoots/set" },
      });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "cdx_started_1" } } });
  } else if (msg.method === "thread/resume") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: msg.params?.threadId ?? "cdx_resumed_1" } },
    });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "ok" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
}
`,
    { mode: 0o700 },
  );

  return {
    executable,
    readRecord: () => {
      const lines = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const startup = lines.find((l) => l["type"] === "startup") as {
        argv: string[];
        env: Record<string, string | undefined>;
      };
      const messages = lines
        .filter((l) => l["type"] === "rpc")
        .map((l) => l["msg"] as Record<string, unknown>);
      return { argv: startup.argv, env: startup.env, messages };
    },
  };
}

function makeSegmentConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  return {
    segmentId: newSegmentId(),
    ownerId: "main",
    role: "worker",
    systemInstructions: "Follow Pitchfork rules carefully.",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_super_secret_token_12345",
    },
    options: {
      model: "gpt-6.3-astra",
      permissionMode: "auto",
      reasoningLevel: "high",
      serviceTier: "fast",
      envVars: {
        PITCHFORK_WORKSPACE: "/workspace/pitchfork",
        CUSTOM_FLAG: "enabled",
      },
    },
    ...overrides,
  };
}

function makeSegmentRecord(nativeSessionId: string): SegmentRecord {
  return {
    id: newSegmentId(),
    ownerId: "main",
    provider: "codex",
    nativeSessionId,
    status: "closed",
    startedAt: "2026-12-25T00:00:00.000Z",
    fromLedgerSeq: 1,
    restorable: true,
  };
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepoWithWorktrees(): {
  readonly repoDir: string;
  readonly detachedWorktree: string;
  readonly branchWorktree: string;
} {
  const base = makeTempDir("fk-git-wt-");
  const repoDir = path.join(base, "repo");
  const detachedWorktree = path.join(base, "wt-detached");
  const branchWorktree = path.join(base, "wt-branch");
  fs.mkdirSync(repoDir);

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Pitchfork Test"]);
  runGit(repoDir, ["config", "user.email", "test@pitchfork.invalid"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "init"]);

  runGit(repoDir, ["worktree", "add", "--detach", detachedWorktree, "HEAD"]);
  runGit(repoDir, ["worktree", "add", "-b", "pitchfork/thr-test", branchWorktree, "HEAD"]);

  return { repoDir, detachedWorktree, branchWorktree };
}

describe("Codex provider parity helpers", () => {
  it("maps Pitchfork permission modes to valid codex 0.180.0 approval policies and sandboxes", () => {
    expect(mapCodexApprovalPolicy("full")).toBe("never");
    expect(mapCodexApprovalPolicy("auto")).toBe("on-request");
    expect(mapCodexApprovalPolicy("accept-edits")).toBe("on-request");
    expect(mapCodexApprovalPolicy("ask")).toBe("on-request");
    expect(mapCodexApprovalPolicy(undefined)).toBeUndefined();

    // Never emit deprecated/invalid "on-failure".
    for (const mode of ["full", "auto", "accept-edits", "ask", undefined]) {
      expect(mapCodexApprovalPolicy(mode)).not.toBe("on-failure");
    }

    expect(mapCodexSandboxMode("full")).toBe("danger-full-access");
    expect(mapCodexSandboxMode("auto")).toBe("workspace-write");
    expect(mapCodexSandboxMode("accept-edits")).toBe("workspace-write");
    expect(mapCodexSandboxMode("ask")).toBe("workspace-write");
    expect(mapCodexSandboxMode(undefined)).toBeUndefined();
  });

  it("supports append (developerInstructions) and replace (baseInstructions) modes and serviceTier normalization", () => {
    expect(buildCodexInstructionParams({ systemInstructions: "Hello rules" })).toEqual({
      developerInstructions: "Hello rules",
    });
    expect(
      buildCodexInstructionParams({
        systemInstructions: "Hello rules",
        instructionMode: "append",
      }),
    ).toEqual({ developerInstructions: "Hello rules" });
    expect(
      buildCodexInstructionParams({
        systemInstructions: "Replace prompt",
        instructionMode: "replace",
      }),
    ).toEqual({ baseInstructions: "Replace prompt" });
    expect(buildCodexInstructionParams({ systemInstructions: "   " })).toEqual({});

    expect(normalizeCodexServiceTier("fast")).toBe("fast");
    expect(normalizeCodexServiceTier("flex")).toBe("flex");
    expect(normalizeCodexServiceTier("default")).toBeNull();
    expect(normalizeCodexServiceTier("  ")).toBeUndefined();
    expect(normalizeCodexServiceTier(undefined)).toBeUndefined();
  });

  it("builds MCP config with bearer_token_env_var, excludes token from child shells, and forwards safe envVars", () => {
    const dir = makeTempDir();
    const cfg = makeSegmentConfig({
      toolTimeoutSec: 600,
      options: {
        permissionMode: "full",
        reasoningLevel: "medium",
        envVars: {
          Z_VAR: "last",
          A_VAR: "first",
          [CODEX_MCP_BEARER_TOKEN_ENV_VAR]: "should-never-be-forwarded",
          "BAD-KEY": "ignored",
        },
      },
    });

    const threadCfg = buildCodexThreadConfig(cfg, dir);
    expect(threadCfg).toEqual({
      "mcp_servers.pitchfork": {
        url: "http://127.0.0.1:4770/mcp",
        bearer_token_env_var: CODEX_MCP_BEARER_TOKEN_ENV_VAR,
        tool_timeout_sec: 600,
      },
      "shell_environment_policy.exclude": [CODEX_MCP_BEARER_TOKEN_ENV_VAR],
      "shell_environment_policy.set.A_VAR": "first",
      "shell_environment_policy.set.Z_VAR": "last",
      model_reasoning_effort: "medium",
    });

    const envWithToken = buildCodexSpawnEnv(cfg, { EXISTING: "1" });
    expect(envWithToken[CODEX_MCP_BEARER_TOKEN_ENV_VAR]).toBe("fk_super_secret_token_12345");
    expect(envWithToken["A_VAR"]).toBe("first");

    const envWithoutToken = buildCodexSpawnEnv(
      makeSegmentConfig({
        mcpServer: { name: "pitchfork", url: "http://127.0.0.1:4770/mcp", bearerToken: "" },
      }),
      { [CODEX_MCP_BEARER_TOKEN_ENV_VAR]: "stale-parent-secret" },
    );
    expect(envWithoutToken[CODEX_MCP_BEARER_TOKEN_ENV_VAR]).toBeUndefined();
  });

  it("normalizes and deduplicates skill directories", () => {
    const dirA = makeTempDir("fk-skill-a-");
    const dirB = makeTempDir("fk-skill-b-");
    expect(normalizeCodexSkillDirs([dirA, "", "  ", dirB, `${dirA}${path.sep}`])).toEqual([
      path.resolve(dirA),
      path.resolve(dirB),
    ]);
  });

  it("resolves linked Git worktree writable roots safely and fails closed on non-worktrees or tampered .git files", () => {
    const { repoDir, detachedWorktree, branchWorktree } = createRepoWithWorktrees();
    const realCommonGit = fs.realpathSync.native(path.join(repoDir, ".git"));

    // Regular Git repository has .git inside cwd already, so no extra roots needed.
    expect(resolveCodexGitWritableRoots(repoDir)).toEqual([]);

    // Detached HEAD linked worktree (standard Pitchfork worker worktree layout).
    const detachedRoots = resolveCodexGitWritableRoots(detachedWorktree);
    expect(detachedRoots).toContain(
      fs.realpathSync.native(path.join(realCommonGit, "worktrees", "wt-detached")),
    );
    expect(detachedRoots).toContain(path.join(realCommonGit, "objects"));
    expect(detachedRoots).toContain(path.join(realCommonGit, "refs", "heads"));

    // Branch-backed linked worktree (nested branch ref pitchfork/thr-test).
    const branchRoots = resolveCodexGitWritableRoots(branchWorktree);
    expect(branchRoots).toContain(
      fs.realpathSync.native(path.join(realCommonGit, "worktrees", "wt-branch")),
    );
    expect(branchRoots).toContain(path.join(realCommonGit, "objects"));
    expect(branchRoots.some((root) => root.startsWith(path.join(realCommonGit, "refs")))).toBe(
      true,
    );

    // Forged .git file pointing to a directory without a matching backlink must fail closed.
    const forgedDir = makeTempDir("fk-forged-wt-");
    fs.writeFileSync(
      path.join(forgedDir, ".git"),
      `gitdir: ${path.join(realCommonGit, "worktrees", "wt-detached")}\n`,
      "utf8",
    );
    expect(resolveCodexGitWritableRoots(forgedDir)).toEqual([]);

    // Symlink escape inside commonDir/objects must fail closed.
    const escapeBase = makeTempDir("fk-escape-wt-");
    const outsideTarget = makeTempDir("fk-outside-");
    const fakeCommon = path.join(escapeBase, "common");
    const fakeWorktreeGitDir = path.join(fakeCommon, "worktrees", "wt");
    const fakeWorkspace = path.join(escapeBase, "ws");
    fs.mkdirSync(fakeWorktreeGitDir, { recursive: true });
    fs.mkdirSync(fakeWorkspace, { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(fakeCommon, "objects"));
    fs.writeFileSync(path.join(fakeWorkspace, ".git"), `gitdir: ${fakeWorktreeGitDir}\n`, "utf8");
    fs.writeFileSync(
      path.join(fakeWorktreeGitDir, "gitdir"),
      `${path.join(fakeWorkspace, ".git")}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(fakeWorktreeGitDir, "commondir"), "../..\n", "utf8");
    expect(resolveCodexGitWritableRoots(fakeWorkspace)).toEqual([]);
  });
});

describe("CodexProviderAdapter wire protocol parity", () => {
  it("keeps bearer tokens out of argv/URL and sends full MCP, skills, worktree roots, and instructions on thread/start", async () => {
    const { detachedWorktree } = createRepoWithWorktrees();
    const skillDirA = makeTempDir("fk-skills-a-");
    const skillDirB = makeTempDir("fk-skills-b-");
    const fake = createFakeCodexServer();
    const adapter = new CodexProviderAdapter({ executable: fake.executable });

    const cfg = makeSegmentConfig({
      cwd: detachedWorktree,
      skillDirs: [skillDirA, skillDirB],
    });
    const active = await adapter.startSegment(cfg);
    expect(active.nativeSessionId).toBe("cdx_started_1");

    const events = [];
    for await (const ev of adapter.sendTurn(active, {
      clientRequestId: "req_1",
      text: "Hello",
      options: { serviceTier: "flex", reasoningLevel: "low" },
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.kind === "turn_completed" && e.status === "completed")).toBe(true);
    await adapter.stopSegment(active, "release");

    const record = fake.readRecord();

    // 1. Bearer token never appears in argv or URL.
    expect(record.argv).toEqual(["app-server"]);
    expect(record.argv.join(" ")).not.toContain("fk_super_secret_token_12345");
    expect(record.argv.join(" ")).not.toContain("token=");
    expect(record.argv.join(" ")).not.toContain("Authorization");
    expect(record.env[CODEX_MCP_BEARER_TOKEN_ENV_VAR]).toBe("fk_super_secret_token_12345");
    expect(record.env["PITCHFORK_WORKSPACE"]).toBe("/workspace/pitchfork");

    // 2. Handshake order: initialize(experimentalApi:true) -> initialized -> skills/extraRoots/set -> thread/start -> turn/start
    expect(record.messages.map((m) => m["method"])).toEqual([
      "initialize",
      "initialized",
      "skills/extraRoots/set",
      "thread/start",
      "turn/start",
    ]);

    expect(record.messages[0]?.["params"]).toEqual({
      clientInfo: { name: "pitchfork", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    expect(record.messages[1]).toEqual({ jsonrpc: "2.0", method: "initialized" });
    expect(record.messages[2]?.["params"]).toEqual({
      extraRoots: [path.resolve(skillDirA), path.resolve(skillDirB)],
    });

    const startParams = record.messages[3]?.["params"] as Record<string, unknown>;
    expect(startParams["cwd"]).toBe(detachedWorktree);
    expect(startParams["developerInstructions"]).toBe("Follow Pitchfork rules carefully.");
    expect(startParams["model"]).toBe("gpt-6.3-astra");
    expect(startParams["serviceTier"]).toBe("fast");
    expect(startParams["approvalPolicy"]).toBe("on-request");
    expect(startParams["sandbox"]).toBe("workspace-write");

    const startConfig = startParams["config"] as Record<string, unknown>;
    expect(startConfig["mcp_servers.pitchfork"]).toEqual({
      url: "http://127.0.0.1:4770/mcp",
      bearer_token_env_var: CODEX_MCP_BEARER_TOKEN_ENV_VAR,
      tool_timeout_sec: DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC,
    });
    expect(startConfig["shell_environment_policy.exclude"]).toEqual([
      CODEX_MCP_BEARER_TOKEN_ENV_VAR,
    ]);
    expect(startConfig["shell_environment_policy.set.PITCHFORK_WORKSPACE"]).toBe(
      "/workspace/pitchfork",
    );
    expect(startConfig["shell_environment_policy.set.CUSTOM_FLAG"]).toBe("enabled");
    expect(startConfig["model_reasoning_effort"]).toBe("high");
    expect(startConfig["sandbox_workspace_write.writable_roots"]).toEqual(
      resolveCodexGitWritableRoots(detachedWorktree),
    );

    const turnParams = record.messages[4]?.["params"] as Record<string, unknown>;
    expect(turnParams["serviceTier"]).toBe("flex");
    expect(turnParams["effort"]).toBe("low");
  });

  it("achieves full thread/resume parity with thread/start (developerInstructions, config, serviceTier, skills, worktree roots)", async () => {
    const { branchWorktree } = createRepoWithWorktrees();
    const skillDir = makeTempDir("fk-skills-resume-");
    const fake = createFakeCodexServer();
    const adapter = new CodexProviderAdapter({ executable: fake.executable });

    const cfg = makeSegmentConfig({
      cwd: branchWorktree,
      skillDirs: [skillDir],
      systemInstructions: "Updated wiki rules after restart.",
      options: {
        model: "gpt-6.3-astra",
        permissionMode: "auto",
        reasoningLevel: "xhigh",
        serviceTier: "fast",
        envVars: { PITCHFORK_WORKSPACE: "/workspace/pitchfork" },
      },
    });
    const resumed = await adapter.resumeSegment(makeSegmentRecord("cdx_prev_99"), cfg);
    expect(resumed.nativeSessionId).toBe("cdx_prev_99");
    await adapter.stopSegment(resumed, "release");

    const record = fake.readRecord();
    expect(record.argv).toEqual(["app-server"]);
    expect(record.messages.map((m) => m["method"])).toEqual([
      "initialize",
      "initialized",
      "skills/extraRoots/set",
      "thread/resume",
    ]);

    const resumeParams = record.messages[3]?.["params"] as Record<string, unknown>;
    expect(resumeParams).toEqual({
      ...buildCodexThreadParams(cfg, branchWorktree),
      threadId: "cdx_prev_99",
    });
    expect(resumeParams["developerInstructions"]).toBe("Updated wiki rules after restart.");
    expect(resumeParams["serviceTier"]).toBe("fast");
    expect(resumeParams["approvalPolicy"]).toBe("on-request");
    expect(resumeParams["sandbox"]).toBe("workspace-write");
    const resumeConfig = resumeParams["config"] as Record<string, unknown>;
    expect(resumeConfig["mcp_servers.pitchfork"]).toEqual({
      url: "http://127.0.0.1:4770/mcp",
      bearer_token_env_var: CODEX_MCP_BEARER_TOKEN_ENV_VAR,
      tool_timeout_sec: DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC,
    });
    expect(resumeConfig["shell_environment_policy.exclude"]).toEqual([
      CODEX_MCP_BEARER_TOKEN_ENV_VAR,
    ]);
    expect(resumeConfig["sandbox_workspace_write.writable_roots"]).toEqual(
      resolveCodexGitWritableRoots(branchWorktree),
    );
  });

  it("handles older/mock Codex servers that do not implement skills/extraRoots/set gracefully", async () => {
    const skillDir = makeTempDir("fk-skills-unsupported-");
    const fake = createFakeCodexServer({ rejectSkillsExtraRoots: true });
    const adapter = new CodexProviderAdapter({ executable: fake.executable });

    const active = await adapter.startSegment(
      makeSegmentConfig({
        cwd: makeTempDir(),
        skillDirs: [skillDir],
        instructionMode: "replace",
        options: { permissionMode: "full", serviceTier: "default" },
      }),
    );
    expect(active.nativeSessionId).toBe("cdx_started_1");
    await adapter.stopSegment(active, "release");

    const record = fake.readRecord();
    expect(record.messages.map((m) => m["method"])).toEqual([
      "initialize",
      "initialized",
      "skills/extraRoots/set",
      "thread/start",
    ]);
    const startParams = record.messages[3]?.["params"] as Record<string, unknown>;
    expect(startParams["baseInstructions"]).toBe("Follow Pitchfork rules carefully.");
    expect(startParams["developerInstructions"]).toBeUndefined();
    expect(startParams["approvalPolicy"]).toBe("never");
    expect(startParams["sandbox"]).toBe("danger-full-access");
    expect(startParams["serviceTier"]).toBeNull();
    expect(
      (startParams["config"] as Record<string, unknown>)["sandbox_workspace_write.writable_roots"],
    ).toBeUndefined();
  });

  it("omits skills/extraRoots/set when skillDirs is empty and rejects readOnlyReflection before spawn", async () => {
    const fake = createFakeCodexServer();
    const adapter = new CodexProviderAdapter({ executable: fake.executable });

    await expect(
      adapter.startSegment(
        makeSegmentConfig({
          readOnlyReflection: true,
          skillDirs: [makeTempDir("fk-skills-blocked-")],
        }),
      ),
    ).rejects.toThrow("Cannot verify tool-free");

    const active = await adapter.startSegment(
      makeSegmentConfig({
        cwd: makeTempDir(),
        skillDirs: [],
      }),
    );
    await adapter.stopSegment(active, "release");

    const record = fake.readRecord();
    expect(record.messages.map((m) => m["method"])).toEqual([
      "initialize",
      "initialized",
      "thread/start",
    ]);
  });

  it("materializes portable config.skills fallback when skillDirs is empty and cleans up on stop", async () => {
    const fake = createFakeCodexServer();
    const adapter = new CodexProviderAdapter({ executable: fake.executable });

    const active = await adapter.startSegment(
      makeSegmentConfig({
        cwd: makeTempDir(),
        skills: [
          {
            slug: "pitchfork",
            name: "pitchfork",
            description: "Pitchfork skill",
            content: '---\nname: pitchfork\ndescription: "Pitchfork"\n---\n\n# Pitchfork\n',
            sha256: "abc",
          },
          {
            slug: "../escape",
            name: "../escape",
            description: "Invalid",
            content: "nope",
            sha256: "bad",
          },
        ],
      }),
    );

    const record = fake.readRecord();
    const setRoots = record.messages.find((m) => m["method"] === "skills/extraRoots/set");
    const extraRoots = (setRoots?.["params"] as { extraRoots?: string[] } | undefined)?.extraRoots;
    expect(extraRoots).toHaveLength(1);
    const tempSkillsRoot = extraRoots![0]!;
    const skillFile = path.join(tempSkillsRoot, "pitchfork", "SKILL.md");
    expect(fs.existsSync(skillFile)).toBe(true);
    expect(fs.readFileSync(skillFile, "utf8")).toContain("# Pitchfork");
    expect(fs.existsSync(path.join(tempSkillsRoot, "..", "escape"))).toBe(false);

    await adapter.stopSegment(active, "release");
    expect(fs.existsSync(tempSkillsRoot)).toBe(false);
  });

  it("guards delayed onClose by process-state identity when restarting the same segmentId", async () => {
    const dir = makeTempDir("fk-codex-reuse-");
    const executable = path.join(dir, "fake-codex-delayed.mjs");
    const logFile = path.join(dir, "events.jsonl");
    const firstMarker = path.join(dir, "first-started");
    const releaseFirst = path.join(dir, "release-first");
    const firstExited = path.join(dir, "first-exited");

    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const firstMarker = ${JSON.stringify(firstMarker)};
const releaseFirst = ${JSON.stringify(releaseFirst)};
const firstExited = ${JSON.stringify(firstExited)};
const isFirst = !fs.existsSync(firstMarker);
if (isFirst) {
  fs.writeFileSync(firstMarker, String(process.pid));
  process.on("SIGTERM", () => {
    const timer = setInterval(() => {
      if (fs.existsSync(releaseFirst)) {
        clearInterval(timer);
        fs.writeFileSync(firstExited, "done");
        process.exit(0);
      }
    }, 10);
  });
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ isFirst, method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {} });
  else if (msg.method === "skills/extraRoots/set") send({ jsonrpc: "2.0", id: msg.id, result: {} });
  else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: isFirst ? "cx_1" : "cx_2" } } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_2" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "ok-from-replacement" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn_2", status: "completed" } } });
  }
});
`,
      { mode: 0o755 },
    );

    const adapter = new CodexProviderAdapter({ executable });
    const sharedSegmentId = newSegmentId();
    const skill = {
      slug: "pitchfork",
      name: "pitchfork",
      description: "Pitchfork skill",
      content: '---\nname: pitchfork\ndescription: "Pitchfork"\n---\n\n# Pitchfork\n',
      sha256: "abc",
    };

    const seg1 = await adapter.startSegment(
      makeSegmentConfig({ segmentId: sharedSegmentId, cwd: dir, skills: [skill] }),
    );
    await adapter.stopSegment(seg1, "release");

    // Restart immediately on the exact same segmentId before process #1 finishes exiting.
    const seg2 = await adapter.startSegment(
      makeSegmentConfig({ segmentId: sharedSegmentId, cwd: dir, skills: [skill] }),
    );
    expect(seg2.nativeSessionId).toBe("cx_2");

    // Now allow process #1 to exit and fire its delayed onClose handler.
    fs.writeFileSync(releaseFirst, "go");
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(firstExited) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(firstExited)).toBe(true);
    // Give Node's close event loop tick a moment to dispatch onClose for process #1.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const entries = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            isFirst: boolean;
            method?: string;
            params?: { extraRoots?: string[] };
          },
      );
    const root1 = entries.find((e) => e.isFirst && e.method === "skills/extraRoots/set")?.params
      ?.extraRoots?.[0];
    const root2 = entries.find((e) => !e.isFirst && e.method === "skills/extraRoots/set")?.params
      ?.extraRoots?.[0];
    expect(root1).toBeDefined();
    expect(root2).toBeDefined();
    expect(root1).not.toBe(root2);
    expect(fs.existsSync(root1!)).toBe(false);
    expect(fs.existsSync(root2!)).toBe(true);

    // Replacement segment #2 must still be registered and able to run a turn.
    const seenTexts: string[] = [];
    let completed = false;
    for await (const ev of adapter.sendTurn(seg2, { clientRequestId: "r2", text: "ping" })) {
      if (ev.kind === "text_delta") seenTexts.push(ev.text);
      if (ev.kind === "turn_completed" && ev.status === "completed") completed = true;
    }
    expect(completed).toBe(true);
    expect(seenTexts.join("")).toBe("ok-from-replacement");

    await adapter.stopSegment(seg2, "release");
    expect(fs.existsSync(root2!)).toBe(false);
  });
});
