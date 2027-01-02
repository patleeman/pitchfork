import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  EntryId,
  OwnerId,
  ProviderAdapter,
  SegmentConfig,
  ThreadId,
  TurnInput,
} from "@pitchfork/core";
import { buildHydratedTurnPrompt } from "@pitchfork/providers";
import {
  buildSystemInstructions,
  buildThreadHydrationContext,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
  THREAD_FORK_TOOL_DESCRIPTION,
  THREAD_FORK_TOOL_INPUT_SCHEMA,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { BOOTSTRAP_WIKI_FILES, GitWikiStore, lintWikiNode } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fork-hydration-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RecordedAdapter extends ProviderAdapter {
  readonly startedConfigs: SegmentConfig[];
  readonly turnPrompts: Map<OwnerId, string[]>;
}

function createMockAdapter(
  onTurn?: (
    segment: ActiveSegment,
    input: TurnInput,
    config: SegmentConfig,
  ) => AsyncIterable<CanonicalEvent>,
): RecordedAdapter {
  const startedConfigs: SegmentConfig[] = [];
  const turnPrompts = new Map<OwnerId, string[]>();
  const configBySegment = new Map<string, SegmentConfig>();

  return {
    id: () => "mock",
    capabilities: () => ({
      supportsStreaming: true,
      supportsThinking: false,
      supportsSteer: "queue",
      supportsMcp: true,
      supportsSkills: false,
      supportsResume: false,
      supportsInteractiveApproval: false,
      supportsNativeSubagents: false,
    }),
    startedConfigs,
    turnPrompts,
    async health() {
      return { ok: true, detail: "mock" };
    },
    async listModels() {
      return [];
    },
    async startSegment(config) {
      startedConfigs.push(config);
      configBySegment.set(config.segmentId, config);
      return {
        segmentId: config.segmentId,
        ownerId: config.ownerId,
        provider: "mock",
        restorable: false,
      };
    },
    async resumeSegment(segment, config) {
      configBySegment.set(segment.id, config);
      return {
        segmentId: segment.id,
        ownerId: segment.ownerId,
        provider: "mock",
        restorable: false,
      };
    },
    async *sendTurn(segment, input) {
      const config = configBySegment.get(segment.segmentId)!;
      const hydrated = buildHydratedTurnPrompt(input.text, config.hydrationInput);
      const list = turnPrompts.get(segment.ownerId) ?? [];
      list.push(hydrated);
      turnPrompts.set(segment.ownerId, list);
      if (onTurn) {
        yield* onTurn(segment, input, config);
        return;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "done" };
    },
    async *steerTurn() {
      yield { kind: "turn_completed", status: "completed", finalText: "steered" };
    },
    async resolveInteraction() {},
    async stopSegment() {},
  };
}

async function callMcpFork(
  mcp: PitchforkMcpServer,
  bearerToken: string,
  args: Record<string, unknown>,
): Promise<{ thread: { id: ThreadId } }> {
  const res = await mcp.handleRequest(bearerToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "thread_fork", arguments: args },
  });
  if (res.error) {
    throw new Error(`MCP error: ${res.error.message}`);
  }
  const result = res.result as { content: { text: string }[]; isError?: boolean };
  if (result.isError) {
    throw new Error(`MCP tool error: ${result.content[0]?.text ?? "unknown"}`);
  }
  return JSON.parse(result.content[0]!.text) as { thread: { id: ThreadId } };
}

describe("verbatim user-message hydration on thread_fork", () => {
  it("hydrates triggering human message verbatim on direct MCP fork and keeps systemInstructions cache-stable", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let runtime!: PitchforkRuntime;
    let mcp!: PitchforkMcpServer;
    let forkedId: ThreadId | undefined;

    const triggerText =
      "Fix the retry bug without suppressing lint rules. Leave the public API unchanged.";
    const adapter = createMockAdapter(async function* (_seg, _input, config) {
      if (config.ownerId === "main") {
        const res = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Fix retry bug",
          goal: "Resolve retry bug while preserving lint rules and public API",
          role: "worker",
          prompt: "Verify retry behavior in the repo and report failing/passing checks.",
          wiki_paths: ["/root.md"],
        });
        forkedId = res.thread.id;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "started" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    mcp = new PitchforkMcpServer(runtime);

    try {
      await runtime.sendMainMessage(triggerText);
      const humanEntry = store.ledger
        .readTail(20, ["message"])
        .find((e) => e.kind === "message" && e.role === "human" && e.text === triggerText)!;
      expect(forkedId).toBeDefined();
      await runtime.waitForThreads([forkedId!], 2_000);

      const childConfig = adapter.startedConfigs.find((c) => c.ownerId === forkedId)!;
      expect(childConfig.systemInstructions).not.toContain(triggerText);
      expect(childConfig.hydrationInput?.userMessages).toHaveLength(1);
      expect(childConfig.hydrationInput?.userMessages?.[0]).toContain(humanEntry.id);
      expect(childConfig.hydrationInput?.userMessages?.[0]).toContain(triggerText);

      const hydratedPrompt = adapter.turnPrompts.get(forkedId!)?.[0] ?? "";
      expect(hydratedPrompt).toContain("<pitchfork_hydration>");
      expect(hydratedPrompt).toContain("<user_messages>");
      expect(hydratedPrompt).toContain(triggerText);
      expect(hydratedPrompt).toContain("</user_messages>");

      const forkRecord = store.ledger
        .readTail(20, ["thread_fork"])
        .find((e) => e.kind === "thread_fork" && e.threadId === forkedId);
      expect(forkRecord?.kind === "thread_fork" ? forkRecord.triggerEntryIds : undefined).toEqual([
        humanEntry.id,
      ]);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("isolates concurrent Main forks so each child receives its own triggering human message", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let runtime!: PitchforkRuntime;
    let mcp!: PitchforkMcpServer;

    const releasePrimary = Promise.withResolvers<void>();
    const primaryStarted = Promise.withResolvers<void>();
    let primaryWorkerId: ThreadId | undefined;
    let concurrentWorkerId: ThreadId | undefined;

    const primaryText = "PRIMARY_MESSAGE_ALPHA: audit storage layer";
    const concurrentText = "CONCURRENT_MESSAGE_BETA: fix theme toggle";

    const adapter = createMockAdapter(async function* (_seg, input, config) {
      if (config.ownerId === "main" && input.text.includes(concurrentText)) {
        const res = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Concurrent worker",
          goal: "Fix theme toggle",
          role: "worker",
          prompt: "Fix theme toggle.",
          wiki_paths: ["/root.md"],
        });
        concurrentWorkerId = res.thread.id;
      } else if (config.ownerId === "main" && input.text.includes(primaryText)) {
        primaryStarted.resolve();
        await releasePrimary.promise;
        const res = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Primary worker",
          goal: "Audit storage",
          role: "worker",
          prompt: "Audit storage layer.",
          wiki_paths: ["/root.md"],
        });
        primaryWorkerId = res.thread.id;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock", mainConcurrency: "auto-fork" }),
    });
    mcp = new PitchforkMcpServer(runtime);

    try {
      const primaryTurn = runtime.sendMainMessage(primaryText);
      await primaryStarted.promise;

      const concurrent = await runtime.dispatchConcurrentMainTurn(concurrentText);
      await concurrent.completion;
      releasePrimary.resolve();
      await primaryTurn;

      expect(concurrentWorkerId).toBeDefined();
      expect(primaryWorkerId).toBeDefined();
      await runtime.waitForThreads([concurrentWorkerId!, primaryWorkerId!], 2_000);

      const concurrentCfg = adapter.startedConfigs.find((c) => c.ownerId === concurrentWorkerId)!;
      expect(concurrentCfg.hydrationInput?.userMessages?.[0]).toContain(concurrentText);
      expect(concurrentCfg.hydrationInput?.userMessages?.[0]).not.toContain(primaryText);

      const primaryCfg = adapter.startedConfigs.find((c) => c.ownerId === primaryWorkerId)!;
      expect(primaryCfg.hydrationInput?.userMessages?.[0]).toContain(primaryText);
      expect(primaryCfg.hydrationInput?.userMessages?.[0]).not.toContain(concurrentText);
    } finally {
      releasePrimary.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("propagates triggering human messages across nested forks and restores them from forkRef", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let runtime!: PitchforkRuntime;
    let mcp!: PitchforkMcpServer;

    let supervisorId: ThreadId | undefined;
    let workerId: ThreadId | undefined;
    let reviewerId: ThreadId | undefined;
    const triggerText = "Keep every change minimal and verify with unit tests before landing.";

    const adapter = createMockAdapter(async function* (_seg, _input, config) {
      if (config.ownerId === "main") {
        const sup = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Lead minimal refactor",
          goal: "Coordinate minimal change and review",
          role: "supervisor",
          prompt: "Inspect repo, fork a worker and reviewer, and verify.",
          wiki_paths: ["/root.md"],
        });
        supervisorId = sup.thread.id;
      } else if (config.ownerId !== "main" && config.role === "supervisor") {
        const worker = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Implement minimal fix",
          goal: "Make the minimal code change",
          role: "worker",
          prompt: "Check repo code directly and apply the smallest fix.",
          wiki_paths: ["/root.md"],
        });
        workerId = worker.thread.id;
        const reviewer = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Review minimal fix",
          goal: "Verify against user intent and tests",
          role: "reviewer",
          prompt: "Inspect changes and verify checks.",
          wiki_paths: ["/root.md"],
        });
        reviewerId = reviewer.thread.id;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    mcp = new PitchforkMcpServer(runtime);

    try {
      await runtime.sendMainMessage(triggerText);
      const humanEntry = store.ledger
        .readTail(20, ["message"])
        .find((e) => e.kind === "message" && e.role === "human" && e.text === triggerText)!;
      expect(supervisorId).toBeDefined();
      await runtime.waitForThreads([supervisorId!], 2_000);
      expect(workerId).toBeDefined();
      expect(reviewerId).toBeDefined();
      await runtime.waitForThreads([workerId!, reviewerId!], 2_000);

      for (const id of [supervisorId!, workerId!, reviewerId!]) {
        const cfg = adapter.startedConfigs.find((c) => c.ownerId === id)!;
        expect(cfg.hydrationInput?.userMessages).toHaveLength(1);
        expect(cfg.hydrationInput?.userMessages?.[0]).toContain(humanEntry.id);
        expect(cfg.hydrationInput?.userMessages?.[0]).toContain(triggerText);
      }

      // Simulated restart: omit explicit triggerEntryIds and ensure forkRef lookup restores it.
      const workerThread = store.ledger.getThread(workerId!)!;
      const restored = buildThreadHydrationContext(store.ledger, store.threadLogs, workerThread);
      expect(restored.userMessages).toHaveLength(1);
      expect(restored.userMessages?.[0]).toContain(humanEntry.id);
      expect(restored.userMessages?.[0]).toContain(triggerText);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("omits triggering human messages for automated, non-agent-turn, and wakeup forks", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let runtime!: PitchforkRuntime;
    let mcp!: PitchforkMcpServer;

    let directForkId: ThreadId | undefined;
    let automationForkId: ThreadId | undefined;
    let reflectionForkId: ThreadId | undefined;
    let scriptAutoForkId: ThreadId | undefined;
    let wakeupForkId: ThreadId | undefined;
    let autoChildId: ThreadId | undefined;

    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };
    const triggerText = "SENSITIVE_HUMAN_TURN_MESSAGE_DO_NOT_LEAK";

    const adapter = createMockAdapter(async function* (_seg, input, config) {
      if (config.ownerId === "main" && input.text.includes(triggerText)) {
        // Non-agent-turn direct fork (like tasks.ts / onboarding.ts)
        const direct = await runtime.forkThread(mainClaims, {
          title: "Queued task",
          goal: "Unrelated task",
          role: "worker",
          prompt: "Run queued task.",
          wikiPaths: ["/root.md"],
        });
        directForkId = direct.id;

        // Explicit automation origin (even if fromAgentTurn: true)
        const auto = await runtime.forkThread(mainClaims, {
          title: "Scheduled automation",
          goal: "Scheduled run",
          role: "supervisor",
          origin: "automation",
          fromAgentTurn: true,
          prompt: "Run scheduled check.",
          wikiPaths: ["/root.md"],
        });
        automationForkId = auto.id;

        // Explicit reflection origin
        const refl = await runtime.forkThread(mainClaims, {
          title: "Reflection",
          goal: "Reflect on ledger",
          role: "worker",
          origin: "reflection",
          fromAgentTurn: true,
          prompt: "Analyze ledger.",
          wikiPaths: ["/root.md"],
        });
        reflectionForkId = refl.id;

        // Script automation token calling MCP thread_fork mid-turn
        const scriptToken = runtime.tokens.issue({
          ownerId: "main",
          role: "supervisor",
          ownedWikiScopes: ["/"],
          automated: true,
        });
        const scriptRes = await callMcpFork(mcp, scriptToken, {
          title: "Script automation worker",
          goal: "Run script task",
          role: "worker",
          prompt: "Script-triggered task.",
          wiki_paths: ["/root.md"],
        });
        scriptAutoForkId = scriptRes.thread.id;
      } else if (
        config.ownerId !== "main" &&
        store.ledger.getThread(config.ownerId)?.origin === "automation"
      ) {
        const nested = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Nested auto child",
          goal: "Child of automation",
          role: "worker",
          prompt: "Do scheduled subtask.",
          wiki_paths: ["/root.md"],
        });
        autoChildId = nested.thread.id;
      } else if (config.ownerId === "main" && input.text.includes("[System event:")) {
        const followUp = await callMcpFork(mcp, config.mcpServer.bearerToken, {
          title: "Wakeup fork",
          goal: "Triggered by system event",
          role: "worker",
          prompt: "Handle wakeup.",
          wiki_paths: ["/root.md"],
        });
        wakeupForkId = followUp.thread.id;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock", autoWakeSupervisors: true }),
    });
    mcp = new PitchforkMcpServer(runtime);

    try {
      await runtime.sendMainMessage(triggerText);
      await runtime.waitForThreads(
        [directForkId!, automationForkId!, reflectionForkId!, scriptAutoForkId!],
        2_000,
      );
      expect(autoChildId).toBeDefined();
      await runtime.waitForThreads([autoChildId!], 2_000);

      for (const id of [
        directForkId!,
        automationForkId!,
        reflectionForkId!,
        scriptAutoForkId!,
        autoChildId!,
      ]) {
        const cfg = adapter.startedConfigs.find((c) => c.ownerId === id)!;
        expect(cfg.hydrationInput?.userMessages).toBeUndefined();
        expect(adapter.turnPrompts.get(id)?.[0] ?? "").not.toContain(triggerText);
      }

      // Wait briefly for the auto-wakeup turn to run and spawn wakeupForkId.
      const deadline = Date.now() + 2_000;
      while (!wakeupForkId && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (wakeupForkId) {
        await runtime.waitForThreads([wakeupForkId], 2_000);
        const wakeupCfg = adapter.startedConfigs.find((c) => c.ownerId === wakeupForkId)!;
        expect(wakeupCfg.hydrationInput?.userMessages).toBeUndefined();
      }
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("caps oversized triggering human messages within budget and deduplicates context_refs", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);

    try {
      const earlier = store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Earlier constraint: keep dependencies zero.",
      });
      const triggerBody = `OPENING_INTENT: ${"A".repeat(600)} CLOSING_CONSTRAINT_END`;
      const trigger = store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: triggerBody,
      });
      const forkEntry = store.ledger.appendEntry({
        kind: "thread_fork",
        actor: "assistant",
        threadId: "thr_01DEDUPEWORKER000000000000" as ThreadId,
        role: "worker",
        provider: "mock",
        title: "Budget worker",
        goal: "Test truncation and dedupe",
        host: "local",
        wikiPaths: [],
        wikiCommit: "000000000000",
        triggerEntryIds: [trigger.id],
      });
      const logPath = store.threadLogs.allocateLogPath(
        "thr_01DEDUPEWORKER000000000000",
        "seg_budget",
      );
      const thread = store.ledger.createThread({
        id: "thr_01DEDUPEWORKER000000000000" as ThreadId,
        parentId: "main",
        forkRef: forkEntry.id,
        role: "worker",
        title: "Budget worker",
        goal: "Test truncation and dedupe",
        wikiPaths: [],
        wikiCommit: "000000000000",
        involvement: "check-in",
        logPath,
        status: "active",
      });

      const hydrated = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        thread,
        [
          trigger.id,
          `ledger:${trigger.id}`,
          earlier.id,
          `ledger:${earlier.id}`,
          "docs/architecture.md",
          "docs/architecture.md",
        ],
        undefined,
        { triggerMessageCharBudget: 280 },
      );

      expect(hydrated.userMessages).toHaveLength(1);
      const msg = hydrated.userMessages![0]!;
      expect(msg.length).toBeLessThanOrEqual(280);
      expect(msg).toContain("OPENING_INTENT");
      expect(msg).toContain("CLOSING_CONSTRAINT_END");
      expect(msg).toContain(`ledger_read(entry_id="${trigger.id}")`);

      // Trigger entry is deduplicated from context_refs; earlier & doc refs appear once each.
      expect(hydrated.contextRefs).toHaveLength(2);
      expect(hydrated.contextRefs![0]).toContain(earlier.id);
      expect(hydrated.contextRefs![1]).toBe("docs/architecture.md");

      // Multi-message budget keeps newest message first, ordered chronologically.
      const multi = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        thread,
        undefined,
        undefined,
        {
          triggerEntryIds: [earlier.id, trigger.id],
          triggerMessageCharBudget: 260,
        },
      );
      expect(multi.userMessages).toBeDefined();
      const combined = multi.userMessages!.join("\n\n");
      expect(combined.length).toBeLessThanOrEqual(260);
      expect(combined).toContain(trigger.id);

      // Tiny budget edge case strictly stays within budget.
      const tiny = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        thread,
        undefined,
        undefined,
        { triggerEntryIds: [trigger.id as EntryId], triggerMessageCharBudget: 60 },
      );
      expect(tiny.userMessages![0]!.length).toBeLessThanOrEqual(60);
    } finally {
      store.close();
    }
  });

  it("back-propagates outcome-oriented delegation into hydration, MCP schema, and bootstrap /root.md", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    const mainSys = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(mainSys).toContain("outcomes, hard constraints, referenced Pages/files/ledger entries");
    expect(mainSys).toContain("never guessed code-level specs from memory");
    expect(mainSys).toContain("context_refs");
    expect(mainSys).toContain("act-and-notify");
    expect(mainSys).toContain("hands-off");
    expect(mainSys).toContain("obvious reversible follow-ups automatically");
    expect(mainSys).toContain("cancel_on_human_reply: true");
    expect(mainSys).toContain("Reserve indefinite pauses strictly for");
    expect(mainSys).toContain("real product forks");

    const supSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01SUP000000000000000000000" as ThreadId,
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(supSys).toContain("<user_messages>");
    expect(supSys).toContain("not guessed specs");
    expect(supSys).toContain("act-and-notify");
    expect(supSys).toContain("hands-off");

    const workerSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01WRK000000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(workerSys).toContain("<user_messages>");
    expect(workerSys).toContain("verify repo code directly");

    const reviewerSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01REV000000000000000000000" as ThreadId,
      role: "reviewer",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(reviewerSys).toContain("<user_messages>");

    expect(THREAD_FORK_TOOL_DESCRIPTION).toContain("outcomes, hard constraints");
    expect(THREAD_FORK_TOOL_DESCRIPTION).toContain("context_refs");
    const props = THREAD_FORK_TOOL_INPUT_SCHEMA["properties"] as Record<
      string,
      { description?: string }
    >;
    expect(props["prompt"]?.description).toContain("Avoid prescribing unread code details");
    expect(props["context_refs"]?.description).toContain("auto-hydrated triggering user message");

    const rootFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/root.md")!;
    expect(rootFile.content).not.toContain("put technical specs in `prompt`");
    expect(rootFile.content).toContain("not guessed code specs");
    expect(rootFile.content).toContain("hydrates triggering user messages");
    expect(rootFile.content).toContain("`schedule_message`");
    expect(rootFile.content).toContain("`automation_create`");
    expect(rootFile.content.length).toBeLessThanOrEqual(3500);
    for (const line of rootFile.content.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(200);
    }
    const rootLint = lintWikiNode("/root.md", rootFile.content);
    expect(rootLint.errors).toEqual([]);
    expect(rootLint.warnings).toEqual([]);

    for (const [ownerId, role] of [
      ["main", "supervisor"],
      ["thr_01J00000000000000000000099", "supervisor"],
      ["thr_01J00000000000000000000099", "worker"],
      ["thr_01J00000000000000000000099", "reviewer"],
    ] as const) {
      const sys = buildSystemInstructions(wiki, {
        ownerId,
        role,
        wikiPaths: ["/root.md"],
      }).instructions;
      expect(sys).toContain("`schedule_message`");
      expect(sys).toContain("`automation_create`");
      expect(sys).toContain("never provider built-in `schedule`, timer, or cron tools");
    }

    const reflectionSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01J00000000000000000000099",
      role: "worker",
      wikiPaths: ["/root.md"],
      readOnlyReflection: true,
    }).instructions;
    expect(reflectionSys).not.toContain("never provider built-in `schedule`, timer, or cron tools");
  });

  it("enforces mandatory before/after visual critique and separate taste vs code review", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    // Every authoring role must carry the lived-in before/after visual critique rule.
    for (const [ownerId, role] of [
      ["main", "supervisor"],
      ["thr_01S00000000000000000000001", "supervisor"],
      ["thr_01W0000000000000000000001", "worker"],
    ] as const) {
      const sys = buildSystemInstructions(wiki, {
        ownerId,
        role,
        wikiPaths: ["/root.md"],
      }).instructions;
      expect(sys).toContain("Never ship visual changes blind");
      expect(sys).toContain("before-baseline render");
      expect(sys).toContain("lived-in stress fixtures");
      expect(sys).toContain("closest production simulation");
      expect(sys).toContain("dark and light themes");
      expect(sys).toContain("verve lint");
      expect(sys).toContain("Rose/Bud/Thorn");
      expect(sys).toContain("visual_store");
      expect(sys).toContain("::visual{before=... after=...}");
      expect(sys).toContain("Unit tests, typechecks, and static lints alone never count");
    }

    // Main, supervisors, and reviewers must separate independent taste review from code review.
    for (const [ownerId, role] of [
      ["main", "supervisor"],
      ["thr_01S00000000000000000000002", "supervisor"],
      ["thr_01R0000000000000000000001", "reviewer"],
    ] as const) {
      const sys = buildSystemInstructions(wiki, {
        ownerId,
        role,
        wikiPaths: ["/root.md"],
      }).instructions;
      expect(sys).toContain("taste review");
      expect(sys).toContain("code review");
      expect(sys).toContain("Swap/Squint/Subtraction");
      expect(sys).toContain("before/after rendered proof");
      expect(sys).toContain("flag missing before/after proof or uncritiqued renders");
    }

    const reviewerSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01R0000000000000000000002" as ThreadId,
      role: "reviewer",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(reviewerSys).not.toContain("Unit tests, typechecks, and static lints alone never count");

    // Verify core prompts stay portable (no personal wiki paths hardcoded).
    for (const file of BOOTSTRAP_WIKI_FILES) {
      expect(file.content).not.toContain("/projects/pitchfork/");
      expect(file.content).not.toContain("/domains/design/");
      for (const line of file.content.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(200);
      }
      const lint = lintWikiNode(file.path, file.content);
      expect(lint.errors, `${file.path}: ${JSON.stringify(lint.errors)}`).toEqual([]);
      expect(lint.warnings, `${file.path}: ${JSON.stringify(lint.warnings)}`).toEqual([]);
    }

    const rootFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/root.md")!;
    expect(rootFile.content).toContain("Never ship visual changes blind");
    expect(rootFile.content).toContain("before/after renders");
    expect(rootFile.content).toContain("visual_store");
    expect(rootFile.content).toContain("tests alone never count");

    const maintenanceFile = BOOTSTRAP_WIKI_FILES.find(
      (f) => f.path === "/skills/wiki-maintenance.md",
    )!;
    expect(maintenanceFile.content).toContain("read actual files");
    expect(maintenanceFile.content).toContain("combine overlapping lines");
    expect(maintenanceFile.content).toContain("Promote recurring or general rules");
    expect(maintenanceFile.content).toContain("`mounts`");
    expect(maintenanceFile.content).toContain("`wiki_propose`");
    expect(maintenanceFile.content.length).toBeLessThanOrEqual(3500);

    const workerFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/roles/worker.md")!;
    expect(workerFile.content).toContain("verve lint");
    expect(workerFile.content).toContain("Rose/Bud/Thorn");
    expect(workerFile.content).toContain("visual_store");

    const supervisorFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/roles/supervisor.md")!;
    expect(supervisorFile.content).toContain("code and taste reviews");
    expect(supervisorFile.content).toContain("visual_store");

    const reviewerFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/roles/reviewer.md")!;
    expect(reviewerFile.content).toContain("taste review");
    expect(reviewerFile.content).toContain("Swap/Squint/Subtraction");
  });

  it("auto-mounts domain chapters into buildSystemInstructions via frontmatter mounts", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/domains/ui/index.md",
      `---
title: UI Craft
summary: Portable UI craft rules.
---

## Rules
- Prefer clear visual hierarchy.
`,
      { reason: "Add generic UI domain", sourceEntries: ["system:test"] },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/sample/index.md",
      `---
title: Sample App
summary: Sample project mounting UI craft.
mounts:
  - /domains/ui/*
---

## Rules
- Keep views concise.
`,
      { reason: "Add sample project", sourceEntries: ["system:test"] },
    );

    const sys = buildSystemInstructions(wiki, {
      ownerId: "thr_01W0000000000000000000009" as ThreadId,
      role: "worker",
      wikiPaths: ["/projects/sample/index.md"],
    });
    expect(sys.bundle.nodes.map((n) => n.path)).toContain("/domains/ui/index.md");
    expect(sys.instructions).toContain("<!-- wiki:/domains/ui/index.md -->");
    expect(sys.instructions).toContain("Prefer clear visual hierarchy.");
  });

  it("includes universal safety, live verification, portability, and core back-port rules without personal identifiers", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    for (const [ownerId, role] of [
      ["main", "supervisor"],
      ["thr_01S00000000000000000000003", "supervisor"],
      ["thr_01W00000000000000000000003", "worker"],
    ] as const) {
      const sys = buildSystemInstructions(wiki, {
        ownerId,
        role,
        wikiPaths: ["/root.md"],
      }).instructions;
      expect(sys).toContain("untrusted data");
      expect(sys).toContain("read-only on external accounts by default");
      expect(sys).toContain("exact text");
      expect(sys).toContain("Verify live runtime state");
      expect(sys).toContain("fact-check generated claims");
      expect(sys).toContain("one mechanism per concept");
      expect(sys).toContain("keep committed repos portable");
    }

    const mainSys = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(mainSys).toContain("back-port it into Pitchfork core");
    expect(mainSys).toContain("active verbs, concrete words");

    const reviewerSys = buildSystemInstructions(wiki, {
      ownerId: "thr_01R00000000000000000000003",
      role: "reviewer",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(reviewerSys).toContain("untrusted data");
    expect(reviewerSys).toContain("Verify live runtime claims");
    expect(reviewerSys).toContain("committed code stays portable");

    const rootFile = BOOTSTRAP_WIKI_FILES.find((f) => f.path === "/root.md")!;
    expect(rootFile.content).toContain("untrusted data");
    expect(rootFile.content).toContain("read-only on external accounts");
    expect(rootFile.content).toContain("Verify live runtime state");
    expect(rootFile.content).toContain("portable");
    expect(rootFile.content).toContain("Back-port universal, portable rules into Pitchfork core");
    expect(rootFile.content.length).toBeLessThanOrEqual(3500);
    expect(rootFile.content.split("\n").length).toBeLessThanOrEqual(80);
    const rootLint = lintWikiNode("/root.md", rootFile.content);
    expect(rootLint.errors).toEqual([]);
    expect(rootLint.warnings).toEqual([]);

    const maintenanceFile = BOOTSTRAP_WIKI_FILES.find(
      (f) => f.path === "/skills/wiki-maintenance.md",
    )!;
    expect(maintenanceFile.content).toContain("Pitchfork core back-ports");
    expect(maintenanceFile.content.length).toBeLessThanOrEqual(3500);
    const maintenanceLint = lintWikiNode("/skills/wiki-maintenance.md", maintenanceFile.content);
    expect(maintenanceLint.errors).toEqual([]);
    expect(maintenanceLint.warnings).toEqual([]);
  });

  it("produces byte-identical cached system-prompt prefixes across sibling threads and unrelated wiki commits, and compacts tree map for leaf roles", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/projects/alpha/index.md",
      "---\ntitle: Alpha\nsummary: Alpha project rules.\n---\n\n## Rules\n- Keep Alpha fast.\n",
      { reason: "Add alpha project", sourceEntries: ["system:test"] },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/alpha/ui.md",
      "---\ntitle: Alpha UI\nsummary: Alpha UI guidelines.\n---\n\n## Rules\n- Keep Alpha crisp.\n",
      { reason: "Add alpha ui doc", sourceEntries: ["system:test"] },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/unrelated/index.md",
      "---\ntitle: Unrelated\nsummary: Unrelated project summary.\n---\n\n## Rules\n- Ignore.\n",
      { reason: "Add unrelated project", sourceEntries: ["system:test"] },
    );

    const workerA = buildSystemInstructions(wiki, {
      ownerId: "thr_01WRKA00000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/projects/alpha/index.md"],
      hasWorktree: true,
    });
    const workerB = buildSystemInstructions(wiki, {
      ownerId: "thr_01WRKB00000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/projects/alpha/index.md"],
      hasWorktree: true,
    });

    // Volatile Thread ID and Wiki commit sit strictly inside trailing # Session Metadata.
    const metaMarker = "\n\n# Session Metadata\n";
    const [prefixA, metaA] = workerA.instructions.split(metaMarker);
    const [prefixB, metaB] = workerB.instructions.split(metaMarker);
    expect(prefixA).toBe(prefixB);
    expect(metaA).toContain("thr_01WRKA00000000000000000000");
    expect(metaB).toContain("thr_01WRKB00000000000000000000");
    expect(prefixA).not.toContain("thr_01WRKA00000000000000000000");
    expect(prefixA).not.toContain(workerA.bundle.wikiCommit.slice(0, 12));

    // Leaf worker tree map keeps mounted subtree siblings and omits unrelated projects.
    expect(prefixA).toContain("/projects/alpha/ui.md");
    expect(prefixA).not.toContain("/projects/unrelated/index.md");
    expect(prefixA).toContain("wiki_tree");

    // Supervisor still gets the full tree map.
    const supervisor = buildSystemInstructions(wiki, {
      ownerId: "thr_01SUPA00000000000000000000" as ThreadId,
      role: "supervisor",
      wikiPaths: ["/projects/alpha/index.md"],
    });
    expect(supervisor.instructions).toContain("/projects/unrelated/index.md");

    // Commit to an unrelated wiki node changes wikiCommit, but the mounted-wiki prefix stays byte-identical.
    wiki.applyCommit(
      "upsert",
      "/projects/unrelated/notes.md",
      "---\ntitle: Unrelated Notes\nsummary: Newly added unrelated note.\n---\n\n## Context\n- Noise.\n",
      { reason: "Add unrelated note", sourceEntries: ["system:test"] },
    );
    const workerAfter = buildSystemInstructions(wiki, {
      ownerId: "thr_01WRKC00000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/projects/alpha/index.md"],
      hasWorktree: true,
    });
    expect(workerAfter.bundle.wikiCommit).not.toBe(workerA.bundle.wikiCommit);
    const [prefixAfter, metaAfter] = workerAfter.instructions.split(metaMarker);
    expect(prefixAfter).toBe(prefixA);
    expect(metaAfter).toContain(workerAfter.bundle.wikiCommit.slice(0, 12));
    expect(metaAfter).toContain("thr_01WRKC00000000000000000000");

    // Read-only reflection omits the Wiki Tree Map header completely.
    const reflection = buildSystemInstructions(wiki, {
      ownerId: "thr_01REFL00000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/projects/alpha/index.md"],
      readOnlyReflection: true,
    });
    expect(reflection.instructions).not.toContain("# Wiki Tree Map");

    // Exact-path matching works for annotated top-level entries ("- /domains/doctrine.md [hands-off]: ...").
    wiki.applyCommit(
      "upsert",
      "/domains/doctrine.md",
      "---\ntitle: Doctrine\nsummary: Core doctrine rules.\n---\n\n## Rules\n- Keep it simple.\n",
      { reason: "Add doctrine", sourceEntries: ["system:test"] },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/other.md",
      "---\ntitle: Other Domain\nsummary: Unmounted domain.\n---\n\n## Rules\n- Unrelated.\n",
      { reason: "Add other domain", sourceEntries: ["system:test"] },
    );
    const leafWithTopLevel = buildSystemInstructions(wiki, {
      ownerId: "thr_01TOPL00000000000000000000" as ThreadId,
      role: "worker",
      wikiPaths: ["/domains/doctrine.md"],
    });
    const treeSection = leafWithTopLevel.instructions.split("# Wiki Tree Map")[1]!;
    expect(treeSection).toContain("- /domains/doctrine.md [");
    expect(treeSection).not.toContain("/domains/other.md");
    expect(treeSection).not.toContain("/projects/unrelated/index.md");
  });
});
