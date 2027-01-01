import { existsSync } from "node:fs";
import path from "node:path";
import { isThreadId, type OwnerId, type PagesClient } from "@pitchfork/core";
import type { PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import { dispatchPage, operations, pageMethods, snake } from "../pages-api.js";
import { PagesStore } from "../pages-store.js";
import { currentBranch, topicsStoreFor } from "./topics.js";

// Embedded clients, HTTP and MCP must share the same Git queue and SQLite connection.
const stores = new WeakMap<PitchforkRuntime, PagesStore>();

export function pagesStoreFor(runtime: PitchforkRuntime): PagesStore {
  let store = stores.get(runtime);
  if (!store) {
    store = new PagesStore(runtime.store.dataDir, () => runtime.emitPagesUpdated());
    stores.set(runtime, store);
  }
  return store;
}

function storeFor(runtime: PitchforkRuntime): PagesStore {
  return pagesStoreFor(runtime);
}

export function closePages(runtime: PitchforkRuntime): void {
  const store = stores.get(runtime);
  if (!store) return;
  stores.delete(runtime);
  store.close();
}

export function pagesClient(runtime: PitchforkRuntime, owner?: OwnerId): PagesClient {
  const store = () => storeFor(runtime);
  const actor = owner ?? "human";
  const ledger = runtime.store.ledger;
  return {
    pagesList: (input) => store().pagesList(input),
    pagesRead: (input) => store().pagesRead(input, owner === undefined),
    pagesCreate: async (input) => {
      const threadId = owner ?? "main";
      const thread = threadId === "main" ? null : ledger.getThread(threadId);
      const branch = currentBranch(
        ledger.getActiveSegment(threadId)?.cwd ?? thread?.cwd ?? runtime.config.defaultCwd,
      );
      const { topicId, ...createInput } = input;
      const created = await store().pagesCreate(
        {
          ...createInput,
          threadId,
          rootThreadId: thread?.rootAncestorId ?? threadId,
          wikiPaths: [...(thread?.wikiPaths ?? ["/root.md"])],
          ...(branch ? { gitBranch: branch } : {}),
        },
        actor,
      );
      const topics = topicsStoreFor(runtime);
      if (topics) {
        topics.autoAttachAssetToTopic("page", created.id, {
          explicitTopicId: topicId,
          threadId,
        });
      } else if (topicId?.trim()) {
        console.warn(
          `[pages] Cannot attach page ${created.id} to explicit topic ${topicId}: topics extension is not loaded`,
        );
      }
      return created;
    },
    pagesEdit: (input) => store().pagesEdit(input, actor),
    pagesPin: (input) => store().pagesPin(input, actor),
    pagesArchive: (input) => store().pagesArchive(input, actor),
    pagesSync: (input) => store().pagesSync(input),
    pagesRestore: (input) => store().pagesRestore(input, actor),
    pagesRevisions: (input) => store().pagesRevisions(input),
    pagesDiff: (input) => store().pagesDiff(input),
    pagesComments: (input) => store().pagesComments(input),
    pagesCommentAdd: (input) => store().pagesCommentAdd(input, actor),
    pagesCommentUpdate: (input) => store().pagesCommentUpdate(input, actor),
    pagesCommentDelete: (input) => store().pagesCommentDelete(input),
    pagesCommentReply: (input) => store().pagesCommentReply(input, actor),
    pagesCommentResolve: (input) => store().pagesCommentResolve(input, actor),
    async pagesSendToAgent({ pageId }) {
      const page = await store().pagesRead({ id: pageId });
      const comments = page.comments.filter((c) => c.status === "open");
      if (!comments.length) throw new Error("No open comments to send");
      const message = [
        `Open comments on ${page.title} (${page.id}). Read the page with pages_read.`,
        ...comments.map((c) =>
          [
            `[${c.id}] ${c.author}`,
            ...(c.sectionHeading ? [`Section: ${c.sectionHeading}`] : []),
            ...(c.quote ? [c.quote.replace(/^/gm, "> ")] : []),
            c.body,
          ].join("\n"),
        ),
      ].join("\n\n");
      const thread = isThreadId(page.threadId) ? ledger.getThread(page.threadId) : null;
      if (
        thread &&
        !thread.sealedAt &&
        thread.status !== "landed" &&
        thread.status !== "discarded" &&
        !runtime.isScheduledReflection(thread)
      ) {
        await runtime.sendThreadMessage(thread.id, message, undefined, "async");
        return { threadId: thread.id, count: comments.length };
      }
      await runtime.sendMainMessage(message);
      return { threadId: "main", count: comments.length };
    },
  };
}

export function createPagesExtension(): PitchforkExtension {
  return {
    id: "pages",
    name: "Pages",
    version: "0.1.0",
    description: "Versioned Markdown pages and anchored comments.",
    async setup(api) {
      const { runtime } = api;
      api.registerService({
        start() {},
        async stop() {
          const store = stores.get(runtime);
          if (!store) return;
          try {
            await store.sync();
          } catch {
            // Drain best-effort before closing SQLite.
          }
          closePages(runtime);
        },
      });
      if (existsSync(path.join(runtime.store.dataDir, "pages"))) await storeFor(runtime).sync();
      for (const method of pageMethods) {
        const { fields, required, tool } = operations[method];
        if (!tool) continue;
        api.registerTool(
          {
            name: snake(method),
            description: tool,
            supervisorOnly: false,
            inputSchema: {
              type: "object",
              additionalProperties: false,
              required: required.map(snake),
              properties: Object.fromEntries(Object.entries(fields).map(([k, v]) => [snake(k), v])),
            },
          },
          ({ ownerId }, args) => {
            if (ownerId !== "main") {
              const thread = runtime.store.ledger.getThread(ownerId);
              if (!thread || thread.sealedAt || runtime.isScheduledReflection(thread)) {
                throw new Error(
                  "Pages unavailable for sealed, missing or scheduled reflection threads",
                );
              }
            }
            return dispatchPage(pagesClient(runtime, ownerId), method, args, true);
          },
        );
      }
    },
  };
}
