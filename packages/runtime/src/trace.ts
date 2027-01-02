import type { BlobHash, BlobSpillRef, CompactToolCall } from "@pitchfork/core";
import { isBlobHash } from "@pitchfork/core";

export const MAX_COMPACT_TOOL_CALLS = 60;
export const MAX_COMPACT_TOOL_TEXT_CHARS = 120;
const MAX_TRACE_SPILLED_OUTPUT_CHARS = 64 * 1024;

export interface ParsedTraceRef {
  readonly logPath: string;
  readonly startSeq: number;
  readonly endSeq: number;
}

export interface ToolLinkage {
  readonly threadId?: string;
  readonly wikiPath?: string;
  readonly gitCommit?: string;
  readonly proposalId?: string;
}

export interface DetailedTraceToolCall extends ToolLinkage {
  readonly id?: string;
  readonly name: string;
  readonly args?: unknown;
  readonly output?: string;
  readonly summary?: string;
  readonly ok: boolean;
  readonly durationMs?: number;
}

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function stripTraceToolPrefix(raw: string): string {
  let name = raw.trim();
  if (name.startsWith("default_api:")) name = name.slice("default_api:".length);
  name = name.replace(/^mcp__.+?__/, "");
  name = name.replace(/^mcp_([A-Za-z0-9-]+)_\1_/, "");
  name = name.replace(/^mcp_[A-Za-z0-9-]+_/, "");
  return name;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonObjectStrict(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

/** Resolves the canonical bare tool name (strictly unwrapping complete `call_mcp_tool` JSON objects). */
export function resolveCanonicalToolName(tool: string, input?: unknown): string {
  const bare = stripTraceToolPrefix(tool);
  if (bare !== "call_mcp_tool") return bare;
  const obj = parseJsonObjectStrict(input);
  if (obj) {
    const inner = obj["ToolName"] ?? obj["toolName"];
    if (typeof inner === "string" && inner.trim()) {
      return stripTraceToolPrefix(inner);
    }
  }
  return bare;
}

function readEffectiveToolInput(tool: string, input?: unknown): Record<string, unknown> | null {
  const obj = parseJsonObjectStrict(input);
  if (!obj) return null;
  if (stripTraceToolPrefix(tool) === "call_mcp_tool") {
    const nested = parseJsonObjectStrict(obj["Arguments"] ?? obj["arguments"]);
    if (nested) return nested;
  }
  return obj;
}

function hasAnyLinkage(linkage: ToolLinkage | undefined): linkage is ToolLinkage {
  return Boolean(
    linkage && (linkage.threadId || linkage.wikiPath || linkage.gitCommit || linkage.proposalId),
  );
}

function spreadLinkage(linkage: ToolLinkage | undefined): ToolLinkage {
  if (!linkage) return {};
  return {
    ...(linkage.threadId ? { threadId: linkage.threadId } : {}),
    ...(linkage.wikiPath ? { wikiPath: linkage.wikiPath } : {}),
    ...(linkage.gitCommit ? { gitCommit: linkage.gitCommit } : {}),
    ...(linkage.proposalId ? { proposalId: linkage.proposalId } : {}),
  };
}

/**
 * Extracts `threadId` (for `thread_fork`) or `wikiPath` / `gitCommit` / `proposalId`
 * (for `wiki_propose`) strictly from complete, valid JSON outputs marked `ok: true`.
 *
 * Fail-closed: rejects missing/false `ok`, unparseable or truncated JSON (zero regex
 * fallback), error fields, and any `wiki_propose` status other than `"committed"` or
 * `"pending_approval"`.
 */
export function extractToolLinkage(
  tool: string,
  input?: unknown,
  _summary?: string,
  output?: string,
  ok?: boolean,
): ToolLinkage | undefined {
  if (ok !== true) return undefined;
  const canonical = resolveCanonicalToolName(tool, input);
  if (canonical !== "thread_fork" && canonical !== "wiki_propose") {
    return undefined;
  }
  const outputObj = parseJsonObjectStrict(output);
  if (!outputObj) return undefined;
  if (outputObj["ok"] !== true || outputObj["error"] !== undefined) {
    return undefined;
  }

  if (canonical === "thread_fork") {
    const threadRec = asRecord(outputObj["thread"]);
    const candidate =
      threadRec?.["id"] ?? outputObj["threadId"] ?? outputObj["thread_id"] ?? outputObj["id"];
    if (typeof candidate === "string" && candidate.startsWith("thr_")) {
      return { threadId: candidate };
    }
    return undefined;
  }

  const status = typeof outputObj["status"] === "string" ? outputObj["status"] : undefined;
  if (status !== "committed" && status !== "pending_approval") {
    return undefined;
  }

  const inputObj = readEffectiveToolInput(tool, input);
  let wikiPath: string | undefined;
  let gitCommit: string | undefined;
  let proposalId: string | undefined;

  const previewRec = asRecord(outputObj["preview"]);
  const proposalRec = asRecord(outputObj["proposal"]);
  const pathCand = previewRec?.["path"] ?? proposalRec?.["path"] ?? outputObj["path"];
  if (typeof pathCand === "string" && pathCand.trim().startsWith("/")) {
    wikiPath = pathCand.trim();
  } else if (inputObj && typeof inputObj["path"] === "string") {
    const trimmed = inputObj["path"].trim();
    if (trimmed.startsWith("/")) wikiPath = trimmed;
  }

  const commitCand = outputObj["gitCommit"] ?? outputObj["git_commit"] ?? outputObj["commit"];
  if (typeof commitCand === "string" && COMMIT_SHA_RE.test(commitCand.trim())) {
    gitCommit = commitCand.trim();
  }

  const propCand =
    proposalRec?.["id"] ?? outputObj["proposalId"] ?? outputObj["proposal_id"] ?? outputObj["id"];
  if (typeof propCand === "string" && propCand.startsWith("prop_")) {
    proposalId = propCand;
  }

  const out: ToolLinkage = {
    ...(wikiPath ? { wikiPath } : {}),
    ...(gitCommit ? { gitCommit } : {}),
    ...(proposalId ? { proposalId } : {}),
  };
  return hasAnyLinkage(out) ? out : undefined;
}

export function sanitizeCompactToolText(
  raw: string | undefined,
  maxChars = MAX_COMPACT_TOOL_TEXT_CHARS,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

const PREFERRED_LABEL_KEYS = [
  "path",
  "file_path",
  "filePath",
  "command",
  "cmd",
  "query",
  "url",
  "title",
  "design_id",
  "designId",
  "thread_id",
  "threadId",
  "task_id",
  "taskId",
  "page_id",
  "pageId",
  "id",
  "slug",
  "pattern",
  "selector",
  "ref",
  "action",
  "tabKind",
  "tab_kind",
  "script",
  "text",
];

export function deriveCompactToolLabel(_tool: string, input: unknown): string | undefined {
  if (typeof input === "string") {
    return sanitizeCompactToolText(input);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const rec = input as Record<string, unknown>;
  for (const key of PREFERRED_LABEL_KEYS) {
    const value = rec[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return sanitizeCompactToolText(value);
    }
  }
  for (const value of Object.values(rec)) {
    if (typeof value === "string" && value.trim().length > 0) {
      return sanitizeCompactToolText(value);
    }
  }
  return undefined;
}

interface MutableCollectedTool {
  readonly callId: string;
  name: string;
  label?: string;
  summary?: string;
  ok: boolean;
  finished: boolean;
  startedAtMs?: number;
  durationMs?: number;
  threadId?: string;
  wikiPath?: string;
  gitCommit?: string;
  proposalId?: string;
}

/**
 * Collects compact tool call metadata during a Main turn (capped at 60 items,
 * ~120 chars per label/summary, zero raw tool payloads).
 */
export class CompactToolCallCollector {
  readonly #ordered: MutableCollectedTool[] = [];
  readonly #byCallId = new Map<string, MutableCollectedTool>();

  recordCall(callId: string, tool: string, input: unknown, nowMs = Date.now()): void {
    const cleanName = tool.trim() || "tool";
    const label = deriveCompactToolLabel(cleanName, input);
    const existing = callId ? this.#byCallId.get(callId) : undefined;
    if (existing) {
      existing.name = cleanName;
      if (label !== undefined) existing.label = label;
      if (existing.startedAtMs === undefined) existing.startedAtMs = nowMs;
      return;
    }
    if (this.#ordered.length >= MAX_COMPACT_TOOL_CALLS) {
      return;
    }
    const entry: MutableCollectedTool = {
      callId,
      name: cleanName,
      ...(label !== undefined ? { label } : {}),
      ok: true,
      finished: false,
      startedAtMs: nowMs,
    };
    this.#ordered.push(entry);
    if (callId) {
      this.#byCallId.set(callId, entry);
    }
  }

  recordResult(
    callId: string,
    tool: string,
    ok: boolean,
    summary?: string,
    nowMs = Date.now(),
    linkage?: ToolLinkage,
  ): void {
    const cleanName = tool.trim() || "tool";
    const cleanSummary = sanitizeCompactToolText(summary);
    const existing = callId ? this.#byCallId.get(callId) : undefined;
    if (existing) {
      existing.ok = ok;
      existing.finished = true;
      if (cleanSummary !== undefined) existing.summary = cleanSummary;
      if (existing.startedAtMs !== undefined) {
        existing.durationMs = Math.max(0, Math.round(nowMs - existing.startedAtMs));
      }
      if (linkage?.threadId) existing.threadId = linkage.threadId;
      if (linkage?.wikiPath) existing.wikiPath = linkage.wikiPath;
      if (linkage?.gitCommit) existing.gitCommit = linkage.gitCommit;
      if (linkage?.proposalId) existing.proposalId = linkage.proposalId;
      return;
    }
    if (this.#ordered.length >= MAX_COMPACT_TOOL_CALLS) {
      return;
    }
    const entry: MutableCollectedTool = {
      callId,
      name: cleanName,
      ...(cleanSummary !== undefined ? { summary: cleanSummary } : {}),
      ok,
      finished: true,
      ...spreadLinkage(linkage),
    };
    this.#ordered.push(entry);
    if (callId) {
      this.#byCallId.set(callId, entry);
    }
  }

  toCompactToolCalls(): CompactToolCall[] {
    return this.#ordered.slice(0, MAX_COMPACT_TOOL_CALLS).map((item) => ({
      name: item.name,
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.summary !== undefined ? { summary: item.summary } : {}),
      ok: item.finished ? item.ok : false,
      ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      ...spreadLinkage(item),
    }));
  }
}

export function parseTraceRef(traceRef: string): ParsedTraceRef | null {
  if (typeof traceRef !== "string") return null;
  const hashIdx = traceRef.lastIndexOf("#");
  if (hashIdx <= 0) return null;
  const logPath = traceRef.slice(0, hashIdx).trim();
  const rangePart = traceRef.slice(hashIdx + 1).trim();
  const rangeMatch = /^(\d+)-(\d+)$/.exec(rangePart);
  if (!logPath || !rangeMatch) return null;
  const startSeq = Number(rangeMatch[1]);
  const endSeq = Number(rangeMatch[2]);
  if (
    !Number.isSafeInteger(startSeq) ||
    !Number.isSafeInteger(endSeq) ||
    startSeq < 1 ||
    endSeq < startSeq
  ) {
    return null;
  }
  return { logPath, startSeq, endSeq };
}

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readSpilledString(
  spill: unknown,
  resolveBlob?: (hash: BlobHash) => string | null,
): string | undefined {
  if (!spill || typeof spill !== "object" || Array.isArray(spill)) return undefined;
  const rec = spill as Partial<BlobSpillRef>;
  if (resolveBlob && typeof rec.blobHash === "string" && isBlobHash(rec.blobHash)) {
    const content = resolveBlob(rec.blobHash);
    if (content !== null) {
      return content.length > MAX_TRACE_SPILLED_OUTPUT_CHARS
        ? `${content.slice(0, MAX_TRACE_SPILLED_OUTPUT_CHARS)}... [truncated]`
        : content;
    }
  }
  return typeof rec.preview === "string" ? rec.preview : undefined;
}

interface MutableDetailedTool {
  id?: string;
  name: string;
  args?: unknown;
  output?: string;
  summary?: string;
  ok: boolean;
  finished: boolean;
  startedAtMs?: number;
  durationMs?: number;
  threadId?: string;
  wikiPath?: string;
  gitCommit?: string;
  proposalId?: string;
}

/**
 * Extracts paired tool calls from segment JSONL trace events.
 * Supports Pitchfork's native `tool_call`/`tool_result` events as well as
 * `tool_start`/`tool_end` shapes.
 */
export function extractTraceTools(
  events: readonly Record<string, unknown>[],
  resolveBlob?: (hash: BlobHash) => string | null,
): DetailedTraceToolCall[] {
  const ordered: MutableDetailedTool[] = [];
  const byId = new Map<string, MutableDetailedTool>();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const kind = ev["kind"];
    const tsMs = parseIsoMs(ev["ts"]);

    if (kind === "tool_call" || kind === "tool_start") {
      const id =
        typeof ev["callId"] === "string"
          ? ev["callId"]
          : typeof ev["id"] === "string"
            ? ev["id"]
            : undefined;
      const name =
        typeof ev["tool"] === "string"
          ? ev["tool"]
          : typeof ev["name"] === "string"
            ? ev["name"]
            : "tool";
      let args = ev["input"] !== undefined ? ev["input"] : ev["args"];
      if (ev["spilledInput"]) {
        const spilled = readSpilledString(ev["spilledInput"], resolveBlob);
        if (spilled !== undefined) {
          try {
            args = JSON.parse(spilled);
          } catch {
            args = spilled;
          }
        }
      }
      const existing = id ? byId.get(id) : undefined;
      if (existing) {
        existing.name = name;
        if (args !== undefined) existing.args = args;
        if (tsMs !== undefined && existing.startedAtMs === undefined) existing.startedAtMs = tsMs;
      } else {
        const item: MutableDetailedTool = {
          ...(id !== undefined ? { id } : {}),
          name,
          ...(args !== undefined ? { args } : {}),
          ok: true,
          finished: false,
          ...(tsMs !== undefined ? { startedAtMs: tsMs } : {}),
        };
        ordered.push(item);
        if (id) byId.set(id, item);
      }
      continue;
    }

    if (kind === "tool_result" || kind === "tool_end") {
      const id =
        typeof ev["callId"] === "string"
          ? ev["callId"]
          : typeof ev["id"] === "string"
            ? ev["id"]
            : undefined;
      const name =
        typeof ev["tool"] === "string"
          ? ev["tool"]
          : typeof ev["name"] === "string"
            ? ev["name"]
            : "tool";
      const ok = ev["ok"] === true;
      const summary = typeof ev["summary"] === "string" ? ev["summary"] : undefined;
      let output =
        typeof ev["output"] === "string"
          ? ev["output"]
          : ev["output"] !== undefined
            ? JSON.stringify(ev["output"])
            : undefined;
      if (ev["spilledOutput"]) {
        const spilled = readSpilledString(ev["spilledOutput"], resolveBlob);
        if (spilled !== undefined) output = spilled;
      }
      const explicitDuration =
        typeof ev["durationMs"] === "number" && Number.isFinite(ev["durationMs"])
          ? Math.max(0, Math.round(ev["durationMs"]))
          : undefined;
      const explicitLinkage: ToolLinkage = ok
        ? {
            ...(typeof ev["threadId"] === "string" && ev["threadId"].trim()
              ? { threadId: ev["threadId"].trim() }
              : {}),
            ...(typeof ev["wikiPath"] === "string" && ev["wikiPath"].trim()
              ? { wikiPath: ev["wikiPath"].trim() }
              : {}),
            ...(typeof ev["gitCommit"] === "string" && ev["gitCommit"].trim()
              ? { gitCommit: ev["gitCommit"].trim() }
              : {}),
            ...(typeof ev["proposalId"] === "string" && ev["proposalId"].trim()
              ? { proposalId: ev["proposalId"].trim() }
              : {}),
          }
        : {};

      const existing = id ? byId.get(id) : undefined;
      const inferredLinkage = ok
        ? extractToolLinkage(existing?.name ?? name, existing?.args, summary, output, ok)
        : undefined;
      const mergedLinkage: ToolLinkage = {
        ...spreadLinkage(inferredLinkage),
        ...spreadLinkage(explicitLinkage),
      };
      if (existing) {
        existing.ok = ok;
        existing.finished = true;
        if (summary !== undefined) existing.summary = summary;
        if (output !== undefined) existing.output = output;
        if (mergedLinkage.threadId) existing.threadId = mergedLinkage.threadId;
        if (mergedLinkage.wikiPath) existing.wikiPath = mergedLinkage.wikiPath;
        if (mergedLinkage.gitCommit) existing.gitCommit = mergedLinkage.gitCommit;
        if (mergedLinkage.proposalId) existing.proposalId = mergedLinkage.proposalId;
        if (explicitDuration !== undefined) {
          existing.durationMs = explicitDuration;
        } else if (tsMs !== undefined && existing.startedAtMs !== undefined) {
          existing.durationMs = Math.max(0, Math.round(tsMs - existing.startedAtMs));
        }
      } else {
        const item: MutableDetailedTool = {
          ...(id !== undefined ? { id } : {}),
          name,
          ...(summary !== undefined ? { summary } : {}),
          ...(output !== undefined ? { output } : {}),
          ok,
          finished: true,
          ...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
          ...spreadLinkage(mergedLinkage),
        };
        ordered.push(item);
        if (id) byId.set(id, item);
      }
    }
  }

  return ordered.map((item) => ({
    ...(item.id !== undefined ? { id: item.id } : {}),
    name: item.name,
    ...(item.args !== undefined ? { args: item.args } : {}),
    ...(item.output !== undefined ? { output: item.output } : {}),
    ...(item.summary !== undefined ? { summary: item.summary } : {}),
    ok: item.finished ? item.ok : false,
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...spreadLinkage(item),
  }));
}

export function extractCompactToolCallsFromEvents(
  events: readonly Record<string, unknown>[],
): CompactToolCall[] {
  const detailed = extractTraceTools(events);
  return detailed.slice(0, MAX_COMPACT_TOOL_CALLS).map((item) => {
    const label = deriveCompactToolLabel(item.name, item.args);
    const summary = sanitizeCompactToolText(item.summary ?? item.output);
    return {
      name: item.name,
      ...(label !== undefined ? { label } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ok: item.ok,
      ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      ...spreadLinkage(item),
    };
  });
}
