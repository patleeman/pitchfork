import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InstructionMode,
  InteractionResponse,
  McpServerBinding,
  ModelInfo,
  PermissionMode,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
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

const SAFE_SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface OpencodeSegmentState {
  readonly config: SegmentConfig;
  sessionId?: string;
  hydrationPending: boolean;
  tempDir?: string;
  instructionsFilePath?: string;
  materializedSkillsDir?: string;
  /** Set by `interruptTurn` so the in-flight process exit is reported as `interrupted`, not a failure. */
  interruptPending: boolean;
  activeManaged: ManagedProcess | null;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
}

export interface OpencodeAdapterOptions {
  readonly executable?: string;
  readonly attachUrl?: string;
}

export type OpencodePermissionMode = PermissionMode | "plan" | "read-only";

export interface OpencodeConfigContentOptions {
  readonly mcpServer?: Pick<McpServerBinding, "url" | "bearerToken"> & {
    readonly name?: string;
  };
  readonly toolTimeoutSec?: number;
  readonly instructionsFiles?: readonly string[];
  readonly instructionMode?: InstructionMode;
  readonly skillDirs?: readonly string[];
  readonly permissionMode?: OpencodePermissionMode;
  readonly readOnlyReflection?: boolean;
  readonly existingJson?: string;
}

export interface OpencodeTurnArgsParams {
  readonly prompt: string;
  readonly attachUrl?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: OpencodePermissionMode;
  readonly readOnlyReflection?: boolean;
}

function dedupeNonEmptyStrings(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Maps Pitchfork permission modes to OpenCode 1.19.6 `permission` rules.
 * OpenCode evaluates rules last-match-wins, so broad wildcard defaults come first
 * and narrow overrides follow.
 */
export function mapOpencodePermission(
  permissionMode?: OpencodePermissionMode,
  readOnlyReflection?: boolean,
): Record<string, "allow" | "ask" | "deny"> | undefined {
  if (readOnlyReflection) {
    return { "*": "deny" };
  }
  switch (permissionMode) {
    case "full":
      return { "*": "allow" };
    case "auto":
    case "accept-edits":
      return { "*": "ask", edit: "allow" };
    case "ask":
      return { "*": "ask" };
    case "plan":
    case "read-only":
      return { "*": "ask", edit: "deny", bash: "deny" };
    default:
      return undefined;
  }
}

export function buildOpencodeConfigContent(options: OpencodeConfigContentOptions): string;
export function buildOpencodeConfigContent(
  mcpUrl: string,
  bearerToken: string,
  existingJson?: string,
): string;
export function buildOpencodeConfigContent(
  inputOrUrl: OpencodeConfigContentOptions | string,
  bearerToken?: string,
  existingJson?: string,
): string {
  const opts: OpencodeConfigContentOptions =
    typeof inputOrUrl === "string"
      ? {
          mcpServer: { name: "pitchfork", url: inputOrUrl, bearerToken: bearerToken ?? "" },
          ...(existingJson !== undefined ? { existingJson } : {}),
        }
      : inputOrUrl;

  let root: Record<string, unknown> = {};
  if (opts.existingJson) {
    try {
      const parsed = JSON.parse(opts.existingJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      root = {};
    }
  }

  const instructionsFiles = dedupeNonEmptyStrings(opts.instructionsFiles ?? []);
  if (instructionsFiles.length > 0) {
    const existingInstructions =
      opts.instructionMode === "replace"
        ? []
        : Array.isArray(root["instructions"])
          ? root["instructions"]
          : [];
    root["instructions"] = dedupeNonEmptyStrings([...existingInstructions, ...instructionsFiles]);
  }

  if (opts.readOnlyReflection) {
    delete root["skills"];
    delete root["mcp"];
  } else {
    const skillDirs = dedupeNonEmptyStrings(opts.skillDirs ?? []);
    if (skillDirs.length > 0) {
      const existingSkills =
        root["skills"] && typeof root["skills"] === "object" && !Array.isArray(root["skills"])
          ? (root["skills"] as Record<string, unknown>)
          : {};
      const existingPaths = Array.isArray(existingSkills["paths"]) ? existingSkills["paths"] : [];
      root["skills"] = {
        ...existingSkills,
        paths: dedupeNonEmptyStrings([...existingPaths, ...skillDirs]),
      };
    }

    const mcpUrl = opts.mcpServer?.url?.trim() ?? "";
    if (mcpUrl.length > 0) {
      const serverName = opts.mcpServer?.name?.trim() || "pitchfork";
      const existingMcp =
        root["mcp"] && typeof root["mcp"] === "object" && !Array.isArray(root["mcp"])
          ? (root["mcp"] as Record<string, unknown>)
          : {};
      const remoteEntry: Record<string, unknown> = {
        type: "remote",
        url: mcpUrl,
      };
      if (opts.mcpServer?.bearerToken) {
        remoteEntry["headers"] = { Authorization: `Bearer ${opts.mcpServer.bearerToken}` };
      }
      if (
        typeof opts.toolTimeoutSec === "number" &&
        Number.isFinite(opts.toolTimeoutSec) &&
        opts.toolTimeoutSec > 0
      ) {
        remoteEntry["timeout"] = Math.round(opts.toolTimeoutSec * 1000);
      }
      root["mcp"] = {
        ...existingMcp,
        [serverName]: remoteEntry,
      };
    }
  }

  const permission = mapOpencodePermission(opts.permissionMode, opts.readOnlyReflection);
  if (permission !== undefined) {
    root["permission"] = permission;
  }

  return JSON.stringify(root);
}

/**
 * Pure CLI argument builder for `opencode run --format json`.
 */
export function buildOpencodeTurnArgs(params: OpencodeTurnArgsParams): string[] {
  const args = ["run", "--format", "json", "--thinking"];
  if (params.readOnlyReflection) {
    args.push("--pure");
  }
  if (params.attachUrl) {
    args.push("--attach", params.attachUrl);
  }
  if (params.cwd) {
    args.push("--dir", params.cwd);
  }
  if (params.model) {
    args.push("--model", params.model);
  }
  if (params.sessionId) {
    args.push("--session", params.sessionId);
  }
  if (params.reasoningLevel) {
    args.push("--variant", params.reasoningLevel);
  }
  if (!params.readOnlyReflection && params.permissionMode === "full") {
    args.push("--auto");
  }
  args.push("--", params.prompt);
  return args;
}

/**
 * Pure translator for a JSON line emitted by `opencode run --format json`.
 */
export function translateOpencodeLine(
  line: string,
  state: { sessionId?: string; accumulatedText: string },
): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return { events: [], turnDone: false };
  }
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { events: [], turnDone: false };
  }

  const events: CanonicalEvent[] = [];
  const sid =
    (typeof frame["sessionID"] === "string" && frame["sessionID"]) ||
    (typeof (frame["part"] as Record<string, unknown> | undefined)?.["sessionID"] === "string" &&
      ((frame["part"] as Record<string, unknown>)["sessionID"] as string)) ||
    undefined;
  if (sid && state.sessionId !== sid) {
    state.sessionId = sid;
    events.push({ kind: "session_bound", nativeSessionId: sid, restorable: true });
  }

  const type = typeof frame["type"] === "string" ? frame["type"] : "";
  const part = frame["part"] as Record<string, unknown> | undefined;

  switch (type) {
    case "text": {
      const text = typeof part?.["text"] === "string" ? part["text"] : "";
      if (text.length > 0) {
        state.accumulatedText += text;
        events.push({ kind: "text_delta", text });
      }
      return { events, turnDone: false };
    }
    case "reasoning": {
      const text = typeof part?.["text"] === "string" ? part["text"] : "";
      if (text.length > 0) {
        events.push({ kind: "thinking_delta", text });
      }
      return { events, turnDone: false };
    }
    case "tool_use": {
      const callId = typeof part?.["callID"] === "string" ? part["callID"] : "oc_tc";
      const tool = typeof part?.["tool"] === "string" ? part["tool"] : "tool";
      const toolState = part?.["state"] as Record<string, unknown> | undefined;
      events.push({
        kind: "tool_call",
        callId,
        tool,
        input: toolState?.["input"] ?? {},
      });
      const status = typeof toolState?.["status"] === "string" ? toolState["status"] : "";
      if (status === "completed" || status === "error") {
        const ok = status === "completed";
        const output =
          typeof toolState?.["output"] === "string"
            ? toolState["output"]
            : typeof toolState?.["error"] === "string"
              ? toolState["error"]
              : "";
        events.push({
          kind: "tool_result",
          callId,
          tool,
          ok,
          summary: summarizeToolValue(output, ok),
          output,
        });
      }
      return { events, turnDone: false };
    }
    case "step_finish": {
      const tokens = part?.["tokens"] as Record<string, unknown> | undefined;
      if (tokens) {
        const cache = tokens["cache"] as Record<string, unknown> | undefined;
        const cachedRead = Number(cache?.["read"] ?? 0);
        events.push({
          kind: "usage",
          total: {
            inputTokens: Number(tokens["input"] ?? 0),
            outputTokens: Number(tokens["output"] ?? 0),
            ...(cachedRead > 0 ? { cachedInputTokens: cachedRead } : {}),
          },
          cumulative: false,
        });
      }
      const reason = typeof part?.["reason"] === "string" ? part["reason"] : "";
      if (reason === "stop" || reason === "end_turn" || reason === "length") {
        events.push({
          kind: "turn_completed",
          status: "completed",
          ...(state.accumulatedText.length > 0 ? { finalText: state.accumulatedText } : {}),
        });
        return { events, turnDone: true };
      }
      return { events, turnDone: false };
    }
    case "error": {
      const errObj = frame["error"] as Record<string, unknown> | undefined;
      const errData = errObj?.["data"] as Record<string, unknown> | undefined;
      const message =
        (typeof errData?.["message"] === "string" && errData["message"]) ||
        (typeof errObj?.["message"] === "string" && errObj["message"]) ||
        (typeof frame["message"] === "string" && frame["message"]) ||
        (typeof errObj?.["name"] === "string" && errObj["name"]) ||
        "OpenCode turn error";
      const hint = classifyRecoveryHint(message);
      if (hint) {
        events.push({ kind: "recovery_hint", ...hint, message });
      }
      events.push({ kind: "error", message, retryable: isRetryableTransportError(message) });
      events.push({ kind: "turn_completed", status: "failed" });
      return { events, turnDone: true };
    }
    default:
      return { events, turnDone: false };
  }
}

/**
 * Pure parser for `opencode models` stdout (`provider/model` per line).
 */
export function parseOpencodeModelsOutput(stdout: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const raw of stdout.split("\n")) {
    const id = raw.trim();
    if (id.includes("/") && !id.startsWith("{")) {
      models.push({ id, label: id });
    }
  }
  return models;
}

/**
 * Native OpenCode provider adapter (`opencode run --format json`, with optional `opencode serve` attach URL).
 */
export class OpencodeProviderAdapter implements ProviderAdapter {
  readonly #bin: string;
  readonly #attachUrl?: string;
  readonly #segments = new Map<string, OpencodeSegmentState>();

  constructor(options: OpencodeAdapterOptions = {}) {
    this.#bin = options.executable ?? "opencode";
    if (options.attachUrl !== undefined) {
      this.#attachUrl = options.attachUrl;
    }
  }

  id(): string {
    return "opencode";
  }

  capabilities(): ProviderCapabilities {
    return {
      supportsToolFreeReflection: false,
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    };
  }

  #cleanupSegmentFiles(state: OpencodeSegmentState | undefined): void {
    if (!state?.tempDir) return;
    try {
      fs.rmSync(state.tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    delete state.tempDir;
    delete state.instructionsFilePath;
    delete state.materializedSkillsDir;
  }

  #prepareSegmentFiles(config: SegmentConfig): {
    readonly tempDir?: string;
    readonly instructionsFilePath?: string;
    readonly materializedSkillsDir?: string;
  } {
    const hasInstructions = config.systemInstructions.trim().length > 0;
    const needsPortableSkills =
      !config.readOnlyReflection &&
      (!config.skillDirs || config.skillDirs.length === 0) &&
      Boolean(config.skills && config.skills.length > 0);

    if (!hasInstructions && !needsPortableSkills) {
      return {};
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-oc-"));
    try {
      fs.chmodSync(tempDir, 0o700);
      let instructionsFilePath: string | undefined;
      if (hasInstructions) {
        instructionsFilePath = path.join(tempDir, "system.md");
        fs.writeFileSync(instructionsFilePath, config.systemInstructions, {
          encoding: "utf8",
          mode: 0o600,
        });
        fs.chmodSync(instructionsFilePath, 0o600);
      }

      let materializedSkillsDir: string | undefined;
      if (needsPortableSkills && config.skills) {
        const skillsRoot = path.join(tempDir, "skills");
        let count = 0;
        for (const skill of config.skills) {
          if (!SAFE_SKILL_SLUG.test(skill.slug)) continue;
          const skillDir = path.join(skillsRoot, skill.slug);
          fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
          const skillFile = path.join(skillDir, "SKILL.md");
          fs.writeFileSync(skillFile, skill.content, { encoding: "utf8", mode: 0o600 });
          fs.chmodSync(skillFile, 0o600);
          count++;
        }
        if (count > 0) {
          materializedSkillsDir = skillsRoot;
        }
      }

      return {
        tempDir,
        ...(instructionsFilePath !== undefined ? { instructionsFilePath } : {}),
        ...(materializedSkillsDir !== undefined ? { materializedSkillsDir } : {}),
      };
    } catch (err) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
      throw err;
    }
  }

  async health(): Promise<HealthStatus> {
    const ver = await runCliQuick(this.#bin, ["--version"]);
    if (!ver.ok && ver.code === "ENOENT") {
      return { status: "missing_executable", message: `Binary '${this.#bin}' not found on PATH` };
    }
    const providers = await runCliQuick(this.#bin, ["providers", "list"]);
    const hasConfigured = providers.stdout.includes("●");
    if (providers.ok && !hasConfigured) {
      return {
        status: "auth_required",
        version: ver.stdout.trim(),
        message: "Run `opencode providers login` to configure a provider.",
      };
    }
    return { status: "ready", version: ver.stdout.trim() };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const res = await runCliQuick(this.#bin, ["models"]);
    if (!res.ok) return [];
    return parseOpencodeModelsOutput(res.stdout);
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    this.#cleanupSegmentFiles(this.#segments.get(config.segmentId));
    const files = this.#prepareSegmentFiles(config);
    this.#segments.set(config.segmentId, {
      config,
      hydrationPending: true,
      ...files,
      interruptPending: false,
      activeManaged: null,
      activeQueue: null,
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: "opencode",
      restorable: !config.readOnlyReflection,
    };
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    if (!segment.nativeSessionId) {
      throw new Error("OpenCode segment missing nativeSessionId for resume");
    }
    this.#cleanupSegmentFiles(this.#segments.get(config.segmentId));
    const files = this.#prepareSegmentFiles(config);
    this.#segments.set(config.segmentId, {
      config,
      sessionId: segment.nativeSessionId,
      hydrationPending: false,
      ...files,
      interruptPending: false,
      activeManaged: null,
      activeQueue: null,
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: "opencode",
      nativeSessionId: segment.nativeSessionId,
      restorable: !config.readOnlyReflection,
    };
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) {
      throw new Error(`No OpenCode segment state for ${segment.segmentId}`);
    }

    const queue = new AsyncEventQueue<CanonicalEvent>();
    state.activeQueue = queue;
    state.interruptPending = false;
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });

    const opts = { ...state.config.options, ...input.options };
    const mergedEnvVars: Record<string, string> = {
      ...(state.config.options.envVars ?? {}),
      ...(input.options?.envVars ?? {}),
    };

    const promptText = state.hydrationPending
      ? buildHydratedTurnPrompt(input.text, state.config.hydrationInput)
      : input.text;
    state.hydrationPending = false;

    const restricted = state.config.readOnlyReflection === true;
    const args = buildOpencodeTurnArgs({
      prompt: promptText,
      ...(this.#attachUrl !== undefined ? { attachUrl: this.#attachUrl } : {}),
      ...(state.config.cwd !== undefined ? { cwd: state.config.cwd } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
      ...(opts.reasoningLevel !== undefined ? { reasoningLevel: opts.reasoningLevel } : {}),
      ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
      ...(restricted ? { readOnlyReflection: true } : {}),
    });

    const skillDirs = restricted
      ? []
      : state.config.skillDirs && state.config.skillDirs.length > 0
        ? state.config.skillDirs
        : state.materializedSkillsDir
          ? [state.materializedSkillsDir]
          : [];

    const existingConfigContent =
      mergedEnvVars["OPENCODE_CONFIG_CONTENT"] ?? process.env["OPENCODE_CONFIG_CONTENT"];

    const mergedConfigContent = buildOpencodeConfigContent({
      ...(!restricted ? { mcpServer: state.config.mcpServer } : {}),
      ...(state.config.toolTimeoutSec !== undefined
        ? { toolTimeoutSec: state.config.toolTimeoutSec }
        : {}),
      ...(state.instructionsFilePath !== undefined
        ? { instructionsFiles: [state.instructionsFilePath] }
        : {}),
      ...(state.config.instructionMode !== undefined
        ? { instructionMode: state.config.instructionMode }
        : {}),
      ...(skillDirs.length > 0 ? { skillDirs } : {}),
      ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
      ...(restricted ? { readOnlyReflection: true } : {}),
      ...(existingConfigContent !== undefined ? { existingJson: existingConfigContent } : {}),
    });

    const translatorState = {
      ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
      accumulatedText: "",
    };
    let emittedDone = false;

    const managed = spawnManagedProcess({
      bin: this.#bin,
      args,
      cwd: state.config.cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...mergedEnvVars,
        OPENCODE_CONFIG_CONTENT: mergedConfigContent,
        ...(restricted
          ? {
              OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
              OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
            }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      onStdoutLine: (line) => {
        const translated = translateOpencodeLine(line, translatorState);
        if (translatorState.sessionId) {
          state.sessionId = translatorState.sessionId;
        }
        for (const ev of translated.events) {
          queue.push(ev);
        }
        if (translated.turnDone) {
          emittedDone = true;
          queue.close();
        }
      },
      onError: (err) => {
        state.activeManaged = null;
        if (!emittedDone) {
          emittedDone = true;
          if (state.interruptPending) {
            state.interruptPending = false;
            queue.push({ kind: "turn_completed", status: "interrupted" });
          } else {
            const message = err.message || "Failed to spawn OpenCode process";
            queue.push({
              kind: "error",
              message,
              retryable: isRetryableTransportError(message),
            });
            queue.push({ kind: "turn_completed", status: "failed" });
          }
        }
        queue.close();
      },
      onClose: (code) => {
        state.activeManaged = null;
        if (!emittedDone) {
          emittedDone = true;
          if (state.interruptPending) {
            // User interrupt: report the aborted turn without treating the exit code as a failure.
            state.interruptPending = false;
            queue.push({
              kind: "turn_completed",
              status: "interrupted",
              ...(translatorState.accumulatedText.length > 0
                ? { finalText: translatorState.accumulatedText }
                : {}),
            });
          } else {
            if (code !== 0) {
              const detail = managed.stderr().trim() || `OpenCode exited with code ${String(code)}`;
              queue.push({
                kind: "error",
                message: detail,
                retryable: isRetryableTransportError(detail),
              });
            }
            queue.push({
              kind: "turn_completed",
              status: code === 0 ? "completed" : "failed",
              ...(translatorState.accumulatedText.length > 0
                ? { finalText: translatorState.accumulatedText }
                : {}),
            });
          }
        }
        queue.close();
      },
    });
    state.activeManaged = managed;

    return queue;
  }

  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    return this.sendTurn(segment, input);
  }

  async resolveInteraction(
    _segment: ActiveSegment,
    _interactionId: string,
    _response: InteractionResponse,
  ): Promise<void> {
    // CLI oneshot mode runs non-interactively; HTTP attach permission replies can plug in here.
  }

  /**
   * Aborts only the active in-flight turn. The segment state and `sessionId` stay
   * intact so the next `sendTurn` resumes the same OpenCode session.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    state.interruptPending = true;
    const managed = state.activeManaged;
    if (!managed) {
      // No live process; close the stream so the turn stream unwinds cleanly.
      state.activeQueue?.push({ kind: "turn_completed", status: "interrupted" });
      state.activeQueue?.close();
      return;
    }
    managed.kill("SIGINT", 2_000);
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    if (state.activeManaged) {
      state.activeManaged.kill(intent === "interrupt" ? "SIGINT" : "SIGTERM");
      state.activeManaged = null;
    }
    state.activeQueue?.close();
    this.#cleanupSegmentFiles(state);
    this.#segments.delete(segment.segmentId);
  }
}
