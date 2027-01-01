import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
  DecisionModelProvider,
  DecisionModelProviderConfig,
  DecisionRequest,
  ExtensionActionResult,
  ExtensionCommandDescriptor,
  ExtensionCommandResult,
  ExtensionManifest,
  ExtensionReloadResult,
  ExtensionToolDescriptor,
  ExtensionViewDescriptor,
  ExtensionViewPayload,
  ProviderAdapter,
  SettingFieldSchema,
  SettingsBackend,
  TasksSummary,
} from "@pitchfork/core";
import { DecisionProviderRegistry } from "./decision-providers.js";
import type { PitchforkRuntime, RuntimeEventListener } from "./engine.js";
import type { HookHandler, HookName } from "./hooks.js";
import type { ExternalMcpToolHandler, McpToolDefinition, PitchforkMcpServer } from "./mcp.js";
import type { ThreadTokenClaims } from "./tokens.js";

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
  /** Full single-file settings backend (available to settings UI / tooling extensions). */
  readonly backend?: SettingsBackend;
}

export interface ExtensionApi {
  readonly extensionId: string;
  readonly runtime: PitchforkRuntime;
  readonly dataDir: string;
  /** Single-file rich settings API backed by `<dataDir>/settings.json`. */
  readonly settings: ExtensionSettingsApi;
  /** Live daemon socket path (if bound) so scripts/tools can reach `fkd` directly. */
  getSocketPath(): string | undefined;
  /** Live daemon MCP endpoint URL. */
  getMcpUrl(): string;
  /** Opens (or returns) this extension's isolated SQLite WAL database under `<dataDir>/ext/<id>.db`. */
  openSqlite(name?: string): DatabaseSync;
  /** Mints a short-lived capability-scoped MCP bearer token (revoke via `revokeToken` in `finally`). */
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
  registerService(service: ExtensionServiceHandle): void;
  registerRoute(route: ExtensionRouteRegistration): void;
  registerProvider(adapter: ProviderAdapter): void;
  readonly decisionProviders: DecisionProviderRegistry;
  registerDecisionProvider(provider: DecisionModelProvider): { dispose: () => void };
  registerTasksSummaryProvider?(provider: ExtensionTasksSummaryProvider): void;
  onHook<K extends HookName>(hook: K, handler: HookHandler<K>): () => void;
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

interface LoadedExtensionRecord {
  readonly ext: PitchforkExtension;
  readonly source: "builtin" | "user";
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
  tasksSummaryProvider?: ExtensionTasksSummaryProvider;
  readonly unsubscribers: (() => void)[];
  readonly databases: DatabaseSync[];
  readonly decisionProviders: DecisionModelProvider[];
}

export interface ExtensionHostOptions {
  readonly runtime: PitchforkRuntime;
  readonly mcp: PitchforkMcpServer;
  readonly dataDir: string;
  readonly settings?: SettingsBackend;
  readonly getSocketPath?: () => string | undefined;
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
  readonly #loaded = new Map<string, LoadedExtensionRecord>();
  readonly decisionProviders = new DecisionProviderRegistry();
  #servicesStarted = false;
  #reloadCounter = 0;

  constructor(options: ExtensionHostOptions) {
    this.#runtime = options.runtime;
    this.#mcp = options.mcp;
    this.#dataDir = path.resolve(options.dataDir);
    if (options.settings) this.#settings = options.settings;
    this.#getSocketPath = options.getSocketPath ?? (() => undefined);
  }

  async register(
    ext: PitchforkExtension,
    options?: { readonly source?: "builtin" | "user" },
  ): Promise<void> {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(ext.id)) {
      throw new Error(`Invalid extension id '${ext.id}' (must be lowercase alphanumeric/kebab)`);
    }
    if (this.#loaded.has(ext.id)) {
      throw new Error(`Extension already loaded: ${ext.id}`);
    }

    const extDataDir = path.join(this.#dataDir, "ext", ext.id);
    fs.mkdirSync(extDataDir, { recursive: true });

    const rec: LoadedExtensionRecord = {
      ext,
      source: options?.source ?? "builtin",
      views: new Map(),
      actions: new Map(),
      commands: new Map(),
      tools: [],
      services: [],
      routes: [],
      unsubscribers: [],
      databases: [],
      decisionProviders: [],
    };

    // Fallback in-memory settings when ExtensionHost is created standalone in unit tests.
    let fallbackSchema: readonly SettingFieldSchema[] = [];
    let fallbackValues: Record<string, unknown> = {};
    const fallbackListeners = new Set<(next: Record<string, unknown>) => void>();

    const settingsApi: ExtensionSettingsApi = this.#settings
      ? {
          backend: this.#settings,
          define: (fields, description) => {
            const unsub = this.#settings!.registerExtensionSchema(
              ext.id,
              ext.name,
              description ?? ext.description,
              fields,
            );
            rec.unsubscribers.push(unsub);
          },
          get: <T extends object = Record<string, unknown>>() =>
            this.#settings!.getExtensionSettings<T>(ext.id),
          update: <T extends object = Record<string, unknown>>(patch: Partial<T>) =>
            this.#settings!.updateExtensionSettings<T>(ext.id, patch),
          onChange: (listener) => {
            const unsub = this.#settings!.onExtensionChange(ext.id, listener);
            rec.unsubscribers.push(unsub);
            return unsub;
          },
        }
      : {
          define: (fields) => {
            fallbackSchema = fields;
          },
          get: <T extends object = Record<string, unknown>>() => {
            const out: Record<string, unknown> = {};
            for (const f of fallbackSchema) out[f.key] = f.default;
            return { ...out, ...fallbackValues } as T;
          },
          update: <T extends object = Record<string, unknown>>(patch: Partial<T>) => {
            fallbackValues = { ...fallbackValues, ...patch };
            const resolved = settingsApi.get<T>();
            for (const fn of fallbackListeners) fn(resolved as Record<string, unknown>);
            return resolved;
          },
          onChange: (listener) => {
            fallbackListeners.add(listener);
            const unsub = () => fallbackListeners.delete(listener);
            rec.unsubscribers.push(unsub);
            return unsub;
          },
        };

    const api: ExtensionApi = {
      extensionId: ext.id,
      runtime: this.#runtime,
      dataDir: extDataDir,
      settings: settingsApi,
      getSocketPath: () => this.#getSocketPath(),
      getMcpUrl: () => this.#runtime.getMcpUrl(),
      openSqlite: (name = "state") => {
        const safe = name.replace(/[^a-zA-Z0-9_-]/g, "_");
        const dbPath = path.join(extDataDir, `${safe}.db`);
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
      issueEphemeralToken: (claims) => this.#runtime.tokens.issue(claims),
      revokeToken: (token) => this.#runtime.tokens.revokeToken(token),
      registerTool: (def, handler) => {
        this.#mcp.registerTool(def, handler);
        const idx = rec.tools.findIndex((t) => t.name === def.name);
        const desc = {
          name: def.name,
          description: def.description,
          supervisorOnly: def.supervisorOnly,
        };
        if (idx >= 0) rec.tools[idx] = desc;
        else rec.tools.push(desc);
      },
      unregisterTool: (name) => {
        this.#mcp.unregisterTool(name);
        const idx = rec.tools.findIndex((t) => t.name === name);
        if (idx >= 0) rec.tools.splice(idx, 1);
      },
      registerView: (descriptor, render) => {
        rec.views.set(descriptor.id, { descriptor, render });
      },
      registerAction: (actionId, handler) => {
        rec.actions.set(actionId, handler);
      },
      registerCommand: (descriptor, handler) => {
        rec.commands.set(descriptor.name, { descriptor, handler });
      },
      registerService: (service) => {
        rec.services.push(service);
      },
      registerRoute: (route) => {
        rec.routes.push(route);
      },
      registerProvider: (adapter) => {
        this.#runtime.providers.register(adapter);
      },
      decisionProviders: this.decisionProviders,
      registerDecisionProvider: (provider) => {
        const handle = this.decisionProviders.register(provider, ext.id);
        rec.decisionProviders.push(provider);
        return handle;
      },
      registerTasksSummaryProvider: (provider) => {
        rec.tasksSummaryProvider = provider;
      },
      onHook: (hook, handler) => {
        const unsub = this.#runtime.onHook(hook, handler, ext.id);
        rec.unsubscribers.push(unsub);
        return unsub;
      },
      recheckHook: (hook) => {
        this.#runtime.recheckHook(hook);
      },
      onEvent: (listener) => {
        const unsub = this.#runtime.onEvent(listener);
        rec.unsubscribers.push(unsub);
        return unsub;
      },
      emitUpdate: (viewId) => {
        this.#runtime.emitExtensionUpdated(ext.id, viewId);
      },
    };

    try {
      await ext.setup(api);
      this.#loaded.set(ext.id, rec);
      if (this.#servicesStarted) {
        for (const svc of rec.services) {
          try {
            await svc.start();
          } catch {
            // Isolate faulty user service start failures from daemon lifecycle.
          }
        }
      }
    } catch (err) {
      // Clean up partial registrations on failed setup.
      for (const tool of rec.tools) {
        this.#mcp.unregisterTool(tool.name);
      }
      for (const dp of rec.decisionProviders) {
        this.decisionProviders.unregisterInstance(dp);
      }
      for (const unsub of rec.unsubscribers) unsub();
      for (const db of rec.databases) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  /**
   * Discovers and loads user extensions from `<dataDir>/extensions/` (or a custom directory):
   * supports standalone `*.mjs` / `*.js` files or subdirectories containing `index.mjs` / `index.js`.
   * Each module exports a `PitchforkExtension` as default export (or `extension` named export).
   */
  async loadFromDirectory(dir = path.join(this.#dataDir, "extensions")): Promise<{
    readonly loaded: readonly string[];
    readonly errors: readonly { readonly entry: string; readonly error: string }[];
  }> {
    const loaded: string[] = [];
    const errors: { entry: string; error: string }[] = [];
    if (!fs.existsSync(dir)) {
      return { loaded, errors };
    }

    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      let targetFile: string | null = null;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
        targetFile = full;
      } else if (entry.isDirectory()) {
        for (const candidate of ["index.mjs", "index.js", "dist/index.js"]) {
          const p = path.join(full, candidate);
          if (fs.existsSync(p)) {
            targetFile = p;
            break;
          }
        }
      }
      if (!targetFile) continue;

      try {
        const cacheBust = `?reload=${Date.now()}-${++this.#reloadCounter}`;
        const mod = (await import(`${pathToFileURL(targetFile).href}${cacheBust}`)) as {
          default?: PitchforkExtension;
          extension?: PitchforkExtension;
        };
        const ext = mod.default ?? mod.extension;
        if (!ext || typeof ext.id !== "string" || typeof ext.setup !== "function") {
          throw new Error("Module must export a PitchforkExtension as default or 'extension'");
        }
        await this.register(ext, { source: "user" });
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
      for (const svc of rec.services) {
        try {
          await svc.stop();
        } catch {
          // ignore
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
      for (const db of rec.databases) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      this.#loaded.delete(id);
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
            extensionId: rec.ext.id,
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
      for (const svc of rec.services) {
        try {
          await svc.stop();
        } catch {
          // ignore shutdown errors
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
      for (const db of rec.databases) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
    this.#loaded.clear();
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
      id: rec.ext.id,
      name: rec.ext.name,
      version: rec.ext.version,
      description: rec.ext.description,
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
    return rec.routes.find(
      (r) => r.method === method.toUpperCase() && (r.path === normSub || r.path === "*"),
    );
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
}
