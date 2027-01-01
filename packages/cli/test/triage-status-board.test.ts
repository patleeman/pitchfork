import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createDirectPitchforkClient,
  createHttpPitchforkClient,
  loadDaemonConfig,
  OPENROUTER_DEFAULT_ENDPOINT,
  resolveTriageEndpoint,
  startPitchforkDaemon,
  tasksStoreFor,
  topicsStoreFor,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  DesignDetail,
  DesignSummary,
  InboxSnapshot,
  LedgerEntry,
  LedgerTag,
  PitchforkProviderStatus,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  StatusBoardSnapshot,
  TurnInput,
  WhiteboardElement,
} from "@pitchfork/core";
import { DEFAULT_TRIAGE } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createTopicsExtension } from "../src/extensions/topics.js";
import { triageControllerFor } from "../src/extensions/triage.js";

interface MockDecisionResponse {
  status?: number;
  delayMs?: number;
  rawBody?: string;
  decision?: Record<string, unknown>;
}

async function startMockDecisionServer(
  handler: (
    reqBody: Record<string, unknown>,
    reqHeaders: http.IncomingHttpHeaders,
  ) => MockDecisionResponse,
) {
  const requests: Record<string, unknown>[] = [];
  const headersList: http.IncomingHttpHeaders[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      // ignore
    }
    requests.push(parsed);
    headersList.push({ ...req.headers });
    const out = handler(parsed, req.headers);
    if (out.delayMs && out.delayMs > 0) {
      await new Promise((r) => setTimeout(r, out.delayMs));
    }
    const status = out.status ?? 200;
    const body =
      out.rawBody !== undefined
        ? out.rawBody
        : JSON.stringify({
            id: "chatcmpl-mock",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify(out.decision ?? {}),
                },
              },
            ],
          });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
  return {
    endpoint,
    requests,
    headersList,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

class RecordingHoldableProvider implements ProviderAdapter {
  readonly prompts: { ownerId: string; text: string }[] = [];
  readonly #holds = new Map<string, () => void>();
  readonly #stoppedOwners = new Set<string>();
  holdNextMain = false;
  holdChildWorkers = false;

  id(): string {
    return "mock";
  }

  capabilities(): ProviderCapabilities {
    return {
      nativeResume: true,
      streaming: true,
      thinkingDelta: false,
      toolStreaming: false,
      approvals: false,
      askUser: false,
      attachments: false,
      customMcp: false,
    };
  }

  async health() {
    return { status: "ok" as const };
  }

  async listModels() {
    return [{ id: "mock-model", label: "Mock Model" }];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: `seg_${Math.random().toString(36).slice(2, 10)}` as never,
      providerId: "mock",
      ownerId: config.ownerId,
      nativeSessionId: `nat_${Math.random().toString(36).slice(2, 10)}`,
    };
  }

  async resumeSegment(_nativeSessionId: string, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    this.prompts.push({ ownerId: segment.ownerId, text: input.text });
    const shouldHold =
      !this.#stoppedOwners.has(segment.ownerId) &&
      ((segment.ownerId === "main" && this.holdNextMain) ||
        (segment.ownerId !== "main" && this.holdChildWorkers));
    if (shouldHold) {
      if (segment.ownerId === "main") this.holdNextMain = false;
      await new Promise<void>((resolve) => {
        this.#holds.set(segment.ownerId, resolve);
      });
    }
    const reply = `ACK(${segment.ownerId}): ${input.text.slice(0, 60)}`;
    yield { kind: "text_delta", text: reply };
    yield { kind: "turn_completed", status: "completed", finalText: reply };
  }

  async stopSegment(segment: ActiveSegment): Promise<void> {
    this.#stoppedOwners.add(segment.ownerId);
    const rel = this.#holds.get(segment.ownerId);
    if (rel) {
      this.#holds.delete(segment.ownerId);
      rel();
    }
  }

  hasHold(ownerId: string): boolean {
    return this.#holds.has(ownerId);
  }

  release(ownerId: string): void {
    const rel = this.#holds.get(ownerId);
    if (rel) {
      this.#holds.delete(ownerId);
      rel();
    }
  }

  releaseAll(): void {
    for (const rel of this.#holds.values()) rel();
    this.#holds.clear();
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw lastErr ?? new Error("waitFor timed out");
}

async function startTestDaemon(provider?: ProviderAdapter) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-triage-"));
  const providers = new ProviderRegistry();
  providers.register(provider ?? new MockProviderAdapter("mock"));
  const apiToken = "triage-test-token";
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultProvider: "mock",
    }),
    providers,
  });
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };
  const cleanup = async () => {
    await daemon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { daemon, dataDir, headers, apiToken, cleanup };
}

describe("Single-trunk triage, quote-reply, and status-board backend", () => {
  it("supports replyToEntryId and quotedText (clamped to 500 chars) on POST /api/v1/main/message", async () => {
    const provider = new RecordingHoldableProvider();
    const { daemon, headers, cleanup } = await startTestDaemon(provider);
    try {
      const firstRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Initial design question about caching." }),
      });
      expect(firstRes.status).toBe(200);
      const firstJson = (await firstRes.json()) as { entry: LedgerEntry };

      const longQuote = "Q".repeat(650);
      const secondRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Let us keep the cache bounded.",
          replyToEntryId: firstJson.entry.id,
          quotedText: longQuote,
        }),
      });
      expect(secondRes.status).toBe(200);

      const ledgerEntries = daemon.runtime.store.ledger.readRange({ limit: 20 });
      const humanFollowUp = ledgerEntries.find(
        (e): e is Extract<LedgerEntry, { kind: "message" }> =>
          e.kind === "message" && e.role === "human" && e.text === "Let us keep the cache bounded.",
      );
      expect(humanFollowUp).toBeDefined();
      expect(humanFollowUp!.refs).toEqual([{ target: firstJson.entry.id, relation: "replies_to" }]);
      expect(humanFollowUp!.quotedText).toBe("Q".repeat(500));

      const secondPrompt = provider.prompts[1]?.text ?? "";
      expect(secondPrompt).toContain(`[Replying to ${firstJson.entry.id}: "${"Q".repeat(500)}"]`);
      expect(secondPrompt).toContain("Let us keep the cache bounded.");
    } finally {
      await cleanup();
    }
  });

  it("runs tag_only async tagging, Topic matching, shadow logging, capture_queued task creation, and WS broadcasts", async () => {
    let activeTopicId = "";
    let modeCase: "shadow" | "queued" | "short_create" = "shadow";
    const mockServer = await startMockDecisionServer(() => {
      if (modeCase === "shadow") {
        return {
          decision: {
            topicAction: "match",
            topicId: activeTopicId,
            routing: "auto_fork",
            forkTitle: "Parallel cache audit",
            confidence: 0.92,
            reason: "matches storage topic",
          },
        };
      }
      if (modeCase === "queued") {
        return {
          decision: {
            topicAction: "match",
            topicId: activeTopicId,
            routing: "capture_queued",
            forkTitle: "Fix mobile notification badge later",
            confidence: 0.93,
            reason: "explicitly deferred",
          },
        };
      }
      return {
        decision: {
          topicAction: "create",
          newTopicTitle: "Junk Short Topic",
          routing: "auto_fork",
          forkTitle: "Should never trigger",
          confidence: 0.95,
          reason: "model tried to create on short reply",
        },
      };
    });

    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const wsEvents: Record<string, unknown>[] = [];
    let ws: WebSocket | undefined;

    try {
      // Seed an open topic.
      const topic = topicsStoreFor(daemon.runtime)!.upsertTopic({
        title: "Storage engine refactor",
        summary: "WAL indexing and cache tuning",
      });
      activeTopicId = topic.id;

      // Configure triage to point to mock HTTP server in default tag_only mode.
      const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      expect(patchRes.status).toBe(200);

      // Connect WS client to observe ledger_tagged and status_board_updated broadcasts.
      ws = new WebSocket(`${daemon.baseUrl.replace("http://", "ws://")}/api/ws?token=${apiToken}`);
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });
      ws.on("message", (buf) => {
        try {
          wsEvents.push(JSON.parse(buf.toString()) as Record<string, unknown>);
        } catch {
          // ignore
        }
      });

      // 1. Send normal message -> tag_only stays on Main, matches topic, logs shadow auto_fork.
      modeCase = "shadow";
      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Separately inspect the storage write amplification benchmarks and report back.",
        }),
      });
      expect(sendRes.status).toBe(200);
      const sendJson = (await sendRes.json()) as { entry: LedgerEntry; autoForked?: boolean };
      expect(sendJson.autoForked).toBeUndefined();

      const humanEntry1 = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .find((e) => e.kind === "message" && e.role === "human");
      expect(humanEntry1).toBeDefined();

      const tag1 = await waitFor(() =>
        topicsStoreFor(daemon.runtime)!.getLedgerTag(humanEntry1!.seq),
      );
      expect(tag1.topicId).toBe(activeTopicId);
      expect(tag1.routing).toBe("stay_main");
      expect(tag1.shadowRouting).toBe("auto_fork");
      expect(tag1.shadowForkTitle).toBe("Parallel cache audit");
      expect(tag1.source).toBe("decision");
      expect(daemon.runtime.store.ledger.listThreads({ limit: 10 })).toHaveLength(0);

      // Confirm WS received ledger_tagged and status_board_updated.
      await waitFor(() => wsEvents.some((e) => e["type"] === "ledger_tagged"));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));

      // 2. capture_queued -> auto-creates queued task idempotently by ledger_seq.
      modeCase = "queued";
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Remind me to fix mobile notification badge later" }),
      });

      const humanEntry2 = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .filter((e) => e.kind === "message" && e.role === "human")
        .pop()!;
      const tag2 = await waitFor(() =>
        topicsStoreFor(daemon.runtime)!.getLedgerTag(humanEntry2.seq),
      );
      expect(tag2.routing).toBe("capture_queued");

      const boardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(boardRes.status).toBe(200);
      const board = (await boardRes.json()) as StatusBoardSnapshot;
      const queuedItem = board.queued.find((i) => i.ledgerSeq === humanEntry2.seq);
      expect(queuedItem).toBeDefined();
      expect(queuedItem!.title).toBe("Fix mobile notification badge later");
      expect(queuedItem!.topicId).toBe(activeTopicId);

      // Idempotency check on capture_queued helper
      const dup = tasksStoreFor(daemon.runtime)!.createQueuedTaskForLedgerSeq({
        ledgerSeq: humanEntry2.seq,
        title: "Duplicate should not be inserted",
      });
      expect(dup.id).toBe(queuedItem!.taskId);

      // 3. Conservative topic creation + shadow guard rejects short replies ("go").
      modeCase = "short_create";
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "go" }),
      });
      const humanEntry3 = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .filter((e) => e.kind === "message" && e.role === "human")
        .pop()!;
      const tag3 = await waitFor(() =>
        topicsStoreFor(daemon.runtime)!.getLedgerTag(humanEntry3.seq),
      );
      expect(tag3.topicId).toBeNull();
      expect(tag3.shadowRouting).toBeNull();
      expect(topicsStoreFor(daemon.runtime)!.listTopics()).toHaveLength(1);
    } finally {
      ws?.close();
      await cleanup();
      await mockServer.close();
    }
  });

  it("falls back silently when decision endpoint is unreachable or returns invalid JSON", async () => {
    const badServer = await startMockDecisionServer(() => ({
      status: 200,
      rawBody: "not valid json {{{",
    }));
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: badServer.endpoint,
            model: "decision",
          },
        }),
      });

      const res = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Check graceful fallback on invalid JSON." }),
      });
      expect(res.status).toBe(200);

      const human = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .find((e) => e.kind === "message" && e.role === "human")!;
      const tag = await waitFor(() => topicsStoreFor(daemon.runtime)!.getLedgerTag(human.seq));
      expect(tag.routing).toBe("stay_main");
      expect(tag.reason).toBe("fallback");
    } finally {
      await cleanup();
      await badServer.close();
    }
  });

  it("supports opt-in auto_fork mid-turn, rejects short follow-ups, falls back on 450ms timeout, and handles 1-click Undo (moveToMain)", async () => {
    const provider = new RecordingHoldableProvider();
    let topicId = "";
    let forceSlowTimeout = false;
    const mockServer = await startMockDecisionServer((reqBody) => {
      if (forceSlowTimeout) {
        return {
          delayMs: 650,
          decision: {
            topicAction: "match",
            topicId,
            routing: "auto_fork",
            forkTitle: "Too slow to fork",
            confidence: 0.99,
            reason: "slow response",
          },
        };
      }
      const messages = Array.isArray(reqBody["messages"]) ? reqBody["messages"] : [];
      const userContent = String((messages[1] as { content?: string } | undefined)?.content ?? "");
      if (userContent.startsWith("Msg: Hold main turn")) {
        return {
          decision: {
            topicAction: "match",
            topicId,
            routing: "stay_main",
            confidence: 0.92,
            reason: "primary main work",
          },
        };
      }
      return {
        decision: {
          topicAction: "match",
          topicId,
          routing: "auto_fork",
          forkTitle: "Audit CI cache hygiene",
          confidence: 0.94,
          reason: "independent background task",
        },
      };
    });

    const { daemon, headers, cleanup } = await startTestDaemon(provider);
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topicA = topicsStore.upsertTopic({ title: "CI & Build Pipeline" });
      const topicB = topicsStore.upsertTopic({ title: "Desktop Shell" });
      topicId = topicA.id;

      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "auto_fork",
            minConfidence: 0.85,
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });

      // 1. Short ambiguous message ("yes") must NEVER auto-fork even in auto_fork mode.
      const shortRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "yes" }),
      });
      expect(shortRes.status).toBe(200);
      const shortJson = (await shortRes.json()) as { autoForked?: boolean };
      expect(shortJson.autoForked).toBeUndefined();
      expect(daemon.runtime.store.ledger.listThreads({ limit: 10 })).toHaveLength(0);

      // 2. Hold Main mid-turn and hold child workers so the auto-forked child stays open for Undo.
      provider.holdNextMain = true;
      provider.holdChildWorkers = true;
      const busyMainPromise = fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Hold main turn while we work on the main thread task." }),
      });
      await waitFor(() => provider.hasHold("main"));

      // Submit an independent task while Main is busy -> auto_fork triggers!
      const forkRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Separately, audit all CI build cache retention policies and summarize wasted storage.",
        }),
      });
      expect(forkRes.status).toBe(200);
      const forkJson = (await forkRes.json()) as {
        autoForked: boolean;
        entry: LedgerEntry;
        thread: { id: string; title: string };
        tag: LedgerTag;
      };
      expect(forkJson.autoForked).toBe(true);
      expect(forkJson.thread.title).toBe("Audit CI cache hygiene");
      expect(forkJson.tag.routing).toBe("auto_fork");
      expect(forkJson.tag.threadId).toBe(forkJson.thread.id);
      expect(forkJson.tag.topicId).toBe(topicA.id);

      // Verify thread was auto-linked to topicA.
      const updatedTopicA = topicsStore.getTopic(topicA.id)!;
      expect(updatedTopicA.threadIds).toContain(forkJson.thread.id);

      // Wait until child worker is held mid-turn, then release Main so Undo moveToMain can complete.
      await waitFor(() => provider.hasHold(forkJson.thread.id));
      provider.release("main");
      await busyMainPromise;

      // 3. 1-click Undo with moveToMain -> discards early child thread, marks undone, delivers text to Main!
      const undoRes = await fetch(`${daemon.baseUrl}/api/v1/ledger/${forkJson.entry.seq}/tag`, {
        method: "POST",
        headers,
        body: JSON.stringify({ undone: true, moveToMain: true }),
      });
      expect(undoRes.status).toBe(200);
      const undoJson = (await undoRes.json()) as {
        ok: boolean;
        movedToMain: boolean;
        discardedThreadId: string;
        tag: LedgerTag;
      };
      expect(undoJson.ok).toBe(true);
      expect(undoJson.movedToMain).toBe(true);
      expect(undoJson.discardedThreadId).toBe(forkJson.thread.id);
      expect(undoJson.tag.source).toBe("human");
      expect(undoJson.tag.undone).toBe(true);
      expect(undoJson.tag.routing).toBe("stay_main");
      expect(undoJson.tag.threadId).toBeNull();

      const discarded = daemon.runtime.store.ledger.getThread(forkJson.thread.id as never);
      expect(discarded?.status).toBe("discarded");

      // Original text was delivered to Main.
      expect(
        provider.prompts.some(
          (p) =>
            p.ownerId === "main" && p.text.includes("audit all CI build cache retention policies"),
        ),
      ).toBe(true);

      // 4. Human reassign Topic via POST /api/v1/ledger/:seq/tag
      const reassignRes = await fetch(`${daemon.baseUrl}/api/v1/ledger/${forkJson.entry.seq}/tag`, {
        method: "POST",
        headers,
        body: JSON.stringify({ topicId: topicB.id }),
      });
      expect(reassignRes.status).toBe(200);
      const reassignJson = (await reassignRes.json()) as { tag: LedgerTag };
      expect(reassignJson.tag.topicId).toBe(topicB.id);
      expect(reassignJson.tag.source).toBe("human");

      // 5. Slow classifier (> 450ms pre-dispatch budget) falls back safely to Main.
      forceSlowTimeout = true;
      const slowRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Separately inspect slow build caches across all repositories and summarize.",
        }),
      });
      expect(slowRes.status).toBe(200);
      const slowJson = (await slowRes.json()) as { autoForked?: boolean };
      expect(slowJson.autoForked).toBeUndefined();
    } finally {
      provider.releaseAll();
      await cleanup();
      await mockServer.close();
    }
  });

  it("builds GET /api/v1/status-board with all 4 sections, parallel Worker burst rollup, and snapshot inclusion", async () => {
    const provider = new RecordingHoldableProvider();
    const { daemon, headers, cleanup } = await startTestDaemon(provider);
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const tasksStore = tasksStoreFor(daemon.runtime)!;
      const researchTopic = topicsStore.upsertTopic({
        title: "Single-bot UI research",
        summary: "Explore timeline and status layouts",
      });

      // Seed a queued task and a done task.
      const queuedTask = tasksStore.createQueuedTaskForLedgerSeq({
        ledgerSeq: 1,
        title: "Investigate offline sync queue",
      });
      await daemon.extensions.invokeAction("tasks", "create", {
        title: "Completed benchmark note",
        target: "global",
      });
      const allTasks = tasksStore.listTasks({ includeDone: true });
      const doneCandidate = allTasks.find((t) => t.title === "Completed benchmark note")!;
      await daemon.extensions.invokeAction("tasks", "mark_done", { id: doneCandidate.id });

      // Seed a pending wiki proposal -> needsYou.
      const prop = daemon.runtime.store.ledger.createWikiProposal({
        threadId: "main",
        path: "/projects/sample/index.md",
        action: "upsert",
        diffText: "+Sample line",
        contentText: "# Sample\n",
        reason: "Document sample module",
        sourceEntries: ["e_test"],
      });

      // Fork 3 parallel sibling Workers in the same burst and land all 3 -> should collapse into 1 burst item!
      const caller = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const burstWorkers = [];
      for (const idx of [1, 2, 3]) {
        const w = await daemon.runtime.forkThread(caller, {
          title: `Research worker ${idx}`,
          goal: `Inspect candidate ${idx}`,
          role: "worker",
          prompt: `Research item ${idx}`,
          wikiPaths: ["/root.md"],
        });
        topicsStore.linkThread(researchTopic.id, w.id);
        burstWorkers.push(w);
      }
      await daemon.runtime.waitForThreads(
        burstWorkers.map((w) => w.id),
        5_000,
      );
      for (const w of burstWorkers) {
        await daemon.runtime.landThread(caller, {
          threadId: w.id,
          summary: `Landed findings for ${w.title}`,
        });
      }

      // Fork 1 active worker (held) -> running section.
      provider.holdChildWorkers = true;
      const runningWorker = await daemon.runtime.forkThread(caller, {
        title: "Live background indexing",
        goal: "Build search index",
        role: "worker",
        prompt: "Index repository",
        wikiPaths: ["/root.md"],
      });
      await waitFor(() =>
        daemon.runtime.listActiveTurns().some((t) => t.ownerId === runningWorker.id),
      );

      // Query GET /api/v1/status-board (triage defaults to generic/off)
      const res = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(res.status).toBe(200);
      const board = (await res.json()) as StatusBoardSnapshot;

      expect(board.triageMode).toBe("off");
      expect(board.topics.some((t) => t.id === researchTopic.id)).toBe(true);
      expect(board.needsYou.some((i) => i.kind === "proposal" && i.proposalId === prop.id)).toBe(
        true,
      );
      expect(
        board.running.some((i) => i.kind === "worker" && i.threadId === runningWorker.id),
      ).toBe(true);
      expect(board.queued.some((i) => i.kind === "task" && i.taskId === queuedTask.id)).toBe(true);

      // Parallel burst rollup check: 3 landed sibling workers collapsed into 1 burst with 3 children!
      const burst = board.recentlyDone.find((i) => i.kind === "burst");
      expect(burst).toBeDefined();
      expect(burst!.section).toBe("done");
      expect(burst!.topicId).toBe(researchTopic.id);
      expect(burst!.title).toContain("3/3 landed");
      expect(burst!.children).toHaveLength(3);
      expect(
        board.recentlyDone.some((i) => i.kind === "task" && i.taskId === doneCandidate.id),
      ).toBe(true);

      // Verify GET /api/v1/snapshot includes additive ledgerTags and statusBoard fields.
      const snapRes = await fetch(`${daemon.baseUrl}/api/v1/snapshot`, { headers });
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        ledgerTags?: Record<number, LedgerTag>;
        statusBoard?: StatusBoardSnapshot;
      };
      expect(snap.statusBoard).toBeDefined();
      expect(snap.ledgerTags).toBeDefined();
      expect(snap.statusBoard!.recentlyDone.some((i) => i.kind === "burst")).toBe(true);
    } finally {
      provider.releaseAll();
      await cleanup();
    }
  });

  it("keeps supervisor-owned ready_to_land Workers in running while human branches and real asks stay in needsYou", async () => {
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const ledger = daemon.runtime.store.ledger;
      const tasksStore = tasksStoreFor(daemon.runtime)!;

      // Supervisor-owned Worker ready to land (forked by Main) -> running, not needsYou.
      const supervisorWorker = ledger.createThread({
        parentId: "main",
        forkRef: "ledger#1",
        title: "Supervisor-owned landing worker",
        goal: "Finish and await supervisor review",
        role: "worker",
        status: "ready_to_land",
        wikiCommit: "head",
        wikiPaths: [],
        involvement: "check-in",
        logPath: "worker-landing.jsonl",
        wakeTier: "urgent",
      });

      // Batched Main-owned automation ready_to_land waits in Inbox/needsYou — never running.
      const batchedAutomation = ledger.createThread({
        parentId: "main",
        forkRef: "ledger#auto",
        title: "Batched daily automation",
        goal: "Digest waiting in Inbox",
        role: "worker",
        origin: "automation",
        status: "ready_to_land",
        wikiCommit: "head",
        wikiPaths: [],
        involvement: "check-in",
        logPath: "auto-landing.jsonl",
        wakeTier: "batched",
      });

      // Silent Main-owned ready_to_land worker stays out of both running and needsYou.
      const silentWorker = ledger.createThread({
        parentId: "main",
        forkRef: "ledger#silent",
        title: "Silent housekeeping worker",
        goal: "No chat or badge noise",
        role: "worker",
        status: "ready_to_land",
        wikiCommit: "head",
        wikiPaths: [],
        involvement: "check-in",
        logPath: "silent-landing.jsonl",
        wakeTier: "silent",
      });

      // Human-forked interactive Branch ready to land -> needsYou.
      const humanBranch = ledger.createThread({
        parentId: "main",
        forkRef: "ledger#2",
        title: "Human branch awaiting land",
        goal: "Human decides when to land",
        role: "supervisor",
        status: "ready_to_land",
        interactive: true,
        wikiCommit: "head",
        wikiPaths: [],
        involvement: "check-in",
        logPath: "branch-landing.jsonl",
        wakeTier: "silent",
      });

      // Pending approval -> needsYou.
      const approval = ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: { tool: "shell", command: "ls" },
      });

      // Pending wiki proposal -> needsYou.
      const proposal = ledger.createWikiProposal({
        threadId: "main",
        path: "/projects/landing/index.md",
        action: "upsert",
        diffText: "+Landing note",
        contentText: "# Landing\n",
        reason: "Document landing flow",
        sourceEntries: ["e_test"],
      });

      // needs_you task -> needsYou.
      const createRes = await daemon.extensions.invokeAction("tasks", "create", {
        title: "Task awaiting human input",
        target: "global",
      });
      const task = (createRes.data as { task: { id: string } }).task;
      const updateRes = await fetch(`${daemon.baseUrl}/api/v1/mcp/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "tasks_update",
          arguments: { task_id: task.id, state: "needs_you" },
        }),
      });
      expect(updateRes.status).toBe(200);

      const res = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(res.status).toBe(200);
      const board = (await res.json()) as StatusBoardSnapshot;

      // Supervisor-owned urgent ready_to_land Worker stays in running with wrapping-up progress.
      const landingItem = board.running.find((i) => i.threadId === supervisorWorker.id);
      expect(landingItem).toBeDefined();
      expect(landingItem!.section).toBe("running");
      expect(landingItem!.phase).toBe("wrapping_up");
      expect(landingItem!.currentAction).toBe("Reviewing and landing");
      expect(board.needsYou.some((i) => i.threadId === supervisorWorker.id)).toBe(false);

      // Batched Main-owned ready_to_land automation sits in needsYou, NEVER running.
      expect(board.running.some((i) => i.threadId === batchedAutomation.id)).toBe(false);
      expect(board.needsYou.some((i) => i.threadId === batchedAutomation.id)).toBe(true);

      // Silent non-interactive ready_to_land worker stays out of both running and needsYou.
      expect(board.running.some((i) => i.threadId === silentWorker.id)).toBe(false);
      expect(board.needsYou.some((i) => i.threadId === silentWorker.id)).toBe(false);

      // Batched Main-owned ready_to_land automation must NOT inflate running count.
      expect(board.running.some((i) => i.threadId === batchedAutomation.id)).toBe(false);
      expect(board.needsYou.some((i) => i.threadId === batchedAutomation.id)).toBe(true);

      // Silent Main-owned ready_to_land worker stays out of both running and needsYou.
      expect(board.running.some((i) => i.threadId === silentWorker.id)).toBe(false);
      expect(board.needsYou.some((i) => i.threadId === silentWorker.id)).toBe(false);

      // Human-origin ready_to_land Branch still needs a human decision.
      const humanItem = board.needsYou.find((i) => i.threadId === humanBranch.id);
      expect(humanItem).toBeDefined();
      expect(humanItem!.section).toBe("needs_you");
      expect(humanItem!.kind).toBe("branch");
      expect(board.running.some((i) => i.threadId === humanBranch.id)).toBe(false);

      // Real human asks remain in needsYou.
      expect(board.needsYou.some((i) => i.approvalId === approval.id)).toBe(true);
      expect(board.needsYou.some((i) => i.proposalId === proposal.id)).toBe(true);
      expect(board.needsYou.some((i) => i.taskId === task.id)).toBe(true);
      expect(tasksStore.listTasks({ state: "needs_you" })).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it("auto-links thread_fork and thread_land events to the active tagged Topic", async () => {
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topic = topicsStore.upsertTopic({ title: "Metrics exporter" });

      // Send a human message and tag it to `topic` via POST /api/v1/ledger/:seq/tag.
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Fork a worker to add Prometheus metrics." }),
      });
      const human = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .find((e) => e.kind === "message" && e.role === "human")!;
      const tagRes = await fetch(`${daemon.baseUrl}/api/v1/ledger/${human.seq}/tag`, {
        method: "POST",
        headers,
        body: JSON.stringify({ topicId: topic.id }),
      });
      expect(tagRes.status).toBe(200);

      // Fork and land a worker without manually linking it to the topic.
      const caller = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const worker = await daemon.runtime.forkThread(caller, {
        title: "Add metrics endpoint",
        goal: "Expose /metrics",
        role: "worker",
        prompt: "Implement metrics",
        wikiPaths: ["/root.md"],
      });
      await daemon.runtime.waitForThreads([worker.id], 5_000);
      await daemon.runtime.landThread(caller, {
        threadId: worker.id,
        summary: "Added /metrics endpoint",
      });

      const refreshedTopic = topicsStore.getTopic(topic.id)!;
      expect(refreshedTopic.threadIds).toContain(worker.id);

      const entries = daemon.runtime.store.ledger.readRange({ limit: 20 });
      const forkEntry = entries.find((e) => e.kind === "thread_fork" && e.threadId === worker.id)!;
      const landEntry = entries.find((e) => e.kind === "thread_land" && e.threadId === worker.id)!;
      expect(topicsStore.getLedgerTag(forkEntry.seq)?.topicId).toBe(topic.id);
      expect(topicsStore.getLedgerTag(landEntry.seq)?.topicId).toBe(topic.id);
    } finally {
      await cleanup();
    }
  });

  it("maps needs_you task priorities into canonical Inbox tiers (urgent=10, high/normal=20, low=30)", async () => {
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const created: Record<string, string> = {};
      for (const level of ["urgent", "high", "normal", "low"] as const) {
        const createRes = await daemon.extensions.invokeAction("tasks", "create", {
          title: `Needs input (${level})`,
          priority: level,
          target: "global",
        });
        const task = (createRes.data as { task: { id: string } }).task;
        created[level] = task.id;
        const updateRes = await fetch(`${daemon.baseUrl}/api/v1/mcp/call`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "tasks_update",
            arguments: { task_id: task.id, state: "needs_you" },
          }),
        });
        expect(updateRes.status).toBe(200);
      }

      const inboxRes = await fetch(`${daemon.baseUrl}/api/v1/inbox`, { headers });
      expect(inboxRes.status).toBe(200);
      const inbox = (await inboxRes.json()) as InboxSnapshot;

      const byTaskId = new Map(inbox.canonicalItems.map((i) => [i.sourceId, i]));
      expect(byTaskId.get(created["urgent"]!)?.priority).toBe(10);
      expect(byTaskId.get(created["high"]!)?.priority).toBe(20);
      expect(byTaskId.get(created["normal"]!)?.priority).toBe(20);
      expect(byTaskId.get(created["low"]!)?.priority).toBe(30);

      expect(inbox.summary.blocking).toBe(1);
      expect(inbox.summary.decision).toBe(2);
      expect(inbox.summary.review).toBe(1);
      expect(inbox.summary.total).toBe(4);

      const rawByRef = new Map(inbox.items.map((i) => [i.refId, i]));
      expect(rawByRef.get(created["urgent"]!)?.meta).toEqual({
        priority: 10,
        priorityLabel: "urgent",
      });
      expect(rawByRef.get(created["high"]!)?.meta).toEqual({
        priority: 50,
        priorityLabel: "high",
      });
      expect(rawByRef.get(created["normal"]!)?.meta).toEqual({
        priority: 100,
        priorityLabel: "normal",
      });
      expect(rawByRef.get(created["low"]!)?.meta).toEqual({
        priority: 200,
        priorityLabel: "low",
      });
    } finally {
      await cleanup();
    }
  });

  it("unifies busy-Main dispatch in POST /api/v1/main/message (auto_fork vs durable server queue + auto-drain)", async () => {
    const provider = new RecordingHoldableProvider();
    let topicId = "";
    let forceSlowTimeout = false;
    const seenUserPrompts: string[] = [];
    const mockServer = await startMockDecisionServer((reqBody) => {
      const messages = Array.isArray(reqBody["messages"]) ? reqBody["messages"] : [];
      const userContent = String((messages[1] as { content?: string } | undefined)?.content ?? "");
      seenUserPrompts.push(userContent);
      if (forceSlowTimeout) {
        return {
          delayMs: 650,
          decision: {
            topicAction: "match",
            topicId,
            routing: "auto_fork",
            forkTitle: "Timed out worker",
            confidence: 0.99,
            reason: "too slow",
          },
        };
      }
      return {
        decision: {
          topicAction: "match",
          topicId,
          routing: "auto_fork",
          forkTitle: "Audit release scripts",
          confidence: 0.95,
          reason: "unrelated background work",
        },
      };
    });

    const { daemon, headers, apiToken, cleanup } = await startTestDaemon(provider);
    const httpClient = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    const directClient = createDirectPitchforkClient(daemon.runtime, {
      defaultProvider: "mock",
      extensions: daemon.extensions,
    });
    const wsEvents: Record<string, unknown>[] = [];
    let ws: WebSocket | undefined;

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topic = topicsStore.upsertTopic({ title: "Release tooling" });
      topicId = topic.id;

      ws = new WebSocket(`${daemon.baseUrl.replace("http://", "ws://")}/api/ws?token=${apiToken}`);
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });
      ws.on("message", (buf) => {
        try {
          wsEvents.push(JSON.parse(buf.toString()) as Record<string, unknown>);
        } catch {
          // ignore
        }
      });

      // 1. In tag_only mode, sending while Main is busy queues durably on fkd and auto-drains on completion.
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      provider.holdNextMain = true;
      const turn1Promise = fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Hold main turn #1" }),
      });
      await waitFor(() => provider.hasHold("main"));

      const queuedRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Separately audit release scripts while tag_only.",
          async: true,
        }),
      });
      expect(queuedRes.status).toBe(202);
      const queuedJson = (await queuedRes.json()) as {
        accepted: boolean;
        action: string;
        queued: boolean;
        item: { id: string; text: string };
      };
      expect(queuedJson.accepted).toBe(true);
      expect(queuedJson.action).toBe("queued");
      expect(queuedJson.queued).toBe(true);
      expect(queuedJson.item.text).toBe("Separately audit release scripts while tag_only.");
      await waitFor(() =>
        wsEvents.some((e) => e["type"] === "queue_updated" && e["ownerId"] === "main"),
      );

      // Release turn #1 -> queued item auto-drains cleanly on fkd.
      provider.release("main");
      await turn1Promise;
      await waitFor(() =>
        provider.prompts.some(
          (p) =>
            p.ownerId === "main" && p.text === "Separately audit release scripts while tag_only.",
        ),
      );

      // 2. Switch to auto_fork mode and hold Main busy again.
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "auto_fork",
            minConfidence: 0.85,
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      const requestsBeforeBusyAutoFork = mockServer.requests.length;
      provider.holdNextMain = true;
      const turn2Promise = fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Hold main turn #2" }),
      });
      await waitFor(() => provider.hasHold("main"));

      // 2a. Unrelated task while busy -> auto-forks cleanly (Main stays open, never queued).
      const forkedOut = await httpClient.sendMain(
        "Separately audit release scripts and verify SHA256 artifacts.",
        { async: true },
      );
      expect(forkedOut.action).toBe("auto_forked");
      expect(forkedOut.autoForked).toBe(true);
      expect(forkedOut.thread?.title).toBe("Audit release scripts");
      expect(forkedOut.tag?.routing).toBe("auto_fork");
      expect(forkedOut.tag?.threadId).toBe(forkedOut.thread?.id);
      expect(forkedOut.tag?.topicId).toBe(topic.id);
      expect(seenUserPrompts.some((p) => p.includes("Busy: true"))).toBe(true);
      await waitFor(() => wsEvents.some((e) => e["type"] === "ledger_tagged"));
      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));

      // 2b. Short follow-up while busy -> never calls classifier, queues durably on fkd.
      const countBeforeShort = mockServer.requests.length;
      const shortOut = await httpClient.sendMain("yes, go ahead", { async: true });
      expect(shortOut.action).toBe("queued");
      expect(shortOut.queued).toBe(true);
      expect(shortOut.item?.text).toBe("yes, go ahead");
      expect(mockServer.requests.length).toBe(countBeforeShort);

      // 2c. Slow classifier (> 450ms) while busy -> falls back cleanly to server queue via directClient too.
      forceSlowTimeout = true;
      const slowOut = await directClient.sendMain(
        "Separately inspect build cache retention across all monorepo packages.",
        { async: true },
      );
      expect(slowOut.action).toBe("queued");
      expect(slowOut.queued).toBe(true);
      expect(mockServer.requests.length).toBeGreaterThan(requestsBeforeBusyAutoFork);

      // 2d. Off mode while busy -> queues without calling classifier.
      forceSlowTimeout = false;
      const countBeforeOff = mockServer.requests.length;
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ triage: { enabled: true, mode: "off" } }),
      });
      const offOut = await httpClient.sendMain(
        "Separately audit release scripts again while off.",
        { async: true },
      );
      expect(offOut.action).toBe("queued");
      expect(offOut.queued).toBe(true);
      expect(mockServer.requests.length).toBe(countBeforeOff);

      provider.release("main");
      await turn2Promise;
      await waitFor(() => provider.prompts.some((p) => p.text === "yes, go ahead"));
    } finally {
      ws?.close();
      await httpClient.close();
      provider.releaseAll();
      await cleanup();
      await mockServer.close();
    }
  });

  it("uses disabled triage defaults targeting llmgw SystemOne with decision fallback, supports provider presets + apiKeyEnv bearer auth, and exposes POST /api/v1/triage/test", async () => {
    expect(DEFAULT_TRIAGE).toEqual({
      enabled: false,
      mode: "off",
      provider: "jev",
      protocol: "systemone",
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fallbackEndpoint: "http://127.0.0.1:4000/v1/chat/completions",
      fallbackModel: "decision",
      minConfidence: 0.85,
    });

    // Preset resolution checks
    expect(resolveTriageEndpoint({ provider: "openrouter", endpoint: "" })).toBe(
      OPENROUTER_DEFAULT_ENDPOINT,
    );
    expect(resolveTriageEndpoint({ provider: "openai-compatible", endpoint: "" })).toBe("");
    const prevOpencodeBase = process.env["OPENCODE_BASE_URL"];
    const prevJevBase = process.env["JEV_BASE_URL"];
    const prevTestKey = process.env["PITCHFORK_TEST_TRIAGE_KEY"];
    try {
      process.env["OPENCODE_BASE_URL"] = "https://opencode.example.test/api";
      expect(resolveTriageEndpoint({ provider: "opencode", endpoint: "" })).toBe(
        "https://opencode.example.test/api/v1/chat/completions",
      );
      process.env["JEV_BASE_URL"] = "https://jev.example.test/v1";
      expect(resolveTriageEndpoint({ provider: "jev", endpoint: "" })).toBe(
        "https://jev.example.test/v1/systemone",
      );
      expect(
        resolveTriageEndpoint({
          provider: "openrouter",
          endpoint: "http://127.0.0.1:9999/custom",
        }),
      ).toBe("http://127.0.0.1:9999/custom");

      const mockServer = await startMockDecisionServer((_body, reqHeaders) => {
        if (reqHeaders["authorization"] !== "Bearer secret-triage-token-123") {
          return { status: 401, rawBody: JSON.stringify({ error: "Unauthorized" }) };
        }
        return {
          decision: {
            topicAction: "none",
            routing: "stay_main",
            confidence: 0.91,
            reason: "authenticated ok",
          },
        };
      });

      const { daemon, headers, cleanup } = await startTestDaemon();
      try {
        // 1. Inert when endpoint/model are empty (no fallback tag, no errors).
        await fetch(`${daemon.baseUrl}/api/v1/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            triage: { enabled: true, mode: "tag_only", endpoint: "", model: "" },
          }),
        });
        await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Check inert triage when unconfigured." }),
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(mockServer.requests).toHaveLength(0);

        // 2. POST /api/v1/triage/test fails cleanly when unconfigured.
        const uncfgTest = await fetch(`${daemon.baseUrl}/api/v1/triage/test`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        });
        expect(uncfgTest.status).toBe(200);
        const uncfgJson = (await uncfgTest.json()) as { ok: boolean; error?: string };
        expect(uncfgJson.ok).toBe(false);
        expect(uncfgJson.error).toMatch(/model|endpoint/i);

        // 3. Reject raw secret key in apiKeyEnv via settings PATCH & triage/test.
        const badKeyRes = await fetch(`${daemon.baseUrl}/api/v1/triage/test`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            provider: "openrouter",
            endpoint: mockServer.endpoint,
            model: "openai/gpt-4o-mini",
            apiKeyEnv: "sk-or-v1-raw-secret-not-env",
          }),
        });
        const badKeyJson = (await badKeyRes.json()) as { ok: boolean; error?: string };
        expect(badKeyJson.ok).toBe(false);
        expect(badKeyJson.error).toMatch(/environment variable/i);

        // 4. Valid apiKeyEnv attaches Authorization: Bearer <env value> on POST /api/v1/triage/test & live triage.
        process.env["PITCHFORK_TEST_TRIAGE_KEY"] = "secret-triage-token-123";
        const okTest = await fetch(`${daemon.baseUrl}/api/v1/triage/test`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            provider: "openrouter",
            endpoint: mockServer.endpoint,
            model: "openai/gpt-4o-mini",
            apiKeyEnv: "PITCHFORK_TEST_TRIAGE_KEY",
          }),
        });
        expect(okTest.status).toBe(200);
        const okJson = (await okTest.json()) as {
          ok: boolean;
          latencyMs: number;
          model: string;
          endpoint: string;
          error?: string;
        };
        expect(okJson.ok).toBe(true);
        expect(okJson.model).toBe("openai/gpt-4o-mini");
        expect(okJson.endpoint).toBe(mockServer.endpoint);
        expect(typeof okJson.latencyMs).toBe("number");
        expect(mockServer.headersList.at(-1)?.["authorization"]).toBe(
          "Bearer secret-triage-token-123",
        );

        // Save settings with apiKeyEnv and verify live classification uses bearer auth too.
        const saveRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            triage: {
              enabled: true,
              mode: "tag_only",
              provider: "openrouter",
              endpoint: mockServer.endpoint,
              model: "openai/gpt-4o-mini",
              apiKeyEnv: "PITCHFORK_TEST_TRIAGE_KEY",
            },
          }),
        });
        expect(saveRes.status).toBe(200);

        // Saved settings test without overrides succeeds.
        const savedTest = await fetch(`${daemon.baseUrl}/api/v1/triage/test`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        });
        expect(((await savedTest.json()) as { ok: boolean }).ok).toBe(true);

        await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Run authenticated triage classification check." }),
        });
        const human = daemon.runtime.store.ledger
          .readRange({ limit: 10 })
          .filter((e) => e.kind === "message" && e.role === "human")
          .pop()!;
        const tag = await waitFor(() => topicsStoreFor(daemon.runtime)!.getLedgerTag(human.seq));
        expect(tag.reason).toBe("authenticated ok");
      } finally {
        await cleanup();
        await mockServer.close();
      }
    } finally {
      if (prevOpencodeBase === undefined) delete process.env["OPENCODE_BASE_URL"];
      else process.env["OPENCODE_BASE_URL"] = prevOpencodeBase;
      if (prevJevBase === undefined) delete process.env["JEV_BASE_URL"];
      else process.env["JEV_BASE_URL"] = prevJevBase;
      if (prevTestKey === undefined) delete process.env["PITCHFORK_TEST_TRIAGE_KEY"];
      else process.env["PITCHFORK_TEST_TRIAGE_KEY"] = prevTestKey;
    }
  });

  it("supports GET/PUT /api/v1/settings/raw (JSONC + schema validation), GET /api/v1/settings schema, and per-provider controls in GET /api/v1/providers", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-settings-raw-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("codex"));
    const needsLoginPi = new MockProviderAdapter("pi");
    needsLoginPi.health = async () => ({
      status: "auth_required",
      version: "0.9.1",
      message: "API key missing",
    });
    providers.register(needsLoginPi);

    const apiToken = "settings-raw-token";
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "codex",
      }),
      providers,
    });
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. GET /api/v1/settings includes schema + sections.
      const settingsRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, { headers });
      expect(settingsRes.status).toBe(200);
      const settingsBody = (await settingsRes.json()) as {
        schema: { properties: Record<string, unknown>; sections: Array<{ namespace: string }> };
        sections: Array<{ namespace: string }>;
      };
      expect(settingsBody.schema.properties).toHaveProperty("providers");
      expect(settingsBody.schema.properties).toHaveProperty("triage");
      expect(settingsBody.schema.sections.some((s) => s.namespace === "triage")).toBe(true);

      // 2. GET /api/v1/settings/raw returns initial raw template.
      const rawGet1 = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, { headers });
      expect(rawGet1.status).toBe(200);
      const rawGet1Json = (await rawGet1.json()) as { raw: string; filePath: string };
      expect(rawGet1Json.raw).toContain("defaultProvider");

      // 3. PUT /api/v1/settings/raw rejects invalid JSONC syntax cleanly.
      const badJsonRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ raw: "{ not valid json" }),
      });
      expect(badJsonRes.status).toBe(400);
      const badJsonBody = (await badJsonRes.json()) as {
        error: string;
        issues: Array<{ path: string; message: string }>;
      };
      expect(badJsonBody.error).toMatch(/JSON/i);
      expect(badJsonBody.issues.length).toBeGreaterThan(0);

      // 4. PUT /api/v1/settings/raw rejects schema errors (bad triage provider & raw secret in apiKeyEnv).
      const badSchemaRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          raw: JSON.stringify({
            triage: { provider: "unknown-provider", apiKeyEnv: "sk-raw-secret" },
            providers: { codex: { enabled: "yes-not-bool" } },
          }),
        }),
      });
      expect(badSchemaRes.status).toBe(400);
      const badSchemaBody = (await badSchemaRes.json()) as {
        error: string;
        issues: Array<{ path: string; message: string }>;
      };
      expect(badSchemaBody.issues.some((i) => i.path === "triage.provider")).toBe(true);
      expect(badSchemaBody.issues.some((i) => i.path === "triage.apiKeyEnv")).toBe(true);
      expect(badSchemaBody.issues.some((i) => i.path === "providers.codex.enabled")).toBe(true);

      // 5. PUT /api/v1/settings/raw accepts JSONC with comments and trailing commas, preserving comments on disk.
      const validJsonc = `{
  // User comment preserved
  "defaultProvider": "codex",
  "providers": {
    "codex": {
      "enabled": false,
      "defaultModel": "gpt-5.4",
      "apiKeyEnv": "OPENAI_API_KEY",
    },
    "pi": {
      "enabled": true,
      "defaultModel": "anthropic/claude-sonnet-4",
      "baseUrl": "https://api.example.com/v1",
    },
  },
}`;
      const putRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ raw: validJsonc }),
      });
      expect(putRes.status).toBe(200);
      const rawGet2 = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, { headers });
      const rawGet2Json = (await rawGet2.json()) as { raw: string; exists: boolean };
      expect(rawGet2Json.exists).toBe(true);
      expect(rawGet2Json.raw).toContain("// User comment preserved");

      // 6. GET /api/v1/providers exposes enabled, defaultModel, baseUrl, apiKeyEnv, loginHint, loginCommand, and normalized health.
      const provRes = await fetch(`${daemon.baseUrl}/api/v1/providers`, { headers });
      expect(provRes.status).toBe(200);
      const { providers: provList } = (await provRes.json()) as {
        providers: PitchforkProviderStatus[];
      };
      const codex = provList.find((p) => p.id === "codex")!;
      expect(codex.enabled).toBe(false);
      expect(codex.defaultModel).toBe("gpt-5.4");
      expect(codex.apiKeyEnv).toBe("OPENAI_API_KEY");
      expect(codex.loginCommand).toBe("codex login");
      expect(codex.loginHint).toBeTruthy();
      expect(codex.health.status).toBe("ready");

      const pi = provList.find((p) => p.id === "pi")!;
      expect(pi.enabled).toBe(true);
      expect(pi.defaultModel).toBe("anthropic/claude-sonnet-4");
      expect(pi.baseUrl).toBe("https://api.example.com/v1");
      expect(pi.loginHint).toBeTruthy();
      expect(pi.health.status).toBe("needs_login");
      expect(pi.health.version).toBe("0.9.1");

      // 7. Disabled provider ("codex") is excluded from fallback & auto-routing unless explicitly requested.
      await daemon.extensions.invokeAction("routing", "create", {
        name: "prefer-codex",
        role: "worker",
        provider: "codex",
      });
      const caller = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const fallbackWorker = await daemon.runtime.forkThread(caller, {
        title: "Auto fallback test",
        goal: "Verify disabled provider excluded",
        role: "worker",
        prompt: "Say hello",
        wikiPaths: ["/root.md"],
      });

      const explicitWorker = await daemon.runtime.forkThread(caller, {
        title: "Explicit disabled override",
        goal: "Verify explicit request still works",
        role: "worker",
        provider: "codex",
        prompt: "Say hello",
        wikiPaths: ["/root.md"],
      });
      await daemon.runtime.waitForThreads([fallbackWorker.id, explicitWorker.id], 5_000);

      const fallbackSeg = daemon.runtime.store.ledger.listSegments(fallbackWorker.id)[0];
      expect(fallbackSeg?.provider).toBe("pi");
      expect(fallbackSeg?.model).toBe("anthropic/claude-sonnet-4");

      const explicitSeg = daemon.runtime.store.ledger.listSegments(explicitWorker.id)[0];
      expect(explicitSeg?.provider).toBe("codex");
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("supports Git-backed Design whiteboards (REST + MCP merge/replace/remove + WS sync) and magic-byte GET /api/v1/blobs/:hash", async () => {
    const { daemon, dataDir, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    const wsEvents: Record<string, unknown>[] = [];
    const ws = new WebSocket(
      `${daemon.baseUrl.replace("http://", "ws://")}/api/ws?token=${apiToken}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (buf) => {
      try {
        wsEvents.push(JSON.parse(buf.toString()) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });

    try {
      // 1. Upload PNG & SVG blobs and serve them via GET /api/v1/blobs/:hash with magic-byte Content-Type + immutable cache.
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
      ]);
      const uploadRes = await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ contentBase64: pngBytes.toString("base64") }),
      });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { hash: string; sizeBytes: number };
      expect(uploaded.hash).toMatch(/^sha256:[0-9a-f]{64}$/);

      const blobGet = await fetch(
        `${daemon.baseUrl}/api/v1/blobs/${encodeURIComponent(uploaded.hash)}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(blobGet.status).toBe(200);
      expect(blobGet.headers.get("content-type")).toBe("image/png");
      expect(blobGet.headers.get("cache-control")).toContain("immutable");
      expect(blobGet.headers.get("x-content-type-options")).toBe("nosniff");
      const fetchedBytes = Buffer.from(await blobGet.arrayBuffer());
      expect(fetchedBytes.equals(pngBytes)).toBe(true);

      // SVG sniffing includes sandbox CSP.
      const svgUpload = await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString(
            "base64",
          ),
        }),
      });
      const svgHash = ((await svgUpload.json()) as { hash: string }).hash;
      const svgGet = await fetch(`${daemon.baseUrl}/api/v1/blobs/${encodeURIComponent(svgHash)}`, {
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(svgGet.status).toBe(200);
      expect(svgGet.headers.get("content-type")).toBe("image/svg+xml");
      expect(svgGet.headers.get("content-security-policy")).toContain("sandbox");

      // Strict hash validation blocks path traversal / invalid hashes.
      const badBlob = await fetch(
        `${daemon.baseUrl}/api/v1/blobs/${encodeURIComponent("../../etc/passwd")}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(badBlob.status).toBe(400);
      const missingBlob = await fetch(
        `${daemon.baseUrl}/api/v1/blobs/${encodeURIComponent(`sha256:${"0".repeat(64)}`)}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(missingBlob.status).toBe(404);

      // 2. Create a Design and inspect empty board + elementCount.
      const created = (await client.mcpCallTool!("designs_create", {
        title: "Architecture Whiteboard",
        slug: "arch-whiteboard",
      })) as DesignDetail;
      expect(created.elementCount).toBe(0);
      expect(created.board.version).toBe(1);
      expect(created.board.elements).toEqual([]);

      // 3. Save board via POST /api/v1/designs/board (auto-save alias) with all 5 element kinds.
      const initialElements: WhiteboardElement[] = [
        {
          id: "img_1",
          kind: "image",
          x: 20,
          y: 20,
          w: 320,
          h: 180,
          blobHash: uploaded.hash,
          caption: "Hero mockup",
          z: 1,
        },
        {
          id: "shape_1",
          kind: "shape",
          shape: "sticky",
          x: 380,
          y: 40,
          w: 200,
          h: 140,
          label: "Keep inbox sacred",
          fill: "#fef08a",
          z: 2,
        },
        {
          id: "draw_1",
          kind: "draw",
          points: [
            [10, 10],
            [50, 40],
            [90, 25],
          ],
          color: "#ef4444",
          width: 3,
          z: 3,
        },
      ];
      const saveRes = await fetch(`${daemon.baseUrl}/api/v1/designs/board`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          elements: initialElements,
          expectedRev: created.rev,
        }),
      });
      expect(saveRes.status).toBe(200);
      const saved = (await saveRes.json()) as DesignDetail;
      expect(saved.elementCount).toBe(3);
      expect(saved.board.elements).toHaveLength(3);
      expect(saved.rev).not.toBe(created.rev);

      // Verify WS broadcast included designId.
      await waitFor(() =>
        wsEvents.some((e) => e["type"] === "designs_updated" && e["designId"] === created.id),
      );

      // Stale expectedRev returns 409 conflict.
      const conflictRes = await fetch(`${daemon.baseUrl}/api/v1/designs/${created.id}/board`, {
        method: "POST",
        headers,
        body: JSON.stringify({ elements: [], expectedRev: created.rev }),
      });
      expect(conflictRes.status).toBe(409);

      // Verify board.json committed cleanly in Git.
      const boardJsonPath = path.join(dataDir, "designs", "arch-whiteboard", "board.json");
      expect(fs.existsSync(boardJsonPath)).toBe(true);
      const gitLog = execFileSync("git", ["log", "-n", "2", "--stat"], {
        cwd: path.join(dataDir, "designs"),
        encoding: "utf8",
      });
      expect(gitLog).toContain("arch-whiteboard/board.json");

      // 4. Agent merges text + arrow + updates sticky via `designs_board_update` MCP tool.
      const merged = (await client.mcpCallTool!("designs_board_update", {
        design_id: created.id,
        mode: "merge",
        elements: [
          {
            id: "shape_1",
            kind: "shape",
            shape: "sticky",
            x: 380,
            y: 40,
            w: 200,
            h: 140,
            label: "Updated by agent",
          },
          {
            id: "text_1",
            kind: "text",
            x: 20,
            y: 240,
            w: 260,
            text: "Backend -> Desktop WS sync",
            fontSize: 16,
          },
          {
            id: "arrow_1",
            kind: "arrow",
            x1: 340,
            y1: 110,
            x2: 380,
            y2: 110,
            fromId: "img_1",
            toId: "shape_1",
            label: "feeds",
          },
        ],
      })) as DesignDetail;
      expect(merged.elementCount).toBe(5);
      expect(
        merged.board.elements.find((e) => e.id === "shape_1" && e.kind === "shape")?.label,
      ).toBe("Updated by agent");

      // 5. Agent removes 2 elements via `designs_board_update` mode="remove".
      const removed = (await client.mcpCallTool!("designs_board_update", {
        design_id: created.id,
        mode: "remove",
        remove_ids: ["draw_1", "text_1"],
      })) as DesignDetail;
      expect(removed.elementCount).toBe(3);
      expect(removed.board.elements.map((e) => e.id)).toEqual(["img_1", "shape_1", "arrow_1"]);

      // 6. GET /api/v1/designs & GET /api/v1/designs/:id + designs_read MCP expose elementCount & board.
      const listRes = await fetch(`${daemon.baseUrl}/api/v1/designs`, { headers });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { designs: DesignSummary[] };
      expect(listJson.designs.find((d) => d.id === created.id)?.elementCount).toBe(3);

      const getRes = await fetch(`${daemon.baseUrl}/api/v1/designs/${created.id}`, { headers });
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as DesignDetail;
      expect(getJson.board.elements).toHaveLength(3);

      const mcpRead = (await client.mcpCallTool!("designs_read", {
        id: created.id,
      })) as DesignDetail;
      expect(mcpRead.board.elements).toHaveLength(3);

      // 7. Agent replaces board completely via `designs_board_update` mode="replace".
      const replaced = (await client.mcpCallTool!("designs_board_update", {
        design_id: created.id,
        mode: "replace",
        elements: [
          {
            id: "final_box",
            kind: "shape",
            shape: "round",
            x: 0,
            y: 0,
            w: 160,
            h: 80,
            label: "Clean slate",
          },
        ],
      })) as DesignDetail;
      expect(replaced.elementCount).toBe(1);
      expect(replaced.board.elements[0]?.id).toBe("final_box");
    } finally {
      ws.close();
      await client.close();
      await cleanup();
    }
  });

  it("excludes quiet automation updates from LastProject and recent triage classifier context", async () => {
    let projectAId = "";
    let projectBId = "";
    const mockServer = await startMockDecisionServer((reqBody) => {
      const messages = Array.isArray(reqBody["messages"]) ? reqBody["messages"] : [];
      const userContent = String((messages[1] as { content?: string } | undefined)?.content ?? "");
      if (userContent.includes("Msg: Update the parser tests")) {
        return {
          decision: {
            topicAction: "match",
            topicId: projectAId,
            routing: "stay_main",
            confidence: 0.94,
            reason: "matches project A",
          },
        };
      }
      return {
        decision: {
          topicAction: "match",
          topicId: projectAId,
          routing: "stay_main",
          confidence: 0.91,
          reason: "continuity with project A",
        },
      };
    });

    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const projectA = topicsStore.upsertTopic({
        title: "Alpha Parser",
        summary: "Tokenizer and AST tests",
      });
      const projectB = topicsStore.upsertTopic({
        title: "Beta Digest",
        summary: "Scheduled background summary job",
      });
      projectAId = projectA.id;
      projectBId = projectB.id;

      const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      expect(patchRes.status).toBe(200);

      // Turn 1: Real conversation message tagged under Project A.
      const firstRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Update the parser tests for nested tokens." }),
      });
      expect(firstRes.status).toBe(200);
      const firstEntry = daemon.runtime.store.ledger
        .readRange({ limit: 10 })
        .find((e) => e.kind === "message" && e.role === "human")!;
      await waitFor(() => topicsStore.getLedgerTag(firstEntry.seq)?.topicId === projectAId);

      // Background automation posts a quiet update tagged under Project B.
      const quietEntry = daemon.runtime.appendQuietUpdate({
        topicId: projectBId,
        actor: "automation:sample-digest",
        text: "[sample-digest] Background digest completed with 4 items.",
      });
      expect(topicsStore.getLedgerTag(quietEntry.seq)?.topicId).toBe(projectBId);
      expect(topicsStore.getLedgerTag(quietEntry.seq)?.reason).toBe("quiet_update");

      // Also post a second quiet update entry whose ledger_tags row uses a non-quiet reason,
      // verifying entry visibility/quiet flags alone still exclude it from continuity and prompt context.
      const quietDirect = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "automation:sample-digest",
        text: "[sample-digest] Secondary quiet status note.",
        visibility: "quiet",
        quiet: true,
        topicId: projectBId,
      });
      topicsStore.tagLedger({
        ledgerSeq: quietDirect.seq,
        topicId: projectBId,
        reason: "custom_note",
        source: "decision",
        confidence: 1,
      });

      // getLatestLedgerTag must skip both quiet entries and stay on Project A (Turn 1 human or assistant reply).
      const latestBeforeTurn2 = topicsStore.getLatestLedgerTag();
      expect(latestBeforeTurn2?.topicId).toBe(projectAId);
      expect(latestBeforeTurn2?.ledgerSeq).toBeGreaterThanOrEqual(firstEntry.seq);
      expect(latestBeforeTurn2?.ledgerSeq).toBeLessThan(quietEntry.seq);
      expect(latestBeforeTurn2?.ledgerSeq).not.toBe(quietDirect.seq);

      // Turn 2: Short user reply right after the quiet updates.
      const requestCountBefore = mockServer.requests.length;
      const secondRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Yes" }),
      });
      expect(secondRes.status).toBe(200);
      await waitFor(() => mockServer.requests.length > requestCountBefore);

      const lastReq = mockServer.requests[mockServer.requests.length - 1]!;
      const messages = Array.isArray(lastReq["messages"]) ? lastReq["messages"] : [];
      const userPrompt = String((messages[1] as { content?: string } | undefined)?.content ?? "");

      expect(userPrompt).toContain(`LastProject: ${projectA.id} (${projectA.title})`);
      expect(userPrompt).not.toContain(`LastProject: ${projectB.id}`);
      expect(userPrompt).not.toContain("Background digest completed");
      expect(userPrompt).not.toContain("Secondary quiet status note");
      expect(userPrompt).toContain("Update the parser tests for nested tokens.");
    } finally {
      await cleanup();
      await mockServer.close();
    }
  });

  it("excludes undone tags from getLatestLedgerTag and LastProject, falling back to the prior active tag or none", async () => {
    const mockServer = await startMockDecisionServer(() => ({
      decision: {
        topicAction: "none",
        routing: "stay_main",
        confidence: 0.9,
        reason: "generic follow-up",
      },
    }));

    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const projectA = topicsStore.upsertTopic({ title: "Project Alpha" });
      const projectB = topicsStore.upsertTopic({ title: "Project Beta" });

      // Seed real conversation messages with tags.
      const msg1 = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Work on alpha layout.",
      });
      const msg2 = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Actually switch to beta metrics.",
      });
      const quiet = daemon.runtime.appendQuietUpdate({
        topicId: projectB.id,
        actor: "automation:sample-check",
        text: "[sample-check] Routine beta summary.",
      });

      topicsStore.tagLedger({
        ledgerSeq: msg1.seq,
        topicId: projectA.id,
        source: "decision",
        confidence: 0.92,
      });
      topicsStore.tagLedger({
        ledgerSeq: msg2.seq,
        topicId: projectB.id,
        source: "decision",
        confidence: 0.93,
      });

      // Undo msg2 -> getLatestLedgerTag must skip both quiet update and undone msg2, falling back to msg1 (Project Alpha).
      topicsStore.overrideLedgerTag(msg2.seq, { undone: true });
      const afterFirstUndo = topicsStore.getLatestLedgerTag();
      expect(afterFirstUndo?.ledgerSeq).toBe(msg1.seq);
      expect(afterFirstUndo?.topicId).toBe(projectA.id);
      expect(topicsStore.getLatestLedgerTag(quiet.seq)?.topicId).toBe(projectA.id);

      // Verify triage prompt uses Project Alpha (not undone Project Beta or quiet update).
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      const replyRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Okay" }),
      });
      expect(replyRes.status).toBe(200);
      await waitFor(() => mockServer.requests.length >= 1);
      const userPrompt1 = String(
        (mockServer.requests[0]!["messages"] as { content?: string }[] | undefined)?.[1]?.content ??
          "",
      );
      expect(userPrompt1).toContain(`LastProject: ${projectA.id} (${projectA.title})`);
      expect(userPrompt1).not.toContain(`LastProject: ${projectB.id}`);
      expect(userPrompt1).not.toContain("Routine beta summary");

      // Undo msg1 too -> getLatestLedgerTag must return null and LastProject must be omitted.
      topicsStore.overrideLedgerTag(msg1.seq, { undone: true });
      expect(topicsStore.getLatestLedgerTag()).toBeNull();

      // Verify autoAttachAssetToTopic fallback never attaches to a quiet update's topic.
      expect(
        topicsStore.autoAttachAssetToTopic("page", "page_quiet_check", { threadId: "main" }),
      ).toBeNull();

      const reqCount = mockServer.requests.length;
      const replyRes2 = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Thanks" }),
      });
      expect(replyRes2.status).toBe(200);
      await waitFor(() => mockServer.requests.length > reqCount);
      const userPrompt2 = String(
        (
          mockServer.requests[mockServer.requests.length - 1]!["messages"] as
            | { content?: string }[]
            | undefined
        )?.[1]?.content ?? "",
      );
      expect(userPrompt2).not.toContain("LastProject:");
    } finally {
      await cleanup();
      await mockServer.close();
    }
  });

  it("paginates past >40 quiet updates in getLatestLedgerTag, asset fallback, and triage prior/later context (including quiet_updates-only rows)", async () => {
    const mockServer = await startMockDecisionServer(() => ({
      decision: {
        topicAction: "none",
        routing: "stay_main",
        confidence: 0.2,
        reason: "needs audit",
      },
    }));

    const { daemon, dataDir, headers, cleanup } = await startTestDaemon();
    const topicsDb = new DatabaseSync(path.join(dataDir, "ext/topics/topics.db"));
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const projectA = topicsStore.upsertTopic({ title: "Project Alpha" });
      const projectB = topicsStore.upsertTopic({ title: "Project Beta" });

      // Anchor human message under Project A (this will be audited for FollowingTurns too).
      const anchorMsg = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Earlier alpha anchor question.",
      });
      topicsStore.tagLedger({
        ledgerSeq: anchorMsg.seq,
        topicId: projectA.id,
        source: "decision",
        confidence: 0.2,
      });

      // Insert 45 quiet messages with custom (non-'quiet_update') tag reasons so a single LIMIT 40 batch is exhausted.
      let lastQuietSeq = anchorMsg.seq;
      for (let i = 1; i <= 45; i += 1) {
        const quietMsg = daemon.runtime.store.ledger.appendEntry({
          kind: "message",
          role: "assistant",
          actor: "automation:sample-burst",
          text: `[sample-burst] Quiet burst item #${i}.`,
          visibility: "quiet",
          quiet: true,
          topicId: projectB.id,
        });
        topicsStore.tagLedger({
          ledgerSeq: quietMsg.seq,
          topicId: projectB.id,
          reason: "custom_note",
          source: "decision",
          confidence: 1,
        });
        lastQuietSeq = quietMsg.seq;
      }

      // Insert a normal-looking message that is marked quiet ONLY in the quiet_updates table.
      const tableOnlyQuiet = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "automation:table-only",
        text: "[table-only] Marked quiet only in sqlite table.",
      });
      topicsStore.tagLedger({
        ledgerSeq: tableOnlyQuiet.seq,
        topicId: projectB.id,
        reason: "custom_note",
        source: "decision",
        confidence: 1,
      });
      topicsDb
        .prepare("INSERT INTO quiet_updates (ledger_seq, topic_id, created_at) VALUES (?, ?, ?)")
        .run(tableOnlyQuiet.seq, projectB.id, tableOnlyQuiet.createdAt);

      // 1. Both getLatestLedgerTag() variants must paginate past all 46 quiet rows to find Project A.
      expect(topicsStore.getLatestLedgerTag()?.ledgerSeq).toBe(anchorMsg.seq);
      expect(topicsStore.getLatestLedgerTag()?.topicId).toBe(projectA.id);
      expect(topicsStore.getLatestLedgerTag(tableOnlyQuiet.seq)?.ledgerSeq).toBe(anchorMsg.seq);
      expect(topicsStore.getLatestLedgerTag(lastQuietSeq + 1)?.topicId).toBe(projectA.id);

      // 2. autoAttachAssetToTopic fallback must also paginate past all 46 quiet rows to find Project A.
      const attached = topicsStore.autoAttachAssetToTopic("page", "page_after_burst", {
        threadId: "main",
      });
      expect(attached?.id).toBe(projectA.id);

      // 3. Configure triage and send a follow-up message after the burst.
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          mainConcurrency: "queue",
          triage: {
            enabled: true,
            mode: "tag_only",
            endpoint: mockServer.endpoint,
            model: "decision",
          },
        }),
      });
      const afterBurstRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Yes" }),
      });
      expect(afterBurstRes.status).toBe(200);
      await waitFor(() => mockServer.requests.length >= 1);

      const priorPrompt = String(
        (mockServer.requests[0]!["messages"] as { content?: string }[] | undefined)?.[1]?.content ??
          "",
      );
      expect(priorPrompt).toContain(`LastProject: ${projectA.id} (${projectA.title})`);
      expect(priorPrompt).toContain("Earlier alpha anchor question.");
      expect(priorPrompt).not.toContain("Quiet burst item");
      expect(priorPrompt).not.toContain("Marked quiet only in sqlite table");

      // 4. auditRecentTags exercises laterMessages (FollowingTurns:) across the >40 quiet burst.
      const reqCountBeforeAudit = mockServer.requests.length;
      const triageCtrl = triageControllerFor(daemon.runtime)!;
      await triageCtrl.auditRecentTags({ limit: 50 });
      const auditReq = mockServer.requests.slice(reqCountBeforeAudit).find((req) => {
        const content = String(
          (req["messages"] as { content?: string }[] | undefined)?.[1]?.content ?? "",
        );
        return content.includes("Msg: Earlier alpha anchor question.");
      });
      expect(auditReq).toBeDefined();
      const auditPrompt = String(
        (auditReq!["messages"] as { content?: string }[] | undefined)?.[1]?.content ?? "",
      );
      expect(auditPrompt).toContain("FollowingTurns:");
      expect(auditPrompt).toContain("Yes");
      expect(auditPrompt).not.toContain("Quiet burst item");
      expect(auditPrompt).not.toContain("Marked quiet only in sqlite table");
    } finally {
      topicsDb.close();
      await cleanup();
      await mockServer.close();
    }
  });

  it("ignores undone tags in the thread_fork forkRef fallback", async () => {
    const { daemon, cleanup } = await startTestDaemon();
    const db = new DatabaseSync(":memory:");
    try {
      const eventHandlers: ((event: unknown) => void)[] = [];
      const ext = createTopicsExtension();
      ext.setup({
        runtime: daemon.runtime,
        dataDir: os.tmpdir(),
        openSqlite: () => db,
        registerTool: () => {},
        registerAction: () => {},
        registerCommand: () => {},
        registerService: () => {},
        onHook: () => {},
        onEvent: (handler) => {
          eventHandlers.push(handler as (event: unknown) => void);
        },
        emitUpdate: () => {},
        settings: { get: () => ({}) },
      } as never);

      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const projectA = topicsStore.upsertTopic({ title: "Project Alpha" });

      const originMsg = daemon.runtime.store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Original alpha request.",
      });
      topicsStore.tagLedger({
        ledgerSeq: originMsg.seq,
        topicId: projectA.id,
        source: "decision",
        confidence: 0.9,
      });
      topicsStore.overrideLedgerTag(originMsg.seq, { undone: true });

      const thread = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: originMsg.id,
        title: "Unlinked fork worker",
        goal: "Verify undone forkRef tag is ignored",
        role: "worker",
        status: "active",
        wikiCommit: "head",
        wikiPaths: [],
        involvement: "check-in",
        logPath: "undone-forkref.jsonl",
      });
      const forkEntry = daemon.runtime.store.ledger.appendEntry({
        kind: "thread_fork",
        actor: "main",
        refs: [{ target: originMsg.id, relation: "forked_from" }],
        threadId: thread.id,
        title: thread.title,
        goal: thread.goal,
        role: thread.role,
        provider: "mock",
        host: "local",
        wikiCommit: "head",
        wikiPaths: [],
      });

      // Deliver the real ledger_entry event through topics extension's onEvent handler.
      for (const handler of eventHandlers) {
        handler({ type: "ledger_entry", entry: forkEntry });
      }
      expect(topicsStore.findTopicForThread(thread.id)).toBeNull();
      expect(topicsStore.getLedgerTag(forkEntry.seq)).toBeNull();

      // Sanity check: restoring the tag (undone = false) DOES allow forkRef inheritance.
      topicsStore.overrideLedgerTag(originMsg.seq, { undone: false });
      for (const handler of eventHandlers) {
        handler({ type: "ledger_entry", entry: forkEntry });
      }
      expect(topicsStore.findTopicForThread(thread.id)?.id).toBe(projectA.id);
    } finally {
      db.close();
      await cleanup();
    }
  });
});
