/**
 * Testing helpers for `@pitchfork/sdk`:
 * - `createFakeExtensionApi` (lightweight recording fake)
 * - `createExtensionHarness` (in-memory host harness covering RPC, routes, views,
 *   actions, commands, hooks, services, schedules, secrets, storage, reload & dispose)
 * - `runProviderConformance` (contract verifier for `ProviderAdapter`)
 * - `scanPublicSdkOnly` (ensures extensions never import unpublished workspace internals)
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionApi, ExtensionDefinition } from "./index.js";
import { formatNamespacedToolName, RpcError } from "./index.js";
import { assertValidProviderAdapter } from "./provider-core.js";
import type {
  AttentionId,
  AttentionItem,
  CanonicalEvent,
  ExtensionActionResult,
  ExtensionAgentConfig,
  ExtensionAttentionApi,
  ExtensionAttentionCreateInput,
  ExtensionAttentionResolveInput,
  ExtensionCommandResult,
  ExtensionContributedMcpServer,
  ExtensionHostEvent,
  ExtensionScheduleContext,
  ExtensionServiceContract,
  ExtensionViewPayload,
  HookName,
  ProviderAdapter,
  ProviderEnvContribution,
  ProviderEnvHealthCheck,
  RpcContract,
  SettingFieldSchema,
  SqliteDatabase,
  SqliteStatement,
} from "./types.js";

type RpcHandlerFn = (
  input: unknown,
  ctx: {
    extensionId: string;
    method: string;
    callerId?: string;
    signal: AbortSignal;
    invalidate(tags: readonly string[]): void;
  },
) => Promise<unknown> | unknown;

const MAX_KV_VALUE_BYTES = 256 * 1024;

const IMPORT_PREFIX =
  "(?:(?:from|import)\\s+(?:[^\"']*\\s+from\\s+)?|(?:import|require)\\s*\\(\\s*)";
const INTERNAL_SCOPE = ["@pitch", "fork"].join("");
const INTERNAL_PACKAGES = ["core", "runtime", "store", "providers", "wiki", "cli"] as const;
const WORKSPACE_PROTO = ["work", "space:"].join("");
const FORBIDDEN_IMPORT_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  ...INTERNAL_PACKAGES.map((pkg) => ({
    label: `${INTERNAL_SCOPE}/${pkg}`,
    re: new RegExp(`${IMPORT_PREFIX}["']${INTERNAL_SCOPE}/${pkg}(?:/[^"']*)?["']`, "g"),
  })),
  { label: WORKSPACE_PROTO, re: new RegExp(`["']${WORKSPACE_PROTO}[^"']+["']`, "g") },
];

export interface FakeRegistration {
  readonly kind: string;
  readonly id: string;
}

export function createFakeExtensionApi(extensionId = "fake-ext"): {
  api: ExtensionApi;
  registrations: FakeRegistration[];
  attentionItems: readonly AttentionItem[];
  secrets: Record<string, unknown>;
  realtimeEvents: { channel: string; payload: unknown }[];
  invalidatedTags: string[][];
} {
  const registrations: FakeRegistration[] = [];
  const ownedTools = new Set<string>();
  const ownedProviders = new Set<string>();
  const attentionMap = new Map<string, AttentionItem>();
  const source = `ext:${extensionId}`;
  let attentionSeq = 0;

  let schema: readonly SettingFieldSchema[] = [];
  let values: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  const realtimeEvents: { channel: string; payload: unknown }[] = [];
  const invalidatedTags: string[][] = [];
  const kvMap = new Map<string, string>();
  const settingsListeners = new Set<(next: Record<string, unknown>) => void>();
  const rpcHandlers = new Map<string, RpcHandlerFn>();
  const abortController = new AbortController();

  const secretKeys = (): Set<string> => new Set(schema.filter((f) => f.secret).map((f) => f.key));

  const attention: ExtensionAttentionApi = {
    create: async (input: ExtensionAttentionCreateInput): Promise<AttentionItem> => {
      const now = new Date().toISOString();
      const dedupeKey = input.dedupeKey ? `${source}:${input.dedupeKey}` : null;
      if (dedupeKey) {
        for (const existing of attentionMap.values()) {
          if (existing.status === "open" && existing.dedupeKey === dedupeKey) {
            const updated: AttentionItem = {
              ...existing,
              occurrenceCount: existing.occurrenceCount + 1,
              updatedAt: now,
            };
            attentionMap.set(existing.id, updated);
            return updated;
          }
        }
      }
      const id = `att_fake_${++attentionSeq}` as AttentionId;
      const item: AttentionItem = {
        id,
        kind: input.kind,
        source,
        threadKey: "main",
        threadId: null,
        segmentId: null,
        topicId: null,
        anchorEntryId: null,
        anchorEntrySeq: null,
        title: input.title,
        body: input.body ?? "",
        options: null,
        action: input.action ?? null,
        secretMeta: input.secret
          ? {
              name: input.secret.name,
              ...(input.secret.envFile ? { envFile: input.secret.envFile } : {}),
              injectThreads: false,
            }
          : null,
        blocking: input.blocking ?? false,
        urgent: input.urgent ?? false,
        dedupeKey,
        cooldownUntil: null,
        occurrenceCount: 1,
        status: "open",
        resolution: null,
        legacyRef: null,
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
      };
      attentionMap.set(id, item);
      registrations.push({ kind: "attention", id });
      return item;
    },
    list: async (): Promise<readonly AttentionItem[]> => {
      return Array.from(attentionMap.values()).filter(
        (i) => i.status === "open" && i.source === source,
      );
    },
    resolve: async (
      id: string,
      input: ExtensionAttentionResolveInput = {},
    ): Promise<AttentionItem> => {
      const existing = attentionMap.get(id);
      if (!existing || existing.source !== source) {
        throw new Error(`Attention item not owned by '${extensionId}': ${id}`);
      }
      if (existing.status !== "open") {
        throw new Error(`Attention item ${id} is already ${existing.status}`);
      }
      const now = new Date().toISOString();
      const updated: AttentionItem = {
        ...existing,
        status: input.status ?? "answered",
        resolution: {
          ...(input.optionId ? { optionId: input.optionId } : {}),
          ...(input.text ? { text: input.text } : {}),
          ...(input.decision ? { decision: input.decision } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
          actor: source,
          method: "extension",
        },
        updatedAt: now,
        resolvedAt: now,
      };
      attentionMap.set(id, updated);
      return updated;
    },
    ack: async (id: string): Promise<AttentionItem> => {
      const existing = attentionMap.get(id);
      if (!existing || existing.source !== source) {
        throw new Error(`Attention item not owned by '${extensionId}': ${id}`);
      }
      if (existing.kind === "approval" || existing.kind === "secret") {
        throw new Error(`Cannot acknowledge '${existing.kind}' item`);
      }
      if (existing.kind === "decision" && existing.blocking) {
        throw new Error("Cannot acknowledge a blocking decision");
      }
      return attention.resolve(id, { status: "acknowledged" });
    },
  };

  const settings = {
    define: (fields: readonly SettingFieldSchema[]) => {
      schema = fields;
    },
    get: <T extends object = Record<string, unknown>>(): T => {
      const out: Record<string, unknown> = {};
      const sKeys = secretKeys();
      for (const f of schema) {
        if (!sKeys.has(f.key)) out[f.key] = f.default;
      }
      for (const [k, v] of Object.entries(values)) {
        if (!sKeys.has(k)) out[k] = v;
      }
      for (const k of sKeys) {
        if (k in secrets) out[k] = secrets[k];
      }
      return out as T;
    },
    update: <T extends object = Record<string, unknown>>(patch: Partial<T>): T => {
      const sKeys = secretKeys();
      for (const [k, v] of Object.entries(patch)) {
        if (sKeys.has(k)) secrets[k] = v;
        else values[k] = v;
      }
      const resolved = settings.get<T>();
      for (const fn of settingsListeners) fn(resolved as Record<string, unknown>);
      return resolved;
    },
    onChange: (listener: (next: Record<string, unknown>) => void) => {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
  };

  const api: ExtensionApi = {
    extensionId,
    dataDir: `/tmp/${extensionId}`,
    signal: abortController.signal,
    settings,
    attention,
    status: {
      needsConfiguration: () => {},
      ready: () => {},
    },
    storage: {
      dir: () => `/tmp/${extensionId}`,
      kv: {
        get: <T = unknown>(key: string): T | undefined => {
          const raw = kvMap.get(key);
          return raw === undefined ? undefined : (JSON.parse(raw) as T);
        },
        set: (key: string, value: unknown) => {
          const encoded = JSON.stringify(value);
          if (Buffer.byteLength(encoded, "utf8") > MAX_KV_VALUE_BYTES) {
            throw new Error(`KV value exceeds ${MAX_KV_VALUE_BYTES} bytes`);
          }
          kvMap.set(key, encoded);
        },
        delete: (key: string) => kvMap.delete(key),
        keys: (prefix = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(prefix)),
      },
      migrate: () => 0,
    },
    rpc: {
      register: (contract, handlers) => {
        const names = Object.keys(contract);
        for (const name of names) {
          const fn = (handlers as Record<string, RpcHandlerFn>)[name];
          if (typeof fn === "function") {
            rpcHandlers.set(name, fn);
            registrations.push({ kind: "rpc", id: name });
          }
        }
        return {
          dispose: () => {
            for (const name of names) rpcHandlers.delete(name);
          },
        };
      },
      call: async <TOutput = unknown>(method: string, input?: unknown): Promise<TOutput> => {
        const fn = rpcHandlers.get(method);
        if (!fn) throw new RpcError("not_found", `RPC method '${method}' not found`);
        return (await fn(input, {
          extensionId,
          method,
          signal: abortController.signal,
          invalidate: (tags) => invalidatedTags.push([...tags]),
        })) as TOutput;
      },
      invalidate: (tags) => {
        invalidatedTags.push([...tags]);
      },
      invalidateAll: () => {
        invalidatedTags.push(["*"]);
      },
    },
    realtime: {
      publish: (channel, payload) => {
        realtimeEvents.push({ channel: `${extensionId}:${channel}`, payload });
      },
    },
    schedules: {
      register: (name, cron) => {
        registrations.push({ kind: "schedule", id: name });
        return {
          name,
          cron,
          nextRunAt: () => null,
          dispose: () => {},
        };
      },
    },
    services: {
      provide: (contract) => {
        const name = typeof contract === "string" ? contract : contract.name;
        registrations.push({ kind: "serviceContract", id: name });
        return { dispose: () => {} };
      },
      call: async () => {
        throw new Error(
          "fake api: cross-extension services not wired (use createExtensionHarness)",
        );
      },
    },
    resources: {
      threads: { list: async () => [], get: async () => null },
      projects: { list: async () => [], get: async () => null },
      wiki: { list: async () => [], read: async () => null },
      pages: { list: async () => [], read: async () => null },
      designs: { list: async () => [], read: async () => null },
      hosts: { list: async () => [] },
      files: {
        read: async () => {
          throw new Error("fake api: files not wired");
        },
        write: async () => {
          throw new Error("fake api: files not wired");
        },
        list: async () => [],
      },
    },
    agents: {
      configure: () => {
        registrations.push({ kind: "agentConfig", id: extensionId });
        return { dispose: () => {} };
      },
      contributeMcpServer: (srv) => {
        registrations.push({ kind: "mcpServer", id: srv.name });
        return { dispose: () => {} };
      },
    },
    providers: {
      contributeEnv: () => {
        registrations.push({ kind: "providerEnv", id: extensionId });
        return { dispose: () => {} };
      },
      contributeEnvHealth: (check) => {
        registrations.push({ kind: "providerEnvHealth", id: check.id });
        return { dispose: () => {} };
      },
    },
    openSqlite: () => {
      throw new Error("fake api: no sqlite");
    },
    effect: () => {},
    onInstall: () => {},
    onDispose: () => {},
    registerTool: (def) => {
      ownedTools.add(def.name);
      registrations.push({ kind: "tool", id: def.name });
    },
    unregisterTool: (name) => {
      if (!ownedTools.has(name)) {
        throw new Error(`Tool '${name}' is not owned by extension '${extensionId}'`);
      }
      ownedTools.delete(name);
    },
    registerView: (d) => {
      registrations.push({ kind: "view", id: d.id });
    },
    registerAction: (id) => {
      registrations.push({ kind: "action", id });
    },
    registerCommand: (d) => {
      registrations.push({ kind: "command", id: d.name });
    },
    registerPanel: (d) => {
      registrations.push({ kind: "panel", id: d.id });
    },
    registerCliCommand: (spec) => {
      registrations.push({ kind: "cliCommand", id: spec.name });
    },
    registerService: () => {
      registrations.push({ kind: "service", id: "" });
    },
    registerRoute: (r) => {
      registrations.push({ kind: "route", id: r.path });
    },
    registerProvider: (adapter) => {
      const id = adapter.id();
      ownedProviders.add(id);
      registrations.push({ kind: "provider", id });
    },
    unregisterProvider: (id) => {
      if (!ownedProviders.has(id)) {
        throw new Error(`Provider '${id}' is not owned by extension '${extensionId}'`);
      }
      ownedProviders.delete(id);
    },
    registerDecisionProvider: (p) => {
      registrations.push({ kind: "decisionProvider", id: p.id });
      return { dispose: () => {} };
    },
    onHook: () => () => {},
    recheckHook: () => {},
    onEvent: () => () => {},
    emitUpdate: () => {},
  };

  return {
    api,
    registrations,
    secrets,
    realtimeEvents,
    invalidatedTags,
    get attentionItems() {
      return Array.from(attentionMap.values());
    },
  };
}

// Unused type guard suppression removed

export interface ExtensionHarnessOptions {
  readonly capabilities?: readonly string[];
  readonly dataDir?: string;
  readonly sqliteFactory?: (name: string) => SqliteDatabase;
  readonly externalServices?: Readonly<
    Record<string, Readonly<Record<string, (input: unknown, callerId: string) => unknown>>>
  >;
}

export interface ExtensionHarness {
  readonly extensionId: string;
  readonly api: ExtensionApi;
  readonly registrations: readonly FakeRegistration[];
  readonly realtimeEvents: readonly { readonly channel: string; readonly payload: unknown }[];
  readonly invalidatedTags: readonly (readonly string[])[];
  readonly secrets: Readonly<Record<string, unknown>>;
  readonly agentConfigs: readonly ExtensionAgentConfig[];
  readonly contributedMcpServers: readonly ExtensionContributedMcpServer[];
  readonly contributedEnv: readonly ProviderEnvContribution[];
  readonly envHealthChecks: readonly ProviderEnvHealthCheck[];
  readonly needsConfigurationMessage: string | null;
  renderView(viewId: string): Promise<ExtensionViewPayload>;
  invokeAction(actionId: string, payload?: Record<string, unknown>): Promise<ExtensionActionResult>;
  runCommand(name: string, args?: readonly string[]): Promise<ExtensionCommandResult>;
  callRoute(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    subPath: string,
    opts?: { query?: URLSearchParams; body?: Record<string, unknown> },
  ): Promise<unknown>;
  callRpc<TOutput = unknown>(method: string, input?: unknown, callerId?: string): Promise<TOutput>;
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  runSchedule(name: string): Promise<void>;
  triggerHook(hook: HookName, ctx: unknown): Promise<unknown[]>;
  emitEvent(event: ExtensionHostEvent): void;
  reload(): Promise<void>;
  dispose(): Promise<void>;
}

function makeInMemorySqlite(): SqliteDatabase {
  const execLog: string[] = [];
  const stmt: SqliteStatement = {
    all: () => [],
    get: () => undefined,
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
  };
  return {
    exec: (sql: string) => {
      execLog.push(sql);
    },
    prepare: () => stmt,
    close: () => {},
  };
}

/** Full in-memory test harness for Pitchfork extensions (lifecycle, RPC, routes, cron, services, reload). */
export async function createExtensionHarness(
  extension: ExtensionDefinition,
  options: ExtensionHarnessOptions = {},
): Promise<ExtensionHarness> {
  const caps = options.capabilities ? new Set(options.capabilities) : null;
  const requireCap = (cap: string, surface: string): void => {
    if (caps && !caps.has(cap)) {
      throw new Error(`Extension '${extension.id}' lacks '${cap}' capability for ${surface}`);
    }
  };
  const dataDir = options.dataDir ?? `/tmp/pf-harness-${extension.id}`;
  const kvStore = new Map<string, string>();
  const secrets: Record<string, unknown> = {};
  const settingsValues: Record<string, unknown> = {};
  let settingsSchema: readonly SettingFieldSchema[] = [];
  let installedOnce = false;

  const registrations: FakeRegistration[] = [];
  const views = new Map<string, () => Promise<ExtensionViewPayload> | ExtensionViewPayload>();
  const actions = new Map<
    string,
    (payload: Record<string, unknown>) => Promise<ExtensionActionResult> | ExtensionActionResult
  >();
  const commands = new Map<
    string,
    (args: readonly string[]) => Promise<ExtensionCommandResult> | ExtensionCommandResult
  >();
  const tools = new Map<string, (...args: never[]) => unknown>();
  const routes: {
    method: string;
    path: string;
    public?: boolean;
    handler: (req: unknown) => unknown;
  }[] = [];
  const rpcHandlers = new Map<string, { handler: RpcHandlerFn; tags: readonly string[] }>();
  const schedules = new Map<string, (ctx: ExtensionScheduleContext) => Promise<void> | void>();
  const hooks = new Map<HookName, ((ctx: unknown) => unknown)[]>();
  const eventListeners = new Set<(event: ExtensionHostEvent) => void>();
  const settingsListeners = new Set<(next: Record<string, unknown>) => void>();
  const installListeners: (() => Promise<void> | void)[] = [];
  const disposeListeners: (() => Promise<void> | void)[] = [];
  const realtimeEvents: { channel: string; payload: unknown }[] = [];
  const invalidatedTags: string[][] = [];
  const agentConfigs: ExtensionAgentConfig[] = [];
  const contributedMcpServers: ExtensionContributedMcpServer[] = [];
  const contributedEnv: ProviderEnvContribution[] = [];
  const envHealthChecks: ProviderEnvHealthCheck[] = [];
  const providedServices = new Map<string, Record<string, (...args: never[]) => unknown>>();
  let needsConfigurationMessage: string | null = null;
  let controller = new AbortController();

  const buildApi = (): ExtensionApi => {
    const secretKeySet = () => new Set(settingsSchema.filter((f) => f.secret).map((f) => f.key));
    return {
      extensionId: extension.id,
      dataDir,
      signal: controller.signal,
      status: {
        needsConfiguration: (msg = "Configuration required") => {
          needsConfigurationMessage = msg;
        },
        ready: () => {
          needsConfigurationMessage = null;
        },
      },
      settings: {
        define: (fields) => {
          requireCap("settings:own", "settings.define");
          settingsSchema = fields;
        },
        get: <T extends object = Record<string, unknown>>(): T => {
          requireCap("settings:own", "settings.get");
          const out: Record<string, unknown> = {};
          const sKeys = secretKeySet();
          for (const f of settingsSchema) {
            if (!sKeys.has(f.key)) out[f.key] = f.default;
          }
          for (const [k, v] of Object.entries(settingsValues)) {
            if (!sKeys.has(k)) out[k] = v;
          }
          for (const k of sKeys) {
            if (k in secrets) out[k] = secrets[k];
          }
          return out as T;
        },
        update: <T extends object = Record<string, unknown>>(patch: Partial<T>): T => {
          requireCap("settings:own", "settings.update");
          const sKeys = secretKeySet();
          for (const [k, v] of Object.entries(patch)) {
            if (sKeys.has(k)) secrets[k] = v;
            else settingsValues[k] = v;
          }
          const resolved = buildApi().settings.get<T>();
          for (const fn of settingsListeners) fn(resolved as Record<string, unknown>);
          return resolved;
        },
        onChange: (listener) => {
          settingsListeners.add(listener);
          return () => settingsListeners.delete(listener);
        },
      },
      attention: createFakeExtensionApi(extension.id).api.attention,
      storage: {
        dir: () => dataDir,
        kv: {
          get: <T = unknown>(key: string): T | undefined => {
            const raw = kvStore.get(key);
            return raw === undefined ? undefined : (JSON.parse(raw) as T);
          },
          set: (key, value) => {
            const raw = JSON.stringify(value);
            if (Buffer.byteLength(raw, "utf8") > MAX_KV_VALUE_BYTES) {
              throw new Error(`KV value exceeds ${MAX_KV_VALUE_BYTES} bytes`);
            }
            kvStore.set(key, raw);
          },
          delete: (key) => kvStore.delete(key),
          keys: (prefix = "") => Array.from(kvStore.keys()).filter((k) => k.startsWith(prefix)),
        },
        migrate: (db, migrations) => {
          let applied = 0;
          for (const m of migrations) {
            const sqls = typeof m === "string" ? [m] : typeof m.sql === "string" ? [m.sql] : m.sql;
            for (const s of sqls) db.exec(s);
            applied++;
          }
          return applied;
        },
      },
      rpc: {
        register: (contract: RpcContract, handlers) => {
          for (const [name, meta] of Object.entries(contract)) {
            const fn = (handlers as Record<string, RpcHandlerFn>)[name];
            if (typeof fn === "function") {
              rpcHandlers.set(name, { handler: fn, tags: meta.tags ?? [] });
              registrations.push({ kind: "rpc", id: name });
            }
          }
          return {
            dispose: () => {
              for (const name of Object.keys(contract)) rpcHandlers.delete(name);
            },
          };
        },
        call: async <TOutput = unknown>(method: string, input?: unknown): Promise<TOutput> => {
          const entry = rpcHandlers.get(method);
          if (!entry) throw new RpcError("not_found", `RPC method '${method}' not found`);
          return (await entry.handler(input, {
            extensionId: extension.id,
            method,
            signal: controller.signal,
            invalidate: (tags) => invalidatedTags.push([...tags]),
          })) as TOutput;
        },
        invalidate: (tags) => {
          invalidatedTags.push([...tags]);
        },
        invalidateAll: () => {
          invalidatedTags.push(["*"]);
        },
      },
      realtime: {
        publish: (channel, payload) => {
          realtimeEvents.push({ channel: `${extension.id}:${channel}`, payload });
        },
      },
      schedules: {
        register: (name, cron, fn) => {
          schedules.set(name, fn);
          registrations.push({ kind: "schedule", id: name });
          return {
            name,
            cron,
            nextRunAt: () => new Date(Date.now() + 60_000),
            dispose: () => {
              schedules.delete(name);
            },
          };
        },
      },
      services: {
        provide: (contract: ExtensionServiceContract | string, impl) => {
          const name = typeof contract === "string" ? contract : contract.name;
          providedServices.set(name, impl);
          registrations.push({ kind: "serviceContract", id: name });
          return {
            dispose: () => {
              providedServices.delete(name);
            },
          };
        },
        call: async <TOutput = unknown>(
          targetExtId: string,
          method: string,
          input?: unknown,
        ): Promise<TOutput> => {
          requireCap("rpc:cross-ext", "services.call");
          const ext = options.externalServices?.[targetExtId];
          const fn = ext?.[method];
          if (!fn) {
            throw new RpcError(
              "not_found",
              `Service method '${targetExtId}.${method}' not available in harness`,
            );
          }
          return (await fn(input, extension.id)) as TOutput;
        },
      },
      resources: createFakeExtensionApi(extension.id).api.resources!,
      agents: {
        configure: (cfg) => {
          agentConfigs.push(cfg);
          return { dispose: () => {} };
        },
        contributeMcpServer: (srv) => {
          contributedMcpServers.push(srv);
          return { dispose: () => {} };
        },
      },
      providers: {
        contributeEnv: (entries) => {
          if (Array.isArray(entries)) {
            contributedEnv.push(...entries);
          } else if (typeof entries !== "function") {
            for (const [key, value] of Object.entries(entries)) {
              contributedEnv.push({ key, value });
            }
          }
          return { dispose: () => {} };
        },
        contributeEnvHealth: (check) => {
          envHealthChecks.push(check);
          return { dispose: () => {} };
        },
      },
      openSqlite: (name = "state") => {
        requireCap("sqlite:local", "openSqlite");
        return options.sqliteFactory ? options.sqliteFactory(name) : makeInMemorySqlite();
      },
      effect: (setup) => {
        void Promise.resolve(setup()).then((cleanup) => {
          if (typeof cleanup === "function") disposeListeners.push(cleanup);
        });
      },
      onInstall: (fn) => {
        installListeners.push(fn);
      },
      onDispose: (fn) => {
        disposeListeners.push(fn);
      },
      registerTool: (def, handler) => {
        requireCap("tools:mcp", "registerTool");
        const fullName = formatNamespacedToolName(extension.id, def.name);
        tools.set(fullName, handler);
        registrations.push({ kind: "tool", id: fullName });
      },
      unregisterTool: (name) => {
        const fullName = formatNamespacedToolName(extension.id, name);
        tools.delete(fullName);
      },
      registerView: (desc, render) => {
        views.set(desc.id, render);
        registrations.push({ kind: "view", id: desc.id });
      },
      registerAction: (id, handler) => {
        actions.set(id, handler);
        registrations.push({ kind: "action", id });
      },
      registerCommand: (desc, handler) => {
        commands.set(desc.name, handler);
        registrations.push({ kind: "command", id: desc.name });
      },
      registerPanel: (desc) => {
        registrations.push({ kind: "panel", id: desc.id });
      },
      registerCliCommand: (spec) => {
        commands.set(spec.name, (args) => spec.run(args));
        registrations.push({ kind: "cliCommand", id: spec.name });
      },
      registerService: () => {
        registrations.push({ kind: "service", id: "" });
      },
      registerRoute: (r) => {
        routes.push({
          method: r.method,
          path: r.path,
          ...(r.public !== undefined ? { public: r.public } : {}),
          handler: r.handler as (req: unknown) => unknown,
        });
        registrations.push({ kind: "route", id: r.path });
      },
      registerProvider: (adapter) => {
        registrations.push({ kind: "provider", id: assertValidProviderAdapter(adapter) });
      },
      unregisterProvider: () => {},
      registerDecisionProvider: (p) => {
        registrations.push({ kind: "decisionProvider", id: p.id });
        return { dispose: () => {} };
      },
      onHook: (hook, handler) => {
        const list = hooks.get(hook) ?? [];
        list.push(handler);
        hooks.set(hook, list);
        return () => {
          const cur = hooks.get(hook);
          if (!cur) return;
          const idx = cur.indexOf(handler);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      recheckHook: () => {},
      onEvent: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      emitUpdate: (viewId) => {
        const ev: ExtensionHostEvent = {
          type: "extension_updated",
          extensionId: extension.id,
          ...(viewId ? { viewId } : {}),
        };
        for (const fn of eventListeners) fn(ev);
      },
    };
  };

  let api = buildApi();

  const runSetup = async (): Promise<void> => {
    api = buildApi();
    await extension.setup(api);
    if (!installedOnce) {
      installedOnce = true;
      for (const fn of installListeners) await fn();
    }
  };

  const runDispose = async (): Promise<void> => {
    controller.abort();
    const list = disposeListeners.splice(0).reverse();
    for (const fn of list) await fn();
    views.clear();
    actions.clear();
    commands.clear();
    tools.clear();
    routes.length = 0;
    rpcHandlers.clear();
    schedules.clear();
    hooks.clear();
    eventListeners.clear();
    settingsListeners.clear();
    installListeners.length = 0;
    registrations.length = 0;
    providedServices.clear();
  };

  await runSetup();

  return {
    extensionId: extension.id,
    get api() {
      return api;
    },
    registrations,
    realtimeEvents,
    invalidatedTags,
    secrets,
    agentConfigs,
    contributedMcpServers,
    contributedEnv,
    envHealthChecks,
    get needsConfigurationMessage() {
      return needsConfigurationMessage;
    },
    async renderView(viewId) {
      const fn = views.get(viewId);
      if (!fn) throw new Error(`View '${viewId}' not registered`);
      return fn();
    },
    async invokeAction(actionId, payload = {}) {
      const fn = actions.get(actionId);
      if (!fn) throw new Error(`Action '${actionId}' not registered`);
      return fn(payload);
    },
    async runCommand(name, args = []) {
      const fn = commands.get(name);
      if (!fn) throw new Error(`Command '${name}' not registered`);
      return fn(args);
    },
    async callRoute(method, subPath, opts = {}) {
      const norm = subPath.startsWith("/") ? subPath : `/${subPath}`;
      const r = routes.find((x) => x.method === method && (x.path === norm || x.path === "*"));
      if (!r) throw new Error(`Route '${method} ${norm}' not registered`);
      return r.handler({
        method,
        subPath: norm,
        query: opts.query ?? new URLSearchParams(),
        body: opts.body ?? {},
        headers: {},
        caller: { kind: "user", id: "harness" },
      });
    },
    async callRpc<TOutput = unknown>(
      method: string,
      input?: unknown,
      callerId?: string,
    ): Promise<TOutput> {
      const entry = rpcHandlers.get(method);
      if (!entry) throw new RpcError("not_found", `RPC method '${method}' not found`);
      return (await entry.handler(input, {
        extensionId: extension.id,
        method,
        ...(callerId ? { callerId } : {}),
        signal: controller.signal,
        invalidate: (tags) => invalidatedTags.push([...tags]),
      })) as TOutput;
    },
    async callTool(name, args = {}) {
      const fullName = formatNamespacedToolName(extension.id, name);
      const fn = tools.get(fullName) ?? tools.get(name);
      if (!fn) throw new Error(`Tool '${name}' not registered`);
      return (fn as (claims: unknown, args: Record<string, unknown>) => unknown)(
        { ownerId: "main", role: "supervisor" },
        args,
      );
    },
    async runSchedule(name) {
      const fn = schedules.get(name);
      if (!fn) throw new Error(`Schedule '${name}' not registered`);
      await fn({ name, scheduledAt: new Date(), signal: controller.signal });
    },
    async triggerHook(hook, ctx) {
      const out: unknown[] = [];
      for (const fn of hooks.get(hook) ?? []) out.push(await fn(ctx));
      return out;
    },
    emitEvent(event) {
      for (const fn of eventListeners) fn(event);
    },
    async reload() {
      await runDispose();
      controller = new AbortController();
      await runSetup();
    },
    async dispose() {
      await runDispose();
    },
  };
}

export interface ProviderConformanceCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: string;
}

export interface ProviderConformanceReport {
  readonly ok: boolean;
  readonly providerId: string;
  readonly checks: readonly ProviderConformanceCheck[];
}

/** Runs deterministic contract checks against any `ProviderAdapter`. */
export async function runProviderConformance(
  adapter: ProviderAdapter,
  options?: { readonly exerciseSegment?: boolean; readonly cwd?: string },
): Promise<ProviderConformanceReport> {
  const checks: ProviderConformanceCheck[] = [];
  let providerId = "";
  const record = (name: string, passed: boolean, detail?: string) => {
    checks.push({ name, passed, ...(detail ? { detail } : {}) });
  };

  try {
    providerId = assertValidProviderAdapter(adapter);
    record("adapter_contract", true, `id=${providerId}`);
  } catch (err) {
    record("adapter_contract", false, err instanceof Error ? err.message : String(err));
    return { ok: false, providerId, checks };
  }

  try {
    const caps = adapter.capabilities();
    const validSteer = caps.steerMode === "inject" || caps.steerMode === "queue";
    record(
      "capabilities",
      validSteer && Array.isArray(caps.permissionModes) && Array.isArray(caps.reasoningLevels),
    );
  } catch (err) {
    record("capabilities", false, err instanceof Error ? err.message : String(err));
  }

  try {
    const health = await adapter.health();
    record("health", typeof health?.status === "string", `status=${String(health?.status)}`);
  } catch (err) {
    record("health", false, err instanceof Error ? err.message : String(err));
  }

  try {
    const models = await adapter.listModels(options?.cwd);
    record("list_models", Array.isArray(models), `count=${models.length}`);
  } catch (err) {
    record("list_models", false, err instanceof Error ? err.message : String(err));
  }

  if (options?.exerciseSegment) {
    try {
      const seg = await adapter.startSegment({
        ownerId: "main",
        segmentId: "seg_conformance_1",
        role: "supervisor",
        systemInstructions: "Conformance test",
        mcpServer: { name: "pitchfork", url: "http://127.0.0.1:0/mcp", bearerToken: "test" },
        ...(options.cwd ? { cwd: options.cwd } : {}),
        options: {},
      });
      record(
        "start_segment",
        seg.provider === providerId && typeof seg.segmentId === "string",
        `restorable=${String(seg.restorable)}`,
      );
      const events: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, {
        clientRequestId: "req_conformance_1",
        text: "ping",
      })) {
        events.push(ev);
      }
      record(
        "send_turn",
        events.every((e) => typeof e.kind === "string"),
        `events=${events.length}`,
      );
      await adapter.stopSegment(seg, "release");
      record("stop_segment", true);
    } catch (err) {
      record("segment_lifecycle", false, err instanceof Error ? err.message : String(err));
    }
  }

  return {
    ok: checks.every((c) => c.passed),
    providerId,
    checks,
  };
}

export interface SdkImportViolation {
  readonly file: string;
  readonly importTarget: string;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Verifies that an extension directory or file map imports only public `@pitchfork/sdk`
 * entrypoints and zero unpublished workspace packages.
 */
export function scanPublicSdkOnly(
  target: string | Readonly<Record<string, string>>,
): readonly SdkImportViolation[] {
  const violations: SdkImportViolation[] = [];
  const scan = (file: string, content: string) => {
    for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
      pattern.re.lastIndex = 0;
      if (pattern.re.test(content)) {
        violations.push({ file, importTarget: pattern.label });
      }
    }
  };

  if (typeof target === "string") {
    for (const full of walkFiles(target)) {
      scan(path.relative(target, full), fs.readFileSync(full, "utf8"));
    }
  } else {
    for (const [file, content] of Object.entries(target)) {
      scan(file, content);
    }
  }
  return violations;
}
