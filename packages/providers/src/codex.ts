import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  PermissionMode,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SkillDescriptor,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import {
  AsyncEventQueue,
  buildHydratedTurnPrompt,
  classifyRecoveryHint,
  isRetryableTransportError,
  type ManagedProcess,
  runCliQuick,
  spawnManagedProcess,
  summarizeToolValue,
} from "./helpers.js";

interface CodexProcessState {
  readonly managed: ManagedProcess;
  readonly config: SegmentConfig;
  readonly tempSkillsDir?: string;
  codexThreadId?: string;
  activeTurnId?: string;
  hydrationPending: boolean;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
  accumulatedText: string;
  rpcId: number;
  readonly pendingClientRequests: Map<number, (msg: Record<string, unknown>) => void>;
  readonly pendingServerRequests: Map<
    string,
    { readonly rpcId: unknown; readonly method: string; readonly params: Record<string, unknown> }
  >;
}

/**
 * Maps a Pitchfork InteractionResponse to the native Codex app-server JSON-RPC response payload
 * for the corresponding server-initiated request method.
 */
export function buildCodexApprovalResponse(
  method: string,
  params: Record<string, unknown>,
  response: InteractionResponse,
): Record<string, unknown> {
  const approved = response.kind === "approval" ? response.decision !== "deny" : true;
  if (method === "mcpServer/elicitation/request") {
    return approved ? { action: "accept", content: {} } : { action: "decline" };
  }
  if (method.includes("permissions")) {
    return approved
      ? { permissions: params["permissions"] ?? {}, scope: "turn" }
      : { permissions: {}, scope: "turn" };
  }
  if (method === "item/tool/requestUserInput") {
    return response.kind === "user_question"
      ? { answers: response.answers, ...(response.freeText ? { freeText: response.freeText } : {}) }
      : { answers: {} };
  }
  return { decision: approved ? "accept" : "decline" };
}

export const CODEX_MCP_BEARER_TOKEN_ENV_VAR = "PITCHFORK_MCP_TOKEN";
export const DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC = 900;

export type CodexApprovalPolicy = "on-request" | "never";
export type CodexSandboxMode = "workspace-write" | "danger-full-access";

const VALID_ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const DETACHED_GIT_SHA = /^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/u;

export function mapCodexApprovalPolicy(
  permissionMode?: PermissionMode | string,
): CodexApprovalPolicy | undefined {
  switch (permissionMode) {
    case "full":
      return "never";
    case "auto":
    case "ask":
    case "accept-edits":
      return "on-request";
    default:
      return undefined;
  }
}

export function mapCodexSandboxMode(
  permissionMode?: PermissionMode | string,
): CodexSandboxMode | undefined {
  switch (permissionMode) {
    case "full":
      return "danger-full-access";
    case "auto":
    case "ask":
    case "accept-edits":
      return "workspace-write";
    default:
      return undefined;
  }
}

export function normalizeCodexServiceTier(serviceTier?: string): string | null | undefined {
  if (serviceTier === undefined) {
    return undefined;
  }
  const trimmed = serviceTier.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed === "default" ? null : trimmed;
}

export function buildCodexInstructionParams(
  config: Pick<SegmentConfig, "systemInstructions" | "instructionMode">,
): { readonly developerInstructions?: string; readonly baseInstructions?: string } {
  if (config.systemInstructions.trim().length === 0) {
    return {};
  }
  if (config.instructionMode === "replace") {
    return { baseInstructions: config.systemInstructions };
  }
  return { developerInstructions: config.systemInstructions };
}

const SAFE_SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function materializeCodexPortableSkills(skills: readonly SkillDescriptor[]): string | null {
  if (skills.length === 0) return null;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-codex-skills-"));
  try {
    fs.chmodSync(tempRoot, 0o700);
    let count = 0;
    const sorted = [...skills].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const seen = new Set<string>();
    for (const skill of sorted) {
      if (!SAFE_SKILL_SLUG.test(skill.slug) || seen.has(skill.slug)) continue;
      if (skill.content.trim().length === 0) continue;
      seen.add(skill.slug);
      const skillDir = path.join(tempRoot, skill.slug);
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      const skillFile = path.join(skillDir, "SKILL.md");
      fs.writeFileSync(skillFile, skill.content, { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(skillFile, 0o600);
      count++;
    }
    if (count === 0) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      return null;
    }
    return tempRoot;
  } catch (err) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw err;
  }
}

function cleanupCodexTempDir(dir?: string): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(
      `[codex] failed to remove temp skills dir ${dir}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export function normalizeCodexSkillDirs(skillDirs?: readonly string[]): string[] {
  if (!skillDirs || skillDirs.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const dir of skillDirs) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    normalized.push(resolved);
  }
  return normalized;
}

function readTextFileIfPresent(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function realpathDirectoryIfPresent(directoryPath: string): string | null {
  try {
    if (!fs.statSync(directoryPath).isDirectory()) {
      return null;
    }
    return fs.realpathSync.native(directoryPath);
  } catch {
    return null;
  }
}

function isSymlinkIfPresent(candidatePath: string): boolean {
  try {
    return fs.lstatSync(candidatePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isPathInsideOrEqual(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return (
    relative === "" ||
    (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function regularFilePathInsideDirectoryIfPresent(
  filePath: string,
  trustedParentPath: string,
): string | null {
  try {
    const normalized = path.normalize(filePath);
    if (!fs.lstatSync(normalized).isFile()) {
      return null;
    }
    const realParent = realpathDirectoryIfPresent(path.dirname(normalized));
    if (!realParent) {
      return null;
    }
    const canonicalPath = path.join(realParent, path.basename(normalized));
    if (!isPathInsideOrEqual(trustedParentPath, canonicalPath)) {
      return null;
    }
    return canonicalPath;
  } catch {
    return null;
  }
}

function resolveGitPath(baseDir: string, rawPath: string): string {
  return path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.normalize(path.resolve(baseDir, rawPath));
}

function parseGitDirPointer(content: string): string | null {
  const firstLine = content.split(/\r?\n/u)[0]?.trim();
  if (!firstLine?.startsWith("gitdir:")) {
    return null;
  }
  const rawGitDir = firstLine.slice("gitdir:".length).trim();
  return rawGitDir.length > 0 ? rawGitDir : null;
}

type GitHeadState =
  | { readonly type: "detached" }
  | { readonly type: "ref"; readonly ref: string }
  | { readonly type: "unsafe" };

function parseGitHeadState(content: string | null): GitHeadState {
  const firstLine = content?.split(/\r?\n/u)[0]?.trim();
  if (!firstLine) {
    return { type: "unsafe" };
  }
  if (!firstLine.startsWith("ref:")) {
    return DETACHED_GIT_SHA.test(firstLine) ? { type: "detached" } : { type: "unsafe" };
  }
  const ref = firstLine.slice("ref:".length).trim();
  return ref.length > 0 ? { type: "ref", ref } : { type: "unsafe" };
}

function resolveCommonGitDir(gitDir: string): string | null {
  const commonDirContent = readTextFileIfPresent(path.join(gitDir, "commondir"));
  const commonDir = commonDirContent?.split(/\r?\n/u)[0]?.trim();
  if (!commonDir) {
    return null;
  }
  return resolveGitPath(gitDir, commonDir);
}

function linkedWorktreeGitDirBelongsToWorkspace(
  gitDir: string,
  workspaceGitFile: string,
  workspacePath: string,
): boolean {
  const rawBacklink = readTextFileIfPresent(path.join(gitDir, "gitdir"))
    ?.split(/\r?\n/u)[0]
    ?.trim();
  if (!rawBacklink) {
    return false;
  }
  const linkedGitFile = regularFilePathInsideDirectoryIfPresent(
    resolveGitPath(gitDir, rawBacklink),
    workspacePath,
  );
  return linkedGitFile === workspaceGitFile;
}

type RealpathContainedResult =
  | { readonly status: "contained"; readonly path: string }
  | { readonly status: "missing" }
  | { readonly status: "escaped" };

function realpathContainedDirectory(
  trustedParentPath: string,
  candidatePath: string,
): RealpathContainedResult {
  const realCandidatePath = realpathDirectoryIfPresent(candidatePath);
  if (!realCandidatePath) {
    return isSymlinkIfPresent(candidatePath) ? { status: "escaped" } : { status: "missing" };
  }
  if (!isPathInsideOrEqual(trustedParentPath, realCandidatePath)) {
    return { status: "escaped" };
  }
  return { status: "contained", path: realCandidatePath };
}

function isSafeGitHeadRef(ref: string): boolean {
  return (
    ref.startsWith("refs/") &&
    !path.isAbsolute(ref) &&
    !ref.includes("\\") &&
    !ref.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function addOptionalContainedDirectory(
  trustedParentPath: string,
  candidatePath: string,
  writableRoots: string[],
): boolean {
  const result = realpathContainedDirectory(trustedParentPath, candidatePath);
  switch (result.status) {
    case "contained":
      writableRoots.push(result.path);
      return true;
    case "missing":
      return true;
    case "escaped":
      return false;
  }
}

function addContainedOrNearestParentDirectory(
  trustedRootPath: string,
  candidatePath: string,
  writableRoots: string[],
): boolean {
  let current = path.normalize(candidatePath);
  while (isPathInsideOrEqual(trustedRootPath, current)) {
    const result = realpathContainedDirectory(trustedRootPath, current);
    if (result.status === "contained") {
      writableRoots.push(result.path);
      return true;
    }
    if (result.status === "escaped") {
      return false;
    }
    if (current === trustedRootPath) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return true;
}

function addRefWritableRoots(commonDir: string, headRef: string, writableRoots: string[]): boolean {
  if (!isSafeGitHeadRef(headRef)) {
    return true;
  }

  const refsRoot = realpathContainedDirectory(commonDir, path.join(commonDir, "refs"));
  if (refsRoot.status === "escaped") {
    return false;
  }
  if (
    refsRoot.status === "contained" &&
    !addContainedOrNearestParentDirectory(
      refsRoot.path,
      path.dirname(path.join(commonDir, headRef)),
      writableRoots,
    )
  ) {
    return false;
  }

  const logsRefsRoot = realpathContainedDirectory(commonDir, path.join(commonDir, "logs", "refs"));
  if (logsRefsRoot.status === "escaped") {
    return false;
  }
  if (
    logsRefsRoot.status === "contained" &&
    !addContainedOrNearestParentDirectory(
      logsRefsRoot.path,
      path.dirname(path.join(commonDir, "logs", headRef)),
      writableRoots,
    )
  ) {
    return false;
  }
  return true;
}

function addDetachedHeadWritableRoots(commonDir: string, writableRoots: string[]): boolean {
  return (
    addOptionalContainedDirectory(
      commonDir,
      path.join(commonDir, "refs", "heads"),
      writableRoots,
    ) &&
    addOptionalContainedDirectory(
      commonDir,
      path.join(commonDir, "logs", "refs", "heads"),
      writableRoots,
    )
  );
}

/**
 * Resolves additional writable roots outside a linked Git worktree (`gitDir`, `objects`,
 * `refs`, `logs`) so Codex `workspace-write` sandboxes can stage and commit safely.
 */
export function resolveCodexGitWritableRoots(cwd: string | undefined): string[] {
  const workspacePath = cwd ? realpathDirectoryIfPresent(cwd) : null;
  if (!workspacePath) {
    return [];
  }

  const workspaceGitFile = regularFilePathInsideDirectoryIfPresent(
    path.join(workspacePath, ".git"),
    workspacePath,
  );
  if (!workspaceGitFile) {
    return [];
  }

  const dotGitContent = readTextFileIfPresent(workspaceGitFile);
  if (!dotGitContent) {
    return [];
  }
  const rawGitDir = parseGitDirPointer(dotGitContent);
  if (!rawGitDir) {
    return [];
  }
  const gitDir = realpathDirectoryIfPresent(resolveGitPath(workspacePath, rawGitDir));
  if (!gitDir) {
    return [];
  }
  if (!linkedWorktreeGitDirBelongsToWorkspace(gitDir, workspaceGitFile, workspacePath)) {
    return [];
  }

  const commonDirCandidate = resolveCommonGitDir(gitDir);
  const commonDir = commonDirCandidate ? realpathDirectoryIfPresent(commonDirCandidate) : null;
  if (!commonDir) {
    return [];
  }

  const worktreesRoot = realpathContainedDirectory(commonDir, path.join(commonDir, "worktrees"));
  if (worktreesRoot.status !== "contained" || !isPathInsideOrEqual(worktreesRoot.path, gitDir)) {
    return [];
  }

  const objectsRoot = realpathContainedDirectory(commonDir, path.join(commonDir, "objects"));
  if (objectsRoot.status !== "contained") {
    return [];
  }

  const writableRoots = [gitDir, objectsRoot.path];
  const headState = parseGitHeadState(readTextFileIfPresent(path.join(gitDir, "HEAD")));
  switch (headState.type) {
    case "detached":
      if (!addDetachedHeadWritableRoots(commonDir, writableRoots)) {
        return [];
      }
      break;
    case "ref":
      if (!addRefWritableRoots(commonDir, headState.ref, writableRoots)) {
        return [];
      }
      break;
    case "unsafe":
      break;
  }

  return [...new Set(writableRoots)];
}

export function buildCodexSpawnEnv(
  config: SegmentConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...config.options.envVars };
  const hasMcpToken =
    !config.readOnlyReflection &&
    config.mcpServer.url.trim().length > 0 &&
    config.mcpServer.bearerToken.trim().length > 0;
  if (hasMcpToken) {
    env[CODEX_MCP_BEARER_TOKEN_ENV_VAR] = config.mcpServer.bearerToken;
  } else {
    delete env[CODEX_MCP_BEARER_TOKEN_ENV_VAR];
  }
  return env;
}

export function buildCodexThreadConfig(
  config: SegmentConfig,
  cwd: string,
  sandbox: CodexSandboxMode | undefined = mapCodexSandboxMode(config.options.permissionMode),
): Record<string, unknown> | undefined {
  const threadConfig: Record<string, unknown> = {};

  const mcpUrl = config.mcpServer.url.trim();
  const hasMcpUrl = !config.readOnlyReflection && mcpUrl.length > 0;
  const hasBearerToken = hasMcpUrl && config.mcpServer.bearerToken.trim().length > 0;
  if (hasMcpUrl) {
    const serverName = config.mcpServer.name.trim() || "pitchfork";
    threadConfig[`mcp_servers.${serverName}`] = {
      url: mcpUrl,
      ...(hasBearerToken ? { bearer_token_env_var: CODEX_MCP_BEARER_TOKEN_ENV_VAR } : {}),
      tool_timeout_sec: config.toolTimeoutSec ?? DEFAULT_CODEX_MCP_TOOL_TIMEOUT_SEC,
    };
  }

  if (hasBearerToken) {
    threadConfig["shell_environment_policy.exclude"] = [CODEX_MCP_BEARER_TOKEN_ENV_VAR];
  }

  if (config.options.envVars) {
    for (const [key, value] of Object.entries(config.options.envVars).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (key === CODEX_MCP_BEARER_TOKEN_ENV_VAR) continue;
      if (!VALID_ENV_VAR_NAME.test(key)) continue;
      threadConfig[`shell_environment_policy.set.${key}`] = value;
    }
  }

  const reasoningLevel = config.options.reasoningLevel?.trim();
  if (reasoningLevel && reasoningLevel.length > 0) {
    threadConfig["model_reasoning_effort"] = reasoningLevel;
  }

  if (sandbox === "workspace-write") {
    const writableRoots = resolveCodexGitWritableRoots(cwd);
    if (writableRoots.length > 0) {
      threadConfig["sandbox_workspace_write.writable_roots"] = writableRoots;
    }
  }

  return Object.keys(threadConfig).length > 0 ? threadConfig : undefined;
}

export function buildCodexThreadParams(
  config: SegmentConfig,
  cwd: string,
  resumeThreadId?: string,
): Record<string, unknown> {
  const approvalPolicy = mapCodexApprovalPolicy(config.options.permissionMode);
  const sandbox = mapCodexSandboxMode(config.options.permissionMode);
  const serviceTier = normalizeCodexServiceTier(config.options.serviceTier);
  const threadConfig = buildCodexThreadConfig(config, cwd, sandbox);

  return {
    ...(resumeThreadId ? { threadId: resumeThreadId } : {}),
    cwd,
    ...buildCodexInstructionParams(config),
    ...(config.options.model ? { model: config.options.model } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(threadConfig ? { config: threadConfig } : {}),
  };
}

export interface CodexAdapterOptions {
  readonly executable?: string;
}

/**
 * Pure parser for a native Codex `model/list` JSON-RPC result payload.
 */
export function parseCodexModelList(result: Record<string, unknown> | undefined): ModelInfo[] {
  const rawList = Array.isArray(result?.["data"])
    ? result["data"]
    : Array.isArray(result?.["models"])
      ? result["models"]
      : [];

  const models: ModelInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry["hidden"] === true) continue;
    const id =
      (typeof entry["model"] === "string" && entry["model"].trim()) ||
      (typeof entry["id"] === "string" && entry["id"].trim()) ||
      "";
    if (!id) continue;
    const label =
      typeof entry["displayName"] === "string" && entry["displayName"].trim().length > 0
        ? entry["displayName"].trim()
        : id;
    const rawEfforts = Array.isArray(entry["supportedReasoningEfforts"])
      ? entry["supportedReasoningEfforts"]
      : [];
    const reasoningLevels = rawEfforts
      .map((eff) =>
        eff &&
        typeof eff === "object" &&
        typeof (eff as Record<string, unknown>)["reasoningEffort"] === "string"
          ? ((eff as Record<string, unknown>)["reasoningEffort"] as string)
          : null,
      )
      .filter((v): v is string => v !== null);
    const contextWindow =
      typeof entry["contextWindow"] === "number" ? entry["contextWindow"] : undefined;
    const isDefault = entry["isDefault"] === true;

    models.push({
      id,
      label,
      ...(isDefault ? { isDefault: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    });
  }
  return models;
}

/**
 * Pure translator for a native Codex `app-server` JSON-RPC notification.
 */
export function translateCodexNotification(
  method: string,
  params: Record<string, unknown>,
  state: { accumulatedText: string; activeTurnId?: string; codexThreadId?: string },
): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } {
  const events: CanonicalEvent[] = [];

  switch (method) {
    case "thread/started": {
      const thread = params["thread"] as Record<string, unknown> | undefined;
      if (typeof thread?.["id"] === "string") {
        state.codexThreadId = thread["id"];
        events.push({ kind: "session_bound", nativeSessionId: thread["id"], restorable: true });
      }
      return { events, turnDone: false };
    }
    case "turn/started": {
      const turn = params["turn"] as Record<string, unknown> | undefined;
      if (typeof turn?.["id"] === "string") {
        state.activeTurnId = turn["id"];
      }
      return { events, turnDone: false };
    }
    case "item/agentMessage/delta": {
      const delta = typeof params["delta"] === "string" ? params["delta"] : "";
      if (delta.length > 0) {
        state.accumulatedText += delta;
        events.push({ kind: "text_delta", text: delta });
      }
      return { events, turnDone: false };
    }
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta": {
      const delta = typeof params["delta"] === "string" ? params["delta"] : "";
      if (delta.length > 0) {
        events.push({ kind: "thinking_delta", text: delta });
      }
      return { events, turnDone: false };
    }
    case "item/started": {
      const item = params["item"] as Record<string, unknown> | undefined;
      const itemType = typeof item?.["type"] === "string" ? item["type"] : "";
      if (
        itemType === "agentMessage" &&
        state.accumulatedText.length > 0 &&
        !state.accumulatedText.endsWith("\n")
      ) {
        state.accumulatedText += "\n\n";
        events.push({ kind: "text_delta", text: "\n\n" });
        return { events, turnDone: false };
      }
      const callId = typeof item?.["id"] === "string" ? item["id"] : "codex_item";
      if (
        itemType === "commandExecution" ||
        itemType === "mcpToolCall" ||
        itemType === "fileChange"
      ) {
        const tool =
          typeof item?.["tool"] === "string"
            ? item["tool"]
            : itemType === "commandExecution"
              ? "bash"
              : itemType;
        events.push({
          kind: "tool_call",
          callId,
          tool,
          input: item?.["command"] ?? item?.["arguments"] ?? item?.["changes"] ?? {},
        });
      }
      return { events, turnDone: false };
    }
    case "item/completed": {
      const item = params["item"] as Record<string, unknown> | undefined;
      const itemType = typeof item?.["type"] === "string" ? item["type"] : "";
      const callId = typeof item?.["id"] === "string" ? item["id"] : "codex_item";
      if (
        itemType === "commandExecution" ||
        itemType === "mcpToolCall" ||
        itemType === "fileChange"
      ) {
        const tool =
          typeof item?.["tool"] === "string"
            ? item["tool"]
            : itemType === "commandExecution"
              ? "bash"
              : itemType;
        const ok = item?.["status"] !== "failed" && item?.["exitCode"] !== 1;
        const output =
          typeof item?.["aggregatedOutput"] === "string"
            ? item["aggregatedOutput"]
            : typeof item?.["output"] === "string"
              ? item["output"]
              : JSON.stringify(item?.["result"] ?? null);
        events.push({
          kind: "tool_result",
          callId,
          tool,
          ok,
          summary: summarizeToolValue(item, ok),
          output,
        });
      }
      return { events, turnDone: false };
    }
    case "thread/tokenUsage/updated": {
      const usage = params["tokenUsage"] as Record<string, unknown> | undefined;
      const total = usage?.["total"] as Record<string, unknown> | undefined;
      if (total) {
        events.push({
          kind: "usage",
          total: {
            inputTokens: Number(total["inputTokens"] ?? 0),
            outputTokens: Number(total["outputTokens"] ?? 0),
            cachedInputTokens: Number(total["cachedInputTokens"] ?? 0),
          },
          cumulative: true,
        });
      }
      return { events, turnDone: false };
    }
    case "turn/completed": {
      const turn = params["turn"] as Record<string, unknown> | undefined;
      const status = turn?.["status"];
      if (status !== "completed" && status !== "interrupted") {
        const err = turn?.["error"] as Record<string, unknown> | undefined;
        const message = typeof err?.["message"] === "string" ? err["message"] : "Codex turn failed";
        const hint = classifyRecoveryHint(message);
        if (hint) {
          events.push({ kind: "recovery_hint", ...hint, message });
        }
        events.push({ kind: "error", message, retryable: isRetryableTransportError(message) });
        events.push({ kind: "turn_completed", status: "failed" });
      } else {
        events.push({
          kind: "turn_completed",
          status: status === "interrupted" ? "interrupted" : "completed",
          ...(state.accumulatedText.length > 0 ? { finalText: state.accumulatedText } : {}),
        });
      }
      return { events, turnDone: true };
    }
    default:
      return { events, turnDone: false };
  }
}

/**
 * Native Codex provider adapter (`codex app-server` JSON-RPC 2.0 over stdio).
 */
export class CodexProviderAdapter implements ProviderAdapter {
  readonly #bin: string;
  readonly #processes = new Map<string, CodexProcessState>();

  constructor(options: CodexAdapterOptions = {}) {
    this.#bin = options.executable ?? "codex";
  }

  id(): string {
    return "codex";
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "inject",
      supportsToolFreeReflection: false,
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    };
  }

  async health(): Promise<HealthStatus> {
    const ver = await runCliQuick(this.#bin, ["--version"]);
    if (!ver.ok && ver.code === "ENOENT") {
      return { status: "missing_executable", message: `Binary '${this.#bin}' not found on PATH` };
    }
    const codexHome = process.env["CODEX_HOME"] ?? path.join(os.homedir(), ".codex");
    const hasAuth =
      fs.existsSync(path.join(codexHome, "auth.json")) || Boolean(process.env["OPENAI_API_KEY"]);
    if (!hasAuth) {
      return {
        status: "auth_required",
        version: ver.stdout.trim(),
        message: "Run `codex login` to authenticate.",
      };
    }
    return { status: "ready", version: ver.stdout.trim() };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    // Reuse any running app-server process if present; otherwise query a short-lived one.
    const existing = this.#processes.values().next().value;
    if (existing) {
      try {
        const resp = await this.#rpcCall(existing, "model/list", {}, 10_000);
        return parseCodexModelList(resp["result"] as Record<string, unknown> | undefined);
      } catch {
        // Fall through to fresh one-shot query.
      }
    }

    return this.#queryModelsViaAppServer();
  }

  #queryModelsViaAppServer(): Promise<readonly ModelInfo[]> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (models: readonly ModelInfo[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        managed.endStdin();
        managed.kill("SIGTERM");
        resolve(models);
      };

      const managed = spawnManagedProcess({
        bin: this.#bin,
        args: ["app-server"],
        stdio: ["pipe", "pipe", "ignore"],
        onError: () => finish([]),
        onClose: () => finish([]),
        onStdoutLine: (line) => {
          if (!line.trim().startsWith("{")) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg["id"] === 1) {
            if (msg["error"]) {
              finish([]);
              return;
            }
            managed.writeLine(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
            managed.writeLine(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} }),
            );
          } else if (msg["id"] === 2) {
            finish(parseCodexModelList(msg["result"] as Record<string, unknown> | undefined));
          }
        },
      });

      const timer = setTimeout(() => finish([]), 10_000);

      if (
        !managed.writeLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "pitchfork", version: "0.1.0" },
              capabilities: { experimentalApi: true },
            },
          }),
        )
      ) {
        finish([]);
      }
    });
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return this.#openAppServer(config, undefined, true);
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    if (!segment.nativeSessionId) {
      throw new Error("Codex segment missing nativeSessionId for resume");
    }
    return this.#openAppServer(config, segment.nativeSessionId, false);
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#processes.get(segment.segmentId);
    if (!state || !state.codexThreadId) {
      throw new Error(`No live Codex thread for segment ${segment.segmentId}`);
    }
    const queue = new AsyncEventQueue<CanonicalEvent>();
    state.activeQueue = queue;
    state.accumulatedText = "";

    const promptText = state.hydrationPending
      ? buildHydratedTurnPrompt(input.text, state.config.hydrationInput)
      : input.text;
    state.hydrationPending = false;

    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });

    const turnServiceTier = normalizeCodexServiceTier(input.options?.serviceTier);
    void this.#rpcCall(state, "turn/start", {
      threadId: state.codexThreadId,
      input: [{ type: "text", text: promptText }],
      ...(input.options?.model ? { model: input.options.model } : {}),
      ...(input.options?.reasoningLevel ? { effort: input.options.reasoningLevel } : {}),
      ...(turnServiceTier !== undefined ? { serviceTier: turnServiceTier } : {}),
    }).catch((err) => {
      if (state.activeQueue !== queue) return;
      state.activeQueue = null;
      const msg = err instanceof Error ? err.message : String(err);
      queue.push({ kind: "error", message: msg, retryable: isRetryableTransportError(msg) });
      queue.push({ kind: "turn_completed", status: "failed" });
      queue.close();
    });

    return queue;
  }

  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    const state = this.#processes.get(segment.segmentId);
    if (!state || !state.codexThreadId) {
      throw new Error(`No live Codex thread for segment ${segment.segmentId}`);
    }
    const queue = new AsyncEventQueue<CanonicalEvent>();
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });
    void this.#rpcCall(state, "turn/steer", {
      threadId: state.codexThreadId,
      ...(state.activeTurnId ? { expectedTurnId: state.activeTurnId } : {}),
      input: [{ type: "text", text: input.text }],
    }).catch(() => {});
    queue.close();
    return queue;
  }

  async resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) return;
    const pending = state.pendingServerRequests.get(interactionId);
    if (!pending) return;
    state.pendingServerRequests.delete(interactionId);

    const result = buildCodexApprovalResponse(pending.method, pending.params, response);

    this.#writeJson(state, { jsonrpc: "2.0", id: pending.rpcId, result });
  }

  /**
   * Aborts only the active in-flight turn via the `turn/interrupt` RPC. The
   * persistent `app-server` process and Codex thread stay live so the next
   * `sendTurn` continues the same thread; the aborted turn finishes with an
   * `interrupted` completion frame from the server.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state || !state.codexThreadId || !state.activeTurnId) return;
    await this.#rpcCall(state, "turn/interrupt", {
      threadId: state.codexThreadId,
      turnId: state.activeTurnId,
    });
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#processes.get(segment.segmentId);
    if (!state) return;
    this.#processes.delete(segment.segmentId);
    if (intent === "interrupt" && state.codexThreadId && state.activeTurnId) {
      try {
        await this.#rpcCall(state, "turn/interrupt", {
          threadId: state.codexThreadId,
          turnId: state.activeTurnId,
        });
      } catch {
        // best-effort interrupt
      }
    }
    state.managed.endStdin();
    state.managed.kill("SIGTERM");
    state.activeQueue?.close();
    cleanupCodexTempDir(state.tempSkillsDir);
  }

  async #openAppServer(
    config: SegmentConfig,
    resumeThreadId: string | undefined,
    hydrateFirstTurn: boolean,
  ): Promise<ActiveSegment> {
    // Codex RPC cannot attest the effective native tool inventory.
    if (config.readOnlyReflection) throw new Error("Cannot verify tool-free reflection for Codex.");
    const cwd = config.cwd ?? process.cwd();
    const env = buildCodexSpawnEnv(config, process.env);
    const args = ["app-server"];

    let state!: CodexProcessState;
    let tempSkillsDir: string | undefined;
    const configuredRoots = config.readOnlyReflection
      ? []
      : normalizeCodexSkillDirs(config.skillDirs);
    if (
      !config.readOnlyReflection &&
      configuredRoots.length === 0 &&
      config.skills &&
      config.skills.length > 0
    ) {
      const materialized = materializeCodexPortableSkills(config.skills);
      if (materialized) {
        tempSkillsDir = materialized;
      }
    }
    const extraRoots = tempSkillsDir ? [tempSkillsDir] : configuredRoots;

    let managed: ManagedProcess;
    try {
      managed = spawnManagedProcess({
        bin: this.#bin,
        args,
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        onStdoutLine: (line) => {
          if (!line.trim().startsWith("{")) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }

          const method = typeof msg["method"] === "string" ? msg["method"] : undefined;
          const hasId = msg["id"] !== undefined;

          // Response to one of our outgoing JSON-RPC requests.
          if (!method && hasId && typeof msg["id"] === "number") {
            const resolver = state.pendingClientRequests.get(msg["id"]);
            if (resolver) {
              state.pendingClientRequests.delete(msg["id"]);
              resolver(msg);
            }
            return;
          }

          // Server-initiated interactive approval / user input request.
          if (method && hasId) {
            const params = (msg["params"] ?? {}) as Record<string, unknown>;
            // In default YOLO ("full") mode, auto-accept provider tool/command/MCP approvals
            // while still surfacing explicit user-input questions (`requestUserInput`).
            if (
              state.config.options.permissionMode === "full" &&
              method !== "item/tool/requestUserInput"
            ) {
              const autoResult = buildCodexApprovalResponse(method, params, {
                kind: "approval",
                decision: "allow",
              });
              this.#writeJson(state, { jsonrpc: "2.0", id: msg["id"], result: autoResult });
              return;
            }
            const interactionId = `codex_req_${String(msg["id"])}`;
            state.pendingServerRequests.set(interactionId, { rpcId: msg["id"], method, params });
            const title =
              typeof params["message"] === "string" && params["message"].trim().length > 0
                ? params["message"]
                : typeof params["reason"] === "string" && params["reason"].trim().length > 0
                  ? params["reason"]
                  : method === "mcpServer/elicitation/request"
                    ? `MCP request (${typeof params["serverName"] === "string" ? params["serverName"] : "pitchfork"})`
                    : `Codex approval (${method})`;
            state.activeQueue?.push({
              kind: "interaction_requested",
              interactionId,
              payload: {
                kind: "approval",
                subject: method.includes("fileChange")
                  ? "file_change"
                  : method === "mcpServer/elicitation/request"
                    ? "tool_use"
                    : method.includes("permissions")
                      ? "permission_grant"
                      : "command",
                title,
                input: params,
              },
            });
            return;
          }

          // Server notification.
          if (method) {
            const params = (msg["params"] ?? {}) as Record<string, unknown>;
            const translated = translateCodexNotification(method, params, state);
            if (state.activeQueue) {
              for (const ev of translated.events) {
                state.activeQueue.push(ev);
              }
              if (translated.turnDone) {
                state.activeQueue.close();
                state.activeQueue = null;
              }
            }
          }
        },
        onClose: () => {
          if (this.#processes.get(config.segmentId) === state) {
            this.#processes.delete(config.segmentId);
          }
          cleanupCodexTempDir(tempSkillsDir);
          if (state.activeQueue) {
            const detail = managed.stderr().trim() || "Codex exited before turn completion.";
            state.activeQueue.push({
              kind: "error",
              message: detail,
              retryable: true,
            });
            state.activeQueue.push({ kind: "turn_completed", status: "failed" });
            state.activeQueue.close();
            state.activeQueue = null;
          }
        },
      });
    } catch (error) {
      cleanupCodexTempDir(tempSkillsDir);
      throw error;
    }
    const proc = managed.proc;

    state = {
      managed,
      config,
      ...(tempSkillsDir !== undefined ? { tempSkillsDir } : {}),
      hydrationPending: hydrateFirstTurn,
      activeQueue: null,
      accumulatedText: "",
      rpcId: 0,
      pendingClientRequests: new Map(),
      pendingServerRequests: new Map(),
    };
    this.#processes.set(config.segmentId, state);

    const failPending = (error: Error) => {
      for (const resolve of state.pendingClientRequests.values())
        resolve({ error: { message: error.message } });
      state.pendingClientRequests.clear();
    };
    proc.once("error", failPending);
    proc.once("close", () => failPending(new Error("Codex exited during RPC.")));
    try {
      await this.#rpcCall(state, "initialize", {
        clientInfo: { name: "pitchfork", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.#writeJson(state, { jsonrpc: "2.0", method: "initialized" });

      if (extraRoots.length > 0) {
        try {
          await this.#rpcCall(state, "skills/extraRoots/set", { extraRoots });
        } catch (error) {
          if (proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
            throw error;
          }
          // Ignore unsupported-method errors from older or mock Codex app-server builds.
        }
      }

      const threadParams = buildCodexThreadParams(config, cwd, resumeThreadId);
      const threadResp = resumeThreadId
        ? await this.#rpcCall(state, "thread/resume", threadParams)
        : await this.#rpcCall(state, "thread/start", threadParams);

      const resultObj = threadResp["result"] as Record<string, unknown> | undefined;
      const threadObj = resultObj?.["thread"] as Record<string, unknown> | undefined;
      const threadId = (typeof threadObj?.["id"] === "string" && threadObj["id"]) || resumeThreadId;
      if (threadId) {
        state.codexThreadId = threadId;
      }

      return {
        segmentId: config.segmentId,
        ownerId: config.ownerId,
        provider: "codex",
        ...(threadId !== undefined ? { nativeSessionId: threadId } : {}),
        restorable: true,
      };
    } catch (error) {
      if (this.#processes.get(config.segmentId) === state) {
        this.#processes.delete(config.segmentId);
      }
      managed.endStdin();
      managed.kill("SIGTERM");
      cleanupCodexTempDir(tempSkillsDir);
      throw error;
    }
  }

  #writeJson(state: CodexProcessState, payload: Record<string, unknown>): boolean {
    return state.managed.writeLine(JSON.stringify(payload));
  }

  #rpcCall(
    state: CodexProcessState,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    const id = ++state.rpcId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pendingClientRequests.delete(id);
        reject(new Error(`Codex RPC timeout for ${method}`));
      }, timeoutMs);
      state.pendingClientRequests.set(id, (msg) => {
        clearTimeout(timer);
        if (msg["error"]) {
          const err = msg["error"] as { message?: string };
          reject(new Error(err.message ?? `Codex RPC error on ${method}`));
        } else {
          resolve(msg);
        }
      });
      this.#writeJson(state, { jsonrpc: "2.0", id, method, params });
    });
  }
}
