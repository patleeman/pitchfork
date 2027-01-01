import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";

const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
const input = { role: "worker", title: "", goal: "", interactive: true, wikiPaths: [] } as const;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-queue-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const turns: string[] = [];
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
    turns.push(input.text);
    yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
    if (input.text === "hold") {
      entered.resolve();
      await gate.promise;
    }
    yield { kind: "turn_completed", status: "completed" };
  });
  providers.register(adapter);
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  async function close() {
    gate.resolve();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { runtime, store, adapter, gate, entered, turns, close };
}

it.each(["initial", ""])("queues sends behind segment startup with prompt %j", async (prompt) => {
  const { runtime, store, adapter, gate, entered, turns, close } = setup();
  const start = adapter.startSegment.bind(adapter);
  const spy = vi.spyOn(adapter, "startSegment").mockImplementationOnce(async (config) => {
    entered.resolve();
    await gate.promise;
    return start(config);
  });
  try {
    const fork = runtime.forkThread(main, { ...input, prompt });
    await entered.promise;
    const [thread] = store.ledger.listThreads();
    const follow = runtime.sendThreadMessage(thread!.id, "follow");
    gate.resolve();
    await Promise.all([fork, follow]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(adapter.resumedSegments).toHaveLength(0);
    expect(turns).toEqual(prompt ? [prompt, "follow"] : ["follow"]);
  } finally {
    await close();
  }
});

it("delivers an accepted follow-up after a pending landing is rejected", async () => {
  const { runtime, gate, entered, turns, close } = setup();
  const reject = Promise.withResolvers<void>();
  const landing = Promise.withResolvers<void>();
  runtime.onHook("thread.before_land", async () => {
    landing.resolve();
    await reject.promise;
    return { action: "reject", message: "keep working" };
  });
  try {
    const thread = await runtime.forkThread(main, { ...input, prompt: "" });
    const first = runtime.sendThreadMessage(thread.id, "hold");
    await entered.promise;
    const follow = runtime.sendThreadMessage(thread.id, "follow");
    const land = runtime.landThread(main, { threadId: thread.id, summary: "done" });
    await landing.promise;
    gate.resolve();
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(turns).toEqual(["hold"]);
    reject.resolve();
    await expect(land).rejects.toThrow("keep working");
    await follow;
    expect(turns).toEqual(["hold", "follow"]);
  } finally {
    reject.resolve();
    await close();
  }
});
