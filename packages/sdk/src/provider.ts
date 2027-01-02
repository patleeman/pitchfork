/**
 * `@pitchfork/sdk/provider` — Provider adapter contracts, portable CLI/process
 * helpers, skill scanning, and ACP dialect bridge helpers.
 *
 * Self-contained with zero dependencies on unpublished workspace packages.
 */
import type { ChildProcess, StdioOptions } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { assertValidProviderAdapter, defineProvider, PROVIDER_ID_RE } from "./provider-core.js";
import type {
  ActiveSegment,
  CanonicalEvent,
  ExecutionOptions,
  HealthState,
  HealthStatus,
  HydrationContext,
  InstructionMode,
  InteractionRequestPayload,
  InteractionResponse,
  McpServerBinding,
  ModelInfo,
  PermissionMode,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderEnvContribution,
  ProviderEnvHealthCheck,
  ProviderEnvHealthResult,
  QuotaSnapshot,
  QuotaWindow,
  RecoveryHintKind,
  SegmentConfig,
  SegmentRecord,
  SkillDescriptor,
  SteerInput,
  SteerMode,
  StopIntent,
  TokenUsage,
  TurnInput,
  TurnTerminalStatus,
} from "./types.js";

export { assertValidProviderAdapter, defineProvider, PROVIDER_ID_RE };

export type {
  ActiveSegment,
  CanonicalEvent,
  ExecutionOptions,
  HealthState,
  HealthStatus,
  HydrationContext,
  InstructionMode,
  InteractionRequestPayload,
  InteractionResponse,
  McpServerBinding,
  ModelInfo,
  PermissionMode,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderEnvContribution,
  ProviderEnvHealthCheck,
  ProviderEnvHealthResult,
  QuotaSnapshot,
  QuotaWindow,
  RecoveryHintKind,
  SegmentConfig,
  SegmentRecord,
  SkillDescriptor,
  SteerInput,
  SteerMode,
  StopIntent,
  TokenUsage,
  TurnInput,
  TurnTerminalStatus,
};

export const DEFAULT_MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_STDERR_BUFFER_BYTES = 4096;

const execFileAsync = promisify(execFile);

export async function runCliQuick(
  bin: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string;
}> {
  try {
    const res = await execFileAsync(bin, [...args], {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      timeout: options?.timeoutMs ?? 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? String(error),
      ...(err.code !== undefined ? { code: err.code } : {}),
    };
  }
}

/**
 * Resolves an executable name on `PATH` (respecting `PATHEXT` on Windows and
 * execute permissions on POSIX). Returns `null` when not found.
 */
export function resolveExecutablePath(
  name: string,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly extraDirs?: readonly string[] },
): string | null {
  if (!name || name.includes("\0")) return null;
  const env = options?.env ?? process.env;
  const isWin = process.platform === "win32";
  const pathSep = isWin ? ";" : ":";
  const exts = isWin ? (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];

  const isExecutable = (candidate: string): boolean => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
      if (!isWin) {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  if (path.isAbsolute(name) || name.includes("/") || (isWin && name.includes("\\"))) {
    if (isExecutable(name)) return path.resolve(name);
    for (const ext of exts) {
      if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) {
        const candidate = `${name}${ext}`;
        if (isExecutable(candidate)) return path.resolve(candidate);
      }
    }
    return null;
  }

  const dirs = [
    ...(options?.extraDirs ?? []),
    ...(env["PATH"] ?? env["Path"] ?? "").split(pathSep).filter(Boolean),
  ];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** Runs `<bin> --version` (or custom args) and returns the first clean version token/line. */
export async function readCliVersion(
  bin: string,
  options?: {
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<string | null> {
  const res = await runCliQuick(bin, options?.args ?? ["--version"], {
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(options?.env ? { env: options.env } : {}),
    timeoutMs: options?.timeoutMs ?? 5_000,
  });
  if (!res.ok) return null;
  const line = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return null;
  const match = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(line);
  return match?.[1] ?? line.slice(0, 64);
}

/** Scans Agent Skills directories (`<dir>/<slug>/SKILL.md`) for lightweight metadata. */
export function scanSkillFiles(skillDirs: readonly string[]): {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
}[] {
  const out: {
    slug: string;
    name: string;
    description: string;
    filePath: string;
  }[] = [];
  const seen = new Set<string>();
  for (const root of skillDirs) {
    if (!root || !fs.existsSync(root)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const slug = entry.name;
      if (seen.has(slug)) continue;
      const skillFile = path.join(root, slug, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(skillFile, "utf8");
      } catch {
        continue;
      }
      const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
      let name = slug;
      let description = "";
      if (fmMatch?.[1]) {
        for (const line of fmMatch[1].split(/\r?\n/)) {
          const kv = /^(name|description)\s*:\s*(.*)$/.exec(line.trim());
          if (!kv) continue;
          const val = (kv[2] ?? "").trim().replace(/^["']|["']$/g, "");
          if (kv[1] === "name" && val) name = val;
          if (kv[1] === "description" && val) description = val;
        }
      }
      seen.add(slug);
      out.push({ slug, name, description, filePath: skillFile });
    }
  }
  return out;
}

export function buildHydratedTurnPrompt(text: string, hydration?: HydrationContext): string {
  if (!hydration) return text;
  const parts: string[] = ["<pitchfork_hydration>"];
  if (hydration.goal) parts.push(`<goal>${hydration.goal}</goal>`);
  if (hydration.activeThreadsSummary && hydration.activeThreadsSummary !== "(none)") {
    parts.push(`<active_threads>\n${hydration.activeThreadsSummary}\n</active_threads>`);
  }
  if (hydration.userMessages && hydration.userMessages.length > 0) {
    parts.push(`<user_messages>\n${hydration.userMessages.join("\n\n")}\n</user_messages>`);
  }
  if (hydration.contextRefs && hydration.contextRefs.length > 0) {
    parts.push(`<context_refs>\n${hydration.contextRefs.join("\n")}\n</context_refs>`);
  }
  if (
    hydration.recentEntriesText &&
    hydration.recentEntriesText !== "(empty ledger)" &&
    hydration.recentEntriesText !== "(new thread)"
  ) {
    parts.push(`<recent_history>\n${hydration.recentEntriesText}\n</recent_history>`);
  }
  if (hydration.extraSections && hydration.extraSections.length > 0) {
    const clean = hydration.extraSections.map((s) => s.trim()).filter(Boolean);
    if (clean.length > 0) {
      parts.push(`<hydration_notes>\n${clean.join("\n\n")}\n</hydration_notes>`);
    }
  }
  parts.push("</pitchfork_hydration>");
  if (parts.length === 2) return text;
  return `${parts.join("\n")}\n\n${text}`;
}

export function classifyRecoveryHint(message: string): {
  readonly hint: RecoveryHintKind;
  readonly retryable: boolean;
} | null {
  const lower = message.toLowerCase();
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("not signed in") ||
    lower.includes("auth required") ||
    lower.includes("login")
  ) {
    return { hint: "auth_required", retryable: false };
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("quota exceeded") ||
    lower.includes("too many requests") ||
    lower.includes("resource_exhausted")
  ) {
    return { hint: "rate_limited", retryable: true };
  }
  if (
    lower.includes("session not found") ||
    lower.includes("conversation not found") ||
    lower.includes("session expired") ||
    lower.includes("archived")
  ) {
    return { hint: "session_expired", retryable: false };
  }
  return null;
}

const PERMANENT_ERROR_PATTERNS = [
  "invalid api key",
  "invalid_api_key",
  "invalid authentication",
  "unauthorized",
  "authentication",
  "forbidden",
  "invalid model",
  "model not found",
  "unknown model",
  "unsupported model",
  "does not exist",
] as const;

const TRANSIENT_ERROR_PATTERNS = [
  "engine stopped",
  "next request restarts",
  "illegal memory access",
  "hip error",
  "hipoutofmemory",
  "cuda error",
  "cuda out of memory",
  "cublas",
  "cudnn",
  "device-side assert",
  "upstream error",
  "upstream connect error",
  "bad gateway",
  "service unavailable",
  "gateway timeout",
  "connection reset",
  "socket hang up",
  "socket disconnected",
  "broken pipe",
  "network error",
  "fetch failed",
  "epipe",
  "econnrefused",
  "etimedout",
] as const;

export function isRetryableTransportError(message: string): boolean {
  const lower = message.toLowerCase();
  if (PERMANENT_ERROR_PATTERNS.some((p) => lower.includes(p))) return false;
  if (TRANSIENT_ERROR_PATTERNS.some((p) => lower.includes(p))) return true;
  return (
    lower.includes("429") ||
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("overloaded") ||
    lower.includes("timeout") ||
    lower.includes("econnreset") ||
    lower.includes("rate limit")
  );
}

export interface AttachLineReaderOptions {
  readonly maxBufferBytes?: number;
  readonly onError?: (error: Error) => void;
}

export function attachLineReader(
  stream: Readable,
  onLine: (line: string) => void,
  options?: AttachLineReaderOptions,
): void {
  const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_LINE_BUFFER_BYTES;
  let buffer = "";
  let discardingOverflow = false;
  stream.setEncoding("utf8");
  stream.on("error", (err: Error) => {
    options?.onError?.(err);
  });
  stream.on("data", (chunk: string) => {
    let data = chunk;
    if (discardingOverflow) {
      const dropNl = data.indexOf("\n");
      if (dropNl === -1) return;
      data = data.slice(dropNl + 1);
      discardingOverflow = false;
    }
    buffer += data;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      onLine(line);
      nl = buffer.indexOf("\n");
    }
    if (buffer.length > maxBufferBytes) {
      buffer = "";
      discardingOverflow = true;
      options?.onError?.(
        new Error(`Line buffer exceeded ${maxBufferBytes} bytes; dropping oversized line`),
      );
    }
  });
  stream.on("end", () => {
    if (!discardingOverflow && buffer.length > 0) {
      onLine(buffer.replace(/\r$/, ""));
      buffer = "";
    }
  });
}

export class AsyncEventQueue<T = CanonicalEvent> implements AsyncIterable<T> {
  readonly #buffer: T[] = [];
  readonly #waiters: ((res: IteratorResult<T>) => void)[] = [];
  #closed = false;

  push(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#buffer.push(item);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      this.#waiters.shift()!({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.#buffer.length > 0) {
          return Promise.resolve({ value: this.#buffer.shift()!, done: false });
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.#waiters.push(resolve);
        });
      },
    };
  }
}

export function summarizeToolValue(value: unknown, ok: boolean): string {
  if (typeof value === "string") {
    const first = value.trim().split("\n")[0] ?? "";
    return first.slice(0, 140) || (ok ? "ok" : "error");
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec["summary"] === "string") return rec["summary"].slice(0, 140);
    if (typeof rec["exitCode"] === "number") return `exit ${rec["exitCode"]}`;
  }
  return ok ? "ok" : "error";
}

export interface KillableProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once?(event: "exit", listener: (...args: unknown[]) => void): unknown;
  off?(event: "exit", listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: "exit", listener: (...args: unknown[]) => void): unknown;
}

export function killProcessGroup(
  proc: KillableProcess,
  signal: NodeJS.Signals = "SIGTERM",
  graceMs = 1_500,
): void {
  const pid = proc.pid;
  let usedProcessGroup = false;
  const sendGroupOrDirect = (sig: NodeJS.Signals): void => {
    if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, sig);
        usedProcessGroup = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // Child may already have exited.
    }
  };

  const isGroupAlive = (): boolean => {
    if (!usedProcessGroup || typeof pid !== "number" || pid <= 0) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };

  sendGroupOrDirect(signal);
  if (graceMs <= 0 || ((proc.exitCode !== null || proc.signalCode !== null) && !isGroupAlive())) {
    return;
  }

  let cleared = false;
  const detachExitListener = (): void => {
    if (typeof proc.off === "function") proc.off("exit", onExit);
    else if (typeof proc.removeListener === "function") proc.removeListener("exit", onExit);
  };
  const timer = setTimeout(() => {
    cleared = true;
    detachExitListener();
    if (usedProcessGroup && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, 0);
        process.kill(-pid, "SIGKILL");
      } catch (err) {
        void err;
      }
      return;
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch (err) {
        void err;
      }
    }
  }, graceMs);
  const onExit = (): void => {
    detachExitListener();
    if (cleared || isGroupAlive()) return;
    cleared = true;
    clearTimeout(timer);
  };
  if (typeof proc.once === "function") proc.once("exit", onExit);
  timer.unref?.();
}

export interface PortableProcessOptions {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdio?: StdioOptions;
  readonly stderrLimitBytes?: number;
  readonly maxLineBufferBytes?: number;
  readonly onStdoutLine?: (line: string) => void;
  readonly onLineError?: (error: Error) => void;
  readonly onStdinError?: (error: Error) => void;
  readonly onError?: (error: Error) => void;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  readonly onClose?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface PortableProcess {
  readonly proc: ChildProcess;
  readonly stderr: () => string;
  readonly writeLine: (line: string) => boolean;
  readonly endStdin: () => void;
  readonly kill: (signal?: NodeJS.Signals, graceMs?: number) => void;
}

/**
 * Spawns a provider CLI subprocess in its own POSIX process group (`detached: true`),
 * with bounded stderr capture, safe stdin error handling, and group termination.
 */
export function spawnPortableProcess(options: PortableProcessOptions): PortableProcess {
  const stderrLimit = options.stderrLimitBytes ?? DEFAULT_STDERR_BUFFER_BYTES;
  const proc = spawn(options.bin, [...options.args], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  let stderrBuf = "";
  let stdinBroken = false;

  if (proc.stderr) {
    proc.stderr.on("error", () => {
      // Prevent unhandled stderr stream errors from crashing the host.
    });
    proc.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBuf = (stderrBuf + text).slice(-stderrLimit);
    });
  }

  if (proc.stdin) {
    proc.stdin.on("error", (err: Error) => {
      stdinBroken = true;
      options.onStdinError?.(err);
    });
  }

  if (proc.stdout && options.onStdoutLine) {
    attachLineReader(proc.stdout, options.onStdoutLine, {
      ...(options.maxLineBufferBytes !== undefined
        ? { maxBufferBytes: options.maxLineBufferBytes }
        : {}),
      ...(options.onLineError ? { onError: options.onLineError } : {}),
    });
  }

  if (options.onError) proc.on("error", options.onError);
  if (options.onExit) proc.on("exit", options.onExit);
  if (options.onClose) proc.on("close", options.onClose);

  return {
    proc,
    stderr: () => stderrBuf,
    writeLine: (line: string): boolean => {
      const stdin = proc.stdin;
      if (stdinBroken || !stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) {
        return false;
      }
      const payload = line.endsWith("\n") ? line : `${line}\n`;
      try {
        stdin.write(payload, (err) => {
          if (err) {
            stdinBroken = true;
            options.onStdinError?.(err);
          }
        });
        return true;
      } catch (err) {
        stdinBroken = true;
        options.onStdinError?.(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    },
    endStdin: (): void => {
      try {
        proc.stdin?.end();
      } catch (err) {
        void err;
      }
    },
    kill: (signal: NodeJS.Signals = "SIGTERM", graceMs = 1_500): void => {
      killProcessGroup(proc, signal, graceMs);
    },
  };
}

export const spawnManagedProcess = spawnPortableProcess;

// ---------------------------------------------------------------------------
// ACP Dialect Helpers
// ---------------------------------------------------------------------------

export interface AcpDialectConfig {
  readonly id: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly protocolVersion?: number;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly capabilities?: Partial<ProviderCapabilities>;
}

export interface AcpJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export function buildAcpInitializeRequest(
  id: number,
  options?: {
    readonly protocolVersion?: number;
    readonly clientName?: string;
    readonly clientVersion?: string;
  },
): AcpJsonRpcRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: options?.protocolVersion ?? 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: options?.clientName ?? "pitchfork",
        version: options?.clientVersion ?? "0.1.0",
      },
    },
  };
}

export function parseAcpInitializeResponse(result: unknown): {
  readonly protocolVersion?: number;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly supportsResume: boolean;
} {
  if (!result || typeof result !== "object") {
    return { supportsResume: false };
  }
  const rec = result as Record<string, unknown>;
  const agentInfo =
    rec["agentInfo"] && typeof rec["agentInfo"] === "object"
      ? (rec["agentInfo"] as Record<string, unknown>)
      : undefined;
  const agentCaps =
    rec["agentCapabilities"] && typeof rec["agentCapabilities"] === "object"
      ? (rec["agentCapabilities"] as Record<string, unknown>)
      : undefined;
  return {
    ...(typeof rec["protocolVersion"] === "number"
      ? { protocolVersion: rec["protocolVersion"] }
      : {}),
    ...(typeof agentInfo?.["name"] === "string" ? { agentName: agentInfo["name"] } : {}),
    ...(typeof agentInfo?.["version"] === "string" ? { agentVersion: agentInfo["version"] } : {}),
    supportsResume: Boolean(agentCaps?.["loadSession"]),
  };
}

/**
 * Translates an ACP `session/update` notification payload into zero or more
 * Pitchfork `CanonicalEvent` records.
 */
export function mapAcpSessionUpdateToEvents(params: unknown): CanonicalEvent[] {
  if (!params || typeof params !== "object") return [];
  const rec = params as Record<string, unknown>;
  const update =
    rec["update"] && typeof rec["update"] === "object"
      ? (rec["update"] as Record<string, unknown>)
      : rec;
  const kind = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
  const content =
    update["content"] && typeof update["content"] === "object"
      ? (update["content"] as Record<string, unknown>)
      : undefined;

  if (kind === "agent_message_chunk") {
    const text = typeof content?.["text"] === "string" ? content["text"] : "";
    return text ? [{ kind: "text_delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const text = typeof content?.["text"] === "string" ? content["text"] : "";
    return text ? [{ kind: "thinking_delta", text }] : [];
  }
  if (kind === "tool_call") {
    const callId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : "acp_call";
    const tool = typeof update["title"] === "string" ? update["title"] : "tool";
    return [{ kind: "tool_call", callId, tool, input: update["rawInput"] ?? {} }];
  }
  if (kind === "tool_call_update") {
    const status = typeof update["status"] === "string" ? update["status"] : "";
    if (status === "completed" || status === "failed") {
      const callId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : "acp_call";
      const tool = typeof update["title"] === "string" ? update["title"] : "tool";
      const ok = status === "completed";
      const output =
        update["rawOutput"] !== undefined
          ? typeof update["rawOutput"] === "string"
            ? update["rawOutput"]
            : JSON.stringify(update["rawOutput"])
          : undefined;
      return [
        {
          kind: "tool_result",
          callId,
          tool,
          ok,
          summary: summarizeToolValue(update["rawOutput"] ?? update["title"], ok),
          ...(output !== undefined ? { output } : {}),
        },
      ];
    }
    return [];
  }
  return [];
}

export interface AcpProviderBridgeOptions {
  readonly config: AcpDialectConfig;
  readonly spawn?: typeof spawnPortableProcess;
  readonly resolveBin?: typeof resolveExecutablePath;
  readonly readVersion?: typeof readCliVersion;
  readonly listModels?: (cwd?: string) => Promise<readonly ModelInfo[]>;
}

/**
 * Creates a portable, validated `ProviderAdapter` skeleton for ACP-speaking CLIs.
 * Handles executable discovery, health/version probes, initialization handshake,
 * JSON-RPC line framing, and `session/update` event translation.
 */
export function acpProviderBridge(options: AcpProviderBridgeOptions): ProviderAdapter {
  const { config } = options;
  const resolveBin = options.resolveBin ?? resolveExecutablePath;
  const readVersion = options.readVersion ?? readCliVersion;
  const spawnFn = options.spawn ?? spawnPortableProcess;

  interface LiveSession {
    readonly proc: PortableProcess;
    readonly pending: Map<
      number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >;
    nextId: number;
    activeQueue: AsyncEventQueue<CanonicalEvent> | null;
    nativeSessionId?: string;
  }

  const sessions = new Map<string, LiveSession>();

  const sendRpc = (
    sess: LiveSession,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const id = ++sess.nextId;
    return new Promise((resolve, reject) => {
      sess.pending.set(id, { resolve, reject });
      const ok = sess.proc.writeLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      if (!ok) {
        sess.pending.delete(id);
        reject(new Error(`ACP process stdin closed while sending '${method}'`));
      }
    });
  };

  const openSession = async (
    segmentId: string,
    cwd: string | undefined,
    extraEnv: Readonly<Record<string, string>> | undefined,
  ): Promise<LiveSession> => {
    const bin = resolveBin(config.command);
    if (!bin) throw new Error(`ACP executable '${config.command}' not found on PATH`);

    let sessRef!: LiveSession;
    const proc = spawnFn({
      bin,
      args: config.args ?? [],
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, ...(config.env ?? {}), ...(extraEnv ?? {}) },
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg["id"] === "number" && sessRef.pending.has(msg["id"])) {
          const entry = sessRef.pending.get(msg["id"])!;
          sessRef.pending.delete(msg["id"]);
          if (msg["error"] && typeof msg["error"] === "object") {
            const errObj = msg["error"] as Record<string, unknown>;
            entry.reject(new Error(String(errObj["message"] ?? "ACP RPC error")));
          } else {
            entry.resolve(msg["result"]);
          }
          return;
        }
        if (msg["method"] === "session/update" && sessRef.activeQueue) {
          for (const ev of mapAcpSessionUpdateToEvents(msg["params"])) {
            sessRef.activeQueue.push(ev);
          }
        }
      },
      onExit: (code) => {
        for (const entry of sessRef.pending.values()) {
          entry.reject(new Error(`ACP process exited (${code ?? "signal"})`));
        }
        sessRef.pending.clear();
        sessRef.activeQueue?.close();
        sessions.delete(segmentId);
      },
    });

    sessRef = {
      proc,
      pending: new Map(),
      nextId: 0,
      activeQueue: null,
    };
    const initReq = buildAcpInitializeRequest(++sessRef.nextId, {
      ...(config.protocolVersion !== undefined ? { protocolVersion: config.protocolVersion } : {}),
      ...(config.clientName ? { clientName: config.clientName } : {}),
      ...(config.clientVersion ? { clientVersion: config.clientVersion } : {}),
    });
    const initResult = await new Promise<unknown>((resolve, reject) => {
      sessRef.pending.set(initReq.id, { resolve, reject });
      if (!proc.writeLine(JSON.stringify(initReq))) {
        sessRef.pending.delete(initReq.id);
        reject(new Error("Failed to write ACP initialize request"));
      }
    });
    parseAcpInitializeResponse(initResult);
    sessions.set(segmentId, sessRef);
    return sessRef;
  };

  return defineProvider({
    id: () => config.id,
    capabilities: () => ({
      steerMode: config.capabilities?.steerMode ?? "queue",
      supportsResume: config.capabilities?.supportsResume ?? false,
      supportsUsage: config.capabilities?.supportsUsage ?? false,
      permissionModes: config.capabilities?.permissionModes ?? ["ask", "auto", "full"],
      reasoningLevels: config.capabilities?.reasoningLevels ?? [],
      ...(config.capabilities?.supportsToolFreeReflection !== undefined
        ? { supportsToolFreeReflection: config.capabilities.supportsToolFreeReflection }
        : {}),
    }),
    health: async () => {
      const bin = resolveBin(config.command);
      if (!bin) {
        return {
          status: "missing_executable",
          message: `Executable '${config.command}' not found on PATH`,
        };
      }
      const version = await readVersion(bin);
      return { status: "ready", ...(version ? { version } : {}) };
    },
    listModels: async (cwd) => {
      if (options.listModels) return options.listModels(cwd);
      return [{ id: `${config.id}:default`, label: `${config.id} (default)`, isDefault: true }];
    },
    startSegment: async (segConfig) => {
      const sess = await openSession(segConfig.segmentId, segConfig.cwd, segConfig.options.envVars);
      const created = (await sendRpc(sess, "session/new", {
        cwd: segConfig.cwd ?? process.cwd(),
        mcpServers: [],
      })) as { sessionId?: string } | undefined;
      if (created?.sessionId) sess.nativeSessionId = created.sessionId;
      return {
        segmentId: segConfig.segmentId,
        ownerId: segConfig.ownerId,
        provider: config.id,
        ...(sess.nativeSessionId ? { nativeSessionId: sess.nativeSessionId } : {}),
        restorable: Boolean(sess.nativeSessionId && config.capabilities?.supportsResume),
      };
    },
    resumeSegment: async (seg, segConfig) => {
      const sess = await openSession(seg.id, segConfig.cwd ?? seg.cwd, segConfig.options.envVars);
      if (seg.nativeSessionId && config.capabilities?.supportsResume) {
        await sendRpc(sess, "session/load", {
          sessionId: seg.nativeSessionId,
          cwd: segConfig.cwd ?? seg.cwd ?? process.cwd(),
          mcpServers: [],
        });
        sess.nativeSessionId = seg.nativeSessionId;
      }
      return {
        segmentId: seg.id,
        ownerId: seg.ownerId,
        provider: config.id,
        ...(sess.nativeSessionId ? { nativeSessionId: sess.nativeSessionId } : {}),
        restorable: Boolean(sess.nativeSessionId && config.capabilities?.supportsResume),
      };
    },
    async *sendTurn(segment, input) {
      const sess = sessions.get(segment.segmentId);
      if (!sess) {
        yield {
          kind: "error",
          code: "session_missing",
          message: `ACP session '${segment.segmentId}' is not active`,
          retryable: false,
        };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }
      const queue = new AsyncEventQueue<CanonicalEvent>();
      sess.activeQueue = queue;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      const done = sendRpc(sess, "session/prompt", {
        sessionId: sess.nativeSessionId ?? segment.nativeSessionId ?? segment.segmentId,
        prompt: [{ type: "text", text: input.text }],
      })
        .then(() => {
          queue.push({ kind: "turn_completed", status: "completed" });
        })
        .catch((err) => {
          queue.push({
            kind: "error",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          });
          queue.push({ kind: "turn_completed", status: "failed" });
        })
        .finally(() => {
          if (sess.activeQueue === queue) sess.activeQueue = null;
          queue.close();
        });
      for await (const ev of queue) {
        yield ev;
      }
      await done;
    },
    async *steerTurn(segment, input) {
      yield* this.sendTurn(segment, {
        clientRequestId: input.clientRequestId,
        text: input.text,
        ...(input.options ? { options: input.options } : {}),
      });
    },
    resolveInteraction: async () => {},
    stopSegment: async (segment) => {
      const sess = sessions.get(segment.segmentId);
      if (!sess) return;
      sessions.delete(segment.segmentId);
      sess.activeQueue?.close();
      sess.proc.kill("SIGTERM", 1_000);
    },
  });
}
