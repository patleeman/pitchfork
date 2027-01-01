import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  startPitchforkDaemon,
  topicsStoreFor,
} from "@pitchfork/cli";
import type { TopicRecord } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import {
  extractProjectSlugs,
  extractRepoSlugFromCwd,
  findMatchingOpenTopic,
  findUniqueOpenTopicByProject,
  RECENT_TOPIC_MATCH_WINDOW_MS,
  sanitizeTopicNextAction,
  sanitizeTopicSummary,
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

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Topic naming, sanitization, Q&A filtering, and anti-dupe helpers", () => {
  it("strips commit SHAs, PIDs, passing test counts, and raw entity IDs while preserving prose", () => {
    expect(
      sanitizeTopicSummary(
        "Full UI grokability live across Desktop (dc86f56, PID 90024, 261/261 tests) and iOS (7b52cee, TestFlight 20261228.0135, 91/91 XCTests).",
      ),
    ).toBe("Full UI grokability live across Desktop and iOS (TestFlight 20261228.0135).");

    expect(
      sanitizeTopicNextAction(
        "Review pg_01TEST00000000000000000001; decide whether to borrow ideas for Pitchfork.",
      ),
    ).toBe("Review the linked page; decide whether to borrow ideas for Pitchfork.");

    expect(
      sanitizeTopicSummary(
        "Spec landed in pg_01TEST00000000000000000002 for thr_01TEST00000000000000000003 (339c55a / v0.0.25).",
      ),
    ).toBe("Spec landed in the linked page (v0.0.25).");

    expect(sanitizeTopicSummary("12 passed tests on PID 4410")).toBe("");
    expect(sanitizeTopicNextAction("   pg_01TEST00000000000000000001  ")).toBeNull();
    expect(sanitizeTopicSummary("Shipped clean markdown rendering")).toBe(
      "Shipped clean markdown rendering",
    );
  });

  it("never exposes retired auto-create or one-off question classifier helpers", async () => {
    const topicMatch = await import("../src/extensions/topic-match.js");
    expect("isOneOffQuestionText" in topicMatch).toBe(false);
    expect("cleanAutoTriageTopicTitle" in topicMatch).toBe(false);
    expect("GENERIC_TOPIC_TITLES" in topicMatch).toBe(false);
  });

  it("extracts project slugs from wiki paths and repo cwds while ignoring worktrees and tmp", () => {
    expect(
      extractProjectSlugs(["/root.md", "/projects/pitchfork/index.md", "/domains/a.md"]),
    ).toEqual(["pitchfork"]);
    expect(extractRepoSlugFromCwd("/repos/blood-pact")).toBe("blood-pact");
    expect(extractRepoSlugFromCwd("/repos/pitchfork")).toBe("pitchfork");
    expect(
      extractRepoSlugFromCwd("/home/user/.local/share/pitchfork/worktrees/thr_01ABC"),
    ).toBeNull();
    expect(extractRepoSlugFromCwd("/tmp/scratch")).toBeNull();
  });

  it("matches canonical duplicates across time when allowStaleMatch is enabled and routes unambiguous project workers", () => {
    const oldTs = new Date(Date.now() - RECENT_TOPIC_MATCH_WINDOW_MS - 60_000).toISOString();
    const open = [
      {
        id: "top_pitchfork",
        title: "Pitchfork",
        status: "active",
        ledgerSeq: 1,
        createdAt: oldTs,
        projectSlugs: ["pitchfork"],
        threadCount: 50,
      },
      {
        id: "top_pact",
        title: "Pact",
        status: "active",
        ledgerSeq: 2,
        createdAt: oldTs,
        projectSlugs: ["blood-pact", "pact"],
        threadCount: 40,
      },
    ];

    // Canonical prefix match across stale window.
    expect(
      findMatchingOpenTopic(open, {
        title: "Pitchfork pages suite",
        allowStaleMatch: true,
      })?.id,
    ).toBe("top_pitchfork");

    // Project slug match across stale window.
    expect(
      findMatchingOpenTopic(open, {
        title: "Worktree scope overhaul",
        projectSlugs: ["blood-pact"],
        allowStaleMatch: true,
      })?.id,
    ).toBe("top_pact");

    // Exact canonical token-set match (punctuation/typo) even without allowStaleMatch.
    expect(
      findMatchingOpenTopic(
        [
          {
            id: "top_pages",
            title: "Pages & Design suite",
            status: "active",
            ledgerSeq: 3,
            createdAt: oldTs,
          },
        ],
        { title: "Pages and Design suite", latestHumanSeq: 99 },
      )?.id,
    ).toBe("top_pages");

    // Unique project routing for forked workers.
    expect(findUniqueOpenTopicByProject(open, ["/root.md"], "/repos/blood-pact")?.id).toBe(
      "top_pact",
    );
    expect(findUniqueOpenTopicByProject(open, ["/projects/pitchfork/index.md"])?.id).toBe(
      "top_pitchfork",
    );
    expect(findUniqueOpenTopicByProject(open, ["/root.md"])).toBeNull();
  });
});

describe("topics_merge, summary sanitization, Q&A suppression, and project routing", () => {
  it("merges duplicate topics across MCP, HTTP, and CLI while preserving all links and tags", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-merge-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "merge-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "merge-token" });
    const headers = {
      Authorization: "Bearer merge-token",
      "Content-Type": "application/json",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;

      const target = topicsStore.upsertTopic({
        title: "Pact policy",
        summary: "Policy work (dc86f56, PID 1234, 10/10 tests)",
        threadIds: ["thr_a"],
        pageIds: ["pg_a"],
        designIds: ["dsn_a"],
      });
      // Confirm write-time sanitization cleaned summary.
      expect(target.summary).toBe("Policy work");

      const dup1 = topicsStore.upsertTopic({
        title: "Product pitch simulation",
        summary: "Pitch variations and personas.",
        nextAction: "Review pg_01TEST00000000000000000001 before launching.",
        threadIds: ["thr_a", "thr_b"],
        pageIds: ["pg_b"],
      });
      const dup2 = topicsStore.upsertTopic({
        title: "Blood language investigation",
        threadIds: ["thr_c"],
        pageIds: ["pg_c"],
        designIds: ["dsn_b"],
      });

      // Tag ledger entries onto dup1/dup2.
      topicsStore.tagLedger({
        ledgerSeq: 1,
        topicId: dup1.id,
        routing: "stay_main",
        confidence: 0.9,
        reason: "dup1 tag",
      });
      topicsStore.tagLedger({
        ledgerSeq: 2,
        topicId: dup2.id,
        routing: "stay_main",
        confidence: 0.9,
        reason: "dup2 tag",
      });

      // Validation errors: self-merge, empty sources, missing ID.
      await expect(
        client.mcpCallTool!("topics_merge", { target_id: target.id, source_ids: [target.id] }),
      ).rejects.toThrow(/itself/);
      await expect(
        client.mcpCallTool!("topics_merge", { target_id: target.id, source_ids: [] }),
      ).rejects.toThrow(/source/);
      const missingRes = await fetch(`${daemon.baseUrl}/api/v1/topics/merge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ targetId: target.id, sourceIds: ["top_missing"] }),
      });
      expect(missingRes.status).toBe(404);

      // Merge dup1 into target via MCP tool.
      const mcpMerged = (await client.mcpCallTool!("topics_merge", {
        target_id: target.id,
        source_ids: [dup1.id],
        title: "Pact",
        summary: "Unified Pact work (7b52cee, PID 9999, 55/55 tests).",
      })) as {
        target: TopicRecord;
        mergedSources: TopicRecord[];
        moved: {
          threads: number;
          pages: number;
          designs: number;
          ledgerTags: number;
        };
      };
      expect(mcpMerged.target.title).toBe("Pact");
      expect(mcpMerged.target.summary).toBe("Unified Pact work.");
      expect(mcpMerged.target.nextAction).toBe("Review the linked page before launching.");
      expect(mcpMerged.target.threadIds).toEqual(["thr_a", "thr_b"]);
      expect(mcpMerged.target.pageIds).toEqual(["pg_a", "pg_b"]);
      expect(mcpMerged.moved).toEqual({
        threads: 1,
        pages: 1,
        designs: 0,
        ledgerTags: 1,
      });
      expect(mcpMerged.mergedSources[0]).toMatchObject({
        id: dup1.id,
        status: "dropped",
        threadIds: [],
        pageIds: [],
        designIds: [],
        summary: "Merged into Pact.",
      });
      expect(topicsStore.getLedgerTag(1)?.topicId).toBe(target.id);

      // Merge dup2 into target via HTTP POST /api/v1/topics/merge with sourceStatus="done".
      const httpRes = await fetch(`${daemon.baseUrl}/api/v1/topics/merge`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          targetId: target.id,
          sourceIds: [dup2.id],
          sourceStatus: "done",
        }),
      });
      expect(httpRes.status).toBe(200);
      const httpMerged = (await httpRes.json()) as typeof mcpMerged;
      expect(httpMerged.target.threadIds).toEqual(["thr_a", "thr_b", "thr_c"]);
      expect(httpMerged.target.pageIds).toEqual(["pg_a", "pg_b", "pg_c"]);
      expect(httpMerged.target.designIds).toEqual(["dsn_a", "dsn_b"]);
      expect(httpMerged.moved.ledgerTags).toBe(1);
      expect(topicsStore.getTopic(dup2.id)?.status).toBe("done");
      expect(topicsStore.getLedgerTag(2)?.topicId).toBe(target.id);

      // Also verify CLI `fk topics merge` works end-to-end.
      const dup3 = topicsStore.upsertTopic({ title: "Extra Pact dupe", threadIds: ["thr_d"] });
      const { stdout } = await promisify(execFile)(process.execPath, [
        path.join(import.meta.dirname, "../dist/cli.js"),
        "topics",
        "merge",
        target.id,
        dup3.id,
        "--url",
        daemon.baseUrl,
        "--data-dir",
        dataDir,
        "--token",
        "merge-token",
        "--json",
      ]);
      const cliOut = JSON.parse(stdout) as { data: typeof mcpMerged };
      expect(cliOut.data.target.threadIds).toContain("thr_d");
      expect(topicsStore.listTopics()).toHaveLength(1);
    } finally {
      await client.close();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("blocks auto-creating active topics for 1-turn Q&A and routes overlapping creates to existing canonical topics", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-qa-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    let decision: Record<string, unknown> = {
      ta: "create",
      nt: "Notes data inventory",
      r: "stay_main",
      c: 0.9,
      why: "new subject, simple query",
    };
    const decisionServer = await startMockDecisionServer(() => decision);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "qa-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      Authorization: "Bearer qa-token",
      "Content-Type": "application/json",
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
            minConfidence: 0.85,
          },
        }),
      });

      const topicsStore = topicsStoreFor(daemon.runtime)!;

      // 1. One-off question with no open Notes topic -> does NOT create an active topic.
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "How much data do we have in notes" }),
      });
      const q1 = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .find((e) => e.kind === "message" && e.role === "human")!;
      const tag1 = await waitFor(() => topicsStore.getLedgerTag(q1.seq));
      expect(tag1.topicId).toBeNull();
      expect(topicsStore.listTopics()).toHaveLength(0);

      // 2. When a canonical "Pitchfork" topic exists (even old), a duplicate sub-topic create reuses it.
      const pfTopic = topicsStore.upsertTopic({
        title: "Pitchfork",
        summary: "Core Pitchfork work",
      });
      decision = {
        ta: "create",
        nt: "Pitchfork concurrent responder",
        r: "stay_main",
        c: 0.95,
        why: "new subfeature",
      };
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Let us build a concurrent responder pipeline for Pitchfork Main turns",
        }),
      });
      const q2 = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .filter((e) => e.kind === "message" && e.role === "human")
        .pop()!;
      const tag2 = await waitFor(() => topicsStore.getLedgerTag(q2.seq));
      // Auto-triage never creates new topics even when classifier emits ta:"create".
      expect(tag2.topicId).toBeNull();
      expect(topicsStore.listTopics()).toHaveLength(1);

      // Verify classifier prompt includes canonical Projects and topic metadata hints.
      const lastPrompt = String(
        (decisionServer.requests.at(-1)?.["messages"] as { content?: string }[])?.[1]?.content ??
          "",
      );
      expect(lastPrompt).toContain(pfTopic.id);
    } finally {
      await daemon.close();
      await decisionServer.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("routes forked workers by canonical project scope before falling back to a stale Main topic", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-proj-route-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "route-token",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      Authorization: "Bearer route-token",
      "Content-Type": "application/json",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const stalePitchTopic = topicsStore.upsertTopic({ title: "Product pitch simulation" });
      const pitchforkTopic = topicsStore.upsertTopic({ title: "Pitchfork" });

      // Simulate the user's last Main message being pinned to the stale micro-topic.
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Ok done",
          topicId: stalePitchTopic.id,
        }),
      });

      // Fork a Pitchfork worker (with /projects/pitchfork/index.md) without explicit topicId -> routes to Pitchfork!
      const pfWorker = await daemon.runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Fix Pitchfork topic grouping",
          goal: "Eliminate duplicate topics",
          role: "worker",
          prompt: "Fix topic grouping",
          wikiPaths: ["/root.md", "/projects/pitchfork/index.md"],
        },
      );
      expect(topicsStore.findTopicForThread(pfWorker.id)?.id).toBe(pitchforkTopic.id);
      expect(topicsStore.getTopic(stalePitchTopic.id)?.threadIds).not.toContain(pfWorker.id);
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
