import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScheduledSendExtension } from "../src/extensions/scheduled-send.js";
import { createTasksExtension, tasksStoreFor } from "../src/extensions/tasks.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-scheduled-send-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scheduled-send internal wakeup delivery", () => {
  it("migrates legacy DBs without internal column and preserves visible delivery on legacy rows", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const extDir = path.join(dataDir, "ext", "scheduled-send");
    fs.mkdirSync(extDir, { recursive: true });
    const dbPath = path.join(extDir, "scheduled-send.db");
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE scheduled_messages (
        id TEXT PRIMARY KEY,
        target_owner TEXT NOT NULL DEFAULT 'main',
        text TEXT NOT NULL,
        send_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      INSERT INTO scheduled_messages (id, target_owner, text, send_at, status, created_at)
      VALUES ('sch_legacy', 'main', 'Legacy reminder', '2020-01-01T00:00:00.000Z', 'pending', '2020-01-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "Done." };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });

    const sendSpy = vi.spyOn(runtime, "sendMainMessage");
    const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      await vi.waitFor(
        () => {
          expect(sendSpy).toHaveBeenCalledWith("Legacy reminder", { actor: "scheduled" });
        },
        { timeout: 3000 },
      );
      expect(wakeSpy).not.toHaveBeenCalled();

      const checkDb = new DatabaseSync(dbPath);
      try {
        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare(
                "SELECT status, internal, cancel_on_human_reply, anchor_human_seq FROM scheduled_messages WHERE id = 'sch_legacy'",
              )
              .get() as {
              status: string;
              internal: number;
              cancel_on_human_reply: number;
              anchor_human_seq: number | null;
            };
            expect(row).toEqual({
              status: "sent",
              internal: 0,
              cancel_on_human_reply: 0,
              anchor_human_seq: null,
            });
          },
          { timeout: 3000 },
        );
        const cols = checkDb.prepare("PRAGMA table_info(scheduled_messages)").all() as {
          name: string;
        }[];
        expect(cols.some((c) => c.name === "internal")).toBe(true);
        expect(cols.some((c) => c.name === "cancel_on_human_reply")).toBe(true);
        expect(cols.some((c) => c.name === "anchor_human_seq")).toBe(true);
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("defaults schedule_message MCP tool to internal=true (no human bubble, suppresses <silent/>) and supports internal=false", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const seenPrompts: string[] = [];
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        seenPrompts.push(input.text);
        const reply = input.text.includes("Internal check")
          ? "<silent>nothing changed</silent>"
          : "Visible reply.";
        yield { kind: "turn_completed", status: "completed", finalText: reply };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });

    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) {
        throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      }
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      // 1. Default (omitted `internal`) -> internal: true, wakes Main silently.
      const internalRes = (await callTool("schedule_message", {
        text: "[Internal check] Poll CI",
        send_at: new Date(Date.now() - 1000).toISOString(),
      })) as { id: string; internal: number };
      expect(internalRes.internal).toBe(1);

      await vi.waitFor(
        () => {
          expect(seenPrompts).toContain("[Internal check] Poll CI");
        },
        { timeout: 3000 },
      );
      await new Promise((r) => setTimeout(r, 50));

      const afterInternal = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(afterInternal).toEqual([]);

      // Verify silent note landed in Main's segment trace.
      const seg = store.ledger.getActiveSegment("main");
      expect(seg).not.toBeNull();
      const traceEvents = store.threadLogs.readEvents(
        store.threadLogs.allocateLogPath("main", seg!.id),
      );
      expect(traceEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "message",
            actor: "system",
            text: "[Internal check] Poll CI",
          }),
          expect.objectContaining({
            kind: "message",
            actor: "assistant",
            text: "<silent>nothing changed</silent>",
          }),
        ]),
      );

      // 2. Explicit `internal: false` -> visible role: "human" chat bubble + assistant reply.
      const visibleRes = (await callTool("schedule_message", {
        text: "Remind me about standup",
        send_at: new Date(Date.now() - 1000).toISOString(),
        internal: false,
      })) as { id: string; internal: number };
      expect(visibleRes.internal).toBe(0);

      await vi.waitFor(
        () => {
          const msgs = store.ledger.readTail(20).filter((e) => e.kind === "message");
          expect(msgs.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 3000 },
      );

      const messages = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(messages.map((m) => ({ role: m.role, actor: m.actor, text: m.text }))).toEqual([
        { role: "human", actor: "scheduled", text: "Remind me about standup" },
        { role: "assistant", actor: "assistant", text: "Visible reply." },
      ]);

      // 3. send_now respects internal flag, send_draft always sends visibly as human.
      const queuedInternal = (await callTool("schedule_message", {
        text: "[Internal check] Manual send_now",
        send_at: "+2h",
      })) as { id: string; internal: number };
      expect(queuedInternal.internal).toBe(1);
      await host.invokeAction("scheduled-send", "send_now", { id: queuedInternal.id });
      const afterSendNow = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(afterSendNow).toHaveLength(2);

      const draft = (await callTool("drafts_save", {
        title: "Standup",
        text: "Draft message",
      })) as { id: string };
      await host.invokeAction("scheduled-send", "send_draft", { id: draft.id });
      const afterDraft = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(afterDraft.map((m) => ({ role: m.role, actor: m.actor, text: m.text }))).toEqual([
        { role: "human", actor: "scheduled", text: "Remind me about standup" },
        { role: "assistant", actor: "assistant", text: "Visible reply." },
        { role: "human", actor: "human", text: "Draft message" },
        { role: "assistant", actor: "assistant", text: "Visible reply." },
      ]);

      // 4. send_now skips dispatch when row is no longer pending (changes === 0).
      const cancelledRes = (await callTool("schedule_message", {
        text: "[Internal check] Should never send",
        send_at: "+2h",
      })) as { id: string };
      await host.invokeAction("scheduled-send", "cancel", { id: cancelledRes.id });
      const skipRes = await host.invokeAction("scheduled-send", "send_now", {
        id: cancelledRes.id,
      });
      expect(skipRes.ok).toBe(false);
      expect(seenPrompts).not.toContain("[Internal check] Should never send");

      // 5. Non-main targets reject explicit internal=true and default internal=false.
      const fakeThreadId = "thr_01TESTWORKER00000000000000";
      const defaultThreadRes = (await callTool("schedule_message", {
        target: fakeThreadId,
        text: "Ping worker",
        send_at: "+2h",
      })) as { id: string; internal: number };
      expect(defaultThreadRes.internal).toBe(0);

      const rejectedResp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: 99999,
        method: "tools/call",
        params: {
          name: "schedule_message",
          arguments: {
            target: fakeThreadId,
            text: "Bad internal",
            send_at: "+2h",
            internal: true,
          },
        },
      });
      expect(
        JSON.stringify(rejectedResp).includes(
          "internal wakeups are only supported when target is 'main'",
        ),
      ).toBe(true);
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("recovers orphaned dispatching rows back to pending on startup", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const extDir = path.join(dataDir, "ext", "scheduled-send");
    fs.mkdirSync(extDir, { recursive: true });
    const dbPath = path.join(extDir, "scheduled-send.db");
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec(`
      CREATE TABLE scheduled_messages (
        id TEXT PRIMARY KEY,
        target_owner TEXT NOT NULL DEFAULT 'main',
        text TEXT NOT NULL,
        send_at TEXT NOT NULL,
        internal INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      INSERT INTO scheduled_messages (id, target_owner, text, send_at, internal, status, created_at)
      VALUES ('sch_orphan', 'main', '[Internal check] Recovered', '2020-01-01T00:00:00.000Z', 1, 'dispatching', '2020-01-01T00:00:00.000Z');
    `);
    seedDb.close();

    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      await vi.waitFor(
        () => {
          expect(wakeSpy).toHaveBeenCalledWith("[Internal check] Recovered");
        },
        { timeout: 3000 },
      );

      const checkDb = new DatabaseSync(dbPath);
      try {
        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare("SELECT status FROM scheduled_messages WHERE id = 'sch_orphan'")
              .get() as { status: string };
            expect(row.status).toBe("sent");
          },
          { timeout: 3000 },
        );
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("drains in-flight manual send_now cleanly on stop() without throwing on closed SQLite", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    let resolveWake!: () => void;
    let markStarted!: () => void;
    const wakeStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    vi.spyOn(runtime, "wakeMainInternal").mockImplementation(async () => {
      markStarted();
      await new Promise<void>((r) => {
        resolveWake = r;
      });
    });

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "schedule_message",
          arguments: { text: "[Internal check] Slow send_now", send_at: "+2h" },
        },
      });
      const id = (
        JSON.parse(
          ((resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ??
            "{}") as string,
        ) as { id: string }
      ).id;
      const resp2 = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "schedule_message",
          arguments: { text: "[Internal check] Should stay pending", send_at: "+2h" },
        },
      });
      const id2 = (
        JSON.parse(
          ((resp2.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ??
            "{}") as string,
        ) as { id: string }
      ).id;

      const sendNowPromise = host.invokeAction("scheduled-send", "send_now", { id });
      await wakeStarted;

      const stopPromise = host.stopAll();
      const rejectedDuringStop = await host.invokeAction("scheduled-send", "send_now", { id: id2 });
      expect(rejectedDuringStop.ok).toBe(false);
      expect(rejectedDuringStop.message).toMatch(/shutting down/i);

      resolveWake();
      await stopPromise;
      const res = await sendNowPromise;
      expect(res.ok).toBe(true);

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        const row = checkDb
          .prepare("SELECT status FROM scheduled_messages WHERE id = ?")
          .get(id) as { status: string };
        const row2 = checkDb
          .prepare("SELECT status FROM scheduled_messages WHERE id = ?")
          .get(id2) as { status: string };
        expect(row.status).toBe("sent");
        expect(row2.status).toBe("pending");
      } finally {
        checkDb.close();
      }
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("fires cancel_on_human_reply normally when only non-human ledger entries arrive after scheduling", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      const humanBefore = runtime.appendMainHumanEntry("Initial human message");

      // Verify MCP schema advertises cancel_on_human_reply.
      const listResp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const tools = (
        listResp.result as {
          tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[];
        }
      ).tools;
      const scheduleTool = tools?.find((t) => t.name === "schedule_message");
      expect(scheduleTool?.inputSchema?.properties).toHaveProperty("cancel_on_human_reply");

      const scheduled = (await callTool("schedule_message", {
        text: "Proceed with default",
        send_at: new Date(Date.now() + 300).toISOString(),
        cancel_on_human_reply: true,
      })) as { id: string; cancel_on_human_reply: number; anchor_human_seq: number };

      expect(scheduled.cancel_on_human_reply).toBe(1);
      expect(scheduled.anchor_human_seq).toBe(humanBefore.seq);

      // Append non-human entries: assistant reply, quiet system update, wiki_commit, thread_fork, internal wake.
      store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "assistant",
        text: "I'll proceed unless you reply.",
      });
      runtime.appendQuietUpdate({
        topicId: "top_test",
        actor: "system",
        text: "Worker progress update",
      });
      store.ledger.appendEntry({
        kind: "wiki_commit",
        actor: "system",
        gitCommit: "abcdef0123456789abcdef0123456789abcdef01",
        paths: ["/root.md"],
        sourceEntries: [`ledger:${humanBefore.id}`],
      });
      store.ledger.appendEntry({
        kind: "thread_fork",
        actor: "assistant",
        threadId: "thr_01FAKE00000000000000000000",
        title: "Side check",
        goal: "Check something",
        role: "worker",
        provider: "mock",
        host: "local",
        wikiCommit: "abcdef0123456789abcdef0123456789abcdef01",
        wikiPaths: ["/root.md"],
      });
      store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "system",
        text: "Synthetic non-human actor",
      });

      await vi.waitFor(
        () => {
          expect(wakeSpy).toHaveBeenCalledWith(
            "Proceed with default",
            expect.objectContaining({ shouldExecute: expect.any(Function) }),
          );
        },
        { timeout: 3000 },
      );

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare(
                "SELECT status, cancel_on_human_reply, anchor_human_seq FROM scheduled_messages WHERE id = ?",
              )
              .get(scheduled.id) as {
              status: string;
              cancel_on_human_reply: number;
              anchor_human_seq: number;
            };
            expect(row).toEqual({
              status: "sent",
              cancel_on_human_reply: 1,
              anchor_human_seq: humanBefore.seq,
            });
          },
          { timeout: 3000 },
        );
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("cancels cancel_on_human_reply silently when a newer human message arrives on Main", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");
    const sendSpy = vi.spyOn(runtime, "sendMainMessage");
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      const firstHuman = runtime.appendMainHumanEntry("First message");
      const armed = (await callTool("schedule_message", {
        text: "Default action if quiet",
        send_at: new Date(Date.now() + 200).toISOString(),
        cancel_on_human_reply: true,
      })) as { id: string; cancel_on_human_reply: number; anchor_human_seq: number };
      const unArmed = (await callTool("schedule_message", {
        text: "Always remind me",
        send_at: new Date(Date.now() + 200).toISOString(),
      })) as { id: string; cancel_on_human_reply: number; anchor_human_seq: number | null };

      expect(armed.cancel_on_human_reply).toBe(1);
      expect(armed.anchor_human_seq).toBe(firstHuman.seq);
      expect(unArmed.cancel_on_human_reply).toBe(0);
      expect(unArmed.anchor_human_seq).toBeNull();

      // Human replies before the scheduled timer fires.
      runtime.appendMainHumanEntry("Wait, do option B instead.");

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        // Cancelled immediately on human reply.
        const armedRow = checkDb
          .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
          .get(armed.id) as { status: string; error: string | null };
        expect(armedRow).toEqual({ status: "cancelled", error: null });

        // Unarmed job still fires normally while armed job stays cancelled.
        await vi.waitFor(
          () => {
            expect(wakeSpy).toHaveBeenCalledWith("Always remind me");
          },
          { timeout: 3000 },
        );
        expect(wakeSpy).not.toHaveBeenCalledWith("Default action if quiet");
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("persists cancel_on_human_reply across restarts and fails closed on missing anchor seq", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");

    const makeStack = () => {
      const store = openDataStore(dataDir);
      const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
      const providers = new ProviderRegistry();
      providers.register(
        new MockProviderAdapter("mock", async function* () {
          yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
        }),
      );
      const runtime = new PitchforkRuntime({
        store,
        wiki,
        providers,
        config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
      });
      const mcp = new PitchforkMcpServer(runtime);
      const host = new ExtensionHost({ runtime, mcp, dataDir });
      return { store, runtime, mcp, host };
    };

    // Phase 1: schedule two armed jobs (one before a later human message, one with corrupted null anchor).
    let idSuperseded = "";
    let idStillValid = "";
    let idMissingAnchor = "";
    {
      const { store, runtime, mcp, host } = makeStack();
      const token = runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const resp = await mcp.handleRequest(token, {
          jsonrpc: "2.0",
          id: Math.floor(Math.random() * 100000),
          method: "tools/call",
          params: { name, arguments: args },
        });
        const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
          ?.text;
        return JSON.parse(text!) as Record<string, unknown>;
      };

      try {
        runtime.recoverOnStartup();
        await host.register(createScheduledSendExtension(), { source: "builtin" });
        await host.startServices();

        const first = runtime.appendMainHumanEntry("Turn 1");
        const s1 = (await callTool("schedule_message", {
          text: "Superseded across restart",
          send_at: new Date(Date.now() + 60_000).toISOString(),
          cancel_on_human_reply: true,
        })) as { id: string; anchor_human_seq: number };
        expect(s1.anchor_human_seq).toBe(first.seq);
        idSuperseded = s1.id;

        await host.stopAll();

        // Human message arrives while scheduled-send service is stopped.
        const second = runtime.appendMainHumanEntry("Turn 2 while stopped");

        // Re-seed one still-valid future job (anchored to Turn 2) and one missing-anchor job directly in SQLite.
        const seedDb = new DatabaseSync(dbPath);
        try {
          idStillValid = "sch_valid_after_restart";
          idMissingAnchor = "sch_missing_anchor";
          seedDb
            .prepare(
              `UPDATE scheduled_messages SET send_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
            )
            .run(idSuperseded);
          seedDb
            .prepare(
              `INSERT INTO scheduled_messages (id, target_owner, text, send_at, internal, cancel_on_human_reply, anchor_human_seq, status, created_at)
               VALUES (?, 'main', 'Still valid across restart', '2020-01-01T00:00:00.000Z', 1, 1, ?, 'pending', '2020-01-01T00:00:00.000Z')`,
            )
            .run(idStillValid, second.seq);
          seedDb
            .prepare(
              `INSERT INTO scheduled_messages (id, target_owner, text, send_at, internal, cancel_on_human_reply, anchor_human_seq, status, created_at)
               VALUES (?, 'main', 'Missing anchor fail closed', '2020-01-01T00:00:00.000Z', 1, 1, NULL, 'pending', '2020-01-01T00:00:00.000Z')`,
            )
            .run(idMissingAnchor);
        } finally {
          seedDb.close();
        }
      } finally {
        await runtime.shutdown();
        store.close();
      }
    }

    // Phase 2: restart daemon and verify superseded + missing-anchor cancel silently while valid fires.
    {
      const { store, runtime, host } = makeStack();
      const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");
      try {
        runtime.recoverOnStartup();
        await host.register(createScheduledSendExtension(), { source: "builtin" });
        await host.startServices();

        await vi.waitFor(
          () => {
            expect(wakeSpy).toHaveBeenCalledWith(
              "Still valid across restart",
              expect.objectContaining({ shouldExecute: expect.any(Function) }),
            );
          },
          { timeout: 3000 },
        );
        expect(wakeSpy).not.toHaveBeenCalledWith("Superseded across restart");
        expect(wakeSpy).not.toHaveBeenCalledWith("Missing anchor fail closed");

        const checkDb = new DatabaseSync(dbPath);
        try {
          await vi.waitFor(
            () => {
              const rSup = checkDb
                .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
                .get(idSuperseded) as { status: string; error: string | null };
              const rMiss = checkDb
                .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
                .get(idMissingAnchor) as { status: string; error: string | null };
              const rValid = checkDb
                .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
                .get(idStillValid) as { status: string; error: string | null };
              expect(rSup).toEqual({ status: "cancelled", error: null });
              expect(rMiss).toEqual({ status: "cancelled", error: null });
              expect(rValid).toEqual({ status: "sent", error: null });
            },
            { timeout: 3000 },
          );
        } finally {
          checkDb.close();
        }
      } finally {
        await host.stopAll();
        await runtime.shutdown();
        store.close();
      }
    }
  });

  it("does NOT cancel armed cancel_on_human_reply when a visible scheduled message fires", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const wakeSpy = vi.spyOn(runtime, "wakeMainInternal");
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      const firstHuman = runtime.appendMainHumanEntry("Initial prompt");
      const armed = (await callTool("schedule_message", {
        text: "Default after visible reminder",
        send_at: new Date(Date.now() + 1_300).toISOString(),
        cancel_on_human_reply: true,
      })) as { id: string; anchor_human_seq: number };
      expect(armed.anchor_human_seq).toBe(firstHuman.seq);

      // Visible scheduled message fires BEFORE the armed job comes due.
      await callTool("schedule_message", {
        text: "Visible scheduled ping",
        send_at: new Date(Date.now() - 100).toISOString(),
        internal: false,
      });

      await vi.waitFor(
        () => {
          const msgs = store.ledger.readTail(20, ["message"]);
          expect(
            msgs.some(
              (m) =>
                m.kind === "message" &&
                m.role === "human" &&
                m.actor === "scheduled" &&
                m.text === "Visible scheduled ping",
            ),
          ).toBe(true);
        },
        { timeout: 3000 },
      );

      // The visible scheduled message must NOT cancel the armed timeout-to-proceed job.
      await vi.waitFor(
        () => {
          expect(wakeSpy).toHaveBeenCalledWith(
            "Default after visible reminder",
            expect.objectContaining({ shouldExecute: expect.any(Function) }),
          );
        },
        { timeout: 4000 },
      );

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare("SELECT status FROM scheduled_messages WHERE id = ?")
              .get(armed.id) as { status: string };
            expect(row.status).toBe("sent");
          },
          { timeout: 3000 },
        );
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("cancels pending and already-queued-in-Main-queue armed wakeups when a human reply is queued while Main is busy", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstTurnStarted = r;
    });
    const seenTurns: string[] = [];
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        seenTurns.push(input.text);
        if (input.text.includes("Slow turn 1")) {
          firstTurnStarted();
          await new Promise<void>((r) => {
            releaseFirstTurn = r;
          });
        }
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createTasksExtension(), { source: "builtin" });
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      // Hold Main busy with Turn 1.
      const turn1 = runtime.sendMainMessage("Slow turn 1");
      await firstStartedPromise;

      // Arm two jobs while Main is busy:
      // 1) already dispatching & sitting in Main's execution queue behind Turn 1
      const queuedWake = (await callTool("schedule_message", {
        text: "Queued internal wakeup should skip",
        send_at: new Date(Date.now() - 100).toISOString(),
        cancel_on_human_reply: true,
      })) as { id: string };
      // 2) still pending when a human message is queued via tasks store
      const pendingWake = (await callTool("schedule_message", {
        text: "Pending wakeup should cancel on enqueue",
        send_at: "+2h",
        cancel_on_human_reply: true,
      })) as { id: string };

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        // Wait until queuedWake has been claimed & placed in Main's execution queue.
        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare("SELECT status FROM scheduled_messages WHERE id = ?")
              .get(queuedWake.id) as { status: string };
            expect(row.status).toBe("dispatching");
          },
          { timeout: 3000 },
        );

        // Human queues a reply while Main is still busy (NO ledger entry yet!).
        const turn2 = runtime.sendMainMessage("Human override while busy");

        // pendingWake cancels immediately on enqueue before any ledger entry exists.
        const pendingRow = checkDb
          .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
          .get(pendingWake.id) as { status: string; error: string | null };
        expect(pendingRow).toEqual({ status: "cancelled", error: null });

        // Now release Turn 1: queuedWake MUST be skipped cleanly, and Turn 2 runs.
        releaseFirstTurn();
        await turn1;
        await turn2;

        await vi.waitFor(
          () => {
            const row = checkDb
              .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
              .get(queuedWake.id) as { status: string; error: string | null };
            expect(row).toEqual({ status: "cancelled", error: null });
          },
          { timeout: 3000 },
        );
        expect(seenTurns.some((t) => t.includes("Queued internal wakeup should skip"))).toBe(false);
        expect(seenTurns.some((t) => t.includes("Human override while busy"))).toBe(true);
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("cancels pending cancel_on_human_reply via tasks.enqueueMessage before any ledger entry exists", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100000),
        method: "tools/call",
        params: { name, arguments: args },
      });
      const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
        ?.text;
      if (!text) throw new Error(`Unexpected MCP response: ${JSON.stringify(resp)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    try {
      runtime.recoverOnStartup();
      await host.register(createTasksExtension(), { source: "builtin" });
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      const armed = (await callTool("schedule_message", {
        text: "Should cancel on queued task message",
        send_at: "+2h",
        cancel_on_human_reply: true,
      })) as { id: string };

      const tasksStore = tasksStoreFor(runtime)!;
      expect(tasksStore).toBeDefined();

      // Holding a draft (held: true) must NOT cancel an armed job.
      tasksStore.enqueueMessage("main", { text: "Draft held for later", held: true });
      expect(runtime.getMainHumanInputEpoch()).toBe(0);

      const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
      const checkDb = new DatabaseSync(dbPath);
      try {
        expect(
          checkDb.prepare("SELECT status FROM scheduled_messages WHERE id = ?").get(armed.id),
        ).toEqual({ status: "pending" });

        // Queueing an unheld human message cancels immediately before any ledger entry exists.
        tasksStore.enqueueMessage("main", { text: "Real queued reply" });
        const row = checkDb
          .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
          .get(armed.id) as { status: string; error: string | null };
        expect(row).toEqual({ status: "cancelled", error: null });
      } finally {
        checkDb.close();
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("rejects non-boolean cancel_on_human_reply values strictly in MCP schedule_message", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const token = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });

    try {
      runtime.recoverOnStartup();
      await host.register(createScheduledSendExtension(), { source: "builtin" });
      await host.startServices();

      for (const bad of ["false", 1, 0, {}, null]) {
        const resp = await mcp.handleRequest(token, {
          jsonrpc: "2.0",
          id: Math.floor(Math.random() * 100000),
          method: "tools/call",
          params: {
            name: "schedule_message",
            arguments: {
              text: "Invalid boolean input",
              send_at: "+2h",
              cancel_on_human_reply: bad,
            },
          },
        });
        expect(JSON.stringify(resp)).toContain("cancel_on_human_reply must be a boolean");
      }
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  });

  it("rebuilds anchorEpochs on restart so a queued human reply while Main is busy cancels a restored armed wakeup", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const dbPath = path.join(dataDir, "ext", "scheduled-send", "scheduled-send.db");
    let armedId = "";

    // Phase 1: persist an armed job that is already due, then stop the stack cleanly.
    {
      const store = openDataStore(dataDir);
      const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
      const providers = new ProviderRegistry();
      providers.register(
        new MockProviderAdapter("mock", async function* () {
          yield { kind: "turn_completed", status: "completed", finalText: "ok" };
        }),
      );
      const runtime = new PitchforkRuntime({
        store,
        wiki,
        providers,
        config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
      });
      const mcp = new PitchforkMcpServer(runtime);
      const host = new ExtensionHost({ runtime, mcp, dataDir });
      const token = runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });

      try {
        runtime.recoverOnStartup();
        await host.register(createScheduledSendExtension(), { source: "builtin" });
        await host.startServices();

        runtime.appendMainHumanEntry("Before restart");
        const resp = await mcp.handleRequest(token, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "schedule_message",
            arguments: {
              text: "Restored armed wakeup should skip",
              send_at: new Date(Date.now() + 60_000).toISOString(),
              cancel_on_human_reply: true,
            },
          },
        });
        const text = (resp.result as { content?: { text?: string }[] } | undefined)?.content?.[0]
          ?.text;
        armedId = (JSON.parse(text!) as { id: string }).id;
        await host.stopAll();

        // Mark due before restart so it immediately queues behind the busy Main turn on startup.
        const seedDb = new DatabaseSync(dbPath);
        try {
          seedDb
            .prepare(
              "UPDATE scheduled_messages SET send_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
            )
            .run(armedId);
        } finally {
          seedDb.close();
        }
      } finally {
        await runtime.shutdown();
        store.close();
      }
    }

    // Phase 2: restart scheduler while Main is busy; queue human reply before ledger insertion.
    {
      const store = openDataStore(dataDir);
      const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
      let releaseFirstTurn!: () => void;
      let firstTurnStarted!: () => void;
      const firstStartedPromise = new Promise<void>((r) => {
        firstTurnStarted = r;
      });
      const seenTurns: string[] = [];
      const providers = new ProviderRegistry();
      providers.register(
        new MockProviderAdapter("mock", async function* ({ input }) {
          seenTurns.push(input.text);
          if (input.text.includes("Slow internal turn after restart")) {
            firstTurnStarted();
            await new Promise<void>((r) => {
              releaseFirstTurn = r;
            });
          }
          yield { kind: "turn_completed", status: "completed", finalText: "ok" };
        }),
      );
      const runtime = new PitchforkRuntime({
        store,
        wiki,
        providers,
        config: resolveRuntimeConfig({ dataDir, defaultProvider: "mock" }),
      });
      const mcp = new PitchforkMcpServer(runtime);
      const host = new ExtensionHost({ runtime, mcp, dataDir });

      try {
        runtime.recoverOnStartup();
        await host.register(createScheduledSendExtension(), { source: "builtin" });

        // Hold Main busy with a non-human internal turn so the restored armed job
        // survives startup recovery and queues behind it.
        const turn1 = runtime.wakeMainInternal("Slow internal turn after restart");
        await firstStartedPromise;

        await host.startServices();

        const checkDb = new DatabaseSync(dbPath);
        try {
          await vi.waitFor(
            () => {
              const row = checkDb
                .prepare("SELECT status FROM scheduled_messages WHERE id = ?")
                .get(armedId) as { status: string };
              expect(row.status).toBe("dispatching");
            },
            { timeout: 3000 },
          );

          // Queue human override while Main is busy (no ledger entry appended yet).
          const turn2 = runtime.sendMainMessage("Human override after restart");

          releaseFirstTurn();
          await turn1;
          await turn2;

          await vi.waitFor(
            () => {
              const row = checkDb
                .prepare("SELECT status, error FROM scheduled_messages WHERE id = ?")
                .get(armedId) as { status: string; error: string | null };
              expect(row).toEqual({ status: "cancelled", error: null });
            },
            { timeout: 3000 },
          );
          expect(seenTurns.some((t) => t.includes("Restored armed wakeup should skip"))).toBe(
            false,
          );
          expect(seenTurns.some((t) => t.includes("Human override after restart"))).toBe(true);
        } finally {
          checkDb.close();
        }
      } finally {
        await host.stopAll();
        await runtime.shutdown();
        store.close();
      }
    }
  });
});
