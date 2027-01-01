import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import { afterEach, describe, expect, it } from "vitest";
import { ledgerSummariesFor } from "../src/extensions/ledger-summaries.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("ledger-summaries fkd extension", () => {
  it("caches deterministic summaries in SQLite, refines asynchronously via chat LLM, sanitizes output, and exposes HTTP + snapshot payloads", async () => {
    let llmCalls = 0;
    const mockLlm = http.createServer(async (req, res) => {
      llmCalls += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  headline: "Rebuilt Desktop UI and passed audits",
                  summary:
                    "Shipped five-concept UI on commit 8ee01203 (thr_01TEST0000000000000000000A) with zero blockers.",
                  bullets: [
                    "Rebuilt Desktop screens with shared UI primitives",
                    "Fixed commit 8ee01203 review edge case on thr_01TEST0000000000000000000A",
                    "Passed dark and light visual checks with zero blockers",
                  ],
                  recap:
                    "Desktop was rebuilt using shared primitives and passed design, perf, and code audits.",
                }),
              },
            },
          ],
        }),
      );
    });
    servers.push(mockLlm);
    await new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockLlm.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock LLM");
    const mockEndpoint = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

    const dataDir = makeTmpDir("fk-ledger-sum-");
    const wikiDir = makeTmpDir("fk-ledger-wiki-");
    const config = loadDaemonConfig({
      dataDir,
      wikiDir,
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "mock",
    });
    const daemon = await startPitchforkDaemon({ config });
    const wsEvents: Record<string, unknown>[] = [];
    const offEvents = daemon.runtime.onEvent((ev) => {
      if (ev.type === "ledger_summary_updated") {
        wsEvents.push({ type: ev.type, summary: ev.summary });
      }
    });

    try {
      const settings = daemon.runtime.store.ledger;
      const thr = settings.createThread({
        parentId: "main",
        forkRef: "seq:1",
        title: "Rebuild Pitchfork Desktop five-concept UI & cleanup",
        goal: "Ship five-concept Desktop rebuild with Orbit primitives",
        role: "supervisor",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/test.jsonl",
      });
      settings.updateThread(thr.id, {
        status: "landed",
        landSummary:
          "Landed Wave 2 on commit 8ee01203 of thr_01TEST0000000000000000000A: verified dark/light Chromium captures, mutations.ts:761 fixed, all 6 gates passed.",
      });

      // Deterministic summary works immediately before any LLM endpoint is configured.
      const handle = ledgerSummariesFor(daemon.runtime)!;
      expect(handle).toBeDefined();
      const det = handle.summarize(
        {
          key: `thr:${thr.id}`,
          kind: "thread",
          title: thr.title,
          goal: thr.goal,
          outcome:
            "Landed Wave 2 on commit 8ee01203 of thr_01TEST0000000000000000000A: verified dark/light Chromium captures, mutations.ts:761 fixed, all 6 gates passed.",
          status: "landed",
          role: "supervisor",
        },
        { enqueueLlm: false },
      );
      expect(det.source).toBe("deterministic");
      expect(det.summary).not.toContain("8ee01203");
      expect(det.summary).not.toContain("thr_01MB4XA4");
      expect(det.summary).not.toContain("mutations.ts:761");

      // Point extension at the local mock chat endpoint and trigger refresh.
      const resCfg = await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "extensions.ledger-summaries.endpoint",
          value: mockEndpoint,
        }),
      });
      expect(resCfg.status).toBe(200);
      const resModel = await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "extensions.ledger-summaries.model",
          value: "fast-local",
        }),
      });
      expect(resModel.status).toBe(200);

      const refreshRes = await fetch(`${daemon.baseUrl}/api/v1/ledger-summaries/refresh`, {
        method: "POST",
      });
      expect(refreshRes.status).toBe(200);
      const refreshJson = (await refreshRes.json()) as { llmEnabled: boolean; queued: number };
      expect(refreshJson.llmEnabled).toBe(true);

      await waitFor(() => handle.get(`thr:${thr.id}`)?.source === "llm");
      expect(llmCalls).toBeGreaterThanOrEqual(1);

      const refined = handle.get(`thr:${thr.id}`)!;
      expect(refined.headline).toBe("Rebuilt Desktop UI and passed audits");
      expect(refined.summary).not.toContain("8ee01203");
      expect(refined.summary).not.toContain("thr_01MB4XA4");
      expect(refined.bullets).toBeDefined();
      expect(refined.bullets!.length).toBe(3);
      expect(refined.bullets!.join(" ")).not.toContain("8ee01203");
      expect(refined.bullets!.join(" ")).not.toContain("thr_01MB4XA4");
      expect(wsEvents.some((e) => e["type"] === "ledger_summary_updated")).toBe(true);

      // Snapshot and GET /api/v1/ledger-summaries both return the cached summary.
      const getRes = await fetch(
        `${daemon.baseUrl}/api/v1/ledger-summaries?keys=${encodeURIComponent(`thr:${thr.id}`)}`,
      );
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        summaries: Record<string, { source: string; bullets?: string[] }>;
      };
      expect(getJson.summaries[`thr:${thr.id}`]?.source).toBe("llm");
      expect(getJson.summaries[`thr:${thr.id}`]?.bullets).toHaveLength(3);

      const snapRes = await fetch(`${daemon.baseUrl}/api/v1/snapshot`);
      expect(snapRes.status).toBe(200);
      const snapJson = (await snapRes.json()) as {
        ledgerSummaries?: Record<string, { headline: string }>;
      };
      expect(snapJson.ledgerSummaries?.[`thr:${thr.id}`]?.headline).toBe(
        "Rebuilt Desktop UI and passed audits",
      );

      // Cache hit: repeated refresh does not re-call LLM for an unchanged source_hash.
      const callsBefore = llmCalls;
      await fetch(`${daemon.baseUrl}/api/v1/ledger-summaries/refresh`, { method: "POST" });
      await new Promise((r) => setTimeout(r, 120));
      expect(llmCalls).toBe(callsBefore);

      // Snapshot must read cached SQLite rows directly without synchronously calling syncRecent.
      const originalSync = handle.syncRecent;
      let syncCallsDuringSnapshot = 0;
      handle.syncRecent = (opts) => {
        syncCallsDuringSnapshot += 1;
        return originalSync(opts);
      };
      const fastSnap = await fetch(`${daemon.baseUrl}/api/v1/snapshot`);
      expect(fastSnap.status).toBe(200);
      expect(syncCallsDuringSnapshot).toBe(0);
      handle.syncRecent = originalSync;
    } finally {
      offEvents();
      await daemon.close();
    }
  });

  it("migrates a legacy v1 SQLite table lacking bullets_json, tolerates NULL/malformed rows, and regenerates stale v1 hashes", async () => {
    const dataDir = makeTmpDir("fk-ledger-v1-");
    const wikiDir = makeTmpDir("fk-ledger-v1-wiki-");

    // Seed a real legacy v1 database WITHOUT the bullets_json column before daemon boot.
    const extDir = path.join(dataDir, "ext", "ledger-summaries");
    fs.mkdirSync(extDir, { recursive: true });
    const dbPath = path.join(extDir, "ledger_summaries.db");
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE ledger_summaries (
        item_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        headline TEXT NOT NULL,
        summary TEXT NOT NULL,
        recap TEXT,
        source TEXT NOT NULL CHECK (source IN ('deterministic', 'llm')),
        model TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    legacyDb
      .prepare(
        `INSERT INTO ledger_summaries (item_key, kind, source_hash, headline, summary, recap, source, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "thr:thr_legacy_v1",
        "thread",
        "old_v1_hash",
        "Fix triage noise",
        "Filtered automation noise from LastProject.",
        "Filtered automation noise and undone tags from LastProject. Regression tests cover both cases.",
        "llm",
        "legacy-model",
        "2026-12-30T10:00:00.000Z",
      );
    legacyDb.close();

    const config = loadDaemonConfig({
      dataDir,
      wikiDir,
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "mock",
    });
    const daemon = await startPitchforkDaemon({ config });

    try {
      // Verify the startup migration added bullets_json to the existing table.
      const migratedDb = new DatabaseSync(dbPath);
      const cols = migratedDb.prepare("PRAGMA table_info(ledger_summaries)").all() as {
        name?: unknown;
      }[];
      expect(cols.some((c) => c.name === "bullets_json")).toBe(true);

      // Seed NULL and malformed bullets_json rows to verify hydrateRow handles both gracefully.
      const insertRow = migratedDb.prepare(
        `INSERT INTO ledger_summaries (item_key, kind, source_hash, headline, summary, bullets_json, recap, source, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertRow.run(
        "thr:thr_null_bullets",
        "thread",
        "null_hash",
        "Null bullets row",
        "Summary still readable.",
        null,
        "Summary still readable.",
        "deterministic",
        null,
        "2026-12-30T10:01:00.000Z",
      );
      insertRow.run(
        "thr:thr_bad_bullets",
        "thread",
        "bad_hash",
        "Bad bullets row",
        "Fallback summary still readable.",
        "{not valid json",
        "Fallback summary still readable.",
        "deterministic",
        null,
        "2026-12-30T10:02:00.000Z",
      );
      migratedDb.close();

      const handle = ledgerSummariesFor(daemon.runtime)!;
      expect(handle.get("thr:thr_null_bullets")?.bullets).toBeUndefined();
      expect(handle.get("thr:thr_null_bullets")?.summary).toBe("Summary still readable.");
      expect(handle.get("thr:thr_bad_bullets")?.bullets).toBeUndefined();
      expect(handle.get("thr:thr_bad_bullets")?.summary).toBe("Fallback summary still readable.");

      // Stale v1 row hash mismatches v2 and regenerates fresh plain-English bullets.
      const input = {
        key: "thr:thr_legacy_v1",
        kind: "thread" as const,
        title: "Fix triage noise",
        outcome:
          "Filtered automation updates and undone tags from LastProject. Regression tests cover both cases.",
        status: "landed",
      };
      const fresh = handle.summarize(input, { enqueueLlm: false });
      expect(fresh.source).toBe("deterministic");
      expect(fresh.sourceHash).not.toBe("old_v1_hash");
      expect(fresh.bullets).toBeDefined();
      expect(fresh.bullets!.length).toBeGreaterThanOrEqual(2);
      expect(fresh.bullets!.join(" ")).not.toContain("LastProject");
      expect(fresh.bullets!.join(" ")).toContain("reverted tags");

      // Confirm regenerated bullets_json persisted in SQLite.
      const checkDb = new DatabaseSync(dbPath);
      const persisted = checkDb
        .prepare("SELECT bullets_json FROM ledger_summaries WHERE item_key = ?")
        .get("thr:thr_legacy_v1") as { bullets_json?: string | null } | undefined;
      checkDb.close();
      expect(typeof persisted?.bullets_json).toBe("string");
      expect(JSON.parse(persisted!.bullets_json!)).toEqual(fresh.bullets);
    } finally {
      await daemon.close();
    }
  });

  it("applies exponential backoff when an LLM summarization request times out", async () => {
    let hangCalls = 0;
    const hangingServer = http.createServer((_req, res) => {
      hangCalls += 1;
      // Intentionally never respond so the per-request timeout aborts the fetch.
      res.socket?.setTimeout(5_000);
    });
    servers.push(hangingServer);
    await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = hangingServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind hanging server");
    const hangEndpoint = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

    const dataDir = makeTmpDir("fk-ledger-timeout-");
    const wikiDir = makeTmpDir("fk-ledger-timeout-wiki-");
    const config = loadDaemonConfig({
      dataDir,
      wikiDir,
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "mock",
    });
    const daemon = await startPitchforkDaemon({ config });

    try {
      await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "extensions.ledger-summaries.endpoint", value: hangEndpoint }),
      });
      await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "extensions.ledger-summaries.model", value: "slow-local" }),
      });
      await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "extensions.ledger-summaries.timeoutMs", value: 1_000 }),
      });
      await fetch(`${daemon.baseUrl}/api/v1/settings/path`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "extensions.ledger-summaries.maxConcurrency", value: 1 }),
      });

      const handle = ledgerSummariesFor(daemon.runtime)!;
      expect(handle.getBackoffUntilMs()).toBe(0);

      handle.summarize({
        key: "thr:thr_timeout_1",
        kind: "thread",
        title: "First slow item",
        outcome: "Detailed outcome on commit 8ee01203 that triggers async LLM refinement.",
        status: "landed",
      });
      handle.summarize({
        key: "thr:thr_timeout_2",
        kind: "thread",
        title: "Second slow item",
        outcome: "Another detailed outcome on commit 432af2c8 waiting in the queue.",
        status: "landed",
      });

      await waitFor(() => handle.getBackoffUntilMs() > Date.now(), 3_000);
      expect(hangCalls).toBe(1);
      // Confirm backoff pauses queue draining so the second item is NOT immediately dispatched.
      await new Promise((r) => setTimeout(r, 200));
      expect(hangCalls).toBe(1);
    } finally {
      await daemon.close();
    }
  });
});
