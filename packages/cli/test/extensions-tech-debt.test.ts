import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  computeFileSha256,
  createAutomationsExtension,
  createBackupExtension,
  createMonologueExtension,
  createPitchforkBackupAsync,
  createProviderRetryExtension,
  createTriageExtension,
  loadDaemonConfig,
  MAX_HANDLED_SEQS,
  startPitchforkDaemon,
  tasksStoreFor,
  topicsStoreFor,
  triageControllerFor,
} from "@pitchfork/cli";
import type { ThreadId, ThreadRecord } from "@pitchfork/core";
import type {
  ExtensionApi,
  ExtensionService,
  PitchforkRuntime,
  RuntimeEvent,
} from "@pitchfork/runtime";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDesigns, designsStoreFor } from "../src/extensions/designs.js";
import { closePages, pagesStoreFor } from "../src/extensions/pages.js";

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeThread(id: string, title = "Fake worker"): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id: id as ThreadId,
    parentId: "main",
    rootAncestorId: id as ThreadId,
    depth: 1,
    title,
    goal: title,
    role: "worker",
    interactive: false,
    provider: "mock",
    cwd: "/tmp",
    status: "running",
    wakeTier: "batched",
    ownedWikiScopes: [],
    wikiPaths: ["/root.md"],
    activeSegmentId: null,
    activeTurnId: null,
    forkLedgerEntryId: "ent_test_fork" as ThreadRecord["forkLedgerEntryId"],
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    sealedAt: null,
  };
}

function createHarnessApi(opts: {
  readonly dataDir: string;
  readonly forkThread?: (...args: unknown[]) => Promise<ThreadRecord>;
  readonly settings?: Record<string, unknown>;
  readonly ledgerEntries?: Array<{
    id: string;
    seq: number;
    kind: string;
    role?: string;
    actor?: string;
    text?: string;
    refs?: Array<{ target: string; relation: string }>;
    timestamp: string;
  }>;
}) {
  const openDbs: DatabaseSync[] = [];
  const tools = new Map<string, (claims: unknown, args: Record<string, unknown>) => unknown>();
  const actions = new Map<string, (payload: Record<string, unknown>) => unknown>();
  const hooks = new Map<string, (ctx: Record<string, unknown>) => unknown>();
  const services: ExtensionService[] = [];
  const listeners: Array<(ev: RuntimeEvent) => void> = [];
  const storeSettings: Record<string, unknown> = { ...(opts.settings ?? {}) };
  const entries = opts.ledgerEntries ?? [];
  const monologueJobs = new Map<string, Record<string, unknown>>();

  const runtime = {
    store: {
      dataDir: opts.dataDir,
      ledger: {
        getLatestSeq: () => entries.length,
        readRange: () => entries,
        listThreads: () => [],
        getThread: () => null,
        getEntryById: (id: string) => entries.find((e) => e.id === id) ?? null,
        getEntryBySeq: (seq: number) => entries.find((e) => e.seq === seq) ?? null,
        getMonologueJob: (key: string) => monologueJobs.get(key) ?? null,
        listMonologueJobs: () => Array.from(monologueJobs.values()),
        upsertMonologueJob: (job: Record<string, unknown>) => {
          monologueJobs.set(String(job["jobKey"]), job);
          return job;
        },
        settleMonologueJob: (input: {
          jobKey: string;
          expectedThreadId: string;
          lastCompletedAt: string;
          lastOutcome: string;
          consecutiveFailures: number;
          backoffUntil: string | null;
          lastSummary: string | null;
          updatedAt: string;
        }) => {
          const existing = monologueJobs.get(input.jobKey);
          if (!existing || existing["activeThreadId"] !== input.expectedThreadId) return null;
          const next = {
            ...existing,
            lastCompletedAt: input.lastCompletedAt,
            lastOutcome: input.lastOutcome,
            consecutiveFailures: input.consecutiveFailures,
            activeThreadId: null,
            backoffUntil: input.backoffUntil,
            lastSummary: input.lastSummary,
            updatedAt: input.updatedAt,
          };
          monologueJobs.set(input.jobKey, next);
          return next;
        },
        deleteMonologueJob: (key: string) => {
          monologueJobs.delete(key);
        },
      },
    },
    wiki: {
      buildTreeMap: () => [],
      formatTreeMap: () => "- /root.md",
      lintAll: () => new Map(),
    },
    listActiveTurns: () => [],
    forkThread: opts.forkThread ?? (async () => makeFakeThread("thr_fake_1")),
    appendMainHumanEntry: (text: string) => {
      const entry = {
        id: `ent_h_${entries.length + 1}`,
        seq: entries.length + 1,
        kind: "message",
        role: "human",
        actor: "human",
        text,
        refs: [],
        timestamp: new Date().toISOString(),
      };
      entries.push(entry);
      return entry;
    },
    emitLedgerTagged: () => {},
    emitQueueAutoForked: () => {},
    emitStatusBoardUpdated: () => {},
    wakeAutomationFailure: async () => {},
    config: { defaultCwd: opts.dataDir },
  } as unknown as PitchforkRuntime;

  const api = {
    runtime,
    dataDir: opts.dataDir,
    openSqlite(name: string) {
      const dir = path.join(opts.dataDir, "ext", name);
      fs.mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(path.join(dir, `${name}.db`));
      openDbs.push(db);
      return db;
    },
    settings: {
      define: () => {},
      get: () => ({ ...storeSettings }),
      update: (patch: Record<string, unknown>) => {
        Object.assign(storeSettings, patch);
      },
      onChange: () => {},
      backend: {
        read: () => ({ triage: storeSettings }),
      },
    },
    registerService(service: ExtensionService) {
      services.push(service);
    },
    registerTool(
      spec: { name: string },
      handler: (claims: unknown, args: Record<string, unknown>) => unknown,
    ) {
      tools.set(spec.name, handler);
    },
    registerAction(name: string, handler: (payload: Record<string, unknown>) => unknown) {
      actions.set(name, handler);
    },
    registerView: () => {},
    registerCommand: () => {},
    registerRoute: () => {},
    registerInboxProvider: () => {},
    onEvent(handler: (ev: RuntimeEvent) => void) {
      listeners.push(handler);
    },
    onHook(name: string, handler: (ctx: Record<string, unknown>) => unknown) {
      hooks.set(name, handler);
    },
    emitUpdate: () => {},
    issueToken: () => "tok_test",
    revokeToken: () => {},
  } as unknown as ExtensionApi;

  return {
    api,
    runtime,
    openDbs,
    tools,
    actions,
    hooks,
    services,
    listeners,
    closeDbs() {
      for (const db of openDbs) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
    },
  };
}

describe("CLI extensions tech-debt regressions", () => {
  it("monologue.ts awaits pending wake-up safely on stop() without writing to closed SQLite", async () => {
    const dataDir = makeTmpDir("pf-mono-stop-");
    const deferred = createDeferred<ThreadRecord>();
    const harness = createHarnessApi({
      dataDir,
      forkThread: () => deferred.promise,
      ledgerEntries: [
        {
          id: "ent_1",
          seq: 1,
          kind: "message",
          role: "human",
          actor: "human",
          text: "Always prefer concise bullet points",
          refs: [],
          timestamp: new Date().toISOString(),
        },
      ],
    });

    const ext = createMonologueExtension({ checkIntervalMs: 50_000 });
    await ext.setup(harness.api);
    for (const s of harness.services) await s.start?.();

    const runPromise = harness.tools.get("monologue_run")!({}, { reason: "test" }) as Promise<
      Record<string, unknown>
    >;
    await Promise.resolve();

    const stopPromise = (async () => {
      for (const s of harness.services) await s.stop?.();
    })();
    await Promise.resolve();
    deferred.resolve(makeFakeThread("thr_mono_late"));

    await stopPromise;
    harness.closeDbs();
    const res = await runPromise;
    expect(res["ok"]).toBe(false);
    expect(String(res["reason"])).toMatch(/stopped/i);
  });

  it("monologue.ts and automations.ts support idempotent stop -> start timer restarts", async () => {
    const dataDir = makeTmpDir("pf-restart-");
    const monoForks: number[] = [];
    const monoHarness = createHarnessApi({
      dataDir: path.join(dataDir, "monologue"),
      settings: { enabled: true, dayIntervalMinutes: 5, nightIntervalMinutes: 15 },
      forkThread: async () => {
        monoForks.push(Date.now());
        return makeFakeThread(`thr_mono_${monoForks.length}`);
      },
      ledgerEntries: [
        {
          id: "ent_1",
          seq: 1,
          kind: "message",
          role: "human",
          actor: "human",
          text: "Remember this rule",
          refs: [],
          timestamp: new Date().toISOString(),
        },
      ],
    });

    const monoExt = createMonologueExtension({ checkIntervalMs: 60 });
    await monoExt.setup(monoHarness.api);
    for (const s of monoHarness.services) await s.start?.();
    for (const s of monoHarness.services) await s.stop?.();
    // Restart twice to verify no stuck stopped flag and no duplicate timers.
    for (const s of monoHarness.services) await s.start?.();
    for (const s of monoHarness.services) await s.start?.();
    await new Promise((r) => setTimeout(r, 150));
    expect(monoForks.length).toBeGreaterThanOrEqual(1);
    for (const s of monoHarness.services) await s.stop?.();
    monoHarness.closeDbs();

    const autoHarness = createHarnessApi({
      dataDir: path.join(dataDir, "auto"),
    });
    const autoExt = createAutomationsExtension({ tickIntervalMs: 50 });
    await autoExt.setup(autoHarness.api);
    const created = autoHarness.tools.get("automation_create")!(
      {},
      {
        name: "restart-check",
        schedule_kind: "once",
        run_at: new Date(Date.now() - 1000).toISOString(),
        script: "#!/bin/sh\necho ok\n",
      },
    ) as { automation: { id: string } };
    for (const s of autoHarness.services) await s.start?.();
    for (const s of autoHarness.services) await s.stop?.();
    // Restart twice; the due one-shot automation must run after restart.
    for (const s of autoHarness.services) await s.start?.();
    for (const s of autoHarness.services) await s.start?.();
    await new Promise((r) => setTimeout(r, 250));
    const runs = autoHarness.tools.get("automation_runs")!(
      {},
      { id: created.automation.id, limit: 10 },
    ) as { runs: Array<{ status: string }> };
    expect(runs.runs.length).toBe(1);
    for (const s of autoHarness.services) await s.stop?.();
    autoHarness.closeDbs();
  });

  it("triage.ts guards post-await executeAutoFork on stop() and bounds handledSeqs", async () => {
    const dataDir = makeTmpDir("pf-triage-stop-");
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ta: "match",
                  tid: "top_1",
                  r: "auto_fork",
                  ft: "Parallel task",
                  c: 0.99,
                  why: "independent",
                }),
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const deferredFork = createDeferred<ThreadRecord>();
    const harness = createHarnessApi({
      dataDir,
      settings: {
        enabled: true,
        mode: "auto_fork",
        provider: "openai-compatible",
        endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
        model: "mock-decider",
        minConfidence: 0.7,
      },
      forkThread: () => deferredFork.promise,
    });

    const linkThread = vi.fn();
    const tagLedger = vi.fn();
    const fakeTopics = {
      listTopics: () => [{ id: "top_1", title: "Alpha", summary: "" }],
      getTopic: (id: string) => (id === "top_1" ? { id: "top_1", title: "Alpha" } : null),
      getLatestLedgerTag: () => null,
      touchTopic: () => null,
      linkThread,
      tagLedger,
      resolveInheritedTopic: () => null,
    };
    const origTopics = await import("../src/extensions/topics.js");
    const spy = vi.spyOn(origTopics, "topicsStoreFor").mockReturnValue(fakeTopics as never);

    try {
      const ext = createTriageExtension();
      await ext.setup(harness.api);
      for (const s of harness.services) await s.start?.();

      const controller = triageControllerFor(harness.runtime)!;
      expect(controller).toBeDefined();
      for (let seq = 1; seq <= MAX_HANDLED_SEQS + 250; seq++) {
        controller.markSeqHandled(seq);
      }

      const forkPromise = controller.tryPreDispatchAutoFork({
        text: "Run a completely independent background task right now please",
        forceBusy: true,
      });
      await new Promise((r) => setTimeout(r, 40));

      const stopPromise = (async () => {
        for (const s of harness.services) await s.stop?.();
      })();
      await Promise.resolve();
      deferredFork.resolve(makeFakeThread("thr_triage_late"));

      await stopPromise;
      const forkResult = await forkPromise;
      expect(forkResult).toBeNull();
      expect(linkThread).not.toHaveBeenCalled();
      expect(tagLedger).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      server.close();
      server.closeAllConnections();
    }
  });

  it("computeFileSha256 streams multi-chunk files and backup/provider-retry prune history", async () => {
    const dataDir = makeTmpDir("pf-backup-retry-");
    const bigFile = path.join(dataDir, "big.bin");
    const payload = crypto.randomBytes(192 * 1024);
    fs.writeFileSync(bigFile, payload);

    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");
    const streamed = await computeFileSha256(bigFile);
    expect(streamed.sizeBytes).toBe(payload.byteLength);
    expect(streamed.sha256).toBe(expectedSha);

    const backupDataDir = makeTmpDir("pf-backup-async-");
    fs.mkdirSync(path.join(backupDataDir, "blobs"), { recursive: true });
    fs.writeFileSync(path.join(backupDataDir, "settings.json"), "{}\n", "utf8");

    const backupHarness = createHarnessApi({ dataDir: backupDataDir });
    const backupExt = createBackupExtension();
    await backupExt.setup(backupHarness.api);

    const asyncRes = await createPitchforkBackupAsync({ dataDir: backupDataDir });
    expect(fs.existsSync(asyncRes.archivePath)).toBe(true);
    const verifySha = await computeFileSha256(asyncRes.archivePath);
    expect(asyncRes.sha256).toBe(verifySha.sha256);

    const backupDb = backupHarness.openDbs[0]!;
    const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const insertBak = backupDb.prepare(
      `INSERT INTO backup_history (
         id, status, archive_path, size_bytes, sha256, sqlite_dbs_json,
         wiki_bundled, remote_path, error, duration_ms, created_at
       ) VALUES (?, 'succeeded', '', 0, '', '[]', 0, NULL, NULL, 1, ?)`,
    );
    insertBak.run("bak_old", oldIso);
    for (let i = 0; i < 510; i++) {
      insertBak.run(`bak_${i}`, new Date(Date.now() - i * 1000).toISOString());
    }
    await backupHarness.tools.get("backup_run")!({}, {});
    const bakCount = backupDb.prepare("SELECT COUNT(*) AS cnt FROM backup_history").get() as {
      cnt: number;
    };
    expect(bakCount.cnt).toBeLessThanOrEqual(500);
    const oldBak = backupDb.prepare("SELECT id FROM backup_history WHERE id = 'bak_old'").get();
    expect(oldBak).toBeUndefined();
    backupHarness.closeDbs();

    const retryHarness = createHarnessApi({ dataDir: makeTmpDir("pf-retry-prune-") });
    const retryExt = createProviderRetryExtension();
    await retryExt.setup(retryHarness.api);
    const retryDb = retryHarness.openDbs[0]!;
    const insertRetry = retryDb.prepare(
      `INSERT INTO retry_events (owner_id, provider, category, attempt, delay_ms, error, created_at)
       VALUES ('main', 'mock', 'transient', 2, 100, '503', ?)`,
    );
    insertRetry.run(oldIso);
    for (let i = 0; i < 510; i++) {
      insertRetry.run(new Date(Date.now() - i * 1000).toISOString());
    }
    retryHarness.hooks.get("turn.after_finish")!({
      ownerId: "main",
      provider: "mock",
      status: "failed",
      attemptNumber: 1,
      errorCategory: "transient",
      error: "503 Service Unavailable",
    });
    const retryCount = retryDb.prepare("SELECT COUNT(*) AS cnt FROM retry_events").get() as {
      cnt: number;
    };
    expect(retryCount.cnt).toBeLessThanOrEqual(500);
    retryHarness.closeDbs();
  });

  it("preserves structured topicId through capture_queued -> forkQueuedMessageNow, dedupes by ledger_seq, and shuts down cleanly", async () => {
    const dataDir = makeTmpDir("pf-daemon-ext-td-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "ext-td-token",
        defaultProvider: "mock",
      }),
      providers,
    });

    const topicsStore = topicsStoreFor(daemon.runtime)!;
    const tasksStore = tasksStoreFor(daemon.runtime)!;

    // Seed Pages and Designs stores so shutdown exercises their service stop hooks.
    const pagesStore = pagesStoreFor(daemon.runtime);
    const designsStore = designsStoreFor(daemon.runtime);
    expect(pagesStore).toBeDefined();
    expect(designsStore).toBeDefined();

    const topic = topicsStore.upsertTopic({ title: "Extensions Tech Debt" });

    // Normalized action payload checks (snake_case & camelCase).
    const attached = await daemon.extensions.invokeAction("topics", "attach_asset", {
      id: topic.id,
      kind: "page",
      asset_id: "pg_test_1",
    });
    expect(attached.ok).toBe(true);
    const detached = await daemon.extensions.invokeAction("topics", "detach_asset", {
      id: topic.id,
      kind: "page",
      assetId: "pg_test_1",
    });
    expect(detached.ok).toBe(true);

    // Structured ledger_seq dedupe + topicId preservation into forkQueuedMessageNow.
    const created = tasksStore.createQueuedTaskForLedgerSeq({
      ledgerSeq: 42,
      title: "Deferred background work",
      notes: `Topic: ${topic.id}`,
      topicId: topic.id,
      topicTitle: topic.title,
    });
    expect(created.ledgerSeq).toBe(42);
    expect(created.topicId).toBe(topic.id);
    expect(created.triageDecision?.topicId).toBe(topic.id);

    const dup = tasksStore.createQueuedTaskForLedgerSeq({
      ledgerSeq: 42,
      title: "Duplicate should dedupe",
    });
    expect(dup.id).toBe(created.id);

    // Move task onto main queue (held) so we can fork it deterministically.
    await daemon.extensions.invokeAction("tasks", "toggle_hold", { id: created.id, held: true });
    const tasksDb = new DatabaseSync(path.join(dataDir, "ext", "tasks", "tasks.db"));
    tasksDb.prepare("UPDATE tasks SET owner_id = 'main' WHERE id = ?").run(created.id);
    tasksDb.close();

    const forked = await tasksStore.forkQueuedMessageNow(created.id);
    expect(forked).not.toBeNull();
    const refreshedTopic = topicsStore.getTopic(topic.id)!;
    expect(refreshedTopic.threadIds).toContain(forked!.thread.id);

    // Idempotent closePages / closeDesigns before and after daemon stop.
    closePages(daemon.runtime);
    closePages(daemon.runtime);
    closeDesigns(daemon.runtime);
    closeDesigns(daemon.runtime);

    await daemon.close();

    // After daemon shutdown, tasksStore safely returns empty/default state instead of throwing.
    expect(tasksStore.listQueuedMessages("main")).toEqual([]);
    expect(tasksStore.listAllQueuedMessages()).toEqual({});
    expect(tasksStore.hasUnheldQueuedMessages("main")).toBe(false);
    expect(tasksStore.listTasks()).toEqual([]);
  });
});
