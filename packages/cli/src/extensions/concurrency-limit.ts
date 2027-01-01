import type { ExtensionViewItem, ExtensionViewPayload, ThreadId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";
import { normalizeSettingMapKey } from "../settings.js";

export interface ConcurrencyConfig {
  globalLimit: number;
  perHostLimit: number;
  perProviderLimit: number;
  perModelLimits: Record<string, number>;
}

/**
 * Matches a model identifier against a glob pattern (`*` matches any sequence, `?` matches
 * any single character), case-insensitively. Examples: `local/*`, `local/worker`, `*qwen*`.
 */
export function matchesModelPattern(model: string, pattern: string): boolean {
  const cleanModel = model.trim().toLowerCase();
  const cleanPattern = pattern.trim().toLowerCase();
  if (!cleanModel || !cleanPattern) return false;
  if (cleanPattern === cleanModel) return true;
  const escaped = cleanPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(cleanModel);
}

function matchesTurnModel(provider: string, model: string | undefined, pattern: string): boolean {
  const trimmedModel = model?.trim();
  if (!trimmedModel) return false;
  if (matchesModelPattern(trimmedModel, pattern)) return true;
  if (provider && !trimmedModel.includes("/")) {
    return matchesModelPattern(`${provider}/${trimmedModel}`, pattern);
  }
  return false;
}

function sanitizePerModelLimits(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  const entries = Object.entries(raw as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [rawPattern, rawLimit] of entries) {
    const pattern = normalizeSettingMapKey(rawPattern);
    if (!pattern) continue;
    const num =
      typeof rawLimit === "number"
        ? rawLimit
        : typeof rawLimit === "string" && rawLimit.trim() !== ""
          ? Number(rawLimit.trim())
          : NaN;
    if (!Number.isFinite(num)) continue;
    const clamped = Math.max(0, Math.min(128, Math.floor(num)));
    if (clamped > 0) {
      out[pattern] = clamped;
    }
  }
  return out;
}

function parsePerModelLimitsString(raw: string): Record<string, number> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    return sanitizePerModelLimits(JSON.parse(trimmed) as unknown);
  }
  const out: Record<string, number> = {};
  for (const token of trimmed.split(",")) {
    const part = token.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid model limit '${part}' (expected pattern=N, e.g. local/*=4)`);
    }
    const pattern = normalizeSettingMapKey(part.slice(0, eq));
    const limit = Number(part.slice(eq + 1).trim());
    if (!pattern || !Number.isFinite(limit)) {
      throw new Error(`Invalid model limit '${part}' (expected pattern=N, e.g. local/*=4)`);
    }
    const clamped = Math.max(0, Math.min(128, Math.floor(limit)));
    if (clamped > 0) out[pattern] = clamped;
  }
  return out;
}

function formatModelLimitsSummary(limits: Readonly<Record<string, number>>): string {
  const entries = Object.entries(limits);
  if (entries.length === 0) return "none";
  return entries.map(([k, v]) => `${k}=${v}`).join(", ");
}

/**
 * Built-in `concurrency-limit` extension:
 * Caps concurrently running child threads globally, per host, per provider, or per model
 * pattern (for example `local/*`) via `turn.before_dispatch`, queuing excess work cleanly
 * and draining when slots open. Interactive `main` turns are never blocked behind child workers.
 */
export function createConcurrencyLimitExtension(): PitchforkExtension {
  return {
    id: "concurrency-limit",
    name: "Concurrency Limit",
    version: "0.1.0",
    description:
      "Limit concurrently running workers globally, per host, per provider, or per model pattern.",

    setup(api: ExtensionApi) {
      api.settings.define(
        [
          {
            key: "globalLimit",
            label: "Global active worker limit",
            description: "Maximum concurrently running workers globally (0 = unlimited).",
            type: "integer",
            min: 0,
            max: 128,
            default: 0,
          },
          {
            key: "perHostLimit",
            label: "Per-host worker limit",
            description: "Maximum concurrently running workers per host (0 = unlimited).",
            type: "integer",
            min: 0,
            max: 128,
            default: 0,
          },
          {
            key: "perProviderLimit",
            label: "Per-provider worker limit",
            description: "Maximum concurrently running workers per provider (0 = unlimited).",
            type: "integer",
            min: 0,
            max: 128,
            default: 0,
          },
          {
            key: "perModelLimits",
            label: "Per-model worker limits",
            description:
              'Map of model glob patterns to max concurrent workers (for example {"local/*": 4}).',
            type: "integer_map",
            min: 0,
            max: 128,
            default: {},
            placeholder: "local/*=4, local/worker=2",
          },
        ],
        "Concurrency caps on background workers stored in settings.json.",
      );

      api.settings.onChange(() => {
        api.recheckHook("turn.before_dispatch");
        api.emitUpdate("main");
      });

      const getConfig = (): ConcurrencyConfig => {
        const s = api.settings.get<Partial<ConcurrencyConfig>>();
        return {
          globalLimit: s.globalLimit ?? 0,
          perHostLimit: s.perHostLimit ?? 0,
          perProviderLimit: s.perProviderLimit ?? 0,
          perModelLimits: sanitizePerModelLimits(s.perModelLimits),
        };
      };

      const updateConfig = (patch: Partial<ConcurrencyConfig>): ConcurrencyConfig => {
        const cur = getConfig();
        const next: ConcurrencyConfig = {
          globalLimit: Math.max(0, Math.floor(patch.globalLimit ?? cur.globalLimit)),
          perHostLimit: Math.max(0, Math.floor(patch.perHostLimit ?? cur.perHostLimit)),
          perProviderLimit: Math.max(0, Math.floor(patch.perProviderLimit ?? cur.perProviderLimit)),
          perModelLimits:
            patch.perModelLimits !== undefined
              ? sanitizePerModelLimits(patch.perModelLimits)
              : cur.perModelLimits,
        };
        api.settings.update(next);
        api.recheckHook("turn.before_dispatch");
        api.emitUpdate("main");
        return next;
      };

      api.onHook("turn.before_dispatch", (ctx) => {
        if (ctx.ownerId === "main") return { action: "proceed" };
        const cfg = getConfig();
        const modelLimitEntries = Object.entries(cfg.perModelLimits);
        if (
          cfg.globalLimit === 0 &&
          cfg.perHostLimit === 0 &&
          cfg.perProviderLimit === 0 &&
          modelLimitEntries.length === 0
        ) {
          return { action: "proceed" };
        }

        const activeChildren = api.runtime
          .listActiveTurns()
          .filter((t) => t.ownerId !== "main" && t.ownerId !== ctx.ownerId);

        if (cfg.globalLimit > 0 && activeChildren.length >= cfg.globalLimit) {
          return {
            action: "wait",
            reason: `Global concurrency limit (${activeChildren.length}/${cfg.globalLimit})`,
          };
        }

        if (cfg.perProviderLimit > 0) {
          const sameProvider = activeChildren.filter((t) => t.provider === ctx.provider).length;
          if (sameProvider >= cfg.perProviderLimit) {
            return {
              action: "wait",
              reason: `Provider '${ctx.provider}' limit (${sameProvider}/${cfg.perProviderLimit})`,
            };
          }
        }

        if (cfg.perHostLimit > 0) {
          let sameHost = 0;
          for (const turn of activeChildren) {
            const tr = api.runtime.store.ledger.getThread(turn.ownerId as ThreadId);
            if ((tr?.host ?? "local") === ctx.host) sameHost++;
          }
          if (sameHost >= cfg.perHostLimit) {
            return {
              action: "wait",
              reason: `Host '${ctx.host}' limit (${sameHost}/${cfg.perHostLimit})`,
            };
          }
        }

        if (modelLimitEntries.length > 0) {
          const ctxModel =
            ctx.model ?? api.runtime.store.ledger.getActiveSegment(ctx.ownerId)?.model;
          if (ctxModel) {
            for (const [pattern, limit] of modelLimitEntries) {
              if (limit <= 0) continue;
              if (!matchesTurnModel(ctx.provider, ctxModel, pattern)) continue;
              let matchingActive = 0;
              for (const turn of activeChildren) {
                const turnModel =
                  turn.model ?? api.runtime.store.ledger.getActiveSegment(turn.ownerId)?.model;
                if (matchesTurnModel(turn.provider, turnModel, pattern)) {
                  matchingActive++;
                }
              }
              if (matchingActive >= limit) {
                return {
                  action: "wait",
                  reason: `Model '${pattern}' limit (${matchingActive}/${limit})`,
                };
              }
            }
          }
        }

        return { action: "proceed" };
      });

      api.onEvent((event) => {
        if (event.type === "turn_finished") {
          api.recheckHook("turn.before_dispatch");
        }
      });

      api.onHook("thread.after_seal", () => {
        api.recheckHook("turn.before_dispatch");
      });

      api.registerTool(
        {
          name: "concurrency_config",
          description:
            "Inspect or update global, per-host, per-provider, and per-model pattern active worker concurrency limits (0 = unlimited).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              global_limit: { type: "integer" },
              per_host_limit: { type: "integer" },
              per_provider_limit: { type: "integer" },
              per_model_limits: {
                type: "object",
                description:
                  'Map of model glob patterns to max concurrent workers (for example {"local/*": 4}). Values <= 0 are omitted.',
                additionalProperties: { type: "integer" },
              },
            },
          },
        },
        (_claims, args) => {
          const patch: Partial<ConcurrencyConfig> = {};
          if (typeof args["global_limit"] === "number") patch.globalLimit = args["global_limit"];
          if (typeof args["per_host_limit"] === "number")
            patch.perHostLimit = args["per_host_limit"];
          if (typeof args["per_provider_limit"] === "number")
            patch.perProviderLimit = args["per_provider_limit"];
          if (
            args["per_model_limits"] &&
            typeof args["per_model_limits"] === "object" &&
            !Array.isArray(args["per_model_limits"])
          ) {
            patch.perModelLimits = sanitizePerModelLimits(args["per_model_limits"]);
          }
          const config = Object.keys(patch).length > 0 ? updateConfig(patch) : getConfig();
          return {
            config,
            activeTurns: api.runtime.listActiveTurns().length,
            queuedTurns: api.runtime.listQueuedTurns(),
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Concurrency",
          description:
            "Global, per-host, per-provider, and per-model concurrency caps plus queued turns",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const cfg = getConfig();
          const active = api.runtime.listActiveTurns();
          const queued = api.runtime.listQueuedTurns();
          const items: ExtensionViewItem[] = [
            ...active.map((t) => ({
              id: `active:${t.ownerId}`,
              label: `${t.ownerId} (${t.provider})`,
              badge: "running",
              description: `started ${t.startedAt}`,
              detailMarkdown: `## Running: ${t.ownerId}\n- Provider: \`${t.provider}\`\n- Model: \`${t.model ?? "default"}\`\n- Started: ${t.startedAt}`,
            })),
            ...queued.map((q) => ({
              id: `queued:${q.id}`,
              label: `${q.ownerId} (${q.provider})`,
              badge: "queued",
              description: q.reason,
              detailMarkdown: `## Queued: ${q.ownerId}\n- Waiting on: \`${q.waitingOn}\`\n- Reason: ${q.reason}\n- Queued at: ${q.queuedAt}`,
            })),
          ];
          const modelSummary =
            Object.keys(cfg.perModelLimits).length > 0
              ? ` · models=[${formatModelLimitsSummary(cfg.perModelLimits)}]`
              : "";
          return {
            kind: "list_detail",
            title: "Concurrency Limits",
            summary: `global=${cfg.globalLimit || "∞"} · host=${cfg.perHostLimit || "∞"} · provider=${cfg.perProviderLimit || "∞"}${modelSummary} · ${active.length} active · ${queued.length} queued`,
            emptyMessage: "No active or queued turns.",
            items,
            globalActions: [
              {
                id: "configure",
                label: "Set Limits",
                key: "c",
                style: "primary",
                fields: [
                  {
                    name: "globalLimit",
                    label: "Global limit (0=unlimited)",
                    kind: "number",
                    defaultValue: cfg.globalLimit,
                  },
                  {
                    name: "perHostLimit",
                    label: "Per-host limit (0=unlimited)",
                    kind: "number",
                    defaultValue: cfg.perHostLimit,
                  },
                  {
                    name: "perProviderLimit",
                    label: "Per-provider limit (0=unlimited)",
                    kind: "number",
                    defaultValue: cfg.perProviderLimit,
                  },
                  {
                    name: "perModelLimits",
                    label: "Per-model limits (pattern=N, comma-separated)",
                    kind: "text",
                    defaultValue:
                      Object.keys(cfg.perModelLimits).length > 0
                        ? formatModelLimitsSummary(cfg.perModelLimits)
                        : "",
                    placeholder: "local/*=4, local/worker=2",
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("configure", (payload) => {
        const next = updateConfig({
          ...(payload["globalLimit"] !== undefined
            ? { globalLimit: Number(payload["globalLimit"]) }
            : {}),
          ...(payload["perHostLimit"] !== undefined
            ? { perHostLimit: Number(payload["perHostLimit"]) }
            : {}),
          ...(payload["perProviderLimit"] !== undefined
            ? { perProviderLimit: Number(payload["perProviderLimit"]) }
            : {}),
          ...(payload["perModelLimits"] !== undefined
            ? {
                perModelLimits:
                  typeof payload["perModelLimits"] === "string"
                    ? parsePerModelLimitsString(payload["perModelLimits"])
                    : sanitizePerModelLimits(payload["perModelLimits"]),
              }
            : {}),
        });
        return {
          ok: true,
          message: `Updated limits: global=${next.globalLimit || "∞"}, host=${next.perHostLimit || "∞"}, provider=${next.perProviderLimit || "∞"}, models=${formatModelLimitsSummary(next.perModelLimits)}.`,
          refresh: true,
        };
      });

      api.registerCommand(
        {
          name: "concurrency",
          description: "Inspect or set concurrency limits",
          usage:
            "fk concurrency [status | set --global N --host N --provider N --model pattern=N --clear-models]",
        },
        (args) => {
          const sub = args[0] ?? "status";
          if (sub === "set") {
            const patch: Partial<ConcurrencyConfig> = {};
            let nextModels: Record<string, number> | undefined;
            for (let i = 1; i < args.length; i++) {
              if (args[i] === "--global" && args[i + 1]) patch.globalLimit = Number(args[++i]);
              else if (args[i] === "--host" && args[i + 1]) patch.perHostLimit = Number(args[++i]);
              else if (args[i] === "--provider" && args[i + 1])
                patch.perProviderLimit = Number(args[++i]);
              else if (args[i] === "--clear-models") {
                nextModels = {};
              } else if (args[i] === "--model" && args[i + 1]) {
                const rawSpec = args[++i]!;
                const eq = rawSpec.indexOf("=");
                if (eq <= 0) {
                  return {
                    ok: false,
                    output: `Invalid --model value '${rawSpec}' (expected pattern=N, e.g. local/*=4)`,
                  };
                }
                const pattern = rawSpec.slice(0, eq).trim();
                const limit = Number(rawSpec.slice(eq + 1).trim());
                if (!pattern || !Number.isFinite(limit)) {
                  return {
                    ok: false,
                    output: `Invalid --model value '${rawSpec}' (expected pattern=N, e.g. local/*=4)`,
                  };
                }
                nextModels = nextModels ?? { ...getConfig().perModelLimits };
                if (limit <= 0) {
                  delete nextModels[pattern];
                } else {
                  nextModels[pattern] = Math.min(128, Math.floor(limit));
                }
              }
            }
            if (nextModels !== undefined) {
              patch.perModelLimits = nextModels;
            }
            const next = updateConfig(patch);
            return { ok: true, output: JSON.stringify(next, null, 2) };
          }
          const cfg = getConfig();
          const queued = api.runtime.listQueuedTurns();
          return {
            ok: true,
            output: `global=${cfg.globalLimit || "unlimited"} per_host=${cfg.perHostLimit || "unlimited"} per_provider=${cfg.perProviderLimit || "unlimited"} per_model=${formatModelLimitsSummary(cfg.perModelLimits)} active=${api.runtime.listActiveTurns().length} queued=${queued.length}`,
          };
        },
      );
    },
  };
}
