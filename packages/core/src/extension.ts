/**
 * Client-agnostic Extension Protocol shared across:
 * - `fkd` daemon host (loads built-in + user extensions),
 * - CLI (`fk ext ...`, `fk <command> ...`),
 * - Terminal client (`apps/rex` / `fk-rex`),
 * - Stdio RPC (`fk --mode rpc`), and
 * - Desktop and Mobile clients.
 *
 * Extensions declare structured `views`, `actions`, `commands`, and MCP `tools` on the
 * daemon rather than coupling to a single UI toolkit.
 */
import type {
  AttentionAction,
  AttentionItem,
  AttentionKind,
  AttentionOption,
  AttentionStatus,
} from "./attention.js";
import type { SettingFieldSchema } from "./settings.js";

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

export interface ExtensionReloadResult {
  readonly loaded: readonly string[];
  readonly unloaded: readonly string[];
  readonly errors: readonly { readonly entry: string; readonly error: string }[];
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

export interface ExtensionInboxItem {
  readonly id: string;
  readonly extensionId: string;
  readonly severity: "urgent" | "warn" | "info";
  readonly category: string;
  readonly title: string;
  readonly body: string;
  readonly refId?: string;
  readonly refIds?: readonly string[];
  readonly timestamp?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly actions?: readonly ExtensionViewActionDef[];
}

/** Canonical capability identifiers declared in `pitchfork.json` (Extension System v1 §8). */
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
  | "secrets:request";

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

// ---------------------------------------------------------------------------
// Phase 1: Unified Tier-B CSP & `pf-panel-rpc/v1` postMessage bridge protocol
// ---------------------------------------------------------------------------

/** Shared zero-network CSP directive set for Tier-B sandboxed extension panels. */
export const STRICT_PANEL_CSP_DIRECTIVES =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

/** CSP for opaque-origin `srcDoc` Tier-B iframes (strictly `connect-src 'none'`). */
export const STRICT_PANEL_CSP = STRICT_PANEL_CSP_DIRECTIVES;

/** HTTP response CSP header for Tier-B panel asset routes (adds `frame-ancestors 'self'`). */
export const PANEL_HTTP_CSP = `${STRICT_PANEL_CSP_DIRECTIVES} frame-ancestors 'self'`;

/** Strict CSP header for served extension SVG icon assets. */
export const ICON_ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export const PANEL_RPC_PROTOCOL = "pf-panel-rpc/v1" as const;
export const PANEL_RPC_MAX_BYTES = 256 * 1024;
export const PANEL_RPC_METHODS = [
  "view.get",
  "action.invoke",
  "route.fetch",
  "nav.openFallbackView",
  "nav.openExternalUrl",
  "theme.get",
] as const;
export type PanelRpcMethod = (typeof PANEL_RPC_METHODS)[number];
export type PanelRpcEventName = "theme" | "update" | "visibility";

export interface PanelRpcRequestMessage {
  readonly protocol: typeof PANEL_RPC_PROTOCOL;
  readonly nonce: string;
  readonly id: string;
  readonly method: PanelRpcMethod;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type PanelRpcResponseMessage =
  | {
      readonly protocol: typeof PANEL_RPC_PROTOCOL;
      readonly nonce: string;
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly protocol: typeof PANEL_RPC_PROTOCOL;
      readonly nonce: string;
      readonly id: string;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

export interface PanelRpcEventMessage {
  readonly protocol: typeof PANEL_RPC_PROTOCOL;
  readonly nonce: string;
  readonly event: PanelRpcEventName;
  readonly data: unknown;
}

// ---------------------------------------------------------------------------
// Phase 1: Hook Fault Isolation, Circuit Breakers, AI, Outbound Net, Themes
// ---------------------------------------------------------------------------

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

export interface ExtensionAiServiceDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly capabilities: {
    readonly complete: boolean;
    readonly transcribe: boolean;
    readonly status: boolean;
  };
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

export interface ExtensionIconDescriptor {
  readonly name: string;
  readonly url: string;
}
