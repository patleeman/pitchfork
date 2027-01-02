import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  createDirectPitchforkClient,
  createHttpPitchforkClient,
  createPagesExtension,
  createStdioRpcClient,
  loadDaemonConfig,
  runStdioRpcServer,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  ModelInfo,
  PitchforkClientEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { isBlobHash } from "@pitchfork/core";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-rpc-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeEchoProvider(id: string): ProviderAdapter {
  let n = 0;
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "auto"],
      reasoningLevels: ["low", "high"],
    }),
    health: async (): Promise<HealthStatus> => ({ status: "ready", version: "1.0.0" }),
    listModels: async (): Promise<readonly ModelInfo[]> => [
      { id: `${id}-fast`, label: `${id} Fast`, isDefault: true },
      { id: `${id}-pro`, label: `${id} Pro` },
    ],
    startSegment: async (config: SegmentConfig): Promise<ActiveSegment> => ({
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: id,
      nativeSessionId: `${id}_seg_${++n}`,
      restorable: true,
    }),
    resumeSegment: async (seg: SegmentRecord): Promise<ActiveSegment> => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      ...(seg.nativeSessionId !== undefined ? { nativeSessionId: seg.nativeSessionId } : {}),
      restorable: true,
    }),
    sendTurn: async function* (
      _seg: ActiveSegment,
      input: TurnInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield {
        kind: "text_delta",
        text: `[${id}:${input.options?.model ?? "default"}] ${input.text}`,
      };
      yield {
        kind: "turn_completed",
        status: "completed",
        finalText: `[${id}:${input.options?.model ?? "default"}] ${input.text}`,
      };
    },
    steerTurn: async function* (
      _seg: ActiveSegment,
      input: SteerInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed" };
    },
    resolveInteraction: async () => {},
    stopSegment: async (_seg: ActiveSegment, _intent: StopIntent) => {},
  };
}

describe("pitchfork --mode rpc (stdio NDJSON RPC)", () => {
  it("handles requests, model discovery, wiki reads, resets, and pushed live events over stdio streams", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(makeEchoProvider("codex"));
    providers.register(makeEchoProvider("pi"));

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });
    const direct = createDirectPitchforkClient(runtime, {
      defaultProvider: "codex",
      onClose: async () => {
        await runtime.shutdown();
        store.close();
      },
    });

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const serverDone = runStdioRpcServer(direct, {
      input: clientToServer,
      output: serverToClient,
      closeClientOnEnd: true,
    });

    const rpcClient = createStdioRpcClient({
      input: serverToClient,
      output: clientToServer,
      onClose: async () => {
        clientToServer.end();
      },
    });

    const pushedEvents: PitchforkClientEvent[] = [];
    rpcClient.subscribe((ev) => pushedEvents.push(ev));

    const status = await rpcClient.status();
    expect(status.defaultProvider).toBe("codex");
    expect(status.providers.map((p) => p.id)).toEqual(["codex", "pi"]);

    const models = await rpcClient.listModels("pi");
    expect(models.map((m) => m.id)).toEqual(["pi-fast", "pi-pro"]);

    const wikiTree = await rpcClient.wikiTree();
    expect(wikiTree.entries.map((e) => e.path)).toEqual([
      "/root.md",
      "/roles/reviewer.md",
      "/roles/supervisor.md",
      "/roles/worker.md",
      "/domains/engineering.md",
      "/domains/writing-style.md",
      "/skills/pitchfork-delegation.md",
      "/skills/pitchfork-extension-authoring.md",
      "/skills/pitchfork-main.md",
      "/skills/pitchfork-monologue.md",
      "/skills/pitchfork-tools.md",
      "/skills/pitchfork-visual-qa.md",
      "/skills/pitchfork-wiki.md",
      "/skills/pitchfork.md",
      "/monologue/notes.md",
      "/monologue/roster.md",
    ]);

    const rootNode = await rpcClient.wikiRead("/root.md");
    expect(rootNode.title).toBe("Pitchfork Operating Root");

    const updatedSettings = await rpcClient.updateSettings({
      defaultProvider: "pi",
      defaultModel: "pi-pro",
      pinnedModels: [{ provider: "pi", model: "pi-pro" }],
    });
    expect(updatedSettings.defaultModel).toBe("pi-pro");
    expect((await rpcClient.getSettings()).pinnedModels).toHaveLength(1);

    await rpcClient.reportClientActivity!({
      clientId: "rpc",
      state: "typing",
      surface: "selector",
    });
    const item = store.ledger.upsertInboxItem({
      sourceKind: "manual",
      sourceId: "rpc",
      priority: 20,
      title: "Review",
    });
    const att = store.ledger.createAttentionItem({
      kind: "decision",
      source: "ask_human",
      threadId: "main",
      title: "Review",
    });
    expect((await rpcClient.getInbox!()).summary.decision).toBe(1);
    store.ledger.resolveAttentionItem(att.item.id, "acknowledged");
    const later = new Date(Date.now() + 60_000).toISOString();
    expect((await rpcClient.snoozeInboxItem!(item.id, later)).deferredUntil).toBe(later);
    expect((await rpcClient.dismissInboxItem!(item.id)).status).toBe("dismissed");
    const next = store.ledger.upsertInboxItem({
      sourceKind: "manual",
      sourceId: "rpc2",
      priority: 10,
      title: "Resolve",
    });
    expect((await rpcClient.resolveInboxItem!(next.id)).status).toBe("resolved");
    expect((await rpcClient.getInbox!()).summary.total).toBe(0);
    expect(pushedEvents.some((e) => e.type === "inbox_updated")).toBe(true);
    await rpcClient.reportClientActivity!({ clientId: "rpc", state: "idle", surface: "selector" });

    const sent = await rpcClient.sendMain("hello over rpc", { provider: "pi", model: "pi-pro" });
    expect(sent.entry?.kind === "message" && sent.entry.text).toBe("[pi:pi-pro] hello over rpc");
    expect(sent.entry?.kind === "message" && sent.entry.model).toBe("pi-pro");

    // Verify pushed streaming events arrived over stdout.
    expect(pushedEvents.some((e) => e.type === "text_delta")).toBe(true);
    expect(pushedEvents.some((e) => e.type === "ledger_entry")).toBe(true);

    const resetSeg = await rpcClient.resetMain();
    expect(resetSeg.provider).toBe("pi");

    const ledger = await rpcClient.readLedger({ limit: 20 });
    expect(ledger.entries.some((e) => e.kind === "segment_sealed")).toBe(true);

    const side = await rpcClient.forkThread!({
      interactive: true,
      provider: "pi",
      model: "pi-pro",
    });
    expect(side).toMatchObject({ interactive: true, status: "waiting_human", wakeTier: "silent" });
    await rpcClient.sendThread(side.id, "one");
    await rpcClient.sendThread(side.id, "two");
    expect(
      (await rpcClient.readThread(side.id)).events
        .filter((e) => e.actor === "human")
        .map((e) => e.text),
    ).toEqual(["one", "two"]);
    await expect(rpcClient.closeInteractiveThread!(side.id, " finished ")).resolves.toMatchObject({
      status: "landed",
      landSummary: "finished",
      wakeTier: "silent",
    });
    await expect(rpcClient.sendThread(side.id, "sealed", { async: true })).rejects.toThrow(
      "sealed",
    );
    await rpcClient.close();
    await serverDone;
  });
});

it("reviews and preserves the same worktree across direct, HTTP and stdio clients", async () => {
  const repo = makeTempDir();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "tracked"), "before\n");
  fs.writeFileSync(path.join(repo, "old"), "rename\n");
  fs.writeFileSync(path.join(repo, "gone"), "delete\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const providers = new ProviderRegistry();
  providers.register(makeEchoProvider("codex"));
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir: makeTempDir(),
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "codex",
    }),
    providers,
    loadBuiltinExtensions: false,
    loadUserExtensions: false,
  });
  const http = createHttpPitchforkClient({ baseUrl: daemon.baseUrl });
  const direct = createDirectPitchforkClient(daemon.runtime, { defaultProvider: "codex" });
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runStdioRpcServer(direct, { input, output });
  const rpc = createStdioRpcClient({ input: output, output: input });
  try {
    const thread = await http.forkThread!({
      title: "Review",
      goal: "Review",
      prompt: "start",
      role: "worker",
      workspace: "worktree",
      cwd: repo,
    });
    const { id } = thread;
    const cwd = thread.cwd!;
    await direct.waitThreads!([id], 3000);
    expect(thread.baseSha).toBe(git(repo, "rev-parse", "HEAD").trim());
    await rpc.steerThread!(id, "verify", { interrupt: false });
    await direct.waitThreads!([id], 3000);
    fs.writeFileSync(path.join(cwd, "committed"), "saved\n");
    fs.writeFileSync(path.join(cwd, "tracked"), "committed version\n");
    git(cwd, "mv", "old", "new");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "worker");
    fs.writeFileSync(path.join(cwd, "staged"), "index\n");
    fs.writeFileSync(path.join(cwd, "tracked"), "index version\n");
    git(cwd, "add", "staged", "tracked");
    fs.writeFileSync(path.join(cwd, "tracked"), "before\n");
    const restored = await http.getThreadReview!(id);
    const versions = restored.files.filter((f) => f.path === "tracked");
    expect(versions.map((f) => f.version)).toEqual(["staged", "committed"]);
    expect((await http.getThreadFileDiff!(id, versions[0]!.previewKey!)).diff).toContain(
      "+index version",
    );
    expect((await rpc.getThreadFileDiff!(id, versions[1]!.previewKey!)).diff).toContain(
      "+committed version",
    );
    fs.unlinkSync(path.join(cwd, "gone"));
    fs.writeFileSync(path.join(cwd, "tracked"), "after\n");
    const odd = ":(glob)* #?\tname";
    fs.writeFileSync(path.join(cwd, odd), "untracked\n");
    const binary = Buffer.from([0, 1, 255]);
    fs.writeFileSync(path.join(cwd, "binary"), binary);
    const review = await http.getThreadReview!(id);
    expect(review).toEqual(await rpc.getThreadReview!(id));
    expect(review.worktreeNote).toContain("without merging");
    expect(review.summary).toContain("verify");
    expect(review.files.filter((f) => f.path === "tracked")).toHaveLength(3);
    expect((await direct.getThreadFileDiff!(id, "tracked")).diff).toContain("+after");
    expect(Object.fromEntries(review.files.map((f) => [f.path, f.status]))).toEqual({
      committed: "A",
      staged: "A",
      tracked: "M",
      [odd]: "?",
      binary: "B",
      gone: "D",
      new: "R",
    });
    expect(review.files.find((f) => f.path === "tracked")).toMatchObject({
      additions: 1,
      deletions: 1,
    });
    expect((await http.getThreadFileDiff!(id, odd)).diff).toContain("+untracked");
    expect((await rpc.getThreadFileDiff!(id, "new")).diff).toContain("rename from old");
    expect((await direct.getThreadFileDiff!(id, "binary")).binary).toBe(true);
    await expect(http.getThreadFileDiff!(id, "../tracked")).rejects.toThrow();
    expect(git(cwd, "diff", "--cached", "--name-only")).toBe("staged\ntracked\n");
    fs.writeFileSync(path.join(cwd, odd), "changed!!\n");
    const stale = { expectedRevision: review.revision };
    await expect(http.discardThread(id, "reject", stale)).rejects.toThrow(/stale/i);
    await expect(rpc.discardThread(id, "reject", stale)).rejects.toThrow(/stale/i);
    await expect(http.landThread!(id, "land", stale)).rejects.toThrow(/stale/i);
    fs.writeFileSync(path.join(cwd, "staged"), "later\n");
    const current = await direct.getThreadReview!(id);
    expect((await direct.getThreadFileDiff!(id, "staged")).diff).toContain("+later");
    const removeHook = daemon.runtime.onHook("thread.before_land", () => {
      fs.writeFileSync(path.join(cwd, "large"), "x".repeat(200_000));
      return { action: "proceed" };
    });
    await expect(
      rpc.landThread!(id, "land", { expectedRevision: current.revision }),
    ).rejects.toThrow(/stale/i);
    removeHook();
    const preview = await rpc.getThreadFileDiff!(id, "large");
    expect(preview.truncated).toBe(true);
    expect(preview.diff.length).toBeLessThan(150_000);
    const oversized = path.join(cwd, "oversized");
    fs.writeFileSync(oversized, "");
    fs.truncateSync(oversized, 33 * 1024 * 1024);
    await expect(direct.landThread!(id, "land")).rejects.toThrow(/32 MiB/);
    expect(fs.existsSync(oversized)).toBe(true);
    fs.unlinkSync(oversized);
    const verification = { checks: [{ name: "unit", passed: true }], wikiPaths: [] };
    for (const client of [http, rpc]) {
      for (const reviewerThreadId of ["", null]) {
        await expect(
          client.landThread!(id, "Malformed proof", {
            expectedRevision: preview.revision,
            verification: { ...verification, reviewerThreadId: reviewerThreadId as typeof id },
          }),
        ).rejects.toThrow("Invalid reviewerThreadId");
      }
    }
    const landed = await rpc.landThread!(id, "land", {
      expectedRevision: preview.revision,
      verification,
    });
    expect((await http.getThreadReview!(id)).verification).toEqual(verification);
    expect(landed.status).toBe("landed");
    expect(fs.existsSync(cwd)).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
    const store = daemon.runtime.store;
    const entry = store.ledger.readTail(1, ["thread_land"])[0];
    function patch(label: string) {
      const hash =
        entry?.kind === "thread_land" && entry.artifacts?.find((a) => a.label === label)?.value;
      if (!hash || !isBlobHash(hash)) throw new Error("Missing snapshot " + label);
      return store.blobs.get(hash)!;
    }
    expect(patch("worktree-staged.patch").toString()).toContain("+index");
    expect(patch("worktree-committed.patch").toString()).toContain("+saved");
    execFileSync("git", ["apply", "--binary", "-"], { cwd: repo, input: patch("worktree.patch") });
    expect(fs.readFileSync(path.join(repo, "binary"))).toEqual(binary);
    for (const [name, text] of Object.entries({
      committed: "saved\n",
      staged: "later\n",
      tracked: "after\n",
      [odd]: "changed!!\n",
      new: "rename\n",
      large: "x".repeat(200_000),
    }))
      expect(fs.readFileSync(path.join(repo, name), "utf8")).toBe(text);
    expect(fs.existsSync(path.join(repo, "gone"))).toBe(false);

    const shared = await direct.forkThread!({
      title: "Shared",
      goal: "Review",
      prompt: "start",
      role: "worker",
      cwd: repo,
    });
    await direct.waitThreads!([shared.id], 3000);
    const initial = await http.getThreadReview!(shared.id);
    expect(initial.files).toEqual([]);
    expect(initial.worktreeNote).toContain("No active managed Git worktree");
    expect(await http.steerThread!(shared.id, "follow up")).toMatchObject({
      steered: true,
      queued: true,
      mode: "queue",
    });
    await direct.waitThreads!([shared.id], 3000);
    const refreshed = await http.getThreadReview!(shared.id);
    expect(refreshed.summary).toContain("follow up");
    expect(
      (await http.discardThread(shared.id, "done", { expectedRevision: refreshed.revision }))
        .status,
    ).toBe("discarded");
  } finally {
    input.end();
    await done;
    await rpc.close();
    await http.close();
    await daemon.close();
  }
});

it("lands through Review only after submitting proof for the mounted verification gate", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const wiki = new GitWikiStore(path.join(dir, "wiki"));
  const providers = new ProviderRegistry();
  providers.register(makeEchoProvider("codex"));
  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({ defaultProvider: "codex" }),
  });
  try {
    const client = createDirectPitchforkClient(runtime, { defaultProvider: "codex" });
    const source = store.ledger.appendEntry({
      kind: "message",
      role: "human",
      actor: "human",
      text: "Require tests",
    });
    const page = "/projects/review/index.md";
    wiki.applyCommit(
      "upsert",
      page,
      `---
title: Review
summary: Test landing.
involvement: check-in
---

## Verification
- Run pnpm test.
`,
      { reason: "Test verification", sourceEntries: [`ledger:${source.id}`] },
    );
    const { id } = await client.forkThread!({
      title: "Review",
      goal: "Review",
      prompt: "start",
      role: "worker",
      wikiPaths: [page],
    });
    await client.waitThreads!([id], 3000);
    const review = await client.getThreadReview!(id);
    await expect(
      client.landThread!(id, review.summary || review.thread.title, {
        expectedRevision: review.revision,
      }),
    ).rejects.toThrow("Verification required");
    await client.landThread!(id, review.summary || review.thread.title, {
      expectedRevision: review.revision,
      verification: {
        checks: [{ name: "pnpm test", passed: true }],
        wikiPaths: review.thread.wikiPaths,
      },
    });
    expect(store.ledger.getThread(id)).toMatchObject({
      status: "landed",
      verification: {
        checks: [{ name: "pnpm test", passed: true }],
        wikiPaths: [page, "/roles/worker.md"],
      },
    });
  } finally {
    await runtime.shutdown();
    store.close();
  }
});

it("shares Pages and live events across MCP, HTTP, direct and stdio, preserving owner and comment IDs", async () => {
  const providers = new ProviderRegistry();
  providers.register(makeEchoProvider("codex"));
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir: makeTempDir(),
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "codex",
    }),
    providers,
    loadBuiltinExtensions: false,
    loadUserExtensions: false,
    extensions: [createPagesExtension()],
  });
  const { runtime, mcp } = daemon;
  const http = createHttpPitchforkClient({ baseUrl: daemon.baseUrl });
  const direct = createDirectPitchforkClient(runtime, { defaultProvider: "codex" });
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runStdioRpcServer(direct, { input, output, closeClientOnEnd: false });
  const rpc = createStdioRpcClient({ input: output, output: input });
  const events: string[] = [];
  http.subscribe((event) => events.push(event.type));
  const pushed: string[] = [];
  rpc.subscribe((event) => pushed.push(event.type));
  try {
    const cwd = makeTempDir();
    execFileSync("git", ["init", "-q", "-b", "pages-test"], { cwd });
    const worker = await http.forkThread!({
      title: "Write",
      goal: "Write",
      prompt: "start",
      role: "worker",
      cwd,
      wikiPaths: ["/root.md"],
    });
    await direct.waitThreads!([worker.id], 3000);
    const token = runtime.tokens.issue({ ownerId: worker.id, role: "worker", ownedWikiScopes: [] });
    async function tool(name: string, args: object, bearer = token) {
      const res = await mcp.handleRequest(bearer, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const result = res.result as {
        isError?: boolean;
        structuredContent?: unknown;
        content: { text: string }[];
      };
      if (result.isError) throw new Error(result.content[0]!.text);
      return result.structuredContent;
    }
    await expect(
      tool("pages_create", { title: "Forged", body: "", thread_id: "main" }),
    ).rejects.toThrow(/thread_id/);
    const body = "# Scope\nBefore\n";
    const created = await tool("pages_create", { title: "Draft", body, folder: "plans" });
    const [page] = await rpc.pagesList({ threadId: worker.id });
    expect(created).toMatchObject({
      id: page!.id,
      threadId: worker.id,
      rootThreadId: worker.rootAncestorId,
      wikiPaths: ["/root.md", "/roles/worker.md"],
      gitBranch: "pages-test",
    });
    const { id, rev, relPath } = page!;
    expect(await tool("pages_read", { path: relPath })).toMatchObject({ id, body, rev });
    expect(await tool("pages_list", { root_thread_id: worker.rootAncestorId })).toHaveLength(1);
    const first = (await http.pagesRevisions({ id }))[0]!;
    await tool("pages_edit", {
      id,
      expected_rev: rev,
      edits: [{ target: "Before", replacement: "After" }],
    });
    const edited = await http.pagesRead({ id });
    expect(edited.body).toContain("After");
    expect((await rpc.pagesDiff({ id, fromSha: first.sha })).diff).toContain("+After");
    const conflict = await fetch(daemon.baseUrl + "/api/v1/pages/pagesEdit", {
      method: "POST",
      body: JSON.stringify({ id, expectedRev: rev, body }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ latestRev: edited.rev });
    expect((await rpc.pagesRestore({ id, sha: first.sha })).body).toBe(body);
    expect((await http.pagesPin({ id, pinned: true })).pinned).toBe(true);
    expect(await tool("pages_archive", { id })).toMatchObject({ status: "archived" });
    const active = await rpc.pagesArchive({ id, archived: false });
    fs.appendFileSync(active.absolutePath, "External\n");
    expect((await http.pagesSync({ id })).body).toContain("External");
    await vi.waitFor(() => expect(events).toContain("pages_updated"));
    events.length = 0;
    const comment = await tool("pages_comment_add", {
      page_id: id,
      section_heading: "Scope",
      quote: "Before",
      body: "Check this",
    });
    const [open] = await rpc.pagesComments({ pageId: id });
    expect(comment).toEqual(open);
    await vi.waitFor(() => expect(events).toContain("pages_updated"));
    expect(pushed).toContain("pages_updated");
    const threadSend = vi.spyOn(runtime, "sendThreadMessage");
    expect(await http.pagesSendToAgent({ pageId: id })).toEqual({ threadId: worker.id, count: 1 });
    await direct.waitThreads!([worker.id], 3000);
    const message = threadSend.mock.calls[0]![1];
    for (const part of [id, open!.id, "Scope", "> Before", "Check this"])
      expect(message).toContain(part);
    expect(await tool("pages_comments", { page_id: id, status: "open" })).toEqual([open]);
    await tool("pages_comment_resolve", {
      page_id: id,
      comment_id: open!.id,
      resolution_note: "done",
    });
    const second = await http.pagesCommentAdd({ pageId: id, body: "Follow up" });
    await direct.discardThread(worker.id, "done");
    const mainSend = vi.spyOn(runtime, "sendMainMessage");
    expect(await rpc.pagesSendToAgent({ pageId: id })).toEqual({ threadId: "main", count: 1 });
    expect(mainSend.mock.calls[0]![0]).toContain(second.id);
    expect(mainSend.mock.calls[0]![0]).not.toContain(open!.id);
    await rpc.pagesCommentResolve({ pageId: id, commentId: second.id });
    await expect(http.pagesSendToAgent({ pageId: id })).rejects.toThrow(/no open/i);

    const reflection = runtime.store.ledger.createThread({
      parentId: "main",
      role: "worker",
      title: "Reflection",
      goal: "Observe",
      origin: "reflection",
      wakeTier: "silent",
      wikiPaths: [],
      wikiCommit: runtime.wiki.getHeadCommit(),
      involvement: "check-in",
      logPath: "reflection.jsonl",
      forkRef: "ledger#1",
    });
    const restricted = runtime.tokens.issue({
      ownerId: reflection.id,
      role: "worker",
      ownedWikiScopes: [],
    });
    await expect(tool("pages_create", { title: "Hidden", body }, restricted)).rejects.toThrow(
      /reflection/,
    );
    const latest = await direct.pagesRead({ id });
    await expect(
      tool("pages_edit", { id, expected_rev: latest.rev, body }, restricted),
    ).rejects.toThrow(/reflection/);
    expect(await direct.pagesList()).toEqual([expect.objectContaining({ id, rev: latest.rev })]);

    const human = await rpc.pagesCreate({ title: "Personal", body });
    expect(human).toMatchObject({ threadId: "main", rootThreadId: "main" });
    const updated = await http.pagesEdit({
      id: human.id,
      expectedRev: human.rev,
      body: "Replacement",
    });
    expect(updated.body).toBe("Replacement");
    await expect(rpc.pagesEdit({ id: human.id, expectedRev: human.rev, body })).rejects.toThrow(
      /conflict/i,
    );
    const main = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });
    expect(await tool("pages_create", { title: "Main page", body }, main)).toMatchObject({
      threadId: "main",
      rootThreadId: "main",
      wikiPaths: ["/root.md"],
    });
  } finally {
    input.end();
    await done;
    await rpc.close();
    await http.close();
    await daemon.close();
  }
});
