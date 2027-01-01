import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import type { ThreadId, ThreadRecord } from "@pitchfork/core";
import type { PitchforkRuntimeConfig } from "./config.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 2_500;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/;

export const WATCHDOG_ERROR_PREFIX = "Watchdog interrupted stalled local worker";

const MUTATING_TOOL_NAMES = new Set([
  "edit",
  "write",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "notebook_edit",
  "create_file",
  "delete_file",
]);

/**
 * Determines whether a thread should be monitored by the local worker watchdog.
 * Applies to all non-interactive local worker threads regardless of provider adapter.
 */
export function shouldWatchLocalWorker(
  thread: ThreadRecord,
  config: Pick<PitchforkRuntimeConfig, "workerWatchdogEnabled">,
): boolean {
  return (
    config.workerWatchdogEnabled &&
    thread.role === "worker" &&
    !thread.interactive &&
    (thread.host === "local" || !thread.host)
  );
}

export function isOutputLimitTruncationError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("incomplete pi turn (length)") ||
    lower.includes("stop_reason: length") ||
    lower.includes("stop reason: length") ||
    lower.includes("output_limit") ||
    lower.includes("output limit") ||
    lower.includes("max_tokens") ||
    lower.includes("max output tokens") ||
    lower.includes("truncat")
  );
}

export function isMutatingToolName(tool: string): boolean {
  return MUTATING_TOOL_NAMES.has(tool.trim().toLowerCase());
}

export function formatWatchdogMessage(detail: string): string {
  return `${WATCHDOG_ERROR_PREFIX} (${detail}); recommend escalating to supervisor/cloud model.`;
}

export function formatStallDuration(ms: number): string {
  if (ms >= 60_000) {
    const mins = Math.round((ms / 60_000) * 10) / 10;
    return `${mins}m`;
  }
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

async function tryGitAsync(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const res = await execFileAsync(
      "git",
      ["--literal-pathspecs", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          LC_ALL: "C",
        },
      },
    );
    return res.stdout;
  } catch {
    return undefined;
  }
}

/**
 * Checks asynchronously whether a worker's Git worktree has uncommitted changes
 * or new commits ahead of `baseSha` without blocking the daemon event loop.
 */
export async function hasWorktreeProgressAsync(
  worktreeDir: string | undefined,
  baseSha?: string,
): Promise<boolean> {
  if (!worktreeDir || !fs.existsSync(worktreeDir)) return false;

  const porcelain = await tryGitAsync(worktreeDir, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (porcelain === undefined) return false;
  if (porcelain.length > 0) return true;

  if (baseSha && COMMIT_SHA_PATTERN.test(baseSha)) {
    const countRaw = await tryGitAsync(worktreeDir, ["rev-list", "--count", `${baseSha}..HEAD`]);
    if (countRaw !== undefined) {
      const parsed = Number.parseInt(countRaw.trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Tracks per-worker watchdog state (consecutive output-limit truncations and
 * last recorded watchdog interruption reason).
 */
export class WorkerWatchdogTracker {
  readonly #truncationCounts = new Map<ThreadId, number>();
  readonly #reasons = new Map<ThreadId, string>();

  recordTruncation(threadId: ThreadId): number {
    const next = (this.#truncationCounts.get(threadId) ?? 0) + 1;
    this.#truncationCounts.set(threadId, next);
    return next;
  }

  clearTruncations(threadId: ThreadId): void {
    this.#truncationCounts.delete(threadId);
  }

  setReason(threadId: ThreadId, reason: string): void {
    this.#reasons.set(threadId, reason);
  }

  getReason(threadId: ThreadId): string | undefined {
    return this.#reasons.get(threadId);
  }

  clearReason(threadId: ThreadId): void {
    this.#reasons.delete(threadId);
  }
}

export interface ThrashTrip {
  readonly kind: "repeated_error" | "diff_oscillation" | "stalled_mutations";
  readonly detail: string;
  readonly count: number;
  readonly errorKey?: string;
}

export function normalizeToolErrorHash(tool: string, message: string): string {
  const normalized = message
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,64}\b/g, "<hex>")
    .replace(/\b\d+:\d+\b/g, "<ln>:<col>")
    .replace(/\b\d{4,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  const hash = crypto
    .createHash("sha256")
    .update(`${tool.toLowerCase()}::${normalized}`)
    .digest("hex")
    .slice(0, 12);
  return `${tool.toLowerCase()}:${hash}`;
}

/**
 * Deterministic pre-turn thrash circuit breaker:
 * - Trips after 3 consecutive identical `(toolName, normalizedErrorHash)` failures.
 * - Trips on `A -> B -> A` git diff-hash oscillation.
 * - Trips after 3 consecutive mutating batches with an unchanged diff hash.
 */
export class ThrashDetector {
  readonly #errorCounts = new Map<string, { key: string; count: number; sample: string }>();
  readonly #diffHistory = new Map<string, string[]>();
  readonly #unchangedMutations = new Map<string, number>();
  readonly #escalated = new Set<string>();

  recordToolResult(
    threadId: string,
    tool: string,
    ok: boolean,
    summary: string,
  ): ThrashTrip | null {
    if (ok) {
      if (isMutatingToolName(tool) || /test|check|build|lint|typecheck/i.test(tool)) {
        this.#errorCounts.delete(threadId);
      }
      return null;
    }
    const key = normalizeToolErrorHash(tool, summary);
    const prev = this.#errorCounts.get(threadId);
    const count = prev && prev.key === key ? prev.count + 1 : 1;
    this.#errorCounts.set(threadId, { key, count, sample: summary.slice(0, 200) });
    if (count >= 3) {
      return {
        kind: "repeated_error",
        detail: `${tool} failed ${count}× with identical error (${key}): ${summary.slice(0, 140)}`,
        count,
        errorKey: key,
      };
    }
    return null;
  }

  recordDiffHash(threadId: string, diffHash: string): ThrashTrip | null {
    const history = this.#diffHistory.get(threadId) ?? [];
    const last = history[history.length - 1];
    if (last === diffHash) {
      const unchanged = (this.#unchangedMutations.get(threadId) ?? 0) + 1;
      this.#unchangedMutations.set(threadId, unchanged);
      if (unchanged >= 3) {
        return {
          kind: "stalled_mutations",
          detail: `Diff hash ${diffHash.slice(0, 10)} unchanged across ${unchanged} mutating turns`,
          count: unchanged,
        };
      }
      return null;
    }
    this.#unchangedMutations.set(threadId, 0);
    history.push(diffHash);
    if (history.length > 8) history.shift();
    this.#diffHistory.set(threadId, history);

    // Detect A -> B -> A oscillation across the last 3 distinct states.
    if (history.length >= 3) {
      const a = history[history.length - 3];
      const b = history[history.length - 2];
      const c = history[history.length - 1];
      if (a === c && a !== b) {
        return {
          kind: "diff_oscillation",
          detail: `Worktree diff oscillated (${a?.slice(0, 8)} -> ${b?.slice(0, 8)} -> ${c?.slice(0, 8)})`,
          count: 3,
        };
      }
    }
    return null;
  }

  hasEscalated(threadId: string): boolean {
    return this.#escalated.has(threadId);
  }

  markEscalated(threadId: string): void {
    this.#escalated.add(threadId);
  }

  clear(threadId: string): void {
    this.#errorCounts.delete(threadId);
    this.#diffHistory.delete(threadId);
    this.#unchangedMutations.delete(threadId);
  }
}

export interface TestGamingFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly snippet: string;
}

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|Tests\/[^/]+\.swift$/i;

const ADDED_GAMING_PATTERNS: readonly { readonly rule: string; readonly re: RegExp }[] = [
  { rule: "added_skip", re: /^\s*(?:it|test|describe|suite|context)\.(?:skip|only)\s*\(/ },
  { rule: "added_pytest_skip", re: /^\s*@pytest\.mark\.(?:skip|xfail)\b/ },
  { rule: "added_empty_catch", re: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/ },
  { rule: "added_bare_except", re: /^\s*except\s*:\s*(?:pass)?\s*$/ },
  { rule: "added_assert_true", re: /^\s*assert\s+True\b/ },
  { rule: "added_expect_true", re: /^\s*expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)/i },
];

const ASSERTION_LINE_RE =
  /\b(?:expect\s*\(|assert\s+|assert\.|assertEqual|assertRaises|XCTAssert|t\.Fatal|t\.Error)/;

export function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(filePath);
}

interface StripState {
  inBlockComment: boolean;
  inTemplateLiteral: boolean;
}

/**
 * Strips comments (`//`, `/* ... *\/`, `#`), single/double quoted strings, and
 * single/multi-line backtick template literals from one source line so string
 * fixtures and comments inside test files never trigger false positives.
 */
function stripCommentsAndStrings(line: string, state: StripState, isPython: boolean): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (state.inTemplateLiteral) {
      if (ch === "\\") {
        i += 2;
      } else if (ch === "`") {
        state.inTemplateLiteral = false;
        out += "``";
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (isPython && ch === "#") {
      break;
    }
    if (!isPython && ch === "/" && next === "/") {
      break;
    }
    if (!isPython && ch === "/" && next === "*") {
      state.inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += quote + quote;
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (!isPython && ch === "`") {
      state.inTemplateLiteral = true;
      out += "``";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Deterministic test-gaming diff scanner run in `thread.before_land`.
 * Strictly scoped to test files, ignores string literals (including multi-line
 * backtick diff fixtures) and comments, and only flags statement-level gaming.
 * Only flags `removed_assertion` when a hunk removes assertion lines without adding
 * replacement assertion lines in the same hunk.
 */
export function scanTestGamingDiff(diffText: string): TestGamingFinding[] {
  const findings: TestGamingFinding[] = [];
  let currentFile = "unknown";
  let isTestFile = false;
  let isPython = false;
  let addedLineNo = 0;
  let removedLineNo = 0;
  let hunkRemovedAssertions: Array<{ file: string; line: number; snippet: string }> = [];
  let hunkAddedAssertionCount = 0;
  let addedState: StripState = { inBlockComment: false, inTemplateLiteral: false };
  let removedState: StripState = { inBlockComment: false, inTemplateLiteral: false };

  const flushHunk = () => {
    if (isTestFile && hunkRemovedAssertions.length > 0 && hunkAddedAssertionCount === 0) {
      for (const rem of hunkRemovedAssertions) {
        findings.push({
          file: rem.file,
          line: rem.line,
          rule: "removed_assertion",
          snippet: rem.snippet,
        });
      }
    }
    hunkRemovedAssertions = [];
    hunkAddedAssertionCount = 0;
    addedState = { inBlockComment: false, inTemplateLiteral: false };
    removedState = { inBlockComment: false, inTemplateLiteral: false };
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      flushHunk();
      isTestFile = false;
      isPython = false;
      continue;
    }
    if (rawLine.startsWith("+++ b/")) {
      flushHunk();
      currentFile = rawLine.slice(6).trim();
      isTestFile = isTestFilePath(currentFile);
      isPython = /\.py$/i.test(currentFile);
      continue;
    }
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunkMatch) {
      flushHunk();
      removedLineNo = Number.parseInt(hunkMatch[1]!, 10);
      addedLineNo = Number.parseInt(hunkMatch[2]!, 10);
      continue;
    }
    if (!isTestFile) {
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const code = rawLine.slice(1);
      const stripped = stripCommentsAndStrings(code, addedState, isPython);
      for (const pat of ADDED_GAMING_PATTERNS) {
        if (pat.re.test(stripped)) {
          findings.push({
            file: currentFile,
            line: addedLineNo,
            rule: pat.rule,
            snippet: code.trim().slice(0, 140),
          });
        }
      }
      if (
        ASSERTION_LINE_RE.test(stripped) &&
        !/^\s*expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)/i.test(stripped) &&
        !/^\s*assert\s+True\b/.test(stripped)
      ) {
        hunkAddedAssertionCount += 1;
      }
      addedLineNo += 1;
    } else if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      const code = rawLine.slice(1);
      const stripped = stripCommentsAndStrings(code, removedState, isPython);
      if (ASSERTION_LINE_RE.test(stripped)) {
        hunkRemovedAssertions.push({
          file: currentFile,
          line: removedLineNo,
          snippet: code.trim().slice(0, 140),
        });
      }
      removedLineNo += 1;
    } else if (!rawLine.startsWith("\\")) {
      const code = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
      stripCommentsAndStrings(code, addedState, isPython);
      stripCommentsAndStrings(code, removedState, isPython);
      addedLineNo += 1;
      removedLineNo += 1;
    }
  }
  flushHunk();
  return findings;
}
