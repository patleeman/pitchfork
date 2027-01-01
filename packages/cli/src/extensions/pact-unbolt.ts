import crypto from "node:crypto";
import type { NewInboxItem } from "@pitchfork/core";

export const DEFAULT_UNBOLT_THRESHOLD = 3;
export const UNBOLT_INBOX_SOURCE_KIND = "supervisor";
export const UNBOLT_INBOX_GROUP_KEY = "pact:unbolt";
export const UNBOLT_INBOX_PRIORITY = 30;
/** Extra consecutive clean approvals required before re-offering a dismissed/resolved card. */
export const UNBOLT_REPROPOSE_DELTA = 5;

export interface PactUnboltProposal {
  readonly scope: string;
  readonly askRuleId: string;
  readonly action: string;
  readonly actorTier: string;
  readonly cleanReps: number;
  readonly suggestedRule: string;
  readonly summary: string;
}

export interface PactReceiptForUnbolt {
  readonly receiptId: string;
  readonly ts: string;
  readonly scope: string;
  readonly actorId: string;
  readonly actorTier?: string;
  readonly actionName: string;
  readonly effect: string;
  readonly posture: string;
  readonly target: Readonly<Record<string, unknown>>;
  readonly matchedRuleIds: readonly string[];
  readonly matchedRules?: readonly {
    readonly ruleId?: string;
    readonly scope?: string;
    readonly effect?: string;
    readonly actionPattern?: string;
    readonly sticky?: boolean;
  }[];
  readonly relaxedAskIds?: readonly string[];
  readonly humanOutcome?: string;
  readonly sticky?: boolean;
}

export interface PactUnboltCandidateLike {
  readonly scope?: unknown;
  readonly askRuleId?: unknown;
  readonly ruleId?: unknown;
  readonly action?: unknown;
  readonly actionPat?: unknown;
  readonly actionPattern?: unknown;
  readonly actorTier?: unknown;
  readonly tier?: unknown;
  readonly cleanReps?: unknown;
  readonly consecutiveApprovals?: unknown;
  readonly cleanRuns?: unknown;
  readonly approvals?: unknown;
  readonly eligible?: unknown;
  readonly suggestedRule?: unknown;
  readonly draftRule?: unknown;
  readonly proposalSnippet?: unknown;
  readonly summary?: unknown;
  readonly effect?: unknown;
  readonly sticky?: unknown;
}

export interface ExistingUnboltInboxItem {
  readonly status: string;
  readonly sourceVersion?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface PactUnboltInboxBridge {
  findExisting(sourceKind: string, sourceId: string): ExistingUnboltInboxItem | null | undefined;
  enqueue(item: NewInboxItem): void;
  onChanged?(): void;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function sanitizeKeySegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : "default";
}

function isDisallowedEffect(effect: unknown): boolean {
  if (typeof effect !== "string") return false;
  const lower = effect.trim().toLowerCase();
  return lower === "forbid" || lower === "require" || lower === "require_failed";
}

function isDisallowedRuleId(ruleId: string): boolean {
  const lower = ruleId.toLowerCase();
  return lower.startsWith("forbid-") || lower.startsWith("require-");
}

function isUnsafeActionPattern(action: string): boolean {
  return action.length === 0 || action.includes("*");
}

export function unboltProposalKey(
  proposal: Pick<PactUnboltProposal, "scope" | "askRuleId" | "actorTier">,
): string {
  return `${proposal.scope}\0${proposal.askRuleId}\0${proposal.actorTier}`;
}

export function buildUnboltInboxSourceId(
  proposal: Pick<PactUnboltProposal, "scope" | "askRuleId" | "actorTier">,
): string {
  const hash = crypto
    .createHash("sha256")
    .update(unboltProposalKey(proposal))
    .digest("hex")
    .slice(0, 12);
  const scope = sanitizeKeySegment(proposal.scope);
  const rule = sanitizeKeySegment(proposal.askRuleId);
  const tier = sanitizeKeySegment(proposal.actorTier);
  return `main/pact:unbolt:${scope}:${rule}:${tier}:${hash}`;
}

export function formatUnboltRelaxRule(params: {
  readonly askRuleId: string;
  readonly action: string;
  readonly actorTier: string;
  readonly cleanReps: number;
  readonly scope: string;
}): string {
  const relaxId = `relax-${params.askRuleId}`;
  const tierClause =
    params.actorTier && params.actorTier !== "unknown"
      ? `\n  when actor.tier >= ${params.actorTier}`
      : "";
  const reason = `${params.cleanReps} consecutive clean approvals in ${params.scope}`;
  return `allow ${JSON.stringify(relaxId)} ${params.action}${tierClause}\n  relaxes ${JSON.stringify(params.askRuleId)}\n  because ${JSON.stringify(reason)}`;
}

export function formatUnboltSummary(params: {
  readonly scope: string;
  readonly askRuleId: string;
  readonly action: string;
  readonly actorTier: string;
  readonly cleanReps: number;
}): string {
  const tierLabel =
    params.actorTier && params.actorTier !== "unknown" ? ` at tier ${params.actorTier}` : "";
  return `${params.action} (${params.askRuleId}) in ${params.scope} has ${params.cleanReps} clean approvals${tierLabel} and is ready to unbolt.`;
}

function normalizeCandidate(raw: unknown, threshold: number): PactUnboltProposal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as PactUnboltCandidateLike;
  if (item.sticky === true) return null;
  if (item.eligible === false) return null;
  if (isDisallowedEffect(item.effect)) return null;

  const scope = nonEmptyString(item.scope);
  const askRuleId = nonEmptyString(item.askRuleId) ?? nonEmptyString(item.ruleId);
  const action =
    nonEmptyString(item.action) ??
    nonEmptyString(item.actionPat) ??
    nonEmptyString(item.actionPattern);
  if (!scope || !askRuleId || !action) return null;
  if (isDisallowedRuleId(askRuleId) || isUnsafeActionPattern(action)) return null;

  const actorTier = nonEmptyString(item.actorTier) ?? nonEmptyString(item.tier) ?? "unknown";
  const cleanReps =
    finiteNonNegativeInt(item.cleanReps) ??
    finiteNonNegativeInt(item.consecutiveApprovals) ??
    finiteNonNegativeInt(item.cleanRuns) ??
    finiteNonNegativeInt(item.approvals);
  if (cleanReps === undefined || cleanReps < threshold) return null;

  const suggestedRule =
    nonEmptyString(item.suggestedRule) ??
    nonEmptyString(item.draftRule) ??
    nonEmptyString(item.proposalSnippet) ??
    formatUnboltRelaxRule({ askRuleId, action, actorTier, cleanReps, scope });
  const summary =
    nonEmptyString(item.summary) ??
    formatUnboltSummary({ scope, askRuleId, action, actorTier, cleanReps });

  return {
    scope,
    askRuleId,
    action,
    actorTier,
    cleanReps,
    suggestedRule,
    summary,
  };
}

/**
 * Normalizes an optional Pact trust-proposals result while enforcing safety
 * filters (never emit forbid, require, sticky ask, or wildcard candidates).
 */
export function normalizePactUnboltProposals(
  raw: unknown,
  threshold = DEFAULT_UNBOLT_THRESHOLD,
): PactUnboltProposal[] {
  if (!Array.isArray(raw)) return [];
  const deduped = new Map<string, PactUnboltProposal>();
  for (const entry of raw) {
    const normalized = normalizeCandidate(entry, threshold);
    if (!normalized) continue;
    const key = unboltProposalKey(normalized);
    const prev = deduped.get(key);
    if (!prev || normalized.cleanReps > prev.cleanReps) {
      deduped.set(key, normalized);
    }
  }
  return sortProposals([...deduped.values()]);
}

function sortProposals(proposals: PactUnboltProposal[]): PactUnboltProposal[] {
  return proposals.sort((a, b) => {
    if (b.cleanReps !== a.cleanReps) return b.cleanReps - a.cleanReps;
    if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
    if (a.askRuleId !== b.askRuleId) return a.askRuleId.localeCompare(b.askRuleId);
    return a.actorTier.localeCompare(b.actorTier);
  });
}

function compareReceiptsChronologically(
  a: { readonly receipt: PactReceiptForUnbolt; readonly index: number },
  b: { readonly receipt: PactReceiptForUnbolt; readonly index: number },
): number {
  const aMs = Date.parse(a.receipt.ts);
  const bMs = Date.parse(b.receipt.ts);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  if (a.receipt.ts !== b.receipt.ts) return a.receipt.ts < b.receipt.ts ? -1 : 1;
  return a.index - b.index;
}

interface StreakBucket {
  readonly scope: string;
  readonly askRuleId: string;
  readonly action: string;
  readonly actorTier: string;
  cleanReps: number;
  sticky: boolean;
  alreadyRelaxed: boolean;
}

/**
 * Fallback computation when an older Pact build does not export trust proposals.
 * Only non-sticky `ask` receipts with recorded `humanOutcome === "approved"`
 * advance the trailing streak; any `rejected` or `undone` outcome resets it.
 */
export function computeUnboltProposalsFromReceipts(
  receipts: readonly PactReceiptForUnbolt[],
  threshold = DEFAULT_UNBOLT_THRESHOLD,
): PactUnboltProposal[] {
  const indexed = receipts.map((receipt, index) => ({ receipt, index }));
  indexed.sort(compareReceiptsChronologically);

  const buckets = new Map<string, StreakBucket>();
  for (const { receipt } of indexed) {
    if (Array.isArray(receipt.relaxedAskIds)) {
      for (const relaxedId of receipt.relaxedAskIds) {
        const tier = nonEmptyString(receipt.actorTier) ?? "unknown";
        const key = `${receipt.scope}\0${relaxedId}\0${tier}`;
        const existing = buckets.get(key);
        if (existing) existing.alreadyRelaxed = true;
      }
    }

    if (receipt.effect !== "ask") continue;
    if (isDisallowedEffect(receipt.posture)) continue;

    const actorTier = nonEmptyString(receipt.actorTier) ?? "unknown";
    const matchedRules = receipt.matchedRules;
    const targets: Array<{
      readonly scope: string;
      readonly askRuleId: string;
      readonly action: string;
      readonly sticky: boolean;
    }> = [];

    if (Array.isArray(matchedRules) && matchedRules.length > 0) {
      for (const rule of matchedRules) {
        if (isDisallowedEffect(rule.effect)) continue;
        if (rule.effect !== undefined && rule.effect !== "ask") continue;
        const ruleId = nonEmptyString(rule.ruleId);
        if (!ruleId || isDisallowedRuleId(ruleId)) continue;
        const rawPat = nonEmptyString(rule.actionPattern);
        const action =
          rawPat && !isUnsafeActionPattern(rawPat) ? rawPat : nonEmptyString(receipt.actionName);
        if (!action || isUnsafeActionPattern(action)) continue;
        targets.push({
          scope: nonEmptyString(rule.scope) ?? receipt.scope,
          askRuleId: ruleId,
          action,
          sticky: receipt.sticky === true || rule.sticky === true,
        });
      }
    } else {
      const action = nonEmptyString(receipt.actionName);
      if (!action || isUnsafeActionPattern(action)) continue;
      for (const rawId of receipt.matchedRuleIds) {
        const ruleId = nonEmptyString(rawId);
        if (!ruleId || isDisallowedRuleId(ruleId)) continue;
        targets.push({
          scope: receipt.scope,
          askRuleId: ruleId,
          action,
          sticky: receipt.sticky === true,
        });
      }
    }

    for (const target of targets) {
      const key = `${target.scope}\0${target.askRuleId}\0${actorTier}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          scope: target.scope,
          askRuleId: target.askRuleId,
          action: target.action,
          actorTier,
          cleanReps: 0,
          sticky: false,
          alreadyRelaxed: false,
        };
        buckets.set(key, bucket);
      }
      if (target.sticky) {
        bucket.sticky = true;
        bucket.cleanReps = 0;
        continue;
      }
      if (receipt.humanOutcome === "rejected" || receipt.humanOutcome === "undone") {
        bucket.cleanReps = 0;
      } else if (receipt.humanOutcome === "approved") {
        bucket.cleanReps += 1;
      }
    }
  }

  const proposals: PactUnboltProposal[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.sticky || bucket.alreadyRelaxed) continue;
    if (bucket.cleanReps < threshold) continue;
    proposals.push({
      scope: bucket.scope,
      askRuleId: bucket.askRuleId,
      action: bucket.action,
      actorTier: bucket.actorTier,
      cleanReps: bucket.cleanReps,
      suggestedRule: formatUnboltRelaxRule(bucket),
      summary: formatUnboltSummary(bucket),
    });
  }
  return sortProposals(proposals);
}

export function buildUnboltInboxItem(
  proposal: PactUnboltProposal,
  sourceVersion = "1",
): NewInboxItem {
  const sourceId = buildUnboltInboxSourceId(proposal);
  const tierLine =
    proposal.actorTier && proposal.actorTier !== "unknown"
      ? `Actor tier: ${proposal.actorTier}`
      : "Actor tier: any";
  const body = [
    proposal.summary,
    "",
    `Scope: ${proposal.scope} · Rule: ${proposal.askRuleId} · ${tierLine}`,
    "",
    "Suggested permanent relaxation:",
    "```pact",
    proposal.suggestedRule,
    "```",
  ].join("\n");

  return {
    ownerId: "main",
    sourceKind: UNBOLT_INBOX_SOURCE_KIND,
    sourceId,
    sourceVersion,
    groupKey: UNBOLT_INBOX_GROUP_KEY,
    priority: UNBOLT_INBOX_PRIORITY,
    wakeTier: "batched",
    title: `Unbolt Graduation: ${proposal.askRuleId}`,
    body,
    payload: {
      kind: "pact_unbolt_proposal",
      scope: proposal.scope,
      askRuleId: proposal.askRuleId,
      action: proposal.action,
      actorTier: proposal.actorTier,
      cleanReps: proposal.cleanReps,
      suggestedRule: proposal.suggestedRule,
      summary: proposal.summary,
    },
  };
}

/**
 * Decides whether to enqueue an Unbolt Graduation Inbox card for a proposal.
 * Active cards (`queued`/`presented`/`snoozed`) are never duplicated.
 * Dismissed/resolved cards stay quiet until the clean-rep streak advances
 * meaningfully (`UNBOLT_REPROPOSE_DELTA`), avoiding notification spam.
 */
export function resolveUnboltInboxAction(
  proposal: PactUnboltProposal,
  existing: ExistingUnboltInboxItem | null | undefined,
): { readonly enqueue: true; readonly sourceVersion: string } | { readonly enqueue: false } {
  if (!existing) {
    return { enqueue: true, sourceVersion: "1" };
  }
  if (
    existing.status === "queued" ||
    existing.status === "presented" ||
    existing.status === "snoozed"
  ) {
    return { enqueue: false };
  }
  if (existing.status === "dismissed" || existing.status === "resolved") {
    const prevReps = finiteNonNegativeInt(existing.payload?.["cleanReps"]);
    if (prevReps !== undefined && proposal.cleanReps >= prevReps + UNBOLT_REPROPOSE_DELTA) {
      return { enqueue: true, sourceVersion: `reps:${proposal.cleanReps}` };
    }
    return { enqueue: false };
  }
  return { enqueue: false };
}
