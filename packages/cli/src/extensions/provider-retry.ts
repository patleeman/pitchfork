import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import { isRetryableTransportError } from "@pitchfork/providers";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface RetryConfig {
  enabled: boolean;
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryRateLimits: boolean;
  retryTransient: boolean;
}

interface RetryEventRow {
  id: number;
  owner_id: string;
  provider: string;
  category: string;
  attempt: number;
  delay_ms: number;
  error: string;
  created_at: string;
}

const DEFAULT_CONFIG: RetryConfig = {
  enabled: true,
  maxAttempts: 3,
  baseDelayMs: 1500,
  maxDelayMs: 60_000,
  retryRateLimits: true,
  retryTransient: true,
};

const NON_RETRYABLE_QUOTA_WAIT_MS = 5 * 60_000;
const RETRY_EVENTS_MAX_ROWS = 500;
const RETRY_EVENTS_MAX_AGE_DAYS = 30;

const NON_RETRYABLE_QUOTA_PATTERN =
  /\b(?:quota\s+(?:reached|exceeded|exhausted)|usage\s+limit|billing\s+limit|credit\s+balance|daily\s+limit|weekly\s+limit|monthly\s+limit|subscription\s+limit)\b/i;

export function parseRetryAfterMs(error?: string): number | undefined {
  if (!error) return undefined;
  const compoundMatch = error.match(
    /(?:retry[- ]after|try again in|resets? in)\s+((?:\d+\s*(?:d|days?|h|hrs?|hours?|m|min|minutes?|s|sec|seconds?)\s*)+)/i,
  );
  if (compoundMatch?.[1]) {
    let totalMs = 0;
    let matched = false;
    const tokenRe = /(\d+)\s*(d|days?|h|hrs?|hours?|m|min|minutes?|s|sec|seconds?)/gi;
    for (const m of compoundMatch[1].matchAll(tokenRe)) {
      const value = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      if (!Number.isFinite(value)) continue;
      matched = true;
      if (unit.startsWith("d")) totalMs += value * 86_400_000;
      else if (unit.startsWith("h")) totalMs += value * 3_600_000;
      else if (unit.startsWith("m")) totalMs += value * 60_000;
      else if (unit.startsWith("s")) totalMs += value * 1000;
    }
    if (matched) return totalMs;
  }
  return undefined;
}

export function isNonRetryableQuotaError(error?: string): boolean {
  if (!error) return false;
  if (NON_RETRYABLE_QUOTA_PATTERN.test(error)) return true;
  if (/resets?\s+in\s+\d+\s*(?:h|hrs?|hours?|d|days?)\b/i.test(error)) return true;
  const retryAfterMs = parseRetryAfterMs(error);
  if (retryAfterMs !== undefined && retryAfterMs > NON_RETRYABLE_QUOTA_WAIT_MS) {
    return true;
  }
  return false;
}

/**
 * Built-in `provider-retry` extension:
 * Automatically retries failed turns caused by rate limits or transient provider errors
 * using the core `turn.after_finish` lifecycle hook without duplicating user messages.
 */
export function createProviderRetryExtension(): PitchforkExtension {
  return {
    id: "provider-retry",
    name: "Provider Retry",
    version: "0.1.0",
    description:
      "Automatically retry turns after transient provider failures and rate-limit windows.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("provider-retry");
      db.exec(`
        CREATE TABLE IF NOT EXISTS retry_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          category TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          delay_ms INTEGER NOT NULL,
          error TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_retry_events_created ON retry_events(created_at DESC);
      `);

      const pruneRetryEvents = (): void => {
        const cutoff = new Date(Date.now() - RETRY_EVENTS_MAX_AGE_DAYS * 86_400_000).toISOString();
        db.prepare("DELETE FROM retry_events WHERE created_at < ?").run(cutoff);
        db.prepare(
          `DELETE FROM retry_events WHERE id NOT IN (
             SELECT id FROM retry_events ORDER BY id DESC LIMIT ?
           )`,
        ).run(RETRY_EVENTS_MAX_ROWS);
      };
      pruneRetryEvents();

      api.settings.define(
        [
          {
            key: "enabled",
            label: "Enable retries",
            description: "Automatically retry failed turns on transient errors or rate limits.",
            type: "boolean",
            default: DEFAULT_CONFIG.enabled,
          },
          {
            key: "maxAttempts",
            label: "Max attempts",
            description: "Total attempts per turn including the initial try.",
            type: "integer",
            min: 1,
            max: 10,
            default: DEFAULT_CONFIG.maxAttempts,
          },
          {
            key: "baseDelayMs",
            label: "Base backoff (ms)",
            description: "Initial retry delay in milliseconds before exponential backoff.",
            type: "integer",
            min: 0,
            max: 300_000,
            default: DEFAULT_CONFIG.baseDelayMs,
          },
          {
            key: "maxDelayMs",
            label: "Max backoff (ms)",
            description: "Upper cap on retry delay in milliseconds.",
            type: "integer",
            min: 0,
            max: 3_600_000,
            default: DEFAULT_CONFIG.maxDelayMs,
          },
          {
            key: "retryRateLimits",
            label: "Retry rate limits",
            description: "Retry turns that hit HTTP 429 or provider quota-reset windows.",
            type: "boolean",
            default: DEFAULT_CONFIG.retryRateLimits,
          },
          {
            key: "retryTransient",
            label: "Retry transient errors",
            description: "Retry turns that fail with 5xx, overload, or network reset errors.",
            type: "boolean",
            default: DEFAULT_CONFIG.retryTransient,
          },
        ],
        "Automatic turn retry policy stored in settings.json.",
      );

      api.settings.onChange(() => api.emitUpdate("main"));

      const getConfig = (): RetryConfig => {
        const s = api.settings.get<Partial<RetryConfig>>();
        return {
          enabled: s.enabled ?? DEFAULT_CONFIG.enabled,
          maxAttempts: s.maxAttempts ?? DEFAULT_CONFIG.maxAttempts,
          baseDelayMs: s.baseDelayMs ?? DEFAULT_CONFIG.baseDelayMs,
          maxDelayMs: s.maxDelayMs ?? DEFAULT_CONFIG.maxDelayMs,
          retryRateLimits: s.retryRateLimits ?? DEFAULT_CONFIG.retryRateLimits,
          retryTransient: s.retryTransient ?? DEFAULT_CONFIG.retryTransient,
        };
      };

      const updateConfig = (patch: Partial<RetryConfig>): RetryConfig => {
        const cur = getConfig();
        const next: RetryConfig = {
          enabled: patch.enabled ?? cur.enabled,
          maxAttempts: Math.max(1, Math.min(10, Math.floor(patch.maxAttempts ?? cur.maxAttempts))),
          baseDelayMs: Math.max(
            0,
            Math.min(300_000, Math.floor(patch.baseDelayMs ?? cur.baseDelayMs)),
          ),
          maxDelayMs: Math.max(
            0,
            Math.min(3_600_000, Math.floor(patch.maxDelayMs ?? cur.maxDelayMs)),
          ),
          retryRateLimits: patch.retryRateLimits ?? cur.retryRateLimits,
          retryTransient: patch.retryTransient ?? cur.retryTransient,
        };
        api.settings.update(next);
        api.emitUpdate("main");
        return next;
      };

      api.onHook("turn.after_finish", (ctx) => {
        if (ctx.status !== "failed") return;
        const cfg = getConfig();
        if (!cfg.enabled) return;
        if (ctx.attemptNumber >= cfg.maxAttempts) return;
        if (isNonRetryableQuotaError(ctx.error)) return;

        const cat = ctx.errorCategory ?? "unknown";
        // The runtime category misses local inference engine crash signatures
        // ("engine stopped unexpectedly", "illegal memory access", ...), so
        // fall back to the shared provider classifier for unclassified errors.
        const providerTransient =
          ctx.error !== undefined &&
          (cat === "unknown" || cat === "transient") &&
          isRetryableTransportError(ctx.error);
        const shouldRetry =
          (cat === "rate_limit" && cfg.retryRateLimits) ||
          (cat === "transient" && cfg.retryTransient) ||
          providerTransient;
        if (!shouldRetry) return;

        const hinted = parseRetryAfterMs(ctx.error);
        const expBackoff = cfg.baseDelayMs * 2 ** Math.max(0, ctx.attemptNumber - 1);
        const delayMs = Math.min(cfg.maxDelayMs, hinted !== undefined ? hinted : expBackoff);

        db.prepare(
          `INSERT INTO retry_events (owner_id, provider, category, attempt, delay_ms, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          ctx.ownerId,
          ctx.provider,
          cat,
          ctx.attemptNumber + 1,
          delayMs,
          (ctx.error ?? "transient error").slice(0, 400),
          new Date().toISOString(),
        );
        pruneRetryEvents();
        api.emitUpdate("main");

        return {
          action: "retry",
          delayMs,
          reason: `${cat} (${ctx.provider})`,
        };
      });

      api.registerTool(
        {
          name: "retries_config",
          description: "Read or update automatic provider retry settings.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              max_attempts: { type: "integer" },
              base_delay_ms: { type: "integer" },
              max_delay_ms: { type: "integer" },
              retry_rate_limits: { type: "boolean" },
              retry_transient: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const patch: Partial<RetryConfig> = {};
          if (typeof args["enabled"] === "boolean") patch.enabled = args["enabled"];
          if (typeof args["max_attempts"] === "number") patch.maxAttempts = args["max_attempts"];
          if (typeof args["base_delay_ms"] === "number") patch.baseDelayMs = args["base_delay_ms"];
          if (typeof args["max_delay_ms"] === "number") patch.maxDelayMs = args["max_delay_ms"];
          if (typeof args["retry_rate_limits"] === "boolean")
            patch.retryRateLimits = args["retry_rate_limits"];
          if (typeof args["retry_transient"] === "boolean")
            patch.retryTransient = args["retry_transient"];
          const config = Object.keys(patch).length > 0 ? updateConfig(patch) : getConfig();
          const recent = db
            .prepare("SELECT * FROM retry_events ORDER BY id DESC LIMIT 20")
            .all() as unknown as RetryEventRow[];
          return { config, recent };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Provider Retries",
          description: "Automatic retry policy and recent retry history",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const cfg = getConfig();
          const rows = db
            .prepare("SELECT * FROM retry_events ORDER BY id DESC LIMIT 40")
            .all() as unknown as RetryEventRow[];
          const items: ExtensionViewItem[] = rows.map((r) => ({
            id: String(r.id),
            label: `${r.owner_id} · ${r.provider} (attempt ${r.attempt})`,
            badge: `${r.category} · ${r.delay_ms}ms`,
            description: r.error.slice(0, 80),
            detailMarkdown: [
              `## Retry #${r.id}`,
              `- Owner: \`${r.owner_id}\``,
              `- Provider: \`${r.provider}\``,
              `- Category: \`${r.category}\``,
              `- Delay: ${r.delay_ms}ms (attempt ${r.attempt})`,
              `- At: ${r.created_at}`,
              "",
              `\`\`\`\n${r.error}\n\`\`\``,
            ].join("\n"),
          }));
          return {
            kind: "list_detail",
            title: "Provider Retries",
            summary: `${cfg.enabled ? "enabled" : "disabled"} · max ${cfg.maxAttempts} attempts · backoff ${cfg.baseDelayMs}..${cfg.maxDelayMs}ms`,
            emptyMessage: "No retries triggered yet.",
            items,
            globalActions: [
              {
                id: "configure",
                label: "Configure",
                key: "c",
                style: "primary",
                fields: [
                  { name: "enabled", label: "Enabled", kind: "boolean", defaultValue: cfg.enabled },
                  {
                    name: "maxAttempts",
                    label: "Max attempts",
                    kind: "number",
                    defaultValue: cfg.maxAttempts,
                  },
                  {
                    name: "baseDelayMs",
                    label: "Base delay (ms)",
                    kind: "number",
                    defaultValue: cfg.baseDelayMs,
                  },
                  {
                    name: "maxDelayMs",
                    label: "Max delay (ms)",
                    kind: "number",
                    defaultValue: cfg.maxDelayMs,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("configure", (payload) => {
        const next = updateConfig({
          ...(typeof payload["enabled"] === "boolean" ? { enabled: payload["enabled"] } : {}),
          ...(payload["maxAttempts"] !== undefined
            ? { maxAttempts: Number(payload["maxAttempts"]) }
            : {}),
          ...(payload["baseDelayMs"] !== undefined
            ? { baseDelayMs: Number(payload["baseDelayMs"]) }
            : {}),
          ...(payload["maxDelayMs"] !== undefined
            ? { maxDelayMs: Number(payload["maxDelayMs"]) }
            : {}),
        });
        return {
          ok: true,
          message: `Updated retry policy (enabled=${next.enabled}, max=${next.maxAttempts}).`,
          refresh: true,
        };
      });

      api.registerCommand(
        {
          name: "retries",
          description: "Inspect or configure automatic provider turn retries",
          usage: "fk retries [status | enable | disable | set --max N --base-ms N --max-ms N]",
        },
        (args) => {
          const sub = args[0] ?? "status";
          if (sub === "enable") {
            updateConfig({ enabled: true });
            return { ok: true, output: "Provider retries enabled." };
          }
          if (sub === "disable") {
            updateConfig({ enabled: false });
            return { ok: true, output: "Provider retries disabled." };
          }
          if (sub === "set") {
            const patch: Partial<RetryConfig> = {};
            for (let i = 1; i < args.length; i++) {
              if (args[i] === "--max" && args[i + 1]) patch.maxAttempts = Number(args[++i]);
              else if (args[i] === "--base-ms" && args[i + 1])
                patch.baseDelayMs = Number(args[++i]);
              else if (args[i] === "--max-ms" && args[i + 1]) patch.maxDelayMs = Number(args[++i]);
            }
            const next = updateConfig(patch);
            return { ok: true, output: JSON.stringify(next, null, 2) };
          }
          const cfg = getConfig();
          const rows = db
            .prepare("SELECT * FROM retry_events ORDER BY id DESC LIMIT 10")
            .all() as unknown as RetryEventRow[];
          return {
            ok: true,
            output: [
              `enabled: ${cfg.enabled} | max_attempts: ${cfg.maxAttempts} | delay: ${cfg.baseDelayMs}..${cfg.maxDelayMs}ms`,
              ...(rows.length > 0
                ? [
                    "Recent retries:",
                    ...rows.map(
                      (r) =>
                        `  #${r.id} ${r.owner_id} ${r.provider} [${r.category}] attempt=${r.attempt} delay=${r.delay_ms}ms`,
                    ),
                  ]
                : ["Recent retries: none"]),
            ].join("\n"),
          };
        },
      );
    },
  };
}
