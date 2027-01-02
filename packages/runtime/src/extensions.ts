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
  ExtensionActionResult,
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
  ExtensionContributions,
  ExtensionHookHealth,
  ExtensionHookOptions,
  ExtensionIconDescriptor,
  ExtensionManifest,
  ExtensionNetApi,
  ExtensionReloadResult,
  ExtensionThemePack,
  ExtensionToolDescriptor,
  ExtensionViewDescriptor,
  ExtensionViewPayload,
  ExtensionWebPanelDescriptor,
  ProviderAdapter,
  SettingFieldSchema,
  SettingsBackend,
  TasksSummary,
} from "@pitchfork/core";
import { assertValidProviderAdapter, normalizeAttentionOptions } from "@pitchfork/core";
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
import { createSafeOutboundFetch } from "./extension-net.js";
import { type HookHandler, type HookName, runWithTimeout } from "./hooks.js";
import type { ExternalMcpToolHandler, McpToolDefinition, PitchforkMcpServer } from "./mcp.js";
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
  /** `api.attention` helper (requires `attention:write` for sandboxed/external extensions). */
  readonly attention: ExtensionAttentionApi;
  /** Single-file rich settings API backed by `<dataDir>/settings.json`. */
  readonly settings: ExtensionSettingsApi;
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
}

export interface ExtensionHostOptions {
  readonly runtime: PitchforkRuntime;
  readonly mcp: PitchforkMcpServer;
  readonly dataDir: string;
  readonly settings?: SettingsBackend;
  readonly getSocketPath?: () => string | undefined;
  readonly outboundFetch?: ExtensionNetApi["fetch"];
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
    // Revoke retained API closures immediately before any awaitable stop().
    rec.disposed = true;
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

      const extDataDir = path.join(this.#dataDir, "ext", extId);
      fs.mkdirSync(extDataDir, { recursive: true });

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
      };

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
          | "hooks",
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
          if (this.#settings) {
            const unsub = this.#settings.registerExtensionSchema(
              extId,
              extName,
              description ?? extDescription,
              fields,
            );
            rec.unsubscribers.push(unsub);
            assertConfigSchemaValid(this.#settings.getExtensionSettings(extId), "load");
          } else {
            fallbackSchema = fields;
            const initial: Record<string, unknown> = {};
            for (const f of fields) initial[f.key] = f.default;
            assertConfigSchemaValid({ ...initial, ...fallbackValues }, "load");
          }
        },
        get: <T extends object = Record<string, unknown>>(): T => {
          assertActive();
          requireCapability("settings", "settings.get");
          if (this.#settings) {
            return this.#settings.getExtensionSettings<T>(extId);
          }
          const out: Record<string, unknown> = {};
          for (const f of fallbackSchema) out[f.key] = f.default;
          return { ...out, ...fallbackValues } as T;
        },
        update: <T extends object = Record<string, unknown>>(patch: Partial<T>): T => {
          assertActive();
          requireCapability("settings", "settings.update");
          const current = settingsBase.get<Record<string, unknown>>();
          assertConfigSchemaValid({ ...current, ...patch }, "update");
          if (this.#settings) {
            return this.#settings.updateExtensionSettings<T>(extId, patch);
          }
          fallbackValues = { ...fallbackValues, ...patch };
          const resolved = settingsBase.get<T>();
          for (const fn of fallbackListeners) {
            if (!rec.disposed) fn(resolved as Record<string, unknown>);
          }
          return resolved;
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

      const commonApi = {
        extensionId: extId,
        attention: attentionApi,
        dataDir: extDataDir,
        settings: settingsApi,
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
          this.#mcp.registerTool(def, handler);
          const desc = {
            name: def.name,
            description: def.description,
            supervisorOnly: def.supervisorOnly,
          };
          rec.tools.push(desc);
        },
        unregisterTool: (name: string) => {
          assertActive();
          requireCapability("tools", "unregisterTool");
          const idx = rec.tools.findIndex((t) => t.name === name);
          if (idx < 0) {
            throw new Error(`Tool '${name}' is not owned by extension '${extId}'`);
          }
          this.#mcp.unregisterTool(name);
          rec.tools.splice(idx, 1);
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
}
