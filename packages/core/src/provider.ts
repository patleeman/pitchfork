import type { OwnerId, SegmentId } from "./ids.js";
import type { SegmentRecord, ThreadEvent, ThreadRole } from "./thread.js";

export type SteerMode = "inject" | "queue";
export type PermissionMode = "ask" | "accept-edits" | "auto" | "full";
export type StopIntent = "interrupt" | "release";
export type InstructionMode = "append" | "replace";

export interface ProviderCapabilities {
  /** Enforces readOnlyReflection natively, without MCP or permission escalation. */
  readonly supportsToolFreeReflection?: boolean;
  readonly steerMode: SteerMode;
  readonly supportsResume: boolean;
  readonly supportsUsage: boolean;
  readonly permissionModes: readonly PermissionMode[];
  readonly reasoningLevels: readonly string[];
}

export type HealthState =
  | "ready"
  | "needs_login"
  | "unavailable"
  | "missing_executable"
  | "auth_required"
  | "unreachable"
  | "error";

export interface HealthStatus {
  readonly status: HealthState;
  readonly version?: string;
  readonly message?: string;
}

export interface ModelInfo {
  readonly id: string;
  readonly label: string;
  readonly contextWindow?: number;
  readonly reasoningLevels?: readonly string[];
  readonly serviceTiers?: readonly string[];
  readonly isDefault?: boolean;
}

export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface QuotaSnapshot {
  readonly windows: readonly QuotaWindow[];
  readonly fetchedAt: string;
}

export interface ExecutionOptions {
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: PermissionMode;
  readonly serviceTier?: string;
  readonly envVars?: Readonly<Record<string, string>>;
}

export interface McpServerBinding {
  readonly name: string;
  readonly url: string;
  readonly bearerToken: string;
  readonly eagerTools?: readonly string[];
}

export interface SkillDescriptor {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  /** Full Agent Skills `SKILL.md` content with normalized YAML frontmatter. */
  readonly content: string;
  /** SHA-256 hex digest of `content` for deterministic materialization and caching. */
  readonly sha256: string;
  /** Original source reference (for example `/skills/wiki-maintenance.md`). */
  readonly sourcePath?: string;
}

export interface HydrationContext {
  readonly activeThreadsSummary: string;
  readonly recentEntriesText: string;
  readonly goal?: string;
  /** Verbatim triggering human ledger message(s) kept outside static `systemInstructions` for prefix-cache stability. */
  readonly userMessages?: readonly string[];
  readonly contextRefs?: readonly string[];
  /** Volatile per-segment hydration sections kept out of static `systemInstructions` for prefix-cache stability. */
  readonly extraSections?: readonly string[];
}

export interface SegmentConfig {
  readonly readOnlyReflection?: boolean;
  readonly ownerId: OwnerId;
  readonly segmentId: SegmentId;
  readonly role: ThreadRole;
  readonly systemInstructions: string;
  /** How provider adapters apply `systemInstructions` relative to built-in prompts (default `"append"`). */
  readonly instructionMode?: InstructionMode;
  readonly mcpServer: McpServerBinding;
  /** Materialized Agent Skills root directories (`<root>/<slug>/SKILL.md`), ordered deterministically. */
  readonly skillDirs?: readonly string[];
  /** Portable skill descriptors (content + SHA-256) so remote runners can materialize skills locally. */
  readonly skills?: readonly SkillDescriptor[];
  /** Optional MCP tool timeout in seconds for provider adapters that support per-server tool timeouts. */
  readonly toolTimeoutSec?: number;
  readonly cwd?: string;
  readonly hydrationInput?: HydrationContext;
  readonly options: ExecutionOptions;
}

export interface ActiveSegment {
  readonly segmentId: SegmentId;
  readonly ownerId: OwnerId;
  readonly provider: string;
  readonly nativeSessionId?: string;
  readonly restorable: boolean;
}

export interface TurnInput {
  readonly clientRequestId: string;
  readonly text: string;
  readonly options?: ExecutionOptions;
}

export interface SteerInput {
  readonly clientRequestId: string;
  readonly text: string;
  readonly interrupt: boolean;
  readonly options?: ExecutionOptions;
}

export type InteractionRequestPayload =
  | {
      readonly kind: "approval";
      readonly subject: "command" | "file_change" | "tool_use" | "permission_grant";
      readonly title: string;
      readonly detail?: string;
      readonly tool?: string;
      readonly input?: unknown;
    }
  | {
      readonly kind: "user_question";
      readonly question: string;
      readonly options?: readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string;
      }[];
      readonly multiSelect?: boolean;
    };

export type InteractionResponse =
  | {
      readonly kind: "approval";
      readonly decision: "allow" | "allow_session" | "deny";
      readonly reason?: string;
    }
  | {
      readonly kind: "user_question";
      readonly answers: readonly string[];
      readonly freeText?: string;
    };

export type RecoveryHintKind =
  "auth_required" | "rate_limited" | "stale_turn" | "restart_recommended" | "session_expired";

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly contextTokens?: number;
}

export type TurnTerminalStatus = "completed" | "failed" | "interrupted";

export type CanonicalEvent =
  | {
      readonly kind: "session_bound";
      readonly nativeSessionId: string;
      readonly restorable: boolean;
    }
  | {
      readonly kind: "session_replaced";
      readonly nativeSessionId: string;
      readonly reason: string;
      readonly contextLost: boolean;
    }
  | {
      readonly kind: "recovery_hint";
      readonly hint: RecoveryHintKind;
      readonly retryable: boolean;
      readonly message: string;
    }
  | {
      readonly kind: "native_compacted";
      readonly summary?: string;
    }
  | {
      readonly kind: "turn_accepted";
      readonly clientRequestId: string;
    }
  /** Discard streamed text and thinking before the provider retries this turn. */
  | { readonly kind: "output_reset" }
  | {
      readonly kind: "text_delta";
      readonly text: string;
    }
  | {
      readonly kind: "thinking_delta";
      readonly text: string;
    }
  | {
      readonly kind: "tool_call";
      readonly callId: string;
      readonly tool: string;
      readonly input: unknown;
    }
  | {
      readonly kind: "tool_result";
      readonly callId: string;
      readonly tool: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly output?: string;
    }
  | {
      readonly kind: "usage";
      readonly total: TokenUsage;
      readonly last?: TokenUsage;
      /**
       * Whether `total` is a cumulative snapshot across the conversation/segment
       * (`true`) or an incremental per-turn/per-step total (`false`).
       */
      readonly cumulative?: boolean;
    }
  | {
      readonly kind: "context_window";
      readonly usedTokens: number;
      readonly maxTokens?: number;
    }
  | {
      readonly kind: "interaction_requested";
      readonly interactionId: string;
      readonly payload: InteractionRequestPayload;
    }
  | {
      readonly kind: "interaction_cancelled";
      readonly interactionId: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "turn_completed";
      readonly status: TurnTerminalStatus;
      readonly finalText?: string;
    }
  | {
      readonly kind: "error";
      readonly code?: string;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface ProviderAdapter {
  id(): string;
  capabilities(): ProviderCapabilities;
  health(): Promise<HealthStatus>;
  listModels(cwd?: string): Promise<readonly ModelInfo[]>;
  usage?(): Promise<QuotaSnapshot>;
  startSegment(config: SegmentConfig): Promise<ActiveSegment>;
  resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment>;
  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent>;
  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent>;
  resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void>;
  /**
   * Aborts only the active in-flight turn on this segment. The segment and its
   * native session stay open for subsequent turns (no seal, no re-hydration):
   * the interrupted stream should finish with a `turn_completed` of status
   * `interrupted` (or end cleanly), and the next `sendTurn` must resume the
   * same conversation. Implementations must NOT call `stopSegment` semantics
   * here. Adapters without this method fall back to sealing on interrupt.
   */
  interruptTurn?(segment: ActiveSegment): Promise<void>;
  stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void>;
}

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

const REQUIRED_PROVIDER_ADAPTER_METHODS = [
  "id",
  "capabilities",
  "health",
  "listModels",
  "startSegment",
  "resumeSegment",
  "sendTurn",
  "steerTurn",
  "resolveInteraction",
  "stopSegment",
] as const;

/** Shared contract check for both `@pitchfork/sdk`'s `defineProvider` and `ExtensionHost.registerProvider`. */
export function assertValidProviderAdapter(adapter: ProviderAdapter, context?: string): string {
  const prefix = context ? `${context}: ` : "";
  if (!adapter || typeof adapter !== "object") {
    throw new Error(`${prefix}Invalid ProviderAdapter: expected an object`);
  }
  const rec = adapter as unknown as Record<string, unknown>;
  for (const method of REQUIRED_PROVIDER_ADAPTER_METHODS) {
    if (typeof rec[method] !== "function") {
      throw new Error(`${prefix}Invalid ProviderAdapter: missing required method '${method}'`);
    }
  }
  const id = adapter.id();
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id)) {
    throw new Error(`${prefix}Invalid ProviderAdapter id '${String(id)}'`);
  }
  return id;
}

export interface ExternalSessionResolver {
  canResolve(uri: string): boolean;
  readEvents(
    uri: string,
    options?: { readonly fromSeq?: number; readonly limit?: number },
  ): Promise<readonly ThreadEvent[]>;
}
