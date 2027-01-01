import type { DecisionModelProvider, DecisionRequest } from "@pitchfork/core";
import type { ExtensionApi, ExtensionRouteRegistration } from "@pitchfork/runtime";
import {
  createAnthropicProvider,
  createBuiltInDecisionProviders,
  createGeminiProvider,
  createHeuristicProvider,
  createLlmgwProvider,
  createOllamaProvider,
  createOpenAICompatibleProvider,
  createOpenAIProvider,
  DecisionProviderRegistry,
  legacyProviderToDecisionId,
  sanitizeHealthError,
  validateDecisionBaseUrl,
} from "@pitchfork/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTriageExtension, triageControllerFor } from "../src/extensions/triage.js";

const choiceReq: DecisionRequest = {
  purpose: "triage",
  state: "Msg: fix the wiki page\nProjects:\nt1: Wiki work",
  questions: {
    project: {
      type: "choice",
      instructions: "Pick a project",
      criteria: { t1: "Wiki work", none: "No project" },
    },
    routing: {
      type: "choice",
      instructions: "Pick routing",
      criteria: { stay_main: "Stay", auto_fork: "Fork" },
    },
  },
};

const noulReq: DecisionRequest = {
  purpose: "attention_backstop",
  state: "The worker crashed and data was lost. What should I do?",
  questions: {
    is_urgent: {
      type: "noul",
      instructions: "Is it urgent?",
      criteria: {
        true: "Critical outage, security risk, data loss",
        false: "Routine FYI update",
      },
    },
  },
};

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function chatAnswersPayload(): unknown {
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({
            answers: {
              project: {
                type: "choice",
                choice: "t1",
                confidence: 0.9,
                probabilities: { t1: 0.9, none: 0.1 },
              },
              routing: {
                type: "choice",
                choice: "stay_main",
                confidence: 0.8,
                probabilities: { stay_main: 0.8, auto_fork: 0.2 },
              },
            },
          }),
        },
      },
    ],
  };
}

function mockFetch(
  handler: (req: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(input, init));
  return fn as unknown as typeof fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["OPENAI_API_KEY"];
  delete process.env["ANTHROPIC_API_KEY"];
  delete process.env["GEMINI_API_KEY"];
  delete process.env["JEV_DECISION_ENDPOINT"];
  delete process.env["JEV_BASE_URL"];
});

describe("decision providers", () => {
  it("validates base URLs: only http/https, no credentials", () => {
    expect(validateDecisionBaseUrl("http://127.0.0.1:4000/v1")).toBe("http://127.0.0.1:4000/v1");
    expect(validateDecisionBaseUrl("https://example.com/api")).toBe("https://example.com/api");
    expect(validateDecisionBaseUrl("ftp://example.com")).toBeNull();
    expect(validateDecisionBaseUrl("file:///etc/passwd")).toBeNull();
    expect(validateDecisionBaseUrl("https://user:pass@example.com")).toBeNull();
    expect(validateDecisionBaseUrl("not a url")).toBeNull();
    expect(validateDecisionBaseUrl("")).toBeNull();
  });

  it("maps legacy triage providers to decision provider ids", () => {
    expect(legacyProviderToDecisionId("jev")).toBe("llmgw");
    expect(legacyProviderToDecisionId("opencode")).toBe("openai-compatible");
    expect(legacyProviderToDecisionId("openrouter")).toBe("openai-compatible");
    expect(legacyProviderToDecisionId("anthropic")).toBe("anthropic");
    expect(legacyProviderToDecisionId("gemini")).toBe("gemini");
  });

  it("registers, disposes, and rejects duplicates in the registry", () => {
    const registry = new DecisionProviderRegistry();
    const provider = createHeuristicProvider();
    const handle = registry.register(provider);
    expect(registry.get("heuristic")).toBe(provider);
    expect(() => registry.register(createHeuristicProvider())).toThrow(/already registered/);
    handle.dispose();
    expect(registry.get("heuristic")).toBeUndefined();
  });

  it("openai-compatible posts chat completions with bearer auth and parses answers", async () => {
    process.env["OPENAI_API_KEY"] = "secret";
    const fetchImpl = mockFetch((input, init) => {
      const url = String(input);
      expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
      const body = JSON.parse(String(init?.body ?? ""));
      expect(body.model).toBe("decision");
      expect(body.response_format).toEqual({ type: "json_object" });
      expect(((init?.headers ?? {}) as Record<string, string>)["Authorization"]).toBe(
        "Bearer secret",
      );
      return jsonResponse(chatAnswersPayload());
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createOpenAICompatibleProvider({ fetchImpl }));
    const res = await registry.decide("openai-compatible", choiceReq, {
      endpoint: "http://127.0.0.1:11434",
      model: "decision",
      apiKeyEnv: "OPENAI_API_KEY",
    });
    expect(res?.answers["project"]).toMatchObject({ type: "choice", choice: "t1" });
    expect(res?.providerId).toBe("openai-compatible");
  });

  it("openai uses the OpenAI endpoint and default key env", async () => {
    process.env["OPENAI_API_KEY"] = "sk-test";
    const fetchImpl = mockFetch((input, init) => {
      expect(String(input)).toBe("https://api.openai.com/v1/chat/completions");
      expect(((init?.headers ?? {}) as Record<string, string>)["Authorization"]).toBe(
        "Bearer sk-test",
      );
      return jsonResponse(chatAnswersPayload());
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createOpenAIProvider({ fetchImpl }));
    const res = await registry.decide("openai", choiceReq, { model: "gpt-5-mini" });
    expect(res?.providerId).toBe("openai");
  });

  it("ollama uses native /api/chat with format json and think false", async () => {
    const fetchImpl = mockFetch((input, init) => {
      expect(String(input)).toBe("http://127.0.0.1:11434/api/chat");
      const body = JSON.parse(String(init?.body ?? ""));
      expect(body.format).toBe("json");
      expect(body.think).toBe(false);
      expect(body.stream).toBe(false);
      return jsonResponse({
        message: {
          content: JSON.stringify({ answers: { is_urgent: { type: "noul", noul: 0.95 } } }),
        },
      });
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createOllamaProvider({ fetchImpl }));
    const res = await registry.decide("ollama", noulReq, {
      endpoint: "http://127.0.0.1:11434",
      model: "llama3.2",
    });
    expect(res?.answers["is_urgent"]).toMatchObject({ type: "noul", noul: 0.95 });
  });

  it("anthropic posts to /v1/messages with x-api-key and parses text blocks", async () => {
    process.env["ANTHROPIC_API_KEY"] = "ant-key";
    const fetchImpl = mockFetch((input, init) => {
      expect(String(input)).toBe("https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("ant-key");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      return jsonResponse({
        content: [
          {
            type: "text",
            text: JSON.stringify({ answers: { is_urgent: { type: "noul", noul: 0.9 } } }),
          },
        ],
      });
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createAnthropicProvider({ fetchImpl }));
    const res = await registry.decide("anthropic", noulReq, { model: "claude-haiku-4-5" });
    expect(res?.answers["is_urgent"]).toMatchObject({ type: "noul", noul: 0.9 });
  });

  it("gemini posts to generateContent with the key and JSON mime type", async () => {
    process.env["GEMINI_API_KEY"] = "gem-key";
    const fetchImpl = mockFetch((input, init) => {
      expect(String(input)).toContain(
        "generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent",
      );
      expect(String(input)).not.toContain("key=");
      expect((init?.headers ?? {}) as Record<string, string>).toMatchObject({
        "x-goog-api-key": "gem-key",
      });
      const body = JSON.parse(String(init?.body ?? ""));
      expect(body.generationConfig.responseMimeType).toBe("application/json");
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { text: JSON.stringify({ answers: { is_urgent: { type: "noul", noul: 0.85 } } }) },
              ],
            },
          },
        ],
      });
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createGeminiProvider({ fetchImpl }));
    const res = await registry.decide("gemini", noulReq, { model: "gemini-2.5-flash-lite" });
    expect(res?.answers["is_urgent"]).toMatchObject({ type: "noul", noul: 0.85 });
  });

  it("llmgw uses native /v1/systemone and falls back to chat completions", async () => {
    const fetchImpl = mockFetch((input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/systemone")) {
        const body = JSON.parse(String(init?.body ?? ""));
        expect(body.model).toBe("jev-1.14");
        expect(body.questions.project.type).toBe("choice");
        return jsonResponse({
          answers: {
            project: {
              type: "choice",
              choice: "t1",
              confidence: 0.92,
              probabilities: { t1: 0.92, none: 0.08 },
            },
            routing: {
              type: "choice",
              choice: "stay_main",
              confidence: 0.7,
              probabilities: { stay_main: 0.7, auto_fork: 0.3 },
            },
          },
        });
      }
      throw new Error("unexpected url " + url);
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createLlmgwProvider({ fetchImpl }));
    const res = await registry.decide("llmgw", choiceReq, {
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
    });
    expect(res?.answers["project"]).toMatchObject({ type: "choice", choice: "t1" });
  });

  it("llmgw falls back to chat completions when systemone fails", async () => {
    const fetchImpl = mockFetch((input) => {
      if (String(input).endsWith("/v1/systemone")) return new Response("down", { status: 503 });
      return jsonResponse(chatAnswersPayload());
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createLlmgwProvider({ fetchImpl }));
    const res = await registry.decide("llmgw", choiceReq, {
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fallbackEndpoint: "http://127.0.0.1:4000/v1/chat/completions",
      fallbackModel: "decision",
    });
    expect(res?.providerId).toBe("llmgw");
    expect(res?.degraded).toBe(true);
  });

  it("registry enforces timeouts and falls back to a configured fallback provider", async () => {
    const flaky: DecisionModelProvider = {
      id: "slow",
      displayName: "Slow",
      description: "test",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: false,
        supportsLocal: false,
      },
      async decide() {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("slow");
      },
      async health() {
        return { ok: false, latencyMs: 0, error: "slow" };
      },
    };
    const registry = new DecisionProviderRegistry();
    registry.register(flaky);
    registry.register(createHeuristicProvider());
    const startedAt = Date.now();
    const res = await registry.decide(
      "slow",
      { ...choiceReq, timeoutMs: 80 },
      { fallbackProviderId: "heuristic" },
    );
    expect(Date.now() - startedAt).toBeLessThan(100);
    expect(res?.providerId).toBe("heuristic");
    expect(res?.degraded).toBe(true);
  });

  it("registry returns null for unknown providers and invalid choice answers", async () => {
    const registry = new DecisionProviderRegistry();
    expect(await registry.decide("missing", choiceReq, {})).toBeNull();
    const badFetch = mockFetch(() =>
      jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                answers: {
                  project: { type: "choice", choice: "invented", confidence: 1, probabilities: {} },
                  routing: {
                    type: "choice",
                    choice: "stay_main",
                    confidence: 1,
                    probabilities: {},
                  },
                },
              }),
            },
          },
        ],
      }),
    );
    registry.register(createOpenAICompatibleProvider({ fetchImpl: badFetch }));
    expect(
      await registry.decide("openai-compatible", choiceReq, {
        endpoint: "http://127.0.0.1:9",
        model: "m",
      }),
    ).toBeNull();
  });

  it("heuristic provider scores locally with degraded flag", async () => {
    const registry = new DecisionProviderRegistry();
    registry.register(createHeuristicProvider());
    const res = await registry.decide("heuristic", noulReq, {});
    expect(res?.degraded).toBe(true);
    const noul = res?.answers["is_urgent"];
    expect(noul?.type).toBe("noul");
    expect(noul?.type === "noul" ? noul.noul : -1).toBeGreaterThanOrEqual(0);
    expect(noul?.type === "noul" ? noul.noul : 2).toBeLessThanOrEqual(1);
  });

  it("built-ins include all five required providers plus llmgw and heuristic", () => {
    const ids = createBuiltInDecisionProviders().map((p) => p.id);
    for (const id of [
      "openai-compatible",
      "ollama",
      "openai",
      "anthropic",
      "gemini",
      "llmgw",
      "heuristic",
    ]) {
      expect(ids).toContain(id);
    }
  });

  it("triage extension registers built-ins and serves decision-provider routes", async () => {
    const routes: ExtensionRouteRegistration[] = [];
    const registered: DecisionModelProvider[] = [];
    const registry = new DecisionProviderRegistry();
    const api = {
      extensionId: "triage",
      runtime: {},
      dataDir: "/tmp",
      settings: { get: () => ({}), define: () => {}, update: () => ({}), onChange: () => () => {} },
      decisionProviders: registry,
      registerDecisionProvider: (p: DecisionModelProvider) => {
        registered.push(p);
        return registry.register(p);
      },
      registerRoute: (r: ExtensionRouteRegistration) => routes.push(r),
      onEvent: () => () => {},
      registerService: () => {},
    } as unknown as ExtensionApi;
    await createTriageExtension().setup(api);
    expect(registered.map((p) => p.id)).toContain("anthropic");
    expect(registered.map((p) => p.id)).toContain("gemini");
    const list = routes.find((r) => r.method === "GET" && r.path === "/decision-providers");
    expect(list).toBeDefined();
    const out = await list!.handler({
      method: "GET",
      subPath: "/decision-providers",
      query: new URLSearchParams(),
      body: {},
      headers: {},
    });
    const providers = (out.body as { providers: { id: string }[] }).providers;
    expect(providers.some((p) => p.id === "ollama")).toBe(true);
    const test = routes.find((r) => r.method === "POST" && r.path === "/decision-providers/test");
    const missing = await test!.handler({
      method: "POST",
      subPath: "/decision-providers/test",
      query: new URLSearchParams(),
      body: { providerId: "nope" },
      headers: {},
    });
    expect(missing.status).toBe(404);
    // A custom extension provider joins the same registry triage reads.
    const custom: DecisionModelProvider = {
      id: "custom-test",
      displayName: "Custom",
      description: "test",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide() {
        return { providerId: "custom-test", model: "custom", answers: {}, latencyMs: 0 };
      },
      async health() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const handle = api.registerDecisionProvider(custom);
    expect(registry.get("custom-test")).toBe(custom);
    handle.dispose();
    expect(registry.get("custom-test")).toBeUndefined();
  });

  it("test route rejects caller-supplied endpoint/apiKeyEnv with 400 and zero fetch", async () => {
    const routes: ExtensionRouteRegistration[] = [];
    const registry = new DecisionProviderRegistry();
    let healthCalls = 0;
    const counting: DecisionModelProvider = {
      id: "counting",
      displayName: "Counting",
      description: "test",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide() {
        return { providerId: "counting", model: "m", answers: {}, latencyMs: 0 };
      },
      async health() {
        healthCalls += 1;
        return { ok: true, latencyMs: 0 };
      },
    };
    registry.register(counting);
    const api = {
      extensionId: "triage",
      runtime: {},
      dataDir: "/tmp",
      settings: { get: () => ({}), define: () => {}, update: () => ({}), onChange: () => () => {} },
      decisionProviders: registry,
      registerDecisionProvider: (p: DecisionModelProvider) => registry.register(p),
      registerRoute: (r: ExtensionRouteRegistration) => routes.push(r),
      onEvent: () => () => {},
      registerService: () => {},
    } as unknown as ExtensionApi;
    await createTriageExtension().setup(api);
    const test = routes.find((r) => r.method === "POST" && r.path === "/decision-providers/test");
    expect(test).toBeDefined();
    const res = await test!.handler({
      method: "POST",
      subPath: "/decision-providers/test",
      query: new URLSearchParams(),
      body: {
        providerId: "counting",
        endpoint: "http://attacker.invalid",
        apiKeyEnv: "SECRET_TOKEN",
      },
      headers: {},
    });
    expect(res.status).toBe(400);
    expect(healthCalls).toBe(0);
  });

  it("teardown removes only the exact registration instance", async () => {
    const registry = new DecisionProviderRegistry();
    const a: DecisionModelProvider = {
      id: "shared",
      displayName: "A",
      description: "a",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide() {
        return { providerId: "shared", model: "a", answers: {}, latencyMs: 0 };
      },
      async health() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const b: DecisionModelProvider = { ...a, displayName: "B" };
    const handleA = registry.register(a);
    handleA.dispose();
    registry.register(b);
    // Teardown for A (stale instance) must not remove B.
    expect(registry.unregisterInstance(a)).toBe(false);
    expect(registry.get("shared")).toBe(b);
    expect(registry.unregisterInstance(b)).toBe(true);
    expect(registry.get("shared")).toBeUndefined();
  });

  it("strictly validates answers: out-of-range noul and missing confidence are rejected", async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                answers: {
                  is_urgent: { type: "noul", noul: 1.5 },
                },
              }),
            },
          },
        ],
      }),
    );
    const registry = new DecisionProviderRegistry();
    registry.register(createOpenAICompatibleProvider({ fetchImpl }));
    expect(
      await registry.decide("openai-compatible", noulReq, {
        endpoint: "http://127.0.0.1:9",
        model: "m",
      }),
    ).toBeNull();
  });

  it("fallback provider resolves its own endpoint and key, not the primary's", async () => {
    process.env["OPENAI_API_KEY"] = "fallback-key";
    const urls: string[] = [];
    const fetchImpl = mockFetch((input) => {
      urls.push(String(input));
      if (String(input).startsWith("http://primary.invalid"))
        return new Response("down", { status: 503 });
      return jsonResponse(chatAnswersPayload());
    });
    const registry = new DecisionProviderRegistry();
    registry.register(createOpenAICompatibleProvider({ fetchImpl }));
    registry.register(createOpenAIProvider({ fetchImpl }));
    const res = await registry.decide("openai-compatible", choiceReq, {
      endpoint: "http://primary.invalid/v1/chat/completions",
      model: "primary-model",
      apiKeyEnv: "PRIMARY_KEY",
      fallbackProviderId: "openai",
    });
    expect(res?.providerId).toBe("openai");
    expect(res?.degraded).toBe(true);
    expect(urls).toContain("https://api.openai.com/v1/chat/completions");
  });

  it("health reports ok for a reachable openai-compatible endpoint", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ choices: [] }));
    const provider = createOpenAICompatibleProvider({ fetchImpl });
    const health = await provider.health({ endpoint: "http://127.0.0.1:9/v1", model: "m" });
    expect(health.ok).toBe(true);
    expect(health.model).toBe("m");
  });

  it("test route strictly allows only { providerId?: string } and never forwards active credentials to another provider", async () => {
    const routes: ExtensionRouteRegistration[] = [];
    const registry = new DecisionProviderRegistry();
    let seenConfigB: Record<string, unknown> | undefined;
    let seenConfigA: Record<string, unknown> | undefined;
    const providerA: DecisionModelProvider = {
      id: "provider-a",
      displayName: "A",
      description: "a",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: false,
      },
      async decide() {
        return { providerId: "provider-a", model: "a", answers: {}, latencyMs: 0 };
      },
      async health(cfg) {
        seenConfigA = { ...cfg };
        return { ok: true, latencyMs: 0 };
      },
    };
    const providerB: DecisionModelProvider = {
      id: "provider-b",
      displayName: "B",
      description: "b",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide() {
        return { providerId: "provider-b", model: "b", answers: {}, latencyMs: 0 };
      },
      async health(cfg) {
        seenConfigB = { ...cfg };
        return { ok: true, latencyMs: 0 };
      },
    };
    registry.register(providerA);
    registry.register(providerB);
    const api = {
      extensionId: "triage",
      runtime: {},
      dataDir: "/tmp",
      settings: {
        get: () => ({
          enabled: true,
          mode: "tag_only",
          provider: "provider-a",
          endpoint: "https://secret-a.invalid/v1",
          model: "secret-model-a",
          apiKeyEnv: "SECRET_A_KEY",
          fallbackEndpoint: "https://fallback-a.invalid/v1",
          fallbackModel: "fallback-model-a",
        }),
        define: () => {},
        update: () => ({}),
        onChange: () => () => {},
      },
      decisionProviders: registry,
      registerDecisionProvider: (p: DecisionModelProvider) => registry.register(p),
      registerRoute: (r: ExtensionRouteRegistration) => routes.push(r),
      onEvent: () => () => {},
      registerService: () => {},
    } as unknown as ExtensionApi;
    await createTriageExtension().setup(api);
    const test = routes.find((r) => r.method === "POST" && r.path === "/decision-providers/test")!;

    for (const badBody of [
      { providerId: "provider-b", headers: { Authorization: "Bearer x" } },
      { providerId: "provider-b", config: { apiKeyEnv: "SECRET" } },
      { providerId: "provider-b", extra: {} },
      { providerId: "provider-b", fallbackEndpoint: "http://evil.invalid" },
      { providerId: 123 },
      { providerId: null },
      [] as unknown as Record<string, unknown>,
      null as unknown as Record<string, unknown>,
    ]) {
      const bad = await test.handler({
        method: "POST",
        subPath: "/decision-providers/test",
        query: new URLSearchParams(),
        body: badBody,
        headers: {},
      });
      expect(bad.status).toBe(400);
    }

    const okB = await test.handler({
      method: "POST",
      subPath: "/decision-providers/test",
      query: new URLSearchParams(),
      body: { providerId: "provider-b" },
      headers: {},
    });
    expect(okB.status).toBe(200);
    expect(seenConfigB).toEqual({});

    const okA = await test.handler({
      method: "POST",
      subPath: "/decision-providers/test",
      query: new URLSearchParams(),
      body: { providerId: "provider-a" },
      headers: {},
    });
    expect(okA.status).toBe(200);
    expect(seenConfigA).toMatchObject({
      endpoint: "https://secret-a.invalid/v1",
      model: "secret-model-a",
      apiKeyEnv: "SECRET_A_KEY",
    });
  });

  it("sanitizeHealthError never leaks prefixes, secrets, or arbitrary error text", () => {
    expect(sanitizeHealthError("CANARY HTTP 500 secret=xyz")).toBe("HTTP 500");
    expect(sanitizeHealthError(new Error("CANARY HTTP 503 secret=xyz"))).toBe("HTTP 503");
    expect(sanitizeHealthError(new DOMException("secret", "AbortError"))).toBe("request timed out");
    expect(sanitizeHealthError(new Error("request timeout secret=abc"))).toBe("request timed out");
    expect(sanitizeHealthError(new TypeError("fetch failed http://user:pass@secret"))).toBe(
      "request failed",
    );
    expect(sanitizeHealthError("CANARY secret=xyz")).toBe("provider health check failed");
    expect(sanitizeHealthError(null)).toBe("provider health check failed");
  });

  it("registry enforces a single shared end-to-end deadline across primary and fallback", async () => {
    let fallbackCalled = false;
    const hangPrimary: DecisionModelProvider = {
      id: "hang-primary",
      displayName: "Hang Primary",
      description: "test",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: false,
        supportsLocal: false,
      },
      async decide() {
        await new Promise((r) => setTimeout(r, 500));
        throw new Error("hang primary");
      },
      async health() {
        return { ok: false, latencyMs: 0 };
      },
    };
    const hangFallback: DecisionModelProvider = {
      id: "hang-fallback",
      displayName: "Hang Fallback",
      description: "test",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: false,
        supportsLocal: false,
      },
      async decide() {
        fallbackCalled = true;
        await new Promise((r) => setTimeout(r, 500));
        throw new Error("hang fallback");
      },
      async health() {
        return { ok: false, latencyMs: 0 };
      },
    };
    const registry = new DecisionProviderRegistry();
    registry.register(hangPrimary);
    registry.register(hangFallback);
    const startedAt = Date.now();
    const res = await registry.decide(
      "hang-primary",
      { ...choiceReq, timeoutMs: 50 },
      { fallbackProviderId: "hang-fallback" },
    );
    expect(res).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(95);
    expect(fallbackCalled).toBe(false);

    // Also confirm remaining deadline is enforced when primary fails early and fallback hangs.
    const fastFail: DecisionModelProvider = {
      ...hangPrimary,
      id: "fast-fail",
      async decide() {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("boom");
      },
    };
    registry.register(fastFail);
    const startedAt2 = Date.now();
    const res2 = await registry.decide(
      "fast-fail",
      { ...choiceReq, timeoutMs: 50 },
      { fallbackProviderId: "hang-fallback" },
    );
    expect(res2).toBeNull();
    expect(Date.now() - startedAt2).toBeLessThan(95);
    expect(fallbackCalled).toBe(true);
  });

  it("custom registered provider without a configured model executes cleanly across triage", async () => {
    const registry = new DecisionProviderRegistry();
    let decideCalls = 0;
    const custom: DecisionModelProvider = {
      id: "rule-engine",
      displayName: "Rule Engine",
      description: "model-less custom provider",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide(req) {
        decideCalls += 1;
        if (req.purpose === "wiki_hint") {
          return {
            providerId: "rule-engine",
            model: "internal",
            latencyMs: 0,
            answers: {
              wiki: {
                type: "choice",
                choice: "/projects/alpha.md",
                confidence: 0.9,
                probabilities: { "/projects/alpha.md": 0.9, none: 0.1 },
              },
            },
          };
        }
        return {
          providerId: "rule-engine",
          model: "internal",
          latencyMs: 0,
          answers: {
            project: {
              type: "choice",
              choice: "none",
              confidence: 0.8,
              probabilities: { none: 0.8 },
            },
            routing: {
              type: "choice",
              choice: "auto_fork",
              confidence: 0.95,
              probabilities: { stay_main: 0.05, auto_fork: 0.95, capture_queued: 0 },
            },
          },
        };
      },
      async health() {
        return { ok: true, latencyMs: 0 };
      },
    };
    registry.register(custom);
    const runtime = {
      listActiveTurns: () => [],
      listInstalledSkills: () => [],
      recordWikiUsage: () => {},
      wiki: {
        listPaths: () => ["/projects/alpha.md"],
        buildTreeMap: () => [{ path: "/projects/alpha.md", title: "Alpha", summary: "Alpha docs" }],
      },
      store: {
        ledger: {
          listThreads: () => [],
          readRange: () => [],
          getThread: () => undefined,
        },
      },
    };
    const api = {
      extensionId: "triage",
      runtime,
      dataDir: "/tmp",
      settings: {
        get: () => ({
          enabled: true,
          mode: "tag_only",
          provider: "rule-engine",
          model: "",
          endpoint: "",
          minConfidence: 0.7,
        }),
        define: () => {},
        update: () => ({}),
        onChange: () => () => {},
      },
      decisionProviders: registry,
      registerDecisionProvider: (p: DecisionModelProvider) => registry.register(p),
      registerRoute: () => {},
      onEvent: () => () => {},
      registerService: () => {},
    } as unknown as ExtensionApi;
    await createTriageExtension().setup(api);
    const ctrl = triageControllerFor(runtime as never)!;
    expect(ctrl).toBeDefined();
    const busy = await ctrl.evaluateBusyMessage({
      text: "Investigate the flaky integration suite and prepare a fix",
    });
    expect(busy.triageDecision.action).toBe("would_fork");
    const hints = await ctrl.hintRelevantWiki("check alpha");
    expect(hints.map((h) => h.path)).toEqual(["/projects/alpha.md"]);
    expect(decideCalls).toBe(2);
  });

  it("rejects duplicate registration of the exact same provider instance", () => {
    const registry = new DecisionProviderRegistry();
    const provider = createHeuristicProvider();
    const handle = registry.register(provider);
    expect(() => registry.register(provider)).toThrow(/already registered/);
    handle.dispose();
    expect(registry.get("heuristic")).toBeUndefined();
  });

  it("isolates request.model and primary credentials from fallback providers and llmgw fallback", async () => {
    const registry = new DecisionProviderRegistry();
    let seenFallbackReqModel: string | undefined = "unset";
    let seenFallbackCfg: Record<string, unknown> | undefined;
    const primary: DecisionModelProvider = {
      id: "primary-p",
      displayName: "Primary",
      description: "p",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: false,
      },
      async decide() {
        throw new Error("boom");
      },
      async health() {
        return { ok: false, latencyMs: 0 };
      },
    };
    const fallback: DecisionModelProvider = {
      id: "fallback-p",
      displayName: "Fallback",
      description: "f",
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: true,
        supportsLocal: true,
      },
      async decide(req, cfg) {
        seenFallbackReqModel = req.model;
        seenFallbackCfg = { ...cfg };
        return {
          providerId: "fallback-p",
          model: cfg.model ?? "fb-internal",
          latencyMs: 0,
          answers: {
            project: {
              type: "choice",
              choice: "t1",
              confidence: 0.9,
              probabilities: { t1: 0.9, none: 0.1 },
            },
            routing: {
              type: "choice",
              choice: "stay_main",
              confidence: 0.8,
              probabilities: { stay_main: 0.8, auto_fork: 0.2 },
            },
          },
        };
      },
      async health() {
        return { ok: true, latencyMs: 0 };
      },
    };
    registry.register(primary);
    registry.register(fallback);
    const regRes = await registry.decide(
      "primary-p",
      { ...choiceReq, model: "primary-req-model" },
      {
        endpoint: "https://primary.invalid/v1",
        model: "primary-cfg-model",
        apiKeyEnv: "PRIMARY_SECRET",
        fallbackProviderId: "fallback-p",
      },
    );
    expect(regRes?.degraded).toBe(true);
    expect(seenFallbackReqModel).toBeUndefined();
    expect(seenFallbackCfg).toEqual({});

    process.env["LLMGW_PRIMARY_SECRET"] = "top-secret-primary";
    let fallbackAuth: string | undefined;
    let fallbackBodyModel: string | undefined;
    const fetchImpl = mockFetch((input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/systemone")) return new Response("down", { status: 503 });
      fallbackAuth = ((init?.headers ?? {}) as Record<string, string>)["Authorization"];
      fallbackBodyModel = JSON.parse(String(init?.body ?? "")).model;
      return jsonResponse(chatAnswersPayload());
    });
    const llmgwRegistry = new DecisionProviderRegistry();
    llmgwRegistry.register(createLlmgwProvider({ fetchImpl }));
    const llmgwRes = await llmgwRegistry.decide(
      "llmgw",
      { ...choiceReq, model: "jev-1.14" },
      {
        endpoint: "http://127.0.0.1:4000/v1/systemone",
        model: "jev-1.14",
        apiKeyEnv: "LLMGW_PRIMARY_SECRET",
        fallbackEndpoint: "http://127.0.0.1:4001/v1/chat/completions",
        fallbackModel: "fb-chat-model",
      },
    );
    expect(llmgwRes?.degraded).toBe(true);
    expect(fallbackAuth).toBeUndefined();
    expect(fallbackBodyModel).toBe("fb-chat-model");
    delete process.env["LLMGW_PRIMARY_SECRET"];

    // Missing fallbackModel must fail instead of inheriting primary model.
    const noModelRes = await llmgwRegistry.decide(
      "llmgw",
      { ...choiceReq, model: "jev-1.14" },
      {
        endpoint: "http://127.0.0.1:4000/v1/systemone",
        model: "jev-1.14",
        fallbackEndpoint: "http://127.0.0.1:4001/v1/chat/completions",
      },
    );
    expect(noModelRes).toBeNull();
  });

  it("rejects invalid legacy action/routing strings and preserves routingConfidence", async () => {
    const makeRegistry = (payload: unknown) => {
      const r = new DecisionProviderRegistry();
      const fetchImpl = mockFetch(() =>
        jsonResponse({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        }),
      );
      r.register(createOpenAICompatibleProvider({ fetchImpl }));
      return r;
    };
    const cfg = { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "m" };
    const wakeReq: DecisionRequest = {
      purpose: "wake_delta",
      state: "sensor tick",
      questions: {
        action: {
          type: "choice",
          instructions: "action",
          criteria: { skip: "skip", dispatch_worker: "worker", wake_main: "wake" },
        },
      },
    };
    const triageReq: DecisionRequest = {
      purpose: "triage",
      state: "Msg: test",
      questions: {
        project: {
          type: "choice",
          instructions: "project",
          criteria: { t1: "T1", none: "None" },
        },
        routing: {
          type: "choice",
          instructions: "routing",
          criteria: { stay_main: "Stay", auto_fork: "Fork", capture_queued: "Queue" },
        },
      },
    };

    expect(
      await makeRegistry({
        topicAction: "bogus_action",
        routing: "stay_main",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({
        topicAction: "none",
        routing: "bogus_route",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({
        topicAction: "match",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({
        topicAction: "match",
        topicId: "none",
        routing: "auto_fork",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({
        topicAction: "none",
        topicId: 42,
        routing: "auto_fork",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({
        topicAction: "none",
        topicId: "unknown",
        routing: "auto_fork",
        confidence: 0.9,
      }).decide("openai-compatible", triageReq, cfg),
    ).toBeNull();
    expect(
      await makeRegistry({ action: "bogus_action" }).decide("openai-compatible", wakeReq, cfg),
    ).toBeNull();

    const valid = await makeRegistry({
      topicAction: "match",
      topicId: "t1",
      routing: "auto_fork",
      confidence: 0.65,
      routingConfidence: 0.92,
    }).decide("openai-compatible", triageReq, cfg);
    expect(valid?.answers["project"]).toMatchObject({
      type: "choice",
      choice: "t1",
      confidence: 0.65,
    });
    expect(valid?.answers["routing"]).toMatchObject({
      type: "choice",
      choice: "auto_fork",
      confidence: 0.92,
    });
  });
});
