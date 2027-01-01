import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createProviderRetryExtension,
  createTarGzArchive,
  createTasksExtension,
  formatRemoteCommand,
  isNonRetryableQuotaError,
  loadDaemonConfig,
  parseRetryAfterMs,
  posixShellQuote,
  startPitchforkDaemon,
  syncArchiveToHost,
  wrapScriptCommand,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  HostExecResult,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import {
  CORE_SUPERVISOR_EAGER_MCP_TOOLS,
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchPage, pagesTransport } from "../src/pages-api.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-audit-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeControllableProvider(
  id: string,
  hooks?: {
    onSendTurn?: (input: TurnInput, signal: AbortSignal | undefined) => Promise<string | undefined>;
  },
): ProviderAdapter {
  let n = 0;
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
      supportsToolFreeReflection: true,
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "full"],
      reasoningLevels: ["low", "high"],
    }),
    health: async (): Promise<HealthStatus> => ({ status: "ready", version: "1.0" }),
    listModels: async (): Promise<readonly ModelInfo[]> => [
      { id: "m1", label: "M1", isDefault: true },
    ],
    startSegment: async (cfg: SegmentConfig): Promise<ActiveSegment> => ({
      segmentId: cfg.segmentId,
      ownerId: cfg.ownerId,
      provider: id,
      nativeSessionId: `s_${++n}`,
      restorable: true,
    }),
    resumeSegment: async (seg: SegmentRecord): Promise<ActiveSegment> => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      restorable: true,
    }),
    sendTurn: async function* (
      _seg: ActiveSegment,
      input: TurnInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      const text = hooks?.onSendTurn ? await hooks.onSendTurn(input, input.signal) : input.text;
      yield { kind: "turn_completed", status: "completed", finalText: text ?? "ok" };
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

describe("Item #2: tasks.ts graceful shutdown", () => {
  it("awaits in-flight dispatchTaskBatchToOwner and guards closed DB without errors", async () => {
    const dir = makeTempDir("fk-tasks-shutdown-");
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(makeControllableProvider("codex"));
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex", defaultCwd: dir }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const extensions = new ExtensionHost({ runtime, mcp, dataDir: dir });
    await extensions.register(createTasksExtension());

    let releaseSend!: () => void;
    let sendStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });
    const sendPromise = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });

    const sendSpy = vi.spyOn(runtime, "sendMainMessage").mockImplementation(async () => {
      sendStarted();
      await sendPromise;
      return {
        entryId: "ent_mock",
        seq: 1,
        turnId: "trn_mock",
        status: "completed",
      } as never;
    });

    const created = await extensions.runCommand("tasks", "tasks", [
      "add",
      "--title",
      "Shutdown race task",
      "--owner",
      "main",
    ]);
    expect(created.ok).toBe(true);
    const listRes = await extensions.runCommand("tasks", "tasks", ["list"]);
    const taskId = String((listRes.data as { tasks: Array<{ id: string }> }).tasks[0]!.id);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const actionRes = await extensions.invokeAction("tasks", "run_now", { id: taskId });
      expect(actionRes.ok).toBe(true);
      await startedPromise;

      let stopFinished = false;
      const stopPromise = extensions.stopAll().then(() => {
        stopFinished = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(stopFinished).toBe(false);

      releaseSend();
      await stopPromise;
      store.close();
      await new Promise((r) => setTimeout(r, 30));

      expect(unhandled).toEqual([]);
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("Item #2: POST /api/v1/daemon/restart & daemon_restart MCP tool", () => {
  it("returns 202 immediately, waits for active turn to become idle, then triggers onRestart once", async () => {
    const dir = makeTempDir("fk-daemon-restart-");
    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const providers = new ProviderRegistry();
    providers.register(
      makeControllableProvider("codex", {
        onSendTurn: async () => {
          turnStarted();
          await turnGate;
          return "done";
        },
      }),
    );

    const restarts: Array<{ whenIdle: boolean; waitForWorkers: boolean; delayMs: number }> = [];
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "restart-tok",
        defaultProvider: "codex",
      }),
      providers,
      restartPollIntervalMs: 20,
      onRestart: (info) => {
        restarts.push(info);
      },
    });

    try {
      const turnPromise = daemon.runtime.sendMainMessage("hold turn open");
      await startedPromise;

      const res = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers: {
          Authorization: "Bearer restart-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ whenIdle: true, waitForWorkers: true, delayMs: 40 }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["accepted"]).toBe(true);
      expect(body["status"]).toBe("scheduled");

      const dupRes = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers: {
          Authorization: "Bearer restart-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ whenIdle: true }),
      });
      expect(dupRes.status).toBe(202);
      expect(((await dupRes.json()) as Record<string, unknown>)["status"]).toBe(
        "already_scheduled",
      );

      // Must NOT restart while turn is still active.
      await new Promise((r) => setTimeout(r, 80));
      expect(restarts).toHaveLength(0);

      // Complete turn -> restart fires after delayMs.
      releaseTurn();
      await turnPromise;
      const deadline = Date.now() + 2000;
      while (restarts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(restarts).toEqual([{ whenIdle: true, waitForWorkers: true, delayMs: 40 }]);

      // Verify daemon_restart, host_sync, and topics_upsert MCP tools are registered as supervisorOnly.
      const mainToken = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const toolsResp = await daemon.mcp.handleRequest(mainToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const tools = (toolsResp.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(tools).toContain("daemon_restart");
      expect(tools).toContain("host_sync");
      expect(tools).toContain("topics_upsert");
      expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).toContain("topics_upsert");
      daemon.runtime.tokens.revokeToken(mainToken);
    } finally {
      await daemon.close();
    }
  });

  it("does not stall graceful restart on parked ready_to_land non-interactive workers", async () => {
    const dir = makeTempDir("fk-daemon-restart-parked-");
    const providers = new ProviderRegistry();
    providers.register(makeControllableProvider("codex"));

    const restarts: Array<{ whenIdle: boolean; waitForWorkers: boolean; delayMs: number }> = [];
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "restart-tok",
        defaultProvider: "codex",
      }),
      providers,
      restartPollIntervalMs: 20,
      onRestart: (info) => {
        restarts.push(info);
      },
    });

    try {
      // Seed a non-interactive worker parked in ready_to_land (no turn running).
      const parked = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#1",
        title: "Parked reflection worker",
        goal: "Reflect on ledger",
        role: "worker",
        wikiCommit: "abc123",
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/test-parked.jsonl",
        wakeTier: "batched",
        origin: "automation",
      });
      daemon.runtime.store.ledger.updateThread(parked.id, { status: "ready_to_land" });
      expect(daemon.runtime.store.ledger.countActiveThreads()).toBeGreaterThan(0);

      const res = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers: {
          Authorization: "Bearer restart-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ whenIdle: true, waitForWorkers: true, delayMs: 25 }),
      });
      expect(res.status).toBe(202);
      const deadline = Date.now() + 2000;
      while (restarts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(restarts).toEqual([{ whenIdle: true, waitForWorkers: true, delayMs: 25 }]);
    } finally {
      await daemon.close();
    }
  });

  it("still waits for genuinely active workers when waitForWorkers=true", async () => {
    const dir = makeTempDir("fk-daemon-restart-active-worker-");
    const providers = new ProviderRegistry();
    providers.register(makeControllableProvider("codex"));

    const restarts: Array<{ whenIdle: boolean; waitForWorkers: boolean; delayMs: number }> = [];
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "restart-tok",
        defaultProvider: "codex",
      }),
      providers,
      restartPollIntervalMs: 20,
      onRestart: (info) => {
        restarts.push(info);
      },
    });

    try {
      const activeWorker = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#2",
        title: "Active worker",
        goal: "Run checks",
        role: "worker",
        wikiCommit: "abc123",
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/test-active.jsonl",
        wakeTier: "urgent",
        origin: "supervisor",
      });

      const res = await fetch(`${daemon.baseUrl}/api/v1/daemon/restart`, {
        method: "POST",
        headers: {
          Authorization: "Bearer restart-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ whenIdle: true, waitForWorkers: true, delayMs: 25 }),
      });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 100));
      expect(restarts).toHaveLength(0);

      daemon.runtime.store.ledger.updateThread(activeWorker.id, { status: "ready_to_land" });
      const deadline = Date.now() + 2000;
      while (restarts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(restarts).toEqual([{ whenIdle: true, waitForWorkers: true, delayMs: 25 }]);
    } finally {
      await daemon.close();
    }
  });
});

describe("Item #3: fk host exec quoting & fk host sync", () => {
  it("quotes multi-arg commands safely and preserves single-arg shell strings", () => {
    expect(posixShellQuote("simple")).toBe("simple");
    expect(posixShellQuote("hello world")).toBe("'hello world'");
    expect(posixShellQuote("it's")).toBe("'it'\\''s'");
    expect(formatRemoteCommand(["echo 'hi there'"])).toBe("echo 'hi there'");
    expect(formatRemoteCommand(["bash", "-lc", 'echo "hi there"'])).toBe(
      `bash -lc 'echo "hi there"'`,
    );
    const wrapped = wrapScriptCommand("echo line1\necho 'line 2'");
    expect(wrapped).toContain("exec /bin/sh <<'__PITCHFORK_SCRIPT_");
    expect(wrapped).toContain("echo 'line 2'");
  });

  it("rejects SHA-256 mismatches cleanly without extracting", async () => {
    const src = makeTempDir("fk-sync-bad-src-");
    fs.writeFileSync(path.join(src, "file.txt"), "hello world", "utf8");
    const archive = await createTarGzArchive(src);
    try {
      await expect(
        syncArchiveToHost(
          async () => ({
            host: "fake",
            ok: true,
            exitCode: 0,
            stdout: "",
            stderr: "",
            truncated: false,
            durationMs: 1,
          }),
          "fake",
          {
            archiveBuffer: archive.buffer,
            remoteDir: "/tmp/unused",
            expectedSha256: "0".repeat(64),
          },
        ),
      ).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      fs.rmSync(path.dirname(archive.archivePath), { recursive: true, force: true });
    }
  });

  it("preserves quotes over fk host exec, runs --script, and syncs directories with excludes & multi-chunk SHA-256 over fk-runner", async () => {
    const dir = makeTempDir("fk-host-sync-e2e-");
    const localSrc = makeTempDir("fk-sync-src-");
    const remoteDst = path.join(makeTempDir("fk-sync-dst-"), "nested", "app");
    fs.mkdirSync(path.join(localSrc, "src"), { recursive: true });
    fs.mkdirSync(path.join(localSrc, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(localSrc, "dist"), { recursive: true });
    const bigPayload = crypto.randomBytes(6000).toString("hex"); // > 12 KB so chunkBytes=2048 forces multiple chunks
    fs.writeFileSync(path.join(localSrc, "src", "index.txt"), `payload:${bigPayload}`, "utf8");
    fs.writeFileSync(path.join(localSrc, "node_modules", "pkg", "skip.js"), "skip", "utf8");
    fs.writeFileSync(path.join(localSrc, "dist", "skip.js"), "skip", "utf8");

    const providers = new ProviderRegistry();
    providers.register(makeControllableProvider("codex"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "sync-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
    });

    const here = path.dirname(fileURLToPath(import.meta.url));
    const runnerBin = path.resolve(here, "..", "dist", "runner-bin.js");
    const cliBin = path.resolve(here, "..", "dist", "cli.js");
    const wsUrl = `${daemon.baseUrl.replace(/^http/, "ws")}/hosts/ws`;

    const runner = spawn(
      process.execPath,
      [runnerBin, "--host", "workstation", "--shell-only", "--connect", wsUrl, "--once"],
      {
        env: { ...process.env, PITCHFORK_API_TOKEN: "sync-tok" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    try {
      // Wait for runner to connect.
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const res = await fetch(`${daemon.baseUrl}/api/v1/hosts`, {
          headers: { Authorization: "Bearer sync-tok" },
        });
        const data = (await res.json()) as { live: Array<{ hostName: string }> };
        if (data.live.some((h) => h.hostName === "workstation")) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // 1. Multi-arg quote preservation via `fk host exec workstation -- sh -lc 'echo "hi there"'`
      const execOut = await execFileAsync(
        process.execPath,
        [
          cliBin,
          "host",
          "exec",
          "workstation",
          "--url",
          daemon.baseUrl,
          "--token",
          "sync-tok",
          "--",
          "sh",
          "-lc",
          'echo "hi there"',
        ],
        { encoding: "utf8" },
      );
      expect(execOut.stdout.trim()).toBe("hi there");

      // 2. Multi-line --script execution
      const scriptFile = path.join(dir, "remote.sh");
      fs.writeFileSync(scriptFile, "echo 'alpha beta'\necho \"gamma $HOME\" | cut -d' ' -f1\n");
      const scriptOut = await execFileAsync(
        process.execPath,
        [
          cliBin,
          "host",
          "exec",
          "workstation",
          "--url",
          daemon.baseUrl,
          "--token",
          "sync-tok",
          "--script",
          scriptFile,
        ],
        { encoding: "utf8" },
      );
      expect(scriptOut.stdout.trim()).toBe("alpha beta\ngamma");

      // 3. Multi-chunk REST sync verifying chunking & SHA-256
      const archive = await createTarGzArchive(localSrc, ["node_modules", "dist"]);
      try {
        const syncRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/workstation/sync`, {
          method: "POST",
          headers: {
            Authorization: "Bearer sync-tok",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            archiveBase64: archive.buffer.toString("base64"),
            expectedSha256: archive.sha256,
            remoteDir: remoteDst,
            chunkBytes: 2048,
          }),
        });
        expect(syncRes.status).toBe(200);
        const syncJson = (await syncRes.json()) as {
          ok: boolean;
          chunks: number;
          sha256: string;
        };
        expect(syncJson.ok).toBe(true);
        expect(syncJson.chunks).toBeGreaterThan(1);
        expect(syncJson.sha256).toBe(archive.sha256);
      } finally {
        fs.rmSync(path.dirname(archive.archivePath), { recursive: true, force: true });
      }

      expect(fs.readFileSync(path.join(remoteDst, "src", "index.txt"), "utf8")).toBe(
        `payload:${bigPayload}`,
      );
      expect(fs.existsSync(path.join(remoteDst, "node_modules"))).toBe(false);
      expect(fs.existsSync(path.join(remoteDst, "dist"))).toBe(false);

      // 4. `fk host sync` CLI with --exclude
      const remoteDst2 = path.join(makeTempDir("fk-sync-cli-"), "out");
      const cliSyncOut = await execFileAsync(
        process.execPath,
        [
          cliBin,
          "host",
          "sync",
          "workstation",
          localSrc,
          remoteDst2,
          "--url",
          daemon.baseUrl,
          "--token",
          "sync-tok",
          "--exclude",
          "node_modules",
          "--exclude",
          "dist",
          "--json",
        ],
        { encoding: "utf8" },
      );
      const cliSyncJson = JSON.parse(cliSyncOut.stdout) as { ok: boolean };
      expect(cliSyncJson.ok).toBe(true);
      expect(fs.readFileSync(path.join(remoteDst2, "src", "index.txt"), "utf8")).toBe(
        `payload:${bigPayload}`,
      );
      expect(fs.existsSync(path.join(remoteDst2, "node_modules"))).toBe(false);
    } finally {
      runner.kill("SIGTERM");
      await daemon.close();
    }
  });
});

describe("Item #7: provider-retry quota skipping & pages_edit aliases", () => {
  it("skips multi-hour/quota-exhausted errors while retrying transient 429/503 overloads", async () => {
    expect(parseRetryAfterMs("Resets in 3h22m15s")).toBe((3 * 3600 + 22 * 60 + 15) * 1000);
    expect(isNonRetryableQuotaError("Third-party quota reached... Resets in 3h22m15s")).toBe(true);
    expect(isNonRetryableQuotaError("usage limit exceeded")).toBe(true);
    expect(isNonRetryableQuotaError("Rate limit resets in 10m")).toBe(true);
    expect(isNonRetryableQuotaError("HTTP 429 rate limit, retry after 15s")).toBe(false);
    expect(isNonRetryableQuotaError("503 Service Unavailable - overloaded")).toBe(false);

    const dir = makeTempDir("fk-retry-test-");
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(makeControllableProvider("codex"));
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex", defaultCwd: dir }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const extensions = new ExtensionHost({ runtime, mcp, dataDir: dir });
    await extensions.register(createProviderRetryExtension());

    try {
      const hookEntry = runtime.hooks.entries("turn.after_finish")[0];
      expect(hookEntry).toBeDefined();
      const quotaRes = await hookEntry!.handler({
        ownerId: "main",
        provider: "codex",
        turnId: "trn_1" as never,
        status: "failed",
        attemptNumber: 1,
        errorCategory: "rate_limit",
        error: "Third-party quota reached... Resets in 3h22m15s",
      });
      expect(quotaRes).toBeUndefined();

      const overloadRes = await hookEntry!.handler({
        ownerId: "main",
        provider: "codex",
        turnId: "trn_2" as never,
        status: "failed",
        attemptNumber: 1,
        errorCategory: "transient",
        error: "503 Service Unavailable - overloaded",
      });
      expect(overloadRes).toMatchObject({ action: "retry" });

      const short429Res = await hookEntry!.handler({
        ownerId: "main",
        provider: "codex",
        turnId: "trn_3" as never,
        status: "failed",
        attemptNumber: 1,
        errorCategory: "rate_limit",
        error: "HTTP 429 too many requests, retry after 10s",
      });
      expect(short429Res).toMatchObject({ action: "retry", delayMs: 10_000 });
    } finally {
      await extensions.stopAll();
      store.close();
    }
  });

  it("accepts target/replacement, oldText/newText, and old_text/new_text in pages_edit", async () => {
    const send = vi.fn(async () => ({}));
    const client = pagesTransport(send);

    await dispatchPage(
      client,
      "pagesEdit",
      {
        id: "pg_1",
        expected_rev: "rev1",
        edits: [
          { target: "a", replacement: "b" },
          { oldText: "c", newText: "d" },
          { old_text: "e", new_text: "" },
        ],
      },
      true,
    );
    expect(send).toHaveBeenCalledWith("pagesEdit", {
      id: "pg_1",
      expectedRev: "rev1",
      edits: [
        { target: "a", replacement: "b" },
        { target: "c", replacement: "d" },
        { target: "e", replacement: "" },
      ],
    });

    expect(() =>
      dispatchPage(
        client,
        "pagesEdit",
        {
          id: "pg_1",
          expected_rev: "rev1",
          edits: [{ oldText: "a", replacement: "b" }],
        },
        true,
      ),
    ).toThrow(/Invalid edits/);
  });
});
