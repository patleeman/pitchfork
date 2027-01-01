import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { LedgerStore, ThreadId, TopicRecord } from "@pitchfork/core";

const execFileAsync = promisify(execFile);

export const READY_TO_LAND_STALE_MS = 20 * 60_000;
export const ACTIVE_WORKER_SILENT_MS = 45 * 60_000;
export const DEFAULT_LLMGW_BASE_URL = "http://127.0.0.1:4000";
export const DEFAULT_GIT_TIMEOUT_MS = 2_500;
export const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_TRUSTED_REPO_ROOTS: readonly string[] = [];

export function resolveDefaultTrustedRepoRoots(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.PITCHFORK_PROJECTS_ROOT?.trim();
  if (!raw) return DEFAULT_TRUSTED_REPO_ROOTS;
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}
const MAX_REPOS_PER_TOPIC = 5;
const MAX_LOG_READ_BYTES = 256 * 1024;
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const FKD_ERROR_RE =
  /\b(?:ERROR|FATAL|UnhandledPromiseRejection|uncaughtException|EADDRINUSE|SQLITE_BUSY|SQLITE_CORRUPT)\b|"(?:level|severity)"\s*:\s*"(?:error|fatal)"/i;
const LLMGW_TOPIC_RE = /\b(?:llmgw|local[\s-]?inference|local[\s-]?llm|llama|strata)\b/i;
const FKD_TOPIC_RE = /\b(?:pitchfork|fkd\.log|fkd|daemon)\b/i;
const ABS_PATH_RE = /(?:^|[\s(`"'])(\/[a-zA-Z0-9._/-]{2,})/g;

export type SensorSeverity = "warn" | "urgent";

export type TopicSensorFindingKind =
  | "worker_ready_stale"
  | "worker_suspended"
  | "worker_failed"
  | "worker_active_silent"
  | "repo_dirty"
  | "repo_conflict"
  | "repo_unpushed"
  | "service_unhealthy"
  | "fkd_log_errors";

export interface TopicSensorFinding {
  readonly kind: TopicSensorFindingKind;
  readonly severity: SensorSeverity;
  readonly subject: string;
  readonly summary: string;
  readonly fingerprint: string;
}

export interface TopicSensorReport {
  readonly topicId: string;
  readonly findings: readonly TopicSensorFinding[];
  readonly maxSeverity: "ok" | "warn" | "urgent";
  readonly digest: string;
  readonly checkedThreads: number;
  readonly checkedRepos: number;
  readonly checkedProbes: number;
  readonly summaryText: string;
}

export interface GitRepoState {
  readonly path: string;
  readonly dirtyFiles: number;
  readonly trackedDirtyFiles: number;
  readonly untrackedFiles: number;
  readonly conflicts: number;
  readonly ahead: number;
  readonly behind: number;
  readonly branch?: string;
  readonly trackedDirtyPaths?: readonly string[];
  readonly untrackedPaths?: readonly string[];
  readonly conflictPaths?: readonly string[];
}

export interface ServiceProbeResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly detail?: string;
}

export interface FkdLogErrorSummary {
  readonly count: number;
  readonly sample?: string;
  readonly errorHash?: string;
}

export interface TopicSensorDeps {
  readonly readGitRepoState?: (repoPath: string) => Promise<GitRepoState | null>;
  readonly probeHttpHealth?: (url: string, timeoutMs: number) => Promise<ServiceProbeResult>;
  readonly scanFkdLogErrors?: () => FkdLogErrorSummary;
  readonly llmgwBaseUrl?: string;
  readonly fkdLogPath?: string;
  readonly trustedRepoRoots?: readonly string[];
}

export interface SensorCursorStore {
  getCursor(key: string): number | null;
  setCursor(key: string, offsetBytes: number, nowIso: string): void;
}

export interface TopicSensorSweepContext {
  readonly nowMs: number;
  readonly dataDir: string;
  readonly ledger: Pick<LedgerStore, "getThread">;
  readonly cursors: SensorCursorStore;
  readonly deps?: TopicSensorDeps;
}

export function computeFindingsDigest(findings: readonly TopicSensorFinding[]): string {
  if (findings.length === 0) return "";
  const canonical = findings
    .map((f) => `${f.severity}:${f.fingerprint}`)
    .sort()
    .join("\n");
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function hashStrings(items: readonly string[]): string {
  if (items.length === 0) return "0";
  return crypto.createHash("sha256").update(items.join("\n")).digest("hex").slice(0, 12);
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isPathWithinRoots(candidate: string, roots: readonly string[]): boolean {
  const resolvedCandidate = tryRealpath(candidate);
  for (const root of roots) {
    if (!root) continue;
    const resolvedRoot = tryRealpath(root);
    const rel = path.relative(resolvedRoot, resolvedCandidate);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function formatAgeMinutes(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins >= 120) return `${Math.round(mins / 60)}h`;
  return `${mins}m`;
}

function isIgnoredUntracked(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return true;
  const base = path.basename(trimmed);
  return base === ".DS_Store" || base.startsWith(".pitchfork-");
}

export function parseGitStatusPorcelain(repoPath: string, stdout: string): GitRepoState {
  const trackedDirtyPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const conflictPaths: string[] = [];
  let ahead = 0;
  let behind = 0;
  let branch: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("## ")) {
      const header = rawLine.slice(3).trim();
      const noCommits = /^No commits yet on (.+)$/.exec(header);
      if (noCommits) {
        branch = noCommits[1]?.trim();
        continue;
      }
      const headPart = header.split("...")[0]?.split(" ")[0]?.trim();
      if (headPart && headPart !== "HEAD") branch = headPart;
      const aheadMatch = /\[[^\]]*\bahead (\d+)/.exec(header);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      const behindMatch = /\[[^\]]*\bbehind (\d+)/.exec(header);
      if (behindMatch) behind = Number(behindMatch[1]);
      continue;
    }
    const xy = rawLine.slice(0, 2);
    const filePart = rawLine.slice(3).trim();
    if (xy === "??") {
      if (!isIgnoredUntracked(filePart)) untrackedPaths.push(filePart);
      continue;
    }
    if (CONFLICT_CODES.has(xy)) {
      conflictPaths.push(`${xy}:${filePart}`);
      continue;
    }
    trackedDirtyPaths.push(`${xy}:${filePart}`);
  }

  trackedDirtyPaths.sort();
  untrackedPaths.sort();
  conflictPaths.sort();

  return {
    path: repoPath,
    dirtyFiles: trackedDirtyPaths.length + untrackedPaths.length,
    trackedDirtyFiles: trackedDirtyPaths.length,
    untrackedFiles: untrackedPaths.length,
    conflicts: conflictPaths.length,
    ahead,
    behind,
    ...(branch ? { branch } : {}),
    trackedDirtyPaths,
    untrackedPaths,
    conflictPaths,
  };
}

export async function defaultReadGitRepoState(repoPath: string): Promise<GitRepoState | null> {
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved)) return null;
  if (!fs.existsSync(path.join(resolved, ".git"))) return null;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v1", "-b", "--untracked-files=all"],
      {
        cwd: resolved,
        timeout: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: MAX_LOG_READ_BYTES,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    return parseGitStatusPorcelain(resolved, stdout);
  } catch {
    return null;
  }
}

export async function defaultProbeHttpHealth(
  url: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ServiceProbeResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { method: "GET", signal: ac.signal });
    return {
      ok: res.ok,
      status: res.status,
      ...(res.ok ? {} : { detail: `HTTP ${res.status}` }),
    };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === "AbortError"
          ? `timeout after ${timeoutMs}ms`
          : err.message
        : String(err);
    return { ok: false, detail: msg.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

export function scanFkdLogWithCursor(
  logPath: string,
  cursors: SensorCursorStore,
  nowMs: number,
): FkdLogErrorSummary {
  const resolved = path.resolve(logPath);
  const cursorKey = `fkd.log:${resolved}`;
  const nowIso = new Date(nowMs).toISOString();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { count: 0 };
  }
  const prevOffset = cursors.getCursor(cursorKey);
  if (prevOffset === null) {
    // Seed cursor at EOF on first sight so historical log errors never fire.
    cursors.setCursor(cursorKey, stat.size, nowIso);
    return { count: 0 };
  }
  if (stat.size === prevOffset) {
    return { count: 0 };
  }
  const baseStart = stat.size < prevOffset ? 0 : prevOffset;
  const start = Math.max(baseStart, stat.size - MAX_LOG_READ_BYTES);
  const length = stat.size - start;
  cursors.setCursor(cursorKey, stat.size, nowIso);
  if (length <= 0) return { count: 0 };

  let text = "";
  let fd: number | null = null;
  try {
    fd = fs.openSync(resolved, "r");
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return { count: 0 };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  const matchedLines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (FKD_ERROR_RE.test(line)) {
      matchedLines.push(line.slice(0, 240));
    }
  }
  if (matchedLines.length === 0) return { count: 0 };
  return {
    count: matchedLines.length,
    sample: matchedLines[0]!.slice(0, 160),
    errorHash: hashStrings(matchedLines),
  };
}

function topicCorpus(topic: TopicRecord): string {
  return `${topic.title}\n${topic.standingBar ?? ""}\n${topic.summary}`;
}

export function collectTopicRepoCandidates(
  topic: TopicRecord,
  threadCwds: readonly string[],
  dataDir: string,
  trustedRepoRoots: readonly string[] = resolveDefaultTrustedRepoRoots(),
): string[] {
  const workspacesRoot = dataDir ? path.resolve(dataDir, "workspaces") : "";
  const seen = new Set<string>();
  const out: string[] = [];

  const addCandidate = (rawPath: string | undefined, requireTrustedRoot: boolean) => {
    if (!rawPath) return;
    const cleaned = rawPath.replace(/[.,;:!?)]+$/, "").trim();
    if (!cleaned || !path.isAbsolute(cleaned)) return;
    const resolved = path.resolve(cleaned);
    if (seen.has(resolved)) return;
    if (
      workspacesRoot &&
      (resolved === workspacesRoot || resolved.startsWith(`${workspacesRoot}${path.sep}`))
    ) {
      return;
    }
    if (!fs.existsSync(path.join(resolved, ".git"))) return;
    const real = tryRealpath(resolved);
    if (seen.has(real)) return;
    if (requireTrustedRoot && !isPathWithinRoots(real, trustedRepoRoots)) {
      return;
    }
    seen.add(resolved);
    seen.add(real);
    out.push(resolved);
  };

  for (const cwd of threadCwds) {
    addCandidate(cwd, false);
    if (out.length >= MAX_REPOS_PER_TOPIC) return out;
  }

  const text = `${topic.standingBar ?? ""}\n${topic.summary}`;
  for (const match of text.matchAll(ABS_PATH_RE)) {
    addCandidate(match[1], true);
    if (out.length >= MAX_REPOS_PER_TOPIC) return out;
  }

  return out;
}

export function createTopicSensorSweep(ctx: TopicSensorSweepContext): {
  observe(topic: TopicRecord): Promise<TopicSensorReport>;
} {
  const readGit = ctx.deps?.readGitRepoState ?? defaultReadGitRepoState;
  const probeHttp = ctx.deps?.probeHttpHealth ?? defaultProbeHttpHealth;
  const llmgwBaseUrl = (ctx.deps?.llmgwBaseUrl ?? DEFAULT_LLMGW_BASE_URL).replace(/\/+$/, "");
  const fkdLogPath = ctx.deps?.fkdLogPath ?? (ctx.dataDir ? path.join(ctx.dataDir, "fkd.log") : "");
  const trustedRepoRoots = ctx.deps?.trustedRepoRoots ?? resolveDefaultTrustedRepoRoots();

  const gitCache = new Map<string, Promise<GitRepoState | null>>();
  const probeCache = new Map<string, Promise<ServiceProbeResult>>();
  let fkdLogMemo: FkdLogErrorSummary | null = null;

  const getGitState = (repoPath: string): Promise<GitRepoState | null> => {
    const key = path.resolve(repoPath);
    let p = gitCache.get(key);
    if (!p) {
      p = readGit(key).catch(() => null);
      gitCache.set(key, p);
    }
    return p;
  };

  const getLlmgwHealth = (): Promise<ServiceProbeResult> => {
    const key = `llmgw:${llmgwBaseUrl}`;
    let p = probeCache.get(key);
    if (!p) {
      p = (async () => {
        const primary = await probeHttp(`${llmgwBaseUrl}/health`, DEFAULT_PROBE_TIMEOUT_MS);
        if (primary.ok || primary.status !== 404) return primary;
        return probeHttp(`${llmgwBaseUrl}/v1/models`, DEFAULT_PROBE_TIMEOUT_MS);
      })().catch((err) => ({
        ok: false,
        detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
      }));
      probeCache.set(key, p);
    }
    return p;
  };

  const getFkdLogErrors = (): FkdLogErrorSummary => {
    if (fkdLogMemo === null) {
      fkdLogMemo = ctx.deps?.scanFkdLogErrors
        ? ctx.deps.scanFkdLogErrors()
        : fkdLogPath
          ? scanFkdLogWithCursor(fkdLogPath, ctx.cursors, ctx.nowMs)
          : { count: 0 };
    }
    return fkdLogMemo;
  };

  return {
    async observe(topic: TopicRecord): Promise<TopicSensorReport> {
      const findings: TopicSensorFinding[] = [];
      let checkedThreads = 0;
      let checkedRepos = 0;
      let checkedProbes = 0;
      const threadCwds: Array<{ cwd: string; updatedMs: number }> = [];

      // 1. Linked threads/workers.
      for (const rawTid of topic.threadIds) {
        const thread = ctx.ledger.getThread(rawTid as ThreadId);
        if (!thread) continue;
        checkedThreads += 1;
        const updatedMs = Date.parse(thread.updatedAt || thread.createdAt);
        const ageMs = Number.isFinite(updatedMs) ? Math.max(0, ctx.nowMs - updatedMs) : 0;

        if (thread.cwd) {
          threadCwds.push({
            cwd: thread.cwd,
            updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
          });
        }

        if (thread.status === "failed") {
          findings.push({
            kind: "worker_failed",
            severity: "urgent",
            subject: thread.id,
            summary: `failed worker "${thread.title}" (${thread.id})`,
            fingerprint: `worker_failed:${thread.id}`,
          });
        } else if (thread.status === "suspended") {
          findings.push({
            kind: "worker_suspended",
            severity: "warn",
            subject: thread.id,
            summary: `suspended worker "${thread.title}" (${thread.id})`,
            fingerprint: `worker_suspended:${thread.id}`,
          });
        } else if (thread.status === "ready_to_land" && ageMs > READY_TO_LAND_STALE_MS) {
          findings.push({
            kind: "worker_ready_stale",
            severity: "warn",
            subject: thread.id,
            summary: `unlanded worker "${thread.title}" (${thread.id}) ready_to_land for ${formatAgeMinutes(ageMs)}`,
            fingerprint: `worker_ready_stale:${thread.id}`,
          });
        } else if (thread.status === "active" && ageMs > ACTIVE_WORKER_SILENT_MS) {
          findings.push({
            kind: "worker_active_silent",
            severity: "warn",
            subject: thread.id,
            summary: `active worker "${thread.title}" (${thread.id}) silent for ${formatAgeMinutes(ageMs)}`,
            fingerprint: `worker_active_silent:${thread.id}`,
          });
        }
      }

      // 2. Topic-linked git repos (bounded parallel probes over thread cwds + trusted paths in standing bar).
      threadCwds.sort((a, b) => b.updatedMs - a.updatedMs);
      const repos = collectTopicRepoCandidates(
        topic,
        threadCwds.map((x) => x.cwd),
        ctx.dataDir,
        trustedRepoRoots,
      );
      const repoResults = await Promise.all(
        repos.map(async (repoPath) => ({ repoPath, st: await getGitState(repoPath) })),
      );
      checkedRepos = repoResults.length;
      repoResults.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
      for (const { st } of repoResults) {
        if (!st) continue;
        const label = path.basename(st.path);
        if (st.conflicts > 0) {
          const conflictSig = hashStrings([...(st.conflictPaths ?? [])].sort());
          findings.push({
            kind: "repo_conflict",
            severity: "urgent",
            subject: st.path,
            summary: `repo ${label} has ${st.conflicts} merge conflict(s)`,
            fingerprint: `repo_conflict:${st.path}:${st.conflicts}:${conflictSig}`,
          });
        }
        if (st.dirtyFiles > 0) {
          const parts: string[] = [];
          if (st.trackedDirtyFiles > 0) parts.push(`${st.trackedDirtyFiles} modified`);
          if (st.untrackedFiles > 0) parts.push(`${st.untrackedFiles} untracked`);
          const dirtySig = hashStrings(
            [...(st.trackedDirtyPaths ?? []), ...(st.untrackedPaths ?? [])].sort(),
          );
          findings.push({
            kind: "repo_dirty",
            severity: "warn",
            subject: st.path,
            summary: `repo ${label} dirty (${parts.join(", ")})`,
            fingerprint: `repo_dirty:${st.path}:${st.trackedDirtyFiles}:${st.untrackedFiles}:${dirtySig}`,
          });
        }
        if (st.ahead > 0) {
          findings.push({
            kind: "repo_unpushed",
            severity: "warn",
            subject: st.path,
            summary: `repo ${label}${st.branch ? ` (${st.branch})` : ""} ahead by ${st.ahead} unpushed commit(s)`,
            fingerprint: `repo_unpushed:${st.path}:${st.branch ?? "head"}:${st.ahead}`,
          });
        }
      }

      // 3. Lightweight relevant service probes.
      const corpus = topicCorpus(topic);
      if (LLMGW_TOPIC_RE.test(corpus)) {
        checkedProbes += 1;
        const probe = await getLlmgwHealth();
        if (!probe.ok) {
          const detailSig = hashStrings(probe.detail ? [probe.detail] : []);
          findings.push({
            kind: "service_unhealthy",
            severity: "urgent",
            subject: "llmgw",
            summary: `llmgw unhealthy at ${llmgwBaseUrl} (${probe.detail ?? "probe failed"})`,
            fingerprint: `service_unhealthy:llmgw:${llmgwBaseUrl}:${probe.status ?? "err"}:${detailSig}`,
          });
        }
      }
      if (FKD_TOPIC_RE.test(corpus) && (fkdLogPath || ctx.deps?.scanFkdLogErrors)) {
        checkedProbes += 1;
        const logRes = getFkdLogErrors();
        if (logRes.count > 0) {
          const errorSig = logRes.errorHash ?? hashStrings(logRes.sample ? [logRes.sample] : []);
          findings.push({
            kind: "fkd_log_errors",
            severity: logRes.count >= 5 ? "urgent" : "warn",
            subject: "fkd.log",
            summary: `fkd.log recorded ${logRes.count} fresh error(s)${logRes.sample ? `: ${logRes.sample}` : ""}`,
            fingerprint: `fkd_log_errors:${path.resolve(fkdLogPath || "fkd.log")}:${logRes.count}:${errorSig}`,
          });
        }
      }

      const maxSeverity: "ok" | "warn" | "urgent" = findings.some((f) => f.severity === "urgent")
        ? "urgent"
        : findings.length > 0
          ? "warn"
          : "ok";
      const digest = computeFindingsDigest(findings);
      const summaryText = findings.map((f) => `[${f.severity}] ${f.summary}`).join("; ");

      return {
        topicId: topic.id,
        findings,
        maxSeverity,
        digest,
        checkedThreads,
        checkedRepos,
        checkedProbes,
        summaryText,
      };
    },
  };
}
