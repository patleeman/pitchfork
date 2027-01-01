import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PactEngine, PactMode, PactSettings } from "@pitchfork/core";
import { DEFAULT_PACT } from "@pitchfork/core";

export interface ResolvedPactSettings {
  readonly mode: PactMode;
  readonly engine: PactEngine;
  readonly binaryPath?: string;
  readonly configDir: string;
  readonly dbPath: string;
  readonly stateDir: string;
  readonly modulePath?: string;
}

export interface MappedPactAction {
  readonly action: string;
  readonly raw?: Record<string, unknown>;
  readonly target?: Record<string, unknown>;
}

export function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/")) return path.join(os.homedir(), rawPath.slice(2));
  return rawPath;
}

function normalizeBinaryPath(rawPath: string): string {
  const expanded = expandHome(rawPath);
  if (
    path.isAbsolute(expanded) ||
    expanded.startsWith("./") ||
    expanded.startsWith("../") ||
    expanded.includes(path.sep)
  ) {
    return path.resolve(expanded);
  }
  return expanded;
}

export function resolvePactSettings(raw?: Partial<PactSettings>): ResolvedPactSettings {
  const mode: PactMode =
    raw?.mode === "shadow" || raw?.mode === "enforce" ? raw.mode : DEFAULT_PACT.mode;
  const engine: PactEngine =
    raw?.engine === "blood-pact" || raw?.engine === "node" || raw?.engine === "auto"
      ? raw.engine
      : "auto";
  const rawBinaryPath = typeof raw?.binaryPath === "string" ? raw.binaryPath.trim() : "";
  const rawConfigDir = typeof raw?.configDir === "string" ? raw.configDir.trim() : "";
  const rawDbPath = typeof raw?.dbPath === "string" ? raw.dbPath.trim() : "";
  const rawStateDir = typeof raw?.stateDir === "string" ? raw.stateDir.trim() : "";
  const envStateDir = process.env["PACT_STATE_DIR"]?.trim() ?? "";
  const rawModulePath = typeof raw?.modulePath === "string" ? raw.modulePath.trim() : "";
  const binaryPath = rawBinaryPath ? normalizeBinaryPath(rawBinaryPath) : undefined;
  const configDir = rawConfigDir
    ? path.resolve(expandHome(rawConfigDir))
    : path.join(os.homedir(), ".config", "pact");
  const dbPath = rawDbPath
    ? path.resolve(expandHome(rawDbPath))
    : path.join(os.homedir(), ".local", "state", "pact", "receipts.db");
  const stateDir = rawStateDir
    ? path.resolve(expandHome(rawStateDir))
    : envStateDir
      ? path.resolve(expandHome(envStateDir))
      : path.join(os.homedir(), ".local", "state", "pact");
  const modulePath = rawModulePath ? path.resolve(expandHome(rawModulePath)) : undefined;
  return {
    mode,
    engine,
    ...(binaryPath ? { binaryPath } : {}),
    configDir,
    dbPath,
    stateDir,
    ...(modulePath ? { modulePath } : {}),
  };
}

export function resolveCandidateBinaryPaths(explicitBinaryPath?: string): string[] {
  const candidates: string[] = [];
  if (explicitBinaryPath) candidates.push(normalizeBinaryPath(explicitBinaryPath));
  const envBin = process.env["PACT_BIN"]?.trim();
  if (envBin) candidates.push(normalizeBinaryPath(envBin));
  candidates.push(path.join(os.homedir(), ".local", "bin", "blood-pact"));
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(path.join(trimmed, "blood-pact"));
  }
  return [...new Set(candidates)];
}

function isExecutableFile(candidate: string): boolean {
  if (!fs.existsSync(candidate)) return false;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR" || code === "ELOOP") {
      return false;
    }
    throw err;
  }
}

export function findBloodPactBinary(explicitBinaryPath?: string): string | null {
  const candidates = resolveCandidateBinaryPaths(explicitBinaryPath);
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) {
      const pathEnv = process.env["PATH"] ?? "";
      for (const dir of pathEnv.split(path.delimiter)) {
        const trimmed = dir.trim();
        if (!trimmed) continue;
        const full = path.join(trimmed, candidate);
        if (isExecutableFile(full)) return full;
      }
      continue;
    }
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveBloodStoreDir(stateDir: string): string {
  const resolved = path.resolve(stateDir);
  if (path.basename(resolved) === "blood-store") return resolved;
  const nested = path.join(resolved, "blood-store");
  if (fs.existsSync(nested)) return nested;
  if (fs.existsSync(path.join(resolved, "receipts.json"))) return resolved;
  return nested;
}

export function resolveCandidateModulePaths(explicitModulePath?: string): string[] {
  const candidates: string[] = [];
  if (explicitModulePath) candidates.push(explicitModulePath);
  const envPath = process.env["PACT_MODULE_PATH"]?.trim();
  if (envPath) candidates.push(path.resolve(expandHome(envPath)));
  candidates.push(
    path.join(os.homedir(), ".local", "share", "pact", "dist", "index.js"),
    path.join(os.homedir(), ".local", "share", "pact", "index.js"),
  );
  return [...new Set(candidates)];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function firstString(
  obj: Readonly<Record<string, unknown>>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function stringArray(
  obj: Readonly<Record<string, unknown>>,
  ...keys: string[]
): string[] | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value)) {
      const items = value.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );
      if (items.length > 0) return items;
    } else if (typeof value === "string" && value.trim().length > 0) {
      return [value.trim()];
    }
  }
  return undefined;
}

const READ_ONLY_DOCS_TOOLS: ReadonlySet<string> = new Set([
  "pages_read",
  "pages_list",
  "pages_comments",
  "wiki_read",
  "wiki_tree",
  "ledger_read",
  "ledger_search",
  "inbox_list",
  "topics_list",
  "settings_read",
  "pact_status",
]);

const PITCHFORK_MCP_SERVERS: ReadonlySet<string> = new Set(["pitchfork", "pitchfork_pitchfork"]);

function isMcpWrapperTool(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "call_mcp_tool" || lower === "mcp_call_tool";
}

function unwrapToolName(rawName: string): string {
  const trimmed = rawName.trim().replace(/^[a-z0-9_-]+:/i, "");
  const pitchforkPrefix = "mcp_pitchfork_pitchfork_";
  if (trimmed.startsWith(pitchforkPrefix)) return trimmed.slice(pitchforkPrefix.length);
  return trimmed;
}

function mapPitchforkToolToActionInner(
  toolName: string,
  input: unknown,
  cwd: string | undefined,
  allowWrapperUnwrap: boolean,
): MappedPactAction {
  const name = unwrapToolName(toolName);
  const args = asRecord(input);
  const lower = name.toLowerCase();

  if (allowWrapperUnwrap && isMcpWrapperTool(lower)) {
    const wrappedTool = firstString(args, "ToolName", "toolName", "tool_name", "tool");
    if (wrappedTool) {
      const rawServer = firstString(args, "ServerName", "serverName", "server_name", "server");
      const serverLower = rawServer?.trim().toLowerCase() ?? "";
      const wrappedTrimmed = wrappedTool.trim();
      const unwrappedCandidate = unwrapToolName(wrappedTrimmed);
      if (isMcpWrapperTool(unwrappedCandidate)) {
        return { action: "tool.call_mcp_tool", target: { tool: "call_mcp_tool" } };
      }
      const isPitchforkServer =
        PITCHFORK_MCP_SERVERS.has(serverLower) ||
        (!serverLower && wrappedTrimmed.toLowerCase().startsWith("mcp_pitchfork_pitchfork_"));
      if (isPitchforkServer) {
        return mapPitchforkToolToActionInner(
          wrappedTrimmed,
          args["Arguments"] ?? args["arguments"] ?? args["args"],
          cwd,
          false,
        );
      }
      const safeTool = unwrappedCandidate.replace(/[^a-zA-Z0-9_.-]/g, "_");
      const safeServer = serverLower.replace(/[^a-zA-Z0-9_.-]/g, "_");
      const canonicalTool = safeServer ? `mcp__${safeServer}__${safeTool}` : `mcp__${safeTool}`;
      return { action: "mcp.call", target: { tool: canonicalTool } };
    }
  }

  if (lower === "read_file" || lower === "view_file" || lower === "read") {
    const filePath = firstString(args, "Path", "path", "file", "file_path", "AbsolutePath");
    return { action: "fs.read", raw: filePath ? { path: filePath } : {} };
  }
  if (
    lower === "edit_file" ||
    lower === "write_file" ||
    lower === "write_to_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "apply_patch" ||
    lower === "edit" ||
    lower === "write"
  ) {
    const filePath = firstString(args, "Path", "path", "file", "file_path", "TargetFile");
    return { action: "fs.write", raw: filePath ? { path: filePath } : {} };
  }
  if (lower === "delete_file" || lower === "remove_file") {
    const filePath = firstString(args, "Path", "path", "file", "file_path");
    return { action: "fs.delete", raw: filePath ? { path: filePath } : {} };
  }
  if (lower === "list_dir" || lower === "find_by_name" || lower === "ls") {
    const dirPath = firstString(args, "Path", "path", "DirectoryPath", "dir");
    return { action: "fs.list", raw: dirPath ? { path: dirPath } : {} };
  }
  if (lower === "run_command" || lower === "bash" || lower === "shell" || lower === "exec") {
    const cmd = firstString(args, "CommandLine", "command", "cmd");
    const runCwd = firstString(args, "Cwd", "cwd") ?? cwd;
    return {
      action: "shell.exec",
      raw: {
        ...(cmd ? { cmd } : {}),
        ...(runCwd ? { cwd: runCwd } : {}),
      },
    };
  }
  if (lower === "host_exec") {
    const host = firstString(args, "host", "target");
    const command = firstString(args, "command", "cmd");
    return {
      action: "ssh.exec",
      raw: {
        ...(host ? { host } : {}),
        ...(command ? { command } : {}),
      },
    };
  }
  if (lower === "host_sync") {
    const host = firstString(args, "host", "target");
    const syncPath = firstString(args, "path", "source", "dest");
    return {
      action: "ssh.sync",
      target: {
        ...(host ? { host } : {}),
        ...(syncPath ? { path: syncPath } : {}),
      },
    };
  }
  if (
    lower === "search_web" ||
    lower === "read_url_content" ||
    lower === "fetch" ||
    lower === "http" ||
    lower === "browser_navigate"
  ) {
    const url = firstString(args, "url", "Url", "href");
    const query = firstString(args, "query");
    return {
      action: "http.request",
      raw: {
        method: "GET",
        ...(url ? { url } : {}),
        ...(query ? { query } : {}),
      },
    };
  }
  if (lower === "daemon_restart") {
    return { action: "daemon.restart", raw: {} };
  }
  if (lower === "wiki_propose") {
    const wikiPath = firstString(args, "path");
    const wikiAction = firstString(args, "action");
    return {
      action: "wiki.propose",
      target: {
        ...(wikiPath ? { path: wikiPath } : {}),
        ...(wikiAction ? { action: wikiAction } : {}),
      },
    };
  }
  if (lower === "thread_fork") {
    const raw: Record<string, unknown> = {};
    const prompt = firstString(args, "prompt", "Prompt", "instructions", "task");
    const title = firstString(args, "title", "description", "label", "summary");
    const goal = firstString(args, "goal", "objective");
    const role = firstString(args, "role", "Role", "child_role", "childRole");
    const wikiPaths = stringArray(args, "wiki_paths", "wikiPaths");
    const contextRefs = stringArray(args, "context_refs", "contextRefs", "refs");
    const pageIds = stringArray(args, "page_ids", "pageIds");
    const triggerEntryIds = stringArray(args, "trigger_entry_ids", "triggerEntryIds");
    const userMessages = stringArray(args, "user_messages", "userMessages");
    const refTypes = stringArray(args, "ref_types", "refTypes");
    const trigger = firstString(
      args,
      "trigger",
      "trigger_kind",
      "triggerKind",
      "trigger_source",
      "triggerSource",
    );
    if (prompt) raw["prompt"] = prompt;
    if (title) raw["title"] = title;
    if (goal) raw["goal"] = goal;
    if (role) raw["role"] = role;
    if (wikiPaths) raw["wiki_paths"] = wikiPaths;
    if (contextRefs) raw["context_refs"] = contextRefs;
    if (pageIds) raw["page_ids"] = pageIds;
    if (triggerEntryIds) raw["trigger_entry_ids"] = triggerEntryIds;
    if (userMessages) raw["user_messages"] = userMessages;
    if (refTypes) raw["ref_types"] = refTypes;
    if (trigger) raw["trigger"] = trigger;
    return { action: "agent.fork", raw };
  }
  if (lower === "thread_read") {
    const threadId = firstString(args, "thread_id", "threadId");
    const detail = firstString(args, "detail");
    return {
      action: "agent.read",
      raw: {
        ...(threadId ? { threadId } : {}),
        ...(detail ? { detail } : {}),
      },
    };
  }
  if (lower === "thread_list" || lower === "thread_peers") {
    const parentId = firstString(args, "parent_id", "parentId");
    const status = firstString(args, "status");
    return {
      action: "agent.list",
      raw: {
        ...(parentId ? { parentId } : {}),
        ...(status ? { status } : {}),
      },
    };
  }
  if (lower === "thread_steer") {
    const threadId = firstString(args, "thread_id", "threadId");
    const message = firstString(args, "message");
    return {
      action: "agent.steer",
      raw: {
        ...(threadId ? { threadId } : {}),
        ...(message ? { message } : {}),
        ...(typeof args["interrupt"] === "boolean" ? { interrupt: args["interrupt"] } : {}),
      },
    };
  }
  if (lower === "thread_send") {
    const threadId = firstString(args, "thread_id", "threadId");
    const message = firstString(args, "message");
    const mode = firstString(args, "mode");
    return {
      action: "agent.send",
      raw: {
        ...(threadId ? { threadId } : {}),
        ...(message ? { message } : {}),
        ...(mode ? { mode } : {}),
      },
    };
  }
  if (lower === "thread_land") {
    const raw: Record<string, unknown> = {};
    const threadId = firstString(args, "thread_id", "threadId");
    const merge = firstString(args, "merge");
    const verificationStatus = firstString(args, "verificationStatus");
    const reviewerThreadId = firstString(args, "reviewerThreadId");
    const baseTree = firstString(args, "baseTree", "reviewedBaseTree");
    const candidateTree = firstString(args, "candidateTree", "reviewedTree");
    if (threadId) raw["threadId"] = threadId;
    if (merge) raw["merge"] = merge;
    if (verificationStatus) raw["verificationStatus"] = verificationStatus;
    if (typeof args["hasPassingChecks"] === "boolean") {
      raw["hasPassingChecks"] = args["hasPassingChecks"];
    }
    if (typeof args["reviewerVerified"] === "boolean") {
      raw["reviewerVerified"] = args["reviewerVerified"];
    }
    if (typeof args["humanOverride"] === "boolean") {
      raw["humanOverride"] = args["humanOverride"];
    }
    if (reviewerThreadId) raw["reviewerThreadId"] = reviewerThreadId;
    if (baseTree) raw["baseTree"] = baseTree;
    if (candidateTree) raw["candidateTree"] = candidateTree;
    return { action: "agent.land", raw };
  }
  if (READ_ONLY_DOCS_TOOLS.has(lower)) {
    const docPath = firstString(args, "path", "doc_path", "docPath", "prefix", "folder");
    const title = firstString(args, "title");
    const id = firstString(args, "id", "page_id", "pageId", "entry_id", "entryId", "key");
    return {
      action: "docs.read",
      raw: {
        ...(docPath ? { path: docPath } : {}),
        ...(title ? { title } : {}),
        ...(id ? { id } : {}),
      },
    };
  }
  if (lower === "pages_create" || lower === "pages_edit") {
    const docPath = firstString(args, "path", "doc_path", "docPath", "folder", "move_to_folder");
    const title = firstString(args, "title");
    const id = firstString(args, "id", "page_id", "pageId");
    return {
      action: lower === "pages_create" ? "docs.create" : "docs.edit",
      raw: {
        ...(docPath ? { path: docPath } : {}),
        ...(title ? { title } : {}),
        ...(id ? { id } : {}),
      },
    };
  }
  if (lower.startsWith("mcp_") || lower.includes("__")) {
    return { action: "mcp.call", target: { tool: name } };
  }
  return { action: `tool.${name.replace(/[^a-zA-Z0-9_.-]/g, "_")}`, target: { tool: name } };
}

/**
 * Maps Pitchfork and provider tool names into Pact canonical actions without
 * copying bulky file contents or potential secret values into receipts.
 */
export function mapPitchforkToolToAction(
  toolName: string,
  input: unknown,
  cwd?: string,
): MappedPactAction {
  return mapPitchforkToolToActionInner(toolName, input, cwd, true);
}

function isMissingOrUnreadableFsError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "ELOOP";
}

function readTextIfReadable(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (isMissingOrUnreadableFsError(err)) return undefined;
    throw err;
  }
}

function parseOriginRepoName(commonGitDir: string): string | undefined {
  const content = readTextIfReadable(path.join(commonGitDir, "config"));
  if (!content) return undefined;
  let inOrigin = false;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    const rawUrl = match[1].trim().replace(/^["']|["']$/g, "");
    const cleaned = rawUrl.replace(/\/+$/u, "");
    const lastSegment = cleaned.split(/[/:]/u).pop() ?? "";
    const repo = lastSegment.replace(/\.git$/iu, "").trim();
    if (repo && repo !== "." && repo !== "..") return repo;
  }
  return undefined;
}

function repoNameFromCommonGitDir(commonGitDir: string): string | undefined {
  const base = path.basename(commonGitDir);
  if (base === ".git") {
    const parentName = path.basename(path.dirname(commonGitDir));
    return parentName && parentName !== path.sep ? parentName : undefined;
  }
  const stripped = base.replace(/\.git$/iu, "");
  return stripped.length > 0 ? stripped : undefined;
}

function statIfReadable(targetPath: string): fs.Stats | undefined {
  try {
    return fs.statSync(targetPath);
  } catch (err) {
    if (isMissingOrUnreadableFsError(err)) return undefined;
    throw err;
  }
}

function findGitCommonDir(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, ".git");
    const stat = statIfReadable(dotGit);
    if (stat?.isDirectory()) {
      return dotGit;
    }
    if (stat?.isFile()) {
      const content = readTextIfReadable(dotGit);
      const firstLine = content?.split(/\r?\n/u)[0]?.trim() ?? "";
      if (firstLine.startsWith("gitdir:")) {
        const rawGitDir = firstLine.slice("gitdir:".length).trim();
        if (rawGitDir.length > 0) {
          const gitDir = path.isAbsolute(rawGitDir)
            ? path.normalize(rawGitDir)
            : path.normalize(path.resolve(current, rawGitDir));
          const commonContent = readTextIfReadable(path.join(gitDir, "commondir"));
          const commonRaw = commonContent?.split(/\r?\n/u)[0]?.trim();
          if (commonRaw) {
            return path.isAbsolute(commonRaw)
              ? path.normalize(commonRaw)
              : path.normalize(path.resolve(gitDir, commonRaw));
          }
          if (path.basename(path.dirname(gitDir)) === "worktrees") {
            return path.dirname(path.dirname(gitDir));
          }
          return gitDir;
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Resolves candidate repository names for `cwd`, following linked Git worktree
 * `.git` pointers (`gitdir: .../worktrees/...` -> common `.git` dir) and
 * falling back to the `origin` remote basename when available.
 */
export function resolveRepoNamesFromCwd(cwd: string): string[] {
  const candidates: string[] = [];
  const add = (name: string | undefined): void => {
    const trimmed = name?.trim();
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  };
  const commonGitDir = findGitCommonDir(cwd);
  if (commonGitDir) {
    add(repoNameFromCommonGitDir(commonGitDir));
    add(parseOriginRepoName(commonGitDir));
  } else {
    add(path.basename(path.resolve(cwd)));
  }
  return candidates;
}

export function derivePactScope(
  availableScopes: ReadonlyMap<string, readonly unknown[]>,
  cwd?: string,
  wikiPaths?: readonly string[],
): { readonly scope: string; readonly extraScopes?: readonly string[] } {
  let primary: string | undefined;
  if (cwd) {
    for (const repoName of resolveRepoNamesFromCwd(cwd)) {
      const repoCandidate = `repo:${repoName}`;
      if (availableScopes.has(repoCandidate)) {
        primary = repoCandidate;
        break;
      }
    }
  }
  if (!primary && wikiPaths) {
    for (const wp of wikiPaths) {
      const m = /^\/projects\/([^/]+)(?:\/|$)/.exec(wp);
      if (m) {
        const candidate = `repo:${m[1]}`;
        if (availableScopes.has(candidate)) {
          primary = candidate;
          break;
        }
      }
    }
  }
  if (!primary) {
    if (availableScopes.has("global")) {
      primary = "global";
    } else {
      const first = availableScopes.keys().next().value;
      primary = typeof first === "string" ? first : "global";
    }
  }
  const extraScopes: string[] = [];
  if (primary !== "local" && availableScopes.has("local")) {
    extraScopes.push("local");
  }
  return extraScopes.length > 0 ? { scope: primary, extraScopes } : { scope: primary };
}

export function summarizePactTarget(target: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const key of [
    "realpath",
    "path",
    "cmd",
    "command",
    "host",
    "url",
    "threadId",
    "child_role",
    "title",
    "goal",
    "tool",
  ]) {
    const val = target[key];
    if (typeof val === "string" && val.length > 0) {
      parts.push(`${key}=${val.length > 80 ? `${val.slice(0, 77)}...` : val}`);
      if (parts.length >= 2) break;
    }
  }
  return parts.join(" ");
}
