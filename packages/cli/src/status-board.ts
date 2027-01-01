import fs from "node:fs";
import path from "node:path";
import type {
  ActiveTurnSnapshot,
  StatusBoardItem,
  StatusBoardSnapshot,
  StatusBoardWorkerPhase,
  ThreadEvent,
  ThreadRecord,
  TopicRecord,
  TriageMode,
} from "@pitchfork/core";
import { DEFAULT_TRIAGE, formatReflectionSummary, isMonologueOrigin } from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";
import { readInboxCompat } from "./attention-compat.js";
import { tasksStoreFor } from "./extensions/tasks.js";
import { topicsStoreFor } from "./extensions/topics.js";
import { triageControllerFor } from "./extensions/triage.js";
import type { SettingsStore } from "./settings.js";

const BURST_WINDOW_MS = 10_000;
const RECENTLY_DONE_LIMIT = 15;
const LEDGER_SEQ_MARKER_RE = /\[ledger_seq:(\d+)\]/;
const TAIL_READ_BYTES = 32 * 1024;
const MAX_TAIL_CACHE_ENTRIES = 256;
const PROGRESS_EMIT_COALESCE_MS = 150;

export interface WorkerProgress {
  readonly phase?: StatusBoardWorkerPhase;
  readonly currentAction?: string;
}

export type WorkerProgressEvent =
  | ThreadEvent
  | {
      readonly kind: "tool_call";
      readonly callId?: string;
      readonly tool: string;
      readonly input?: unknown;
    }
  | {
      readonly kind: "tool_result";
      readonly callId?: string;
      readonly tool: string;
      readonly ok?: boolean;
      readonly summary?: string;
    }
  | {
      readonly kind: "message";
      readonly actor: string;
      readonly text: string;
    }
  | {
      readonly kind: string;
      readonly [key: string]: unknown;
    };

interface TailCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly events: readonly ThreadEvent[];
}

const threadLogTailCache = new Map<string, TailCacheEntry>();

export function clearThreadLogTailCache(): void {
  threadLogTailCache.clear();
}

function setTailCache(key: string, entry: TailCacheEntry): void {
  if (threadLogTailCache.has(key)) {
    threadLogTailCache.delete(key);
  } else if (threadLogTailCache.size >= MAX_TAIL_CACHE_ENTRIES) {
    const oldest = threadLogTailCache.keys().next().value;
    if (oldest !== undefined) threadLogTailCache.delete(oldest);
  }
  threadLogTailCache.set(key, entry);
}

/**
 * Reads at most the last 32KB of a worker's thread log JSONL in O(1), caching parsed
 * events by `(mtimeMs, size)` so repeated Status Board reads do not hammer disk.
 */
export function readThreadLogTailEvents(dataDir: string, logPath: string): readonly ThreadEvent[] {
  if (!dataDir || !logPath) return [];
  const resolvedRoot = path.resolve(dataDir);
  const absPath = path.resolve(resolvedRoot, logPath);
  const rel = path.relative(resolvedRoot, absPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return [];
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    threadLogTailCache.delete(absPath);
    return [];
  }

  const cached = threadLogTailCache.get(absPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.events;
  }

  if (stat.size <= 0) {
    const empty: readonly ThreadEvent[] = [];
    setTailCache(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, events: empty });
    return empty;
  }

  const readLen = Math.min(stat.size, TAIL_READ_BYTES);
  const startOffset = stat.size - readLen;
  let text = "";
  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    threadLogTailCache.delete(absPath);
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }

  if (startOffset > 0) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline === -1) {
      const empty: readonly ThreadEvent[] = [];
      setTailCache(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, events: empty });
      return empty;
    }
    text = text.slice(firstNewline + 1);
  }

  const events: ThreadEvent[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as ThreadEvent;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
        events.push(parsed);
      }
    } catch {
      // Skip partial or corrupted lines safely.
    }
  }

  setTailCache(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, events });
  return events;
}

const SHELL_TOOLS = new Set([
  "run_command",
  "bash",
  "shell",
  "exec_command",
  "execute_command",
  "run_shell_command",
  "run_terminal_cmd",
  "terminal",
  "commandexecution",
]);

const READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "open_file",
  "cat",
  "head",
  "read",
]);

const SEARCH_TOOLS = new Set([
  "grep",
  "grep_search",
  "rg",
  "ripgrep",
  "search_files",
  "find_in_files",
  "codebase_search",
]);

const LIST_TOOLS = new Set(["find", "find_by_name", "glob", "list_dir", "ls", "list_files"]);

const EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "str_replace_editor",
  "create_file",
  "patch_file",
  "filechange",
  "edit",
  "write",
]);

const VERB_PARTICIPLES: Readonly<Record<string, string>> = {
  read: "Reading",
  get: "Reading",
  fetch: "Fetching",
  load: "Loading",
  show: "Viewing",
  view: "Viewing",
  inspect: "Inspecting",
  list: "Listing",
  find: "Finding",
  search: "Searching",
  query: "Querying",
  write: "Writing",
  edit: "Editing",
  update: "Updating",
  create: "Creating",
  add: "Adding",
  set: "Setting",
  put: "Saving",
  save: "Saving",
  patch: "Patching",
  replace: "Editing",
  apply: "Applying",
  build: "Building",
  generate: "Generating",
  make: "Creating",
  post: "Posting",
  send: "Sending",
  reply: "Replying",
  resolve: "Resolving",
  archive: "Archiving",
  delete: "Removing",
  remove: "Removing",
  move: "Moving",
  run: "Running",
  exec: "Running",
  execute: "Running",
  check: "Checking",
  test: "Testing",
  verify: "Verifying",
  validate: "Validating",
  lint: "Linting",
  sync: "Syncing",
  extract: "Extracting",
  diff: "Comparing",
  compare: "Comparing",
  commit: "Committing",
  push: "Pushing",
  pull: "Pulling",
  merge: "Merging",
  clone: "Cloning",
  install: "Installing",
  start: "Starting",
  stop: "Stopping",
  open: "Opening",
  close: "Closing",
  watch: "Watching",
  wait: "Waiting",
  schedule: "Scheduling",
  manage: "Managing",
  invoke: "Running",
  call: "Running",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeToolCall(
  rawTool: string,
  input: unknown,
): { readonly tool: string; readonly input: unknown } {
  let tool = rawTool.trim();
  let effectiveInput = input;

  // Strip namespace prefixes like `default_api:` or `functions.`
  tool = tool.replace(/^[a-z0-9_-]+:/i, "").replace(/^functions\./i, "");

  // Unwrap lazy MCP wrapper tools like `call_mcp_tool`
  const lower = tool.toLowerCase();
  if (lower === "call_mcp_tool" || lower === "mcp_call_tool") {
    const rec = asRecord(input);
    const wrappedName =
      (typeof rec?.["ToolName"] === "string" && rec["ToolName"]) ||
      (typeof rec?.["toolName"] === "string" && rec["toolName"]) ||
      (typeof rec?.["tool"] === "string" && rec["tool"]);
    if (wrappedName) {
      tool = wrappedName.trim();
      effectiveInput = rec?.["Arguments"] ?? rec?.["arguments"] ?? rec?.["args"] ?? input;
    }
  }

  // Strip all MCP prefixes (`mcp_pitchfork_pitchfork_`, `mcp__server__`, `mcp_<srv>_<srv>_`, `mcp_`)
  tool = tool.replace(/^mcp_pitchfork_pitchfork_/i, "");
  tool = tool.replace(/^mcp_pitchfork_/i, "");
  tool = tool.replace(/^mcp__.*?__/i, "");
  tool = tool.replace(/^mcp_([a-z0-9-]+)_\1_/i, "");
  tool = tool.replace(/^mcp_/i, "");
  if (tool.includes("__")) {
    const tail = tool.slice(tool.lastIndexOf("__") + 2);
    if (tail.length > 0) tool = tail;
  }

  return { tool: tool.trim().toLowerCase(), input: effectiveInput };
}

function sanitizeBasename(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (
    !cleaned ||
    cleaned.includes("\n") ||
    cleaned.includes("\r") ||
    /[{}[\]]/.test(cleaned) ||
    /^https?:\/\//i.test(cleaned)
  ) {
    return undefined;
  }
  const normalized = cleaned.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  const base = parts[parts.length - 1];
  if (!base || base === "." || base === "..") return undefined;
  if (base.length > 36) return `${base.slice(0, 33)}...`;
  return base;
}

function extractPatchFilePath(text: string): string | undefined {
  const applyMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m.exec(text);
  if (applyMatch?.[1]) return sanitizeBasename(applyMatch[1]);
  const diffMatch = /^\+\+\+\s+(?:b\/)?([^\r\n\t]+)/m.exec(text);
  if (diffMatch?.[1] && diffMatch[1] !== "/dev/null") return sanitizeBasename(diffMatch[1]);
  return undefined;
}

function extractFileBasename(input: unknown): string | undefined {
  if (typeof input === "string") {
    return extractPatchFilePath(input) ?? sanitizeBasename(input);
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      const found = extractFileBasename(item);
      if (found) return found;
    }
    return undefined;
  }
  const rec = asRecord(input);
  if (!rec) return undefined;

  const pathKeys = [
    "Path",
    "path",
    "file_path",
    "filePath",
    "TargetFile",
    "targetFile",
    "target_file",
    "AbsolutePath",
    "absolutePath",
    "File",
    "file",
    "filename",
    "fileName",
    "DirectoryPath",
    "directoryPath",
    "SearchPath",
    "searchPath",
  ];
  for (const key of pathKeys) {
    const val = rec[key];
    if (typeof val === "string") {
      const base = sanitizeBasename(val);
      if (base) return base;
    }
  }

  for (const patchKey of ["patch", "diff", "input", "content"]) {
    const val = rec[patchKey];
    if (typeof val === "string") {
      const base = extractPatchFilePath(val);
      if (base) return base;
    }
  }

  if (Array.isArray(rec["changes"])) {
    return extractFileBasename(rec["changes"]);
  }

  return undefined;
}

function extractArgvCommand(arr: readonly unknown[]): string {
  const strs = arr.filter((x): x is string => typeof x === "string");
  for (let i = 0; i < strs.length - 1; i++) {
    const token = strs[i]!;
    if (token === "-c" || token === "-lc" || token === "-cl") {
      return strs[i + 1] ?? "";
    }
  }
  return strs.join(" ");
}

function extractCommandString(input: unknown): string {
  if (typeof input === "string") return input.trim();
  if (Array.isArray(input)) return extractArgvCommand(input).trim();
  const rec = asRecord(input);
  if (!rec) return "";
  for (const key of ["CommandLine", "commandLine", "command", "cmd", "script", "args"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
    if (Array.isArray(val)) {
      const joined = extractArgvCommand(val).trim();
      if (joined.length > 0) return joined;
    }
  }
  return "";
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function extractReadCmdTarget(segment: string): string | undefined {
  const tokens = segment.split(/\s+/).filter(Boolean);
  // Skip leading env vars and command itself (cat/head/tail/bat/less)
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
  idx++; // skip command token
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "|") break;
    if (tok === "-n" || tok === "-c" || tok === "--lines" || tok === "--bytes") {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx++;
      continue;
    }
    return sanitizeBasename(tok);
  }
  return undefined;
}

function classifyShellSegment(segment: string): WorkerProgress | null {
  // 1. Wrapping up: git commit / status / diff / log (checked before testing so commit messages mentioning "test" don't misclassify)
  if (/\bgit\s+(?:-[^\s]+\s+)*commit\b/i.test(segment)) {
    return { phase: "wrapping_up", currentAction: "Committing changes" };
  }
  if (/\bgit\s+(?:-[^\s]+\s+)*(?:status|diff)\b/i.test(segment)) {
    return { phase: "wrapping_up", currentAction: "Reviewing diff" };
  }
  if (/\bgit\s+(?:-[^\s]+\s+)*log\b/i.test(segment)) {
    return { phase: "wrapping_up", currentAction: "Reviewing git log" };
  }

  // 2. Testing: playwright / qa / test suites / build & typecheck / lint
  if (/\bplaywright\b|\bqa\.m?js\b|\bqa\.ts\b|(?:^|[\s/])qa(?:\s|$)/i.test(segment)) {
    return { phase: "testing", currentAction: "Verifying UI screenshots" };
  }
  if (
    /\b(?:vitest|pytest|jest)\b|\bcargo\s+test\b|\bgo\s+test\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|check)\b/i.test(
      segment,
    )
  ) {
    return { phase: "testing", currentAction: "Running tests" };
  }
  if (
    /\b(?:tsc|typecheck)\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck)\b|\bcargo\s+(?:build|check)\b/i.test(
      segment,
    )
  ) {
    return { phase: "testing", currentAction: "Building & typechecking" };
  }
  if (/\b(?:biome|eslint|lint)\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?lint\b/i.test(segment)) {
    return { phase: "testing", currentAction: "Running linter" };
  }

  // 3. Building: package installs
  if (/\b(?:pnpm|npm|yarn|bun)\s+(?:add|install|i)\b|\bcargo\s+add\b/i.test(segment)) {
    return { phase: "building", currentAction: "Installing dependencies" };
  }

  // 4. Researching: rg / grep / find / ls / cat / head
  if (/(?:^|\s)(?:rg|grep|egrep|fgrep|ripgrep)\b/i.test(segment)) {
    return { phase: "researching", currentAction: "Searching code" };
  }
  if (/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:find|fd|ls|tree)\b/i.test(segment)) {
    return { phase: "researching", currentAction: "Browsing files" };
  }
  if (/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:cat|head|tail|bat|less)\b/i.test(segment)) {
    const base = extractReadCmdTarget(segment);
    return {
      phase: "researching",
      currentAction: base ? `Reading ${base}` : "Reading files",
    };
  }

  return null;
}

function classifyShellCommand(rawCommand: string): WorkerProgress {
  if (!rawCommand) {
    return { currentAction: "Running command" };
  }
  const segments = splitShellSegments(rawCommand);
  for (let i = segments.length - 1; i >= 0; i--) {
    const matched = classifyShellSegment(segments[i]!);
    if (matched) return matched;
  }

  // Clean fallback: pick the last non-cd executable name, never raw JSON or long paths.
  for (let i = segments.length - 1; i >= 0; i--) {
    const tokens = segments[i]!.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
    const bin = tokens[idx];
    if (!bin || bin === "cd" || bin === "export") continue;
    const base = sanitizeBasename(bin);
    if (base && /^[a-zA-Z0-9._-]{1,24}$/.test(base)) {
      return { currentAction: `Running ${base}` };
    }
  }
  return { currentAction: "Running command" };
}

function formatFallbackToolAction(normalizedTool: string, input: unknown): string {
  const spaced = normalizedTool
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .toLowerCase();
  const rawWords = spaced.split(/\s+/).filter((w) => w.length > 0 && w !== "mcp");
  if (rawWords.length === 0) return "Running tool";

  const first = rawWords[0]!;
  const last = rawWords[rawWords.length - 1]!;
  const firstVerb = VERB_PARTICIPLES[first];
  const lastVerb = rawWords.length >= 2 ? VERB_PARTICIPLES[last] : undefined;

  if (firstVerb) {
    const subject = rawWords.slice(1, 4).join(" ");
    if (subject) return `${firstVerb} ${subject}`;
    const base = extractFileBasename(input);
    return base ? `${firstVerb} ${base}` : `${firstVerb} item`;
  }
  if (lastVerb) {
    const subject = rawWords.slice(0, Math.min(3, rawWords.length - 1)).join(" ");
    return subject ? `${lastVerb} ${subject}` : `${lastVerb} item`;
  }
  return `Running ${rawWords.slice(0, 3).join(" ")}`;
}

function classifyToolCall(rawTool: string, input: unknown): WorkerProgress {
  const { tool, input: effectiveInput } = normalizeToolCall(rawTool, input);
  if (!tool) return {};

  if (SHELL_TOOLS.has(tool)) {
    return classifyShellCommand(extractCommandString(effectiveInput));
  }

  if (READ_TOOLS.has(tool)) {
    const base = extractFileBasename(effectiveInput);
    return {
      phase: "researching",
      currentAction: base ? `Reading ${base}` : "Reading file",
    };
  }

  if (SEARCH_TOOLS.has(tool)) {
    return { phase: "researching", currentAction: "Searching codebase" };
  }

  if (LIST_TOOLS.has(tool)) {
    const base = extractFileBasename(effectiveInput);
    return {
      phase: "researching",
      currentAction: base ? `Browsing ${base}` : "Browsing files",
    };
  }

  if (tool === "search_web" || tool === "web_search") {
    return { phase: "researching", currentAction: "Searching web" };
  }

  if (tool === "read_url_content" || tool === "fetch_url" || tool === "web_fetch") {
    return { phase: "researching", currentAction: "Reading web page" };
  }

  if (tool === "wiki_read" || tool === "wiki_tree" || tool === "wiki_search") {
    return { phase: "researching", currentAction: "Reading wiki" };
  }

  if (tool === "wiki_propose" || tool === "wiki_write" || tool === "wiki_edit") {
    return { phase: "building", currentAction: "Updating wiki" };
  }

  if (tool === "ledger_search") {
    return { phase: "researching", currentAction: "Searching ledger" };
  }

  if (tool === "ledger_read") {
    return { phase: "researching", currentAction: "Reading ledger" };
  }

  if (tool === "thread_read") {
    return { phase: "researching", currentAction: "Reading thread" };
  }

  if (tool === "thread_peers" || tool === "board_read") {
    return { phase: "researching", currentAction: "Checking peer updates" };
  }

  if (tool === "git_status" || tool === "git_diff" || tool === "git_pr_status") {
    return { phase: "wrapping_up", currentAction: "Reviewing diff" };
  }

  if (EDIT_TOOLS.has(tool)) {
    const base = extractFileBasename(effectiveInput);
    return {
      phase: "building",
      currentAction: base ? `Editing ${base}` : "Editing files",
    };
  }

  if (tool === "pages_create" || tool === "pages_edit") {
    return { phase: "building", currentAction: "Writing page" };
  }

  if (tool === "pages_read" || tool === "pages_list" || tool === "pages_comments") {
    return { phase: "researching", currentAction: "Reading page" };
  }

  if (
    tool === "designs_create" ||
    tool === "designs_write_screen" ||
    tool === "designs_board_update" ||
    tool === "designs_edit"
  ) {
    return { phase: "building", currentAction: "Updating design" };
  }

  if (
    tool === "designs_read" ||
    tool === "designs_list" ||
    tool === "design_inspect" ||
    tool === "design_image" ||
    tool === "design_diff" ||
    tool === "design_extract_tokens"
  ) {
    return { phase: "researching", currentAction: "Inspecting design" };
  }

  return { currentAction: formatFallbackToolAction(tool, effectiveInput) };
}

/**
 * Pure helper classifying a worker's recent thread events (plus optional live active turn)
 * into a 4-phase lifecycle label and plain-English current action.
 */
export function deriveWorkerProgress(
  events: readonly WorkerProgressEvent[],
  activeTurn?: ActiveTurnSnapshot,
): WorkerProgress {
  type Step =
    | { readonly kind: "tool"; readonly tool: string; readonly input?: unknown }
    | { readonly kind: "assistant_text" };

  const steps: Step[] = [];
  const seenCallIds = new Set<string>();

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.kind === "tool_call" && typeof event["tool"] === "string") {
      const callId = typeof event["callId"] === "string" ? event["callId"] : undefined;
      if (callId) seenCallIds.add(callId);
      steps.push({ kind: "tool", tool: event["tool"], input: event["input"] });
    } else if (event.kind === "tool_result" && typeof event["tool"] === "string") {
      const callId = typeof event["callId"] === "string" ? event["callId"] : undefined;
      // Only synthesize from tool_result when the matching tool_call was before our 32KB tail window.
      if (!callId || !seenCallIds.has(callId)) {
        steps.push({ kind: "tool", tool: event["tool"] });
      }
    } else if (
      event.kind === "message" &&
      event["actor"] === "assistant" &&
      typeof event["text"] === "string" &&
      event["text"].trim().length > 0
    ) {
      steps.push({ kind: "assistant_text" });
    }
  }

  if (activeTurn) {
    let lastPending: { readonly tool: string; readonly input?: unknown } | undefined;
    for (const tc of activeTurn.tools) {
      if (!seenCallIds.has(tc.callId)) {
        seenCallIds.add(tc.callId);
        steps.push({ kind: "tool", tool: tc.tool, input: tc.input });
      }
      if (tc.status === "pending") {
        lastPending = { tool: tc.tool, input: tc.input };
      }
    }
    if (lastPending) {
      steps.push({ kind: "tool", tool: lastPending.tool, input: lastPending.input });
    } else if (activeTurn.streamingText.trim().length > 0) {
      steps.push({ kind: "assistant_text" });
    }
  }

  let hasPostResearchWork = false;
  let lastKnownPhase: StatusBoardWorkerPhase | undefined;
  let latest: WorkerProgress = {};

  for (const step of steps) {
    if (step.kind === "tool") {
      const classified = classifyToolCall(step.tool, step.input);
      const phase = classified.phase ?? lastKnownPhase;
      if (classified.phase) {
        lastKnownPhase = classified.phase;
        if (
          classified.phase === "building" ||
          classified.phase === "testing" ||
          classified.phase === "wrapping_up"
        ) {
          hasPostResearchWork = true;
        }
      }
      if (phase || classified.currentAction) {
        latest = {
          ...(phase ? { phase } : {}),
          ...(classified.currentAction ? { currentAction: classified.currentAction } : {}),
        };
      }
    } else if (step.kind === "assistant_text" && hasPostResearchWork) {
      lastKnownPhase = "wrapping_up";
      latest = { phase: "wrapping_up", currentAction: "Writing summary" };
    }
  }

  return latest;
}

interface WorkerLiveState {
  hasPostResearchWork: boolean;
  lastPhase?: StatusBoardWorkerPhase;
  lastEmittedKey?: string;
  pendingTools: Set<string>;
}

interface StatusBoardCacheState {
  boardVersion: number;
  cachedSeq: number;
  cachedVersion: number;
  snapshot: StatusBoardSnapshot | null;
  inFlight: Promise<StatusBoardSnapshot> | null;
  inFlightSeq: number;
  inFlightVersion: number;
  unsubscribe?: () => void;
}

const STATUS_BOARD_INVALIDATING_EVENTS = new Set<string>([
  "status_board_updated",
  "thread_updated",
  "approval_created",
  "approval_resolved",
  "wiki_proposal_created",
  "wiki_proposal_resolved",
  "extension_updated",
  "inbox_updated",
]);

const statusBoardCache = new WeakMap<PitchforkRuntime, StatusBoardCacheState>();

function ensureStatusBoardCache(runtime: PitchforkRuntime): StatusBoardCacheState {
  let state = statusBoardCache.get(runtime);
  if (state) return state;
  state = {
    boardVersion: 0,
    cachedSeq: -1,
    cachedVersion: -1,
    snapshot: null,
    inFlight: null,
    inFlightSeq: -1,
    inFlightVersion: -1,
  };
  state.unsubscribe = runtime.onEvent((event) => {
    if (STATUS_BOARD_INVALIDATING_EVENTS.has(event.type)) {
      state!.boardVersion += 1;
      state!.snapshot = null;
    }
  });
  statusBoardCache.set(runtime, state);
  return state;
}

export function bumpStatusBoardVersion(runtime: PitchforkRuntime): number {
  const state = ensureStatusBoardCache(runtime);
  state.boardVersion += 1;
  state.snapshot = null;
  return state.boardVersion;
}

export function getStatusBoardVersion(runtime: PitchforkRuntime): number {
  return ensureStatusBoardCache(runtime).boardVersion;
}

export function clearStatusBoardCache(runtime?: PitchforkRuntime): void {
  if (!runtime) return;
  const state = statusBoardCache.get(runtime);
  if (!state) return;
  state.unsubscribe?.();
  state.snapshot = null;
  state.inFlight = null;
  statusBoardCache.delete(runtime);
}

/**
 * Watches live worker tool/text events on `runtime` and emits coalesced `status_board_updated`
 * notifications whenever a running worker's derived `(phase, currentAction)` changes.
 */
export function attachStatusBoardProgressListener(runtime: PitchforkRuntime): () => void {
  ensureStatusBoardCache(runtime);
  const states = new Map<string, WorkerLiveState>();
  let lastEmitAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const scheduleEmit = () => {
    if (closed) return;
    const now = Date.now();
    const elapsed = now - lastEmitAt;
    if (elapsed >= PROGRESS_EMIT_COALESCE_MS) {
      lastEmitAt = now;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
      }
      runtime.emitStatusBoardUpdated();
      return;
    }
    if (!pendingTimer) {
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        if (closed) return;
        lastEmitAt = Date.now();
        runtime.emitStatusBoardUpdated();
      }, PROGRESS_EMIT_COALESCE_MS - elapsed);
    }
  };

  const getState = (ownerId: string): WorkerLiveState => {
    let st = states.get(ownerId);
    if (!st) {
      st = { hasPostResearchWork: false, pendingTools: new Set() };
      states.set(ownerId, st);
    }
    return st;
  };

  const maybeNotify = (ownerId: string, progress: WorkerProgress) => {
    const key = `${progress.phase ?? ""}|${progress.currentAction ?? ""}`;
    if (key === "|") return;
    const st = getState(ownerId);
    if (st.lastEmittedKey === key) return;
    st.lastEmittedKey = key;
    scheduleEmit();
  };

  const unsubscribe = runtime.onEvent((event) => {
    if (closed) return;
    switch (event.type) {
      case "tool_call": {
        if (event.ownerId === "main") return;
        const st = getState(event.ownerId);
        st.pendingTools.add(event.callId);
        const classified = classifyToolCall(event.tool, event.input);
        const phase = classified.phase ?? st.lastPhase;
        if (classified.phase) {
          st.lastPhase = classified.phase;
          if (
            classified.phase === "building" ||
            classified.phase === "testing" ||
            classified.phase === "wrapping_up"
          ) {
            st.hasPostResearchWork = true;
          }
        }
        maybeNotify(event.ownerId, {
          ...(phase ? { phase } : {}),
          ...(classified.currentAction ? { currentAction: classified.currentAction } : {}),
        });
        break;
      }
      case "tool_result": {
        if (event.ownerId === "main") return;
        const st = states.get(event.ownerId);
        st?.pendingTools.delete(event.callId);
        break;
      }
      case "text_delta": {
        if (event.ownerId === "main") return;
        const st = states.get(event.ownerId);
        if (st && st.hasPostResearchWork && st.pendingTools.size === 0 && event.text.trim()) {
          st.lastPhase = "wrapping_up";
          maybeNotify(event.ownerId, {
            phase: "wrapping_up",
            currentAction: "Writing summary",
          });
        }
        break;
      }
      case "turn_finished": {
        if (event.ownerId === "main") return;
        states.delete(event.ownerId);
        break;
      }
      case "thread_updated": {
        if (
          event.thread.status !== "active" &&
          event.thread.status !== "waiting_children" &&
          event.thread.status !== "waiting_approval"
        ) {
          states.delete(event.thread.id);
        }
        break;
      }
      default:
        break;
    }
  });

  return () => {
    closed = true;
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
    states.clear();
    unsubscribe();
    clearStatusBoardCache(runtime);
  };
}

function extractTaskLedgerSeq(notes: string): number | undefined {
  const match = LEDGER_SEQ_MARKER_RE.exec(notes);
  if (!match) return undefined;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}

function cleanTaskSubtitle(notes: string): string | undefined {
  const stripped = notes
    .replace(/\[ledger_seq:\d+\]/g, "")
    .replace(/^Topic:\s*top_\S+\s*/im, "")
    .trim();
  return stripped.length > 0 ? stripped.slice(0, 160) : undefined;
}

/**
 * True when a thread was forked by the human themselves (an interactive Branch), meaning
 * only the human can decide to land it. Threads forked by Main or a supervisor (Workers,
 * reviewers, nested supervisors, automations, reflections) are supervisor-owned: their
 * supervisor inspects and lands them automatically.
 */
function isHumanOriginThread(thread: ThreadRecord): boolean {
  if (thread.interactive === true) return true;
  const origin = thread.origin;
  return origin === "human" || origin === "interactive";
}

function buildThreadItem(
  thread: ThreadRecord,
  section: StatusBoardItem["section"],
  topic: TopicRecord | undefined,
  progress?: WorkerProgress,
): StatusBoardItem {
  const subtitle =
    section === "done" && thread.landSummary
      ? thread.landSummary.slice(0, 160)
      : thread.goal && thread.goal !== thread.title
        ? thread.goal.slice(0, 160)
        : undefined;
  return {
    id: `thread:${thread.id}`,
    section,
    kind: thread.interactive ? "branch" : "worker",
    title: thread.title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    status: thread.status,
    ...(progress?.phase !== undefined ? { phase: progress.phase } : {}),
    ...(progress?.currentAction !== undefined ? { currentAction: progress.currentAction } : {}),
    ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
    threadId: thread.id,
    createdAt: thread.createdAt,
    updatedAt: thread.sealedAt ?? thread.updatedAt,
  };
}

function isSameBurst(anchor: ThreadRecord, candidate: ThreadRecord): boolean {
  if (anchor.parentId !== candidate.parentId) return false;
  if (anchor.forkRef && candidate.forkRef && anchor.forkRef === candidate.forkRef) {
    return true;
  }
  const t1 = Date.parse(anchor.createdAt);
  const t2 = Date.parse(candidate.createdAt);
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || Math.abs(t2 - t1) > BURST_WINDOW_MS) {
    return false;
  }
  // Concurrent siblings overlap in lifetime: neither sealed before the other was forked.
  const seal1 = anchor.sealedAt ? Date.parse(anchor.sealedAt) : Infinity;
  const seal2 = candidate.sealedAt ? Date.parse(candidate.sealedAt) : Infinity;
  return t2 <= seal1 && t1 <= seal2;
}

/**
 * Collapses >= 2 landed sibling Workers forked in the same supervisor turn (same parentId +
 * matching forkRef or created within 10s) into a single `kind: "burst"` item with `children`,
 * provided no sibling worker in that batch is still active/running.
 */
function rollupLandedThreads(
  landedThreads: readonly ThreadRecord[],
  activeWorkers: readonly ThreadRecord[],
  threadToTopic: ReadonlyMap<string, TopicRecord>,
): StatusBoardItem[] {
  const workers = landedThreads
    .filter((t) => !t.interactive)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const branches = landedThreads.filter((t) => t.interactive);

  const clusters: ThreadRecord[][] = [];
  for (const w of workers) {
    const existing = clusters.find((group) => isSameBurst(group[0]!, w));
    if (existing) existing.push(w);
    else clusters.push([w]);
  }

  const items: StatusBoardItem[] = [];
  for (const branch of branches) {
    items.push(buildThreadItem(branch, "done", threadToTopic.get(branch.id)));
  }

  for (const cluster of clusters) {
    const anchor = cluster[0]!;
    const hasUnsettledSibling = activeWorkers.some(
      (aw) => !aw.interactive && isSameBurst(anchor, aw),
    );
    if (cluster.length >= 2 && !hasUnsettledSibling) {
      const children = cluster.map((w) => buildThreadItem(w, "done", threadToTopic.get(w.id)));
      const firstTopic = cluster.map((w) => threadToTopic.get(w.id)).find(Boolean);
      const allSameTopic =
        firstTopic !== undefined &&
        cluster.every((w) => threadToTopic.get(w.id)?.id === firstTopic.id);
      const createdAt = cluster[0]!.createdAt;
      const updatedAt = cluster.reduce((latest, w) => {
        const ts = w.sealedAt ?? w.updatedAt;
        return ts > latest ? ts : latest;
      }, cluster[0]!.sealedAt ?? cluster[0]!.updatedAt);
      const count = cluster.length;
      const title = allSameTopic
        ? `${firstTopic.title} · ${count}/${count} landed`
        : `${anchor.title} (+${count - 1} more) · ${count}/${count} landed`;
      items.push({
        id: `burst:${anchor.parentId}:${anchor.id}`,
        section: "done",
        kind: "burst",
        title,
        subtitle: `${count} parallel workers landed`,
        status: "landed",
        ...(firstTopic ? { topicId: firstTopic.id, topicTitle: firstTopic.title } : {}),
        createdAt,
        updatedAt,
        children,
      });
    } else {
      for (const w of cluster) {
        items.push(buildThreadItem(w, "done", threadToTopic.get(w.id)));
      }
    }
  }

  return items;
}

export async function buildStatusBoard(
  runtime: PitchforkRuntime,
  extensions: ExtensionHost,
  settings: SettingsStore,
): Promise<StatusBoardSnapshot> {
  const state = ensureStatusBoardCache(runtime);
  const beforeSeq = runtime.store.ledger.getLatestSeq();
  if (
    state.snapshot !== null &&
    state.cachedSeq === beforeSeq &&
    state.cachedVersion === state.boardVersion
  ) {
    return state.snapshot;
  }
  if (
    state.inFlight &&
    state.inFlightSeq === beforeSeq &&
    state.inFlightVersion === state.boardVersion
  ) {
    return state.inFlight;
  }

  const startVersion = state.boardVersion;
  const promise = computeStatusBoardSnapshot(runtime, extensions, settings)
    .then((built) => {
      // Capture latestSeq AFTER building the board to eliminate watermark skew.
      const afterSeq = runtime.store.ledger.getLatestSeq();
      if (state.boardVersion === startVersion) {
        state.snapshot = built;
        state.cachedSeq = afterSeq;
        state.cachedVersion = startVersion;
      }
      return built;
    })
    .finally(() => {
      if (state.inFlight === promise) {
        state.inFlight = null;
      }
    });

  state.inFlight = promise;
  state.inFlightSeq = beforeSeq;
  state.inFlightVersion = startVersion;
  return promise;
}

async function computeStatusBoardSnapshot(
  runtime: PitchforkRuntime,
  extensions: ExtensionHost,
  settings: SettingsStore,
): Promise<StatusBoardSnapshot> {
  const ledger = runtime.store.ledger;
  const topicsStore = topicsStoreFor(runtime);
  const tasksStore = tasksStoreFor(runtime);
  const triageCtrl = triageControllerFor(runtime);

  const rawOpenTopics = topicsStore?.listTopics() ?? [];
  const quietCounts = topicsStore?.countUnreadQuietByTopic() ?? new Map<string, number>();
  const openTopics = rawOpenTopics.map((t) => ({
    ...t,
    unreadQuietCount: quietCounts.get(t.id) ?? 0,
  }));
  const allTopics = (topicsStore?.listTopics({ includeClosed: true }) ?? rawOpenTopics).map(
    (t) => ({
      ...t,
      unreadQuietCount: quietCounts.get(t.id) ?? 0,
    }),
  );
  const topicById = new Map<string, TopicRecord>(allTopics.map((t) => [t.id, t]));
  const ledgerTags = topicsStore?.getLedgerTagsMap(500) ?? {};

  const threadToTopic = new Map<string, TopicRecord>();
  for (const topic of allTopics) {
    for (const tid of topic.threadIds) {
      if (!threadToTopic.has(tid)) threadToTopic.set(tid, topic);
    }
  }
  const seqToTopic = new Map<number, TopicRecord>();
  for (const tag of Object.values(ledgerTags)) {
    if (!tag.topicId) continue;
    const topic = topicById.get(tag.topicId);
    if (!topic) continue;
    seqToTopic.set(tag.ledgerSeq, topic);
    if (tag.threadId && !threadToTopic.has(tag.threadId)) {
      threadToTopic.set(tag.threadId, topic);
    }
  }

  const triageMode: TriageMode = (() => {
    if (triageCtrl) return triageCtrl.getEffectiveMode();
    const cfg = { ...DEFAULT_TRIAGE, ...(settings.read().triage ?? {}) };
    return cfg.enabled === false ? "off" : cfg.mode;
  })();

  const needsYou: StatusBoardItem[] = [];
  const running: StatusBoardItem[] = [];
  const queued: StatusBoardItem[] = [];

  const coveredRefIds = new Set<string>();

  // 1. Pending approvals -> needsYou
  const pendingApprovals = ledger.listApprovals("pending");
  for (const a of pendingApprovals) {
    coveredRefIds.add(a.id);
    const topic = a.threadId !== "main" ? threadToTopic.get(a.threadId) : undefined;
    const subtitle = String(
      a.request["question"] ?? a.request["message"] ?? a.request["title"] ?? a.source,
    ).slice(0, 160);
    needsYou.push({
      id: `approval:${a.id}`,
      section: "needs_you",
      kind: "approval",
      title: a.source === "ask_human" ? "Question for you" : "Approval required",
      ...(subtitle ? { subtitle } : {}),
      status: a.status,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      ...(a.threadId !== "main" ? { threadId: a.threadId } : {}),
      approvalId: a.id,
      createdAt: a.createdAt,
      updatedAt: a.createdAt,
    });
  }

  // 2. Pending wiki proposals -> needsYou
  const pendingProposals = ledger.listWikiProposals("pending");
  for (const p of pendingProposals) {
    coveredRefIds.add(p.id);
    const topic = p.threadId !== "main" ? threadToTopic.get(p.threadId) : undefined;
    needsYou.push({
      id: `proposal:${p.id}`,
      section: "needs_you",
      kind: "proposal",
      title: p.path,
      ...(p.reason ? { subtitle: p.reason.slice(0, 160) } : {}),
      status: p.status,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      ...(p.threadId !== "main" ? { threadId: p.threadId } : {}),
      proposalId: p.id,
      createdAt: p.createdAt,
      updatedAt: p.createdAt,
    });
  }

  // 3. Threads -> needsYou (failed, waiting_human, human or batched Main ready_to_land);
  //    running (active, waiting_children, auto-woken ready_to_land). Silent Main ones are skipped.
  const attentionThreads = ledger.listThreads({
    statuses: ["failed", "waiting_human", "ready_to_land"],
    limit: 50,
  });
  for (const t of attentionThreads) {
    coveredRefIds.add(t.id);
    if (isMonologueOrigin(t.origin)) continue;
    if (t.status === "ready_to_land" && !isHumanOriginThread(t)) {
      if (t.parentId === "main" && t.wakeTier === "silent") continue;
      if (!(t.parentId === "main" && t.wakeTier === "batched")) {
        running.push(
          buildThreadItem(t, "running", threadToTopic.get(t.id), {
            phase: "wrapping_up",
            currentAction: "Reviewing and landing",
          }),
        );
        continue;
      }
    }
    needsYou.push(buildThreadItem(t, "needs_you", threadToTopic.get(t.id)));
  }

  const activeTurnsByOwner = new Map<string, ActiveTurnSnapshot>(
    runtime.listActiveTurns().map((turn) => [turn.ownerId, turn]),
  );

  const activeThreads = ledger.listThreads({
    statuses: ["active", "waiting_children", "waiting_approval"],
    limit: 50,
  });
  for (const t of activeThreads) {
    coveredRefIds.add(t.id);
    if (isMonologueOrigin(t.origin)) continue;
    const activeTurn = activeTurnsByOwner.get(t.id);
    let progress: WorkerProgress | undefined;
    if (!t.interactive || activeTurn) {
      const tailEvents = readThreadLogTailEvents(runtime.store.dataDir, t.logPath);
      progress = deriveWorkerProgress(tailEvents, activeTurn);
    }
    running.push(buildThreadItem(t, "running", threadToTopic.get(t.id), progress));
  }

  // 4. Tasks -> needsYou / running / queued / recentlyDone
  const allTasks =
    tasksStore?.listTasks({ includeDone: true, includeEphemeral: true, limit: 120 }) ?? [];
  const doneTaskItems: StatusBoardItem[] = [];
  for (const task of allTasks) {
    const ledgerSeq = extractTaskLedgerSeq(task.notes);
    const topic = ledgerSeq !== undefined ? seqToTopic.get(ledgerSeq) : undefined;
    const subtitle = cleanTaskSubtitle(task.notes);
    const base = {
      id: `task:${task.id}`,
      kind: "task" as const,
      title: task.title,
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      taskId: task.id,
      ...(ledgerSeq !== undefined ? { ledgerSeq } : {}),
      createdAt: task.createdAt,
      updatedAt: task.closedAt ?? task.updatedAt,
    };

    if (task.state === "needs_you") {
      coveredRefIds.add(task.id);
      needsYou.push({ ...base, section: "needs_you", status: "needs_you" });
    } else if (task.state === "in_progress") {
      running.push({ ...base, section: "running", status: "in_progress" });
    } else if (task.state === "open") {
      queued.push({ ...base, section: "queued", status: task.held ? "held" : "open" });
    } else if (task.state === "done" && !task.ephemeral) {
      doneTaskItems.push({ ...base, section: "done", status: "done" });
    }
  }

  // 5. Open canonical Inbox alerts/items -> needsYou (respects resolved/dismissed/snoozed state)
  try {
    const inboxSnap = await readInboxCompat(runtime, extensions);
    const threadBriefById = new Map<string, string>();
    for (const item of inboxSnap.canonicalItems) {
      if (item.sourceKind === "thread") {
        const brief =
          typeof item.payload["reflectionSummary"] === "string" &&
          item.payload["reflectionSummary"].trim()
            ? item.payload["reflectionSummary"].trim()
            : (formatReflectionSummary(item.body, 220) ?? "");
        if (brief) threadBriefById.set(item.sourceId, brief);
      }
      if (
        item.sourceKind === "approval" ||
        item.sourceKind === "ask_human" ||
        item.sourceKind === "wiki_proposal" ||
        item.sourceKind === "wiki"
      ) {
        continue;
      }
      if (coveredRefIds.has(item.sourceId)) continue;
      const refIds = Array.isArray(item.payload["refIds"])
        ? item.payload["refIds"].filter((x): x is string => typeof x === "string")
        : [];
      if (refIds.some((r) => coveredRefIds.has(r))) continue;
      needsYou.push({
        id: `alert:${item.id}`,
        section: "needs_you",
        kind: "alert",
        title: item.title,
        ...(item.body ? { subtitle: item.body.slice(0, 160) } : {}),
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }
    for (let i = 0; i < needsYou.length; i++) {
      const existing = needsYou[i]!;
      if (existing.kind !== "worker" || !existing.threadId) continue;
      const brief = threadBriefById.get(existing.threadId);
      if (brief) {
        needsYou[i] = { ...existing, subtitle: brief };
      }
    }
  } catch {
    // Non-fatal: inbox extensions may not be loaded in minimal test setups.
  }

  // 6. Recently done: landed threads (with parallel Worker burst rollup) + done tasks (top 15)
  const landedThreads = ledger
    .listThreads({ statuses: ["landed"], limit: 50 })
    .filter((t) => !isMonologueOrigin(t.origin));
  const rolledThreads = rollupLandedThreads(
    landedThreads,
    [...activeThreads, ...attentionThreads],
    threadToTopic,
  );
  const recentlyDone = [...rolledThreads, ...doneTaskItems]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
    .slice(0, RECENTLY_DONE_LIMIT);

  needsYou.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  running.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));

  const attention = ledger.getMainAttention("main");
  const sinceYouLeftAt = attention.awaySinceAt ?? null;
  const sinceYouLeftSeq = attention.awaySinceSeq ?? null;
  const sinceYouLeftMs = sinceYouLeftAt ? Date.parse(sinceYouLeftAt) : NaN;
  const sinceYouLeft =
    sinceYouLeftAt !== null && Number.isFinite(sinceYouLeftMs)
      ? recentlyDone.filter((item) => Date.parse(item.updatedAt) > sinceYouLeftMs)
      : [];

  return {
    needsYou,
    running,
    queued,
    recentlyDone,
    sinceYouLeftAt,
    sinceYouLeftSeq,
    sinceYouLeft,
    topics: openTopics,
    ledgerTags,
    triageMode,
  };
}
