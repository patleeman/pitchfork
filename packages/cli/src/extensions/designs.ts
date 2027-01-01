import crypto from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  CommentState,
  DesignBoardUpdateMode,
  DesignCommentAdd,
  DesignCommentUpdate,
  DesignFilter,
  DesignMark,
  DesignPinAnchor,
  DesignRegion,
  DesignScreenVerveMeta,
  DesignStatus,
  DesignViewport,
  OwnerId,
  WhiteboardElement,
} from "@pitchfork/core";
import type { PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import { DesignThumbnailService } from "../design-thumbnails.js";
import { DesignsStore, injectDesignScreenScript } from "../designs-store.js";
import { currentBranch, topicsStoreFor } from "./topics.js";

const stores = new WeakMap<PitchforkRuntime, DesignsStore>();
const thumbnailServices = new WeakMap<PitchforkRuntime, DesignThumbnailService>();

export function designThumbnailsFor(runtime: PitchforkRuntime): DesignThumbnailService {
  const existingStore = stores.get(runtime);
  const storeThumbs = existingStore?.getThumbnails();
  if (storeThumbs) return storeThumbs;
  let service = thumbnailServices.get(runtime);
  if (!service) {
    service = new DesignThumbnailService({
      dataDir: runtime.store.dataDir,
      readScreenHtml: (designId, screenId) =>
        designsStoreFor(runtime).readScreenHtml(designId, screenId),
      onUpdated: (designId) => runtime.emitDesignsUpdated(designId),
    });
    thumbnailServices.set(runtime, service);
  }
  return service;
}

export function designsStoreFor(runtime: PitchforkRuntime): DesignsStore {
  let store = stores.get(runtime);
  if (!store) {
    store = new DesignsStore(runtime.store.dataDir, (designId) =>
      runtime.emitDesignsUpdated(designId),
    );
    stores.set(runtime, store);
    store.setThumbnails(designThumbnailsFor(runtime));
  }
  return store;
}

export function closeDesigns(runtime: PitchforkRuntime): void {
  const thumbs = thumbnailServices.get(runtime);
  if (thumbs) {
    thumbnailServices.delete(runtime);
    void thumbs.stop();
  }
  const store = stores.get(runtime);
  if (!store) return;
  stores.delete(runtime);
  store.close();
}

function asString(val: unknown, name: string, required = false): string | undefined {
  if (val === undefined || val === null) {
    if (required) throw new Error(`Missing ${name}`);
    return undefined;
  }
  if (typeof val !== "string") throw new Error(`Invalid ${name}`);
  if (required && !val.trim()) throw new Error(`Missing ${name}`);
  return val;
}

function asBool(val: unknown, name: string): boolean | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") throw new Error(`Invalid ${name}`);
  return val;
}

function asInt(val: unknown, name: string, min = 1): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min) {
    throw new Error(`Invalid ${name}`);
  }
  return val;
}

function asState(val: unknown, name: string): CommentState | undefined {
  if (val === undefined) return undefined;
  if (val === "draft" || val === "open" || val === "resolved") return val;
  throw new Error(`Invalid ${name}`);
}

function asAddState(val: unknown, name: string): "draft" | "open" | undefined {
  if (val === undefined) return undefined;
  if (val === "draft" || val === "open") return val;
  throw new Error(`Invalid ${name}`);
}

function asStatus(val: unknown, name: string): DesignStatus | undefined {
  if (val === undefined) return undefined;
  if (val === "active" || val === "archived") return val;
  throw new Error(`Invalid ${name}`);
}

function asViewport(val: unknown): DesignViewport | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("Invalid viewport");
  const obj = val as Record<string, unknown>;
  const width = Number(obj["width"]);
  const height = Number(obj["height"]);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error("Invalid viewport");
  }
  const preset = obj["preset"];
  if (
    preset !== undefined &&
    preset !== "desktop" &&
    preset !== "wide" &&
    preset !== "mobile" &&
    preset !== "slide" &&
    preset !== "custom"
  ) {
    throw new Error("Invalid viewport preset");
  }
  return { width, height, ...(preset ? { preset } : {}) };
}

function asPosition(val: unknown): { x: number; y: number } | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("Invalid position");
  const obj = val as Record<string, unknown>;
  const x = Number(obj["x"]);
  const y = Number(obj["y"]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid position");
  return { x, y };
}

function asAnchor(val: unknown): DesignPinAnchor | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("Invalid anchor");
  const obj = val as Record<string, unknown>;
  const x = Number(obj["x"]);
  const y = Number(obj["y"]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid anchor");
  const elementX = obj["elementX"] !== undefined ? Number(obj["elementX"]) : undefined;
  const elementY = obj["elementY"] !== undefined ? Number(obj["elementY"]) : undefined;
  return {
    x,
    y,
    ...(elementX !== undefined && Number.isFinite(elementX) ? { elementX } : {}),
    ...(elementY !== undefined && Number.isFinite(elementY) ? { elementY } : {}),
  };
}

function asRegion(val: unknown): DesignRegion | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("Invalid region");
  const obj = val as Record<string, unknown>;
  const x1 = Number(obj["x1"]);
  const y1 = Number(obj["y1"]);
  const x2 = Number(obj["x2"]);
  const y2 = Number(obj["y2"]);
  if (![x1, y1, x2, y2].every(Number.isFinite)) throw new Error("Invalid region");
  return { x1, y1, x2, y2 };
}

function asMarks(val: unknown): DesignMark[] | undefined {
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) throw new Error("Invalid marks");
  return val as DesignMark[];
}

function asVerve(val: unknown): DesignScreenVerveMeta | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("Invalid verve");
  const obj = val as Record<string, unknown>;
  return {
    ...(typeof obj["lintPassed"] === "boolean" ? { lintPassed: obj["lintPassed"] } : {}),
    ...(typeof obj["warnings"] === "number" ? { warnings: obj["warnings"] } : {}),
    ...(typeof obj["tokensRef"] === "string" ? { tokensRef: obj["tokensRef"] } : {}),
    ...(typeof obj["snapshotBlob"] === "string" ? { snapshotBlob: obj["snapshotBlob"] } : {}),
  };
}

function normalizeOp(rawOp: string): string {
  if (rawOp.startsWith("designs") && rawOp.length > "designs".length) {
    const tail = rawOp.slice("designs".length);
    return tail[0]!.toLowerCase() + tail.slice(1);
  }
  return rawOp;
}

export async function dispatchDesign(
  runtime: PitchforkRuntime,
  rawOp: string,
  rawInput: unknown,
  owner?: OwnerId,
): Promise<unknown> {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw new Error("Invalid designs request");
  }
  const input = rawInput as Record<string, unknown>;
  const store = designsStoreFor(runtime);
  const actor = owner ?? "human";
  const op = normalizeOp(rawOp);

  const pick = (camel: string, snakeKey?: string) =>
    input[camel] !== undefined ? input[camel] : snakeKey ? input[snakeKey] : undefined;

  switch (op) {
    case "list": {
      const filter: DesignFilter = {};
      const query = asString(pick("query"), "query");
      const threadId = asString(pick("threadId", "thread_id"), "threadId");
      const rootThreadId = asString(pick("rootThreadId", "root_thread_id"), "rootThreadId");
      const status = asStatus(pick("status"), "status");
      const pinned = asBool(pick("pinned"), "pinned");
      const limit = asInt(pick("limit"), "limit", 1);
      if (query !== undefined) filter.query = query;
      if (threadId !== undefined) filter.threadId = threadId;
      if (rootThreadId !== undefined) filter.rootThreadId = rootThreadId;
      if (status !== undefined) filter.status = status;
      if (pinned !== undefined) filter.pinned = pinned;
      if (limit !== undefined) filter.limit = limit;
      return store.designsList(filter);
    }

    case "read": {
      const id = asString(pick("id", "design_id"), "id");
      const slug = asString(pick("slug"), "slug");
      if (!id && !slug) throw new Error("Specify id or slug");
      return store.designsRead(
        { ...(id ? { id } : {}), ...(slug ? { slug } : {}) },
        owner === undefined,
      );
    }

    case "create": {
      const title = asString(pick("title"), "title", true)!;
      const slug = asString(pick("slug"), "slug");
      const pinned = asBool(pick("pinned"), "pinned");
      const topicId = asString(pick("topicId", "topic_id"), "topicId");
      const threadId = owner ?? "main";
      const ledger = runtime.store.ledger;
      const thread = threadId === "main" ? null : ledger.getThread(threadId);
      const branch = currentBranch(
        ledger.getActiveSegment(threadId)?.cwd ?? thread?.cwd ?? runtime.config.defaultCwd,
      );
      const created = await store.designsCreate(
        {
          title,
          ...(slug !== undefined ? { slug } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          threadId,
          rootThreadId: thread?.rootAncestorId ?? threadId,
          wikiPaths: [...(thread?.wikiPaths ?? ["/root.md"])],
          ...(branch ? { gitBranch: branch } : {}),
        },
        actor,
      );
      const topics = topicsStoreFor(runtime);
      if (topics) {
        topics.autoAttachAssetToTopic("design", created.id, {
          explicitTopicId: topicId,
          threadId,
        });
      } else if (topicId?.trim()) {
        console.warn(
          `[designs] Cannot attach design ${created.id} to explicit topic ${topicId}: topics extension is not loaded`,
        );
      }
      return created;
    }

    case "pin": {
      const id = asString(pick("id", "design_id"), "id", true)!;
      const pinned = asBool(pick("pinned"), "pinned");
      if (pinned === undefined) throw new Error("Missing pinned");
      return store.designsPin({ id, pinned }, actor);
    }

    case "archive": {
      const id = asString(pick("id", "design_id"), "id", true)!;
      const archived = asBool(pick("archived"), "archived") ?? true;
      return store.designsArchive({ id, archived }, actor);
    }

    case "board":
    case "boardUpdate": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const rawMode = pick("mode");
      let mode: DesignBoardUpdateMode | undefined;
      if (rawMode !== undefined) {
        if (rawMode !== "replace" && rawMode !== "merge" && rawMode !== "remove") {
          throw new Error(`Invalid board update mode: ${String(rawMode)}`);
        }
        mode = rawMode;
      }
      const rawElements = pick("elements");
      if (rawElements !== undefined && !Array.isArray(rawElements)) {
        throw new Error("Invalid elements: expected array");
      }
      const rawRemoveIds = pick("removeIds", "remove_ids");
      if (
        rawRemoveIds !== undefined &&
        (!Array.isArray(rawRemoveIds) || !rawRemoveIds.every((x) => typeof x === "string"))
      ) {
        throw new Error("Invalid removeIds: expected array of strings");
      }
      const expectedRev = asString(pick("expectedRev", "expected_rev"), "expectedRev");
      return store.designsUpdateBoard(
        {
          designId,
          ...(mode !== undefined ? { mode } : {}),
          ...(rawElements !== undefined ? { elements: rawElements as WhiteboardElement[] } : {}),
          ...(rawRemoveIds !== undefined ? { removeIds: rawRemoveIds as string[] } : {}),
          ...(expectedRev !== undefined ? { expectedRev } : {}),
        },
        actor,
      );
    }

    case "writeScreen": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId", true)!;
      const html = pick("html");
      if (typeof html !== "string") throw new Error("Missing html");
      const title = asString(pick("title"), "title");
      const caption = asString(pick("caption"), "caption");
      const round = asInt(pick("round"), "round", 1);
      const roundTitle = asString(pick("roundTitle", "round_title"), "roundTitle");
      const viewport = asViewport(pick("viewport"));
      const position = asPosition(pick("position"));
      const verve = asVerve(pick("verve"));
      return store.designsWriteScreen(
        {
          designId,
          screenId,
          html,
          ...(title !== undefined ? { title } : {}),
          ...(caption !== undefined ? { caption } : {}),
          ...(round !== undefined ? { round } : {}),
          ...(roundTitle !== undefined ? { roundTitle } : {}),
          ...(viewport !== undefined ? { viewport } : {}),
          ...(position !== undefined ? { position } : {}),
          ...(verve !== undefined ? { verve } : {}),
        },
        actor,
      );
    }

    case "deleteScreen": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId", true)!;
      return store.designsDeleteScreen({ designId, screenId }, actor);
    }

    case "moveScreen": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId", true)!;
      const position = asPosition(pick("position"));
      const round = asInt(pick("round"), "round", 1);
      return store.designsMoveScreen(
        {
          designId,
          screenId,
          ...(position !== undefined ? { position } : {}),
          ...(round !== undefined ? { round } : {}),
        },
        actor,
      );
    }

    case "revisions": {
      const id = asString(pick("id", "design_id"), "id", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId");
      return store.designsRevisions({ id, ...(screenId ? { screenId } : {}) });
    }

    case "restore": {
      const id = asString(pick("id", "design_id"), "id", true)!;
      const sha = asString(pick("sha"), "sha", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId");
      return store.designsRestore({ id, sha, ...(screenId ? { screenId } : {}) }, actor);
    }

    case "comments": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId");
      const state = asState(pick("state"), "state");
      const status = asState(pick("status"), "status");
      return store.designsComments({
        designId,
        ...(screenId !== undefined ? { screenId } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(status !== undefined ? { status } : {}),
      });
    }

    case "commentAdd": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId", true)!;
      const body = asString(pick("body"), "body", true)!;
      const step = asInt(pick("step"), "step", 0);
      const state = asAddState(pick("state"), "state");
      const selector = asString(pick("selector"), "selector");
      const elementRole = asString(pick("elementRole", "element_role"), "elementRole");
      const elementName = asString(pick("elementName", "element_name"), "elementName");
      const elementText = asString(pick("elementText", "element_text"), "elementText");
      const elementHtml = asString(pick("elementHtml", "element_html"), "elementHtml");
      const anchor = asAnchor(pick("anchor"));
      const region = asRegion(pick("region"));
      const marks = asMarks(pick("marks"));
      const cropBlob = asString(pick("cropBlob", "crop_blob"), "cropBlob");
      const addInput: DesignCommentAdd = {
        designId,
        screenId,
        body,
        ...(step !== undefined ? { step } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(elementRole !== undefined ? { elementRole } : {}),
        ...(elementName !== undefined ? { elementName } : {}),
        ...(elementText !== undefined ? { elementText } : {}),
        ...(elementHtml !== undefined ? { elementHtml } : {}),
        ...(anchor !== undefined ? { anchor } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(marks !== undefined ? { marks } : {}),
        ...(cropBlob !== undefined ? { cropBlob } : {}),
      };
      return store.designsCommentAdd(addInput, actor);
    }

    case "commentUpdate": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const commentId = asString(pick("commentId", "comment_id"), "commentId", true)!;
      const body = asString(pick("body"), "body");
      const state = asState(pick("state"), "state");
      const selector = asString(pick("selector"), "selector");
      const elementRole = asString(pick("elementRole", "element_role"), "elementRole");
      const elementName = asString(pick("elementName", "element_name"), "elementName");
      const elementText = asString(pick("elementText", "element_text"), "elementText");
      const elementHtml = asString(pick("elementHtml", "element_html"), "elementHtml");
      const anchor = asAnchor(pick("anchor"));
      const region = asRegion(pick("region"));
      const marks = asMarks(pick("marks"));
      const cropBlob = asString(pick("cropBlob", "crop_blob"), "cropBlob");
      const updateInput: DesignCommentUpdate = {
        designId,
        commentId,
        ...(body !== undefined ? { body } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(elementRole !== undefined ? { elementRole } : {}),
        ...(elementName !== undefined ? { elementName } : {}),
        ...(elementText !== undefined ? { elementText } : {}),
        ...(elementHtml !== undefined ? { elementHtml } : {}),
        ...(anchor !== undefined ? { anchor } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(marks !== undefined ? { marks } : {}),
        ...(cropBlob !== undefined ? { cropBlob } : {}),
      };
      return store.designsCommentUpdate(updateInput, actor);
    }

    case "commentReply": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const commentId = asString(pick("commentId", "comment_id"), "commentId", true)!;
      const body = asString(pick("body"), "body", true)!;
      return store.designsCommentReply({ designId, commentId, body }, actor);
    }

    case "commentResolve": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const commentId = asString(pick("commentId", "comment_id"), "commentId", true)!;
      const resolutionNote = asString(pick("resolutionNote", "resolution_note"), "resolutionNote");
      return store.designsCommentResolve(
        { designId, commentId, ...(resolutionNote !== undefined ? { resolutionNote } : {}) },
        actor,
      );
    }

    case "commentDelete": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const commentId = asString(pick("commentId", "comment_id"), "commentId", true)!;
      return store.designsCommentDelete({ designId, commentId });
    }

    case "screenHtml": {
      const designId = asString(pick("designId", "design_id"), "designId", true)!;
      const screenId = asString(pick("screenId", "screen_id"), "screenId", true)!;
      const rev = asString(pick("rev"), "rev");
      const version = asInt(pick("version"), "version", 1);
      const session = asString(pick("session"), "session");
      const targetOrigin = asString(pick("targetOrigin", "target_origin"), "targetOrigin");
      const injectBridge = asBool(pick("injectBridge", "inject_bridge"), "injectBridge") ?? true;
      const loaded = await store.readScreenMetaAndHtml(designId, screenId, {
        ...(rev !== undefined ? { rev } : {}),
        ...(version !== undefined ? { version } : {}),
      });
      const nonce = crypto.randomBytes(16).toString("base64url");
      const cspMeta = buildScreenCsp(nonce, false);
      const csp = buildScreenCsp(nonce, true);
      const html = injectBridge
        ? injectDesignScreenScript(loaded.rawHtml, {
            designId: loaded.designId,
            screenId: loaded.screenId,
            ...(session ? { session } : {}),
            ...(targetOrigin ? { targetOrigin } : {}),
            nonce,
            cspMeta,
          })
        : loaded.rawHtml;
      return {
        designId: loaded.designId,
        screenId: loaded.screenId,
        ...(loaded.rev !== undefined ? { rev: loaded.rev } : {}),
        htmlRev: loaded.htmlRev,
        version: loaded.version,
        html,
        rawHtml: loaded.rawHtml,
        csp,
      };
    }

    default:
      throw new Error(`Unknown designs operation: ${rawOp}`);
  }
}

const SCREEN_FRAME_ANCESTORS =
  "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:* https://localhost:* http://127.0.0.1:* https://127.0.0.1:* http://*.ts.net https://*.ts.net";

export function buildScreenCsp(nonce: string, includeFrameAncestors: boolean): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/_=-]/g, "");
  const directives = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    `script-src 'nonce-${safeNonce}'`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  if (includeFrameAncestors) {
    directives.push(SCREEN_FRAME_ANCESTORS);
  }
  return directives.join("; ");
}

export function createDesignsExtension(): PitchforkExtension {
  return {
    id: "designs",
    name: "Designs",
    version: "0.1.0",
    description: "Git-backed visual design boards, HTML screens, and pinned review comments.",
    async setup(api) {
      const { runtime } = api;
      api.registerService({
        start() {},
        async stop() {
          const thumbs = thumbnailServices.get(runtime);
          if (thumbs) {
            await thumbs.stop();
          }
          const store = stores.get(runtime);
          if (store) {
            try {
              await store.sync();
            } catch {
              // Drain best-effort before closing SQLite.
            }
          }
          closeDesigns(runtime);
        },
      });
      if (existsSync(path.join(runtime.store.dataDir, "designs"))) {
        const store = designsStoreFor(runtime);
        await store.sync();
        // Fire-and-forget non-blocking backfill for existing design boards.
        void store
          .designsList({})
          .then((list) => {
            designThumbnailsFor(runtime).backfill(list);
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`[designs] Thumbnail backfill skipped: ${msg}`);
          });
      }

      const guardOwner = (ownerId: OwnerId) => {
        if (ownerId !== "main") {
          const thread = runtime.store.ledger.getThread(ownerId);
          if (!thread || thread.sealedAt || runtime.isScheduledReflection(thread)) {
            throw new Error(
              "Designs unavailable for sealed, missing or scheduled reflection threads",
            );
          }
        }
      };

      const registerMcp = (
        name: string,
        op: string,
        description: string,
        inputSchema: Record<string, unknown>,
      ) => {
        api.registerTool(
          {
            name,
            description,
            supervisorOnly: false,
            inputSchema,
          },
          ({ ownerId }, args) => {
            guardOwner(ownerId);
            return dispatchDesign(runtime, op, args, ownerId);
          },
        );
      };

      registerMcp("designs_list", "list", "List or search visual designs and screen summaries.", {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string" },
          thread_id: { type: "string" },
          root_thread_id: { type: "string" },
          status: { type: "string", enum: ["active", "archived"] },
          pinned: { type: "boolean" },
          limit: { type: "integer", minimum: 1 },
        },
      });

      registerMcp(
        "designs_read",
        "read",
        "Read a design by ID or slug, including screens, whiteboard board elements, and open comments.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            slug: { type: "string" },
          },
        },
      );

      registerMcp(
        "designs_board_update",
        "boardUpdate",
        "Update the shared whiteboard on a design (replace, merge, or remove images, freehand strokes, text, diagram shapes, and arrows).",
        {
          type: "object",
          additionalProperties: false,
          required: ["design_id", "mode"],
          properties: {
            design_id: { type: "string" },
            mode: { type: "string", enum: ["replace", "merge", "remove"] },
            elements: {
              type: "array",
              items: { type: "object" },
              description:
                "Whiteboard elements (image, draw, text, shape, arrow) to place or update.",
            },
            remove_ids: {
              type: "array",
              items: { type: "string" },
              description: "Element IDs to remove (for mode='remove' or alongside 'merge').",
            },
            expected_rev: { type: "string" },
          },
        },
      );

      registerMcp(
        "designs_create",
        "create",
        "Create a new visual design board owned by this thread.",
        {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: { type: "string" },
            slug: { type: "string" },
            pinned: { type: "boolean" },
            topic_id: { type: "string" },
          },
        },
      );

      registerMcp(
        "designs_write_screen",
        "writeScreen",
        "Create or update a self-contained HTML screen inside a design board.",
        {
          type: "object",
          additionalProperties: false,
          required: ["design_id", "screen_id", "html"],
          properties: {
            design_id: { type: "string" },
            screen_id: { type: "string" },
            html: { type: "string" },
            title: { type: "string" },
            caption: { type: "string" },
            round: { type: "integer", minimum: 1 },
            round_title: { type: "string" },
            viewport: {
              type: "object",
              properties: {
                width: { type: "number" },
                height: { type: "number" },
                preset: { type: "string", enum: ["desktop", "wide", "mobile", "slide", "custom"] },
              },
              required: ["width", "height"],
            },
            verve: {
              type: "object",
              properties: {
                lintPassed: { type: "boolean" },
                warnings: { type: "number" },
                tokensRef: { type: "string" },
                snapshotBlob: { type: "string" },
              },
            },
          },
        },
      );

      registerMcp(
        "designs_comments",
        "comments",
        "List pinned or region comments on a design or specific screen.",
        {
          type: "object",
          additionalProperties: false,
          required: ["design_id"],
          properties: {
            design_id: { type: "string" },
            screen_id: { type: "string" },
            state: { type: "string", enum: ["draft", "open", "resolved"] },
            status: { type: "string", enum: ["draft", "open", "resolved"] },
          },
        },
      );

      registerMcp(
        "designs_comment_reply",
        "commentReply",
        "Reply to an existing design comment thread.",
        {
          type: "object",
          additionalProperties: false,
          required: ["design_id", "comment_id", "body"],
          properties: {
            design_id: { type: "string" },
            comment_id: { type: "string" },
            body: { type: "string" },
          },
        },
      );

      registerMcp(
        "designs_comment_resolve",
        "commentResolve",
        "Resolve an open design comment with an optional resolution note.",
        {
          type: "object",
          additionalProperties: false,
          required: ["design_id", "comment_id"],
          properties: {
            design_id: { type: "string" },
            comment_id: { type: "string" },
            resolution_note: { type: "string" },
          },
        },
      );

      // Screen iframe route: GET /ext/designs/screen/:designId/:screenId
      api.registerRoute({
        method: "GET",
        path: "*",
        handler: async (req) => {
          const match = /^\/screen\/([^/]+)\/([^/]+)$/.exec(req.subPath);
          if (!match) {
            return { status: 404, body: { error: `Unknown designs route: ${req.subPath}` } };
          }
          if (req.query.has("token")) {
            return {
              status: 400,
              body: {
                error:
                  "Do not pass bearer tokens in the screen URL query string; fetch via Authorization header or POST /api/v1/designs/screenHtml",
              },
            };
          }
          const designId = decodeURIComponent(match[1]!);
          const screenId = decodeURIComponent(match[2]!);
          const rev = req.query.get("rev") ?? undefined;
          const rawVersion = req.query.get("version");
          let version: number | undefined;
          if (rawVersion !== null && rawVersion.trim().length > 0) {
            const parsedVersion = Number(rawVersion);
            if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
              return { status: 400, body: { error: `Invalid version: ${rawVersion}` } };
            }
            version = parsedVersion;
          }
          try {
            const loaded = await designsStoreFor(runtime).readScreenMetaAndHtml(
              designId,
              screenId,
              {
                ...(rev !== undefined ? { rev } : {}),
                ...(version !== undefined ? { version } : {}),
              },
            );
            const nonce = crypto.randomBytes(16).toString("base64url");
            const cspMeta = buildScreenCsp(nonce, false);
            const cspHeader = buildScreenCsp(nonce, true);
            const html = injectDesignScreenScript(loaded.rawHtml, {
              designId: loaded.designId,
              screenId: loaded.screenId,
              nonce,
              cspMeta,
            });
            return {
              status: 200,
              rawBody: html,
              contentType: "text/html; charset=utf-8",
              headers: {
                "Content-Security-Policy": cspHeader,
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Cache-Control": rev ? "private, max-age=31536000, immutable" : "no-store",
              },
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status = msg.includes("not found") || msg.includes("Unknown") ? 404 : 400;
            return { status, body: { error: msg } };
          }
        },
      });
    },
  };
}
