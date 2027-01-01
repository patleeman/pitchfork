import type {
  ExtensionActionFieldChoice,
  ExtensionActionFieldDef,
  ExtensionViewItem,
  ExtensionViewPayload,
  ModelInfo,
  SettingFieldSchema,
  SettingsSectionSchema,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

const LOCAL_MODEL_CACHE_TTL_MS = 30_000;
const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 2_500;
const FALLBACK_REASONING_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh"];

export interface SettingsExtensionOptions {
  /** Optional shared model catalog fetcher (for example daemon's cached listModels). */
  readonly listModels?: (
    provider: string,
    opts?: { readonly cwd?: string; readonly refresh?: boolean },
  ) => Promise<readonly ModelInfo[]>;
  /** Max ms to wait for a cold provider model lookup before rendering and refreshing in background. */
  readonly modelFetchTimeoutMs?: number;
}

interface ProviderModelContext {
  readonly provider: string;
  readonly models: readonly ModelInfo[];
  readonly loading: boolean;
  readonly reasoningLevels: readonly string[];
}

function buildModelFieldChoices(
  ctx: ProviderModelContext,
  currentValue: string,
): readonly ExtensionActionFieldChoice[] {
  const defaultInfo = ctx.models.find((m) => m.isDefault);
  const defaultDescription = defaultInfo
    ? `Use ${ctx.provider} default (${defaultInfo.label})`
    : ctx.loading
      ? `Loading ${ctx.provider} models...`
      : ctx.models.length === 0
        ? `Use ${ctx.provider} default (no models listed)`
        : `Use ${ctx.provider} default model`;

  const choices: ExtensionActionFieldChoice[] = [
    {
      value: "",
      label: "provider default",
      description: defaultDescription,
    },
  ];

  const seen = new Set<string>([""]);
  if (currentValue && !ctx.models.some((m) => m.id === currentValue)) {
    seen.add(currentValue);
    choices.push({
      value: currentValue,
      label: currentValue,
      description: `current (custom / not listed by ${ctx.provider})`,
    });
  }

  for (const m of ctx.models) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const descParts: string[] = [];
    if (m.label && m.label !== m.id) descParts.push(m.label);
    if (m.isDefault) descParts.push("default");
    if (m.reasoningLevels && m.reasoningLevels.length > 0) {
      descParts.push(`thinking: ${m.reasoningLevels.join(", ")}`);
    }
    choices.push({
      value: m.id,
      label: m.id,
      ...(descParts.length > 0 ? { description: descParts.join(" · ") } : {}),
    });
  }

  return choices;
}

function buildReasoningFieldChoices(
  ctx: ProviderModelContext,
  currentModel: string,
  currentValue: string,
): readonly ExtensionActionFieldChoice[] {
  const matchedModel = ctx.models.find((m) => (currentModel ? m.id === currentModel : m.isDefault));
  const levels =
    matchedModel?.reasoningLevels && matchedModel.reasoningLevels.length > 0
      ? matchedModel.reasoningLevels
      : ctx.reasoningLevels.length > 0
        ? ctx.reasoningLevels
        : FALLBACK_REASONING_LEVELS;

  const choices: ExtensionActionFieldChoice[] = [
    {
      value: "",
      label: "provider default",
      description: `Use ${ctx.provider} default reasoning effort`,
    },
  ];

  const seen = new Set<string>([""]);
  if (currentValue && !levels.includes(currentValue)) {
    seen.add(currentValue);
    choices.push({
      value: currentValue,
      label: currentValue,
      description: "current (custom)",
    });
  }

  for (const level of levels) {
    if (!level || seen.has(level)) continue;
    seen.add(level);
    choices.push({ value: level, label: level });
  }

  return choices;
}

function fieldToActionField(
  dotPath: string,
  f: SettingFieldSchema,
  currentValue: unknown,
  modelCtx: ProviderModelContext,
  currentModel: string,
): ExtensionActionFieldDef {
  if (dotPath === "defaultModel") {
    const cur = typeof currentValue === "string" ? currentValue.trim() : "";
    return {
      name: "value",
      label: `${f.label} (${modelCtx.provider})`,
      kind: "select",
      choices: buildModelFieldChoices(modelCtx, cur),
      allowCustom: true,
      defaultValue: cur,
      placeholder: "Filter models or enter custom ID...",
    };
  }
  if (dotPath === "defaultReasoningLevel") {
    const cur = typeof currentValue === "string" ? currentValue.trim() : "";
    return {
      name: "value",
      label: `${f.label} (${modelCtx.provider}${currentModel ? ` / ${currentModel}` : ""})`,
      kind: "select",
      choices: buildReasoningFieldChoices(modelCtx, currentModel, cur),
      allowCustom: true,
      defaultValue: cur,
      placeholder: "Filter levels or enter custom...",
    };
  }
  if (f.type === "boolean") {
    return { name: "value", label: f.label, kind: "boolean", defaultValue: Boolean(currentValue) };
  }
  if (f.type === "enum" && f.enum && f.enum.length > 0) {
    return {
      name: "value",
      label: f.label,
      kind: "select",
      options: f.enum,
      defaultValue: String(currentValue ?? f.default ?? f.enum[0]),
    };
  }
  if (f.type === "integer" || f.type === "number") {
    return {
      name: "value",
      label: f.label,
      kind: "number",
      defaultValue: Number(currentValue ?? f.default ?? 0),
    };
  }
  if (f.type === "integer_map") {
    const formatted =
      currentValue && typeof currentValue === "object" && !Array.isArray(currentValue)
        ? Object.entries(currentValue as Record<string, unknown>)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(", ")
        : "";
    return {
      name: "value",
      label: f.label,
      kind: "text",
      defaultValue: formatted,
      ...(f.placeholder ? { placeholder: f.placeholder } : {}),
    };
  }
  return {
    name: "value",
    label: f.label,
    kind: "text",
    defaultValue: Array.isArray(currentValue)
      ? currentValue.join(", ")
      : String(currentValue ?? f.default ?? ""),
    ...(f.placeholder ? { placeholder: f.placeholder } : {}),
  };
}

function formatValue(val: unknown): string {
  if (val === undefined || val === null || val === "") return "(default)";
  if (Array.isArray(val)) return val.length > 0 ? val.join(", ") : "[]";
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    return entries.length > 0 ? entries.map(([k, v]) => `${k}=${String(v)}`).join(", ") : "{}";
  }
  return String(val);
}

/**
 * Built-in `settings` extension:
 * Exposes the single-file rich settings system (`<dataDir>/settings.json` + JSON Schema)
 * through `/settings` in TUI, `settings_read` / `settings_set` MCP tools, and HTTP routes.
 */
export function createSettingsExtension(
  options: SettingsExtensionOptions = {},
): PitchforkExtension {
  return {
    id: "settings",
    name: "Settings",
    version: "0.1.0",
    description: "Inspect and edit single-file Pitchfork and extension settings with live reload.",

    setup(api: ExtensionApi) {
      const getBackend = () => {
        const b = api.settings.backend;
        if (!b) throw new Error("Settings backend unavailable");
        return b;
      };

      const fullKeyFor = (section: SettingsSectionSchema, field: SettingFieldSchema): string =>
        section.namespace === "core" ? field.key : `${section.namespace}.${field.key}`;

      const localModelCache = new Map<
        string,
        { readonly fetchedAt: number; readonly models: readonly ModelInfo[] }
      >();
      const inFlightModels = new Map<string, Promise<readonly ModelInfo[]>>();
      const timeoutMs = options.modelFetchTimeoutMs ?? DEFAULT_MODEL_FETCH_TIMEOUT_MS;
      let stopped = false;

      api.registerService({
        start() {
          stopped = false;
        },
        stop() {
          stopped = true;
          inFlightModels.clear();
          localModelCache.clear();
        },
      });

      const loadProviderModelContext = async (provider: string): Promise<ProviderModelContext> => {
        const cwd = api.runtime.config.defaultCwd;
        const reasoningLevels = api.runtime.providers.has(provider)
          ? api.runtime.providers.get(provider).capabilities().reasoningLevels
          : FALLBACK_REASONING_LEVELS;

        if (!options.listModels && !api.runtime.providers.has(provider)) {
          return { provider, models: [], loading: false, reasoningLevels };
        }

        const cacheKey = `${provider}::${cwd ?? ""}`;
        if (!options.listModels) {
          const cached = localModelCache.get(cacheKey);
          if (cached && Date.now() - cached.fetchedAt < LOCAL_MODEL_CACHE_TTL_MS) {
            return { provider, models: cached.models, loading: false, reasoningLevels };
          }
        }

        let promise = inFlightModels.get(cacheKey);
        if (!promise) {
          promise = (async () => {
            try {
              const models = options.listModels
                ? await options.listModels(provider, cwd !== undefined ? { cwd } : undefined)
                : api.runtime.providers.has(provider)
                  ? await api.runtime.providers.get(provider).listModels(cwd)
                  : [];
              if (models.length > 0) {
                localModelCache.set(cacheKey, { fetchedAt: Date.now(), models });
              }
              return models;
            } catch {
              return [];
            } finally {
              if (inFlightModels.get(cacheKey) === promise) {
                inFlightModels.delete(cacheKey);
              }
            }
          })();
          inFlightModels.set(cacheKey, promise);
        }

        const TIMEOUT_SENTINEL = Symbol("timeout");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            promise,
            new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
              timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
              timer.unref?.();
            }),
          ]);
          if (outcome !== TIMEOUT_SENTINEL) {
            return { provider, models: outcome, loading: false, reasoningLevels };
          }
          void promise.then((lateModels) => {
            if (!stopped && lateModels.length > 0) {
              api.emitUpdate("main");
            }
          });
          return {
            provider,
            models: localModelCache.get(cacheKey)?.models ?? [],
            loading: true,
            reasoningLevels,
          };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };

      api.registerRoute({
        method: "GET",
        path: "/schema",
        handler: () => {
          const b = getBackend();
          return {
            status: 200,
            body: {
              filePath: b.filePath,
              schemaPath: b.schemaPath,
              sections: b.listSections(),
              jsonSchema: b.buildJsonSchema(),
            },
          };
        },
      });

      api.registerRoute({
        method: "GET",
        path: "/resolved",
        handler: () => {
          const b = getBackend();
          return {
            status: 200,
            body: {
              filePath: b.filePath,
              schemaPath: b.schemaPath,
              raw: b.read(),
              resolved: b.readResolved(),
            },
          };
        },
      });

      api.registerTool(
        {
          name: "settings_read",
          description:
            "Read Pitchfork's single-file rich settings (`<dataDir>/settings.json`), optionally for one dot-path key, along with schema metadata.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              key: {
                type: "string",
                description:
                  "Optional dot-path key (for example 'defaultProvider', 'runtime.maxActiveThreads', 'extensions.concurrency-limit.globalLimit').",
              },
              include_schema: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const b = getBackend();
          const key =
            typeof args["key"] === "string" && args["key"].trim() ? args["key"].trim() : undefined;
          if (key) {
            return {
              filePath: b.filePath,
              key,
              value: b.getPath(key),
            };
          }
          return {
            filePath: b.filePath,
            schemaPath: b.schemaPath,
            resolved: b.readResolved(),
            overrides: b.read(),
            ...(args["include_schema"] === true ? { sections: b.listSections() } : {}),
          };
        },
      );

      api.registerTool(
        {
          name: "settings_set",
          description:
            "Update or unset a validated setting in `<dataDir>/settings.json` using dot-path notation. Changes hot-reload immediately.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["key"],
            properties: {
              key: { type: "string" },
              value: {},
              unset: {
                type: "boolean",
                description: "When true, remove override and revert to schema default.",
              },
            },
          },
        },
        (_claims, args) => {
          const b = getBackend();
          const key = String(args["key"] ?? "").trim();
          if (!key) throw new Error("key is required");
          if (args["unset"] === true) {
            b.unsetPath(key);
            api.emitUpdate("main");
            return { key, unset: true, effectiveValue: b.getPath(key) };
          }
          const res = b.setPath(key, args["value"]);
          api.emitUpdate("main");
          return {
            key,
            value: res.value,
            restartRequired: res.restartRequired,
            filePath: b.filePath,
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Settings",
          description: "Unified single-file Pitchfork and extension settings",
          kind: "list_detail",
        },
        async (): Promise<ExtensionViewPayload> => {
          const b = getBackend();
          const saved = b.read();
          const activeProvider =
            saved.defaultProvider ??
            (api.runtime.config.defaultProvider || String(b.getPath("defaultProvider") ?? "codex"));
          const currentModelVal = b.getPath("defaultModel");
          const currentModel = typeof currentModelVal === "string" ? currentModelVal.trim() : "";
          const modelCtx = await loadProviderModelContext(activeProvider);

          const sections = b.listSections();
          const items: ExtensionViewItem[] = [];

          for (const section of sections) {
            for (const field of section.fields) {
              const dotPath = fullKeyFor(section, field);
              const val = b.getPath(dotPath);
              const isDefault = JSON.stringify(val) === JSON.stringify(field.default);
              const extraDetailLines: string[] = [];
              if (dotPath === "defaultModel") {
                extraDetailLines.push(`- Provider: \`${modelCtx.provider}\``);
                extraDetailLines.push(
                  modelCtx.loading
                    ? `- Available models: loading for \`${modelCtx.provider}\`...`
                    : `- Available models: ${modelCtx.models.length} discovered for \`${modelCtx.provider}\` (custom IDs also supported)`,
                );
              } else if (dotPath === "defaultReasoningLevel") {
                const matchedModel = modelCtx.models.find((m) =>
                  currentModel ? m.id === currentModel : m.isDefault,
                );
                const levels =
                  matchedModel?.reasoningLevels && matchedModel.reasoningLevels.length > 0
                    ? matchedModel.reasoningLevels
                    : modelCtx.reasoningLevels.length > 0
                      ? modelCtx.reasoningLevels
                      : FALLBACK_REASONING_LEVELS;
                extraDetailLines.push(`- Provider: \`${modelCtx.provider}\``);
                extraDetailLines.push(`- Supported levels: \`${levels.join(" | ")}\``);
              }
              items.push({
                id: dotPath,
                label: `${section.title}: ${field.label}`,
                badge: `${formatValue(val)}${isDefault ? "" : " *"}`,
                description: `${dotPath} — ${field.description}`,
                detailMarkdown: [
                  `## ${field.label}`,
                  `- Key: \`${dotPath}\``,
                  `- Value: \`${formatValue(val)}\` ${isDefault ? "(default)" : "(overridden in settings.json)"}`,
                  `- Default: \`${formatValue(field.default)}\``,
                  `- Type: \`${field.type}\`${field.enum ? ` (${field.enum.join(" | ")})` : ""}${field.min !== undefined || field.max !== undefined ? ` [${field.min ?? ""}..${field.max ?? ""}]` : ""}`,
                  ...extraDetailLines,
                  ...(field.restartRequired
                    ? ["- Note: requires `fk daemon restart` to take effect."]
                    : []),
                  "",
                  field.description,
                ].join("\n"),
                actions: [
                  {
                    id: "set",
                    label: "Edit",
                    key: "e",
                    style: "primary",
                    payload: { key: dotPath },
                    fields: [fieldToActionField(dotPath, field, val, modelCtx, currentModel)],
                  },
                  ...(!isDefault
                    ? [{ id: "unset", label: "Reset Default", key: "r", payload: { key: dotPath } }]
                    : []),
                ],
              });
            }
          }

          return {
            kind: "list_detail",
            title: "Pitchfork Settings",
            summary: `${items.length} setting(s) · file: ${b.filePath}`,
            emptyMessage: "No settings registered.",
            items,
            globalActions: [{ id: "materialize", label: "Write Schema & File", key: "w" }],
          };
        },
      );

      api.registerAction("set", (payload) => {
        const b = getBackend();
        const key = String(payload["key"] ?? "").trim();
        if (!key) return { ok: false, message: "key is required" };
        try {
          const res = b.setPath(key, payload["value"]);
          api.emitUpdate("main");
          return {
            ok: true,
            message: `Set ${key} = ${formatValue(res.value)}${res.restartRequired ? " (restart fkd to apply)" : ""}.`,
            data: res,
            refresh: true,
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      });

      api.registerAction("unset", (payload) => {
        const b = getBackend();
        const key = String(payload["key"] ?? "").trim();
        if (!key) return { ok: false, message: "key is required" };
        b.unsetPath(key);
        api.emitUpdate("main");
        return {
          ok: true,
          message: `Reset ${key} to default (${formatValue(b.getPath(key))}).`,
          refresh: true,
        };
      });

      api.registerAction("materialize", () => {
        const b = getBackend();
        const file = b.ensureMaterialized();
        return { ok: true, message: `Wrote ${file} and ${b.schemaPath}.`, refresh: true };
      });
    },
  };
}
