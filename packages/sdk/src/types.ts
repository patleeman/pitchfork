/**
 * Standalone public type contracts for `@pitchfork/sdk`.
 *
 * Kept dependency-free so published `.d.ts` files never import unpublished
 * workspace packages. Structural compatibility with the internal core contracts
 * is verified in the SDK test suite.
 */

/** Minimal structural input value accepted by SQLite prepared statements. */
export type SqliteInputValue = null | number | bigint | string | ArrayBufferView;

/** Minimal structural result summary returned by `statement.run(...)`. */
export interface SqliteStatementResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

/** Minimal structural prepared statement matching `node:sqlite`'s `StatementSync`. */
export interface SqliteStatement {
  all(...params: SqliteInputValue[]): Record<string, unknown>[];
  get(...params: SqliteInputValue[]): Record<string, unknown> | undefined;
  run(...params: SqliteInputValue[]): SqliteStatementResult;
}

/** Minimal structural database handle matching `node:sqlite`'s `DatabaseSync`. */
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/** Supported lifecycle hook names for `api.onHook(...)`. */
export type HookName =
  | "turn.before_dispatch"
  | "turn.after_finish"
  | "thread.before_fork"
  | "thread.before_land"
  | "thread.after_seal"
  | "hydration.extend"
  | "tool.before_call";

export type EntryId = string;
export type ThreadId = string;
export type SegmentId = string;
export type ApprovalId = string;
export type AttentionId = string;
export type ProposalId = string;
export type BlobHash = string;
export type OwnerId = "main" | (string & {});

export type ThreadRole = "supervisor" | "worker" | "reviewer";

export type SegmentStatus = "active" | "sealed" | "failed";

export type SegmentSealReason =
  "provider_switch" | "manual_reset" | "session_error" | "resume_failed" | "thread_sealed";

export interface SegmentRecord {
  readonly id: SegmentId;
  readonly ownerId: OwnerId;
  readonly ordinal: number;
  readonly provider: string;
  readonly model?: string;
  readonly nativeSessionId?: string;
  readonly host: string;
  readonly cwd?: string;
  readonly status: SegmentStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly sealReason?: SegmentSealReason;
}

export type AttentionKind = "decision" | "notice" | "approval" | "secret";

export type AttentionSource =
  | "ask_directive"
  | "auto_detect"
  | "ask_human"
  | "provider"
  | "monologue"
  | "reconciler"
  | "usage"
  | "automation"
  | "tasks"
  | "secrets"
  | (string & {});

export type AttentionStatus =
  | "open"
  | "answered"
  | "acknowledged"
  | "approved"
  | "denied"
  | "fulfilled"
  | "cancelled"
  | "expired";

export type AttentionOptionStyle = "primary" | "default" | "danger";

export interface AttentionOption {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly style?: AttentionOptionStyle;
}

export type AttentionActionKind = "resume_monologue" | "retry_thread" | "open_url" | "custom_draft";

export interface AttentionAction {
  readonly label: string;
  readonly kind: AttentionActionKind;
  readonly target?: string;
}

/** Secret metadata persisted in SQLite. Never contains secret values. */
export interface AttentionSecretMeta {
  readonly name: string;
  readonly envFile?: string;
  readonly injectThreads: boolean;
}

export interface AttentionResolution {
  readonly optionId?: string;
  readonly text?: string;
  readonly decision?: "allow" | "allow_session" | "deny";
  readonly reason?: string;
  readonly actor: string;
  readonly method: string;
}

export interface AttentionItem {
  readonly id: AttentionId;
  readonly kind: AttentionKind;
  readonly source: AttentionSource;
  readonly threadKey: "main" | (string & {});
  readonly threadId: ThreadId | null;
  readonly segmentId: SegmentId | null;
  readonly topicId: string | null;
  readonly anchorEntryId: EntryId | null;
  readonly anchorEntrySeq: number | null;
  readonly title: string;
  readonly body: string;
  readonly options: readonly AttentionOption[] | null;
  readonly action: AttentionAction | null;
  readonly secretMeta: AttentionSecretMeta | null;
  readonly blocking: boolean;
  readonly urgent: boolean;
  readonly dedupeKey: string | null;
  readonly cooldownUntil: string | null;
  readonly occurrenceCount: number;
  readonly status: AttentionStatus;
  readonly resolution: AttentionResolution | null;
  readonly legacyRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
}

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

export type SteerMode = "inject" | "queue";
export type PermissionMode = "ask" | "accept-edits" | "auto" | "full";
export type StopIntent = "interrupt" | "release";
export type InstructionMode = "append" | "replace";

export interface ProviderCapabilities {
  /** Enforces readOnlyReflection natively, without MCP or permission escalation. */
  readonly supportsToolFreeReflection?: boolean;
  readonly steerMode: SteerMode;
  readonly supportsResume: boolean;
  readonly supportsUsage: boolean;
  readonly permissionModes: readonly PermissionMode[];
  readonly reasoningLevels: readonly string[];
}

export type HealthState =
  | "ready"
  | "needs_login"
  | "unavailable"
  | "missing_executable"
  | "auth_required"
  | "unreachable"
  | "error";

export interface HealthStatus {
  readonly status: HealthState;
  readonly version?: string;
  readonly message?: string;
}

export interface ModelInfo {
  readonly id: string;
  readonly label: string;
  readonly contextWindow?: number;
  readonly reasoningLevels?: readonly string[];
  readonly serviceTiers?: readonly string[];
  readonly isDefault?: boolean;
}

export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface QuotaSnapshot {
  readonly windows: readonly QuotaWindow[];
  readonly fetchedAt: string;
}

export interface ExecutionOptions {
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: PermissionMode;
  readonly serviceTier?: string;
  readonly envVars?: Readonly<Record<string, string>>;
}

export interface McpServerBinding {
  readonly name: string;
  readonly url: string;
  readonly bearerToken: string;
  readonly eagerTools?: readonly string[];
}

export interface SkillDescriptor {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  /** Full Agent Skills `SKILL.md` content with normalized YAML frontmatter. */
  readonly content: string;
  /** SHA-256 hex digest of `content` for deterministic materialization and caching. */
  readonly sha256: string;
  /** Original source reference (for example `/skills/wiki-maintenance.md`). */
  readonly sourcePath?: string;
}

export interface HydrationContext {
  readonly activeThreadsSummary: string;
  readonly recentEntriesText: string;
  readonly goal?: string;
  /** Verbatim triggering human ledger message(s) kept outside static `systemInstructions`. */
  readonly userMessages?: readonly string[];
  readonly contextRefs?: readonly string[];
  /** Volatile per-segment hydration sections kept out of static `systemInstructions`. */
  readonly extraSections?: readonly string[];
}

export interface SegmentConfig {
  readonly readOnlyReflection?: boolean;
  readonly ownerId: OwnerId;
  readonly segmentId: SegmentId;
  readonly role: ThreadRole;
  readonly systemInstructions: string;
  /** How provider adapters apply `systemInstructions` relative to built-in prompts. */
  readonly instructionMode?: InstructionMode;
  readonly mcpServer: McpServerBinding;
  /** Materialized Agent Skills root directories (`<root>/<slug>/SKILL.md`). */
  readonly skillDirs?: readonly string[];
  /** Portable skill descriptors (content + SHA-256) for remote materialization. */
  readonly skills?: readonly SkillDescriptor[];
  /** Optional MCP tool timeout in seconds for provider adapters that support it. */
  readonly toolTimeoutSec?: number;
  readonly cwd?: string;
  readonly hydrationInput?: HydrationContext;
  readonly options: ExecutionOptions;
}

export interface ActiveSegment {
  readonly segmentId: SegmentId;
  readonly ownerId: OwnerId;
  readonly provider: string;
  readonly nativeSessionId?: string;
  readonly restorable: boolean;
}

export interface TurnInput {
  readonly clientRequestId: string;
  readonly text: string;
  readonly options?: ExecutionOptions;
}

export interface SteerInput {
  readonly clientRequestId: string;
  readonly text: string;
  readonly interrupt: boolean;
  readonly options?: ExecutionOptions;
}

export type InteractionRequestPayload =
  | {
      readonly kind: "approval";
      readonly subject: "command" | "file_change" | "tool_use" | "permission_grant";
      readonly title: string;
      readonly detail?: string;
      readonly tool?: string;
      readonly input?: unknown;
    }
  | {
      readonly kind: "user_question";
      readonly question: string;
      readonly options?: readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string;
      }[];
      readonly multiSelect?: boolean;
    };

export type InteractionResponse =
  | {
      readonly kind: "approval";
      readonly decision: "allow" | "allow_session" | "deny";
      readonly reason?: string;
    }
  | {
      readonly kind: "user_question";
      readonly answers: readonly string[];
      readonly freeText?: string;
    };

export type RecoveryHintKind =
  "auth_required" | "rate_limited" | "stale_turn" | "restart_recommended" | "session_expired";

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly contextTokens?: number;
}

export type TurnTerminalStatus = "completed" | "failed" | "interrupted";

export type CanonicalEvent =
  | {
      readonly kind: "session_bound";
      readonly nativeSessionId: string;
      readonly restorable: boolean;
    }
  | {
      readonly kind: "session_replaced";
      readonly nativeSessionId: string;
      readonly reason: string;
      readonly contextLost: boolean;
    }
  | {
      readonly kind: "recovery_hint";
      readonly hint: RecoveryHintKind;
      readonly retryable: boolean;
      readonly message: string;
    }
  | {
      readonly kind: "native_compacted";
      readonly summary?: string;
    }
  | {
      readonly kind: "turn_accepted";
      readonly clientRequestId: string;
    }
  /** Discard streamed text and thinking before the provider retries this turn. */
  | { readonly kind: "output_reset" }
  | {
      readonly kind: "text_delta";
      readonly text: string;
    }
  | {
      readonly kind: "thinking_delta";
      readonly text: string;
    }
  | {
      readonly kind: "tool_call";
      readonly callId: string;
      readonly tool: string;
      readonly input: unknown;
    }
  | {
      readonly kind: "tool_result";
      readonly callId: string;
      readonly tool: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly output?: string;
    }
  | {
      readonly kind: "usage";
      readonly total: TokenUsage;
      readonly last?: TokenUsage;
      /**
       * Whether `total` is a cumulative snapshot across the conversation/segment
       * (`true`) or an incremental per-turn/per-step total (`false`).
       */
      readonly cumulative?: boolean;
    }
  | {
      readonly kind: "context_window";
      readonly usedTokens: number;
      readonly maxTokens?: number;
    }
  | {
      readonly kind: "interaction_requested";
      readonly interactionId: string;
      readonly payload: InteractionRequestPayload;
    }
  | {
      readonly kind: "interaction_cancelled";
      readonly interactionId: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "turn_completed";
      readonly status: TurnTerminalStatus;
      readonly finalText?: string;
    }
  | {
      readonly kind: "error";
      readonly code?: string;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface ProviderAdapter {
  id(): string;
  capabilities(): ProviderCapabilities;
  health(): Promise<HealthStatus>;
  listModels(cwd?: string): Promise<readonly ModelInfo[]>;
  usage?(): Promise<QuotaSnapshot>;
  startSegment(config: SegmentConfig): Promise<ActiveSegment>;
  resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment>;
  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent>;
  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent>;
  resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void>;
  /**
   * Aborts only the active in-flight turn on this segment without sealing it.
   * Adapters without this method fall back to sealing on interrupt.
   */
  interruptTurn?(segment: ActiveSegment): Promise<void>;
  stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void>;
}

export type ExtensionActionFieldKind =
  "text" | "textarea" | "select" | "boolean" | "number" | "secret";

export interface ExtensionActionFieldChoice {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ExtensionActionFieldDef {
  readonly name: string;
  readonly label: string;
  readonly kind: ExtensionActionFieldKind;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly string[];
  /** Optional rich choices (value + display label + description) for `select` fields. */
  readonly choices?: readonly ExtensionActionFieldChoice[];
  /** When true on a `select` field, lets users enter a custom value not in `options`/`choices`. */
  readonly allowCustom?: boolean;
}

export interface ExtensionViewActionDef {
  readonly id: string;
  readonly label: string;
  /** Optional single-key shortcut hint for TUI/desktop clients (for example "r", "t", "d"). */
  readonly key?: string;
  readonly style?: "default" | "primary" | "danger";
  /** Optional confirmation prompt shown by clients before invoking destructive actions. */
  readonly confirm?: string;
  /** Optional declarative form fields rendered natively by TUI, Desktop, and Mobile clients. */
  readonly fields?: readonly ExtensionActionFieldDef[];
  /** Optional static payload merged with item context and submitted form values when invoked. */
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ExtensionViewItem {
  readonly id: string;
  readonly label: string;
  readonly badge?: string;
  readonly description?: string;
  /** Markdown detail pane rendered natively by TUI, Desktop, and Mobile clients. */
  readonly detailMarkdown?: string;
  readonly actions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionListDetailViewPayload {
  readonly kind: "list_detail";
  readonly title: string;
  readonly summary?: string;
  readonly emptyMessage?: string;
  readonly items: readonly ExtensionViewItem[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionTableViewPayload {
  readonly kind: "table";
  readonly title: string;
  readonly summary?: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionMarkdownViewPayload {
  readonly kind: "markdown";
  readonly title: string;
  readonly summary?: string;
  readonly markdown: string;
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export interface ExtensionKvViewPayload {
  readonly kind: "kv";
  readonly title: string;
  readonly summary?: string;
  readonly entries: readonly { readonly key: string; readonly value: string }[];
  readonly globalActions?: readonly ExtensionViewActionDef[];
}

export type ExtensionViewPayload =
  | ExtensionListDetailViewPayload
  | ExtensionTableViewPayload
  | ExtensionMarkdownViewPayload
  | ExtensionKvViewPayload;

export interface ExtensionViewDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly kind: ExtensionViewPayload["kind"];
}

export interface ExtensionCommandDescriptor {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
}

export interface ExtensionToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly supervisorOnly: boolean;
}

export interface ExtensionManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly views: readonly ExtensionViewDescriptor[];
  readonly commands: readonly ExtensionCommandDescriptor[];
  readonly tools: readonly ExtensionToolDescriptor[];
}

export interface ExtensionActionResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly data?: unknown;
  /** Hint to clients to re-fetch the view immediately after this action completes. */
  readonly refresh?: boolean;
}

export interface ExtensionCommandResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly data?: unknown;
  /** Optional directive asking interactive clients to open one of the extension's declarative views. */
  readonly openView?: { readonly extensionId: string; readonly viewId: string };
}

/** Disposable handle returned by registrations that support clean teardown. */
export interface Disposable {
  dispose(): void | Promise<void>;
}

export type DecisionQuestion =
  | {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria?: { readonly true: string; readonly false: string };
    }
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly criteria: readonly string[];
    }
  | {
      readonly type: "json";
      readonly instructions: string;
      readonly schema: Readonly<Record<string, unknown>>;
    };

export type DecisionAnswer =
  | { readonly type: "noul"; readonly noul: number; readonly confidence?: number }
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly confidence: number;
      readonly probabilities: Readonly<Record<string, number>>;
    }
  | {
      readonly type: "score";
      readonly score: number;
      readonly confidence: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly legend?: Readonly<Record<string, string>>;
    }
  | { readonly type: "json"; readonly value: Record<string, unknown> };

export interface DecisionRequest {
  readonly purpose: "triage" | "wiki_hint" | "wake_delta" | "attention_backstop" | "custom";
  readonly state: string | Record<string, unknown>;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface DecisionResponse {
  readonly providerId: string;
  readonly model: string;
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly latencyMs: number;
  readonly backend?: string;
  readonly upstreamModel?: string;
  readonly degraded?: boolean;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
  /** Free-form decision reason (e.g. from a legacy flat decision shape). */
  readonly reason?: string;
  /** Optional fork title carried through from a legacy flat decision shape. */
  readonly forkTitle?: string;
}

export interface DecisionProviderCapabilities {
  readonly nativeSystemOne: boolean;
  readonly supportsBatchQuestions: boolean;
  readonly supportsJsonSchema: boolean;
  readonly supportsLocal: boolean;
}

export interface DecisionModelProviderConfig {
  readonly endpoint?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly fallbackProviderId?: string;
  readonly fallbackEndpoint?: string;
  readonly fallbackModel?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface DecisionModelHealth {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly model?: string;
  readonly backend?: string;
  readonly error?: string;
}

export interface DecisionModelProvider {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly capabilities: DecisionProviderCapabilities;
  readonly defaultModel?: string;
  readonly defaultEndpoint?: string;
  readonly apiKeyEnvDefault?: string;
  readonly settingsFields?: readonly SettingFieldSchema[];
  decide(request: DecisionRequest, config: DecisionModelProviderConfig): Promise<DecisionResponse>;
  /** Alias for `decide`; providers implementing only `complete` are adapted by the registry. */
  complete?(
    request: DecisionRequest,
    config: DecisionModelProviderConfig,
    signal?: AbortSignal,
  ): Promise<DecisionResponse>;
  health(config: DecisionModelProviderConfig, signal?: AbortSignal): Promise<DecisionModelHealth>;
}

/** Canonical capability identifiers declared in `pitchfork.json`. */
export type ExtensionCapability =
  | "tools:mcp"
  | "hooks:runtime"
  | "attention:write"
  | "sqlite:local"
  | "settings:own"
  | "routes:private"
  | "routes:public"
  | "services:background"
  | "providers:register"
  | "decision:register"
  | "ai:register"
  | "ui:web-panel"
  | "ui:slots"
  | "themes:register"
  | "network:outbound"
  | "secrets:request"
  | "rpc:cross-ext"
  | "resources:read"
  | "threads:read"
  | "projects:read"
  | "wiki:read"
  | "files:read"
  | "files:write";

/** `pitchfork.json` contributes block (declarative surfaces an extension claims). */
export interface PitchforkManifestContributes {
  readonly commands?: readonly ExtensionCommandDescriptor[];
  readonly views?: readonly ExtensionViewDescriptor[];
  readonly panels?: readonly ExtensionWebPanelDescriptor[];
  readonly workbenchTabs?: readonly {
    readonly id: string;
    readonly title: string;
    readonly tier?: "declarative" | "web-panel";
  }[];
  readonly slots?: readonly string[];
  readonly settings?: boolean;
  readonly hooks?: readonly string[];
  readonly providers?: readonly string[];
  readonly decisionProviders?: readonly string[];
}

/** Public `pitchfork.json` manifest for directory extensions. */
export interface PitchforkExtensionManifest {
  readonly $schema?: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly minPitchforkVersion?: string;
  readonly entry?: string;
  readonly capabilities?: readonly string[];
  readonly contributes?: PitchforkManifestContributes;
  readonly skills?: readonly string[];
  readonly icons?: Readonly<Record<string, string>>;
  readonly themes?: readonly {
    readonly id: string;
    readonly name: string;
    readonly tokens: string;
  }[];
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly marketplace?: {
    readonly category?: string;
    readonly keywords?: readonly string[];
    readonly screenshots?: readonly string[];
  };
}

/** Tier-B sandboxed Desktop web panel descriptor. */
export interface ExtensionWebPanelDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  /** Relative asset path inside the extension directory (validated, no traversal). */
  readonly asset: string;
  readonly fallbackViewId?: string;
  readonly connectDomains?: readonly string[];
}

/** Structured CLI command option for `defineCommand` (SDK helper). */
export interface ExtensionCliCommandOption {
  readonly name: string;
  readonly description?: string;
  readonly type?: "string" | "number" | "boolean";
  readonly required?: boolean;
  readonly default?: string | number | boolean;
}

export interface ExtensionCliCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
  readonly options?: readonly ExtensionCliCommandOption[];
  readonly aliases?: readonly string[];
  readonly stdin?: boolean;
  readonly json?: boolean;
  readonly run: (
    args: readonly string[],
  ) => Promise<ExtensionCommandResult> | ExtensionCommandResult;
}

export interface ExtensionCliCommandRegistration {
  readonly descriptor: ExtensionCommandDescriptor;
  readonly handler: (
    args: readonly string[],
  ) => Promise<ExtensionCommandResult> | ExtensionCommandResult;
  readonly spec?: ExtensionCliCommandSpec;
}

/** Snapshot of everything an extension has contributed to the host. */
export interface ExtensionContributions {
  readonly extensionId: string;
  readonly views: readonly ExtensionViewDescriptor[];
  readonly panels: readonly ExtensionWebPanelDescriptor[];
  readonly commands: readonly ExtensionCommandDescriptor[];
  readonly tools: readonly ExtensionToolDescriptor[];
  readonly providers?: readonly string[];
  readonly decisionProviders: readonly DecisionModelProvider[];
  readonly routes: readonly {
    readonly method: string;
    readonly path: string;
    readonly public?: boolean;
  }[];
}

/** Input for `api.attention.create` (auto-scoped to the owning extension). */
export interface ExtensionAttentionCreateInput {
  readonly kind: AttentionKind;
  readonly title: string;
  readonly body?: string;
  readonly options?: readonly (string | AttentionOption)[];
  readonly action?: AttentionAction;
  readonly blocking?: boolean;
  readonly urgent?: boolean;
  readonly dedupeKey?: string;
  readonly cooldownHours?: number;
  readonly secret?: {
    readonly name: string;
    readonly envFile?: string;
    readonly injectThreads?: boolean;
  };
}

export interface ExtensionAttentionResolveInput {
  readonly status?: Exclude<AttentionStatus, "open">;
  readonly summary?: string;
  readonly optionId?: string;
  readonly text?: string;
  readonly decision?: "allow" | "allow_session" | "deny";
  readonly reason?: string;
}

/** `api.attention` helper: create/list/resolve/ack items owned by this extension. */
export interface ExtensionAttentionApi {
  create(input: ExtensionAttentionCreateInput): Promise<AttentionItem>;
  list(): Promise<readonly AttentionItem[]>;
  resolve(id: string, input?: ExtensionAttentionResolveInput): Promise<AttentionItem>;
  ack(id: string): Promise<AttentionItem>;
}

export type ExtensionHookFailPolicy = "open" | "closed";

export interface ExtensionHookOptions {
  readonly failPolicy?: ExtensionHookFailPolicy;
  readonly timeoutMs?: number;
}

export interface ExtensionHookHealth {
  readonly owner: string;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly tripped: boolean;
  readonly trippedAt?: string;
  readonly lastError?: string;
  readonly lastErrorAt?: string;
  readonly lastHook?: string;
}

export interface ExtensionAiStatus {
  readonly ok: boolean;
  readonly model?: string;
  readonly error?: string;
}

export interface ExtensionAiCompleteRequest {
  readonly prompt: string;
  readonly system?: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export interface ExtensionAiCompleteResponse {
  readonly text: string;
  readonly model?: string;
}

export interface ExtensionAiTranscribeRequest {
  readonly audioBase64: string;
  readonly mimeType: string;
  readonly language?: string;
  readonly signal?: AbortSignal;
}

export interface ExtensionAiTranscribeResponse {
  readonly text: string;
  readonly model?: string;
}

export interface ExtensionAiService {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  complete?(req: ExtensionAiCompleteRequest): Promise<ExtensionAiCompleteResponse>;
  transcribe?(req: ExtensionAiTranscribeRequest): Promise<ExtensionAiTranscribeResponse>;
  status?(): Promise<ExtensionAiStatus>;
}

export interface ExtensionNetFetchInit {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface ExtensionNetFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly truncated: boolean;
}

export interface ExtensionNetApi {
  fetch(url: string, init?: ExtensionNetFetchInit): Promise<ExtensionNetFetchResponse>;
}

export interface ExtensionThemeVariantTokens {
  readonly canvas: string;
  readonly surface: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly accent: string;
  readonly accentInk: string;
  readonly selection?: string;
  readonly error?: string;
  readonly warning?: string;
  readonly success?: string;
}

export interface ExtensionThemePack {
  readonly id: string;
  readonly fullId: string;
  readonly extensionId: string;
  readonly name: string;
  readonly variants: {
    readonly light?: ExtensionThemeVariantTokens;
    readonly dark?: ExtensionThemeVariantTokens;
  };
}

// ---------------------------------------------------------------------------
// Phase 3: Typed RPC, Realtime, Schedules, Storage, Services, Resources,
// Agents, Providers Env, Lifecycle & Route Caller
// ---------------------------------------------------------------------------

export type RpcErrorCode =
  "invalid" | "unauthorized" | "forbidden" | "not_found" | "conflict" | "timeout" | "internal";

export interface RpcErrorShape {
  readonly code: RpcErrorCode;
  readonly message: string;
  readonly details?: unknown;
}

/** Minimal structural match for Standard Schema v1 (`zod`, `valibot`, `arktype`, etc.). */
export interface StandardSchemaV1<T = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    validate(
      value: unknown,
    ):
      | { readonly value: T; readonly issues?: undefined }
      | { readonly issues: readonly { readonly message: string }[] }
      | Promise<
          | { readonly value: T; readonly issues?: undefined }
          | { readonly issues: readonly { readonly message: string }[] }
        >;
  };
}

/** Accepts either a JSON Schema object or a Standard Schema v1 validator. */
export type RpcSchemaLike<T = unknown> = StandardSchemaV1<T> | Readonly<Record<string, unknown>>;

export interface RpcMethodContract<TInput = unknown, TOutput = unknown> {
  readonly input?: RpcSchemaLike<TInput>;
  readonly output?: RpcSchemaLike<TOutput>;
  readonly description?: string;
  readonly tags?: readonly string[];
}

export type RpcContract = Readonly<Record<string, RpcMethodContract>>;

export interface ExtensionRpcContext {
  readonly extensionId: string;
  readonly method: string;
  readonly callerId?: string;
  readonly signal: AbortSignal;
  invalidate(tags: readonly string[]): void;
}

export type ExtensionRpcHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  ctx: ExtensionRpcContext,
) => Promise<TOutput> | TOutput;

export type ExtensionRpcHandlers<C extends RpcContract = RpcContract> = {
  readonly [K in keyof C]: C[K] extends RpcMethodContract<infer TIn, infer TOut>
    ? ExtensionRpcHandler<TIn, TOut>
    : ExtensionRpcHandler;
};

export interface ExtensionRpcApi {
  register<C extends RpcContract>(contract: C, handlers: ExtensionRpcHandlers<C>): Disposable;
  call<TOutput = unknown>(method: string, input?: unknown): Promise<TOutput>;
  invalidate(tags: readonly string[]): void;
  invalidateAll(): void;
}

export interface ExtensionRealtimeApi {
  publish(channel: string, payload: unknown): void;
}

export interface ExtensionScheduleContext {
  readonly name: string;
  readonly scheduledAt: Date;
  readonly signal: AbortSignal;
}

export interface ExtensionScheduleHandle extends Disposable {
  readonly name: string;
  readonly cron: string;
  nextRunAt(): Date | null;
}

export interface ExtensionSchedulesApi {
  register(
    name: string,
    cron5: string,
    fn: (ctx: ExtensionScheduleContext) => Promise<void> | void,
  ): ExtensionScheduleHandle;
}

export interface ExtensionKvStore {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown, options?: { readonly ttlMs?: number }): void;
  delete(key: string): boolean;
  keys(prefix?: string): readonly string[];
}

export interface ExtensionMigration {
  readonly version: number;
  readonly name?: string;
  readonly sql: string | readonly string[];
}

export interface ExtensionStorageApi {
  readonly kv: ExtensionKvStore;
  migrate(db: SqliteDatabase, migrations: readonly (string | ExtensionMigration)[]): number;
  dir(): string;
}

export interface ExtensionServiceCallerContext {
  readonly callerId: string;
  readonly signal: AbortSignal;
}

export interface ExtensionServiceContract {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly methods: readonly string[];
}

export interface ExtensionServiceCallOptions {
  readonly timeoutMs?: number;
}

export interface ExtensionServicesApi {
  provide<T extends Record<string, (...args: never[]) => unknown>>(
    contract: ExtensionServiceContract | string,
    impl: T,
  ): Disposable;
  call<TOutput = unknown>(
    targetExtensionId: string,
    method: string,
    input?: unknown,
    options?: ExtensionServiceCallOptions,
  ): Promise<TOutput>;
}

export interface ExtensionResourceThread {
  readonly id: string;
  readonly parentId?: string;
  readonly title: string;
  readonly goal: string;
  readonly role: ThreadRole;
  readonly status: string;
  readonly cwd?: string;
  readonly topicId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExtensionResourceProject {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly summary?: string;
  readonly goal?: string;
  readonly updatedAt?: string;
}

export interface ExtensionResourceWikiNode {
  readonly path: string;
  readonly title?: string;
  readonly summary?: string;
  readonly raw?: string;
}

export interface ExtensionResourcePage {
  readonly id: string;
  readonly relPath: string;
  readonly title: string;
  readonly kind?: string;
  readonly status?: string;
  readonly body?: string;
  readonly updatedAt?: string;
}

export interface ExtensionResourceDesign {
  readonly id: string;
  readonly title: string;
  readonly status?: string;
  readonly updatedAt?: string;
}

export interface ExtensionResourceHost {
  readonly name: string;
  readonly connected: boolean;
  readonly providers: readonly string[];
  readonly kind?: string;
}

export interface ExtensionResourcesApi {
  readonly threads: {
    list(filter?: {
      readonly status?: string;
      readonly limit?: number;
    }): Promise<readonly ExtensionResourceThread[]>;
    get(id: string): Promise<ExtensionResourceThread | null>;
  };
  readonly projects: {
    list(): Promise<readonly ExtensionResourceProject[]>;
    get(id: string): Promise<ExtensionResourceProject | null>;
  };
  readonly wiki: {
    list(prefix?: string): Promise<readonly ExtensionResourceWikiNode[]>;
    read(wikiPath: string): Promise<ExtensionResourceWikiNode | null>;
  };
  readonly pages: {
    list(): Promise<readonly ExtensionResourcePage[]>;
    read(idOrPath: string): Promise<ExtensionResourcePage | null>;
  };
  readonly designs: {
    list(): Promise<readonly ExtensionResourceDesign[]>;
    read(id: string): Promise<ExtensionResourceDesign | null>;
  };
  readonly hosts: {
    list(): Promise<readonly ExtensionResourceHost[]>;
  };
  readonly files: {
    read(relPath: string): Promise<string>;
    write(relPath: string, content: string): Promise<void>;
    list(relDir?: string): Promise<readonly string[]>;
  };
}

export interface ExtensionAgentConfig {
  readonly systemInstructionsAppend?: string;
  readonly allowTools?: readonly string[];
  readonly denyTools?: readonly string[];
  readonly roles?: readonly ThreadRole[];
}

export interface ExtensionContributedMcpServer {
  readonly name: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly eagerTools?: readonly string[];
  readonly enabled?: boolean;
}

export interface ExtensionAgentsApi {
  configure(config: ExtensionAgentConfig): Disposable;
  contributeMcpServer(server: ExtensionContributedMcpServer): Disposable;
}

export interface ProviderEnvContribution {
  readonly key: string;
  readonly value: string;
  readonly providerId?: string;
  readonly description?: string;
}

export interface ProviderEnvHealthResult {
  readonly ok: boolean;
  readonly name: string;
  readonly message?: string;
  readonly detail?: string;
}

export interface ProviderEnvHealthCheck {
  readonly id: string;
  readonly label: string;
  readonly providerId?: string;
  check(): Promise<ProviderEnvHealthResult> | ProviderEnvHealthResult;
}

export interface ExtensionProvidersApi {
  contributeEnv(
    entries:
      | Readonly<Record<string, string>>
      | readonly ProviderEnvContribution[]
      | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>),
  ): Disposable;
  contributeEnvHealth(check: ProviderEnvHealthCheck): Disposable;
}

export interface ExtensionStatusApi {
  needsConfiguration(message?: string): void;
  ready(): void;
}

export interface ExtensionRouteCaller {
  readonly kind: "user" | "token" | "public" | "loopback";
  readonly id?: string;
}

export type ExtensionHostEvent =
  | { readonly type: "pages_updated" }
  | { readonly type: "designs_updated"; readonly designId?: string }
  | { readonly type: "inbox_updated" }
  | { readonly type: "attention_created"; readonly item: AttentionItem }
  | { readonly type: "attention_updated"; readonly item: AttentionItem }
  | { readonly type: "attention_resolved"; readonly item: AttentionItem }
  | { readonly type: "extension_updated"; readonly extensionId: string; readonly viewId?: string }
  | { readonly type: "extension_realtime"; readonly channel: string; readonly payload: unknown }
  | {
      readonly type: "extension_rpc_invalidated";
      readonly extensionId: string;
      readonly tags: readonly string[];
    }
  | { readonly type: string; readonly [key: string]: unknown };
