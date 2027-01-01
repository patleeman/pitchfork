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
import { createTasksExtension, tasksStoreFor } from "../src/extensions/tasks.js";

it("pauses tasks after task failure and leaves queue intact", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tasks-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const prompts: string[] = [];
  providers.register(
    new MockProviderAdapter("mock", async function* ({ input }) {
      prompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "error", message: "task failed", retryable: false };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      attention: { idleDebounceMs: 0 },
    }),
  });
  const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir: dir });
  const queue = async () => (await host.invokeAction("tasks", "queue_state", {})).data;
  try {
    await host.register(createTasksExtension());
    await host.startServices();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const text of ["first", "second"]) {
      await host.invokeAction("tasks", "enqueue", { text });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(await queue()).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ title: "second", state: "open" })]),
      settings: { pausedReason: "Paused after error: task failed" },
    });
  } finally {
    vi.useRealTimers();
    await host.stopAll();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves topicId on queued Main messages when dispatched via sendQueuedMessageNow", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tasks-topic-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  providers.register(
    new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "Done" };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      attention: { idleDebounceMs: 0 },
    }),
  });
  const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir: dir });
  try {
    await host.register(createTasksExtension());
    await host.startServices();
    const tasksStore = tasksStoreFor(runtime)!;
    const { item } = tasksStore.enqueueMessage("main", {
      text: "Follow up on Job search",
      held: true,
      topicId: "top_job",
    });
    expect(item.topicId).toBe("top_job");
    await tasksStore.sendQueuedMessageNow(item.id);
    // Wait briefly for async runtime turn append.
    for (let i = 0; i < 40; i += 1) {
      const entries = store.ledger.readRange({ limit: 20 });
      const human = entries.find((e) => e.kind === "message" && e.role === "human");
      if (human && human.kind === "message") {
        expect(human.topicId).toBe("top_job");
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("Expected dispatched human ledger entry with topicId");
  } finally {
    await host.stopAll();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
