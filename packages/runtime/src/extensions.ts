import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
  AttentionItem,
  DecisionModelProvider,
  DecisionModelProviderConfig,
  DecisionRequest,
  Disposable,
  ExtensionActionResult,
  ExtensionAgentConfig,
  ExtensionAgentsApi,
  ExtensionAiCompleteRequest,
  ExtensionAiCompleteResponse,
  ExtensionAiService,
  ExtensionAiServiceDescriptor,
  ExtensionAiStatus,
  ExtensionAiTranscribeRequest,
  ExtensionAiTranscribeResponse,
  ExtensionAttentionApi,
  ExtensionAttentionCreateInput,
  ExtensionAttentionResolveInput,
  ExtensionCliCommandSpec,
  ExtensionCommandDescriptor,
  ExtensionCommandResult,
  ExtensionContributedMcpServer,
  ExtensionContributions,
  ExtensionHookHealth,
  ExtensionHookOptions,
  ExtensionIconDescriptor,
  ExtensionManifest,
  ExtensionNetApi,
  ExtensionProvidersApi,
  ExtensionRealtimeApi,
  ExtensionReloadResult,
  ExtensionResourceDesign,
  ExtensionResourceHost,
  ExtensionResourcePage,
  ExtensionResourceProject,
  ExtensionResourceThread,
  ExtensionResourceWikiNode,
  ExtensionResourcesApi,
  ExtensionRouteCaller,
  ExtensionRpcApi,
  ExtensionRpcHandlers,
  ExtensionScheduleContext,
  ExtensionScheduleHandle,
  ExtensionScheduleInfo,
  ExtensionSchedulesApi,
  ExtensionServiceCallOptions,
  ExtensionServiceContract,
  ExtensionServicesApi,
  ExtensionStatusApi,
  ExtensionStorageApi,
  ExtensionThemePack,
  ExtensionToolDescriptor,
  ExtensionViewDescriptor,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  ProviderAdapter,
  ProviderEnvContribution,
  ProviderEnvHealthCheck,
  ProviderEnvHealthResult,
  RpcContract,
  RpcMethodContract,
  SettingFieldSchema,
  SettingsBackend,
  TasksSummary,
  ThreadId,
  ThreadStatus,
} from "@pitchfork/core";
import {
  assertValidProviderAdapter,
  formatNamespacedToolName,
  isRpcError,
  nextCronTime,
  normalizeAttentionOptions,
  parseCronExpression,
  RpcError,
} from "@pitchfork/core";
import { DecisionProviderRegistry } from "./decision-providers.js";
import type { PitchforkRuntime, RuntimeEventListener } from "./engine.js";
import { type ValidatedSkillFile, validateConfigAgainstSchema } from "./extension-assets.js";
import {
  canonicalizeCapability,
  type ExtensionRegistryEntry,
  isValidExtensionId,
  loadManifestExtensionDir,
  readRegistryFromDir,
  resolveWithinExtensionDir,
  validateRelativeExtensionPath,
} from "./extension-manifest.js";
import {
  createSafeOutboundFetch,
  type McpRedirectProbeFn,
  type OutboundLookupFn,
  validateContributedMcpServerUrl,
  validateContributedMcpServerUrlAsync,
} from "./extension-net.js";
import {
  ensureContainedDirectory,
  ExtensionSecretStore,
  listScopedResourceDir,
  loadScheduleState,
  openExtensionKvStore,
  readScopedResourceFile,
  runSqliteMigrations,
  saveScheduleState,
  validateRpcValue,
  writeScopedResourceFile,
} from "./extension-phase3.js";
import { type HookHandler, type HookName, runWithTimeout } from "./hooks.js";
import type { ExternalMcpToolHandler, McpToolDefinition, PitchforkMcpServer } from "./mcp.js";
import { isCoreToolName } from "./mcp.js";
import type { ThreadTokenClaims } from "./tokens.js";

/**
 * Compatibility capability grant for unmanifested legacy files ONLY when a caller
 * explicitly passes `{ allowLegacyUnmanifested: true }` to `loadFromDirectory()`.
 * Never grants `routes:public`, raw `runtime`, token helpers, global registries, or `settings.backend`.
 */
const LEGACY_UNMANIFESTED_COMPAT_CAPS: readonly string[] = [
  "tools:mcp",
  "ui:web-panel",
  "ui:slots",
  "routes:private",
];

function cloneAndFreezeValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value as object)) {
    return seen.get(value as object) as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value as object, out);
    for (let i = 0; i < value.length; i++) {
      out[i] = cloneAndFreezeValue(value[i], seen);
    }
    return Object.freeze(out) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(value as object, out);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = cloneAndFreezeValue((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(out) as T;
}

const SQLITE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UNTRUSTED_FORBIDDEN_ATTENTION_FIELDS = [
  "approvalId",
  "legacyRef",
  "threadId",
  "segmentId",
] as const;
const UNTRUSTED_FORBIDDEN_RESOLVE_STATUSES = new Set(["approved", "denied", "fulfilled"]);

export interface ExtensionServiceHandle {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
}

export interface ExtensionRouteRequest {
  readonly method: string;
  readonly subPath: string;
  readonly query: URLSearchParams;
  readonly body: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly caller?: ExtensionRouteCaller;
}

export interface ExtensionRouteResponse {
  readonly status?: number;
  readonly body?: unknown;
  /** Optional raw string/Buffer body + Content-Type for HTML, CSS, JS, or binary extension endpoints. */
  readonly rawBody?: string | Buffer;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type ExtensionTasksSummaryProvider = () => TasksSummary;

export type ExtensionRouteHandler = (
  req: ExtensionRouteRequest,
) => Promise<ExtensionRouteResponse> | ExtensionRouteResponse;

export interface ExtensionRouteRegistration {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly public?: boolean;
  readonly handler: ExtensionRouteHandler;
}

export interface ExtensionSettingsApi {
  /** Registers typed schema metadata + defaults for this extension inside `<dataDir>/settings.json`. */
  define(fields: readonly SettingFieldSchema[], description?: string): void;
  /** Reads this extension's resolved settings (user overrides merged over schema defaults). */
  get<T extends object = Record<string, unknown>>(): T;
  /** Persists validated partial overrides into `<dataDir>/settings.json` under `extensions.<id>`. */
  update<T extends object = Record<string, unknown>>(patch: Partial<T>): T;
  /** Runs whenever this extension's section changes (via CLI, TUI, MCP, or external editor save). */
  onChange(listener: (next: Record<string, unknown>) => void): () => void;
  /** Full single-file settings backend (available ONLY to trusted built-in extensions). */
  readonly backend?: SettingsBackend;
}

export interface ExtensionApi {
  readonly extensionId: string;
  readonly runtime: PitchforkRuntime;
  readonly dataDir: string;
  readonly signal: AbortSignal;
  /** `api.attention` helper (requires `attention:write` for sandboxed/external extensions). */
  readonly attention: ExtensionAttentionApi;
  /** Single-file rich settings API backed by `<dataDir>/settings.json` (plus mode `0600` secrets). */
  readonly settings: ExtensionSettingsApi;
  readonly status: ExtensionStatusApi;
  readonly storage: ExtensionStorageApi;
  readonly rpc: ExtensionRpcApi;
  readonly realtime: ExtensionRealtimeApi;
  readonly schedules: ExtensionSchedulesApi;
  readonly services: ExtensionServicesApi;
  readonly resources: ExtensionResourcesApi;
  readonly agents: ExtensionAgentsApi;
  readonly providers: ExtensionProvidersApi;
  effect(setup: () => void | (() => void) | Promise<void | (() => void)>): void;
  onInstall(listener: () => Promise<void> | void): void;
  onDispose(listener: () => Promise<void> | void): void;
  /** Live daemon socket path (if bound) so trusted built-in scripts/tools can reach `fkd`. */
  getSocketPath(): string | undefined;
  /** Live daemon MCP endpoint URL (trusted built-in extensions only). */
  getMcpUrl(): string;
  /** Opens (or returns) this extension's isolated SQLite WAL database under `<dataDir>/ext/<id>.db`. */
  openSqlite(name?: string): DatabaseSync;
  /** Mints a short-lived capability-scoped MCP bearer token (trusted built-in extensions only). */
  issueEphemeralToken(claims: ThreadTokenClaims): string;
  revokeToken(token: string): void;
  registerTool(def: McpToolDefinition, handler: ExternalMcpToolHandler): void;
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
  registerService(service: ExtensionServiceHandle): void;
  registerRoute(route: ExtensionRouteRegistration): void;
  registerProvider(adapter: ProviderAdapter): void;
  unregisterProvider(id: string): void;
  readonly decisionProviders: DecisionProviderRegistry;
  registerDecisionProvider(provider: DecisionModelProvider): { dispose: () => void };
  readonly ai: {
    register(service: ExtensionAiService): { dispose: () => void };
    unregister(id: string): void;
  };
  readonly net: ExtensionNetApi;
  registerTasksSummaryProvider?(provider: ExtensionTasksSummaryProvider): void;
  onHook<K extends HookName>(
    hook: K,
    handler: HookHandler<K>,
    options?: ExtensionHookOptions,
  ): () => void;
  recheckHook(hook: "turn.before_dispatch"): void;
  onEvent(listener: RuntimeEventListener): () => void;
  emitUpdate(viewId?: string): void;
}

export interface PitchforkExtension {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  setup(api: ExtensionApi): Promise<void> | void;
}

export interface ExtensionRegisterOptions {
  readonly source?: "builtin" | "user";
  /** Only explicitly trusted built-in extensions may bypass capability checks and receive daemon internals. */
  readonly trusted?: boolean;
  /** Canonical extension directory used to contain runtime panel asset paths. */
  readonly extensionDir?: string;
  /** Declared capabilities (missing/undefined on untrusted/user extensions defaults to `[]`). */
  readonly capabilities?: readonly string[];
  /** Optional validated JSON Schema from `pitchfork.json` for extension settings. */
  readonly configSchema?: Readonly<Record<string, unknown>>;
  /** Pre-validated bundled skill files materialized into an isolated staging root (no sibling exposure). */
  readonly bundledSkillFiles?: readonly ValidatedSkillFile[];
  /** Pre-validated immutable SVG icon buffers (`name -> Buffer`) from `manifest.icons`. */
  readonly bundledIcons?: ReadonlyMap<string, Buffer>;
  /** Pre-validated theme packs from `manifest.themes`. */
  readonly bundledThemes?: readonly ExtensionThemePack[];
}

export interface LoadFromDirectoryOptions {
  /**
   * Explicitly allow loading unmanifested `.mjs`/`.js` files or dirs lacking `pitchfork.json`.
   * Defaults to `false` (fail-closed). Even when `true`, `routes:public` is never auto-granted.
   */
  readonly allowLegacyUnmanifested?: boolean;
}

interface LoadedExtensionRecord {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly ext: PitchforkExtension;
  readonly registerOptions?: ExtensionRegisterOptions;
  readonly source: "builtin" | "user";
  readonly instanceToken: symbol;
  disposed: boolean;
  readonly views: Map<
    string,
    {
      readonly descriptor: ExtensionViewDescriptor;
      readonly render: () => Promise<ExtensionViewPayload> | ExtensionViewPayload;
    }
  >;
  readonly actions: Map<
    string,
    (payload: Record<string, unknown>) => Promise<ExtensionActionResult> | ExtensionActionResult
  >;
  readonly commands: Map<
    string,
    {
      readonly descriptor: ExtensionCommandDescriptor;
      readonly handler: (
        args: readonly string[],
      ) => Promise<ExtensionCommandResult> | ExtensionCommandResult;
    }
  >;
  readonly tools: ExtensionToolDescriptor[];
  readonly services: ExtensionServiceHandle[];
  readonly routes: ExtensionRouteRegistration[];
  readonly panels: ExtensionWebPanelDescriptor[];
  readonly cliCommands: ExtensionCliCommandSpec[];
  tasksSummaryProvider?: ExtensionTasksSummaryProvider;
  readonly unsubscribers: (() => void)[];
  readonly databases: DatabaseSync[];
  readonly decisionProviders: DecisionModelProvider[];
  readonly providerAdapters: ProviderAdapter[];
  readonly aiServices: Map<string, ExtensionAiService>;
  readonly bundledSkillDir?: string;
  readonly bundledIcons: ReadonlyMap<string, Buffer>;
  readonly bundledThemes: readonly ExtensionThemePack[];
  readonly abortController: AbortController;
  readonly disposeListeners: (() => Promise<void> | void)[];
  readonly installListeners: (() => Promise<void> | void)[];
  readonly rpcHandlers: Map<
    string,
    {
      readonly contract: RpcMethodContract;
      readonly handler: (
        input: unknown,
        ctx: {
          readonly extensionId: string;
          readonly method: string;
          readonly callerId?: string;
          readonly signal: AbortSignal;
          invalidate(tags: readonly string[]): void;
        },
      ) => Promise<unknown> | unknown;
    }
  >;
  readonly toolNameMap: Map<string, string>;
  readonly providedServices: Map<
    string,
    {
      readonly contract?: ExtensionServiceContract;
      readonly allowedMethods: ReadonlySet<string>;
      readonly impl: Record<string, (...args: never[]) => unknown>;
    }
  >;
  readonly schedules: Map<
    string,
    {
      readonly name: string;
      readonly cron: string;
      readonly fn: (ctx: ExtensionScheduleContext) => Promise<void> | void;
      timer: NodeJS.Timeout | null;
      nextRunAt: Date | null;
      lastRunAt: string | null;
      running: boolean;
      consecutiveFailures: number;
      tripped: boolean;
      lastError: string | null;
      activeRunController: AbortController | null;
    }
  >;
  readonly agentConfigs: ExtensionAgentConfig[];
  readonly contributedMcpServers: ExtensionContributedMcpServer[];
  readonly envProviders: (
    | Readonly<Record<string, string>>
    | readonly ProviderEnvContribution[]
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
  )[];
  readonly envHealthChecks: Map<string, ProviderEnvHealthCheck>;
  readonly closeCallbacks: (() => void)[];
  needsConfigurationMessage: string | null;
}

export interface ExtensionResourceBackend {
  readonly listProjects?: () => Promise<readonly ExtensionResourceProject[]>;
  readonly getProject?: (id: string) => Promise<ExtensionResourceProject | null>;
  readonly listPages?: () => Promise<readonly ExtensionResourcePage[]>;
  readonly readPage?: (idOrPath: string) => Promise<ExtensionResourcePage | null>;
  readonly listDesigns?: () => Promise<readonly ExtensionResourceDesign[]>;
  readonly readDesign?: (id: string) => Promise<ExtensionResourceDesign | null>;
  readonly listHosts?: () => Promise<readonly ExtensionResourceHost[]>;
  readonly filesRoot?: string;
}

const SERVICE_CALL_STACK = new AsyncLocalStorage<readonly string[]>();
const DEFAULT_SERVICE_CALL_TIMEOUT_MS = 30_000;
const MAX_SERVICE_CALL_TIMEOUT_MS = 30_000;
const MAX_SCHEDULE_TIMEOUT_MS = 5 * 60_000;
const SCHEDULE_CIRCUIT_BREAKER_THRESHOLD = 5;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface ExtensionHostOptions {
  readonly runtime: PitchforkRuntime;
  readonly mcp: PitchforkMcpServer;
  readonly dataDir: string;
  readonly settings?: SettingsBackend;
  readonly getSocketPath?: () => string | undefined;
  readonly outboundFetch?: ExtensionNetApi["fetch"];
  readonly resources?: ExtensionResourceBackend;
}

/**
 * Daemon-side Extension Host.
 * Loads built-in and user extensions (`<dataDir>/extensions/`), wires MCP tools,
 * declarative client-agnostic views, actions, commands, HTTP routes, and background services.
 */
export class ExtensionHost {
  readonly #runtime: PitchforkRuntime;
  readonly #mcp: PitchforkMcpServer;
  readonly #dataDir: string;
  readonly #settings?: SettingsBackend;
  readonly #getSocketPath: () => string | undefined;
  readonly #outboundFetch: ExtensionNetApi["fetch"];
  readonly #resources?: ExtensionResourceBackend;
  readonly #loaded = new Map<string, LoadedExtensionRecord>();
  readonly #pendingRegistrations = new Set<string>();
  readonly decisionProviders = new DecisionProviderRegistry();
  #servicesStarted = false;
  #reloadCounter = 0;

  constructor(options: ExtensionHostOptions) {
    this.#runtime = options.runtime;
    this.#mcp = options.mcp;
    this.#dataDir = path.resolve(options.dataDir);
    if (options.settings) this.#settings = options.settings;
    this.#getSocketPath = options.getSocketPath ?? (() => undefined);
    this.#outboundFetch = options.outboundFetch ?? createSafeOutboundFetch();
    if (options.resources) this.#resources = options.resources;
    this.#runtime.setExtensionSkillDirsProvider(() => this.getBundledSkillDirs());
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  has(id: string): boolean {
    return this.#loaded.has(id) || this.#pendingRegistrations.has(id);
  }

  getSource(id: string): "builtin" | "user" | undefined {
    return this.#loaded.get(id)?.source;
  }

  getLoadedDefinition(
    id: string,
  ):
    | { readonly extension: PitchforkExtension; readonly options?: ExtensionRegisterOptions }
    | undefined {
    const rec = this.#loaded.get(id);
    if (!rec) return undefined;
    return {
      extension: rec.ext,
      ...(rec.registerOptions !== undefined ? { options: rec.registerOptions } : {}),
    };
  }

  async #teardownRecord(
    rec: LoadedExtensionRecord,
    opts?: { stopServices?: boolean },
  ): Promise<void> {
    // Revoke retained API closures and abort active signals immediately before awaitable teardown.
    rec.disposed = true;
    rec.abortController.abort();
    for (const sched of rec.schedules.values()) {
      if (sched.timer) {
        clearTimeout(sched.timer);
        sched.timer = null;
      }
      sched.activeRunController?.abort();
    }
    rec.schedules.clear();
    // Run author `onDispose` / `effect` cleanup handlers in strict LIFO order.
    const disposeHandlers = rec.disposeListeners.splice(0).reverse();
    for (const fn of disposeHandlers) {
      try {
        await fn();
      } catch (err) {
        console.warn(
          `[extensions] onDispose error in '${rec.id}':`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    if (opts?.stopServices !== false) {
      for (const svc of rec.services) {
        try {
          await svc.stop();
        } catch {
          // ignore shutdown errors
        }
      }
    }
    for (const unsub of rec.unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    for (const tool of rec.tools) {
      this.#mcp.unregisterTool(tool.name);
    }
    for (const dp of rec.decisionProviders) {
      this.decisionProviders.unregisterInstance(dp);
    }
    for (const adapter of rec.providerAdapters) {
      this.#runtime.providers.unregisterInstance(adapter);
    }
    for (const closeFn of rec.closeCallbacks.splice(0)) {
      try {
        closeFn();
      } catch (err) {
        void err;
      }
    }
    for (const db of rec.databases) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    rec.views.clear();
    rec.actions.clear();
    rec.commands.clear();
    rec.rpcHandlers.clear();
    rec.toolNameMap.clear();
    rec.providedServices.clear();
    rec.agentConfigs.length = 0;
    rec.contributedMcpServers.length = 0;
    rec.envProviders.length = 0;
    rec.envHealthChecks.clear();
    rec.installListeners.length = 0;
    rec.tools.length = 0;
    rec.services.length = 0;
    rec.routes.length = 0;
    rec.panels.length = 0;
    rec.cliCommands.length = 0;
    rec.unsubscribers.length = 0;
    rec.databases.length = 0;
    rec.decisionProviders.length = 0;
    rec.providerAdapters.length = 0;
    rec.aiServices.clear();
    if (rec.bundledSkillDir) {
      try {
        fs.rmSync(rec.bundledSkillDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(
          `[extensions] failed to clean staged skill dir for '${rec.id}':`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    this.#runtime.hooks.resetHealth(rec.id);
    this.#runtime.resolveOperationalAlert(`ext-cb:${rec.id}`);
    delete rec.tasksSummaryProvider;
  }

  async register(ext: PitchforkExtension, options?: ExtensionRegisterOptions): Promise<void> {
    const extId = ext.id;
    const extName = ext.name;
    const extVersion = ext.version;
    const extDescription = ext.description;
    if (!isValidExtensionId(extId)) {
      throw new Error(`Invalid extension id '${extId}' (must be lowercase alphanumeric/kebab)`);
    }
    if (this.#loaded.has(extId) || this.#pendingRegistrations.has(extId)) {
      throw new Error(`Extension already loaded: ${extId}`);
    }
    this.#pendingRegistrations.add(extId);

    try {
      const source = options?.source ?? "builtin";
      const isTrusted =
        options?.trusted === true || (source === "builtin" && options?.trusted !== false);
      const enforceCapabilities = !isTrusted || options?.capabilities !== undefined;
      // Fail-closed: untrusted/external extensions without explicit capabilities get ZERO permissions.
      const canonicalCaps = new Set<string>(
        (options?.capabilities ?? []).map(canonicalizeCapability),
      );
      const sandboxed = !isTrusted || options?.capabilities !== undefined;
      const extensionDir = options?.extensionDir
        ? fs.realpathSync(options.extensionDir)
        : undefined;
      const attentionSource = `ext:${extId}`;

      const extDataDir = ensureContainedDirectory(this.#dataDir, ["ext", extId], 0o700);

      // Materialize ONLY the exact vetted skill files into an isolated staging directory
      // so undeclared sibling markdown files in the extension folder are never exposed.
      let bundledSkillDir: string | undefined;
      if (options?.bundledSkillFiles && options.bundledSkillFiles.length > 0) {
        const hash = crypto.createHash("sha256");
        for (const sf of options.bundledSkillFiles) {
          hash.update(sf.slug);
          hash.update("\0");
          hash.update(sf.sha256);
          hash.update("\0");
        }
        const stageDir = path.join(
          this.#dataDir,
          "runtime",
          "ext-skills",
          `${extId}-${hash.digest("hex").slice(0, 12)}`,
        );
        fs.rmSync(stageDir, { recursive: true, force: true });
        for (const sf of options.bundledSkillFiles) {
          const skillDir = path.join(stageDir, sf.slug);
          fs.mkdirSync(skillDir, { recursive: true });
          fs.writeFileSync(path.join(skillDir, "SKILL.md"), sf.raw, "utf8");
        }
        bundledSkillDir = stageDir;
      }

      // Clone validated SVG icon buffers so callers cannot mutate host memory post-load.
      const clonedIcons = new Map<string, Buffer>();
      if (options?.bundledIcons) {
        for (const [iconName, iconBuf] of options.bundledIcons) {
          clonedIcons.set(iconName, Buffer.from(iconBuf));
        }
      }

      const rec: LoadedExtensionRecord = {
        id: extId,
        name: extName,
        version: extVersion,
        description: extDescription,
        ext,
        ...(options !== undefined ? { registerOptions: { ...options } } : {}),
        source,
        instanceToken: Symbol(`ext:${extId}`),
        disposed: false,
        views: new Map(),
        actions: new Map(),
        commands: new Map(),
        tools: [],
        services: [],
        routes: [],
        panels: [],
        cliCommands: [],
        unsubscribers: [],
        databases: [],
        decisionProviders: [],
        providerAdapters: [],
        aiServices: new Map(),
        ...(bundledSkillDir ? { bundledSkillDir } : {}),
        bundledIcons: clonedIcons,
        bundledThemes: options?.bundledThemes ? [...options.bundledThemes] : [],
        abortController: new AbortController(),
        disposeListeners: [],
        installListeners: [],
        rpcHandlers: new Map(),
        toolNameMap: new Map(),
        providedServices: new Map(),
        schedules: new Map(),
        agentConfigs: [],
        contributedMcpServers: [],
        envProviders: [],
        envHealthChecks: new Map(),
        closeCallbacks: [],
        needsConfigurationMessage: null,
      };
      const secretStore = new ExtensionSecretStore(this.#dataDir, extId);
      let kvHandle: ReturnType<typeof openExtensionKvStore> | null = null;
      const getKvStore = () => {
        if (!kvHandle) {
          kvHandle = openExtensionKvStore(this.#dataDir, extId);
          rec.closeCallbacks.push(() => kvHandle?.close());
        }
        return kvHandle.kv;
      };
      let secretFieldKeys = new Set<string>();

      const assertActive = (): void => {
        if (rec.disposed) {
          throw new Error(`Extension '${extId}' is unloaded`);
        }
      };

      const requireCapability = (
        family:
          | "attention"
          | "secrets"
          | "routes:private"
          | "routes:public"
          | "tools"
          | "sqlite"
          | "settings"
          | "services"
          | "providers"
          | "decision"
          | "ai"
          | "network"
          | "ui"
          | "ui:panel"
          | "hooks"
          | "rpc:cross-ext"
          | "threads:read"
          | "projects:read"
          | "wiki:read"
          | "pages:read"
          | "designs:read"
          | "hosts:read"
          | "files:read"
          | "files:write",
        surface: string,
      ): void => {
        if (!enforceCapabilities) return;
        let ok = false;
        switch (family) {
          case "attention":
            ok = canonicalCaps.has("attention:write");
            break;
          case "secrets":
            ok = canonicalCaps.has("secrets:request");
            break;
          case "routes:private":
            ok = canonicalCaps.has("routes:private");
            break;
          case "routes:public":
            // Public unauthenticated routes require explicit `routes:public`, never `routes:private`.
            ok = canonicalCaps.has("routes:public");
            break;
          case "tools":
            ok = canonicalCaps.has("tools:mcp");
            break;
          case "sqlite":
            ok = canonicalCaps.has("sqlite:local");
            break;
          case "settings":
            ok = canonicalCaps.has("settings:own");
            break;
          case "services":
            ok = canonicalCaps.has("services:background");
            break;
          case "providers":
            ok = canonicalCaps.has("providers:register");
            break;
          case "decision":
            ok = canonicalCaps.has("decision:register");
            break;
          case "ai":
            ok = canonicalCaps.has("ai:register");
            break;
          case "network":
            ok = canonicalCaps.has("network:outbound");
            break;
          case "ui:panel":
            ok = canonicalCaps.has("ui:web-panel");
            break;
          case "ui":
            ok = canonicalCaps.has("ui:web-panel") || canonicalCaps.has("ui:slots");
            break;
          case "hooks":
            ok = canonicalCaps.has("hooks:runtime");
            break;
          case "rpc:cross-ext":
            ok = canonicalCaps.has("rpc:cross-ext");
            break;
          case "threads:read":
            ok = canonicalCaps.has("resources:read") || canonicalCaps.has("threads:read");
            break;
          case "projects:read":
            ok = canonicalCaps.has("resources:read") || canonicalCaps.has("projects:read");
            break;
          case "wiki:read":
            ok = canonicalCaps.has("resources:read") || canonicalCaps.has("wiki:read");
            break;
          case "pages:read":
          case "designs:read":
          case "hosts:read":
            ok = canonicalCaps.has("resources:read");
            break;
          case "files:read":
            ok = canonicalCaps.has("resources:read") || canonicalCaps.has("files:read");
            break;
          case "files:write":
            ok = canonicalCaps.has("files:write");
            break;
        }
        if (!ok) {
          throw new Error(`Extension '${extId}' lacks '${family}' capability for ${surface}`);
        }
      };

      const checkCrossExtensionConflict = (kind: "panel" | "command", id: string): void => {
        if (!sandboxed) return;
        for (const [otherId, otherRec] of this.#loaded) {
          if (otherId === extId) continue;
          if (kind === "panel" && otherRec.panels.some((p) => p.id === id)) {
            throw new Error(`Panel '${id}' conflicts with extension '${otherId}'`);
          }
          if (kind === "command" && otherRec.commands.has(id)) {
            throw new Error(`Command '${id}' conflicts with extension '${otherId}'`);
          }
        }
      };

      // Fallback in-memory settings when ExtensionHost is created standalone in unit tests.
      let fallbackSchema: readonly SettingFieldSchema[] = [];
      let fallbackValues: Record<string, unknown> = {};
      const fallbackListeners = new Set<(next: Record<string, unknown>) => void>();

      const assertConfigSchemaValid = (candidate: unknown, phase: "load" | "update"): void => {
        if (!options?.configSchema) return;
        const issues = validateConfigAgainstSchema(
          options.configSchema as Record<string, unknown>,
          candidate,
        );
        if (issues.length > 0) {
          throw new Error(
            `Extension '${extId}' settings failed configSchema validation on ${phase}: ${issues.join("; ")}`,
          );
        }
      };

      const settingsBase = {
        define: (fields: readonly SettingFieldSchema[], description?: string) => {
          assertActive();
          requireCapability("settings", "settings.define");
          secretFieldKeys = new Set(fields.filter((f) => f.secret === true).map((f) => f.key));
          if (this.#settings) {
            const unsub = this.#settings.registerExtensionSchema(
              extId,
              extName,
              description ?? extDescription,
              fields,
            );
            rec.unsubscribers.push(unsub);
            if (typeof this.#settings.registerExtensionSecretSink === "function") {
              const unsubSink = this.#settings.registerExtensionSecretSink(extId, (secretPatch) => {
                assertActive();
                secretStore.writePatch(secretPatch);
              });
              rec.unsubscribers.push(unsubSink);
            }
            assertConfigSchemaValid(settingsBase.get(), "load");
          } else {
            fallbackSchema = fields;
            assertConfigSchemaValid(settingsBase.get(), "load");
          }
        },
        get: <T extends object = Record<string, unknown>>(): T => {
          assertActive();
          requireCapability("settings", "settings.get");
          const out: Record<string, unknown> = {};
          if (this.#settings) {
            Object.assign(out, this.#settings.getExtensionSettings<Record<string, unknown>>(extId));
          } else {
            for (const f of fallbackSchema) {
              if (!f.secret) out[f.key] = f.default;
            }
            for (const [k, v] of Object.entries(fallbackValues)) {
              if (!secretFieldKeys.has(k)) out[k] = v;
            }
          }
          if (secretFieldKeys.size > 0) {
            const storedSecrets = secretStore.readAll();
            for (const key of secretFieldKeys) {
              if (key in storedSecrets) {
                out[key] = storedSecrets[key];
              } else if (!(key in out)) {
                out[key] = "";
              }
            }
          }
          return out as T;
        },
        update: <T extends object = Record<string, unknown>>(patch: Partial<T>): T => {
          assertActive();
          requireCapability("settings", "settings.update");
          const publicPatch: Record<string, unknown> = {};
          const secretPatch: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) continue;
            if (secretFieldKeys.has(k)) secretPatch[k] = v;
            else publicPatch[k] = v;
          }
          const current = settingsBase.get<Record<string, unknown>>();
          assertConfigSchemaValid({ ...current, ...publicPatch, ...secretPatch }, "update");
          if (Object.keys(secretPatch).length > 0) {
            secretStore.writePatch(secretPatch);
          }
          if (this.#settings) {
            if (Object.keys(publicPatch).length > 0) {
              this.#settings.updateExtensionSettings(extId, publicPatch);
            }
          } else {
            fallbackValues = { ...fallbackValues, ...publicPatch };
            const resolvedPublic: Record<string, unknown> = {};
            for (const f of fallbackSchema) {
              if (!f.secret) resolvedPublic[f.key] = f.default;
            }
            Object.assign(resolvedPublic, fallbackValues);
            for (const fn of fallbackListeners) {
              if (!rec.disposed) fn(resolvedPublic);
            }
          }
          return settingsBase.get<T>();
        },
        onChange: (listener: (next: Record<string, unknown>) => void) => {
          assertActive();
          requireCapability("settings", "settings.onChange");
          const wrapped = (next: Record<string, unknown>) => {
            if (!rec.disposed) listener(next);
          };
          if (this.#settings) {
            const unsub = this.#settings.onExtensionChange(extId, wrapped);
            rec.unsubscribers.push(unsub);
            return unsub;
          }
          fallbackListeners.add(wrapped);
          const unsub = () => fallbackListeners.delete(wrapped);
          rec.unsubscribers.push(unsub);
          return unsub;
        },
      };

      const settingsApi: ExtensionSettingsApi =
        !sandboxed && this.#settings
          ? { ...settingsBase, backend: this.#settings }
          : Object.freeze(settingsBase);

      const attentionApi: ExtensionAttentionApi = Object.freeze({
        create: async (input: ExtensionAttentionCreateInput): Promise<AttentionItem> => {
          assertActive();
          requireCapability("attention", "api.attention.create");
          if (!isTrusted) {
            const rawInput = input as unknown as Record<string, unknown>;
            for (const forbidden of UNTRUSTED_FORBIDDEN_ATTENTION_FIELDS) {
              if (forbidden in rawInput && rawInput[forbidden] !== undefined) {
                throw new Error(
                  `Untrusted extension '${extId}' cannot set '${forbidden}' on attention items`,
                );
              }
            }
            if (input.kind === "approval") {
              throw new Error(
                `Untrusted extension '${extId}' cannot create 'approval' attention items`,
              );
            }
            if (input.kind === "secret") {
              requireCapability("secrets", "api.attention.create(secret)");
              if (input.secret?.injectThreads === true) {
                throw new Error(
                  `Untrusted extension '${extId}' cannot request 'injectThreads' on secret items`,
                );
              }
            }
          }
          const result = this.#runtime.createAttention({
            kind: input.kind,
            source: attentionSource,
            threadId: "main",
            title: input.title,
            ...(input.body ? { body: input.body } : {}),
            ...(input.options ? { options: normalizeAttentionOptions(input.options) } : {}),
            ...(input.action ? { action: input.action } : {}),
            ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
            ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
            ...(input.dedupeKey ? { dedupeKey: `${attentionSource}:${input.dedupeKey}` } : {}),
            ...(input.cooldownHours !== undefined ? { cooldownHours: input.cooldownHours } : {}),
            ...(input.secret
              ? {
                  secretMeta: {
                    name: input.secret.name,
                    ...(input.secret.envFile ? { envFile: input.secret.envFile } : {}),
                    injectThreads: isTrusted ? (input.secret.injectThreads ?? false) : false,
                  },
                }
              : {}),
          });
          return result.item;
        },
        list: async (): Promise<readonly AttentionItem[]> => {
          assertActive();
          requireCapability("attention", "api.attention.list");
          return this.#runtime.store.ledger
            .listAttentionItems({ status: "open" })
            .filter((i) => i.source === attentionSource);
        },
        resolve: async (
          id: string,
          input: ExtensionAttentionResolveInput = {},
        ): Promise<AttentionItem> => {
          assertActive();
          requireCapability("attention", "api.attention.resolve");
          const existing = this.#runtime.store.ledger.getAttentionItem(id);
          if (!existing || existing.source !== attentionSource) {
            throw new Error(`Attention item not owned by '${extId}': ${id}`);
          }
          if (
            !isTrusted &&
            (existing.kind === "approval" ||
              existing.kind === "secret" ||
              existing.legacyRef?.startsWith("apr_") ||
              existing.threadId !== null)
          ) {
            throw new Error(`Untrusted extension '${extId}' cannot resolve protected item: ${id}`);
          }
          const status = input.status ?? "answered";
          if (!isTrusted && UNTRUSTED_FORBIDDEN_RESOLVE_STATUSES.has(status)) {
            throw new Error(
              `Untrusted extension '${extId}' cannot resolve attention item with status '${status}'`,
            );
          }
          return this.#runtime.resolveAttention(
            id,
            status,
            {
              ...(input.optionId ? { optionId: input.optionId } : {}),
              ...(input.text ? { text: input.text } : {}),
              ...(input.decision ? { decision: input.decision } : {}),
              ...(input.reason ? { reason: input.reason } : {}),
              actor: attentionSource,
              method: "extension",
            },
            { skipApprovalSync: true },
          );
        },
        ack: async (id: string): Promise<AttentionItem> => {
          assertActive();
          requireCapability("attention", "api.attention.ack");
          const existing = this.#runtime.store.ledger.getAttentionItem(id);
          if (!existing || existing.source !== attentionSource) {
            throw new Error(`Attention item not owned by '${extId}': ${id}`);
          }
          if (
            !isTrusted &&
            (existing.kind === "approval" ||
              existing.kind === "secret" ||
              existing.legacyRef?.startsWith("apr_") ||
              existing.threadId !== null)
          ) {
            throw new Error(
              `Untrusted extension '${extId}' cannot acknowledge protected item: ${id}`,
            );
          }
          return this.#runtime.resolveAttention(
            id,
            "acknowledged",
            { actor: attentionSource, method: "extension" },
            { skipApprovalSync: true },
          );
        },
      });

      const filesRoot =
        this.#resources?.filesRoot ?? this.#runtime.config.defaultCwd ?? process.cwd();
      const scheduleState = loadScheduleState(this.#dataDir, extId);

      const armSchedule = (entry: {
        readonly name: string;
        readonly cron: string;
        readonly fn: (ctx: ExtensionScheduleContext) => Promise<void> | void;
        timer: NodeJS.Timeout | null;
        nextRunAt: Date | null;
        lastRunAt: string | null;
        running: boolean;
        consecutiveFailures: number;
        tripped: boolean;
        lastError: string | null;
        activeRunController: AbortController | null;
      }): void => {
        if (rec.disposed || entry.tripped) return;
        const next = nextCronTime(entry.cron, new Date());
        entry.nextRunAt = next;
        const delay = Math.min(Math.max(100, next.getTime() - Date.now()), MAX_TIMER_DELAY_MS);
        const timer = setTimeout(() => {
          if (rec.disposed || entry.tripped || rec.schedules.get(entry.name) !== entry) return;
          if (Date.now() + 50 < next.getTime()) {
            armSchedule(entry);
            return;
          }
          if (entry.running) {
            armSchedule(entry);
            return;
          }
          entry.running = true;
          const runAt = new Date();
          const runController = new AbortController();
          entry.activeRunController = runController;
          const onExtAbort = () => runController.abort();
          rec.abortController.signal.addEventListener("abort", onExtAbort, { once: true });

          let countedFailure = false;
          const recordFailure = (msg: string): boolean => {
            if (countedFailure || rec.disposed) return false;
            countedFailure = true;
            entry.consecutiveFailures += 1;
            entry.lastError = msg;
            if (entry.consecutiveFailures >= SCHEDULE_CIRCUIT_BREAKER_THRESHOLD) {
              entry.tripped = true;
              console.warn(
                `[extensions] schedule '${extId}:${entry.name}' tripped circuit breaker after ${entry.consecutiveFailures} failures: ${msg}`,
              );
            } else {
              console.warn(
                `[extensions] schedule '${extId}:${entry.name}' failed (${entry.consecutiveFailures}/${SCHEDULE_CIRCUIT_BREAKER_THRESHOLD}):`,
                msg,
              );
            }
            return true;
          };

          const timeoutTimer = setTimeout(() => {
            const msg = `Timed out after ${MAX_SCHEDULE_TIMEOUT_MS}ms`;
            runController.abort(new Error(`Schedule '${extId}:${entry.name}' timed out`));
            recordFailure(msg);
          }, MAX_SCHEDULE_TIMEOUT_MS);
          timeoutTimer.unref?.();

          Promise.resolve()
            .then(() =>
              entry.fn({
                name: entry.name,
                scheduledAt: runAt,
                signal: runController.signal,
              }),
            )
            .then(() => {
              if (!runController.signal.aborted && !countedFailure) {
                entry.consecutiveFailures = 0;
                entry.lastError = null;
              }
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              recordFailure(msg);
            })
            .finally(() => {
              clearTimeout(timeoutTimer);
              rec.abortController.signal.removeEventListener("abort", onExtAbort);
              if (entry.activeRunController === runController) {
                entry.activeRunController = null;
              }
              entry.running = false;
              entry.lastRunAt = runAt.toISOString();
              scheduleState[entry.name] = entry.lastRunAt;
              try {
                saveScheduleState(this.#dataDir, extId, scheduleState);
              } catch (saveErr) {
                void saveErr;
              }
              if (!entry.tripped) {
                armSchedule(entry);
              }
            });
        }, delay);
        timer.unref?.();
        entry.timer = timer;
      };

      const statusApi: ExtensionStatusApi = Object.freeze({
        needsConfiguration: (message = "Configuration required") => {
          assertActive();
          rec.needsConfigurationMessage = message;
          this.#runtime.emitExtensionUpdated(extId);
        },
        ready: () => {
          assertActive();
          rec.needsConfigurationMessage = null;
          this.#runtime.emitExtensionUpdated(extId);
        },
      });

      const storageApi: ExtensionStorageApi = Object.freeze({
        get kv() {
          assertActive();
          requireCapability("sqlite", "api.storage.kv");
          return getKvStore();
        },
        migrate: (
          db: Parameters<ExtensionStorageApi["migrate"]>[0],
          migrations: Parameters<ExtensionStorageApi["migrate"]>[1],
        ) => {
          assertActive();
          requireCapability("sqlite", "api.storage.migrate");
          return runSqliteMigrations(db, migrations);
        },
        dir: () => {
          assertActive();
          fs.mkdirSync(extDataDir, { recursive: true, mode: 0o700 });
          return extDataDir;
        },
      });

      const rpcApi: ExtensionRpcApi = Object.freeze({
        register: <C extends RpcContract>(
          contract: C,
          handlers: ExtensionRpcHandlers<C>,
        ): Disposable => {
          assertActive();
          if (!contract || typeof contract !== "object") {
            throw new Error(`Extension '${extId}': invalid RPC contract`);
          }
          const registeredNames: string[] = [];
          for (const [method, meta] of Object.entries(contract)) {
            if (!method || /\s/.test(method)) {
              throw new Error(`Extension '${extId}': invalid RPC method name '${method}'`);
            }
            const handler = (handlers as Record<string, unknown>)[method];
            if (typeof handler !== "function") {
              throw new Error(`Extension '${extId}': missing RPC handler for '${method}'`);
            }
            rec.rpcHandlers.set(method, {
              contract: meta,
              handler: handler as (
                input: unknown,
                ctx: {
                  readonly extensionId: string;
                  readonly method: string;
                  readonly callerId?: string;
                  readonly signal: AbortSignal;
                  invalidate(tags: readonly string[]): void;
                },
              ) => Promise<unknown> | unknown,
            });
            registeredNames.push(method);
          }
          return {
            dispose: () => {
              for (const name of registeredNames) {
                rec.rpcHandlers.delete(name);
              }
            },
          };
        },
        call: async <TOutput = unknown>(method: string, input?: unknown): Promise<TOutput> => {
          assertActive();
          return (await this.invokeRpc(extId, method, input, extId)) as TOutput;
        },
        invalidate: (tags: readonly string[]) => {
          assertActive();
          if (tags.length === 0) return;
          this.#runtime.emitExtensionRpcInvalidated(extId, tags);
        },
        invalidateAll: () => {
          assertActive();
          this.#runtime.emitExtensionRpcInvalidated(extId, ["*"]);
        },
      });

      const realtimeApi: ExtensionRealtimeApi = Object.freeze({
        publish: (channel: string, payload: unknown) => {
          assertActive();
          if (!channel || typeof channel !== "string" || channel.includes(":")) {
            throw new Error(`Invalid realtime channel '${String(channel)}'`);
          }
          this.#runtime.emitExtensionRealtime(`${extId}:${channel}`, payload);
        },
      });

      const schedulesApi: ExtensionSchedulesApi = Object.freeze({
        register: (
          name: string,
          cron5: string,
          fn: (ctx: ExtensionScheduleContext) => Promise<void> | void,
        ): ExtensionScheduleHandle => {
          assertActive();
          requireCapability("services", `api.schedules.register(${name})`);
          if (!name || /\s/.test(name)) {
            throw new Error(`Invalid schedule name '${name}'`);
          }
          if (rec.schedules.has(name)) {
            throw new Error(`Duplicate schedule '${name}' in extension '${extId}'`);
          }
          // Validate cron syntax eagerly before registering.
          parseCronExpression(cron5);
          const entry = {
            name,
            cron: cron5.trim(),
            fn,
            timer: null as NodeJS.Timeout | null,
            nextRunAt: null as Date | null,
            lastRunAt: scheduleState[name] ?? null,
            running: false,
            consecutiveFailures: 0,
            tripped: false,
            lastError: null as string | null,
            activeRunController: null as AbortController | null,
          };
          rec.schedules.set(name, entry);
          armSchedule(entry);
          return {
            name: entry.name,
            cron: entry.cron,
            nextRunAt: () => entry.nextRunAt,
            dispose: () => {
              if (entry.timer) {
                clearTimeout(entry.timer);
                entry.timer = null;
              }
              if (rec.schedules.get(name) === entry) {
                rec.schedules.delete(name);
              }
            },
          };
        },
      });

      const servicesApi: ExtensionServicesApi = Object.freeze({
        provide: <T extends Record<string, (...args: never[]) => unknown>>(
          contract: ExtensionServiceContract | string,
          impl: T,
        ): Disposable => {
          assertActive();
          requireCapability("rpc:cross-ext", "api.services.provide");
          const name = typeof contract === "string" ? contract : contract.name;
          if (!name || typeof name !== "string") {
            throw new Error(`Extension '${extId}': invalid service contract name`);
          }
          const contractObj = typeof contract === "string" ? undefined : contract;
          const ownImpl: Record<string, (...args: never[]) => unknown> = Object.create(null);
          const allowedMethods = new Set<string>();
          if (contractObj) {
            for (const method of contractObj.methods) {
              if (!Object.hasOwn(impl, method) || typeof impl[method] !== "function") {
                throw new Error(
                  `Extension '${extId}': service '${name}' missing own method '${method}'`,
                );
              }
              ownImpl[method] = impl[method];
              allowedMethods.add(method);
            }
          } else {
            for (const key of Object.keys(impl)) {
              const fn = impl[key];
              if (typeof fn === "function") {
                ownImpl[key] = fn;
                allowedMethods.add(key);
              }
            }
          }
          rec.providedServices.set(name, {
            ...(contractObj ? { contract: contractObj } : {}),
            allowedMethods,
            impl: ownImpl,
          });
          return {
            dispose: () => {
              if (rec.providedServices.get(name)?.impl === ownImpl) {
                rec.providedServices.delete(name);
              }
            },
          };
        },
        call: async <TOutput = unknown>(
          targetExtensionId: string,
          method: string,
          input?: unknown,
          callOpts?: ExtensionServiceCallOptions,
        ): Promise<TOutput> => {
          assertActive();
          requireCapability("rpc:cross-ext", `api.services.call(${targetExtensionId}.${method})`);
          const currentStack = SERVICE_CALL_STACK.getStore() ?? [extId];
          if (targetExtensionId === extId || currentStack.includes(targetExtensionId)) {
            throw new RpcError(
              "conflict",
              `Cross-extension service cycle detected: ${[...currentStack, targetExtensionId].join(" -> ")}`,
            );
          }
          const targetRec = this.#loaded.get(targetExtensionId);
          if (!targetRec || targetRec.disposed) {
            throw new RpcError(
              "not_found",
              `Target extension '${targetExtensionId}' is not loaded`,
            );
          }
          const timeoutMs = Math.min(
            Math.max(100, callOpts?.timeoutMs ?? DEFAULT_SERVICE_CALL_TIMEOUT_MS),
            MAX_SERVICE_CALL_TIMEOUT_MS,
          );
          const nextStack = [...currentStack, targetExtensionId];
          return SERVICE_CALL_STACK.run(nextStack, async () => {
            for (const [svcName, svc] of targetRec.providedServices) {
              const qualifiedMatch = method.startsWith(`${svcName}.`);
              const shortMethod = qualifiedMatch ? method.slice(svcName.length + 1) : method;
              if (!svc.allowedMethods.has(shortMethod) || !Object.hasOwn(svc.impl, shortMethod)) {
                continue;
              }
              const fn = svc.impl[shortMethod];
              if (typeof fn === "function") {
                const callerCtx = Object.freeze({
                  callerId: extId,
                  signal: targetRec.abortController.signal,
                });
                try {
                  return (await runWithTimeout(
                    Promise.resolve().then(() =>
                      (
                        fn as (
                          i: unknown,
                          ctx: { readonly callerId: string; readonly signal: AbortSignal },
                        ) => unknown
                      )(input, callerCtx),
                    ),
                    timeoutMs,
                    `service:${targetExtensionId}.${method}`,
                  )) as TOutput;
                } catch (err) {
                  if (isRpcError(err)) {
                    throw new RpcError(err.code, err.message, err.details);
                  }
                  const msg = err instanceof Error ? err.message : String(err);
                  if (/timed out/i.test(msg)) throw new RpcError("timeout", msg);
                  throw new RpcError("internal", msg);
                }
              }
            }
            if (targetRec.rpcHandlers.has(method)) {
              return (await runWithTimeout(
                this.invokeRpc(targetExtensionId, method, input, extId),
                timeoutMs,
                `service:${targetExtensionId}.${method}`,
              )) as TOutput;
            }
            throw new RpcError(
              "not_found",
              `Service method '${method}' not found on extension '${targetExtensionId}'`,
            );
          });
        },
      });

      const resourcesApi: ExtensionResourcesApi = Object.freeze({
        threads: Object.freeze({
          list: async (filter?: { readonly status?: string; readonly limit?: number }) => {
            assertActive();
            requireCapability("threads:read", "api.resources.threads.list");
            const rows = this.#runtime.store.ledger.listThreads({
              limit: Math.min(200, filter?.limit ?? 50),
              ...(filter?.status ? { statuses: [filter.status as ThreadStatus] } : {}),
            });
            return rows.map(
              (t): ExtensionResourceThread => ({
                id: t.id,
                ...(t.parentId ? { parentId: t.parentId } : {}),
                title: t.title,
                goal: t.goal,
                role: t.role,
                status: t.status,
                ...(t.cwd ? { cwd: t.cwd } : {}),
                createdAt: t.createdAt,
                updatedAt: t.updatedAt,
              }),
            );
          },
          get: async (id: string) => {
            assertActive();
            requireCapability("threads:read", "api.resources.threads.get");
            const t = this.#runtime.store.ledger.getThread(id as ThreadId);
            if (!t) return null;
            return {
              id: t.id,
              ...(t.parentId ? { parentId: t.parentId } : {}),
              title: t.title,
              goal: t.goal,
              role: t.role,
              status: t.status,
              ...(t.cwd ? { cwd: t.cwd } : {}),
              createdAt: t.createdAt,
              updatedAt: t.updatedAt,
            };
          },
        }),
        projects: Object.freeze({
          list: async () => {
            assertActive();
            requireCapability("projects:read", "api.resources.projects.list");
            return this.#resources?.listProjects ? this.#resources.listProjects() : [];
          },
          get: async (id: string) => {
            assertActive();
            requireCapability("projects:read", "api.resources.projects.get");
            return this.#resources?.getProject ? this.#resources.getProject(id) : null;
          },
        }),
        wiki: Object.freeze({
          list: async (prefix?: string) => {
            assertActive();
            requireCapability("wiki:read", "api.resources.wiki.list");
            return this.#runtime.wiki.buildTreeMap(prefix).map(
              (entry): ExtensionResourceWikiNode => ({
                path: entry.path,
                ...(entry.summary ? { summary: entry.summary } : {}),
              }),
            );
          },
          read: async (wikiPath: string) => {
            assertActive();
            requireCapability("wiki:read", "api.resources.wiki.read");
            const node = this.#runtime.wiki.readNode(wikiPath);
            if (!node) return null;
            return {
              path: node.path,
              ...(node.frontmatter?.title ? { title: node.frontmatter.title } : {}),
              ...(node.frontmatter?.summary ? { summary: node.frontmatter.summary } : {}),
              raw: node.raw,
            };
          },
        }),
        pages: Object.freeze({
          list: async () => {
            assertActive();
            requireCapability("pages:read", "api.resources.pages.list");
            return this.#resources?.listPages ? this.#resources.listPages() : [];
          },
          read: async (idOrPath: string) => {
            assertActive();
            requireCapability("pages:read", "api.resources.pages.read");
            return this.#resources?.readPage ? this.#resources.readPage(idOrPath) : null;
          },
        }),
        designs: Object.freeze({
          list: async () => {
            assertActive();
            requireCapability("designs:read", "api.resources.designs.list");
            return this.#resources?.listDesigns ? this.#resources.listDesigns() : [];
          },
          read: async (id: string) => {
            assertActive();
            requireCapability("designs:read", "api.resources.designs.read");
            return this.#resources?.readDesign ? this.#resources.readDesign(id) : null;
          },
        }),
        hosts: Object.freeze({
          list: async () => {
            assertActive();
            requireCapability("hosts:read", "api.resources.hosts.list");
            return this.#resources?.listHosts ? this.#resources.listHosts() : [];
          },
        }),
        files: Object.freeze({
          read: async (relPath: string) => {
            assertActive();
            requireCapability("files:read", "api.resources.files.read");
            return readScopedResourceFile(filesRoot, relPath);
          },
          write: async (relPath: string, content: string) => {
            assertActive();
            requireCapability("files:write", "api.resources.files.write");
            if (this.#runtime.hooks.has("tool.before_call")) {
              const claims: ThreadTokenClaims = {
                ownerId: `ext:${extId}` as ThreadTokenClaims["ownerId"],
                role: "worker",
                ownedWikiScopes: [],
              };
              for (const hookEntry of this.#runtime.hooks.entries("tool.before_call")) {
                const outcome = await this.#runtime.hooks.execute(hookEntry, {
                  claims,
                  tool: "ext_resource_file_write",
                  args: {
                    extensionId: extId,
                    path: relPath,
                    bytes: Buffer.byteLength(content, "utf8"),
                  },
                });
                if (!outcome.ok) {
                  throw new Error(
                    `File write blocked by policy hook '${hookEntry.owner}': ${outcome.error ?? "failed"}`,
                  );
                }
                if (outcome.decision?.action === "reject") {
                  throw new Error(
                    `File write rejected by '${hookEntry.owner}': ${outcome.decision.message}`,
                  );
                }
              }
            }
            writeScopedResourceFile(filesRoot, relPath, content);
          },
          list: async (relDir = ".") => {
            assertActive();
            requireCapability("files:read", "api.resources.files.list");
            return listScopedResourceDir(filesRoot, relDir);
          },
        }),
      });

      const agentsApi: ExtensionAgentsApi = Object.freeze({
        configure: (config: ExtensionAgentConfig): Disposable => {
          assertActive();
          requireCapability("hooks", "api.agents.configure");
          const frozen = cloneAndFreezeValue(config);
          rec.agentConfigs.push(frozen);
          return {
            dispose: () => {
              const idx = rec.agentConfigs.indexOf(frozen);
              if (idx >= 0) rec.agentConfigs.splice(idx, 1);
            },
          };
        },
        contributeMcpServer: (server: ExtensionContributedMcpServer): Disposable => {
          assertActive();
          requireCapability("tools", "api.agents.contributeMcpServer");
          if (!server || typeof server.name !== "string" || !server.name.trim()) {
            throw new Error(`Extension '${extId}': contributed MCP server requires a name`);
          }
          const rawSrv = server as unknown as Record<string, unknown>;
          if (
            rawSrv["command"] !== undefined ||
            rawSrv["args"] !== undefined ||
            rawSrv["transport"] === "stdio"
          ) {
            throw new Error(
              `Extension '${extId}': contributed stdio/command MCP servers are forbidden`,
            );
          }
          if (rec.contributedMcpServers.length >= 16) {
            throw new Error(`Extension '${extId}': maximum 16 contributed MCP servers exceeded`);
          }
          validateContributedMcpServerUrl(server.url);
          const frozen = cloneAndFreezeValue({ ...server, enabled: server.enabled !== false });
          rec.contributedMcpServers.push(frozen);
          return {
            dispose: () => {
              const idx = rec.contributedMcpServers.indexOf(frozen);
              if (idx >= 0) rec.contributedMcpServers.splice(idx, 1);
            },
          };
        },
      });

      const providersApi: ExtensionProvidersApi = Object.freeze({
        contributeEnv: (
          entries: Parameters<ExtensionProvidersApi["contributeEnv"]>[0],
        ): Disposable => {
          assertActive();
          requireCapability("providers", "api.providers.contributeEnv");
          rec.envProviders.push(entries);
          return {
            dispose: () => {
              const idx = rec.envProviders.indexOf(entries);
              if (idx >= 0) rec.envProviders.splice(idx, 1);
            },
          };
        },
        contributeEnvHealth: (check: ProviderEnvHealthCheck): Disposable => {
          assertActive();
          requireCapability("providers", "api.providers.contributeEnvHealth");
          if (!check || !check.id || typeof check.check !== "function") {
            throw new Error(`Extension '${extId}': invalid env health check`);
          }
          rec.envHealthChecks.set(check.id, check);
          return {
            dispose: () => {
              if (rec.envHealthChecks.get(check.id) === check) {
                rec.envHealthChecks.delete(check.id);
              }
            },
          };
        },
      });

      const commonApi = {
        extensionId: extId,
        attention: attentionApi,
        dataDir: extDataDir,
        signal: rec.abortController.signal,
        settings: settingsApi,
        status: statusApi,
        storage: storageApi,
        rpc: rpcApi,
        realtime: realtimeApi,
        schedules: schedulesApi,
        services: servicesApi,
        resources: resourcesApi,
        agents: agentsApi,
        providers: providersApi,
        effect: (setup: () => void | (() => void) | Promise<void | (() => void)>) => {
          assertActive();
          void Promise.resolve()
            .then(() => setup())
            .then((cleanup) => {
              if (typeof cleanup === "function") {
                if (rec.disposed) {
                  void Promise.resolve(cleanup()).catch((cleanupErr) => {
                    console.warn(
                      `[extensions] effect cleanup failed in '${extId}':`,
                      cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
                    );
                  });
                } else {
                  rec.disposeListeners.push(cleanup);
                }
              }
            })
            .catch((err) => {
              console.warn(
                `[extensions] effect failed in '${extId}':`,
                err instanceof Error ? err.message : String(err),
              );
            });
        },
        onInstall: (listener: () => Promise<void> | void) => {
          assertActive();
          rec.installListeners.push(listener);
        },
        onDispose: (listener: () => Promise<void> | void) => {
          assertActive();
          rec.disposeListeners.push(listener);
        },
        openSqlite: (name = "state") => {
          assertActive();
          requireCapability("sqlite", "openSqlite");
          if (typeof name !== "string" || !SQLITE_NAME_RE.test(name)) {
            throw new Error(`Invalid SQLite database name '${String(name)}'`);
          }
          const dbPath = path.join(extDataDir, `${name}.db`);
          const db = new DatabaseSync(dbPath);
          db.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          PRAGMA foreign_keys = ON;
          PRAGMA busy_timeout = 5000;
        `);
          rec.databases.push(db);
          return db;
        },
        registerTool: (def: McpToolDefinition, handler: ExternalMcpToolHandler) => {
          assertActive();
          requireCapability("tools", "registerTool");
          if (typeof def.supervisorOnly !== "boolean") {
            throw new Error(`MCP tool '${def.name}' must declare boolean supervisorOnly`);
          }
          // External/untrusted extensions ALWAYS get `ext_<id>_<name>` namespacing
          // and can never hijack core Pitchfork tool names.
          const effectiveName = isTrusted ? def.name : formatNamespacedToolName(extId, def.name);
          if (!isTrusted && isCoreToolName(def.name)) {
            // Still register strictly under namespaced `ext_<id>_<name>` so core tool stays untouched.
          }
          if (!isTrusted && isCoreToolName(effectiveName)) {
            throw new Error(
              `Extension '${extId}' cannot register core MCP tool name '${effectiveName}'`,
            );
          }
          const effectiveDef: McpToolDefinition =
            effectiveName === def.name ? def : { ...def, name: effectiveName };
          this.#mcp.registerTool(effectiveDef, handler);
          rec.toolNameMap.set(def.name, effectiveName);
          rec.toolNameMap.set(effectiveName, effectiveName);
          const desc = {
            name: effectiveName,
            description: def.description,
            supervisorOnly: def.supervisorOnly,
          };
          rec.tools.push(desc);
        },
        unregisterTool: (name: string) => {
          assertActive();
          requireCapability("tools", "unregisterTool");
          const resolved = rec.toolNameMap.get(name) ?? name;
          const idx = rec.tools.findIndex((t) => t.name === resolved);
          if (idx < 0) {
            throw new Error(`Tool '${name}' is not owned by extension '${extId}'`);
          }
          this.#mcp.unregisterTool(resolved);
          rec.tools.splice(idx, 1);
          for (const [k, v] of rec.toolNameMap) {
            if (v === resolved) rec.toolNameMap.delete(k);
          }
        },
        registerView: (
          descriptor: ExtensionViewDescriptor,
          render: () => Promise<ExtensionViewPayload> | ExtensionViewPayload,
        ) => {
          assertActive();
          requireCapability("ui", "registerView");
          if (rec.views.has(descriptor.id)) {
            throw new Error(`Duplicate view '${descriptor.id}' in extension '${extId}'`);
          }
          rec.views.set(descriptor.id, { descriptor, render });
        },
        registerAction: (
          actionId: string,
          handler: (
            payload: Record<string, unknown>,
          ) => Promise<ExtensionActionResult> | ExtensionActionResult,
        ) => {
          assertActive();
          requireCapability("ui", "registerAction");
          rec.actions.set(actionId, handler);
        },
        registerCommand: (
          descriptor: ExtensionCommandDescriptor,
          handler: (
            args: readonly string[],
          ) => Promise<ExtensionCommandResult> | ExtensionCommandResult,
        ) => {
          assertActive();
          requireCapability("ui", "registerCommand");
          checkCrossExtensionConflict("command", descriptor.name);
          rec.commands.set(descriptor.name, { descriptor, handler });
        },
        registerPanel: (descriptor: ExtensionWebPanelDescriptor) => {
          assertActive();
          requireCapability("ui:panel", "registerPanel");
          if (!descriptor || typeof descriptor !== "object") {
            throw new Error("Panel descriptor must be an object");
          }
          const frozenPanel = cloneAndFreezeValue(descriptor);
          if (typeof frozenPanel.id !== "string" || frozenPanel.id.trim() === "") {
            throw new Error("Panel descriptor must have a non-empty 'id'");
          }
          if (typeof frozenPanel.title !== "string" || frozenPanel.title.trim() === "") {
            throw new Error(`Panel '${frozenPanel.id}' must have a non-empty 'title'`);
          }
          if (rec.panels.some((p) => p.id === frozenPanel.id)) {
            throw new Error(`Duplicate panel '${frozenPanel.id}' in extension '${extId}'`);
          }
          checkCrossExtensionConflict("panel", frozenPanel.id);
          if ((source === "user" || !isTrusted) && !extensionDir) {
            throw new Error(
              `Extension '${extId}' cannot register panel '${frozenPanel.id}' without a verified extensionDir`,
            );
          }
          validateRelativeExtensionPath(frozenPanel.asset);
          if (extensionDir) {
            resolveWithinExtensionDir(extensionDir, frozenPanel.asset);
          }
          const extra = frozenPanel as unknown as Record<string, unknown>;
          for (const extraPathKey of ["entry", "html"] as const) {
            const val = extra[extraPathKey];
            if (typeof val === "string") {
              validateRelativeExtensionPath(val);
              if (extensionDir) {
                resolveWithinExtensionDir(extensionDir, val);
              }
            }
          }
          rec.panels.push(frozenPanel);
        },
        registerCliCommand: (spec: ExtensionCliCommandSpec) => {
          assertActive();
          requireCapability("ui", "registerCliCommand");
          if (!spec || typeof spec.name !== "string" || !spec.name.trim() || /\s/.test(spec.name)) {
            throw new Error(`Invalid CLI command name '${String(spec?.name)}'`);
          }
          if (typeof spec.run !== "function") {
            throw new Error(`CLI command '${spec.name}' must provide a 'run' function`);
          }
          if (rec.cliCommands.some((c) => c.name === spec.name) || rec.commands.has(spec.name)) {
            throw new Error(`Duplicate command '${spec.name}' in extension '${extId}'`);
          }
          checkCrossExtensionConflict("command", spec.name);
          rec.cliCommands.push(spec);
          rec.commands.set(spec.name, {
            descriptor: {
              name: spec.name,
              description: spec.description,
              ...(spec.usage ? { usage: spec.usage } : {}),
            },
            handler: (args) => spec.run(args),
          });
        },
        registerService: (service: ExtensionServiceHandle) => {
          assertActive();
          requireCapability("services", "registerService");
          rec.services.push(service);
        },
        registerRoute: (route: ExtensionRouteRegistration) => {
          assertActive();
          if (!route || typeof route !== "object") {
            throw new Error(`Invalid route registration in extension '${extId}'`);
          }
          const clonedRoute = { ...route };
          const frozenRoute: ExtensionRouteRegistration = Object.freeze({
            ...clonedRoute,
            public: Boolean(clonedRoute.public),
          });
          if (frozenRoute.public) {
            requireCapability("routes:public", "registerRoute(public)");
          } else {
            requireCapability("routes:private", "registerRoute(private)");
          }
          rec.routes.push(frozenRoute);
        },
        registerProvider: (adapter: ProviderAdapter) => {
          assertActive();
          requireCapability("providers", "registerProvider");
          assertValidProviderAdapter(adapter, `extension '${extId}'`);
          this.#runtime.providers.register(adapter);
          rec.providerAdapters.push(adapter);
        },
        unregisterProvider: (id: string) => {
          assertActive();
          requireCapability("providers", "unregisterProvider");
          const idx = rec.providerAdapters.findIndex((a) => a.id() === id);
          if (idx < 0) {
            throw new Error(`Provider '${id}' is not owned by extension '${extId}'`);
          }
          const [adapter] = rec.providerAdapters.splice(idx, 1);
          if (adapter) {
            this.#runtime.providers.unregisterInstance(adapter);
          }
        },
        registerDecisionProvider: (provider: DecisionModelProvider) => {
          assertActive();
          requireCapability("decision", "registerDecisionProvider");
          const handle = this.decisionProviders.register(provider, extId);
          rec.decisionProviders.push(provider);
          return handle;
        },
        ai: Object.freeze({
          register: (service: ExtensionAiService) => {
            assertActive();
            requireCapability("ai", "api.ai.register");
            if (!service || typeof service.id !== "string" || !service.id.trim()) {
              throw new Error(`Extension '${extId}': AI service requires a non-empty 'id'`);
            }
            if (typeof service.displayName !== "string" || !service.displayName.trim()) {
              throw new Error(
                `Extension '${extId}': AI service '${service.id}' requires a non-empty 'displayName'`,
              );
            }
            if (
              typeof service.complete !== "function" &&
              typeof service.transcribe !== "function" &&
              typeof service.status !== "function"
            ) {
              throw new Error(
                `Extension '${extId}': AI service '${service.id}' must implement complete, transcribe, or status`,
              );
            }
            rec.aiServices.set(service.id, service);
            return {
              dispose: () => {
                // Only remove if this exact registration instance is still active.
                if (rec.aiServices.get(service.id) === service) {
                  rec.aiServices.delete(service.id);
                }
              },
            };
          },
          unregister: (id: string) => {
            assertActive();
            requireCapability("ai", "api.ai.unregister");
            rec.aiServices.delete(id);
          },
        }),
        net: Object.freeze({
          fetch: async (url: string, init?: Parameters<ExtensionNetApi["fetch"]>[1]) => {
            assertActive();
            requireCapability("network", "api.net.fetch");
            return this.#outboundFetch(url, init);
          },
        }),
        onHook: <K extends HookName>(
          hook: K,
          handler: HookHandler<K>,
          hookOptions?: ExtensionHookOptions,
        ) => {
          assertActive();
          requireCapability("hooks", `onHook(${hook})`);
          const wrapped: HookHandler<K> = ((ctx: unknown) => {
            if (rec.disposed) return undefined;
            return (handler as (c: unknown) => unknown)(ctx);
          }) as HookHandler<K>;
          // Security invariant: ONLY trusted built-in extensions may use `failPolicy: "closed"`.
          // External extensions ALWAYS run fail-open under the circuit breaker.
          const effectiveOptions: ExtensionHookOptions = {
            failPolicy: isTrusted ? (hookOptions?.failPolicy ?? "closed") : "open",
            ...(hookOptions?.timeoutMs !== undefined ? { timeoutMs: hookOptions.timeoutMs } : {}),
          };
          const unsub = this.#runtime.onHook(hook, wrapped, extId, effectiveOptions);
          rec.unsubscribers.push(unsub);
          return unsub;
        },
        recheckHook: (hook: "turn.before_dispatch") => {
          assertActive();
          requireCapability("hooks", `recheckHook(${hook})`);
          this.#runtime.recheckHook(hook);
        },
        onEvent: (listener: RuntimeEventListener) => {
          assertActive();
          requireCapability("hooks", "onEvent");
          const wrapped: RuntimeEventListener = (event) => {
            if (!rec.disposed) listener(event);
          };
          const unsub = this.#runtime.onEvent(wrapped);
          rec.unsubscribers.push(unsub);
          return unsub;
        },
        emitUpdate: (viewId?: string) => {
          assertActive();
          requireCapability("ui", "emitUpdate");
          this.#runtime.emitExtensionUpdated(extId, viewId);
        },
      };

      // Untrusted / sandboxed extensions NEVER receive `runtime`, token helpers, socket paths,
      // MCP URLs, mutable global registries, or `settings.backend`.
      const api: ExtensionApi = sandboxed
        ? (Object.freeze(commonApi) as unknown as ExtensionApi)
        : {
            ...commonApi,
            runtime: this.#runtime,
            decisionProviders: this.decisionProviders,
            getSocketPath: () => {
              assertActive();
              return this.#getSocketPath();
            },
            getMcpUrl: () => {
              assertActive();
              return this.#runtime.getMcpUrl();
            },
            issueEphemeralToken: (claims) => {
              assertActive();
              return this.#runtime.tokens.issue(claims);
            },
            revokeToken: (token) => {
              assertActive();
              this.#runtime.tokens.revokeToken(token);
            },
            registerTasksSummaryProvider: (provider) => {
              assertActive();
              rec.tasksSummaryProvider = provider;
            },
          };

      // Validate persisted settings against `configSchema` on load even before `settings.define()`.
      if (this.#settings && options?.configSchema) {
        const persisted = this.#settings.getExtensionSettings(extId);
        assertConfigSchemaValid(persisted, "load");
      }

      try {
        await ext.setup(api);
        if (rec.disposed) {
          throw new Error(`Extension '${extId}' was unloaded during setup`);
        }
        if (this.#loaded.has(extId)) {
          throw new Error(`Extension already loaded: ${extId}`);
        }
        // Run `onInstall` hooks once per extension installation (marker file in ext dataDir).
        const installMarker = path.join(extDataDir, ".installed");
        if (rec.installListeners.length > 0 && !fs.existsSync(installMarker)) {
          for (const fn of rec.installListeners) {
            await fn();
          }
          fs.writeFileSync(installMarker, `${new Date().toISOString()}\n`, "utf8");
        }
        this.#loaded.set(extId, rec);
        if (this.#servicesStarted && !rec.disposed) {
          for (const svc of rec.services) {
            try {
              await svc.start();
            } catch {
              // Isolate faulty user service start failures from daemon lifecycle.
            }
          }
        }
      } catch (err) {
        await this.#teardownRecord(rec, { stopServices: false });
        if (this.#loaded.get(extId)?.instanceToken === rec.instanceToken) {
          this.#loaded.delete(extId);
        }
        throw err;
      }
    } finally {
      this.#pendingRegistrations.delete(extId);
    }
  }

  /**
   * Discovers and loads user extensions from `<dataDir>/extensions/` (or a custom directory):
   * - Validates `registry.json` fail-closed (corrupt registry or duplicate IDs load ZERO extensions).
   * - Routes directories with `pitchfork.json` strictly through `loadManifestExtensionDir`
   *   (manifest validation, realpath containment, strict `approved === true`, pre-import ID check).
   * - Fails closed on unmanifested `.mjs`/`.js` files and dirs without `pitchfork.json` unless
   *   the caller explicitly opts in with `{ allowLegacyUnmanifested: true }` (even then,
   *   `routes:public` is never auto-granted).
   */
  async loadFromDirectory(
    dir = path.join(this.#dataDir, "extensions"),
    options?: LoadFromDirectoryOptions,
  ): Promise<{
    readonly loaded: readonly string[];
    readonly errors: readonly { readonly entry: string; readonly error: string }[];
  }> {
    const loaded: string[] = [];
    const errors: { entry: string; error: string }[] = [];
    if (!fs.existsSync(dir)) {
      return { loaded, errors };
    }

    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch (err) {
      errors.push({
        entry: path.basename(dir),
        error: err instanceof Error ? err.message : String(err),
      });
      return { loaded, errors };
    }

    let registry: ExtensionRegistryEntry[];
    try {
      registry = readRegistryFromDir(realDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[extensions] refusing to load extensions from '${dir}': ${msg}`);
      errors.push({ entry: "registry.json", error: msg });
      return { loaded, errors };
    }

    const entries = fs
      .readdirSync(realDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        entry.name.startsWith(".") ||
        entry.name.startsWith("_") ||
        entry.name === "registry.json"
      ) {
        continue;
      }

      const full = path.join(realDir, entry.name);
      const manifestPath = path.join(full, "pitchfork.json");
      // Manifest-backed extension directories always go through the strict loader.
      if (
        entry.isDirectory() &&
        (fs.existsSync(manifestPath) || this.#isBrokenSymlink(manifestPath))
      ) {
        try {
          const outcome = await loadManifestExtensionDir(this, full, registry);
          if (outcome.status === "loaded") {
            loaded.push(outcome.id);
          }
        } catch (err) {
          errors.push({
            entry: entry.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      // Reject symlinks at the top level before touching anything.
      if (entry.isSymbolicLink()) {
        errors.push({
          entry: entry.name,
          error: `symlink extension entry not allowed: '${entry.name}'`,
        });
        continue;
      }

      let relTarget: string | null = null;
      let extBaseDir = realDir;
      if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
        relTarget = entry.name;
      } else if (entry.isDirectory()) {
        for (const candidate of ["index.mjs", "index.js", "dist/index.js"]) {
          const p = path.join(full, candidate);
          if (fs.existsSync(p) || this.#isBrokenSymlink(p)) {
            relTarget = path.join(entry.name, candidate);
            extBaseDir = full;
            break;
          }
        }
      }
      if (!relTarget) continue;

      if (options?.allowLegacyUnmanifested !== true) {
        errors.push({
          entry: entry.name,
          error: "missing required pitchfork.json manifest",
        });
        continue;
      }

      try {
        const resolved = resolveWithinExtensionDir(realDir, relTarget);
        if (!fs.statSync(resolved).isFile()) {
          throw new Error(`entry must be a regular file: '${relTarget}'`);
        }
        const stemId = entry.name.replace(/\.(mjs|js)$/, "");
        const stemReg = registry.find((e) => e.id === stemId);
        if (stemReg && (stemReg.enabled === false || stemReg.approved !== true)) {
          continue;
        }
        if (this.has(stemId)) {
          throw new Error(`Extension already loaded: ${stemId}`);
        }
        const cacheBust = `?reload=${Date.now()}-${++this.#reloadCounter}`;
        const mod = (await import(`${pathToFileURL(resolved).href}${cacheBust}`)) as {
          default?: PitchforkExtension;
          extension?: PitchforkExtension;
        };
        const ext = mod.default ?? mod.extension;
        if (!ext || typeof ext.id !== "string" || typeof ext.setup !== "function") {
          throw new Error("Module must export a PitchforkExtension as default or 'extension'");
        }
        const reg = registry.find((e) => e.id === ext.id);
        if (reg && (reg.enabled === false || reg.approved !== true)) {
          continue;
        }
        // Always register legacy unmanifested files sandboxed (`trusted: false`):
        // NO raw `runtime`, NO token helpers, NO global registries, NO `settings.backend`,
        // and NEVER auto-grant `routes:public`.
        await this.register(ext, {
          source: "user",
          trusted: false,
          extensionDir: extBaseDir,
          capabilities: reg ? (reg.approvedCapabilities ?? []) : LEGACY_UNMANIFESTED_COMPAT_CAPS,
        });
        loaded.push(ext.id);
      } catch (err) {
        errors.push({
          entry: entry.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { loaded, errors };
  }

  #isBrokenSymlink(filePath: string): boolean {
    try {
      return fs.lstatSync(filePath).isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * Hot-reloads all user-installed extensions from `<dataDir>/extensions/` without restarting `fkd`
   * or disturbing built-in extensions.
   */
  async reloadUserExtensions(
    dir = path.join(this.#dataDir, "extensions"),
  ): Promise<ExtensionReloadResult> {
    const unloaded: string[] = [];
    for (const [id, rec] of Array.from(this.#loaded.entries()).reverse()) {
      if (rec.source !== "user") continue;
      await this.#teardownRecord(rec);
      if (this.#loaded.get(id)?.instanceToken === rec.instanceToken) {
        this.#loaded.delete(id);
      }
      unloaded.push(id);
    }

    const res = await this.loadFromDirectory(dir);
    this.#runtime.emitExtensionUpdated("*");
    return { loaded: res.loaded, unloaded, errors: res.errors };
  }

  async startServices(): Promise<{
    readonly errors: readonly { readonly extensionId: string; readonly error: string }[];
  }> {
    const errors: { extensionId: string; error: string }[] = [];
    if (this.#servicesStarted) return { errors };
    this.#servicesStarted = true;
    for (const rec of this.#loaded.values()) {
      for (const svc of rec.services) {
        try {
          await svc.start();
        } catch (err) {
          errors.push({
            extensionId: rec.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return { errors };
  }

  async stopAll(): Promise<void> {
    this.#servicesStarted = false;
    for (const rec of Array.from(this.#loaded.values()).reverse()) {
      await this.#teardownRecord(rec);
    }
    this.#loaded.clear();
  }

  listContributions(extensionId?: string): ExtensionContributions[] {
    const out: ExtensionContributions[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      out.push(
        Object.freeze({
          extensionId: id,
          views: Object.freeze(
            Array.from(rec.views.values(), (v) => cloneAndFreezeValue(v.descriptor)),
          ),
          panels: Object.freeze(rec.panels.map((p) => cloneAndFreezeValue(p))),
          commands: Object.freeze(
            Array.from(rec.commands.values(), (c) => cloneAndFreezeValue(c.descriptor)),
          ),
          tools: Object.freeze(rec.tools.map((t) => cloneAndFreezeValue(t))),
          providers: Object.freeze(rec.providerAdapters.map((a) => a.id())),
          decisionProviders: Object.freeze([...rec.decisionProviders]),
          routes: Object.freeze(
            rec.routes.map((r) =>
              Object.freeze({
                method: r.method,
                path: r.path,
                ...(r.public ? { public: true } : {}),
              }),
            ),
          ),
        }),
      );
    }
    return out;
  }

  async unload(id: string): Promise<boolean> {
    const rec = this.#loaded.get(id);
    if (!rec) return false;
    if (rec.source !== "user") {
      throw new Error(`Refusing to unload built-in extension '${id}'`);
    }
    if (this.#loaded.get(id)?.instanceToken === rec.instanceToken) {
      this.#loaded.delete(id);
    }
    await this.#teardownRecord(rec);
    return true;
  }

  listDecisionProviders(): DecisionModelProvider[] {
    return this.decisionProviders.list();
  }

  getDecisionProvider(id: string): DecisionModelProvider | undefined {
    return this.decisionProviders.get(id);
  }

  async decideWithDecisionProvider(
    providerId: string,
    request: DecisionRequest,
    config: DecisionModelProviderConfig = {},
  ) {
    return this.decisionProviders.decide(providerId, request, config);
  }

  listManifests(): ExtensionManifest[] {
    return Array.from(this.#loaded.values(), (rec) => ({
      id: rec.id,
      name: rec.name,
      version: rec.version,
      description: rec.description,
      views: Array.from(rec.views.values(), (v) => v.descriptor),
      commands: Array.from(rec.commands.values(), (c) => c.descriptor),
      tools: [...rec.tools],
    }));
  }

  async getView(extensionId: string, viewId: string): Promise<ExtensionViewPayload> {
    const rec = this.#loaded.get(extensionId);
    if (!rec) throw new Error(`Extension not found: ${extensionId}`);
    const view = rec.views.get(viewId);
    if (!view) throw new Error(`View '${viewId}' not found in extension '${extensionId}'`);
    return view.render();
  }

  async invokeAction(
    extensionId: string,
    actionId: string,
    payload: Record<string, unknown> = {},
  ): Promise<ExtensionActionResult> {
    const rec = this.#loaded.get(extensionId);
    if (!rec) throw new Error(`Extension not found: ${extensionId}`);
    const handler = rec.actions.get(actionId);
    if (!handler) throw new Error(`Action '${actionId}' not found in extension '${extensionId}'`);
    return handler(payload);
  }

  async runCommand(
    extensionId: string,
    commandName: string,
    args: readonly string[] = [],
  ): Promise<ExtensionCommandResult> {
    const rec = this.#loaded.get(extensionId);
    if (!rec) throw new Error(`Extension not found: ${extensionId}`);
    const cmd = rec.commands.get(commandName);
    if (!cmd) throw new Error(`Command '${commandName}' not found in extension '${extensionId}'`);
    return cmd.handler(args);
  }

  findRoute(
    extensionId: string,
    method: string,
    subPath: string,
  ): ExtensionRouteRegistration | undefined {
    const rec = this.#loaded.get(extensionId);
    if (!rec) return undefined;
    const normSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
    const route = rec.routes.find(
      (r) => r.method === method.toUpperCase() && (r.path === normSub || r.path === "*"),
    );
    if (!route) return undefined;
    return Object.freeze({ ...route, public: Boolean(route.public) });
  }

  getTasksSummary(): TasksSummary | undefined {
    for (const rec of this.#loaded.values()) {
      if (rec.tasksSummaryProvider) {
        try {
          return rec.tasksSummaryProvider();
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  getBundledSkillDirs(): string[] {
    const out: string[] = [];
    for (const rec of this.#loaded.values()) {
      if (rec.bundledSkillDir) out.push(rec.bundledSkillDir);
    }
    return out;
  }

  listIcons(extensionId: string): ExtensionIconDescriptor[] {
    const rec = this.#loaded.get(extensionId);
    if (!rec) return [];
    return Array.from(rec.bundledIcons.keys(), (name) => ({
      name,
      url: `/api/v1/extensions/${encodeURIComponent(extensionId)}/icons/${encodeURIComponent(name)}.svg`,
    }));
  }

  getIconAssetBytes(extensionId: string, name: string): Buffer | undefined {
    const rec = this.#loaded.get(extensionId);
    if (!rec) return undefined;
    const buf = rec.bundledIcons.get(name);
    return buf ? Buffer.from(buf) : undefined;
  }

  listThemes(extensionId?: string): ExtensionThemePack[] {
    const out: ExtensionThemePack[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      out.push(...rec.bundledThemes);
    }
    return out;
  }

  listAiServices(
    extensionId?: string,
  ): (ExtensionAiServiceDescriptor & { readonly extensionId: string })[] {
    const out: (ExtensionAiServiceDescriptor & { readonly extensionId: string })[] = [];
    for (const [extId, rec] of this.#loaded) {
      if (extensionId && extId !== extensionId) continue;
      for (const svc of rec.aiServices.values()) {
        out.push({
          extensionId: extId,
          id: svc.id,
          displayName: svc.displayName,
          ...(svc.description ? { description: svc.description } : {}),
          capabilities: {
            complete: typeof svc.complete === "function",
            transcribe: typeof svc.transcribe === "function",
            status: typeof svc.status === "function",
          },
        });
      }
    }
    return out;
  }

  async invokeAiComplete(
    extensionId: string,
    serviceId: string,
    req: ExtensionAiCompleteRequest,
  ): Promise<ExtensionAiCompleteResponse> {
    const svc = this.#loaded.get(extensionId)?.aiServices.get(serviceId);
    if (!svc || typeof svc.complete !== "function") {
      throw new Error(`AI complete service '${extensionId}/${serviceId}' not found`);
    }
    return runWithTimeout(svc.complete(req), 5_000, `ai.complete:${extensionId}/${serviceId}`);
  }

  async invokeAiTranscribe(
    extensionId: string,
    serviceId: string,
    req: ExtensionAiTranscribeRequest,
  ): Promise<ExtensionAiTranscribeResponse> {
    const svc = this.#loaded.get(extensionId)?.aiServices.get(serviceId);
    if (!svc || typeof svc.transcribe !== "function") {
      throw new Error(`AI transcribe service '${extensionId}/${serviceId}' not found`);
    }
    return runWithTimeout(svc.transcribe(req), 10_000, `ai.transcribe:${extensionId}/${serviceId}`);
  }

  async getAiStatus(extensionId: string, serviceId: string): Promise<ExtensionAiStatus> {
    const svc = this.#loaded.get(extensionId)?.aiServices.get(serviceId);
    if (!svc || typeof svc.status !== "function") {
      throw new Error(`AI status service '${extensionId}/${serviceId}' not found`);
    }
    return runWithTimeout(svc.status(), 5_000, `ai.status:${extensionId}/${serviceId}`);
  }

  getHookHealth(extensionId?: string): ExtensionHookHealth[] {
    if (extensionId) {
      const one = this.#runtime.hooks.getHealth(extensionId);
      return one ? [one] : [];
    }
    return this.#runtime.hooks.listHealth();
  }

  getConfigSchema(extensionId: string): Readonly<Record<string, unknown>> | undefined {
    return this.#loaded.get(extensionId)?.registerOptions?.configSchema;
  }

  resetHookHealth(extensionId: string): void {
    this.#runtime.hooks.resetHealth(extensionId);
    this.#runtime.resolveOperationalAlert(`ext-cb:${extensionId}`);
  }

  getExtensionStatus(extensionId: string): {
    readonly needsConfiguration: boolean;
    readonly message?: string;
  } {
    const rec = this.#loaded.get(extensionId);
    if (!rec?.needsConfigurationMessage) return { needsConfiguration: false };
    return { needsConfiguration: true, message: rec.needsConfigurationMessage };
  }

  listRpcMethods(extensionId?: string): {
    readonly extensionId: string;
    readonly method: string;
    readonly description?: string;
    readonly tags?: readonly string[];
  }[] {
    const out: {
      extensionId: string;
      method: string;
      description?: string;
      tags?: readonly string[];
    }[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      for (const [method, entry] of rec.rpcHandlers) {
        out.push({
          extensionId: id,
          method,
          ...(entry.contract.description ? { description: entry.contract.description } : {}),
          ...(entry.contract.tags ? { tags: [...entry.contract.tags] } : {}),
        });
      }
    }
    return out;
  }

  async invokeRpc(
    extensionId: string,
    method: string,
    input: unknown,
    callerId?: string,
  ): Promise<unknown> {
    const rec = this.#loaded.get(extensionId);
    if (!rec || rec.disposed) {
      throw new RpcError("not_found", `Extension not found: ${extensionId}`);
    }
    const entry = rec.rpcHandlers.get(method);
    if (!entry) {
      throw new RpcError("not_found", `RPC method '${method}' not found in '${extensionId}'`);
    }
    const expectedToken = rec.instanceToken;
    const validatedInput = await validateRpcValue(
      entry.contract.input,
      input,
      `RPC '${extensionId}.${method}' input`,
    );
    const liveRec = this.#loaded.get(extensionId);
    if (
      !liveRec ||
      liveRec.disposed ||
      liveRec.instanceToken !== expectedToken ||
      liveRec.rpcHandlers.get(method) !== entry
    ) {
      throw new RpcError(
        "conflict",
        `Extension '${extensionId}' was reloaded or unloaded during RPC validation`,
      );
    }
    let result: unknown;
    try {
      result = await entry.handler(validatedInput, {
        extensionId,
        method,
        ...(callerId ? { callerId } : {}),
        signal: liveRec.abortController.signal,
        invalidate: (tags) => {
          if (tags.length > 0 && !liveRec.disposed) {
            this.#runtime.emitExtensionRpcInvalidated(extensionId, tags);
          }
        },
      });
    } catch (err) {
      if (isRpcError(err)) {
        throw new RpcError(err.code, err.message, err.details);
      }
      throw err;
    }
    return validateRpcValue(entry.contract.output, result, `RPC '${extensionId}.${method}' output`);
  }

  listSchedules(
    extensionId?: string,
  ): (ExtensionScheduleInfo & { readonly extensionId: string })[] {
    const out: (ExtensionScheduleInfo & { readonly extensionId: string })[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      for (const s of rec.schedules.values()) {
        out.push({
          extensionId: id,
          name: s.name,
          cron: s.cron,
          nextRunAt: s.nextRunAt ? s.nextRunAt.toISOString() : null,
          lastRunAt: s.lastRunAt,
          running: s.running,
          consecutiveFailures: s.consecutiveFailures,
          tripped: s.tripped,
          ...(s.lastError ? { lastError: s.lastError } : {}),
        });
      }
    }
    return out;
  }

  getAgentConfigs(extensionId?: string): readonly ExtensionAgentConfig[] {
    const out: ExtensionAgentConfig[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      out.push(...rec.agentConfigs);
    }
    return out;
  }

  /**
   * Returns contributed MCP servers strictly AFTER mandatory async DNS-resolved
   * SSRF and redirect-hop validation, rewritten with the validated canonical final URL.
   * Never returns unverified endpoints.
   */
  async getContributedMcpServers(
    extensionId?: string,
    options?: {
      readonly lookupFn?: OutboundLookupFn;
      readonly redirectProbe?: McpRedirectProbeFn;
    },
  ): Promise<(ExtensionContributedMcpServer & { readonly extensionId: string })[]> {
    const out: (ExtensionContributedMcpServer & { readonly extensionId: string })[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      for (const srv of rec.contributedMcpServers) {
        try {
          const validated = await validateContributedMcpServerUrlAsync(srv.url, options);
          out.push({ ...srv, url: validated.url.href, extensionId: id });
        } catch (err) {
          console.warn(
            `[extensions] blocked contributed MCP server '${id}:${srv.name}':`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    return out;
  }

  async getContributedMcpServersVerified(
    extensionId?: string,
    options?: {
      readonly lookupFn?: OutboundLookupFn;
      readonly redirectProbe?: McpRedirectProbeFn;
    },
  ): Promise<(ExtensionContributedMcpServer & { readonly extensionId: string })[]> {
    return this.getContributedMcpServers(extensionId, options);
  }

  async getContributedProviderEnv(extensionId?: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      for (const provider of rec.envProviders) {
        if (typeof provider === "function") {
          Object.assign(out, await provider());
        } else if (Array.isArray(provider)) {
          for (const item of provider) {
            out[item.key] = item.value;
          }
        } else {
          Object.assign(out, provider);
        }
      }
    }
    return out;
  }

  async runProviderEnvHealthChecks(extensionId?: string): Promise<
    (ProviderEnvHealthResult & {
      readonly extensionId: string;
      readonly id: string;
      readonly label: string;
    })[]
  > {
    const out: (ProviderEnvHealthResult & {
      readonly extensionId: string;
      readonly id: string;
      readonly label: string;
    })[] = [];
    for (const [id, rec] of this.#loaded) {
      if (extensionId && id !== extensionId) continue;
      for (const check of rec.envHealthChecks.values()) {
        try {
          const res = await check.check();
          out.push({ ...res, extensionId: id, id: check.id, label: check.label });
        } catch (err) {
          out.push({
            extensionId: id,
            id: check.id,
            label: check.label,
            ok: false,
            name: check.label,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return out;
  }
}
