import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  SkillDescriptor,
  SteerInput,
  StopIntent,
  TokenUsage,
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

export const PI_MCP_TOKEN_ENV = "PITCHFORK_MCP_TOKEN";

const FIRE_AND_FORGET_UI_METHODS = new Set([
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
]);

interface PiProcessState {
  readonly managed: ManagedProcess;
  readonly config: SegmentConfig;
  readonly cleanup: () => void;
  hydrationPending: boolean;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
  accumulatedText: string;
  activeModel?: string;
  activeReasoningLevel?: string;
  reqCounter: number;
  readonly pendingRpc: Map<string, (resp: Record<string, unknown>) => void>;
}

export interface PiAdapterOptions {
  readonly executable?: string;
  readonly sessionDir?: string;
}

export interface PiBridgeExtensionOptions {
  readonly mcpServer?: {
    readonly name: string;
    readonly url: string;
    readonly eagerTools?: readonly string[];
    readonly timeoutSec?: number;
    readonly tokenEnvVar?: string;
  };
  readonly permissionMode?: PermissionMode;
}

/**
 * Splits a Pi model spec (`provider/modelId` or bare `modelId`) into RPC `set_model` parts.
 */
export function parsePiModelSpec(model: string): {
  readonly provider?: string;
  readonly modelId: string;
} {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash),
      modelId: trimmed.slice(slash + 1),
    };
  }
  return { modelId: trimmed };
}

/**
 * Generates an ephemeral Pi extension module (`-e <path>`) that:
 * 1. Reads the Pitchfork MCP bearer token from `process.env` and immediately deletes the env var
 *    so child bash/tool processes cannot read the token (and the token never appears in argv or on disk).
 * 2. Registers the Pitchfork MCP server via `pi.registerMcpServer(...)` with `exposure: "deferred"`
 *    and per-tool `toolExposure: "direct"` for configured `eagerTools`.
 * 3. Enforces `ask` and `accept-edits` permission modes via Pi's `tool_call` hook and `ctx.ui.confirm`.
 */
export function buildPiBridgeExtensionSource(options: PiBridgeExtensionOptions): string {
  const tokenEnvVar = options.mcpServer?.tokenEnvVar?.trim() || PI_MCP_TOKEN_ENV;
  const serverName = options.mcpServer?.name?.trim() || "pitchfork";
  const mcpUrl = options.mcpServer?.url?.trim() || "";
  const eagerTools = [
    ...new Set(
      (options.mcpServer?.eagerTools ?? [])
        .map((tool) => tool.trim())
        .filter((tool) => tool.length > 0),
    ),
  ];
  const timeoutSec =
    typeof options.mcpServer?.timeoutSec === "number" &&
    Number.isFinite(options.mcpServer.timeoutSec) &&
    options.mcpServer.timeoutSec > 0
      ? options.mcpServer.timeoutSec
      : null;
  const permissionMode = options.permissionMode ?? "";

  return `const TOKEN_ENV = ${JSON.stringify(tokenEnvVar)};
const MCP_SERVER_NAME = ${JSON.stringify(serverName)};
const MCP_URL = ${JSON.stringify(mcpUrl)};
const MCP_EAGER_TOOLS = ${JSON.stringify(eagerTools)};
const MCP_TIMEOUT_SEC = ${JSON.stringify(timeoutSec)};
const PERMISSION_MODE = ${JSON.stringify(permissionMode)};
const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const EDIT_TOOLS = new Set(["edit", "write"]);

let cachedToken = "";

function formatToolInputPreview(input) {
  if (!input || typeof input !== "object") return "";
  try {
    return JSON.stringify(input).slice(0, 240);
  } catch {
    return "";
  }
}

export default function (pi) {
  if (Object.prototype.hasOwnProperty.call(process.env, TOKEN_ENV)) {
    cachedToken = process.env[TOKEN_ENV] ?? "";
    delete process.env[TOKEN_ENV];
  }

  if (MCP_URL && typeof pi.registerMcpServer === "function") {
    const serverConfig = {
      url: MCP_URL,
      exposure: "deferred",
      description: "Pitchfork orchestration, ledger, wiki, pages, and federated MCP tools",
    };
    if (cachedToken) {
      serverConfig.headers = { Authorization: \`Bearer \${cachedToken}\` };
    }
    if (MCP_EAGER_TOOLS.length > 0) {
      serverConfig.toolExposure = Object.fromEntries(
        MCP_EAGER_TOOLS.map((tool) => [tool, "direct"]),
      );
    }
    if (typeof MCP_TIMEOUT_SEC === "number" && MCP_TIMEOUT_SEC > 0) {
      serverConfig.timeout = MCP_TIMEOUT_SEC;
    }
    pi.registerMcpServer(MCP_SERVER_NAME, serverConfig);
  }

  if (PERMISSION_MODE === "ask" || PERMISSION_MODE === "accept-edits") {
    pi.on("tool_call", async (event, ctx) => {
      const toolName = String(event?.toolName ?? "");
      if (READ_ONLY_TOOLS.has(toolName)) return;
      if (PERMISSION_MODE === "accept-edits" && EDIT_TOOLS.has(toolName)) return;
      const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
      const info = allTools.find((tool) => tool?.name === toolName);
      if (info?.annotations?.readOnlyHint === true) return;
      if (!ctx?.ui?.confirm) {
        return { block: true, reason: \`\${toolName} requires approval\` };
      }
      const preview = formatToolInputPreview(event?.input);
      const approved = await ctx.ui.confirm(
        \`Allow \${toolName}?\`,
        preview || \`Approve tool call \${toolName}\`,
      );
      if (!approved) {
        return { block: true, reason: \`\${toolName} was not approved\` };
      }
    });
  }
}
`;
}

function parsePiMessageUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const usage = raw as Record<string, unknown>;
  const inputTokens = Number(usage["input"] ?? 0);
  const outputTokens = Number(usage["output"] ?? 0);
  const cachedInputTokens = Number(usage["cacheRead"] ?? 0);
  const reasoningRaw = usage["reasoning"] ?? usage["thinking"];
  const reasoningTokens =
    typeof reasoningRaw === "number" ? reasoningRaw : Number(reasoningRaw ?? 0);
  if (
    !Number.isFinite(inputTokens) &&
    !Number.isFinite(outputTokens) &&
    !Number.isFinite(cachedInputTokens)
  ) {
    return null;
  }
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    cachedInputTokens: Number.isFinite(cachedInputTokens) ? cachedInputTokens : 0,
    ...(Number.isFinite(reasoningTokens) && reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

function aggregatePiUsage(
  assistantMessages: readonly Record<string, unknown>[],
): { readonly total: TokenUsage; readonly last?: TokenUsage } | null {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let count = 0;
  let last: TokenUsage | undefined;

  for (const msg of assistantMessages) {
    const parsed = parsePiMessageUsage(msg["usage"]);
    if (!parsed) continue;
    count++;
    inputTokens += parsed.inputTokens;
    outputTokens += parsed.outputTokens;
    cachedInputTokens += parsed.cachedInputTokens ?? 0;
    reasoningTokens += parsed.reasoningTokens ?? 0;
    last = parsed;
  }

  if (count === 0) return null;
  const total: TokenUsage = {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
  return count > 1 && last ? { total, last } : { total };
}

function sanitizeSkillSlug(slug: string): string {
  const cleaned = slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "skill";
}

function materializePortableSkills(
  scratchDir: string,
  skills: readonly SkillDescriptor[],
): string | null {
  if (skills.length === 0) return null;
  const skillsRoot = join(scratchDir, "skills");
  mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  const usedSlugs = new Set<string>();
  const sorted = [...skills].sort((a, b) => a.slug.localeCompare(b.slug));
  for (const skill of sorted) {
    let dirName = sanitizeSkillSlug(skill.slug);
    let suffix = 2;
    while (usedSlugs.has(dirName)) {
      dirName = `${sanitizeSkillSlug(skill.slug)}-${suffix++}`;
    }
    usedSlugs.add(dirName);
    const skillDir = join(skillsRoot, dirName);
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), skill.content, { mode: 0o600 });
  }
  return skillsRoot;
}

/**
 * Pure translator for a single inbound NDJSON line from `pi --mode rpc`.
 */
export function translatePiRpcLine(
  line: string,
  state: { accumulatedText: string },
): {
  readonly events: CanonicalEvent[];
  readonly turnDone: boolean;
  readonly response?: Record<string, unknown>;
} {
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

  const type = typeof frame["type"] === "string" ? frame["type"] : "";
  if (type === "response") {
    return { events: [], turnDone: false, response: frame };
  }

  if (type === "extension_ui_request") {
    const method = typeof frame["method"] === "string" ? frame["method"] : "";
    if (FIRE_AND_FORGET_UI_METHODS.has(method)) {
      return { events: [], turnDone: false };
    }
    const id = String(frame["id"] ?? "pi_ui");
    const title =
      typeof frame["title"] === "string" && frame["title"].length > 0
        ? frame["title"]
        : `Pi request (${method})`;
    const message = typeof frame["message"] === "string" ? frame["message"] : undefined;
    return {
      events: [
        {
          kind: "interaction_requested",
          interactionId: id,
          payload: {
            kind: "approval",
            subject: "tool_use",
            title,
            ...(message !== undefined ? { detail: message } : {}),
          },
        },
      ],
      turnDone: false,
    };
  }

  const events: CanonicalEvent[] = [];
  switch (type) {
    case "message_update": {
      const ev = frame["assistantMessageEvent"] as Record<string, unknown> | undefined;
      const evType = typeof ev?.["type"] === "string" ? ev["type"] : "";
      const delta = typeof ev?.["delta"] === "string" ? ev["delta"] : "";
      if (evType === "text_delta" && delta.length > 0) {
        state.accumulatedText += delta;
        events.push({ kind: "text_delta", text: delta });
      } else if (evType === "thinking_delta" && delta.length > 0) {
        events.push({ kind: "thinking_delta", text: delta });
      }
      return { events, turnDone: false };
    }
    case "tool_execution_start": {
      const callId = typeof frame["toolCallId"] === "string" ? frame["toolCallId"] : "pi_tc";
      const tool = typeof frame["toolName"] === "string" ? frame["toolName"] : "tool";
      events.push({ kind: "tool_call", callId, tool, input: frame["args"] ?? {} });
      return { events, turnDone: false };
    }
    case "tool_execution_end": {
      const callId = typeof frame["toolCallId"] === "string" ? frame["toolCallId"] : "pi_tc";
      const tool = typeof frame["toolName"] === "string" ? frame["toolName"] : "tool";
      const ok = frame["isError"] !== true;
      const result = frame["result"];
      const output = typeof result === "string" ? result : JSON.stringify(result ?? null);
      events.push({
        kind: "tool_result",
        callId,
        tool,
        ok,
        summary: summarizeToolValue(result, ok),
        output,
      });
      return { events, turnDone: false };
    }
    case "compaction_end": {
      const errMsg = typeof frame["errorMessage"] === "string" ? frame["errorMessage"] : undefined;
      if (!errMsg) {
        events.push({ kind: "native_compacted" });
      }
      return { events, turnDone: false };
    }
    case "agent_end": {
      if (frame["willRetry"] === true) {
        state.accumulatedText = "";
        events.push({ kind: "output_reset" });
        return { events, turnDone: false };
      }
      const messages = Array.isArray(frame["messages"])
        ? (frame["messages"] as Record<string, unknown>[])
        : [];
      const assistantMessages = messages.filter((m) => m?.["role"] === "assistant");
      const lastAssistant = assistantMessages[assistantMessages.length - 1];
      const stopReason = lastAssistant?.["stopReason"];
      if (stopReason === "error") {
        const errMsg =
          typeof lastAssistant?.["errorMessage"] === "string"
            ? lastAssistant["errorMessage"]
            : "Pi turn failed";
        const hint = classifyRecoveryHint(errMsg);
        if (hint) {
          events.push({ kind: "recovery_hint", ...hint, message: errMsg });
        }
        events.push({
          kind: "error",
          message: errMsg,
          retryable: isRetryableTransportError(errMsg),
        });
        events.push({ kind: "turn_completed", status: "failed" });
        return { events, turnDone: true };
      }
      const usageSummary = aggregatePiUsage(assistantMessages);
      if (usageSummary) {
        events.push({
          kind: "usage",
          total: usageSummary.total,
          ...(usageSummary.last ? { last: usageSummary.last } : {}),
          cumulative: false,
        });
      }
      if (stopReason !== "stop" && stopReason !== "aborted") {
        const reason = typeof stopReason === "string" ? stopReason : "missing stop reason";
        events.push({ kind: "error", message: `Incomplete Pi turn (${reason})`, retryable: false });
        events.push({ kind: "turn_completed", status: "failed" });
        return { events, turnDone: true };
      }
      events.push({
        kind: "turn_completed",
        status: stopReason === "aborted" ? "interrupted" : "completed",
        ...(state.accumulatedText.length > 0 ? { finalText: state.accumulatedText } : {}),
      });
      return { events, turnDone: true };
    }
    default:
      return { events, turnDone: false };
  }
}

/**
 * Pure parser for `pi --list-models` tabular stdout.
 */
export function parsePiModelsOutput(stdout: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("provider") || line.startsWith("-")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2) {
      const id = `${parts[0]}/${parts[1]}`;
      models.push({ id, label: id });
    }
  }
  return models;
}

// RPC get_state does not expose the tool registry. Only this explicit
// extension loads in the private agent directory. Never clear tools here:
// observe the CLI policy independently, including inactive tools.
const INVENTORY_OBSERVER = `
import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", () => {
    writeFileSync("inventory.json", JSON.stringify({
      active: pi.getActiveTools(), registered: pi.getAllTools(), commands: pi.getCommands()
    }), { flag: "wx", mode: 0o600 });
  });
}
`;

function probePiReflectionFlags(bin: string): Promise<{
  readonly hasNoTools: boolean;
  readonly hasNoMcp: boolean;
  readonly hasExcludeTools: boolean;
}> {
  return runCliQuick(bin, ["--help"], { timeoutMs: 5_000 }).then((res) => {
    if (!res.ok) {
      throw new Error("Cannot verify tool-free reflection for Pi.");
    }
    const text = res.stdout;
    const hasNoTools = /(?:^|\s)--no-tools(?:\s|,|$)/m.test(text);
    const hasNoMcp = /(?:^|\s)--no-mcp(?:\s|,|$)/m.test(text);
    const hasExcludeTools = /(?:^|\s)--exclude-tools(?:\s|,|$)/m.test(text);
    if (!hasNoTools) {
      throw new Error("Cannot verify tool-free reflection for Pi.");
    }
    return { hasNoTools, hasNoMcp, hasExcludeTools };
  });
}

function isCommandValue(value: unknown): boolean {
  return typeof value === "string" && value.trimStart().startsWith("!");
}

/**
 * Copies only non-executable provider/model definitions from the user's Pi
 * `models.json` into the isolated reflection directory so custom providers
 * (like an OpenAI-compatible gateway) remain resolvable without exposing
 * `mcp.json`, `mcp-auth.json`, `settings.json`, extensions, or `!cmd` hooks.
 */
function materializeSanitizedModelsJson(scratchDir: string): void {
  const sourceDir =
    process.env["PI_CODING_AGENT_DIR"]?.trim() ||
    (process.env["HOME"] ? join(process.env["HOME"], ".pi", "agent") : "");
  if (!sourceDir) return;
  const sourcePath = join(sourceDir, "models.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const rawProviders = (parsed as Record<string, unknown>)["providers"];
  if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) return;

  const allowedKeys = ["name", "baseUrl", "api", "apiKey", "compat", "models"] as const;
  const sanitizedProviders: Record<string, Record<string, unknown>> = {};
  for (const [providerId, rawConfig] of Object.entries(rawProviders as Record<string, unknown>)) {
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) continue;
    const entry = rawConfig as Record<string, unknown>;
    if (isCommandValue(entry["apiKey"])) continue;
    const clean: Record<string, unknown> = {};
    for (const key of allowedKeys) {
      if (entry[key] !== undefined) clean[key] = entry[key];
    }
    if (
      entry["headers"] &&
      typeof entry["headers"] === "object" &&
      !Array.isArray(entry["headers"])
    ) {
      const cleanHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(entry["headers"] as Record<string, unknown>)) {
        if (typeof hv === "string" && !isCommandValue(hv) && !hk.toUpperCase().includes("MCP")) {
          cleanHeaders[hk] = hv;
        }
      }
      if (Object.keys(cleanHeaders).length > 0) {
        clean["headers"] = cleanHeaders;
      }
    }
    sanitizedProviders[providerId] = clean;
  }
  if (Object.keys(sanitizedProviders).length === 0) return;
  try {
    writeFileSync(
      join(scratchDir, "models.json"),
      JSON.stringify({ providers: sanitizedProviders }),
      { mode: 0o600 },
    );
  } catch {
    // non-fatal; Pi falls back to built-in models
  }
}

function reflectionEnvironment(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    PI_CODING_AGENT_DIR: dir,
    PI_OFFLINE: "1",
  };
  // Do not inherit MCP credentials, runtime preloads or command-backed Pi settings.
  for (const [key, value] of Object.entries(process.env)) {
    if (/^[A-Z0-9_]+_API_KEY$|^ANTHROPIC_(AUTH|OAUTH)_TOKEN$/.test(key) && !key.includes("MCP"))
      env[key] = value;
  }
  return env;
}

function emptyInventory(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/**
 * Native Pi provider adapter (`pi --mode rpc`).
 */
export class PiProviderAdapter implements ProviderAdapter {
  readonly #bin: string;
  readonly #sessionDir?: string;
  readonly #processes = new Map<string, PiProcessState>();

  constructor(options: PiAdapterOptions = {}) {
    this.#bin = options.executable ?? "pi";
    if (options.sessionDir !== undefined) {
      this.#sessionDir = options.sessionDir;
    }
  }

  id(): string {
    return "pi";
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "inject",
      supportsToolFreeReflection: true,
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    };
  }

  async health(): Promise<HealthStatus> {
    const ver = await runCliQuick(this.#bin, ["--version"]);
    if (!ver.ok && ver.code === "ENOENT") {
      return { status: "missing_executable", message: `Binary '${this.#bin}' not found on PATH` };
    }
    const auth = await runCliQuick(this.#bin, ["auth", "check", "--json"]);
    if (auth.ok) {
      try {
        const parsed = JSON.parse(auth.stdout.trim()) as { status?: string; reason?: string };
        if (parsed.status === "ready") {
          return { status: "ready", version: ver.stdout.trim() };
        }
        return {
          status: "auth_required",
          version: ver.stdout.trim(),
          ...(parsed.reason !== undefined ? { message: parsed.reason } : {}),
        };
      } catch {
        // fallback below
      }
    }
    return ver.ok
      ? { status: "ready", version: ver.stdout.trim() }
      : { status: "error", message: ver.stderr.trim() };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const res = await runCliQuick(this.#bin, ["--list-models"]);
    if (!res.ok) {
      return [];
    }
    return parsePiModelsOutput(res.stdout);
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return this.#spawnRpc(config, undefined, true);
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    if (!segment.nativeSessionId) {
      throw new Error("Pi segment missing nativeSessionId for resume");
    }
    return this.#spawnRpc(config, segment.nativeSessionId, false);
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) {
      throw new Error(`No live Pi process for segment ${segment.segmentId}`);
    }
    const message = state.hydrationPending
      ? buildHydratedTurnPrompt(input.text, state.config.hydrationInput)
      : input.text;
    if (state.config.readOnlyReflection && /^\s*[!/]/.test(message)) {
      throw new Error("Commands are disabled for Pi reflection.");
    }
    const queue = new AsyncEventQueue<CanonicalEvent>();
    state.activeQueue = queue;
    state.accumulatedText = "";
    state.hydrationPending = false;

    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });

    const requestedModel = input.options?.model?.trim();
    const requestedReasoning = input.options?.reasoningLevel?.trim();
    const needsModelSwitch =
      !state.config.readOnlyReflection &&
      Boolean(requestedModel) &&
      requestedModel !== state.activeModel;
    const needsThinkingSwitch =
      !state.config.readOnlyReflection &&
      Boolean(requestedReasoning) &&
      requestedReasoning !== state.activeReasoningLevel;

    if (!needsModelSwitch && !needsThinkingSwitch) {
      this.#sendRpc(state, { type: "prompt", message });
      return queue;
    }

    void (async () => {
      try {
        if (needsModelSwitch && requestedModel) {
          await this.#applyModelOverride(state, requestedModel);
        }
        if (needsThinkingSwitch && requestedReasoning) {
          await this.#applyReasoningOverride(state, requestedReasoning);
        }
        if (state.activeQueue !== queue) {
          return;
        }
        this.#sendRpc(state, { type: "prompt", message });
      } catch (error) {
        if (state.activeQueue === queue) {
          const detail = error instanceof Error ? error.message : String(error);
          queue.push({ kind: "error", message: detail, retryable: false });
          queue.push({ kind: "turn_completed", status: "failed" });
          queue.close();
          state.activeQueue = null;
        }
      }
    })();

    return queue;
  }

  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) {
      throw new Error(`No live Pi process for segment ${segment.segmentId}`);
    }
    if (state.config.readOnlyReflection) throw new Error("Cannot steer Pi reflection.");
    const queue = new AsyncEventQueue<CanonicalEvent>();
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });
    this.#sendRpc(state, { type: "steer", message: input.text });
    // Steer injects into the active turn stream.
    queue.close();
    return queue;
  }

  /**
   * Aborts only the active in-flight turn over RPC. The persistent Pi process,
   * native session and segment state stay live so the next `sendTurn` continues
   * the same conversation; the aborted turn finishes with an `interrupted`
   * `turn_completed` from the Pi `agent_end` frame.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) return;
    if (state.config.readOnlyReflection) throw new Error("Cannot interrupt Pi reflection.");
    this.#sendRpc(state, { type: "abort" });
  }

  async resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) return;
    if (state.config.readOnlyReflection)
      throw new Error("Cannot approve Pi reflection interactions.");
    if (response.kind === "approval") {
      this.#sendRpc(state, {
        type: "extension_ui_response",
        id: interactionId,
        confirmed: response.decision !== "deny",
        cancelled: response.decision === "deny",
      });
    } else {
      this.#sendRpc(state, {
        type: "extension_ui_response",
        id: interactionId,
        value: response.freeText ?? response.answers.join(", "),
      });
    }
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) return;
    this.#processes.delete(segment.segmentId);
    if (intent === "interrupt" && !state.config.readOnlyReflection) {
      this.#sendRpc(state, { type: "abort" });
    }
    state.managed.endStdin();
    state.managed.kill("SIGTERM");
    state.activeQueue?.close();
    state.cleanup();
  }

  async #spawnRpc(
    config: SegmentConfig,
    resumeSessionId: string | undefined,
    hydrateFirstTurn: boolean,
  ): Promise<ActiveSegment> {
    const restricted = config.readOnlyReflection === true;
    if (
      restricted &&
      (resumeSessionId ||
        config.options.model?.startsWith("-") ||
        config.options.reasoningLevel?.startsWith("-"))
    ) {
      throw new Error("Cannot verify tool-free reflection for Pi.");
    }

    const reflectionFlags = restricted ? await probePiReflectionFlags(this.#bin) : null;

    const scratchDir = mkdtempSync(join(tmpdir(), restricted ? "fk-pi-" : "fk-pi-seg-"));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    };

    const args: string[] = ["--mode", "rpc"];
    const mcpUrl = config.mcpServer.url.trim();
    const permissionMode = config.options.permissionMode;

    try {
      const instructionFlag =
        config.instructionMode === "replace" ? "--system-prompt" : "--append-system-prompt";
      if (config.systemInstructions.length > 0 || config.instructionMode === "replace") {
        const systemPromptPath = join(scratchDir, "system-prompt.md");
        writeFileSync(systemPromptPath, config.systemInstructions, { mode: 0o600 });
        args.push(instructionFlag, systemPromptPath);
      }

      if (restricted) {
        if (config.options.model?.trim()) {
          materializeSanitizedModelsJson(scratchDir);
        }
        const observer = join(scratchDir, "observer.mjs");
        writeFileSync(observer, INVENTORY_OBSERVER, { mode: 0o600 });
        args.push("--offline", "--no-session", "--no-tools");
        if (reflectionFlags?.hasExcludeTools) {
          args.push("--exclude-tools", "*");
        }
        args.push("--no-extensions");
        if (reflectionFlags?.hasNoMcp) {
          args.push("--no-mcp");
        }
        args.push(
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--no-approve",
          "-e",
          observer,
        );
      } else {
        if (this.#sessionDir) {
          args.push("--session-dir", this.#sessionDir);
        }

        // Verified on Pi 1.10.0: `--approve` trusts project-local files for the run,
        // while `--no-approve` ignores trust-gated project resources; tool-call approvals
        // for `ask` / `accept-edits` are enforced via the bridge extension's `tool_call` hook.
        if (permissionMode === "full") {
          args.push("--approve");
        } else if (
          permissionMode === "ask" ||
          permissionMode === "accept-edits" ||
          permissionMode === "auto"
        ) {
          args.push("--no-approve");
        }

        const skillDirs = [
          ...new Set(
            (config.skillDirs ?? []).map((dir) => dir.trim()).filter((dir) => dir.length > 0),
          ),
        ];
        if (skillDirs.length === 0 && config.skills && config.skills.length > 0) {
          const materialized = materializePortableSkills(scratchDir, config.skills);
          if (materialized) {
            skillDirs.push(materialized);
          }
        }
        for (const skillDir of skillDirs) {
          args.push("--skill", skillDir);
        }

        const needsBridge =
          mcpUrl.length > 0 || permissionMode === "ask" || permissionMode === "accept-edits";
        if (needsBridge) {
          const bridgePath = join(scratchDir, "pitchfork-bridge.mjs");
          const bridgeSource = buildPiBridgeExtensionSource({
            ...(mcpUrl.length > 0
              ? {
                  mcpServer: {
                    name: config.mcpServer.name,
                    url: mcpUrl,
                    ...(config.mcpServer.eagerTools
                      ? { eagerTools: config.mcpServer.eagerTools }
                      : {}),
                    ...(config.toolTimeoutSec !== undefined
                      ? { timeoutSec: config.toolTimeoutSec }
                      : {}),
                    tokenEnvVar: PI_MCP_TOKEN_ENV,
                  },
                }
              : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
          });
          writeFileSync(bridgePath, bridgeSource, { mode: 0o600 });
          args.push("-e", bridgePath);
        }
      }
    } catch (error) {
      cleanup();
      throw error;
    }

    if (resumeSessionId) {
      args.push("--session", resumeSessionId);
    }
    if (config.options.model) {
      args.push("--model", config.options.model);
    }
    if (config.options.reasoningLevel) {
      args.push("--thinking", config.options.reasoningLevel);
    }

    const env: NodeJS.ProcessEnv = restricted
      ? reflectionEnvironment(scratchDir)
      : {
          ...process.env,
          ...config.options.envVars,
          ...(mcpUrl.length > 0 ? { PITCHFORK_MCP_URL: mcpUrl } : {}),
          ...(config.mcpServer.bearerToken
            ? { [PI_MCP_TOKEN_ENV]: config.mcpServer.bearerToken }
            : {}),
        };

    let state!: PiProcessState;
    const failPending = (error: Error) => {
      for (const resolve of state.pendingRpc.values())
        resolve({ success: false, error: error.message });
      state.pendingRpc.clear();
    };

    let managed: ManagedProcess;
    try {
      managed = spawnManagedProcess({
        bin: this.#bin,
        args,
        cwd: restricted ? scratchDir : (config.cwd ?? process.cwd()),
        env,
        stdio: "pipe",
        onStdinError: failPending,
        onError: failPending,
        onStdoutLine: (line) => {
          const translated = translatePiRpcLine(line, state);
          if (
            restricted &&
            translated.events.some(
              (event) =>
                event.kind === "tool_call" ||
                event.kind === "tool_result" ||
                event.kind === "interaction_requested",
            )
          ) {
            managed.kill("SIGKILL", 0);
            failPending(new Error("Unexpected Pi reflection activity"));
            return;
          }
          if (translated.response) {
            const id =
              typeof translated.response["id"] === "string" ? translated.response["id"] : "";
            const resolver = state.pendingRpc.get(id);
            if (resolver) {
              state.pendingRpc.delete(id);
              resolver(translated.response);
            } else if (
              translated.response["command"] === "prompt" &&
              translated.response["success"] === false &&
              state.activeQueue
            ) {
              const errMsg =
                typeof translated.response["error"] === "string"
                  ? translated.response["error"]
                  : "Pi rejected prompt";
              state.activeQueue.push({
                kind: "error",
                message: errMsg,
                retryable: isRetryableTransportError(errMsg),
              });
              state.activeQueue.push({ kind: "turn_completed", status: "failed" });
              state.activeQueue.close();
              state.activeQueue = null;
            }
          }
          if (state.activeQueue) {
            for (const ev of translated.events) {
              state.activeQueue.push(ev);
            }
            if (translated.turnDone) {
              state.activeQueue.close();
              state.activeQueue = null;
            }
          }
        },
        onClose: (code) => {
          failPending(new Error("Pi exited"));
          cleanup();
          if (this.#processes.get(config.segmentId) === state)
            this.#processes.delete(config.segmentId);
          if (state.activeQueue) {
            if (code !== 0) {
              const detail = managed.stderr().trim() || `Pi exited with code ${String(code)}`;
              state.activeQueue.push({
                kind: "error",
                message: detail,
                retryable: isRetryableTransportError(detail),
              });
              state.activeQueue.push({ kind: "turn_completed", status: "failed" });
            }
            state.activeQueue.close();
            state.activeQueue = null;
          }
        },
      });
    } catch (error) {
      cleanup();
      throw error;
    }

    const proc = managed.proc;
    state = {
      managed,
      config,
      cleanup,
      hydrationPending: hydrateFirstTurn,
      activeQueue: null,
      accumulatedText: "",
      ...(config.options.model?.trim() ? { activeModel: config.options.model.trim() } : {}),
      ...(config.options.reasoningLevel?.trim()
        ? { activeReasoningLevel: config.options.reasoningLevel.trim() }
        : {}),
      reqCounter: 0,
      pendingRpc: new Map(),
    };
    if (!restricted) this.#processes.set(config.segmentId, state);

    if (restricted) {
      try {
        const response = await this.#callRpc(state, { type: "get_commands" }, 5_000);
        const data = response["data"] as Record<string, unknown> | undefined;
        const inventory = JSON.parse(readFileSync(join(scratchDir, "inventory.json"), "utf8"));
        if (
          response["command"] !== "get_commands" ||
          response["success"] !== true ||
          !emptyInventory(data?.["commands"]) ||
          !emptyInventory(inventory.active) ||
          !emptyInventory(inventory.registered) ||
          !emptyInventory(inventory.commands) ||
          proc.killed ||
          proc.exitCode !== null ||
          !proc.stdin?.writable
        ) {
          throw new Error("Missing or nonempty Pi inventory");
        }
      } catch (cause) {
        managed.kill("SIGKILL", 0);
        cleanup();
        const detail = managed.stderr().trim().split("\n")[0]?.slice(0, 200);
        throw new Error(
          detail
            ? `Cannot verify tool-free reflection for Pi. ${detail}`
            : "Cannot verify tool-free reflection for Pi.",
          { cause },
        );
      }
      this.#processes.set(config.segmentId, state);
      return {
        segmentId: config.segmentId,
        ownerId: config.ownerId,
        provider: "pi",
        restorable: false,
      };
    }

    let nativeSessionId = resumeSessionId;
    try {
      const stateResp = await this.#callRpc(state, { type: "get_state" }, 5_000);
      const data = stateResp["data"] as Record<string, unknown> | undefined;
      const discovered =
        (typeof data?.["sessionId"] === "string" && data["sessionId"]) ||
        (typeof data?.["sessionFile"] === "string" && data["sessionFile"]) ||
        undefined;
      if (discovered) {
        nativeSessionId = discovered;
      }

      const activeModelObj = data?.["model"] as Record<string, unknown> | undefined;
      const activeProvider =
        typeof activeModelObj?.["provider"] === "string" ? activeModelObj["provider"] : undefined;
      const activeModelId =
        typeof activeModelObj?.["id"] === "string" ? activeModelObj["id"] : undefined;
      if (activeProvider && activeModelId) {
        state.activeModel = `${activeProvider}/${activeModelId}`;
      }
      if (typeof data?.["thinkingLevel"] === "string") {
        state.activeReasoningLevel = data["thinkingLevel"];
      }

      const requestedModel = config.options.model?.trim();
      if (requestedModel && activeProvider && activeModelId) {
        const parsedReq = parsePiModelSpec(requestedModel);
        const matches = parsedReq.provider
          ? parsedReq.provider === activeProvider && parsedReq.modelId === activeModelId
          : parsedReq.modelId === activeModelId;
        if (!matches) {
          await this.#applyModelOverride(state, requestedModel);
        }
      }
      const requestedReasoning = config.options.reasoningLevel?.trim();
      if (
        requestedReasoning &&
        typeof data?.["thinkingLevel"] === "string" &&
        data["thinkingLevel"] !== requestedReasoning
      ) {
        await this.#applyReasoningOverride(state, requestedReasoning);
      }
    } catch {
      // keep fallback session id / initial options
    }

    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: "pi",
      ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      restorable: true,
    };
  }

  async #applyModelOverride(state: PiProcessState, modelSpec: string): Promise<void> {
    const parsed = parsePiModelSpec(modelSpec);
    let provider = parsed.provider;
    const modelId = parsed.modelId;

    if (!provider) {
      const listResp = await this.#callRpc(state, { type: "get_available_models" }, 5_000);
      const listData = listResp["data"] as { models?: unknown } | undefined;
      const models = Array.isArray(listData?.models)
        ? (listData.models as Record<string, unknown>[])
        : [];
      const matched = models.find((m) => m["id"] === modelId && typeof m["provider"] === "string");
      if (matched && typeof matched["provider"] === "string") {
        provider = matched["provider"];
      }
    }

    if (!provider) {
      throw new Error(`Pi model '${modelSpec}' requires a provider prefix (provider/model)`);
    }

    const resp = await this.#callRpc(state, { type: "set_model", provider, modelId }, 5_000);
    if (resp["success"] !== true) {
      const errMsg =
        typeof resp["error"] === "string"
          ? resp["error"]
          : `Pi failed to switch model to ${provider}/${modelId}`;
      throw new Error(errMsg);
    }
    state.activeModel = `${provider}/${modelId}`;
  }

  async #applyReasoningOverride(state: PiProcessState, level: string): Promise<void> {
    const resp = await this.#callRpc(state, { type: "set_thinking_level", level }, 5_000);
    if (resp["success"] !== true) {
      const errMsg =
        typeof resp["error"] === "string"
          ? resp["error"]
          : `Pi failed to set thinking level to ${level}`;
      throw new Error(errMsg);
    }
    state.activeReasoningLevel = level;
  }

  #sendRpc(state: PiProcessState, payload: Record<string, unknown>): boolean {
    return state.managed.writeLine(JSON.stringify(payload));
  }

  #callRpc(
    state: PiProcessState,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = `pi_req_${++state.reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pendingRpc.delete(id);
        reject(new Error(`Pi RPC timeout for ${String(payload["type"])}`));
      }, timeoutMs);
      state.pendingRpc.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.#sendRpc(state, { ...payload, id });
    });
  }
}
