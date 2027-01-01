import { isThreadId } from "./ids.js";
import type { HumanOverrideRecord, VerificationRecord } from "./ledger.js";

const GIT_TREE_SHA_RE = /^[0-9a-f]{40,64}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid verification object");
  }
  return value as Record<string, unknown>;
}

function optionalText(key: string, value: unknown): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  throw new Error(`Invalid verification field: ${key}`);
}

function requiredTrimmedText(key: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid human override field: ${key}`);
  }
  return value.trim();
}

/**
 * Validates an out-of-band human override record supplied by a trusted human
 * interface (never accepted from agent-facing MCP verification payloads).
 */
export function parseHumanOverride(raw: unknown): HumanOverrideRecord | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid human override object");
  }
  const fields = raw as Record<string, unknown>;
  const revision = requiredTrimmedText("revision", fields["revision"]);
  const action = requiredTrimmedText("action", fields["action"]);
  const reason = requiredTrimmedText("reason", fields["reason"]);
  const actor = requiredTrimmedText("actor", fields["actor"]);
  const recordedAt =
    fields["recordedAt"] !== undefined
      ? requiredTrimmedText("recordedAt", fields["recordedAt"])
      : new Date().toISOString();
  if (Number.isNaN(Date.parse(recordedAt))) {
    throw new Error("Invalid human override field: recordedAt");
  }
  let expiresAt: string | undefined;
  if (fields["expiresAt"] !== undefined) {
    expiresAt = requiredTrimmedText("expiresAt", fields["expiresAt"]);
    if (Number.isNaN(Date.parse(expiresAt))) {
      throw new Error("Invalid human override field: expiresAt");
    }
  }
  return {
    revision,
    action,
    reason,
    actor,
    recordedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

// MCP allows omitted arrays. Validate every supplied item before recording proof.
export function parseVerification(raw: unknown): VerificationRecord | undefined {
  if (raw === undefined) return undefined;
  const { checks = [], wikiPaths = [], reviewerThreadId, ...fields } = object(raw);
  if (fields["waivedByHuman"] !== undefined) {
    throw new Error(
      "Agent-supplied waivedByHuman is no longer supported; use an out-of-band human override.",
    );
  }
  if (fields["humanOverride"] !== undefined) {
    throw new Error("humanOverride must be supplied out-of-band, not inside verification.");
  }
  if (
    !Array.isArray(checks) ||
    !Array.isArray(wikiPaths) ||
    !Array.from(wikiPaths).every((path) => typeof path === "string")
  ) {
    throw new Error("Invalid verification checks or wikiPaths");
  }
  if (
    reviewerThreadId !== undefined &&
    (typeof reviewerThreadId !== "string" || !isThreadId(reviewerThreadId))
  ) {
    throw new Error("Invalid reviewerThreadId in verification");
  }
  const reviewedThreadId = fields["reviewedThreadId"];
  if (
    reviewedThreadId !== undefined &&
    (typeof reviewedThreadId !== "string" || !isThreadId(reviewedThreadId))
  ) {
    throw new Error("Invalid reviewedThreadId in verification");
  }
  const reviewedRevision = optionalText("reviewedRevision", fields["reviewedRevision"]);
  if (
    (reviewedThreadId === undefined) !== (reviewedRevision === undefined) ||
    reviewedRevision?.trim() === ""
  ) {
    throw new Error("Provide reviewedThreadId and reviewedRevision together in verification");
  }
  const reviewedBaseTree = optionalText("reviewedBaseTree", fields["reviewedBaseTree"])?.trim();
  const reviewedTree = optionalText("reviewedTree", fields["reviewedTree"])?.trim();
  if ((reviewedBaseTree === undefined) !== (reviewedTree === undefined)) {
    throw new Error("Provide reviewedBaseTree and reviewedTree together in verification");
  }
  if (reviewedBaseTree !== undefined && !GIT_TREE_SHA_RE.test(reviewedBaseTree)) {
    throw new Error("Invalid verification field: reviewedBaseTree");
  }
  if (reviewedTree !== undefined && !GIT_TREE_SHA_RE.test(reviewedTree)) {
    throw new Error("Invalid verification field: reviewedTree");
  }
  if (reviewedBaseTree !== undefined && reviewedThreadId === undefined) {
    throw new Error("Provide reviewedThreadId and reviewedRevision with reviewed tree SHAs");
  }
  const notes = optionalText("notes", fields["notes"]);
  return {
    checks: Array.from(checks, (item) => {
      const { name, passed, ...metadata } = object(item);
      if (typeof name !== "string" || !name.trim() || typeof passed !== "boolean") {
        throw new Error("Invalid verification check");
      }
      const detail = optionalText("detail", metadata["detail"]);
      const outputRef = optionalText("outputRef", metadata["outputRef"]);
      return {
        name,
        passed,
        ...(detail !== undefined ? { detail } : {}),
        ...(outputRef !== undefined ? { outputRef } : {}),
      };
    }),
    wikiPaths: [...wikiPaths],
    ...(reviewedThreadId !== undefined ? { reviewedThreadId } : {}),
    ...(reviewedRevision !== undefined ? { reviewedRevision } : {}),
    ...(reviewedBaseTree !== undefined ? { reviewedBaseTree } : {}),
    ...(reviewedTree !== undefined ? { reviewedTree } : {}),
    ...(reviewerThreadId !== undefined ? { reviewerThreadId } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}
