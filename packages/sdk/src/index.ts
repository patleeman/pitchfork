/**
 * Public `@pitchfork/sdk` for third-party extension authors.
 * Re-exports the stable contracts from `@pitchfork/core` and adds tiny
 * authoring helpers. Never exports daemon internals.
 */
export type {
  ActiveSegment,
  AttentionItem,
  AttentionKind,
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
  ExtensionActionFieldDef,
  ExtensionActionFieldKind,
  ExtensionActionResult,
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
  ExtensionKvViewPayload,
  ExtensionListDetailViewPayload,
  ExtensionManifest,
  ExtensionMarkdownViewPayload,
  ExtensionTableViewPayload,
  ExtensionToolDescriptor,
  ExtensionViewActionDef,
  ExtensionViewDescriptor,
  ExtensionViewItem,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  PitchforkExtensionManifest,
  PitchforkManifestContributes,
  ProviderAdapter,
  ProviderCapabilities,
  QuotaSnapshot,
  SegmentConfig,
  SegmentRecord,
  SettingFieldSchema,
  SteerInput,
  StopIntent,
  TurnInput,
  TurnTerminalStatus,
} from "@pitchfork/core";

import {
  assertValidProviderAdapter,
  type DecisionModelProvider,
  type ExtensionActionResult,
  type ExtensionAttentionApi,
  type ExtensionCliCommandRegistration,
  type ExtensionCliCommandSpec,
  type ExtensionCommandDescriptor,
  type ExtensionCommandResult,
  type ExtensionViewDescriptor,
  type ExtensionViewPayload,
  type ExtensionWebPanelDescriptor,
  type ProviderAdapter,
  PROVIDER_ID_RE,
  type SettingFieldSchema,
} from "@pitchfork/core";

export { assertValidProviderAdapter, PROVIDER_ID_RE };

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
  openSqlite(name?: string): import("node:sqlite").DatabaseSync;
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
  onHook(hook: string, handler: (ctx: unknown) => unknown): () => void;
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

export function defineProvider(adapter: ProviderAdapter): ProviderAdapter {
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
