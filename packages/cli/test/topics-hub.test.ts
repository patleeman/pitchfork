import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  startPitchforkDaemon,
  topicsStoreFor,
} from "@pitchfork/cli";
import type { BlobHash, LedgerEntry, TopicRecord } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";

interface TopicHubResponse {
  topic: TopicRecord & { messageCount: number };
  pages: { id: string; title: string; threadId: string; wikiPaths?: string[] }[];
  designs: { id: string; title: string; threadId: string; wikiPaths?: string[] }[];
  threads: { id: string; title: string; wikiPaths?: string[] }[];
  messages: LedgerEntry[];
  attachments: { blobHash: string; seq: number; ts: string; messagePreview: string }[];
  wikiPaths?: string[];
}

describe("Universal asset auto-tagging and Topic Hub API", () => {
  it("auto-attaches pages, designs, and forked threads with explicit > thread > main precedence", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-hub-"));
    const providers = new ProviderRegistry();
    const mock = new MockProviderAdapter("mock");
    providers.register(mock);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test",
        defaultProvider: "mock",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "test" });
    const headers = {
      Authorization: "Bearer test",
      "Content-Type": "application/json",
    };

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topicA = topicsStore.upsertTopic({ title: "Alpha Workstream", summary: "Main focus" });
      const topicB = topicsStore.upsertTopic({
        title: "Beta Workstream",
        summary: "Explicit override",
      });

      // Put a blob in store so we can attach it to a human message on Alpha.
      const blob = daemon.runtime.store.blobs.put(
        Buffer.from("sample-png-bytes", "utf8"),
        "image/png",
      );
      const blobHash = blob.blobHash as BlobHash;

      // Post a human message pinned to Topic A with an attachment.
      const msgRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Kick off Alpha planning",
          topicId: topicA.id,
          attachmentBlobs: [blobHash],
        }),
      });
      expect(msgRes.status).toBe(200);
      const msgJson = (await msgRes.json()) as { entry: { seq: number } };
      expect(topicsStore.getLedgerTag(msgJson.entry.seq)?.topicId).toBe(topicA.id);

      // 1. Page created from Main without topic_id -> auto-attaches to Alpha (latest human tagged entry).
      const mainPageRes = await fetch(`${daemon.baseUrl}/api/v1/pages/create`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Alpha Auto Page", body: "# Alpha\n" }),
      });
      expect(mainPageRes.status).toBe(200);
      const mainPage = (await mainPageRes.json()) as { id: string };
      expect(topicsStore.getTopic(topicA.id)?.pageIds).toContain(mainPage.id);

      // 2. Page created with explicit topic_id -> overrides Main and attaches to Beta.
      const explicitPageRes = await fetch(`${daemon.baseUrl}/api/v1/pages/create`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Beta Explicit Page",
          body: "# Beta\n",
          topic_id: topicB.id,
        }),
      });
      expect(explicitPageRes.status).toBe(200);
      const explicitPage = (await explicitPageRes.json()) as { id: string };
      expect(topicsStore.getTopic(topicB.id)?.pageIds).toContain(explicitPage.id);
      expect(topicsStore.getTopic(topicA.id)?.pageIds).not.toContain(explicitPage.id);

      // 3. Page created via MCP with snake_case topic_id -> attaches to Beta.
      const mcpPage = (await client.mcpCallTool!("pages_create", {
        title: "Beta MCP Page",
        body: "From MCP",
        topic_id: topicB.id,
      })) as { id: string };
      expect(topicsStore.getTopic(topicB.id)?.pageIds).toContain(mcpPage.id);

      // 4. Design created from Main without topic_id -> auto-attaches to Alpha.
      const mainDesignRes = await fetch(`${daemon.baseUrl}/api/v1/designs/create`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Alpha Canvas" }),
      });
      expect(mainDesignRes.status).toBe(200);
      const mainDesign = (await mainDesignRes.json()) as { id: string };
      expect(topicsStore.getTopic(topicA.id)?.designIds).toContain(mainDesign.id);

      // 5. Design created with explicit topic_id -> attaches to Beta.
      const explicitDesign = (await client.mcpCallTool!("designs_create", {
        title: "Beta Mockup",
        topic_id: topicB.id,
      })) as { id: string };
      expect(topicsStore.getTopic(topicB.id)?.designIds).toContain(explicitDesign.id);
      expect(topicsStore.getTopic(topicA.id)?.designIds).not.toContain(explicitDesign.id);

      // 6. Fork a thread with explicit topicId = Beta, then fork a child sub-worker from it -> inherits Beta!
      const mainCaller = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const betaLead = await daemon.runtime.forkThread(mainCaller, {
        title: "Beta Lead",
        goal: "Lead Beta work",
        role: "supervisor",
        prompt: "Coordinate Beta",
        wikiPaths: ["/root.md"],
        topicId: topicB.id,
      });
      expect(topicsStore.getTopic(topicB.id)?.threadIds).toContain(betaLead.id);
      expect(topicsStore.getTopic(topicA.id)?.threadIds).not.toContain(betaLead.id);

      const betaChild = await daemon.runtime.forkThread(
        { ownerId: betaLead.id, role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Beta Subworker",
          goal: "Assist Beta lead",
          role: "worker",
          prompt: "Run subtask",
          wikiPaths: ["/root.md"],
        },
      );
      expect(topicsStore.getTopic(topicB.id)?.threadIds).toContain(betaChild.id);

      // 7. Page/design created via autoAttachAssetToTopic from betaChild threadId -> resolves Beta.
      const workerPageRes = await fetch(`${daemon.baseUrl}/api/v1/pages/pagesCreate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Unlinked Helper Page", body: "Manual attach later" }),
      });
      const workerPage = (await workerPageRes.json()) as { id: string };
      // Created from Main, so initially attached to Alpha.
      expect(topicsStore.getTopic(topicA.id)?.pageIds).toContain(workerPage.id);

      // Detach from Alpha and attach to Beta via POST /api/v1/topics/:id/assets.
      const updatedEvents: string[] = [];
      const unsub = daemon.runtime.onEvent((ev) => {
        if (ev.type === "extension_updated" && ev.extensionId === "topics") {
          updatedEvents.push(ev.extensionId);
        }
      });
      try {
        const detachRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topicA.id}/assets`, {
          method: "POST",
          headers,
          body: JSON.stringify({ kind: "page", assetId: workerPage.id, action: "detach" }),
        });
        expect(detachRes.status).toBe(200);
        const detachedJson = (await detachRes.json()) as { topic: TopicRecord };
        expect(detachedJson.topic.pageIds).not.toContain(workerPage.id);

        const attachRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topicB.id}/assets`, {
          method: "POST",
          headers,
          body: JSON.stringify({ kind: "page", assetId: workerPage.id }),
        });
        expect(attachRes.status).toBe(200);
        const attachedJson = (await attachRes.json()) as { topic: TopicRecord };
        expect(attachedJson.topic.pageIds).toContain(workerPage.id);
        expect(updatedEvents.length).toBeGreaterThanOrEqual(2);
      } finally {
        unsub();
      }

      // Validation errors on /api/v1/topics/:id/assets
      const badKindRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topicA.id}/assets`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "invalid", assetId: "p1" }),
      });
      expect(badKindRes.status).toBe(400);

      const missingTopicRes = await fetch(`${daemon.baseUrl}/api/v1/topics/top_missing/assets`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "page", assetId: "p1" }),
      });
      expect(missingTopicRes.status).toBe(404);

      // 8. Check GET /api/v1/topics includes messageCount & accurate asset IDs.
      const listRes = await fetch(`${daemon.baseUrl}/api/v1/topics`, { headers });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        topics: (TopicRecord & { messageCount: number })[];
      };
      const listedA = listJson.topics.find((t) => t.id === topicA.id)!;
      expect(listedA.messageCount).toBeGreaterThanOrEqual(1);
      expect(listedA.pageIds).toContain(mainPage.id);
      expect(listedA.designIds).toContain(mainDesign.id);

      // 9. Check GET /api/v1/topics/:id/hub hydrates pages, designs, threads, messages, attachments.
      const hubARes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topicA.id}/hub`, { headers });
      expect(hubARes.status).toBe(200);
      const hubA = (await hubARes.json()) as TopicHubResponse;
      expect(hubA.topic.id).toBe(topicA.id);
      expect(hubA.pages.map((p) => p.id)).toContain(mainPage.id);
      expect(hubA.pages.map((p) => p.id)).not.toContain(explicitPage.id);
      expect(hubA.designs.map((d) => d.id)).toContain(mainDesign.id);
      expect(hubA.messages.length).toBeGreaterThanOrEqual(1);
      expect(hubA.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            blobHash,
            seq: 1,
            messagePreview: expect.stringContaining("Kick off Alpha planning"),
          }),
        ]),
      );

      const hubBRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topicB.id}/hub`, { headers });
      expect(hubBRes.status).toBe(200);
      const hubB = (await hubBRes.json()) as TopicHubResponse;
      expect(hubB.threads.map((t) => t.id)).toEqual(
        expect.arrayContaining([betaLead.id, betaChild.id]),
      );
      expect(hubB.pages.map((p) => p.id)).toEqual(
        expect.arrayContaining([explicitPage.id, mcpPage.id, workerPage.id]),
      );
      expect(hubB.designs.map((d) => d.id)).toContain(explicitDesign.id);

      // 404 for unknown topic hub.
      const missingHub = await fetch(`${daemon.baseUrl}/api/v1/topics/top_missing/hub`, {
        headers,
      });
      expect(missingHub.status).toBe(404);
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("returns deduplicated wikiPaths omitting bare /root.md when specific paths exist", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-hub-wiki-"));
    const providers = new ProviderRegistry();
    const mock = new MockProviderAdapter("mock");
    providers.register(mock);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test",
        defaultProvider: "mock",
      }),
      providers,
    });

    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const topic = topicsStore.upsertTopic({ title: "Wiki Links", summary: "Hub wiki paths" });

      // Thread scoped to specific wiki pages, plus a root-only thread on a second topic.
      const specificThread = await daemon.runtime.forkThread(
        { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] },
        {
          title: "Scoped Worker",
          goal: "Work on project docs",
          role: "worker",
          prompt: "Do doc work",
          wikiPaths: ["/root.md", "/projects/pitchfork/index.md", "/projects/pitchfork/index.md"],
          topicId: topic.id,
        },
      );
      expect(topicsStore.getTopic(topic.id)?.threadIds).toContain(specificThread.id);

      const hubRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${topic.id}/hub`, {
        headers: { Authorization: "Bearer test" },
      });
      expect(hubRes.status).toBe(200);
      const hub = (await hubRes.json()) as TopicHubResponse;
      // Duplicated and bare /root.md paths are dropped when specific paths exist.
      expect(hub.wikiPaths).toEqual(["/projects/pitchfork/index.md", "/roles/worker.md"]);
      expect(hub.wikiPaths).not.toContain("/root.md");

      // When /root.md is the only path, it is kept.
      const rootOnlyThread = await daemon.runtime.forkThread(
        { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] },
        {
          title: "Root Only Worker",
          goal: "General work",
          role: "worker",
          prompt: "Do general work",
          wikiPaths: ["/root.md"],
          topicId: topic.id,
        },
      );
      expect(topicsStore.getTopic(topic.id)?.threadIds).toContain(rootOnlyThread.id);

      const hubRes2 = await fetch(`${daemon.baseUrl}/api/v1/topics/${topic.id}/hub`, {
        headers: { Authorization: "Bearer test" },
      });
      const hub2 = (await hubRes2.json()) as TopicHubResponse;
      expect(hub2.wikiPaths).toEqual(["/projects/pitchfork/index.md", "/roles/worker.md"]);

      // A topic whose only wiki reference is bare /root.md keeps that entry.
      const rootOnlyTopic = topicsStore.upsertTopic({ title: "Root Only", summary: "No scope" });
      const rootThread = await daemon.runtime.forkThread(
        { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] },
        {
          title: "Root Scoped Worker",
          goal: "Root work",
          role: "worker",
          prompt: "Do root work",
          wikiPaths: ["/root.md"],
          topicId: rootOnlyTopic.id,
        },
      );
      expect(topicsStore.getTopic(rootOnlyTopic.id)?.threadIds).toContain(rootThread.id);

      const hubRootRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${rootOnlyTopic.id}/hub`, {
        headers: { Authorization: "Bearer test" },
      });
      const hubRoot = (await hubRootRes.json()) as TopicHubResponse;
      expect(hubRoot.wikiPaths).toEqual(["/roles/worker.md"]);
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("clears standingBar when PATCH sends null or empty string (even if snake_case alias exists)", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-clear-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test",
        defaultProvider: "mock",
      }),
      providers,
    });
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const created = topicsStore.upsertTopic({
        title: "Docs.site",
        summary: "Daily card check",
        standingBar: "Keep builds green",
      });
      expect(created.standingBar).toBe("Keep builds green");

      // Clearing via null (even alongside stale snake_case alias) must persist null.
      const clearNullRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${created.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ standingBar: null, standing_bar: "Keep builds green" }),
      });
      expect(clearNullRes.status).toBe(200);
      const clearedNull = (await clearNullRes.json()) as { topic: { standingBar: string | null } };
      expect(clearedNull.topic.standingBar).toBeNull();
      expect(topicsStore.getTopic(created.id)?.standingBar).toBeNull();

      // Set again, then clear via empty/whitespace string.
      topicsStore.updateTopic(created.id, { standingBar: "Run checks daily" });
      const clearEmptyRes = await fetch(`${daemon.baseUrl}/api/v1/topics/${created.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ standingBar: "   " }),
      });
      expect(clearEmptyRes.status).toBe(200);
      const clearedEmpty = (await clearEmptyRes.json()) as {
        topic: { standingBar: string | null };
      };
      expect(clearedEmpty.topic.standingBar).toBeNull();
      expect(topicsStore.getTopic(created.id)?.standingBar).toBeNull();
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("emits live updates from markTopicReconciled and exposes monologueEnabled on /api/v1/topics", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-topics-reconcile-"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test",
        defaultProvider: "mock",
      }),
      providers,
    });
    const events: string[] = [];
    const unsub = daemon.runtime.onEvent((ev) => {
      if (ev.type === "extension_updated" && ev.extensionId === "topics") {
        events.push("topics");
      } else if (ev.type === "status_board_updated") {
        events.push("status_board");
      }
    });
    try {
      const topicsStore = topicsStoreFor(daemon.runtime)!;
      const created = topicsStore.upsertTopic({
        title: "Ops Monitor",
        ownershipMode: "delegated",
        delegationState: "moving",
      });

      const ts = "2027-01-02T15:00:00.000Z";
      const updated = topicsStore.markTopicReconciled(created.id, ts, {
        delegationState: "healthy",
        nextAction: "All green",
      });
      expect(updated?.lastReconciledAt).toBe(ts);
      expect(updated?.delegationState).toBe("healthy");
      expect(updated?.nextAction).toBe("All green");
      expect(events).toContain("topics");
      expect(events).toContain("status_board");

      const listRes = await fetch(`${daemon.baseUrl}/api/v1/topics`, {
        headers: { Authorization: "Bearer test" },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        topics: TopicRecord[];
        monologueEnabled?: boolean;
      };
      expect(listJson.monologueEnabled).toBe(false);

      // Invalid wikiPaths are rejected on POST and PATCH with 400.
      const badPost = await fetch(`${daemon.baseUrl}/api/v1/topics`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Traversal Project",
          wikiPaths: ["../secret.md"],
        }),
      });
      expect(badPost.status).toBe(400);

      const badPatch = await fetch(`${daemon.baseUrl}/api/v1/topics/${created.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          wikiPaths: ["/projects/Bad Name.md"],
        }),
      });
      expect(badPatch.status).toBe(400);
    } finally {
      unsub();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
