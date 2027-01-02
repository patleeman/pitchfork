#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { isProposalId, type PitchforkClient } from "@pitchfork/core";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { createHttpPitchforkClient, startEmbeddedPitchforkClient } from "./client.js";
import { defaultDataDir, loadDaemonConfig } from "./config.js";
import {
  daemonHttpPost,
  daemonLogPath,
  discoverRunningDaemon,
  ensureDaemonRunning,
  getDaemonStatus,
  installDaemonService,
  stopDaemon,
  uninstallDaemonService,
} from "./daemon-control.js";
import { isDirectEntry } from "./direct-entry.js";
import {
  approveInstalledExtension,
  confirmCapabilitiesIfInteractive,
  discoverInstalledExtensions,
  type ExtensionScaffoldTemplate,
  formatExtensionReviewCard,
  initExtensionScaffold,
  installLocalExtensionWithReview,
  runExtensionDoctor,
  setInstalledExtensionEnabled,
  uninstallExtension,
} from "./extensions-cli.js";
import { formatRemoteCommand, wrapScriptCommand } from "./host-exec.js";
import { createTarGzArchive, type HostSyncResult } from "./host-sync.js";
import {
  discoverPairingEndpoints,
  type PairingInfo,
  type PairingTransport,
  renderTerminalQr,
} from "./pair.js";
import { handleProfileCommand } from "./profiles.js";
import { launchRexClient } from "./rex.js";
import { runStdioRpcServer } from "./rpc.js";
import { startPitchforkDaemon } from "./server.js";
import {
  handleServersCommand,
  readServersConfig,
  resolveActiveServer,
  resolveServerProfile,
  resolveServerToken,
} from "./servers-store.js";
import { parseSettingsJsonc, SettingsStore } from "./settings.js";
import { formatSetupReport, runSetup } from "./setup.js";

interface CommonFlags {
  readonly mode?: string;
  readonly printPrompt?: string;
  readonly dataDir?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly url?: string;
  readonly server?: string;
  readonly socket?: string;
  readonly token?: string;
  readonly host?: string;
  readonly port?: number;
  readonly unsafeAllowUnauthenticatedNetwork: boolean;
  readonly embedded: boolean;
  readonly demo: boolean;
  readonly theme?: string;
  readonly json: boolean;
  readonly follow: boolean;
  readonly whenIdle: boolean;
  readonly now: boolean;
  readonly waitForWorkers: boolean;
  readonly delayMs?: number;
  readonly lines?: number;
  readonly positional: string[];
  readonly passthroughArgs: string[];
}

const EXT_OWN_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  "mcp-servers": new Set(["--url"]),
  routing: new Set(["--provider", "--model"]),
  concurrency: new Set(["--provider", "--model"]),
  notify: new Set(["--token"]),
};

function assignProfileOrServer(current: string | undefined, next: string): string {
  if (current !== undefined && current !== next) {
    throw new Error(`Conflicting --profile/--server values ('${current}' vs '${next}').`);
  }
  return next;
}

function parseFlags(
  argv: readonly string[],
  options: {
    readonly isCoreBindCmd?: boolean;
    readonly passthroughFlags?: ReadonlySet<string>;
  } = {},
): CommonFlags {
  let mode: string | undefined;
  let printPrompt: string | undefined;
  let dataDir: string | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let url: string | undefined;
  let server: string | undefined;
  let socket: string | undefined;
  let token: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let embedded = false;
  let demo = false;
  let theme: string | undefined;
  let json = false;
  let follow = false;
  let whenIdle = false;
  let unsafeAllowUnauthenticatedNetwork = false;
  let now = false;
  let waitForWorkers = true;
  let delayMs: number | undefined;
  let lines: number | undefined;
  const positional: string[] = [];
  const passthroughArgs: string[] = [];

  const firstArg = argv[0];
  const isCoreBindCmd =
    options.isCoreBindCmd ??
    (firstArg === undefined ||
      firstArg.startsWith("-") ||
      firstArg === "daemon" ||
      firstArg === "serve");
  const pass = options.passthroughFlags;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--mode" && argv[i + 1]) mode = argv[++i]!;
    else if ((arg === "-p" || arg === "--print") && argv[i + 1]) printPrompt = argv[++i]!;
    else if (arg.startsWith("--print=")) printPrompt = arg.slice("--print=".length);
    else if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing directory path for --data-dir.");
      }
      dataDir = next;
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (!value || value.startsWith("-")) {
        throw new Error("Missing directory path for --data-dir.");
      }
      dataDir = value;
    } else if (!pass?.has("--provider") && arg === "--provider" && argv[i + 1])
      provider = argv[++i]!;
    else if (!pass?.has("--model") && arg === "--model" && argv[i + 1]) model = argv[++i]!;
    else if (!pass?.has("--url") && arg === "--url" && argv[i + 1]) url = argv[++i]!;
    else if (arg === "--server" && argv[i + 1]) server = assignProfileOrServer(server, argv[++i]!);
    else if (arg.startsWith("--server="))
      server = assignProfileOrServer(server, arg.slice("--server=".length));
    else if (arg === "--profile" && argv[i + 1]) server = assignProfileOrServer(server, argv[++i]!);
    else if (arg.startsWith("--profile="))
      server = assignProfileOrServer(server, arg.slice("--profile=".length));
    else if (arg === "--socket" && argv[i + 1]) socket = argv[++i]!;
    else if (!pass?.has("--token") && arg === "--token" && argv[i + 1]) token = argv[++i]!;
    else if (isCoreBindCmd && arg === "--host" && argv[i + 1]) host = argv[++i]!;
    else if (isCoreBindCmd && arg === "--port" && argv[i + 1]) port = Number(argv[++i]!);
    else if (arg === "--embedded") embedded = true;
    else if (arg === "--demo") demo = true;
    else if (arg === "--theme" && argv[i + 1]) theme = argv[++i]!;
    else if (arg === "--json") json = true;
    else if (arg === "-f" || arg === "--follow") follow = true;
    else if (arg === "--unsafe-allow-unauthenticated-network")
      unsafeAllowUnauthenticatedNetwork = true;
    else if (arg === "--when-idle") whenIdle = true;
    else if (arg === "--now") now = true;
    else if (arg === "--no-wait-workers") waitForWorkers = false;
    else if (arg === "--delay-ms" && argv[i + 1]) delayMs = Number(argv[++i]!);
    else if (arg === "-n" && argv[i + 1]) lines = Number(argv[++i]!);
    else {
      positional.push(arg);
      passthroughArgs.push(arg);
    }
  }

  return {
    embedded,
    demo,
    json,
    follow,
    whenIdle,
    now,
    waitForWorkers,
    positional,
    passthroughArgs,
    ...(theme !== undefined ? { theme } : {}),
    ...(delayMs !== undefined ? { delayMs } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(printPrompt !== undefined ? { printPrompt } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(socket !== undefined ? { socket } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(lines !== undefined ? { lines } : {}),
    unsafeAllowUnauthenticatedNetwork,
  };
}

function apiToken(override?: string): string | undefined {
  const t = (override ?? process.env["PITCHFORK_API_TOKEN"])?.trim();
  return t && t.length > 0 ? t : undefined;
}

function resolveConfiguredServer(flags: CommonFlags): {
  readonly baseUrl: string;
  readonly apiToken?: string;
  readonly label: string;
} | null {
  if (flags.server !== undefined) {
    const config = readServersConfig();
    const profile = resolveServerProfile(config, flags.server);
    if (!profile) {
      throw new Error(`Server '${flags.server}' not found in servers.json`);
    }
    // Never leak ambient PITCHFORK_API_TOKEN into an explicitly selected server profile.
    const explicitCliToken = flags.token?.trim();
    const tok =
      explicitCliToken && explicitCliToken.length > 0
        ? explicitCliToken
        : resolveServerToken(profile);
    return {
      baseUrl: profile.url,
      ...(tok !== undefined ? { apiToken: tok } : {}),
      label: `server ${profile.name} (${profile.url})`,
    };
  }
  return null;
}

/**
 * Connects to the decoupled `fkd` backend by default:
 * 1. Explicit `--server <name-or-id>` resolves from `servers.json`.
 * 2. Explicit `--socket` / `PITCHFORK_SOCKET` attaches over Unix socket.
 * 3. Explicit `--url` / `PITCHFORK_URL` attaches directly.
 * 4. `--embedded` opts into a throwaway in-process runtime (closing `fk` stops it).
 * 5. Active server from `servers.json` (when no `--data-dir` override is given).
 * 6. Default discovers the running `fkd` service for `dataDir`, or starts `fkd` detached
 *    in the background so agents and child threads keep working after the TUI detaches.
 */
async function openClient(flags: CommonFlags): Promise<{
  readonly client: PitchforkClient;
  readonly label: string;
}> {
  const explicitSocket = flags.socket ?? process.env["PITCHFORK_SOCKET"]?.trim();
  // Explicit CLI --url / --socket always take precedence over saved profiles so
  // a profile never silently overrides explicit target flags or leaks its token.
  if (flags.url !== undefined) {
    const cleanUrl = flags.url.replace(/\/$/, "");
    const tok = apiToken(flags.token);
    return {
      client: createHttpPitchforkClient({
        baseUrl: cleanUrl,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      }),
      label: `fkd (${cleanUrl})`,
    };
  }
  if (flags.socket !== undefined) {
    const tok = apiToken(flags.token);
    return {
      client: createHttpPitchforkClient({
        socketPath: flags.socket,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      }),
      label: `fkd unix:${path.basename(flags.socket)}`,
    };
  }

  const explicitServer = resolveConfiguredServer(flags);
  if (explicitServer) {
    return {
      client: createHttpPitchforkClient({
        baseUrl: explicitServer.baseUrl,
        ...(explicitServer.apiToken !== undefined ? { apiToken: explicitServer.apiToken } : {}),
      }),
      label: explicitServer.label,
    };
  }

  if (explicitSocket) {
    const tok = apiToken(flags.token);
    return {
      client: createHttpPitchforkClient({
        socketPath: explicitSocket,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      }),
      label: `fkd unix:${path.basename(explicitSocket)}`,
    };
  }

  const remoteUrl = flags.url ?? process.env["PITCHFORK_URL"]?.trim();
  if (remoteUrl) {
    const cleanUrl = remoteUrl.replace(/\/$/, "");
    const tok = apiToken(flags.token);
    return {
      client: createHttpPitchforkClient({
        baseUrl: cleanUrl,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      }),
      label: `fkd (${cleanUrl})`,
    };
  }

  if (flags.embedded) {
    const embedded = await startEmbeddedPitchforkClient({
      ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
      ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
      ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
    });
    return {
      client: embedded.client,
      label: `embedded (${embedded.dataDir})`,
    };
  }

  if (flags.dataDir === undefined) {
    const active = resolveActiveServer(readServersConfig());
    if (active) {
      // Never leak ambient PITCHFORK_API_TOKEN into the active server profile.
      const explicitCliToken = flags.token?.trim();
      const tok =
        explicitCliToken && explicitCliToken.length > 0
          ? explicitCliToken
          : resolveServerToken(active);
      return {
        client: createHttpPitchforkClient({
          baseUrl: active.url,
          ...(tok !== undefined ? { apiToken: tok } : {}),
        }),
        label: `server ${active.name} (${active.url})`,
      };
    }
  }

  const cfg = loadDaemonConfig({
    ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    ...(flags.port !== undefined ? { port: flags.port } : {}),
    ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
    ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
  });

  const { record } = await ensureDaemonRunning({
    dataDir: cfg.dataDir,
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    ...(flags.port !== undefined ? { port: flags.port } : {}),
    ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
    ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
  });

  const tok = apiToken(flags.token) ?? cfg.apiToken;
  if (record.socketPath && fs.existsSync(record.socketPath)) {
    return {
      client: createHttpPitchforkClient({
        socketPath: record.socketPath,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      }),
      label: `fkd unix:${path.basename(record.socketPath)}`,
    };
  }

  return {
    client: createHttpPitchforkClient({
      baseUrl: record.url,
      ...(tok !== undefined ? { apiToken: tok } : {}),
    }),
    label: `fkd ${record.url.replace(/^https?:\/\//, "")}`,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      "⋔ fk (Pitchfork) — one human, one continuous trunk agent",
      "",
      "Usage:",
      "  fk [--data-dir <dir>] [--url <url>] [--token <tok>] [--theme <dark|light>] [--demo]",
      "                                                  Launch Rust fk-rex terminal client (auto-starts fkd)",
      "  fk tui                                          Alias for launching fk-rex",
      "  fk rex [doctor | bench ...]                     Run fk-rex diagnostics or scale benchmark",
      "  fk --mode rpc [--data-dir <dir>] [--url <url>] [--embedded]",
      "                                                  Run stdio NDJSON RPC for embedding",
      "  fk -p <prompt> [--provider <p>] [--model <m>] [--url <url>] [--embedded]",
      "                                                  Run one non-interactive turn",
      "",
      "Daemon / Service:",
      "  fk daemon status | start | stop | restart [--when-idle | --now] [--delay-ms <ms>] [--no-wait-workers]",
      "                                                  Manage background fkd service",
      "  fk daemon install | uninstall [--host 127.0.0.1] [--port 4790]",
      "                                                  Install/remove persistent OS user service (systemd/launchd)",
      "  fk daemon logs [-f] [-n 80]                     Read or tail fkd.log",
      "  fk serve [--port 4790] [--host 127.0.0.1]       Run fkd in the foreground",
      "",
      "Subcommands:",
      "  fk init [--data-dir <dir>]                      Initialize data directory and bootstrap wiki",
      "  fk setup [--auto|--yes] [--dry-run] [--force] [--json] [--data-dir <dir>]",
      "                                                  Detect installed coding harnesses and configure defaultProvider",
      "  fk pair [--url <url>] [--json]                  Show mobile pairing QR code and URI",
      "  fk ledger [--limit 20] [--search <query>]       Read or search the ledger",
      "  fk thread list | read <id> | fork | send | wait | land | discard",
      "                                                  Manage Branches and Workers directly",
      "  fk inbox [list | approve | deny | answer]       Inspect and resolve pending inbox items",
      "  fk settings [show | path | get | set | unset | edit | validate | schema]",
      "                                                  Manage unified single-file settings.json",
      "  fk wiki tree | read <path> | lint | pending | approve <id|--all> | reject <id|--all> [reason] | migrate-frontmatter [--dir <path>] [--dry-run]",
      "  fk attach <uri> --provider <p> --title <t> [--summary <s>]",
      "  fk --profile <name> ...                         Target a saved profile from servers.json (--server alias)",
      "  fk profile list | create <name> [...] | add-remote <name> <url> [...] | use <name> | start|stop|restart <name> | status [name] | remove <name> [--delete-data]",
      "                                                  Manage local and remote Pitchfork profiles",
      "  fk servers list | add <name> <url> [--token-file <path>] [--token-env <var>] [--use] | use <name-or-id> | remove <name-or-id>",
      "                                                  Alias for managing saved daemon profiles",
      "  fk ext|extensions list | new <name> [--dir <path>] [--template tool|view|provider|full] [--force] | init <id> [--dir <path>] | install <dir> [--approve] | enable <id> | disable <id> | approve <id> | uninstall <id> | doctor | view | action | run | reload",
      "  fk accounts | automations | backup | comms | concurrency | git | hosts | keep-awake",
      "  fk mcp-servers | notify | onboard | pact | providers | retries | routing | scheduled | secrets | skills",
      "  fk tailscale | tasks | topics | usage | workspaces       Built-in extension commands",
      "  fk host list | exec <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]",
      "                                                  Run shell commands or scripts on connected fk-runner hosts",
      "  fk host sync <host> <localDir> <remoteDir> [--exclude <pattern>]... [--timeout <ms>]",
      "                                                  Sync a directory to a connected fk-runner host",
      "  fk terminal run --host <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]",
      "                                                  Alias for fk host exec",
      "  fk mcp tools | call <tool> [--input <json> | '<json>']",
      "                                                  Invoke Pitchfork MCP (interactive or automation scripts)",
      "",
    ].join("\n"),
  );
}

const KNOWN_SUBCOMMANDS = new Set([
  "help",
  "init",
  "setup",
  "pair",
  "daemon",
  "serve",
  "tui",
  "rex",
  "ledger",
  "thread",
  "wiki",
  "inbox",
  "settings",
  "attach",
  "ext",
  "extensions",
  "profile",
  "servers",
  "mcp",
  "host",
  "terminal",
]);

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseMcpCallRawArgs(argv: readonly string[]): string | undefined {
  const rest = argv.slice(2);
  let inputJson: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--input") {
      const next = rest[i + 1];
      if (next === undefined) {
        throw new Error("Missing JSON value for --input.");
      }
      inputJson = next;
      i += 1;
    } else if (arg.startsWith("--input=")) {
      inputJson = arg.slice("--input=".length);
    } else {
      positional.push(arg);
    }
  }
  return inputJson ?? positional[0];
}

async function handleMcpCommand(argv: readonly string[], flags: CommonFlags): Promise<void> {
  const [sub, toolName] = argv;
  const rawArgs = sub === "call" ? parseMcpCallRawArgs(argv) : undefined;
  const mcpUrl = process.env["PITCHFORK_MCP_URL"]?.trim();
  const mcpToken = process.env["PITCHFORK_MCP_TOKEN"]?.trim();

  if (mcpUrl && mcpToken) {
    const callRpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mcpToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      });
      const text = await res.text();
      const json = (text ? JSON.parse(text) : {}) as {
        result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown };
        error?: { message?: string };
      };
      if (!res.ok || json.error) {
        throw new Error(json.error?.message ?? `MCP HTTP ${res.status}`);
      }
      if (json.result?.isError) {
        const msg = json.result.content?.[0]?.text ?? "MCP tool returned error";
        throw new Error(msg);
      }
      return json.result;
    };

    if (sub === "tools") {
      const result = await callRpc("tools/list");
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }

    if (sub === "call" && toolName) {
      const jsonStr = rawArgs ?? (await readStdinIfPiped()) ?? "{}";
      const parsedArgs =
        jsonStr.trim().length > 0 ? (JSON.parse(jsonStr) as Record<string, unknown>) : {};
      const result = await callRpc("tools/call", { name: toolName, arguments: parsedArgs });
      const payload = result?.structuredContent ?? result?.content?.[0]?.text ?? result;
      process.stdout.write(
        typeof payload === "string" ? `${payload}\n` : `${JSON.stringify(payload, null, 2)}\n`,
      );
      return;
    }

    throw new Error("Usage: fk mcp tools | fk mcp call <tool> [--input <json> | '<json>']");
  }

  // Interactive shell fallback: connect to local `fkd` daemon directly.
  const { client } = await openClient(flags);
  try {
    if (sub === "tools" && client.mcpListTools) {
      const tools = await client.mcpListTools();
      process.stdout.write(`${JSON.stringify({ tools }, null, 2)}\n`);
      return;
    }
    if (sub === "call" && toolName && client.mcpCallTool) {
      const jsonStr = rawArgs ?? (await readStdinIfPiped()) ?? "{}";
      const parsedArgs =
        jsonStr.trim().length > 0 ? (JSON.parse(jsonStr) as Record<string, unknown>) : {};
      const payload = await client.mcpCallTool(toolName, parsedArgs);
      process.stdout.write(
        typeof payload === "string" ? `${payload}\n` : `${JSON.stringify(payload, null, 2)}\n`,
      );
      return;
    }
    throw new Error("Usage: fk mcp tools | fk mcp call <tool> [--input <json> | '<json>']");
  } finally {
    await client.close();
  }
}

async function handleHostOrTerminalCommand(
  cmd: "host" | "terminal",
  rawArgs: readonly string[],
  leading?: {
    readonly server?: string | undefined;
    readonly url?: string | undefined;
    readonly token?: string | undefined;
  },
): Promise<void> {
  const dashDashIdx = rawArgs.indexOf("--");
  const optionArgs = dashDashIdx >= 0 ? rawArgs.slice(0, dashDashIdx) : rawArgs;
  const cmdArgs = dashDashIdx >= 0 ? rawArgs.slice(dashDashIdx + 1) : [];

  let dataDir: string | undefined;
  let url: string | undefined = leading?.url;
  let server: string | undefined = leading?.server;
  let socket: string | undefined;
  let token: string | undefined = leading?.token;
  let embedded = false;
  let json = false;
  let host: string | undefined;
  let cwd: string | undefined;
  let scriptPath: string | undefined;
  let timeoutMs: number | undefined;
  const excludes: string[] = [];
  const positional: string[] = [];

  for (let i = 0; i < optionArgs.length; i++) {
    const arg = optionArgs[i]!;
    if (arg === "--data-dir" && optionArgs[i + 1]) dataDir = optionArgs[++i]!;
    else if (arg === "--url" && optionArgs[i + 1]) url = optionArgs[++i]!;
    else if (arg === "--server" && optionArgs[i + 1])
      server = assignProfileOrServer(server, optionArgs[++i]!);
    else if (arg.startsWith("--server="))
      server = assignProfileOrServer(server, arg.slice("--server=".length));
    else if (arg === "--profile" && optionArgs[i + 1])
      server = assignProfileOrServer(server, optionArgs[++i]!);
    else if (arg.startsWith("--profile="))
      server = assignProfileOrServer(server, arg.slice("--profile=".length));
    else if (arg === "--socket" && optionArgs[i + 1]) socket = optionArgs[++i]!;
    else if (arg === "--token" && optionArgs[i + 1]) token = optionArgs[++i]!;
    else if (arg === "--embedded") embedded = true;
    else if (arg === "--json") json = true;
    else if (arg === "--host" && optionArgs[i + 1]) host = optionArgs[++i]!;
    else if (arg === "--cwd" && optionArgs[i + 1]) cwd = optionArgs[++i]!;
    else if (arg === "--script" && optionArgs[i + 1]) scriptPath = optionArgs[++i]!;
    else if (arg === "--exclude" && optionArgs[i + 1]) excludes.push(optionArgs[++i]!);
    else if ((arg === "--timeout" || arg === "--timeout-ms") && optionArgs[i + 1]) {
      timeoutMs = Number(optionArgs[++i]!);
    } else positional.push(arg);
  }

  const flags: CommonFlags = {
    embedded,
    demo: false,
    json,
    follow: false,
    whenIdle: false,
    now: false,
    waitForWorkers: true,
    unsafeAllowUnauthenticatedNetwork: false,
    positional,
    passthroughArgs: [],
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(socket !== undefined ? { socket } : {}),
    ...(token !== undefined ? { token } : {}),
  };

  const sub = positional[0];

  if (cmd === "host" && sub === "sync") {
    const targetHost = (positional[1] ?? host)?.trim();
    const localDir = positional[2];
    const remoteDir = positional[3];
    if (!targetHost || !localDir || !remoteDir) {
      throw new Error(
        "Usage: fk host sync <host> <localDir> <remoteDir> [--exclude <pattern>]... [--timeout <ms>] [--json]",
      );
    }
    const cfg = loadDaemonConfig(dataDir !== undefined ? { dataDir } : {});
    const explicitServer =
      url !== undefined || socket !== undefined ? null : resolveConfiguredServer(flags);
    const explicitSocket = socket ?? process.env["PITCHFORK_SOCKET"]?.trim();
    const explicitUrl = url ?? process.env["PITCHFORK_URL"]?.trim();
    const activeServer =
      !explicitServer && !explicitSocket && !explicitUrl && dataDir === undefined
        ? resolveActiveServer(readServersConfig())
        : null;
    const tok = apiToken(token);
    let useRemoteArchive = false;
    let target: { readonly socketPath?: string; readonly url?: string; readonly apiToken?: string };
    if (url !== undefined) {
      useRemoteArchive = true;
      target = { url, ...(tok !== undefined ? { apiToken: tok } : {}) };
    } else if (socket !== undefined) {
      target = { socketPath: socket, ...(tok !== undefined ? { apiToken: tok } : {}) };
    } else if (explicitServer) {
      useRemoteArchive = true;
      target = {
        url: explicitServer.baseUrl,
        ...(explicitServer.apiToken !== undefined ? { apiToken: explicitServer.apiToken } : {}),
      };
    } else if (explicitSocket) {
      target = { socketPath: explicitSocket, ...(tok !== undefined ? { apiToken: tok } : {}) };
    } else if (explicitUrl) {
      useRemoteArchive = true;
      target = { url: explicitUrl, ...(tok !== undefined ? { apiToken: tok } : {}) };
    } else if (activeServer) {
      const explicitCliToken = token?.trim();
      const activeTok =
        explicitCliToken && explicitCliToken.length > 0
          ? explicitCliToken
          : resolveServerToken(activeServer);
      useRemoteArchive = true;
      target = {
        url: activeServer.url,
        ...(activeTok !== undefined ? { apiToken: activeTok } : {}),
      };
    } else {
      const discovered = await discoverRunningDaemon(cfg.dataDir);
      if (!discovered) {
        throw new Error(
          `No running fkd daemon found for ${cfg.dataDir}. Start fkd or pass --url / --socket / --server.`,
        );
      }
      target = {
        ...(discovered.record.socketPath !== undefined
          ? { socketPath: discovered.record.socketPath }
          : {}),
        url: discovered.record.url,
        ...(tok !== undefined ? { apiToken: tok } : {}),
      };
    }
    let body: Record<string, unknown>;
    let localTmpDir: string | null = null;
    try {
      if (useRemoteArchive) {
        const archive = await createTarGzArchive(localDir, excludes);
        localTmpDir = path.dirname(archive.archivePath);
        body = {
          archiveBase64: archive.buffer.toString("base64"),
          expectedSha256: archive.sha256,
          remoteDir,
          ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        };
      } else {
        body = {
          localDir: path.resolve(localDir),
          remoteDir,
          ...(excludes.length > 0 ? { excludes } : {}),
          ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        };
      }

      const resp = await daemonHttpPost<HostSyncResult & { error?: string }>(
        target,
        `/api/v1/hosts/${encodeURIComponent(targetHost)}/sync`,
        body,
        Math.max(120_000, timeoutMs && Number.isFinite(timeoutMs) ? timeoutMs + 30_000 : 120_000),
      );
      if (resp.status >= 400) {
        throw new Error(resp.data.error || `Host sync failed with HTTP ${resp.status}`);
      }
      if (json) {
        process.stdout.write(`${JSON.stringify(resp.data, null, 2)}\n`);
      } else if (resp.data.ok) {
        process.stdout.write(
          `Synced ${localDir} -> ${targetHost}:${resp.data.remoteDir} (${resp.data.bytes} bytes, ${resp.data.chunks} chunk(s), sha256:${resp.data.sha256.slice(0, 12)}, ${resp.data.durationMs}ms)\n`,
        );
      } else {
        process.stderr.write(`${resp.data.error ?? "Host sync failed."}\n`);
      }
      process.exitCode = resp.data.ok ? 0 : 1;
      return;
    } finally {
      if (localTmpDir) {
        fs.rmSync(localTmpDir, { recursive: true, force: true });
      }
    }
  }

  const { client } = await openClient(flags);
  try {
    if (cmd === "host" && (!sub || sub === "list")) {
      if (!client.listHosts) {
        throw new Error("This client does not support listing remote hosts.");
      }
      const res = await client.listHosts();
      if (json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return;
      }
      if (res.live.length === 0 && res.ssh.length === 0) {
        process.stdout.write("No remote hosts connected.\n");
        return;
      }
      const lines = [
        ...res.live.map((h) => {
          const platform = h.platform ? `${h.platform}${h.arch ? `/${h.arch}` : ""}` : "unknown";
          return `${h.providerId}  online  ws  shell: ${h.shell}  platform: ${platform}  ${h.remoteAddress}  since ${h.connectedAt}`;
        }),
        ...res.ssh.map((s) => `${s.providerId}  configured  ssh  ${s.target}`),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    const isHostExec = cmd === "host" && sub === "exec";
    const isTerminalRun = cmd === "terminal" && sub === "run";
    if (!isHostExec && !isTerminalRun) {
      throw new Error(
        cmd === "terminal"
          ? "Usage: fk terminal run --host <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]"
          : "Usage: fk host list | fk host exec <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>] | fk host sync <host> <localDir> <remoteDir> [--exclude <pattern>]...",
      );
    }

    const targetHost = (isHostExec ? (positional[1] ?? host) : host)?.trim();
    if (!targetHost) {
      throw new Error(
        isTerminalRun
          ? "Usage: fk terminal run --host <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]"
          : "Usage: fk host exec <host> [--cwd <dir>] [--timeout <ms>] [--script <file|->] [-- <command...>]",
      );
    }

    let command: string;
    if (scriptPath !== undefined) {
      const scriptText =
        scriptPath === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(scriptPath, "utf8");
      if (!scriptText.trim()) {
        throw new Error("Script content is empty.");
      }
      command = wrapScriptCommand(scriptText);
    } else {
      const commandParts =
        cmdArgs.length > 0 ? cmdArgs : isHostExec ? positional.slice(2) : positional.slice(1);
      command = formatRemoteCommand(commandParts);
      if (!command.trim()) {
        throw new Error("A remote command is required after '--' (or pass --script <file|->).");
      }
    }

    if (!client.execHost) {
      throw new Error("This client does not support remote host command execution.");
    }

    const result = await client.execHost(targetHost, {
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    });

    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error && !result.stderr) process.stderr.write(`${result.error}\n`);
      if (result.truncated) {
        process.stderr.write("[output truncated at 512 KiB per stream]\n");
      }
    }

    process.exitCode = typeof result.exitCode === "number" ? result.exitCode : result.ok ? 0 : 1;
  } finally {
    await client.close();
  }
}

async function handleDaemonCommand(flags: CommonFlags): Promise<void> {
  const sub = flags.positional[0] ?? "status";
  const cfg = loadDaemonConfig({
    ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    ...(flags.port !== undefined ? { port: flags.port } : {}),
    ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
    ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
  });

  if (sub === "status") {
    const st = await getDaemonStatus(cfg.dataDir);
    const lines = [
      `fkd status: ${st.running ? "running" : "stopped"}`,
      `data dir:   ${st.dataDir}`,
      `service:    ${st.serviceInstalled ? (st.serviceActive ? "installed (active)" : "installed (inactive)") : "not installed"}${st.servicePath ? ` (${st.servicePath})` : ""}`,
      `log file:   ${st.logPath}`,
    ];
    if (st.daemon) {
      if (st.daemon.socketPath) {
        lines.push(`socket:     ${st.daemon.socketPath}`);
      }
      lines.push(
        `mcp/tcp:    ${st.daemon.url}`,
        `pid:        ${st.daemon.pid}`,
        `started:    ${st.daemon.startedAt}`,
      );
    }
    if (st.health) {
      lines.push(
        `ledger seq: ${st.health.latestSeq ?? 0}`,
        `wiki head:  ${st.health.wikiCommit?.slice(0, 12) ?? "-"}`,
        `active:     ${st.health.activeTurns ?? 0} turn(s), ${st.health.activeThreads ?? 0} worker(s)`,
        `providers:  ${(st.health.providers ?? []).join(", ")}`,
      );
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (sub === "start") {
    const res = await ensureDaemonRunning({
      dataDir: cfg.dataDir,
      ...(flags.host !== undefined ? { host: flags.host } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
      ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
      ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
    });
    process.stdout.write(
      res.startedByCall
        ? `Started fkd at ${res.record.socketPath ?? res.record.url} (pid ${res.record.pid}, data: ${res.record.dataDir})\n`
        : `fkd already running at ${res.record.socketPath ?? res.record.url} (pid ${res.record.pid})\n`,
    );
    return;
  }

  if (sub === "stop") {
    const res = await stopDaemon(cfg.dataDir);
    process.stdout.write(
      res.stopped ? `Stopped fkd${res.pid ? ` (pid ${res.pid})` : ""}.\n` : "fkd is not running.\n",
    );
    return;
  }

  if (sub === "restart") {
    if (flags.whenIdle && !flags.now) {
      const explicitSocket = flags.socket ?? process.env["PITCHFORK_SOCKET"]?.trim();
      const explicitUrl = flags.url ?? process.env["PITCHFORK_URL"]?.trim();
      const tok = apiToken(flags.token);
      const discovered =
        !explicitSocket && !explicitUrl ? await discoverRunningDaemon(cfg.dataDir) : null;
      const target = explicitSocket
        ? { socketPath: explicitSocket, ...(tok !== undefined ? { apiToken: tok } : {}) }
        : explicitUrl
          ? { url: explicitUrl, ...(tok !== undefined ? { apiToken: tok } : {}) }
          : discovered
            ? {
                ...(discovered.record.socketPath !== undefined
                  ? { socketPath: discovered.record.socketPath }
                  : {}),
                url: discovered.record.url,
                ...(tok !== undefined ? { apiToken: tok } : {}),
              }
            : null;
      if (!target) {
        const res = await ensureDaemonRunning({
          dataDir: cfg.dataDir,
          ...(flags.host !== undefined ? { host: flags.host } : {}),
          ...(flags.port !== undefined ? { port: flags.port } : {}),
          ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
          ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
        });
        process.stdout.write(
          `fkd was not running; started at ${res.record.socketPath ?? res.record.url} (pid ${res.record.pid})\n`,
        );
        return;
      }
      const resp = await daemonHttpPost<{
        accepted?: boolean;
        status?: string;
        whenIdle?: boolean;
        waitForWorkers?: boolean;
        delayMs?: number;
        error?: string;
      }>(target, "/api/v1/daemon/restart", {
        whenIdle: true,
        waitForWorkers: flags.waitForWorkers,
        ...(flags.delayMs !== undefined && Number.isFinite(flags.delayMs)
          ? { delayMs: flags.delayMs }
          : {}),
      });
      if (resp.status >= 400) {
        throw new Error(resp.data.error || `Failed to schedule restart (HTTP ${resp.status})`);
      }
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(resp.data, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Scheduled graceful fkd restart (status=${resp.data.status ?? "scheduled"}, whenIdle=${resp.data.whenIdle ?? true}, waitForWorkers=${resp.data.waitForWorkers ?? true}, delayMs=${resp.data.delayMs ?? 1500})\n`,
        );
      }
      return;
    }

    await stopDaemon(cfg.dataDir);
    const res = await ensureDaemonRunning({
      dataDir: cfg.dataDir,
      ...(flags.host !== undefined ? { host: flags.host } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
      ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
      ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
    });
    process.stdout.write(
      `Restarted fkd at ${res.record.socketPath ?? res.record.url} (pid ${res.record.pid}, data: ${res.record.dataDir})\n`,
    );
    return;
  }

  if (sub === "install") {
    const res = await installDaemonService({
      dataDir: cfg.dataDir,
      ...(flags.host !== undefined ? { host: flags.host } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
      ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
    });
    process.stdout.write(
      `Installed and started Pitchfork service:\n  unit:   ${res.servicePath}\n  socket: ${res.daemon.socketPath ?? "(tcp only)"}\n  mcp:    ${res.daemon.url}/mcp\n  pid:    ${res.daemon.pid}\n`,
    );
    return;
  }

  if (sub === "uninstall") {
    const res = await uninstallDaemonService(cfg.dataDir);
    process.stdout.write(
      res.removed
        ? `Removed Pitchfork service (${res.servicePath}).\n`
        : "No installed Pitchfork service found (stopped any running daemon).\n",
    );
    return;
  }

  if (sub === "logs") {
    const logFile = daemonLogPath(cfg.dataDir);
    if (!fs.existsSync(logFile)) {
      process.stdout.write(`No log file yet at ${logFile}\n`);
      return;
    }
    const lineCount = flags.lines ?? 80;
    if (flags.follow) {
      await new Promise<void>((resolve, reject) => {
        const tail = spawn("tail", ["-n", String(lineCount), "-f", logFile], { stdio: "inherit" });
        tail.on("exit", () => resolve());
        tail.on("error", reject);
      });
      return;
    }
    const allLines = fs.readFileSync(logFile, "utf8").split("\n");
    process.stdout.write(`${allLines.slice(-lineCount).join("\n")}\n`);
    return;
  }

  throw new Error(
    `Unknown daemon action '${sub}'. Use: fk daemon status | start | stop | restart | logs | install | uninstall`,
  );
}

async function requestPairInfoViaSocket(
  socketPath: string,
  reqPath: string,
  token?: string,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method: "GET",
        timeout: 4_000,
        headers: {
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.once("timeout", () => req.destroy(new Error("Daemon pairing request timed out")));
    req.once("error", reject);
    req.end();
  });
}

function formatTransportLabel(transport: PairingTransport): string {
  switch (transport) {
    case "configured":
      return "Configured";
    case "tailscale":
      return "Tailscale";
    case "lan":
      return "LAN";
    case "loopback":
      return "Loopback";
  }
}

function handleSetupCommand(flags: CommonFlags): void {
  let auto = false;
  let dryRun = false;
  let force = false;
  for (const arg of flags.passthroughArgs) {
    if (arg === "--auto" || arg === "--yes" || arg === "-y") {
      auto = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else {
      throw new Error(
        `Unknown setup flag '${arg}'. Usage: fk setup [--auto|--yes] [--dry-run] [--force] [--json] [--data-dir <dir>]`,
      );
    }
  }

  const dataDir = path.resolve(
    flags.dataDir ?? process.env["PITCHFORK_DATA_DIR"] ?? defaultDataDir(),
  );

  const result = runSetup({ dataDir, auto, dryRun, force });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatSetupReport(result));
}

async function handlePairCommand(flags: CommonFlags): Promise<void> {
  const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
  const tok = apiToken(flags.token) ?? cfg.apiToken;
  const overrideUrl = flags.url?.trim() || undefined;
  const reqPath = overrideUrl
    ? `/api/v1/pair?url=${encodeURIComponent(overrideUrl)}`
    : "/api/v1/pair";

  let info: PairingInfo | undefined;
  const explicitSocket = flags.socket ?? process.env["PITCHFORK_SOCKET"]?.trim();
  const explicitBaseUrl = process.env["PITCHFORK_URL"]?.trim();

  const parseDaemonResponse = (status: number, body: string): PairingInfo => {
    const parsed = body ? (JSON.parse(body) as PairingInfo & { error?: string }) : {};
    if (status >= 200 && status < 300) {
      return parsed as PairingInfo;
    }
    const errMsg =
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `HTTP ${status}`;
    const err = new Error(errMsg) as Error & { status?: number };
    err.status = status;
    throw err;
  };

  let liveDaemonPort: number | undefined;
  try {
    if (explicitSocket) {
      const resp = await requestPairInfoViaSocket(explicitSocket, reqPath, tok);
      info = parseDaemonResponse(resp.status, resp.body);
    } else if (explicitBaseUrl) {
      const resp = await fetch(`${explicitBaseUrl.replace(/\/$/, "")}${reqPath}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
        },
        signal: AbortSignal.timeout(4_000),
      });
      info = parseDaemonResponse(resp.status, await resp.text());
    } else {
      const daemon = await discoverRunningDaemon(cfg.dataDir);
      if (daemon) {
        liveDaemonPort = daemon.record.port;
        if (daemon.record.socketPath && fs.existsSync(daemon.record.socketPath)) {
          const resp = await requestPairInfoViaSocket(daemon.record.socketPath, reqPath, tok);
          info = parseDaemonResponse(resp.status, resp.body);
        } else if (daemon.record.url) {
          const resp = await fetch(`${daemon.record.url.replace(/\/$/, "")}${reqPath}`, {
            method: "GET",
            headers: {
              Accept: "application/json",
              ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
            },
            signal: AbortSignal.timeout(4_000),
          });
          info = parseDaemonResponse(resp.status, await resp.text());
        }
      }
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status !== undefined && status >= 400 && status < 500) {
      throw err;
    }
    info = undefined;
  }

  if (!info) {
    info = await discoverPairingEndpoints({
      config: cfg,
      boundPort: liveDaemonPort ?? cfg.port,
      ...(tok !== undefined ? { apiToken: tok } : {}),
      ...(overrideUrl !== undefined ? { overrideUrl } : {}),
    });
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    return;
  }

  const lines = [
    renderTerminalQr(info.uri),
    "",
    `URL:   ${info.url} (${formatTransportLabel(info.transport)})`,
    `Host:  ${info.hostName}`,
    `Auth:  ${info.requiresToken ? "token included" : "no token configured"}`,
    `URI:   ${info.uri}`,
  ];
  const alternates = info.candidates.filter((c) => c.url !== info.url);
  if (alternates.length > 0) {
    lines.push("Other:");
    for (const alt of alternates) {
      lines.push(`  - ${alt.label}: ${alt.url}`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function resolveInvokedBinDir(): string | undefined {
  const entry = process.argv[1];
  if (!entry) return undefined;
  const rexName = process.platform === "win32" ? "fk-rex.exe" : "fk-rex";
  const resolvedDir = path.dirname(path.resolve(entry));
  if (fs.existsSync(path.join(resolvedDir, rexName))) {
    return resolvedDir;
  }
  try {
    return path.dirname(fs.realpathSync(entry));
  } catch {
    return resolvedDir;
  }
}

async function runCli(rawArgv: readonly string[]): Promise<void> {
  let leadingServer: string | undefined;
  let leadingUrl: string | undefined;
  let leadingToken: string | undefined;
  const argv: string[] = [];
  let sawDashDash = false;
  for (let i = 0; i < rawArgv.length; i++) {
    const a = rawArgv[i]!;
    if (!sawDashDash && a === "--") {
      sawDashDash = true;
      argv.push(a);
      continue;
    }
    if (!sawDashDash && argv.length === 0) {
      if (a === "--server" && rawArgv[i + 1]) {
        const next = rawArgv[++i]!;
        if (leadingServer !== undefined && leadingServer !== next) {
          throw new Error(
            `Conflicting --profile/--server values ('${leadingServer}' vs '${next}').`,
          );
        }
        leadingServer = next;
        continue;
      }
      if (a.startsWith("--server=")) {
        const next = a.slice("--server=".length);
        if (leadingServer !== undefined && leadingServer !== next) {
          throw new Error(
            `Conflicting --profile/--server values ('${leadingServer}' vs '${next}').`,
          );
        }
        leadingServer = next;
        continue;
      }
      if (a === "--profile" && rawArgv[i + 1]) {
        const next = rawArgv[++i]!;
        if (leadingServer !== undefined && leadingServer !== next) {
          throw new Error(
            `Conflicting --profile/--server values ('${leadingServer}' vs '${next}').`,
          );
        }
        leadingServer = next;
        continue;
      }
      if (a.startsWith("--profile=")) {
        const next = a.slice("--profile=".length);
        if (leadingServer !== undefined && leadingServer !== next) {
          throw new Error(
            `Conflicting --profile/--server values ('${leadingServer}' vs '${next}').`,
          );
        }
        leadingServer = next;
        continue;
      }
      if (a === "--url" && rawArgv[i + 1]) {
        leadingUrl = rawArgv[++i]!;
        continue;
      }
      if (a.startsWith("--url=")) {
        leadingUrl = a.slice("--url=".length);
        continue;
      }
      if (a === "--token" && rawArgv[i + 1]) {
        leadingToken = rawArgv[++i]!;
        continue;
      }
      if (a.startsWith("--token=")) {
        leadingToken = a.slice("--token=".length);
        continue;
      }
    }
    argv.push(a);
  }
  const dashDashPos = argv.indexOf("--");
  const argsBeforeDashDash = dashDashPos >= 0 ? argv.slice(0, dashDashPos) : argv;
  const first = argv[0];
  if (
    first !== "rex" &&
    (argsBeforeDashDash.includes("--help") || argsBeforeDashDash.includes("-h") || first === "help")
  ) {
    printHelp();
    return;
  }
  const applyLeadingFlags = (parsed: CommonFlags): CommonFlags => {
    const mergedServer =
      leadingServer !== undefined && parsed.server !== undefined
        ? assignProfileOrServer(leadingServer, parsed.server)
        : (parsed.server ?? leadingServer);
    return {
      ...parsed,
      ...(mergedServer !== undefined ? { server: mergedServer } : {}),
      ...(leadingUrl !== undefined && parsed.url === undefined ? { url: leadingUrl } : {}),
      ...(leadingToken !== undefined && parsed.token === undefined ? { token: leadingToken } : {}),
    };
  };
  if (first === "mcp") {
    const mcpFlags = parseFlags(argv.slice(1));
    await handleMcpCommand(mcpFlags.passthroughArgs, applyLeadingFlags(mcpFlags));
    return;
  }
  if (first === "profile") {
    await handleProfileCommand(argv.slice(1));
    return;
  }
  if (first === "servers") {
    const serverFlags = parseFlags(argv.slice(1));
    await handleServersCommand(serverFlags.passthroughArgs, { json: serverFlags.json });
    return;
  }
  if (first === "host" || first === "terminal") {
    await handleHostOrTerminalCommand(first, argv.slice(1), {
      server: leadingServer,
      url: leadingUrl,
      token: leadingToken,
    });
    return;
  }

  const isSubcommand = first !== undefined && KNOWN_SUBCOMMANDS.has(first);
  const cmd = first === "extensions" ? "ext" : isSubcommand ? first : undefined;
  const passthroughFlags = !cmd && first !== undefined ? EXT_OWN_FLAGS[first] : undefined;
  const parsedFlags = parseFlags(isSubcommand ? argv.slice(1) : argv, {
    isCoreBindCmd:
      cmd === "daemon" ||
      cmd === "serve" ||
      (cmd === undefined && (first === undefined || first.startsWith("-"))),
    ...(passthroughFlags !== undefined ? { passthroughFlags } : {}),
  });
  const flags: CommonFlags = applyLeadingFlags(parsedFlags);

  // 1. stdio NDJSON RPC mode (`fk --mode rpc`)
  if (flags.mode === "rpc") {
    const { client } = await openClient(flags);
    await runStdioRpcServer(client);
    return;
  }

  // 2. Non-interactive one-shot prompt (`fk -p "..."`)
  if (flags.printPrompt !== undefined) {
    const { client } = await openClient(flags);
    try {
      const res = await client.sendMain(flags.printPrompt, {
        ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
      });
      const textOut = res.entry?.kind === "message" ? res.entry.text : "";
      process.stdout.write(res.reset ? "Segment reset cleanly.\n" : `${textOut}\n`);
    } finally {
      await client.close();
    }
    return;
  }

  // 3. Dynamic top-level extension CLI command dispatch (for example `fk automations list`)
  if (!cmd && first !== undefined && !first.startsWith("-")) {
    const { client } = await openClient(flags);
    try {
      const manifests = client.listExtensions ? await client.listExtensions() : [];
      let matched: { extId: string; cmdName: string } | null = null;
      for (const m of manifests) {
        for (const c of m.commands) {
          if (c.name === first) {
            matched = { extId: m.id, cmdName: c.name };
            break;
          }
        }
        if (matched) break;
      }
      if (!matched || !client.runExtensionCommand) {
        throw new Error(`Unknown command: ${first}. Run 'fk --help'.`);
      }
      const res = await client.runExtensionCommand(
        matched.extId,
        matched.cmdName,
        flags.passthroughArgs.slice(1),
      );
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else if (res.output) {
        process.stdout.write(`${res.output}\n`);
      }
      if (!res.ok) process.exit(1);
    } finally {
      await client.close();
    }
    return;
  }

  // 4. Default interactive client (`fk`, `fk tui`, or `fk rex`) -> Rust `fk-rex`
  if (!cmd || cmd === "tui" || cmd === "rex") {
    const subCmd = flags.passthroughArgs[0];
    const skipDaemon =
      flags.demo ||
      (cmd === "rex" &&
        (subCmd === "doctor" ||
          subCmd === "bench" ||
          flags.passthroughArgs.includes("--help") ||
          flags.passthroughArgs.includes("-h")));
    const binDir = resolveInvokedBinDir();
    const rexResolveOpts = binDir !== undefined ? { binDir } : {};
    if (skipDaemon) {
      const code = await launchRexClient(
        {
          ...(flags.demo ? { demo: true } : {}),
          ...(flags.url !== undefined ? { url: flags.url } : {}),
          ...(flags.token !== undefined ? { token: flags.token } : {}),
          ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
          ...(flags.theme !== undefined ? { theme: flags.theme } : {}),
          ...(cmd === "rex" || cmd === "tui" ? { passthroughArgs: flags.passthroughArgs } : {}),
        },
        rexResolveOpts,
      );
      if (code !== 0) process.exit(code);
      return;
    }

    const explicitServer = flags.url !== undefined ? null : resolveConfiguredServer(flags);
    const explicitSocket = flags.socket ?? process.env["PITCHFORK_SOCKET"]?.trim();
    const remoteUrl = flags.url ?? explicitServer?.baseUrl ?? process.env["PITCHFORK_URL"]?.trim();
    if (explicitSocket && !remoteUrl) {
      process.stderr.write(
        "fk-rex connects over HTTP/WS; pass --url <http://...> instead of --socket.\n",
      );
      process.exit(1);
    }

    let url = remoteUrl ? remoteUrl.replace(/\/$/, "") : undefined;
    let token = explicitServer ? explicitServer.apiToken : apiToken(flags.token);
    let dataDir = flags.dataDir;

    if (!url && flags.dataDir === undefined) {
      const active = resolveActiveServer(readServersConfig());
      if (active) {
        url = active.url;
        const explicitCliToken = flags.token?.trim();
        token =
          explicitCliToken && explicitCliToken.length > 0
            ? explicitCliToken
            : resolveServerToken(active);
      }
    }

    if (!url) {
      if (flags.embedded) {
        process.stderr.write(
          "--embedded is only supported with --mode rpc or -p; omit --embedded to connect fk-rex to fkd.\n",
        );
        process.exit(1);
      }
      const cfg = loadDaemonConfig({
        ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
        ...(flags.host !== undefined ? { host: flags.host } : {}),
        ...(flags.port !== undefined ? { port: flags.port } : {}),
        ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
        ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
      });
      const { record } = await ensureDaemonRunning({
        dataDir: cfg.dataDir,
        ...(flags.host !== undefined ? { host: flags.host } : {}),
        ...(flags.port !== undefined ? { port: flags.port } : {}),
        ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
        ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
      });
      url = record.url.replace(/\/$/, "");
      token = token ?? cfg.apiToken;
      dataDir = cfg.dataDir;
    }

    const code = await launchRexClient(
      {
        ...(url !== undefined ? { url } : {}),
        ...(token !== undefined ? { token } : {}),
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(flags.theme !== undefined ? { theme: flags.theme } : {}),
        ...(cmd === "rex" || cmd === "tui" ? { passthroughArgs: flags.passthroughArgs } : {}),
      },
      rexResolveOpts,
    );
    if (code !== 0) process.exit(code);
    return;
  }

  if (cmd === "daemon") {
    await handleDaemonCommand(flags);
    return;
  }

  if (cmd === "setup") {
    handleSetupCommand(flags);
    return;
  }

  if (cmd === "pair") {
    await handlePairCommand(flags);
    return;
  }

  if (cmd === "init") {
    const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
    const store = openDataStore(cfg.dataDir);
    const wiki = new GitWikiStore(path.join(cfg.dataDir, "wiki"));
    process.stdout.write(
      `Initialized Pitchfork in ${cfg.dataDir}\nWiki HEAD: ${wiki.getHeadCommit().slice(0, 12)}\nNodes: ${wiki.listPaths().join(", ")}\n`,
    );
    store.close();
    return;
  }

  if (cmd === "serve") {
    const config = loadDaemonConfig({
      ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
      ...(flags.host !== undefined ? { host: flags.host } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
      ...(flags.provider !== undefined ? { defaultProvider: flags.provider } : {}),
      ...(flags.model !== undefined ? { defaultModel: flags.model } : {}),
      ...(flags.unsafeAllowUnauthenticatedNetwork ? { allowUnauthenticatedNetwork: true } : {}),
    });
    const envPort = process.env["PITCHFORK_PORT"]?.trim();
    const hasExplicitPort =
      flags.port !== undefined ||
      Boolean(envPort) ||
      new SettingsStore(config.dataDir).read().daemon?.port !== undefined;
    const daemon = await startPitchforkDaemon({
      config,
      registerDiscovery: true,
      fallbackPortOnEaddrinuse: !hasExplicitPort,
    });
    process.stdout.write(
      `fkd listening on ${daemon.baseUrl} (pid ${process.pid}, data: ${config.dataDir})\n`,
    );
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      void daemon.close().then(() => process.exit(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  // Local offline frontmatter migration (`fk wiki migrate-frontmatter [--dir <path>] [--dry-run]`).
  if (cmd === "wiki" && flags.positional[0] === "migrate-frontmatter") {
    const { migrateWikiFrontmatter } = await import("@pitchfork/wiki");
    const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
    const rawDirIdx = argv.indexOf("--dir");
    const targetDir =
      rawDirIdx >= 0 && argv[rawDirIdx + 1]
        ? path.resolve(argv[rawDirIdx + 1]!)
        : path.join(cfg.dataDir, "wiki");
    const dryRun = argv.includes("--dry-run");
    const result = migrateWikiFrontmatter(targetDir, { dryRun });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${dryRun ? "[dry-run] " : ""}Scanned ${result.scanned} wiki files in ${result.wikiDir}: ${result.modified} modified, ${result.skipped} unchanged, ${result.errors} errors.\n`,
      );
      for (const f of result.files) {
        if (f.changed) {
          process.stdout.write(`  updated ${f.path} (removed: ${f.removedKeys.join(", ")})\n`);
        } else if (f.error) {
          process.stdout.write(`  error ${f.path}: ${f.error}\n`);
        }
      }
    }
    if (result.errors > 0) process.exit(1);
    return;
  }

  // Local offline lint does not require starting a daemon.
  if (cmd === "wiki" && flags.positional[0] === "lint") {
    const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
    const wiki = new GitWikiStore(path.join(cfg.dataDir, "wiki"));
    const results = wiki.lintAll();
    let failed = false;
    for (const [p, r] of results.entries()) {
      if (!r.ok) failed = true;
      process.stdout.write(
        `${r.ok ? "OK" : "ERR"} ${p} (${r.errors.length} errors, ${r.warnings.length} warnings)\n`,
      );
      for (const diag of [...r.errors, ...r.warnings]) {
        process.stdout.write(`  [${diag.severity}] ${diag.code}: ${diag.message}\n`);
      }
    }
    if (failed) process.exit(1);
    return;
  }

  // Single-file rich settings CLI (`fk settings ...`)
  if (cmd === "settings") {
    const [sub = "show", key, ...rest] = flags.positional;
    const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
    const localStore = new SettingsStore(cfg.dataDir);

    if (sub === "path") {
      process.stdout.write(`${localStore.filePath}\n`);
      return;
    }
    if (sub === "edit") {
      const targetFile = localStore.ensureMaterialized();
      const editor = process.env["VISUAL"] || process.env["EDITOR"] || "vi";
      await new Promise<void>((resolve, reject) => {
        const child = spawn(editor, [targetFile], { stdio: "inherit" });
        child.on("exit", () => resolve());
        child.on("error", reject);
      });
      try {
        const parsed = parseSettingsJsonc(fs.readFileSync(targetFile, "utf8"));
        const issues = localStore.validateRaw(parsed);
        if (issues.length > 0) {
          process.stderr.write(
            `Settings validation failed:\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n")}\n`,
          );
          process.exit(1);
        }
        process.stdout.write(
          `Valid settings saved at ${targetFile} (fkd reloads automatically).\n`,
        );
      } catch (err) {
        process.stderr.write(
          `Invalid JSON/JSONC in ${targetFile}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      }
      return;
    }
    if (sub === "validate") {
      if (!fs.existsSync(localStore.filePath)) {
        process.stdout.write(
          `OK (${localStore.filePath} not yet created; using schema defaults)\n`,
        );
        return;
      }
      const parsed = parseSettingsJsonc(fs.readFileSync(localStore.filePath, "utf8"));
      const issues = localStore.validateRaw(parsed);
      if (issues.length > 0) {
        process.stderr.write(
          `Validation failed (${issues.length} issue(s)):\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n")}\n`,
        );
        process.exit(1);
      }
      process.stdout.write(`OK (${localStore.filePath})\n`);
      return;
    }

    const { client } = await openClient(flags);
    try {
      if (sub === "schema" && client.mcpCallTool) {
        const data = await client.mcpCallTool("settings_read", { include_schema: true });
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
      }
      if (sub === "get" && key && client.mcpCallTool) {
        const data = (await client.mcpCallTool("settings_read", { key })) as { value?: unknown };
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        } else {
          process.stdout.write(
            `${typeof data.value === "string" ? data.value : JSON.stringify(data.value)}\n`,
          );
        }
        return;
      }
      if (sub === "set" && key && rest.length > 0 && client.mcpCallTool) {
        const rawVal = rest.join(" ");
        const data = await client.mcpCallTool("settings_set", { key, value: rawVal });
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
      }
      if (sub === "unset" && key && client.mcpCallTool) {
        const data = await client.mcpCallTool("settings_set", { key, unset: true });
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
      }
      if (client.mcpCallTool) {
        const data = await client.mcpCallTool("settings_read", {});
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${JSON.stringify(localStore.readResolved(), null, 2)}\n`);
    } finally {
      await client.close();
    }
    return;
  }

  // Extension lifecycle CLI (`fk ext ...`)
  if (cmd === "ext") {
    const extArgs = flags.passthroughArgs;
    const sub = extArgs[0] ?? "list";
    const cfg = loadDaemonConfig(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {});
    const hasRemoteTarget = Boolean(
      flags.server !== undefined ||
        flags.url !== undefined ||
        flags.socket !== undefined ||
        process.env["PITCHFORK_URL"]?.trim() ||
        process.env["PITCHFORK_SOCKET"]?.trim(),
    );

    const resolveRemoteBase = (): { readonly baseUrl: string; readonly token?: string } => {
      // Explicit CLI --url always takes precedence over saved profiles so a
      // profile never overrides the target URL or leaks its bearer token.
      if (flags.url !== undefined) {
        const tok = apiToken(flags.token);
        return {
          baseUrl: flags.url.replace(/\/$/, ""),
          ...(tok !== undefined ? { token: tok } : {}),
        };
      }
      const fromServer = resolveConfiguredServer(flags);
      if (fromServer) {
        return {
          baseUrl: fromServer.baseUrl,
          ...(fromServer.apiToken !== undefined ? { token: fromServer.apiToken } : {}),
        };
      }
      const rawUrl = process.env["PITCHFORK_URL"]?.trim();
      if (!rawUrl) {
        throw new Error(
          "Remote extension mutation requires --url <http://...> or --server <name-or-id>",
        );
      }
      const tok = apiToken(flags.token);
      return { baseUrl: rawUrl.replace(/\/$/, ""), ...(tok !== undefined ? { token: tok } : {}) };
    };

    if (
      flags.server !== undefined &&
      (sub === "new" ||
        sub === "init" ||
        sub === "install" ||
        sub === "uninstall" ||
        sub === "doctor")
    ) {
      throw new Error(
        `fk ext ${sub} operates on local files and cannot be used with --server '${flags.server}'`,
      );
    }

    if (sub === "new" || sub === "init") {
      let id: string | undefined;
      let targetDir: string | undefined;
      let template: ExtensionScaffoldTemplate = sub === "new" ? "tool" : "view";
      let force = false;
      const requireValue = (flagName: string, next: string | undefined): string => {
        if (next === undefined || next.trim() === "" || next.startsWith("-")) {
          throw new Error(`Missing value for ${flagName}`);
        }
        return next;
      };
      for (let i = 1; i < extArgs.length; i++) {
        const a = extArgs[i]!;
        if (a === "--dir") {
          targetDir = requireValue("--dir", extArgs[++i]);
        } else if (a.startsWith("--dir=")) {
          targetDir = requireValue("--dir", a.slice("--dir=".length));
        } else if (a === "--template") {
          template = requireValue("--template", extArgs[++i]) as ExtensionScaffoldTemplate;
        } else if (a.startsWith("--template=")) {
          template = requireValue(
            "--template",
            a.slice("--template=".length),
          ) as ExtensionScaffoldTemplate;
        } else if (a === "--force") {
          force = true;
        } else if (a.startsWith("-")) {
          throw new Error(`Unknown flag for fk ext ${sub}: '${a}'`);
        } else if (!id) {
          id = a;
        } else {
          throw new Error(`Unexpected argument for fk ext ${sub}: '${a}'`);
        }
      }
      if (!id) {
        throw new Error(
          `Usage: fk ext ${sub} <id> [--dir <path>] [--template tool|view|provider|full] [--force]`,
        );
      }
      const scaffold = initExtensionScaffold({
        id,
        template,
        force,
        ...(targetDir !== undefined ? { targetDir } : {}),
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...scaffold }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Scaffolded ${scaffold.template} extension '${scaffold.id}' in ${scaffold.dir}\nFiles: ${scaffold.files.map((f) => path.relative(scaffold.dir, f)).join(", ")}\nNext: cd ${scaffold.dir} && node --test && fk ext install .\n`,
        );
      }
      return;
    }

    if (sub === "install") {
      let sourceDir: string | undefined;
      let approveFlag = false;
      for (let i = 1; i < extArgs.length; i++) {
        const a = extArgs[i]!;
        if (a === "--approve") approveFlag = true;
        else if (a.startsWith("-")) throw new Error(`Unknown flag for fk ext install: '${a}'`);
        else if (!sourceDir) sourceDir = a;
        else throw new Error(`Unexpected argument for fk ext install: '${a}'`);
      }
      if (!sourceDir) throw new Error("Usage: fk ext install <local-dir> [--approve] [--json]");
      const interactive = !approveFlag && Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const res = await installLocalExtensionWithReview({
        dataDir: cfg.dataDir,
        sourceDir,
        approve: approveFlag,
        ...(interactive
          ? { confirmApprove: (review) => confirmCapabilitiesIfInteractive(review) }
          : {}),
      });
      const caps = res.manifest.capabilities ?? [];
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, id: res.id, version: res.manifest.version, installedDir: res.installedDir, capabilities: caps, approved: res.entry.approved, enabled: res.entry.enabled, digest: res.digest, review: res.review }, null, 2)}\n`,
        );
      } else {
        if (!approveFlag && !interactive) {
          process.stdout.write(`${formatExtensionReviewCard(res.review)}\n\n`);
        }
        const statusLine = res.entry.approved
          ? `approved (${res.review.digestPrefix}...)`
          : `unapproved (fail-closed; review above, then run 'fk ext approve ${res.id}' and 'fk ext reload')`;
        process.stdout.write(
          `Installed '${res.id}' (${res.manifest.version}) -> ${res.installedDir}\nCapabilities: ${caps.length > 0 ? caps.join(", ") : "(none)"}\nStatus: ${statusLine}\n`,
        );
      }
      return;
    }

    if (sub === "doctor") {
      const report = runExtensionDoctor(cfg.dataDir);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Extension doctor (${report.extensionsDir}): ${report.ok ? "OK" : "ISSUES FOUND"} (${report.extensions.length} installed, ${report.issues.length} issue(s))\n`,
        );
        for (const issue of report.issues) {
          process.stdout.write(
            `  [${issue.severity}] ${issue.code}${issue.extensionId ? ` (${issue.extensionId})` : ""}: ${issue.message}\n`,
          );
        }
      }
      if (!report.ok) process.exit(1);
      return;
    }

    if (sub === "uninstall") {
      const id = extArgs[1];
      if (!id) throw new Error("Usage: fk ext uninstall <id>");
      const res = uninstallExtension(cfg.dataDir, id);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, id, ...res }, null, 2)}\n`);
      } else {
        process.stdout.write(`Uninstalled '${id}'\n`);
      }
      return;
    }

    if (sub === "enable" || sub === "disable" || sub === "approve") {
      const id = extArgs[1];
      if (!id) throw new Error(`Usage: fk ext ${sub} <id>`);
      if (hasRemoteTarget) {
        const target = resolveRemoteBase();
        const res = await fetch(
          `${target.baseUrl}/api/v1/extensions/${encodeURIComponent(id)}/${sub}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
            },
            body: "{}",
          },
        );
        const text = await res.text();
        const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else if (!res.ok) {
          throw new Error(String(payload["error"] ?? `HTTP ${res.status}`));
        } else {
          process.stdout.write(`${sub}: ${id} ok\n`);
        }
        if (!res.ok) process.exit(1);
        return;
      }
      if (sub === "enable") {
        const entry = setInstalledExtensionEnabled(cfg.dataDir, id, true);
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, ...entry }, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Enabled '${id}'${entry.approved ? "" : " (still unapproved; run 'fk ext approve " + id + "')"}\n`,
          );
        }
        return;
      }
      if (sub === "disable") {
        const entry = setInstalledExtensionEnabled(cfg.dataDir, id, false);
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, ...entry }, null, 2)}\n`);
        } else {
          process.stdout.write(`Disabled '${id}'\n`);
        }
        return;
      }
      const res = approveInstalledExtension(cfg.dataDir, id);
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, ...res.entry, escalatedCapabilities: res.escalatedCapabilities }, null, 2)}\n`,
        );
      } else {
        const caps = res.entry.approvedCapabilities ?? [];
        process.stdout.write(
          `Approved '${id}' (${res.entry.version}) with capabilities: ${caps.length > 0 ? caps.join(", ") : "(none)"}\n`,
        );
      }
      return;
    }

    if (sub === "list" && !hasRemoteTarget) {
      const discovery = discoverInstalledExtensions(cfg.dataDir);
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ extensions: discovery.discovered, registryOk: discovery.registryOk, ...(discovery.registryError !== undefined ? { registryError: discovery.registryError } : {}) }, null, 2)}\n`,
        );
        return;
      }
      if (!discovery.registryOk) {
        process.stderr.write(`Registry error: ${discovery.registryError}\n`);
      }
      if (discovery.discovered.length === 0) {
        process.stdout.write("No extensions installed.\n");
        return;
      }
      for (const ext of discovery.discovered) {
        const caps = ext.capabilities.length > 0 ? ext.capabilities.join(", ") : "(none)";
        process.stdout.write(
          `${ext.id} (${ext.version}) [${ext.status}] enabled=${ext.enabled} approved=${ext.approved} caps=${caps}${ext.error ? ` — ${ext.error}` : ""}\n`,
        );
      }
      return;
    }
  }
  const { client } = await openClient(flags);

  try {
    if (cmd === "ledger") {
      const rest = argv.slice(1);
      const searchIdx = rest.indexOf("--search");
      if (searchIdx !== -1 && rest[searchIdx + 1]) {
        const hits = await client.search(rest[searchIdx + 1]!);
        process.stdout.write(`${JSON.stringify({ hits }, null, 2)}\n`);
        return;
      }
      const limitIdx = rest.indexOf("--limit");
      const limit = limitIdx !== -1 && rest[limitIdx + 1] ? Number(rest[limitIdx + 1]!) : 20;
      const data = await client.readLedger({ limit });
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }

    if (cmd === "thread") {
      const [sub, id, ...tail] = flags.positional;
      if (sub === "list") {
        process.stdout.write(
          `${JSON.stringify({ threads: await client.listThreads() }, null, 2)}\n`,
        );
      } else if (sub === "read" && id) {
        process.stdout.write(`${JSON.stringify(await client.readThread(id), null, 2)}\n`);
      } else if (sub === "fork" && client.forkThread) {
        const rest = argv.slice(2);
        let title = "";
        let goal = "";
        let role: "supervisor" | "worker" | "reviewer" = "worker";
        let prompt = "";
        let cwd: string | undefined;
        let workspace: "shared" | "worktree" | "private" | undefined;
        let host: string | undefined;
        const wikiPaths: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (a === "--title" && rest[i + 1]) title = rest[++i]!;
          else if (a === "--goal" && rest[i + 1]) goal = rest[++i]!;
          else if (a === "--role" && rest[i + 1])
            role = rest[++i]! as "supervisor" | "worker" | "reviewer";
          else if (a === "--prompt" && rest[i + 1]) prompt = rest[++i]!;
          else if (a === "--cwd" && rest[i + 1]) cwd = rest[++i]!;
          else if (a === "--workspace" && rest[i + 1])
            workspace = rest[++i]! as "shared" | "worktree" | "private";
          else if (a === "--host" && rest[i + 1]) host = rest[++i]!;
          else if (a === "--wiki" && rest[i + 1]) wikiPaths.push(rest[++i]!);
        }
        if (!prompt && id && !id.startsWith("-")) prompt = [id, ...tail].join(" ");
        if (!title) title = prompt.slice(0, 60) || "CLI worker";
        if (!goal) goal = title;
        const thread = await client.forkThread({
          title,
          goal,
          role,
          prompt,
          wikiPaths: wikiPaths.length > 0 ? wikiPaths : ["/root.md"],
          ...(cwd !== undefined ? { cwd } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(host !== undefined ? { host } : {}),
          ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
          ...(flags.model !== undefined ? { model: flags.model } : {}),
        });
        process.stdout.write(`${JSON.stringify({ thread }, null, 2)}\n`);
      } else if (sub === "send" && id && tail.length > 0) {
        const res = await client.sendThread(id as never, tail.join(" "), {
          ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
          ...(flags.model !== undefined ? { model: flags.model } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else if (sub === "wait" && id && client.waitThreads) {
        const ids = [id, ...tail].filter((s) => !s.startsWith("-"));
        const threads = await client.waitThreads(ids as never, 60_000);
        process.stdout.write(`${JSON.stringify({ threads }, null, 2)}\n`);
      } else if (sub === "land" && id && client.landThread) {
        const summary = tail.join(" ") || "Landed via CLI";
        const thread = await client.landThread(id as never, summary);
        process.stdout.write(`${JSON.stringify({ thread }, null, 2)}\n`);
      } else if (sub === "discard" && id) {
        const reason = tail.join(" ") || "Discarded via CLI";
        process.stdout.write(
          `${JSON.stringify({ thread: await client.discardThread(id as never, reason) }, null, 2)}\n`,
        );
      } else {
        throw new Error(
          "Usage: fk thread list | read <id> | fork --title T --prompt P [--role worker|supervisor|reviewer] [--workspace shared|worktree|private] | send <id> <msg> | wait <id...> | land <id> <summary> | discard <id> [reason]",
        );
      }
      return;
    }

    if (cmd === "inbox") {
      const [sub, id, ...tail] = flags.positional;
      if (!sub || sub === "list") {
        if (!client.getInbox) throw new Error("This client does not support Inbox");
        const inbox = await client.getInbox();
        if (flags.json) {
          // Preserve the JSON shape, including source details only for visible rows.
          const approvals = [];
          const items = [];
          const proposalIds = new Set<string>();
          for (const row of inbox.canonicalItems) {
            if (row.sourceKind === "approval" || row.sourceKind === "ask_human")
              approvals.push(row.payload);
            if (["task", "extension", "alert"].includes(row.sourceKind)) items.push(row.payload);
            if (row.sourceKind === "wiki" && Array.isArray(row.payload["proposalIds"])) {
              for (const id of row.payload["proposalIds"]) proposalIds.add(id);
            }
          }
          const proposals = inbox.proposals.filter((p) => proposalIds.has(p.id));
          process.stdout.write(
            `${JSON.stringify({ ...inbox, approvals, proposals, items }, null, 2)}\n`,
          );
        } else {
          const paths = new Map<string, string>(inbox.proposals.map((p) => [p.id, p.path]));
          const lines = inbox.canonicalItems.flatMap((row) => {
            const ids = row.payload["proposalIds"];
            if (row.sourceKind === "wiki" && Array.isArray(ids) && ids.length > 1) {
              return [
                `[wiki] ${row.title}  ${row.body}`,
                ...ids.map((id) => `  ${id}  ${paths.get(id) ?? "(path unavailable)"}`),
              ];
            }
            return [`[${row.sourceKind}] ${row.sourceId}  ${row.title}  ${row.body}`];
          });
          process.stdout.write(lines.length > 0 ? `${lines.join("\n")}\n` : "Inbox is clear.\n");
        }
        return;
      }
      if (sub === "approve" && id) {
        if (isProposalId(id)) {
          process.stdout.write(
            `${JSON.stringify(await client.approveWikiProposal(id), null, 2)}\n`,
          );
        } else {
          process.stdout.write(
            `${JSON.stringify(await client.resolveApproval(id as never, { kind: "approval", decision: "allow" }), null, 2)}\n`,
          );
        }
        return;
      }
      if (sub === "deny" && id) {
        const reason = tail.join(" ") || "Denied via CLI";
        if (isProposalId(id)) {
          process.stdout.write(
            `${JSON.stringify(await client.rejectWikiProposal(id, reason), null, 2)}\n`,
          );
        } else {
          process.stdout.write(
            `${JSON.stringify(await client.resolveApproval(id as never, { kind: "approval", decision: "deny", reason }), null, 2)}\n`,
          );
        }
        return;
      }
      if (sub === "answer" && id && tail.length > 0) {
        const answer = tail.join(" ");
        process.stdout.write(
          `${JSON.stringify(
            await client.resolveApproval(id as never, {
              kind: "user_question",
              answers: [answer],
              freeText: answer,
            }),
            null,
            2,
          )}\n`,
        );
        return;
      }
      throw new Error(
        "Usage: fk inbox [list | approve <id> | deny <id> [reason] | answer <id> <text>]",
      );
    }

    if (cmd === "wiki") {
      const [sub, target, ...tail] = flags.positional;
      if (sub === "tree") {
        process.stdout.write(`${JSON.stringify(await client.wikiTree(), null, 2)}\n`);
      } else if (sub === "read" && target) {
        process.stdout.write(
          `${JSON.stringify({ node: await client.wikiRead(target) }, null, 2)}\n`,
        );
      } else if (sub === "pending") {
        process.stdout.write(
          `${JSON.stringify({ proposals: await client.wikiProposals("pending") }, null, 2)}\n`,
        );
      } else if (sub === "approve" && target) {
        if (target === "--all") {
          const pending = await client.wikiProposals("pending");
          const approved = [];
          for (const p of pending) {
            approved.push(await client.approveWikiProposal(p.id));
          }
          process.stdout.write(
            `${JSON.stringify({ count: approved.length, approved }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(
            `${JSON.stringify(await client.approveWikiProposal(target as never), null, 2)}\n`,
          );
        }
      } else if (sub === "reject" && target) {
        if (target === "--all") {
          const reason = tail.join(" ") || "Rejected change set via CLI";
          const pending = await client.wikiProposals("pending");
          const rejected = [];
          for (const p of pending) {
            rejected.push(await client.rejectWikiProposal(p.id, reason));
          }
          process.stdout.write(
            `${JSON.stringify({ count: rejected.length, rejected }, null, 2)}\n`,
          );
        } else {
          const reason = tail.join(" ") || "Rejected via CLI";
          process.stdout.write(
            `${JSON.stringify({ proposal: await client.rejectWikiProposal(target as never, reason) }, null, 2)}\n`,
          );
        }
      } else {
        throw new Error(
          "Usage: fk wiki tree | read <path> | lint | pending | approve <id|--all> | reject <id|--all> [reason]",
        );
      }
      return;
    }

    if (cmd === "ext") {
      const [sub, extId, target, ...rest] = flags.passthroughArgs;
      if (!sub || sub === "list") {
        const list = client.listExtensions ? await client.listExtensions() : [];
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ extensions: list }, null, 2)}\n`);
        } else if (list.length === 0) {
          process.stdout.write("No extensions loaded.\n");
        } else {
          for (const ext of list) {
            process.stdout.write(
              `${ext.id} (${ext.version}) — ${ext.description}\n  views: ${ext.views.map((v) => v.id).join(", ") || "-"}  commands: ${ext.commands.map((c) => c.name).join(", ") || "-"}  tools: ${ext.tools.length}\n`,
            );
          }
        }
        return;
      }
      if (sub === "view" && extId && target && client.getExtensionView) {
        const view = await client.getExtensionView(extId, target);
        process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
        return;
      }
      if (sub === "action" && extId && target && client.invokeExtensionAction) {
        const payload = rest[0] ? (JSON.parse(rest[0]) as Record<string, unknown>) : {};
        const res = await client.invokeExtensionAction(extId, target, payload);
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        if (!res.ok) process.exit(1);
        return;
      }
      if (sub === "run" && extId && target && client.runExtensionCommand) {
        const res = await client.runExtensionCommand(extId, target, rest);
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else if (res.output) {
          process.stdout.write(`${res.output}\n`);
        }
        if (!res.ok) process.exit(1);
        return;
      }
      if (sub === "reload" && client.reloadExtensions) {
        const res = await client.reloadExtensions();
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Reloaded user extensions: loaded=[${res.loaded.join(", ")}] unloaded=[${res.unloaded.join(", ")}] errors=${res.errors.length}\n`,
          );
          for (const e of res.errors) {
            process.stdout.write(`  ERR ${e.entry}: ${e.error}\n`);
          }
        }
        if (res.errors.length > 0) process.exit(1);
        return;
      }
      throw new Error(
        "Usage: fk ext list | new <name> [--dir <path>] [--template tool|view|provider|full] [--force] | init <id> [--dir <path>] | install <local-dir> [--approve] | enable <id> | disable <id> | approve <id> | uninstall <id> | doctor | view <ext> <view> | action <ext> <action> [json] | run <ext> <cmd> [args...] | reload",
      );
    }

    if (cmd === "attach") {
      const uri = flags.positional[0] ?? "";
      const rest = argv.slice(1);
      let title = uri;
      let summary = "";
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--title" && rest[i + 1]) title = rest[++i]!;
        else if (rest[i] === "--summary" && rest[i + 1]) summary = rest[++i]!;
      }
      const data = await client.attachSession({
        uri,
        provider: flags.provider ?? "pi",
        title,
        summary,
      });
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
  } finally {
    await client.close();
  }
}

if (isDirectEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`fk error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
