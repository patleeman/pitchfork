import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SegmentConfig } from "@pitchfork/core";
import { buildHydratedTurnPrompt } from "@pitchfork/providers";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  matchesModelPattern,
  startPitchforkDaemon,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-phase1-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 extensions: prefix-cache hygiene, managed skills, and perModelLimits", () => {
  it("matches model glob patterns cleanly", () => {
    expect(matchesModelPattern("llmgw/worker", "llmgw/*")).toBe(true);
    expect(matchesModelPattern("llmgw/qwen4-35b-a3b", "llmgw/*")).toBe(true);
    expect(matchesModelPattern("llmgw/worker", "llmgw/worker")).toBe(true);
    expect(matchesModelPattern("LLMGW/Qwen4-35B-A3B", "*qwen4*")).toBe(true);
    expect(matchesModelPattern("anthropic/claude-sonnet-4", "llmgw/*")).toBe(false);
    expect(matchesModelPattern("llmgw/smart", "llmgw/worker")).toBe(false);
    expect(matchesModelPattern("", "llmgw/*")).toBe(false);
  });

  it("retires global task-pool MCP tools and keeps static systemInstructions stable across queue mutations", async () => {
    const dir = makeTempDir();
    const seenMainConfigs: SegmentConfig[] = [];

    const providers = new ProviderRegistry();
    providers.register({
      id: () => "pi",
      capabilities: () => ({
        steerMode: "queue",
        supportsResume: true,
        supportsUsage: false,
        permissionModes: ["full"],
        reasoningLevels: ["low"],
      }),
      health: async () => ({ status: "ready" }),
      listModels: async () => [{ id: "llmgw/worker", label: "Qwen4 Worker", isDefault: true }],
      startSegment: async (cfg) => {
        if (cfg.ownerId === "main") seenMainConfigs.push(cfg);
        return {
          segmentId: cfg.segmentId,
          ownerId: cfg.ownerId,
          provider: "pi",
          restorable: true,
        };
      },
      resumeSegment: async (seg) => ({
        segmentId: seg.id,
        ownerId: seg.ownerId,
        provider: "pi",
        restorable: true,
      }),
      sendTurn: async function* (_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `ok:${input.text}` };
        yield { kind: "turn_completed", status: "completed", finalText: `ok:${input.text}` };
      },
      steerTurn: async function* (_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed" };
      },
      resolveInteraction: async () => {},
      stopSegment: async () => {},
    });

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "pi",
        apiToken: "cache-tok",
      }),
      providers,
      enableUnixSocket: false,
      loadUserExtensions: false,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "cache-tok" });

    try {
      const supTok = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const toolsResp = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const toolNames = ((toolsResp.result as { tools: Array<{ name: string }> }).tools ?? []).map(
        (t) => t.name,
      );
      for (const retired of [
        "tasks_list",
        "tasks_create",
        "tasks_update",
        "tasks_delete",
        "tasks_pull",
      ]) {
        expect(toolNames).not.toContain(retired);
      }

      const skipRes = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/skip`, {
        method: "POST",
        headers: { Authorization: "Bearer cache-tok" },
      });
      expect(skipRes.status).toBe(200);

      await client.sendMain("First turn before queue");
      const beforeQueue = seenMainConfigs[0]!;
      expect(beforeQueue.systemInstructions).not.toContain("# Global Task Queue");
      expect(beforeQueue.hydrationInput?.extraSections).toBeUndefined();

      // Enqueue a held message and reset main segment so #buildSegmentConfig runs again.
      await daemon.extensions.invokeAction("tasks", "enqueue", {
        ownerId: "main",
        text: "Verify Qwen4 prefix cache",
        held: true,
      });
      await daemon.runtime.resetSegment("main");
      await client.sendMain("Second turn after message queued");

      const afterQueue = seenMainConfigs[1]!;
      expect(afterQueue.systemInstructions).toBe(beforeQueue.systemInstructions);
      expect(afterQueue.systemInstructions).not.toContain("# Global Task Queue");

      // Rendered turn-1 hydrated prompt never injects the retired Global Task Queue section.
      const rendered = buildHydratedTurnPrompt("Hello", afterQueue.hydrationInput);
      expect(rendered).not.toContain("# Global Task Queue");

      // Verify skills extension materialized bootstrap skill on startup and exposes extraDirs.
      const extraSkillsDir = path.join(dir, "custom-skills");
      fs.mkdirSync(extraSkillsDir, { recursive: true });
      await client.mcpCallTool!("settings_set", {
        key: "extensions.skills.extraDirs",
        value: [extraSkillsDir],
      });
      const listed = (await client.mcpCallTool!("skills_list", {})) as {
        skills: { path: string }[];
        skillDirs: string[];
      };
      expect(listed.skillDirs[0]).toContain(path.join("runtime", "skills"));
      expect(fs.existsSync(path.join(listed.skillDirs[0]!, "wiki-maintenance", "SKILL.md"))).toBe(
        true,
      );
      expect(listed.skillDirs).toContain(extraSkillsDir);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("enforces perModelLimits glob caps without throttling unrelated models on the same provider", async () => {
    const dir = makeTempDir();
    const activeByModel = new Map<string, number>();
    let maxParallelLlmgw = 0;
    let sawCloudOverlapWithLlmgw = false;

    const providers = new ProviderRegistry();
    const segmentModel = new Map<string, string>();
    providers.register({
      id: () => "pi",
      capabilities: () => ({
        steerMode: "queue",
        supportsResume: true,
        supportsUsage: false,
        permissionModes: ["full"],
        reasoningLevels: ["low"],
      }),
      health: async () => ({ status: "ready" }),
      listModels: async () => [
        { id: "llmgw/worker", label: "Qwen4 Worker", isDefault: true },
        { id: "llmgw/qwen4-35b-a3b", label: "Qwen4 Direct" },
        { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet" },
      ],
      startSegment: async (cfg) => {
        segmentModel.set(cfg.segmentId, cfg.options.model ?? "default");
        return {
          segmentId: cfg.segmentId,
          ownerId: cfg.ownerId,
          provider: "pi",
          restorable: true,
        };
      },
      resumeSegment: async (seg, cfg) => {
        segmentModel.set(seg.id, cfg.options.model ?? "default");
        return {
          segmentId: seg.id,
          ownerId: seg.ownerId,
          provider: "pi",
          restorable: true,
        };
      },
      sendTurn: async function* (seg, input) {
        const model = input.options?.model ?? segmentModel.get(seg.segmentId) ?? "default";
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        activeByModel.set(model, (activeByModel.get(model) ?? 0) + 1);
        const currentLlmgw = Array.from(activeByModel.entries())
          .filter(([m]) => m.startsWith("llmgw/"))
          .reduce((acc, [, n]) => acc + n, 0);
        if (currentLlmgw > maxParallelLlmgw) {
          maxParallelLlmgw = currentLlmgw;
        }
        if (model === "anthropic/claude-sonnet-4" && currentLlmgw > 0) {
          sawCloudOverlapWithLlmgw = true;
        }
        await new Promise((r) => setTimeout(r, 80));
        activeByModel.set(model, Math.max(0, (activeByModel.get(model) ?? 1) - 1));
        yield { kind: "text_delta", text: `done:${model}` };
        yield { kind: "turn_completed", status: "completed", finalText: `done:${model}` };
      },
      steerTurn: async function* (_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed" };
      },
      resolveInteraction: async () => {},
      stopSegment: async () => {},
    });

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "pi",
        apiToken: "conc-tok",
      }),
      providers,
      enableUnixSocket: false,
      loadUserExtensions: false,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "conc-tok" });

    try {
      // Configure perModelLimits via MCP tool + verify schema & settings persistence.
      const configured = (await client.mcpCallTool!("concurrency_config", {
        per_model_limits: { "llmgw/*": 1 },
      })) as { config: { perModelLimits: Record<string, number> } };
      expect(configured.config.perModelLimits).toEqual({ "llmgw/*": 1 });

      const schemaDoc = JSON.parse(
        fs.readFileSync(path.join(dir, "settings.schema.json"), "utf8"),
      ) as {
        properties: {
          extensions: {
            properties: {
              "concurrency-limit": {
                properties: {
                  perModelLimits?: { type: string; additionalProperties?: { type: string } };
                };
              };
            };
          };
        };
      };
      expect(
        schemaDoc.properties.extensions.properties["concurrency-limit"].properties.perModelLimits,
      ).toMatchObject({
        type: "object",
        additionalProperties: { type: "integer" },
      });

      // Launch 2 local llmgw/* workers + 1 cloud worker on the SAME `pi` provider in parallel.
      const [local1, local2, cloud] = await Promise.all([
        client.forkThread!({
          title: "Local 1",
          goal: "Qwen worker 1",
          role: "worker",
          provider: "pi",
          model: "llmgw/worker",
          prompt: "work 1",
          wikiPaths: ["/root.md"],
        }),
        client.forkThread!({
          title: "Local 2",
          goal: "Qwen worker 2",
          role: "worker",
          provider: "pi",
          model: "llmgw/qwen4-35b-a3b",
          prompt: "work 2",
          wikiPaths: ["/root.md"],
        }),
        client.forkThread!({
          title: "Cloud",
          goal: "Cloud worker",
          role: "worker",
          provider: "pi",
          model: "anthropic/claude-sonnet-4",
          prompt: "cloud work",
          wikiPaths: ["/root.md"],
        }),
      ]);

      await client.waitThreads!([local1.id, local2.id, cloud.id], 5_000);
      expect(maxParallelLlmgw).toBe(1);
      expect(sawCloudOverlapWithLlmgw).toBe(true);

      // Update via CLI command and settings_set dot-path (string syntax + JSON object).
      const cliRes = await client.runExtensionCommand!("concurrency-limit", "concurrency", [
        "set",
        "--model",
        "llmgw/*=4",
        "--model",
        "llmgw/worker=2",
      ]);
      expect(cliRes.ok).toBe(true);
      const afterCli = (await client.mcpCallTool!("concurrency_config", {})) as {
        config: { perModelLimits: Record<string, number> };
      };
      expect(afterCli.config.perModelLimits).toEqual({
        "llmgw/*": 4,
        "llmgw/worker": 2,
      });

      await client.mcpCallTool!("settings_set", {
        key: "extensions.concurrency-limit.perModelLimits",
        value: "llmgw/*=3",
      });
      const afterSettings = (await client.mcpCallTool!("concurrency_config", {})) as {
        config: { perModelLimits: Record<string, number> };
      };
      expect(afterSettings.config.perModelLimits).toEqual({ "llmgw/*": 3 });

      await client.discardThread(local1.id, "done");
      await client.discardThread(local2.id, "done");
      await client.discardThread(cloud.id, "done");
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("stores clean unquoted perModelLimits keys from objects, JSON strings, and pattern strings", async () => {
    const dir = makeTempDir();
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "pi",
        apiToken: "map-tok",
      }),
      providers: new ProviderRegistry(),
      enableUnixSocket: false,
      loadUserExtensions: false,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "map-tok" });

    try {
      const key = "extensions.concurrency-limit.perModelLimits";
      const readStoredLimits = (): Record<string, number> => {
        const doc = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
          extensions?: { "concurrency-limit"?: { perModelLimits?: Record<string, number> } };
        };
        return doc.extensions?.["concurrency-limit"]?.perModelLimits ?? {};
      };

      // JSON object input stores the exact unquoted key.
      await client.mcpCallTool!("settings_set", { key, value: { "llmgw/*": 4 } });
      expect(readStoredLimits()).toEqual({ "llmgw/*": 4 });
      expect(Object.keys(readStoredLimits())).toEqual(["llmgw/*"]);

      // JSON string input stores the exact unquoted key.
      await client.mcpCallTool!("settings_set", { key, value: '{"llmgw/*": 4}' });
      expect(readStoredLimits()).toEqual({ "llmgw/*": 4 });

      // pattern=N string input stores the exact unquoted key.
      await client.mcpCallTool!("settings_set", { key, value: "llmgw/*=4" });
      expect(readStoredLimits()).toEqual({ "llmgw/*": 4 });

      // Quoted-key inputs (the historical corruption shape) normalize to clean keys.
      await client.mcpCallTool!("settings_set", { key, value: { '"llmgw/*"': 4 } });
      expect(readStoredLimits()).toEqual({ "llmgw/*": 4 });
      await client.mcpCallTool!("settings_set", { key, value: '{"\\"llmgw/*\\"": 4}' });
      expect(readStoredLimits()).toEqual({ "llmgw/*": 4 });

      // concurrency_config normalizes quoted keys and the stored pattern matches llmgw/worker.
      const configured = (await client.mcpCallTool!("concurrency_config", {
        per_model_limits: { '"llmgw/*"': 4 },
      })) as { config: { perModelLimits: Record<string, number> } };
      expect(configured.config.perModelLimits).toEqual({ "llmgw/*": 4 });
      const [storedPattern] = Object.keys(configured.config.perModelLimits);
      expect(storedPattern).toBe("llmgw/*");
      expect(matchesModelPattern("llmgw/worker", storedPattern!)).toBe(true);
    } finally {
      await client.close();
      await daemon.close();
    }
  });
});
