/**
 * Public `@pitchfork/sdk` for third-party extension authors.
 * Self-contained with zero runtime or type dependencies on unpublished
 * workspace packages. Never exports daemon internals.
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
  AttentionSource,
  AttentionStatus,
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
  ExtensionContributions,
  ExtensionHookFailPolicy,
  ExtensionHookHealth,
  ExtensionHookOptions,
  ExtensionKvViewPayload,
  ExtensionListDetailViewPayload,
  ExtensionManifest,
  ExtensionMarkdownViewPayload,
  ExtensionNetApi,
  ExtensionNetFetchInit,
  ExtensionNetFetchResponse,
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
  QuotaSnapshot,
  QuotaWindow,
  RecoveryHintKind,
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
  SteerInput,
  SteerMode,
  StopIntent,
  ThreadId,
  ThreadRole,
  TokenUsage,
  TurnInput,
  TurnTerminalStatus,
} from "./types.js";

import type {
  DecisionModelProvider,
  ExtensionActionResult,
  ExtensionAiService,
  ExtensionAttentionApi,
  ExtensionCliCommandRegistration,
  ExtensionCliCommandSpec,
  ExtensionCommandDescriptor,
  ExtensionCommandResult,
  ExtensionHookOptions,
  ExtensionNetApi,
  ExtensionViewDescriptor,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  HookName,
  ProviderAdapter,
  SettingFieldSchema,
  SqliteDatabase,
} from "./types.js";

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

const REQUIRED_PROVIDER_ADAPTER_METHODS = [
  "id",
  "capabilities",
  "health",
  "listModels",
  "startSegment",
  "resumeSegment",
  "sendTurn",
  "steerTurn",
  "resolveInteraction",
  "stopSegment",
] as const;

/** Shared contract check for `defineProvider` and provider extension authors. */
export function assertValidProviderAdapter(adapter: ProviderAdapter, context?: string): string {
  const prefix = context ? `${context}: ` : "";
  if (!adapter || typeof adapter !== "object") {
    throw new Error(`${prefix}Invalid ProviderAdapter: expected an object`);
  }
  const rec = adapter as unknown as Record<string, unknown>;
  for (const method of REQUIRED_PROVIDER_ADAPTER_METHODS) {
    if (typeof rec[method] !== "function") {
      throw new Error(`${prefix}Invalid ProviderAdapter: missing required method '${method}'`);
    }
  }
  const id = adapter.id();
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id)) {
    throw new Error(`${prefix}Invalid ProviderAdapter id '${String(id)}'`);
  }
  return id;
}

/**
 * Author-facing `ExtensionApi` (capability-scoped subset of the daemon host's API).
 * Intentionally excludes daemon internals (`runtime`, token minting, global registries).
 */
export interface ExtensionApi {
  readonly extensionId: string;
  readonly dataDir: string;
  readonly settings: {
    define(fields: readonly SettingFieldSchema[], description?: string): void;
    get<T extends object = Record<string, unknown>>(): T;
    update<T extends object = Record<string, unknown>>(patch: Partial<T>): T;
    onChange(listener: (next: Record<string, unknown>) => void): () => void;
  };
  readonly attention: ExtensionAttentionApi;
  openSqlite(name?: string): SqliteDatabase;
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
    readonly handler: (req: unknown) => unknown;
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
  onEvent(listener: (event: unknown) => void): () => void;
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

export function defineProvider<T extends ProviderAdapter>(adapter: T): T {
  assertValidProviderAdapter(adapter);
  return adapter;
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

export function defineRpcContract<T extends object>(contract: T): T {
  return contract;
}
