import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PactReceiptForUnbolt } from "./pact-unbolt.js";

const BLOOD_RECEIPTS_FILE = "receipts.json";
const BLOOD_LOCK_FILE = "store.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_ATTEMPTS = 25;
const LOCK_RETRY_DELAY_MS = 8;
const MAX_EXEC_BUFFER = 4 * 1024 * 1024;
const VALID_TIERS: ReadonlySet<string> = new Set(["unknown", "local-small", "mid", "frontier"]);

export interface BloodMatchedRule {
  readonly ruleId: string;
  readonly scope: string;
  readonly effect: string;
  readonly actionPattern: string;
  readonly because: string;
  readonly sticky?: boolean;
}

export interface BloodEvalDecision {
  readonly policyCommit: string;
  readonly effect: string;
  readonly allowExecution: boolean;
  readonly posture: string;
  readonly effectiveStage: string;
  readonly effectiveTier: string;
  readonly notify: boolean;
  readonly notifyReason?: string;
  readonly notifyRuleId?: string;
  readonly lintErrorCode?: string;
  readonly matchedRules: readonly BloodMatchedRule[];
  readonly relaxedAskIds: readonly string[];
  readonly missingRequirements: readonly string[];
}

export interface BloodContextResult {
  readonly policyCommit: string;
  readonly effectiveAutonomy: string;
  readonly factBytes: number;
  readonly prefBytes: number;
  readonly contextBytes: number;
  readonly omittedAtoms: number;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly prefs: Readonly<Record<string, unknown>>;
}

export interface BloodCheckResult {
  readonly ok: boolean;
  readonly commit: string;
  readonly fileCount: number;
  readonly scopeCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface BloodTrustBoardSummary {
  readonly totalScopes: number;
  readonly counts: {
    readonly floorOnly: number;
    readonly guided: number;
    readonly delegatedWithProof: number;
    readonly owned: number;
  };
  readonly scopes: readonly {
    readonly scope: string;
    readonly rung: string;
    readonly label: string;
    readonly reason: string;
    readonly receiptCount: number;
    readonly cleanApprovals: number;
    readonly pendingAskReps: number;
  }[];
}

export interface BloodReceiptRecord extends PactReceiptForUnbolt {
  readonly notify?: boolean;
  readonly notifyReason?: string;
  readonly policyCommit?: string;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runExecFile(
  binaryPath: string,
  args: readonly string[],
  timeoutMs: number,
  acceptedExitCodes: readonly number[] = [0],
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binaryPath,
      [...args],
      {
        encoding: "utf8",
        timeout: Math.max(50, timeoutMs),
        killSignal: "SIGTERM",
        maxBuffer: MAX_EXEC_BUFFER,
        shell: false,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const code = (err as { code?: unknown }).code;
        if (typeof code === "number" && acceptedExitCodes.includes(code)) {
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const stderrText = String(stderr).trim();
        const detail = stderrText ? `: ${stderrText}` : "";
        reject(new Error(`blood-pact ${args[0] ?? ""} failed (${err.message})${detail}`));
      },
    );
  });
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStrArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeMatchedRules(raw: unknown): BloodMatchedRule[] {
  if (!Array.isArray(raw)) return [];
  const out: BloodMatchedRule[] = [];
  for (const item of raw) {
    const rec = asObj(item);
    const ruleId = typeof rec["ruleId"] === "string" ? rec["ruleId"] : "";
    if (!ruleId) continue;
    out.push({
      ruleId,
      scope: typeof rec["scope"] === "string" ? rec["scope"] : "",
      effect: typeof rec["effect"] === "string" ? rec["effect"] : "",
      actionPattern: typeof rec["actionPattern"] === "string" ? rec["actionPattern"] : "",
      because: typeof rec["because"] === "string" ? rec["because"] : "",
      ...(rec["sticky"] === true ? { sticky: true } : {}),
    });
  }
  return out;
}

export async function runBloodPactEval(params: {
  readonly binaryPath: string;
  readonly configDir: string;
  readonly scope: string;
  readonly action: string;
  readonly raw?: Readonly<Record<string, unknown>>;
  readonly facts?: Readonly<Record<string, unknown>>;
  readonly cwd?: string;
  readonly repoRoot?: string;
  readonly tier?: string;
  readonly timeoutMs: number;
}): Promise<BloodEvalDecision> {
  const args: string[] = [
    "eval",
    "--files",
    params.configDir,
    "--scope",
    params.scope,
    "--action",
    params.action,
  ];
  if (params.raw && Object.keys(params.raw).length > 0) {
    args.push("--raw", JSON.stringify(params.raw));
  }
  if (params.facts && Object.keys(params.facts).length > 0) {
    args.push("--facts", JSON.stringify(params.facts));
  }
  if (params.cwd) args.push("--cwd", params.cwd);
  if (params.repoRoot) args.push("--repo-root", params.repoRoot);
  if (params.tier && VALID_TIERS.has(params.tier)) args.push("--tier", params.tier);

  const res = await runExecFile(params.binaryPath, args, params.timeoutMs, [0, 2]);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  const notify = parsed["notify"] === true;
  const notifyReason =
    typeof parsed["notifyReason"] === "string" && parsed["notifyReason"].trim()
      ? parsed["notifyReason"].trim()
      : undefined;
  const notifyRuleId =
    typeof parsed["notifyRuleId"] === "string" && parsed["notifyRuleId"].trim()
      ? parsed["notifyRuleId"].trim()
      : undefined;
  const lintErrorCode =
    typeof parsed["lintErrorCode"] === "string" && parsed["lintErrorCode"].trim()
      ? parsed["lintErrorCode"].trim()
      : undefined;

  return {
    policyCommit: typeof parsed["policyCommit"] === "string" ? parsed["policyCommit"] : "",
    effect: typeof parsed["effect"] === "string" ? parsed["effect"] : "ask",
    allowExecution: parsed["allowExecution"] === true,
    posture: typeof parsed["posture"] === "string" ? parsed["posture"] : "ask",
    effectiveStage:
      typeof parsed["effectiveStage"] === "string" ? parsed["effectiveStage"] : "prod",
    effectiveTier:
      typeof parsed["effectiveTier"] === "string" ? parsed["effectiveTier"] : "unknown",
    notify,
    ...(notify && notifyReason ? { notifyReason } : {}),
    ...(notify && notifyRuleId ? { notifyRuleId } : {}),
    ...(lintErrorCode ? { lintErrorCode } : {}),
    matchedRules: normalizeMatchedRules(parsed["matchedRules"]),
    relaxedAskIds: asStrArray(parsed["relaxedAskIds"]),
    missingRequirements: asStrArray(parsed["missingRequirements"]),
  };
}

export async function runBloodPactContext(params: {
  readonly binaryPath: string;
  readonly configDir: string;
  readonly scope: string;
  readonly surface: string;
  readonly facts?: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
}): Promise<BloodContextResult> {
  const args: string[] = [
    "context",
    "--files",
    params.configDir,
    "--scope",
    params.scope,
    "--surface",
    params.surface,
  ];
  if (params.facts && Object.keys(params.facts).length > 0) {
    args.push("--facts", JSON.stringify(params.facts));
  }
  const res = await runExecFile(params.binaryPath, args, params.timeoutMs, [0]);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  return {
    policyCommit: typeof parsed["policyCommit"] === "string" ? parsed["policyCommit"] : "",
    effectiveAutonomy:
      typeof parsed["effectiveAutonomy"] === "string" ? parsed["effectiveAutonomy"] : "check-in",
    factBytes: typeof parsed["factBytes"] === "number" ? parsed["factBytes"] : 0,
    prefBytes: typeof parsed["prefBytes"] === "number" ? parsed["prefBytes"] : 0,
    contextBytes: typeof parsed["contextBytes"] === "number" ? parsed["contextBytes"] : 0,
    omittedAtoms: typeof parsed["omittedAtoms"] === "number" ? parsed["omittedAtoms"] : 0,
    facts: asObj(parsed["facts"]),
    prefs: asObj(parsed["prefs"]),
  };
}

export async function runBloodPactCheck(params: {
  readonly binaryPath: string;
  readonly configDir: string;
  readonly timeoutMs: number;
}): Promise<BloodCheckResult> {
  const res = await runExecFile(
    params.binaryPath,
    ["check", params.configDir],
    params.timeoutMs,
    [0, 1],
  );
  const output = `${res.stdout}\n${res.stderr}`;
  const headerMatch = /Checked\s+(\d+)\s+file\(s\),\s*(\d+)\s+scope\(s\),\s*commit\s+(\S+)/.exec(
    output,
  );
  const failedMatch = /FAILED\s+\((\d+)\s+error\(s\),\s*(\d+)\s+warning\(s\)\)/.exec(output);
  const okMatch = /OK\s+\((\d+)\s+warning\(s\)\)/.exec(output);
  return {
    ok: res.exitCode === 0,
    commit: headerMatch?.[3] ?? "",
    fileCount: headerMatch ? Number(headerMatch[1]) : 0,
    scopeCount: headerMatch ? Number(headerMatch[2]) : 0,
    errorCount: failedMatch ? Number(failedMatch[1]) : res.exitCode === 0 ? 0 : 1,
    warningCount: failedMatch ? Number(failedMatch[2]) : okMatch ? Number(okMatch[1]) : 0,
  };
}

export async function runBloodPactTrustProposals(params: {
  readonly binaryPath: string;
  readonly configDir: string;
  readonly bloodStoreDir: string;
  readonly threshold: number;
  readonly timeoutMs: number;
}): Promise<unknown[]> {
  const args = [
    "trust",
    "--proposals",
    "--config-dir",
    params.configDir,
    "--state-dir",
    params.bloodStoreDir,
    "--min-reps",
    String(params.threshold),
    "--json",
  ];
  const res = await runExecFile(params.binaryPath, args, params.timeoutMs, [0]);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  return Array.isArray(parsed["proposals"]) ? parsed["proposals"] : [];
}

export async function runBloodPactTrustBoard(params: {
  readonly binaryPath: string;
  readonly configDir: string;
  readonly bloodStoreDir: string;
  readonly timeoutMs: number;
}): Promise<BloodTrustBoardSummary> {
  const args = [
    "trust",
    "--board",
    "--config-dir",
    params.configDir,
    "--state-dir",
    params.bloodStoreDir,
    "--json",
  ];
  const res = await runExecFile(params.binaryPath, args, params.timeoutMs, [0]);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  const rungs = asObj(parsed["rungs"]);
  const rawScopes = Array.isArray(parsed["scopes"]) ? parsed["scopes"] : [];
  return {
    totalScopes:
      typeof parsed["totalScopes"] === "number" ? parsed["totalScopes"] : rawScopes.length,
    counts: {
      floorOnly: Array.isArray(rungs["floorOnly"]) ? rungs["floorOnly"].length : 0,
      guided: Array.isArray(rungs["guided"]) ? rungs["guided"].length : 0,
      delegatedWithProof: Array.isArray(rungs["delegatedWithProof"])
        ? rungs["delegatedWithProof"].length
        : 0,
      owned: Array.isArray(rungs["owned"]) ? rungs["owned"].length : 0,
    },
    scopes: rawScopes.map((item) => {
      const rec = asObj(item);
      return {
        scope: typeof rec["scope"] === "string" ? rec["scope"] : "",
        rung: typeof rec["rung"] === "string" ? rec["rung"] : "",
        label: typeof rec["label"] === "string" ? rec["label"] : "",
        reason: typeof rec["reason"] === "string" ? rec["reason"] : "",
        receiptCount: typeof rec["receiptCount"] === "number" ? rec["receiptCount"] : 0,
        cleanApprovals: typeof rec["cleanApprovals"] === "number" ? rec["cleanApprovals"] : 0,
        pendingAskReps: typeof rec["pendingAskReps"] === "number" ? rec["pendingAskReps"] : 0,
      };
    }),
  };
}

export function extractScopesFromPolicyFiles(
  files: readonly string[],
  warn?: (message: string) => void,
): ReadonlyMap<string, readonly unknown[]> {
  const scopes = new Map<string, readonly unknown[]>();
  const re = /^\s*scope\s+(?:"([^"]+)"|([A-Za-z0-9:._-]+))/gm;
  for (const file of files) {
    let source = "";
    try {
      source = fs.readFileSync(file, "utf8");
    } catch (err) {
      warn?.(
        `[pact] failed reading policy file ${file}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    let match = re.exec(source);
    while (match !== null) {
      const name = (match[1] ?? match[2] ?? "").trim();
      if (name && !scopes.has(name)) scopes.set(name, []);
      match = re.exec(source);
    }
    re.lastIndex = 0;
  }
  return scopes;
}

export function readBloodReceipts(
  bloodStoreDir: string,
  limit = 5_000,
  warn?: (message: string) => void,
): BloodReceiptRecord[] {
  const receiptsPath = path.join(bloodStoreDir, BLOOD_RECEIPTS_FILE);
  if (!fs.existsSync(receiptsPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
  } catch (err) {
    warn?.(
      `[pact] failed reading ${receiptsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const slice = parsed.length > limit ? parsed.slice(-limit) : parsed;
  const out: BloodReceiptRecord[] = [];
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    const rec = asObj(slice[i]);
    const actionName = typeof rec["actionName"] === "string" ? rec["actionName"] : "";
    if (!actionName) continue;
    const matchedRules = normalizeMatchedRules(rec["matchedRules"]);
    const matchedRuleIds = Array.isArray(rec["matchedRuleIds"])
      ? asStrArray(rec["matchedRuleIds"])
      : matchedRules.map((mr) => mr.ruleId);
    const notify = rec["notify"] === true;
    const notifyReason =
      typeof rec["notifyReason"] === "string" && rec["notifyReason"].trim()
        ? rec["notifyReason"].trim()
        : undefined;
    out.push({
      receiptId: typeof rec["receiptId"] === "string" ? rec["receiptId"] : "",
      ts: typeof rec["ts"] === "string" ? rec["ts"] : "",
      scope: typeof rec["scope"] === "string" ? rec["scope"] : "global",
      actorId: typeof rec["actorId"] === "string" ? rec["actorId"] : "unknown",
      ...(typeof rec["actorTier"] === "string" ? { actorTier: rec["actorTier"] } : {}),
      actionName,
      effect: typeof rec["effect"] === "string" ? rec["effect"] : "ask",
      posture: typeof rec["posture"] === "string" ? rec["posture"] : "ask",
      target: asObj(rec["target"]),
      matchedRuleIds,
      matchedRules,
      relaxedAskIds: asStrArray(rec["relaxedAskIds"]),
      ...(typeof rec["humanOutcome"] === "string" ? { humanOutcome: rec["humanOutcome"] } : {}),
      ...(typeof rec["policyCommit"] === "string" ? { policyCommit: rec["policyCommit"] } : {}),
      ...(notify ? { notify: true } : {}),
      ...(notify && notifyReason ? { notifyReason } : {}),
    });
  }
  return out;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(lockPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.closeSync(fd);
      return true;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        if ((statErr as { code?: unknown }).code !== "ENOENT") throw statErr;
        continue;
      }
      await sleepMs(LOCK_RETRY_DELAY_MS);
    }
  }
  return false;
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Appends a Blood Pact-compatible receipt into `<bloodStoreDir>/receipts.json`
 * using the same `store.lock` and atomic write protocol as `blood-pact`.
 */
export async function appendBloodReceipt(params: {
  readonly bloodStoreDir: string;
  readonly scope: string;
  readonly extraScopes?: readonly string[];
  readonly actorId: string;
  readonly actorRole: string;
  readonly actionName: string;
  readonly target: Readonly<Record<string, unknown>>;
  readonly facts?: Readonly<Record<string, unknown>>;
  readonly decision: BloodEvalDecision;
  readonly warn?: (message: string) => void;
}): Promise<string> {
  fs.mkdirSync(params.bloodStoreDir, { recursive: true });
  const receiptsPath = path.join(params.bloodStoreDir, BLOOD_RECEIPTS_FILE);
  const lockPath = path.join(params.bloodStoreDir, BLOOD_LOCK_FILE);
  const receiptId = `rcpt_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const ns = params.actionName.includes(".") ? params.actionName.split(".")[0]! : params.actionName;
  const sideEffects =
    ns === "docs" && params.actionName === "docs.read"
      ? "read"
      : params.actionName.endsWith(".read") || params.actionName.endsWith(".list")
        ? "read"
        : ns === "http" || ns === "ssh"
          ? "external"
          : "write";
  const record: Record<string, unknown> = {
    receiptId,
    ts: new Date().toISOString(),
    scope: params.scope,
    extraScopes: params.extraScopes ? [...params.extraScopes] : [],
    harness: "pitchfork",
    actorId: params.actorId,
    actorRole: params.actorRole,
    actorTier: params.decision.effectiveTier,
    actionName: params.actionName,
    namespace: ns,
    target: params.target,
    targetStages: [],
    effectiveStage: params.decision.effectiveStage,
    facts: params.facts ?? {},
    policyCommit: params.decision.policyCommit,
    effect: params.decision.effect,
    allowExecution: params.decision.allowExecution,
    posture: params.decision.posture,
    matchedRules: params.decision.matchedRules,
    relaxedAskIds: params.decision.relaxedAskIds,
    reversible: sideEffects === "read",
    sideEffects,
    executionStatus: "pending",
    ...(params.decision.notify ? { notify: true } : {}),
    ...(params.decision.notify && params.decision.notifyReason
      ? { notifyReason: params.decision.notifyReason }
      : {}),
  };

  const acquired = await acquireLock(lockPath);
  if (!acquired) {
    throw new Error(`Timed out acquiring ${lockPath}`);
  }
  try {
    let existing: unknown[] = [];
    if (fs.existsSync(receiptsPath)) {
      const text = fs.readFileSync(receiptsPath, "utf8").trim();
      if (text) {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) existing = parsed;
      }
    }
    existing.push(record);
    writeFileAtomic(receiptsPath, `${JSON.stringify(existing)}\n`);
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch (unlinkErr) {
      if ((unlinkErr as { code?: unknown }).code !== "ENOENT") {
        params.warn?.(
          `[pact] failed removing lock ${lockPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
        );
      }
    }
  }
  return receiptId;
}
