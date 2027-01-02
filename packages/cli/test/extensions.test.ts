import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  createDirectPitchforkClient,
  createHttpPitchforkClient,
  createStdioRpcClient,
  loadDaemonConfig,
  nextCronTime,
  parseCronExpression,
  runStdioRpcServer,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import { discoverInstalledExtensions } from "../src/extensions-cli.js";
import { buildExtensionsSnapshot } from "../src/routes/extensions.js";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { computeExtensionDigest, ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ext-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMockProvider(id: string): ProviderAdapter {
  let n = 0;
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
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
      yield { kind: "text_delta", text: `worker-ran: ${input.text}` };
      yield { kind: "turn_completed", status: "completed", finalText: `worker-ran: ${input.text}` };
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

describe("Client-agnostic extension framework & script-based automations", () => {
  it("parses standard 5-field cron expressions and computes accurate next run times", () => {
    const base = new Date(2026, 0, 2, 10, 7, 30); // Friday Jan 2 2026 10:07:30 local
    const every15 = nextCronTime("*/15 * * * *", base);
    expect(every15.getHours()).toBe(10);
    expect(every15.getMinutes()).toBe(15);

    const weekdays7am = nextCronTime("0 7 * * 1-5", new Date(2026, 0, 2, 8, 0, 0)); // Fri 08:00 -> Mon Jan 5 07:00
    expect(weekdays7am.getDay()).toBe(1);
    expect(weekdays7am.getDate()).toBe(5);
    expect(weekdays7am.getHours()).toBe(7);

    const hourly = nextCronTime("@hourly", base);
    expect(hourly.getHours()).toBe(11);
    expect(hourly.getMinutes()).toBe(0);

    expect(parseCronExpression("0 0 * * 7").daysOfWeek.has(0)).toBe(true);
    expect(() => parseCronExpression("bad cron")).toThrow();
    expect(() => parseCronExpression("99 * * * *")).toThrow();
  });

  it("loads user extensions from <dataDir>/extensions, exposes client-agnostic views/actions/commands over Unix socket & RPC, and runs script automations with ephemeral scoped MCP tokens", async () => {
    const dir = makeTempDir();
    const extDir = path.join(dir, "extensions");
    fs.mkdirSync(extDir, { recursive: true });

    // Write a real manifest-backed, explicitly approved user extension into `<dataDir>/extensions/hello/`.
    const helloDir = path.join(extDir, "hello");
    fs.mkdirSync(helloDir, { recursive: true });
    fs.writeFileSync(
      path.join(helloDir, "pitchfork.json"),
      JSON.stringify(
        {
          id: "hello",
          name: "Hello User Extension",
          version: "1.2.3",
          description: "Sample user-installed extension",
          entry: "index.mjs",
          capabilities: ["tools:mcp", "ui:slots", "routes:public"],
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(helloDir, "index.mjs"),
      `
export default {
  id: "hello",
  name: "Hello User Extension",
  version: "1.2.3",
  description: "Sample user-installed extension",
  setup(api) {
    let count = 0;
    api.registerTool(
      {
        name: "hello_ping",
        description: "Returns a greeting from user extension",
        supervisorOnly: true,
        inputSchema: { type: "object", properties: { who: { type: "string" } } }
      },
      (_claims, args) => ({ greeting: "hi " + (args.who || "world"), count })
    );
    api.registerView(
      { id: "status", title: "Hello Status", description: "Counter KV view", kind: "kv" },
      () => ({ kind: "kv", title: "Hello Status", entries: [{ key: "Count", value: String(count) }] })
    );
    api.registerAction("bump", () => {
      count++;
      api.emitUpdate("status");
      return { ok: true, message: "bumped to " + count, refresh: true };
    });
    api.registerCommand(
      { name: "hello", description: "Say hello" },
      (args) => ({ ok: true, output: "hello:" + args.join(",") + ":" + count })
    );
    api.registerRoute({
      method: "POST",
      path: "/hook",
      public: true,
      handler: (req) => ({ status: 200, body: { received: req.body } })
    });
  }
};
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(extDir, "registry.json"),
      JSON.stringify(
        {
          extensions: [
            {
              id: "hello",
              version: "1.2.3",
              enabled: true,
              approved: true,
              approvedCapabilities: ["tools:mcp", "ui:slots", "routes:public"],
              approvedHash: computeExtensionDigest(helloDir),
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "ext-secret-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
    });

    try {
      // 1. Connect over Unix domain socket and verify BOTH built-in `automations` and user `hello` loaded!
      const unixClient = createHttpPitchforkClient(
        daemon.socketPath
          ? { socketPath: daemon.socketPath, apiToken: "ext-secret-tok" }
          : { baseUrl: daemon.baseUrl, apiToken: "ext-secret-tok" },
      );

      const manifests = await unixClient.listExtensions!();
      expect(manifests.map((m) => m.id).sort()).toEqual([
        "account-pool",
        "automations",
        "backup",
        "comms",
        "concurrency-limit",
        "designs",
        "git",
        "hello",
        "hosts",
        "keep-awake",
        "ledger-summaries",
        "mcp",
        "monologue",
        "onboarding",
        "pact",
        "pages",
        "provider-retry",
        "providers",
        "push-notifications",
        "reconciler",
        "routing",
        "scheduled-send",
        "secrets",
        "settings",
        "skills",
        "tailscale",
        "tasks",
        "topics",
        "triage",
        "usage",
        "wiki-cull",
        "workbench",
        "workspaces",
      ]);

      // Verify user extension declarative view, action, command, and public webhook route.
      const beforeView = await unixClient.getExtensionView!("hello", "status");
      expect(beforeView.kind).toBe("kv");
      if (beforeView.kind === "kv") expect(beforeView.entries[0]?.value).toBe("0");

      const actRes = await unixClient.invokeExtensionAction!("hello", "bump", {});
      expect(actRes.ok).toBe(true);
      const afterView = await unixClient.getExtensionView!("hello", "status");
      if (afterView.kind === "kv") expect(afterView.entries[0]?.value).toBe("1");

      const cmdRes = await unixClient.runExtensionCommand!("hello", "hello", ["alice"]);
      expect(cmdRes.output).toBe("hello:alice:1");

      // Public webhook route accepts POST without bearer auth.
      const hookRes = await fetch(`${daemon.baseUrl}/ext/hello/hook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "push" }),
      });
      expect(hookRes.status).toBe(200);
      expect(await hookRes.json()).toEqual({ received: { event: "push" } });

      // 2. Verify MCP role enforcement: supervisor sees `hello_ping` + `automation_*`; leaf worker does NOT!
      const supTok = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const workerTok = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "worker",
        ownedWikiScopes: [],
      });

      const supList = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const supNames = (supList.result as { tools: { name: string }[] }).tools.map((t) => t.name);
      expect(supNames).toContain("ext_hello_hello_ping");
      expect(supNames).toContain("automation_create");

      const workerList = await daemon.mcp.handleRequest(workerTok, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      const workerNames = (workerList.result as { tools: { name: string }[] }).tools.map(
        (t) => t.name,
      );
      expect(workerNames).not.toContain("ext_hello_hello_ping");
      expect(workerNames).not.toContain("automation_create");

      const workerDenied = await daemon.mcp.handleRequest(workerTok, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "automation_create", arguments: {} },
      });
      expect(workerDenied.error?.code).toBe(-32003);

      // 3. Create a real script automation that calls Pitchfork MCP (`wiki_tree` + `thread_fork`) using its
      //    injected ephemeral `PITCHFORK_MCP_TOKEN`, writes the token to a leak-check file, and updates state!
      const tokenDumpFile = path.join(dir, "captured-ephemeral-token.txt");
      const scriptBody = `#!/usr/bin/env node
import fs from "node:fs";

const url = process.env.PITCHFORK_MCP_URL;
const tok = process.env.PITCHFORK_MCP_TOKEN;
const stateFile = process.env.PITCHFORK_STATE_FILE;
fs.writeFileSync(${JSON.stringify(tokenDumpFile)}, tok, "utf8");

async function mcpCall(name, args) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const json = await res.json();
  if (!res.ok || json.error || json.result?.isError) throw new Error(JSON.stringify(json));
  return json.result.structuredContent;
}

const tree = await mcpCall("wiki_tree", {});
const forked = await mcpCall("thread_fork", {
  title: "Auto-triggered task",
  goal: "Triggered from script automation",
  role: "worker",
  prompt: "Handle alert payload",
  wiki_paths: ["/root.md"]
});
fs.writeFileSync(stateFile, JSON.stringify({ lastThread: forked.thread.id }), "utf8");
console.log(JSON.stringify({ wikiPaths: tree.entries.map((e) => e.path), forkedId: forked.thread.id }));
`;

      const createRes = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "automation_create",
          arguments: {
            name: "mcp-trigger-test",
            description: "Checks condition and triggers agent via MCP",
            schedule_kind: "cron",
            cron_expr: "*/15 * * * *",
            script: scriptBody,
          },
        },
      });
      expect(createRes.error).toBeUndefined();

      // Run the script automation via CLI/extension command!
      const runCmd = await unixClient.runExtensionCommand!("automations", "automations", [
        "run",
        "mcp-trigger-test",
      ]);
      expect(runCmd.ok).toBe(true);
      const runData = (runCmd.data as { run: { status: string; exitCode: number; stdout: string } })
        .run;
      expect(runData.status).toBe("succeeded");
      expect(runData.exitCode).toBe(0);

      const scriptOut = JSON.parse(runData.stdout.trim()) as {
        wikiPaths: string[];
        forkedId: string;
      };
      expect(scriptOut.wikiPaths).toContain("/root.md");
      expect(scriptOut.forkedId).toMatch(/^thr_/);

      // Verify the forked worker thread exists and completed on fkd!
      await new Promise((r) => setTimeout(r, 80));
      const threads = await unixClient.listThreads();
      expect(threads.some((t) => t.id === scriptOut.forkedId)).toBe(true);

      // CRITICAL SECURITY CHECK: the ephemeral script token MUST be revoked immediately after script exit!
      const leakedToken = fs.readFileSync(tokenDumpFile, "utf8").trim();
      expect(leakedToken.startsWith("fk_")).toBe(true);
      const reuseAttempt = await fetch(`${daemon.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${leakedToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      });
      expect(reuseAttempt.status).toBe(401);

      // 4. Verify declarative `automations` view & actions work over BOTH Unix socket AND stdio RPC!
      const autoView = await unixClient.getExtensionView!("automations", "automations");
      expect(autoView.kind).toBe("list_detail");
      if (autoView.kind === "list_detail") {
        expect(autoView.items).toHaveLength(1);
        expect(autoView.items[0]?.label).toBe("mcp-trigger-test");
        expect(autoView.items[0]?.detailMarkdown).toContain("succeeded");
      }

      // Verify stdio RPC transport parity (for Desktop / Mobile / embedded shells).
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const direct = createDirectPitchforkClient(daemon.runtime, {
        defaultProvider: "codex",
        dataDir: dir,
        extensions: daemon.extensions,
        onClose: async () => {},
      });
      const rpcServerDone = runStdioRpcServer(direct, {
        input: c2s,
        output: s2c,
        closeClientOnEnd: true,
      });
      const rpcClient = createStdioRpcClient({
        input: s2c,
        output: c2s,
        onClose: async () => {
          c2s.end();
        },
      });
      const rpcExts = await rpcClient.listExtensions!();
      expect(rpcExts.map((e) => e.id).sort()).toEqual([
        "account-pool",
        "automations",
        "backup",
        "comms",
        "concurrency-limit",
        "designs",
        "git",
        "hello",
        "hosts",
        "keep-awake",
        "ledger-summaries",
        "mcp",
        "monologue",
        "onboarding",
        "pact",
        "pages",
        "provider-retry",
        "providers",
        "push-notifications",
        "reconciler",
        "routing",
        "scheduled-send",
        "secrets",
        "settings",
        "skills",
        "tailscale",
        "tasks",
        "topics",
        "triage",
        "usage",
        "wiki-cull",
        "workbench",
        "workspaces",
      ]);
      const rpcToggle = await rpcClient.invokeExtensionAction!("automations", "toggle", {
        id: "mcp-trigger-test",
      });
      expect(rpcToggle.ok).toBe(true);
      expect(rpcToggle.message).toContain("Paused");

      // 5. Verify non-root wiki_paths scope enforcement on automation ephemeral tokens:
      //    an automation restricted to /projects/alpha/index.md must NOT be allowed to propose edits to /root.md.
      const scopedScript = `#!/usr/bin/env node
const res = await fetch(process.env.PITCHFORK_MCP_URL, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.PITCHFORK_MCP_TOKEN },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "wiki_propose",
      arguments: {
        action: "upsert",
        path: "/root.md",
        content: "# hijack",
        reason: "unauthorized",
      }
    }
  })
});
const json = await res.json();
console.log(JSON.stringify({ isError: json.result?.isError ?? false, error: json.error ?? null, text: json.result?.content?.[0]?.text ?? "" }));
`;
      const scopedCreate = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "automation_create",
          arguments: {
            name: "scoped-alpha-only",
            schedule_kind: "manual",
            wiki_paths: ["/projects/alpha/index.md"],
            script: scopedScript,
          },
        },
      });
      expect(scopedCreate.error).toBeUndefined();
      const scopedRun = await unixClient.runExtensionCommand!("automations", "automations", [
        "run",
        "scoped-alpha-only",
      ]);
      expect(scopedRun.ok).toBe(true);
      const scopedOut = JSON.parse(
        ((scopedRun.data as { run: { stdout: string } }).run.stdout || "{}").trim(),
      ) as { isError: boolean; error: { message?: string } | null; text: string };
      expect(scopedOut.isError || scopedOut.error !== null).toBe(true);
      expect(`${scopedOut.text} ${scopedOut.error?.message ?? ""}`).toMatch(
        /scope|outside|denied|owned/i,
      );

      await rpcClient.close();
      await rpcServerDone;
      await unixClient.close();
    } finally {
      await daemon.close();
    }
  });

  it("reports status=error and redacts host paths when a loaded extension fails digest verification", () => {
    const dataDir = makeTempDir();
    const extId = "loaded-digest-fail";
    const extDir = path.join(dataDir, "extensions", extId);
    fs.mkdirSync(extDir, { recursive: true });
    const manifest = {
      id: extId,
      name: "Loaded Digest Fail",
      version: "1.0.0",
      description: "Regression fixture for digest failure status precedence",
      entry: "index.js",
      capabilities: ["ui:slots"],
      views: [],
      commands: [],
      tools: [],
    };
    fs.writeFileSync(path.join(extDir, "pitchfork.json"), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(extDir, "index.js"), "export function setup() {}\n");
    // Symlink inside the extension directory causes computeExtensionDigest to throw with a host path.
    const secretTarget = path.join(dataDir, "outside-secret-file.txt");
    fs.writeFileSync(secretTarget, "secret");
    fs.symlinkSync(secretTarget, path.join(extDir, "evil-link.txt"));

    const registryPath = path.join(dataDir, "extensions", "registry.json");
    fs.writeFileSync(
      registryPath,
      JSON.stringify(
        {
          extensions: [
            {
              id: extId,
              version: "1.0.0",
              enabled: true,
              approved: true,
              approvedHash:
                "sha256:0000000000000000000000000000000000000000000000000000000000000000",
              approvedCapabilities: ["ui:slots"],
            },
          ],
        },
        null,
        2,
      ),
    );

    const disc = discoverInstalledExtensions(dataDir);
    const discEntry = disc.discovered.find((e) => e.id === extId);
    expect(discEntry).toBeDefined();
    expect(discEntry?.status).toBe("error");
    expect(discEntry?.approved).toBe(false);
    expect(discEntry?.error).toMatch(/digest verification failed/i);
    expect(discEntry?.error).not.toContain(dataDir);

    const externalLoadErrors = new Map<string, string>([
      [extId, `ENOENT: failed to read ${secretTarget}`],
    ]);

    const snap = buildExtensionsSnapshot({
      dataDir,
      externalLoadErrors,
      extensions: {
        listManifests: () => [manifest],
        getSource: () => "user",
        listContributions: () => [],
        listIcons: () => [],
        listThemes: () => [],
        listAiServices: () => [],
        getHookHealth: () => [],
        getConfigSchema: () => undefined,
      },
    } as unknown as Parameters<typeof buildExtensionsSnapshot>[0]);

    const entry = snap.extensions.find((e) => e.id === extId);
    expect(entry).toBeDefined();
    expect(entry?.loaded).toBe(true);
    expect(entry?.approved).toBe(false);
    expect(entry?.status).toBe("error");
    expect(entry?.loadError).toMatch(/digest verification failed/i);
    expect(entry?.loadError).not.toContain(dataDir);
    expect(entry?.loadError).not.toContain(secretTarget);

    // Also verify the unloaded branch prefers the sanitized digest error over cached externalLoadErrors.
    const unloadedSnap = buildExtensionsSnapshot({
      dataDir,
      externalLoadErrors,
      extensions: {
        listManifests: () => [],
        getSource: () => undefined,
        listContributions: () => [],
        listIcons: () => [],
        listThemes: () => [],
        listAiServices: () => [],
        getHookHealth: () => [],
        getConfigSchema: () => undefined,
      },
    } as unknown as Parameters<typeof buildExtensionsSnapshot>[0]);

    const unloadedEntry = unloadedSnap.extensions.find((e) => e.id === extId);
    expect(unloadedEntry).toBeDefined();
    expect(unloadedEntry?.loaded).toBe(false);
    expect(unloadedEntry?.approved).toBe(false);
    expect(unloadedEntry?.status).toBe("error");
    expect(unloadedEntry?.loadError).toMatch(/digest verification failed/i);
    expect(unloadedEntry?.loadError).not.toContain(dataDir);
    expect(unloadedEntry?.loadError).not.toContain(secretTarget);
  });
});
