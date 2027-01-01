import {
  type ArtifactRef,
  parseHumanOverride,
  parseVerification,
  type WorktreeMergeMode,
} from "@pitchfork/core";

export function parseRevision(body: Record<string, unknown>): { expectedRevision?: string } {
  const revision = body["expectedRevision"];
  if (revision === undefined) return {};
  if (typeof revision !== "string" || !revision) throw new Error("Invalid expectedRevision");
  return { expectedRevision: revision };
}

export function parseLanding(body: Record<string, unknown>) {
  const summary = typeof body["summary"] === "string" ? body["summary"].trim() : "";
  if (!summary) throw new Error("summary is required");
  const verification = parseVerification(body["verification"]);
  const humanOverride = parseHumanOverride(body["humanOverride"]);
  const artifacts = Array.isArray(body["artifacts"])
    ? (body["artifacts"] as ArtifactRef[])
    : undefined;
  const rawMerge = body["merge"];
  let merge: WorktreeMergeMode | undefined;
  if (rawMerge !== undefined) {
    if (rawMerge !== "ff-only" && rawMerge !== "squash" && rawMerge !== "none") {
      throw new Error(`Invalid merge mode '${String(rawMerge)}'`);
    }
    merge = rawMerge;
  }
  return {
    summary,
    ...parseRevision(body),
    ...(verification !== undefined ? { verification } : {}),
    ...(humanOverride !== undefined ? { humanOverride } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(merge !== undefined ? { merge } : {}),
  };
}

export function parseSteering(body: Record<string, unknown>) {
  const message = typeof body["message"] === "string" ? body["message"].trim() : "";
  if (!message) throw new Error("message is required");
  return { message, interrupt: body["interrupt"] !== false };
}
