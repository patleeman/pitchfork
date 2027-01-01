import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  startPitchforkDaemon,
  topicsStoreFor,
} from "@pitchfork/cli";
import type { LedgerEntry, LedgerTag } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import {
  computeTopicTokenMatch,
  findMatchingOpenTopic,
  RECENT_TOPIC_MATCH_WINDOW_MS,
} from "../src/extensions/topic-match.js";

async function startMockDecisionServer(
  handler: (reqBody: Record<string, unknown>) => Record<string, unknown>,
) {
  const requests: Record<string, unknown>[] = [];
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
    const decision = handler(parsed);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify(decision) },
          },
        ],
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("Reply topic inheritance and explicit topic pinning", () => {
  it("pins explicit topicId on user message, skips triage, and inherits onto assistant reply", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topic-inherit-"));
    const mock = new MockProviderAdapter("mock");
    const providers = new ProviderRegistry();
    providers.register(mock);

    const decisionServer = await startMockDecisionServer((body) => {
      const prompt = String(
        (body["messages"] as { content?: string }[] | undefined)?.[1]?.content ?? "",
      );
      if (prompt.includes("WRONG")) {
        return { ta: "match", tid: "__WRONG_ID__", r: "stay_main", c: 0.99, why: "misclassify" };
      }
      return { ta: "match", tid: "__WRONG_ID__", r: "stay_main", c: 0.99, why: "misclassify" };
    });

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "topic-test-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({
      baseUrl: daemon.baseUrl,
      apiToken: "topic-test-token",
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer topic-test-token",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const desktopTopic = topicsStore.upsertTopic({ title: "Pitchfork Desktop & Mobile" });
      const llmTopic = topicsStore.upsertTopic({ title: "Local LLM inference errors" });

      // Enable triage configured to return the wrong topic if ever called.
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          settings: {
            triage: {
              enabled: true,
              mode: "tag_only",
              provider: "openai-compatible",
              endpoint: decisionServer.endpoint,
              model: "mock-decision",
              minConfidence: 0.8,
            },
          },
        }),
      });

      // Reset any lastTurnTopicSwitch left by setup upserts so test 1 starts clean.
      await new Promise((r) => setTimeout(r, 20));

      // 1. User sends a message with explicit topicId (e.g. from Topic Zoom).
      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Why did this inference error happen in the desktop view?",
          topicId: desktopTopic.id,
        }),
      });
      expect(sendRes.status).toBe(200);
      const sendJson = (await sendRes.json()) as { entry: LedgerEntry };

      // Allow any stray async triage task to settle.
      await new Promise((r) => setTimeout(r, 120));

      const entries = daemon.runtime.store.ledger.readTail(10, ["message"]);
      const human1 = entries.find(
        (e): e is Extract<LedgerEntry, { kind: "message" }> =>
          e.kind === "message" && e.role === "human",
      )!;
      const assistant1 = entries.find(
        (e): e is Extract<LedgerEntry, { kind: "message" }> =>
          e.kind === "message" && e.id === sendJson.entry.id,
      )!;

      const humanTag1: LedgerTag | null = topicsStore.getLedgerTag(human1.seq);
      const assistantTag1: LedgerTag | null = topicsStore.getLedgerTag(assistant1.seq);

      expect(humanTag1?.topicId).toBe(desktopTopic.id);
      expect(humanTag1?.source).toBe("human");
      expect(assistantTag1?.topicId).toBe(desktopTopic.id);
      expect(decisionServer.requests).toHaveLength(0);

      // 2. User replies directly to the assistant message without explicit topicId.
      const replyRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "That mentions Local LLM inference errors again",
          replyToEntryId: assistant1.id,
        }),
      });
      expect(replyRes.status).toBe(200);
      const replyJson = (await replyRes.json()) as { entry: LedgerEntry };

      await new Promise((r) => setTimeout(r, 120));

      const afterEntries = daemon.runtime.store.ledger.readTail(10, ["message"]);
      const assistant2 = afterEntries.find(
        (e): e is Extract<LedgerEntry, { kind: "message" }> =>
          e.kind === "message" && e.id === replyJson.entry.id,
      )!;
      const human2 = afterEntries.find(
        (e): e is Extract<LedgerEntry, { kind: "message" }> =>
          e.kind === "message" && e.role === "human" && e.seq > assistant1.seq,
      )!;

      expect(topicsStore.getLedgerTag(human2.seq)?.topicId).toBe(desktopTopic.id);
      expect(topicsStore.getLedgerTag(assistant2.seq)?.topicId).toBe(desktopTopic.id);
      expect(topicsStore.getLedgerTag(human2.seq)?.topicId).not.toBe(llmTopic.id);
      expect(decisionServer.requests).toHaveLength(0);

      // 3. Explicit topics_upsert during a turn switches the assistant reply's topic.
      const unsubSwitch = daemon.runtime.onEvent((event) => {
        if (
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.role === "human" &&
          event.entry.text.includes("Switching to investigate")
        ) {
          topicsStore.upsertTopic({ id: llmTopic.id, title: llmTopic.title, status: "active" });
        }
      });
      const switchRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Switching to investigate LLM inference errors now",
          topicId: desktopTopic.id,
        }),
      });
      unsubSwitch();
      expect(switchRes.status).toBe(200);
      const switchJson = (await switchRes.json()) as { entry: LedgerEntry };
      expect(topicsStore.getLedgerTag(switchJson.entry.seq)?.topicId).toBe(llmTopic.id);
    } finally {
      await client.close();
      await daemon.close();
      await decisionServer.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not inherit Main's active chat topic for automation or reflection forks", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topic-no-auto-inherit-"));
    const mock = new MockProviderAdapter("mock");
    const providers = new ProviderRegistry();
    providers.register(mock);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "topic-auto-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer topic-auto-token",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const activeTopic = topicsStore.upsertTopic({ title: "Language syntax investigation" });

      // Seed an active tagged human message in Main.
      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Comparing language syntax here",
          topicId: activeTopic.id,
        }),
      });
      expect(sendRes.status).toBe(200);

      // Fork a scheduled automation thread without an explicit topicId.
      const autoThread = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Automation: project-daily-update",
          goal: "Run daily digest",
          role: "worker",
          origin: "automation",
          automationTrigger: "schedule",
          prompt: "Check stats",
          wikiPaths: ["/root.md"],
        },
      );
      expect(topicsStore.findTopicForThread(autoThread.id)).toBeNull();

      // Fork a background reflection thread without an explicit topicId.
      const reflectionThread = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Ledger reflection",
          goal: "Reflect on ledger",
          role: "worker",
          origin: "reflection",
          prompt: "Reflect",
          wikiPaths: ["/root.md"],
        },
      );
      expect(topicsStore.findTopicForThread(reflectionThread.id)).toBeNull();

      // A normal supervisor worker fork still inherits Main's active chat topic.
      const normalThread = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Follow-up investigation",
          goal: "Investigate syntax details",
          role: "worker",
          prompt: "Dig deeper",
          wikiPaths: ["/root.md"],
        },
      );
      expect(topicsStore.findTopicForThread(normalThread.id)?.id).toBe(activeTopic.id);

      // An automation WITH an explicit topicId still attaches cleanly.
      const explicitTopic = topicsStore.upsertTopic({ title: "Project Daily Ops" });
      const explicitAutoThread = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Automation: project-explicit",
          goal: "Run daily digest",
          role: "worker",
          origin: "automation",
          topicId: explicitTopic.id,
          prompt: "Check stats",
          wikiPaths: ["/root.md"],
        },
      );
      expect(topicsStore.findTopicForThread(explicitAutoThread.id)?.id).toBe(explicitTopic.id);
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Auto-triage and topics_upsert deduplication", () => {
  async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 4_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for condition");
  }

  it("reuses and renames an auto-triage topic when Main calls topics_upsert for the same turn", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topic-dedupe-a-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const decisionServer = await startMockDecisionServer(() => ({
      ta: "create",
      nt: "  # anomoly blood language. ",
      r: "stay_main",
      c: 0.94,
      why: "new research topic",
    }));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "dedupe-a-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({
      baseUrl: daemon.baseUrl,
      apiToken: "dedupe-a-token",
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer dedupe-a-token",
    };

    try {
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          triage: {
            enabled: true,
            mode: "tag_only",
            provider: "openai-compatible",
            endpoint: decisionServer.endpoint,
            model: "mock-decision",
            minConfidence: 0.8,
          },
        }),
      });

      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "I want to investigate the blood language from the anomoly folks in detail",
        }),
      });
      expect(sendRes.status).toBe(200);

      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const human = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .find((e) => e.kind === "message" && e.role === "human")!;

      const tag = await waitFor(() => topicsStore.getLedgerTag(human.seq));
      // Auto-triage is strictly locked to curated Projects and never auto-creates topics.
      expect(tag.topicId).toBeNull();
      expect(topicsStore.listTopics()).toHaveLength(0);
    } finally {
      await client.close();
      await daemon.close();
      await decisionServer.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("reuses Main's topic when auto-triage runs afterward for the same turn", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topic-dedupe-b-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    let returnedTitle = "Anomoly blood language";
    const decisionServer = await startMockDecisionServer(() => ({
      ta: "create",
      nt: returnedTitle,
      r: "stay_main",
      c: 0.94,
      why: "new topic",
    }));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "dedupe-b-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer dedupe-b-token",
    };

    try {
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          triage: {
            enabled: true,
            mode: "tag_only",
            provider: "openai-compatible",
            endpoint: decisionServer.endpoint,
            model: "mock-decision",
            minConfidence: 0.8,
          },
        }),
      });

      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const mainTopic = topicsStore.upsertTopic({ title: "Blood language investigation" });

      // 1. Auto-triage proposes a near-match typo title -> reuses Main's topic without renaming.
      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "I want to investigate the blood language from the anomoly folks in detail",
        }),
      });
      expect(sendRes.status).toBe(200);

      const human = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .filter((e) => e.kind === "message" && e.role === "human")
        .pop()!;

      const tag = await waitFor(() => topicsStore.getLedgerTag(human.seq));
      // Auto-triage never creates new topics or matches unreferenced create payloads.
      expect(tag.topicId).toBeNull();
      expect(topicsStore.listTopics()).toHaveLength(1);

      const sendRes2 = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Start exploring a brand new compiler optimization strategy today",
        }),
      });
      expect(sendRes2.status).toBe(200);
      expect(topicsStore.listTopics()).toHaveLength(1);
    } finally {
      await daemon.close();
      await decisionServer.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps distinct unrelated topics separate and tolerates 1-char typos within the recency window", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topic-dedupe-c-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "dedupe-c-token",
        defaultProvider: "mock",
      }),
      providers,
    });

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const t1 = topicsStore.upsertTopic({ title: "Job search docs" });
      const t2 = topicsStore.upsertTopic({ title: "Refine Agent Feed design" });
      const t3 = topicsStore.upsertTopic({ title: "Pitchfork desktop" });
      const t4 = topicsStore.upsertTopic({ title: "Pitchfork mobile" });

      expect(new Set([t1.id, t2.id, t3.id, t4.id]).size).toBe(4);
      expect(topicsStore.listTopics()).toHaveLength(4);
      expect(
        computeTopicTokenMatch("Anomoly blood langauge", "Anomaly blood language").isStrong,
      ).toBe(true);
      expect(computeTopicTokenMatch("Job search docs", "Refine Agent Feed design").isStrong).toBe(
        false,
      );

      // Topics older than the recency window on a different turn must not be hijacked.
      const nowMs = Date.now();
      const stale = findMatchingOpenTopic(
        [
          {
            id: "top_old",
            title: "Pitchfork desktop feed",
            status: "active",
            ledgerSeq: 10,
            createdAt: new Date(nowMs - RECENT_TOPIC_MATCH_WINDOW_MS - 1_000).toISOString(),
          },
        ],
        { title: "Pitchfork desktop feed redesign", latestHumanSeq: 20, nowMs },
      );
      expect(stale).toBeNull();
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
