import type { DatabaseSync } from "node:sqlite";
import {
  containsMachineryText,
  type LedgerEntry,
  type LedgerItemSummary,
  type LedgerSummaryItemKind,
  type LedgerSummarySourceInput,
  sanitizeLlmLedgerSummary,
  summarizeLedgerItemDeterministic,
  type ThreadRecord,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 8_000;
const FAILURE_BACKOFF_MS = 30_000;
const MAX_FAILURE_BACKOFF_MS = 5 * 60_000;
const MAX_BACKFILL_THREADS = 80;
const MAX_BACKFILL_LEDGER = 160;
const DEFAULT_LIST_LIMIT = 400;

const SUMMARY_SYSTEM_PROMPT = `Summarize one work-tree ledger item into plain Simple English bullet points for a human operator.
Return ONE minified JSON object with exact keys:
{"headline":"<= 65 chars plain title","summary":"<= 95 chars short outcome","bullets":["bullet 1","bullet 2","bullet 3"]}

Rules:
- Write 2 to 4 short bullets (<= 110 chars each) stating concrete actions and results: what was done, what happened, and what the outcome is.
- Lead each bullet with an active verb or concrete result. Do not repeat the headline or reword the task prompt as filler.
- NEVER include commit SHAs, internal IDs (thr_..., cull_..., apr_..., ent_...), PIDs, raw filesystem paths, API routes (/v1/...), file:line traces (foo.ts:123), or code jargon.
- Replace internal shorthand with everyday words (for example: "reverted tags" instead of "undone tags", "locally signed" instead of "ad-hoc signed", "clean swap" instead of "atomic cutover", "recent project" instead of "LastProject").
- For waiting approvals, state what needs a decision and what happens when approved or dismissed.
- Use Simple English: active verbs, short clauses, concrete outcomes. No markdown, no backticks, no bullet prefixes inside strings, no buzzwords.`;

interface LedgerSummaryExtensionConfig {
  readonly enabled?: boolean;
  readonly endpoint?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
}

interface ResolvedLlmTarget {
  readonly endpoint: string;
  readonly model: string;
  readonly headers: Record<string, string>;
  readonly timeoutMs: number;
  readonly maxConcurrency: number;
}

interface PendingLlmJob {
  readonly dedupeKey: string;
  readonly input: LedgerSummarySourceInput;
  readonly fallback: LedgerItemSummary;
}

export interface LedgerSummariesHandle {
  /** Returns cached summary for a key (or undefined). */
  get(key: string): LedgerItemSummary | undefined;
  /** Returns a map of cached summaries, optionally filtered by keys. */
  getMap(keys?: readonly string[]): Record<string, LedgerItemSummary>;
  /** Synchronously ensures deterministic summaries exist for recent threads and ledger entries. */
  syncRecent(opts?: { readonly enqueueLlm?: boolean }): Record<string, LedgerItemSummary>;
  /** Schedules a coalesced background backfill outside HTTP request paths. */
  scheduleSyncRecent(opts?: { readonly enqueueLlm?: boolean }): void;
  /** Explicitly summarizes one item (deterministic immediately, optional async LLM refinement). */
  summarize(
    input: LedgerSummarySourceInput,
    opts?: { readonly enqueueLlm?: boolean },
  ): LedgerItemSummary;
  /** Triggers a refresh pass over recent items and returns current count + queued LLM jobs. */
  refresh(): { readonly count: number; readonly queued: number; readonly llmEnabled: boolean };
  /** Current backoff expiry timestamp (ms since epoch), 0 when healthy. */
  getBackoffUntilMs(): number;
}

const handles = new WeakMap<PitchforkRuntime, LedgerSummariesHandle>();

export function ledgerSummariesFor(runtime: PitchforkRuntime): LedgerSummariesHandle | undefined {
  return handles.get(runtime);
}

function hydrateRow(row: Record<string, unknown>): LedgerItemSummary {
  const recap =
    typeof row["recap"] === "string" && row["recap"].length > 0 ? row["recap"] : undefined;
  let bullets: string[] | undefined;
  if (typeof row["bullets_json"] === "string" && row["bullets_json"].length > 0) {
    try {
      const parsed = JSON.parse(row["bullets_json"]) as unknown;
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        );
        if (cleaned.length > 0) bullets = cleaned;
      }
    } catch {
      bullets = undefined;
    }
  }
  const model =
    typeof row["model"] === "string" && row["model"].length > 0 ? row["model"] : undefined;
  const kind = String(row["kind"]) as LedgerSummaryItemKind;
  const source = row["source"] === "llm" ? "llm" : "deterministic";
  return {
    key: String(row["item_key"]),
    kind,
    sourceHash: String(row["source_hash"]),
    headline: String(row["headline"]),
    summary: String(row["summary"]),
    ...(bullets ? { bullets } : {}),
    ...(recap ? { recap } : {}),
    source,
    ...(model ? { model } : {}),
    updatedAt: String(row["updated_at"]),
  };
}

function normalizeChatEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/\/systemone(?:\?|$)/i.test(trimmed)) return "";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return trimmed;
}

function authHeadersForEnv(apiKeyEnv: string | undefined): Record<string, string> {
  const name = typeof apiKeyEnv === "string" ? apiKeyEnv.trim() : "";
  if (!name || !ENV_VAR_NAME_RE.test(name)) return {};
  const secret = process.env[name]?.trim();
  if (!secret) return {};
  return { Authorization: `Bearer ${secret}` };
}

function parseSummaryJson(rawContent: string): {
  readonly headline?: string;
  readonly summary?: string;
  readonly bullets?: readonly string[];
  readonly recap?: string;
} | null {
  let obj: unknown;
  try {
    obj = JSON.parse(rawContent);
  } catch {
    const match = /\{[\s\S]*\}/.exec(rawContent);
    if (!match) return null;
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const headline = typeof rec["headline"] === "string" ? rec["headline"].trim() : undefined;
  const summary = typeof rec["summary"] === "string" ? rec["summary"].trim() : undefined;
  const recap = typeof rec["recap"] === "string" ? rec["recap"].trim() : undefined;
  const bullets = Array.isArray(rec["bullets"])
    ? rec["bullets"]
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : undefined;
  if (!headline && !summary && (!bullets || bullets.length === 0)) return null;
  return {
    ...(headline ? { headline } : {}),
    ...(summary ? { summary } : {}),
    ...(bullets && bullets.length > 0 ? { bullets } : {}),
    ...(recap ? { recap } : {}),
  };
}

function shouldRefineWithLlm(input: LedgerSummarySourceInput): boolean {
  if (input.kind === "wiki_group") return false;
  const combined = [input.title, input.outcome, input.goal, input.body]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!combined) return false;
  if (input.kind === "approval") return combined.length > 64 || containsMachineryText(combined);
  if (input.kind === "quiet") return combined.length > 100 || containsMachineryText(combined);
  // Threads: refine whenever there's a substantive outcome, a dense goal, or raw machinery text.
  const outcome = (input.outcome ?? "").trim();
  if (outcome.length > 48 || containsMachineryText(outcome)) return true;
  if (containsMachineryText(combined)) return true;
  if ((input.goal ?? "").trim().length > 64) return true;
  return false;
}

function inputForThread(thread: ThreadRecord): LedgerSummarySourceInput {
  return {
    key: `thr:${thread.id}`,
    kind: "thread",
    title: thread.title,
    goal: thread.goal,
    ...(thread.landSummary ? { outcome: thread.landSummary } : {}),
    status: thread.status,
    role: thread.role,
  };
}

function inputForApproval(
  entry: Extract<LedgerEntry, { kind: "approval" }>,
): LedgerSummarySourceInput {
  return {
    key: `appr:${entry.approvalId}`,
    kind: "approval",
    title: entry.summary,
    status: entry.status,
  };
}

function inputForQuietMessage(
  entry: Extract<LedgerEntry, { kind: "message" }>,
): LedgerSummarySourceInput {
  return {
    key: `quiet:${entry.id}`,
    kind: "quiet",
    body: entry.text,
  };
}

export function createLedgerSummariesExtension(): PitchforkExtension {
  return {
    id: "ledger-summaries",
    name: "Ledger Summaries",
    version: "0.2.0",
    description:
      "Caches plain-English bullet-point ledger summaries in SQLite, refining dense rows asynchronously via the configured chat LLM route.",

    setup(api: ExtensionApi) {
      const db: DatabaseSync = api.openSqlite("ledger_summaries");
      db.exec(`
        CREATE TABLE IF NOT EXISTS ledger_summaries (
          item_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          source_hash TEXT NOT NULL,
          headline TEXT NOT NULL,
          summary TEXT NOT NULL,
          bullets_json TEXT,
          recap TEXT,
          source TEXT NOT NULL CHECK (source IN ('deterministic', 'llm')),
          model TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_summaries_updated ON ledger_summaries(updated_at DESC);
      `);
      // Upgrade existing v1 SQLite databases in place without losing rows.
      const columns = db.prepare("PRAGMA table_info(ledger_summaries)").all() as {
        name?: unknown;
      }[];
      if (!columns.some((col) => col.name === "bullets_json")) {
        db.exec("ALTER TABLE ledger_summaries ADD COLUMN bullets_json TEXT");
      }

      api.settings.define(
        [
          {
            key: "enabled",
            label: "Async LLM refinement",
            description:
              "Refine dense ledger rows asynchronously using a configured chat completions route. Deterministic plain-English summaries always run immediately.",
            type: "boolean",
            default: true,
          },
          {
            key: "endpoint",
            label: "Summarization endpoint",
            description:
              "Optional OpenAI-compatible /v1/chat/completions URL. When blank, inherits triage.fallbackEndpoint (or triage.endpoint if using chat protocol).",
            type: "string",
            default: "",
          },
          {
            key: "model",
            label: "Summarization model",
            description:
              "Model or gateway alias for ledger summarization (e.g. a fast non-thinking chat route). When blank, inherits triage.fallbackModel.",
            type: "string",
            default: "",
          },
          {
            key: "apiKeyEnv",
            label: "API key env var",
            description: "Optional environment variable name holding a bearer token.",
            type: "string",
            default: "",
          },
          {
            key: "maxConcurrency",
            label: "Max concurrent summaries",
            description: "Upper bound on concurrent background summarization calls.",
            type: "integer",
            default: DEFAULT_MAX_CONCURRENCY,
            min: 1,
            max: 4,
          },
          {
            key: "timeoutMs",
            label: "Request timeout (ms)",
            description: "Per-request abort timeout for async LLM summarization.",
            type: "integer",
            default: DEFAULT_TIMEOUT_MS,
            min: 1_000,
            max: 30_000,
          },
        ],
        "SQLite-cached plain-English summaries for the zoomed-out Ledger work tree.",
      );

      let stopped = false;
      let activeWorkers = 0;
      let consecutiveFailures = 0;
      let backoffUntilMs = 0;
      const queue: PendingLlmJob[] = [];
      const queuedKeys = new Set<string>();
      const inFlightControllers = new Set<AbortController>();
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let syncTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingSyncEnqueueLlm = false;

      const recordFailure = (context: string, err?: unknown): void => {
        consecutiveFailures += 1;
        backoffUntilMs =
          Date.now() +
          Math.min(
            MAX_FAILURE_BACKOFF_MS,
            FAILURE_BACKOFF_MS * 2 ** Math.min(consecutiveFailures - 1, 3),
          );
        if (err !== undefined) {
          console.warn(
            `[ledger-summaries] LLM refinement failed for ${context}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      };

      const readCached = (key: string): LedgerItemSummary | undefined => {
        const row = db.prepare("SELECT * FROM ledger_summaries WHERE item_key = ?").get(key) as
          | Record<string, unknown>
          | undefined;
        return row ? hydrateRow(row) : undefined;
      };

      const writeCached = (item: LedgerItemSummary): void => {
        const bulletsJson =
          item.bullets && item.bullets.length > 0 ? JSON.stringify(item.bullets) : null;
        db.prepare(
          `INSERT INTO ledger_summaries (item_key, kind, source_hash, headline, summary, bullets_json, recap, source, model, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_key) DO UPDATE SET
             kind = excluded.kind,
             source_hash = excluded.source_hash,
             headline = excluded.headline,
             summary = excluded.summary,
             bullets_json = excluded.bullets_json,
             recap = excluded.recap,
             source = excluded.source,
             model = excluded.model,
             updated_at = excluded.updated_at`,
        ).run(
          item.key,
          item.kind,
          item.sourceHash,
          item.headline,
          item.summary,
          bulletsJson,
          item.recap ?? null,
          item.source,
          item.model ?? null,
          item.updatedAt,
        );
      };

      const resolveLlmTarget = (): ResolvedLlmTarget | null => {
        const extCfg = api.settings.get<LedgerSummaryExtensionConfig>();
        if (extCfg.enabled === false) return null;
        const triage = api.settings.backend?.read().triage;

        const rawEndpoint =
          (typeof extCfg.endpoint === "string" && extCfg.endpoint.trim()) ||
          (typeof triage?.fallbackEndpoint === "string" && triage.fallbackEndpoint.trim()) ||
          (triage?.protocol === "chat" && typeof triage.endpoint === "string"
            ? triage.endpoint.trim()
            : "");
        const endpoint = normalizeChatEndpoint(rawEndpoint);
        const model =
          (typeof extCfg.model === "string" && extCfg.model.trim()) ||
          (typeof triage?.fallbackModel === "string" && triage.fallbackModel.trim()) ||
          (triage?.protocol === "chat" && typeof triage.model === "string"
            ? triage.model.trim()
            : "");
        if (!endpoint || !model) return null;

        const apiKeyEnv =
          (typeof extCfg.apiKeyEnv === "string" && extCfg.apiKeyEnv.trim()) ||
          (typeof triage?.apiKeyEnv === "string" && triage.apiKeyEnv.trim()) ||
          undefined;
        const maxConcurrency = Math.max(
          1,
          Math.min(4, Math.floor(Number(extCfg.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY))),
        );
        const timeoutMs = Math.max(
          1_000,
          Math.min(30_000, Math.floor(Number(extCfg.timeoutMs ?? DEFAULT_TIMEOUT_MS))),
        );
        return {
          endpoint,
          model,
          headers: authHeadersForEnv(apiKeyEnv),
          timeoutMs,
          maxConcurrency,
        };
      };

      const emitSummaryUpdate = (summary: LedgerItemSummary): void => {
        if (typeof api.runtime.emitLedgerSummaryUpdated === "function") {
          api.runtime.emitLedgerSummaryUpdated(summary);
        } else {
          api.runtime.emitExtensionUpdated("ledger-summaries", summary.key);
        }
      };

      const buildUserPrompt = (input: LedgerSummarySourceInput): string => {
        const parts = [`Kind: ${input.kind}`];
        if (input.role) parts.push(`Role: ${input.role}`);
        if (input.status) parts.push(`Status: ${input.status}`);
        if (input.title) parts.push(`Title: ${input.title.slice(0, 240)}`);
        if (input.outcome) parts.push(`Outcome: ${input.outcome.slice(0, 1200)}`);
        if (input.goal) parts.push(`Goal: ${input.goal.slice(0, 500)}`);
        if (input.body) parts.push(`Body: ${input.body.slice(0, 1200)}`);
        return parts.join("\n");
      };

      const runLlmJob = async (job: PendingLlmJob, target: ResolvedLlmTarget): Promise<void> => {
        const ac = new AbortController();
        let timedOut = false;
        inFlightControllers.add(ac);
        const timer = setTimeout(() => {
          timedOut = true;
          ac.abort();
        }, target.timeoutMs);
        timer.unref?.();
        try {
          const res = await fetch(target.endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Session-Id": "pitchfork-ledger-summaries",
              ...target.headers,
            },
            body: JSON.stringify({
              model: target.model,
              temperature: 0.1,
              max_tokens: 260,
              response_format: { type: "json_object" },
              messages: [
                { role: "system", content: SUMMARY_SYSTEM_PROMPT },
                { role: "user", content: buildUserPrompt(job.input) },
              ],
            }),
            signal: ac.signal,
          });
          if (!res.ok) {
            recordFailure(job.input.key);
            return;
          }
          const payload = (await res.json()) as {
            choices?: { message?: { content?: unknown } }[];
          };
          const content = payload.choices?.[0]?.message?.content;
          if (typeof content !== "string" || !content.trim()) return;
          const parsed = parseSummaryJson(content);
          if (!parsed) return;

          consecutiveFailures = 0;
          backoffUntilMs = 0;
          if (stopped) return;

          // Never overwrite a newer source_hash if the thread updated while the LLM call was in flight.
          const current = readCached(job.input.key);
          if (current && current.sourceHash !== job.fallback.sourceHash) return;

          const refined = sanitizeLlmLedgerSummary(parsed, job.fallback, target.model);
          writeCached(refined);
          emitSummaryUpdate(refined);
        } catch (err) {
          if (stopped) return;
          if (timedOut) {
            recordFailure(job.input.key, new Error(`Timed out after ${target.timeoutMs}ms`));
            return;
          }
          recordFailure(job.input.key, err);
        } finally {
          clearTimeout(timer);
          inFlightControllers.delete(ac);
        }
      };

      const scheduleDrain = (delayMs = 0): void => {
        if (stopped || drainTimer || queue.length === 0) return;
        drainTimer = setTimeout(() => {
          drainTimer = undefined;
          drainQueue();
        }, delayMs);
        drainTimer.unref?.();
      };

      const drainQueue = (): void => {
        if (stopped || queue.length === 0) return;
        const target = resolveLlmTarget();
        if (!target) return;
        const now = Date.now();
        if (now < backoffUntilMs) {
          scheduleDrain(backoffUntilMs - now);
          return;
        }
        while (activeWorkers < target.maxConcurrency && queue.length > 0 && !stopped) {
          const job = queue.shift()!;
          queuedKeys.delete(job.dedupeKey);
          const current = readCached(job.input.key);
          if (
            !current ||
            current.sourceHash !== job.fallback.sourceHash ||
            current.source === "llm"
          ) {
            continue;
          }
          activeWorkers += 1;
          void runLlmJob(job, target).finally(() => {
            activeWorkers -= 1;
            if (!stopped && queue.length > 0) drainQueue();
          });
        }
      };

      const enqueueLlm = (input: LedgerSummarySourceInput, fallback: LedgerItemSummary): void => {
        if (stopped) return;
        if (!shouldRefineWithLlm(input)) return;
        if (!resolveLlmTarget()) return;
        const dedupeKey = `${input.key}:${fallback.sourceHash}`;
        if (queuedKeys.has(dedupeKey)) return;
        if (queue.length >= 120) return;
        queuedKeys.add(dedupeKey);
        queue.push({ dedupeKey, input, fallback });
        drainQueue();
      };

      const summarize = (
        input: LedgerSummarySourceInput,
        opts?: { readonly enqueueLlm?: boolean },
      ): LedgerItemSummary => {
        const deterministic = summarizeLedgerItemDeterministic(input);
        const existing = readCached(input.key);
        if (existing && existing.sourceHash === deterministic.sourceHash) {
          if (existing.source !== "llm" && opts?.enqueueLlm !== false) {
            enqueueLlm(input, existing);
          }
          return existing;
        }
        writeCached(deterministic);
        if (opts?.enqueueLlm !== false) {
          enqueueLlm(input, deterministic);
        }
        return deterministic;
      };

      const getMap = (keys?: readonly string[]): Record<string, LedgerItemSummary> => {
        const out: Record<string, LedgerItemSummary> = {};
        if (keys && keys.length > 0) {
          const stmt = db.prepare("SELECT * FROM ledger_summaries WHERE item_key = ?");
          for (const key of keys) {
            if (!key) continue;
            const row = stmt.get(key) as Record<string, unknown> | undefined;
            if (row) out[key] = hydrateRow(row);
          }
          return out;
        }
        const rows = db
          .prepare("SELECT * FROM ledger_summaries ORDER BY updated_at DESC LIMIT ?")
          .all(DEFAULT_LIST_LIMIT) as Record<string, unknown>[];
        for (const row of rows) {
          const item = hydrateRow(row);
          out[item.key] = item;
        }
        return out;
      };

      const syncRecent = (opts?: {
        readonly enqueueLlm?: boolean;
      }): Record<string, LedgerItemSummary> => {
        const shouldEnqueue = opts?.enqueueLlm ?? true;
        const threads = api.runtime.store.ledger.listThreads({ limit: MAX_BACKFILL_THREADS });
        for (const thread of threads) {
          summarize(inputForThread(thread), { enqueueLlm: shouldEnqueue });
        }
        const latestSeq = api.runtime.store.ledger.getLatestSeq();
        if (latestSeq > 0) {
          const entries = api.runtime.store.ledger.readRange({
            beforeSeq: latestSeq + 1,
            limit: MAX_BACKFILL_LEDGER,
          });
          const resolvedApprovalIds = new Set<string>();
          for (const entry of entries) {
            if (entry.kind === "approval" && entry.status !== "requested") {
              resolvedApprovalIds.add(entry.approvalId);
            }
          }
          for (const entry of entries) {
            if (
              entry.kind === "approval" &&
              entry.status === "requested" &&
              !resolvedApprovalIds.has(entry.approvalId)
            ) {
              summarize(inputForApproval(entry), { enqueueLlm: shouldEnqueue });
            } else if (
              entry.kind === "message" &&
              (entry.visibility === "quiet" || entry.quiet === true)
            ) {
              summarize(inputForQuietMessage(entry), { enqueueLlm: shouldEnqueue });
            }
          }
        }
        return getMap();
      };

      const scheduleSyncRecent = (opts?: { readonly enqueueLlm?: boolean }): void => {
        if (stopped) return;
        if (opts?.enqueueLlm !== false) pendingSyncEnqueueLlm = true;
        if (syncTimer) return;
        syncTimer = setTimeout(() => {
          syncTimer = undefined;
          const enqueueLlm = pendingSyncEnqueueLlm;
          pendingSyncEnqueueLlm = false;
          if (stopped) return;
          try {
            syncRecent({ enqueueLlm });
          } catch (err) {
            console.warn(
              "[ledger-summaries] background sync failed:",
              err instanceof Error ? err.message : String(err),
            );
          }
        }, 0);
        syncTimer.unref?.();
      };

      const refresh = () => {
        const map = syncRecent({ enqueueLlm: true });
        drainQueue();
        return {
          count: Object.keys(map).length,
          queued: queue.length,
          llmEnabled: resolveLlmTarget() !== null,
        };
      };

      const handle: LedgerSummariesHandle = {
        get: readCached,
        getMap,
        syncRecent,
        scheduleSyncRecent,
        summarize,
        refresh,
        getBackoffUntilMs: () => backoffUntilMs,
      };
      handles.set(api.runtime, handle);

      api.onEvent((event) => {
        if (stopped) return;
        if (event.type === "thread_updated") {
          const prev = readCached(`thr:${event.thread.id}`);
          const next = summarize(inputForThread(event.thread), { enqueueLlm: true });
          if (!prev || prev.sourceHash !== next.sourceHash) {
            emitSummaryUpdate(next);
          }
        } else if (event.type === "ledger_entry") {
          const entry = event.entry;
          if (entry.kind === "approval" && entry.status === "requested") {
            const prev = readCached(`appr:${entry.approvalId}`);
            const next = summarize(inputForApproval(entry), { enqueueLlm: true });
            if (!prev || prev.sourceHash !== next.sourceHash) {
              emitSummaryUpdate(next);
            }
          } else if (
            entry.kind === "message" &&
            (entry.visibility === "quiet" || entry.quiet === true)
          ) {
            const prev = readCached(`quiet:${entry.id}`);
            const next = summarize(inputForQuietMessage(entry), { enqueueLlm: true });
            if (!prev || prev.sourceHash !== next.sourceHash) {
              emitSummaryUpdate(next);
            }
          }
        }
      });

      api.registerService({
        start() {
          stopped = false;
          handles.set(api.runtime, handle);
          // Warm deterministic cache immediately without blocking startup on network LLM calls.
          try {
            syncRecent({ enqueueLlm: false });
          } catch (err) {
            console.warn(
              "[ledger-summaries] initial cache sync failed:",
              err instanceof Error ? err.message : String(err),
            );
          }
          // Kick off background LLM refinement shortly after daemon boot.
          const bootTimer = setTimeout(() => {
            if (!stopped) {
              try {
                syncRecent({ enqueueLlm: true });
              } catch (err) {
                console.warn(
                  "[ledger-summaries] background LLM warmup failed:",
                  err instanceof Error ? err.message : String(err),
                );
              }
            }
          }, 500);
          bootTimer.unref?.();
        },
        stop() {
          stopped = true;
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = undefined;
          }
          pendingSyncEnqueueLlm = false;
          queue.length = 0;
          queuedKeys.clear();
          for (const ac of inFlightControllers) ac.abort();
          inFlightControllers.clear();
          if (handles.get(api.runtime) === handle) {
            handles.delete(api.runtime);
          }
        },
      });
    },
  };
}
