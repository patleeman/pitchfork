import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  McpServerBinding,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  RecoveryHintKind,
  SegmentConfig,
  SegmentRecord,
  SkillDescriptor,
  SteerInput,
  StopIntent,
  TokenUsage,
  TurnInput,
} from "@pitchfork/core";
import { inferModelContextWindow } from "@pitchfork/core";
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

/**
 * Writes an NDJSON frame to an Antigravity subprocess stdin pipe.
 * Returns `false` if stdin is missing, destroyed, non-writable, or fails to write.
 */
export function writeAntigravityStdinFrame(
  stdin: NodeJS.WritableStream | null | undefined,
  frame: Record<string, unknown>,
  onError?: (err: Error) => void,
): boolean {
  if (!stdin) return false;
  const candidate = stdin as NodeJS.WritableStream & {
    destroyed?: boolean;
    writable?: boolean;
    writableEnded?: boolean;
  };
  if (candidate.destroyed || candidate.writable === false || candidate.writableEnded) {
    return false;
  }
  try {
    stdin.write(`${JSON.stringify(frame)}\n`, (err) => {
      if (err) {
        onError?.(err);
      }
    });
    return true;
  } catch (err) {
    onError?.(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

interface AgyTurnHandle {
  readonly queue: AsyncEventQueue<CanonicalEvent>;
  managed: ManagedProcess | null;
  interruptPending: boolean;
  superseded: boolean;
  terminalEmitted: boolean;
}

interface AgySegmentState {
  config: SegmentConfig;
  conversationId?: string | undefined;
  hydrationPending: boolean;
  pendingSessionReplacementReason?: string | undefined;
  pluginRoot?: string | undefined;
  stopped: boolean;
  activeTurn: AgyTurnHandle | null;
  activeManaged: ManagedProcess | null;
  lastManaged: ManagedProcess | null;
  retiringManaged: Set<ManagedProcess>;
  activeQueue: AsyncEventQueue<CanonicalEvent> | null;
}

const MODEL_TIER_SUFFIXES = ["-none", "-low", "-medium", "-high", "-xhigh", "-max"] as const;
const VALID_AGY_EFFORT_LEVELS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

/** Antigravity CLI hard per-file rule cap (24,000 UTF-8 bytes). */
export const AGY_RULE_HARD_LIMIT_BYTES = 24_000;
/** Default per-file rule chunk budget with safety headroom under `agy`'s 24,000-byte cap. */
export const AGY_RULE_CHUNK_MAX_BYTES = 22_000;

const OVERFLOW_RULE_FRONTMATTER = "---\ntrigger: always_on\n---\n\n";
const SAFE_SKILL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function modelTierSuffix(model?: string): string | undefined {
  if (!model) return undefined;
  const lower = model.trim().toLowerCase();
  for (const sfx of MODEL_TIER_SUFFIXES) {
    if (lower.endsWith(sfx)) return sfx.slice(1);
  }
  return undefined;
}

export interface AntigravityRuleFile {
  readonly filename: string;
  readonly content: string;
}

/**
 * Splits a single oversized line on UTF-8 codepoint boundaries so every piece fits within `budgetBytes`.
 */
function splitLineByUtf8Bytes(line: string, budgetBytes: number): string[] {
  if (Buffer.byteLength(line, "utf8") <= budgetBytes) {
    return [line];
  }
  const pieces: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > budgetBytes && current.length > 0) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    pieces.push(current);
  }
  return pieces;
}

/**
 * Pure splitter that packs `systemInstructions` into `rules/AGENTS.md` (and numbered
 * `rules/02-instructions.md`, `rules/03-instructions.md`, ... with `trigger: always_on`
 * frontmatter if it exceeds `maxBytes`), guaranteeing every file stays within `agy`'s
 * 24,000-byte per-file rule cap.
 */
export function splitAntigravityRuleFiles(
  instructions: string,
  maxBytes = AGY_RULE_CHUNK_MAX_BYTES,
): AntigravityRuleFile[] {
  const normalized = instructions.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) {
    return [];
  }

  const headerBytes = Buffer.byteLength(OVERFLOW_RULE_FRONTMATTER, "utf8");
  const effectiveMax = Math.max(headerBytes + 16, Math.min(maxBytes, AGY_RULE_HARD_LIMIT_BYTES));
  const withTrailingNewline = normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  if (Buffer.byteLength(withTrailingNewline, "utf8") <= effectiveMax) {
    return [{ filename: "AGENTS.md", content: withTrailingNewline }];
  }
  if (Buffer.byteLength(normalized, "utf8") <= effectiveMax) {
    return [{ filename: "AGENTS.md", content: normalized }];
  }

  const rawLines = normalized.split("\n");
  const files: AntigravityRuleFile[] = [];
  let chunkIndex = 0;
  let currentPrefix = "";
  let currentBody = "";
  let currentBudget = effectiveMax;

  const startNextChunk = (): void => {
    chunkIndex += 1;
    currentPrefix = chunkIndex === 0 ? "" : OVERFLOW_RULE_FRONTMATTER;
    currentBody = "";
    currentBudget = effectiveMax - Buffer.byteLength(currentPrefix, "utf8");
  };

  const flushChunk = (): void => {
    if (currentBody.length === 0) return;
    const filename =
      chunkIndex === 0 ? "AGENTS.md" : `${String(chunkIndex + 1).padStart(2, "0")}-instructions.md`;
    const bodyWithNewline =
      !currentBody.endsWith("\n") && Buffer.byteLength(currentBody, "utf8") + 1 <= currentBudget
        ? `${currentBody}\n`
        : currentBody;
    files.push({ filename, content: `${currentPrefix}${bodyWithNewline}` });
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const isLast = i === rawLines.length - 1;
    const lineWithBreak = isLast ? line : `${line}\n`;
    const lineBytes = Buffer.byteLength(lineWithBreak, "utf8");

    if (lineBytes <= currentBudget) {
      const currentBytes = Buffer.byteLength(currentBody, "utf8");
      if (currentBytes + lineBytes <= currentBudget) {
        currentBody += lineWithBreak;
      } else {
        flushChunk();
        startNextChunk();
        if (lineBytes <= currentBudget) {
          currentBody = lineWithBreak;
        } else {
          // Fits first chunk budget but not overflow budget (after frontmatter).
          const pieces = splitLineByUtf8Bytes(lineWithBreak, currentBudget);
          for (let p = 0; p < pieces.length; p++) {
            currentBody = pieces[p]!;
            if (p < pieces.length - 1) {
              flushChunk();
              startNextChunk();
            }
          }
        }
      }
      continue;
    }

    // Single line exceeds chunk budget: flush existing body and split across chunks safely.
    if (currentBody.length > 0) {
      flushChunk();
      startNextChunk();
    }
    const pieces = splitLineByUtf8Bytes(lineWithBreak, currentBudget);
    for (let p = 0; p < pieces.length; p++) {
      const piece = pieces[p]!;
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (Buffer.byteLength(currentBody, "utf8") + pieceBytes > currentBudget && currentBody) {
        flushChunk();
        startNextChunk();
      }
      // Re-split if moving from chunk 0 to overflow shrank the budget.
      if (pieceBytes > currentBudget) {
        const subPieces = splitLineByUtf8Bytes(piece, currentBudget);
        for (let s = 0; s < subPieces.length; s++) {
          currentBody = subPieces[s]!;
          if (s < subPieces.length - 1) {
            flushChunk();
            startNextChunk();
          }
        }
      } else {
        currentBody += piece;
      }
    }
  }

  flushChunk();
  return files;
}

export interface AntigravityMcpConfig {
  readonly mcpServers: Readonly<
    Record<
      string,
      {
        readonly url: string;
        readonly headers: { readonly Authorization: string };
        readonly tools?: Readonly<Record<string, { readonly eager: true }>>;
      }
    >
  >;
}

/**
 * Pure builder for Antigravity plugin `mcp_config.json`.
 * Antigravity lazy-loads all MCP tools by default; listing core tools under
 * `tools[name] = { eager: true }` registers them eagerly in the initial toolset.
 */
export function buildAntigravityMcpConfig(mcpServer: McpServerBinding): AntigravityMcpConfig {
  const serverName = mcpServer.name?.trim() || "pitchfork";
  const eagerTools = (mcpServer.eagerTools ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const tools =
    eagerTools.length > 0
      ? Object.fromEntries(eagerTools.map((name) => [name, { eager: true as const }]))
      : undefined;
  return {
    mcpServers: {
      [serverName]: {
        url: mcpServer.url,
        headers: { Authorization: `Bearer ${mcpServer.bearerToken}` },
        ...(tools !== undefined ? { tools } : {}),
      },
    },
  };
}

/**
 * Populates `<pluginDir>/skills/<slug>/` from `skillDirs` and portable `skills` descriptors.
 * Note: `agy` does not traverse symlinked directories under `plugins/<name>/skills/`, so each
 * skill folder is copied (with symlinks dereferenced) while deduplicating collisions deterministically.
 */
function populateAgyPluginSkills(
  pluginDir: string,
  skillDirs?: readonly string[],
  skills?: readonly SkillDescriptor[],
): void {
  const skillsDestDir = path.join(pluginDir, "skills");
  fs.rmSync(skillsDestDir, { recursive: true, force: true });

  const seenSlugs = new Set<string>();
  const ensureDestRoot = (): void => {
    fs.mkdirSync(skillsDestDir, { recursive: true, mode: 0o700 });
  };

  for (const rawDir of skillDirs ?? []) {
    const trimmed = rawDir.trim();
    if (!trimmed) continue;
    let rootStat: fs.Stats;
    try {
      rootStat = fs.statSync(trimmed);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    // Support direct single-skill directories (`<dir>/SKILL.md`) as well as skill root folders.
    if (fs.existsSync(path.join(trimmed, "SKILL.md"))) {
      const slug = path.basename(trimmed);
      if (SAFE_SKILL_SLUG.test(slug) && !seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        ensureDestRoot();
        try {
          fs.cpSync(trimmed, path.join(skillsDestDir, slug), {
            recursive: true,
            dereference: true,
          });
        } catch {
          // Skip unreadable skill folders without failing the segment.
        }
      }
      continue;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(trimmed).sort(compareAscii);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!SAFE_SKILL_SLUG.test(entry) || seenSlugs.has(entry)) continue;
      const srcSkillDir = path.join(trimmed, entry);
      let entryStat: fs.Stats;
      try {
        entryStat = fs.statSync(srcSkillDir);
      } catch {
        continue;
      }
      if (!entryStat.isDirectory()) continue;
      if (!fs.existsSync(path.join(srcSkillDir, "SKILL.md"))) continue;
      seenSlugs.add(entry);
      ensureDestRoot();
      try {
        fs.cpSync(srcSkillDir, path.join(skillsDestDir, entry), {
          recursive: true,
          dereference: true,
        });
      } catch {
        // Skip unreadable skill folders without failing the segment.
      }
    }
  }

  for (const skill of skills ?? []) {
    const slug = skill.slug.trim();
    if (!SAFE_SKILL_SLUG.test(slug) || seenSlugs.has(slug)) continue;
    if (skill.content.trim().length === 0) continue;
    seenSlugs.add(slug);
    const destSkillDir = path.join(skillsDestDir, slug);
    fs.mkdirSync(destSkillDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(destSkillDir, "SKILL.md"), skill.content, { mode: 0o600 });
  }
}

export const AGY_NATIVE_SCHEDULE_DENY_REASON =
  "Native schedule is disabled in Pitchfork. Use Pitchfork schedule_message for one-shot wakeups or automation_create for recurring script jobs.";

export const AGY_PACT_HOOK_MATCHER =
  "^(run_command|bash|shell|exec|read_file|view_file|read|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|apply_patch|edit|write|delete_file|remove_file|list_dir|find_by_name|ls|search_web|read_url_content)$";

export interface AntigravityPactHookConfig {
  readonly mode: "shadow" | "enforce";
  readonly binaryPath: string;
  readonly configDir: string;
  readonly stateDir: string;
  readonly scope?: string;
}

export interface AntigravityHooksConfig {
  readonly [hookName: string]: {
    readonly PreToolUse: readonly {
      readonly matcher: string;
      readonly hooks: readonly {
        readonly type: "command";
        readonly command: string;
      }[];
    }[];
  };
}

/**
 * Extracts explicit blood-pact hook configuration populated via `hydration.extend` env vars.
 * Returns `null` when Pact is off, incomplete, or not using the native `blood-pact` binary.
 */
export function resolveAntigravityPactHookConfig(
  envVars?: Readonly<Record<string, string>>,
): AntigravityPactHookConfig | null {
  if (!envVars) return null;
  const mode = envVars["PITCHFORK_PACT_MODE"]?.trim();
  if (mode !== "shadow" && mode !== "enforce") return null;
  const binaryPath = envVars["PITCHFORK_PACT_BIN"]?.trim() ?? "";
  const configDir = envVars["PITCHFORK_PACT_CONFIG_DIR"]?.trim() ?? "";
  const stateDir = envVars["PITCHFORK_PACT_STATE_DIR"]?.trim() ?? "";
  const scope = envVars["PITCHFORK_PACT_SCOPE"]?.trim() ?? "";
  if (!binaryPath || !configDir || !stateDir) return null;
  return { mode, binaryPath, configDir, stateDir, ...(scope ? { scope } : {}) };
}

/**
 * Self-contained ESM bridge translating Antigravity's camelCase `PreToolUse`
 * payload to `blood-pact hook pre-tool-use` and emitting protojson-safe
 * top-level `{ decision, reason }` responses (`allow` / `ask` / `deny`).
 */
export function buildAntigravityPactHookScript(): string {
  return `import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = path.join(here, "pact-hook-config.json");

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function firstStr(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return "";
}

function mapAgyTool(name, args) {
  const lower = String(name || "").trim().toLowerCase();
  if (lower === "run_command" || lower === "bash" || lower === "shell" || lower === "exec") {
    return { tool_name: "Bash", tool_input: { command: firstStr(args, ["CommandLine", "command", "cmd"]) } };
  }
  if (lower === "read_file" || lower === "view_file" || lower === "read") {
    return { tool_name: "Read", tool_input: { file_path: firstStr(args, ["Path", "AbsolutePath", "file_path", "path"]) } };
  }
  if (lower === "write_file" || lower === "write_to_file" || lower === "write") {
    return { tool_name: "Write", tool_input: { file_path: firstStr(args, ["Path", "TargetFile", "file_path", "path"]) } };
  }
  if (
    lower === "edit_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "apply_patch" ||
    lower === "edit"
  ) {
    return { tool_name: "Edit", tool_input: { file_path: firstStr(args, ["Path", "TargetFile", "file_path", "path"]) } };
  }
  if (lower === "list_dir" || lower === "find_by_name" || lower === "ls") {
    return { tool_name: "Glob", tool_input: { path: firstStr(args, ["Path", "DirectoryPath", "dir", "path"]) } };
  }
  if (lower === "search_web") {
    return { tool_name: "WebSearch", tool_input: { query: firstStr(args, ["query"]) } };
  }
  if (lower === "read_url_content") {
    return { tool_name: "WebFetch", tool_input: { url: firstStr(args, ["url", "Url", "href"]) } };
  }
  if (lower === "delete_file" || lower === "remove_file") {
    return { tool_name: "Delete", tool_input: { file_path: firstStr(args, ["Path", "file_path", "path"]) } };
  }
  return null;
}

let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
} catch (err) {
  emit({ decision: "deny", reason: "pact hook config unreadable: " + String(err) });
  process.exit(0);
}

const enforce = cfg.mode === "enforce";
const allowOut = () => emit({ decision: "allow" });
const denyOut = (reason) => emit({ decision: "deny", reason });

let payload;
try {
  const raw = fs.readFileSync(0, "utf8").trim();
  payload = raw ? JSON.parse(raw) : {};
} catch (err) {
  if (enforce) denyOut("pact hook invalid stdin JSON: " + String(err));
  else allowOut();
  process.exit(0);
}

const toolCall = payload && typeof payload.toolCall === "object" ? payload.toolCall : {};
const mapped = mapAgyTool(toolCall.name, toolCall.args);
if (!mapped) {
  allowOut();
  process.exit(0);
}

const toolCwd = firstStr(toolCall.args, ["Cwd", "cwd"]);
const baseCwd =
  (typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : "") ||
  process.cwd();
const cwd = toolCwd || baseCwd;
const modelName = typeof payload.modelName === "string" ? payload.modelName : "";
const sessionId = typeof payload.conversationId === "string" ? payload.conversationId : "antigravity";

const hookArgs = [
  "hook",
  "pre-tool-use",
  "--config-dir",
  cfg.configDir,
  "--state-dir",
  cfg.stateDir,
];
if (cwd) hookArgs.push("--cwd", cwd);
let useCfgScope = typeof cfg.scope === "string" && cfg.scope.trim().length > 0;
if (useCfgScope && toolCwd) {
  const rel = path.relative(path.resolve(baseCwd), path.resolve(toolCwd));
  useCfgScope = !rel || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
if (useCfgScope) {
  hookArgs.push("--scope", cfg.scope.trim());
}
if (modelName && modelName !== "auto") hookArgs.push("--actor-model", modelName);

const res = spawnSync(cfg.binaryPath, hookArgs, {
  input: JSON.stringify({
    tool_name: mapped.tool_name,
    tool_input: mapped.tool_input,
    cwd,
    session_id: sessionId,
  }),
  encoding: "utf8",
  timeout: 5000,
  shell: false,
  maxBuffer: 2 * 1024 * 1024,
});

if (!enforce) {
  allowOut();
  process.exit(0);
}

if (res.error) {
  denyOut("blood-pact execution error: " + res.error.message);
  process.exit(0);
}
if (res.signal) {
  denyOut("blood-pact terminated by signal " + res.signal);
  process.exit(0);
}
if (res.status === null || res.status !== 0) {
  const errText = String(res.stderr || "").trim();
  denyOut(errText || "blood-pact exited abnormally with code " + String(res.status));
  process.exit(0);
}

const outText = String(res.stdout || "").trim();
if (!outText) {
  allowOut();
  process.exit(0);
}

let parsed;
try {
  parsed = JSON.parse(outText);
} catch {
  denyOut("blood-pact returned invalid JSON");
  process.exit(0);
}

const hso = parsed && typeof parsed.hookSpecificOutput === "object" ? parsed.hookSpecificOutput : null;
const perm = hso && typeof hso.permissionDecision === "string" ? hso.permissionDecision : "";
const reason =
  hso && typeof hso.permissionDecisionReason === "string" && hso.permissionDecisionReason.trim()
    ? hso.permissionDecisionReason.trim()
    : "Blocked by blood-pact policy";

if (perm === "allow") {
  allowOut();
} else if (perm === "ask") {
  // Unattended agy sessions launched with --dangerously-skip-permissions may
  // auto-approve "ask". Deny with an explicit approval-required reason so
  // human approval gates are never silently bypassed.
  denyOut("Pact approval required: " + reason);
} else if (perm === "deny") {
  denyOut(reason);
} else {
  denyOut("blood-pact returned unrecognized decision");
}
`;
}

/**
 * Pure builder for Antigravity plugin `hooks.json`.
 * Mechanically denies Antigravity's built-in `schedule` tool (which keeps the
 * `stream-json` subprocess open until the timer fires) while leaving Pitchfork's
 * MCP `schedule_message` and `automation_create` tools unaffected.
 * When `pactHookScriptPath` is provided, also guards Antigravity's native file,
 * shell, and web tools through `blood-pact hook pre-tool-use`.
 */
export function buildAntigravityHooksConfig(options?: {
  readonly pactHookScriptPath?: string;
}): AntigravityHooksConfig {
  const reasonJs = AGY_NATIVE_SCHEDULE_DENY_REASON.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const pactScript = options?.pactHookScriptPath?.trim();
  return {
    "pitchfork-disable-native-schedule": {
      PreToolUse: [
        {
          matcher: "^schedule$",
          hooks: [
            {
              type: "command",
              command: `node -e "process.stdout.write(JSON.stringify({decision:'deny',reason:'${reasonJs}'}))"`,
            },
          ],
        },
      ],
    },
    ...(pactScript
      ? {
          "pitchfork-blood-pact-guard": {
            PreToolUse: [
              {
                matcher: AGY_PACT_HOOK_MATCHER,
                hooks: [
                  {
                    type: "command",
                    command: `node ${JSON.stringify(pactScript)}`,
                  },
                ],
              },
            ],
          },
        }
      : {}),
  };
}

/**
 * Prepares the Antigravity plugin root (`<root>/.agents/plugins/pitchfork/`) mounted via `--add-dir`:
 * - `plugin.json`
 * - `hooks.json` (`PreToolUse` deny guard for built-in `schedule`, plus optional `blood-pact` guard)
 * - `mcp_config.json` (with `eager: true` tool bindings, skipped in `readOnlyReflection`)
 * - `rules/AGENTS.md` (and numbered overflow `rules/*.md` chunks under `agy`'s 24 KB per-file cap)
 * - `skills/<slug>/SKILL.md` (from `config.skillDirs` + portable `config.skills`, skipped in `readOnlyReflection`)
 */
function ensurePrivateDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing unsafe non-directory or symlink path: ${dirPath}`);
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(
      `Refusing directory owned by uid ${stat.uid} (expected ${currentUid}): ${dirPath}`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    fs.chmodSync(dirPath, 0o700);
    const rechecked = fs.lstatSync(dirPath);
    if (rechecked.isSymbolicLink() || !rechecked.isDirectory() || (rechecked.mode & 0o077) !== 0) {
      throw new Error(`Could not enforce 0700 permissions on directory: ${dirPath}`);
    }
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates mandatory `enforce` Pact hook config on Antigravity startup.
 * Throws when `PITCHFORK_PACT_MODE === "enforce"` and the binary or paths are
 * missing/non-executable so Antigravity never starts unguarded.
 */
export function assertAntigravityPactEnforceConfig(config: SegmentConfig): void {
  if (config.readOnlyReflection === true) return;
  const envVars = config.options.envVars;
  const mode = envVars?.["PITCHFORK_PACT_MODE"]?.trim();
  if (mode !== "enforce") return;
  const binaryPath = envVars?.["PITCHFORK_PACT_BIN"]?.trim() ?? "";
  const configDir = envVars?.["PITCHFORK_PACT_CONFIG_DIR"]?.trim() ?? "";
  const stateDir = envVars?.["PITCHFORK_PACT_STATE_DIR"]?.trim() ?? "";
  if (!binaryPath || !configDir || !stateDir) {
    throw new Error(
      "Antigravity blood-pact enforce mode cannot start: missing PITCHFORK_PACT_BIN, PITCHFORK_PACT_CONFIG_DIR, or PITCHFORK_PACT_STATE_DIR.",
    );
  }
  if (!isExecutableFile(binaryPath)) {
    throw new Error(
      `Antigravity blood-pact enforce mode cannot start: binary is missing or not executable (${binaryPath}).`,
    );
  }
}

function assertAbsentOrPrivateDirectory(dirPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing unsafe non-directory or symlink path: ${dirPath}`);
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(
      `Refusing directory owned by uid ${stat.uid} (expected ${currentUid}): ${dirPath}`,
    );
  }
  return true;
}

function assertNotSymlinkFile(filePath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing unsafe non-regular file or symlink path: ${filePath}`);
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(`Refusing file owned by uid ${stat.uid} (expected ${currentUid}): ${filePath}`);
  }
}

function removePrivateFileIfPresent(filePath: string): void {
  assertNotSymlinkFile(filePath);
  fs.rmSync(filePath, { force: true });
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  assertNotSymlinkFile(filePath);
  const dir = path.dirname(filePath);
  ensurePrivateDirectory(dir);
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    // Recheck target immediately before rename so a symlink swapped in mid-write is refused.
    assertNotSymlinkFile(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        process.emitWarning(
          `Failed to close temp Antigravity file descriptor (${tmpPath}): ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
        );
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch (rmErr) {
      process.emitWarning(
        `Failed to remove temp Antigravity file (${tmpPath}): ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`,
      );
    }
    throw err;
  }
}

export function prepareAgyMcpPluginDir(config: SegmentConfig): string | undefined {
  const restricted = config.readOnlyReflection === true;
  assertAntigravityPactEnforceConfig(config);
  const hasMcp = !restricted && Boolean(config.mcpServer?.url);
  const ruleFiles = splitAntigravityRuleFiles(config.systemInstructions ?? "");
  const hasSkills =
    !restricted && ((config.skillDirs?.length ?? 0) > 0 || (config.skills?.length ?? 0) > 0);
  const pactHook = restricted ? null : resolveAntigravityPactHookConfig(config.options.envVars);
  const requireEnforce = pactHook?.mode === "enforce";

  if (!hasMcp && ruleFiles.length === 0 && !hasSkills && !pactHook) {
    return undefined;
  }

  const safeOwner = config.ownerId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeSegment = config.segmentId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const uidTag = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const privateBase = path.join(os.tmpdir(), `pitchfork-agy-${uidTag}`);
  const rootDir = path.join(
    privateBase,
    safeSegment ? `plugin-${safeOwner}-${safeSegment}` : `plugin-${safeOwner}`,
  );
  const pluginDir = path.join(rootDir, ".agents", "plugins", "pitchfork");
  let createdRootDir = false;
  try {
    ensurePrivateDirectory(privateBase);
    createdRootDir = !assertAbsentOrPrivateDirectory(rootDir);
    ensurePrivateDirectory(rootDir);
    ensurePrivateDirectory(path.join(rootDir, ".agents"));
    ensurePrivateDirectory(path.join(rootDir, ".agents", "plugins"));
    ensurePrivateDirectory(pluginDir);
    writePrivateFileAtomic(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "pitchfork" }, null, 2),
    );

    const pactHookScriptPath = path.join(pluginDir, "pact-hook.mjs");
    const pactHookConfigPath = path.join(pluginDir, "pact-hook-config.json");
    if (pactHook) {
      writePrivateFileAtomic(pactHookConfigPath, JSON.stringify(pactHook, null, 2));
      writePrivateFileAtomic(pactHookScriptPath, buildAntigravityPactHookScript());
    } else {
      removePrivateFileIfPresent(pactHookConfigPath);
      removePrivateFileIfPresent(pactHookScriptPath);
    }

    writePrivateFileAtomic(
      path.join(pluginDir, "hooks.json"),
      JSON.stringify(
        buildAntigravityHooksConfig(pactHook ? { pactHookScriptPath } : undefined),
        null,
        2,
      ),
    );

    const mcpConfigPath = path.join(pluginDir, "mcp_config.json");
    if (hasMcp) {
      writePrivateFileAtomic(
        mcpConfigPath,
        JSON.stringify(buildAntigravityMcpConfig(config.mcpServer), null, 2),
      );
    } else {
      removePrivateFileIfPresent(mcpConfigPath);
    }

    const rulesDir = path.join(pluginDir, "rules");
    if (assertAbsentOrPrivateDirectory(rulesDir)) {
      fs.rmSync(rulesDir, { recursive: true, force: true });
    }
    if (ruleFiles.length > 0) {
      ensurePrivateDirectory(rulesDir);
      for (const file of ruleFiles) {
        writePrivateFileAtomic(path.join(rulesDir, file.filename), file.content);
      }
    }

    if (restricted) {
      const skillsDir = path.join(pluginDir, "skills");
      if (assertAbsentOrPrivateDirectory(skillsDir)) {
        fs.rmSync(skillsDir, { recursive: true, force: true });
      }
    } else {
      const skillsDir = path.join(pluginDir, "skills");
      assertAbsentOrPrivateDirectory(skillsDir);
      populateAgyPluginSkills(pluginDir, config.skillDirs, config.skills);
    }

    return rootDir;
  } catch (err) {
    if (createdRootDir) {
      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        process.emitWarning(
          `Failed to clean up partial Antigravity plugin directory (${rootDir}): ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
        );
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (requireEnforce) {
      throw new Error(
        `Failed to prepare Antigravity blood-pact enforce plugin directory (${pluginDir}): ${msg}`,
      );
    }
    if (msg.startsWith("Refusing ")) {
      throw new Error(`Failed to prepare Antigravity plugin directory (${pluginDir}): ${msg}`);
    }
    return undefined;
  }
}

/**
 * Pure builder for Antigravity interactive approval / user-question JSON response frames.
 */
export function buildAntigravityInteractionResponse(
  interactionId: string,
  response: InteractionResponse,
): Record<string, unknown> {
  if (response.kind === "approval") {
    return {
      type: "approval_response",
      id: interactionId,
      approved: response.decision !== "deny",
      ...(response.reason !== undefined ? { reason: response.reason } : {}),
    };
  }
  return {
    type: "user_response",
    id: interactionId,
    answers: response.answers,
    ...(response.freeText !== undefined ? { freeText: response.freeText } : {}),
  };
}

/**
 * Detects Antigravity / upstream Gemini API `INVALID_ARGUMENT` (HTTP 400) errors.
 */
export function isAntigravityInvalidArgumentError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("invalid_argument") ||
    lower.includes("invalidargument") ||
    lower.includes("invalid argument") ||
    (/\b400\b/.test(lower) && (lower.includes("bad request") || lower.includes("invalid")))
  );
}

/**
 * Detects Antigravity conversation/session errors indicating the persisted `nativeSessionId`
 * cannot be resumed (e.g. `conversation "<uuid>" not found`, expired, archived, or corrupt trajectory).
 */
export function isAntigravityUnresumableSessionError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("session not found") ||
    lower.includes("conversation not found") ||
    /conversation\s+["']?[^"'\s]+["']?\s+not found/i.test(message) ||
    lower.includes("session expired") ||
    lower.includes("trajectory not found") ||
    /corrupt(?:ed)?\s+(?:session|conversation|trajectory)/i.test(message) ||
    /invalid\s+conversation(?:_id|\s+id)?/i.test(message) ||
    lower.includes("archived")
  );
}

/**
 * Antigravity-specific recovery hint classifier extending the shared `classifyRecoveryHint`.
 */
export function classifyAntigravityRecoveryHint(
  message: string,
  options?: { readonly resuming?: boolean },
): { readonly hint: RecoveryHintKind; readonly retryable: boolean } | null {
  const base = classifyRecoveryHint(message);
  if (base) return base;
  if (isAntigravityUnresumableSessionError(message)) {
    return { hint: "session_expired", retryable: false };
  }
  if (isAntigravityInvalidArgumentError(message)) {
    return options?.resuming
      ? { hint: "session_expired", retryable: true }
      : { hint: "restart_recommended", retryable: true };
  }
  return null;
}

/**
 * Antigravity-specific retryable error check.
 */
export function isAntigravityRetryableError(message: string): boolean {
  return isRetryableTransportError(message) || isAntigravityInvalidArgumentError(message);
}

/**
 * Pure NDJSON user prompt frame written to `agy --input-format stream-json` stdin
 * so full prompts are never exposed in process argv (`/proc/<pid>/cmdline`).
 */
export function buildAntigravityUserMessage(prompt: string): {
  readonly event: "user";
  readonly message: { readonly content: string };
} {
  return {
    event: "user",
    message: { content: prompt },
  };
}

/**
 * Pure CLI argument builder for `agy --input-format stream-json --output-format stream-json`.
 * Prompts are piped over stdin via `buildAntigravityUserMessage` instead of `--print=<prompt>`.
 */
export function buildAntigravityTurnArgs(params: {
  readonly prompt?: string;
  readonly conversationId?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: string;
  readonly mcpPluginRoot?: string;
}): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  const conversationId = params.conversationId?.trim();
  if (conversationId) {
    args.push("--conversation", conversationId);
  }
  const model = params.model?.trim();
  if (model) {
    args.push("--model", model);
  }
  const bakedTier = modelTierSuffix(model);
  const rawEffort = params.reasoningLevel?.trim().toLowerCase();
  const effort = rawEffort === "minimal" ? "low" : rawEffort;
  if (effort && VALID_AGY_EFFORT_LEVELS.has(effort) && (!bakedTier || bakedTier === effort)) {
    args.push("--effort", effort);
  }
  if (params.permissionMode === "full") {
    args.push("--dangerously-skip-permissions");
  } else if (params.permissionMode === "auto" || params.permissionMode === "accept-edits") {
    args.push("--mode", params.permissionMode);
  }
  if (params.mcpPluginRoot) {
    args.push("--add-dir", params.mcpPluginRoot);
  }
  return args;
}

export interface AntigravityAdapterOptions {
  readonly executable?: string;
}

export interface AntigravityTranslatorState {
  sessionId?: string;
  accumulatedText: string;
  /** Holds a potential leading silent directive until prose arrives or turn ends (`null` = released). */
  heldSilentPrefix?: string | null;
  /** Holds a mid-stream line-start candidate silent prefix until newline or divergence. */
  heldLineSilentPrefix?: string;
  /** True when the next mid-stream char starts a fresh line. */
  atLineStart?: boolean;
  /** Active fenced code block state during mid-stream filtering. */
  codeFenceChar?: string | null;
  codeFenceLen?: number;
  /** Active multiline inline backtick span length during mid-stream filtering. */
  backtickSpanLen?: number;
  /** True while the current mid-stream line has already emitted characters. */
  currentLineText?: string;
  startedSteps: Set<number>;
  finishedSteps: Set<number>;
  lastStepUsage?: TokenUsage | undefined;
  stepUsages?: Map<number, TokenUsage>;
  nextSyntheticStepIndex?: number;
  maxContextTokens?: number;
}

const AGY_MAX_SILENT_MARKER_LENGTH = 512;
const AGY_DIRECTIVE_SILENT_TOKEN = "::silent";
const AGY_SILENT_OPEN_TAG = "<silent";
const AGY_SILENT_CLOSE_TAG = "</silent>";
const AGY_SILENT_SELF_CLOSE_RE = /^<silent\s*\/>/i;
const AGY_SILENT_OPEN_PREFIX_RE = /^<silent/i;
const AGY_SILENT_CLOSE_TAG_RE = /<\/silent>/i;
const AGY_NESTED_SILENT_TAG_RE = /<\/?silent/i;
const AGY_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function parseAgySilentReason(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  return /^reason\s*=\s*"((?:\\.|[^"\\])*)"$/i.test(trimmed);
}

function isAgyStrictSilent(text: string): boolean {
  if (text.length > AGY_MAX_SILENT_MARKER_LENGTH) return false;
  const trimmed = text.trim();
  if (/^::silent$/i.test(trimmed)) return true;
  const dir = /^::silent\{([\s\S]*)\}$/i.exec(trimmed);
  if (dir) return parseAgySilentReason(dir[1] ?? "");
  if (/^<silent\s*\/>$/i.test(trimmed)) return true;
  const paired = /^<silent>([\s\S]*)<\/silent>$/i.exec(trimmed);
  if (!paired) return false;
  return !AGY_NESTED_SILENT_TAG_RE.test(paired[1] ?? "");
}

function isAgyPotentialSilentPrefix(accumulated: string): boolean {
  if (accumulated.length > AGY_MAX_SILENT_MARKER_LENGTH) return false;
  const trimmed = accumulated.trimStart();
  if (trimmed.length === 0) {
    return accumulated.length + AGY_DIRECTIVE_SILENT_TOKEN.length <= AGY_MAX_SILENT_MARKER_LENGTH;
  }
  if (trimmed[0] === ":") {
    const lower = trimmed.toLowerCase();
    if (trimmed.length < AGY_DIRECTIVE_SILENT_TOKEN.length) {
      return (
        AGY_DIRECTIVE_SILENT_TOKEN.startsWith(lower) &&
        accumulated.length + (AGY_DIRECTIVE_SILENT_TOKEN.length - trimmed.length) <=
          AGY_MAX_SILENT_MARKER_LENGTH
      );
    }
    if (!lower.startsWith(AGY_DIRECTIVE_SILENT_TOKEN)) return false;
    const rest = trimmed.slice(AGY_DIRECTIVE_SILENT_TOKEN.length);
    if (rest.length === 0 || /^\s+$/.test(rest)) return true;
    if (!rest.startsWith("{")) return false;
    const inner = rest.slice(1);
    let inQuotes = false;
    let escaped = false;
    let closeIdx = -1;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (inQuotes) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
        continue;
      }
      if (ch === "}") {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      return (
        inner.slice(closeIdx + 1).trim().length === 0 &&
        parseAgySilentReason(inner.slice(0, closeIdx))
      );
    }
    const prefix = inner.trimStart();
    if (prefix.length === 0) return accumulated.length + 1 <= AGY_MAX_SILENT_MARKER_LENGTH;
    if (/^(?:r|re|rea|reas|reaso|reason\s*)$/i.test(prefix)) {
      const nonSpaceLen = prefix.replace(/\s+/g, "").length;
      return accumulated.length + Math.max(1, 7 - nonSpaceLen) <= AGY_MAX_SILENT_MARKER_LENGTH;
    }
    return (
      /^reason\s*=\s*(?:"(?:\\.|[^"\\])*(?:"\s*|\\)?)?$/i.test(prefix) &&
      accumulated.length + (inQuotes ? 2 : 1) <= AGY_MAX_SILENT_MARKER_LENGTH
    );
  }
  if (trimmed.length < AGY_SILENT_OPEN_TAG.length) {
    return (
      AGY_SILENT_OPEN_TAG.startsWith(trimmed.toLowerCase()) &&
      accumulated.length + 9 - trimmed.length <= AGY_MAX_SILENT_MARKER_LENGTH
    );
  }
  if (!AGY_SILENT_OPEN_PREFIX_RE.test(trimmed)) return false;
  const rest = trimmed.slice(AGY_SILENT_OPEN_TAG.length);
  if (rest.length === 0 || /^\s+$/.test(rest)) {
    return accumulated.length + 2 <= AGY_MAX_SILENT_MARKER_LENGTH;
  }
  if (/^\s*\/>\s*$/.test(rest)) return true;
  if (/^\s*\/$/.test(rest)) return accumulated.length + 1 <= AGY_MAX_SILENT_MARKER_LENGTH;
  if (!rest.startsWith(">")) return false;
  const inner = rest.slice(1);
  const closeMatch = AGY_SILENT_CLOSE_TAG_RE.exec(inner);
  if (closeMatch) {
    return (
      !AGY_NESTED_SILENT_TAG_RE.test(inner.slice(0, closeMatch.index)) &&
      inner.slice(closeMatch.index + closeMatch[0].length).trim().length === 0
    );
  }
  if (/<silent/i.test(inner)) return false;
  const partialClose = /<\/silent/i.exec(inner);
  let remaining = AGY_SILENT_CLOSE_TAG.length;
  if (partialClose) {
    const tail = inner.slice(partialClose.index);
    if (!AGY_SILENT_CLOSE_TAG.startsWith(tail.toLowerCase())) return false;
    remaining = AGY_SILENT_CLOSE_TAG.length - tail.length;
  } else {
    for (let len = Math.min(inner.length, AGY_SILENT_CLOSE_TAG.length - 1); len >= 1; len--) {
      if (AGY_SILENT_CLOSE_TAG.startsWith(inner.slice(inner.length - len).toLowerCase())) {
        remaining = AGY_SILENT_CLOSE_TAG.length - len;
        break;
      }
    }
  }
  return accumulated.length + remaining <= AGY_MAX_SILENT_MARKER_LENGTH;
}

function matchAgySilentMarkerAt(text: string, start: number): number | null {
  if (start > 0 && /[A-Za-z0-9_:/]/.test(text[start - 1] ?? "")) return null;
  const slice = text.slice(start, start + AGY_MAX_SILENT_MARKER_LENGTH + 1);
  if (
    slice.length >= AGY_DIRECTIVE_SILENT_TOKEN.length &&
    slice.slice(0, AGY_DIRECTIVE_SILENT_TOKEN.length).toLowerCase() === AGY_DIRECTIVE_SILENT_TOKEN
  ) {
    const next = slice[AGY_DIRECTIVE_SILENT_TOKEN.length];
    if (next === "{") {
      let depth = 0;
      let inQuotes = false;
      let escaped = false;
      for (let i = AGY_DIRECTIVE_SILENT_TOKEN.length; i < slice.length; i++) {
        if (i >= AGY_MAX_SILENT_MARKER_LENGTH) return null;
        const ch = slice[i]!;
        if (inQuotes) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inQuotes = false;
          continue;
        }
        if (ch === '"') inQuotes = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            return parseAgySilentReason(slice.slice(AGY_DIRECTIVE_SILENT_TOKEN.length + 1, i))
              ? start + i + 1
              : null;
          }
        }
      }
      return null;
    }
    return next === undefined || /\s/.test(next) ? start + AGY_DIRECTIVE_SILENT_TOKEN.length : null;
  }
  if (AGY_SILENT_OPEN_PREFIX_RE.test(slice)) {
    const selfClose = AGY_SILENT_SELF_CLOSE_RE.exec(slice);
    if (selfClose) {
      return selfClose[0].length <= AGY_MAX_SILENT_MARKER_LENGTH
        ? start + selfClose[0].length
        : null;
    }
    if (slice[AGY_SILENT_OPEN_TAG.length] === ">") {
      const afterOpen = slice.slice(AGY_SILENT_OPEN_TAG.length + 1);
      const closeMatch = AGY_SILENT_CLOSE_TAG_RE.exec(afterOpen);
      if (!closeMatch) return null;
      if (AGY_NESTED_SILENT_TAG_RE.test(afterOpen.slice(0, closeMatch.index))) return null;
      const len = AGY_SILENT_OPEN_TAG.length + 1 + closeMatch.index + closeMatch[0].length;
      return len <= AGY_MAX_SILENT_MARKER_LENGTH ? start + len : null;
    }
  }
  return null;
}

function isAgyFenceCloser(line: string, fenceChar: string, fenceLen: number): boolean {
  let i = 0;
  while (i < line.length && i < 3 && (line[i] === " " || line[i] === "\t")) i++;
  let count = 0;
  while (i < line.length && line[i] === fenceChar) {
    count++;
    i++;
  }
  if (count < fenceLen) return false;
  while (i < line.length) {
    if (line[i] !== " " && line[i] !== "\t") return false;
    i++;
  }
  return true;
}

function mayContainAgySilentDirective(text: string): boolean {
  return (text.includes("::") || text.includes("<")) && /::silent|<silent/i.test(text);
}

function hasAgyIndentedCodePrefix(line: string): boolean {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols = Math.floor(cols / 4) * 4 + 4;
    else break;
    if (cols >= 4) return true;
  }
  return false;
}

function hasAgyIndentedFirstNonBlankLine(text: string): boolean {
  let lineStart = 0;
  while (lineStart < text.length) {
    let pos = lineStart;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t" || text[pos] === "\r")) {
      pos++;
    }
    if (pos >= text.length) return false;
    if (text[pos] === "\n") {
      lineStart = pos + 1;
      continue;
    }
    return hasAgyIndentedCodePrefix(text.slice(lineStart, pos));
  }
  return false;
}

function advanceAgyBacktickSpanOnLine(line: string, openTickLen: number): number {
  let active = openTickLen;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let count = 0;
    while (i + count < line.length && line[i + count] === "`") count++;
    if (active === 0) active = count;
    else if (count === active) active = 0;
    i += count;
  }
  return active;
}

const AGY_SILENT_DEPTH_TOKEN_RE = /<\/?silent(?:\s*\/>|>)/gi;

function findAgyMalformedSilentBlockEnd(text: string, startPos: number): number | null {
  if (!/^<silent>/i.test(text.slice(startPos, startPos + 8))) return null;
  AGY_SILENT_DEPTH_TOKEN_RE.lastIndex = startPos + 8;
  let depth = 1;
  let match = AGY_SILENT_DEPTH_TOKEN_RE.exec(text);
  while (match !== null) {
    const tok = match[0]!.toLowerCase();
    if (tok === "</silent>") {
      depth -= 1;
      if (depth === 0) return match.index + match[0]!.length;
    } else if (tok === "<silent>") {
      depth += 1;
    }
    match = AGY_SILENT_DEPTH_TOKEN_RE.exec(text);
  }
  return null;
}

function finalizeAgyResponseText(raw: string): string {
  if (isAgyStrictSilent(raw)) return raw.trim();
  const stripped = stripAgySilentDirectives(raw);
  const base = stripped.length > 0 ? stripped : raw;
  return hasAgyIndentedFirstNonBlankLine(base) ? base.trimEnd() : base.trim();
}

function isAgyStrictlySilentLine(trimmed: string): boolean {
  if (trimmed.length === 0) return false;
  let pos = 0;
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos]!)) pos++;
    if (pos >= trimmed.length) return true;
    const end = matchAgySilentMarkerAt(trimmed, pos);
    if (end === null) return false;
    pos = end;
  }
  return true;
}

function stripAgySilentDirectives(text: string): string {
  if (!mayContainAgySilentDirective(text)) return text;
  let cursor = 0;
  let strippedLeading = false;
  while (cursor < text.length) {
    let lineStart = cursor;
    let pos = cursor;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\r") {
        pos++;
      } else if (ch === "\n") {
        pos++;
        lineStart = pos;
      } else {
        break;
      }
    }
    if (pos >= text.length) break;
    const atLineStart = lineStart === 0 || text[lineStart - 1] === "\n";
    if (atLineStart && hasAgyIndentedCodePrefix(text.slice(lineStart, pos))) break;
    const end = matchAgySilentMarkerAt(text, pos);
    if (end === null) break;
    cursor = end;
    strippedLeading = true;
  }
  let working = text;
  if (strippedLeading) {
    let afterLineStart = cursor;
    let scan = cursor;
    while (scan < text.length) {
      const ch = text[scan]!;
      if (ch === " " || ch === "\t" || ch === "\r") {
        scan++;
      } else if (ch === "\n") {
        scan++;
        afterLineStart = scan;
      } else {
        break;
      }
    }
    const atNewLineStart =
      afterLineStart > cursor || afterLineStart === 0 || text[afterLineStart - 1] === "\n";
    if (atNewLineStart && hasAgyIndentedCodePrefix(text.slice(afterLineStart, scan))) {
      working = text.slice(afterLineStart);
    } else {
      working = text.slice(scan);
    }
    if (working.length === 0) return "";
  }
  if (!mayContainAgySilentDirective(working)) return working;
  const outLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let backtickSpanLen = 0;
  let removedLine = false;
  let justRemoved = false;
  let lineStart = 0;
  while (lineStart < working.length) {
    const nlIdx = working.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? working.length : nlIdx;
    const lineEnd =
      rawLineEnd > lineStart && working[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
    const line = working.slice(lineStart, lineEnd);
    const nextLineStart = nlIdx === -1 ? working.length : nlIdx + 1;
    if (fenceChar !== null) {
      outLines.push(line);
      justRemoved = false;
      if (isAgyFenceCloser(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      lineStart = nextLineStart;
      continue;
    }
    if (backtickSpanLen > 0) {
      outLines.push(line);
      justRemoved = false;
      backtickSpanLen = advanceAgyBacktickSpanOnLine(line, backtickSpanLen);
      lineStart = nextLineStart;
      continue;
    }
    const fenceMatch = AGY_FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      const info = line.slice(fenceMatch[0].length);
      if (!(ch === "`" && info.includes("`"))) {
        fenceChar = ch;
        fenceLen = marker.length;
        outLines.push(line);
        justRemoved = false;
        lineStart = nextLineStart;
        continue;
      }
    }
    if (!hasAgyIndentedCodePrefix(line)) {
      const trimmed = line.trim();
      if (isAgyStrictlySilentLine(trimmed)) {
        removedLine = true;
        justRemoved = true;
        lineStart = nextLineStart;
        continue;
      }
      if (/^(?:::silent\{|<silent>)/i.test(trimmed)) {
        const leadingWs = line.length - line.trimStart().length;
        const startPos = lineStart + leadingWs;
        const endPos = matchAgySilentMarkerAt(working, startPos);
        if (endPos !== null) {
          const nlAfter = working.indexOf("\n", endPos);
          const endLineEnd = nlAfter === -1 ? working.length : nlAfter;
          if (working.slice(endPos, endLineEnd).trim().length === 0) {
            lineStart = nlAfter === -1 ? working.length : nlAfter + 1;
            removedLine = true;
            justRemoved = true;
            continue;
          }
        } else if (/^<silent>/i.test(trimmed)) {
          const nestedEnd = findAgyMalformedSilentBlockEnd(working, startPos);
          if (nestedEnd !== null) {
            const nlAfter = working.indexOf("\n", nestedEnd);
            const blockEnd = nlAfter === -1 ? working.length : nlAfter;
            let cur = lineStart;
            while (cur <= blockEnd) {
              const nl = working.indexOf("\n", cur);
              const rawEnd = nl === -1 || nl > blockEnd ? blockEnd : nl;
              const segEnd = rawEnd > cur && working[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
              outLines.push(working.slice(cur, segEnd));
              if (nl === -1 || nl >= blockEnd) break;
              cur = nl + 1;
            }
            justRemoved = false;
            lineStart = nlAfter === -1 ? working.length : nlAfter + 1;
            continue;
          }
          if (!removedLine) return working;
          let cur = lineStart;
          while (cur < working.length) {
            const nl = working.indexOf("\n", cur);
            const rawEnd = nl === -1 ? working.length : nl;
            const segEnd = rawEnd > cur && working[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
            outLines.push(working.slice(cur, segEnd));
            if (nl === -1) break;
            cur = nl + 1;
          }
          break;
        }
      }
    }
    if (
      justRemoved &&
      line.trim().length === 0 &&
      (outLines.length === 0 || outLines[outLines.length - 1]!.trim().length === 0)
    ) {
      lineStart = nextLineStart;
      continue;
    }
    justRemoved = false;
    if (!hasAgyIndentedCodePrefix(line)) {
      backtickSpanLen = advanceAgyBacktickSpanOnLine(line, 0);
    }
    outLines.push(line);
    lineStart = nextLineStart;
  }
  if (!removedLine) return working;
  let outEnd = outLines.length;
  while (outEnd > 0 && outLines[outEnd - 1]!.trim().length === 0) {
    outEnd--;
  }
  let outStart = 0;
  if (!hasAgyIndentedFirstNonBlankLine(working)) {
    while (outStart < outEnd && outLines[outStart]!.trim().length === 0) {
      outStart++;
    }
  }
  return outLines.slice(outStart, outEnd).join("\n");
}

function updateAgyLineSyntaxState(state: AntigravityTranslatorState, completedLine: string): void {
  const cleanLine = completedLine.endsWith("\r") ? completedLine.slice(0, -1) : completedLine;
  if (state.codeFenceChar != null) {
    if (isAgyFenceCloser(cleanLine, state.codeFenceChar, state.codeFenceLen ?? 3)) {
      state.codeFenceChar = null;
      state.codeFenceLen = 0;
    }
    return;
  }
  if ((state.backtickSpanLen ?? 0) > 0) {
    state.backtickSpanLen = advanceAgyBacktickSpanOnLine(cleanLine, state.backtickSpanLen ?? 0);
    return;
  }
  const fenceMatch = AGY_FENCE_OPEN_RE.exec(cleanLine);
  if (fenceMatch) {
    const marker = fenceMatch[1] ?? "";
    const ch = marker[0] ?? "";
    const info = cleanLine.slice(fenceMatch[0].length);
    if (!(ch === "`" && info.includes("`"))) {
      state.codeFenceChar = ch;
      state.codeFenceLen = marker.length;
      return;
    }
  }
  if (!hasAgyIndentedCodePrefix(cleanLine)) {
    state.backtickSpanLen = advanceAgyBacktickSpanOnLine(cleanLine, 0);
  }
}

function stripAgyLeadingMarkersOnly(text: string): string {
  let cursor = 0;
  let strippedLeading = false;
  while (cursor < text.length) {
    let lineStart = cursor;
    let pos = cursor;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\r") {
        pos++;
      } else if (ch === "\n") {
        pos++;
        lineStart = pos;
      } else {
        break;
      }
    }
    if (pos >= text.length) break;
    const atLineStart = lineStart === 0 || text[lineStart - 1] === "\n";
    if (atLineStart && hasAgyIndentedCodePrefix(text.slice(lineStart, pos))) break;
    const end = matchAgySilentMarkerAt(text, pos);
    if (end === null) break;
    cursor = end;
    strippedLeading = true;
  }
  if (!strippedLeading) return text;
  let afterLineStart = cursor;
  let scan = cursor;
  while (scan < text.length) {
    const ch = text[scan]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      scan++;
    } else if (ch === "\n") {
      scan++;
      afterLineStart = scan;
    } else {
      break;
    }
  }
  const atNewLineStart =
    afterLineStart > cursor || afterLineStart === 0 || text[afterLineStart - 1] === "\n";
  return atNewLineStart && hasAgyIndentedCodePrefix(text.slice(afterLineStart, scan))
    ? text.slice(afterLineStart)
    : text.slice(scan);
}

function pushAgyMidstreamChunk(
  chunk: string,
  state: AntigravityTranslatorState,
  events: CanonicalEvent[],
): void {
  let out = "";
  let pos = 0;
  const emitNow = (text: string): void => {
    if (text.length === 0) return;
    out += text;
  };
  const flushOut = (): void => {
    if (out.length === 0) return;
    state.accumulatedText += out;
    events.push({ kind: "text_delta", text: out });
    out = "";
  };

  while (pos < chunk.length) {
    if (state.atLineStart && state.codeFenceChar == null && (state.backtickSpanLen ?? 0) === 0) {
      const nlIdx = chunk.indexOf("\n", pos);
      const piece = nlIdx === -1 ? chunk.slice(pos) : chunk.slice(pos, nlIdx);
      const candidate = (state.heldLineSilentPrefix ?? "") + piece;
      const cleanCandidate = candidate.endsWith("\r") ? candidate.slice(0, -1) : candidate;

      if (nlIdx !== -1) {
        pos = nlIdx + 1;
        const indentedCandidate = hasAgyIndentedFirstNonBlankLine(cleanCandidate);
        if (!indentedCandidate && isAgyStrictlySilentLine(cleanCandidate.trim())) {
          // Complete single- or multi-line standalone silent marker: drop it completely.
          state.heldLineSilentPrefix = "";
          state.atLineStart = true;
          state.currentLineText = "";
          continue;
        }
        const withNewline = `${candidate}\n`;
        if (!indentedCandidate && isAgyPotentialSilentPrefix(withNewline)) {
          // Still a valid bounded incomplete multiline `::silent{...` or `<silent>...` directive.
          state.heldLineSilentPrefix = withNewline;
          state.atLineStart = true;
          state.currentLineText = "";
          continue;
        }
        // Not a silent directive (or malformed/nested/over-cap): flush accumulated lines verbatim.
        state.heldLineSilentPrefix = "";
        emitNow(withNewline);
        let cur = 0;
        while (cur < withNewline.length) {
          const lnEnd = withNewline.indexOf("\n", cur);
          if (lnEnd === -1) break;
          updateAgyLineSyntaxState(state, withNewline.slice(cur, lnEnd));
          cur = lnEnd + 1;
        }
        state.atLineStart = true;
        state.currentLineText = "";
        continue;
      }

      // Incomplete line (no newline yet).
      if (
        !hasAgyIndentedFirstNonBlankLine(cleanCandidate) &&
        isAgyPotentialSilentPrefix(cleanCandidate)
      ) {
        state.heldLineSilentPrefix = candidate;
        break;
      }
      state.heldLineSilentPrefix = "";
      emitNow(candidate);
      let cur = 0;
      while (true) {
        const lnEnd = candidate.indexOf("\n", cur);
        if (lnEnd === -1) {
          state.currentLineText = candidate.slice(cur);
          break;
        }
        updateAgyLineSyntaxState(state, candidate.slice(cur, lnEnd));
        cur = lnEnd + 1;
      }
      state.atLineStart = false;
      pos = chunk.length;
      break;
    }

    // Mid-line or inside fenced code block / multiline backtick span.
    const nlIdx = chunk.indexOf("\n", pos);
    if (nlIdx === -1) {
      const rest = chunk.slice(pos);
      emitNow(rest);
      state.currentLineText = (state.currentLineText ?? "") + rest;
      break;
    }
    const seg = chunk.slice(pos, nlIdx);
    const fullLineText = (state.currentLineText ?? "") + seg;
    emitNow(`${seg}\n`);
    updateAgyLineSyntaxState(state, fullLineText);
    state.currentLineText = "";
    state.atLineStart = true;
    pos = nlIdx + 1;
  }

  flushOut();
}

function flushAgyPendingLineSilent(state: AntigravityTranslatorState): void {
  const pending = state.heldLineSilentPrefix ?? "";
  if (pending.length === 0) return;
  state.heldLineSilentPrefix = "";
  const clean = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
  if (!hasAgyIndentedFirstNonBlankLine(clean) && isAgyStrictlySilentLine(clean.trim())) {
    return;
  }
  state.accumulatedText += pending;
}

function emitAntigravityTextDelta(
  delta: string,
  state: AntigravityTranslatorState,
  events: CanonicalEvent[],
): void {
  if (delta.length === 0) return;
  if (
    state.heldSilentPrefix === null ||
    (state.heldSilentPrefix === undefined && state.accumulatedText.length > 0)
  ) {
    if (state.atLineStart === undefined) {
      state.atLineStart = state.accumulatedText.endsWith("\n");
    }
    pushAgyMidstreamChunk(delta, state, events);
    return;
  }
  const combined = (state.heldSilentPrefix ?? "") + delta;
  if (!hasAgyIndentedFirstNonBlankLine(combined) && isAgyPotentialSilentPrefix(combined)) {
    state.heldSilentPrefix = combined;
    state.accumulatedText = combined;
    return;
  }
  const afterLeading = stripAgyLeadingMarkersOnly(combined);
  if (afterLeading.length === 0 && combined.length <= AGY_MAX_SILENT_MARKER_LENGTH) {
    state.heldSilentPrefix = "";
    state.accumulatedText = combined;
    return;
  }
  state.heldSilentPrefix = null;
  state.accumulatedText = "";
  state.atLineStart = true;
  state.heldLineSilentPrefix = "";
  state.currentLineText = "";
  pushAgyMidstreamChunk(afterLeading.length > 0 ? afterLeading : combined, state, events);
}

interface ParsedAntigravityUsage {
  readonly usage: TokenUsage;
  readonly maxTokens?: number;
}

function readFiniteNonNegNumber(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.round(parsed);
      }
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function findUsageRecord(
  container: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!container) return undefined;
  for (const key of [
    "usage",
    "usageMetadata",
    "usage_metadata",
    "token_usage",
    "tokenUsage",
    "stats",
  ]) {
    const candidate = asRecord(container[key]);
    if (candidate) return candidate;
  }
  return undefined;
}

/**
 * Pure parser for Antigravity token usage objects across `step_update.usage`,
 * `result.usage`, Gemini `usageMetadata`, and `stats` frames.
 */
export function parseAntigravityUsage(
  raw: unknown,
  options?: { readonly singleStep?: boolean },
): ParsedAntigravityUsage | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const explicitInput = readFiniteNonNegNumber(obj, [
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "promptTokens",
  ]);
  const promptTokenCount = readFiniteNonNegNumber(obj, ["prompt_token_count", "promptTokenCount"]);
  const outputTokens = readFiniteNonNegNumber(obj, [
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens",
    "candidates_token_count",
    "candidatesTokenCount",
  ]);
  const cacheRead = readFiniteNonNegNumber(obj, [
    "cache_read_tokens",
    "cacheReadTokens",
    "cached_input_tokens",
    "cachedInputTokens",
    "cached_tokens",
    "cachedTokens",
    "cached_content_token_count",
    "cachedContentTokenCount",
  ]);
  const cacheCreate = readFiniteNonNegNumber(obj, [
    "cache_creation_tokens",
    "cacheCreationTokens",
    "cache_write_tokens",
    "cacheWriteTokens",
  ]);
  const reasoningTokens = readFiniteNonNegNumber(obj, [
    "thinking_tokens",
    "thinkingTokens",
    "reasoning_tokens",
    "reasoningTokens",
    "thoughts_token_count",
    "thoughtsTokenCount",
  ]);
  const explicitContext = readFiniteNonNegNumber(obj, ["context_tokens", "contextTokens"]);
  const maxTokens = readFiniteNonNegNumber(obj, [
    "context_window",
    "contextWindow",
    "max_context_tokens",
    "maxContextTokens",
    "context_window_size",
    "contextWindowSize",
  ]);

  const hasAnyTokenField =
    explicitInput !== undefined ||
    promptTokenCount !== undefined ||
    outputTokens !== undefined ||
    cacheRead !== undefined ||
    cacheCreate !== undefined ||
    reasoningTokens !== undefined ||
    explicitContext !== undefined;
  if (!hasAnyTokenField) return null;

  const cachedInputTokens = (cacheRead ?? 0) + (cacheCreate ?? 0);
  // In Gemini `usageMetadata`, `promptTokenCount` already includes `cachedContentTokenCount`.
  // In Antigravity CLI `usage`, `input_tokens` is uncached input and `cache_read_tokens` is separate.
  const isGeminiPromptCount = explicitInput === undefined && promptTokenCount !== undefined;
  const inputTokens = isGeminiPromptCount
    ? Math.max(0, promptTokenCount - cachedInputTokens)
    : (explicitInput ?? 0);

  let contextTokens: number | undefined = explicitContext;
  if (contextTokens === undefined && options?.singleStep) {
    const computed = isGeminiPromptCount ? promptTokenCount : inputTokens + cachedInputTokens;
    if (computed > 0) {
      contextTokens = computed;
    }
  }

  return {
    usage: {
      inputTokens,
      outputTokens: outputTokens ?? 0,
      ...(cachedInputTokens > 0 || cacheRead !== undefined ? { cachedInputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    },
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
  };
}

function sumStepUsages(
  stepUsages: ReadonlyMap<number, TokenUsage> | undefined,
  fallback: TokenUsage | undefined,
): TokenUsage | undefined {
  if (!stepUsages || stepUsages.size === 0) return fallback;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  for (const u of stepUsages.values()) {
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    cachedInputTokens += u.cachedInputTokens ?? 0;
    reasoningTokens += u.reasoningTokens ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

/**
 * Pure translator for a single NDJSON line from `agy --print --output-format stream-json`.
 */
export function translateAntigravityLine(
  line: string,
  state: AntigravityTranslatorState,
): { readonly events: CanonicalEvent[]; readonly turnDone: boolean } {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return { events: [], turnDone: false };
  }
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { events: [], turnDone: false };
  }

  const events: CanonicalEvent[] = [];
  const initObj = asRecord(frame["init"]);
  const stepObj = asRecord(frame["step_update"]);
  const resultObj = asRecord(frame["result"]);

  const sid =
    (typeof frame["conversation_id"] === "string" && frame["conversation_id"]) ||
    (typeof frame["session_id"] === "string" && frame["session_id"]) ||
    (typeof stepObj?.["conversation_id"] === "string" && stepObj["conversation_id"]) ||
    (typeof resultObj?.["conversation_id"] === "string" && resultObj["conversation_id"]) ||
    undefined;
  if (sid && state.sessionId !== sid) {
    state.sessionId = sid;
    events.push({ kind: "session_bound", nativeSessionId: sid, restorable: true });
  }

  const type =
    (typeof frame["type"] === "string" && frame["type"]) ||
    (typeof frame["event"] === "string" && frame["event"]) ||
    "";

  switch (type) {
    case "init": {
      const initMax =
        (initObj &&
          readFiniteNonNegNumber(initObj, [
            "context_window",
            "contextWindow",
            "max_context_tokens",
            "maxContextTokens",
            "context_window_size",
            "contextWindowSize",
          ])) ??
        readFiniteNonNegNumber(frame, [
          "context_window",
          "contextWindow",
          "max_context_tokens",
          "maxContextTokens",
          "context_window_size",
          "contextWindowSize",
        ]);
      if (initMax !== undefined && initMax > 0) {
        state.maxContextTokens = initMax;
      }
      return { events, turnDone: false };
    }
    case "step_update": {
      const su = stepObj;
      if (!su) return { events, turnDone: false };
      const stepType = typeof su["step_type"] === "string" ? su["step_type"] : "";
      if (stepType === "tool") {
        const idx = Number(su["step_index"] ?? 0);
        const callId = `agy_step_${idx}`;
        const toolInfo = su["tool_info"] as Record<string, unknown> | undefined;
        const tool =
          (typeof su["tool_name"] === "string" && su["tool_name"]) ||
          (typeof toolInfo?.["name"] === "string" && toolInfo["name"]) ||
          "tool";
        if (!state.startedSteps.has(idx)) {
          state.startedSteps.add(idx);
          events.push({
            kind: "tool_call",
            callId,
            tool,
            input: toolInfo?.["parameters"] ?? toolInfo?.["arguments"] ?? toolInfo?.["input"] ?? {},
          });
        }
        const st = typeof su["state"] === "string" ? su["state"].toUpperCase() : "";
        if (
          ["DONE", "COMPLETED", "ERROR", "FAILED", "CANCELLED"].includes(st) &&
          !state.finishedSteps.has(idx)
        ) {
          state.finishedSteps.add(idx);
          const ok = st === "DONE" || st === "COMPLETED";
          const rawOut = toolInfo?.["output"] ?? toolInfo?.["result"] ?? toolInfo?.["error"];
          const output = typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut ?? null);
          events.push({
            kind: "tool_result",
            callId,
            tool,
            ok,
            summary: summarizeToolValue(rawOut, ok),
            output,
          });
        }
      }
      const thinking =
        (typeof su["thinking_delta"] === "string" && su["thinking_delta"]) ||
        (typeof su["thought_delta"] === "string" && su["thought_delta"]) ||
        "";
      if (thinking.length > 0) {
        events.push({ kind: "thinking_delta", text: thinking });
      }
      const text = typeof su["text_delta"] === "string" ? su["text_delta"] : "";
      if (text.length > 0) {
        if (stepType === "thought" || stepType === "thinking") {
          events.push({ kind: "thinking_delta", text });
        } else {
          emitAntigravityTextDelta(text, state, events);
        }
      }
      const stepUsageParsed = parseAntigravityUsage(findUsageRecord(su) ?? findUsageRecord(frame), {
        singleStep: true,
      });
      if (stepUsageParsed) {
        if (stepUsageParsed.maxTokens !== undefined) {
          state.maxContextTokens = stepUsageParsed.maxTokens;
        }
        state.lastStepUsage = stepUsageParsed.usage;
        const stepIdx = Number(su["step_index"]);
        if (Number.isFinite(stepIdx)) {
          state.stepUsages ??= new Map();
          state.stepUsages.set(stepIdx, stepUsageParsed.usage);
        }
        const ctxTokens =
          stepUsageParsed.usage.contextTokens ??
          stepUsageParsed.usage.inputTokens + (stepUsageParsed.usage.cachedInputTokens ?? 0);
        if (ctxTokens > 0) {
          const maxTokens = stepUsageParsed.maxTokens ?? state.maxContextTokens;
          events.push({
            kind: "context_window",
            usedTokens: ctxTokens,
            ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
          });
        }
      }
      return { events, turnDone: false };
    }
    case "usage":
    case "token_usage":
    case "stats": {
      const parsed = parseAntigravityUsage(findUsageRecord(frame) ?? frame, { singleStep: true });
      if (parsed) {
        if (parsed.maxTokens !== undefined) {
          state.maxContextTokens = parsed.maxTokens;
        }
        state.lastStepUsage = parsed.usage;
        state.stepUsages ??= new Map();
        const rawStepIdx = Number(frame["step_index"]);
        let stepKey = rawStepIdx;
        if (!Number.isFinite(stepKey)) {
          stepKey = (state.nextSyntheticStepIndex ?? 0) - 1;
          state.nextSyntheticStepIndex = stepKey;
        }
        state.stepUsages.set(stepKey, parsed.usage);
        const ctxTokens =
          parsed.usage.contextTokens ??
          parsed.usage.inputTokens + (parsed.usage.cachedInputTokens ?? 0);
        if (parsed.maxTokens !== undefined && ctxTokens > 0) {
          events.push({
            kind: "context_window",
            usedTokens: ctxTokens,
            maxTokens: parsed.maxTokens,
          });
        }
      }
      return { events, turnDone: false };
    }
    case "text_delta":
    case "assistant_delta":
    case "message_delta": {
      const delta =
        (typeof frame["delta"] === "string" && frame["delta"]) ||
        (typeof frame["text"] === "string" && frame["text"]) ||
        "";
      if (delta.length > 0) {
        emitAntigravityTextDelta(delta, state, events);
      }
      return { events, turnDone: false };
    }
    case "approval_request":
    case "permission_request": {
      const interactionId = String(frame["id"] ?? frame["request_id"] ?? "agy_apr");
      const title =
        typeof frame["title"] === "string" ? frame["title"] : "Antigravity approval request";
      events.push({
        kind: "interaction_requested",
        interactionId,
        payload: {
          kind: "approval",
          subject: "tool_use",
          title,
          input: frame,
        },
      });
      return { events, turnDone: false };
    }
    case "error": {
      const message = typeof frame["message"] === "string" ? frame["message"] : "Antigravity error";
      const hint = classifyAntigravityRecoveryHint(message);
      if (hint) {
        events.push({ kind: "recovery_hint", ...hint, message });
      }
      events.push({
        kind: "error",
        ...(isAntigravityInvalidArgumentError(message) ? { code: "invalid_argument" } : {}),
        message,
        retryable: isAntigravityRetryableError(message),
      });
      events.push({ kind: "turn_completed", status: "failed" });
      return { events, turnDone: true };
    }
    case "result":
    case "turn_done":
    case "done": {
      const resultUsageParsed = parseAntigravityUsage(
        findUsageRecord(resultObj) ?? findUsageRecord(frame),
        { singleStep: false },
      );
      if (resultUsageParsed) {
        if (resultUsageParsed.maxTokens !== undefined) {
          state.maxContextTokens = resultUsageParsed.maxTokens;
        }
        events.push({
          kind: "usage",
          total: resultUsageParsed.usage,
          ...(state.lastStepUsage !== undefined ? { last: state.lastStepUsage } : {}),
          cumulative: true,
        });
        const maxTokens = resultUsageParsed.maxTokens ?? state.maxContextTokens;
        const usedTokens =
          state.lastStepUsage?.contextTokens ?? resultUsageParsed.usage.contextTokens ?? 0;
        if (maxTokens !== undefined && maxTokens > 0 && usedTokens > 0) {
          events.push({ kind: "context_window", usedTokens, maxTokens });
        }
        state.stepUsages?.clear();
        state.lastStepUsage = undefined;
      } else if (state.lastStepUsage !== undefined || (state.stepUsages?.size ?? 0) > 0) {
        const fallbackTotal = sumStepUsages(state.stepUsages, state.lastStepUsage);
        if (fallbackTotal) {
          events.push({
            kind: "usage",
            total: fallbackTotal,
            ...(state.lastStepUsage !== undefined ? { last: state.lastStepUsage } : {}),
            cumulative: false,
          });
        }
        state.stepUsages?.clear();
        state.lastStepUsage = undefined;
      }
      const statusStr =
        typeof resultObj?.["status"] === "string" ? resultObj["status"].toUpperCase() : "SUCCESS";
      if (statusStr === "ERROR" || statusStr === "FAILED") {
        const message =
          (typeof resultObj?.["error"] === "string" && resultObj["error"]) ||
          (typeof resultObj?.["message"] === "string" && resultObj["message"]) ||
          "Antigravity turn failed";
        const hint = classifyAntigravityRecoveryHint(message);
        if (hint) {
          events.push({ kind: "recovery_hint", ...hint, message });
        }
        events.push({
          kind: "error",
          ...(isAntigravityInvalidArgumentError(message) ? { code: "invalid_argument" } : {}),
          message,
          retryable: isAntigravityRetryableError(message),
        });
        events.push({ kind: "turn_completed", status: "failed" });
        return { events, turnDone: true };
      }
      flushAgyPendingLineSilent(state);
      const rawResponseText =
        (typeof resultObj?.["response"] === "string" && resultObj["response"].trim().length > 0
          ? resultObj["response"]
          : undefined) ??
        (typeof frame["result"] === "string" && frame["result"].trim().length > 0
          ? frame["result"]
          : undefined) ??
        (state.accumulatedText.trim().length > 0 ? state.accumulatedText : undefined);
      const responseText =
        rawResponseText !== undefined ? finalizeAgyResponseText(rawResponseText) : undefined;
      events.push({
        kind: "turn_completed",
        status: "completed",
        ...(responseText !== undefined ? { finalText: responseText } : {}),
      });
      return { events, turnDone: true };
    }
    default:
      return { events, turnDone: false };
  }
}

/**
 * Pure parser for `agy models` stdout (`<id>\t<Display Label>`).
 */
export function parseAntigravityModelsOutput(stdout: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("MODEL") ||
      line.startsWith("-") ||
      line.toLowerCase().startsWith("fetching ")
    ) {
      continue;
    }
    const tabParts = line
      .split("\t")
      .map((s) => s.trim())
      .filter(Boolean);
    const id = tabParts.length >= 2 ? tabParts[0]! : line.split(/\s+/)[0]!;
    const label = tabParts.length >= 2 ? tabParts[1]! : id;
    if (id) {
      models.push({ id, label });
    }
  }
  return models;
}

/**
 * Native Google Antigravity (`agy`) provider adapter.
 */
export class AntigravityProviderAdapter implements ProviderAdapter {
  readonly #bin: string;
  readonly #segments = new Map<string, AgySegmentState>();

  constructor(options: AntigravityAdapterOptions = {}) {
    this.#bin = options.executable ?? "agy";
  }

  id(): string {
    return "antigravity";
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["ask", "accept-edits", "auto", "full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    };
  }

  async health(): Promise<HealthStatus> {
    const ver = await runCliQuick(this.#bin, ["--version"]);
    if (!ver.ok && ver.code === "ENOENT") {
      return { status: "missing_executable", message: `Binary '${this.#bin}' not found on PATH` };
    }
    const home = os.homedir();
    const credCandidates = [
      path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      path.join(home, ".gemini", "antigravity-cli", "oauth_creds.json"),
      path.join(home, ".gemini", "oauth_creds.json"),
    ];
    const hasCreds = credCandidates.some((p) => fs.existsSync(p));
    if (!hasCreds) {
      return {
        status: "auth_required",
        version: ver.stdout.trim(),
        message: "Run `agy login` to authenticate.",
      };
    }
    return { status: "ready", version: ver.stdout.trim() };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const res = await runCliQuick(this.#bin, ["models"]);
    if (!res.ok) return [];
    return parseAntigravityModelsOutput(res.stdout);
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    assertAntigravityPactEnforceConfig(config);
    this.#segments.set(config.segmentId, {
      config,
      hydrationPending: true,
      stopped: false,
      activeTurn: null,
      activeManaged: null,
      lastManaged: null,
      retiringManaged: new Set(),
      activeQueue: null,
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: "antigravity",
      restorable: true,
    };
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    assertAntigravityPactEnforceConfig(config);
    const nativeSessionId = segment.nativeSessionId?.trim();
    if (!nativeSessionId) {
      throw new Error("Antigravity segment missing nativeSessionId for resume");
    }
    const mcpPluginRoot = prepareAgyMcpPluginDir(config);
    this.#segments.set(config.segmentId, {
      config,
      conversationId: nativeSessionId,
      hydrationPending: false,
      ...(mcpPluginRoot ? { pluginRoot: mcpPluginRoot } : {}),
      stopped: false,
      activeTurn: null,
      activeManaged: null,
      lastManaged: null,
      retiringManaged: new Set(),
      activeQueue: null,
    });
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: "antigravity",
      nativeSessionId,
      restorable: true,
    };
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) {
      throw new Error(`No Antigravity segment state for ${segment.segmentId}`);
    }

    // Close and reap any in-flight turn before replacing segment pointers so its
    // consumer stream unwinds immediately instead of leaking a process or deadlocking.
    const prevTurn = state.activeTurn;
    const prevManaged = prevTurn?.managed ?? state.activeManaged;
    const prevQueue = prevTurn?.queue ?? state.activeQueue;
    if (prevTurn || prevManaged || prevQueue) {
      if (prevTurn) {
        prevTurn.interruptPending = true;
        prevTurn.superseded = true;
      }
      if (prevManaged) {
        state.retiringManaged.add(prevManaged);
        prevManaged.endStdin();
        prevManaged.kill("SIGINT", 2_000);
      }
      if (prevQueue) {
        if (!prevTurn?.terminalEmitted) {
          if (prevTurn) prevTurn.terminalEmitted = true;
          prevQueue.push({ kind: "turn_completed", status: "interrupted" });
        }
        prevQueue.close();
      }
      if (state.activeManaged === prevManaged) {
        state.activeManaged = null;
      }
      if (state.activeQueue === prevQueue) {
        state.activeQueue = null;
      }
      state.activeTurn = null;
    }

    const queue = new AsyncEventQueue<CanonicalEvent>();
    const turn: AgyTurnHandle = {
      queue,
      managed: null,
      interruptPending: false,
      superseded: false,
      terminalEmitted: false,
    };
    state.activeTurn = turn;
    state.activeQueue = queue;
    queue.push({ kind: "turn_accepted", clientRequestId: input.clientRequestId });

    const mergedEnvVars =
      state.config.options.envVars || input.options?.envVars
        ? { ...(state.config.options.envVars ?? {}), ...(input.options?.envVars ?? {}) }
        : undefined;
    const opts = {
      ...state.config.options,
      ...input.options,
      ...(mergedEnvVars !== undefined ? { envVars: mergedEnvVars } : {}),
    };
    state.config = { ...state.config, options: opts };
    const mcpPluginRoot = prepareAgyMcpPluginDir(state.config);
    if (mcpPluginRoot) {
      state.pluginRoot = mcpPluginRoot;
    }

    const buildTurnPrompt = (useHydration: boolean): string => {
      if (!useHydration) {
        return input.text;
      }
      const hydrated = buildHydratedTurnPrompt(input.text, state.config.hydrationInput);
      // Native plugin `rules/AGENTS.md` delivers systemInstructions; only fall back to
      // prompt-prepending if the plugin directory could not be materialized on disk.
      if (!mcpPluginRoot && state.config.systemInstructions.trim().length > 0) {
        return `<system_instructions>\n${state.config.systemInstructions}\n</system_instructions>\n\n${hydrated}`;
      }
      return hydrated;
    };

    const clearActiveTurn = (): void => {
      if (state.activeTurn === turn) state.activeTurn = null;
      if (state.activeQueue === queue) state.activeQueue = null;
    };

    const runAttempt = (
      attemptIndex: number,
      mode: "normal" | "continue_same_session" | "fresh_session",
      replaceReason?: string,
    ): void => {
      if (state.stopped || turn.superseded) {
        clearActiveTurn();
        queue.close();
        return;
      }

      if (mode === "fresh_session") {
        state.conversationId = undefined;
      }

      const conversationIdForAttempt = state.conversationId;
      const wasResuming = conversationIdForAttempt !== undefined;
      const effectiveReplaceReason =
        replaceReason ?? (!wasResuming ? state.pendingSessionReplacementReason : undefined);

      const prompt =
        mode === "continue_same_session"
          ? "The previous Antigravity response failed mid-turn with an INVALID_ARGUMENT (HTTP 400) error after partial tool execution. Check what already completed and finish the previous request cleanly."
          : buildTurnPrompt(mode === "fresh_session" || state.hydrationPending);

      state.hydrationPending = false;

      const args = buildAntigravityTurnArgs({
        ...(conversationIdForAttempt !== undefined
          ? { conversationId: conversationIdForAttempt }
          : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.reasoningLevel !== undefined ? { reasoningLevel: opts.reasoningLevel } : {}),
        ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
        ...(mcpPluginRoot !== undefined ? { mcpPluginRoot } : {}),
      });

      const inferredMaxTokens = inferModelContextWindow(opts.model);
      const translatorState: AntigravityTranslatorState = {
        ...(conversationIdForAttempt !== undefined ? { sessionId: conversationIdForAttempt } : {}),
        ...(inferredMaxTokens !== undefined ? { maxContextTokens: inferredMaxTokens } : {}),
        accumulatedText: "",
        startedSteps: new Set<number>(),
        finishedSteps: new Set<number>(),
        stepUsages: new Map<number, TokenUsage>(),
      };

      let attemptDone = false;
      let emittedOutputInAttempt = false;
      let replacementEmitted = false;
      let managed!: ManagedProcess;

      const emitFailureAndClose = (
        errorMessage: string,
        translatedEvents?: readonly CanonicalEvent[],
      ): void => {
        if (turn.superseded) {
          clearActiveTurn();
          queue.close();
          return;
        }
        const isInvalidArg = isAntigravityInvalidArgumentError(errorMessage);
        const isUnresumable = isAntigravityUnresumableSessionError(errorMessage);

        if (isInvalidArg || isUnresumable) {
          // Never leave the segment pinned to a corrupt or unresumable conversation ID.
          state.conversationId = undefined;
          state.hydrationPending = true;
          state.pendingSessionReplacementReason = errorMessage;
        }

        if (translatedEvents && translatedEvents.length > 0) {
          let sawHint = false;
          for (const ev of translatedEvents) {
            if (ev.kind === "recovery_hint") {
              sawHint = true;
              const refined = classifyAntigravityRecoveryHint(errorMessage, {
                resuming: wasResuming,
              });
              queue.push(
                refined ? { kind: "recovery_hint", ...refined, message: errorMessage } : ev,
              );
            } else {
              queue.push(ev);
            }
          }
          if (!sawHint) {
            const hint = classifyAntigravityRecoveryHint(errorMessage, { resuming: wasResuming });
            if (hint) {
              queue.push({ kind: "recovery_hint", ...hint, message: errorMessage });
            }
          }
        } else {
          const hint = classifyAntigravityRecoveryHint(errorMessage, { resuming: wasResuming });
          if (hint) {
            queue.push({ kind: "recovery_hint", ...hint, message: errorMessage });
          }
          queue.push({
            kind: "error",
            ...(isInvalidArg ? { code: "invalid_argument" } : {}),
            message: errorMessage,
            retryable: isAntigravityRetryableError(errorMessage),
          });
          queue.push({
            kind: "turn_completed",
            status: "failed",
            ...(translatorState.accumulatedText.trim().length > 0
              ? { finalText: translatorState.accumulatedText.trim() }
              : {}),
          });
        }
        turn.terminalEmitted = true;
        clearActiveTurn();
        queue.close();
      };

      const handleAttemptFailure = (
        errorMessage: string,
        translatedEvents?: readonly CanonicalEvent[],
      ): void => {
        if (attemptDone) return;
        attemptDone = true;

        if (state.stopped || turn.superseded || turn.interruptPending) {
          turn.interruptPending = false;
          clearActiveTurn();
          queue.close();
          return;
        }

        const isInvalidArg = isAntigravityInvalidArgumentError(errorMessage);
        const isUnresumable = isAntigravityUnresumableSessionError(errorMessage);

        if (attemptIndex === 0) {
          // Case 1: Resumed conversation rejected immediately (not found / corrupt / 0-step INVALID_ARGUMENT)
          // -> rotate cleanly to a fresh conversation with full hydration & plugin rules.
          if (
            wasResuming &&
            (isUnresumable || (isInvalidArg && translatorState.startedSteps.size === 0))
          ) {
            managed.endStdin();
            if (emittedOutputInAttempt) {
              queue.push({ kind: "output_reset" });
            }
            runAttempt(1, "fresh_session", errorMessage);
            return;
          }

          // Case 2: Mid-turn upstream HTTP 400 INVALID_ARGUMENT after tool calls already ran
          // -> retry once on the same conversation with a safe continuation prompt so completed
          // tool calls are preserved and the turn finishes without wedging the thread.
          if (isInvalidArg && translatorState.startedSteps.size > 0 && state.conversationId) {
            managed.endStdin();
            if (emittedOutputInAttempt) {
              queue.push({ kind: "output_reset" });
            }
            runAttempt(1, "continue_same_session");
            return;
          }
        }

        emitFailureAndClose(errorMessage, translatedEvents);
      };

      managed = spawnManagedProcess({
        bin: this.#bin,
        args,
        cwd: state.config.cwd ?? process.cwd(),
        env: { ...process.env, ...opts.envVars },
        // Pipe stdin so prompts travel as NDJSON (never on argv) and `resolveInteraction`
        // can deliver approval/question replies while the turn executes.
        stdio: ["pipe", "pipe", "pipe"],
        onStdinError: (err) => {
          if (!state.stopped && !turn.superseded && !turn.interruptPending && !attemptDone) {
            process.emitWarning(
              `Antigravity stdin error (${state.config.segmentId}): ${err.message}`,
            );
          }
        },
        onStdoutLine: (line) => {
          if (attemptDone || turn.superseded) return;
          const translated = translateAntigravityLine(line, translatorState);
          if (translatorState.sessionId) {
            state.conversationId = translatorState.sessionId;
          }

          const errEvent = translated.events.find(
            (ev): ev is Extract<CanonicalEvent, { readonly kind: "error" }> => ev.kind === "error",
          );
          if (translated.turnDone && errEvent) {
            // Emit any non-terminal events (like usage) before deciding whether to retry or fail.
            for (const ev of translated.events) {
              if (
                ev.kind !== "error" &&
                ev.kind !== "recovery_hint" &&
                ev.kind !== "turn_completed"
              ) {
                queue.push(ev);
              }
            }
            const failureOnly = translated.events.filter(
              (ev) =>
                ev.kind === "error" || ev.kind === "recovery_hint" || ev.kind === "turn_completed",
            );
            handleAttemptFailure(errEvent.message, failureOnly);
            return;
          }

          for (const ev of translated.events) {
            if (ev.kind === "session_bound" && effectiveReplaceReason && !replacementEmitted) {
              replacementEmitted = true;
              state.pendingSessionReplacementReason = undefined;
              queue.push({
                kind: "session_replaced",
                nativeSessionId: ev.nativeSessionId,
                reason: effectiveReplaceReason,
                contextLost: true,
              });
              continue;
            }
            if (ev.kind === "text_delta" || ev.kind === "thinking_delta") {
              emittedOutputInAttempt = true;
            }
            queue.push(ev);
          }

          if (translated.turnDone) {
            attemptDone = true;
            turn.terminalEmitted = true;
            managed.endStdin();
            clearActiveTurn();
            queue.close();
          }
        },
        onError: (err) => {
          if (!attemptDone) {
            attemptDone = true;
            if (turn.superseded) {
              clearActiveTurn();
              queue.close();
              return;
            }
            if (turn.interruptPending) {
              turn.interruptPending = false;
              turn.terminalEmitted = true;
              queue.push({ kind: "turn_completed", status: "interrupted" });
            } else {
              turn.terminalEmitted = true;
              queue.push({ kind: "error", message: err.message, retryable: false });
              queue.push({ kind: "turn_completed", status: "failed" });
            }
            clearActiveTurn();
            queue.close();
          }
        },
        onClose: (code) => {
          state.retiringManaged.delete(managed);
          if (turn.managed === managed) {
            turn.managed = null;
          }
          if (state.activeManaged === managed) {
            state.activeManaged = null;
          }
          if (turn.superseded) {
            attemptDone = true;
            clearActiveTurn();
            queue.close();
            return;
          }
          if (!attemptDone) {
            if (turn.interruptPending) {
              // User interrupt: report the aborted turn without retrying or failing.
              turn.interruptPending = false;
              attemptDone = true;
              turn.terminalEmitted = true;
              queue.push({
                kind: "turn_completed",
                status: "interrupted",
                ...(translatorState.accumulatedText.trim().length > 0
                  ? { finalText: translatorState.accumulatedText.trim() }
                  : {}),
              });
              clearActiveTurn();
              queue.close();
              return;
            }
            if (code !== 0) {
              const detail =
                managed.stderr().trim() || `Antigravity exited with code ${String(code)}`;
              handleAttemptFailure(detail);
              return;
            }
            attemptDone = true;
            if (
              translatorState.lastStepUsage !== undefined ||
              (translatorState.stepUsages?.size ?? 0) > 0
            ) {
              const fallbackTotal = sumStepUsages(
                translatorState.stepUsages,
                translatorState.lastStepUsage,
              );
              if (fallbackTotal) {
                queue.push({
                  kind: "usage",
                  total: fallbackTotal,
                  ...(translatorState.lastStepUsage !== undefined
                    ? { last: translatorState.lastStepUsage }
                    : {}),
                  cumulative: false,
                });
              }
              translatorState.stepUsages?.clear();
              translatorState.lastStepUsage = undefined;
            }
            turn.terminalEmitted = true;
            flushAgyPendingLineSilent(translatorState);
            const finalText =
              translatorState.accumulatedText.trim().length > 0
                ? finalizeAgyResponseText(translatorState.accumulatedText)
                : undefined;
            queue.push({
              kind: "turn_completed",
              status: "completed",
              ...(finalText !== undefined ? { finalText } : {}),
            });
            clearActiveTurn();
            queue.close();
          }
        },
      });
      turn.managed = managed;
      state.activeManaged = managed;
      state.lastManaged = managed;
      const wrotePrompt = managed.writeLine(JSON.stringify(buildAntigravityUserMessage(prompt)));
      if (!wrotePrompt && !state.stopped && !turn.superseded && !turn.interruptPending) {
        process.emitWarning(
          `Antigravity stdin not writable while sending prompt (${state.config.segmentId})`,
        );
      }
    };

    runAttempt(0, "normal");
    return queue;
  }

  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    // Antigravity runs queue steerMode: deliver as next turn.
    return this.sendTurn(segment, input);
  }

  async resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    const managed = state?.activeManaged;
    if (!managed) return;
    const frame = buildAntigravityInteractionResponse(interactionId, response);
    const written = managed.writeLine(JSON.stringify(frame));
    if (!written && state && !state.stopped) {
      process.emitWarning(
        `Antigravity failed to deliver interaction reply '${interactionId}' (stdin unavailable)`,
      );
    }
  }

  /**
   * Aborts only the active in-flight turn. The segment state, conversation ID and
   * MCP plugin root stay intact so the next `sendTurn` resumes the same session.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    const turn = state.activeTurn;
    if (turn) {
      turn.interruptPending = true;
    }
    const managed = turn?.managed ?? state.activeManaged;
    if (!managed) {
      if (turn) {
        turn.terminalEmitted = true;
        state.activeTurn = null;
      }
      state.activeQueue?.push({ kind: "turn_completed", status: "interrupted" });
      state.activeQueue?.close();
      state.activeQueue = null;
      return;
    }
    // Keep stdin open during SIGINT so any pending interaction replies are not dropped mid-flight.
    managed.kill("SIGINT", 2_000);
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    const state = this.#segments.get(segment.segmentId);
    if (!state) return;
    state.stopped = true;
    try {
      if (state.activeTurn) {
        state.activeTurn.interruptPending = true;
        state.activeTurn.superseded = true;
        state.activeTurn = null;
      }
      const signal = intent === "interrupt" ? "SIGINT" : "SIGTERM";
      for (const retiring of state.retiringManaged) {
        retiring.endStdin();
        retiring.kill(signal);
      }
      state.retiringManaged.clear();
      const managedToReap = state.activeManaged ?? state.lastManaged;
      if (managedToReap) {
        managedToReap.endStdin();
        managedToReap.kill(signal);
        state.activeManaged = null;
        state.lastManaged = null;
      }
      state.activeQueue?.close();
      state.activeQueue = null;
    } finally {
      this.#segments.delete(segment.segmentId);
      if (state.pluginRoot) {
        const stillInUse = [...this.#segments.values()].some(
          (other) => other.pluginRoot === state.pluginRoot,
        );
        if (!stillInUse) {
          try {
            fs.rmSync(state.pluginRoot, { recursive: true, force: true });
          } catch (cleanupErr) {
            process.emitWarning(
              `Failed to remove Antigravity plugin directory (${state.pluginRoot}): ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
            );
          }
        }
      }
    }
  }
}
