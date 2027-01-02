import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_DAEMON_PORT,
  discoverPairingEndpoints,
  discoverRunningDaemon,
  ensureDaemonRunning,
  loadDaemonConfig,
  startPitchforkDaemon,
  stopDaemon,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { SUPPORTED_HARNESSES } from "../src/setup.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-first-start-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await stopDaemon(dir).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeStatusAdapter(id: string, health: HealthStatus): ProviderAdapter {
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
      supportsResume: false,
      supportsUsage: false,
      permissionModes: ["ask"],
      reasoningLevels: [],
    }),
    health: async () => health,
    listModels: async (): Promise<readonly ModelInfo[]> => [],
    startSegment: async (config: SegmentConfig): Promise<ActiveSegment> => ({
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: id,
      restorable: false,
    }),
    resumeSegment: async (seg: SegmentRecord): Promise<ActiveSegment> => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      restorable: false,
    }),
    sendTurn: async function* (
      _seg: ActiveSegment,
      input: TurnInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    },
    resolveInteraction: async () => {},
    stopSegment: async () => {},
  };
}

async function runCli(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, ...env },
      timeout: 15_000,
    });
    return { stdout: res.stdout, stderr: res.stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

describe("First-start daemon port, fallback, and pairing", () => {
  it("defaults DEFAULT_DAEMON_PORT to 4790 while preserving explicit port overrides", () => {
    expect(DEFAULT_DAEMON_PORT).toBe(4790);
    const dataDir = makeTempDir();
    expect(loadDaemonConfig({ dataDir }).port).toBe(4790);
    expect(loadDaemonConfig({ dataDir, port: 0 }).port).toBe(0);
    expect(loadDaemonConfig({ dataDir, port: 5123 }).port).toBe(5123);
  });

  it("falls back to an ephemeral loopback port on EADDRINUSE during auto-start", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const occupiedPort = (blocker.address() as net.AddressInfo).port;
    const dataDir = makeTempDir();

    let daemon: Awaited<ReturnType<typeof startPitchforkDaemon>> | undefined;
    try {
      daemon = await startPitchforkDaemon({
        config: loadDaemonConfig({
          dataDir,
          host: "127.0.0.1",
          port: occupiedPort,
          defaultProvider: "mock",
        }),
        providers: new ProviderRegistry(),
        fallbackPortOnEaddrinuse: true,
        registerDiscovery: true,
        loadBuiltinExtensions: false,
        loadUserExtensions: false,
      });
      expect(daemon.port).toBeGreaterThan(0);
      expect(daemon.port).not.toBe(occupiedPort);
      const discovered = await discoverRunningDaemon(dataDir);
      expect(discovered?.record.port).toBe(daemon.port);
    } finally {
      await daemon?.close();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("ensureDaemonRunning honors daemon.host and daemon.port from settings.json", async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ daemon: { host: "127.0.0.1", port: 0 } }, null, 2),
      "utf8",
    );
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const freePort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ daemon: { host: "127.0.0.1", port: freePort } }, null, 2),
      "utf8",
    );

    const started = await ensureDaemonRunning({ dataDir, timeoutMs: 8_000 });
    try {
      expect(started.startedByCall).toBe(true);
      expect(started.record.host).toBe("127.0.0.1");
      expect(started.record.port).toBe(freePort);
    } finally {
      await stopDaemon(dataDir);
    }
  });

  it("discoverPairingEndpoints advertises the actual bound port instead of unrelated :4790", async () => {
    const prev = process.env["PITCHFORK_PROXY_PORT"];
    delete process.env["PITCHFORK_PROXY_PORT"];
    try {
      const info = await discoverPairingEndpoints({
        config: { host: "127.0.0.1", port: 0 },
        boundPort: 39677,
      });
      expect(info.transport).toBe("loopback");
      expect(info.url).toBe("http://127.0.0.1:39677");
      expect(info.url).not.toContain(":4790");
    } finally {
      if (prev === undefined) delete process.env["PITCHFORK_PROXY_PORT"];
      else process.env["PITCHFORK_PROXY_PORT"] = prev;
    }
  });
});

describe("Provider health, login metadata, and zero-harness first message", () => {
  it("preserves missing_executable distinctly from needs_login and aligns PROVIDER_LOGIN_META", async () => {
    const dataDir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(
      makeStatusAdapter("claude-code", {
        status: "missing_executable",
        message: "Binary 'claude' not found on PATH.",
      }),
    );
    providers.register(
      makeStatusAdapter("antigravity", {
        status: "auth_required",
        message: "Run `agy login` to authenticate.",
      }),
    );
    providers.register(
      makeStatusAdapter("opencode", {
        status: "needs_login",
        message: "Run `opencode providers login` to configure a provider.",
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "claude-code",
      }),
      providers,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const res = await fetch(`${daemon.baseUrl}/api/v1/providers`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        providers: Array<{ id: string; health: HealthStatus; loginCommand?: string }>;
      };
      const byId = new Map(body.providers.map((p) => [p.id, p]));
      expect(byId.get("claude-code")?.health.status).toBe("missing_executable");
      expect(byId.get("claude-code")?.loginCommand).toBe("claude login");
      expect(byId.get("antigravity")?.health.status).toBe("needs_login");
      expect(byId.get("antigravity")?.loginCommand).toBe("agy login");
      expect(byId.get("opencode")?.health.status).toBe("needs_login");
      expect(byId.get("opencode")?.loginCommand).toBe("opencode providers login");
      expect(byId.has("claude")).toBe(false);

      // setup.ts SUPPORTED_HARNESSES and server PROVIDER_LOGIN_META share the exact same login commands.
      const setupById = new Map(SUPPORTED_HARNESSES.map((h) => [h.id, h.loginCommand]));
      expect(setupById.get("antigravity")).toBe("agy login");
      expect(setupById.get("opencode")).toBe("opencode providers login");
      expect(setupById.get("claude-code")).toBe("claude login");
    } finally {
      await daemon.close();
    }
  });

  it("rejects missing harness with 503 even when Main already has an active busy turn", async () => {
    const dataDir = makeTempDir();
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const slowAdapter: ProviderAdapter = {
      ...makeStatusAdapter("mock", { status: "ready" }),
      sendTurn: async function* (
        _seg: ActiveSegment,
        input: TurnInput,
      ): AsyncIterable<CanonicalEvent> {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await turnGate;
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(slowAdapter);
    providers.register(
      makeStatusAdapter("codex", {
        status: "missing_executable",
        message: "Binary 'codex' not found on PATH",
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const firstPromise = fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Start slow turn" }),
      });
      const deadline = Date.now() + 2_000;
      while (!daemon.runtime.hasActiveTurn("main") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(daemon.runtime.hasActiveTurn("main")).toBe(true);
      const countBefore = daemon.runtime.store.ledger.readTail(20).length;

      const busyRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Try missing provider while busy", provider: "codex" }),
      });
      expect(busyRes.status).toBe(503);
      const busyJson = (await busyRes.json()) as { code?: string; error?: string };
      expect(busyJson.code).toBe("PROVIDER_NOT_INSTALLED");
      expect(daemon.runtime.store.ledger.readTail(20).length).toBe(countBefore);

      releaseTurn();
      const firstRes = await firstPromise;
      expect(firstRes.status).toBe(200);
    } finally {
      releaseTurn();
      await daemon.close();
    }
  });

  it("fails loudly with EADDRINUSE when explicit --port is already occupied", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const occupiedPort = (blocker.address() as net.AddressInfo).port;
    const dataDir = makeTempDir();
    try {
      await expect(
        startPitchforkDaemon({
          config: loadDaemonConfig({
            dataDir,
            host: "127.0.0.1",
            port: occupiedPort,
            defaultProvider: "mock",
          }),
          providers: new ProviderRegistry(),
          registerDiscovery: true,
          loadBuiltinExtensions: false,
          loadUserExtensions: false,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });

      const serveRes = await runCli([
        "serve",
        "--data-dir",
        dataDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(occupiedPort),
      ]);
      expect(serveRes.code).not.toBe(0);
      expect(serveRes.stderr).toMatch(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("returns actionable 503 without persisting an orphaned turn when zero harnesses are installed", async () => {
    const dataDir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(
      makeStatusAdapter("codex", {
        status: "missing_executable",
        message: "Binary 'codex' not found on PATH",
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "codex",
      }),
      providers,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const res = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Hello?" }),
      });
      expect(res.status).toBe(503);
      const json = (await res.json()) as { error: string; code?: string };
      expect(json.code).toBe("NO_HARNESS_FOUND");
      expect(json.error).toContain("Install Claude Code, Codex, or OpenCode");
      expect(json.error).toContain("fk setup");
      expect(daemon.runtime.store.ledger.readTail(10)).toEqual([]);
    } finally {
      await daemon.close();
    }
  });
});

describe("Unified POST /api/v1/inbox/:id/* over attention_items", () => {
  it("handles reply, dismiss, resolve, snooze(409), and approval/secret gates for attention IDs", async () => {
    const dataDir = makeTempDir();
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers: new ProviderRegistry(),
    });
    try {
      const ledger = daemon.runtime.store.ledger;
      const decision = ledger.createAttentionItem({
        kind: "decision",
        source: "main",
        threadId: "main",
        title: "Choose mode",
        body: "Fast or thorough?",
        blocking: true,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;

      // Verify GET /api/v1/inbox returns the attention ID.
      const inboxRes = await fetch(`${daemon.baseUrl}/api/v1/inbox`);
      expect(inboxRes.status).toBe(200);
      const inboxJson = (await inboxRes.json()) as { canonicalItems: Array<{ id: string }> };
      expect(inboxJson.canonicalItems.some((i) => i.id === decision.id)).toBe(true);

      // Snooze returns 409 cleanly for unified attention items.
      const snoozeRes = await fetch(`${daemon.baseUrl}/api/v1/inbox/${decision.id}/snooze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deferredUntil: new Date(Date.now() + 60_000).toISOString() }),
      });
      expect(snoozeRes.status).toBe(409);

      // Reply resolves the attention decision.
      const replyRes = await fetch(`${daemon.baseUrl}/api/v1/inbox/${decision.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Fast" }),
      });
      expect(replyRes.status).toBe(200);
      expect(ledger.getAttentionItem(decision.id)?.status).toBe("answered");

      // Dismiss resolves a notice cleanly.
      const notice = ledger.createAttentionItem({
        kind: "notice",
        source: "main",
        threadId: "main",
        title: "FYI",
        body: "Background complete.",
        blocking: false,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;
      const dismissRes = await fetch(`${daemon.baseUrl}/api/v1/inbox/${notice.id}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(dismissRes.status).toBe(200);
      expect(ledger.getAttentionItem(notice.id)?.status).toBe("acknowledged");

      // Resolve handles a decision cleanly.
      const decision2 = ledger.createAttentionItem({
        kind: "decision",
        source: "main",
        threadId: "main",
        title: "Resolve me",
        body: "Pick later",
        blocking: false,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;
      const resolveRes = await fetch(`${daemon.baseUrl}/api/v1/inbox/${decision2.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(resolveRes.status).toBe(200);
      expect(ledger.getAttentionItem(decision2.id)?.status).toBe("answered");

      // Plain-text reply MUST NOT grant an approval.
      const approval = ledger.createAttentionItem({
        kind: "approval",
        source: "runtime",
        threadId: "main",
        title: "Run rm?",
        body: "Needs explicit decision",
        blocking: true,
        urgent: true,
        createdAt: new Date().toISOString(),
      }).item;
      const badApproval = await fetch(`${daemon.baseUrl}/api/v1/inbox/${approval.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "ok sure" }),
      });
      expect(badApproval.status).toBe(400);
      expect(ledger.getAttentionItem(approval.id)?.status).toBe("open");

      const denyApproval = await fetch(`${daemon.baseUrl}/api/v1/inbox/${approval.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "deny", text: "No" }),
      });
      expect(denyApproval.status).toBe(200);
      expect(ledger.getAttentionItem(approval.id)?.status).toBe("denied");

      // Secret items cannot be fulfilled via plain-text /inbox/:id/reply.
      const secretItem = ledger.createAttentionItem({
        kind: "secret",
        source: "runtime",
        threadId: "main",
        title: "API Key",
        body: "Provide key",
        blocking: true,
        urgent: false,
        secretMeta: { name: "DEMO_API_KEY", injectThreads: false },
        createdAt: new Date().toISOString(),
      }).item;
      const badSecret = await fetch(`${daemon.baseUrl}/api/v1/inbox/${secretItem.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "sk-nope" }),
      });
      expect(badSecret.status).toBe(400);
      expect(ledger.getAttentionItem(secretItem.id)?.status).toBe("open");

      // Legacy inbox_items rows continue to resolve cleanly.
      const legacy = ledger.upsertInboxItem({
        sourceKind: "alert",
        sourceId: "legacy-alert-1",
        sourceVersion: "1",
        ownerId: "main",
        priority: 40,
        wakeTier: "batched",
        replyTier: "brief_update",
        title: "Legacy alert",
        body: "Backward compat check",
        payload: {},
      });
      const legacyDismiss = await fetch(`${daemon.baseUrl}/api/v1/inbox/${legacy.id}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(legacyDismiss.status).toBe(200);
      expect(ledger.getInboxItem(legacy.id)?.status).toBe("dismissed");

      // Incompatible approve/deny actions against decision/notice return 400 and leave item open.
      const strictDecision = ledger.createAttentionItem({
        kind: "decision",
        source: "main",
        threadId: "main",
        title: "Pick strategy",
        body: "A or B?",
        blocking: true,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;
      for (const badAction of ["approve", "deny"]) {
        const res = await fetch(`${daemon.baseUrl}/api/v1/inbox/${strictDecision.id}/reply`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: badAction }),
        });
        expect(res.status).toBe(400);
        expect(ledger.getAttentionItem(strictDecision.id)?.status).toBe("open");
      }

      const strictNotice = ledger.createAttentionItem({
        kind: "notice",
        source: "main",
        threadId: "main",
        title: "Status update",
        body: "FYI",
        blocking: false,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;
      const badNotice = await fetch(`${daemon.baseUrl}/api/v1/inbox/${strictNotice.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      });
      expect(badNotice.status).toBe(400);
      expect(ledger.getAttentionItem(strictNotice.id)?.status).toBe("open");

      // Dismissing an attention item (open or already settled) NEVER discards its attached live thread.
      const liveThread = ledger.createThread({
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "ent_live",
        title: "Live waiting worker",
        goal: "Keep alive on attention dismiss",
        role: "worker",
        status: "ready_to_land",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: path.join(dataDir, "threads", "thr_live_keep.jsonl"),
        createdAt: new Date().toISOString(),
      });
      const attachedNotice = ledger.createAttentionItem({
        kind: "notice",
        source: "worker",
        threadId: liveThread.id,
        title: "Worker check-in",
        body: "Needs glance, do not discard",
        blocking: false,
        urgent: false,
        createdAt: new Date().toISOString(),
      }).item;
      const dismissAttached = await fetch(
        `${daemon.baseUrl}/api/v1/inbox/${attachedNotice.id}/dismiss`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      expect(dismissAttached.status).toBe(200);
      expect(ledger.getAttentionItem(attachedNotice.id)?.status).toBe("acknowledged");
      expect(ledger.getThread(liveThread.id)?.status).toBe("ready_to_land");

      // Re-dismissing the already-settled attention item still leaves the live thread intact.
      const dismissAgain = await fetch(
        `${daemon.baseUrl}/api/v1/inbox/${attachedNotice.id}/dismiss`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      expect(dismissAgain.status).toBe(200);
      expect(ledger.getThread(liveThread.id)?.status).toBe("ready_to_land");
    } finally {
      await daemon.close();
    }
  });
});

describe("CLI parser, alias, help, and sibling binary fixes", () => {
  it("cleans up fk --help and supports fk extensions alias", async () => {
    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("fk setup");
    expect(help.stdout).toContain("fk ext|extensions");
    expect(help.stdout).toContain("pact");
    expect(help.stdout).toContain("fk tui");
    expect(help.stdout).toContain("migrate-frontmatter");
    expect(help.stdout).toContain("--input <json>");
    expect(help.stdout).not.toMatch(/\balerts\b/);
    expect(help.stdout).not.toMatch(/\bmonologue\b/);
    expect(help.stdout).not.toContain("Ctrl+E");

    const dataDir = makeTempDir();
    const extRes = await runCli(["extensions", "list", "--data-dir", dataDir]);
    expect(extRes.code).toBe(0);
    expect(extRes.stdout).toContain("No extensions installed.");
  });

  it("supports fk mcp call with --input '<json>' and positional '<json>'", async () => {
    const dataDir = makeTempDir();
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({ dataDir, host: "127.0.0.1", port: 0, defaultProvider: "mock" }),
      providers: new ProviderRegistry(),
    });
    try {
      const viaInput = await runCli([
        "--url",
        daemon.baseUrl,
        "mcp",
        "call",
        "wiki_read",
        "--input",
        '{"path":"/root.md"}',
      ]);
      expect(viaInput.code).toBe(0);
      expect(viaInput.stdout).toContain("/root.md");

      const viaPositional = await runCli([
        "--url",
        daemon.baseUrl,
        "mcp",
        "call",
        "wiki_read",
        '{"path":"/root.md"}',
      ]);
      expect(viaPositional.code).toBe(0);
      expect(viaPositional.stdout).toContain("/root.md");
    } finally {
      await daemon.close();
    }
  });

  it("preserves --host/--port for fk daemon start and forwards extension flags cleanly", async () => {
    const dataDir = makeTempDir();
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const freePort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const startRes = await runCli([
      "daemon",
      "start",
      "--data-dir",
      dataDir,
      "--host",
      "127.0.0.1",
      "--port",
      String(freePort),
    ]);
    try {
      expect(startRes.code).toBe(0);
      const discovered = await discoverRunningDaemon(dataDir);
      expect(discovered?.record.port).toBe(freePort);

      // Verify --url, --provider, --model, --host are NOT swallowed on dynamic extension commands.
      const routingAdd = await runCli([
        "--url",
        discovered!.record.url,
        "routing",
        "add",
        "demo",
        "--provider",
        "codex",
        "--model",
        "demo",
        "--host",
        "remote",
        "--json",
      ]);
      expect(routingAdd.code).toBe(0);
      const routingList = await runCli([
        "--url",
        discovered!.record.url,
        "routing",
        "list",
        "--json",
      ]);
      expect(routingList.code).toBe(0);
      expect(routingList.stdout).toContain("remote");
      expect(routingList.stdout).toContain("codex");
      expect(routingList.stdout).toContain("demo");

      const mcpExt = await runCli([
        "--url",
        discovered!.record.url,
        "mcp-servers",
        "add",
        "dummy-srv",
        "--url",
        "http://127.0.0.1:1/mcp",
      ]);
      expect(mcpExt.stderr + mcpExt.stdout).not.toMatch(/missing.*--url|url is required/i);
    } finally {
      await stopDaemon(dataDir);
    }
  });

  it("respects --server, leading --url/--token, active host sync, and sibling fk-rex off PATH", async () => {
    const dataDir = makeTempDir();
    const serversFile = path.join(makeTempDir(), "servers.json");
    const syncDir = makeTempDir("pf-sync-");
    fs.writeFileSync(path.join(syncDir, "hello.txt"), "hi", "utf8");
    const apiToken = "leading-flag-token";
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers: new ProviderRegistry(),
    });
    try {
      fs.writeFileSync(
        serversFile,
        JSON.stringify({
          servers: [
            {
              id: "srv1",
              name: "test-srv",
              url: daemon.baseUrl,
              tokenEnv: "TEST_SRV_TOKEN",
            },
          ],
          active: "srv1",
        }),
        "utf8",
      );
      const hostRes = await runCli(["host", "list", "--server", "test-srv"], {
        PITCHFORK_SERVERS_FILE: serversFile,
        TEST_SRV_TOKEN: apiToken,
      });
      expect(hostRes.code).toBe(0);
      expect(hostRes.stdout).toContain("No remote hosts connected.");

      const leadingServerRes = await runCli(["--server", "test-srv", "host", "list"], {
        PITCHFORK_SERVERS_FILE: serversFile,
        TEST_SRV_TOKEN: apiToken,
      });
      expect(leadingServerRes.code).toBe(0);
      expect(leadingServerRes.stdout).toContain("No remote hosts connected.");

      // Leading --url and --token must reach fk host list (proving auth + target URL preserved).
      const leadingUrlHostRes = await runCli(
        ["--url", daemon.baseUrl, "--token", apiToken, "host", "list"],
        { PITCHFORK_SERVERS_FILE: path.join(makeTempDir(), "empty-servers.json") },
      );
      expect(leadingUrlHostRes.code).toBe(0);
      expect(leadingUrlHostRes.stdout).toContain("No remote hosts connected.");

      // Active servers.json profile must be honored by fk host sync (reaches daemon, not "No running fkd daemon found").
      const syncRes = await runCli(["host", "sync", "missing-host", syncDir, "/tmp/dst"], {
        PITCHFORK_SERVERS_FILE: serversFile,
        TEST_SRV_TOKEN: apiToken,
      });
      expect(syncRes.code).not.toBe(0);
      expect(syncRes.stderr).toContain("missing-host");
      expect(syncRes.stderr).not.toContain("No running fkd daemon found");
    } finally {
      await daemon.close();
    }

    // Sibling fk-rex off PATH + leading --url/--token forwarded cleanly.
    const binDir = makeTempDir("pf-bin-");
    const rexName = process.platform === "win32" ? "fk-rex.exe" : "fk-rex";
    fs.writeFileSync(
      path.join(binDir, rexName),
      '#!/bin/sh\necho "SIBLING_REX_OK:$PITCHFORK_API_TOKEN:$*"\nexit 0\n',
      { mode: 0o755 },
    );
    const fkLink = path.join(binDir, "fk");
    fs.symlinkSync(CLI_BIN, fkLink);
    const siblingRes = await execFileAsync(
      process.execPath,
      [fkLink, "--url", "http://127.0.0.1:4999", "--token", "tok-xyz", "--demo"],
      {
        env: { PATH: "/usr/bin:/bin", HOME: makeTempDir() },
        timeout: 10_000,
      },
    );
    expect(siblingRes.stdout).toContain(
      "SIBLING_REX_OK:tok-xyz:--demo --url http://127.0.0.1:4999",
    );
  });
});
