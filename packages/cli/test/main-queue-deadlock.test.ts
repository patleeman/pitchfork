import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { expect, it, vi } from "vitest";
import { createTasksExtension } from "../src/extensions/tasks.js";

const supClaims = {
  ownerId: "main" as const,
  role: "supervisor" as const,
  ownedWikiScopes: ["/"],
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-main-queue-"));
}

/** Mirrors the Inbox projection in packages/cli/src/inbox.ts for a pending ask_human approval. */
function projectAskHumanInbox(store: ReturnType<typeof openDataStore>, approvalId: string): void {
  store.ledger.upsertInboxItem({
    sourceKind: "ask_human",
    sourceId: approvalId,
    priority: 10,
    title: "Question for you",
  });
}

it("drains a queued ephemeral user message on idle Main even with a pending non-blocking ask_human approval", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const prompts: string[] = [];
  providers.register(
    new MockProviderAdapter("mock", async function* ({ input }) {
      prompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  const host = new ExtensionHost({
    runtime,
    mcp: new PitchforkMcpServer(runtime),
    dataDir: dir,
  });
  try {
    await host.register(createTasksExtension());
    await host.startServices();

    // Simulate a failing automation: non-blocking ask_human + its projected Inbox item.
    const { approval } = await runtime.askHuman(supClaims, {
      question: "Automation 'nightly' failed: exit 1",
      blocking: false,
    });
    projectAskHumanInbox(store, approval.id);
    expect(store.ledger.listApprovals("pending")).toHaveLength(1);
    expect(runtime.canDrainMainTasks()).toBe(true);

    // A newly queued ephemeral user message must dispatch immediately.
    const queued = await host.invokeAction("tasks", "enqueue", {
      ownerId: "main",
      text: "hello from the composer",
    });
    expect(queued.data).toMatchObject({ dispatched: true });

    // And an already-queued ephemeral message drains once Main is idle.
    const queued2 = await host.invokeAction("tasks", "enqueue", {
      ownerId: "main",
      text: "second message",
      held: true,
    });
    const secondId = (queued2.data as { item: { id: string } }).item.id;
    await vi.waitFor(() => expect(prompts).toContain("hello from the composer"));
    const run = await host.invokeAction("tasks", "run_now", { id: secondId });
    expect(run.data).toMatchObject({ dispatched: true });
    await vi.waitFor(() => expect(prompts).toContain("second message"));
  } finally {
    vi.useRealTimers();
    await host.stopAll();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("Send Now dispatches (not just reorders) while a pending non-blocking ask_human approval exists on Main", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const prompts: string[] = [];
  providers.register(
    new MockProviderAdapter("mock", async function* ({ input }) {
      prompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  const host = new ExtensionHost({
    runtime,
    mcp: new PitchforkMcpServer(runtime),
    dataDir: dir,
  });
  try {
    await host.register(createTasksExtension());
    await host.startServices();

    const { approval } = await runtime.askHuman(supClaims, {
      question: "Automation 'nightly' failed: exit 1",
      blocking: false,
    });
    projectAskHumanInbox(store, approval.id);

    // Park two messages, then Send Now on the second: it must dispatch immediately.
    await host.invokeAction("tasks", "enqueue", {
      ownerId: "main",
      text: "parked one",
      held: true,
    });
    const parked = await host.invokeAction("tasks", "enqueue", {
      ownerId: "main",
      text: "parked two",
      held: true,
    });
    const parkedId = (parked.data as { item: { id: string } }).item.id;

    const res = await host.invokeAction("tasks", "run_now", { id: parkedId });
    expect(res.data).toMatchObject({ dispatched: true });
    await vi.waitFor(() => expect(prompts).toContain("parked two"));
  } finally {
    vi.useRealTimers();
    await host.stopAll();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("drains unheld queued Main messages after an extension restart while idle", async () => {
  const dir = makeTempDir();
  const wikiDir = path.join(dir, "wiki");
  const prompts: string[] = [];
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  // --- First daemon lifetime: Main gets busy, a follow-up is queued, then fkd "restarts".
  {
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        prompts.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "slow first") {
          started.resolve();
          await release.promise;
        }
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(wikiDir),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir: dir });
    try {
      await host.register(createTasksExtension());
      await host.startServices();
      const first = runtime.sendMainMessage("slow first");
      await started.promise;
      const queued = await host.invokeAction("tasks", "enqueue", {
        ownerId: "main",
        text: "left in queue across restart",
      });
      expect(queued.data).toMatchObject({ dispatched: false });
      // Let the slow turn finish, but simulate the daemon dying before the
      // scheduled drain runs: stop services so the queued message survives.
      release.resolve();
      await first.catch(() => {});
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    } catch (err) {
      release.resolve();
      throw err;
    }
  }

  // --- Second daemon lifetime: the startup drain must pick up the leftover message.
  {
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        prompts.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(wikiDir),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir: dir });
    try {
      await host.register(createTasksExtension());
      await host.startServices();
      await vi.waitFor(() => expect(prompts).toContain("left in queue across restart"), {
        timeout: 5_000,
      });
      const queue = (await host.invokeAction("tasks", "queue_state", {})).data;
      expect(queue).toMatchObject({ items: [] });
    } finally {
      await host.stopAll();
      await runtime.shutdown();
      store.close();
    }
  }

  fs.rmSync(dir, { recursive: true, force: true });
});
