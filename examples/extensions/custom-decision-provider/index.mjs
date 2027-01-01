const NEGATIVE = /\b(deny|denied|reject|rejected|block|blocked|no|unsafe|risky|bad)\b/i;
const POSITIVE = /\b(allow|approve|approved|yes|safe|good|accept|accepted)\b/i;

function textOf(value) {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function answerFor(question, haystack) {
  const negative = NEGATIVE.test(haystack);
  const positive = POSITIVE.test(haystack);
  if (question.type === "noul") {
    const noul = negative && !positive ? 0 : 1;
    return { type: "noul", noul, confidence: 1 };
  }
  if (question.type === "choice") {
    const keys = Object.keys(question.criteria);
    const wanted = negative ? /deny|reject|no|false/i : /allow|approve|yes|true/i;
    const choice = keys.find((k) => wanted.test(k)) ?? keys[0];
    const probabilities = {};
    for (const k of keys) probabilities[k] = k === choice ? 1 : 0;
    return { type: "choice", choice, confidence: 1, probabilities };
  }
  if (question.type === "score") {
    const score = negative ? 0 : question.criteria.length - 1;
    const probabilities = {};
    question.criteria.forEach((_, i) => {
      probabilities[String(i)] = i === score ? 1 : 0;
    });
    return { type: "score", score, confidence: 1, probabilities };
  }
  return {
    type: "json",
    value: { decision: negative ? "deny" : "allow", keywordRule: true },
  };
}

/**
 * Deterministic keyword-rule decision model provider.
 * @type {import("@pitchfork/sdk").DecisionModelProvider}
 */
const provider = {
  id: "custom-keyword",
  displayName: "Custom Keyword Rules",
  description: "Deterministic keyword-rule decision provider.",
  capabilities: {
    nativeSystemOne: false,
    supportsBatchQuestions: true,
    supportsJsonSchema: true,
    supportsLocal: true,
  },
  defaultModel: "custom-keyword-1",
  async decide(request) {
    const start = Date.now();
    const answers = {};
    for (const [key, question] of Object.entries(request.questions)) {
      answers[key] = answerFor(question, `${textOf(request.state)} ${question.instructions}`);
    }
    return {
      providerId: "custom-keyword",
      model: "custom-keyword-1",
      answers,
      latencyMs: Date.now() - start,
      backend: "keyword-rules",
    };
  },
  async health() {
    return { ok: true, latencyMs: 0, model: "custom-keyword-1", backend: "keyword-rules" };
  },
};

/**
 * @type {import("@pitchfork/sdk").ExtensionDefinition}
 */
const extension = {
  id: "custom-decision-provider",
  name: "Custom Decision Provider",
  version: "1.0.0",
  description: "Deterministic keyword-rule decision provider for demos and tests.",
  setup(api) {
    api.registerDecisionProvider(provider);
  },
};

export default extension;
