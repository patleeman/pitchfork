import { type ChildProcess, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHttpPitchforkClient, loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  ModelInfo,
  ProviderAdapter,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const CLI_TIMEOUT_MS = 20_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/dist/cli.js");

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

function isProcessAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function killChildTree(child: ChildProcess): Promise<void> {
  if (!isProcessAlive(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(sigkillTimer);
      clearTimeout(doneTimer);
      activeChildren.delete(child);
      resolve();
    };
    child.once("close", finish);
    child.once("exit", finish);
    child.kill("SIGTERM");
    const sigkillTimer = setTimeout(() => {
      if (isProcessAlive(child)) {
        child.kill("SIGKILL");
      }
    }, 250);
    sigkillTimer.unref();
    const doneTimer = setTimeout(finish, 1_000);
    doneTimer.unref();
  });
}

function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = execFile(
      process.execPath,
      [CLI_BIN, ...args],
      { env, timeout: CLI_TIMEOUT_MS, killSignal: "SIGTERM" },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        clearTimeout(escalationTimer);
        if (isProcessAlive(child)) {
          void killChildTree(child).finally(() => {
            if (err) reject(err);
            else resolve({ stdout, stderr });
          });
          return;
        }
        activeChildren.delete(child);
        if (err) reject(err);
        else resolve({ stdout, stderr });
      },
    );
    activeChildren.add(child);
    const escalationTimer = setTimeout(() => {
      if (isProcessAlive(child)) {
        child.kill("SIGTERM");
        const hardKill = setTimeout(() => {
          if (isProcessAlive(child)) child.kill("SIGKILL");
        }, 250);
        hardKill.unref();
      }
    }, CLI_TIMEOUT_MS + 250);
    escalationTimer.unref();
    child.once("close", () => {
      clearTimeout(escalationTimer);
      activeChildren.delete(child);
    });
  });
}

function makeTempDir(prefix = "pitchfork-readiness-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (activeChildren.size > 0) {
    await Promise.all([...activeChildren].map((child) => killChildTree(child)));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeEchoAdapter(id = "local-echo"): ProviderAdapter {
  let sessionCounter = 0;
  return {
    id: () => id,
    capabilities: () => ({
      supportsStreaming: true,
      supportsSteer: true,
      supportsResume: true,
      supportsMcp: true,
      supportsSystemPromptOverride: true,
      supportsApprovals: false,
      supportsReasoningEffort: false,
      supportsImages: false,
      permissionModes: ["ask"],
    }),
    health: async (): Promise<HealthStatus> => ({ status: "ready", version: "test-1.0" }),
    listModels: async (): Promise<readonly ModelInfo[]> => [
      { id: `${id}-m1`, label: `${id} M1`, isDefault: true },
    ],
    startSegment: async (config: SegmentConfig): Promise<ActiveSegment> => ({
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: id,
      nativeSessionId: `${id}_s${++sessionCounter}`,
      restorable: true,
    }),
    resumeSegment: async (seg: SegmentRecord): Promise<ActiveSegment> => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      ...(seg.nativeSessionId !== undefined ? { nativeSessionId: seg.nativeSessionId } : {}),
      restorable: true,
    }),
    sendTurn: async function* (
      _seg: ActiveSegment,
      input: TurnInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: input.text };
      yield { kind: "turn_completed", status: "completed", finalText: input.text };
    },
    steerTurn: async function* (
      _seg: ActiveSegment,
      input: SteerInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed" };
    },
    resolveInteraction: async () => {},
    stopSegment: async (_seg: ActiveSegment, _intent: StopIntent) => {},
  };
}

function parseKnownCliCommands(): Set<string> {
  const cliSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli.ts"), "utf8");
  const knownMatch = cliSrc.match(/const KNOWN_SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/);
  expect(knownMatch).not.toBeNull();
  const commands = new Set<string>();
  for (const m of (knownMatch?.[1] ?? "").matchAll(/"([a-z0-9-]+)"/g)) {
    if (m[1]) commands.add(m[1]);
  }
  const extDir = path.join(REPO_ROOT, "packages/cli/src/extensions");
  for (const file of fs.readdirSync(extDir)) {
    if (!file.endsWith(".ts")) continue;
    const src = fs.readFileSync(path.join(extDir, file), "utf8");
    for (const m of src.matchAll(/register(?:Cli)?Command\(\s*\{[\s\S]*?name:\s*"([a-z0-9-]+)"/g)) {
      if (m[1]) commands.add(m[1]);
    }
  }
  return commands;
}

describe("public readiness doc and CLI contract guards", () => {
  it("keeps apps/site/public/llms.txt free of phantom fk subcommands", () => {
    const known = parseKnownCliCommands();
    const llmsTxt = fs.readFileSync(path.join(REPO_ROOT, "apps/site/public/llms.txt"), "utf8");
    const foundCommands: string[] = [];
    for (const m of llmsTxt.matchAll(/`fk\s+([a-z][a-z0-9-]*)(?:[\s`]|$)/g)) {
      const cmd = m[1];
      if (cmd) foundCommands.push(cmd);
    }
    expect(foundCommands.length).toBeGreaterThan(0);
    for (const cmd of foundCommands) {
      expect(known.has(cmd), `Unknown fk subcommand in llms.txt: fk ${cmd}`).toBe(true);
    }
  });

  it("matches docs/builtin-extensions.md count and docs/cli-reference.md command list to builtins.ts", () => {
    const builtinsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "packages/cli/src/extensions/builtins.ts"),
      "utf8",
    );
    const liveCount = (builtinsSrc.match(/await extensions\.register\(/g) ?? []).length;
    const builtinDoc = fs.readFileSync(path.join(REPO_ROOT, "docs/builtin-extensions.md"), "utf8");
    const docCountMatch = builtinDoc.match(/The daemon loads (\d+) built-in extensions/);
    expect(docCountMatch).not.toBeNull();
    expect(Number(docCountMatch?.[1])).toBe(liveCount);
    expect(builtinDoc).toContain("`providers`");

    const cliRef = fs.readFileSync(path.join(REPO_ROOT, "docs/cli-reference.md"), "utf8");
    const sectionMatch = cliRef.match(
      /## Built-in extension commands\s+[\s\S]*?```sh\n([\s\S]*?)```/,
    );
    expect(sectionMatch).not.toBeNull();
    const known = parseKnownCliCommands();
    const docCommands = (sectionMatch?.[1] ?? "")
      .replace(/\bfk\b/g, " ")
      .split(/[\s|]+/)
      .filter(Boolean);
    expect(docCommands).toContain("providers");
    for (const cmd of docCommands) {
      expect(known.has(cmd), `Unknown built-in command in docs/cli-reference.md: fk ${cmd}`).toBe(
        true,
      );
    }
  });
});

describe("public readiness live daemon, CLI subprocess, and restart recovery E2E", () => {
  it("enforces bearer auth, round-trips real fk CLI MCP calls, and recovers full state across daemon restart", async () => {
    const dataDir = makeTempDir();
    const token = "readiness-e2e-token";
    const env = {
      ...process.env,
      PITCHFORK_API_TOKEN: token,
      NO_COLOR: "1",
    };

    const startDaemon = async () => {
      const providers = new ProviderRegistry();
      providers.register(makeEchoAdapter("local-echo"));
      return startPitchforkDaemon({
        config: loadDaemonConfig({
          dataDir,
          host: "127.0.0.1",
          port: 0,
          apiToken: token,
          defaultProvider: "local-echo",
        }),
        providers,
      });
    };

    // Real CLI --help works without a daemon.
    const help = await runCli(["--help"], env);
    expect(help.stdout).toContain("providers");
    expect(help.stdout).toContain("ext");

    let daemon = await startDaemon();
    const authHeaders = { Authorization: `Bearer ${token}` };
    let createdPageId = "";
    let createdTopicTitle = "";
    let attentionItemId = "";
    let ledgerCountBeforeRestart = 0;

    try {
      // Unauthenticated requests fail closed (matches SECURITY.md).
      expect((await fetch(`${daemon.baseUrl}/health`)).status).toBe(200);
      expect((await fetch(`${daemon.baseUrl}/api/v1/approvals`)).status).toBe(401);
      expect((await fetch(`${daemon.baseUrl}/api/v1/snapshot`)).status).toBe(401);

      const cliEnv = {
        ...env,
        PITCHFORK_URL: daemon.baseUrl,
      };

      // Real fk CLI lists MCP tools over live HTTP.
      const toolsOut = await runCli(["mcp", "tools"], cliEnv);
      const toolsJson = JSON.parse(toolsOut.stdout) as { tools?: Array<{ name: string }> };
      const toolNames = (toolsJson.tools ?? []).map((t) => t.name);
      expect(toolNames).toContain("topics_upsert");
      expect(toolNames).toContain("pages_create");
      expect(toolNames).toContain("ask_human");

      // Real fk CLI creates a Project/Topic and a Page via --input.
      createdTopicTitle = "Public Readiness Check";
      const topicOut = await runCli(
        [
          "mcp",
          "call",
          "topics_upsert",
          "--input",
          JSON.stringify({
            title: createdTopicTitle,
            status: "active",
            summary: "End-to-end persistence check",
          }),
        ],
        cliEnv,
      );
      expect(topicOut.stdout).toContain(createdTopicTitle);

      const pageOut = await runCli(
        [
          "mcp",
          "call",
          "pages_create",
          "--input",
          JSON.stringify({
            title: "Restart Recovery Note",
            kind: "note",
            body: "Persisted across daemon restart.",
          }),
        ],
        cliEnv,
      );
      const pageParsed = JSON.parse(pageOut.stdout) as {
        id?: string;
        page?: { id?: string };
        result?: { id?: string; page?: { id?: string } };
      };
      createdPageId =
        pageParsed.id ??
        pageParsed.page?.id ??
        pageParsed.result?.id ??
        pageParsed.result?.page?.id ??
        "";
      expect(createdPageId).toMatch(/^pg_/);

      // Queue a durable open Attention decision that must survive restart.
      const askRes = await runCli(
        [
          "mcp",
          "call",
          "ask_human",
          "--input",
          JSON.stringify({
            kind: "decision",
            title: "Confirm release readiness?",
            body: "Verifies durable pending attention across restart.",
            blocking: false,
            options: [
              { id: "yes", label: "Ready" },
              { id: "no", label: "Hold" },
            ],
          }),
        ],
        cliEnv,
      );
      const askParsed = JSON.parse(askRes.stdout) as {
        attention?: { id?: string };
        id?: string;
        item?: { id?: string };
      };
      attentionItemId = askParsed.attention?.id ?? askParsed.id ?? askParsed.item?.id ?? "";
      expect(attentionItemId).toMatch(/^att_/);

      ledgerCountBeforeRestart = daemon.runtime.store.ledger.readTail(1000).length;
      expect(ledgerCountBeforeRestart).toBeGreaterThan(0);
    } finally {
      await Promise.all([...activeChildren].map((child) => killChildTree(child)));
      await daemon.close();
    }

    // Restart a brand-new daemon against the exact same dataDir.
    daemon = await startDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: token });
    try {
      const ledgerAfter = daemon.runtime.store.ledger.readTail(1000);
      expect(ledgerAfter.length).toBe(ledgerCountBeforeRestart);

      const topicsRes = (await client.mcpCallTool!("topics_list", {})) as {
        topics?: Array<{ title: string }>;
      };
      expect((topicsRes.topics ?? []).some((t) => t.title === createdTopicTitle)).toBe(true);

      const pageRes = (await client.mcpCallTool!("pages_read", { id: createdPageId })) as {
        id?: string;
        body?: string;
        page?: { id: string; body: string };
      };
      const recoveredPage = pageRes.page ?? pageRes;
      expect(recoveredPage.id).toBe(createdPageId);
      expect(recoveredPage.body).toContain("Persisted across daemon restart.");

      const attnHttp = await fetch(`${daemon.baseUrl}/api/v1/attention`, {
        headers: authHeaders,
      });
      expect(attnHttp.status).toBe(200);
      const attnBody = (await attnHttp.json()) as {
        items?: Array<{ id: string; title: string; status: string }>;
      };
      expect(
        (attnBody.items ?? []).some(
          (item) => item.id === attentionItemId && item.status === "open",
        ),
      ).toBe(true);
    } finally {
      await client.close();
      await daemon.close();
    }
  }, 30_000);
});
