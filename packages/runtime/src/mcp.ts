import type {
  ArtifactRef,
  AttentionAction,
  AttentionActionKind,
  AttentionKind,
  AttentionOption,
  LedgerEntryKind,
  ThreadId,
  ThreadRole,
  ThreadStatus,
  WorktreeMergeMode,
} from "@pitchfork/core";
import {
  isEntryId,
  isThreadId,
  isValidSecretName,
  MAX_ATTENTION_ACTION_LABEL_CHARS,
  MAX_ATTENTION_ACTION_TARGET_CHARS,
  MAX_ATTENTION_BODY_CHARS,
  MAX_ATTENTION_COOLDOWN_HOURS,
  MAX_ATTENTION_DEDUPE_KEY_CHARS,
  MAX_ATTENTION_OPTIONS,
  MAX_ATTENTION_TITLE_CHARS,
  normalizeAttentionOptions,
  parseVerification,
} from "@pitchfork/core";
import type { PitchforkRuntime } from "./engine.js";
import { THREAD_FORK_TOOL_DESCRIPTION, THREAD_FORK_TOOL_INPUT_SCHEMA } from "./hydration.js";
import type { ThreadTokenClaims } from "./tokens.js";
import { WorktreeMergeError } from "./worktree-git.js";

/**
 * Core supervisor MCP tools that should load eagerly (e.g. via Antigravity
 * `mcp_config.json` `tools[name].eager = true`) so Main can orchestrate
 * without paying a lazy schema-read round trip on every turn.
 */
export const CORE_SUPERVISOR_EAGER_MCP_TOOLS: readonly string[] = [
  "thread_fork",
  "thread_read",
  "thread_land",
  "thread_steer",
  "thread_discard",
  "thread_list",
  "wiki_read",
  "wiki_propose",
  "topics_upsert",
  "topics_close",
  "ask_human",
];

/**
 * Core worker and reviewer MCP tools that should load eagerly (e.g. via Antigravity
 * `tools[name].eager = true` or Pi `toolExposure: "direct"` under `exposure: "deferred"`).
 * Kept concise (8 worker-accessible tools) so local models like Qwen4 stay well under
 * their `< 20` active tool target alongside native built-in tools.
 */
export const CORE_WORKER_EAGER_MCP_TOOLS: readonly string[] = [
  "wiki_read",
  "thread_read",
  "thread_peers",
  "thread_send",
  "pages_read",
  "pages_create",
  "pages_edit",
  "board_post",
];

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly supervisorOnly: boolean;
  readonly inputSchema: Record<string, unknown>;
}

export type ExternalMcpToolHandler = (
  claims: ThreadTokenClaims,
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

type CoreMcpToolHandler = (
  runtime: PitchforkRuntime,
  claims: ThreadTokenClaims,
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

interface CoreMcpToolEntry {
  readonly def: McpToolDefinition;
  readonly handler: CoreMcpToolHandler;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing required string argument '${key}'`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string");
}

export function normalizeArtifacts(raw: unknown): ArtifactRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const validKinds = new Set(["commit", "file", "blob", "url"]);
  const out: ArtifactRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const kind =
      typeof obj["kind"] === "string" && validKinds.has(obj["kind"])
        ? (obj["kind"] as ArtifactRef["kind"])
        : undefined;
    const value = typeof obj["value"] === "string" ? obj["value"] : undefined;
    if (!kind || !value) continue;
    out.push({
      kind,
      value,
      ...(typeof obj["label"] === "string" ? { label: obj["label"] } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

const CORE_TOOL_ENTRIES: readonly CoreMcpToolEntry[] = [
  // Read-only & peer coordination tools (all roles)
  {
    def: {
      name: "ledger_read",
      description: "Read entries from main ledger by cursor range or exact entry_id.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        properties: {
          after_seq: { type: "integer" },
          before_seq: { type: "integer" },
          entry_id: { type: "string" },
          kinds: { type: "array", items: { type: "string" } },
          limit: { type: "integer" },
        },
      },
    },
    handler: (runtime, _claims, args) => {
      const entryId = optionalString(args, "entry_id");
      if (entryId !== undefined) {
        if (!isEntryId(entryId)) {
          throw new Error(`Invalid entry_id: ${entryId}`);
        }
        const entry = runtime.store.ledger.getEntryById(entryId);
        return { entries: entry ? [entry] : [] };
      }
      const limit = optionalNumber(args, "limit") ?? 40;
      const afterSeq = optionalNumber(args, "after_seq");
      const beforeSeq = optionalNumber(args, "before_seq");
      const kinds = optionalStringArray(args, "kinds") as LedgerEntryKind[] | undefined;
      const entries = runtime.store.ledger.readRange({
        limit,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(kinds !== undefined ? { kinds } : {}),
      });
      return { entries, latestSeq: runtime.store.ledger.getLatestSeq() };
    },
  },
  {
    def: {
      name: "ledger_search",
      description: "Full-text search across the ledger and thread transcripts.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string" },
          scope: { type: "string", enum: ["all", "ledger", "threads"] },
          thread_id: { type: "string" },
          after: { type: "string" },
          before: { type: "string" },
          limit: { type: "integer" },
        },
      },
    },
    handler: (runtime, _claims, args) => {
      const query = requireString(args, "query");
      const scope = optionalString(args, "scope") as "all" | "ledger" | "threads" | undefined;
      const rawThreadId = optionalString(args, "thread_id");
      if (rawThreadId !== undefined && !isThreadId(rawThreadId)) {
        throw new Error(`Invalid thread_id: ${rawThreadId}`);
      }
      const after = optionalString(args, "after");
      const before = optionalString(args, "before");
      const limit = optionalNumber(args, "limit");
      const hits = runtime.store.search.search({
        query,
        ...(scope !== undefined ? { scope } : {}),
        ...(rawThreadId !== undefined ? { threadId: rawThreadId } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return { hits };
    },
  },
  {
    def: {
      name: "thread_read",
      description:
        "Inspect a Pitchfork Branch, Worker, or attached external session URI. Defaults to detail='summary', which returns finalMessage and compact worktree git state without dumping tool logs. Do NOT poll thread_read in a loop while waiting for active background Workers; end your turn and let Pitchfork wake you automatically when they finish.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        required: ["thread_id"],
        properties: {
          thread_id: { type: "string" },
          include_revision: {
            type: "boolean",
            description: "Include the local target revision to cite in reviewer proof.",
          },
          from_event: { type: "integer" },
          limit: { type: "integer" },
          detail: {
            type: "string",
            enum: ["summary", "tools", "full"],
            description:
              "Detail level: 'summary' (default, includes finalMessage + worktree status), 'tools', or 'full'.",
          },
          event_id: { type: "integer" },
        },
      },
    },
    handler: async (runtime, claims, args) => {
      const threadId = requireString(args, "thread_id");
      const fromEvent = optionalNumber(args, "from_event");
      const limit = optionalNumber(args, "limit");
      const rawDetail = optionalString(args, "detail");
      const detail: "summary" | "tools" | "full" =
        rawDetail === "tools" || rawDetail === "full" || rawDetail === "summary"
          ? rawDetail
          : "summary";
      const eventId = optionalNumber(args, "event_id");
      const result = await runtime.readThreadFormatted(threadId, {
        includeRevision: args["include_revision"] === true,
        detail,
        ...(fromEvent !== undefined ? { fromEvent } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      });
      if (
        claims.role === "supervisor" &&
        result.thread &&
        (result.thread.status === "active" || result.thread.status === "waiting_children")
      ) {
        return {
          ...result,
          hint: "This Worker is still running in the background. Do not poll thread_read in a loop; end your turn now and Pitchfork will automatically wake you when it completes or fails.",
        };
      }
      return result;
    },
  },
  {
    def: {
      name: "wiki_tree",
      description: "Fetch the compact Tree Wiki map (paths, summaries, policies).",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        properties: {
          prefix: { type: "string" },
        },
      },
    },
    handler: (runtime, _claims, args) => {
      const prefix = optionalString(args, "prefix");
      return {
        wikiCommit: runtime.wiki.getHeadCommit(),
        entries: runtime.wiki.buildTreeMap(prefix),
      };
    },
  },
  {
    def: {
      name: "wiki_read",
      description: "Read a wiki node, optionally with full inherited ancestor and mount chain.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          inherit: { type: "boolean" },
        },
      },
    },
    handler: (runtime, claims, args) => {
      const wikiPath = requireString(args, "path");
      const inherit = args["inherit"] === true;
      const callerThread =
        claims.ownerId === "main" ? null : runtime.store.ledger.getThread(claims.ownerId);
      const isInternalAudit =
        callerThread?.origin === "monologue" ||
        callerThread?.origin === "monologue_job" ||
        callerThread?.origin === "wiki-cull";
      if (!isInternalAudit) {
        runtime.recordWikiUsage(wikiPath, "read");
      }
      if (inherit) {
        const bundle = runtime.wiki.composeMountedNodes([wikiPath]);
        return {
          wikiCommit: bundle.wikiCommit,
          effectiveInvolvement: bundle.effectiveInvolvement,
          requiresVerification: bundle.requiresVerification,
          nodes: bundle.nodes.map((n) => ({
            path: n.path,
            frontmatter: n.frontmatter,
            raw: n.raw,
          })),
        };
      }
      const node = runtime.wiki.readNode(wikiPath);
      if (!node) {
        throw new Error(`Wiki node not found: ${wikiPath}`);
      }
      return {
        wikiCommit: runtime.wiki.getHeadCommit(),
        path: node.path,
        frontmatter: node.frontmatter,
        effectiveInvolvement: node.effectiveInvolvement,
        raw: node.raw,
      };
    },
  },
  {
    def: {
      name: "thread_peers",
      description:
        "List sibling and subtree peer Workers so workers and reviewers can coordinate handoffs.",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    handler: (runtime, claims) => {
      const peers = runtime.listSubtreePeers(claims);
      return {
        peers: peers.map((t) => ({
          id: t.id,
          parentId: t.parentId,
          rootAncestorId: t.rootAncestorId,
          depth: t.depth,
          role: t.role,
          status: t.status,
          title: t.title,
          goal: t.goal,
          ...(t.cwd !== undefined ? { cwd: t.cwd } : {}),
        })),
      };
    },
  },
  {
    def: {
      name: "thread_send",
      description:
        "Send a direct peer message to another Worker in the same subtree (default mode 'queue' runs after its current step; 'steer' interrupts an active turn).",
      supervisorOnly: false,
      inputSchema: {
        type: "object",
        required: ["thread_id", "message"],
        properties: {
          thread_id: { type: "string" },
          message: { type: "string" },
          mode: { type: "string", enum: ["queue", "steer"] },
        },
      },
    },
    handler: (runtime, claims, args) => {
      const rawThreadId = requireString(args, "thread_id");
      if (!isThreadId(rawThreadId)) {
        throw new Error(`Invalid thread_id: ${rawThreadId}`);
      }
      const message = requireString(args, "message");
      const rawMode = optionalString(args, "mode");
      const mode = rawMode === "steer" ? "steer" : "queue";
      return runtime.sendPeerMessage(claims, {
        targetThreadId: rawThreadId,
        message,
        mode,
      });
    },
  },

  // Supervisor tools
  {
    def: {
      name: "thread_fork",
      description: THREAD_FORK_TOOL_DESCRIPTION,
      supervisorOnly: true,
      inputSchema: THREAD_FORK_TOOL_INPUT_SCHEMA,
    },
    handler: async (runtime, claims, args) => {
      const title = requireString(args, "title");
      const goal = requireString(args, "goal");
      const role = requireString(args, "role") as ThreadRole;
      if (role !== "supervisor" && role !== "worker" && role !== "reviewer") {
        throw new Error(`Invalid role: ${String(role)}`);
      }
      const prompt = requireString(args, "prompt");
      const wikiPaths = optionalStringArray(args, "wiki_paths") ?? [];
      const cwd = optionalString(args, "cwd");
      const rawWorkspace = optionalString(args, "workspace");
      const workspace =
        rawWorkspace === "worktree" || rawWorkspace === "private" || rawWorkspace === "shared"
          ? rawWorkspace
          : undefined;
      const host = optionalString(args, "host");
      const provider = optionalString(args, "provider");
      const model = optionalString(args, "model");
      const topicId = optionalString(args, "topic_id") ?? optionalString(args, "topicId");
      const contextRefs = optionalStringArray(args, "context_refs");
      const wakeTier = optionalString(args, "wake_tier") ?? "urgent";
      if (wakeTier !== "urgent" && wakeTier !== "batched" && wakeTier !== "silent") {
        throw new Error("Invalid wake_tier");
      }
      const thread = await runtime.forkThread(claims, {
        wakeTier,
        title,
        goal,
        role,
        prompt,
        wikiPaths,
        fromAgentTurn: true,
        ...(cwd ? { cwd } : {}),
        ...(workspace ? { workspace } : {}),
        ...(host ? { host } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(topicId ? { topicId } : {}),
        ...(contextRefs ? { contextRefs } : {}),
      });
      const worktreeHint =
        workspace === "worktree" && thread.cwd
          ? ` Isolated git worktree created at ${thread.cwd} (kept until thread_land or thread_discard).`
          : "";
      return {
        thread,
        note: `Background thread launched asynchronously.${worktreeHint} Do NOT poll thread_read or call thread_wait; tell the user what you started and end your turn now so main stays unblocked. Completion routing: ${claims.ownerId === "main" ? wakeTier : "supervisor wake"}.`,
      };
    },
  },
  {
    def: {
      name: "thread_list",
      description:
        "List active, waiting, or recent Branches and Workers (with optional recursive tree view).",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          parent_id: { type: "string" },
          status: { type: "string" },
          recursive: { type: "boolean" },
          limit: { type: "integer" },
        },
      },
    },
    handler: (runtime, claims, args) => {
      const rawParentId = optionalString(args, "parent_id");
      const status = optionalString(args, "status") as ThreadStatus | undefined;
      const recursive = args["recursive"] === true;
      const limit = optionalNumber(args, "limit") ?? 50;

      if (recursive && rawParentId && isThreadId(rawParentId)) {
        const target = runtime.store.ledger.getThread(rawParentId);
        const subtree = target ? runtime.store.ledger.listSubtree(target.rootAncestorId) : [];
        return {
          threads: status ? subtree.filter((t) => t.status === status) : subtree,
        };
      }

      const parentId =
        rawParentId === "main"
          ? "main"
          : rawParentId && isThreadId(rawParentId)
            ? rawParentId
            : recursive
              ? undefined
              : claims.ownerId;

      const threads = runtime.store.ledger.listThreads({
        limit,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(status !== undefined ? { statuses: [status] } : {}),
      });
      return { threads };
    },
  },
  {
    def: {
      name: "thread_steer",
      description: "Send a follow-up instruction or redirection to a live Worker.",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["thread_id", "message"],
        properties: {
          thread_id: { type: "string" },
          message: { type: "string" },
          interrupt: { type: "boolean" },
        },
      },
    },
    handler: (runtime, claims, args) => {
      const rawThreadId = requireString(args, "thread_id");
      if (!isThreadId(rawThreadId)) {
        throw new Error(`Invalid thread_id: ${rawThreadId}`);
      }
      const message = requireString(args, "message");
      const interrupt = args["interrupt"] !== false;
      return runtime.steerThread(claims, rawThreadId, message, interrupt);
    },
  },
  {
    def: {
      name: "thread_wait",
      description:
        "Blocks the current turn until one or more Workers settle. Avoid calling this on Main — end your turn after thread_fork so Main stays unblocked and Pitchfork wakes you automatically on completion.",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["thread_ids"],
        properties: {
          thread_ids: { type: "array", items: { type: "string" } },
          timeout_sec: { type: "number" },
        },
      },
    },
    handler: async (runtime, _claims, args) => {
      const rawIds = optionalStringArray(args, "thread_ids") ?? [];
      const threadIds: ThreadId[] = [];
      for (const id of rawIds) {
        if (!isThreadId(id)) {
          throw new Error(`Invalid thread_id: ${id}`);
        }
        threadIds.push(id);
      }
      const timeoutSec = optionalNumber(args, "timeout_sec") ?? 30;
      const threads = await runtime.waitForThreads(threadIds, timeoutSec * 1000);
      return { threads };
    },
  },
  {
    def: {
      name: "thread_land",
      description:
        "Verify and land a completed Worker onto the calling supervisor. For managed Git worktrees, pass merge='ff-only' to fast-forward clean worktree commits into the parent repo in one call (or merge='squash' to squash-merge, or merge='none' [default] to archive patches and seal without modifying the parent checkout).",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["thread_id", "summary"],
        properties: {
          thread_id: { type: "string" },
          summary: { type: "string" },
          merge: {
            type: "string",
            enum: ["ff-only", "squash", "none"],
            description:
              "Optional Git worktree merge strategy: 'none' (default, archive patches without modifying parent repo), 'ff-only' (verify clean worktree and fast-forward parent repo; returns needs_rebase without reaping if parent moved ahead), or 'squash' (squash-merge cleanly onto parent repo; rolls back without reaping on conflict).",
          },
          verification: {
            type: "object",
            description:
              "Optional verification proof (required when mounted wiki nodes define ## Verification).",
            properties: {
              checks: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "passed"],
                  properties: {
                    name: { type: "string" },
                    passed: { type: "boolean" },
                    detail: { type: "string" },
                    outputRef: { type: "string" },
                  },
                },
              },
              reviewerThreadId: {
                type: "string",
                description: "Landed sibling reviewer with passing checks for this thread.",
              },
              reviewedRevision: {
                type: "string",
                description:
                  "Required with reviewedThreadId. Cite the revision from thread_read with include_revision during inspection.",
              },
              reviewedBaseTree: {
                type: "string",
                description:
                  "Required with reviewedTree for Git worktree reviews. Cite the baseTree from thread_read with include_revision.",
              },
              reviewedTree: {
                type: "string",
                description:
                  "Required with reviewedBaseTree for Git worktree reviews. Cite the candidateTree from thread_read with include_revision.",
              },
              reviewedThreadId: {
                type: "string",
                description: "When landing a reviewer, identify the sibling it reviewed.",
              },
              wikiPaths: { type: "array", items: { type: "string" } },
              notes: { type: "string" },
            },
          },
          artifacts: {
            type: "array",
            items: {
              type: "object",
              required: ["kind", "value"],
              properties: {
                kind: { type: "string", enum: ["commit", "file", "blob", "url"] },
                value: { type: "string" },
                label: { type: "string" },
              },
            },
          },
        },
      },
    },
    handler: async (runtime, claims, args) => {
      const rawThreadId = requireString(args, "thread_id");
      if (!isThreadId(rawThreadId)) {
        throw new Error(`Invalid thread_id: ${rawThreadId}`);
      }
      const summary = requireString(args, "summary");
      const rawMerge = optionalString(args, "merge");
      let merge: WorktreeMergeMode | undefined;
      if (rawMerge !== undefined) {
        if (rawMerge !== "ff-only" && rawMerge !== "squash" && rawMerge !== "none") {
          throw new Error(
            `Invalid merge mode '${rawMerge}' (expected 'ff-only', 'squash', or 'none')`,
          );
        }
        merge = rawMerge;
      }
      const verification = parseVerification(args["verification"]);
      const artifacts = normalizeArtifacts(args["artifacts"]);
      const landedResult = await runtime.landThreadWithResult(claims, {
        threadId: rawThreadId,
        summary,
        ...(merge !== undefined ? { merge } : {}),
        ...(verification !== undefined ? { verification } : {}),
        ...(artifacts !== undefined ? { artifacts } : {}),
      });
      return {
        thread: landedResult.thread,
        ...(landedResult.merge !== undefined ? { merge: landedResult.merge } : {}),
      };
    },
  },
  {
    def: {
      name: "thread_discard",
      description: "Immediately interrupt and seal an abandoned Worker without landing.",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["thread_id", "reason"],
        properties: {
          thread_id: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
    handler: async (runtime, claims, args) => {
      const rawThreadId = requireString(args, "thread_id");
      if (!isThreadId(rawThreadId)) {
        throw new Error(`Invalid thread_id: ${rawThreadId}`);
      }
      const reason = requireString(args, "reason");
      const discarded = await runtime.discardThread(claims, rawThreadId, reason);
      return { thread: discarded };
    },
  },
  {
    def: {
      name: "wiki_propose",
      description:
        "Lint and commit an upsert or delete to a wiki node in owned scope. Minimal YAML frontmatter is title, summary (<=120 chars), optional involvement, and optional mounts (list of wiki paths or '/dir/*' globs); source_entries are recorded in the Git commit message.",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["path", "action", "reason", "source_entries"],
        properties: {
          path: { type: "string" },
          action: { type: "string", enum: ["upsert", "delete"] },
          content: { type: "string" },
          reason: { type: "string" },
          source_entries: { type: "array", items: { type: "string" } },
        },
      },
    },
    handler: (runtime, claims, args) => {
      const wikiPath = requireString(args, "path");
      const action = requireString(args, "action");
      if (action !== "upsert" && action !== "delete") {
        throw new Error(`Invalid action '${action}' (expected 'upsert' or 'delete')`);
      }
      const reason = requireString(args, "reason");
      const content = optionalString(args, "content");
      const sourceEntries = optionalStringArray(args, "source_entries") ?? [];
      return runtime.proposeWikiChange(claims, {
        path: wikiPath,
        action,
        reason,
        sourceEntries,
        ...(content !== undefined ? { content } : {}),
      });
    },
  },
  {
    def: {
      name: "ask_human",
      description:
        "Surface a Tier-2/Tier-3 item into the unified attention queue (decision, notice, approval, or secret). Workers cannot call this tool.",
      supervisorOnly: true,
      inputSchema: {
        type: "object",
        required: ["kind", "title"],
        properties: {
          kind: { type: "string", enum: ["decision", "notice", "approval", "secret"] },
          title: { type: "string", maxLength: MAX_ATTENTION_TITLE_CHARS },
          body: { type: "string", maxLength: MAX_ATTENTION_BODY_CHARS },
          options: {
            type: "array",
            maxItems: MAX_ATTENTION_OPTIONS,
            items: {
              type: "object",
              required: ["id", "label"],
              properties: {
                id: { type: "string", maxLength: 48 },
                label: { type: "string", maxLength: 64 },
                detail: { type: "string", maxLength: 200 },
                style: { type: "string", enum: ["primary", "default", "danger"] },
              },
            },
          },
          blocking: { type: "boolean", default: false },
          urgent: { type: "boolean", default: false },
          topic_id: { type: "string" },
          dedupe_key: { type: "string", maxLength: MAX_ATTENTION_DEDUPE_KEY_CHARS },
          cooldown_hours: { type: "number", minimum: 0, maximum: MAX_ATTENTION_COOLDOWN_HOURS },
          action: {
            type: "object",
            properties: {
              label: { type: "string", maxLength: MAX_ATTENTION_ACTION_LABEL_CHARS },
              kind: {
                type: "string",
                enum: ["resume_monologue", "retry_thread", "open_url", "custom_draft"],
              },
              target: { type: "string", maxLength: MAX_ATTENTION_ACTION_TARGET_CHARS },
            },
          },
          secret: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,63}$" },
              env_file: { type: "string" },
              inject_threads: { type: "boolean", default: false },
            },
          },
        },
      },
    },
    handler: (runtime, claims, args) => {
      // TODO(attention-slice-4): remove legacy ask_human({ question, options: string[], blocking }) shim.
      const isLegacy = args["kind"] === undefined && typeof args["question"] === "string";
      if (isLegacy) {
        const question = requireString(args, "question");
        const options = optionalStringArray(args, "options");
        const blocking = args["blocking"] === true;
        return runtime.askHuman(claims, {
          question,
          blocking,
          ...(options !== undefined ? { options } : {}),
        });
      }

      const rawKind = requireString(args, "kind");
      if (
        rawKind !== "decision" &&
        rawKind !== "notice" &&
        rawKind !== "approval" &&
        rawKind !== "secret"
      ) {
        throw new Error(
          `Invalid ask_human kind '${rawKind}' (expected decision, notice, approval, or secret)`,
        );
      }
      const kind: AttentionKind = rawKind;
      const title = requireString(args, "title").trim().slice(0, MAX_ATTENTION_TITLE_CHARS);
      const body = optionalString(args, "body")?.trim().slice(0, MAX_ATTENTION_BODY_CHARS);
      const rawOptions = Array.isArray(args["options"])
        ? (args["options"] as (string | AttentionOption)[])
        : undefined;
      const options = normalizeAttentionOptions(rawOptions);
      const blocking = kind === "approval" ? true : args["blocking"] === true;
      const urgent = kind === "approval" ? true : args["urgent"] === true;
      const topicId = optionalString(args, "topic_id") ?? optionalString(args, "topicId");
      const dedupeKey = optionalString(args, "dedupe_key")?.slice(
        0,
        MAX_ATTENTION_DEDUPE_KEY_CHARS,
      );
      const cooldownHours = optionalNumber(args, "cooldown_hours");
      if (
        cooldownHours !== undefined &&
        (cooldownHours < 0 || cooldownHours > MAX_ATTENTION_COOLDOWN_HOURS)
      ) {
        throw new Error(`cooldown_hours must be between 0 and ${MAX_ATTENTION_COOLDOWN_HOURS}`);
      }

      let action: AttentionAction | undefined;
      const rawAction = args["action"];
      if (rawAction && typeof rawAction === "object" && !Array.isArray(rawAction)) {
        const a = rawAction as Record<string, unknown>;
        const aKind = String(a["kind"] ?? "");
        const aLabel = String(a["label"] ?? "")
          .trim()
          .slice(0, MAX_ATTENTION_ACTION_LABEL_CHARS);
        if (
          aLabel &&
          (aKind === "resume_monologue" ||
            aKind === "retry_thread" ||
            aKind === "open_url" ||
            aKind === "custom_draft")
        ) {
          const target =
            typeof a["target"] === "string" && a["target"].trim()
              ? a["target"].trim().slice(0, MAX_ATTENTION_ACTION_TARGET_CHARS)
              : undefined;
          action = {
            label: aLabel,
            kind: aKind as AttentionActionKind,
            ...(target ? { target } : {}),
          };
        }
      }

      let secret:
        | { readonly name: string; readonly envFile?: string; readonly injectThreads?: boolean }
        | undefined;
      if (kind === "secret") {
        const rawSecret = args["secret"];
        if (!rawSecret || typeof rawSecret !== "object" || Array.isArray(rawSecret)) {
          throw new Error("ask_human kind='secret' requires a 'secret' object with 'name'");
        }
        const s = rawSecret as Record<string, unknown>;
        const name = String(s["name"] ?? "")
          .trim()
          .toUpperCase();
        if (!isValidSecretName(name)) {
          throw new Error(`Invalid secret name '${name}' (must match ^[A-Z][A-Z0-9_]{0,63}$)`);
        }
        const envFile =
          typeof s["env_file"] === "string" && s["env_file"].trim()
            ? s["env_file"].trim()
            : undefined;
        secret = {
          name,
          ...(envFile ? { envFile } : {}),
          injectThreads: s["inject_threads"] === true,
        };
      }

      return runtime.askHuman(claims, {
        kind,
        title,
        ...(body !== undefined ? { body } : {}),
        ...(options ? { options } : {}),
        blocking,
        urgent,
        ...(topicId ? { topicId } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(cooldownHours !== undefined ? { cooldownHours } : {}),
        ...(action ? { action } : {}),
        ...(secret ? { secret } : {}),
      });
    },
  },
];

const CORE_TOOL_REGISTRY = new Map<string, CoreMcpToolEntry>(
  CORE_TOOL_ENTRIES.map((entry) => [entry.def.name, entry]),
);

/** Returns true if `name` is a built-in Pitchfork core MCP tool name. */
export function isCoreToolName(name: string): boolean {
  return CORE_TOOL_REGISTRY.has(name);
}

/**
 * Capability-scoped JSON-RPC 2.0 MCP server (Section 5).
 * Enforces all role, scope, ownership, circuit-breaker, and verification invariants on the server.
 */
export class PitchforkMcpServer {
  readonly #runtime: PitchforkRuntime;
  readonly #extraTools = new Map<
    string,
    { readonly def: McpToolDefinition; readonly handler: ExternalMcpToolHandler }
  >();

  constructor(runtime: PitchforkRuntime) {
    this.#runtime = runtime;
  }

  /**
   * Registers an extension-contributed MCP tool dynamically, enforcing the same
   * role-based capability boundary (`supervisorOnly`) as core Pitchfork tools.
   */
  registerTool(def: McpToolDefinition, handler: ExternalMcpToolHandler): void {
    if (CORE_TOOL_REGISTRY.has(def.name) || this.#extraTools.has(def.name)) {
      throw new Error(`MCP tool already registered: ${def.name}`);
    }
    this.#extraTools.set(def.name, { def, handler });
  }

  unregisterTool(name: string): void {
    this.#extraTools.delete(name);
  }

  async handleRequest(token: string, request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = request.id ?? null;
    const claims = this.#runtime.tokens.verify(token);
    if (!claims) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32001, message: "Unauthorized: invalid or revoked thread MCP token" },
      };
    }

    switch (request.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "pitchfork", version: "0.1.0" },
          },
        };

      case "notifications/initialized":
        return { jsonrpc: "2.0", id, result: {} };

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };

      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };

      case "tools/list": {
        const allDefs = [
          ...Array.from(CORE_TOOL_REGISTRY.values(), (entry) => entry.def),
          ...Array.from(this.#extraTools.values(), (entry) => entry.def),
        ];
        const allowed = allDefs
          .filter((def) => !def.supervisorOnly || claims.role === "supervisor")
          .map((def) => ({
            name: def.name,
            description: def.description,
            inputSchema: def.inputSchema,
          }));
        return { jsonrpc: "2.0", id, result: { tools: allowed } };
      }

      case "tools/call": {
        const params = request.params ?? {};
        const name = typeof params["name"] === "string" ? params["name"] : "";
        const args =
          params["arguments"] && typeof params["arguments"] === "object"
            ? (params["arguments"] as Record<string, unknown>)
            : {};

        const coreEntry = CORE_TOOL_REGISTRY.get(name);
        const extEntry = coreEntry ? undefined : this.#extraTools.get(name);
        const def = coreEntry?.def ?? extEntry?.def;
        if (!def) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown MCP tool: ${name}` },
          };
        }
        if (def.supervisorOnly && claims.role !== "supervisor") {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: `Forbidden: role '${claims.role}' cannot invoke '${name}'`,
            },
          };
        }

        try {
          let effectiveArgs = args;
          if (this.#runtime.hooks.has("tool.before_call")) {
            for (const entry of this.#runtime.hooks.entries("tool.before_call")) {
              const outcome = await this.#runtime.hooks.execute(entry, {
                claims,
                tool: name,
                args: effectiveArgs,
              });
              if (!outcome.ok || !outcome.decision) continue;
              const decision = outcome.decision;
              if (decision.action === "reject") {
                throw new Error(`Tool '${name}' rejected by ${entry.owner}: ${decision.message}`);
              }
              if (decision.args) {
                effectiveArgs = decision.args;
              }
            }
          }
          const payload = extEntry
            ? await extEntry.handler(claims, effectiveArgs)
            : await coreEntry!.handler(this.#runtime, claims, effectiveArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof WorktreeMergeError) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: message }],
                structuredContent: {
                  error: error.code,
                  message,
                  ...error.details,
                },
              },
            };
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: message }],
            },
          };
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown MCP method: ${request.method}` },
        };
    }
  }
}
