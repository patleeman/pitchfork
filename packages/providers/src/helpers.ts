import type { ChildProcess, StdioOptions } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import type { CanonicalEvent, HydrationContext, RecoveryHintKind } from "@pitchfork/core";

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

export function buildHydratedTurnPrompt(text: string, hydration?: HydrationContext): string {
  if (!hydration) {
    return text;
  }
  const parts: string[] = ["<pitchfork_hydration>"];
  if (hydration.goal) {
    parts.push(`<goal>${hydration.goal}</goal>`);
  }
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
    const cleanSections = hydration.extraSections
      .map((section) => section.trim())
      .filter((section) => section.length > 0);
    if (cleanSections.length > 0) {
      parts.push(`<hydration_notes>\n${cleanSections.join("\n\n")}\n</hydration_notes>`);
    }
  }
  parts.push("</pitchfork_hydration>");
  if (parts.length === 2) {
    return text;
  }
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

/**
 * Permanent client/configuration errors that must never be retried, even when
 * the message happens to mention a transient keyword.
 */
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

/**
 * Transient failure signatures from local inference engines (Strata, llama.cpp,
 * oMLX, vLLM, ...) and upstream gateways. These are crash/restart artifacts of
 * the local engine and should be retried after a short backoff instead of
 * killing the worker.
 */
const TRANSIENT_ERROR_PATTERNS = [
  // Local engine crashes / auto-restarts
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
  // Upstream gateway / transport failures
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
  if (PERMANENT_ERROR_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return false;
  }
  if (TRANSIENT_ERROR_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return true;
  }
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
      if (dropNl === -1) {
        return;
      }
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

/**
 * Push-based AsyncIterable queue bridging child-process stdout callbacks into `sendTurn` streams.
 */
export class AsyncEventQueue<T = CanonicalEvent> implements AsyncIterable<T> {
  readonly #buffer: T[] = [];
  readonly #waiters: ((res: IteratorResult<T>) => void)[] = [];
  #closed = false;

  push(item: T): void {
    if (this.#closed) {
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.#buffer.push(item);
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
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

/**
 * Terminates a child subprocess and its entire process group (when spawned with
 * `detached: true` on POSIX), falling back to direct child signaling if the
 * child is not a process group leader. Escalates to `SIGKILL` after `graceMs`
 * if the process group (including orphaned grandchild processes) is still alive,
 * and clears the timer immediately on child exit so a recycled PID/PGID is never signaled.
 */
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
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          return;
        }
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // Child may already have exited.
    }
  };

  const isGroupAlive = (): boolean => {
    if (!usedProcessGroup || typeof pid !== "number" || pid <= 0) {
      return false;
    }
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
    if (typeof proc.off === "function") {
      proc.off("exit", onExit);
    } else if (typeof proc.removeListener === "function") {
      proc.removeListener("exit", onExit);
    }
  };

  const timer = setTimeout(() => {
    cleared = true;
    detachExitListener();
    if (usedProcessGroup && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, 0);
        process.kill(-pid, "SIGKILL");
      } catch (err) {
        // Process group exited before grace expired.
        void err;
      }
      return;
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
    }
  }, graceMs);

  const onExit = (): void => {
    detachExitListener();
    if (cleared) return;
    // Keep SIGKILL escalation armed when the leader exits early but descendants
    // remain in PGID -pid (POSIX pins the PGID until the last member exits).
    if (isGroupAlive()) {
      return;
    }
    cleared = true;
    clearTimeout(timer);
  };

  if (typeof proc.once === "function") {
    proc.once("exit", onExit);
  }
  timer.unref?.();
}

export interface ManagedProcessOptions {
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

export interface ManagedProcess {
  readonly proc: ChildProcess;
  readonly stderr: () => string;
  readonly writeLine: (line: string) => boolean;
  readonly endStdin: () => void;
  readonly kill: (signal?: NodeJS.Signals, graceMs?: number) => void;
}

/**
 * Spawns a provider CLI subprocess in its own POSIX process group (`detached: true`),
 * with a bounded stderr ring buffer, safe stdin error/EPIPE handling, hardened stdout
 * line reading, and group-aware termination via `killProcessGroup`.
 */
export function spawnManagedProcess(options: ManagedProcessOptions): ManagedProcess {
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
      // Prevent unhandled stderr stream errors from crashing the daemon.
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

  if (options.onError) {
    proc.on("error", options.onError);
  }
  if (options.onExit) {
    proc.on("exit", options.onExit);
  }
  if (options.onClose) {
    proc.on("close", options.onClose);
  }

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
      } catch {
        // Ignore already-closed stdin.
      }
    },
    kill: (signal: NodeJS.Signals = "SIGTERM", graceMs = 1_500): void => {
      killProcessGroup(proc, signal, graceMs);
    },
  };
}
