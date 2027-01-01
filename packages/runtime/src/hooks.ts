import type {
  ArtifactRef,
  ExecutionOptions,
  HumanOverrideRecord,
  OwnerId,
  ThreadId,
  ThreadRecord,
  ThreadRole,
  VerificationRecord,
} from "@pitchfork/core";
import type { ThreadTokenClaims } from "./tokens.js";

export type TurnErrorCategory = "rate_limit" | "transient" | "auth" | "fatal" | "unknown";

export type WorkspaceMode = "shared" | "worktree" | "private";

export interface TurnBeforeDispatchContext {
  readonly ownerId: OwnerId;
  readonly role: ThreadRole;
  readonly provider: string;
  readonly model?: string;
  readonly host: string;
  readonly prompt: string;
  readonly attemptNumber: number;
  readonly isRetry: boolean;
  readonly isWakeup: boolean;
  readonly activeTurnCount: number;
}

export type TurnBeforeDispatchDecision =
  | { readonly action: "proceed"; readonly options?: ExecutionOptions }
  | { readonly action: "wait"; readonly reason: string; readonly recheckAt?: number }
  | { readonly action: "reject"; readonly message: string };

export interface TurnAfterFinishContext {
  readonly ownerId: OwnerId;
  readonly role: ThreadRole;
  readonly provider: string;
  readonly model?: string;
  readonly host: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly error?: string;
  readonly errorCategory?: TurnErrorCategory;
  readonly prompt: string;
  readonly attemptNumber: number;
}

export type TurnAfterFinishDecision =
  | { readonly action: "none" }
  | {
      readonly action: "retry";
      readonly delayMs?: number;
      readonly sendAt?: number;
      readonly reason: string;
      readonly provider?: string;
      readonly model?: string;
      readonly envVars?: Readonly<Record<string, string>>;
    };

export interface ThreadBeforeForkContext {
  readonly threadId: ThreadId;
  readonly parentId: OwnerId;
  readonly role: ThreadRole;
  readonly interactive?: boolean;
  readonly title: string;
  readonly goal: string;
  readonly topicId?: string;
  readonly wikiPaths: readonly string[];
  readonly cwd?: string;
  readonly workspace?: WorkspaceMode;
  readonly host: string;
  readonly provider: string;
  readonly model?: string;
  readonly requestedHost?: string;
  readonly requestedProvider?: string;
  readonly requestedModel?: string;
  readonly envVars?: Readonly<Record<string, string>>;
}

export interface ThreadForkOverrides {
  readonly provider?: string;
  readonly model?: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly workspace?: WorkspaceMode;
  readonly envVars?: Readonly<Record<string, string>>;
}

export type ThreadBeforeForkDecision =
  | { readonly action: "proceed"; readonly overrides?: ThreadForkOverrides }
  | { readonly action: "reject"; readonly message: string };

export interface ThreadBeforeLandContext {
  readonly thread: ThreadRecord;
  readonly summary: string;
  readonly verification?: VerificationRecord;
  readonly artifacts: readonly ArtifactRef[];
  readonly baseTree?: string;
  readonly candidateTree?: string;
  readonly diffText?: string;
  readonly reviewerVerified?: boolean;
  readonly humanOverride?: HumanOverrideRecord;
  readonly merge?: "none" | "ff-only" | "squash";
}

export type ThreadBeforeLandDecision =
  | { readonly action: "proceed"; readonly artifacts?: readonly ArtifactRef[] }
  | { readonly action: "reject"; readonly message: string };

export interface ThreadAfterSealContext {
  readonly thread: ThreadRecord;
  readonly outcome: "landed" | "discarded";
  readonly reason?: string;
}

export interface HydrationExtendContext {
  readonly ownerId: OwnerId;
  readonly role: ThreadRole;
  readonly thread?: ThreadRecord;
  readonly wikiPaths: readonly string[];
  readonly cwd?: string;
}

export interface HydrationExtendResult {
  /** Static sections appended to `systemInstructions` (must remain cache-stable). */
  readonly sections?: readonly string[];
  /** Volatile per-segment sections placed in `hydrationInput.extraSections` (outside static `systemInstructions`) to preserve prompt KV caches. */
  readonly hydrationSections?: readonly string[];
  readonly envVars?: Readonly<Record<string, string>>;
  /** Additional local Agent Skills root directories to include in `SegmentConfig.skillDirs`. */
  readonly skillDirs?: readonly string[];
}

export interface ToolBeforeCallContext {
  readonly claims: ThreadTokenClaims;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

export type ToolBeforeCallDecision =
  | { readonly action: "proceed"; readonly args?: Record<string, unknown> }
  | { readonly action: "reject"; readonly message: string };

export interface HookSignatures {
  "turn.before_dispatch": {
    readonly context: TurnBeforeDispatchContext;
    readonly decision: TurnBeforeDispatchDecision | void;
  };
  "turn.after_finish": {
    readonly context: TurnAfterFinishContext;
    readonly decision: TurnAfterFinishDecision | void;
  };
  "thread.before_fork": {
    readonly context: ThreadBeforeForkContext;
    readonly decision: ThreadBeforeForkDecision | void;
  };
  "thread.before_land": {
    readonly context: ThreadBeforeLandContext;
    readonly decision: ThreadBeforeLandDecision | void;
  };
  "thread.after_seal": {
    readonly context: ThreadAfterSealContext;
    readonly decision: void;
  };
  "hydration.extend": {
    readonly context: HydrationExtendContext;
    readonly decision: HydrationExtendResult | void;
  };
  "tool.before_call": {
    readonly context: ToolBeforeCallContext;
    readonly decision: ToolBeforeCallDecision | void;
  };
}

export type HookName = keyof HookSignatures;

export type HookHandler<K extends HookName> = (
  context: HookSignatures[K]["context"],
) => HookSignatures[K]["decision"] | Promise<HookSignatures[K]["decision"]>;

export interface QueuedTurnSnapshot {
  readonly id: string;
  readonly ownerId: OwnerId;
  readonly provider: string;
  readonly model?: string;
  readonly reason: string;
  readonly waitingOn: string;
  readonly queuedAt: string;
  readonly recheckAt?: string;
}

export interface RegisteredHook<K extends HookName = HookName> {
  readonly owner: string;
  readonly hook: K;
  readonly handler: HookHandler<K>;
}

const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

export function classifyTurnError(message?: string): TurnErrorCategory {
  if (!message) return "unknown";
  const lower = message.toLowerCase();
  if (
    /\b429\b/.test(lower) ||
    /rate[\s_-]?limit|too many requests|quota|usage limit|capacity|try again at|resets? (in|at)/i.test(
      lower,
    )
  ) {
    return "rate_limit";
  }
  if (
    /\b(500|502|503|504|529)\b/.test(lower) ||
    /overloaded|temporarily unavailable|econnreset|etimedout|econnrefused|epipe|socket hang up|network error|fetch failed|bad gateway|service unavailable|gateway timeout/i.test(
      lower,
    )
  ) {
    return "transient";
  }
  if (
    /\b(401|403)\b/.test(lower) ||
    /unauthorized|invalid api key|authentication|auth required|forbidden|expired token/i.test(lower)
  ) {
    return "auth";
  }
  return "unknown";
}

export async function runWithTimeout<T>(
  promise: Promise<T> | T,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!(promise instanceof Promise)) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Hook timed out after ${timeoutMs}ms (${label})`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class HookRegistry {
  readonly #hooks = new Map<HookName, RegisteredHook[]>();
  readonly #timeoutMs: number;

  constructor(timeoutMs = DEFAULT_HOOK_TIMEOUT_MS) {
    this.#timeoutMs = timeoutMs;
  }

  register<K extends HookName>(hook: K, handler: HookHandler<K>, owner = "core"): () => void {
    let list = this.#hooks.get(hook);
    if (!list) {
      list = [];
      this.#hooks.set(hook, list);
    }
    const entry: RegisteredHook<K> = { owner, hook, handler };
    list.push(entry as unknown as RegisteredHook);
    return () => {
      const current = this.#hooks.get(hook);
      if (!current) return;
      const idx = current.indexOf(entry as unknown as RegisteredHook);
      if (idx >= 0) current.splice(idx, 1);
    };
  }

  has(hook: HookName): boolean {
    const list = this.#hooks.get(hook);
    return list !== undefined && list.length > 0;
  }

  entries<K extends HookName>(hook: K): readonly RegisteredHook<K>[] {
    const list = this.#hooks.get(hook);
    return list ? ([...list] as unknown as RegisteredHook<K>[]) : [];
  }

  timeoutMs(): number {
    return this.#timeoutMs;
  }
}
