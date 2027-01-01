import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PactEngine, PactMode, PactSettings } from "@pitchfork/core";
import {
  appendBloodReceipt,
  type BloodCheckResult,
  type BloodTrustBoardSummary,
  extractScopesFromPolicyFiles,
  readBloodReceipts,
  runBloodPactCheck,
  runBloodPactContext,
  runBloodPactEval,
  runBloodPactTrustBoard,
  runBloodPactTrustProposals,
} from "./pact-blood.js";
import {
  derivePactScope,
  findBloodPactBinary,
  type MappedPactAction,
  mapPitchforkToolToAction,
  type ResolvedPactSettings,
  resolveBloodStoreDir,
  resolveCandidateBinaryPaths,
  resolveCandidateModulePaths,
  resolvePactSettings,
  summarizePactTarget,
} from "./pact-mapping.js";

import {
  buildUnboltInboxItem,
  buildUnboltInboxSourceId,
  computeUnboltProposalsFromReceipts,
  DEFAULT_UNBOLT_THRESHOLD,
  normalizePactUnboltProposals,
  type PactReceiptForUnbolt,
  type PactUnboltInboxBridge,
  type PactUnboltProposal,
  resolveUnboltInboxAction,
  UNBOLT_INBOX_SOURCE_KIND,
  unboltProposalKey,
} from "./pact-unbolt.js";

export {
  derivePactScope,
  findBloodPactBinary,
  type MappedPactAction,
  mapPitchforkToolToAction,
  type PactUnboltInboxBridge,
  type PactUnboltProposal,
  type ResolvedPactSettings,
  resolveBloodStoreDir,
  resolveCandidateBinaryPaths,
  resolvePactSettings,
};

const DEFAULT_EVAL_BUDGET_MS = 250;
const DEFAULT_BLOOD_EVAL_BUDGET_MS = 1_000;
const DEFAULT_UNBOLT_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_RECENT_CALL_IDS = 500;
const MAX_CONTEXT_RECORDS = 200;
const MAX_STATUS_RECEIPTS = 5_000;
const RECENT_CAUGHT_LIMIT = 10;
const FRICTION_CANDIDATE_LIMIT = 5;
const CONTEXT_TELEMETRY_FILE = "context-telemetry.jsonl";

/** Minimal structural surface of Pact's public ESM exports (zero hard dependency). */
export interface PactModuleLike {
  parsePolicy(source: string, sourceFile?: string): unknown;
  compilePolicies(documents: readonly unknown[]): PactCompiledPolicyLike;
  PolicyStore: new (dbPath?: string) => PactStoreLike;
  PolicyEngine: new (opts: {
    compiled: PactCompiledPolicyLike;
    store?: PactStoreLike;
    cwd?: string;
    repoRoot?: string;
  }) => PactEngineLike;
}

interface PactCompiledPolicyLike {
  readonly policyCommit: string;
  readonly scopes: ReadonlyMap<string, readonly unknown[]>;
}

interface PactReceiptLike extends PactReceiptForUnbolt {
  readonly receiptId: string;
  readonly ts: string;
  readonly scope: string;
  readonly actorId: string;
  readonly actionName: string;
  readonly effect: string;
  readonly posture: string;
  readonly target: Readonly<Record<string, unknown>>;
  readonly matchedRuleIds: readonly string[];
}

interface PactStoreLike {
  close(): void;
  listReceipts(opts?: { limit?: number; order?: "asc" | "desc" }): readonly PactReceiptLike[];
  listTrustProposals?(opts?: { readonly threshold?: number }): unknown;
  getTrustProposals?(opts?: { readonly threshold?: number }): unknown;
}

interface PactLintResultLike {
  readonly ok: boolean;
  readonly errors: readonly unknown[];
  readonly warnings: readonly unknown[];
}

interface PactContextPacketLike {
  readonly policyCommit: string;
  readonly factsStatic: readonly unknown[];
  readonly factsDynamic: readonly unknown[];
  readonly prefsStatic: readonly unknown[];
  readonly prefsDynamic: readonly unknown[];
  readonly contextBytes: number;
}

interface PactFrictionItemLike {
  readonly ruleId: string;
  readonly scope: string;
  readonly actionPat: string;
  readonly askCount: number;
  readonly consecutiveApprovals: number;
  readonly rejections: number;
  readonly undoCount: number;
  readonly approvalRate: number;
  readonly flagged: boolean;
  readonly draftRule?: string;
}

interface PactFrictionReportLike {
  readonly threshold: number;
  readonly totalAnalyzedRules: number;
  readonly flaggedCount: number;
  readonly items: readonly PactFrictionItemLike[];
}

interface PactEvaluationDecisionLike {
  readonly receiptId: string;
  readonly effect: string;
  readonly allowExecution: boolean;
  readonly posture: string;
  readonly policyCommit: string;
}

export interface PactAttestations {
  readonly checks?: Readonly<Record<string, boolean>>;
  readonly reviewer_passed?: boolean;
  readonly reviewerPassed?: boolean;
  readonly humanOverride?: boolean;
  readonly baseTree?: string;
  readonly candidateTree?: string;
}

interface PactEngineLike {
  readonly compiled: PactCompiledPolicyLike;
  lint(): PactLintResultLike;
  context(
    scopeRef: { readonly scope: string; readonly extraScopes?: readonly string[] } | string,
    req: {
      readonly actor?: { readonly id: string; readonly role: string };
      readonly surface: "chat" | "cli" | "editor" | "review" | "background";
      readonly actionHint?: string;
      readonly facts?: Readonly<Record<string, unknown>>;
    },
  ): Promise<PactContextPacketLike>;
  evaluate(
    input: {
      readonly action: string;
      readonly scope: { readonly scope: string; readonly extraScopes?: readonly string[] } | string;
      readonly actor?: { readonly id: string; readonly role: string; readonly harness: string };
      readonly raw?: Readonly<Record<string, unknown>>;
      readonly target?: Readonly<Record<string, unknown>>;
    },
    opts?: {
      readonly facts?: Readonly<Record<string, unknown>>;
      readonly attestations?: Readonly<Record<string, unknown>>;
      readonly cwd?: string;
      readonly repoRoot?: string;
    },
  ): Promise<PactEvaluationDecisionLike>;
  analyzeFriction(opts?: { readonly threshold?: number }): Promise<PactFrictionReportLike>;
  trustProposals?(opts?: { readonly threshold?: number }): unknown;
  listTrustProposals?(opts?: { readonly threshold?: number }): unknown;
  unboltProposals?(opts?: { readonly threshold?: number }): unknown;
}

export interface PactToolObservation {
  readonly callId?: string;
  readonly ownerId: string;
  readonly role: string;
  readonly threadId?: string;
  readonly tool: string;
  readonly input?: unknown;
  readonly cwd?: string;
  readonly wikiPaths?: readonly string[];
  readonly surface?: "chat" | "cli" | "editor" | "review" | "background";
  readonly extraFacts?: Readonly<Record<string, unknown>>;
  readonly attestations?: PactAttestations;
  readonly baseTree?: string;
  readonly candidateTree?: string;
}

export interface PactContextObservation {
  readonly ownerId: string;
  readonly role: string;
  readonly threadId?: string;
  readonly cwd?: string;
  readonly wikiPaths: readonly string[];
  readonly wikiBytes: number;
  readonly surface?: "chat" | "cli" | "editor" | "review" | "background";
}

export interface ContextTelemetryRecord {
  readonly ts: string;
  readonly ownerId: string;
  readonly role: string;
  readonly threadId?: string;
  readonly scope: string;
  readonly cwd?: string;
  readonly wikiPaths: readonly string[];
  readonly pactBytes: number;
  readonly wikiBytes: number;
  readonly hit: boolean;
  readonly policyCommit: string;
}

export interface PactStatusSnapshot {
  readonly mode: PactMode;
  readonly available: boolean;
  readonly engine?: Exclude<PactEngine, "auto">;
  readonly binaryPath?: string;
  readonly configDir: string;
  readonly dbPath: string;
  readonly modulePath?: string;
  readonly error?: string;
  readonly notify?: {
    readonly count: number;
    readonly lastReason?: string;
  };
  readonly trustBoard?: BloodTrustBoardSummary;
  readonly policy: {
    readonly commit: string;
    readonly scopes: readonly string[];
    readonly fileCount: number;
    readonly lint: {
      readonly ok: boolean;
      readonly errorCount: number;
      readonly warningCount: number;
    };
  } | null;
  readonly receipts: {
    readonly total: number;
    readonly allow: number;
    readonly ask: number;
    readonly forbid: number;
    readonly shadow: number;
    readonly nagRatePct: number;
    readonly recentCaught: readonly {
      readonly receiptId: string;
      readonly ts: string;
      readonly scope: string;
      readonly actionName: string;
      readonly effect: string;
      readonly posture: string;
      readonly actorId: string;
      readonly matchedRuleIds: readonly string[];
      readonly targetSummary: string;
      readonly notify?: boolean;
      readonly notifyReason?: string;
    }[];
  };
  readonly friction: {
    readonly threshold: number;
    readonly totalAnalyzedRules: number;
    readonly flaggedCount: number;
    readonly candidates: readonly {
      readonly ruleId: string;
      readonly scope: string;
      readonly actionPat: string;
      readonly askCount: number;
      readonly consecutiveApprovals: number;
      readonly rejections: number;
      readonly undoCount: number;
      readonly approvalRate: number;
      readonly flagged: boolean;
      readonly draftRule?: string;
    }[];
  };
  readonly unboltProposals: readonly PactUnboltProposal[];
  readonly context: {
    readonly threadsObserved: number;
    readonly hitRatePct: number;
    readonly avgPactBytes: number;
    readonly avgWikiBytes: number;
    readonly avgByteReductionPct: number;
  };
}

export interface PactAdapterOptions {
  readonly getSettings: () => Partial<PactSettings> | undefined;
  readonly evalBudgetMs?: number;
  readonly warn?: (message: string) => void;
  readonly inboxBridge?: PactUnboltInboxBridge;
  readonly unboltThreshold?: number;
  readonly unboltCheckIntervalMs?: number;
}

const BLOOD_STORE_DIR = "blood-store";
const EVIDENCE_FILE = "evidence.json";

function mergeCheckResult(target: Record<string, boolean>, name: string, passed: boolean): void {
  if (!name.trim()) return;
  const prev = target[name];
  // Never let a passing entry overwrite a failure recorded for the same check name.
  target[name] = prev === false ? false : passed;
}

export interface EvidenceReadOptions {
  readonly baseTree?: string;
  readonly repoRoot?: string;
  readonly nowIso?: string;
  readonly strict?: boolean;
}

export interface EvidenceReadResult {
  readonly checks: Record<string, boolean>;
  readonly reviewerPassed: boolean;
  readonly reviewerFailed: boolean;
}

export function normalizeRegistryDigest(digest: string): string {
  const d = digest.trim().toLowerCase();
  if (!d) return "";
  const hex = d.startsWith("sha256:") ? d.slice(7) : d;
  if (hex.length !== 64 || !/^[0-9a-f]{64}$/.test(hex)) return "";
  return `sha256:${hex}`;
}

export function computeRegistryDigest(rawText: string): string {
  const hex = crypto.createHash("sha256").update(rawText, "utf8").digest("hex");
  return `sha256:${hex}`;
}

function isRegistryCommittedClean(repoRoot: string): boolean {
  try {
    execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "HEAD"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    execFileSync("git", ["-C", repoRoot, "cat-file", "-e", "HEAD:pact.checks.json"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    execFileSync("git", ["-C", repoRoot, "diff", "--quiet", "HEAD", "--", "pact.checks.json"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    return true;
  } catch {
    return false;
  }
}

function evaluateHumanApprovalForDigest(
  records: readonly Record<string, unknown>[],
  wantRepo: string,
  wantDigest: string,
  nowMs: number,
): { readonly approved: boolean; readonly revoked: boolean } {
  let approved = false;
  let revoked = false;
  for (const rec of records) {
    if (rec["kind"] !== "human_approval") continue;
    const recRepo = recordRepoRoot(rec);
    if (!recRepo || path.resolve(recRepo) !== wantRepo) continue;
    const recDigest = recordRegistryDigest(rec);
    if (recDigest !== wantDigest) continue;
    if (isEvidenceRecordExpired(rec, nowMs)) continue;
    if (rec["passed"] === false) {
      revoked = true;
      approved = false;
    } else if (rec["passed"] === true && !revoked) {
      approved = true;
    }
  }
  return { approved, revoked };
}

function recordTreeSha(rec: Readonly<Record<string, unknown>>): string | undefined {
  return (
    (typeof rec["tree_sha"] === "string" && rec["tree_sha"]) ||
    (typeof rec["candidateTree"] === "string" && rec["candidateTree"]) ||
    (typeof rec["treeSha"] === "string" && rec["treeSha"]) ||
    (typeof rec["artifactTree"] === "string" && rec["artifactTree"]) ||
    (typeof rec["tree"] === "string" && rec["tree"]) ||
    undefined
  );
}

function recordBaseTreeSha(rec: Readonly<Record<string, unknown>>): string | undefined {
  return (
    (typeof rec["base_tree_sha"] === "string" && rec["base_tree_sha"]) ||
    (typeof rec["baseTree"] === "string" && rec["baseTree"]) ||
    undefined
  );
}

function recordRepoRoot(rec: Readonly<Record<string, unknown>>): string | undefined {
  return (
    (typeof rec["repo"] === "string" && rec["repo"]) ||
    (typeof rec["repo_root"] === "string" && rec["repo_root"]) ||
    (typeof rec["repoRoot"] === "string" && rec["repoRoot"]) ||
    undefined
  );
}

function recordRegistryDigest(rec: Readonly<Record<string, unknown>>): string {
  if (typeof rec["registry_digest"] === "string") {
    return normalizeRegistryDigest(rec["registry_digest"]);
  }
  if (typeof rec["registryDigest"] === "string") {
    return normalizeRegistryDigest(rec["registryDigest"]);
  }
  return "";
}

function isEvidenceRecordExpired(rec: Readonly<Record<string, unknown>>, nowMs: number): boolean {
  const meta =
    rec["meta"] && typeof rec["meta"] === "object" && !Array.isArray(rec["meta"])
      ? (rec["meta"] as Record<string, unknown>)
      : undefined;
  const rawExp =
    (typeof meta?.["expires_at"] === "string" && meta["expires_at"]) ||
    (typeof rec["expires_at"] === "string" && rec["expires_at"]) ||
    (typeof rec["expiresAt"] === "string" && rec["expiresAt"]) ||
    "";
  if (!rawExp.trim()) return false;
  const expMs = Date.parse(rawExp.trim());
  if (!Number.isFinite(expMs)) return true;
  return expMs <= nowMs;
}

/**
 * Reads tree-SHA-bound check and review attestations from Pact's state directory
 * (`<stateDir>/blood-store/evidence.json` and `<stateDir>/evidence.json`).
 * Supports native `blood-pact` snake_case fields (`tree_sha`, `base_tree_sha`, `repo`,
 * `registry_digest`, `meta.expires_at`), rejects expired or mismatched repo/base-tree entries,
 * and ensures any failing record overrides passing records for the same key.
 *
 * When `opts.strict` is `true` (used in `enforce` mode):
 * - Rejects legacy `{ [treeSha]: ... }` bucket objects that bypass repo/expiry/digest checks.
 * - Rejects records missing `repo`/`repo_root` when a repo root is expected.
 * - Requires passing `check` records to carry a valid `registry_digest` matching the repo's
 *   `pact.checks.json` (when present) and approved via clean HEAD commit or non-expired
 *   `human_approval` with no revocation.
 */
export function readEvidenceChecksForTree(
  stateDir: string,
  candidateTree: string | undefined,
  warn?: (message: string) => void,
  opts?: EvidenceReadOptions,
): EvidenceReadResult {
  const checks: Record<string, boolean> = {};
  let reviewerPassed = false;
  let reviewerFailed = false;
  if (!candidateTree || !stateDir.trim()) {
    return { checks, reviewerPassed, reviewerFailed };
  }
  const strict = opts?.strict === true;
  const nowMs =
    opts?.nowIso && Number.isFinite(Date.parse(opts.nowIso)) ? Date.parse(opts.nowIso) : Date.now();
  const wantRepo = opts?.repoRoot ? path.resolve(opts.repoRoot) : undefined;
  const wantBaseTree = opts?.baseTree?.trim() || undefined;
  const candidateFiles = [
    path.join(stateDir, BLOOD_STORE_DIR, EVIDENCE_FILE),
    path.join(stateDir, EVIDENCE_FILE),
  ];

  // Collect all canonical array/list records first so `human_approval` records can be
  // evaluated consistently across all loaded evidence files.
  const allRecords: Record<string, unknown>[] = [];
  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
      warn?.(
        `[pact] failed reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          allRecords.push(item as Record<string, unknown>);
        }
      }
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const list = obj["records"] ?? obj["entries"] ?? obj["checks"];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            allRecords.push(item as Record<string, unknown>);
          }
        }
      } else if (!strict && obj[candidateTree] && typeof obj[candidateTree] === "object") {
        const bucket = obj[candidateTree] as Record<string, unknown>;
        for (const [name, value] of Object.entries(bucket)) {
          if (typeof value === "boolean") {
            mergeCheckResult(checks, name, value);
          } else if (value && typeof value === "object" && !Array.isArray(value)) {
            const entry = value as Record<string, unknown>;
            if (typeof entry["passed"] === "boolean")
              mergeCheckResult(checks, name, entry["passed"]);
          }
        }
      }
    }
  }

  let registryFileDigest: string | undefined;
  let registryCleanCommitted = false;
  if (strict && wantRepo) {
    const registryPath = path.join(wantRepo, "pact.checks.json");
    if (fs.existsSync(registryPath)) {
      try {
        registryFileDigest = computeRegistryDigest(fs.readFileSync(registryPath, "utf8"));
        registryCleanCommitted = isRegistryCommittedClean(wantRepo);
      } catch (err) {
        warn?.(
          `[pact] failed reading ${registryPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const approvalCache = new Map<string, boolean>();
  const isDigestApproved = (digest: string): boolean => {
    // Match blood-pact checks.blood: require a loaded pact.checks.json registry
    // digest matching the check record before honoring any commit or human approval.
    if (!digest || !wantRepo || !registryFileDigest || digest !== registryFileDigest) {
      return false;
    }
    const hit = approvalCache.get(digest);
    if (hit !== undefined) return hit;
    const human = evaluateHumanApprovalForDigest(allRecords, wantRepo, digest, nowMs);
    if (human.revoked) {
      approvalCache.set(digest, false);
      return false;
    }
    const ok = registryCleanCommitted ? true : human.approved;
    approvalCache.set(digest, ok);
    return ok;
  };

  for (const rec of allRecords) {
    if (recordTreeSha(rec) !== candidateTree) continue;
    if (isEvidenceRecordExpired(rec, nowMs)) continue;
    const recRepo = recordRepoRoot(rec);
    if (wantRepo) {
      if (!recRepo) {
        if (strict) continue;
      } else if (path.resolve(recRepo) !== wantRepo) {
        continue;
      }
    } else if (strict && !recRepo) {
      continue;
    }
    const kind = typeof rec["kind"] === "string" ? rec["kind"] : "check";
    if (kind === "check") {
      const name = typeof rec["name"] === "string" ? rec["name"] : "";
      if (typeof rec["passed"] !== "boolean") continue;
      if (rec["passed"] === false) {
        mergeCheckResult(checks, name, false);
      } else if (!strict || isDigestApproved(recordRegistryDigest(rec))) {
        mergeCheckResult(checks, name, true);
      }
    } else if (kind === "review") {
      const recBase = recordBaseTreeSha(rec);
      if (wantBaseTree && recBase !== wantBaseTree) continue;
      if (strict && !recBase) continue;
      if (rec["passed"] === false) {
        reviewerFailed = true;
        reviewerPassed = false;
      } else if (rec["passed"] === true && !reviewerFailed) {
        reviewerPassed = true;
      }
    }
  }
  return { checks, reviewerPassed, reviewerFailed };
}

function buildLandAttestations(
  stateDir: string,
  event: PactToolObservation,
  warn: (message: string) => void,
  strict = false,
): Record<string, unknown> {
  const checks: Record<string, boolean> = {};
  const provided = event.attestations;
  if (provided?.checks) {
    for (const [name, passed] of Object.entries(provided.checks)) {
      if (typeof passed === "boolean") mergeCheckResult(checks, name, passed);
    }
  }
  const candidateTree = event.candidateTree ?? provided?.candidateTree;
  const baseTree = event.baseTree ?? provided?.baseTree;
  const evidence = readEvidenceChecksForTree(stateDir, candidateTree, warn, {
    ...(baseTree ? { baseTree } : {}),
    ...(event.cwd ? { repoRoot: path.resolve(event.cwd) } : {}),
    ...(strict ? { strict: true } : {}),
  });
  for (const [name, passed] of Object.entries(evidence.checks)) {
    mergeCheckResult(checks, name, passed);
  }
  const reviewerPassed = evidence.reviewerFailed
    ? false
    : provided?.reviewer_passed === true ||
      provided?.reviewerPassed === true ||
      evidence.reviewerPassed;
  const checkNames = Object.keys(checks);
  const checksPassed = checkNames.length > 0 && checkNames.every((name) => checks[name] === true);
  return {
    checks,
    checks_passed: checksPassed,
    reviewer_passed: reviewerPassed,
    ...(evidence.reviewerFailed ? { reviewer_failed: true } : {}),
    ...(provided?.humanOverride ? { human_override: true } : {}),
    ...(baseTree ? { base_tree: baseTree } : {}),
    ...(candidateTree ? { candidate_tree: candidateTree } : {}),
  };
}

function walkPolicyFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  const stat = fs.statSync(dir);
  if (stat.isFile()) {
    if (dir.endsWith(".policy")) out.push(dir);
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    walkPolicyFiles(path.join(dir, entry.name), out);
  }
}

function discoverPolicyFiles(configDir: string): {
  readonly files: readonly string[];
  readonly signature: string;
} {
  const found: string[] = [];
  walkPolicyFiles(configDir, found);
  const rank = (base: string): number => {
    if (base === "global.policy") return 0;
    if (base === "local.policy") return 2;
    return 1;
  };
  found.sort((a, b) => {
    const diff = rank(path.basename(a)) - rank(path.basename(b));
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const sigParts: string[] = [];
  for (const file of found) {
    const st = fs.statSync(file);
    sigParts.push(`${file}:${st.mtimeMs}:${st.size}`);
  }
  return { files: found, signature: sigParts.join("|") };
}

async function withBudget<T>(promise: Promise<T>, budgetMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Pact budget exceeded (${budgetMs}ms) in ${label}`)),
          budgetMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function formatBloodBlockReason(
  decision: {
    readonly effect: string;
    readonly lintErrorCode?: string;
    readonly missingRequirements: readonly string[];
    readonly matchedRules: readonly {
      readonly ruleId: string;
      readonly scope: string;
      readonly effect: string;
      readonly because?: string;
    }[];
  },
  action: string,
): string | undefined {
  if (decision.effect === "allow") return undefined;
  if (decision.lintErrorCode === "policy_invalid") {
    return "Pact policy invalid: lint failed in enforce mode.";
  }
  if (decision.effect === "require_failed") {
    const reqs =
      decision.missingRequirements.length > 0
        ? decision.missingRequirements.join(", ")
        : "an unmet requirement";
    return `Pact policy requires ${reqs} for ${action}.`;
  }
  const exact = decision.matchedRules.find((r) => r.effect === decision.effect && r.because);
  if (exact?.because) return `Pact policy (${exact.scope}): ${exact.because}`;
  const nonCatchall = decision.matchedRules.find(
    (r) => r.effect !== "allow" && r.ruleId !== "global-ask-unknown-external" && r.because,
  );
  if (nonCatchall?.because) return `Pact policy (${nonCatchall.scope}): ${nonCatchall.because}`;
  if (decision.effect === "forbid") return `Pact policy forbids ${action}.`;
  if (decision.effect === "ask") return `Pact policy asks for approval before ${action}.`;
  return undefined;
}

export interface PactEnforceEvalResult {
  readonly observed: boolean;
  readonly effect?: string;
  readonly allowExecution?: boolean;
  readonly missingRequirements?: readonly string[];
  readonly matchedRules?: readonly {
    readonly ruleId: string;
    readonly scope: string;
    readonly effect: string;
    readonly because?: string;
  }[];
  readonly blockReason?: string;
}

/**
 * Explicit allowlist of safe internal Pitchfork orchestration/bookkeeping actions
 * exempted from catchall/default-posture `ask` (never exempt from explicit `ask`,
 * `sticky ask`, `forbid`, or `require_failed`).
 */
export const INTERNAL_ORCHESTRATION_ACTIONS: ReadonlySet<string> = new Set([
  "tool.update_steps",
  "tool.topics_upsert",
  "tool.topics_close",
  "tool.topics_merge",
  "tool.inbox_resolve",
  "tool.thread_discard",
  "agent.steer",
  "agent.send",
]);

export interface PactEnforceEvidenceContext {
  readonly action: string;
  readonly hasProvenance?: boolean;
  readonly reviewerPassed?: boolean;
  readonly reviewerFailed?: boolean;
  readonly isIndependentReviewerLanding?: boolean;
  readonly humanOverride?: boolean;
  readonly checks?: Readonly<Record<string, boolean>>;
}

function isRequirementSatisfiedLocally(req: string, ctx: PactEnforceEvidenceContext): boolean {
  if (ctx.humanOverride === true) return true;
  if (req === "provenance") return ctx.hasProvenance === true;
  if (req === "reviewer") {
    if (ctx.isIndependentReviewerLanding === true) return true;
    if (ctx.reviewerFailed === true) return false;
    return ctx.reviewerPassed === true;
  }
  const checkMatch = /^check\(["']?([^"')]+)["']?\)$/.exec(req.trim());
  if (checkMatch?.[1]) {
    return ctx.checks?.[checkMatch[1]] === true;
  }
  return false;
}

/**
 * Determines whether an MCP tool call should be rejected in `enforce` mode.
 * Returns a human-readable rejection reason, or `null` to allow execution.
 *
 * - Unavailable/errored evaluations fail closed.
 * - `forbid` always blocks.
 * - `require_failed` blocks unless every missing requirement is verified locally
 *   (and no conflicting failing review/check evidence exists).
 * - `ask` blocks whenever an explicit non-catchall `ask`/`sticky ask` rule matched
 *   (never suppressed by an `allow` rule), or whenever the action is outside the
 *   narrow `INTERNAL_ORCHESTRATION_ACTIONS` allowlist.
 * - Any other decision with `allowExecution === false` fails closed.
 */
export function evaluateEnforceBlockReason(
  result: PactEnforceEvalResult,
  ctx: PactEnforceEvidenceContext,
): string | null {
  if (!result.observed) {
    return (
      result.blockReason ??
      `Pact enforce mode failed closed: policy evaluation unavailable for ${ctx.action}.`
    );
  }
  if (result.effect === "forbid") {
    return result.blockReason ?? `Pact policy forbids ${ctx.action}.`;
  }
  if (result.effect === "require_failed") {
    const missing = result.missingRequirements ?? [];
    if (missing.length > 0 && missing.every((req) => isRequirementSatisfiedLocally(req, ctx))) {
      return null;
    }
    const unmet = missing.filter((req) => !isRequirementSatisfiedLocally(req, ctx));
    if (unmet.length > 0) {
      return `Pact policy requires ${unmet.join(", ")} for ${ctx.action}.`;
    }
    return result.blockReason ?? `Pact policy requirement unmet for ${ctx.action}.`;
  }
  if (result.effect === "ask") {
    const rules = result.matchedRules ?? [];
    const explicitAsk = rules.find(
      (r) => r.effect === "ask" && r.ruleId !== "global-ask-unknown-external",
    );
    if (explicitAsk) {
      return explicitAsk.because
        ? `Pact policy (${explicitAsk.scope}): ${explicitAsk.because}`
        : (result.blockReason ?? `Pact policy asks for approval before ${ctx.action}.`);
    }
    if (INTERNAL_ORCHESTRATION_ACTIONS.has(ctx.action)) {
      return null;
    }
    return result.blockReason ?? `Pact policy asks for approval before ${ctx.action}.`;
  }
  if (result.allowExecution === false) {
    return result.blockReason ?? `Pact policy blocked ${ctx.action}.`;
  }
  return null;
}

export class PactShadowAdapter {
  readonly #getSettings: () => Partial<PactSettings> | undefined;
  readonly #evalBudgetMs: number;
  readonly #bloodEvalBudgetMs: number;
  readonly #warn: (message: string) => void;
  readonly #inboxBridge: PactUnboltInboxBridge | undefined;
  readonly #unboltThreshold: number;
  readonly #unboltCheckIntervalMs: number;
  #module: PactModuleLike | null = null;
  #loadedModulePath: string | undefined;
  #lastFailedModuleKey: string | undefined;
  #lastFailedBinaryKey: string | undefined;
  #lastError: string | undefined;
  #store: PactStoreLike | null = null;
  #storeDbPath: string | undefined;
  #engine: PactEngineLike | null = null;
  #engineKey: string | undefined;
  #policyFileCount = 0;
  #bloodCacheKey: string | undefined;
  #bloodScopes: ReadonlyMap<string, readonly unknown[]> = new Map();
  #bloodPolicyFileCount = 0;
  #bloodCheckCache: { readonly key: string; readonly result: BloodCheckResult } | undefined;
  readonly #recentCallIds = new Set<string>();
  readonly #contextHistory: ContextTelemetryRecord[] = [];
  readonly #enqueuedUnboltVersions = new Map<string, string>();
  #lastUnboltCheckAt = 0;
  #hydratedTelemetryDbPath: string | undefined;
  #pendingTasks = new Set<Promise<void>>();

  constructor(options: PactAdapterOptions) {
    this.#getSettings = options.getSettings;
    this.#evalBudgetMs = options.evalBudgetMs ?? DEFAULT_EVAL_BUDGET_MS;
    this.#bloodEvalBudgetMs = options.evalBudgetMs ?? DEFAULT_BLOOD_EVAL_BUDGET_MS;
    this.#warn = options.warn ?? ((msg) => console.warn(msg));
    this.#inboxBridge = options.inboxBridge;
    this.#unboltThreshold = options.unboltThreshold ?? DEFAULT_UNBOLT_THRESHOLD;
    this.#unboltCheckIntervalMs = options.unboltCheckIntervalMs ?? DEFAULT_UNBOLT_CHECK_INTERVAL_MS;
  }

  getSettings(): ResolvedPactSettings {
    return resolvePactSettings(this.#getSettings());
  }

  buildProviderHookEnv(cwd?: string, wikiPaths?: readonly string[]): Record<string, string> {
    const cfg = this.getSettings();
    if (cfg.mode === "off") return {};
    const bloodBin = this.#resolveBloodBinary(cfg);
    let repoScope: string | undefined;
    if (bloodBin && (cwd || (wikiPaths && wikiPaths.length > 0))) {
      const loaded = this.#ensureBloodScopes(cfg.configDir);
      if (loaded) {
        const derived = derivePactScope(loaded.scopes, cwd, wikiPaths);
        if (derived.scope.startsWith("repo:")) repoScope = derived.scope;
      }
    }
    if (cfg.mode === "enforce") {
      // Always propagate mandatory enforce mode so provider adapters fail closed
      // on startup even when the blood-pact binary is missing or non-executable.
      return {
        PITCHFORK_PACT_MODE: "enforce",
        PITCHFORK_PACT_BIN: bloodBin ?? "",
        PITCHFORK_PACT_CONFIG_DIR: cfg.configDir,
        PITCHFORK_PACT_STATE_DIR: cfg.stateDir,
        ...(repoScope ? { PITCHFORK_PACT_SCOPE: repoScope } : {}),
      };
    }
    if (!bloodBin) return {};
    return {
      PITCHFORK_PACT_MODE: cfg.mode,
      PITCHFORK_PACT_BIN: bloodBin,
      PITCHFORK_PACT_CONFIG_DIR: cfg.configDir,
      PITCHFORK_PACT_STATE_DIR: cfg.stateDir,
      ...(repoScope ? { PITCHFORK_PACT_SCOPE: repoScope } : {}),
    };
  }

  /** Wait for any in-flight fire-and-forget observations (useful in tests and shutdown). */
  async flush(): Promise<void> {
    while (this.#pendingTasks.size > 0) {
      await Promise.allSettled(Array.from(this.#pendingTasks));
    }
  }

  observeToolCallFireAndForget(event: PactToolObservation): void {
    const task: Promise<void> = this.observeToolCall(event)
      .then(() => undefined)
      .catch((err) => {
        this.#warn(
          `[pact] observeToolCall failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    this.#trackTask(task);
  }

  observeContextFireAndForget(params: PactContextObservation): void {
    const task: Promise<void> = this.observeContext(params)
      .then(() => undefined)
      .catch((err) => {
        this.#warn(
          `[pact] observeContext failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    this.#trackTask(task);
  }

  async observeToolCall(event: PactToolObservation): Promise<{
    readonly observed: boolean;
    readonly effect?: string;
    readonly posture?: string;
    readonly receiptId?: string;
    readonly allowExecution?: boolean;
    readonly notify?: boolean;
    readonly notifyReason?: string;
    readonly missingRequirements?: readonly string[];
    readonly matchedRules?: readonly {
      readonly ruleId: string;
      readonly scope: string;
      readonly effect: string;
      readonly because?: string;
    }[];
    readonly blockReason?: string;
  }> {
    const cfg = this.getSettings();
    if (cfg.mode === "off") return { observed: false };
    if (event.callId && !this.#rememberCallId(event.callId)) return { observed: false };
    try {
      const bloodBin = this.#resolveBloodBinary(cfg);
      if (bloodBin) {
        return await this.#observeToolCallBlood(cfg, bloodBin, event);
      }
      if (cfg.engine === "blood-pact") {
        return cfg.mode === "enforce"
          ? {
              observed: false,
              allowExecution: false,
              blockReason:
                this.#lastError ??
                "Pact enforce mode failed closed: blood-pact binary is unavailable.",
            }
          : { observed: false };
      }

      const engine = await this.#ensureEngine(cfg);
      if (!engine) {
        return cfg.mode === "enforce"
          ? {
              observed: false,
              allowExecution: false,
              blockReason:
                this.#lastError ?? "Pact enforce mode failed closed: Pact engine is unavailable.",
            }
          : { observed: false };
      }
      const mapped = mapPitchforkToolToAction(event.tool, event.input, event.cwd);
      const scopeRef = derivePactScope(engine.compiled.scopes, event.cwd, event.wikiPaths);
      const attestations =
        mapped.action === "agent.land" || event.attestations
          ? buildLandAttestations(cfg.stateDir, event, this.#warn, cfg.mode === "enforce")
          : undefined;
      const facts: Record<string, unknown> = {
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.cwd ? { repoRoot: path.resolve(event.cwd) } : {}),
        ...(attestations
          ? {
              checksPassed: attestations["checks_passed"],
              reviewerPassed: attestations["reviewer_passed"],
              ...(attestations["base_tree"] ? { baseTree: attestations["base_tree"] } : {}),
              ...(attestations["candidate_tree"]
                ? { candidateTree: attestations["candidate_tree"] }
                : {}),
              ...(attestations["human_override"] ? { humanOverride: true } : {}),
            }
          : {}),
        ...event.extraFacts,
      };
      const evalOpts = {
        ...(Object.keys(facts).length > 0 ? { facts } : {}),
        ...(attestations ? { attestations } : {}),
        ...(event.cwd ? { cwd: event.cwd, repoRoot: path.resolve(event.cwd) } : {}),
      };
      const decision = await withBudget(
        engine.evaluate(
          {
            action: mapped.action,
            scope: scopeRef,
            actor: {
              id: event.threadId ?? event.ownerId,
              role: event.role,
              harness: "pitchfork",
            },
            ...(mapped.raw ? { raw: mapped.raw } : {}),
            ...(mapped.target ? { target: mapped.target } : {}),
          },
          Object.keys(evalOpts).length > 0 ? evalOpts : undefined,
        ),
        this.#evalBudgetMs,
        `evaluate:${mapped.action}`,
      );
      if (
        this.#inboxBridge &&
        decision.effect === "ask" &&
        Date.now() - this.#lastUnboltCheckAt >= this.#unboltCheckIntervalMs
      ) {
        const checkTask = this.syncUnboltInboxProposals()
          .then(() => undefined)
          .catch((err) => {
            this.#warn(
              `[pact] syncUnboltInboxProposals failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        this.#trackTask(checkTask);
      }
      return {
        observed: true,
        effect: decision.effect,
        posture: decision.posture,
        receiptId: decision.receiptId,
        allowExecution: decision.allowExecution,
      };
    } catch (err) {
      this.#recordError("observeToolCall", err);
      if (cfg.mode === "enforce") {
        const message = err instanceof Error ? err.message : String(err);
        return {
          observed: false,
          allowExecution: false,
          blockReason: `Pact enforce mode failed closed: ${message}`,
        };
      }
      return { observed: false };
    }
  }

  async observeContext(params: PactContextObservation): Promise<ContextTelemetryRecord | null> {
    const cfg = this.getSettings();
    if (cfg.mode === "off") return null;
    try {
      const bloodBin = this.#resolveBloodBinary(cfg);
      if (bloodBin) {
        return await this.#observeContextBlood(cfg, bloodBin, params);
      }
      if (cfg.engine === "blood-pact") {
        return null;
      }

      const engine = await this.#ensureEngine(cfg);
      if (!engine) return null;
      this.#hydrateTelemetryFromDisk(cfg.dbPath);
      const scopeRef = derivePactScope(engine.compiled.scopes, params.cwd, params.wikiPaths);
      const packet = await withBudget(
        engine.context(scopeRef, {
          actor: { id: params.threadId ?? params.ownerId, role: params.role },
          surface: params.surface ?? (params.ownerId === "main" ? "chat" : "background"),
          ...(params.cwd ? { facts: { repoRoot: path.resolve(params.cwd) } } : {}),
        }),
        this.#evalBudgetMs,
        `context:${scopeRef.scope}`,
      );
      const hit =
        packet.factsStatic.length +
          packet.factsDynamic.length +
          packet.prefsStatic.length +
          packet.prefsDynamic.length >
        0;
      const record: ContextTelemetryRecord = {
        ts: new Date().toISOString(),
        ownerId: params.ownerId,
        role: params.role,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        scope: scopeRef.scope,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        wikiPaths: [...params.wikiPaths],
        pactBytes: packet.contextBytes,
        wikiBytes: params.wikiBytes,
        hit,
        policyCommit: packet.policyCommit,
      };
      this.#contextHistory.push(record);
      if (this.#contextHistory.length > MAX_CONTEXT_RECORDS) {
        this.#contextHistory.splice(0, this.#contextHistory.length - MAX_CONTEXT_RECORDS);
      }
      this.#appendTelemetryJsonl(cfg.dbPath, record);
      return record;
    } catch (err) {
      this.#recordError("observeContext", err);
      return null;
    }
  }

  async getStatus(): Promise<PactStatusSnapshot> {
    const cfg = this.getSettings();
    this.#hydrateTelemetryFromDisk(cfg.dbPath);
    const contextSummary = this.#summarizeContext();
    const emptyReceipts = {
      total: 0,
      allow: 0,
      ask: 0,
      forbid: 0,
      shadow: 0,
      nagRatePct: 0,
      recentCaught: [] as PactStatusSnapshot["receipts"]["recentCaught"],
    };
    const emptyFriction = {
      threshold: 3,
      totalAnalyzedRules: 0,
      flaggedCount: 0,
      candidates: [] as PactStatusSnapshot["friction"]["candidates"],
    };

    if (cfg.mode === "off") {
      return {
        mode: cfg.mode,
        available: false,
        configDir: cfg.configDir,
        dbPath: cfg.dbPath,
        ...(cfg.modulePath ? { modulePath: cfg.modulePath } : {}),
        policy: null,
        receipts: emptyReceipts,
        friction: emptyFriction,
        unboltProposals: [],
        context: contextSummary,
      };
    }

    try {
      const bloodBin = this.#resolveBloodBinary(cfg);
      if (bloodBin) {
        return await this.#getStatusBlood(
          cfg,
          bloodBin,
          contextSummary,
          emptyReceipts,
          emptyFriction,
        );
      }
      if (cfg.engine === "blood-pact") {
        return {
          mode: cfg.mode,
          available: false,
          engine: "blood-pact",
          ...(cfg.binaryPath ? { binaryPath: cfg.binaryPath } : {}),
          configDir: cfg.configDir,
          dbPath: cfg.dbPath,
          ...(this.#lastError ? { error: this.#lastError } : {}),
          policy: null,
          receipts: emptyReceipts,
          friction: emptyFriction,
          unboltProposals: [],
          context: contextSummary,
        };
      }

      const engine = await this.#ensureEngine(cfg);
      if (!engine) {
        return {
          mode: cfg.mode,
          available: false,
          engine: "node",
          configDir: cfg.configDir,
          dbPath: cfg.dbPath,
          ...((this.#loadedModulePath ?? cfg.modulePath)
            ? { modulePath: this.#loadedModulePath ?? cfg.modulePath }
            : {}),
          ...(this.#lastError ? { error: this.#lastError } : {}),
          policy: null,
          receipts: emptyReceipts,
          friction: emptyFriction,
          unboltProposals: [],
          context: contextSummary,
        };
      }

      const lint = engine.lint();
      const receipts =
        this.#store?.listReceipts({ limit: MAX_STATUS_RECEIPTS, order: "desc" }) ?? [];
      let allow = 0;
      let ask = 0;
      let forbid = 0;
      let shadow = 0;
      const recentCaught: Array<PactStatusSnapshot["receipts"]["recentCaught"][number]> = [];
      for (const r of receipts) {
        if (r.effect === "allow") allow++;
        else if (r.effect === "ask") ask++;
        else if (r.effect === "forbid" || r.effect === "require_failed") forbid++;
        if (r.effect === "shadow" || r.posture === "shadow") shadow++;
        if (
          recentCaught.length < RECENT_CAUGHT_LIMIT &&
          (r.effect === "forbid" ||
            r.effect === "ask" ||
            r.effect === "require_failed" ||
            r.effect === "shadow")
        ) {
          recentCaught.push({
            receiptId: r.receiptId,
            ts: r.ts,
            scope: r.scope,
            actionName: r.actionName,
            effect: r.effect,
            posture: r.posture,
            actorId: r.actorId,
            matchedRuleIds: [...r.matchedRuleIds],
            targetSummary: summarizePactTarget(r.target),
          });
        }
      }
      const total = receipts.length;
      const nagRatePct = total > 0 ? Math.round((ask / total) * 1000) / 10 : 0;

      let friction: PactStatusSnapshot["friction"] = emptyFriction;
      try {
        const report = await withBudget(
          engine.analyzeFriction({ threshold: 3 }),
          this.#evalBudgetMs * 4,
          "analyzeFriction",
        );
        const sorted = [...report.items].sort((a, b) => {
          if (a.flagged !== b.flagged) return a.flagged ? -1 : 1;
          return b.askCount - a.askCount;
        });
        friction = {
          threshold: report.threshold,
          totalAnalyzedRules: report.totalAnalyzedRules,
          flaggedCount: report.flaggedCount,
          candidates: sorted.slice(0, FRICTION_CANDIDATE_LIMIT).map((item) => ({
            ruleId: item.ruleId,
            scope: item.scope,
            actionPat: item.actionPat,
            askCount: item.askCount,
            consecutiveApprovals: item.consecutiveApprovals,
            rejections: item.rejections,
            undoCount: item.undoCount,
            approvalRate: item.approvalRate,
            flagged: item.flagged,
            ...(item.draftRule ? { draftRule: item.draftRule } : {}),
          })),
        };
      } catch (err) {
        this.#recordError("analyzeFriction", err);
      }

      const unboltProposals = await this.#readUnboltProposals(engine, receipts);

      return {
        mode: cfg.mode,
        available: true,
        engine: "node",
        configDir: cfg.configDir,
        dbPath: cfg.dbPath,
        ...(this.#loadedModulePath ? { modulePath: this.#loadedModulePath } : {}),
        policy: {
          commit: engine.compiled.policyCommit,
          scopes: [...engine.compiled.scopes.keys()].sort(),
          fileCount: this.#policyFileCount,
          lint: {
            ok: lint.ok,
            errorCount: lint.errors.length,
            warningCount: lint.warnings.length,
          },
        },
        receipts: { total, allow, ask, forbid, shadow, nagRatePct, recentCaught },
        friction,
        unboltProposals,
        context: contextSummary,
      };
    } catch (err) {
      this.#recordError("getStatus", err);
      return {
        mode: cfg.mode,
        available: false,
        configDir: cfg.configDir,
        dbPath: cfg.dbPath,
        ...(this.#lastError ? { error: this.#lastError } : {}),
        policy: null,
        receipts: emptyReceipts,
        friction: emptyFriction,
        unboltProposals: [],
        context: contextSummary,
      };
    }
  }

  /**
   * Checks eligible rep-driven unbolt graduation candidates and enqueues
   * deduplicated Pitchfork Inbox cards via the configured `inboxBridge`.
   * Safe to call repeatedly: active cards are never duplicated, and
   * dismissed/resolved cards stay quiet until the streak advances meaningfully.
   */
  async syncUnboltInboxProposals(): Promise<{
    readonly checked: number;
    readonly enqueued: number;
  }> {
    const cfg = this.getSettings();
    if (cfg.mode === "off" || !this.#inboxBridge) {
      return { checked: 0, enqueued: 0 };
    }
    this.#lastUnboltCheckAt = Date.now();
    try {
      const bloodBin = this.#resolveBloodBinary(cfg);
      let proposals: PactUnboltProposal[];
      if (bloodBin) {
        const bloodStoreDir = resolveBloodStoreDir(cfg.stateDir);
        const receipts = readBloodReceipts(bloodStoreDir, MAX_STATUS_RECEIPTS, this.#warn);
        proposals = await this.#readBloodUnboltProposals(cfg, bloodBin, bloodStoreDir, receipts);
      } else {
        if (cfg.engine === "blood-pact") return { checked: 0, enqueued: 0 };
        const engine = await this.#ensureEngine(cfg);
        if (!engine) return { checked: 0, enqueued: 0 };
        const receipts =
          this.#store?.listReceipts({ limit: MAX_STATUS_RECEIPTS, order: "desc" }) ?? [];
        proposals = await this.#readUnboltProposals(engine, receipts);
      }
      let enqueued = 0;
      for (const proposal of proposals) {
        const key = unboltProposalKey(proposal);
        const sourceId = buildUnboltInboxSourceId(proposal);
        const existing = this.#inboxBridge.findExisting(UNBOLT_INBOX_SOURCE_KIND, sourceId);
        const action = resolveUnboltInboxAction(proposal, existing);
        if (!action.enqueue) continue;
        if (!existing && this.#enqueuedUnboltVersions.get(key) === action.sourceVersion) continue;
        this.#inboxBridge.enqueue(buildUnboltInboxItem(proposal, action.sourceVersion));
        this.#enqueuedUnboltVersions.set(key, action.sourceVersion);
        enqueued += 1;
      }
      if (enqueued > 0) this.#inboxBridge.onChanged?.();
      return { checked: proposals.length, enqueued };
    } catch (err) {
      this.#recordError("syncUnboltInboxProposals", err);
      return { checked: 0, enqueued: 0 };
    }
  }

  async #readUnboltProposals(
    engine: PactEngineLike,
    receipts: readonly PactReceiptLike[],
  ): Promise<PactUnboltProposal[]> {
    const opts = { threshold: this.#unboltThreshold };
    const candidates: Array<{ readonly label: string; readonly call: () => unknown }> = [];
    const engineTrustProposals = engine.trustProposals;
    const engineListTrustProposals = engine.listTrustProposals;
    const engineUnboltProposals = engine.unboltProposals;
    if (typeof engineTrustProposals === "function") {
      candidates.push({
        label: "engine.trustProposals",
        call: () => engineTrustProposals.call(engine, opts),
      });
    } else if (typeof engineListTrustProposals === "function") {
      candidates.push({
        label: "engine.listTrustProposals",
        call: () => engineListTrustProposals.call(engine, opts),
      });
    } else if (typeof engineUnboltProposals === "function") {
      candidates.push({
        label: "engine.unboltProposals",
        call: () => engineUnboltProposals.call(engine, opts),
      });
    }
    const store = this.#store;
    if (store) {
      const storeListTrustProposals = store.listTrustProposals;
      const storeGetTrustProposals = store.getTrustProposals;
      if (typeof storeListTrustProposals === "function") {
        candidates.push({
          label: "store.listTrustProposals",
          call: () => storeListTrustProposals.call(store, opts),
        });
      } else if (typeof storeGetTrustProposals === "function") {
        candidates.push({
          label: "store.getTrustProposals",
          call: () => storeGetTrustProposals.call(store, opts),
        });
      }
    }

    for (const candidate of candidates) {
      try {
        const raw = await withBudget(
          Promise.resolve(candidate.call()),
          this.#evalBudgetMs * 2,
          candidate.label,
        );
        if (Array.isArray(raw)) {
          return normalizePactUnboltProposals(raw, this.#unboltThreshold);
        }
      } catch (err) {
        this.#recordError(candidate.label, err);
      }
    }

    return computeUnboltProposalsFromReceipts(receipts, this.#unboltThreshold);
  }

  close(): void {
    if (this.#store) {
      try {
        this.#store.close();
      } catch (err) {
        this.#warn(
          `[pact] store.close failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.#store = null;
      this.#storeDbPath = undefined;
    }
    this.#engine = null;
    this.#engineKey = undefined;
  }

  #trackTask(task: Promise<void>): void {
    this.#pendingTasks.add(task);
    void task.finally(() => {
      this.#pendingTasks.delete(task);
    });
  }

  #rememberCallId(callId: string): boolean {
    if (this.#recentCallIds.has(callId)) return false;
    this.#recentCallIds.add(callId);
    if (this.#recentCallIds.size > MAX_RECENT_CALL_IDS) {
      const oldest = this.#recentCallIds.values().next().value;
      if (oldest !== undefined) this.#recentCallIds.delete(oldest);
    }
    return true;
  }

  #recordError(op: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.#lastError = message;
    this.#warn(`[pact] ${op} failed: ${message}`);
  }

  #resolveBloodBinary(cfg: ResolvedPactSettings): string | null {
    if (cfg.engine === "node") return null;
    const found = findBloodPactBinary(cfg.binaryPath);
    if (found) {
      this.#lastFailedBinaryKey = undefined;
      return found;
    }
    if (cfg.engine === "blood-pact") {
      const candidates = resolveCandidateBinaryPaths(cfg.binaryPath);
      const cacheKey = candidates.join("|");
      const message = `blood-pact binary not found (checked: ${candidates.join(", ")})`;
      this.#lastError = message;
      if (this.#lastFailedBinaryKey !== cacheKey) {
        this.#lastFailedBinaryKey = cacheKey;
        this.#warn(`[pact] ${message}`);
      }
    }
    return null;
  }

  #ensureBloodScopes(configDir: string): {
    readonly files: readonly string[];
    readonly signature: string;
    readonly scopes: ReadonlyMap<string, readonly unknown[]>;
  } | null {
    const { files, signature } = discoverPolicyFiles(configDir);
    if (files.length === 0) {
      this.#lastError = `No .policy files found in ${configDir}`;
      return null;
    }
    const key = `${configDir}::${signature}`;
    if (this.#bloodCacheKey !== key) {
      this.#bloodCacheKey = key;
      this.#bloodScopes = extractScopesFromPolicyFiles(files, this.#warn);
      this.#bloodPolicyFileCount = files.length;
    }
    return { files, signature, scopes: this.#bloodScopes };
  }

  async #observeToolCallBlood(
    cfg: ResolvedPactSettings,
    binaryPath: string,
    event: PactToolObservation,
  ): Promise<{
    readonly observed: boolean;
    readonly effect?: string;
    readonly posture?: string;
    readonly receiptId?: string;
    readonly allowExecution?: boolean;
    readonly notify?: boolean;
    readonly notifyReason?: string;
    readonly missingRequirements?: readonly string[];
    readonly matchedRules?: readonly {
      readonly ruleId: string;
      readonly scope: string;
      readonly effect: string;
      readonly because?: string;
    }[];
    readonly blockReason?: string;
  }> {
    const loaded = this.#ensureBloodScopes(cfg.configDir);
    if (!loaded) {
      return cfg.mode === "enforce"
        ? {
            observed: false,
            allowExecution: false,
            blockReason:
              this.#lastError ?? "Pact enforce mode failed closed: policy scopes unavailable.",
          }
        : { observed: false };
    }
    const mapped = mapPitchforkToolToAction(event.tool, event.input, event.cwd);
    const scopeRef = derivePactScope(loaded.scopes, event.cwd, event.wikiPaths);
    const attestations =
      mapped.action === "agent.land" || event.attestations
        ? buildLandAttestations(cfg.stateDir, event, this.#warn, cfg.mode === "enforce")
        : undefined;
    const facts: Record<string, unknown> = {
      ...(event.threadId ? { threadId: event.threadId } : {}),
      ...(event.cwd ? { repoRoot: path.resolve(event.cwd) } : {}),
      ...(attestations
        ? {
            checksPassed: attestations["checks_passed"],
            reviewerPassed: attestations["reviewer_passed"],
            ...(attestations["base_tree"] ? { baseTree: attestations["base_tree"] } : {}),
            ...(attestations["candidate_tree"]
              ? { candidateTree: attestations["candidate_tree"] }
              : {}),
            ...(attestations["human_override"] ? { humanOverride: true } : {}),
          }
        : {}),
      ...event.extraFacts,
    };
    const rawTier =
      typeof event.extraFacts?.["actorTier"] === "string"
        ? event.extraFacts["actorTier"]
        : typeof event.extraFacts?.["tier"] === "string"
          ? event.extraFacts["tier"]
          : undefined;
    const decision = await runBloodPactEval({
      binaryPath,
      configDir: cfg.configDir,
      scope: scopeRef.scope,
      action: mapped.action,
      ...(mapped.raw || mapped.target
        ? { raw: { ...(mapped.raw ?? {}), ...(mapped.target ?? {}) } }
        : {}),
      ...(Object.keys(facts).length > 0 ? { facts } : {}),
      ...(event.cwd ? { cwd: event.cwd, repoRoot: path.resolve(event.cwd) } : {}),
      ...(rawTier ? { tier: rawTier } : {}),
      timeoutMs: this.#bloodEvalBudgetMs,
    });
    this.#lastError = undefined;

    const bloodStoreDir = resolveBloodStoreDir(cfg.stateDir);
    let receiptId: string | undefined;
    try {
      receiptId = await appendBloodReceipt({
        bloodStoreDir,
        scope: scopeRef.scope,
        ...(scopeRef.extraScopes ? { extraScopes: scopeRef.extraScopes } : {}),
        actorId: event.threadId ?? event.ownerId,
        actorRole: event.role,
        actionName: mapped.action,
        target: { ...(mapped.raw ?? {}), ...(mapped.target ?? {}) },
        facts,
        decision,
        warn: this.#warn,
      });
    } catch (err) {
      this.#warn(
        `[pact] appendBloodReceipt failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (
      this.#inboxBridge &&
      decision.effect === "ask" &&
      Date.now() - this.#lastUnboltCheckAt >= this.#unboltCheckIntervalMs
    ) {
      const checkTask = this.syncUnboltInboxProposals()
        .then(() => undefined)
        .catch((err) => {
          this.#warn(
            `[pact] syncUnboltInboxProposals failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      this.#trackTask(checkTask);
    }

    const blockReason = formatBloodBlockReason(decision, mapped.action);
    return {
      observed: true,
      effect: decision.effect,
      posture: decision.posture,
      allowExecution: decision.allowExecution,
      ...(receiptId ? { receiptId } : {}),
      ...(decision.notify ? { notify: true } : {}),
      ...(decision.notify && decision.notifyReason ? { notifyReason: decision.notifyReason } : {}),
      ...(decision.missingRequirements.length > 0
        ? { missingRequirements: decision.missingRequirements }
        : {}),
      ...(decision.matchedRules.length > 0
        ? {
            matchedRules: decision.matchedRules.map((mr) => ({
              ruleId: mr.ruleId,
              scope: mr.scope,
              effect: mr.effect,
              ...(mr.because ? { because: mr.because } : {}),
            })),
          }
        : {}),
      ...(blockReason ? { blockReason } : {}),
    };
  }

  async #observeContextBlood(
    cfg: ResolvedPactSettings,
    binaryPath: string,
    params: PactContextObservation,
  ): Promise<ContextTelemetryRecord | null> {
    const loaded = this.#ensureBloodScopes(cfg.configDir);
    if (!loaded) return null;
    this.#hydrateTelemetryFromDisk(cfg.dbPath);
    const scopeRef = derivePactScope(loaded.scopes, params.cwd, params.wikiPaths);
    const packet = await runBloodPactContext({
      binaryPath,
      configDir: cfg.configDir,
      scope: scopeRef.scope,
      surface: params.surface ?? (params.ownerId === "main" ? "chat" : "background"),
      ...(params.cwd ? { facts: { repoRoot: path.resolve(params.cwd) } } : {}),
      timeoutMs: this.#bloodEvalBudgetMs,
    });
    const hit = Object.keys(packet.facts).length + Object.keys(packet.prefs).length > 0;
    const record: ContextTelemetryRecord = {
      ts: new Date().toISOString(),
      ownerId: params.ownerId,
      role: params.role,
      ...(params.threadId ? { threadId: params.threadId } : {}),
      scope: scopeRef.scope,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      wikiPaths: [...params.wikiPaths],
      pactBytes: packet.contextBytes,
      wikiBytes: params.wikiBytes,
      hit,
      policyCommit: packet.policyCommit,
    };
    this.#contextHistory.push(record);
    if (this.#contextHistory.length > MAX_CONTEXT_RECORDS) {
      this.#contextHistory.splice(0, this.#contextHistory.length - MAX_CONTEXT_RECORDS);
    }
    this.#appendTelemetryJsonl(cfg.dbPath, record);
    return record;
  }

  async #readBloodUnboltProposals(
    cfg: ResolvedPactSettings,
    binaryPath: string,
    bloodStoreDir: string,
    receipts: readonly PactReceiptForUnbolt[],
  ): Promise<PactUnboltProposal[]> {
    try {
      const raw = await runBloodPactTrustProposals({
        binaryPath,
        configDir: cfg.configDir,
        bloodStoreDir,
        threshold: this.#unboltThreshold,
        timeoutMs: Math.max(this.#bloodEvalBudgetMs * 4, 2_000),
      });
      return normalizePactUnboltProposals(raw, this.#unboltThreshold);
    } catch (err) {
      this.#recordError("blood-pact.trust.proposals", err);
      return computeUnboltProposalsFromReceipts(receipts, this.#unboltThreshold);
    }
  }

  async #getStatusBlood(
    cfg: ResolvedPactSettings,
    binaryPath: string,
    contextSummary: PactStatusSnapshot["context"],
    emptyReceipts: PactStatusSnapshot["receipts"],
    emptyFriction: PactStatusSnapshot["friction"],
  ): Promise<PactStatusSnapshot> {
    const loaded = this.#ensureBloodScopes(cfg.configDir);
    if (!loaded) {
      return {
        mode: cfg.mode,
        available: false,
        engine: "blood-pact",
        binaryPath,
        configDir: cfg.configDir,
        dbPath: cfg.dbPath,
        ...(this.#lastError ? { error: this.#lastError } : {}),
        policy: null,
        receipts: emptyReceipts,
        friction: emptyFriction,
        unboltProposals: [],
        context: contextSummary,
      };
    }

    const checkKey = `${binaryPath}::${cfg.configDir}::${loaded.signature}`;
    let checkResult =
      this.#bloodCheckCache?.key === checkKey ? this.#bloodCheckCache.result : undefined;
    if (!checkResult) {
      checkResult = await runBloodPactCheck({
        binaryPath,
        configDir: cfg.configDir,
        timeoutMs: Math.max(this.#bloodEvalBudgetMs * 4, 2_000),
      });
      this.#bloodCheckCache = { key: checkKey, result: checkResult };
    }

    const bloodStoreDir = resolveBloodStoreDir(cfg.stateDir);
    const receipts = readBloodReceipts(bloodStoreDir, MAX_STATUS_RECEIPTS, this.#warn);
    let allow = 0;
    let ask = 0;
    let forbid = 0;
    let shadow = 0;
    let notifyCount = 0;
    let lastNotifyReason: string | undefined;
    const recentCaught: Array<PactStatusSnapshot["receipts"]["recentCaught"][number]> = [];
    for (const r of receipts) {
      if (r.effect === "allow") allow++;
      else if (r.effect === "ask") ask++;
      else if (r.effect === "forbid" || r.effect === "require_failed") forbid++;
      if (r.effect === "shadow" || r.posture === "shadow") shadow++;
      if (r.notify) {
        notifyCount++;
        if (!lastNotifyReason && r.notifyReason) lastNotifyReason = r.notifyReason;
      }
      if (
        recentCaught.length < RECENT_CAUGHT_LIMIT &&
        (r.effect === "forbid" ||
          r.effect === "ask" ||
          r.effect === "require_failed" ||
          r.effect === "shadow" ||
          r.notify === true)
      ) {
        recentCaught.push({
          receiptId: r.receiptId,
          ts: r.ts,
          scope: r.scope,
          actionName: r.actionName,
          effect: r.effect,
          posture: r.posture,
          actorId: r.actorId,
          matchedRuleIds: [...r.matchedRuleIds],
          targetSummary: summarizePactTarget(r.target),
          ...(r.notify ? { notify: true } : {}),
          ...(r.notify && r.notifyReason ? { notifyReason: r.notifyReason } : {}),
        });
      }
    }
    const total = receipts.length;
    const nagRatePct = total > 0 ? Math.round((ask / total) * 1000) / 10 : 0;

    const unboltProposals = await this.#readBloodUnboltProposals(
      cfg,
      binaryPath,
      bloodStoreDir,
      receipts,
    );

    let trustBoard: BloodTrustBoardSummary | undefined;
    try {
      trustBoard = await runBloodPactTrustBoard({
        binaryPath,
        configDir: cfg.configDir,
        bloodStoreDir,
        timeoutMs: Math.max(this.#bloodEvalBudgetMs * 4, 2_000),
      });
    } catch (err) {
      this.#recordError("blood-pact.trust.board", err);
    }

    return {
      mode: cfg.mode,
      available: true,
      engine: "blood-pact",
      binaryPath,
      configDir: cfg.configDir,
      dbPath: cfg.dbPath,
      notify: {
        count: notifyCount,
        ...(lastNotifyReason ? { lastReason: lastNotifyReason } : {}),
      },
      ...(trustBoard ? { trustBoard } : {}),
      policy: {
        commit: checkResult.commit,
        scopes: [...loaded.scopes.keys()].sort(),
        fileCount: checkResult.fileCount || this.#bloodPolicyFileCount,
        lint: {
          ok: checkResult.ok,
          errorCount: checkResult.errorCount,
          warningCount: checkResult.warningCount,
        },
      },
      receipts: { total, allow, ask, forbid, shadow, nagRatePct, recentCaught },
      friction: emptyFriction,
      unboltProposals,
      context: contextSummary,
    };
  }

  async #ensureModule(cfg: ResolvedPactSettings): Promise<PactModuleLike | null> {
    const candidates = resolveCandidateModulePaths(cfg.modulePath);
    const cacheKey = candidates.join("|");
    if (this.#module && this.#loadedModulePath && candidates.includes(this.#loadedModulePath)) {
      return this.#module;
    }
    if (this.#lastFailedModuleKey === cacheKey) return null;

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = (await import(pathToFileURL(candidate).href)) as Partial<PactModuleLike>;
        if (
          typeof mod.parsePolicy !== "function" ||
          typeof mod.compilePolicies !== "function" ||
          typeof mod.PolicyStore !== "function" ||
          typeof mod.PolicyEngine !== "function"
        ) {
          throw new Error(`Module at ${candidate} is missing required Pact exports`);
        }
        this.#module = mod as PactModuleLike;
        this.#loadedModulePath = candidate;
        this.#lastFailedModuleKey = undefined;
        this.#lastError = undefined;
        return this.#module;
      } catch (err) {
        this.#recordError(`import(${candidate})`, err);
      }
    }

    this.#lastFailedModuleKey = cacheKey;
    if (!this.#lastError) {
      this.#lastError = `Pact module not found (checked: ${candidates.join(", ")})`;
      this.#warn(`[pact] ${this.#lastError}`);
    }
    return null;
  }

  async #ensureEngine(cfg: ResolvedPactSettings): Promise<PactEngineLike | null> {
    const mod = await this.#ensureModule(cfg);
    if (!mod) return null;

    const { files, signature } = discoverPolicyFiles(cfg.configDir);
    if (files.length === 0) {
      this.#lastError = `No .policy files found in ${cfg.configDir}`;
      return null;
    }
    const engineKey = `${cfg.dbPath}::${signature}`;
    if (this.#engine && this.#engineKey === engineKey) {
      return this.#engine;
    }

    if (!this.#store || this.#storeDbPath !== cfg.dbPath) {
      if (this.#store) {
        try {
          this.#store.close();
        } catch (err) {
          this.#warn(
            `[pact] failed closing previous store: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
      this.#store = new mod.PolicyStore(cfg.dbPath);
      this.#storeDbPath = cfg.dbPath;
    }

    const documents = files.map((file) => mod.parsePolicy(fs.readFileSync(file, "utf8"), file));
    const compiled = mod.compilePolicies(documents);
    this.#engine = new mod.PolicyEngine({ compiled, store: this.#store });
    this.#engineKey = engineKey;
    this.#policyFileCount = files.length;
    this.#lastError = undefined;
    return this.#engine;
  }

  #telemetryPath(dbPath: string): string {
    return path.join(path.dirname(dbPath), CONTEXT_TELEMETRY_FILE);
  }

  #hydrateTelemetryFromDisk(dbPath: string): void {
    if (this.#hydratedTelemetryDbPath === dbPath) return;
    this.#hydratedTelemetryDbPath = dbPath;
    this.#contextHistory.length = 0;
    const filePath = this.#telemetryPath(dbPath);
    if (!fs.existsSync(filePath)) return;
    try {
      const lines = fs
        .readFileSync(filePath, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
      for (const line of lines.slice(-MAX_CONTEXT_RECORDS)) {
        const parsed = JSON.parse(line) as ContextTelemetryRecord;
        if (typeof parsed.pactBytes === "number" && typeof parsed.wikiBytes === "number") {
          this.#contextHistory.push(parsed);
        }
      }
    } catch (err) {
      this.#warn(
        `[pact] failed reading context telemetry: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #appendTelemetryJsonl(dbPath: string, record: ContextTelemetryRecord): void {
    try {
      const filePath = this.#telemetryPath(dbPath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
    } catch (err) {
      this.#warn(
        `[pact] failed writing context telemetry: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #summarizeContext(): PactStatusSnapshot["context"] {
    const count = this.#contextHistory.length;
    if (count === 0) {
      return {
        threadsObserved: 0,
        hitRatePct: 0,
        avgPactBytes: 0,
        avgWikiBytes: 0,
        avgByteReductionPct: 0,
      };
    }
    let hits = 0;
    let totalPact = 0;
    let totalWiki = 0;
    for (const r of this.#contextHistory) {
      if (r.hit) hits++;
      totalPact += r.pactBytes;
      totalWiki += r.wikiBytes;
    }
    const avgPactBytes = Math.round(totalPact / count);
    const avgWikiBytes = Math.round(totalWiki / count);
    const avgByteReductionPct =
      avgWikiBytes > 0 ? Math.round(((avgWikiBytes - avgPactBytes) / avgWikiBytes) * 1000) / 10 : 0;
    return {
      threadsObserved: count,
      hitRatePct: Math.round((hits / count) * 1000) / 10,
      avgPactBytes,
      avgWikiBytes,
      avgByteReductionPct,
    };
  }
}
