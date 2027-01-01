import type {
  BlobHash,
  LedgerEntry,
  LedgerTag,
  LedgerTagRouting,
  QueuedTriageDecision,
  RecentAutoForkRecord,
  ThreadRecord,
  TriageMode,
  TriageProtocol,
  TriageProvider,
  TriageSettings,
} from "@pitchfork/core";
import { DEFAULT_TRIAGE } from "@pitchfork/core";
import {
  type ExtensionApi,
  isBareBuiltinSlashCommand,
  type PitchforkExtension,
  type PitchforkRuntime,
} from "@pitchfork/runtime";
import { tasksStoreFor } from "./tasks.js";
import {
  collectProjectSlugsForTopics,
  extractProjectSlugs,
  sanitizeTopicSummary,
} from "./topic-match.js";
import { isQuietMessageEntry, topicsStoreFor } from "./topics.js";

const ASYNC_TIMEOUT_MS = 2_500;
const PRE_DISPATCH_TIMEOUT_MS = 650;
const WIKI_HINT_TIMEOUT_MS = 750;
const TEST_CONNECTION_TIMEOUT_MS = 5_000;
const CAPTURE_QUEUED_MIN_CONFIDENCE = 0.88;
const POST_HOC_AUDIT_MIN_GAIN = 0.15;
const POST_HOC_AUDIT_WINDOW = 24;
export const MAX_HANDLED_SEQS = 2_000;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const LLMGW_SYSTEMONE_DEFAULT_ENDPOINT = "http://127.0.0.1:4000/v1/systemone";
export const LLMGW_CHAT_DEFAULT_ENDPOINT = "http://127.0.0.1:4000/v1/chat/completions";
export const OPENROUTER_DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
export const OPENCODE_DEFAULT_ENDPOINT = "https://opencode.ai/zen/v1/chat/completions";

export function isTriageProvider(raw: unknown): raw is TriageProvider {
  return raw === "opencode" || raw === "jev" || raw === "openrouter" || raw === "openai-compatible";
}

function normalizeChatCompletionsBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function normalizeSystemOneBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/systemone")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

export function resolveTriageProtocol(
  cfg: Pick<TriageSettings, "provider" | "endpoint" | "protocol">,
): TriageProtocol {
  if (cfg.protocol === "systemone" || cfg.protocol === "chat") return cfg.protocol;
  const endpoint = resolveTriageEndpoint(cfg);
  if (/\/systemone(?:\?|$)/i.test(endpoint)) return "systemone";
  if (cfg.provider === "jev" && !/\/chat\/completions/i.test(endpoint)) return "systemone";
  return "chat";
}

export function resolveTriageEndpoint(cfg: Pick<TriageSettings, "provider" | "endpoint">): string {
  const explicit = typeof cfg.endpoint === "string" ? cfg.endpoint.trim() : "";
  if (explicit) return explicit;
  switch (cfg.provider) {
    case "openrouter":
      return OPENROUTER_DEFAULT_ENDPOINT;
    case "opencode": {
      const explicitEnv = process.env["OPENCODE_DECISION_ENDPOINT"]?.trim();
      if (explicitEnv) return explicitEnv;
      const baseEnv = process.env["OPENCODE_BASE_URL"]?.trim();
      if (baseEnv) return normalizeChatCompletionsBase(baseEnv);
      return OPENCODE_DEFAULT_ENDPOINT;
    }
    case "jev": {
      const explicitEnv = process.env["JEV_DECISION_ENDPOINT"]?.trim();
      if (explicitEnv) return explicitEnv;
      const baseEnv = process.env["JEV_BASE_URL"]?.trim();
      if (baseEnv) return normalizeSystemOneBase(baseEnv);
      return LLMGW_SYSTEMONE_DEFAULT_ENDPOINT;
    }
    case "openai-compatible":
      return "";
  }
}

export function resolveFallbackEndpoint(
  cfg: Pick<TriageSettings, "fallbackEndpoint" | "fallbackModel">,
): { readonly endpoint: string; readonly model: string } | null {
  const endpoint = typeof cfg.fallbackEndpoint === "string" ? cfg.fallbackEndpoint.trim() : "";
  const model = typeof cfg.fallbackModel === "string" ? cfg.fallbackModel.trim() : "";
  if (!endpoint || !model) return null;
  return { endpoint, model };
}

export function resolveTriageAuthHeaders(
  cfg: Pick<TriageSettings, "apiKeyEnv">,
): Record<string, string> {
  const envName = typeof cfg.apiKeyEnv === "string" ? cfg.apiKeyEnv.trim() : "";
  if (!envName || !ENV_VAR_NAME_RE.test(envName)) return {};
  const secret = process.env[envName]?.trim();
  if (!secret) return {};
  return { Authorization: `Bearer ${secret}` };
}

/** SystemOne `/v1/systemone` question & response types matching llmgw. */
export type SystemOneQuestion =
  | {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria?: { readonly true: string; readonly false: string };
    }
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly criteria: readonly string[];
    };

export interface SystemOneResponse {
  readonly model: string;
  readonly answers: Readonly<
    Record<
      string,
      | { readonly type: "noul"; readonly noul: number }
      | {
          readonly type: "choice";
          readonly choice: string;
          readonly confidence: number;
          readonly probabilities: Readonly<Record<string, number>>;
        }
      | {
          readonly type: "score";
          readonly score: number;
          readonly confidence: number;
          readonly legend?: Readonly<Record<string, string>>;
          readonly probabilities: Readonly<Record<string, number>>;
        }
    >
  >;
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
}

export async function callSystemOne(params: {
  readonly endpoint: string;
  readonly model: string;
  readonly state: string | Record<string, unknown>;
  readonly questions: Readonly<Record<string, SystemOneQuestion>>;
  readonly headers?: Record<string, string>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly response: SystemOneResponse;
  readonly backend?: string;
  readonly upstreamModel?: string;
  readonly latencyMs: number;
} | null> {
  const ac = new AbortController();
  const onExternalAbort = () => ac.abort();
  params.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), params.timeoutMs);
  timer.unref?.();
  const startedAt = Date.now();
  try {
    const res = await fetch(params.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Id": "pitchfork-triage",
        ...(params.headers ?? {}),
      },
      body: JSON.stringify({
        model: params.model,
        state: params.state,
        questions: params.questions,
      }),
      signal: ac.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) return null;
    const payload = (await res.json()) as SystemOneResponse;
    if (!payload || typeof payload !== "object" || !payload.answers) return null;
    const backend = res.headers.get("x-llmgw-backend") ?? undefined;
    const upstreamModel = res.headers.get("x-llmgw-upstream-model") ?? undefined;
    return {
      response: payload,
      latencyMs,
      ...(backend ? { backend } : {}),
      ...(upstreamModel ? { upstreamModel } : {}),
    };
  } catch (err) {
    if (err instanceof Error && err.name !== "AbortError") {
      console.warn(`[triage] SystemOne request failed for ${params.model}:`, err.message);
    }
    return null;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export interface TriageTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly model: string;
  readonly endpoint: string;
  readonly protocol?: TriageProtocol;
  readonly backend?: string;
  readonly error?: string;
}

export async function testTriageConnection(
  cfg: Pick<TriageSettings, "provider" | "endpoint" | "model" | "apiKeyEnv" | "protocol">,
  timeoutMs = TEST_CONNECTION_TIMEOUT_MS,
): Promise<TriageTestResult> {
  const endpoint = resolveTriageEndpoint(cfg);
  const protocol = resolveTriageProtocol(cfg);
  const model = typeof cfg.model === "string" ? cfg.model.trim() : "";
  const rawApiKeyEnv = typeof cfg.apiKeyEnv === "string" ? cfg.apiKeyEnv.trim() : "";
  if (rawApiKeyEnv && !ENV_VAR_NAME_RE.test(rawApiKeyEnv)) {
    return {
      ok: false,
      latencyMs: 0,
      model,
      endpoint,
      protocol,
      error:
        "apiKeyEnv must be an environment variable name (e.g. OPENROUTER_API_KEY), never a raw secret key.",
    };
  }
  if (!endpoint) {
    return {
      ok: false,
      latencyMs: 0,
      model,
      endpoint: "",
      protocol,
      error: `Decision endpoint is not configured for provider '${cfg.provider}'.`,
    };
  }
  if (!model) {
    return {
      ok: false,
      latencyMs: 0,
      model: "",
      endpoint,
      protocol,
      error: "Decision model is not configured.",
    };
  }

  if (protocol === "systemone") {
    const startedAt = Date.now();
    const res = await callSystemOne({
      endpoint,
      model,
      state: "ping",
      questions: {
        ok: {
          type: "noul",
          instructions: "Is this service reachable?",
        },
      },
      headers: resolveTriageAuthHeaders(cfg),
      timeoutMs,
    });
    const latencyMs = res?.latencyMs ?? Date.now() - startedAt;
    if (!res) {
      return {
        ok: false,
        latencyMs,
        model,
        endpoint,
        protocol,
        error: `SystemOne request failed or timed out after ${timeoutMs}ms`,
      };
    }
    return {
      ok: true,
      latencyMs,
      model,
      endpoint,
      protocol,
      ...(res.backend ? { backend: res.backend } : {}),
    };
  }

  const startedAt = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Id": "pitchfork-triage-test",
        ...resolveTriageAuthHeaders(cfg),
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 10,
        messages: [
          { role: "system", content: "Reply with OK." },
          { role: "user", content: "ping" },
        ],
      }),
      signal: ac.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
      } catch (err) {
        detail = err instanceof Error ? err.message : "";
      }
      return {
        ok: false,
        latencyMs,
        model,
        endpoint,
        protocol,
        error: detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`,
      };
    }
    try {
      const payload = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
      };
      if (!payload || typeof payload !== "object") {
        return {
          ok: false,
          latencyMs,
          model,
          endpoint,
          protocol,
          error: "Decision endpoint returned an invalid JSON payload.",
        };
      }
    } catch {
      return {
        ok: false,
        latencyMs,
        model,
        endpoint,
        protocol,
        error: "Decision endpoint returned non-JSON response.",
      };
    }
    return { ok: true, latencyMs, model, endpoint, protocol };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      (err instanceof DOMException && err.name === "AbortError");
    const msg = isAbort
      ? `Request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      ok: false,
      latencyMs,
      model,
      endpoint,
      protocol,
      error: msg.slice(0, 240),
    };
  } finally {
    clearTimeout(timer);
  }
}

const SYSTEM_PROMPT = `Classify a human message in Main (single-trunk AI chat) into an existing curated Project and routing action.
Return ONE minified JSON object, omitting null keys:
{"ta":"match"|"none","tid":"top_...","th":"thr_...","r":"stay_main"|"route_branch"|"auto_fork"|"capture_queued","ft":"2-5 words","c":0.0,"why":"2-4 words"}

Project rules:
- Choose ONLY an existing Project ID from Projects/Topics, or ta="none". NEVER invent or create new topics.
- Always consider Recent tagged turns, LastProject, and ActiveFilter for conversation continuity.
- Use ta="none" only when the message clearly belongs to no curated Project (e.g. generic greeting, unrelated one-off question, slash command).

Routing rules:
- Default r="stay_main".
- NEVER r="auto_fork" for short replies, confirmations, numbered answers, conversational transitions, questions, or follow-ups referencing Recent.
- Use r="auto_fork" (set ft) ONLY when Busy=true AND Msg is a clearly unrelated, self-contained multi-step task.
- Use r="route_branch" (set th) ONLY when explicitly addressing an interactive branch in Threads.
- Use r="capture_queued" ONLY when explicitly asking to queue, park, defer, or remind later.`;

export interface TriageDecision {
  readonly topicAction: "match" | "none";
  readonly topicId: string | null;
  readonly relatedThreadId: string | null;
  readonly routing: LedgerTagRouting;
  readonly forkTitle: string | null;
  readonly confidence: number;
  readonly reason: string;
}

export interface WikiHintEntry {
  readonly path: string;
  readonly title: string;
  readonly summary: string;
}

export interface PreDispatchAutoForkInput {
  readonly text: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly attachmentBlobs?: readonly BlobHash[];
  readonly replyToEntryId?: string;
  readonly quotedText?: string;
  readonly topicId?: string;
  readonly forceBusy?: boolean;
}

export interface PreDispatchAutoForkResult {
  readonly entry: LedgerEntry;
  readonly thread: ThreadRecord;
  readonly tag: LedgerTag;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface BusyMessageEvaluationResult {
  readonly autoForked?: PreDispatchAutoForkResult;
  readonly triageDecision: QueuedTriageDecision;
}

export interface WakeDeltaInput {
  readonly kind: string;
  readonly key: string;
  readonly summary: string;
  readonly topicId?: string;
  readonly severity?: "info" | "warn" | "urgent";
}

export interface WakeDeltaDecision {
  readonly action: "skip" | "dispatch_worker" | "wake_main";
  readonly reason: string;
  readonly priority: 10 | 20 | 30;
}

export interface TagAuditResult {
  readonly scanned: number;
  readonly updated: number;
  readonly repairedSeqs: readonly number[];
}

export interface TriageController {
  getSettings(): TriageSettings;
  getEffectiveMode(): TriageMode;
  markSeqHandled(seq: number): void;
  tryPreDispatchAutoFork(
    input: PreDispatchAutoForkInput,
  ): Promise<PreDispatchAutoForkResult | null>;
  evaluateBusyMessage(input: PreDispatchAutoForkInput): Promise<BusyMessageEvaluationResult>;
  evaluateWakeDelta(delta: WakeDeltaInput): Promise<WakeDeltaDecision>;
  hintRelevantWiki(
    text: string,
    opts?: { readonly topicId?: string; readonly maxResults?: number; readonly timeoutMs?: number },
  ): Promise<readonly WikiHintEntry[]>;
  auditRecentTags(opts?: { readonly limit?: number }): Promise<TagAuditResult>;
}

const controllers = new WeakMap<PitchforkRuntime, TriageController>();

export function triageControllerFor(runtime: PitchforkRuntime): TriageController | undefined {
  return controllers.get(runtime);
}

export function normalizeMessageForClassifier(text: string): string {
  return text
    .replace(/\/(?:home|Users|tmp|var)\/[^\n]*?\.(?:png|jpe?g|webp|gif)/gi, "[screenshot]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 420);
}

export function isShortAmbiguousReply(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  if (/^\/[a-z]/i.test(clean)) return true;
  const norm = normalizeMessageForClassifier(clean);
  if (norm === "[screenshot]") return true;
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length <= 5 && norm.length <= 42) return true;
  if (
    /^(yes|yeah|yep|yup|no|nope|ok|okay|sure|go|go ahead|do it|try now|restarted|ok restarted|status\??|fix that|fix it|switch it|watch it|aight|1\.)\b/i.test(
      norm,
    )
  ) {
    if (
      words.length <= 10 ||
      /^(yes|yeah|ok|okay)\b[,.\s]+(to\s+\d|so\s+next|i\s+like|just|do)/i.test(norm)
    ) {
      return true;
    }
  }
  return false;
}

function parseDecisionJson(rawContent: string): TriageDecision | null {
  let obj: unknown;
  try {
    obj = JSON.parse(rawContent);
  } catch {
    const match = rawContent.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      obj = JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;

  const rawAction = rec["topicAction"] ?? rec["ta"];
  const rawTopicId = rec["topicId"] ?? rec["tid"];
  const topicId =
    typeof rawTopicId === "string" && rawTopicId.trim().length > 0 ? rawTopicId.trim() : null;
  // Auto-creation is permanently forbidden: only "match" (with an existing ID) or "none".
  const topicAction: TriageDecision["topicAction"] =
    rawAction === "match" && topicId ? "match" : "none";

  const rawThreadId = rec["relatedThreadId"] ?? rec["th"];
  const relatedThreadId =
    typeof rawThreadId === "string" && rawThreadId.trim().length > 0 ? rawThreadId.trim() : null;

  const rawRouting = rec["routing"] ?? rec["r"];
  const routing: LedgerTagRouting =
    rawRouting === "stay_main" ||
    rawRouting === "route_branch" ||
    rawRouting === "auto_fork" ||
    rawRouting === "capture_queued"
      ? rawRouting
      : "stay_main";

  const rawForkTitle = rec["forkTitle"] ?? rec["ft"];
  const forkTitle =
    typeof rawForkTitle === "string" && rawForkTitle.trim().length > 0
      ? rawForkTitle.trim().slice(0, 80)
      : null;

  const rawConfidence = rec["confidence"] ?? rec["c"];
  const numConf = typeof rawConfidence === "number" ? rawConfidence : Number(rawConfidence);
  const confidence = Number.isFinite(numConf) ? Math.max(0, Math.min(1, numConf)) : 0;

  const rawReason = rec["reason"] ?? rec["why"];
  const reason = typeof rawReason === "string" ? rawReason.trim().slice(0, 160) : "";

  return {
    topicAction,
    topicId: topicAction === "match" ? topicId : null,
    relatedThreadId,
    routing,
    forkTitle,
    confidence,
    reason,
  };
}

export function formatWikiHintBlock(entries: readonly WikiHintEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  return [
    "<relevant_wiki>",
    "Consult these wiki pages if relevant before replying (via wiki_read):",
    ...entries.slice(0, 3).map((e) => `- ${e.path} — ${e.title}: ${e.summary}`),
    "</relevant_wiki>",
  ].join("\n");
}

function scoreWikiEntriesFallback(
  text: string,
  entries: readonly WikiHintEntry[],
  maxResults: number,
): WikiHintEntry[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return [];
  const scored: { entry: WikiHintEntry; score: number }[] = [];
  for (const entry of entries) {
    if (entry.path === "/root.md" || entry.path.startsWith("/monologue/")) continue;
    const hay = `${entry.path} ${entry.title} ${entry.summary}`.toLowerCase();
    let score = 0;
    for (const tok of new Set(tokens)) {
      if (hay.includes(tok)) score += entry.path.toLowerCase().includes(tok) ? 3 : 1;
    }
    if (score >= 2) scored.push({ entry, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map((s) => s.entry);
}

export const ATTENTION_BACKSTOP_MIN_CONFIDENCE = 0.72;
export const ATTENTION_BACKSTOP_URGENT_MIN_CONFIDENCE = 0.86;

export interface AttentionBackstopResult {
  readonly needsAttention: boolean;
  readonly attentionConfidence: number;
  readonly isUrgent: boolean;
  readonly urgentConfidence: number;
  readonly kind: "decision" | "notice";
  readonly title: string;
}

function extractBackstopTitle(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = flat.match(/[^.!?]+[.!?]+/g) ?? [];
  for (let i = sentences.length - 1; i >= 0; i--) {
    const s = sentences[i]!.trim();
    if (s.endsWith("?") && s.length >= 8) {
      return s.length <= 120 ? s : `${s.slice(0, 117).trimEnd()}…`;
    }
  }
  const candidate = sentences[sentences.length - 1]?.trim() || flat;
  return candidate.length <= 120 ? candidate : `${candidate.slice(0, 117).trimEnd()}…`;
}

/**
 * Single async SystemOne post-turn fallback check scoring BOTH:
 * (a) `needs_attention`: does the reply leave an open question or call to action for the human?
 * (b) `is_urgent`: does it flag a broken system, security risk, or imminent deadline?
 */
export async function runAttentionBackstopCheck(params: {
  readonly text: string;
  readonly endpoint: string;
  readonly model: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly fetchSystemOne?: typeof callSystemOne;
}): Promise<AttentionBackstopResult | null> {
  const trimmed = params.text.trim();
  if (!trimmed || !params.endpoint || !params.model) return null;
  const caller = params.fetchSystemOne ?? callSystemOne;
  const res = await caller({
    endpoint: params.endpoint,
    model: params.model,
    state: trimmed.slice(-2_000),
    questions: {
      needs_attention: {
        type: "noul",
        instructions:
          "Does this assistant reply leave an open question, decision, or required action for the human user?",
        criteria: {
          true: "The reply explicitly asks the user a question, offers choices to pick from, or asks the user to confirm/act.",
          false: "The reply is purely informational, finished, or requires no reply or action.",
        },
      },
      is_urgent: {
        type: "noul",
        instructions:
          "Does this assistant reply flag a broken production system, security vulnerability, data-loss risk, or imminent deadline requiring urgent push notification?",
        criteria: {
          true: "Critical outage, security risk, data loss, or imminent hard deadline needing immediate interrupt.",
          false: "Routine question, normal engineering decision, FYI update, or non-urgent task.",
        },
      },
    },
    ...(params.headers ? { headers: params.headers } : {}),
    timeoutMs: params.timeoutMs ?? ASYNC_TIMEOUT_MS,
  });
  if (!res) return null;
  const attAnswer = res.response.answers["needs_attention"];
  const urgAnswer = res.response.answers["is_urgent"];
  const attentionConfidence = attAnswer?.type === "noul" ? attAnswer.noul : 0;
  const urgentConfidence = urgAnswer?.type === "noul" ? urgAnswer.noul : 0;
  const needsAttention = attentionConfidence >= ATTENTION_BACKSTOP_MIN_CONFIDENCE;
  const isUrgent = urgentConfidence >= ATTENTION_BACKSTOP_URGENT_MIN_CONFIDENCE;
  return {
    needsAttention,
    attentionConfidence,
    isUrgent,
    urgentConfidence,
    kind: isUrgent ? "notice" : "decision",
    title: extractBackstopTitle(trimmed),
  };
}

export function createTriageExtension(): PitchforkExtension {
  return {
    id: "triage",
    name: "Decision Triage & Routing",
    version: "0.2.0",
    description:
      "Curated Project tagging with continuity, post-hoc tag repair, and turn-level wiki hinting via llmgw SystemOne (jev-1.14) with decision fallback.",

    setup(api: ExtensionApi) {
      let stopped = false;
      let suppressingAppend = false;
      const handledSeqs = new Set<number>();
      const activeControllers = new Set<AbortController>();
      const pendingAutoForks = new Set<Promise<PreDispatchAutoForkResult | null>>();

      const markSeqHandled = (seq: number): void => {
        if (handledSeqs.has(seq)) handledSeqs.delete(seq);
        handledSeqs.add(seq);
        while (handledSeqs.size > MAX_HANDLED_SEQS) {
          const oldest = handledSeqs.values().next().value;
          if (oldest === undefined) break;
          handledSeqs.delete(oldest);
        }
      };

      const trackAutoFork = (
        p: Promise<PreDispatchAutoForkResult | null>,
      ): Promise<PreDispatchAutoForkResult | null> => {
        pendingAutoForks.add(p);
        void p.finally(() => {
          pendingAutoForks.delete(p);
        });
        return p;
      };

      const getResolvedSettings = (): TriageSettings => {
        const storedTop = api.settings.backend?.read().triage;
        const storedExt = api.settings.get<Partial<TriageSettings>>();
        const merged = {
          ...DEFAULT_TRIAGE,
          ...storedExt,
          ...(storedTop ?? {}),
        };
        const mode: TriageMode =
          merged.mode === "off" || merged.mode === "tag_only" || merged.mode === "auto_fork"
            ? merged.mode
            : DEFAULT_TRIAGE.mode;
        const provider: TriageProvider = isTriageProvider(merged.provider)
          ? merged.provider
          : DEFAULT_TRIAGE.provider;
        const explicitProtocol =
          (storedTop as Partial<TriageSettings> | undefined)?.protocol ??
          (storedExt as Partial<TriageSettings> | undefined)?.protocol;
        const protocol: TriageProtocol | undefined =
          explicitProtocol === "systemone" || explicitProtocol === "chat"
            ? explicitProtocol
            : undefined;
        const fallbackEndpoint =
          typeof merged.fallbackEndpoint === "string"
            ? merged.fallbackEndpoint.trim()
            : DEFAULT_TRIAGE.fallbackEndpoint;
        const fallbackModel =
          typeof merged.fallbackModel === "string"
            ? merged.fallbackModel.trim()
            : DEFAULT_TRIAGE.fallbackModel;
        const apiKeyEnv =
          typeof merged.apiKeyEnv === "string" && ENV_VAR_NAME_RE.test(merged.apiKeyEnv.trim())
            ? merged.apiKeyEnv.trim()
            : undefined;
        return {
          enabled: merged.enabled === true,
          mode,
          provider,
          ...(protocol ? { protocol } : {}),
          minConfidence:
            typeof merged.minConfidence === "number" && Number.isFinite(merged.minConfidence)
              ? Math.max(0, Math.min(1, merged.minConfidence))
              : DEFAULT_TRIAGE.minConfidence,
          endpoint: typeof merged.endpoint === "string" ? merged.endpoint.trim() : "",
          model: typeof merged.model === "string" ? merged.model.trim() : "",
          ...(fallbackEndpoint !== undefined ? { fallbackEndpoint } : {}),
          ...(fallbackModel !== undefined ? { fallbackModel } : {}),
          ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        };
      };

      const isTriageActive = (cfg: TriageSettings): boolean => {
        if (!cfg.enabled || cfg.mode === "off") return false;
        const endpoint = resolveTriageEndpoint(cfg);
        return endpoint.length > 0 && cfg.model.trim().length > 0;
      };

      const getEffectiveMode = (): TriageMode => {
        const cfg = getResolvedSettings();
        return cfg.enabled ? cfg.mode : "off";
      };

      const buildContext = (input: {
        readonly text: string;
        readonly quotedText?: string;
        readonly beforeSeq?: number;
        readonly afterSeq?: number;
        readonly activeFilterTopicId?: string;
        readonly mainBusy: boolean;
      }): {
        readonly prompt: string;
        readonly openTopics: ReturnType<
          NonNullable<ReturnType<typeof topicsStoreFor>>["listTopics"]
        >;
        readonly projectHints: Map<
          ReturnType<NonNullable<ReturnType<typeof topicsStoreFor>>["listTopics"]>[number],
          string[]
        >;
        readonly recentThreads: ThreadRecord[];
      } => {
        const topicsStore = topicsStoreFor(api.runtime);
        const openTopics = (topicsStore?.listTopics() ?? []).slice(0, 20);
        const projectHints = collectProjectSlugsForTopics(openTopics, (tid) =>
          api.runtime.store.ledger.getThread(tid as never),
        );
        const topicById = new Map(openTopics.map((t) => [t.id, t]));
        const wikiProjects = extractProjectSlugs(
          typeof api.runtime.wiki?.listPaths === "function" ? api.runtime.wiki.listPaths() : [],
        ).slice(0, 20);
        const recentThreads = api.runtime.store.ledger
          .listThreads({ limit: 8 })
          .filter((t) => t.status !== "discarded")
          .slice(0, 6);

        const getEligibleMessage = (
          entry: LedgerEntry,
        ): {
          readonly entry: Extract<LedgerEntry, { kind: "message" }>;
          readonly tag: LedgerTag | null;
        } | null => {
          if (entry.kind !== "message") return null;
          if (isQuietMessageEntry(entry)) return null;
          if (topicsStore?.isQuietUpdateSeq?.(entry.seq)) return null;
          const tag = topicsStore?.getLedgerTag(entry.seq) ?? null;
          if (tag?.reason === "quiet_update") return null;
          return { entry, tag };
        };

        const formatTaggedMessage = ({
          entry: m,
          tag,
        }: {
          readonly entry: Extract<LedgerEntry, { kind: "message" }>;
          readonly tag: LedgerTag | null;
        }): string => {
          const tagged =
            tag && !tag.undone && tag.topicId && topicById.has(tag.topicId)
              ? ` [proj=${topicById.get(tag.topicId)!.title}]`
              : "";
          return `${m.role}${tagged}: ${normalizeMessageForClassifier(m.text).slice(0, 180)}`;
        };

        const collectPriorMessages = (beforeSeq: number | undefined, target: number): string[] => {
          const batchSize = 40;
          let cursor = beforeSeq;
          const collected: string[] = [];
          while (collected.length < target) {
            const batch = api.runtime.store.ledger.readRange({
              limit: batchSize,
              ...(cursor !== undefined ? { beforeSeq: cursor } : {}),
              kinds: ["message"],
            });
            if (batch.length === 0) break;
            for (let i = batch.length - 1; i >= 0 && collected.length < target; i -= 1) {
              const eligible = getEligibleMessage(batch[i]!);
              if (eligible) collected.push(formatTaggedMessage(eligible));
            }
            if (batch.length < batchSize) break;
            const nextCursor = batch[0]!.seq;
            if (cursor !== undefined && nextCursor >= cursor) break;
            cursor = nextCursor;
          }
          return collected.reverse();
        };

        const collectLaterMessages = (afterSeq: number, target: number): string[] => {
          const batchSize = 20;
          let cursor = afterSeq;
          const collected: string[] = [];
          while (collected.length < target) {
            const batch = api.runtime.store.ledger.readRange({
              limit: batchSize,
              afterSeq: cursor,
              kinds: ["message"],
            });
            if (batch.length === 0) break;
            for (let i = 0; i < batch.length && collected.length < target; i += 1) {
              const eligible = getEligibleMessage(batch[i]!);
              if (eligible) collected.push(formatTaggedMessage(eligible));
            }
            if (batch.length < batchSize) break;
            const nextCursor = batch[batch.length - 1]!.seq;
            if (nextCursor <= cursor) break;
            cursor = nextCursor;
          }
          return collected;
        };

        const priorMessages = collectPriorMessages(input.beforeSeq, 5);
        const laterMessages =
          input.afterSeq !== undefined ? collectLaterMessages(input.afterSeq, 4) : [];

        const normMsg = normalizeMessageForClassifier(input.text);
        const lastTag = topicsStore?.getLatestLedgerTag(input.beforeSeq);
        const lastTopic =
          lastTag?.topicId && topicById.has(lastTag.topicId)
            ? topicById.get(lastTag.topicId)
            : undefined;
        const activeFilter =
          input.activeFilterTopicId && topicById.has(input.activeFilterTopicId)
            ? topicById.get(input.activeFilterTopicId)
            : undefined;

        const lines: string[] = [`Msg: ${normMsg}`];
        if (input.quotedText?.trim()) {
          lines.push(`Quoted: ${input.quotedText.trim().slice(0, 180)}`);
        }
        // Always supply continuity context on EVERY turn (no isPureFollowUp gate!).
        const contParts: string[] = [`Busy: ${input.mainBusy}`];
        if (lastTopic) contParts.push(`LastProject: ${lastTopic.id} (${lastTopic.title})`);
        if (activeFilter)
          contParts.push(`ActiveFilter: ${activeFilter.id} (${activeFilter.title})`);
        lines.push(contParts.join(" | "));
        if (wikiProjects.length > 0) {
          lines.push(`WikiProjects: ${wikiProjects.join(", ")}`);
        }
        if (openTopics.length > 0) {
          lines.push(
            `Projects:\n${openTopics
              .map((t) => {
                const projs = projectHints.get(t) ?? [];
                const meta: string[] = [];
                if (projs.length > 0) meta.push(`proj:${projs.join(",")}`);
                if ((t.threadIds ?? []).length > 0) meta.push(`${t.threadIds.length}w`);
                const metaStr = meta.length > 0 ? ` [${meta.join(" ")}]` : "";
                const summary = sanitizeTopicSummary(t.summary).slice(0, 72);
                return `${t.id}: ${t.title}${metaStr}${summary ? ` (${summary})` : ""}`;
              })
              .join("\n")}`,
          );
        } else {
          lines.push("Projects: none");
        }
        if (recentThreads.length > 0) {
          lines.push(
            `Threads:\n${recentThreads
              .map(
                (t) =>
                  `${t.id}[${t.interactive ? "branch" : "worker"}:${t.status}]: ${t.title.slice(0, 50)}`,
              )
              .join("\n")}`,
          );
        }
        if (priorMessages.length > 0) {
          lines.push(`Recent:\n${priorMessages.join("\n")}`);
        }
        if (laterMessages.length > 0) {
          lines.push(`FollowingTurns:\n${laterMessages.join("\n")}`);
        }
        return { prompt: lines.join("\n"), openTopics, projectHints, recentThreads };
      };

      const callChatDecisionModel = async (
        endpoint: string,
        model: string,
        userPrompt: string,
        headers: Record<string, string>,
        timeoutMs: number,
      ): Promise<TriageDecision | null> => {
        if (stopped || !endpoint || !model) return null;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        timer.unref?.();
        activeControllers.add(ac);
        try {
          const res = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Session-Id": "pitchfork-triage",
              ...headers,
            },
            body: JSON.stringify({
              model,
              temperature: 0,
              max_tokens: 96,
              response_format: { type: "json_object" },
              messages: [
                { role: "system", content: SYSTEM_PROMPT },
                { role: "user", content: userPrompt },
              ],
            }),
            signal: ac.signal,
          });
          if (!res.ok) return null;
          const payload = (await res.json()) as {
            choices?: { message?: { content?: unknown } }[];
          };
          const content = payload.choices?.[0]?.message?.content;
          if (typeof content !== "string" || !content.trim()) return null;
          return parseDecisionJson(content);
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
          activeControllers.delete(ac);
        }
      };

      const callDecisionModel = async (
        ctx: ReturnType<typeof buildContext>,
        cfg: TriageSettings,
        timeoutMs: number,
      ): Promise<TriageDecision | null> => {
        if (stopped) return null;
        const endpoint = resolveTriageEndpoint(cfg);
        const model = cfg.model.trim();
        const protocol = resolveTriageProtocol(cfg);
        const headers = resolveTriageAuthHeaders(cfg);
        if (!endpoint || !model) return null;

        if (protocol === "systemone") {
          const projectCriteria: Record<string, string> = {
            none: "Does not clearly belong to any existing curated project.",
          };
          for (const t of ctx.openTopics) {
            const projs = ctx.projectHints.get(t) ?? [];
            const summary = sanitizeTopicSummary(t.summary).slice(0, 90);
            projectCriteria[t.id] =
              `${t.title}${projs.length > 0 ? ` [${projs.join(",")}]` : ""}${summary ? `: ${summary}` : ""}`;
          }
          const ac = new AbortController();
          activeControllers.add(ac);
          try {
            const sysRes = await callSystemOne({
              endpoint,
              model,
              state: ctx.prompt,
              questions: {
                project: {
                  type: "choice",
                  instructions:
                    "Which existing curated Project does Msg belong to? Use Recent tagged turns, LastProject, and ActiveFilter for continuity. Pick 'none' only if no listed Project applies.",
                  criteria: projectCriteria,
                },
                routing: {
                  type: "choice",
                  instructions:
                    "How should Main route Msg? Default stay_main. Use auto_fork only if Busy=true and Msg is a completely unrelated self-contained multi-step task. Use capture_queued only if user asks to queue/defer/park for later.",
                  criteria: {
                    stay_main: "Handle normally in Main.",
                    auto_fork: "Busy=true and unrelated self-contained multi-step task.",
                    capture_queued: "Explicitly asks to queue, park, defer, or remind later.",
                  },
                },
              },
              headers,
              timeoutMs,
              signal: ac.signal,
            });
            if (sysRes) {
              const pAns = sysRes.response.answers["project"];
              const rAns = sysRes.response.answers["routing"];
              const chosenTopic =
                pAns?.type === "choice" && pAns.choice !== "none" ? pAns.choice : null;
              const confidence = pAns?.type === "choice" ? pAns.confidence : 0;
              const routingRaw = rAns?.type === "choice" ? rAns.choice : "stay_main";
              const routing: LedgerTagRouting =
                routingRaw === "auto_fork" || routingRaw === "capture_queued"
                  ? routingRaw
                  : "stay_main";
              return {
                topicAction: chosenTopic ? "match" : "none",
                topicId: chosenTopic,
                relatedThreadId: null,
                routing,
                forkTitle: null,
                confidence,
                reason: sysRes.upstreamModel ? `systemone:${sysRes.upstreamModel}` : "systemone",
              };
            }
          } finally {
            activeControllers.delete(ac);
          }

          // Graceful fallback to llmgw `decision` chat completions route.
          const fallback = resolveFallbackEndpoint(cfg);
          if (fallback) {
            return callChatDecisionModel(
              fallback.endpoint,
              fallback.model,
              ctx.prompt,
              headers,
              timeoutMs,
            );
          }
          return null;
        }

        return callChatDecisionModel(endpoint, model, ctx.prompt, headers, timeoutMs);
      };

      const resolveTopicFromDecision = (decision: TriageDecision): string | null => {
        const topicsStore = topicsStoreFor(api.runtime);
        if (!topicsStore) return null;
        // Strictly lock auto-tagging to existing curated Projects; never create topics.
        if (decision.topicAction === "match" && decision.topicId) {
          const existing = topicsStore.getTopic(decision.topicId);
          if (existing && existing.status !== "done" && existing.status !== "dropped") {
            topicsStore.touchTopic(existing.id);
            return existing.id;
          }
        }
        return null;
      };

      const classifyLedgerMessageAsync = async (
        entry: Extract<LedgerEntry, { kind: "message" }>,
        explicitTopicId?: string,
      ): Promise<void> => {
        if (stopped) return;
        if (entry.role !== "human" || entry.actor !== "human") return;
        const cfg = getResolvedSettings();
        if (!isTriageActive(cfg)) return;
        const topicsStore = topicsStoreFor(api.runtime);
        if (!topicsStore) return;

        if (handledSeqs.has(entry.seq) || topicsStore.getLedgerTag(entry.seq)) {
          return;
        }
        markSeqHandled(entry.seq);

        const pinnedTopicId = explicitTopicId?.trim();
        if (pinnedTopicId && topicsStore.getTopic(pinnedTopicId)) {
          const tag = topicsStore.tagLedger({
            ledgerSeq: entry.seq,
            topicId: pinnedTopicId,
            threadId: null,
            routing: "stay_main",
            confidence: 1,
            reason: "Pinned from Project context",
            source: "human",
          });
          topicsStore.touchTopic(pinnedTopicId);
          api.runtime.emitLedgerTagged(tag);
          api.runtime.emitStatusBoardUpdated();
          return;
        }

        if (entry.refs.some((r) => r.relation === "replies_to")) {
          const inheritedTopicId = topicsStore.resolveInheritedTopic(entry);
          if (inheritedTopicId) {
            const tag = topicsStore.tagLedger({
              ledgerSeq: entry.seq,
              topicId: inheritedTopicId,
              threadId: null,
              routing: "stay_main",
              confidence: 1,
              reason: "Inherited from replied-to message",
              source: "decision",
            });
            topicsStore.touchTopic(inheritedTopicId);
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
            return;
          }
        }

        const installedSkills =
          typeof api.runtime.listInstalledSkills === "function"
            ? api.runtime.listInstalledSkills()
            : [];
        if (isBareBuiltinSlashCommand(entry.text, installedSkills)) {
          const tag = topicsStore.tagLedger({
            ledgerSeq: entry.seq,
            topicId: null,
            threadId: null,
            routing: "stay_main",
            confidence: 1,
            reason: "slash command",
            source: "decision",
          });
          api.runtime.emitLedgerTagged(tag);
          api.runtime.emitStatusBoardUpdated();
          return;
        }

        const mainBusy = api.runtime.listActiveTurns().some((t) => t.ownerId === "main");
        const ctx = buildContext({
          text: entry.text,
          ...(entry.quotedText !== undefined ? { quotedText: entry.quotedText } : {}),
          beforeSeq: entry.seq,
          ...(pinnedTopicId ? { activeFilterTopicId: pinnedTopicId } : {}),
          mainBusy,
        });

        const decision = await callDecisionModel(ctx, cfg, ASYNC_TIMEOUT_MS);
        if (stopped) return;

        const freshStore = topicsStoreFor(api.runtime);
        if (!freshStore || freshStore.getLedgerTag(entry.seq)) return;

        if (!decision) {
          const fallbackTag = freshStore.tagLedger({
            ledgerSeq: entry.seq,
            topicId: null,
            threadId: null,
            routing: "stay_main",
            confidence: 0,
            reason: "fallback",
            source: "decision",
          });
          api.runtime.emitLedgerTagged(fallbackTag);
          api.runtime.emitStatusBoardUpdated();
          return;
        }

        const topicId = resolveTopicFromDecision(decision);
        const shortAmbiguous = isShortAmbiguousReply(entry.text);

        let effectiveRouting: LedgerTagRouting = "stay_main";
        let shadowRouting: string | null = null;
        let shadowForkTitle: string | null = null;

        if (
          decision.routing === "capture_queued" &&
          decision.confidence >= CAPTURE_QUEUED_MIN_CONFIDENCE &&
          !shortAmbiguous
        ) {
          effectiveRouting = "capture_queued";
          const tasksStore = tasksStoreFor(api.runtime);
          if (tasksStore) {
            const taskTitle = decision.forkTitle ?? entry.text.trim().slice(0, 120);
            const topicNote = topicId ? `Project: ${topicId}` : undefined;
            const topicTitle = topicId ? freshStore.getTopic(topicId)?.title : undefined;
            tasksStore.createQueuedTaskForLedgerSeq({
              ledgerSeq: entry.seq,
              title: taskTitle,
              ...(topicNote !== undefined ? { notes: topicNote } : {}),
              ...(topicId ? { topicId } : {}),
              ...(topicTitle ? { topicTitle } : {}),
            });
          }
        } else if (
          (decision.routing === "auto_fork" || decision.routing === "route_branch") &&
          !shortAmbiguous
        ) {
          shadowRouting = decision.routing;
          shadowForkTitle = decision.forkTitle ?? null;
        }

        const matchedThreadId =
          decision.relatedThreadId &&
          api.runtime.store.ledger.getThread(decision.relatedThreadId as never)
            ? decision.relatedThreadId
            : null;

        const tag = freshStore.tagLedger({
          ledgerSeq: entry.seq,
          topicId,
          threadId: matchedThreadId,
          routing: effectiveRouting,
          confidence: decision.confidence,
          reason: decision.reason,
          source: "decision",
          shadowRouting,
          shadowForkTitle,
        });
        api.runtime.emitLedgerTagged(tag);
        api.runtime.emitStatusBoardUpdated();
      };

      const executeAutoFork = async (
        input: PreDispatchAutoForkInput,
        decision: TriageDecision,
        decidedAt: string,
      ): Promise<PreDispatchAutoForkResult | null> => {
        if (stopped) return null;
        const topicsStore = topicsStoreFor(api.runtime);
        if (!topicsStore) return null;

        let humanEntry: LedgerEntry;
        suppressingAppend = true;
        try {
          humanEntry = api.runtime.appendMainHumanEntry(input.text, {
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.reasoningLevel !== undefined ? { reasoningLevel: input.reasoningLevel } : {}),
            ...(input.attachmentBlobs && input.attachmentBlobs.length > 0
              ? { attachmentBlobs: input.attachmentBlobs }
              : {}),
            ...(input.replyToEntryId !== undefined ? { replyToEntryId: input.replyToEntryId } : {}),
            ...(input.quotedText !== undefined ? { quotedText: input.quotedText } : {}),
            ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
          });
          markSeqHandled(humanEntry.seq);
        } finally {
          suppressingAppend = false;
        }

        const explicitTopic = input.topicId?.trim();
        const topicId =
          explicitTopic && topicsStore.getTopic(explicitTopic)
            ? explicitTopic
            : resolveTopicFromDecision(decision);
        const topicTitle = topicId ? topicsStore.getTopic(topicId)?.title : undefined;
        const forkTitle =
          decision.forkTitle?.trim() || input.text.trim().replace(/\s+/g, " ").slice(0, 64);

        const thread = await api.runtime.forkThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          {
            title: forkTitle,
            goal: input.text.trim().slice(0, 280),
            role: "worker",
            prompt: input.text,
            wikiPaths: ["/root.md"],
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            ...(input.model !== undefined && input.model.trim().length > 0
              ? { model: input.model.trim() }
              : {}),
          },
        );
        if (stopped) return null;

        const freshTopicsStore = topicsStoreFor(api.runtime);
        if (!freshTopicsStore) return null;

        if (topicId) {
          freshTopicsStore.linkThread(topicId, thread.id);
        }

        const reason = decision.reason || "Auto-forked independent task";
        const tag = freshTopicsStore.tagLedger({
          ledgerSeq: humanEntry.seq,
          topicId,
          threadId: thread.id,
          routing: "auto_fork",
          confidence: decision.confidence,
          reason,
          source: "decision",
          shadowRouting: "auto_fork",
          shadowForkTitle: forkTitle,
        });

        const triageDecision: QueuedTriageDecision = {
          action: "auto_fork",
          reason,
          confidence: decision.confidence,
          ...(topicId ? { topicId } : {}),
          ...(topicTitle ? { topicTitle } : {}),
          forkedThreadId: thread.id,
          decidedAt,
        };

        const autoForkRecord: RecentAutoForkRecord = {
          entrySeq: humanEntry.seq,
          threadId: thread.id,
          threadTitle: thread.title,
          text: input.text.trim().slice(0, 200),
          reason,
          confidence: decision.confidence,
          ...(topicId ? { topicId } : {}),
          ...(topicTitle ? { topicTitle } : {}),
          decidedAt,
        };

        api.runtime.emitLedgerTagged(tag);
        api.runtime.emitQueueAutoForked("main", autoForkRecord);
        api.runtime.emitStatusBoardUpdated();
        return { entry: humanEntry, thread, tag, triageDecision };
      };

      const hintRelevantWiki = async (
        text: string,
        opts?: {
          readonly topicId?: string;
          readonly maxResults?: number;
          readonly timeoutMs?: number;
        },
      ): Promise<readonly WikiHintEntry[]> => {
        if (stopped) return [];
        const clean = text.trim();
        const installedSkills =
          typeof api.runtime.listInstalledSkills === "function"
            ? api.runtime.listInstalledSkills()
            : [];
        if (!clean || isBareBuiltinSlashCommand(clean, installedSkills)) return [];
        const maxResults = Math.max(1, Math.min(3, opts?.maxResults ?? 3));
        const allEntries = (api.runtime.wiki?.buildTreeMap?.() ?? [])
          .filter((e) => e.path !== "/root.md" && !e.path.startsWith("/monologue/"))
          .map((e) => ({ path: e.path, title: e.title, summary: e.summary }));
        if (allEntries.length === 0) return [];

        const cfg = getResolvedSettings();
        const timeoutMs = opts?.timeoutMs ?? WIKI_HINT_TIMEOUT_MS;
        const endpoint = resolveTriageEndpoint(cfg);
        const model = cfg.model.trim();
        const protocol = resolveTriageProtocol(cfg);

        if (cfg.enabled && endpoint && model && protocol === "systemone") {
          const criteria: Record<string, string> = {
            none: "No specific wiki page is needed for this message.",
          };
          // Cap option count cleanly while keeping coverage high.
          for (const entry of allEntries.slice(0, 60)) {
            criteria[entry.path] = `${entry.title}: ${entry.summary}`.slice(0, 120);
          }
          const topicTitle = opts?.topicId
            ? topicsStoreFor(api.runtime)?.getTopic(opts.topicId)?.title
            : undefined;
          const state = topicTitle
            ? `ActiveProject: ${topicTitle}\nMessage: ${normalizeMessageForClassifier(clean)}`
            : `Message: ${normalizeMessageForClassifier(clean)}`;
          const sysRes = await callSystemOne({
            endpoint,
            model,
            state,
            questions: {
              wiki: {
                type: "choice",
                instructions:
                  "Select the single most relevant wiki page for answering this message, or 'none' if general.",
                criteria,
              },
            },
            headers: resolveTriageAuthHeaders(cfg),
            timeoutMs,
          });
          if (sysRes) {
            const ans = sysRes.response.answers["wiki"];
            if (ans?.type === "choice") {
              const ranked = Object.entries(ans.probabilities)
                .filter(([path, p]) => path !== "none" && p >= 0.15)
                .sort((a, b) => b[1] - a[1])
                .slice(0, maxResults)
                .map(([path]) => allEntries.find((e) => e.path === path))
                .filter((e): e is WikiHintEntry => Boolean(e));
              for (const hit of ranked) {
                api.runtime.recordWikiUsage(hit.path, "hint");
              }
              return ranked;
            }
          }
        }

        // Fast deterministic keyword fallback when SystemOne is disabled/unreachable.
        const fallbackHits = scoreWikiEntriesFallback(clean, allEntries, maxResults);
        for (const hit of fallbackHits) {
          api.runtime.recordWikiUsage(hit.path, "hint");
        }
        return fallbackHits;
      };

      const auditRecentTags = async (opts?: {
        readonly limit?: number;
      }): Promise<TagAuditResult> => {
        if (stopped) return { scanned: 0, updated: 0, repairedSeqs: [] };
        const cfg = getResolvedSettings();
        const topicsStore = topicsStoreFor(api.runtime);
        if (!isTriageActive(cfg) || !topicsStore) {
          return { scanned: 0, updated: 0, repairedSeqs: [] };
        }
        const limit = Math.max(1, Math.min(50, opts?.limit ?? POST_HOC_AUDIT_WINDOW));
        const installedSkills =
          typeof api.runtime.listInstalledSkills === "function"
            ? api.runtime.listInstalledSkills()
            : [];
        const entries = api.runtime.store.ledger
          .readRange({ limit, kinds: ["message"] })
          .filter(
            (e): e is Extract<LedgerEntry, { kind: "message" }> =>
              e.kind === "message" &&
              e.role === "human" &&
              e.actor === "human" &&
              !isBareBuiltinSlashCommand(e.text, installedSkills),
          );

        let scanned = 0;
        let updated = 0;
        const repairedSeqs: number[] = [];

        for (const entry of entries) {
          if (stopped) break;
          const existing = topicsStore.getLedgerTag(entry.seq);
          if (existing?.source === "human" || existing?.undone) continue;
          const needsAudit =
            !existing || existing.topicId === null || existing.confidence < cfg.minConfidence;
          if (!needsAudit) continue;

          scanned += 1;
          const ctx = buildContext({
            text: entry.text,
            ...(entry.quotedText !== undefined ? { quotedText: entry.quotedText } : {}),
            beforeSeq: entry.seq,
            afterSeq: entry.seq,
            mainBusy: false,
          });
          const decision = await callDecisionModel(ctx, cfg, ASYNC_TIMEOUT_MS);
          if (stopped || !decision) continue;
          const freshStore = topicsStoreFor(api.runtime);
          if (!freshStore) break;
          const current = freshStore.getLedgerTag(entry.seq);
          if (current?.source === "human" || current?.undone) continue;
          const candidateTopicId = resolveTopicFromDecision(decision);
          const improvedTopic =
            candidateTopicId !== null &&
            candidateTopicId !== (current?.topicId ?? null) &&
            decision.confidence >=
              Math.max(0.6, (current?.confidence ?? 0) + POST_HOC_AUDIT_MIN_GAIN);
          if (!improvedTopic) continue;

          const updatedTag = freshStore.tagLedger({
            ledgerSeq: entry.seq,
            topicId: candidateTopicId,
            threadId: current?.threadId ?? null,
            routing: current?.routing ?? "stay_main",
            confidence: decision.confidence,
            reason: `post-hoc audit (${decision.reason})`.slice(0, 160),
            source: "decision",
            shadowRouting: current?.shadowRouting ?? null,
            shadowForkTitle: current?.shadowForkTitle ?? null,
          });
          updated += 1;
          repairedSeqs.push(entry.seq);
          api.runtime.emitLedgerTagged(updatedTag);
        }

        if (updated > 0) {
          api.runtime.emitStatusBoardUpdated();
        }
        return { scanned, updated, repairedSeqs };
      };

      const controller: TriageController = {
        getSettings: getResolvedSettings,
        getEffectiveMode,
        markSeqHandled,
        hintRelevantWiki,
        auditRecentTags,

        async tryPreDispatchAutoFork(
          input: PreDispatchAutoForkInput,
        ): Promise<PreDispatchAutoForkResult | null> {
          if (stopped) return null;
          const cfg = getResolvedSettings();
          if (!isTriageActive(cfg) || cfg.mode !== "auto_fork") return null;

          if (input.topicId || input.replyToEntryId || isShortAmbiguousReply(input.text)) {
            return null;
          }

          const mainBusy =
            input.forceBusy === true ||
            api.runtime.listActiveTurns().some((t) => t.ownerId === "main");
          const ctx = buildContext({
            text: input.text,
            ...(input.quotedText !== undefined ? { quotedText: input.quotedText } : {}),
            mainBusy,
          });

          const decision = await callDecisionModel(ctx, cfg, PRE_DISPATCH_TIMEOUT_MS);
          if (stopped || !decision) return null;
          if (decision.routing !== "auto_fork") return null;
          if (decision.confidence < cfg.minConfidence) return null;
          if (!mainBusy && input.text.trim().length < 35) return null;

          return trackAutoFork(executeAutoFork(input, decision, new Date().toISOString()));
        },

        async evaluateBusyMessage(
          input: PreDispatchAutoForkInput,
        ): Promise<BusyMessageEvaluationResult> {
          const decidedAt = new Date().toISOString();
          if (stopped) {
            return { triageDecision: { action: "none", reason: "triage stopped", decidedAt } };
          }
          const cfg = getResolvedSettings();
          if (!isTriageActive(cfg)) {
            return { triageDecision: { action: "none", reason: "triage disabled", decidedAt } };
          }

          if (input.topicId) {
            const topicsStore = topicsStoreFor(api.runtime);
            const pinnedTopic = topicsStore?.getTopic(input.topicId);
            return {
              triageDecision: {
                action: "sequence",
                reason: "pinned to project",
                confidence: 1,
                ...(pinnedTopic ? { topicId: pinnedTopic.id, topicTitle: pinnedTopic.title } : {}),
                decidedAt,
              },
            };
          }

          if (input.replyToEntryId || isShortAmbiguousReply(input.text)) {
            return {
              triageDecision: {
                action: "sequence",
                reason: "short follow-up",
                confidence: 1,
                decidedAt,
              },
            };
          }

          const ctx = buildContext({
            text: input.text,
            ...(input.quotedText !== undefined ? { quotedText: input.quotedText } : {}),
            mainBusy: true,
          });

          const decision = await callDecisionModel(ctx, cfg, PRE_DISPATCH_TIMEOUT_MS);
          if (stopped || !decision) {
            return {
              triageDecision: {
                action: "sequence",
                reason: "fallback",
                confidence: 0,
                decidedAt,
              },
            };
          }

          const topicsStore = topicsStoreFor(api.runtime);
          const matchedTopic =
            decision.topicAction === "match" && decision.topicId
              ? topicsStore?.getTopic(decision.topicId)
              : undefined;
          const topicMeta = matchedTopic
            ? { topicId: matchedTopic.id, topicTitle: matchedTopic.title }
            : {};

          const wouldFork =
            decision.routing === "auto_fork" && decision.confidence >= cfg.minConfidence;

          if (cfg.mode === "auto_fork" && wouldFork) {
            const autoForked = await trackAutoFork(executeAutoFork(input, decision, decidedAt));
            if (autoForked) {
              return {
                autoForked,
                triageDecision: autoForked.triageDecision ?? {
                  action: "auto_fork",
                  reason: decision.reason || "Auto-forked independent task",
                  confidence: decision.confidence,
                  ...topicMeta,
                  forkedThreadId: autoForked.thread.id,
                  decidedAt,
                },
              };
            }
          }

          if (cfg.mode === "tag_only" && decision.routing === "auto_fork") {
            return {
              triageDecision: {
                action: "would_fork",
                reason: decision.reason || "Independent task",
                confidence: decision.confidence,
                ...topicMeta,
                decidedAt,
              },
            };
          }

          return {
            triageDecision: {
              action: "sequence",
              reason: decision.reason || "Keep in Main",
              confidence: decision.confidence,
              ...topicMeta,
              decidedAt,
            },
          };
        },

        async evaluateWakeDelta(delta: WakeDeltaInput): Promise<WakeDeltaDecision> {
          if (stopped) {
            return { action: "skip", reason: "triage stopped", priority: 30 };
          }
          const cfg = getResolvedSettings();
          const endpoint = resolveTriageEndpoint(cfg);
          const model = typeof cfg.model === "string" ? cfg.model.trim() : "";
          const protocol = resolveTriageProtocol(cfg);
          if (!cfg.enabled || !endpoint || !model) {
            return { action: "skip", reason: "triage unconfigured", priority: 30 };
          }

          if (protocol === "systemone") {
            const sysRes = await callSystemOne({
              endpoint,
              model,
              state: JSON.stringify(delta).slice(0, 800),
              questions: {
                action: {
                  type: "choice",
                  instructions: "How should this proactive background sensor delta be handled?",
                  criteria: {
                    skip: "Routine or healthy; stay silent.",
                    dispatch_worker: "Needs a background worker investigation.",
                    wake_main: "Urgent decision or failure needing Main attention.",
                  },
                },
              },
              headers: resolveTriageAuthHeaders(cfg),
              timeoutMs: 650,
            });
            const ans = sysRes?.response.answers["action"];
            if (ans?.type === "choice") {
              const action =
                ans.choice === "dispatch_worker" || ans.choice === "wake_main"
                  ? ans.choice
                  : "skip";
              return {
                action,
                reason: sysRes?.upstreamModel ?? "systemone",
                priority: action === "wake_main" ? 10 : action === "dispatch_worker" ? 20 : 30,
              };
            }
            const fallback = resolveFallbackEndpoint(cfg);
            if (!fallback) {
              return { action: "skip", reason: "triage error", priority: 30 };
            }
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 650);
            timer.unref?.();
            try {
              const res = await fetch(fallback.endpoint, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Session-Id": "pitchfork-wake-triage",
                  ...resolveTriageAuthHeaders(cfg),
                },
                body: JSON.stringify({
                  model: fallback.model,
                  temperature: 0,
                  max_tokens: 96,
                  messages: [
                    {
                      role: "system",
                      content:
                        'Classify a proactive background sensor delta. Return strictly one JSON object: {"action":"skip"|"dispatch_worker"|"wake_main","reason":"short phrase","priority":10|20|30}. Prefer "skip" when no real action is warranted.',
                    },
                    { role: "user", content: JSON.stringify(delta).slice(0, 800) },
                  ],
                }),
                signal: ac.signal,
              });
              if (!res.ok)
                return { action: "skip", reason: `triage http ${res.status}`, priority: 30 };
              const json = (await res.json()) as {
                choices?: { message?: { content?: unknown } }[];
              };
              const parsed = JSON.parse(
                String(json.choices?.[0]?.message?.content ?? "").trim(),
              ) as Record<string, unknown>;
              const action = parsed["action"];
              const priority = parsed["priority"];
              const reason =
                typeof parsed["reason"] === "string" ? parsed["reason"].slice(0, 120) : "triaged";
              if (
                (action !== "skip" && action !== "dispatch_worker" && action !== "wake_main") ||
                (priority !== 10 && priority !== 20 && priority !== 30)
              ) {
                return { action: "skip", reason: "invalid triage json", priority: 30 };
              }
              return { action, reason, priority };
            } catch (err) {
              if (err instanceof Error && err.name !== "AbortError") {
                console.warn("[triage] wake-delta fallback failed:", err.message);
              }
              return { action: "skip", reason: "triage error", priority: 30 };
            } finally {
              clearTimeout(timer);
            }
          }

          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 600);
          timer.unref?.();
          try {
            const res = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Session-Id": "pitchfork-wake-triage",
                ...resolveTriageAuthHeaders(cfg),
              },
              body: JSON.stringify({
                model,
                temperature: 0,
                max_tokens: 96,
                messages: [
                  {
                    role: "system",
                    content:
                      'Classify a proactive background sensor delta. Return strictly one JSON object: {"action":"skip"|"dispatch_worker"|"wake_main","reason":"short phrase","priority":10|20|30}. Prefer "skip" when no real action is warranted.',
                  },
                  {
                    role: "user",
                    content: JSON.stringify(delta).slice(0, 800),
                  },
                ],
              }),
              signal: ac.signal,
            });
            if (!res.ok) {
              return { action: "skip", reason: `triage http ${res.status}`, priority: 30 };
            }
            const json = (await res.json()) as {
              choices?: { message?: { content?: unknown } }[];
            };
            const raw = String(json.choices?.[0]?.message?.content ?? "").trim();
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const action = parsed["action"];
            const priority = parsed["priority"];
            const reason =
              typeof parsed["reason"] === "string" ? parsed["reason"].slice(0, 120) : "triaged";
            if (
              (action !== "skip" && action !== "dispatch_worker" && action !== "wake_main") ||
              (priority !== 10 && priority !== 20 && priority !== 30)
            ) {
              return { action: "skip", reason: "invalid triage json", priority: 30 };
            }
            return { action, reason, priority };
          } catch {
            return { action: "skip", reason: "triage error", priority: 30 };
          } finally {
            clearTimeout(timer);
          }
        },
      };

      controllers.set(api.runtime, controller);

      if (typeof api.runtime.setWikiHintProvider === "function") {
        api.runtime.setWikiHintProvider(async (text, opts) => {
          const hits = await hintRelevantWiki(text, opts);
          return formatWikiHintBlock(hits);
        });
      }

      api.onEvent((event) => {
        if (stopped || suppressingAppend) return;
        if (
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.role === "human" &&
          event.entry.actor === "human"
        ) {
          void classifyLedgerMessageAsync(event.entry, event.explicitTopicId).catch((err) => {
            console.warn(
              `[triage] background classification failed for #${event.entry.seq}:`,
              err instanceof Error ? err.message : String(err),
            );
          });
        }
      });

      let auditTimer: ReturnType<typeof setInterval> | undefined;

      api.registerService({
        start() {
          stopped = false;
          controllers.set(api.runtime, controller);
          if (typeof api.runtime.setAttentionBackstopHandler === "function") {
            api.runtime.setAttentionBackstopHandler(async ({ entry, text, topicId }) => {
              if (stopped) return;
              const cfg = getResolvedSettings();
              if (!isTriageActive(cfg)) return;
              if (resolveTriageProtocol(cfg) !== "systemone") return;
              const endpoint = resolveTriageEndpoint(cfg);
              if (!endpoint || !cfg.model.trim()) return;
              const result = await runAttentionBackstopCheck({
                text,
                endpoint,
                model: cfg.model.trim(),
                headers: resolveTriageAuthHeaders(cfg),
              });
              if (stopped || !result || (!result.needsAttention && !result.isUrgent)) return;
              api.runtime.createAttention({
                kind: result.isUrgent && !result.needsAttention ? "notice" : result.kind,
                source: "auto_detect",
                threadId: "main",
                anchorEntryId: entry.id,
                anchorEntrySeq: entry.seq,
                ...(topicId ? { topicId } : {}),
                title: result.title,
                body: "",
                options: null,
                blocking: false,
                urgent: result.isUrgent,
              });
            });
          }
          if (typeof api.runtime.setAttentionUrgencyHandler === "function") {
            api.runtime.setAttentionUrgencyHandler(async ({ text }) => {
              if (stopped) return false;
              const cfg = getResolvedSettings();
              if (!isTriageActive(cfg) || resolveTriageProtocol(cfg) !== "systemone") return false;
              const endpoint = resolveTriageEndpoint(cfg);
              if (!endpoint || !cfg.model.trim()) return false;
              const result = await runAttentionBackstopCheck({
                text,
                endpoint,
                model: cfg.model.trim(),
                headers: resolveTriageAuthHeaders(cfg),
              });
              return Boolean(result?.isUrgent);
            });
          }
          // Lightweight periodic post-hoc tag audit sweep (every 10 minutes).
          auditTimer = setInterval(() => {
            if (!stopped) {
              void auditRecentTags({ limit: POST_HOC_AUDIT_WINDOW }).catch((err) => {
                console.warn(
                  "[triage] post-hoc tag audit sweep failed:",
                  err instanceof Error ? err.message : String(err),
                );
              });
            }
          }, 10 * 60_000);
          auditTimer.unref?.();
        },
        async stop() {
          stopped = true;
          if (auditTimer) {
            clearInterval(auditTimer);
            auditTimer = undefined;
          }
          if (typeof api.runtime.setWikiHintProvider === "function") {
            api.runtime.setWikiHintProvider(undefined);
          }
          if (typeof api.runtime.setAttentionBackstopHandler === "function") {
            api.runtime.setAttentionBackstopHandler(undefined);
          }
          if (typeof api.runtime.setAttentionUrgencyHandler === "function") {
            api.runtime.setAttentionUrgencyHandler(undefined);
          }
          for (const ac of activeControllers) {
            try {
              ac.abort();
            } catch {
              // ignore
            }
          }
          activeControllers.clear();
          if (pendingAutoForks.size > 0) {
            let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
            await Promise.race([
              Promise.allSettled([...pendingAutoForks]),
              new Promise<void>((resolve) => {
                timeoutTimer = setTimeout(resolve, 5_000);
                timeoutTimer.unref?.();
              }),
            ]);
            if (timeoutTimer) clearTimeout(timeoutTimer);
          }
          if (controllers.get(api.runtime) === controller) {
            controllers.delete(api.runtime);
          }
        },
      });
    },
  };
}
