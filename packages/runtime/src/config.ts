import {
  type AgentRepliesSettings,
  type AttentionSettings,
  DEFAULT_AGENT_REPLIES,
  DEFAULT_ATTENTION,
  DEFAULT_MAIN_CONCURRENCY,
  type MainConcurrencyMode,
  type PermissionMode,
  type ProviderUserSettings,
} from "@pitchfork/core";

export interface PitchforkRuntimeConfig {
  readonly attention: AttentionSettings;
  readonly agentReplies: AgentRepliesSettings;
  readonly mainConcurrency: MainConcurrencyMode;
  readonly defaultProvider: string;
  readonly defaultModel?: string;
  readonly providers?: Readonly<Record<string, ProviderUserSettings>>;
  readonly defaultCwd?: string;
  readonly defaultPermissionMode: PermissionMode;
  readonly mcpUrl: string;
  readonly maxDepth: number;
  readonly maxActiveThreads: number;
  readonly maxDescendantsPerTree: number;
  /** Anti-ping-pong cap on peer-to-peer messages allowed within one thread subtree. */
  readonly maxPeerMessagesPerSubtree: number;
  readonly hydrationEntryLimit: number;
  readonly hydrationCharBudget: number;
  /** Automatically wake a thread's direct supervisor (`main` or nested supervisor) when it completes or fails in the background. */
  readonly autoWakeSupervisors: boolean;
  /** Debounce window in milliseconds to batch simultaneous child completions into one supervisor wakeup. */
  readonly wakeupDebounceMs: number;
  /** Enable stall and context watchdog for non-interactive local `pi` workers. */
  readonly workerWatchdogEnabled: boolean;
  /** Consecutive output-limit truncations without progress before interrupting a local worker. */
  readonly workerMaxConsecutiveTruncations: number;
  /** Context utilization ratio (0-1) with zero commits/file changes before interrupting a local worker. */
  readonly workerContextStallRatio: number;
  /** Wall-clock stall timeout (ms) with zero forward progress before interrupting a local worker. */
  readonly workerStallTimeoutMs: number;
  /** Maximum time (ms) to wait for a provider's stopSegment() during stop/discard/shutdown. */
  readonly stopSegmentTimeoutMs: number;
}

export const DEFAULT_RUNTIME_CONFIG: Omit<PitchforkRuntimeConfig, "defaultProvider"> = {
  attention: DEFAULT_ATTENTION,
  agentReplies: DEFAULT_AGENT_REPLIES,
  mainConcurrency: DEFAULT_MAIN_CONCURRENCY,
  defaultPermissionMode: "full",
  mcpUrl: "http://127.0.0.1:4770/mcp",
  maxDepth: 6,
  maxActiveThreads: 16,
  maxDescendantsPerTree: 32,
  maxPeerMessagesPerSubtree: 20,
  hydrationEntryLimit: 40,
  hydrationCharBudget: 48_000,
  autoWakeSupervisors: true,
  wakeupDebounceMs: 150,
  workerWatchdogEnabled: true,
  workerMaxConsecutiveTruncations: 2,
  workerContextStallRatio: 0.8,
  workerStallTimeoutMs: 15 * 60 * 1000,
  stopSegmentTimeoutMs: 3_000,
};

export function resolveRuntimeConfig(
  overrides: Partial<Omit<PitchforkRuntimeConfig, "attention" | "agentReplies">> & {
    readonly attention?: Partial<AttentionSettings>;
    readonly agentReplies?: Partial<AgentRepliesSettings>;
    readonly defaultProvider: string;
  },
): PitchforkRuntimeConfig {
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    ...overrides,
    attention: { ...DEFAULT_ATTENTION, ...overrides.attention },
    agentReplies: { ...DEFAULT_AGENT_REPLIES, ...overrides.agentReplies },
  };
}
