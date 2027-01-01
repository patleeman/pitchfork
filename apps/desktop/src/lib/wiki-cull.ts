import {
  type ApprovalRecord,
  isStrictAskHumanQuestion,
  type NormalizedRequest,
  type WikiCullBatch,
  type WikiCullProposal,
} from "./types";

const CULL_BATCH_ID_EXACT_RE = /^cull_[A-Za-z0-9]{10,}$/;
const LEGACY_CULL_QUESTION_RE = /^Wiki cull audit ready for review \((cull_[A-Za-z0-9]{10,})\):/;

/** Strips raw internal cull batch IDs from legacy human-readable strings. */
export function stripCullBatchIds(text: string): string {
  return text
    .replace(/\s*\(\s*cull_[A-Za-z0-9]{10,}\s*\)\s*/g, " ")
    .replace(/\bcull_[A-Za-z0-9]{10,}\b/g, "")
    .replace(/\s+:/g, ":")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export interface WikiCullActionCopy {
  readonly deleteCount: number;
  readonly followUpCount: number;
  readonly primaryLabel: string;
  readonly confirmLabel: string;
  readonly helperNote: string;
  readonly isDestructive: boolean;
}

function formatFollowUpKindLabel(proposals: readonly Pick<WikiCullProposal, "action">[]): string {
  let hasTrimOrMerge = false;
  let hasPromote = false;
  for (const p of proposals) {
    if (p.action === "promote") hasPromote = true;
    else if (p.action === "trim" || p.action === "merge") hasTrimOrMerge = true;
  }
  if (hasTrimOrMerge && hasPromote) return "trim/merge/promote";
  if (hasPromote) return "promote";
  if (hasTrimOrMerge) return "trim/merge";
  return "follow-up";
}

/** Returns accurate button copy and helper text so trim/merge/promote items are never mislabeled as deleted. */
export function describeWikiCullActions(
  proposals: readonly Pick<WikiCullProposal, "action">[],
): WikiCullActionCopy {
  const deleteCount = proposals.filter((p) => p.action === "delete").length;
  const followUpCount = proposals.length - deleteCount;
  const delWord = deleteCount === 1 ? "page" : "pages";
  const fuWord = followUpCount === 1 ? "suggestion" : "suggestions";
  const kindLabel = formatFollowUpKindLabel(proposals);

  if (deleteCount > 0 && followUpCount > 0) {
    const stayVerb = followUpCount === 1 ? "stays" : "stay";
    return {
      deleteCount,
      followUpCount,
      primaryLabel: `Apply deletions (${deleteCount})`,
      confirmLabel: `Confirm delete (${deleteCount})`,
      helperNote: `Deletes ${deleteCount} ${delWord}; ${followUpCount} ${kindLabel} ${fuWord} ${stayVerb} listed for manual follow-up.`,
      isDestructive: true,
    };
  }
  if (deleteCount > 0) {
    return {
      deleteCount,
      followUpCount,
      primaryLabel: `Apply deletions (${deleteCount})`,
      confirmLabel: `Confirm delete (${deleteCount})`,
      helperNote: `Deletes ${deleteCount} ${delWord} after confirmation.`,
      isDestructive: true,
    };
  }
  return {
    deleteCount,
    followUpCount,
    primaryLabel: "Mark reviewed",
    confirmLabel: "Mark reviewed",
    helperNote:
      followUpCount > 0
        ? `No automatic deletions — ${followUpCount} ${kindLabel} ${fuWord} ${followUpCount === 1 ? "needs" : "need"} manual follow-up.`
        : "No automatic deletions in this batch.",
    isDestructive: false,
  };
}

export interface ResolvedWikiCullApproval {
  readonly batchId: string;
  readonly summary: string;
  readonly proposals: readonly WikiCullProposal[];
  readonly status: WikiCullBatch["status"] | "pending_review";
  readonly hasLiveBatch: boolean;
  readonly actionCopy: WikiCullActionCopy;
}

function validateCullWikiPath(
  rawPath: unknown,
  opts?: { readonly allowRoot?: boolean },
): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("//")) return null;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (!normalized.endsWith(".md")) return null;
  if (normalized === "/root.md" && !opts?.allowRoot) return null;
  const parts = normalized.slice(1).split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return normalized;
}

function parseEmbeddedProposals(raw: unknown): WikiCullProposal[] {
  if (!Array.isArray(raw)) return [];
  const out: WikiCullProposal[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.path !== "string" ||
      typeof p.action !== "string" ||
      typeof p.reason !== "string" ||
      (p.targetPath !== undefined && typeof p.targetPath !== "string")
    ) {
      continue;
    }
    const rawPath = p.path.trim();
    const action = p.action;
    const reason = p.reason.trim();
    const rawTarget = typeof p.targetPath === "string" ? p.targetPath.trim() : undefined;
    if (
      !rawPath ||
      !reason ||
      (action !== "delete" && action !== "merge" && action !== "trim" && action !== "promote") ||
      (p.targetPath !== undefined && !rawTarget) ||
      (action === "promote" && rawTarget === undefined)
    ) {
      continue;
    }
    const normalizedPath = validateCullWikiPath(rawPath, { allowRoot: action === "trim" });
    if (!normalizedPath) continue;
    let targetPath: string | undefined;
    if (rawTarget !== undefined) {
      const normalizedTarget = validateCullWikiPath(rawTarget, {
        allowRoot: action === "merge" || action === "promote",
      });
      if (!normalizedTarget || normalizedTarget === normalizedPath) continue;
      targetPath = normalizedTarget;
    }
    out.push({
      path: normalizedPath,
      action,
      reason: stripCullBatchIds(reason),
      ...(targetPath ? { targetPath } : {}),
    });
  }
  return out;
}

function cleanLegacyCullSummary(raw: string): string {
  const withoutId = stripCullBatchIds(raw)
    .replace(/^Wiki cull audit ready for review:\s*/i, "")
    .replace(
      /\s*\(\d+\s*proposal\(s\)\)\.\s*Review and apply or dismiss before any file is deleted\.?\s*$/i,
      "",
    )
    .trim();
  return withoutId || "Review suggested wiki cleanups before making changes.";
}

/**
 * Strictly extracts a cull batch ID from a genuine `ask_human` `user_question` approval
 * carrying structured `wiki_cull_review` metadata or the exact legacy
 * `Wiki cull audit ready for review (cull_...):` prefix.
 */
export function extractCullBatchIdFromApproval(
  approval: Pick<ApprovalRecord, "source" | "request"> | undefined,
): string | null {
  if (!isStrictAskHumanQuestion(approval)) return null;
  const req = approval!.request ?? {};
  const meta =
    req.metadata && typeof req.metadata === "object" && !Array.isArray(req.metadata)
      ? (req.metadata as Record<string, unknown>)
      : undefined;
  if (meta?.kind === "wiki_cull_review") {
    const metaId = typeof meta.cullBatchId === "string" ? meta.cullBatchId.trim() : "";
    if (CULL_BATCH_ID_EXACT_RE.test(metaId)) return metaId;
  }
  const question = typeof req.question === "string" ? req.question.trim() : "";
  const match = LEGACY_CULL_QUESTION_RE.exec(question);
  if (match?.[1]) return match[1];
  return null;
}

/**
 * Resolves a Wiki Cull review card from a raw `ApprovalRecord`.
 * Strictly requires original `source === "ask_human"` AND `request.kind === "user_question"`.
 */
export function resolveWikiCullApproval(
  approval: Pick<ApprovalRecord, "source" | "request"> | undefined,
  req: Extract<NormalizedRequest, { kind: "question" }>,
  fallbackSummary: string,
  batches: readonly WikiCullBatch[],
): ResolvedWikiCullApproval | null {
  if (!isStrictAskHumanQuestion(approval)) return null;
  const meta = req.metadata;
  const batchId = extractCullBatchIdFromApproval(approval);
  const isStructured = meta?.kind === "wiki_cull_review";
  if (!batchId && !isStructured) return null;

  const liveBatch = batchId ? batches.find((b) => b.id === batchId) : undefined;
  const embeddedProposals = parseEmbeddedProposals(meta?.proposals);
  const sourceProposals =
    liveBatch && liveBatch.proposals.length > 0 ? liveBatch.proposals : embeddedProposals;
  const proposals = sourceProposals.map((p) => ({ ...p, reason: stripCullBatchIds(p.reason) }));
  const rawSummary =
    (liveBatch?.summary && liveBatch.summary.trim()) ||
    (typeof meta?.summary === "string" && meta.summary.trim()) ||
    cleanLegacyCullSummary(req.question || fallbackSummary);
  const summary = stripCullBatchIds(rawSummary);

  return {
    batchId: batchId ?? "",
    summary,
    proposals,
    status: liveBatch?.status ?? "pending_review",
    hasLiveBatch: Boolean(liveBatch && liveBatch.status === "pending_review"),
    actionCopy: describeWikiCullActions(proposals),
  };
}

/** Formats a wiki path as a clean human-readable label (never exposing raw `.md` suffixes). */
export function formatShortWikiName(wikiPath: string): string {
  const clean = wikiPath.replace(/^\/+/, "").replace(/\.md$/i, "");
  if (!clean || clean === "root") return "Operating Root";
  const parts = clean.split("/").filter(Boolean);
  const leaf = parts[parts.length - 1] ?? clean;
  const pretty = (seg: string) =>
    seg
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  if (leaf === "index" && parts.length >= 2) {
    return pretty(parts[parts.length - 2]!);
  }
  if (parts.length >= 2) {
    return `${pretty(parts[parts.length - 2]!)} / ${pretty(leaf)}`;
  }
  return pretty(leaf);
}
