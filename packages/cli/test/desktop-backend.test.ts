import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createHttpPitchforkClient,
  createPitchforkBackup,
  loadDaemonConfig,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DesignsStore } from "../src/designs-store.js";
import { anchor } from "../src/pages-index.js";
import { PagesStore } from "../src/pages-store.js";

async function startTestDaemon(apiToken = "desktop-secret") {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-desktop-"));
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultProvider: "mock",
    }),
    providers,
  });
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };
  const cleanup = async () => {
    await daemon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { daemon, dataDir, headers, apiToken, cleanup };
}

describe("Pitchfork Desktop backend support", () => {
  it("handles CORS headers and OPTIONS preflight for Tauri, loopback, and same-host Tailscale origins", async () => {
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      const allowedOrigins = [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:5173",
        "http://127.0.0.1:1420",
        "http://[::1]:5173",
      ];

      for (const origin of allowedOrigins) {
        const preflight = await fetch(`${daemon.baseUrl}/api/v1/status`, {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Authorization, Content-Type",
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
        expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");
        expect(preflight.headers.get("access-control-allow-headers")).toContain("Content-Type");

        const health = await fetch(`${daemon.baseUrl}/health`, {
          headers: { Origin: origin },
        });
        expect(health.status).toBe(200);
        expect(health.headers.get("access-control-allow-origin")).toBe(origin);
        expect(health.headers.get("vary")).toBe("Origin");
      }

      // Unrelated *.ts.net origin hitting loopback without matching host is refused.
      const unrelatedTs = await fetch(`${daemon.baseUrl}/api/v1/status`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://unrelated.other-tailnet.ts.net",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(unrelatedTs.status).toBe(403);
      expect(unrelatedTs.headers.get("access-control-allow-origin")).toBeNull();

      // Disallowed origins must NOT receive Access-Control-Allow-Origin.
      const disallowed = await fetch(`${daemon.baseUrl}/api/v1/status`, {
        method: "GET",
        headers: { ...headers, Origin: "https://evil.example.com" },
      });
      expect(disallowed.status).toBe(200);
      expect(disallowed.headers.get("access-control-allow-origin")).toBeNull();
      expect(disallowed.headers.get("vary")).toBe("Origin");

      // /ext/* preflight also works without auth.
      const extPreflight = await fetch(`${daemon.baseUrl}/ext/designs/screen/dsn_1/1a`, {
        method: "OPTIONS",
        headers: { Origin: "tauri://localhost" },
      });
      expect(extPreflight.status).toBe(204);
      expect(extPreflight.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    } finally {
      await cleanup();
    }

    // Same-host Tailscale origin works when host tailnet hostname is known, while unrelated *.ts.net is rejected.
    const tsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ts-origin-"));
    const tsProviders = new ProviderRegistry();
    tsProviders.register(new MockProviderAdapter("mock"));
    const tsDaemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: tsDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "ts-secret",
        mcpPublicUrl: "https://workstation.example-tailnet.ts.net/mcp",
        defaultProvider: "mock",
      }),
      providers: tsProviders,
    });
    try {
      const sameHost = await fetch(`${tsDaemon.baseUrl}/api/v1/status`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://workstation.example-tailnet.ts.net",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(sameHost.status).toBe(204);
      expect(sameHost.headers.get("access-control-allow-origin")).toBe(
        "https://workstation.example-tailnet.ts.net",
      );

      const otherHost = await fetch(`${tsDaemon.baseUrl}/api/v1/status`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://other-node.example-tailnet.ts.net",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(otherHost.status).toBe(403);
      expect(otherHost.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await tsDaemon.close();
      fs.rmSync(tsDir, { recursive: true, force: true });
    }
  });

  it("supports Page draft comments, updates, deletion, replies (HTTP + MCP), prefix/suffix anchoring, and legacy migration", async () => {
    // 1. Prefix/suffix anchor disambiguation + detached flag.
    const doc = [
      "# Overview",
      "alpha target beta",
      "gamma target delta",
      "# Details",
      "epsilon",
    ].join("\n");
    const disambiguated = anchor(doc, {
      id: "pc_1",
      pageId: "pg_1",
      author: "human",
      body: "Fix second occurrence",
      status: "open",
      quote: "target",
      quotePrefix: "gamma ",
      quoteSuffix: " delta",
      createdAt: "",
      updatedAt: "",
    });
    expect(disambiguated.line).toBe(3);
    expect(disambiguated.anchored).toBe(true);
    expect(disambiguated.state).toBe("open");
    expect(disambiguated.replies).toEqual([]);

    const detached = anchor(doc, {
      id: "pc_2",
      pageId: "pg_1",
      author: "human",
      body: "Stale quote",
      status: "open",
      quote: "removed phrase",
      sectionHeading: "Details",
      createdAt: "",
      updatedAt: "",
    });
    expect(detached.line).toBe(4);
    expect(detached.anchored).toBe(false);

    // 2. Legacy comments.json without `state` or `replies` hydrates cleanly.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-legacy-comments-"));
    try {
      const store1 = new PagesStore(legacyDir, () => {});
      const created = await store1.pagesCreate(
        {
          title: "Legacy",
          body: "Hello world",
          threadId: "main",
          rootThreadId: "main",
          wikiPaths: [],
        },
        "main",
      );
      store1.close();
      fs.writeFileSync(
        path.join(legacyDir, "ext/pages/comments.json"),
        JSON.stringify([
          {
            id: "pc_legacy1",
            pageId: created.id,
            author: "human",
            body: "Old note",
            status: "open",
            quote: "Hello",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
      );
      const store2 = new PagesStore(legacyDir, () => {});
      try {
        const list = await store2.pagesComments({ pageId: created.id });
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
          id: "pc_legacy1",
          state: "open",
          status: "open",
          replies: [],
          anchored: true,
          line: 1,
        });
      } finally {
        store2.close();
      }
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 3. Full HTTP + MCP lifecycle on live daemon.
    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    try {
      const page = await client.pagesCreate({
        title: "Spec Draft",
        body: "# Intro\nFirst paragraph.\nSecond paragraph.",
        kind: "spec",
      });

      const draft = await client.pagesCommentAdd({
        pageId: page.id,
        body: "Tighten wording",
        state: "draft",
        sectionHeading: "Intro",
        quote: "First paragraph.",
        quoteSuffix: "\nSecond",
      });
      expect(draft.state).toBe("draft");
      expect(draft.status).toBe("draft");
      expect(draft.createdRev).toBe(page.rev);
      expect(draft.sentAt).toBeUndefined();
      expect(draft.replies).toEqual([]);
      expect(draft.anchored).toBe(true);

      // Human pagesRead sees draft + draftCommentCount, MCP pages_read hides unsent drafts.
      const humanRead = await client.pagesRead({ id: page.id });
      expect(humanRead.draftCommentCount).toBe(1);
      expect(humanRead.openCommentCount).toBe(0);
      expect(humanRead.comments.map((c) => c.id)).toContain(draft.id);

      const agentRead = (await client.mcpCallTool!("pages_read", { id: page.id })) as {
        comments: unknown[];
      };
      expect(agentRead.comments).toEqual([]);

      // Update draft comment body.
      const updated = await client.pagesCommentUpdate({
        pageId: page.id,
        commentId: draft.id,
        body: "Tighten opening sentence",
      });
      expect(updated.body).toBe("Tighten opening sentence");
      expect(updated.state).toBe("draft");

      // Add a second draft and delete it.
      const tempDraft = await client.pagesCommentAdd({
        pageId: page.id,
        body: "Delete me",
        state: "draft",
      });
      const delRes = await client.pagesCommentDelete({
        pageId: page.id,
        commentId: tempDraft.id,
      });
      expect(delRes).toEqual({ deleted: true, commentId: tempDraft.id });

      // Agent replies via MCP tool `pages_comment_reply`.
      const replied = (await client.mcpCallTool!("pages_comment_reply", {
        page_id: page.id,
        comment_id: draft.id,
        body: "Updated in next revision.",
      })) as { replies: Array<{ author: string; body: string }> };
      expect(replied.replies).toHaveLength(1);
      expect(replied.replies[0]).toMatchObject({
        author: "main",
        body: "Updated in next revision.",
      });

      // HTTP pagesCommentReply also works.
      const humanReplyRes = await fetch(`${daemon.baseUrl}/api/v1/pages/pagesCommentReply`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          pageId: page.id,
          commentId: draft.id,
          body: "Looks good!",
        }),
      });
      expect(humanReplyRes.status).toBe(200);
      const humanReplied = (await humanReplyRes.json()) as {
        replies: Array<{ author: string; body: string }>;
      };
      expect(humanReplied.replies).toHaveLength(2);
      expect(humanReplied.replies[1]?.author).toBe("human");
    } finally {
      await client.close();
      await cleanup();
    }
  });

  it("persists Git-backed Designs, exposes MCP tools + HTTP RPC + sandboxed screen iframe + WS events + backup + topics", async () => {
    const { daemon, dataDir, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });

    const wsEvents: string[] = [];
    const ws = new WebSocket(
      `${daemon.baseUrl.replace(/^http/, "ws")}/api/ws?token=${encodeURIComponent(apiToken)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (buf) => {
      try {
        const parsed = JSON.parse(buf.toString("utf8")) as { type?: string };
        if (parsed.type) wsEvents.push(parsed.type);
      } catch {
        // ignore
      }
    });

    try {
      // Create design via MCP.
      const created = (await client.mcpCallTool!("designs_create", {
        title: "Settings Shell",
        slug: "settings-shell",
      })) as { id: string; slug: string; title: string };
      expect(created.id).toMatch(/^dsn_/);
      expect(created.slug).toBe("settings-shell");

      await vi.waitFor(() => expect(wsEvents).toContain("designs_updated"));

      // Write screen v1 and v2 via MCP `designs_write_screen`.
      const v1 = (await client.mcpCallTool!("designs_write_screen", {
        design_id: created.id,
        screen_id: "1a",
        round: 1,
        title: "Compact Sidebar",
        caption: "Initial layout",
        html: "<!doctype html><html><body><button id='save'>Save v1</button></body></html>",
        viewport: { width: 1280, height: 800, preset: "desktop" },
        verve: { lintPassed: true, warnings: 0 },
      })) as { screen: { version: number; htmlRev: string } };
      expect(v1.screen.version).toBe(1);

      const v2 = (await client.mcpCallTool!("designs_write_screen", {
        design_id: created.id,
        screen_id: "1a",
        round: 1,
        title: "Compact Sidebar",
        html: "<!doctype html><html><body><button id='save'>Save v2</button></body></html>",
      })) as { screen: { version: number; htmlRev: string } };
      expect(v2.screen.version).toBe(2);
      expect(v2.screen.htmlRev).not.toBe(v1.screen.htmlRev);

      // Verify Git trailers (`Design-Id` and `Screen-Id`) on disk.
      const gitLog = execFileSync("git", ["log", "-n", "3", "--format=%B"], {
        cwd: path.join(dataDir, "designs"),
        encoding: "utf8",
      });
      expect(gitLog).toContain(`Design-Id: ${created.id}`);
      expect(gitLog).toContain("Screen-Id: 1a");

      // HTTP RPC: moveScreen, revisions, restore.
      const moveRes = await fetch(`${daemon.baseUrl}/api/v1/designs/moveScreen`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          screenId: "1a",
          position: { x: 120, y: 40 },
        }),
      });
      expect(moveRes.status).toBe(200);
      const moved = (await moveRes.json()) as {
        screens: Array<{ id: string; position?: { x: number; y: number } }>;
      };
      expect(moved.screens[0]?.position).toEqual({ x: 120, y: 40 });

      const revRes = await fetch(`${daemon.baseUrl}/api/v1/designs/revisions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: created.id, screenId: "1a" }),
      });
      expect(revRes.status).toBe(200);
      const revisions = (await revRes.json()) as Array<{ sha: string; screenId?: string }>;
      expect(revisions.length).toBeGreaterThanOrEqual(2);
      const firstScreenSha = revisions.at(-1)!.sha;

      // Serve iframe HTML with injected fkDesign bridge and strict CSP.
      const iframeRes = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/1a`,
        { headers: { Authorization: `Bearer ${apiToken}`, Origin: "tauri://localhost" } },
      );
      expect(iframeRes.status).toBe(200);
      expect(iframeRes.headers.get("content-type")).toContain("text/html");
      expect(iframeRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(iframeRes.headers.get("content-security-policy")).toContain("tauri://localhost");
      expect(iframeRes.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
      const iframeHtml = await iframeRes.text();
      expect(iframeHtml).toContain("Save v2");
      expect(iframeHtml).toContain('data-fk-design="bridge"');
      expect(iframeHtml).toContain('ns:"fkDesign"');

      // Historical revision fetch via `?rev=`.
      const oldIframeRes = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/1a?rev=${firstScreenSha}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(oldIframeRes.status).toBe(200);
      expect(oldIframeRes.headers.get("cache-control")).toContain("immutable");
      expect(await oldIframeRes.text()).toContain("Save v1");

      // Non-destructive restore back to v1.
      const restoreRes = await fetch(`${daemon.baseUrl}/api/v1/designs/restore`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: created.id, sha: firstScreenSha, screenId: "1a" }),
      });
      expect(restoreRes.status).toBe(200);
      const afterRestoreHtml = await (
        await fetch(`${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/1a`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        })
      ).text();
      expect(afterRestoreHtml).toContain("Save v1");

      // Design comments via HTTP RPC + MCP reply/resolve.
      const addCommentRes = await fetch(`${daemon.baseUrl}/api/v1/designs/commentAdd`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          screenId: "1a",
          state: "draft",
          body: "Increase button contrast",
          selector: "#save",
          elementRole: "button",
          elementName: "Save v1",
          anchor: { x: 0.4, y: 0.25, elementX: 0.5, elementY: 0.5 },
        }),
      });
      expect(addCommentRes.status).toBe(200);
      const designComment = (await addCommentRes.json()) as {
        id: string;
        pin: number;
        state: string;
      };
      expect(designComment.id).toMatch(/^dc_/);
      expect(designComment.pin).toBe(1);
      expect(designComment.state).toBe("draft");

      // Reply and resolve via MCP.
      const mcpReplied = (await client.mcpCallTool!("designs_comment_reply", {
        design_id: created.id,
        comment_id: designComment.id,
        body: "Bumped contrast ratio to 7:1.",
      })) as { replies: Array<{ body: string }> };
      expect(mcpReplied.replies).toHaveLength(1);

      const mcpResolved = (await client.mcpCallTool!("designs_comment_resolve", {
        design_id: created.id,
        comment_id: designComment.id,
        resolution_note: "Fixed in v3",
      })) as { state: string; resolutionNote?: string };
      expect(mcpResolved.state).toBe("resolved");
      expect(mcpResolved.resolutionNote).toBe("Fixed in v3");

      // Delete comment via HTTP RPC.
      const delCommentRes = await fetch(`${daemon.baseUrl}/api/v1/designs/commentDelete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ designId: created.id, commentId: designComment.id }),
      });
      expect(delCommentRes.status).toBe(200);

      // Delete screen via HTTP RPC.
      const delScreenRes = await fetch(`${daemon.baseUrl}/api/v1/designs/deleteScreen`, {
        method: "POST",
        headers,
        body: JSON.stringify({ designId: created.id, screenId: "1a" }),
      });
      expect(delScreenRes.status).toBe(200);
      const afterDel = (await delScreenRes.json()) as { screens: unknown[] };
      expect(afterDel.screens).toHaveLength(0);

      // Topics supports `design_ids` / `designIds`.
      const topic = (await client.mcpCallTool!("topics_upsert", {
        title: "Desktop Shell",
        design_ids: [created.id],
      })) as { topic: { designIds: string[] } };
      expect(topic.topic.designIds).toEqual([created.id]);

      // Backup archives `designs/` cleanly.
      const backup = createPitchforkBackup({ dataDir });
      const tarEntries = execFileSync("tar", ["-tzf", backup.archivePath], {
        encoding: "utf8",
      });
      expect(tarEntries).toContain("designs/settings-shell/design.json");

      // DesignsStore reloads cleanly after disposable SQLite deletion.
      const freshStore = new DesignsStore(dataDir, () => {});
      try {
        const listed = await freshStore.designsList({ query: "Settings" });
        expect(listed.map((d) => d.id)).toContain(created.id);
      } finally {
        freshStore.close();
      }
    } finally {
      ws.close();
      await client.close();
      await cleanup();
    }
  });

  it("dispatches unified POST /api/v1/reviews/send (mixed + fallbackToMain) and serves GET /api/v1/library", async () => {
    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    try {
      // Create a worker thread, then land it so we can test fallbackToMain.
      const worker = await client.forkThread!({
        title: "Design Pass",
        goal: "Produce draft page and design",
        role: "worker",
        prompt: "Create draft artifacts",
      });
      await client.waitThreads!([worker.id], 10_000);
      await client.landThread!(worker.id, "Draft artifacts complete");

      // Create a Page and a Design owned by main, plus a Topic linking both.
      const page = await client.pagesCreate({
        title: "Navigation Spec",
        body: "# Nav\nKeep titlebar minimal.",
        kind: "spec",
      });
      const pageDraft = await client.pagesCommentAdd({
        pageId: page.id,
        state: "draft",
        sectionHeading: "Nav",
        quote: "Keep titlebar minimal.",
        body: "Mention 24px status bar too.",
      });

      const design = (await client.mcpCallTool!("designs_create", {
        title: "Navigation Mockups",
      })) as { id: string };
      await client.mcpCallTool!("designs_write_screen", {
        design_id: design.id,
        screen_id: "1a",
        title: "Option A",
        html: "<html><body><header>Top</header></body></html>",
      });
      const designDraft = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/commentAdd`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            designId: design.id,
            screenId: "1a",
            state: "draft",
            body: "Tighten header padding",
            selector: "header",
            region: { x1: 0.1, y1: 0.0, x2: 0.9, y2: 0.1 },
          }),
        })
      ).json()) as { id: string };

      const topic = (await client.mcpCallTool!("topics_upsert", {
        title: "Workbench Navigation",
        page_ids: [page.id],
        design_ids: [design.id],
      })) as { topic: { id: string } };

      // Check GET /api/v1/library BEFORE sending review: 2 drafts, 0 open.
      const libBefore = (await (
        await fetch(`${daemon.baseUrl}/api/v1/library`, { headers })
      ).json()) as {
        draftCount: number;
        openCount: number;
        pages: Array<{ id: string; topicIds: string[]; draftCount: number }>;
        designs: Array<{ id: string; topicIds: string[]; draftCount: number }>;
        items: Array<{ artifactKind: string; id: string }>;
        topics: Array<{ id: string }>;
      };
      expect(libBefore.draftCount).toBe(2);
      expect(libBefore.openCount).toBe(0);
      expect(libBefore.pages[0]?.topicIds).toEqual([topic.topic.id]);
      expect(libBefore.designs[0]?.topicIds).toEqual([topic.topic.id]);
      expect(libBefore.items).toHaveLength(2);

      // Send mixed review targeting the already-landed worker -> falls back cleanly to main!
      const sendRes = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          artifactKind: "mixed",
          items: [
            { artifactKind: "page", artifactId: page.id, commentIds: [pageDraft.id] },
            { artifactKind: "design", artifactId: design.id, commentIds: [designDraft.id] },
          ],
          targetThreadId: worker.id,
          summary: "Batch review for navigation spec and option A",
        }),
      });
      expect(sendRes.status).toBe(200);
      const receipt = (await sendRes.json()) as {
        ok: boolean;
        reviewBatchId: string;
        targetThreadId: string;
        sentCount: number;
        fallbackToMain: boolean;
      };
      expect(receipt).toMatchObject({
        ok: true,
        targetThreadId: "main",
        sentCount: 2,
        fallbackToMain: true,
      });
      expect(receipt.reviewBatchId).toMatch(/^rev_/);

      // Verify both comments transitioned from draft -> open with sentAt & reviewBatchId.
      const pageComments = await client.pagesComments({ pageId: page.id });
      expect(pageComments[0]).toMatchObject({
        id: pageDraft.id,
        state: "open",
        status: "open",
        reviewBatchId: receipt.reviewBatchId,
      });
      expect(pageComments[0]?.sentAt).toBeTruthy();

      const designComments = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/comments`, {
          method: "POST",
          headers,
          body: JSON.stringify({ designId: design.id }),
        })
      ).json()) as Array<{ id: string; state: string; reviewBatchId?: string; sentAt?: string }>;
      expect(designComments[0]).toMatchObject({
        id: designDraft.id,
        state: "open",
        reviewBatchId: receipt.reviewBatchId,
      });
      expect(designComments[0]?.sentAt).toBeTruthy();

      // Verify structured message reached Main ledger.
      const ledger = await client.readLedger({ limit: 20 });
      const reviewEntry = ledger.entries.find(
        (e) => e.kind === "message" && e.role === "human" && e.text.includes(receipt.reviewBatchId),
      );
      expect(reviewEntry).toBeDefined();
      const reviewText = reviewEntry!.kind === "message" ? reviewEntry!.text : "";
      expect(reviewText).toContain(page.id);
      expect(reviewText).toContain(design.id);
      expect(reviewText).toContain("Mention 24px status bar too.");
      expect(reviewText).toContain("Tighten header padding");

      // Check GET /api/v1/library AFTER sending review: 0 drafts, 2 open.
      const libAfter = (await (
        await fetch(`${daemon.baseUrl}/api/v1/library`, { headers })
      ).json()) as { draftCount: number; openCount: number };
      expect(libAfter.draftCount).toBe(0);
      expect(libAfter.openCount).toBe(2);

      // Single-artifact shorthand targeting an active Branch dispatches directly without fallback.
      const branch = await client.forkThread!({
        interactive: true,
        title: "Live Review Branch",
      });
      const secondDraft = await client.pagesCommentAdd({
        pageId: page.id,
        state: "draft",
        body: "Check branch routing",
      });
      const branchRes = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          artifactKind: "page",
          artifactId: page.id,
          commentIds: [secondDraft.id],
          targetThreadId: branch.id,
        }),
      });
      expect(branchRes.status).toBe(200);
      expect(await branchRes.json()).toMatchObject({
        ok: true,
        targetThreadId: branch.id,
        sentCount: 1,
        fallbackToMain: false,
      });
    } finally {
      await client.close();
      await cleanup();
    }
  });

  it("proxies POST /api/v1/audio/transcribe for raw audio and multipart uploads and fails cleanly when unreachable", async () => {
    const { daemon, apiToken, cleanup } = await startTestDaemon();
    const prevEnv = process.env["PITCHFORK_TRANSCRIBE_URL"];

    let receivedModel = "";
    let receivedFileBytes = 0;
    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        try {
          const body = Buffer.concat(chunks);
          const synthetic = new Request("http://localhost/v1/audio/transcriptions", {
            method: "POST",
            headers: { "content-type": String(req.headers["content-type"] ?? "") },
            body,
          });
          const form = await synthetic.formData();
          receivedModel = String(form.get("model") ?? "");
          const file = form.get("file");
          receivedFileBytes =
            file && typeof file !== "string" ? (await file.arrayBuffer()).byteLength : 0;
          const out = JSON.stringify({ text: "hello from dictation" });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(out);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const addr = mockUpstream.address();
    const mockPort = typeof addr === "object" && addr ? addr.port : 0;

    try {
      process.env["PITCHFORK_TRANSCRIBE_URL"] =
        `http://127.0.0.1:${mockPort}/v1/audio/transcriptions`;

      // 1. Raw binary audio payload
      const rawRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "audio/wav",
        },
        body: Buffer.from("RIFF-fake-wav-payload"),
      });
      expect(rawRes.status).toBe(200);
      expect(await rawRes.json()).toEqual({ text: "hello from dictation" });
      expect(receivedModel).toBe("transcribe");
      expect(receivedFileBytes).toBe(Buffer.byteLength("RIFF-fake-wav-payload"));

      // 2. multipart/form-data upload
      const form = new FormData();
      form.append(
        "file",
        new Blob([Buffer.from("ogg-bytes-123")], { type: "audio/ogg" }),
        "clip.ogg",
      );
      form.append("mimeType", "audio/ogg");
      const mpRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
        body: form,
      });
      expect(mpRes.status).toBe(200);
      expect(await mpRes.json()).toEqual({ text: "hello from dictation" });
      expect(receivedModel).toBe("transcribe");
      expect(receivedFileBytes).toBe(Buffer.byteLength("ogg-bytes-123"));

      // 3. Unreachable upstream returns clean 502 JSON error
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      const failRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "audio/webm",
        },
        body: Buffer.from("fake-webm"),
      });
      expect(failRes.status).toBe(502);
      const failJson = (await failRes.json()) as { error?: string };
      expect(failJson.error).toMatch(/unreachable/i);
    } finally {
      if (prevEnv === undefined) delete process.env["PITCHFORK_TRANSCRIBE_URL"];
      else process.env["PITCHFORK_TRANSCRIBE_URL"] = prevEnv;
      try {
        mockUpstream.close();
      } catch {
        // already closed
      }
      await cleanup();
    }
  });

  it("exposes Desktop HTTP parity for inbox claim and approval approve/deny endpoints", async () => {
    const { daemon, headers, cleanup } = await startTestDaemon();
    try {
      // Seed pending approvals via ledger and resolve them with POST /approve & /deny.
      const approval1 = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: { tool: "shell", command: "ls" },
      });
      const approveRes = await fetch(
        `${daemon.baseUrl}/api/v1/approvals/${encodeURIComponent(approval1.id)}/approve`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ decision: "allow" }),
        },
      );
      expect(approveRes.status).toBe(200);
      expect(await approveRes.json()).toMatchObject({
        approval: { id: approval1.id, status: "approved" },
      });

      const approval2 = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: { tool: "shell", command: "rm -rf /" },
      });
      const denyRes = await fetch(
        `${daemon.baseUrl}/api/v1/approvals/${encodeURIComponent(approval2.id)}/deny`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "Unsafe" }),
        },
      );
      expect(denyRes.status).toBe(200);
      expect(await denyRes.json()).toMatchObject({
        approval: { id: approval2.id, status: "denied" },
      });

      // Inbox claim endpoint works cleanly over HTTP JSON.
      const claimRes = await fetch(`${daemon.baseUrl}/api/v1/inbox/claim`, {
        method: "POST",
        headers,
        body: JSON.stringify({ bundle: true }),
      });
      expect(claimRes.status).toBe(200);
      expect(await claimRes.json()).toHaveProperty("items");

      // Core TUI parity GET endpoints respond 200.
      for (const route of [
        "/api/v1/status",
        "/api/v1/snapshot",
        "/api/v1/inbox",
        "/api/v1/providers",
        "/api/v1/ledger",
        "/api/v1/search?q=test",
        "/api/v1/settings",
        "/api/v1/settings/schema",
        "/api/v1/wiki/tree",
        "/api/v1/wiki/node?path=/root.md",
        "/api/v1/wiki/proposals",
        "/api/v1/threads",
        "/api/v1/approvals",
        "/api/v1/extensions",
      ]) {
        const res = await fetch(`${daemon.baseUrl}${route}`, { headers });
        expect(res.status, `expected 200 for ${route}`).toBe(200);
      }
    } finally {
      await cleanup();
    }
  });

  it("blocks untrusted browser origins on tokenless HTTP, all HTTP mutations, OPTIONS preflights, and WebSocket upgrades", async () => {
    // 1. Tokenless daemon: evil Origin and Sec-Fetch-Site: cross-site are blocked on reads, writes, preflight, and WS.
    const tokenlessDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tokenless-"));
    const providers1 = new ProviderRegistry();
    providers1.register(new MockProviderAdapter("mock"));
    const tokenless = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: tokenlessDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers: providers1,
    });

    try {
      // Disallowed preflight returns 403 without ACAO.
      const badPreflight = await fetch(`${tokenless.baseUrl}/api/v1/status`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      });
      expect(badPreflight.status).toBe(403);
      expect(badPreflight.headers.get("access-control-allow-origin")).toBeNull();

      // Tokenless GET from untrusted Origin is rejected with 403.
      const badGet = await fetch(`${tokenless.baseUrl}/api/v1/status`, {
        headers: { Origin: "https://evil.example.com" },
      });
      expect(badGet.status).toBe(403);

      // Opaque Origin: null is rejected.
      const nullOrigin = await fetch(`${tokenless.baseUrl}/api/v1/status`, {
        headers: { Origin: "null" },
      });
      expect(nullOrigin.status).toBe(403);

      // Tokenless POST with Sec-Fetch-Site: cross-site (no Origin) is rejected.
      const badCrossSite = await fetch(`${tokenless.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ text: "hi" }),
      });
      expect(badCrossSite.status).toBe(403);

      // Tokenless WebSocket upgrade from untrusted Origin is rejected with 403.
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${tokenless.baseUrl.replace(/^http/, "ws")}/api/ws`, {
            headers: { Origin: "https://evil.example.com" },
          });
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("unexpected-response", (_req, res) => {
            reject(new Error(`WS_STATUS_${res.statusCode}`));
          });
          ws.once("error", reject);
        }),
      ).rejects.toThrow("WS_STATUS_403");

      // Native client without Origin AND allowlisted Tauri Origin still work cleanly.
      const nativeGet = await fetch(`${tokenless.baseUrl}/api/v1/status`);
      expect(nativeGet.status).toBe(200);
      const tauriGet = await fetch(`${tokenless.baseUrl}/api/v1/status`, {
        headers: { Origin: "tauri://localhost", "Sec-Fetch-Site": "cross-site" },
      });
      expect(tauriGet.status).toBe(200);
      expect(tauriGet.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    } finally {
      await tokenless.close();
      fs.rmSync(tokenlessDir, { recursive: true, force: true });
    }

    // 2. Authenticated daemon: CSRF guard STILL blocks mutating POST & WS from evil Origin, and exact allowedOrigins pinning works.
    const pinnedDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-pinned-"));
    const providers2 = new ProviderRegistry();
    providers2.register(new MockProviderAdapter("mock"));
    const pinned = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: pinnedDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "pin-secret",
        allowedOrigins: ["https://exact.tailnet.ts.net"],
        defaultProvider: "mock",
      }),
      providers: providers2,
    });
    try {
      const authHeaders = {
        Authorization: "Bearer pin-secret",
        "Content-Type": "application/json",
      };
      // Mutating POST from evil Origin blocked even with valid Bearer token.
      const csrfPost = await fetch(`${pinned.baseUrl}/api/v1/main/reset`, {
        method: "POST",
        headers: { ...authHeaders, Origin: "https://evil.example.com" },
      });
      expect(csrfPost.status).toBe(403);

      // Non-pinned ts.net origin blocked when allowedOrigins is explicitly pinned.
      const unpinnedTs = await fetch(`${pinned.baseUrl}/api/v1/main/reset`, {
        method: "POST",
        headers: { ...authHeaders, Origin: "https://other.tailnet.ts.net" },
      });
      expect(unpinnedTs.status).toBe(403);

      // Exact pinned origin succeeds (and Tauri + loopback stay usable).
      const pinnedOk = await fetch(`${pinned.baseUrl}/api/v1/status`, {
        headers: { ...authHeaders, Origin: "https://exact.tailnet.ts.net" },
      });
      expect(pinnedOk.status).toBe(200);
      expect(pinnedOk.headers.get("access-control-allow-origin")).toBe(
        "https://exact.tailnet.ts.net",
      );
      const tauriOk = await fetch(`${pinned.baseUrl}/api/v1/status`, {
        headers: { ...authHeaders, Origin: "tauri://localhost" },
      });
      expect(tauriOk.status).toBe(200);
      expect(tauriOk.headers.get("access-control-allow-origin")).toBe("tauri://localhost");

      // WS upgrade from evil Origin rejected even with valid ?token=.
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(
            `${pinned.baseUrl.replace(/^http/, "ws")}/api/ws?token=pin-secret`,
            { headers: { Origin: "https://evil.example.com" } },
          );
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("unexpected-response", (_req, res) => {
            reject(new Error(`WS_STATUS_${res.statusCode}`));
          });
          ws.once("error", reject);
        }),
      ).rejects.toThrow("WS_STATUS_403");
    } finally {
      await pinned.close();
      fs.rmSync(pinnedDir, { recursive: true, force: true });
    }
  });

  it("enforces Design screen token hygiene, nonce-only CSP, screenHtml RPC, version lookup, size caps, and Git failure rollback", async () => {
    const { daemon, dataDir, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    try {
      const created = (await client.mcpCallTool!("designs_create", {
        title: "Security Audit Screen",
        slug: "security-audit",
      })) as { id: string };

      await client.mcpCallTool!("designs_write_screen", {
        design_id: created.id,
        screen_id: "s1",
        title: "Screen One",
        html: "<!doctype html><html><head><title>v1</title></head><body><h1>Version One</h1><script>alert('xss')</script></body></html>",
      });
      await client.mcpCallTool!("designs_write_screen", {
        design_id: created.id,
        screen_id: "s1",
        title: "Screen One",
        html: "<!doctype html><html><head><title>v2</title></head><body><h1>Version Two</h1></body></html>",
      });

      // 1. HTTP screen route NEVER accepts ?token= for auth (401 without Authorization header).
      const queryOnlyRes = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/s1?token=${encodeURIComponent(apiToken)}`,
      );
      expect(queryOnlyRes.status).toBe(401);

      // 2. Even WITH Authorization header, passing ?token= in the query string is rejected with 400.
      const queryWithHeaderRes = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/s1?token=${encodeURIComponent(apiToken)}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(queryWithHeaderRes.status).toBe(400);

      // 3. Authenticated GET /ext/designs/screen uses strict nonce CSP (no unsafe-inline scripts, no https img-src) and private caching on rev.
      const revs = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/revisions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ id: created.id, screenId: "s1" }),
        })
      ).json()) as Array<{ sha: string }>;
      const v1Sha = revs.at(-1)!.sha;

      const revGet = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/s1?rev=${encodeURIComponent(v1Sha)}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(revGet.status).toBe(200);
      const cacheControl = revGet.headers.get("cache-control") ?? "";
      expect(cacheControl).toContain("private");
      expect(cacheControl).not.toContain("public");
      const cspHeader = revGet.headers.get("content-security-policy") ?? "";
      expect(cspHeader).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
      expect(cspHeader).not.toContain("script-src 'unsafe-inline'");
      expect(cspHeader).not.toContain("img-src data: https:");
      const revHtml = await revGet.text();
      expect(revHtml).toContain("Version One");
      expect(revHtml).toContain('<meta http-equiv="Content-Security-Policy"');
      expect(revHtml).toContain('data-fk-design="bridge" nonce=');
      expect(revHtml).toContain("ev.source!==window.parent");
      expect(revHtml).toContain('window.addEventListener("blur",resetDrag)');

      // 4. Authenticated POST /api/v1/designs/screenHtml supports rev AND numeric version lookup cleanly.
      const htmlV1Res = await fetch(`${daemon.baseUrl}/api/v1/designs/screenHtml`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          screenId: "s1",
          version: 1,
          session: "sess_abc",
          targetOrigin: "tauri://localhost",
        }),
      });
      expect(htmlV1Res.status).toBe(200);
      const htmlV1 = (await htmlV1Res.json()) as {
        version: number;
        html: string;
        rawHtml: string;
        csp: string;
      };
      expect(htmlV1.version).toBe(1);
      expect(htmlV1.rawHtml).toContain("Version One");
      expect(htmlV1.rawHtml).not.toContain('data-fk-design="bridge"');
      expect(htmlV1.html).toContain('data-fk-design="bridge" nonce=');
      expect(htmlV1.html).toContain('"session":"sess_abc"');
      expect(htmlV1.html).toContain('"targetOrigin":"tauri://localhost"');
      expect(htmlV1.csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);

      // Version 1 query param on GET route also resolves v1 HTML.
      const verGet = await fetch(
        `${daemon.baseUrl}/ext/designs/screen/${encodeURIComponent(created.id)}/s1?version=1`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      );
      expect(verGet.status).toBe(200);
      expect(await verGet.text()).toContain("Version One");

      // 4b. CSP meta is ALWAYS prepended BEFORE authored markup even when tags precede <head>.
      await fetch(`${daemon.baseUrl}/api/v1/designs/writeScreen`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          screenId: "s_prehead",
          title: "Prehead",
          html: "<script>window.__evil=1</script><head><title>Late</title></head><body>ok</body>",
        }),
      });
      const preheadRes = await fetch(`${daemon.baseUrl}/api/v1/designs/screenHtml`, {
        method: "POST",
        headers,
        body: JSON.stringify({ designId: created.id, screenId: "s_prehead" }),
      });
      expect(preheadRes.status).toBe(200);
      const preheadPayload = (await preheadRes.json()) as { html: string };
      const cspIdx = preheadPayload.html.indexOf('http-equiv="Content-Security-Policy"');
      const scriptIdx = preheadPayload.html.indexOf("<script>window.__evil=1</script>");
      expect(cspIdx).toBeGreaterThanOrEqual(0);
      expect(scriptIdx).toBeGreaterThan(cspIdx);

      // 5. Screen HTML exceeding 4 MiB cap returns 413.
      const oversizedHtml = `<html><body>${"x".repeat(4 * 1024 * 1024 + 128)}</body></html>`;
      const oversizedRes = await fetch(`${daemon.baseUrl}/api/v1/designs/writeScreen`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          designId: created.id,
          screenId: "s1",
          html: oversizedHtml,
        }),
      });
      expect(oversizedRes.status).toBe(413);

      // 6. Git commit failure restores prior design.json and screen HTML on disk cleanly.
      const lockFile = path.join(dataDir, "designs", ".git", "index.lock");
      fs.writeFileSync(lockFile, "locked");
      try {
        const failWriteRes = await fetch(`${daemon.baseUrl}/api/v1/designs/writeScreen`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            designId: created.id,
            screenId: "s1",
            html: "<html><body><h1>Corrupted v3</h1></body></html>",
          }),
        });
        expect(failWriteRes.status).toBeGreaterThanOrEqual(400);
      } finally {
        fs.rmSync(lockFile, { force: true });
      }
      const afterFailHtml = fs.readFileSync(
        path.join(dataDir, "designs", "security-audit", "s1.html"),
        "utf8",
      );
      expect(afterFailHtml).toContain("Version Two");
      expect(afterFailHtml).not.toContain("Corrupted v3");
    } finally {
      await client.close();
      await cleanup();
    }
  });

  it("reverts failed review delivery surgically without clobbering concurrent edits, replies, deletions, or resolutions, and supports idempotent retries", async () => {
    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    try {
      const page = await client.pagesCreate({
        title: "Concurrent Review Page",
        body: "# Plan\nAlpha line.\nBeta line.",
      });
      const pCommentA = await client.pagesCommentAdd({
        pageId: page.id,
        state: "draft",
        body: "Original page note A",
      });
      const pCommentB = await client.pagesCommentAdd({
        pageId: page.id,
        state: "draft",
        body: "Original page note B (will be deleted)",
      });

      const design = (await client.mcpCallTool!("designs_create", {
        title: "Concurrent Review Design",
      })) as { id: string };
      await client.mcpCallTool!("designs_write_screen", {
        design_id: design.id,
        screen_id: "s1",
        html: "<html><body><div>Box</div></body></html>",
      });
      const dCommentC = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/commentAdd`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            designId: design.id,
            screenId: "s1",
            state: "draft",
            body: "Original design note C",
          }),
        })
      ).json()) as { id: string };
      const dCommentD = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/commentAdd`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            designId: design.id,
            screenId: "s1",
            state: "draft",
            body: "Original design note D (will be resolved)",
          }),
        })
      ).json()) as { id: string };

      // 1. Structured 4xx errors on invalid/missing IDs (mutates nothing).
      const badShape = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ targetThreadId: "main", notes: [] }),
      });
      expect(badShape.status).toBe(400);
      expect(await badShape.json()).toMatchObject({ code: "INVALID_REVIEW_REQUEST" });

      const missingComment = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          items: [
            { artifactKind: "page", artifactId: page.id, commentIds: [pCommentA.id, "pc_missing"] },
          ],
        }),
      });
      expect(missingComment.status).toBe(404);
      expect(await missingComment.json()).toMatchObject({
        code: "COMMENT_NOT_FOUND",
        missingCommentIds: ["pc_missing"],
      });
      // pCommentA was NOT mutated because validation ran before marking sent.
      expect(
        (await client.pagesComments({ pageId: page.id })).find((c) => c.id === pCommentA.id)?.state,
      ).toBe("draft");

      // 2. Simulate concurrent edit, reply, delete, and resolve while delivery is in flight and then fails.
      const sendSpy = vi
        .spyOn(daemon.runtime, "sendMainMessage")
        .mockImplementationOnce(async () => {
          // Concurrent edit + reply on Page comment A.
          await client.pagesCommentUpdate({
            pageId: page.id,
            commentId: pCommentA.id,
            body: "Concurrently edited page note A",
          });
          await fetch(`${daemon.baseUrl}/api/v1/pages/pagesCommentReply`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              pageId: page.id,
              commentId: pCommentA.id,
              body: "Concurrent reply on A",
            }),
          });
          // Concurrent delete of Page comment B.
          await client.pagesCommentDelete({ pageId: page.id, commentId: pCommentB.id });

          // Concurrent edit + reply on Design comment C.
          await fetch(`${daemon.baseUrl}/api/v1/designs/commentUpdate`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              designId: design.id,
              commentId: dCommentC.id,
              body: "Concurrently edited design note C",
            }),
          });
          await fetch(`${daemon.baseUrl}/api/v1/designs/commentReply`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              designId: design.id,
              commentId: dCommentC.id,
              body: "Concurrent reply on C",
            }),
          });
          // Concurrent resolve of Design comment D.
          await fetch(`${daemon.baseUrl}/api/v1/designs/commentResolve`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              designId: design.id,
              commentId: dCommentD.id,
              resolutionNote: "Resolved while sending",
            }),
          });
          throw new Error("Simulated provider delivery failure");
        });

      const failedSend = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          items: [
            { artifactKind: "page", artifactId: page.id, commentIds: [pCommentA.id, pCommentB.id] },
            {
              artifactKind: "design",
              artifactId: design.id,
              commentIds: [dCommentC.id, dCommentD.id],
            },
          ],
          targetThreadId: "main",
        }),
      });
      expect(failedSend.status).toBe(502);
      expect(await failedSend.json()).toMatchObject({ code: "DELIVERY_FAILED" });
      sendSpy.mockRestore();

      // Verify Page comments after surgical rollback:
      const pageAfter = await client.pagesComments({ pageId: page.id });
      const afterA = pageAfter.find((c) => c.id === pCommentA.id);
      expect(afterA).toBeDefined();
      expect(afterA!.state).toBe("draft");
      expect(afterA!.sentAt).toBeUndefined();
      expect(afterA!.reviewBatchId).toBeUndefined();
      expect(afterA!.body).toBe("Concurrently edited page note A");
      expect(afterA!.replies.map((r) => r.body)).toEqual(["Concurrent reply on A"]);
      // Deleted comment B must NOT be resurrected!
      expect(pageAfter.find((c) => c.id === pCommentB.id)).toBeUndefined();

      // Verify Design comments after surgical rollback:
      const designAfter = (await (
        await fetch(`${daemon.baseUrl}/api/v1/designs/comments`, {
          method: "POST",
          headers,
          body: JSON.stringify({ designId: design.id }),
        })
      ).json()) as Array<{
        id: string;
        state: string;
        body: string;
        sentAt?: string;
        reviewBatchId?: string;
        replies: Array<{ body: string }>;
      }>;
      const afterC = designAfter.find((c) => c.id === dCommentC.id);
      expect(afterC).toBeDefined();
      expect(afterC!.state).toBe("draft");
      expect(afterC!.sentAt).toBeUndefined();
      expect(afterC!.reviewBatchId).toBeUndefined();
      expect(afterC!.body).toBe("Concurrently edited design note C");
      expect(afterC!.replies.map((r) => r.body)).toEqual(["Concurrent reply on C"]);
      // Concurrently resolved comment D must stay resolved!
      const afterD = designAfter.find((c) => c.id === dCommentD.id);
      expect(afterD?.state).toBe("resolved");

      // 3. Idempotent retry with explicit reviewBatchId delivers exactly once.
      const idempotentBatchId = "rev_01IDEMPOTENTTESTBATCH01";
      const ok1 = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          reviewBatchId: idempotentBatchId,
          items: [{ artifactKind: "page", artifactId: page.id, commentIds: [pCommentA.id] }],
          targetThreadId: "main",
        }),
      });
      expect(ok1.status).toBe(200);
      const receipt1 = (await ok1.json()) as {
        reviewBatchId: string;
        sentCommentIds: string[];
      };
      expect(receipt1.reviewBatchId).toBe(idempotentBatchId);
      expect(receipt1.sentCommentIds).toEqual([pCommentA.id]);

      const ok2 = await fetch(`${daemon.baseUrl}/api/v1/reviews/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          reviewBatchId: idempotentBatchId,
          items: [{ artifactKind: "page", artifactId: page.id, commentIds: [pCommentA.id] }],
          targetThreadId: "main",
        }),
      });
      expect(ok2.status).toBe(200);
      expect(await ok2.json()).toEqual(receipt1);

      const ledgerEntries = (await client.readLedger({ limit: 50 })).entries.filter(
        (e) => e.kind === "message" && e.role === "human" && e.text.includes(idempotentBatchId),
      );
      expect(ledgerEntries).toHaveLength(1);
    } finally {
      await client.close();
      await cleanup();
    }
  });

  it("supports Tasks set_auto_advance action and rejects mismatched provider question/approval resolutions", async () => {
    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });
    try {
      // 1. Canonical Desktop Tasks action `set_auto_advance`.
      const offRes = await fetch(`${daemon.baseUrl}/api/v1/ext/tasks/actions/set_auto_advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({ autoAdvance: false }),
      });
      expect(offRes.status).toBe(200);
      expect(await offRes.json()).toMatchObject({
        ok: true,
        data: { settings: { autoAdvance: false } },
      });

      const stateOff = (await fetch(`${daemon.baseUrl}/api/v1/ext/tasks/actions/queue_state`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ownerId: "main" }),
      }).then((r) => r.json())) as { data: { settings: { autoAdvance: boolean } } };
      expect(stateOff.data.settings.autoAdvance).toBe(false);

      const onRes = await fetch(`${daemon.baseUrl}/api/v1/ext/tasks/actions/set_auto_advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({ autoAdvance: true }),
      });
      expect(onRes.status).toBe(200);
      expect(await onRes.json()).toMatchObject({
        ok: true,
        data: { settings: { autoAdvance: true } },
      });

      // Alias route `/api/v1/extensions/tasks/action` also works.
      const aliasRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/tasks/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "set_auto_advance", autoAdvance: false }),
      });
      expect(aliasRes.status).toBe(200);
      expect(await aliasRes.json()).toMatchObject({
        ok: true,
        data: { settings: { autoAdvance: false } },
      });

      // 2. Provider `user_question` rejects approval resolution and accepts user_question answers.
      const providerQuestion = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: {
          kind: "user_question",
          question: "Which target?",
          options: [
            { id: "opt_a", label: "Alpha" },
            { id: "opt_b", label: "Beta" },
          ],
        },
      });

      const wrongApprove = await fetch(
        `${daemon.baseUrl}/api/v1/approvals/${encodeURIComponent(providerQuestion.id)}/approve`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ decision: "allow" }),
        },
      );
      expect(wrongApprove.status).toBe(400);

      const rightAnswer = await fetch(
        `${daemon.baseUrl}/api/v1/approvals/${encodeURIComponent(providerQuestion.id)}/resolve`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ kind: "user_question", answers: ["opt_a"] }),
        },
      );
      expect(rightAnswer.status).toBe(200);
      expect(await rightAnswer.json()).toMatchObject({
        approval: { id: providerQuestion.id, status: "answered" },
      });

      // Conversely, a structured `approval` rejects `user_question` resolution.
      const providerApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: {
          kind: "approval",
          subject: "command",
          title: "Run tests",
        },
      });
      const wrongAnswer = await fetch(
        `${daemon.baseUrl}/api/v1/approvals/${encodeURIComponent(providerApproval.id)}/resolve`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ kind: "user_question", answers: ["yes"] }),
        },
      );
      expect(wrongAnswer.status).toBe(400);
    } finally {
      await client.close();
      await cleanup();
    }
  });

  it("decodes base64 JSON audio byte-for-byte, enforces 25 MiB cap and bounded upstream response, and redacts upstream URL on errors", async () => {
    const { daemon, headers, apiToken, cleanup } = await startTestDaemon();
    const prevEnv = process.env["PITCHFORK_TRANSCRIBE_URL"];

    let receivedBytes = Buffer.alloc(0);
    let receivedFilename = "";
    let respondHuge = false;

    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        if (respondHuge) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("A".repeat(1024 * 1024 + 64));
          return;
        }
        const body = Buffer.concat(chunks);
        const synthetic = new Request("http://localhost/v1/audio/transcriptions", {
          method: "POST",
          headers: { "content-type": String(req.headers["content-type"] ?? "") },
          body,
        });
        const form = await synthetic.formData();
        const file = form.get("file");
        if (file && typeof file !== "string") {
          receivedBytes = Buffer.from(await file.arrayBuffer());
          receivedFilename = "name" in file ? String(file.name) : "";
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "exact binary audio decoded" }));
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const addr = mockUpstream.address();
    const mockPort = typeof addr === "object" && addr ? addr.port : 0;
    const secretUpstreamUrl = `http://127.0.0.1:${mockPort}/v1/audio/transcriptions`;

    try {
      process.env["PITCHFORK_TRANSCRIBE_URL"] = secretUpstreamUrl;

      // 1. JSON base64 with arbitrary non-UTF-8 binary bytes preserves exact bytes.
      const binaryAudio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0x80, 0xfe, 0x42]);
      const jsonRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          audioBase64: binaryAudio.toString("base64"),
          mimeType: "audio/webm",
          filename: "../../recording.webm",
        }),
      });
      expect(jsonRes.status).toBe(200);
      expect(await jsonRes.json()).toEqual({ text: "exact binary audio decoded" });
      expect(receivedBytes.equals(binaryAudio)).toBe(true);
      expect(receivedFilename).toBe("recording.webm");

      // 2. Data-URL base64 prefix also decodes cleanly.
      const dataUrlRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          audioBase64: `data:audio/ogg;base64,${binaryAudio.toString("base64")}`,
        }),
      });
      expect(dataUrlRes.status).toBe(200);
      expect(receivedBytes.equals(binaryAudio)).toBe(true);

      // 3. Invalid base64 returns 400.
      const badB64 = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ audioBase64: "%%%not-base64%%%", mimeType: "audio/webm" }),
      });
      expect(badB64.status).toBe(400);

      // 4. Oversized body (> 25 MiB) returns 413.
      const tooBigStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${daemon.baseUrl}/api/v1/audio/transcribe`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiToken}`,
              "Content-Type": "audio/webm",
              "Content-Length": String(26 * 1024 * 1024),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(tooBigStatus).toBe(413);

      // 5. Bounded upstream response rejects > 1 MiB response cleanly with 502.
      respondHuge = true;
      const hugeRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          audioBase64: binaryAudio.toString("base64"),
          mimeType: "audio/webm",
        }),
      });
      expect(hugeRes.status).toBe(502);
      const hugeJson = (await hugeRes.json()) as { error?: string };
      expect(hugeJson.error).toMatch(/size limit/i);

      // 6. Unreachable upstream redacts configured upstreamUrl from error message and body.
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      const unreachableRes = await fetch(`${daemon.baseUrl}/api/v1/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          audioBase64: binaryAudio.toString("base64"),
          mimeType: "audio/webm",
        }),
      });
      expect(unreachableRes.status).toBe(502);
      const unreachableBody = (await unreachableRes.json()) as Record<string, unknown>;
      expect(String(unreachableBody["error"])).toMatch(/unreachable/i);
      expect(String(unreachableBody["error"])).not.toContain(secretUpstreamUrl);
      expect(unreachableBody["upstream"]).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env["PITCHFORK_TRANSCRIBE_URL"];
      else process.env["PITCHFORK_TRANSCRIBE_URL"] = prevEnv;
      try {
        mockUpstream.close();
      } catch {
        // already closed
      }
      await cleanup();
    }
  });
});
