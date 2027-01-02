/** Testing helpers for `@pitchfork/sdk`: a recording fake `ExtensionApi`. */
import type {
  AttentionId,
  AttentionItem,
  ExtensionAttentionApi,
  ExtensionAttentionCreateInput,
  ExtensionAttentionResolveInput,
  SettingFieldSchema,
} from "@pitchfork/core";
import type { ExtensionApi } from "./index.js";

export interface FakeRegistration {
  readonly kind: string;
  readonly id: string;
}

export function createFakeExtensionApi(extensionId = "fake-ext"): {
  api: ExtensionApi;
  registrations: FakeRegistration[];
  attentionItems: readonly AttentionItem[];
} {
  const registrations: FakeRegistration[] = [];
  const ownedTools = new Set<string>();
  const ownedProviders = new Set<string>();
  const attentionMap = new Map<string, AttentionItem>();
  const source = `ext:${extensionId}`;
  let attentionSeq = 0;

  let schema: readonly SettingFieldSchema[] = [];
  let values: Record<string, unknown> = {};
  const settingsListeners = new Set<(next: Record<string, unknown>) => void>();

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
      for (const f of schema) out[f.key] = f.default;
      return { ...out, ...values } as T;
    },
    update: <T extends object = Record<string, unknown>>(patch: Partial<T>): T => {
      values = { ...values, ...patch };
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
    settings,
    attention,
    openSqlite: () => {
      throw new Error("fake api: no sqlite");
    },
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
    get attentionItems() {
      return Array.from(attentionMap.values());
    },
  };
}
