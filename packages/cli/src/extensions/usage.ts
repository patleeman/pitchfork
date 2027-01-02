import crypto from "node:crypto";
import type { ExtensionViewItem, ExtensionViewPayload, SegmentId } from "@pitchfork/core";
import {
  dispatchOperationalAlert,
  type ExtensionApi,
  type PitchforkExtension,
  type RuntimeEvent,
} from "@pitchfork/runtime";

export interface UsageConfig {
  readonly dailyTokenBudget: number;
  readonly threadTokenBudget: number;
  readonly warnPercent: number;
  readonly hardStop: boolean;
  readonly autoDailyTokenBudget: number;
  readonly autoThreadTokenBudget: number;
  readonly maxAutoHops: number;
}

export interface UsageGuardHandle {
  getConfig(): UsageConfig;
  getTodayTokens(): number;
  getOwnerTokens(ownerId: string): number;
  checkAutoBudget(ownerId?: string, hops?: number): { allowed: boolean; reason?: string };
}

const usageGuards = new WeakMap<ExtensionApi["runtime"], UsageGuardHandle>();

export function usageGuardFor(runtime: ExtensionApi["runtime"]): UsageGuardHandle | undefined {
  return usageGuards.get(runtime);
}

export interface UsageBreakdownRow {
  readonly key: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly totalTokens: number;
  readonly events: number;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * Built-in `usage` extension:
 * - Tracks live token consumption per day, provider, model, and thread/owner in isolated SQLite.
 * - Normalizes cumulative vs per-turn provider usage updates to prevent double-counting.
 * - Enforces optional daily and per-thread token budget warnings surfaced directly into the
 *   Unified Inbox via `registerInboxProvider`.
 */
export function createUsageExtension(options?: { readonly now?: () => Date }): PitchforkExtension {
  const nowFn = options?.now ?? (() => new Date());

  return {
    id: "usage",
    name: "Usage & Budgets",
    version: "0.1.0",
    description:
      "Token usage tracking per provider, model, and day with optional budget guardrails",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("usage");
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_events (
          id TEXT PRIMARY KEY,
          day TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cached_tokens INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          segment_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_usage_day_provider ON usage_events (day, provider);
        CREATE INDEX IF NOT EXISTS idx_usage_owner ON usage_events (owner_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS usage_notices (
          id TEXT PRIMARY KEY,
          day TEXT NOT NULL,
          scope_key TEXT NOT NULL UNIQUE,
          severity TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          dismissed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS usage_segment_watermarks (
          seg_key TEXT PRIMARY KEY,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cached_tokens INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const usageEventCols = db
        .prepare("PRAGMA table_info(usage_events)")
        .all() as unknown as Array<{
        readonly name: string;
      }>;
      if (!usageEventCols.some((c) => c.name === "segment_id")) {
        db.exec("ALTER TABLE usage_events ADD COLUMN segment_id TEXT");
      }
      const usageNoticeCols = db
        .prepare("PRAGMA table_info(usage_notices)")
        .all() as unknown as Array<{
        readonly name: string;
      }>;
      if (!usageNoticeCols.some((c) => c.name === "routed_at")) {
        db.exec("ALTER TABLE usage_notices ADD COLUMN routed_at TEXT");
      }

      api.settings.define(
        [
          {
            key: "dailyTokenBudget",
            label: "Daily token budget",
            description: "Optional daily token guardrail across all providers (0 = unlimited).",
            type: "integer",
            min: 0,
            default: 0,
          },
          {
            key: "threadTokenBudget",
            label: "Per-thread token budget",
            description: "Optional per-thread token guardrail (0 = unlimited).",
            type: "integer",
            min: 0,
            default: 0,
          },
          {
            key: "warnPercent",
            label: "Warning threshold (%)",
            description: "Percentage of budget at which a warning appears in Unified Inbox.",
            type: "integer",
            min: 10,
            max: 100,
            default: 80,
          },
          {
            key: "hardStop",
            label: "Hard stop automated runs",
            description:
              "Stop automated and reconciler runs when budget limits are hit instead of only warning.",
            type: "boolean",
            default: true,
          },
          {
            key: "autoDailyTokenBudget",
            label: "Automated daily token cap",
            description: "Daily token cap for automated/opportunistic background runs.",
            type: "integer",
            min: 0,
            default: 250_000,
          },
          {
            key: "autoThreadTokenBudget",
            label: "Automated thread token cap",
            description: "Per-thread token cap for automated/reconciler worker runs.",
            type: "integer",
            min: 0,
            default: 100_000,
          },
          {
            key: "maxAutoHops",
            label: "Max automated hops",
            description: "Maximum consecutive automated dispatch hops before stopping.",
            type: "integer",
            min: 1,
            max: 20,
            default: 4,
          },
        ],
        "Token usage budget guardrails stored in settings.json.",
      );

      api.settings.onChange(() => api.emitUpdate("usage"));

      let closed = false;
      const selectWatermarkStmt = db.prepare(
        "SELECT input_tokens, output_tokens, cached_tokens FROM usage_segment_watermarks WHERE seg_key = ?",
      );
      const selectLatestBoundWatermarkStmt = db.prepare(
        `SELECT seg_key, input_tokens, output_tokens, cached_tokens
         FROM usage_segment_watermarks
         WHERE seg_key LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      );
      const hasSegmentWatermarkStmt = db.prepare(
        "SELECT 1 FROM usage_segment_watermarks WHERE seg_key = ? OR seg_key LIKE ? ESCAPE '\\' LIMIT 1",
      );
      const deleteWatermarkStmt = db.prepare(
        "DELETE FROM usage_segment_watermarks WHERE seg_key = ?",
      );
      const upsertWatermarkStmt = db.prepare(`
        INSERT INTO usage_segment_watermarks (seg_key, input_tokens, output_tokens, cached_tokens, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(seg_key) DO UPDATE SET
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cached_tokens = excluded.cached_tokens,
          updated_at = excluded.updated_at
      `);
      const backfillSinceStmt = db.prepare(`
        SELECT
          COUNT(*) AS cnt,
          COALESCE(SUM(input_tokens), 0) AS sum_in,
          COALESCE(SUM(output_tokens), 0) AS sum_out,
          COALESCE(SUM(cached_tokens), 0) AS sum_cache
        FROM usage_events
        WHERE owner_id = ? AND provider = ? AND model = ? AND created_at >= ? AND segment_id IS NULL
      `);
      const backfillAllStmt = db.prepare(`
        SELECT
          COUNT(*) AS cnt,
          COALESCE(SUM(input_tokens), 0) AS sum_in,
          COALESCE(SUM(output_tokens), 0) AS sum_out,
          COALESCE(SUM(cached_tokens), 0) AS sum_cache
        FROM usage_events
        WHERE owner_id = ? AND provider = ? AND model = ? AND segment_id IS NULL
      `);
      const insertUsageEventStmt = db.prepare(`
        INSERT INTO usage_events (id, day, owner_id, provider, model, input_tokens, output_tokens, cached_tokens, created_at, segment_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const getConfig = (): UsageConfig => {
        const s = api.settings.get<Partial<UsageConfig>>();
        const daily = Number(s.dailyTokenBudget ?? 0);
        const thread = Number(s.threadTokenBudget ?? 0);
        const warn = Number(s.warnPercent ?? 80);
        const autoDaily = Number(s.autoDailyTokenBudget ?? 250_000);
        const autoThread = Number(s.autoThreadTokenBudget ?? 100_000);
        const maxHops = Number(s.maxAutoHops ?? 4);
        return {
          dailyTokenBudget: Number.isFinite(daily) && daily > 0 ? Math.floor(daily) : 0,
          threadTokenBudget: Number.isFinite(thread) && thread > 0 ? Math.floor(thread) : 0,
          warnPercent: Number.isFinite(warn) && warn >= 10 && warn <= 100 ? Math.floor(warn) : 80,
          hardStop: typeof s.hardStop === "boolean" ? s.hardStop : true,
          autoDailyTokenBudget:
            Number.isFinite(autoDaily) && autoDaily >= 0 ? Math.floor(autoDaily) : 250_000,
          autoThreadTokenBudget:
            Number.isFinite(autoThread) && autoThread >= 0 ? Math.floor(autoThread) : 100_000,
          maxAutoHops:
            Number.isFinite(maxHops) && maxHops >= 1 && maxHops <= 20 ? Math.floor(maxHops) : 4,
        };
      };

      const getTodayTokens = (): number => {
        const today = nowFn().toISOString().slice(0, 10);
        const row = db
          .prepare(
            "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM usage_events WHERE day = ?",
          )
          .get(today) as { total: number };
        return Number(row.total);
      };

      const getOwnerTokens = (ownerId: string): number => {
        const row = db
          .prepare(
            "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM usage_events WHERE owner_id = ?",
          )
          .get(ownerId) as { total: number };
        return Number(row.total);
      };

      const guardHandle: UsageGuardHandle = {
        getConfig,
        getTodayTokens,
        getOwnerTokens,
        checkAutoBudget(ownerId?: string, hops = 0) {
          const cfg = getConfig();
          if (!cfg.hardStop) return { allowed: true };
          if (hops >= cfg.maxAutoHops) {
            return { allowed: false, reason: `maxAutoHops (${cfg.maxAutoHops}) reached` };
          }
          if (cfg.autoDailyTokenBudget > 0 && getTodayTokens() >= cfg.autoDailyTokenBudget) {
            return {
              allowed: false,
              reason: `autoDailyTokenBudget (${fmtTokens(cfg.autoDailyTokenBudget)}) reached`,
            };
          }
          if (
            ownerId &&
            cfg.autoThreadTokenBudget > 0 &&
            getOwnerTokens(ownerId) >= cfg.autoThreadTokenBudget
          ) {
            return {
              allowed: false,
              reason: `autoThreadTokenBudget (${fmtTokens(cfg.autoThreadTokenBudget)}) reached`,
            };
          }
          return { allowed: true };
        },
      };
      usageGuards.set(api.runtime, guardHandle);

      const setConfig = (patch: Partial<UsageConfig>): UsageConfig => {
        const nextPatch: Partial<UsageConfig> = {};
        if (patch.dailyTokenBudget !== undefined) {
          (nextPatch as Record<string, unknown>)["dailyTokenBudget"] = Math.max(
            0,
            Math.floor(Number(patch.dailyTokenBudget) || 0),
          );
        }
        if (patch.threadTokenBudget !== undefined) {
          (nextPatch as Record<string, unknown>)["threadTokenBudget"] = Math.max(
            0,
            Math.floor(Number(patch.threadTokenBudget) || 0),
          );
        }
        if (patch.warnPercent !== undefined) {
          (nextPatch as Record<string, unknown>)["warnPercent"] = Math.max(
            10,
            Math.min(100, Math.floor(Number(patch.warnPercent) || 80)),
          );
        }
        api.settings.update(nextPatch);
        api.emitUpdate("usage");
        return getConfig();
      };

      const recordBudgetNotice = (
        day: string,
        scopeKey: string,
        severity: "warn" | "urgent",
        title: string,
        body: string,
        humanTitle: string,
        humanBody: string,
      ): void => {
        const existing = db
          .prepare("SELECT id, dismissed FROM usage_notices WHERE scope_key = ?")
          .get(scopeKey) as { id?: string; dismissed?: number } | undefined;
        let id = existing?.id;
        if (!id) {
          id = `ubg_${crypto.randomBytes(5).toString("hex")}`;
          db.prepare(
            `INSERT INTO usage_notices (id, day, scope_key, severity, title, body, dismissed, created_at, routed_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)`,
          ).run(id, day, scopeKey, severity, title, body, nowFn().toISOString());
        } else if (existing?.dismissed === 1) {
          return;
        }
        const routed = dispatchOperationalAlert(api.runtime, {
          key: `usage:${scopeKey}`,
          source: "usage",
          threadId: "main",
          severity,
          maxAttempts: 1,
          title,
          detail: body,
          inspectHint:
            "Inspect token usage via usage_summary, check for runaway background workers, and pause or adjust budgets if needed.",
          humanTitle,
          humanBody,
          legacyRef: `usage:${id}`,
          nowMs: nowFn().getTime(),
        });
        if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
          db.prepare("UPDATE usage_notices SET routed_at = ? WHERE id = ?").run(
            nowFn().toISOString(),
            id,
          );
        }
        api.emitUpdate("usage");
      };

      const getSummary = (days = 7) => {
        const cleanDays = Math.max(1, Math.min(90, Math.floor(days)));
        const now = nowFn();
        const today = now.toISOString().slice(0, 10);
        const cutoff = new Date(now.getTime() - (cleanDays - 1) * 86_400_000)
          .toISOString()
          .slice(0, 10);

        const todayRow = db
          .prepare(
            `SELECT COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cached_tokens),0) AS c, COUNT(*) AS n
             FROM usage_events WHERE day = ?`,
          )
          .get(today) as { i: number; o: number; c: number; n: number };

        const byProviderRaw = db
          .prepare(
            `SELECT provider AS k, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cached_tokens) AS c, COUNT(*) AS n
             FROM usage_events WHERE day >= ? GROUP BY provider ORDER BY (SUM(input_tokens)+SUM(output_tokens)) DESC`,
          )
          .all(cutoff) as unknown as Array<{
          k: string;
          i: number;
          o: number;
          c: number;
          n: number;
        }>;

        const byDayRaw = db
          .prepare(
            `SELECT day AS k, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cached_tokens) AS c, COUNT(*) AS n
             FROM usage_events WHERE day >= ? GROUP BY day ORDER BY day DESC`,
          )
          .all(cutoff) as unknown as Array<{
          k: string;
          i: number;
          o: number;
          c: number;
          n: number;
        }>;

        const mapRow = (r: {
          k: string;
          i: number;
          o: number;
          c: number;
          n: number;
        }): UsageBreakdownRow => ({
          key: r.k,
          inputTokens: Number(r.i),
          outputTokens: Number(r.o),
          cachedTokens: Number(r.c),
          totalTokens: Number(r.i) + Number(r.o),
          events: Number(r.n),
        });

        const todayTotal = Number(todayRow.i) + Number(todayRow.o);
        return {
          today,
          days: cleanDays,
          config: getConfig(),
          todayTokens: {
            inputTokens: Number(todayRow.i),
            outputTokens: Number(todayRow.o),
            cachedTokens: Number(todayRow.c),
            totalTokens: todayTotal,
            events: Number(todayRow.n),
          },
          byProvider: byProviderRaw.map(mapRow),
          byDay: byDayRaw.map(mapRow),
        };
      };

      // Subscribe to live usage events
      api.onEvent((event: RuntimeEvent) => {
        if (closed || event.type !== "usage") return;
        const parseTokenField = (value: unknown): number | null =>
          typeof value === "number" && Number.isFinite(value) && value >= 0
            ? Math.floor(value)
            : null;

        const rawIn = parseTokenField(event.total.inputTokens);
        const rawOut = parseTokenField(event.total.outputTokens);
        const rawCache =
          event.total.cachedInputTokens === undefined
            ? 0
            : parseTokenField(event.total.cachedInputTokens);
        if (rawIn === null || rawOut === null || rawCache === null) return;
        if (rawIn === 0 && rawOut === 0 && rawCache === 0) return;

        const activeSeg = api.runtime.store.ledger.getActiveSegment(event.ownerId);
        const isCumulative =
          typeof event.cumulativeSegment === "string" && event.cumulativeSegment.length > 0;
        const matchedSeg =
          event.cumulativeSegment && activeSeg?.id !== event.cumulativeSegment
            ? (api.runtime.store.ledger.getSegment?.(event.cumulativeSegment as SegmentId) ??
              undefined)
            : activeSeg && (!event.cumulativeSegment || activeSeg.id === event.cumulativeSegment)
              ? activeSeg
              : undefined;
        const provider =
          matchedSeg?.provider ?? activeSeg?.provider ?? api.runtime.config.defaultProvider;
        const model = matchedSeg?.model ?? activeSeg?.model ?? "default";
        const segId = event.cumulativeSegment ?? activeSeg?.id ?? "live";
        const nativeSessionId = matchedSeg?.nativeSessionId?.trim() || undefined;
        const unboundKey = `${event.ownerId}:${segId}`;
        const segKey = nativeSessionId ? `${unboundKey}:${nativeSessionId}` : unboundKey;

        const now = nowFn();
        const nowIso = now.toISOString();
        const day = nowIso.slice(0, 10);
        const id = `usg_${crypto.randomBytes(6).toString("hex")}`;

        let deltaIn = rawIn;
        let deltaOut = rawOut;
        let deltaCache = rawCache;
        let inTx = false;
        try {
          db.exec("BEGIN IMMEDIATE");
          inTx = true;

          type WatermarkRow = {
            input_tokens: number;
            output_tokens: number;
            cached_tokens: number;
          };
          type BackfillRow = {
            cnt: number;
            sum_in: number;
            sum_out: number;
            sum_cache: number;
          };
          const escapedPrefix = `${unboundKey.replace(/[\\%_]/g, "\\$&")}:%`;
          let effectiveSegKey = segKey;
          let prev = selectWatermarkStmt.get(effectiveSegKey) as WatermarkRow | undefined;
          let adoptedUnboundKey: string | undefined;
          if (!prev && nativeSessionId) {
            const unboundPrev = selectWatermarkStmt.get(unboundKey) as WatermarkRow | undefined;
            if (unboundPrev) {
              prev = unboundPrev;
              adoptedUnboundKey = unboundKey;
            }
          } else if (!prev && !nativeSessionId) {
            const latestBound = selectLatestBoundWatermarkStmt.get(escapedPrefix) as
              | (WatermarkRow & { seg_key: string })
              | undefined;
            if (latestBound) {
              effectiveSegKey = latestBound.seg_key;
              prev = latestBound;
            }
          }

          let backfillBase: { input: number; output: number; cached: number } | undefined;
          if (!prev && matchedSeg) {
            const hasExistingSegmentWatermark =
              hasSegmentWatermarkStmt.get(unboundKey, escapedPrefix) !== undefined;
            if (!hasExistingSegmentWatermark) {
              const backfill = matchedSeg.startedAt
                ? (backfillSinceStmt.get(
                    event.ownerId,
                    provider,
                    model,
                    matchedSeg.startedAt,
                  ) as BackfillRow)
                : (backfillAllStmt.get(event.ownerId, provider, model) as BackfillRow);
              if (Number(backfill.cnt) > 0) {
                backfillBase = {
                  input: Number(backfill.sum_in),
                  output: Number(backfill.sum_out),
                  cached: Number(backfill.sum_cache),
                };
              }
            }
          }

          let nextWatermark: { input: number; output: number; cached: number };
          let seededFromBackfill = false;

          if (isCumulative) {
            nextWatermark = { input: rawIn, output: rawOut, cached: rawCache };
            if (prev) {
              if (rawIn >= prev.input_tokens && rawOut >= prev.output_tokens) {
                deltaIn = rawIn - prev.input_tokens;
                deltaOut = rawOut - prev.output_tokens;
                deltaCache = Math.max(0, rawCache - prev.cached_tokens);
                nextWatermark = {
                  input: rawIn,
                  output: rawOut,
                  cached: Math.max(prev.cached_tokens, rawCache),
                };
              }
            } else if (backfillBase) {
              seededFromBackfill = true;
              if (rawIn >= backfillBase.input && rawOut >= backfillBase.output) {
                deltaIn = rawIn - backfillBase.input;
                deltaOut = rawOut - backfillBase.output;
                deltaCache = Math.max(0, rawCache - backfillBase.cached);
                nextWatermark = {
                  input: rawIn,
                  output: rawOut,
                  cached: Math.max(backfillBase.cached, rawCache),
                };
              } else {
                // Pre-upgrade DB already over-counted >= raw: seed watermark directly with zero charge.
                deltaIn = 0;
                deltaOut = 0;
                deltaCache = 0;
              }
            }
          } else {
            // Non-cumulative event: always charge in full, and advance the segment watermark additively
            // so any subsequent cumulative snapshot on the same segment does not double-count it.
            const baseIn = prev?.input_tokens ?? backfillBase?.input ?? 0;
            const baseOut = prev?.output_tokens ?? backfillBase?.output ?? 0;
            const baseCache = prev?.cached_tokens ?? backfillBase?.cached ?? 0;
            nextWatermark = {
              input: baseIn + rawIn,
              output: baseOut + rawOut,
              cached: baseCache + rawCache,
            };
          }

          const hasDelta = deltaIn > 0 || deltaOut > 0 || deltaCache > 0;
          if (hasDelta || adoptedUnboundKey !== undefined || seededFromBackfill) {
            upsertWatermarkStmt.run(
              effectiveSegKey,
              nextWatermark.input,
              nextWatermark.output,
              nextWatermark.cached,
              nowIso,
            );
            if (adoptedUnboundKey !== undefined) {
              deleteWatermarkStmt.run(adoptedUnboundKey);
            }
          }
          if (!hasDelta) {
            db.exec("COMMIT");
            inTx = false;
            return;
          }
          const eventSegmentId =
            event.cumulativeSegment ?? matchedSeg?.id ?? activeSeg?.id ?? "unsegmented";
          insertUsageEventStmt.run(
            id,
            day,
            event.ownerId,
            provider,
            model,
            deltaIn,
            deltaOut,
            deltaCache,
            nowIso,
            eventSegmentId,
          );
          db.exec("COMMIT");
          inTx = false;
        } catch (err) {
          if (inTx) {
            try {
              db.exec("ROLLBACK");
            } catch (rollbackErr) {
              console.warn(
                `[usage] Failed to rollback usage watermark transaction: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
              );
            }
          }
          throw err;
        }

        const cfg = getConfig();
        if (cfg.dailyTokenBudget > 0) {
          const row = db
            .prepare(
              "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM usage_events WHERE day = ?",
            )
            .get(day) as { total: number };
          const total = Number(row.total);
          const pct = Math.round((total / cfg.dailyTokenBudget) * 100);
          if (total >= cfg.dailyTokenBudget) {
            recordBudgetNotice(
              day,
              `daily:100:${day}`,
              "urgent",
              `Daily token budget reached (${pct}%)`,
              `Used ${fmtTokens(total)} of ${fmtTokens(cfg.dailyTokenBudget)} daily token budget on ${day}.`,
              "Daily token budget reached",
              `Today's token usage has reached ${pct}% of your configured daily limit (${fmtTokens(total)} of ${fmtTokens(cfg.dailyTokenBudget)}). Review Usage settings to raise the limit or pause background work.`,
            );
          } else if (pct >= cfg.warnPercent) {
            recordBudgetNotice(
              day,
              `daily:warn:${day}`,
              "warn",
              `Daily token budget at ${pct}%`,
              `Used ${fmtTokens(total)} of ${fmtTokens(cfg.dailyTokenBudget)} daily token budget on ${day}.`,
              `Daily token budget at ${pct}%`,
              `Today's token usage is at ${pct}% of your daily limit (${fmtTokens(total)} of ${fmtTokens(cfg.dailyTokenBudget)}). Check Usage if you want to slow down background work.`,
            );
          }
        }

        if (cfg.threadTokenBudget > 0 && event.ownerId !== "main") {
          const row = db
            .prepare(
              "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM usage_events WHERE owner_id = ?",
            )
            .get(event.ownerId) as { total: number };
          const total = Number(row.total);
          if (total >= cfg.threadTokenBudget) {
            recordBudgetNotice(
              day,
              `thread:100:${event.ownerId}`,
              "warn",
              `Thread token budget exceeded (${event.ownerId})`,
              `Thread ${event.ownerId} used ${fmtTokens(total)} tokens (limit ${fmtTokens(cfg.threadTokenBudget)}).`,
              "Background task hit its token budget",
              `A background task used ${fmtTokens(total)} tokens, which exceeds your ${fmtTokens(cfg.threadTokenBudget)} per-task limit. Check Usage or open the task to decide whether to continue.`,
            );
          }
        }

        api.emitUpdate("usage");
      });

      api.registerService({
        start() {
          usageGuards.set(api.runtime, guardHandle);
          // Safely migrate any pre-existing unrouted open usage_notices through the Main-first router.
          const unrouted = db
            .prepare(
              "SELECT id, scope_key, severity, title, body FROM usage_notices WHERE dismissed = 0 AND routed_at IS NULL ORDER BY created_at ASC",
            )
            .all() as unknown as Array<{
            id: string;
            scope_key: string;
            severity: string;
            title: string;
            body: string;
          }>;
          for (const row of unrouted) {
            const routed = dispatchOperationalAlert(api.runtime, {
              key: `usage:${row.scope_key}`,
              source: "usage",
              threadId: "main",
              severity: row.severity === "urgent" ? "urgent" : "warn",
              maxAttempts: 1,
              title: row.title,
              detail: row.body,
              inspectHint:
                "Inspect token usage via usage_summary, check for runaway background workers, and pause or adjust budgets if needed.",
              humanTitle: row.title,
              humanBody: "Review Usage settings if you want to adjust your limits or pause work.",
              legacyRef: `usage:${row.id}`,
              nowMs: nowFn().getTime(),
            });
            if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
              db.prepare("UPDATE usage_notices SET routed_at = ? WHERE id = ?").run(
                nowFn().toISOString(),
                row.id,
              );
            }
          }
        },
        stop() {
          closed = true;
          if (usageGuards.get(api.runtime) === guardHandle) {
            usageGuards.delete(api.runtime);
          }
        },
      });

      // 1. Supervisor MCP tools
      api.registerTool(
        {
          name: "usage_summary",
          description:
            "Inspect token consumption by day and provider along with active daily/thread budgets.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: { days: { type: "integer" } },
          },
        },
        (_claims, args) => getSummary(typeof args["days"] === "number" ? args["days"] : 7),
      );

      api.registerTool(
        {
          name: "usage_config",
          description:
            "Read or update daily and per-thread token budget guardrails (0 disables a cap).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              daily_token_budget: { type: "integer" },
              thread_token_budget: { type: "integer" },
              warn_percent: { type: "integer" },
            },
          },
        },
        (_claims, args) => {
          const hasPatch =
            typeof args["daily_token_budget"] === "number" ||
            typeof args["thread_token_budget"] === "number" ||
            typeof args["warn_percent"] === "number";
          return {
            config: hasPatch
              ? setConfig({
                  ...(typeof args["daily_token_budget"] === "number"
                    ? { dailyTokenBudget: args["daily_token_budget"] }
                    : {}),
                  ...(typeof args["thread_token_budget"] === "number"
                    ? { threadTokenBudget: args["thread_token_budget"] }
                    : {}),
                  ...(typeof args["warn_percent"] === "number"
                    ? { warnPercent: args["warn_percent"] }
                    : {}),
                })
              : getConfig(),
          };
        },
      );

      // 2. Declarative View + Actions (`/usage`, `Ctrl+E`)
      api.registerView(
        {
          id: "usage",
          title: "Usage & Budgets",
          description: "Token consumption by provider and day with optional budget guardrails",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const sum = getSummary(7);
          const cfg = sum.config;
          const items: ExtensionViewItem[] = [
            ...sum.byProvider.map((p) => ({
              id: `prov:${p.key}`,
              label: `Provider: ${p.key}`,
              badge: `${fmtTokens(p.totalTokens)} tokens`,
              description: `in ${fmtTokens(p.inputTokens)} · out ${fmtTokens(p.outputTokens)} · cache ${fmtTokens(p.cachedTokens)}`,
              detailMarkdown: [
                `- **Provider**: \`${p.key}\` (last ${sum.days} days)`,
                `- **Total**: ${p.totalTokens.toLocaleString()} tokens across ${p.events} event(s)`,
                `- **Input**: ${p.inputTokens.toLocaleString()} · **Output**: ${p.outputTokens.toLocaleString()} · **Cached**: ${p.cachedTokens.toLocaleString()}`,
              ].join("\n"),
            })),
            ...sum.byDay.map((d) => ({
              id: `day:${d.key}`,
              label: `Day: ${d.key}`,
              badge: `${fmtTokens(d.totalTokens)} tokens`,
              description: `${d.events} usage event(s)`,
              detailMarkdown: `- **Date**: ${d.key}\n- **Input**: ${d.inputTokens.toLocaleString()}\n- **Output**: ${d.outputTokens.toLocaleString()}\n- **Cached**: ${d.cachedTokens.toLocaleString()}`,
            })),
          ];

          const budgetText =
            cfg.dailyTokenBudget > 0
              ? ` · daily cap ${fmtTokens(sum.todayTokens.totalTokens)}/${fmtTokens(cfg.dailyTokenBudget)}`
              : " · no daily cap";
          return {
            kind: "list_detail",
            title: "Usage & Budgets",
            summary: `Today: ${fmtTokens(sum.todayTokens.totalTokens)} tokens${budgetText}`,
            emptyMessage: "No token usage recorded yet. Usage updates automatically as turns run.",
            items,
            globalActions: [
              {
                id: "configure",
                label: "Set budgets",
                key: "c",
                style: "primary",
                fields: [
                  {
                    name: "daily_token_budget",
                    label: "Daily token budget (0 = unlimited)",
                    kind: "number",
                    defaultValue: cfg.dailyTokenBudget,
                  },
                  {
                    name: "thread_token_budget",
                    label: "Per-thread token budget (0 = unlimited)",
                    kind: "number",
                    defaultValue: cfg.threadTokenBudget,
                  },
                  {
                    name: "warn_percent",
                    label: "Warn at percent (10-100)",
                    kind: "number",
                    defaultValue: cfg.warnPercent,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("configure", (payload) => {
        const updated = setConfig({
          ...(payload["daily_token_budget"] !== undefined
            ? { dailyTokenBudget: Number(payload["daily_token_budget"]) }
            : {}),
          ...(payload["thread_token_budget"] !== undefined
            ? { threadTokenBudget: Number(payload["thread_token_budget"]) }
            : {}),
          ...(payload["warn_percent"] !== undefined
            ? { warnPercent: Number(payload["warn_percent"]) }
            : {}),
        });
        return {
          ok: true,
          message: `Saved budgets (daily:${updated.dailyTokenBudget || "off"}, thread:${updated.threadTokenBudget || "off"}).`,
          data: updated,
          refresh: true,
        };
      });

      api.registerAction("dismiss_notice", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare("UPDATE usage_notices SET dismissed = 1 WHERE id = ?").run(id);
        api.emitUpdate("usage");
        return { ok: true, message: "Dismissed budget notice.", refresh: true };
      });

      // 3. CLI subcommand (`fk usage ...`)
      api.registerCommand(
        {
          name: "usage",
          description: "Inspect token consumption and configure daily/thread token budgets.",
          usage:
            "fk usage [summary [--days 7] | config [--daily-tokens <n>] [--thread-tokens <n>] [--warn-pct <n>]]",
        },
        (args) => {
          const sub = args[0] ?? "summary";
          const rest = args.slice(1);

          if (sub === "config") {
            const patch: {
              dailyTokenBudget?: number;
              threadTokenBudget?: number;
              warnPercent?: number;
            } = {};
            let hasPatch = false;
            for (let i = 0; i < rest.length; i++) {
              const f = rest[i]!;
              if (f === "--daily-tokens" && rest[i + 1] !== undefined) {
                patch.dailyTokenBudget = Number(rest[++i]!);
                hasPatch = true;
              } else if (f === "--thread-tokens" && rest[i + 1] !== undefined) {
                patch.threadTokenBudget = Number(rest[++i]!);
                hasPatch = true;
              } else if (f === "--warn-pct" && rest[i + 1] !== undefined) {
                patch.warnPercent = Number(rest[++i]!);
                hasPatch = true;
              }
            }
            const cfg = hasPatch ? setConfig(patch) : getConfig();
            return {
              ok: true,
              output: [
                `daily_token_budget:  ${cfg.dailyTokenBudget || "(unlimited)"}`,
                `thread_token_budget: ${cfg.threadTokenBudget || "(unlimited)"}`,
                `warn_percent:        ${cfg.warnPercent}%`,
              ].join("\n"),
              data: { config: cfg },
            };
          }

          let days = 7;
          for (let i = 0; i < rest.length; i++) {
            if (rest[i] === "--days" && rest[i + 1]) days = Number(rest[++i]!);
          }
          const sum = getSummary(days);
          const lines = [
            `Today (${sum.today}): ${fmtTokens(sum.todayTokens.totalTokens)} tokens (in ${fmtTokens(sum.todayTokens.inputTokens)}, out ${fmtTokens(sum.todayTokens.outputTokens)}, cache ${fmtTokens(sum.todayTokens.cachedTokens)})`,
            `Budgets: daily=${sum.config.dailyTokenBudget || "unlimited"}, thread=${sum.config.threadTokenBudget || "unlimited"} (warn ${sum.config.warnPercent}%)`,
            ...(sum.byProvider.length > 0
              ? [
                  `By provider (last ${sum.days}d):`,
                  ...sum.byProvider.map(
                    (p) =>
                      `  ${p.key.padEnd(18)} ${fmtTokens(p.totalTokens).padStart(8)}  (in ${fmtTokens(p.inputTokens)}, out ${fmtTokens(p.outputTokens)})`,
                  ),
                ]
              : ["No usage events recorded yet."]),
          ];
          return { ok: true, output: lines.join("\n"), data: sum };
        },
      );
    },
  };
}
