import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  PermissionMode,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import {
  AsyncEventQueue,
  buildHydratedTurnPrompt,
  classifyRecoveryHint,
  isRetryableTransportError,
  type ManagedProcess,
  runCliQuick,
  spawnManagedProcess,
  summarizeToolValue,
} from "./helpers.js";

export const CLAUDE_CODE_ID = "claude-code";
export const CLAUDE_CODE_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Fallback models when `claude --help` / discovery is unavailable (labels only; ids are CLI aliases). */
export const CLAUDE_CODE_FALLBACK_MODELS: readonly ModelInfo[] = [
  {
    id: "opus",
    label: "Claude Opus",
    isDefault: true,
    reasoningLevels: [...CLAUDE_CODE_REASONING_LEVELS],
  },
  { id: "sonnet", label: "Claude Sonnet", reasoningLevels: [...CLAUDE_CODE_REASONING_LEVELS] },
  { id: "haiku", label: "Claude Haiku", reasoningLevels: [...CLAUDE_CODE_REASONING_LEVELS] },
];

export function mapClaudePermissionMode(
  mode?: PermissionMode,
): "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" {
  switch (mode) {
    case "full":
      return "bypassPermissions";
    case "accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    default:
      return "default";
  }
}

export function mapClaudeEffort(reasoningLevel?: string): string | undefined {
  return reasoningLevel &&
    (CLAUDE_CODE_REASONING_LEVELS as readonly string[]).includes(reasoningLevel)
    ? reasoningLevel
    : undefined;
}

export function buildEmptyClaudeMcpConfigContent(): string {
  return JSON.stringify({ mcpServers: {} });
}

export function buildClaudeMcpConfigContent(mcp: SegmentConfig["mcpServer"]): string {
  const entry: Record<string, unknown> = { type: "http", url: mcp.url };
  if (mcp.bearerToken) entry["headers"] = { Authorization: `Bearer ${mcp.bearerToken}` };
  const eager: Record<string, unknown> = {};
  for (const tool of mcp.eagerTools ?? []) eager[tool] = { eager: true };
  if (Object.keys(eager).length > 0) entry["tools"] = eager;
  return JSON.stringify({ mcpServers: { [mcp.name || "pitchfork"]: entry } });
}

export interface ClaudeCodeTurnArgsParams {
  readonly prompt?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: PermissionMode;
  readonly readOnlyReflection?: boolean;
  readonly resumeSessionId?: string;
  readonly systemInstructions?: string;
  readonly instructionMode?: "append" | "replace";
  readonly mcpConfigPath?: string;
}

/**
 * Pure CLI argument builder. The prompt itself is fed on stdin (never on argv),
 * so long hydrated prompts cannot hit argv limits or leak into `ps` output.
 */
export function buildClaudeCodeTurnArgs(params: ClaudeCodeTurnArgsParams): string[] {
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--input-format",
    "text",
  ];
  if (params.systemInstructions?.trim()) {
    args.push(
      params.instructionMode === "replace" ? "--system-prompt" : "--append-system-prompt",
      params.systemInstructions,
    );
  }
  if (params.model) args.push("--model", params.model);
  const effort = mapClaudeEffort(params.reasoningLevel);
  if (effort) args.push("--effort", effort);
  if (params.readOnlyReflection) {
    // Strict allowlist: only read-only tools, no MCP (empty config still passed below).
    args.push("--permission-mode", "plan", "--tools", "Read,Glob,Grep");
  } else {
    args.push("--permission-mode", mapClaudePermissionMode(params.permissionMode));
  }
  if (params.resumeSessionId) args.push("--resume", params.resumeSessionId);
  if (params.mcpConfigPath) args.push("--mcp-config", params.mcpConfigPath, "--strict-mcp-config");
  return args;
}

export interface ClaudeTranslatorState {
  sessionId?: string;
  accumulatedText: string;
  sawTextStreamDelta: boolean;
  sawThinkingStreamDelta: boolean;
  emittedDone: boolean;
}

export function createClaudeTranslatorState(sessionId?: string): ClaudeTranslatorState {
  return {
    ...(sessionId ? { sessionId } : {}),
    accumulatedText: "",
    sawTextStreamDelta: false,
    sawThinkingStreamDelta: false,
    emittedDone: false,
  };
}

export const CLAUDE_NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function isSafeNativeSessionId(value: string | undefined): boolean {
  return value !== undefined && CLAUDE_NATIVE_SESSION_ID_RE.test(value);
}

function recordUsage(
  usage: Record<string, unknown> | undefined,
  cumulative: boolean,
): CanonicalEvent[] {
  if (!usage) return [];
  const num = (k: string) => Number(usage[k] ?? 0) || 0;
  return [
    {
      kind: "usage",
      total: {
        inputTokens: num("input_tokens"),
        outputTokens: num("output_tokens"),
        ...(num("cache_read_input_tokens") > 0
          ? { cachedInputTokens: num("cache_read_input_tokens") }
          : {}),
        ...(num("cache_creation_input_tokens") > 0
          ? {
              cachedInputTokens:
                num("cache_read_input_tokens") + num("cache_creation_input_tokens"),
            }
          : {}),
      },
      cumulative,
    },
  ];
}

/** Pure translator for one `claude --output-format stream-json` line. */
export function translateClaudeCodeLine(
  line: string,
  state: ClaudeTranslatorState,
  _options?: { readonly permissionMode?: PermissionMode },
): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } {
  void _options;
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return { events: [], turnDone: false };
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(trimmed) as Record<string, unknown>;
  } catch (err) {
    console.warn(
      `Ignoring unparsable Claude stream-json line: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { events: [], turnDone: false };
  }
  const events: CanonicalEvent[] = [];
  const type = typeof frame["type"] === "string" ? frame["type"] : "";
  const sid = typeof frame["session_id"] === "string" ? frame["session_id"] : undefined;
  // Never overwrite an established (e.g. resumed) session with a foreign id.
  if (sid && !state.sessionId && isSafeNativeSessionId(sid)) {
    state.sessionId = sid;
    events.push({ kind: "session_bound", nativeSessionId: sid, restorable: true });
  }
  const finish = (
    status: "completed" | "failed",
  ): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } => {
    state.emittedDone = true;
    events.push({
      kind: "turn_completed",
      status,
      ...(state.accumulatedText ? { finalText: state.accumulatedText } : {}),
    });
    return { events, turnDone: true };
  };
  const fail = (
    message: string,
  ): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } => {
    const hint = classifyRecoveryHint(message);
    if (hint) events.push({ kind: "recovery_hint", ...hint, message });
    events.push({ kind: "error", message, retryable: isRetryableTransportError(message) });
    return finish("failed");
  };

  if (type === "stream_event") {
    const ev = frame["event"] as Record<string, unknown> | undefined;
    const etype = typeof ev?.["type"] === "string" ? ev["type"] : "";
    if (etype === "content_block_delta" && ev) {
      const delta = ev["delta"] as Record<string, unknown> | undefined;
      const text = typeof delta?.["text"] === "string" ? delta["text"] : "";
      const thinking = typeof delta?.["thinking"] === "string" ? delta["thinking"] : "";
      if (text) {
        state.sawTextStreamDelta = true;
        state.accumulatedText += text;
        events.push({ kind: "text_delta", text });
      }
      if (thinking) {
        state.sawThinkingStreamDelta = true;
        events.push({ kind: "thinking_delta", text: thinking });
      }
    }
    return { events, turnDone: false };
  }
  if (type === "assistant") {
    const msg = frame["message"] as Record<string, unknown> | undefined;
    const content = Array.isArray(msg?.["content"])
      ? (msg["content"] as Record<string, unknown>[])
      : [];
    for (const block of content) {
      const bt = typeof block["type"] === "string" ? block["type"] : "";
      if (bt === "text") {
        const text = typeof block["text"] === "string" ? block["text"] : "";
        if (text && !state.sawTextStreamDelta) {
          state.accumulatedText += text;
          events.push({ kind: "text_delta", text });
        }
      } else if (bt === "thinking") {
        const text = typeof block["thinking"] === "string" ? block["thinking"] : "";
        if (text && !state.sawThinkingStreamDelta) events.push({ kind: "thinking_delta", text });
      } else if (bt === "tool_use") {
        const callId = typeof block["id"] === "string" ? block["id"] : "claude_tc";
        const tool = typeof block["name"] === "string" ? block["name"] : "tool";
        events.push({ kind: "tool_call", callId, tool, input: block["input"] ?? {} });
        // No post-hoc approval cards: in --print mode tools already ran (or were
        // natively denied under `default`). `ask` maps to Claude's native
        // permission mode, which blocks unapproved tools before execution.
      }
    }
    if (msg && typeof msg["usage"] === "object")
      events.push(...recordUsage(msg["usage"] as Record<string, unknown>, false));
    return { events, turnDone: false };
  }
  if (type === "user") {
    const msg = frame["message"] as Record<string, unknown> | undefined;
    const content = Array.isArray(msg?.["content"])
      ? (msg["content"] as Record<string, unknown>[])
      : [];
    for (const block of content) {
      if (block["type"] === "tool_result") {
        const callId =
          typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "claude_tc";
        const raw = block["content"];
        const output =
          typeof raw === "string"
            ? raw
            : Array.isArray(raw)
              ? raw
                  .map((b) =>
                    typeof (b as Record<string, unknown>)?.["text"] === "string"
                      ? ((b as Record<string, unknown>)["text"] as string)
                      : "",
                  )
                  .join("")
              : "";
        const ok = block["is_error"] !== true;
        events.push({
          kind: "tool_result",
          callId,
          tool: "tool",
          ok,
          summary: summarizeToolValue(output, ok),
          output,
        });
      }
    }
    return { events, turnDone: false };
  }
  if (type === "result") {
    const isError =
      frame["is_error"] === true ||
      (typeof frame["subtype"] === "string" && frame["subtype"] !== "success");
    if (typeof frame["usage"] === "object")
      events.push(...recordUsage(frame["usage"] as Record<string, unknown>, true));
    const resultText = typeof frame["result"] === "string" ? frame["result"] : "";
    if (isError) {
      const message =
        resultText ||
        (typeof frame["error"] === "string" ? frame["error"] : "Claude Code turn error");
      return fail(message);
    }
    if (resultText && !state.accumulatedText) state.accumulatedText = resultText;
    return finish("completed");
  }
  if (type === "error") {
    return fail(typeof frame["message"] === "string" ? frame["message"] : "Claude Code error");
  }
  return { events, turnDone: false };
}

interface ClaudeSegmentState {
  config: SegmentConfig;
  sessionId?: string;
  hydrationPending: boolean;
  interruptPending: boolean;
  activeManaged: ManagedProcess | null;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
  activeTurnCleanups: Set<() => void>;
}

export interface ClaudeCodeAdapterOptions {
  readonly executable?: string;
  /** Injectable runner for health/model probes (tests). Defaults to helpers.runCliQuick. */
  readonly runCli?: typeof runCliQuick;
}

export class ClaudeCodeProviderAdapter implements ProviderAdapter {
  readonly #bin: string;
  readonly #runCli: typeof runCliQuick;
  readonly #segments = new Map<string, ClaudeSegmentState>();

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.#bin = options.executable ?? "claude";
    this.#runCli = options.runCli ?? runCliQuick;
  }

  id(): string {
    return CLAUDE_CODE_ID;
  }

  capabilities(): ProviderCapabilities {
    return {
      supportsToolFreeReflection: true,
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: [...CLAUDE_CODE_REASONING_LEVELS],
    };
  }

  async health(): Promise<HealthStatus> {
    const ver = await this.#runCli(this.#bin, ["--version"]);
    if (!ver.ok && ver.code === "ENOENT") {
      return {
        status: "missing_executable",
        message: `Binary '${this.#bin}' not found on PATH. Install Claude Code and run \`claude login\`.`,
      };
    }
    const version = ver.stdout.trim();
    if (!ver.ok) {
      const authHint = /login|auth|401|unauthorized|not signed/i.test(ver.stderr + ver.stdout);
      return {
        status: authHint ? "needs_login" : "error",
        ...(version ? { version } : {}),
        message:
          ver.stderr.trim() || `Claude Code exited abnormally (code ${ver.code ?? "unknown"}).`,
      };
    }
    return {
      status: "ready",
      ...(version ? { version } : {}),
      message:
        "Binary present; authentication state not verified (run `claude login` if turns fail).",
    };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    // `claude --help` lists --model but no machine-readable catalog; use stable aliases.
    return CLAUDE_CODE_FALLBACK_MODELS;
  }

  /** Per-turn MCP config: written fresh for every turn and removed on turn end. */
  #makeTurnMcpConfig(config: SegmentConfig): { tempDir: string; mcpConfigPath: string } {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-claude-"));
    try {
      fs.chmodSync(tempDir, 0o700);
      const mcpConfigPath = path.join(tempDir, "mcp.json");
      const content = config.readOnlyReflection
        ? buildEmptyClaudeMcpConfigContent()
        : buildClaudeMcpConfigContent(config.mcpServer);
      fs.writeFileSync(mcpConfigPath, content, { encoding: "utf8", mode: 0o600 });
      return { tempDir, mcpConfigPath };
    } catch (err) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn(
          `Turn MCP config cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
        );
      }
      throw err;
    }
  }

  #removeTurnConfig(tempDir: string): void {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (err) {
      console.warn(
        `Turn MCP config removal failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    this.#segments.set(config.segmentId, {
      config,
      hydrationPending: true,
      interruptPending: false,
      activeManaged: null,
      activeQueue: null,
      activeTurnCleanups: new Set(),
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: CLAUDE_CODE_ID,
      restorable: !config.readOnlyReflection,
    };
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    if (!segment.nativeSessionId || !isSafeNativeSessionId(segment.nativeSessionId))
      throw new Error("Claude Code segment has an unsafe nativeSessionId for resume");
    this.#segments.set(config.segmentId, {
      config,
      sessionId: segment.nativeSessionId,
      hydrationPending: false,
      interruptPending: false,
      activeManaged: null,
      activeQueue: null,
      activeTurnCleanups: new Set(),
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: CLAUDE_CODE_ID,
      nativeSessionId: segment.nativeSessionId,
      restorable: !config.readOnlyReflection,
    };
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) throw new Error(`No Claude Code segment state for ${segment.segmentId}`);
    const queue = new AsyncEventQueue<CanonicalEvent>();
    state.activeQueue = queue;
    state.interruptPending = false;
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });
    const opts = { ...state.config.options, ...input.options };
    const prompt = state.hydrationPending
      ? buildHydratedTurnPrompt(input.text, state.config.hydrationInput)
      : input.text;
    state.hydrationPending = false;
    const restricted = state.config.readOnlyReflection === true;
    const turnFiles = this.#makeTurnMcpConfig(state.config);
    let turnConfigCleaned = false;
    const cleanupTurnConfig = (): void => {
      if (turnConfigCleaned) return;
      turnConfigCleaned = true;
      state.activeTurnCleanups.delete(cleanupTurnConfig);
      this.#removeTurnConfig(turnFiles.tempDir);
    };
    state.activeTurnCleanups.add(cleanupTurnConfig);
    let managed: ManagedProcess;
    const translator = createClaudeTranslatorState(state.sessionId);
    let emittedDone = false;
    try {
      const args = buildClaudeCodeTurnArgs({
        ...(state.config.cwd !== undefined ? { cwd: state.config.cwd } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.reasoningLevel !== undefined ? { reasoningLevel: opts.reasoningLevel } : {}),
        ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
        ...(restricted ? { readOnlyReflection: true } : {}),
        ...(state.sessionId ? { resumeSessionId: state.sessionId } : {}),
        ...(state.config.systemInstructions.trim()
          ? {
              systemInstructions: state.config.systemInstructions,
              ...(state.config.instructionMode
                ? { instructionMode: state.config.instructionMode }
                : {}),
            }
          : {}),
        mcpConfigPath: turnFiles.mcpConfigPath,
      });
      managed = spawnManagedProcess({
        bin: this.#bin,
        args,
        cwd: state.config.cwd ?? process.cwd(),
        env: {
          ...process.env,
          ...(state.config.options.envVars ?? {}),
          ...(input.options?.envVars ?? {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
        onStdoutLine: (line) => {
          const out = translateClaudeCodeLine(
            line,
            translator,
            ...(opts.permissionMode !== undefined ? [{ permissionMode: opts.permissionMode }] : []),
          );
          if (translator.sessionId) state.sessionId = translator.sessionId;
          for (const ev of out.events) queue.push(ev);
          if (out.turnDone) {
            emittedDone = true;
            cleanupTurnConfig();
            queue.close();
          }
        },
        onError: (err) => {
          try {
            const isActive = state.activeManaged === managed;
            if (isActive) {
              state.activeManaged = null;
              if (state.activeQueue === queue) state.activeQueue = null;
            }
            if (!emittedDone) {
              emittedDone = true;
              if (isActive && state.interruptPending) {
                state.interruptPending = false;
                queue.push({ kind: "turn_completed", status: "interrupted" });
              } else {
                queue.push({
                  kind: "error",
                  message: err.message || "Failed to spawn Claude Code process",
                  retryable: isRetryableTransportError(err.message),
                });
                queue.push({ kind: "turn_completed", status: "failed" });
              }
            }
            queue.close();
          } finally {
            cleanupTurnConfig();
          }
        },
        onClose: (code) => {
          try {
            const isActive = state.activeManaged === managed;
            if (isActive) {
              state.activeManaged = null;
              if (state.activeQueue === queue) state.activeQueue = null;
            }
            if (!emittedDone) {
              emittedDone = true;
              if (isActive && state.interruptPending) {
                state.interruptPending = false;
                queue.push({
                  kind: "turn_completed",
                  status: "interrupted",
                  ...(translator.accumulatedText ? { finalText: translator.accumulatedText } : {}),
                });
              } else if (code !== 0) {
                const detail =
                  managed.stderr().trim() || `Claude Code exited with code ${String(code)}`;
                const hint = classifyRecoveryHint(detail);
                if (hint) queue.push({ kind: "recovery_hint", ...hint, message: detail });
                queue.push({
                  kind: "error",
                  message: detail,
                  retryable: isRetryableTransportError(detail),
                });
                queue.push({ kind: "turn_completed", status: "failed" });
              } else {
                queue.push({
                  kind: "turn_completed",
                  status: "completed",
                  ...(translator.accumulatedText ? { finalText: translator.accumulatedText } : {}),
                });
              }
            }
            queue.close();
          } finally {
            cleanupTurnConfig();
          }
        },
      });
    } catch (err) {
      cleanupTurnConfig();
      throw err;
    }
    state.activeManaged = managed;
    // Feed the prompt on stdin; the process keeps running until EOF, then emits stream-json.
    try {
      managed.proc.stdin?.write(`${prompt}\n`, (writeErr) => {
        if (writeErr) console.warn(`Claude stdin write failed: ${writeErr.message}`);
        try {
          managed.proc.stdin?.end();
        } catch (endErr) {
          console.warn(
            `Claude stdin end failed: ${endErr instanceof Error ? endErr.message : String(endErr)}`,
          );
        }
      });
    } catch (err) {
      console.warn(
        `Claude stdin write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        managed.proc.stdin?.end();
      } catch (endErr) {
        console.warn(
          `Claude stdin end failed: ${endErr instanceof Error ? endErr.message : String(endErr)}`,
        );
      }
    }
    return queue;
  }

  steerTurn(
    segment: ActiveSegment,
    input: TurnInput & { interrupt?: boolean },
  ): AsyncIterable<CanonicalEvent> {
    return this.sendTurn(segment, input);
  }

  async resolveInteraction(
    _segment: ActiveSegment,
    _interactionId: string,
    _response: InteractionResponse,
  ): Promise<void> {
    // Claude emits no interaction cards in --print mode: permission handling is
    // native to --permission-mode (see capabilities). Nothing to resolve.
    void _segment;
    void _interactionId;
    void _response;
  }

  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    state.interruptPending = true;
    if (!state.activeManaged) {
      for (const cleanup of [...state.activeTurnCleanups]) cleanup();
      state.activeQueue?.push({ kind: "turn_completed", status: "interrupted" });
      state.activeQueue?.close();
      return;
    }
    state.activeManaged.kill("SIGINT", 2_000);
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    if (state.activeManaged) {
      state.activeManaged.kill(intent === "interrupt" ? "SIGINT" : "SIGTERM");
      state.activeManaged = null;
    }
    for (const cleanup of [...state.activeTurnCleanups]) cleanup();
    state.activeQueue?.close();
    this.#segments.delete(segment.segmentId);
  }
}
