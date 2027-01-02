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
import {
  DEFAULT_TRIAGE,
  type DecisionModelProviderConfig,
  type DecisionRequest,
  type DecisionResponse,
  parseAskDirective,
} from "@pitchfork/core";
import {
  createBuiltInDecisionProviders,
  type ExtensionApi,
  isBareBuiltinSlashCommand,
  legacyProviderToDecisionId,
  type PitchforkExtension,
  type PitchforkRuntime,
} from "@pitchfork/runtime";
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

export function decisionConfigForTriage(
  cfg: Pick<
    TriageSettings,
    "provider" | "endpoint" | "model" | "apiKeyEnv" | "fallbackEndpoint" | "fallbackModel"
  >,
): { providerId: string; config: DecisionModelProviderConfig } {
  const providerId = legacyProviderToDecisionId(cfg.provider);
  const endpoint = cfg.endpoint?.trim();
  const model = cfg.model?.trim();
  const apiKeyEnv = cfg.apiKeyEnv?.trim();
  const fallbackEndpoint = cfg.fallbackEndpoint?.trim();
  const fallbackModel = cfg.fallbackModel?.trim();
  return {
    providerId,
    config: {
      ...(endpoint ? { endpoint } : {}),
      ...(model ? { model } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(fallbackEndpoint ? { fallbackEndpoint } : {}),
      ...(fallbackModel ? { fallbackModel } : {}),
    },
  };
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
    default:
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

export interface TriageDecision {
  readonly topicAction: "match" | "none";
  readonly topicId: string | null;
  readonly relatedThreadId: string | null;
  readonly routing: LedgerTagRouting;
  readonly forkTitle: string | null;
  readonly confidence: number;
  /** Confidence of the routing question specifically (defaults to `confidence`). */
  readonly routingConfidence?: number;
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
  readonly replyToAttentionId?: string;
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

const NON_QUESTION_OFFER_OR_STATUS_RE =
  /\b(?:still running in the background|working on it (?:in the background|now)|say the word if|let me know if|feel free to|ping me if|just let me know)\b/i;
const BROKEN_BACKSTOP_FRAGMENT_RE = /^(?:[a-z0-9]{1,8}[`'")\]]+[\s,.;:?—–-]|[`'")\]])/;

function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceChar === null) {
      if (match) {
        const token = match[1]!;
        fenceChar = token[0] === "~" ? "~" : "`";
        fenceLen = token.length;
        continue;
      }
      out.push(line);
    } else if (match) {
      const token = match[1]!;
      if (
        token[0] === fenceChar &&
        token.length >= fenceLen &&
        line.trim().slice(token.length).trim().length === 0
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

function splitProtectedSentences(text: string): string[] {
  const withoutFences = stripFencedCodeBlocks(text);
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\uE000${idx}\uE001`;
  };
  const restore = (value: string): string =>
    value.replace(/\uE000(\d+)\uE001/g, (_, idx: string) => placeholders[Number(idx)] ?? "");

  const lines = withoutFences.split(/\r?\n/);
  const sentences: string[] = [];
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith(">")) continue;
    const strippedLine = trimmedLine.replace(/^#{1,6}\s+/, "").replace(/^(?:[-*+]|\d+\.)\s+/, "");

    // Protect inline code spans, URLs (keeping trailing sentence punctuation outside),
    // abbreviations, versions, domains/filenames, and ellipses.
    const protectedLine = strippedLine
      .replace(/`[^`]+`/g, stash)
      .replace(/https?:\/\/[^\s)>"']+/gi, (rawUrl) => {
        const trail = /[.,!?;:]+$/.exec(rawUrl);
        if (!trail) return stash(rawUrl);
        const urlBody = rawUrl.slice(0, -trail[0].length);
        return urlBody ? `${stash(urlBody)}${trail[0]}` : rawUrl;
      })
      .replace(/\b(?:e\.g|i\.e|vs|etc|cf|mr|mrs|ms|dr|prof)\./gi, stash)
      .replace(/\bv?\d+(?:\.\d+)+/gi, stash)
      .replace(/\b[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+\b/gi, stash)
      .replace(/\.{2,}/g, stash);

    const parts = protectedLine.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [];
    for (const part of parts) {
      const restored = restore(part).replace(/\s+/g, " ").trim();
      if (restored) sentences.push(restored);
    }
  }
  return sentences;
}

/**
 * Extracts a genuine, coherent unanswered question directed at the user from a Main reply.
 * Returns `null` when the reply only contains status lines, casual offers, fragments, or no question.
 */
export function extractBackstopQuestion(text: string): string | null {
  if (!text.trim()) return null;
  if (parseAskDirective(text).asks.length > 0) return null;
  const sentences = splitProtectedSentences(text);
  for (let i = sentences.length - 1; i >= 0; i--) {
    const candidate = sentences[i]!.replace(/^\*{1,2}|\*{1,2}$/g, "").trim();
    if (!candidate.endsWith("?")) continue;
    if (candidate.length < 15) continue;
    if (candidate.split(/\s+/).filter(Boolean).length < 3) continue;
    if (BROKEN_BACKSTOP_FRAGMENT_RE.test(candidate)) continue;
    if (NON_QUESTION_OFFER_OR_STATUS_RE.test(candidate)) continue;
    return candidate.length <= 120 ? candidate : `${candidate.slice(0, 118).trimEnd()}…?`;
  }
  return null;
}

function extractBackstopTitle(text: string): string {
  const question = extractBackstopQuestion(text);
  if (question) return question;
  const sentences = splitProtectedSentences(text);
  const candidate = sentences[sentences.length - 1]?.trim() || text.replace(/\s+/g, " ").trim();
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
  const isUrgent = urgentConfidence >= ATTENTION_BACKSTOP_URGENT_MIN_CONFIDENCE;
  const hasExplicitAsk = parseAskDirective(trimmed).asks.length > 0;
  const question = hasExplicitAsk ? null : extractBackstopQuestion(trimmed);
  const needsAttention = isUrgent
    ? attentionConfidence >= ATTENTION_BACKSTOP_MIN_CONFIDENCE
    : !hasExplicitAsk &&
      attentionConfidence >= ATTENTION_BACKSTOP_MIN_CONFIDENCE &&
      question !== null;
  return {
    needsAttention,
    attentionConfidence,
    isUrgent,
    urgentConfidence,
    kind: isUrgent ? "notice" : "decision",
    title: isUrgent ? extractBackstopTitle(trimmed) : (question ?? ""),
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
        const provider: TriageProvider =
          isTriageProvider(merged.provider) || api.decisionProviders.get(String(merged.provider))
            ? (merged.provider as TriageProvider)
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

      // Register the built-in decision providers so triage and the attention
      // backstop share one registry. Duplicate IDs fail closed (setup throws).
      for (const provider of createBuiltInDecisionProviders()) {
        api.registerDecisionProvider(provider);
      }

      api.registerRoute({
        method: "GET",
        path: "/decision-providers",
        handler: () => ({
          body: {
            providers: api.decisionProviders.list().map((p) => ({
              id: p.id,
              displayName: p.displayName,
              description: p.description,
              capabilities: p.capabilities,
              ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
              ...(p.defaultEndpoint ? { defaultEndpoint: p.defaultEndpoint } : {}),
              ...(p.apiKeyEnvDefault ? { apiKeyEnvDefault: p.apiKeyEnvDefault } : {}),
            })),
            active: decisionConfigForTriage(getResolvedSettings()).providerId,
          },
        }),
      });
      api.registerRoute({
        method: "POST",
        path: "/decision-providers/test",
        handler: async (req) => {
          // Security: strictly allow only { providerId?: string } and never let
          // callers supply endpoints, credentials, or nested override objects.
          const body = req.body;
          const proto = body && typeof body === "object" ? Object.getPrototypeOf(body) : null;
          if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            (proto !== Object.prototype && proto !== null)
          ) {
            return {
              status: 400,
              body: { ok: false, error: "Request body must be a JSON object." },
            };
          }
          for (const key of Object.keys(body)) {
            if (key !== "providerId") {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: `Unexpected field '${key}'. Only { providerId?: string } is allowed.`,
                },
              };
            }
          }
          const rawProviderId = body["providerId"];
          if (rawProviderId !== undefined && typeof rawProviderId !== "string") {
            return {
              status: 400,
              body: { ok: false, error: "'providerId' must be a string." },
            };
          }
          const cfg = getResolvedSettings();
          const { providerId: activeProviderId, config: activeConfig } =
            decisionConfigForTriage(cfg);
          const providerId = rawProviderId === undefined ? activeProviderId : rawProviderId;
          const provider = api.decisionProviders.get(providerId);
          if (!provider)
            return {
              status: 404,
              body: { ok: false, error: `Unknown decision provider: ${providerId}` },
            };
          // Never forward the active provider's persisted credentials/endpoint
          // when testing a different provider id.
          const config: DecisionModelProviderConfig =
            provider.id === activeProviderId
              ? activeConfig
              : {
                  ...(provider.defaultEndpoint ? { endpoint: provider.defaultEndpoint } : {}),
                  ...(provider.defaultModel ? { model: provider.defaultModel } : {}),
                  ...(provider.apiKeyEnvDefault ? { apiKeyEnv: provider.apiKeyEnvDefault } : {}),
                };
          const health = await provider.health(config);
          return { status: health.ok ? 200 : 400, body: health };
        },
      });

      const BUILTIN_DECISION_PROVIDER_IDS = new Set([
        "llmgw",
        "openai-compatible",
        "ollama",
        "openai",
        "anthropic",
        "gemini",
        "heuristic",
      ]);
      /** True when the configured provider is a custom (non-built-in) registration. */
      const isCustomDecisionProvider = (cfg: TriageSettings): boolean => {
        const { providerId } = decisionConfigForTriage(cfg);
        return (
          api.decisionProviders.get(providerId) !== undefined &&
          !BUILTIN_DECISION_PROVIDER_IDS.has(providerId)
        );
      };

      const decideViaRegistry = async (
        purpose: DecisionRequest["purpose"],
        state: string | Record<string, unknown>,
        questions: DecisionRequest["questions"],
        cfg: TriageSettings,
        timeoutMs: number,
      ): Promise<DecisionResponse | null> => {
        if (stopped || !cfg.enabled) return null;
        const { providerId, config } = decisionConfigForTriage(cfg);
        return api.decisionProviders.decide(
          providerId,
          { purpose, state, questions, timeoutMs },
          config,
        );
      };

      const isTriageActive = (cfg: TriageSettings): boolean => {
        if (!cfg.enabled || cfg.mode === "off") return false;
        if (isCustomDecisionProvider(cfg)) return true;
        if (!cfg.model.trim()) return false;
        const { providerId } = decisionConfigForTriage(cfg);
        if (api.decisionProviders.get(providerId)) return true;
        return resolveTriageEndpoint(cfg).length > 0;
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

      const callDecisionModel = async (
        ctx: ReturnType<typeof buildContext>,
        cfg: TriageSettings,
        timeoutMs: number,
      ): Promise<TriageDecision | null> => {
        if (stopped) return null;
        // Registry first: any registered DecisionModelProvider (built-in or
        // extension-provided) answers with one batched choice call.
        const projectCriteria: Record<string, string> = {
          none: "Does not clearly belong to any existing curated project.",
        };
        for (const t of ctx.openTopics) {
          const projs = ctx.projectHints.get(t) ?? [];
          const summary = sanitizeTopicSummary(t.summary).slice(0, 90);
          projectCriteria[t.id] =
            `${t.title}${projs.length > 0 ? ` [${projs.join(",")}]` : ""}${summary ? `: ${summary}` : ""}`;
        }
        const reg = await decideViaRegistry(
          "triage",
          ctx.prompt,
          {
            project: {
              type: "choice",
              instructions:
                "Which existing curated Project does Msg belong to? Use Recent tagged turns, LastProject, and ActiveFilter for continuity. Pick 'none' only if no listed Project applies.",
              criteria: projectCriteria,
            },
            routing: {
              type: "choice",
              instructions:
                "How should Main route Msg? Default stay_main. Use auto_fork only if Busy=true and Msg is a completely unrelated self-contained multi-step task.",
              criteria: {
                stay_main: "Handle normally in Main.",
                auto_fork: "Busy=true and unrelated self-contained multi-step task.",
              },
            },
          },
          cfg,
          timeoutMs,
        );
        if (reg) {
          const pAns = reg.answers["project"];
          const rAns = reg.answers["routing"];
          const chosenTopic =
            pAns?.type === "choice" && pAns.choice !== "none" ? pAns.choice : null;
          const routingRaw = rAns?.type === "choice" ? rAns.choice : "stay_main";
          return {
            topicAction: chosenTopic ? "match" : "none",
            topicId: chosenTopic,
            relatedThreadId: null,
            routing: routingRaw === "auto_fork" ? routingRaw : "stay_main",
            forkTitle: reg.forkTitle ?? null,
            confidence: pAns?.type === "choice" ? pAns.confidence : 0,
            routingConfidence: rAns?.type === "choice" ? rAns.confidence : 0,
            reason:
              reg.reason ?? (reg.upstreamModel ? `systemone:${reg.upstreamModel}` : reg.providerId),
          };
        }
        // Registry already attempted the provider chain; fall back to the
        // deterministic local heuristic (callers tag "fallback" / skip).
        return null;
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

        const effectiveRouting: LedgerTagRouting = "stay_main";
        let shadowRouting: string | null = null;
        let shadowForkTitle: string | null = null;

        if (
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
            ...(input.replyToAttentionId !== undefined
              ? { replyToAttentionId: input.replyToAttentionId }
              : {}),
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
        // Registry first (any registered provider); fall back to the legacy
        // SystemOne call and then the deterministic keyword scorer.
        const regCriteria: Record<string, string> = {
          none: "No specific wiki page is needed for this message.",
        };
        for (const entry of allEntries.slice(0, 60)) {
          regCriteria[entry.path] = `${entry.title}: ${entry.summary}`.slice(0, 120);
        }
        const regTopicTitle = opts?.topicId
          ? topicsStoreFor(api.runtime)?.getTopic(opts.topicId)?.title
          : undefined;
        // Consult the registry for custom providers, or for SystemOne
        // (native choice path); built-in chat endpoints keep the
        // deterministic keyword fallback below.
        const reg =
          isCustomDecisionProvider(cfg) || resolveTriageProtocol(cfg) === "systemone"
            ? await decideViaRegistry(
                "wiki_hint",
                regTopicTitle
                  ? `ActiveProject: ${regTopicTitle}\nMessage: ${normalizeMessageForClassifier(clean)}`
                  : `Message: ${normalizeMessageForClassifier(clean)}`,
                {
                  wiki: {
                    type: "choice",
                    instructions:
                      "Select the single most relevant wiki page for answering this message, or 'none' if general.",
                    criteria: regCriteria,
                  },
                },
                cfg,
                timeoutMs,
              )
            : null;
        if (reg) {
          const ans = reg.answers["wiki"];
          if (ans?.type === "choice") {
            const ranked = Object.entries(ans.probabilities)
              .filter(([path, p]) => path !== "none" && p >= 0.15)
              .sort((a, b) => b[1] - a[1])
              .slice(0, maxResults)
              .map(([path]) => allEntries.find((e) => e.path === path))
              .filter((e): e is WikiHintEntry => Boolean(e));
            for (const hit of ranked) api.runtime.recordWikiUsage(hit.path, "hint");
            return ranked;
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
          if ((decision.routingConfidence ?? decision.confidence) < cfg.minConfidence) return null;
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
            decision.routing === "auto_fork" &&
            (decision.routingConfidence ?? decision.confidence) >= cfg.minConfidence;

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
          // Registry first: one batched choice call replaces duplicated fetch blocks.
          const reg = await decideViaRegistry(
            "wake_delta",
            JSON.stringify(delta).slice(0, 800),
            {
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
            cfg,
            650,
          );
          if (reg) {
            const ans = reg.answers["action"];
            if (ans?.type === "choice") {
              const action =
                ans.choice === "dispatch_worker" || ans.choice === "wake_main"
                  ? ans.choice
                  : "skip";
              return {
                action,
                reason: reg.upstreamModel ?? reg.providerId,
                priority: action === "wake_main" ? 10 : action === "dispatch_worker" ? 20 : 30,
              };
            }
          }
          // Registry already attempted the provider chain; fall back to the
          // deterministic local heuristic: stay quiet.
          return { action: "skip", reason: "triage error", priority: 30 };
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
              if (parseAskDirective(text).asks.length > 0) return;
              const cfg = getResolvedSettings();
              if (!isTriageActive(cfg)) return;
              const reg =
                isCustomDecisionProvider(cfg) || resolveTriageProtocol(cfg) === "systemone"
                  ? await decideViaRegistry(
                      "attention_backstop",
                      text.trim().slice(-2_000),
                      {
                        needs_attention: {
                          type: "noul",
                          instructions:
                            "Does this assistant reply leave an open question, decision, or required action for the human user?",
                          criteria: {
                            true: "The reply explicitly asks the user a question, offers choices to pick from, or asks the user to confirm/act.",
                            false:
                              "The reply is purely informational, finished, or requires no reply or action.",
                          },
                        },
                        is_urgent: {
                          type: "noul",
                          instructions:
                            "Does this assistant reply flag a broken production system, security vulnerability, data-loss risk, or imminent deadline requiring urgent push notification?",
                          criteria: {
                            true: "Critical outage, security risk, data loss, or imminent hard deadline needing immediate interrupt.",
                            false:
                              "Routine question, normal engineering decision, FYI update, or non-urgent task.",
                          },
                        },
                      },
                      cfg,
                      ASYNC_TIMEOUT_MS,
                    )
                  : null;
              if (stopped || !reg) return;
              const attScore =
                reg.answers["needs_attention"]?.type === "noul"
                  ? reg.answers["needs_attention"].noul
                  : 0;
              const urgScore =
                reg.answers["is_urgent"]?.type === "noul" ? reg.answers["is_urgent"].noul : 0;
              const isUrgent = urgScore >= ATTENTION_BACKSTOP_URGENT_MIN_CONFIDENCE;
              const question = extractBackstopQuestion(text);
              const createDecision =
                !isUrgent && attScore >= ATTENTION_BACKSTOP_MIN_CONFIDENCE && question !== null;
              if (!isUrgent && !createDecision) return;
              // Guard against late async insertion after a non-Discuss human reply arrived.
              if (createDecision) {
                const latestSeq = api.runtime.store.ledger.getLatestSeq();
                if (latestSeq > entry.seq) {
                  const laterMessages = api.runtime.store.ledger.readRange({
                    afterSeq: entry.seq,
                    kinds: ["message"],
                    limit: latestSeq - entry.seq,
                  });
                  const humanReplied = laterMessages.some(
                    (e) =>
                      e.kind === "message" &&
                      e.role === "human" &&
                      e.actor === "human" &&
                      !e.replyToAttentionId,
                  );
                  if (humanReplied) return;
                }
              }
              api.runtime.createAttention({
                kind: isUrgent ? "notice" : "decision",
                source: "auto_detect",
                threadId: "main",
                anchorEntryId: entry.id,
                anchorEntrySeq: entry.seq,
                ...(topicId ? { topicId } : {}),
                title: isUrgent ? extractBackstopTitle(text) : question!,
                body: "",
                options: null,
                blocking: false,
                urgent: isUrgent,
              });
            });
          }
          if (typeof api.runtime.setAttentionUrgencyHandler === "function") {
            api.runtime.setAttentionUrgencyHandler(async ({ text }) => {
              if (stopped) return false;
              const cfg = getResolvedSettings();
              if (!isTriageActive(cfg)) return false;
              const reg =
                isCustomDecisionProvider(cfg) || resolveTriageProtocol(cfg) === "systemone"
                  ? await decideViaRegistry(
                      "attention_backstop",
                      text.trim().slice(-2_000),
                      {
                        is_urgent: {
                          type: "noul",
                          instructions:
                            "Does this assistant reply flag a broken production system, security vulnerability, data-loss risk, or imminent deadline requiring urgent push notification?",
                          criteria: {
                            true: "Critical outage, security risk, data loss, or imminent hard deadline needing immediate interrupt.",
                            false:
                              "Routine question, normal engineering decision, FYI update, or non-urgent task.",
                          },
                        },
                      },
                      cfg,
                      ASYNC_TIMEOUT_MS,
                    )
                  : null;
              if (reg) {
                return (
                  reg.answers["is_urgent"]?.type === "noul" &&
                  reg.answers["is_urgent"].noul >= ATTENTION_BACKSTOP_URGENT_MIN_CONFIDENCE
                );
              }
              return false;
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
