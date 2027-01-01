import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  MAX_EXEC_OUTPUT_BYTES,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  HostExecResult,
  HostsListResult,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-host-exec-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
      yield { kind: "turn_completed", status: "completed", finalText: input.text };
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("Remote shell execution over fk-runner WebSocket", () => {
  it("runs commands via REST, MCP host_exec, and fk host/terminal CLI on a --shell-only runner, enforcing cwd, truncation, timeout kills, and disconnect errors", async () => {
    const dir = makeTempDir();
    const workDir = makeTempDir("pitchfork-exec-cwd-");
    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "exec-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
    });
    const client = createHttpPitchforkClient(
      daemon.socketPath
        ? { socketPath: daemon.socketPath, apiToken: "exec-tok" }
        : { baseUrl: daemon.baseUrl, apiToken: "exec-tok" },
    );

    const here = path.dirname(fileURLToPath(import.meta.url));
    const runnerBin = path.resolve(here, "../dist/runner-bin.js");
    const cliBin = path.resolve(here, "../dist/cli.js");
    const wsConnectUrl = `${daemon.baseUrl.replace(/^http/, "ws")}/hosts/ws`;
    const authHeader = {
      "Content-Type": "application/json",
      Authorization: "Bearer exec-tok",
    };

    const spawnShellRunner = () =>
      spawn(
        process.execPath,
        [
          runnerBin,
          "--host",
          "testmac",
          "--shell-only",
          "--connect",
          wsConnectUrl,
          "--token",
          "exec-tok",
          "--once",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

    const waitForHost = async (expectedPresent: boolean) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const res = await fetch(`${daemon.baseUrl}/api/v1/hosts`, { headers: authHeader });
        const json = (await res.json()) as HostsListResult;
        const found = json.live.find((h) => h.hostName === "testmac");
        if (Boolean(found) === expectedPresent) return found;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for testmac present=${expectedPresent}`);
    };

    let proc: ReturnType<typeof spawn> | null = null;
    const supTok = daemon.runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    try {
      // Missing host returns 404 via REST and clear error via MCP
      const missingRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/testmac/exec`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ command: "echo nope" }),
      });
      expect(missingRes.status).toBe(404);
      const missingJson = (await missingRes.json()) as { error: string };
      expect(missingJson.error).toContain("testmac");

      const missingMcp = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "host_exec", arguments: { host: "testmac", command: "echo nope" } },
      });
      expect(
        missingMcp.error || (missingMcp.result as { isError?: boolean })?.isError,
      ).toBeTruthy();

      // Connect real --shell-only runner
      proc = spawnShellRunner();
      const liveEntry = await waitForHost(true);
      expect(liveEntry).toMatchObject({
        providerId: "testmac:shell",
        hostName: "testmac",
        providerName: "shell",
        transport: "ws",
        shell: true,
        platform: process.platform,
        arch: process.arch,
      });
      expect(liveEntry?.connectedAt).toBeTruthy();
      expect(daemon.runtime.providers.has("testmac:shell")).toBe(false);

      // hosts_list MCP tool includes shell: true and platform
      const mcpHosts = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "hosts_list", arguments: {} },
      });
      const mcpLive = (
        mcpHosts.result as {
          structuredContent: {
            live: {
              hostName: string;
              shell: boolean;
              platform?: string;
              arch?: string;
              connectedAt: string;
            }[];
          };
        }
      ).structuredContent.live;
      expect(mcpLive).toContainEqual(
        expect.objectContaining({
          hostName: "testmac",
          shell: true,
          platform: process.platform,
          arch: process.arch,
        }),
      );

      // setup-cmd includes --shell-only example
      const setupCmd = await client.runExtensionCommand!("hosts", "hosts", [
        "setup-cmd",
        "--host",
        "testmac",
      ]);
      expect(setupCmd.ok).toBe(true);
      expect(setupCmd.output).toContain("--shell-only");

      // REST POST /api/v1/hosts/testmac/exec captures stdout, stderr, exitCode, cwd
      const okRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/testmac/exec`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          command: "pwd && echo out-line && echo err-line >&2",
          cwd: workDir,
        }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as HostExecResult;
      expect(okJson.host).toBe("testmac");
      expect(okJson.ok).toBe(true);
      expect(okJson.exitCode).toBe(0);
      expect(okJson.truncated).toBe(false);
      expect(okJson.durationMs).toBeGreaterThanOrEqual(0);
      expect(okJson.stdout).toContain(fs.realpathSync(workDir));
      expect(okJson.stdout).toContain("out-line");
      expect(okJson.stderr).toContain("err-line");

      // Non-zero exit code via REST
      const failRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/testmac/exec`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ command: "echo failing >&2; exit 42" }),
      });
      expect(failRes.status).toBe(200);
      const failJson = (await failRes.json()) as HostExecResult;
      expect(failJson.ok).toBe(false);
      expect(failJson.exitCode).toBe(42);
      expect(failJson.stderr).toContain("failing");

      // Output truncation > 512 KiB
      const truncRes = await fetch(`${daemon.baseUrl}/api/v1/hosts/testmac/exec`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          command: `node -e 'process.stdout.write("A".repeat(${MAX_EXEC_OUTPUT_BYTES + 2048}))'`,
        }),
      });
      expect(truncRes.status).toBe(200);
      const truncJson = (await truncRes.json()) as HostExecResult;
      expect(truncJson.ok).toBe(true);
      expect(truncJson.truncated).toBe(true);
      expect(Buffer.byteLength(truncJson.stdout, "utf8")).toBe(MAX_EXEC_OUTPUT_BYTES);

      // MCP host_exec normal + cwd
      const mcpExec = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "host_exec",
          arguments: { host: "testmac", command: 'basename "$PWD"', cwd: workDir },
        },
      });
      expect(mcpExec.error).toBeUndefined();
      const mcpExecData = (mcpExec.result as { structuredContent: HostExecResult })
        .structuredContent;
      expect(mcpExecData.ok).toBe(true);
      expect(mcpExecData.exitCode).toBe(0);
      expect(mcpExecData.stdout.trim()).toBe(path.basename(workDir));

      // MCP host_exec timeout kills child and grandchild process group cleanly
      const pidFile = path.join(workDir, "child.pid");
      const timeoutRes = await daemon.mcp.handleRequest(supTok, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "host_exec",
          arguments: {
            host: "testmac",
            command: `sleep 30 & echo $! > "${pidFile}"; wait`,
            timeout_ms: 250,
          },
        },
      });
      expect(timeoutRes.error).toBeUndefined();
      const timeoutData = (timeoutRes.result as { structuredContent: HostExecResult })
        .structuredContent;
      expect(timeoutData.ok).toBe(false);
      expect(timeoutData.error).toMatch(/timed out/i);
      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 150));
      expect(isPidAlive(childPid)).toBe(false);

      // CLI: `fk host exec testmac --cwd <dir> -- echo --json` (flags after -- preserved verbatim!)
      const cliOk = await execFileAsync(process.execPath, [
        cliBin,
        "host",
        "exec",
        "testmac",
        "--url",
        daemon.baseUrl,
        "--token",
        "exec-tok",
        "--cwd",
        workDir,
        "--",
        "printf '%s:%s' \"$PWD\" '--json'",
      ]);
      expect(cliOk.stdout).toBe(`${fs.realpathSync(workDir)}:--json`);

      // CLI: `fk terminal run --host testmac --json -- ...`
      const cliTerm = await execFileAsync(process.execPath, [
        cliBin,
        "terminal",
        "run",
        "--host",
        "testmac",
        "--url",
        daemon.baseUrl,
        "--token",
        "exec-tok",
        "--json",
        "--",
        "echo hello-terminal",
      ]);
      const termJson = JSON.parse(cliTerm.stdout) as HostExecResult;
      expect(termJson.host).toBe("testmac");
      expect(termJson.ok).toBe(true);
      expect(termJson.stdout.trim()).toBe("hello-terminal");

      // CLI forwards non-zero remote exit code
      let cliExitCode = 0;
      try {
        await execFileAsync(process.execPath, [
          cliBin,
          "host",
          "exec",
          "testmac",
          "--url",
          daemon.baseUrl,
          "--token",
          "exec-tok",
          "--",
          "echo cli-err >&2; exit 7",
        ]);
      } catch (err) {
        const execErr = err as { code?: number; stderr?: string };
        cliExitCode = execErr.code ?? -1;
        expect(execErr.stderr).toContain("cli-err");
      }
      expect(cliExitCode).toBe(7);

      // Disconnect mid-command rejects immediately with clear error instead of hanging
      const inflight = client.execHost!("testmac", { command: "sleep 30", timeoutMs: 30_000 });
      await new Promise((r) => setTimeout(r, 120));
      proc.kill("SIGTERM");
      proc = null;
      await expect(inflight).rejects.toThrow(/disconnected/i);
      await waitForHost(false);
    } finally {
      daemon.runtime.tokens.revokeToken(supTok);
      proc?.kill("SIGKILL");
      await client.close();
      await daemon.close();
    }
  }, 25_000);

  it("advertises shell capability alongside AI providers on fk-runner without interfering with provider RPC frames", async () => {
    const dir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "combo-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
    });
    const client = createHttpPitchforkClient(
      daemon.socketPath
        ? { socketPath: daemon.socketPath, apiToken: "combo-tok" }
        : { baseUrl: daemon.baseUrl, apiToken: "combo-tok" },
    );

    const runnerBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../dist/runner-bin.js",
    );
    const wsConnectUrl = `${daemon.baseUrl.replace(/^http/, "ws")}/hosts/ws`;
    const proc = spawn(
      process.execPath,
      [
        runnerBin,
        "--host",
        "workerbox",
        "--provider",
        "pi",
        "--connect",
        wsConnectUrl,
        "--token",
        "combo-tok",
        "--once",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      const deadline = Date.now() + 5_000;
      let ready = false;
      while (Date.now() < deadline) {
        const hosts = await client.listHosts!();
        if (hosts.live.some((h) => h.providerId === "workerbox:pi" && h.shell)) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(ready).toBe(true);

      const execRes = await client.execHost!("workerbox", { command: "echo combo-ok" });
      expect(execRes.ok).toBe(true);
      expect(execRes.stdout.trim()).toBe("combo-ok");

      // Provider ping still succeeds after shell exec frames traveled the same WebSocket
      const ping = await client.invokeExtensionAction!("hosts", "ping", { id: "workerbox:pi" });
      expect(ping.message).toContain("workerbox:pi");
      expect(ping.data).toBeDefined();
    } finally {
      proc.kill("SIGKILL");
      await client.close();
      await daemon.close();
    }
  }, 20_000);
});
