import type { PermissionMode } from "./provider.js";

export type SettingFieldType =
  "string" | "number" | "integer" | "boolean" | "enum" | "string[]" | "integer_map";

export interface SettingFieldSchema {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly type: SettingFieldType;
  readonly default: unknown;
  readonly enum?: readonly string[];
  readonly multipleOf?: number;
  readonly min?: number;
  readonly max?: number;
  readonly placeholder?: string;
  readonly restartRequired?: boolean;
  /** When true, stored ONLY in mode `0600` `<dataDir>/ext/<id>/secrets.json` and redacted from client APIs. */
  readonly secret?: boolean;
}

export interface SettingsSectionSchema {
  /** Namespace key: `"core"`, `"runtime"`, `"daemon"`, or `"extensions.<id>"`. */
  readonly namespace: string;
  readonly title: string;
  readonly description: string;
  readonly fields: readonly SettingFieldSchema[];
}

export interface SettingValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface PitchforkRuntimeSettings {
  readonly defaultCwd?: string;
  readonly defaultPermissionMode?: PermissionMode;
  readonly maxDepth?: number;
  readonly maxActiveThreads?: number;
  readonly maxDescendantsPerTree?: number;
  readonly maxPeerMessagesPerSubtree?: number;
  readonly autoWakeSupervisors?: boolean;
  readonly wakeupDebounceMs?: number;
  readonly hydrationEntryLimit?: number;
  readonly hydrationCharBudget?: number;
}

export interface PitchforkDaemonSettings {
  readonly host?: string;
  readonly port?: number;
  readonly allowedOrigins?: readonly string[];
  readonly desktopDistDir?: string;
}

export interface PitchforkSshHostSetting {
  readonly sshTarget: string;
  readonly runnerBin?: string;
  readonly providers: readonly string[];
}

export interface PinnedModel {
  readonly provider: string;
  readonly model: string;
}

export interface AttentionSettings {
  readonly maxPriority: 10 | 20 | 30 | 40;
  readonly pushGraceMs: number;
  readonly rePresentCooldownMs: number;
  readonly idleDebounceMs: number;
  readonly typingGraceMs: number;
  readonly maxBundleSize: number;
  readonly awayGapMs?: number;
}

export const DEFAULT_ATTENTION: AttentionSettings = {
  maxPriority: 10,
  pushGraceMs: 30_000,
  idleDebounceMs: 4000,
  rePresentCooldownMs: 15 * 60 * 1000,
  typingGraceMs: 8000,
  maxBundleSize: 5,
};

export type TriageMode = "off" | "tag_only" | "auto_fork";
export type TriageProvider = "opencode" | "jev" | "openrouter" | "openai-compatible";
export type TriageProtocol = "systemone" | "chat";

export interface TriageSettings {
  readonly enabled: boolean;
  readonly mode: TriageMode;
  readonly provider: TriageProvider;
  readonly protocol?: TriageProtocol;
  readonly endpoint: string;
  readonly model: string;
  readonly fallbackEndpoint?: string;
  readonly fallbackModel?: string;
  readonly apiKeyEnv?: string;
  readonly minConfidence: number;
}

export const DEFAULT_TRIAGE: TriageSettings = {
  enabled: false,
  mode: "off",
  provider: "jev",
  protocol: "systemone",
  endpoint: "http://127.0.0.1:4000/v1/systemone",
  model: "jev-1.14",
  fallbackEndpoint: "http://127.0.0.1:4000/v1/chat/completions",
  fallbackModel: "decision",
  minConfidence: 0.85,
};

export interface AgentRepliesSettings {
  readonly nextRow: boolean;
}

export const DEFAULT_AGENT_REPLIES: AgentRepliesSettings = {
  nextRow: true,
};

export type PactMode = "off" | "shadow" | "enforce";
export type PactEngine = "auto" | "blood-pact" | "node";

export interface PactSettings {
  readonly mode: PactMode;
  readonly engine?: PactEngine;
  readonly binaryPath?: string;
  readonly configDir: string;
  readonly dbPath: string;
  readonly stateDir?: string;
  readonly modulePath?: string;
}

export const DEFAULT_PACT: PactSettings = {
  mode: "off",
  engine: "auto",
  configDir: "",
  dbPath: "",
};

export type MainConcurrencyMode = "fork_and_merge" | "queue";

export const DEFAULT_MAIN_CONCURRENCY: MainConcurrencyMode = "fork_and_merge";

export interface ProviderUserSettings {
  readonly enabled?: boolean;
  readonly defaultModel?: string;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
}

export interface PitchforkSettings {
  readonly attention?: Partial<AttentionSettings>;
  readonly triage?: Partial<TriageSettings>;
  readonly agentReplies?: Partial<AgentRepliesSettings>;
  readonly pact?: Partial<PactSettings>;
  readonly mainConcurrency?: MainConcurrencyMode;
  readonly $schema?: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly defaultReasoningLevel?: string;
  readonly pinnedModels?: readonly PinnedModel[];
  readonly providers?: Readonly<Record<string, ProviderUserSettings>>;
  readonly theme?: "auto" | "dark" | "light";
  readonly runtime?: PitchforkRuntimeSettings;
  readonly daemon?: PitchforkDaemonSettings;
  readonly sshHosts?: Readonly<Record<string, PitchforkSshHostSetting>>;
  readonly extensions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface SettingsBackend {
  readonly filePath: string;
  readonly schemaPath: string;
  registerExtensionSchema(
    extensionId: string,
    title: string,
    description: string,
    fields: readonly SettingFieldSchema[],
  ): () => void;
  registerExtensionSecretSink?(
    extensionId: string,
    sink: (patch: Record<string, unknown>) => void,
  ): () => void;
  getExtensionSettings<T extends object = Record<string, unknown>>(extensionId: string): T;
  updateExtensionSettings<T extends object = Record<string, unknown>>(
    extensionId: string,
    patch: Partial<T>,
  ): T;
  onExtensionChange(
    extensionId: string,
    listener: (next: Record<string, unknown>) => void,
  ): () => void;
  read(): PitchforkSettings;
  readResolved(): Record<string, unknown>;
  getPath(dotPath: string): unknown;
  setPath(
    dotPath: string,
    value: unknown,
  ): {
    readonly settings: PitchforkSettings;
    readonly value: unknown;
    readonly restartRequired: boolean;
  };
  unsetPath(dotPath: string): PitchforkSettings;
  listSections(): readonly SettingsSectionSchema[];
  buildJsonSchema(): Record<string, unknown>;
  writeJsonSchema(): string;
  validateRaw(raw: unknown): readonly SettingValidationIssue[];
  ensureMaterialized(): string;
}
