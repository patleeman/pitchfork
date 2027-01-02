import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PermissionMode,
  PinnedModel,
  PitchforkDaemonSettings,
  PitchforkRuntimeSettings,
  PitchforkSettings,
  PitchforkSshHostSetting,
  ProviderUserSettings,
  SettingFieldSchema,
  SettingsBackend,
  SettingsSectionSchema,
  SettingValidationIssue,
} from "@pitchfork/core";
import {
  DEFAULT_AGENT_REPLIES,
  DEFAULT_ATTENTION,
  DEFAULT_MAIN_CONCURRENCY,
  DEFAULT_PACT,
  DEFAULT_TRIAGE,
} from "@pitchfork/core";
import { KNOWN_ACP_AGENTS } from "@pitchfork/providers";
import { parseSettingsJsonc, stripJsonComments } from "./settings-jsonc.js";

export { parseSettingsJsonc, stripJsonComments };

const SETTINGS_FILE = "settings.json";
const SCHEMA_FILE = "settings.schema.json";
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class SettingsValidationError extends Error {
  constructor(
    message: string,
    readonly issues: readonly SettingValidationIssue[],
  ) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

export const BUILTIN_DEFAULT_PROVIDERS: readonly string[] = [
  "claude-code",
  "codex",
  "antigravity",
  "pi",
  "opencode",
  "acp",
  ...KNOWN_ACP_AGENTS.map((entry) => entry.id),
];

export const CORE_SETTINGS_SECTIONS: readonly SettingsSectionSchema[] = [
  {
    namespace: "core",
    title: "General & Model Defaults",
    description: "Default provider, model, reasoning effort, and TUI appearance.",
    fields: [
      {
        key: "defaultProvider",
        label: "Default provider",
        description: "Primary agent harness used on main and new threads unless overridden.",
        type: "enum",
        enum: [...BUILTIN_DEFAULT_PROVIDERS],
        default: "codex",
      },
      {
        key: "defaultModel",
        label: "Default model",
        description:
          "Optional default model ID for the selected provider (empty = provider default).",
        type: "string",
        default: "",
        placeholder: "provider default",
      },
      {
        key: "defaultReasoningLevel",
        label: "Default reasoning effort",
        description:
          "Optional default thinking/reasoning effort level (for example low, medium, high).",
        type: "string",
        default: "",
        placeholder: "provider default",
      },
      {
        key: "theme",
        label: "TUI theme",
        description: "Terminal UI color appearance.",
        type: "enum",
        enum: ["auto", "dark", "light"],
        default: "auto",
      },
      {
        key: "mainConcurrency",
        label: "Main concurrency",
        description:
          "How Main handles incoming user messages while a turn is already running (fork_and_merge replies immediately in a concurrent fork and merges back into Main; queue holds messages until Main finishes).",
        type: "enum",
        enum: ["fork_and_merge", "queue"],
        default: DEFAULT_MAIN_CONCURRENCY,
      },
    ],
  },
  {
    namespace: "runtime",
    title: "Runtime & Thread Limits",
    description: "Safety bounds, wakeups, hydration budgets, and default working directory.",
    fields: [
      {
        key: "defaultCwd",
        label: "Default working directory",
        description: "Fallback directory when a repository path is not explicitly specified.",
        type: "string",
        default: "",
        placeholder: "daemon launch directory",
      },
      {
        key: "defaultPermissionMode",
        label: "Default permission mode",
        description: "Tool approval posture passed to provider harnesses.",
        type: "enum",
        enum: ["ask", "accept-edits", "auto", "full"],
        default: "full",
      },
      {
        key: "maxDepth",
        label: "Max thread depth",
        description: "Maximum nesting depth for recursive supervisor forks.",
        type: "integer",
        min: 1,
        max: 20,
        default: 6,
      },
      {
        key: "maxActiveThreads",
        label: "Max active threads",
        description: "Upper circuit-breaker bound on active unsealed threads.",
        type: "integer",
        min: 1,
        max: 128,
        default: 16,
      },
      {
        key: "maxDescendantsPerTree",
        label: "Max descendants per tree",
        description: "Upper bound on descendant threads inside a single supervisor subtree.",
        type: "integer",
        min: 1,
        max: 256,
        default: 32,
      },
      {
        key: "maxPeerMessagesPerSubtree",
        label: "Max peer messages per subtree",
        description: "Anti-ping-pong cap on worker-to-worker messages inside one subtree.",
        type: "integer",
        min: 1,
        max: 500,
        default: 20,
      },
      {
        key: "autoWakeSupervisors",
        label: "Auto-wake supervisors",
        description:
          "Automatically wake main or parent supervisors when background children finish.",
        type: "boolean",
        default: true,
      },
      {
        key: "wakeupDebounceMs",
        label: "Wakeup debounce (ms)",
        description:
          "Window in milliseconds to coalesce simultaneous child completions into one wakeup.",
        type: "integer",
        min: 0,
        max: 10_000,
        default: 150,
      },
      {
        key: "hydrationEntryLimit",
        label: "Hydration entry limit",
        description: "Max recent ledger entries included when hydrating a fresh main segment.",
        type: "integer",
        min: 5,
        max: 200,
        default: 40,
      },
      {
        key: "hydrationCharBudget",
        label: "Hydration character budget",
        description: "Max character budget for deterministic ledger hydration.",
        type: "integer",
        min: 4_000,
        max: 500_000,
        default: 48_000,
      },
    ],
  },
  {
    namespace: "daemon",
    title: "Daemon Network",
    description: "Network bind settings for fkd (changes require daemon restart).",
    fields: [
      {
        key: "host",
        label: "Bind host",
        description: "IP address fkd binds for HTTP/WS/MCP (default 127.0.0.1).",
        type: "string",
        default: "127.0.0.1",
        restartRequired: true,
      },
      {
        key: "port",
        label: "Bind port",
        description: "TCP port for fkd (0 = auto ephemeral loopback port).",
        type: "integer",
        min: 0,
        max: 65_535,
        default: 0,
        restartRequired: true,
      },
      {
        key: "allowedOrigins",
        label: "Allowed browser origins",
        description:
          "Optional exact browser Origin allowlist (replaces default Tauri/loopback/ts.net allowlist when non-empty).",
        type: "string[]",
        default: [],
        restartRequired: true,
      },
      {
        key: "desktopDistDir",
        label: "Desktop UI dist directory",
        description:
          "Optional built Desktop frontend directory served for hot UI bundle updates (empty = auto-detect apps/desktop/dist).",
        type: "string",
        default: "",
        placeholder: "auto-detect apps/desktop/dist",
        restartRequired: true,
      },
    ],
  },
  {
    namespace: "attention",
    title: "Inbox attention",
    description: "Control blocking approval notification timing.",
    fields: [
      {
        key: "maxPriority",
        type: "integer",
        min: 10,
        max: 40,
        multipleOf: 10,
        default: DEFAULT_ATTENTION.maxPriority,
        label: "Push priority",
        description: "Send through 10 blocking, 20 decision, 30 review or 40 FYI.",
      },
      {
        key: "pushGraceMs",
        type: "integer",
        min: 0,
        max: 2147483647,
        default: DEFAULT_ATTENTION.pushGraceMs,
        label: "Push delay",
        description: "Milliseconds to wait before notifying about an Inbox item.",
      },
      {
        key: "rePresentCooldownMs",
        type: "integer",
        min: 0,
        max: 2147483647,
        default: DEFAULT_ATTENTION.rePresentCooldownMs,
        label: "Repeat delay",
        description: "Minimum milliseconds between automatic presentations of the same Inbox item.",
      },
      {
        key: "idleDebounceMs",
        type: "integer",
        min: 0,
        max: 2147483647,
        default: DEFAULT_ATTENTION.idleDebounceMs,
        label: "Idle delay",
        description: "Milliseconds to wait after activity.",
      },
      {
        key: "typingGraceMs",
        type: "integer",
        min: 0,
        max: 2147483647,
        default: DEFAULT_ATTENTION.typingGraceMs,
        label: "Typing grace",
        description: "Milliseconds before client activity expires.",
      },
      {
        key: "maxBundleSize",
        type: "integer",
        min: 1,
        default: DEFAULT_ATTENTION.maxBundleSize,
        label: "Bundle size",
        description: "Maximum related items per presentation.",
      },
    ],
  },
  {
    namespace: "triage",
    title: "Decision Routing & Triage",
    description:
      "Provider-agnostic decision model for async Topic tagging, shadow routing, and opt-in mid-turn auto-forking.",
    fields: [
      {
        key: "enabled",
        type: "boolean",
        default: DEFAULT_TRIAGE.enabled,
        label: "Enable triage",
        description: "Run the decision classifier on incoming Main messages.",
      },
      {
        key: "mode",
        type: "enum",
        enum: ["off", "tag_only", "auto_fork"],
        default: DEFAULT_TRIAGE.mode,
        label: "Triage mode",
        description:
          "off disables routing, tag_only classifies asynchronously with shadow logging, auto_fork enables pre-dispatch background forking.",
      },
      {
        key: "provider",
        type: "enum",
        enum: ["opencode", "jev", "openrouter", "openai-compatible"],
        default: DEFAULT_TRIAGE.provider,
        label: "Decision provider",
        description:
          "Decision model backend preset (opencode, jev, openrouter, or openai-compatible).",
      },
      {
        key: "protocol",
        type: "enum",
        enum: ["systemone", "chat"],
        default: DEFAULT_TRIAGE.protocol,
        label: "Decision protocol",
        description:
          "Protocol for the decision endpoint (systemone for /v1/systemone, chat for /v1/chat/completions).",
      },
      {
        key: "endpoint",
        type: "string",
        default: DEFAULT_TRIAGE.endpoint,
        label: "Decision endpoint",
        description:
          "SystemOne or chat completions URL for the decision model (leave empty to use the provider preset).",
        placeholder: "http://127.0.0.1:4000/v1/systemone",
      },
      {
        key: "model",
        type: "string",
        default: DEFAULT_TRIAGE.model,
        label: "Decision model",
        description: "Model ID passed to the decision endpoint (required for triage to run).",
        placeholder: "jev-1.14",
      },
      {
        key: "fallbackEndpoint",
        type: "string",
        default: DEFAULT_TRIAGE.fallbackEndpoint,
        label: "Fallback endpoint",
        description: "Chat completions fallback URL when SystemOne fails or times out.",
        placeholder: "http://127.0.0.1:4000/v1/chat/completions",
      },
      {
        key: "fallbackModel",
        type: "string",
        default: DEFAULT_TRIAGE.fallbackModel,
        label: "Fallback model",
        description: "Model ID passed to the fallback chat completions endpoint.",
        placeholder: "decision",
      },
      {
        key: "apiKeyEnv",
        type: "string",
        default: "",
        label: "API key env var",
        description:
          "Optional environment variable name holding the bearer API key (never store raw secret keys in settings.json).",
        placeholder: "OPENROUTER_API_KEY",
      },
      {
        key: "minConfidence",
        type: "number",
        min: 0,
        max: 1,
        default: DEFAULT_TRIAGE.minConfidence,
        label: "Minimum confidence",
        description: "Minimum model confidence required for auto-forking (0.0 to 1.0).",
      },
    ],
  },
  {
    namespace: "agentReplies",
    title: "Agent Replies",
    description: "Optional structured follow-up cards on Main and interactive Branch replies.",
    fields: [
      {
        key: "nextRow",
        type: "boolean",
        default: DEFAULT_AGENT_REPLIES.nextRow,
        label: "What next? (::next) cards",
        description:
          "Instruct Main and interactive Branches to end substantive replies with optional ::next action cards.",
      },
    ],
  },
  {
    namespace: "pact",
    title: "Pact Policy",
    description:
      "Optional shadow or enforcing policy observer/guard using blood-pact or an installed Node Pact module.",
    fields: [
      {
        key: "mode",
        type: "enum",
        enum: ["off", "shadow", "enforce"],
        default: DEFAULT_PACT.mode,
        label: "Pact mode",
        description:
          "off disables Pact completely; shadow observes tool calls and context without blocking; enforce blocks forbid/unmet-require calls and guards native tool calls via blood-pact.",
      },
      {
        key: "engine",
        type: "enum",
        enum: ["auto", "blood-pact", "node"],
        default: DEFAULT_PACT.engine,
        label: "Pact engine",
        description:
          "auto prefers the native blood-pact binary and falls back to the Node module; blood-pact forces native CLI; node forces modulePath.",
      },
      {
        key: "binaryPath",
        type: "string",
        default: "",
        label: "blood-pact binary path",
        description:
          "Optional path to the blood-pact executable; overrides PACT_BIN (default ~/.local/bin/blood-pact or PATH).",
        placeholder: "~/.local/bin/blood-pact",
      },
      {
        key: "configDir",
        type: "string",
        default: DEFAULT_PACT.configDir,
        label: "Policy config directory",
        description: "Directory containing .policy files (empty = ~/.config/pact).",
        placeholder: "~/.config/pact",
      },
      {
        key: "dbPath",
        type: "string",
        default: DEFAULT_PACT.dbPath,
        label: "Receipts DB path",
        description: "SQLite receipts DB path (empty = ~/.local/state/pact/receipts.db).",
        placeholder: "~/.local/state/pact/receipts.db",
      },
      {
        key: "stateDir",
        type: "string",
        default: "",
        label: "Pact state directory",
        description:
          "Directory containing Pact runtime state and evidence.json (empty = PACT_STATE_DIR or ~/.local/state/pact).",
        placeholder: "~/.local/state/pact",
      },
      {
        key: "modulePath",
        type: "string",
        default: "",
        label: "Pact module path",
        description:
          "Optional path to Pact ESM entrypoint (dist/index.js); overrides PACT_MODULE_PATH.",
        placeholder: "dist/index.js",
      },
    ],
  },
];

function sanitizePinned(raw: unknown): PinnedModel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PinnedModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const provider = typeof rec["provider"] === "string" ? rec["provider"].trim() : "";
    const model = typeof rec["model"] === "string" ? rec["model"].trim() : "";
    if (!provider) continue;
    const key = `${provider}::${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider, model });
  }
  return out;
}

function sanitizeSshHosts(raw: unknown): Record<string, PitchforkSshHostSetting> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, PitchforkSshHostSetting> = {};
  for (const [hostName, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const sshTarget = typeof rec["sshTarget"] === "string" ? rec["sshTarget"].trim() : "";
    const providers = Array.isArray(rec["providers"])
      ? rec["providers"].filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    if (!sshTarget || providers.length === 0) continue;
    out[hostName] = {
      sshTarget,
      providers,
      ...(typeof rec["runnerBin"] === "string" && rec["runnerBin"].trim()
        ? { runnerBin: rec["runnerBin"].trim() }
        : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeRuntime(raw: unknown): PitchforkRuntimeSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof obj["defaultCwd"] === "string" && obj["defaultCwd"].trim()) {
    out["defaultCwd"] = obj["defaultCwd"].trim();
  }
  if (
    obj["defaultPermissionMode"] === "ask" ||
    obj["defaultPermissionMode"] === "accept-edits" ||
    obj["defaultPermissionMode"] === "auto" ||
    obj["defaultPermissionMode"] === "full"
  ) {
    out["defaultPermissionMode"] = obj["defaultPermissionMode"] as PermissionMode;
  }
  const intFields: readonly [string, number, number][] = [
    ["maxDepth", 1, 20],
    ["maxActiveThreads", 1, 128],
    ["maxDescendantsPerTree", 1, 256],
    ["maxPeerMessagesPerSubtree", 1, 500],
    ["wakeupDebounceMs", 0, 10_000],
    ["hydrationEntryLimit", 5, 200],
    ["hydrationCharBudget", 4_000, 500_000],
  ];
  for (const [k, min, max] of intFields) {
    if (typeof obj[k] === "number" && Number.isFinite(obj[k])) {
      out[k] = Math.max(min, Math.min(max, Math.floor(obj[k])));
    }
  }
  if (typeof obj["autoWakeSupervisors"] === "boolean") {
    out["autoWakeSupervisors"] = obj["autoWakeSupervisors"];
  }
  return Object.keys(out).length > 0 ? (out as PitchforkRuntimeSettings) : undefined;
}

function sanitizeDaemon(raw: unknown): PitchforkDaemonSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof obj["host"] === "string" && obj["host"].trim()) {
    out["host"] = obj["host"].trim();
  }
  if (typeof obj["port"] === "number" && Number.isFinite(obj["port"])) {
    out["port"] = Math.max(0, Math.min(65_535, Math.floor(obj["port"])));
  }
  if (Array.isArray(obj["allowedOrigins"])) {
    const origins = obj["allowedOrigins"]
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
    if (origins.length > 0) {
      out["allowedOrigins"] = [...new Set(origins)];
    }
  }
  if (typeof obj["desktopDistDir"] === "string" && obj["desktopDistDir"].trim()) {
    out["desktopDistDir"] = obj["desktopDistDir"].trim();
  }
  return Object.keys(out).length > 0 ? (out as PitchforkDaemonSettings) : undefined;
}

function sanitizeProviders(raw: unknown): Record<string, ProviderUserSettings> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ProviderUserSettings> = {};
  for (const [providerId, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanId = providerId.trim();
    if (!cleanId || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const entry: {
      enabled?: boolean;
      defaultModel?: string;
      baseUrl?: string;
      apiKeyEnv?: string;
    } = {};
    if (typeof rec["enabled"] === "boolean") {
      entry.enabled = rec["enabled"];
    }
    if (typeof rec["defaultModel"] === "string" && rec["defaultModel"].trim().length > 0) {
      entry.defaultModel = rec["defaultModel"].trim();
    }
    if (typeof rec["baseUrl"] === "string" && rec["baseUrl"].trim().length > 0) {
      entry.baseUrl = rec["baseUrl"].trim();
    }
    if (typeof rec["apiKeyEnv"] === "string" && ENV_VAR_NAME_RE.test(rec["apiKeyEnv"].trim())) {
      entry.apiKeyEnv = rec["apiKeyEnv"].trim();
    }
    if (Object.keys(entry).length > 0) {
      out[cleanId] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeExtensions(raw: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [extId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) copy[k] = v;
    }
    if (Object.keys(copy).length > 0) out[extId] = copy;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeSettings(raw: unknown): PitchforkSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const schema =
    typeof obj["$schema"] === "string" && obj["$schema"].trim() ? obj["$schema"].trim() : undefined;
  const defaultProvider =
    typeof obj["defaultProvider"] === "string" && obj["defaultProvider"].trim().length > 0
      ? obj["defaultProvider"].trim()
      : undefined;
  const defaultModel =
    typeof obj["defaultModel"] === "string" && obj["defaultModel"].trim().length > 0
      ? obj["defaultModel"].trim()
      : undefined;
  const defaultReasoningLevel =
    typeof obj["defaultReasoningLevel"] === "string" &&
    obj["defaultReasoningLevel"].trim().length > 0
      ? obj["defaultReasoningLevel"].trim()
      : undefined;
  const theme =
    obj["theme"] === "dark" || obj["theme"] === "light" || obj["theme"] === "auto"
      ? obj["theme"]
      : undefined;
  const mainConcurrency =
    obj["mainConcurrency"] === "fork_and_merge" || obj["mainConcurrency"] === "queue"
      ? obj["mainConcurrency"]
      : undefined;
  const pinnedModels =
    obj["pinnedModels"] !== undefined ? sanitizePinned(obj["pinnedModels"]) : undefined;
  const runtime = sanitizeRuntime(obj["runtime"]);
  const rawAttention = obj["attention"];
  const attention: Record<string, unknown> = {};
  if (rawAttention && typeof rawAttention === "object") {
    for (const field of CORE_SETTINGS_SECTIONS.find((s) => s.namespace === "attention")!.fields) {
      const value = (rawAttention as Record<string, unknown>)[field.key];
      if (value !== undefined && !validateFieldValue(field.key, field, value))
        attention[field.key] = value;
    }
  }
  const rawTriage = obj["triage"];
  const triage: Record<string, unknown> = {};
  if (rawTriage && typeof rawTriage === "object" && !Array.isArray(rawTriage)) {
    for (const field of CORE_SETTINGS_SECTIONS.find((s) => s.namespace === "triage")!.fields) {
      const value = (rawTriage as Record<string, unknown>)[field.key];
      if (value === undefined || validateFieldValue(field.key, field, value)) continue;
      if (field.key === "apiKeyEnv") {
        const trimmed = typeof value === "string" ? value.trim() : "";
        if (trimmed && ENV_VAR_NAME_RE.test(trimmed)) {
          triage[field.key] = trimmed;
        }
        continue;
      }
      triage[field.key] = typeof value === "string" ? value.trim() : value;
    }
  }
  const rawAgentReplies = obj["agentReplies"];
  const agentReplies: Record<string, unknown> = {};
  if (rawAgentReplies && typeof rawAgentReplies === "object" && !Array.isArray(rawAgentReplies)) {
    for (const field of CORE_SETTINGS_SECTIONS.find((s) => s.namespace === "agentReplies")!
      .fields) {
      const value = (rawAgentReplies as Record<string, unknown>)[field.key];
      if (value !== undefined && !validateFieldValue(field.key, field, value)) {
        agentReplies[field.key] = value;
      }
    }
  }
  const rawPact = obj["pact"];
  const pact: Record<string, unknown> = {};
  if (rawPact && typeof rawPact === "object" && !Array.isArray(rawPact)) {
    for (const field of CORE_SETTINGS_SECTIONS.find((s) => s.namespace === "pact")!.fields) {
      const value = (rawPact as Record<string, unknown>)[field.key];
      if (value === undefined || validateFieldValue(field.key, field, value)) continue;
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (
          (field.key === "modulePath" || field.key === "stateDir" || field.key === "binaryPath") &&
          !trimmed
        ) {
          continue;
        }
        pact[field.key] = trimmed;
      } else {
        pact[field.key] = value;
      }
    }
  }
  const providers = sanitizeProviders(obj["providers"]);
  const daemon = sanitizeDaemon(obj["daemon"]);
  const sshHosts = sanitizeSshHosts(obj["sshHosts"]);
  const extensions = sanitizeExtensions(obj["extensions"]);

  return {
    ...(schema !== undefined ? { $schema: schema } : {}),
    ...(defaultProvider !== undefined ? { defaultProvider } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
    ...(pinnedModels !== undefined ? { pinnedModels } : {}),
    ...(providers !== undefined ? { providers } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(mainConcurrency !== undefined ? { mainConcurrency } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(Object.keys(attention).length ? { attention } : {}),
    ...(Object.keys(triage).length ? { triage } : {}),
    ...(Object.keys(agentReplies).length ? { agentReplies } : {}),
    ...(Object.keys(pact).length ? { pact } : {}),
    ...(daemon !== undefined ? { daemon } : {}),
    ...(sshHosts !== undefined ? { sshHosts } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  };
}

function validateFieldValue(
  fullPath: string,
  field: SettingFieldSchema,
  value: unknown,
): SettingValidationIssue | null {
  if (value === undefined || value === null) return null;
  switch (field.type) {
    case "boolean":
      if (typeof value !== "boolean")
        return { path: fullPath, message: "Expected boolean (true or false)" };
      return null;
    case "string":
      if (typeof value !== "string") return { path: fullPath, message: "Expected string" };
      return null;
    case "enum":
      if (typeof value !== "string" || (field.enum && !field.enum.includes(value))) {
        return { path: fullPath, message: `Expected one of: ${(field.enum ?? []).join(", ")}` };
      }
      return null;
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { path: fullPath, message: `Expected ${field.type}` };
      }
      if (field.type === "integer" && !Number.isInteger(value)) {
        return { path: fullPath, message: "Expected integer" };
      }
      if (field.multipleOf && value % field.multipleOf !== 0) {
        return { path: fullPath, message: `Must be a multiple of ${field.multipleOf}` };
      }
      if (field.min !== undefined && value < field.min) {
        return { path: fullPath, message: `Must be >= ${field.min}` };
      }
      if (field.max !== undefined && value > field.max) {
        return { path: fullPath, message: `Must be <= ${field.max}` };
      }
      return null;
    }
    case "string[]":
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
        return { path: fullPath, message: "Expected array of strings" };
      }
      return null;
    case "integer_map": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { path: fullPath, message: "Expected object mapping string keys to integers" };
      }
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!k.trim()) {
          return { path: fullPath, message: "Map keys must be non-empty strings" };
        }
        if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) {
          return { path: `${fullPath}.${k}`, message: "Expected integer value" };
        }
        if (field.min !== undefined && v < field.min) {
          return { path: `${fullPath}.${k}`, message: `Must be >= ${field.min}` };
        }
        if (field.max !== undefined && v > field.max) {
          return { path: `${fullPath}.${k}`, message: `Must be <= ${field.max}` };
        }
      }
      return null;
    }
  }
}

/**
 * Normalizes a map key for string-keyed settings (like `integer_map` fields).
 * Trims whitespace and unwraps redundant surrounding quotes (plain `"..."`,
 * `'...'`, or escaped `\"...\"`) that can slip in through JSON strings or
 * `pattern=N` inputs, so keys like `local/*` are always stored clean.
 */
export function normalizeSettingMapKey(key: string): string {
  let out = key.trim();
  let unwrapped = true;
  while (unwrapped && out.length >= 2) {
    unwrapped = false;
    if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'"))) {
      out = out.slice(1, -1).trim();
      unwrapped = true;
    } else if (out.startsWith('\\"') && out.endsWith('\\"')) {
      out = out.slice(2, -2).trim();
      unwrapped = true;
    }
  }
  return out;
}

export function coerceSettingValue(field: SettingFieldSchema | undefined, raw: unknown): unknown {
  if (!field) {
    if (typeof raw === "string") {
      const t = raw.trim();
      if (t === "true") return true;
      if (t === "false") return false;
      if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
      if ((t.startsWith("[") && t.endsWith("]")) || (t.startsWith("{") && t.endsWith("}"))) {
        try {
          return JSON.parse(t) as unknown;
        } catch {
          return raw;
        }
      }
    }
    return raw;
  }
  switch (field.type) {
    case "boolean":
      if (typeof raw === "boolean") return raw;
      if (typeof raw === "string") {
        const l = raw.trim().toLowerCase();
        if (l === "true" || l === "1" || l === "yes" || l === "on") return true;
        if (l === "false" || l === "0" || l === "no" || l === "off") return false;
      }
      return raw;
    case "integer":
    case "number":
      if (typeof raw === "number") return field.type === "integer" ? Math.floor(raw) : raw;
      if (typeof raw === "string" && raw.trim() !== "") {
        const n = Number(raw.trim());
        if (Number.isFinite(n)) return field.type === "integer" ? Math.floor(n) : n;
      }
      return raw;
    case "string[]":
      if (Array.isArray(raw)) return raw.map((v) => String(v));
      if (typeof raw === "string") {
        const t = raw.trim();
        if (t.startsWith("[")) {
          try {
            return JSON.parse(t) as unknown;
          } catch {
            // fall through
          }
        }
        return t
          ? t
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      }
      return raw;
    case "integer_map": {
      const coerceEntries = (entries: readonly [string, unknown][]): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [rawKey, rawVal] of entries) {
          const key = normalizeSettingMapKey(rawKey);
          if (!key) continue;
          if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
            out[key] = Math.floor(rawVal);
          } else if (typeof rawVal === "string" && rawVal.trim() !== "") {
            const n = Number(rawVal.trim());
            out[key] = Number.isFinite(n) ? Math.floor(n) : rawVal;
          } else {
            out[key] = rawVal;
          }
        }
        return out;
      };
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        return coerceEntries(Object.entries(raw as Record<string, unknown>));
      }
      if (typeof raw === "string") {
        const t = raw.trim();
        if (!t) return {};
        if (t.startsWith("{")) {
          try {
            const parsed = JSON.parse(t) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return coerceEntries(Object.entries(parsed as Record<string, unknown>));
            }
          } catch {
            return raw;
          }
        }
        const pairs: [string, unknown][] = [];
        for (const token of t.split(",")) {
          const part = token.trim();
          if (!part) continue;
          const eq = part.indexOf("=");
          if (eq <= 0) return raw;
          pairs.push([part.slice(0, eq), part.slice(eq + 1)]);
        }
        return coerceEntries(pairs);
      }
      return raw;
    }
    case "string":
    case "enum":
      return typeof raw === "string" ? raw.trim() : raw;
  }
}

function fieldToJsonSchema(f: SettingFieldSchema): Record<string, unknown> {
  const base: Record<string, unknown> = {
    title: f.label,
    description: f.description,
    ...(f.default !== undefined ? { default: f.default } : {}),
  };
  if (f.type === "enum") {
    return { ...base, type: "string", ...(f.enum ? { enum: [...f.enum] } : {}) };
  }
  if (f.type === "string[]") {
    return { ...base, type: "array", items: { type: "string" } };
  }
  if (f.type === "integer_map") {
    return {
      ...base,
      type: "object",
      additionalProperties: {
        type: "integer",
        ...(f.min !== undefined ? { minimum: f.min } : {}),
        ...(f.max !== undefined ? { maximum: f.max } : {}),
      },
    };
  }
  return {
    ...base,
    type: f.type,
    ...(f.multipleOf ? { multipleOf: f.multipleOf } : {}),
    ...(f.min !== undefined ? { minimum: f.min } : {}),
    ...(f.max !== undefined ? { maximum: f.max } : {}),
  };
}

/**
 * Single-file rich settings engine backed by `<dataDir>/settings.json` (JSON/JSONC)
 * with auto-generated `<dataDir>/settings.schema.json`, schema validation, dot-path access,
 * extension settings registration, and debounced live file watching.
 *
 * Non-secret settings only: API keys and credentials belong in the `secrets` extension vault or env vars.
 */
export class SettingsStore implements SettingsBackend {
  readonly filePath: string;
  readonly schemaPath: string;
  readonly #dataDir: string;
  readonly #extensionSections = new Map<string, SettingsSectionSchema>();
  readonly #extensionSecretSinks = new Map<string, (patch: Record<string, unknown>) => void>();
  readonly #globalListeners = new Set<(next: PitchforkSettings) => void>();
  readonly #extListeners = new Map<string, Set<(next: Record<string, unknown>) => void>>();
  #watcher: fs.FSWatcher | null = null;
  #watchTimer: ReturnType<typeof setTimeout> | null = null;
  #lastDiskHash = "";

  constructor(dataDir: string) {
    this.#dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.#dataDir, SETTINGS_FILE);
    this.schemaPath = path.join(this.#dataDir, SCHEMA_FILE);
  }

  registerExtensionSchema(
    extensionId: string,
    title: string,
    description: string,
    fields: readonly SettingFieldSchema[],
  ): () => void {
    const section: SettingsSectionSchema = {
      namespace: `extensions.${extensionId}`,
      title,
      description,
      fields,
    };
    this.#extensionSections.set(extensionId, section);
    return () => {
      if (this.#extensionSections.get(extensionId) === section) {
        this.#extensionSections.delete(extensionId);
      }
    };
  }

  registerExtensionSecretSink(
    extensionId: string,
    sink: (patch: Record<string, unknown>) => void,
  ): () => void {
    this.#extensionSecretSinks.set(extensionId, sink);
    return () => {
      if (this.#extensionSecretSinks.get(extensionId) === sink) {
        this.#extensionSecretSinks.delete(extensionId);
      }
    };
  }

  #secretKeysFor(extensionId: string): Set<string> {
    const section = this.#extensionSections.get(extensionId);
    return new Set((section?.fields ?? []).filter((f) => f.secret === true).map((f) => f.key));
  }

  #extractAndStripSecrets(raw: unknown): {
    readonly clean: Record<string, unknown>;
    readonly extracted: Map<string, Record<string, unknown>>;
    readonly hadSecrets: boolean;
  } {
    const extracted = new Map<string, Record<string, unknown>>();
    let hadSecrets = false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { clean: {}, extracted, hadSecrets };
    }
    const clean: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    const exts = clean["extensions"];
    if (exts && typeof exts === "object" && !Array.isArray(exts)) {
      const nextExts: Record<string, unknown> = { ...(exts as Record<string, unknown>) };
      for (const [extId, val] of Object.entries(nextExts)) {
        const sKeys = this.#secretKeysFor(extId);
        if (sKeys.size === 0 || !val || typeof val !== "object" || Array.isArray(val)) continue;
        const extCopy: Record<string, unknown> = { ...(val as Record<string, unknown>) };
        const secretPatch: Record<string, unknown> = {};
        let foundInExt = false;
        for (const key of sKeys) {
          if (Object.hasOwn(extCopy, key)) {
            if (extCopy[key] !== undefined) {
              secretPatch[key] = extCopy[key];
            }
            delete extCopy[key];
            foundInExt = true;
            hadSecrets = true;
          }
        }
        if (foundInExt) {
          nextExts[extId] = extCopy;
          if (Object.keys(secretPatch).length > 0) {
            extracted.set(extId, secretPatch);
          }
        }
      }
      if (hadSecrets) {
        clean["extensions"] = nextExts;
      }
    }
    return { clean, extracted, hadSecrets };
  }

  #routeExtractedSecrets(extracted: Map<string, Record<string, unknown>>): void {
    for (const [extId, secretPatch] of extracted) {
      const sink = this.#extensionSecretSinks.get(extId);
      if (!sink) {
        const keys = Object.keys(secretPatch).join(", ");
        throw new Error(
          `Setting(s) '${keys}' for extension '${extId}' are marked secret and cannot be stored in settings.json`,
        );
      }
      sink(secretPatch);
    }
  }

  listSections(): readonly SettingsSectionSchema[] {
    const extList = Array.from(this.#extensionSections.values()).sort((a, b) =>
      a.namespace.localeCompare(b.namespace),
    );
    return [...CORE_SETTINGS_SECTIONS, ...extList];
  }

  #findFieldByDotPath(
    dotPath: string,
  ): { section: SettingsSectionSchema; field: SettingFieldSchema } | undefined {
    for (const section of this.listSections()) {
      for (const field of section.fields) {
        const fullKey =
          section.namespace === "core" ? field.key : `${section.namespace}.${field.key}`;
        if (fullKey === dotPath) {
          return { section, field };
        }
      }
    }
    return undefined;
  }

  readRawStrict(): Record<string, unknown> {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = parseSettingsJsonc(raw);
    } catch (err) {
      throw new Error(
        `Refusing to overwrite malformed settings file ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Refusing to overwrite settings file ${this.filePath}: expected a JSON object at top level.`,
      );
    }
    return parsed as Record<string, unknown>;
  }

  /**
   * Updates the provided top-level settings patch while failing closed on malformed
   * `settings.json` and preserving all existing unrelated and unknown keys verbatim.
   */
  updatePreservingUnknown(patch: Partial<PitchforkSettings>): Record<string, unknown> {
    const existing = this.readRawStrict();
    const patchObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) patchObj[k] = v;
    }
    const issues = this.validateRaw(patchObj);
    if (issues.length > 0) {
      throw new Error(
        `Invalid settings: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      );
    }
    const { clean: patchClean, extracted } = this.#extractAndStripSecrets(patchObj);
    const merged: Record<string, unknown> = {
      $schema: typeof existing["$schema"] === "string" ? existing["$schema"] : `./${SCHEMA_FILE}`,
      ...this.#extractAndStripSecrets(existing).clean,
      ...patchClean,
    };
    this.#routeExtractedSecrets(extracted);
    this.#writeRaw(`${JSON.stringify(merged, null, 2)}\n`);
    this.#notifyAll(sanitizeSettings(merged));
    return merged;
  }

  read(): PitchforkSettings {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = parseSettingsJsonc(raw);
      return sanitizeSettings(this.#extractAndStripSecrets(parsed).clean);
    } catch {
      return {};
    }
  }

  readResolved(): Record<string, unknown> {
    const stored = this.read();
    const coreDefaults: Record<string, unknown> = {};
    for (const f of CORE_SETTINGS_SECTIONS[0]!.fields) {
      coreDefaults[f.key] = f.default;
    }
    const runtimeDefaults: Record<string, unknown> = {};
    for (const f of CORE_SETTINGS_SECTIONS[1]!.fields) {
      runtimeDefaults[f.key] = f.default;
    }
    const daemonDefaults: Record<string, unknown> = {};
    for (const f of CORE_SETTINGS_SECTIONS[2]!.fields) {
      daemonDefaults[f.key] = f.default;
    }

    const extensionsResolved: Record<string, Record<string, unknown>> = {};
    const storedExts = stored.extensions ?? {};
    const allExtIds = new Set([...this.#extensionSections.keys(), ...Object.keys(storedExts)]);
    for (const extId of allExtIds) {
      extensionsResolved[extId] = this.getExtensionSettings(extId);
    }

    return {
      ...coreDefaults,
      ...(stored.defaultProvider !== undefined ? { defaultProvider: stored.defaultProvider } : {}),
      ...(stored.defaultModel !== undefined ? { defaultModel: stored.defaultModel } : {}),
      ...(stored.defaultReasoningLevel !== undefined
        ? { defaultReasoningLevel: stored.defaultReasoningLevel }
        : {}),
      ...(stored.theme !== undefined ? { theme: stored.theme } : {}),
      mainConcurrency: stored.mainConcurrency ?? DEFAULT_MAIN_CONCURRENCY,
      ...(stored.pinnedModels !== undefined ? { pinnedModels: stored.pinnedModels } : {}),
      providers: stored.providers ?? {},
      runtime: { ...runtimeDefaults, ...(stored.runtime ?? {}) },
      attention: { ...DEFAULT_ATTENTION, ...stored.attention },
      triage: { ...DEFAULT_TRIAGE, ...stored.triage },
      agentReplies: { ...DEFAULT_AGENT_REPLIES, ...stored.agentReplies },
      pact: { ...DEFAULT_PACT, ...stored.pact },
      daemon: { ...daemonDefaults, ...(stored.daemon ?? {}) },
      ...(stored.sshHosts !== undefined ? { sshHosts: stored.sshHosts } : {}),
      extensions: extensionsResolved,
    };
  }

  getExtensionSettings<T extends object = Record<string, unknown>>(extensionId: string): T {
    const section = this.#extensionSections.get(extensionId);
    const secretKeys = new Set(
      (section?.fields ?? []).filter((f) => f.secret === true).map((f) => f.key),
    );
    const out: Record<string, unknown> = {};
    if (section) {
      for (const f of section.fields) {
        if (!f.secret) out[f.key] = f.default;
      }
    }
    const stored = this.read().extensions?.[extensionId];
    if (stored) {
      for (const [k, v] of Object.entries(stored)) {
        if (v !== undefined && !secretKeys.has(k)) out[k] = v;
      }
    }
    return out as T;
  }

  updateExtensionSettings<T extends object = Record<string, unknown>>(
    extensionId: string,
    patch: Partial<T>,
  ): T {
    const section = this.#extensionSections.get(extensionId);
    const secretKeys = new Set(
      (section?.fields ?? []).filter((f) => f.secret === true).map((f) => f.key),
    );
    const current = this.read();
    const curExt: Record<string, unknown> = { ...(current.extensions?.[extensionId] ?? {}) };
    for (const key of secretKeys) {
      delete curExt[key];
    }
    for (const [k, rawVal] of Object.entries(patch)) {
      if (rawVal === undefined) continue;
      if (secretKeys.has(k)) {
        throw new Error(
          `Setting 'extensions.${extensionId}.${k}' is marked secret and cannot be stored in settings.json`,
        );
      }
      const field = section?.fields.find((f) => f.key === k);
      const coerced = coerceSettingValue(field, rawVal);
      if (field) {
        const issue = validateFieldValue(`extensions.${extensionId}.${k}`, field, coerced);
        if (issue) throw new Error(`${issue.path}: ${issue.message}`);
      }
      curExt[k] = coerced;
    }
    const nextExtensions: Record<string, Record<string, unknown>> = {
      ...(current.extensions ?? {}),
      [extensionId]: curExt,
    };
    this.#writeSettings({ ...current, extensions: nextExtensions });
    return this.getExtensionSettings<T>(extensionId);
  }

  update(patch: Partial<PitchforkSettings>): PitchforkSettings {
    const current = this.read();
    const merged: Record<string, unknown> = { ...current, ...patch };
    if (patch.defaultModel === "") delete merged["defaultModel"];
    if (patch.defaultReasoningLevel === "") delete merged["defaultReasoningLevel"];
    if (patch.runtime) {
      merged["runtime"] = { ...(current.runtime ?? {}), ...patch.runtime };
    }
    if (patch.attention) merged["attention"] = { ...current.attention, ...patch.attention };
    if (patch.triage) {
      const nextTriage: Record<string, unknown> = { ...current.triage, ...patch.triage };
      if (nextTriage["apiKeyEnv"] === "") delete nextTriage["apiKeyEnv"];
      merged["triage"] = nextTriage;
    }
    if (patch.agentReplies) {
      merged["agentReplies"] = { ...current.agentReplies, ...patch.agentReplies };
    }
    if (patch.pact) {
      const nextPact: Record<string, unknown> = { ...current.pact, ...patch.pact };
      if (nextPact["modulePath"] === "") delete nextPact["modulePath"];
      if (nextPact["stateDir"] === "") delete nextPact["stateDir"];
      merged["pact"] = nextPact;
    }
    if (patch.providers) {
      const mergedProviders: Record<string, Record<string, unknown>> = {};
      for (const [id, existing] of Object.entries(current.providers ?? {})) {
        mergedProviders[id] = { ...existing };
      }
      for (const [id, provPatch] of Object.entries(patch.providers)) {
        const cleanId = id.trim();
        if (!cleanId) continue;
        if (!provPatch || typeof provPatch !== "object" || Array.isArray(provPatch)) {
          mergedProviders[cleanId] = provPatch as unknown as Record<string, unknown>;
          continue;
        }
        const combined: Record<string, unknown> = {
          ...(mergedProviders[cleanId] ?? {}),
          ...provPatch,
        };
        if (combined["defaultModel"] === "") delete combined["defaultModel"];
        if (combined["baseUrl"] === "") delete combined["baseUrl"];
        if (combined["apiKeyEnv"] === "") delete combined["apiKeyEnv"];
        mergedProviders[cleanId] = combined;
      }
      merged["providers"] = mergedProviders;
    }
    if (patch.daemon) {
      merged["daemon"] = { ...(current.daemon ?? {}), ...patch.daemon };
    }
    if (patch.extensions) {
      const mergedExts: Record<string, Record<string, unknown>> = { ...(current.extensions ?? {}) };
      for (const [extId, extPatch] of Object.entries(patch.extensions)) {
        mergedExts[extId] = { ...(mergedExts[extId] ?? {}), ...extPatch };
      }
      merged["extensions"] = mergedExts;
    }
    const issues = this.validateRaw(merged);
    if (issues.length > 0) {
      throw new Error(
        `Invalid settings: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      );
    }
    const { clean, extracted } = this.#extractAndStripSecrets(merged);
    this.#routeExtractedSecrets(extracted);
    const next = sanitizeSettings(clean);
    this.#writeSettings(next);
    return next;
  }

  getPath(dotPath: string): unknown {
    const resolved = this.readResolved();
    const parts = dotPath.split(".").filter(Boolean);
    let cursor: unknown = resolved;
    for (const part of parts) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return cursor;
  }

  setPath(
    dotPath: string,
    rawValue: unknown,
  ): {
    readonly settings: PitchforkSettings;
    readonly value: unknown;
    readonly restartRequired: boolean;
  } {
    const cleanPath = dotPath.trim();
    if (!cleanPath) throw new Error("Setting key path is required");
    const found = this.#findFieldByDotPath(cleanPath);
    const coerced = coerceSettingValue(found?.field, rawValue);
    if (found) {
      const issue = validateFieldValue(cleanPath, found.field, coerced);
      if (issue) throw new Error(`${issue.path}: ${issue.message}`);
    }

    const parts = cleanPath.split(".").filter(Boolean);
    const current = this.read();
    const clone = JSON.parse(JSON.stringify(current)) as Record<string, unknown>;
    let cursor: Record<string, unknown> = clone;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i]!;
      const existing = cursor[p];
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        cursor[p] = {};
      }
      cursor = cursor[p] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1]!;
    if (
      coerced === "" &&
      (cleanPath === "defaultModel" ||
        cleanPath === "defaultReasoningLevel" ||
        cleanPath === "runtime.defaultCwd")
    ) {
      delete cursor[leaf];
    } else {
      cursor[leaf] = coerced;
    }

    const issues = this.validateRaw(clone);
    if (issues.length > 0) {
      throw new Error(
        `Invalid settings: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      );
    }
    const { clean, extracted } = this.#extractAndStripSecrets(clone);
    if (
      found?.field.secret === true &&
      extracted.size === 0 &&
      found.section.namespace.startsWith("extensions.")
    ) {
      throw new Error(
        `Setting '${cleanPath}' is marked secret and cannot be stored in settings.json`,
      );
    }
    this.#routeExtractedSecrets(extracted);
    const next = sanitizeSettings(clean);
    this.#writeSettings(next);
    return {
      settings: next,
      value: found?.field.secret === true ? undefined : this.getPath(cleanPath),
      restartRequired: found?.field.restartRequired === true,
    };
  }

  unsetPath(dotPath: string): PitchforkSettings {
    const parts = dotPath.trim().split(".").filter(Boolean);
    if (parts.length === 0) return this.read();
    const clone = JSON.parse(JSON.stringify(this.read())) as Record<string, unknown>;
    let cursor: Record<string, unknown> = clone;
    for (let i = 0; i < parts.length - 1; i++) {
      const next = cursor[parts[i]!];
      if (!next || typeof next !== "object" || Array.isArray(next)) return this.read();
      cursor = next as Record<string, unknown>;
    }
    delete cursor[parts[parts.length - 1]!];
    const next = sanitizeSettings(clone);
    this.#writeSettings(next);
    return next;
  }

  validateRaw(raw: unknown): readonly SettingValidationIssue[] {
    const issues: SettingValidationIssue[] = [];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return [{ path: "$", message: "Root settings document must be a JSON object" }];
    }
    const obj = raw as Record<string, unknown>;

    for (const section of this.listSections()) {
      let targetObj: Record<string, unknown> | undefined;
      if (section.namespace === "core") {
        targetObj = obj;
      } else if (section.namespace.startsWith("extensions.")) {
        const extId = section.namespace.slice("extensions.".length);
        const exts = obj["extensions"];
        if (exts && typeof exts === "object" && !Array.isArray(exts)) {
          const sub = (exts as Record<string, unknown>)[extId];
          if (sub && typeof sub === "object" && !Array.isArray(sub)) {
            targetObj = sub as Record<string, unknown>;
          }
        }
      } else {
        const sub = obj[section.namespace];
        if (sub !== undefined && (!sub || typeof sub !== "object" || Array.isArray(sub))) {
          issues.push({ path: section.namespace, message: "Expected object" });
          continue;
        }
        targetObj = sub as Record<string, unknown> | undefined;
      }
      if (!targetObj) continue;

      for (const field of section.fields) {
        if (!Object.hasOwn(targetObj, field.key)) continue;
        const val = targetObj[field.key];
        const fullPath =
          section.namespace === "core" ? field.key : `${section.namespace}.${field.key}`;
        const issue = validateFieldValue(fullPath, field, val);
        if (issue) {
          issues.push(issue);
          continue;
        }
        if (
          fullPath === "triage.apiKeyEnv" &&
          typeof val === "string" &&
          val.trim().length > 0 &&
          !ENV_VAR_NAME_RE.test(val.trim())
        ) {
          issues.push({
            path: fullPath,
            message:
              "Must be an environment variable name (e.g. OPENROUTER_API_KEY), never a raw secret key",
          });
        }
      }
    }

    if (Object.hasOwn(obj, "providers") && obj["providers"] !== undefined) {
      const rawProviders = obj["providers"];
      if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
        issues.push({
          path: "providers",
          message: "Expected object mapping provider IDs to settings",
        });
      } else {
        for (const [providerId, cfg] of Object.entries(rawProviders as Record<string, unknown>)) {
          const basePath = `providers.${providerId}`;
          if (!providerId.trim()) {
            issues.push({ path: "providers", message: "Provider ID key must be non-empty" });
            continue;
          }
          if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
            issues.push({ path: basePath, message: "Expected object" });
            continue;
          }
          const rec = cfg as Record<string, unknown>;
          if (rec["enabled"] !== undefined && typeof rec["enabled"] !== "boolean") {
            issues.push({
              path: `${basePath}.enabled`,
              message: "Expected boolean (true or false)",
            });
          }
          if (rec["defaultModel"] !== undefined && typeof rec["defaultModel"] !== "string") {
            issues.push({ path: `${basePath}.defaultModel`, message: "Expected string" });
          }
          if (rec["baseUrl"] !== undefined && typeof rec["baseUrl"] !== "string") {
            issues.push({ path: `${basePath}.baseUrl`, message: "Expected string" });
          }
          if (rec["apiKeyEnv"] !== undefined) {
            if (typeof rec["apiKeyEnv"] !== "string") {
              issues.push({ path: `${basePath}.apiKeyEnv`, message: "Expected string" });
            } else if (
              rec["apiKeyEnv"].trim().length > 0 &&
              !ENV_VAR_NAME_RE.test(rec["apiKeyEnv"].trim())
            ) {
              issues.push({
                path: `${basePath}.apiKeyEnv`,
                message:
                  "Must be an environment variable name (e.g. OPENAI_API_KEY), never a raw secret key",
              });
            }
          }
        }
      }
    }

    if (Object.hasOwn(obj, "pinnedModels") && obj["pinnedModels"] !== undefined) {
      if (!Array.isArray(obj["pinnedModels"])) {
        issues.push({
          path: "pinnedModels",
          message: "Expected array of { provider, model } items",
        });
      } else {
        obj["pinnedModels"].forEach((item, idx) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            issues.push({ path: `pinnedModels[${idx}]`, message: "Expected object" });
            return;
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec["provider"] !== "string" || !rec["provider"].trim()) {
            issues.push({
              path: `pinnedModels[${idx}].provider`,
              message: "Expected non-empty string",
            });
          }
          if (typeof rec["model"] !== "string") {
            issues.push({ path: `pinnedModels[${idx}].model`, message: "Expected string" });
          }
        });
      }
    }

    if (Object.hasOwn(obj, "sshHosts") && obj["sshHosts"] !== undefined) {
      const rawHosts = obj["sshHosts"];
      if (!rawHosts || typeof rawHosts !== "object" || Array.isArray(rawHosts)) {
        issues.push({
          path: "sshHosts",
          message: "Expected object mapping host names to SSH config",
        });
      } else {
        for (const [hostName, hostCfg] of Object.entries(rawHosts as Record<string, unknown>)) {
          const basePath = `sshHosts.${hostName}`;
          if (!hostCfg || typeof hostCfg !== "object" || Array.isArray(hostCfg)) {
            issues.push({ path: basePath, message: "Expected object" });
            continue;
          }
          const rec = hostCfg as Record<string, unknown>;
          if (typeof rec["sshTarget"] !== "string" || !rec["sshTarget"].trim()) {
            issues.push({ path: `${basePath}.sshTarget`, message: "Expected non-empty string" });
          }
          if (
            !Array.isArray(rec["providers"]) ||
            !rec["providers"].every((p) => typeof p === "string" && p.trim().length > 0)
          ) {
            issues.push({
              path: `${basePath}.providers`,
              message: "Expected array of non-empty provider ID strings",
            });
          }
          if (rec["runnerBin"] !== undefined && typeof rec["runnerBin"] !== "string") {
            issues.push({ path: `${basePath}.runnerBin`, message: "Expected string" });
          }
        }
      }
    }
    return issues;
  }

  buildJsonSchema(): Record<string, unknown> {
    const rootProps: Record<string, unknown> = {
      $schema: { type: "string", description: "Path to generated Pitchfork JSON Schema." },
      pinnedModels: {
        type: "array",
        description: "Favorite provider/model pairs pinned to the top of the model picker.",
        items: {
          type: "object",
          required: ["provider", "model"],
          properties: {
            provider: { type: "string" },
            model: { type: "string" },
          },
        },
      },
      providers: {
        type: "object",
        title: "Provider Configuration",
        description:
          "Per-provider enable/disable toggle, default model, custom base URL, and API key environment variable.",
        additionalProperties: {
          type: "object",
          properties: {
            enabled: { type: "boolean", description: "Enable or disable this provider." },
            defaultModel: { type: "string", description: "Default model ID for this provider." },
            baseUrl: { type: "string", description: "Optional custom API base URL." },
            apiKeyEnv: {
              type: "string",
              pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
              description: "Environment variable name holding this provider's API key.",
            },
          },
        },
      },
      sshHosts: {
        type: "object",
        description: "Remote SSH fk-runner hosts (non-secret).",
        additionalProperties: {
          type: "object",
          required: ["sshTarget", "providers"],
          properties: {
            sshTarget: { type: "string" },
            runnerBin: { type: "string" },
            providers: { type: "array", items: { type: "string" } },
          },
        },
      },
    };

    const extProps: Record<string, unknown> = {};
    for (const section of this.listSections()) {
      if (section.namespace === "core") {
        for (const f of section.fields) {
          rootProps[f.key] = fieldToJsonSchema(f);
        }
      } else if (section.namespace.startsWith("extensions.")) {
        const extId = section.namespace.slice("extensions.".length);
        const props: Record<string, unknown> = {};
        for (const f of section.fields) {
          props[f.key] = fieldToJsonSchema(f);
        }
        extProps[extId] = {
          type: "object",
          title: section.title,
          description: section.description,
          properties: props,
        };
      } else {
        const props: Record<string, unknown> = {};
        for (const f of section.fields) {
          props[f.key] = fieldToJsonSchema(f);
        }
        rootProps[section.namespace] = {
          type: "object",
          title: section.title,
          description: section.description,
          properties: props,
        };
      }
    }

    rootProps["extensions"] = {
      type: "object",
      title: "Extension Settings",
      description: "Per-extension configuration namespaces (non-secret).",
      properties: extProps,
      additionalProperties: { type: "object" },
    };

    return {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "Pitchfork Settings",
      description:
        "Unified non-secret configuration for Pitchfork (fk / fkd) and all loaded extensions. Supports JSONC comments.",
      type: "object",
      properties: rootProps,
    };
  }

  writeJsonSchema(): string {
    fs.mkdirSync(this.#dataDir, { recursive: true });
    const content = `${JSON.stringify(this.buildJsonSchema(), null, 2)}\n`;
    const tmp = `${this.schemaPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, this.schemaPath);
    return this.schemaPath;
  }

  #hasAnyRegisteredSecretFields(): boolean {
    for (const section of this.#extensionSections.values()) {
      if (section.fields.some((f) => f.secret === true)) return true;
    }
    return false;
  }

  readRawText(): string {
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf8");
      try {
        const parsed = parseSettingsJsonc(raw);
        const { clean, hadSecrets } = this.#extractAndStripSecrets(parsed);
        if (hadSecrets) {
          return `${JSON.stringify(clean, null, 2)}\n`;
        }
        return raw;
      } catch {
        if (this.#hasAnyRegisteredSecretFields()) {
          const safeMsg =
            "Settings file contains invalid JSONC and cannot be safely redacted while secret fields are registered.";
          throw new SettingsValidationError(safeMsg, [{ path: "$", message: safeMsg }]);
        }
        return raw;
      }
    }
    const initial: Record<string, unknown> = {
      $schema: `./${SCHEMA_FILE}`,
      ...this.readResolved(),
    };
    return `${JSON.stringify(initial, null, 2)}\n`;
  }

  writeRawText(rawText: string): {
    readonly settings: PitchforkSettings;
    readonly resolved: Record<string, unknown>;
    readonly raw: string;
  } {
    let parsed: unknown;
    try {
      parsed = parseSettingsJsonc(rawText);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SettingsValidationError("Invalid JSON/JSONC syntax", [{ path: "$", message }]);
    }
    const issues = this.validateRaw(parsed);
    if (issues.length > 0) {
      throw new SettingsValidationError(
        `Invalid settings: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
        issues,
      );
    }
    const { clean, extracted, hadSecrets } = this.#extractAndStripSecrets(parsed);
    if (extracted.size > 0) {
      try {
        this.#routeExtractedSecrets(extracted);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new SettingsValidationError(msg, [{ path: "extensions", message: msg }]);
      }
    }
    const normalizedText = hadSecrets
      ? `${JSON.stringify(clean, null, 2)}\n`
      : rawText.endsWith("\n")
        ? rawText
        : `${rawText}\n`;
    this.#writeRaw(normalizedText);
    const next = sanitizeSettings(clean);
    this.#notifyAll(next);
    return {
      settings: next,
      resolved: this.readResolved(),
      raw: normalizedText,
    };
  }

  ensureMaterialized(): string {
    this.writeJsonSchema();
    if (!fs.existsSync(this.filePath)) {
      const resolved = this.readResolved();
      const initial: Record<string, unknown> = {
        $schema: `./${SCHEMA_FILE}`,
        ...resolved,
      };
      this.#writeRaw(JSON.stringify(initial, null, 2) + "\n");
    }
    return this.filePath;
  }

  onChange(listener: (next: PitchforkSettings) => void): () => void {
    this.#globalListeners.add(listener);
    return () => {
      this.#globalListeners.delete(listener);
    };
  }

  onExtensionChange(
    extensionId: string,
    listener: (next: Record<string, unknown>) => void,
  ): () => void {
    let set = this.#extListeners.get(extensionId);
    if (!set) {
      set = new Set();
      this.#extListeners.set(extensionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.#extListeners.delete(extensionId);
    };
  }

  /**
   * Watches `<dataDir>/settings.json` for external edits (for example `fk settings edit` or VS Code)
   * and live-notifies core and all registered extensions on valid saves.
   */
  watch(): () => void {
    if (this.#watcher) return () => this.stopWatch();
    fs.mkdirSync(this.#dataDir, { recursive: true });
    this.#lastDiskHash = this.#hashFile();
    try {
      this.#watcher = fs.watch(this.#dataDir, (_eventType, filename) => {
        if (filename && filename !== SETTINGS_FILE) return;
        if (this.#watchTimer) clearTimeout(this.#watchTimer);
        this.#watchTimer = setTimeout(() => {
          this.#watchTimer = null;
          this.#handleExternalDiskChange();
        }, 120);
        this.#watchTimer.unref?.();
      });
      this.#watcher.unref?.();
    } catch {
      // Filesystem watching unavailable on this platform/path; explicit writes still notify.
    }
    return () => this.stopWatch();
  }

  stopWatch(): void {
    if (this.#watchTimer) {
      clearTimeout(this.#watchTimer);
      this.#watchTimer = null;
    }
    if (this.#watcher) {
      try {
        this.#watcher.close();
      } catch {
        // ignore
      }
      this.#watcher = null;
    }
  }

  #hashFile(): string {
    if (!fs.existsSync(this.filePath)) return "";
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(this.filePath)).digest("hex");
    } catch {
      return "";
    }
  }

  #handleExternalDiskChange(): void {
    const hash = this.#hashFile();
    if (!hash || hash === this.#lastDiskHash) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = parseSettingsJsonc(raw);
      const issues = this.validateRaw(parsed);
      if (issues.length > 0) return;
      this.#lastDiskHash = hash;
      const next = sanitizeSettings(this.#extractAndStripSecrets(parsed).clean);
      this.#notifyAll(next);
    } catch {
      // Ignore transient half-written/invalid JSON while user is editing.
    }
  }

  #writeSettings(next: PitchforkSettings): void {
    const withSchema: PitchforkSettings = {
      $schema: next.$schema ?? `./${SCHEMA_FILE}`,
      ...next,
    };
    this.#writeRaw(`${JSON.stringify(withSchema, null, 2)}\n`);
    this.#notifyAll(withSchema);
  }

  #writeRaw(content: string): void {
    fs.mkdirSync(this.#dataDir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, this.filePath);
    this.#lastDiskHash = crypto.createHash("sha256").update(content).digest("hex");
  }

  #notifyAll(next: PitchforkSettings): void {
    for (const fn of Array.from(this.#globalListeners)) {
      try {
        fn(next);
      } catch {
        // isolate subscriber errors
      }
    }
    for (const [extId, set] of Array.from(this.#extListeners.entries())) {
      const resolved = this.getExtensionSettings(extId);
      for (const fn of Array.from(set)) {
        try {
          fn(resolved);
        } catch {
          // isolate subscriber errors
        }
      }
    }
  }
}
