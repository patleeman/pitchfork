import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  LedgerEntry,
  TopicDelegationState,
  TopicOwnershipMode,
  TopicStatus,
} from "@pitchfork/core";
import { isThreadId } from "@pitchfork/core";
import { isValidWikiPath, normalizeWikiPath } from "@pitchfork/wiki";
import { designsStoreFor } from "../extensions/designs.js";
import { monologueControllerFor } from "../extensions/monologue.js";
import { pagesStoreFor } from "../extensions/pages.js";
import { topicsStoreFor } from "../extensions/topics.js";
import type { RouteContext } from "./context.js";
import { HttpApiError, readJsonBody, sendJson } from "./context.js";

const BATCH_WINDOW_MAX_GAP = 64;
const BATCH_WINDOW_MAX_SPAN = 1024;
const MONOLOGUE_DISABLED_WARNING =
  "Background Monologue is disabled. Enable it to run automatic checks for this project.";

function parseValidatedWikiPaths(rawWikiPaths: unknown): string[] | undefined {
  if (rawWikiPaths === undefined) return undefined;
  if (
    !Array.isArray(rawWikiPaths) ||
    !rawWikiPaths.every((p) => typeof p === "string" && p.trim().length > 0)
  ) {
    throw new HttpApiError(400, "Invalid wikiPaths (expected array of non-empty strings)");
  }
  const normalized: string[] = [];
  for (const raw of rawWikiPaths as string[]) {
    if (!isValidWikiPath(raw)) {
      throw new HttpApiError(400, `Invalid wiki path: ${raw}`);
    }
    normalized.push(normalizeWikiPath(raw));
  }
  return [...new Set(normalized)];
}

function readMonologueEnabled(runtime: RouteContext["runtime"]): boolean {
  return Boolean(monologueControllerFor(runtime)?.getSettings().enabled);
}

function isDelegatedCheckDue(topic: {
  readonly status: string;
  readonly ownershipMode?: TopicOwnershipMode;
  readonly checkIntervalMinutes?: number | null;
  readonly lastReconciledAt?: string | null;
}): boolean {
  if (topic.status !== "active" || topic.ownershipMode !== "delegated") return false;
  if (!topic.lastReconciledAt) return true;
  const lastMs = Date.parse(topic.lastReconciledAt);
  if (!Number.isFinite(lastMs)) return true;
  const intervalMs = (topic.checkIntervalMinutes ?? 360) * 60_000;
  return Date.now() - lastMs >= intervalMs;
}

function fetchLedgerEntriesBySeqs(
  ledger: RouteContext["runtime"]["store"]["ledger"],
  seqs: readonly number[],
): Map<number, LedgerEntry> {
  const result = new Map<number, LedgerEntry>();
  if (seqs.length === 0) return result;

  const sorted = [...new Set(seqs)].sort((a, b) => a - b);
  const windows: { start: number; end: number }[] = [];
  for (const seq of sorted) {
    const prev = windows[windows.length - 1];
    if (
      prev &&
      seq - prev.end <= BATCH_WINDOW_MAX_GAP &&
      seq - prev.start + 1 <= BATCH_WINDOW_MAX_SPAN
    ) {
      prev.end = seq;
    } else {
      windows.push({ start: seq, end: seq });
    }
  }

  const wanted = new Set(sorted);
  for (const win of windows) {
    if (win.start === win.end) {
      const entry = ledger.getEntryBySeq(win.start);
      if (entry) result.set(entry.seq, entry);
      continue;
    }
    const entries = ledger.readRange({
      afterSeq: win.start - 1,
      beforeSeq: win.end + 1,
      limit: win.end - win.start + 1,
    });
    for (const entry of entries) {
      if (wanted.has(entry.seq)) {
        result.set(entry.seq, entry);
      }
    }
  }
  return result;
}

export async function handleTopicsHubRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { runtime } = ctx;
  const store = runtime.store;

  if (method === "GET" && pathname === "/api/v1/topics") {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const rawStatus = url.searchParams.get("status");
    const allowedStatuses = new Set(["active", "queued", "parked", "done", "dropped"]);
    const status =
      rawStatus && allowedStatuses.has(rawStatus)
        ? (rawStatus as "active" | "queued" | "parked" | "done" | "dropped")
        : undefined;
    const includeClosedParam =
      url.searchParams.get("include_closed") ?? url.searchParams.get("includeClosed");
    const includeClosed = includeClosedParam === "1" || includeClosedParam === "true";
    const staleRaw = url.searchParams.get("stale_days") ?? url.searchParams.get("staleDays");
    let staleDays: number | undefined;
    if (staleRaw !== null && staleRaw.trim() !== "") {
      const parsed = Number(staleRaw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new HttpApiError(400, "Invalid stale_days");
      }
      staleDays = parsed;
    }
    const counts = topicsStore.countMessagesByTopic();
    const quietCounts = topicsStore.countUnreadQuietByTopic();
    const topics = topicsStore
      .listTopics({
        ...(status !== undefined ? { status } : {}),
        includeClosed,
        ...(staleDays !== undefined ? { staleDays } : {}),
      })
      .map((t) => ({
        ...t,
        messageCount: counts.get(t.id) ?? 0,
        unreadQuietCount: quietCounts.get(t.id) ?? 0,
      }));
    sendJson(res, 200, { topics, monologueEnabled: readMonologueEnabled(runtime) });
    return true;
  }

  if (method === "POST" && pathname === "/api/v1/topics") {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const body = await readJsonBody(req);
    const title = typeof body["title"] === "string" ? body["title"].trim() : "";
    if (!title) {
      throw new HttpApiError(400, "title is required");
    }
    const allowedStatuses = new Set(["active", "queued", "parked", "done", "dropped"]);
    const rawStatus = body["status"];
    if (
      rawStatus !== undefined &&
      (typeof rawStatus !== "string" || !allowedStatuses.has(rawStatus))
    ) {
      throw new HttpApiError(400, "Invalid status");
    }
    const allowedModes = new Set(["pairing", "delegated"]);
    const rawMode = body["ownershipMode"] ?? body["ownership_mode"];
    if (rawMode !== undefined && (typeof rawMode !== "string" || !allowedModes.has(rawMode))) {
      throw new HttpApiError(400, "Invalid ownershipMode (expected 'pairing' or 'delegated')");
    }
    const rawPriority = body["priority"];
    if (
      rawPriority !== undefined &&
      (typeof rawPriority !== "number" || !Number.isFinite(rawPriority))
    ) {
      throw new HttpApiError(400, "Invalid priority");
    }
    const allowedStates = new Set(["moving", "waiting_on_you", "healthy", "stalled", "done"]);
    const rawState = body["delegationState"] ?? body["delegation_state"];
    if (rawState !== undefined && (typeof rawState !== "string" || !allowedStates.has(rawState))) {
      throw new HttpApiError(400, "Invalid delegationState");
    }
    const rawStandingBar = body["standingBar"] ?? body["standing_bar"];
    const standingBar =
      rawStandingBar === null
        ? null
        : typeof rawStandingBar === "string"
          ? rawStandingBar
          : undefined;
    const rawInterval = body["checkIntervalMinutes"] ?? body["check_interval_minutes"];
    let checkIntervalMinutes: number | null | undefined;
    if (rawInterval === null) {
      checkIntervalMinutes = null;
    } else if (rawInterval !== undefined) {
      if (
        typeof rawInterval !== "number" ||
        !Number.isSafeInteger(rawInterval) ||
        rawInterval < 1
      ) {
        throw new HttpApiError(400, "Invalid checkIntervalMinutes");
      }
      checkIntervalMinutes = rawInterval;
    }
    const summary = typeof body["summary"] === "string" ? body["summary"] : undefined;
    const rawNextAction = body["nextAction"] ?? body["next_action"];
    const nextAction = typeof rawNextAction === "string" ? rawNextAction : undefined;
    const rawWikiPaths = body["wikiPaths"] ?? body["wiki_paths"];
    const wikiPaths = parseValidatedWikiPaths(rawWikiPaths);
    const topic = topicsStore.upsertTopic({
      title,
      ...(rawStatus !== undefined ? { status: rawStatus as TopicStatus } : {}),
      ...(rawPriority !== undefined ? { priority: Math.trunc(rawPriority) } : {}),
      ...(rawMode !== undefined ? { ownershipMode: rawMode as TopicOwnershipMode } : {}),
      ...(rawState !== undefined ? { delegationState: rawState as TopicDelegationState } : {}),
      ...(standingBar !== undefined ? { standingBar } : {}),
      ...(checkIntervalMinutes !== undefined ? { checkIntervalMinutes } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
      ...(wikiPaths !== undefined ? { wikiPaths } : {}),
    });
    const counts = topicsStore.countMessagesByTopic();
    const monologueEnabled = readMonologueEnabled(runtime);
    const shouldCheckMonologue = topic.status === "active" && topic.ownershipMode === "delegated";
    if (shouldCheckMonologue && monologueEnabled && isDelegatedCheckDue(topic)) {
      monologueControllerFor(runtime)?.nudgeForDelegatedProject(topic.id);
    }
    sendJson(res, 201, {
      topic: { ...topic, messageCount: counts.get(topic.id) ?? 0 },
      monologueEnabled,
      ...(shouldCheckMonologue && !monologueEnabled
        ? { monologueWarning: MONOLOGUE_DISABLED_WARNING }
        : {}),
    });
    return true;
  }

  const topicPatchMatch = /^\/api\/v1\/topics\/([^/]+)$/.exec(pathname);
  if (method === "PATCH" && topicPatchMatch) {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const topicId = decodeURIComponent(topicPatchMatch[1]!);
    const body = await readJsonBody(req);
    const allowedStatuses = new Set(["active", "queued", "parked", "done", "dropped"]);
    const rawStatus = body["status"];
    if (
      rawStatus !== undefined &&
      (typeof rawStatus !== "string" || !allowedStatuses.has(rawStatus))
    ) {
      throw new HttpApiError(400, "Invalid status");
    }
    const allowedModes = new Set(["pairing", "delegated"]);
    const rawMode = body["ownershipMode"] ?? body["ownership_mode"];
    if (rawMode !== undefined && (typeof rawMode !== "string" || !allowedModes.has(rawMode))) {
      throw new HttpApiError(400, "Invalid ownershipMode (expected 'pairing' or 'delegated')");
    }
    const rawPriority = body["priority"];
    if (
      rawPriority !== undefined &&
      (typeof rawPriority !== "number" || !Number.isFinite(rawPriority))
    ) {
      throw new HttpApiError(400, "Invalid priority");
    }
    const allowedStates = new Set(["moving", "waiting_on_you", "healthy", "stalled", "done"]);
    const rawState = body["delegationState"] ?? body["delegation_state"];
    if (rawState !== undefined && (typeof rawState !== "string" || !allowedStates.has(rawState))) {
      throw new HttpApiError(400, "Invalid delegationState");
    }
    const rawStandingBar = "standingBar" in body ? body["standingBar"] : body["standing_bar"];
    const standingBar =
      rawStandingBar === null
        ? null
        : typeof rawStandingBar === "string"
          ? rawStandingBar.trim() || null
          : undefined;
    const rawInterval =
      "checkIntervalMinutes" in body
        ? body["checkIntervalMinutes"]
        : body["check_interval_minutes"];
    let checkIntervalMinutes: number | null | undefined;
    if (rawInterval === null) {
      checkIntervalMinutes = null;
    } else if (rawInterval !== undefined) {
      if (
        typeof rawInterval !== "number" ||
        !Number.isSafeInteger(rawInterval) ||
        rawInterval < 1
      ) {
        throw new HttpApiError(400, "Invalid checkIntervalMinutes");
      }
      checkIntervalMinutes = rawInterval;
    }
    const rawNextAction = "nextAction" in body ? body["nextAction"] : body["next_action"];
    const nextAction =
      rawNextAction === null ? null : typeof rawNextAction === "string" ? rawNextAction : undefined;
    const rawWikiPaths = "wikiPaths" in body ? body["wikiPaths"] : body["wiki_paths"];
    const wikiPaths = parseValidatedWikiPaths(rawWikiPaths);
    const previous = topicsStore.getTopic(topicId);
    const updated = topicsStore.updateTopic(topicId, {
      ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
      ...(rawStatus !== undefined ? { status: rawStatus as TopicStatus } : {}),
      ...(rawPriority !== undefined ? { priority: Math.trunc(rawPriority) } : {}),
      ...(rawMode !== undefined ? { ownershipMode: rawMode as TopicOwnershipMode } : {}),
      ...(rawState !== undefined ? { delegationState: rawState as TopicDelegationState } : {}),
      ...(standingBar !== undefined ? { standingBar } : {}),
      ...(checkIntervalMinutes !== undefined ? { checkIntervalMinutes } : {}),
      ...(typeof body["summary"] === "string" ? { summary: body["summary"] } : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
      ...(wikiPaths !== undefined ? { wikiPaths } : {}),
    });
    if (!updated) {
      throw new HttpApiError(404, `Unknown topic: ${topicId}`, "NOT_FOUND");
    }
    const counts = topicsStore.countMessagesByTopic();
    const monologueEnabled = readMonologueEnabled(runtime);
    const enteredDelegated =
      updated.ownershipMode === "delegated" &&
      updated.status === "active" &&
      (previous?.ownershipMode !== "delegated" || previous?.status !== "active");
    if (enteredDelegated && monologueEnabled && isDelegatedCheckDue(updated)) {
      monologueControllerFor(runtime)?.nudgeForDelegatedProject(updated.id);
    }
    sendJson(res, 200, {
      topic: { ...updated, messageCount: counts.get(updated.id) ?? 0 },
      monologueEnabled,
      ...(updated.ownershipMode === "delegated" && updated.status === "active" && !monologueEnabled
        ? { monologueWarning: MONOLOGUE_DISABLED_WARNING }
        : {}),
    });
    return true;
  }

  const quietReadMatch = /^\/api\/v1\/topics\/([^/]+)\/quiet-read$/.exec(pathname);
  if (method === "POST" && quietReadMatch) {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const topicId = decodeURIComponent(quietReadMatch[1]!);
    const updated = topicsStore.markQuietRead(topicId);
    if (!updated) {
      throw new HttpApiError(404, `Unknown topic: ${topicId}`, "NOT_FOUND");
    }
    sendJson(res, 200, { topic: { ...updated, unreadQuietCount: 0 } });
    return true;
  }

  const quietPostMatch = /^\/api\/v1\/topics\/([^/]+)\/quiet-updates$/.exec(pathname);
  if (method === "POST" && quietPostMatch) {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const topicId = decodeURIComponent(quietPostMatch[1]!);
    if (!topicsStore.getTopic(topicId)) {
      throw new HttpApiError(404, `Unknown topic: ${topicId}`, "NOT_FOUND");
    }
    const body = await readJsonBody(req);
    const text = typeof body["text"] === "string" ? body["text"].trim() : "";
    if (!text) {
      throw new HttpApiError(400, "text is required");
    }
    const actor =
      typeof body["actor"] === "string" && body["actor"].trim() ? body["actor"].trim() : "system";
    const entry = runtime.appendQuietUpdate({ topicId, text, actor });
    sendJson(res, 201, { entry });
    return true;
  }

  if (method === "POST" && pathname === "/api/v1/topics/merge") {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const body = await readJsonBody(req);
    const rawTargetId = body["targetId"] ?? body["target_id"];
    if (typeof rawTargetId !== "string" || !rawTargetId.trim()) {
      throw new HttpApiError(400, "targetId is required");
    }
    const rawSourceIds = body["sourceIds"] ?? body["source_ids"];
    if (
      !Array.isArray(rawSourceIds) ||
      rawSourceIds.length === 0 ||
      !rawSourceIds.every((id) => typeof id === "string" && id.trim().length > 0)
    ) {
      throw new HttpApiError(400, "sourceIds must be a non-empty array of topic IDs");
    }
    const rawTitle = typeof body["title"] === "string" ? body["title"] : undefined;
    const rawSummary = typeof body["summary"] === "string" ? body["summary"] : undefined;
    const rawNextAction = body["nextAction"] ?? body["next_action"];
    const nextAction = typeof rawNextAction === "string" ? rawNextAction : undefined;
    const rawSourceStatus = body["sourceStatus"] ?? body["source_status"];
    if (
      rawSourceStatus !== undefined &&
      rawSourceStatus !== "done" &&
      rawSourceStatus !== "dropped"
    ) {
      throw new HttpApiError(400, "sourceStatus must be 'done' or 'dropped'");
    }
    try {
      const merged = topicsStore.mergeTopics({
        targetId: rawTargetId.trim(),
        sourceIds: rawSourceIds.map((id) => id.trim()),
        ...(rawTitle !== undefined ? { title: rawTitle } : {}),
        ...(rawSummary !== undefined ? { summary: rawSummary } : {}),
        ...(nextAction !== undefined ? { nextAction } : {}),
        ...(rawSourceStatus !== undefined ? { sourceStatus: rawSourceStatus } : {}),
      });
      const counts = topicsStore.countMessagesByTopic();
      sendJson(res, 200, {
        ...merged,
        target: { ...merged.target, messageCount: counts.get(merged.target.id) ?? 0 },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/^Unknown topic:/i.test(message)) {
        throw new HttpApiError(404, message, "NOT_FOUND");
      }
      throw new HttpApiError(400, message);
    }
    return true;
  }

  const topicHubMatch = /^\/api\/v1\/topics\/([^/]+)\/hub$/.exec(pathname);
  if (method === "GET" && topicHubMatch) {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const topicId = decodeURIComponent(topicHubMatch[1]!);
    const rawTopic = topicsStore.getTopic(topicId);
    if (!rawTopic) {
      throw new HttpApiError(404, `Unknown topic: ${topicId}`, "NOT_FOUND");
    }
    const counts = topicsStore.countMessagesByTopic();
    const topic = { ...rawTopic, messageCount: counts.get(rawTopic.id) ?? 0 };
    const topicThreadSet = new Set(topic.threadIds);
    const topicPageSet = new Set(topic.pageIds);
    const topicDesignSet = new Set(topic.designIds);

    // Omit `limit` so explicit topic pageIds/designIds are never silently dropped past 500 items.
    const [allPages, allDesigns] = await Promise.all([
      pagesStoreFor(runtime).pagesList({}),
      designsStoreFor(runtime).designsList({}),
    ]);

    const pages = allPages
      .filter(
        (p) =>
          topicPageSet.has(p.id) ||
          topicThreadSet.has(p.threadId) ||
          topicThreadSet.has(p.rootThreadId),
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    const designs = allDesigns
      .filter(
        (d) =>
          topicDesignSet.has(d.id) ||
          topicThreadSet.has(d.threadId) ||
          topicThreadSet.has(d.rootThreadId),
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    const threads = topic.threadIds
      .map((id) => (isThreadId(id) ? store.ledger.getThread(id) : null))
      .filter((t): t is NonNullable<typeof t> => t !== null)
      .sort(
        (a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt),
      );

    const tags = topicsStore
      .listLedgerTags({ topicId: topic.id, limit: 500 })
      .filter((tag) => !tag.undone)
      .slice(0, 100)
      .reverse();

    const entriesBySeq = fetchLedgerEntriesBySeqs(
      store.ledger,
      tags.map((t) => t.ledgerSeq),
    );
    const messages: LedgerEntry[] = [];
    for (const tag of tags) {
      const entry = entriesBySeq.get(tag.ledgerSeq);
      if (entry) messages.push(entry);
    }

    const seenBlobs = new Set<string>();
    const attachments: {
      blobHash: string;
      seq: number;
      ts: string;
      messagePreview: string;
    }[] = [];
    for (const entry of messages) {
      if (entry.kind !== "message" || !entry.attachmentBlobs?.length) continue;
      const preview = entry.text.trim().slice(0, 140);
      for (const hash of entry.attachmentBlobs) {
        if (seenBlobs.has(hash)) continue;
        seenBlobs.add(hash);
        attachments.push({
          blobHash: hash,
          seq: entry.seq,
          ts: entry.createdAt,
          messagePreview: preview,
        });
      }
    }

    const wikiPathSet = new Set<string>();
    const collectWikiPaths = (paths: readonly string[] | undefined): void => {
      for (const raw of paths ?? []) {
        const trimmed = (raw ?? "").trim();
        if (!trimmed) continue;
        wikiPathSet.add(trimmed.startsWith("/") ? trimmed : `/${trimmed}`);
      }
    };
    for (const p of pages) collectWikiPaths(p.wikiPaths);
    for (const d of designs) collectWikiPaths(d.wikiPaths);
    for (const t of threads) collectWikiPaths(t.wikiPaths);
    const sortedWikiPaths = [...wikiPathSet].sort();
    const wikiPaths =
      sortedWikiPaths.length > 1
        ? sortedWikiPaths.filter((p) => p !== "/root.md")
        : sortedWikiPaths;

    const quietCounts = topicsStore.countUnreadQuietByTopic();
    sendJson(res, 200, {
      topic: { ...topic, unreadQuietCount: quietCounts.get(topic.id) ?? 0 },
      pages,
      designs,
      threads,
      messages,
      attachments,
      wikiPaths,
    });
    return true;
  }

  const topicAssetsMatch = /^\/api\/v1\/topics\/([^/]+)\/assets$/.exec(pathname);
  if (method === "POST" && topicAssetsMatch) {
    const topicsStore = topicsStoreFor(runtime);
    if (!topicsStore) {
      throw new HttpApiError(503, "Topics extension is not loaded");
    }
    const topicId = decodeURIComponent(topicAssetsMatch[1]!);
    const body = await readJsonBody(req);
    const kind = body["kind"];
    if (kind !== "page" && kind !== "design" && kind !== "thread") {
      throw new HttpApiError(400, "kind must be 'page', 'design', or 'thread'");
    }
    const rawAssetId = body["assetId"] ?? body["asset_id"];
    if (typeof rawAssetId !== "string" || !rawAssetId.trim()) {
      throw new HttpApiError(400, "assetId is required");
    }
    const action = body["action"] ?? "attach";
    if (action !== "attach" && action !== "detach") {
      throw new HttpApiError(400, "action must be 'attach' or 'detach'");
    }
    const updated =
      action === "detach"
        ? topicsStore.detachAsset(topicId, kind, rawAssetId.trim())
        : topicsStore.attachAsset(topicId, kind, rawAssetId.trim());
    if (!updated) {
      throw new HttpApiError(404, `Unknown topic: ${topicId}`, "NOT_FOUND");
    }
    const counts = topicsStore.countMessagesByTopic();
    sendJson(res, 200, { topic: { ...updated, messageCount: counts.get(updated.id) ?? 0 } });
    return true;
  }

  return false;
}
