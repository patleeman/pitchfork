import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { createTopicsExtension, topicsStoreFor } from "../src/extensions/topics.js";
import {
  callSystemOne,
  createTriageExtension,
  formatWikiHintBlock,
  triageControllerFor,
} from "../src/extensions/triage.js";
import {
  createWikiCullExtension,
  parseCullAuditOutput,
  wikiCullStoreFor,
} from "../src/extensions/wiki-cull.js";
import { loadDaemonConfig } from "../src/config.js";
import { startPitchforkDaemon } from "../src/server.js";
import { SettingsStore } from "../src/settings.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2 & Phase 4 backend contracts", () => {
  it("speaks /v1/systemone, falls back to chat completions, locks tagging to curated Projects, audits tags, and records wiki hints", async () => {
    const seenRequests: { path: string; body: Record<string, unknown> }[] = [];
    let failSystemOne = false;
    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenRequests.push({ path: req.url ?? "", body });
        if (req.url === "/v1/systemone") {
          if (failSystemOne) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unavailable" }));
            return;
          }
          const qs = (body["questions"] ?? {}) as Record<
            string,
            { criteria?: Record<string, string> }
          >;
          const answers: Record<string, unknown> = {};
          if (qs["project"]) {
            const keys = Object.keys(qs["project"].criteria ?? {});
            const pitch = keys.find((k) => k.startsWith("top_")) ?? "none";
            answers["project"] = {
              type: "choice",
              choice: pitch,
              confidence: 0.92,
              probabilities: { [pitch]: 0.92, none: 0.08 },
            };
          }
          if (qs["routing"]) {
            answers["routing"] = {
              type: "choice",
              choice: "stay_main",
              confidence: 0.99,
              probabilities: { stay_main: 0.99 },
            };
          }
          if (qs["wiki"]) {
            answers["wiki"] = {
              type: "choice",
              choice: "/domains/local-llm.md",
              confidence: 0.91,
              probabilities: { "/domains/local-llm.md": 0.91, none: 0.09 },
            };
          }
          res.writeHead(200, {
            "Content-Type": "application/json",
            "x-llmgw-backend": "local-sidecar",
            "x-llmgw-upstream-model": "winnow:e4b",
          });
          res.end(JSON.stringify({ model: "winnow:e4b", answers }));
          return;
        }
        if (req.url === "/v1/chat/completions") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      ta: "create",
                      nt: "Should Never Create",
                      r: "stay_main",
                      c: 0.99,
                      why: "chat fallback",
                    }),
                  },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    servers.push(mockServer);
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockServer.address() as { port: number }).port;
    const sysEndpoint = `http://127.0.0.1:${port}/v1/systemone`;
    const chatEndpoint = `http://127.0.0.1:${port}/v1/chat/completions`;

    // Direct SystemOne helper check.
    const direct = await callSystemOne({
      endpoint: sysEndpoint,
      model: "jev-1.14",
      state: "ping",
      questions: {
        project: { type: "choice", instructions: "Pick", criteria: { top_1: "One", none: "None" } },
      },
      timeoutMs: 2_000,
    });
    expect(direct?.backend).toBe("local-sidecar");
    expect(direct?.response.answers["project"]).toMatchObject({ type: "choice", choice: "top_1" });

    const dir = makeTempDir("pf-phase2-triage-");
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/domains/local-llm.md",
      `---\ntitle: Local LLM\nsummary: Routing rules for llmgw and Winnow.\n---\n\n## Rules\n- Route jev-1.14 to local-sidecar.\n`,
      { reason: "Add local-llm wiki page", sourceEntries: ["system:bootstrap"] },
    );
    const settings = new SettingsStore(dir);
    settings.setPath("triage", {
      enabled: true,
      mode: "tag_only",
      provider: "jev",
      protocol: "systemone",
      endpoint: sysEndpoint,
      model: "jev-1.14",
      fallbackEndpoint: chatEndpoint,
      fallbackModel: "decision",
      minConfidence: 0.85,
    });

    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "Done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock", attention: { idleDebounceMs: 0 } }),
    });
    const host = new ExtensionHost({
      runtime,
      mcp: new PitchforkMcpServer(runtime),
      dataDir: dir,
      settings,
    });

    try {
      await host.register(createTopicsExtension());
      await host.register(createWikiCullExtension());
      await host.register(createTriageExtension());
      await host.startServices();

      const topics = topicsStoreFor(runtime)!;
      const triage = triageControllerFor(runtime)!;
      const cull = wikiCullStoreFor(runtime)!;
      const pitchfork = topics.upsertTopic({
        title: "Pitchfork",
        status: "active",
        ownershipMode: "delegated",
        priority: 1,
        standingBar: "Keep CI green",
        checkIntervalMinutes: 60,
      });

      // Wiki hinting uses SystemOne and records telemetry hit.
      const hints = await triage.hintRelevantWiki("check llmgw routing for winnow", {
        topicId: pitchfork.id,
      });
      expect(hints[0]?.path).toBe("/domains/local-llm.md");
      expect(formatWikiHintBlock(hints)).toContain("<relevant_wiki>");
      expect(cull.getUsageMap()["/domains/local-llm.md"]?.hints).toBeGreaterThanOrEqual(1);

      // Post-hoc audit repairs untagged turn using hindsight and skips human-tagged turn.
      const humanEntry = runtime.appendMainHumanEntry("check the local llmgw gateway");
      topics.tagLedger({
        ledgerSeq: humanEntry.seq,
        topicId: null,
        confidence: 0.2,
        reason: "early guess",
        source: "decision",
      });
      const pinnedEntry = runtime.appendMainHumanEntry("do not retag me");
      topics.tagLedger({
        ledgerSeq: pinnedEntry.seq,
        topicId: null,
        confidence: 1,
        reason: "human override",
        source: "human",
      });
      const audit = await triage.auditRecentTags({ limit: 10 });
      expect(audit.updated).toBe(1);
      expect(topics.getLedgerTag(humanEntry.seq)?.topicId).toBe(pitchfork.id);
      expect(topics.getLedgerTag(pinnedEntry.seq)?.source).toBe("human");

      // Always-on continuity: LastProject is present even for non-tiny messages.
      const sysState = seenRequests
        .filter(
          (r) =>
            r.path === "/v1/systemone" &&
            (r.body["questions"] as Record<string, unknown>)["project"],
        )
        .map((r) => String(r.body["state"]))
        .join("\n");
      expect(sysState).toContain("Projects:");

      // When SystemOne fails, fallback chat completions runs — AND never creates topics even if ta:"create"!
      failSystemOne = true;
      const beforeTopics = topics.listTopics({ includeClosed: true }).length;
      const entry2 = runtime.appendMainHumanEntry("start a completely unrelated thing in chat");
      await expect.poll(() => topics.getLedgerTag(entry2.seq)).not.toBeNull();
      const tag2 = topics.getLedgerTag(entry2.seq);
      expect(tag2?.topicId).toBeNull();
      expect(topics.listTopics({ includeClosed: true }).length).toBe(beforeTopics);
      expect(
        seenRequests.some((r) => r.path === "/v1/chat/completions"),
        JSON.stringify({ tag2, seenPaths: seenRequests.map((r) => r.path) }),
      ).toBe(true);
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("migrates legacy 3-way ownership SQLite table to binary pairing/delegated and handles quiet updates + autonomous supervisor-owned wiki-cull", async () => {
    const dir = makeTempDir("pf-phase2-mig-");
    const extDir = path.join(dir, "ext", "topics");
    fs.mkdirSync(extDir, { recursive: true });
    const legacyDb = new DatabaseSync(path.join(extDir, "topics.db"));
    legacyDb.exec(`
      CREATE TABLE topics (
        id TEXT PRIMARY KEY, title TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','queued','parked','done','dropped')),
        ownership_mode TEXT NOT NULL DEFAULT 'pairing' CHECK (ownership_mode IN ('pairing','act_and_notify','cruise_control')),
        delegation_state TEXT NOT NULL DEFAULT 'moving' CHECK (delegation_state IN ('moving','waiting_on_you','healthy','stalled','done')),
        standing_bar TEXT, check_interval_minutes INTEGER, last_reconciled_at TEXT,
        summary TEXT NOT NULL DEFAULT '', next_action TEXT,
        thread_ids_json TEXT NOT NULL DEFAULT '[]', page_ids_json TEXT NOT NULL DEFAULT '[]',
        design_ids_json TEXT NOT NULL DEFAULT '[]',
        ledger_seq INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        last_touched_at TEXT NOT NULL, nudged_at TEXT
      );
      INSERT INTO topics (id, title, status, ownership_mode, created_at, updated_at, last_touched_at)
      VALUES
        ('top_pair', 'Pair Proj', 'active', 'pairing', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
        ('top_an', 'Notify Proj', 'active', 'act_and_notify', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
        ('top_cc', 'Cruise Proj', 'active', 'cruise_control', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        if (input.text.includes("Wiki Culling & Condensation Auditor")) {
          yield {
            kind: "turn_completed",
            status: "completed",
            finalText:
              '```json\n{"summary":"Remove uninspected stale stub","proposals":[{"path":"/root.md","action":"delete","reason":"protect root"},{"path":"/projects/stale-stub/index.md","action":"delete","reason":"Zero hits"}]}\n```',
          };
          return;
        }
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        port: 0,
        host: "127.0.0.1",
        apiToken: "mig-tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer mig-tok",
      };
      const topics = topicsStoreFor(daemon.runtime)!;
      expect(topics.getTopic("top_pair")?.ownershipMode).toBe("pairing");
      expect(topics.getTopic("top_an")?.ownershipMode).toBe("delegated");
      expect(topics.getTopic("top_cc")?.ownershipMode).toBe("delegated");

      // Post a Project-scoped quiet update and verify ledger_tags, hub messages, status-board unreadQuietCount, merge migration, and mark-read.
      const qRes = await fetch(`${daemon.baseUrl}/api/v1/topics/top_cc/quiet-updates`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Daily check healthy with 1 update." }),
      });
      expect(qRes.status).toBe(201);
      const qJson = (await qRes.json()) as { entry: { seq: number } };
      expect(topics.getLedgerTag(qJson.entry.seq)?.topicId).toBe("top_cc");

      const listBefore = (await (
        await fetch(`${daemon.baseUrl}/api/v1/topics`, { headers })
      ).json()) as {
        topics: { id: string; unreadQuietCount?: number }[];
      };
      expect(listBefore.topics.find((t) => t.id === "top_cc")?.unreadQuietCount).toBe(1);

      const hubRes = (await (
        await fetch(`${daemon.baseUrl}/api/v1/topics/top_cc/hub`, { headers })
      ).json()) as {
        messages: { seq: number; text?: string }[];
      };
      expect(hubRes.messages.some((m) => m.seq === qJson.entry.seq)).toBe(true);

      const boardRes = (await (
        await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers })
      ).json()) as {
        topics: { id: string; unreadQuietCount?: number }[];
      };
      expect(boardRes.topics.find((t) => t.id === "top_cc")?.unreadQuietCount).toBe(1);

      // Merging top_cc into top_an migrates quiet_updates.topic_id cleanly.
      topics.mergeTopics({ targetId: "top_an", sourceIds: ["top_cc"] });
      expect(topics.countUnreadQuietByTopic().get("top_an")).toBe(1);
      expect(topics.countUnreadQuietByTopic().get("top_cc") ?? 0).toBe(0);

      const markRes = await fetch(`${daemon.baseUrl}/api/v1/topics/top_an/quiet-read`, {
        method: "POST",
        headers,
      });
      expect(markRes.status).toBe(200);
      const listAfter = (await (
        await fetch(`${daemon.baseUrl}/api/v1/topics`, { headers })
      ).json()) as {
        topics: { id: string; unreadQuietCount?: number }[];
      };
      expect(listAfter.topics.find((t) => t.id === "top_an")?.unreadQuietCount).toBe(0);

      // Deleted /api/v1/feed endpoint must return 404.
      const feedRes = await fetch(`${daemon.baseUrl}/api/v1/feed`, { headers });
      expect(feedRes.status).toBe(404);

      // Wiki-cull parser hard-blocks /root.md and triggerCullRun starts in 'running' with zero pre-populated deletes.
      daemon.runtime.wiki.applyCommit(
        "upsert",
        "/projects/stale-stub/index.md",
        `---\ntitle: Stale Stub\nsummary: Uninspected placeholder.\n---\n\n## Rules\n- Placeholder.\n`,
        { reason: "Seed stub", sourceEntries: ["system:bootstrap"] },
      );
      const parsedAudit = parseCullAuditOutput(
        '```json\n{"summary":"Found one stub","proposals":[{"path":"/root.md","action":"delete","reason":"never allowed"},{"path":"/projects/stale-stub/index.md","action":"delete","reason":"Zero hits"}]}\n```',
      );
      expect(parsedAudit.ok).toBe(true);
      expect(parsedAudit.rejectedPaths).toEqual(["/root.md"]);
      expect(parsedAudit.proposals).toEqual([
        { path: "/projects/stale-stub/index.md", action: "delete", reason: "Zero hits" },
      ]);
      // Reject non-object proposal entries like [null], traversal targets, and /root.md as delete/merge/promote source.
      expect(parseCullAuditOutput('{"summary":"bad","proposals":[null]}').ok).toBe(false);
      const badTarget = parseCullAuditOutput(
        '{"summary":"bad target","proposals":[{"path":"/projects/a.md","action":"merge","targetPath":"/../escape.md","reason":"escape"},{"path":"/projects/b.md","action":"delete","targetPath":"/root.md","reason":"root on delete"},{"path":"/root.md","action":"merge","reason":"root merge source"},{"path":"/root.md","action":"promote","targetPath":"/domains/doctrine.md","reason":"root promote source"},{"path":"/projects/c.md","action":"trim","targetPath":"notes.txt","reason":"non-md"}]}',
      );
      expect(badTarget.ok).toBe(true);
      expect(badTarget.proposals).toEqual([]);
      expect(badTarget.rejectedPaths).toEqual([
        "/../escape.md",
        "/root.md",
        "/root.md",
        "/root.md",
        "notes.txt",
      ]);
      // Allow /root.md as targetPath for promote/merge and as path for trim.
      const condensation = parseCullAuditOutput(
        JSON.stringify({
          summary: "Condense and promote general rules",
          proposals: [
            {
              path: "/projects/a.md",
              action: "promote",
              targetPath: "/root.md",
              reason: "Universal rule belongs in root",
            },
            {
              path: "/projects/b.md",
              action: "merge",
              targetPath: "/root.md",
              reason: "Fold universal rule into root",
            },
            {
              path: "/root.md",
              action: "trim",
              reason: "Tighten verbose root wording",
            },
          ],
        }),
      );
      expect(condensation.ok).toBe(true);
      expect(condensation.rejectedPaths).toEqual([]);
      expect(condensation.proposals).toHaveLength(3);
      // Reject malformed promote proposals missing targetPath, empty targetPath, or self-targeting paths.
      expect(
        parseCullAuditOutput(
          JSON.stringify({
            summary: "missing promote target",
            proposals: [{ path: "/projects/a.md", action: "promote", reason: "general rule" }],
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseCullAuditOutput(
          JSON.stringify({
            summary: "empty promote target",
            proposals: [
              { path: "/projects/a.md", action: "promote", targetPath: "   ", reason: "empty" },
            ],
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseCullAuditOutput(
          JSON.stringify({
            summary: "self target",
            proposals: [
              {
                path: "/projects/a.md",
                action: "promote",
                targetPath: "projects/a.md",
                reason: "same file",
              },
            ],
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseCullAuditOutput(
          JSON.stringify({
            summary: "self merge",
            proposals: [
              {
                path: "/projects/a.md",
                action: "merge",
                targetPath: "/projects/a.md",
                reason: "same file",
              },
            ],
          }),
        ).ok,
      ).toBe(false);
      // Non-string untrusted fields like { toString: null } never throw TypeError during parsing.
      const nonStringTarget = parseCullAuditOutput(
        JSON.stringify({
          summary: "bad target object",
          proposals: [
            {
              path: "/projects/a.md",
              action: "merge",
              targetPath: { toString: null },
              reason: "test",
            },
          ],
        }),
      );
      expect(nonStringTarget.ok).toBe(false);
      expect(
        parseCullAuditOutput(JSON.stringify({ summary: { toString: null }, proposals: [] })).ok,
      ).toBe(false);
      // Even when path is protected (/root.md), invalid targetPath type must still fail the batch.
      expect(
        parseCullAuditOutput(
          JSON.stringify({
            summary: "protected path with bad targetPath",
            proposals: [
              { path: "/root.md", action: "merge", targetPath: { toString: null }, reason: "x" },
            ],
          }),
        ).ok,
      ).toBe(false);

      const usageRes = await fetch(`${daemon.baseUrl}/api/v1/wiki/usage?zero_hits=1`, { headers });
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as { rows: { path: string }[] };
      expect(usageJson.rows.some((r) => r.path === "/projects/stale-stub/index.md")).toBe(true);

      const cullStore = wikiCullStoreFor(daemon.runtime)!;
      // Starting a cull run NEVER pre-fills blind delete proposals before the worker reports.
      const triggered = await cullStore.triggerCullRun({ reason: "unit test" });
      const runningBatch = cullStore.getBatch(triggered.batchId)!;
      expect(runningBatch.status).toBe("running");
      expect(runningBatch.proposals).toEqual([]);
      // Applying a running batch is rejected.
      expect(() => cullStore.applyBatch(runningBatch.id)).toThrow(/cannot be applied/);

      // Complete via real auditor worker output -> thread_updated -> pending_review -> human approval.
      await expect.poll(() => cullStore.getBatch(triggered.batchId)?.status).toBe("pending_review");

      const pendingBatch = cullStore.getBatch(triggered.batchId)!;
      expect(pendingBatch.proposals).toEqual([
        { path: "/projects/stale-stub/index.md", action: "delete", reason: "Zero hits" },
      ]);
      expect(pendingBatch.summary).toContain("/root.md");
      expect(daemon.runtime.wiki.readNode("/projects/stale-stub/index.md")).not.toBeNull();

      const applyRes = await fetch(`${daemon.baseUrl}/api/v1/wiki/cull/${pendingBatch.id}/apply`, {
        method: "POST",
        headers,
      });
      expect(applyRes.status).toBe(200);
      expect(daemon.runtime.wiki.readNode("/projects/stale-stub/index.md")).toBeNull();
      expect(daemon.runtime.wiki.readNode("/root.md")).not.toBeNull();

      // Immediate terminal worker failure before createBatch completes never leaves batch stuck 'running'.
      const origFork = daemon.runtime.forkThread.bind(daemon.runtime);
      const failedThread = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "test",
        title: "Failed cull audit",
        goal: "fail immediately",
        role: "worker",
        origin: "wiki-cull",
        status: "failed",
        wikiCommit: "head",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "cull-fail.jsonl",
      });
      daemon.runtime.forkThread = async () => failedThread;
      try {
        const failedRun = await cullStore.triggerCullRun({ reason: "race test" });
        expect(cullStore.getBatch(failedRun.batchId)?.status).toBe("failed");
      } finally {
        daemon.runtime.forkThread = origFork;
      }
    } finally {
      await daemon.close();
    }
  });
});
