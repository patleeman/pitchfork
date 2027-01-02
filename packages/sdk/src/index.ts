/**
 * Public `@pitchfork/sdk` for third-party extension authors.
 * Self-contained with zero runtime or type dependencies on unpublished
 * workspace packages and zero `node:*` imports. Never exports daemon internals.
 */
export type {
  ActiveSegment,
  ApprovalId,
  AttentionAction,
  AttentionActionKind,
  AttentionId,
  AttentionItem,
  AttentionKind,
  AttentionOption,
  AttentionOptionStyle,
  AttentionResolution,
  AttentionSecretMeta,
  AttentionStatus,
  AttentionSource,
  BlobHash,
  CanonicalEvent,
  DecisionAnswer,
  DecisionModelHealth,
  DecisionModelProvider,
  DecisionModelProviderConfig,
  DecisionProviderCapabilities,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  Disposable,
  EntryId,
  ExecutionOptions,
  ExtensionActionFieldChoice,
  ExtensionActionFieldDef,
  ExtensionActionFieldKind,
  ExtensionActionResult,
  ExtensionAgentConfig,
  ExtensionAgentsApi,
  ExtensionAiCompleteRequest,
  ExtensionAiCompleteResponse,
  ExtensionAiService,
  ExtensionAiStatus,
  ExtensionAiTranscribeRequest,
  ExtensionAiTranscribeResponse,
  ExtensionAttentionApi,
  ExtensionAttentionCreateInput,
  ExtensionAttentionResolveInput,
  ExtensionCapability,
  ExtensionCliCommandOption,
  ExtensionCliCommandRegistration,
  ExtensionCliCommandSpec,
  ExtensionCommandDescriptor,
  ExtensionCommandResult,
  ExtensionContributedMcpServer,
  ExtensionContributions,
  ExtensionHookFailPolicy,
  ExtensionHookHealth,
  ExtensionHookOptions,
  ExtensionHostEvent,
  ExtensionKvStore,
  ExtensionKvViewPayload,
  ExtensionListDetailViewPayload,
  ExtensionManifest,
  ExtensionMarkdownViewPayload,
  ExtensionMigration,
  ExtensionNetApi,
  ExtensionNetFetchInit,
  ExtensionNetFetchResponse,
  ExtensionProvidersApi,
  ExtensionRealtimeApi,
  ExtensionResourceDesign,
  ExtensionResourceHost,
  ExtensionResourcePage,
  ExtensionResourceProject,
  ExtensionResourceThread,
  ExtensionResourceWikiNode,
  ExtensionResourcesApi,
  ExtensionRouteCaller,
  ExtensionRpcApi,
  ExtensionRpcContext,
  ExtensionRpcHandler,
  ExtensionRpcHandlers,
  ExtensionScheduleContext,
  ExtensionScheduleHandle,
  ExtensionSchedulesApi,
  ExtensionServiceCallerContext,
  ExtensionServiceCallOptions,
  ExtensionServiceContract,
  ExtensionServicesApi,
  ExtensionStatusApi,
  ExtensionStorageApi,
  ExtensionTableViewPayload,
  ExtensionThemePack,
  ExtensionThemeVariantTokens,
  ExtensionToolDescriptor,
  ExtensionViewActionDef,
  ExtensionViewDescriptor,
  ExtensionViewItem,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  HealthState,
  HealthStatus,
  HookName,
  HydrationContext,
  InstructionMode,
  InteractionRequestPayload,
  InteractionResponse,
  McpServerBinding,
  ModelInfo,
  OwnerId,
  PermissionMode,
  PitchforkExtensionManifest,
  PitchforkManifestContributes,
  ProposalId,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderEnvContribution,
  ProviderEnvHealthCheck,
  ProviderEnvHealthResult,
  QuotaSnapshot,
  QuotaWindow,
  RecoveryHintKind,
  RpcContract,
  RpcErrorCode,
  RpcErrorShape,
  RpcMethodContract,
  RpcSchemaLike,
  SegmentConfig,
  SegmentId,
  SegmentRecord,
  SegmentSealReason,
  SegmentStatus,
  SettingFieldSchema,
  SettingFieldType,
  SkillDescriptor,
  SqliteDatabase,
  SqliteInputValue,
  SqliteStatement,
  SqliteStatementResult,
  StandardSchemaV1,
  SteerInput,
  SteerMode,
  StopIntent,
  ThreadId,
  ThreadRole,
  TokenUsage,
  TurnInput,
  TurnTerminalStatus,
} from "./types.js";

import { assertValidProviderAdapter, defineProvider, PROVIDER_ID_RE } from "./provider-core.js";
import type {
  DecisionModelProvider,
  ExtensionActionResult,
  ExtensionAgentsApi,
  ExtensionAiService,
  ExtensionAttentionApi,
  ExtensionCliCommandRegistration,
  ExtensionCliCommandSpec,
  ExtensionCommandDescriptor,
  ExtensionCommandResult,
  ExtensionHookOptions,
  ExtensionHostEvent,
  ExtensionNetApi,
  ExtensionProvidersApi,
  ExtensionRealtimeApi,
  ExtensionResourcesApi,
  ExtensionRouteCaller,
  ExtensionRpcApi,
  ExtensionSchedulesApi,
  ExtensionServiceContract,
  ExtensionServicesApi,
  ExtensionStatusApi,
  ExtensionStorageApi,
  ExtensionViewDescriptor,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  HookName,
  ProviderAdapter,
  RpcContract,
  RpcErrorCode,
  SettingFieldSchema,
  SqliteDatabase,
} from "./types.js";

export { assertValidProviderAdapter, defineProvider, PROVIDER_ID_RE };

const RPC_ERROR_BRAND = Symbol.for("pitchfork.rpcError");
const VALID_RPC_ERROR_CODES = new Set<RpcErrorCode>([
  "invalid",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "timeout",
  "internal",
]);

/** Typed RPC refusal/error thrown by extension RPC handlers and returned over the wire. */
export class RpcError extends Error {
  readonly [RPC_ERROR_BRAND] = true;
  readonly code: RpcErrorCode;
  readonly details?: unknown;

  constructor(code: RpcErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  toJSON(): { code: RpcErrorCode; message: string; details?: unknown } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

/** Cross-package / cross-realm guard matching `RpcError` across SDK and host runtime. */
export function isRpcError(err: unknown): err is {
  readonly name: "RpcError";
  readonly code: RpcErrorCode;
  readonly message: string;
  readonly details?: unknown;
} {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<PropertyKey, unknown>;
  const code = rec["code"];
  if (typeof code !== "string" || !VALID_RPC_ERROR_CODES.has(code as RpcErrorCode)) return false;
  if (typeof rec["message"] !== "string") return false;
  return rec[RPC_ERROR_BRAND] === true || rec["name"] === "RpcError";
}

/**
 * Computes the canonical namespaced MCP tool name for an external extension.
 * Prevents collisions and hijacking of built-in Pitchfork core tools.
 */
export function formatNamespacedToolName(extensionId: string, toolName: string): string {
  const cleanExt = extensionId.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const cleanTool = toolName.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const prefix = `ext_${cleanExt}_`;
  return cleanTool.startsWith(prefix) ? cleanTool : `${prefix}${cleanTool}`;
}

/**
 * Author-facing `ExtensionApi` (capability-scoped subset of the daemon host's API).
 * Intentionally excludes daemon internals (`runtime`, token minting, global registries).
 */
export interface ExtensionApi {
  readonly extensionId: string;
  readonly dataDir: string;
  readonly signal?: AbortSignal;
  readonly settings: {
    define(fields: readonly SettingFieldSchema[], description?: string): void;
    get<T extends object = Record<string, unknown>>(): T;
    update<T extends object = Record<string, unknown>>(patch: Partial<T>): T;
    onChange(listener: (next: Record<string, unknown>) => void): () => void;
  };
  readonly attention: ExtensionAttentionApi;
  readonly status?: ExtensionStatusApi;
  readonly storage?: ExtensionStorageApi;
  readonly rpc?: ExtensionRpcApi;
  readonly realtime?: ExtensionRealtimeApi;
  readonly schedules?: ExtensionSchedulesApi;
  readonly services?: ExtensionServicesApi;
  readonly resources?: ExtensionResourcesApi;
  readonly agents?: ExtensionAgentsApi;
  readonly providers?: ExtensionProvidersApi;
  openSqlite(name?: string): SqliteDatabase;
  effect?(setup: () => void | (() => void) | Promise<void | (() => void)>): void;
  onInstall?(listener: () => Promise<void> | void): void;
  onDispose?(listener: () => Promise<void> | void): void;
  registerTool(
    def: {
      readonly name: string;
      readonly description: string;
      readonly supervisorOnly: boolean;
      readonly inputSchema?: Record<string, unknown>;
    },
    handler: (...args: never[]) => unknown,
  ): void;
  unregisterTool(name: string): void;
  registerView(
    descriptor: ExtensionViewDescriptor,
    render: () => Promise<ExtensionViewPayload> | ExtensionViewPayload,
  ): void;
  registerAction(
    actionId: string,
    handler: (
      payload: Record<string, unknown>,
    ) => Promise<ExtensionActionResult> | ExtensionActionResult,
  ): void;
  registerCommand(
    descriptor: ExtensionCommandDescriptor,
    handler: (args: readonly string[]) => Promise<ExtensionCommandResult> | ExtensionCommandResult,
  ): void;
  registerPanel(descriptor: ExtensionWebPanelDescriptor): void;
  registerCliCommand(spec: ExtensionCliCommandSpec): void;
  registerService(service: { start(): Promise<void> | void; stop(): Promise<void> | void }): void;
  registerRoute(route: {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly public?: boolean;
    readonly handler: (req: {
      readonly method: string;
      readonly subPath: string;
      readonly query: URLSearchParams;
      readonly body: Record<string, unknown>;
      readonly headers: Readonly<Record<string, string | string[] | undefined>>;
      readonly caller?: ExtensionRouteCaller;
    }) => unknown;
  }): void;
  registerProvider(adapter: ProviderAdapter): void;
  unregisterProvider(id: string): void;
  registerDecisionProvider(provider: DecisionModelProvider): { dispose: () => void };
  readonly ai?: {
    register(service: ExtensionAiService): { dispose: () => void };
    unregister(id: string): void;
  };
  readonly net?: ExtensionNetApi;
  onHook(
    hook: HookName,
    handler: (ctx: unknown) => unknown,
    options?: ExtensionHookOptions,
  ): () => void;
  recheckHook(hook: "turn.before_dispatch"): void;
  onEvent(listener: (event: ExtensionHostEvent) => void): () => void;
  emitUpdate(viewId?: string): void;
}

export const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface ExtensionDefinition {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  setup(api: ExtensionApi): Promise<void> | void;
}

export function defineExtension(def: ExtensionDefinition): ExtensionDefinition {
  if (!EXTENSION_ID_RE.test(def.id)) {
    throw new Error(`Invalid extension id '${def.id}' (must be lowercase alphanumeric/kebab)`);
  }
  if (typeof def.setup !== "function") throw new Error("Extension setup must be a function");
  return {
    id: def.id,
    name: def.name,
    version: def.version,
    description: def.description,
    setup: (api) => def.setup(api as unknown as ExtensionApi),
  };
}

export function defineCommand(spec: ExtensionCliCommandSpec): ExtensionCliCommandRegistration {
  if (!spec.name || /\s/.test(spec.name)) throw new Error(`Invalid command name '${spec.name}'`);
  const handler = async (args: readonly string[]): Promise<ExtensionCommandResult> => {
    if (args.includes("--help") || args.includes("-h")) {
      return { ok: true, output: `${spec.name} ${spec.usage ?? ""}\n${spec.description}`.trim() };
    }
    return spec.run(args);
  };
  return {
    descriptor: {
      name: spec.name,
      description: spec.description,
      ...(spec.usage ? { usage: spec.usage } : {}),
    },
    handler,
    spec,
  };
}

export function defineDecisionProvider(provider: DecisionModelProvider): DecisionModelProvider {
  if (
    !provider.id ||
    typeof provider.decide !== "function" ||
    typeof provider.health !== "function"
  ) {
    throw new Error(`Invalid DecisionModelProvider '${provider.id ?? "?"}'`);
  }
  return provider;
}

export function defineRpcContract<T extends RpcContract | object>(contract: T): T {
  return contract;
}

export function defineService<T extends ExtensionServiceContract>(contract: T): T {
  if (!contract.name || !Array.isArray(contract.methods) || contract.methods.length === 0) {
    throw new Error(`Invalid ExtensionServiceContract '${contract?.name ?? "?"}'`);
  }
  return contract;
}
