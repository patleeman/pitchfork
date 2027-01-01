import type {
  DecisionAnswer,
  DecisionModelHealth,
  DecisionModelProvider,
  DecisionModelProviderConfig,
  DecisionRequest,
  DecisionResponse,
} from "@pitchfork/core";

export type DecisionFetch = typeof fetch;

export interface DecisionProviderFactoryOptions {
  readonly fetchImpl?: DecisionFetch;
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateDecisionBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (/[\s<>]/.test(url.href)) return null;
  return url.href;
}

export function resolveApiKey(config: DecisionModelProviderConfig): string | undefined {
  const name = typeof config.apiKeyEnv === "string" ? config.apiKeyEnv.trim() : "";
  if (!name || !ENV_VAR_NAME_RE.test(name)) return undefined;
  const secret = process.env[name]?.trim();
  return secret || undefined;
}

function authHeaders(config: DecisionModelProviderConfig): Record<string, string> {
  const key = resolveApiKey(config);
  return key ? { Authorization: `Bearer ${key}` } : {};
}

export function normalizeChatCompletionsEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export function normalizeSystemOneEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/systemone")) return trimmed;
  if (trimmed.endsWith("/chat/completions"))
    return `${trimmed.slice(0, -"/chat/completions".length)}/systemone`;
  if (trimmed.endsWith("/v1")) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

function withTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  if (signal?.aborted) ac.abort();
  const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs));
  timer.unref?.();
  const onAbort = () => ac.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** Sanitize a health/error message: never leak URLs, query strings, auth headers, or secret values. */
export function sanitizeHealthError(err: unknown): string {
  if (err && typeof err === "object") {
    const name = "name" in err && typeof err.name === "string" ? err.name : "";
    if (name === "AbortError" || name === "TimeoutError") return "request timed out";
    const msg = "message" in err && typeof err.message === "string" ? err.message : "";
    const statusMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
    if (statusMatch) return `HTTP ${statusMatch[1]}`;
    if (/\b(?:abort|timeout|timed out)\b/i.test(msg)) return "request timed out";
    if (
      err instanceof TypeError ||
      /\b(?:fetch failed|network|econnrefused|enotfound|econnreset)\b/i.test(msg)
    ) {
      return "request failed";
    }
    return "provider health check failed";
  }
  if (typeof err === "string") {
    const statusMatch = err.match(/\bHTTP\s+(\d{3})\b/i);
    if (statusMatch) return `HTTP ${statusMatch[1]}`;
    if (/\b(?:abort|timeout|timed out)\b/i.test(err)) return "request timed out";
    if (/\b(?:fetch failed|network|econnrefused|enotfound|econnreset)\b/i.test(err)) {
      return "request failed";
    }
  }
  return "provider health check failed";
}

export function stripCodeFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

export function extractJsonObject(raw: string): unknown | null {
  const clean = stripCodeFences(raw);
  try {
    return JSON.parse(clean);
  } catch {
    const match = clean.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

export function buildDecisionPrompt(request: DecisionRequest): string {
  const state = typeof request.state === "string" ? request.state : JSON.stringify(request.state);
  const lines: string[] = [
    state.slice(0, 4000),
    'Answer every question below with ONE minified JSON object: {"answers":{...}}.',
    "Use exactly these answer shapes:",
    '  noul: {"type":"noul","noul":<0..1>}',
    '  choice: {"type":"choice","choice":"<one criteria key>","confidence":<0..1>,"probabilities":{<key>:<0..1>,...}}',
    '  score: {"type":"score","score":<number>,"confidence":<0..1>,"probabilities":{<legend key>:<0..1>,...}}',
    '  json: {"type":"json","value":{...}}',
    "Questions:",
  ];
  for (const [key, q] of Object.entries(request.questions)) {
    lines.push(`- ${key}: ${q.instructions}`);
    if (q.type === "choice") {
      lines.push(`  criteria: ${JSON.stringify(q.criteria)}`);
    } else if (q.type === "score") {
      lines.push(`  criteria: ${JSON.stringify(q.criteria)}`);
    } else if (q.type === "json") {
      lines.push(`  schema: ${JSON.stringify(q.schema)}`);
    } else if (q.criteria) {
      lines.push(`  true: ${q.criteria.true}`);
      lines.push(`  false: ${q.criteria.false}`);
    }
  }
  return lines.join("\n");
}

function isUnitInterval(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

function validateJsonAgainstSchema(
  value: unknown,
  schema: Readonly<Record<string, unknown>>,
): boolean {
  if (schema["type"] === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key !== "string" || !Object.hasOwn(value as object, key)) return false;
      }
    }
    const props = schema["properties"];
    if (props && typeof props === "object") {
      for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
        if (!Object.hasOwn(value as object, key)) continue;
        const ps = propSchema as Record<string, unknown>;
        const v = (value as Record<string, unknown>)[key];
        if (ps["type"] === "string" && typeof v !== "string") return false;
        if (ps["type"] === "number" && typeof v !== "number") return false;
        if (ps["type"] === "boolean" && typeof v !== "boolean") return false;
        if (ps["type"] === "array" && !Array.isArray(v)) return false;
        if (ps["type"] === "object" && (!v || typeof v !== "object" || Array.isArray(v)))
          return false;
      }
    }
    return true;
  }
  if (schema["type"] === "array") return Array.isArray(value);
  if (schema["type"] === "string") return typeof value === "string";
  if (schema["type"] === "number") return typeof value === "number";
  if (schema["type"] === "boolean") return typeof value === "boolean";
  return true;
}

export function validateDecisionAnswers(
  request: DecisionRequest,
  raw: Record<string, unknown>,
): Record<string, DecisionAnswer> | null {
  const out: Record<string, DecisionAnswer> = {};
  for (const [key, q] of Object.entries(request.questions)) {
    const a = raw[key] as Record<string, unknown> | undefined;
    if (!a || typeof a !== "object" || Array.isArray(a)) return null;
    if (a["type"] !== q.type) return null;
    if (q.type === "noul") {
      if (!isUnitInterval(a["noul"])) return null;
      out[key] = { type: "noul", noul: a["noul"] };
    } else if (q.type === "choice") {
      const choice = typeof a["choice"] === "string" ? a["choice"] : "";
      if (!Object.hasOwn(q.criteria, choice)) return null;
      if (!isUnitInterval(a["confidence"])) return null;
      if (
        !a["probabilities"] ||
        typeof a["probabilities"] !== "object" ||
        Array.isArray(a["probabilities"])
      )
        return null;
      const probs: Record<string, number> = {};
      for (const [k, v] of Object.entries(a["probabilities"] as Record<string, unknown>)) {
        if (!Object.hasOwn(q.criteria, k) || !isUnitInterval(v)) return null;
        probs[k] = v;
      }
      if (Object.keys(probs).length === 0) return null;
      out[key] = { type: "choice", choice, confidence: a["confidence"], probabilities: probs };
    } else if (q.type === "score") {
      if (typeof a["score"] !== "number" || !Number.isFinite(a["score"])) return null;
      if (q.criteria.length > 0 && (a["score"] < 0 || a["score"] > q.criteria.length - 1))
        return null;
      if (!isUnitInterval(a["confidence"])) return null;
      const probs: Record<string, number> = {};
      if (a["probabilities"] !== undefined) {
        if (
          !a["probabilities"] ||
          typeof a["probabilities"] !== "object" ||
          Array.isArray(a["probabilities"])
        )
          return null;
        for (const [k, v] of Object.entries(a["probabilities"] as Record<string, unknown>)) {
          if (!isUnitInterval(v)) return null;
          probs[k] = v;
        }
      }
      out[key] = {
        type: "score",
        score: a["score"],
        confidence: a["confidence"],
        probabilities: probs,
      };
    } else {
      if (!validateJsonAgainstSchema(a["value"], q.schema)) return null;
      if (!a["value"] || typeof a["value"] !== "object" || Array.isArray(a["value"])) return null;
      out[key] = { type: "json", value: a["value"] as Record<string, unknown> };
    }
  }
  return out;
}

function legacyMeta(text: string): { reason?: string; forkTitle?: string } {
  const parsed = extractJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const rec = parsed as Record<string, unknown>;
  return {
    ...(typeof rec["reason"] === "string" && rec["reason"].trim()
      ? { reason: rec["reason"].trim() }
      : {}),
    ...(typeof rec["forkTitle"] === "string" && rec["forkTitle"].trim()
      ? { forkTitle: rec["forkTitle"].trim() }
      : {}),
  };
}

function parsePromptAnswers(
  request: DecisionRequest,
  text: string,
): Record<string, DecisionAnswer> | null {
  const parsed = extractJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const answers = rec["answers"];
  if (answers && typeof answers === "object" && !Array.isArray(answers)) {
    return validateDecisionAnswers(request, answers as Record<string, unknown>);
  }
  // Accept the legacy flat decision shape (triage / wake_delta stubs) and
  // translate it into the canonical per-question answer form, then validate.
  const legacy: Record<string, unknown> = {};
  if (request.purpose === "triage" && typeof rec["topicAction"] === "string") {
    const topicAction = rec["topicAction"];
    if (topicAction !== "match" && topicAction !== "none") return null;
    const rawTopicId = rec["topicId"];
    if (rawTopicId !== undefined && rawTopicId !== null && typeof rawTopicId !== "string") {
      return null;
    }
    const topicId = typeof rawTopicId === "string" ? rawTopicId.trim() : "";
    if (topicAction === "match") {
      if (!topicId || topicId === "none") return null;
    } else if (topicId !== "" && topicId !== "none") {
      return null;
    }
    const projectQ = request.questions["project"];
    const routingQ = request.questions["routing"];
    if (projectQ?.type === "choice" && routingQ?.type === "choice") {
      const choice = topicAction === "match" ? topicId : "none";
      if (!Object.hasOwn(projectQ.criteria, choice)) return null;
      const rawRouting = rec["routing"];
      if (
        rawRouting !== undefined &&
        (typeof rawRouting !== "string" || !Object.hasOwn(routingQ.criteria, rawRouting))
      ) {
        return null;
      }
      const routing = typeof rawRouting === "string" ? rawRouting : "stay_main";
      if (
        !["stay_main", "auto_fork", "capture_queued"].includes(routing) ||
        !Object.hasOwn(routingQ.criteria, routing)
      ) {
        return null;
      }
      if (rec["confidence"] !== undefined && !isUnitInterval(rec["confidence"])) return null;
      if (rec["routingConfidence"] !== undefined && !isUnitInterval(rec["routingConfidence"])) {
        return null;
      }
      const confidence = isUnitInterval(rec["confidence"]) ? rec["confidence"] : 0;
      const routingConfidence = isUnitInterval(rec["routingConfidence"])
        ? rec["routingConfidence"]
        : confidence;
      legacy["project"] = {
        type: "choice",
        choice,
        confidence,
        probabilities: Object.fromEntries(
          Object.keys(projectQ.criteria).map((k) => [k, k === choice ? 1 : 0]),
        ),
      };
      legacy["routing"] = {
        type: "choice",
        choice: routing,
        confidence: routingConfidence,
        probabilities: Object.fromEntries(
          Object.keys(routingQ.criteria).map((k) => [k, k === routing ? 1 : 0]),
        ),
      };
      return validateDecisionAnswers(request, legacy);
    }
  }
  if (request.purpose === "wake_delta" && typeof rec["action"] === "string") {
    const q = request.questions["action"];
    if (q?.type === "choice" && Object.hasOwn(q.criteria, rec["action"])) {
      legacy["action"] = {
        type: "choice",
        choice: rec["action"],
        confidence: 1,
        probabilities: Object.fromEntries(
          Object.keys(q.criteria).map((k) => [k, k === rec["action"] ? 1 : 0]),
        ),
      };
      return validateDecisionAnswers(request, legacy);
    }
  }
  return null;
}

export interface DeadlineResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly headers: Headers;
}

/** Fetch + body read under one deadline; the timer stays armed until the body is consumed. */
async function postJson(
  fetchImpl: DecisionFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<DeadlineResponse> {
  if (externalSignal?.aborted) throw new DOMException("Aborted", "AbortError");
  const { signal, cleanup } = withTimeout(externalSignal, timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, headers: res.headers };
  } finally {
    cleanup();
  }
}

function responseFromAnswers(
  providerId: string,
  model: string,
  answers: Record<string, DecisionAnswer>,
  startedAt: number,
  extra?: Partial<DecisionResponse>,
): DecisionResponse {
  return {
    providerId,
    model,
    answers,
    latencyMs: Date.now() - startedAt,
    ...extra,
  };
}

/** Shared OpenAI-compatible chat-completions decide implementation. */
export async function chatCompletionsDecide(
  fetchImpl: DecisionFetch,
  providerId: string,
  request: DecisionRequest,
  config: DecisionModelProviderConfig,
  endpointOverride?: string,
  extraBody: Record<string, unknown> = {},
): Promise<DecisionResponse | null> {
  const endpoint = validateDecisionBaseUrl(
    endpointOverride ??
      config.endpoint ??
      (providerId === "openai" ? "https://api.openai.com" : ""),
  );
  if (!endpoint) return null;
  const url = normalizeChatCompletionsEndpoint(endpoint);
  const model = (request.model ?? config.model ?? "").trim();
  if (!model) return null;
  const startedAt = Date.now();
  try {
    const res = await postJson(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "pitchfork-decision",
          ...authHeaders(config),
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 512,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "You are a fast decision model. Return only JSON." },
            { role: "user", content: buildDecisionPrompt(request) },
          ],
          ...extraBody,
        }),
      },
      request.timeoutMs ?? 2500,
      request.signal,
    );
    if (!res.ok) return null;
    const payload = JSON.parse(res.text) as { choices?: { message?: { content?: unknown } }[] };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) return null;
    const answers = parsePromptAnswers(request, content);
    if (!answers) return null;
    const meta = legacyMeta(content);
    const backend = res.headers.get("x-llmgw-backend");
    const upstreamModel = res.headers.get("x-llmgw-upstream-model");
    return responseFromAnswers(providerId, model, answers, startedAt, {
      ...(backend ? { backend } : {}),
      ...(upstreamModel ? { upstreamModel } : {}),
      ...meta,
    });
  } catch {
    return null;
  }
}

async function chatHealth(
  fetchImpl: DecisionFetch,
  config: DecisionModelProviderConfig,
  signal?: AbortSignal,
): Promise<DecisionModelHealth> {
  const startedAt = Date.now();
  const endpoint = validateDecisionBaseUrl(config.endpoint ?? "");
  const model = (config.model ?? "").trim();
  if (!endpoint || !model) {
    return { ok: false, latencyMs: 0, error: "Decision endpoint/model is not configured." };
  }
  try {
    const res = await postJson(
      fetchImpl,
      normalizeChatCompletionsEndpoint(endpoint),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(config),
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 10,
          messages: [{ role: "user", content: "ping" }],
        }),
      },
      5000,
      signal,
    );
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return { ok: false, latencyMs, model, error: `HTTP ${res.status}` };
    }
    return { ok: true, latencyMs, model };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      model,
      error: sanitizeHealthError(err),
    };
  }
}

export function createOpenAICompatibleProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    id: "openai-compatible",
    displayName: "OpenAI-compatible",
    description:
      "Chat Completions API for llmgw, vLLM, llama.cpp, OpenRouter, LM Studio, and OpenAI.",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: true,
    },
    defaultModel: "decision",
    apiKeyEnvDefault: "OPENAI_API_KEY",
    async decide(request, config) {
      const res = await chatCompletionsDecide(fetchImpl, "openai-compatible", request, config);
      if (!res) throw new Error("openai-compatible request failed");
      return res;
    },
    async health(config, signal) {
      return chatHealth(fetchImpl, config, signal);
    },
  };
}

export function createOpenAIProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    id: "openai",
    displayName: "OpenAI",
    description: "OpenAI Chat Completions API (OPENAI_API_KEY).",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: false,
    },
    defaultModel: "gpt-5-mini",
    defaultEndpoint: "https://api.openai.com",
    apiKeyEnvDefault: "OPENAI_API_KEY",
    async decide(request, config) {
      const res = await chatCompletionsDecide(
        fetchImpl,
        "openai",
        request,
        { ...config, apiKeyEnv: config.apiKeyEnv ?? "OPENAI_API_KEY" },
        config.endpoint ?? "https://api.openai.com",
      );
      if (!res) throw new Error("openai request failed");
      return res;
    },
    async health(config, signal) {
      return chatHealth(
        fetchImpl,
        {
          ...config,
          endpoint: config.endpoint ?? "https://api.openai.com",
          apiKeyEnv: config.apiKeyEnv ?? "OPENAI_API_KEY",
        },
        signal,
      );
    },
  };
}

export function createOllamaProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    id: "ollama",
    displayName: "Ollama",
    description: "Native Ollama /api/chat with JSON format and thinking disabled.",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: true,
    },
    defaultModel: "llama3.2",
    defaultEndpoint: "http://127.0.0.1:11434",
    async decide(request, config) {
      const base = validateDecisionBaseUrl(config.endpoint ?? "http://127.0.0.1:11434");
      const model = (request.model ?? config.model ?? "").trim();
      if (!base || !model) throw new Error("ollama endpoint/model is not configured");
      const startedAt = Date.now();
      try {
        const res = await postJson(
          fetchImpl,
          `${base.replace(/\/+$/, "")}/api/chat`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model,
              stream: false,
              format: "json",
              think: false,
              options: { temperature: 0 },
              messages: [
                { role: "system", content: "You are a fast decision model. Return only JSON." },
                { role: "user", content: buildDecisionPrompt(request) },
              ],
            }),
          },
          request.timeoutMs ?? 2500,
          request.signal,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = JSON.parse(res.text) as { message?: { content?: unknown } };
        const content = payload.message?.content;
        if (typeof content !== "string") throw new Error("ollama returned no content");
        const answers = parsePromptAnswers(request, content);
        if (!answers) throw new Error("ollama returned invalid decision JSON");
        return responseFromAnswers("ollama", model, answers, startedAt, legacyMeta(content));
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    async health(config, signal) {
      const base = validateDecisionBaseUrl(config.endpoint ?? "http://127.0.0.1:11434");
      const startedAt = Date.now();
      if (!base) return { ok: false, latencyMs: 0, error: "Invalid Ollama endpoint." };
      try {
        const res = await postJson(
          fetchImpl,
          `${base.replace(/\/+$/, "")}/api/chat`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: (config.model ?? "").trim() || "llama3.2",
              stream: false,
              format: "json",
              think: false,
              options: { temperature: 0 },
              messages: [{ role: "user", content: "ping" }],
            }),
          },
          5000,
          signal,
        );
        return {
          ok: res.ok,
          latencyMs: Date.now() - startedAt,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: sanitizeHealthError(err),
        };
      }
    },
  };
}

export function createLlmgwProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const systemOneEndpoint = (config: DecisionModelProviderConfig): string => {
    // An explicit endpoint always wins (tests point at a stub server).
    const raw = config.endpoint?.trim() ?? "";
    if (raw) return normalizeSystemOneEndpoint(raw);
    return process.env["JEV_DECISION_ENDPOINT"]?.trim()
      ? normalizeSystemOneEndpoint(process.env["JEV_DECISION_ENDPOINT"]!)
      : process.env["JEV_BASE_URL"]?.trim()
        ? normalizeSystemOneEndpoint(process.env["JEV_BASE_URL"]!)
        : "http://127.0.0.1:4000/v1/systemone";
  };
  return {
    id: "llmgw",
    displayName: "llmgw (SystemOne)",
    description: "Native /v1/systemone fast path with chat-completions fallback.",
    capabilities: {
      nativeSystemOne: true,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: true,
    },
    defaultModel: "jev-1.14",
    defaultEndpoint: "http://127.0.0.1:4000/v1/systemone",
    async decide(request, config) {
      const model = (request.model ?? config.model ?? "").trim();
      if (!model) throw new Error("llmgw model is not configured");
      const endpoint = validateDecisionBaseUrl(systemOneEndpoint(config));
      const totalTimeoutMs = request.timeoutMs ?? 2500;
      const deadlineAt = Date.now() + Math.max(1, totalTimeoutMs);
      const startedAt = Date.now();
      // An explicit chat-completions endpoint is a chat backend, not SystemOne.
      if (config.endpoint?.trim().endsWith("/chat/completions")) {
        const chat = await chatCompletionsDecide(
          fetchImpl,
          "llmgw",
          request,
          { ...config, model },
          config.endpoint.trim(),
        );
        if (!chat) throw new Error("llmgw chat request failed");
        return { ...chat, providerId: "llmgw" };
      }
      if (endpoint) {
        try {
          const res = await postJson(
            fetchImpl,
            endpoint,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Session-Id": "pitchfork-decision",
                ...authHeaders(config),
              },
              body: JSON.stringify({
                model,
                state: request.state,
                questions: request.questions,
              }),
            },
            Math.max(0, deadlineAt - Date.now()),
            request.signal,
          );
          if (res.ok) {
            const payload = JSON.parse(res.text) as { answers?: Record<string, unknown> };
            if (payload.answers) {
              const answers = validateDecisionAnswers(request, payload.answers);
              if (answers) {
                const backend = res.headers.get("x-llmgw-backend");
                const upstreamModel = res.headers.get("x-llmgw-upstream-model");
                return responseFromAnswers("llmgw", model, answers, startedAt, {
                  ...(backend ? { backend } : {}),
                  ...(upstreamModel ? { upstreamModel } : {}),
                });
              }
            }
          }
        } catch {
          // Fall through to chat-completions fallback.
        }
      }
      // Chat fallback only when a fallback endpoint was explicitly configured
      // (legacy triage settings always set one; a bare endpoint must not leak
      // to the local gateway default). Never inherit primary credentials or model.
      const remainingMs = Math.max(0, deadlineAt - Date.now());
      if (remainingMs <= 0 || request.signal?.aborted) {
        throw new Error("llmgw request timed out before chat fallback");
      }
      if (!config.fallbackEndpoint)
        throw new Error("llmgw systemone failed and no fallback endpoint configured");
      const fallbackEndpoint = config.fallbackEndpoint;
      const fallbackModel = config.fallbackModel?.trim();
      if (!fallbackModel)
        throw new Error("llmgw systemone failed and no fallback model configured");
      const { model: _primaryModel, ...fallbackRequestBase } = request;
      const fallback = await chatCompletionsDecide(
        fetchImpl,
        "llmgw",
        { ...fallbackRequestBase, timeoutMs: remainingMs },
        { endpoint: fallbackEndpoint, model: fallbackModel },
        fallbackEndpoint,
      );
      if (!fallback) throw new Error("llmgw systemone and chat fallback both failed");
      return { ...fallback, providerId: "llmgw", degraded: true };
    },
    async health(config, signal) {
      const startedAt = Date.now();
      const model = (config.model ?? "").trim();
      const endpoint = validateDecisionBaseUrl(systemOneEndpoint(config));
      if (!endpoint || !model)
        return { ok: false, latencyMs: 0, error: "llmgw endpoint/model is not configured." };
      try {
        const res = await postJson(
          fetchImpl,
          endpoint,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", ...authHeaders(config) },
            body: JSON.stringify({
              model,
              state: "ping",
              questions: { ok: { type: "noul", instructions: "Is this service reachable?" } },
            }),
          },
          5000,
          signal,
        );
        return {
          ok: res.ok,
          latencyMs: Date.now() - startedAt,
          model,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          model,
          error: sanitizeHealthError(err),
        };
      }
    },
  };
}

export function createAnthropicProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    id: "anthropic",
    displayName: "Anthropic",
    description: "Anthropic Messages API (ANTHROPIC_API_KEY).",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: false,
    },
    defaultModel: "claude-haiku-4-5",
    defaultEndpoint: "https://api.anthropic.com",
    apiKeyEnvDefault: "ANTHROPIC_API_KEY",
    async decide(request, config) {
      const base = validateDecisionBaseUrl(config.endpoint ?? "https://api.anthropic.com");
      const key = resolveApiKey({ ...config, apiKeyEnv: config.apiKeyEnv ?? "ANTHROPIC_API_KEY" });
      const model = (request.model ?? config.model ?? "").trim();
      if (!base || !key || !model)
        throw new Error("anthropic endpoint/key/model is not configured");
      const startedAt = Date.now();
      const res = await postJson(
        fetchImpl,
        `${base.replace(/\/+$/, "")}/v1/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 1024,
            temperature: 0,
            system: "You are a fast decision model. Return only JSON.",
            messages: [{ role: "user", content: buildDecisionPrompt(request) }],
          }),
        },
        request.timeoutMs ?? 2500,
        request.signal,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = JSON.parse(res.text) as { content?: { text?: unknown }[] };
      const text = (payload.content ?? [])
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .join("");
      const answers = parsePromptAnswers(request, text);
      if (!answers) throw new Error("anthropic returned invalid decision JSON");
      return responseFromAnswers("anthropic", model, answers, startedAt, legacyMeta(text));
    },
    async health(config, signal) {
      const startedAt = Date.now();
      const base = validateDecisionBaseUrl(config.endpoint ?? "https://api.anthropic.com");
      const key = resolveApiKey({ ...config, apiKeyEnv: config.apiKeyEnv ?? "ANTHROPIC_API_KEY" });
      const model = (config.model ?? "").trim();
      if (!base || !key || !model)
        return { ok: false, latencyMs: 0, error: "anthropic key/model is not configured." };
      try {
        const res = await postJson(
          fetchImpl,
          `${base.replace(/\/+$/, "")}/v1/messages`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model,
              max_tokens: 10,
              messages: [{ role: "user", content: "ping" }],
            }),
          },
          5000,
          signal,
        );
        return {
          ok: res.ok,
          latencyMs: Date.now() - startedAt,
          model,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          model,
          error: sanitizeHealthError(err),
        };
      }
    },
  };
}

export function createGeminiProvider(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    id: "gemini",
    displayName: "Gemini",
    description: "Google Gemini generateContent with JSON output (GEMINI_API_KEY).",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: true,
      supportsLocal: false,
    },
    defaultModel: "gemini-2.5-flash-lite",
    defaultEndpoint: "https://generativelanguage.googleapis.com",
    apiKeyEnvDefault: "GEMINI_API_KEY",
    async decide(request, config) {
      const base = validateDecisionBaseUrl(
        config.endpoint ?? "https://generativelanguage.googleapis.com",
      );
      const key = resolveApiKey({ ...config, apiKeyEnv: config.apiKeyEnv ?? "GEMINI_API_KEY" });
      const model = (request.model ?? config.model ?? "").trim();
      if (!base || !key || !model) throw new Error("gemini endpoint/key/model is not configured");
      const startedAt = Date.now();
      const url = `${base.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await postJson(
        fetchImpl,
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: buildDecisionPrompt(request) }] }],
            generationConfig: { temperature: 0, responseMimeType: "application/json" },
          }),
        },
        request.timeoutMs ?? 2500,
        request.signal,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = JSON.parse(res.text) as {
        candidates?: { content?: { parts?: { text?: unknown }[] } }[];
      };
      const text = (payload.candidates?.[0]?.content?.parts ?? [])
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .join("");
      const answers = parsePromptAnswers(request, text);
      if (!answers) throw new Error("gemini returned invalid decision JSON");
      return responseFromAnswers("gemini", model, answers, startedAt, legacyMeta(text));
    },
    async health(config, signal) {
      const startedAt = Date.now();
      const base = validateDecisionBaseUrl(
        config.endpoint ?? "https://generativelanguage.googleapis.com",
      );
      const key = resolveApiKey({ ...config, apiKeyEnv: config.apiKeyEnv ?? "GEMINI_API_KEY" });
      const model = (config.model ?? "").trim();
      if (!base || !key || !model)
        return { ok: false, latencyMs: 0, error: "gemini key/model is not configured." };
      try {
        const res = await postJson(
          fetchImpl,
          `${base.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({
              contents: [{ parts: [{ text: "ping" }] }],
              generationConfig: { temperature: 0, maxOutputTokens: 10 },
            }),
          },
          5000,
          signal,
        );
        return {
          ok: res.ok,
          latencyMs: Date.now() - startedAt,
          model,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          model,
          error: sanitizeHealthError(err),
        };
      }
    },
  };
}

function tokenOverlap(state: string, text: string): number {
  const words = new Set(
    state
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );
  let score = 0;
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 3 && words.has(w)) score += 1;
  }
  return score;
}

export function createHeuristicProvider(): DecisionModelProvider {
  return {
    id: "heuristic",
    displayName: "Heuristic (local)",
    description: "Deterministic local keyword scoring; zero network, degraded fallback.",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: false,
      supportsLocal: true,
    },
    defaultModel: "heuristic",
    async decide(request) {
      const state =
        typeof request.state === "string" ? request.state : JSON.stringify(request.state);
      const answers: Record<string, DecisionAnswer> = {};
      for (const [key, q] of Object.entries(request.questions)) {
        if (q.type === "choice") {
          let best: string | null = null;
          let bestScore = 0;
          const probs: Record<string, number> = {};
          for (const [choice, desc] of Object.entries(q.criteria)) {
            const s = tokenOverlap(state, desc);
            probs[choice] = s;
            if (s > bestScore) {
              bestScore = s;
              best = choice;
            }
          }
          const picked =
            bestScore > 0 && best
              ? best
              : Object.hasOwn(q.criteria, "none")
                ? "none"
                : Object.keys(q.criteria)[0]!;
          const total = Object.values(probs).reduce((a, b) => a + b, 0) || 1;
          answers[key] = {
            type: "choice",
            choice: picked,
            confidence: bestScore > 0 ? Math.min(1, 0.4 + bestScore * 0.1) : 0.3,
            probabilities: Object.fromEntries(
              Object.entries(probs).map(([k, v]) => [k, v / total]),
            ),
          };
        } else if (q.type === "noul") {
          const trueScore = q.criteria ? tokenOverlap(state, q.criteria.true) : 0;
          const falseScore = q.criteria ? tokenOverlap(state, q.criteria.false) : 0;
          answers[key] = {
            type: "noul",
            noul: trueScore + falseScore === 0 ? 0.25 : trueScore / (trueScore + falseScore),
          };
        } else if (q.type === "score") {
          answers[key] = { type: "score", score: 0, confidence: 0.3, probabilities: {} };
        } else {
          answers[key] = { type: "json", value: {} };
        }
      }
      return {
        providerId: "heuristic",
        model: "heuristic",
        answers,
        latencyMs: 0,
        degraded: true,
      };
    },
    async health() {
      return { ok: true, latencyMs: 0, model: "heuristic" };
    },
  };
}

export function createBuiltInDecisionProviders(
  opts: DecisionProviderFactoryOptions = {},
): DecisionModelProvider[] {
  return [
    createLlmgwProvider(opts),
    createOpenAICompatibleProvider(opts),
    createOllamaProvider(opts),
    createOpenAIProvider(opts),
    createAnthropicProvider(opts),
    createGeminiProvider(opts),
    createHeuristicProvider(),
  ];
}

export function legacyProviderToDecisionId(legacy: string): string {
  switch (legacy) {
    case "jev":
      return "llmgw";
    case "opencode":
    case "openrouter":
    case "openai-compatible":
      return "openai-compatible";
    default:
      return legacy;
  }
}

export class DecisionProviderRegistry {
  readonly #providers = new Map<string, DecisionModelProvider>();

  register(provider: DecisionModelProvider, _owner?: string): { dispose: () => void } {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(provider.id)) {
      throw new Error(`Invalid decision provider id '${provider.id}'`);
    }
    if (this.#providers.has(provider.id)) {
      throw new Error(`Decision provider already registered: ${provider.id}`);
    }
    this.#providers.set(provider.id, provider);
    return {
      dispose: () => {
        if (this.#providers.get(provider.id) === provider) this.#providers.delete(provider.id);
      },
    };
  }

  unregister(id: string): boolean {
    return this.#providers.delete(id);
  }

  /** Remove only if the registry still holds this exact registration instance. */
  unregisterInstance(provider: DecisionModelProvider): boolean {
    if (this.#providers.get(provider.id) !== provider) return false;
    return this.#providers.delete(provider.id);
  }

  get(id: string): DecisionModelProvider | undefined {
    return this.#providers.get(id);
  }

  list(): DecisionModelProvider[] {
    return [...this.#providers.values()];
  }

  async decide(
    providerId: string,
    request: DecisionRequest,
    config: DecisionModelProviderConfig = {},
  ): Promise<DecisionResponse | null> {
    const provider = this.#providers.get(providerId);
    if (!provider) return null;
    const mergedConfig: DecisionModelProviderConfig = {
      ...config,
      ...((config.endpoint ?? provider.defaultEndpoint)
        ? { endpoint: config.endpoint ?? provider.defaultEndpoint }
        : {}),
      ...((config.model ?? provider.defaultModel)
        ? { model: config.model ?? provider.defaultModel }
        : {}),
      ...((config.apiKeyEnv ?? provider.apiKeyEnvDefault)
        ? { apiKeyEnv: config.apiKeyEnv ?? provider.apiKeyEnvDefault }
        : {}),
    };
    const totalTimeoutMs = request.timeoutMs ?? 2500;
    const deadlineAt = Date.now() + Math.max(1, totalTimeoutMs);
    const { signal: outerSignal, cleanup: cleanupOuter } = withTimeout(
      request.signal,
      totalTimeoutMs,
    );
    try {
      const primaryRequest: DecisionRequest = {
        ...request,
        timeoutMs: Math.max(0, deadlineAt - Date.now()),
        signal: outerSignal,
      };
      const result = await this.#callWithTimeout(provider, primaryRequest, mergedConfig);
      if (result) return result;
      if (mergedConfig.fallbackProviderId && mergedConfig.fallbackProviderId !== providerId) {
        const remainingMs = Math.max(0, deadlineAt - Date.now());
        if (remainingMs <= 0 || outerSignal.aborted) return null;
        const fallback = this.#providers.get(mergedConfig.fallbackProviderId);
        if (fallback) {
          // Fallback resolves its OWN endpoint/model/credentials; never inherit
          // the primary provider's endpoint, model, request.model, or key.
          const fallbackConfig: DecisionModelProviderConfig = {
            ...((mergedConfig.fallbackEndpoint ?? fallback.defaultEndpoint)
              ? { endpoint: mergedConfig.fallbackEndpoint ?? fallback.defaultEndpoint }
              : {}),
            ...((mergedConfig.fallbackModel ?? fallback.defaultModel)
              ? { model: mergedConfig.fallbackModel ?? fallback.defaultModel }
              : {}),
            ...(fallback.apiKeyEnvDefault ? { apiKeyEnv: fallback.apiKeyEnvDefault } : {}),
          };
          const { model: _primaryRequestModel, ...fallbackRequestRest } = request;
          const fallbackRequest: DecisionRequest = {
            ...fallbackRequestRest,
            timeoutMs: remainingMs,
            signal: outerSignal,
          };
          const fb = await this.#callWithTimeout(fallback, fallbackRequest, fallbackConfig);
          return fb ? { ...fb, degraded: true } : null;
        }
      }
      return null;
    } finally {
      cleanupOuter();
    }
  }

  async #callWithTimeout(
    provider: DecisionModelProvider,
    request: DecisionRequest,
    config: DecisionModelProviderConfig,
  ): Promise<DecisionResponse | null> {
    if (request.signal?.aborted) return null;
    if (request.timeoutMs !== undefined && request.timeoutMs <= 0) return null;
    const { signal, cleanup } = withTimeout(request.signal, request.timeoutMs ?? 2500);
    try {
      const call = (async (): Promise<DecisionResponse | null> => {
        try {
          const response = provider.complete
            ? await provider.complete({ ...request, signal }, config, signal)
            : await provider.decide({ ...request, signal }, config);
          const answers = validateDecisionAnswers(
            request,
            Object.fromEntries(
              Object.entries(response.answers).map(([k, a]) => [k, a as unknown]),
            ) as Record<string, unknown>,
          );
          return answers ? { ...response, providerId: provider.id, answers } : null;
        } catch {
          return null;
        }
      })();
      const deadline = new Promise<null>((resolve) => {
        const check = () => resolve(null);
        if (signal.aborted) check();
        else signal.addEventListener("abort", check, { once: true });
      });
      return await Promise.race([call, deadline]);
    } finally {
      cleanup();
    }
  }
}
