import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildStatusBoard,
  clearStatusBoardCache,
  getStatusBoardVersion,
  loadDaemonConfig,
  startPitchforkDaemon,
  syncArchiveToHost,
  topicsStoreFor,
} from "@pitchfork/cli";
import type { HostExecResult } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-cli-debt-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI server, daemon, status-board, and host-sync tech-debt fixes", () => {
  it("supports POST /api/v1/daemon/restart/cancel, recovers restartScheduled on failure, and bounds idle wait", async () => {
    const dataDir = makeTempDir("pf-restart-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    let callCount = 0;
    const errors: unknown[] = [];
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "tok",
        defaultProvider: "mock",
      }),
      providers,
      restartPollIntervalMs: 15,
      restartMaxWaitMs: 80,
      onRestart: async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("simulated close failure");
        }
      },
    });
    const headers = {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    };

    try {
      // 1. Seed an active worker so whenIdle restart stays pending.
      daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ent_busy",
        title: "Busy Worker",
        goal: "Keep daemon busy",
        role: "worker",
        status: "active",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/busy.jsonl",
      });

      const schedRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          whenIdle: true,
          waitForWorkers: true,
          delayMs: 20,
          maxWaitMs: 5000,
        }),
      });
      expect(schedRes.status).toBe(202);
      const schedJson = (await schedRes.json()) as { accepted: boolean; status: string };
      expect(schedJson.status).toBe("scheduled");

      // Cancel pending restart via HTTP.
      const cancelRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart/cancel`, {
        method: "POST",
        headers,
      });
      expect(cancelRes.status).toBe(200);
      const cancelJson = (await cancelRes.json()) as {
        ok: boolean;
        cancelled: boolean;
        previous: { whenIdle: boolean } | null;
      };
      expect(cancelJson.ok).toBe(true);
      expect(cancelJson.cancelled).toBe(true);
      expect(cancelJson.previous?.whenIdle).toBe(true);

      // Second cancel reports cancelled: false.
      const cancelAgain = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart/cancel`, {
        method: "POST",
        headers,
      });
      expect(((await cancelAgain.json()) as { cancelled: boolean }).cancelled).toBe(false);

      // 2. Bounded maxWaitMs expires cleanly while worker remains busy.
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const boundedRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers,
        body: JSON.stringify({ whenIdle: true, waitForWorkers: true, delayMs: 10, maxWaitMs: 50 }),
      });
      expect(boundedRes.status).toBe(202);
      await new Promise((r) => setTimeout(r, 120));
      expect(callCount).toBe(0);
      expect(warnSpy).toHaveBeenCalled();

      // 3. Recovery when onRestart throws: restartScheduled must clear so next restart is NOT "already_scheduled".
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        errors.push(args);
      });
      const failRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers,
        body: JSON.stringify({ whenIdle: false, delayMs: 10 }),
      });
      expect(((await failRes.json()) as { status: string }).status).toBe("scheduled");
      await new Promise((r) => setTimeout(r, 60));
      expect(callCount).toBe(1);
      expect(errSpy).toHaveBeenCalled();

      // Schedule again: must succeed with status "scheduled", not "already_scheduled".
      const retryRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers,
        body: JSON.stringify({ whenIdle: false, delayMs: 10 }),
      });
      expect(((await retryRes.json()) as { status: string }).status).toBe("scheduled");
      await new Promise((r) => setTimeout(r, 60));
      expect(callCount).toBe(2);
    } finally {
      await daemon.close();
    }
  });

  it("returns structured 207 { ok: false, settled, failed } on partial failure in POST /api/v1/status/dismiss", async () => {
    const dataDir = makeTempDir("pf-dismiss-partial-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    };

    try {
      const store = daemon.runtime.store;
      const approval = store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: { kind: "user_question", question: "Continue?" },
      });
      const thread = store.ledger.createThread({
        parentId: "main",
        forkRef: "ent_partial",
        title: "Failed Worker",
        goal: "Fail softly",
        role: "worker",
        status: "failed",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/partial.jsonl",
      });

      vi.spyOn(daemon.runtime, "discardThread").mockRejectedValueOnce(
        new Error("disk lock busy\n    at secret/internal/path.ts:42"),
      );

      const res = await fetch(`${daemon.baseUrl}/api/v1/status/dismiss`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          approvalId: approval.id,
          threadId: thread.id,
        }),
      });
      expect(res.status).toBe(207);
      const body = (await res.json()) as {
        ok: boolean;
        settled: string[];
        failed: Array<{ step: string; code: string; message: string }>;
      };
      expect(body.ok).toBe(false);
      expect(body.settled).toContain(`approval:${approval.id}`);
      expect(body.failed).toEqual([
        {
          step: `thread:${thread.id}`,
          code: "STEP_FAILED",
          message: "disk lock busy",
        },
      ]);
      // Ensure stack trace line never leaks.
      expect(body.failed[0]!.message).not.toContain("secret/internal/path.ts");
    } finally {
      await daemon.close();
    }
  });

  it("memoizes status-board between /api/v1/snapshot and /api/v1/status-board and invalidates on emitStatusBoardUpdated", async () => {
    const dataDir = makeTempDir("pf-sb-memo-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = { Authorization: "Bearer tok" };

    try {
      const logRel = "threads/memo-worker.jsonl";
      const logAbs = path.join(dataDir, logRel);
      fs.mkdirSync(path.dirname(logAbs), { recursive: true });
      fs.writeFileSync(
        logAbs,
        `${JSON.stringify({ kind: "tool_call", tool: "read_file", input: { Path: "a.ts" } })}\n`,
      );
      daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ent_memo",
        title: "Memo Worker",
        goal: "Check caching",
        role: "worker",
        status: "active",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: logRel,
      });

      const statSpy = vi.spyOn(fs, "statSync");

      const snapRes = await fetch(`${daemon.baseUrl}/api/v1/snapshot`, { headers });
      expect(snapRes.status).toBe(200);
      const callsAfterSnap = statSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("memo-worker.jsonl"),
      ).length;
      expect(callsAfterSnap).toBeGreaterThanOrEqual(1);

      // Immediate /api/v1/status-board must hit the cached snapshot with zero new statSync calls.
      const boardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(boardRes.status).toBe(200);
      const callsAfterBoard = statSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("memo-worker.jsonl"),
      ).length;
      expect(callsAfterBoard).toBe(callsAfterSnap);

      // Direct buildStatusBoard returns the exact same object reference while version/seq unchanged.
      const v0 = getStatusBoardVersion(daemon.runtime);
      const b1 = await buildStatusBoard(
        daemon.runtime,
        daemon.extensions,
        new (await import("@pitchfork/cli")).SettingsStore(dataDir),
      );
      const b2 = await buildStatusBoard(
        daemon.runtime,
        daemon.extensions,
        new (await import("@pitchfork/cli")).SettingsStore(dataDir),
      );
      expect(b1).toBe(b2);

      // emitStatusBoardUpdated bumps boardVersion and invalidates the cache.
      daemon.runtime.emitStatusBoardUpdated();
      expect(getStatusBoardVersion(daemon.runtime)).toBe(v0 + 1);
      const b3 = await buildStatusBoard(
        daemon.runtime,
        daemon.extensions,
        new (await import("@pitchfork/cli")).SettingsStore(dataDir),
      );
      expect(b3).not.toBe(b2);

      clearStatusBoardCache(daemon.runtime);
    } finally {
      await daemon.close();
    }
  });

  it("batches Topics Hub ledger lookups and does not silently truncate pages past 500", async () => {
    const dataDir = makeTempDir("pf-topic-hub-batch-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topic = topicsStore.upsertTopic({ title: "Large Hub" });

      // Seed 10 consecutive ledger entries tagged to the topic.
      for (let i = 0; i < 10; i++) {
        const entry = daemon.runtime.store.ledger.appendEntry({
          kind: "message",
          ownerId: "main",
          actor: "human",
          text: `msg ${i}`,
        });
        topicsStore.tagLedger({ ledgerSeq: entry.seq, topicId: topic.id, source: "human" });
      }

      // Verify Topics Hub omits any 500-item cap when fetching pages/designs and returns explicit pageIds past index 500.
      const { pagesStoreFor } = await import("../src/extensions/pages.js");
      const { designsStoreFor } = await import("../src/extensions/designs.js");
      const pagesStore = pagesStoreFor(daemon.runtime);
      const designsStore = designsStoreFor(daemon.runtime);
      const oldestPageId = "pg_oldest_explicit";
      const oldestDesignId = "dsn_oldest_explicit";
      topicsStore.attachAsset(topic.id, "page", oldestPageId);
      topicsStore.attachAsset(topic.id, "design", oldestDesignId);

      const pageSummaries = Array.from({ length: 505 }, (_, i) => ({
        id: i === 504 ? oldestPageId : `pg_filler_${i}`,
        path: `page-${i}.md`,
        title: `Page ${i}`,
        kind: "note" as const,
        status: "active" as const,
        pinned: false,
        threadId: "main" as const,
        rootThreadId: "main" as const,
        openCommentsCount: 0,
        draftCommentsCount: 0,
        createdAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
        updatedAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
      }));
      const designSummaries = Array.from({ length: 505 }, (_, i) => ({
        id: i === 504 ? oldestDesignId : `dsn_filler_${i}`,
        slug: `design-${i}`,
        title: `Design ${i}`,
        status: "active" as const,
        pinned: false,
        threadId: "main" as const,
        rootThreadId: "main" as const,
        screenCount: 0,
        openCommentsCount: 0,
        draftCommentsCount: 0,
        createdAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
        updatedAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
      }));
      const pagesListSpy = vi
        .spyOn(pagesStore, "pagesList")
        .mockImplementation(async (filter = {}) =>
          filter.limit !== undefined ? pageSummaries.slice(0, filter.limit) : pageSummaries,
        );
      const designsListSpy = vi
        .spyOn(designsStore, "designsList")
        .mockImplementation(async (filter = {}) =>
          filter.limit !== undefined ? designSummaries.slice(0, filter.limit) : designSummaries,
        );

      const bySeqSpy = vi.spyOn(daemon.runtime.store.ledger, "getEntryBySeq");
      const rangeSpy = vi.spyOn(daemon.runtime.store.ledger, "readRange");

      const hubRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topic.id}/hub`, { headers });
      expect(hubRes.status).toBe(200);
      const hub = (await hubRes.json()) as {
        pages: { id: string }[];
        designs: { id: string }[];
        messages: { seq: number }[];
      };

      expect(hub.messages.length).toBe(10);
      expect(bySeqSpy).not.toHaveBeenCalled();
      expect(rangeSpy).toHaveBeenCalledTimes(1);
      expect(pagesListSpy).toHaveBeenCalledWith({});
      expect(designsListSpy).toHaveBeenCalledWith({});
      expect(hub.pages.some((p) => p.id === oldestPageId)).toBe(true);
      expect(hub.designs.some((d) => d.id === oldestDesignId)).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it("returns typed 400 Invalid JSON body without 'not found' substring mis-mapping, and closes slow WS clients with 4008", async () => {
    const dataDir = makeTempDir("pf-http-ws-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "tok",
        defaultProvider: "mock",
      }),
      providers,
      maxWsBufferedBytes: 0,
      wsEvictGraceMs: 100,
    });
    const headers = {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    };

    try {
      // 1. Invalid JSON body -> 400 INVALID_JSON.
      const badJsonRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers,
        body: "{bad json",
      });
      expect(badJsonRes.status).toBe(400);
      const badJson = (await badJsonRes.json()) as { error: string; code?: string };
      expect(badJson.error).toBe("Invalid JSON body");
      expect(badJson.code).toBe("INVALID_JSON");

      // 2. Non-HttpApiError containing "not found" must NOT be mis-mapped to 404.
      vi.spyOn(daemon.runtime, "writeWikiNodeHuman").mockImplementationOnce(() => {
        throw new Error("template token not found in input");
      });
      const nonFourOhFour = await fetch(`${daemon.baseUrl}/api/v1/wiki/node`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: "/test.md", content: "hi" }),
      });
      expect(nonFourOhFour.status).toBe(400);

      // 3. Genuine missing wiki node still returns 404 via typed HttpApiError.
      const missingNode = await fetch(`${daemon.baseUrl}/api/v1/wiki/node?path=/no-such.md`, {
        headers: { Authorization: "Bearer tok" },
      });
      expect(missingNode.status).toBe(404);

      // 4. Invalid base64 rejected strictly on /api/v1/blobs.
      const badBlobRes = await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ contentBase64: "not!valid*base64" }),
      });
      expect(badBlobRes.status).toBe(400);
      const badBlob = (await badBlobRes.json()) as { code?: string };
      expect(badBlob.code).toBe("INVALID_BASE64");

      // 5. Invalid base64 rejected strictly on /api/v1/hosts/:host/sync.
      const hostWs = new WebSocket(
        `${daemon.baseUrl.replace(/^http/, "ws")}/hosts/ws?host=mac&shell=1&token=tok`,
      );
      await new Promise<void>((resolve, reject) => {
        hostWs.once("open", () => resolve());
        hostWs.once("error", reject);
      });
      await new Promise((r) => setTimeout(r, 30));
      try {
        const badSyncRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/mac/sync`, {
          method: "POST",
          headers,
          body: JSON.stringify({ remoteDir: "/tmp/out", archiveBase64: "bad!base64=" }),
        });
        expect(badSyncRes.status).toBe(400);
        const badSync = (await badSyncRes.json()) as { code?: string };
        expect(badSync.code).toBe("INVALID_BASE64");
      } finally {
        hostWs.close();
      }

      // 6. Slow WS client backpressure triggers close(4008, "resync").
      const wsUrl = `${daemon.baseUrl.replace(/^http/, "ws")}/api/ws?token=tok`;
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const closeEvent = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once("close", (code, reason) => {
          resolve({ code, reason: reason.toString("utf8") });
        });
      });

      // Push large bursts synchronously so ws.bufferedAmount > maxWsBufferedBytes (0) on subsequent sends.
      const big = "x".repeat(2 * 1024 * 1024);
      daemon.runtime.emitExtensionUpdated("bench", big);
      daemon.runtime.emitExtensionUpdated("bench", big);
      daemon.runtime.emitExtensionUpdated("bench", big);

      const closed = await Promise.race([
        closeEvent,
        new Promise<null>((r) => setTimeout(() => r(null), 1500)),
      ]);
      expect(closed).not.toBeNull();
      expect(closed!.code).toBe(4008);
      expect(closed!.reason).toBe("resync");
    } finally {
      await daemon.close();
    }
  });

  it("uploads archive chunks with bounded concurrency in syncArchiveToHost", async () => {
    const payload = crypto.randomBytes(12_000);
    const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
    let inFlight = 0;
    let maxInFlight = 0;
    const partNames: string[] = [];

    const mockExec = async (_host: string, input: { command: string }): Promise<HostExecResult> => {
      if (input.command.includes("mktemp -d")) {
        return {
          host: "mac",
          ok: true,
          exitCode: 0,
          stdout: "/tmp/fk-sync-test",
          stderr: "",
          truncated: false,
          durationMs: 1,
        };
      }
      if (input.command.includes("part-")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        partNames.push(input.command);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
      }
      return {
        host: "mac",
        ok: true,
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      };
    };

    const res = await syncArchiveToHost(mockExec, "mac", {
      archiveBuffer: payload,
      remoteDir: "/tmp/out",
      expectedSha256: sha256,
      chunkBytes: 1500,
      concurrency: 3,
    });
    expect(res.ok).toBe(true);
    expect(res.chunks).toBe(8);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it("handles scripts/deploy-mac.sh --help, missing args, and quoted remote heredoc safely", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const scriptPath = path.join(repoRoot, "scripts/deploy-mac.sh");

    const help = spawnSync("bash", [scriptPath, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: deploy-mac.sh");

    for (const flag of [
      "--host",
      "--target",
      "--local-dir",
      "--remote-dir",
      "--exclude",
      "--build-cmd",
      "--fk",
    ]) {
      const missing = spawnSync("bash", [scriptPath, flag], { encoding: "utf8" });
      expect(missing.status).toBe(2);
      expect(missing.stderr).toContain(`${flag} requires a value`);
      expect(missing.stderr).not.toContain("shift count");
    }

    // Verify BUILD_CMD variables are emitted verbatim without local expansion.
    const tmp = makeTempDir("pf-deploy-mac-");
    const fakeFk = path.join(tmp, "fake-fk.sh");
    fs.writeFileSync(fakeFk, "#!/usr/bin/env bash\nprintf 'ARGS:%s\\n' \"$*\"\ncat\n", {
      mode: 0o755,
    });
    const localDir = path.join(tmp, "src");
    fs.mkdirSync(localDir);
    const run = spawnSync(
      "bash",
      [
        scriptPath,
        "--host",
        "mac",
        "--remote-dir",
        "/tmp/app",
        "--local-dir",
        localDir,
        "--skip-sync",
        "--fk",
        fakeFk,
        "--build-cmd",
        'echo "$REMOTE_ONLY_VAR"',
      ],
      {
        encoding: "utf8",
        env: { ...process.env, REMOTE_ONLY_VAR: "LOCAL_LEAKED" },
      },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('echo "$REMOTE_ONLY_VAR"');
    expect(run.stdout).not.toContain("LOCAL_LEAKED");
  });
});
