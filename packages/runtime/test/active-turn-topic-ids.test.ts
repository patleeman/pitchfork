import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const MAIN_CLAIMS = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-turn-topics-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Runtime active-turn topicIds attribution", () => {
  it("emits topicIds on turn_started and listActiveTurns for explicit, resolved, reconciler, and worker wakeup turns", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const gates: Array<() => void> = [];
    const waitForGate = async (ownerMatch?: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const active = runtime.listActiveTurns();
        if (
          active.some((t) => (ownerMatch ? t.ownerId === ownerMatch : true)) &&
          gates.length > 0
        ) {
          return active;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for active turn (${ownerMatch ?? "any"})`);
    };

    let autoReleaseWorkers = false;
    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: "Working..." };
      if (!autoReleaseWorkers || !input.text.startsWith("Child task:")) {
        await new Promise<void>((resolve) => {
          gates.push(resolve);
        });
      }
      yield { kind: "turn_completed", status: "completed", finalText: "Done." };
    });
    const providers = new ProviderRegistry();
    providers.register(adapter);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        dataDir: path.join(dir, "data"),
        defaultProvider: "mock",
        autoWakeSupervisors: true,
        wakeupDebounceMs: 10,
      }),
    });

    const startedEvents: Array<Extract<RuntimeEvent, { type: "turn_started" }>> = [];
    runtime.onEvent((event) => {
      if (event.type === "turn_started") startedEvents.push(event);
    });

    const ledgerTopics = new Map<number, string>();
    const threadTopics = new Map<string, string>();
    runtime.setLedgerTopicResolver((seq) => ledgerTopics.get(seq));
    runtime.setThreadTopicResolver((threadId) => threadTopics.get(threadId));

    try {
      runtime.recoverOnStartup();

      // 1. Explicit options.topicId on sendMainMessage.
      const explicitTurn = runtime.sendMainMessage("Check Journal notes", {
        topicId: "top_journal",
      });
      const active1 = await waitForGate("main");
      expect(active1.find((t) => t.ownerId === "main")?.topicIds).toEqual(["top_journal"]);
      expect(startedEvents.at(-1)?.topicIds).toEqual(["top_journal"]);
      gates.shift()?.();
      await explicitTurn;

      // 2. Fallback to ledger topic resolver when options.topicId is omitted.
      runtime.onEvent((event) => {
        if (
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.role === "human"
        ) {
          ledgerTopics.set(event.entry.seq, "top_pitchfork");
        }
      });
      const resolvedTurn = runtime.sendMainMessage("Reply inheriting Pitchfork");
      const active2 = await waitForGate("main");
      expect(active2.find((t) => t.ownerId === "main")?.topicIds).toEqual(["top_pitchfork"]);
      expect(startedEvents.at(-1)?.topicIds).toEqual(["top_pitchfork"]);
      gates.shift()?.();
      await resolvedTurn;

      // 3. Reconciler wakeup carries meta.topicId.
      const wakeTurn = runtime.wakeReconciler("Stalled Pitchfork worker", {
        topicId: "top_pitchfork",
      });
      const active3 = await waitForGate("main");
      expect(active3.find((t) => t.ownerId === "main")?.topicIds).toEqual(["top_pitchfork"]);
      expect(startedEvents.at(-1)?.topicIds).toEqual(["top_pitchfork"]);
      gates.shift()?.();
      await wakeTurn;

      // 4. Untagged internal wakeup leaves topicIds undefined.
      const internalTurn = runtime.wakeMainInternal("Untagged system check");
      const active4 = await waitForGate("main");
      expect(active4.find((t) => t.ownerId === "main")?.topicIds).toBeUndefined();
      expect(startedEvents.at(-1)?.topicIds).toBeUndefined();
      gates.shift()?.();
      await internalTurn;

      // 5. Worker completion wakeup resolves topicIds via setThreadTopicResolver.
      autoReleaseWorkers = true;
      const worker = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Journal citation check",
        goal: "Child task: check URLs",
        role: "worker",
        prompt: "Child task: check URLs",
        wikiPaths: [],
        cwd: dir,
      });
      threadTopics.set(worker.id, "top_journal");

      const active5 = await waitForGate("main");
      expect(active5.find((t) => t.ownerId === "main")?.topicIds).toEqual(["top_journal"]);
      const lastMainStart = [...startedEvents].reverse().find((e) => e.ownerId === "main");
      expect(lastMainStart?.topicIds).toEqual(["top_journal"]);
      gates.shift()?.();

      // 6. Batched wakeup spanning 2+ distinct projects emits topicIds: undefined.
      const wA = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Batch A",
        goal: "Child task: batch A",
        role: "worker",
        prompt: "Child task: batch A",
        wikiPaths: [],
        cwd: dir,
      });
      const wB = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Batch B",
        goal: "Child task: batch B",
        role: "worker",
        prompt: "Child task: batch B",
        wikiPaths: [],
        cwd: dir,
      });
      threadTopics.set(wA.id, "top_journal");
      threadTopics.set(wB.id, "top_pitchfork");

      const active6 = await waitForGate("main");
      expect(active6.find((t) => t.ownerId === "main")?.topicIds).toBeUndefined();
      const batchMainStart = [...startedEvents].reverse().find((e) => e.ownerId === "main");
      expect(batchMainStart?.topicIds).toBeUndefined();
      gates.shift()?.();

      // 7. Throwing ledger/thread topic resolvers never abort Main turns or wakeups.
      runtime.setLedgerTopicResolver(() => {
        throw new Error("ledger resolver boom");
      });
      runtime.setThreadTopicResolver(() => {
        throw new Error("thread resolver boom");
      });
      const safeTurn = runtime.sendMainMessage("Still succeeds when resolver throws");
      const active7 = await waitForGate("main");
      expect(active7.find((t) => t.ownerId === "main")?.topicIds).toBeUndefined();
      gates.shift()?.();
      await safeTurn;
    } finally {
      for (const release of gates.splice(0)) release();
      await runtime.shutdown();
      store.close();
    }
  });

  it("scopes interruptOwner('main', undefined, { turnIds }) strictly to the requested turns", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const gatesByText = new Map<string, () => void>();
    const waitForTurns = async (count: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const active = runtime.listActiveTurns().filter((t) => t.ownerId === "main");
        if (active.length === count && gatesByText.size >= count) return active;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for ${count} active main turns`);
    };

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: "Streaming..." };
      await new Promise<void>((resolve) => {
        const trimmed = input.text.trimEnd();
        if (trimmed.endsWith("FORK_B")) gatesByText.set("FORK_B", resolve);
        else if (trimmed.endsWith("FORK_C")) gatesByText.set("FORK_C", resolve);
        else if (trimmed.endsWith("PRIMARY_A")) gatesByText.set("PRIMARY_A", resolve);
        else resolve();
      });
      yield { kind: "turn_completed", status: "completed", finalText: "Done." };
    });
    const providers = new ProviderRegistry();
    providers.register(adapter);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        dataDir: path.join(dir, "data"),
        defaultProvider: "mock",
        autoWakeSupervisors: false,
      }),
    });

    try {
      runtime.recoverOnStartup();

      // Start Primary Main (Journal) + Concurrent Fork B (Pitchfork).
      const primaryPromise = runtime.sendMainMessage("PRIMARY_A", {
        topicId: "top_journal",
      });
      const [primaryTurn] = await waitForTurns(1);
      expect(primaryTurn?.topicIds).toEqual(["top_journal"]);

      const forkB = await runtime.dispatchConcurrentMainTurn("FORK_B", {
        topicId: "top_pitchfork",
      });
      const active2 = await waitForTurns(2);
      const turnB = active2.find((t) => t.turnId === forkB.turnId);
      expect(turnB?.topicIds).toEqual(["top_pitchfork"]);

      // Empty turnIds list is a safe no-op.
      expect(await runtime.interruptOwner("main", undefined, { turnIds: [] })).toEqual({
        interrupted: false,
      });
      expect(adapter.interruptedTurns).toHaveLength(0);

      // Interrupt ONLY fork B; primary A stays active and untouched.
      const resB = await runtime.interruptOwner("main", undefined, { turnIds: [forkB.turnId] });
      expect(resB.interrupted).toBe(true);
      expect(adapter.interruptedTurns).toHaveLength(1);
      const interruptedBSegId = adapter.interruptedTurns[0]?.segmentId;
      expect(interruptedBSegId).toBeDefined();
      expect(runtime.listActiveTurns().some((t) => t.turnId === primaryTurn?.turnId)).toBe(true);
      gatesByText.get("FORK_B")?.();
      gatesByText.delete("FORK_B");
      await forkB.completion.catch(() => undefined);

      // Start Fork C (Pitchfork), then interrupt ONLY primary A; Fork C stays untouched.
      adapter.interruptedTurns.length = 0;
      const forkC = await runtime.dispatchConcurrentMainTurn("FORK_C", {
        topicId: "top_pitchfork",
      });
      await waitForTurns(2);
      const resA = await runtime.interruptOwner("main", undefined, {
        turnIds: [primaryTurn!.turnId],
      });
      expect(resA.interrupted).toBe(true);
      expect(adapter.interruptedTurns).toHaveLength(1);
      expect(adapter.interruptedTurns[0]?.segmentId).not.toBe(interruptedBSegId);
      expect(runtime.listActiveTurns().some((t) => t.turnId === forkC.turnId)).toBe(true);
      gatesByText.get("PRIMARY_A")?.();
      gatesByText.delete("PRIMARY_A");
      await primaryPromise.catch(() => undefined);

      // Finish Fork C cleanly, then verify omitting turnIds interrupts all active Main turns.
      gatesByText.get("FORK_C")?.();
      gatesByText.delete("FORK_C");
      await forkC.completion.catch(() => undefined);

      adapter.interruptedTurns.length = 0;
      const p2 = runtime.sendMainMessage("PRIMARY_A", { topicId: "top_journal" });
      await waitForTurns(1);
      const forkD = await runtime.dispatchConcurrentMainTurn("FORK_B", {
        topicId: "top_pitchfork",
      });
      await waitForTurns(2);
      const resAll = await runtime.interruptOwner("main");
      expect(resAll.interrupted).toBe(true);
      expect(adapter.interruptedTurns).toHaveLength(2);
      for (const release of gatesByText.values()) release();
      gatesByText.clear();
      await Promise.allSettled([p2, forkD.completion]);
    } finally {
      for (const release of gatesByText.values()) release();
      gatesByText.clear();
      await runtime.shutdown();
      store.close();
    }
  });

  it("re-checks primary Main activeTurn.turnId after awaiting fork interrupts", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const gatesByText = new Map<string, () => void>();
    const waitForTurn = async (
      predicate: (turns: ReturnType<typeof runtime.listActiveTurns>) => boolean,
    ) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const active = runtime.listActiveTurns().filter((t) => t.ownerId === "main");
        if (predicate(active)) return active;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("Timed out waiting for expected main turns");
    };

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: "Streaming..." };
      await new Promise<void>((resolve) => {
        if (input.text.includes("FORK_SLOW")) gatesByText.set("FORK_SLOW", resolve);
        else if (input.text.includes("NEW_HIDDEN")) gatesByText.set("NEW_HIDDEN", resolve);
        else if (input.text.includes("OLD_PRIMARY")) gatesByText.set("OLD_PRIMARY", resolve);
        else resolve();
      });
      yield { kind: "turn_completed", status: "completed", finalText: "Done." };
    });

    const origInterrupt = adapter.interruptTurn.bind(adapter);
    let swapDuringForkInterrupt: (() => Promise<void>) | undefined;
    adapter.interruptTurn = async (segment) => {
      if (swapDuringForkInterrupt) {
        const swap = swapDuringForkInterrupt;
        swapDuringForkInterrupt = undefined;
        await swap();
      }
      await origInterrupt(segment);
    };

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        dataDir: path.join(dir, "data"),
        defaultProvider: "mock",
        autoWakeSupervisors: false,
      }),
    });

    try {
      runtime.recoverOnStartup();

      // Start OLD_PRIMARY (Journal) and FORK_SLOW (Journal).
      const oldPrimary = runtime.sendMainMessage("OLD_PRIMARY", {
        topicId: "top_journal",
      });
      const [oldTurn] = await waitForTurn(
        (ts) => ts.length === 1 && gatesByText.has("OLD_PRIMARY"),
      );

      const slowFork = await runtime.dispatchConcurrentMainTurn("FORK_SLOW", {
        topicId: "top_journal",
      });
      await waitForTurn((ts) => ts.length === 2 && gatesByText.has("FORK_SLOW"));

      // While awaiting FORK_SLOW interrupt, OLD_PRIMARY completes and NEW_HIDDEN starts on Primary Main.
      let newHiddenTurnId: string | undefined;
      let newHiddenPromise: Promise<unknown> | undefined;
      swapDuringForkInterrupt = async () => {
        gatesByText.get("OLD_PRIMARY")?.();
        gatesByText.delete("OLD_PRIMARY");
        await oldPrimary;

        newHiddenPromise = runtime.sendMainMessage("NEW_HIDDEN", {
          topicId: "top_pitchfork",
        });
        const activeNow = await waitForTurn(
          (ts) =>
            ts.some((t) => t.topicIds?.[0] === "top_pitchfork") && gatesByText.has("NEW_HIDDEN"),
        );
        newHiddenTurnId = activeNow.find((t) => t.topicIds?.[0] === "top_pitchfork")?.turnId;
      };

      const res = await runtime.interruptOwner("main", undefined, {
        turnIds: [oldTurn!.turnId, slowFork.turnId],
      });
      expect(res.interrupted).toBe(true);
      expect(adapter.interruptedTurns).toHaveLength(1);
      expect(newHiddenTurnId).toBeDefined();
      expect(newHiddenTurnId).not.toBe(oldTurn!.turnId);
      // NEW_HIDDEN must remain active and untouched on Primary Main!
      expect(runtime.listActiveTurns().some((t) => t.turnId === newHiddenTurnId)).toBe(true);

      gatesByText.get("FORK_SLOW")?.();
      gatesByText.delete("FORK_SLOW");
      gatesByText.get("NEW_HIDDEN")?.();
      gatesByText.delete("NEW_HIDDEN");
      await Promise.allSettled([slowFork.completion, newHiddenPromise]);
    } finally {
      for (const release of gatesByText.values()) release();
      gatesByText.clear();
      await runtime.shutdown();
      store.close();
    }
  });

  it("does not seal a replacement hidden turn if primary interruptTurn rejects after swap", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const gatesByText = new Map<string, () => void>();
    const waitForTurn = async (
      predicate: (turns: ReturnType<typeof runtime.listActiveTurns>) => boolean,
    ) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const active = runtime.listActiveTurns().filter((t) => t.ownerId === "main");
        if (predicate(active)) return active;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("Timed out waiting for expected main turns");
    };

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: "Streaming..." };
      await new Promise<void>((resolve) => {
        if (input.text.includes("OLD_PRIMARY")) gatesByText.set("OLD_PRIMARY", resolve);
        else if (input.text.includes("NEW_HIDDEN")) gatesByText.set("NEW_HIDDEN", resolve);
        else resolve();
      });
      yield { kind: "turn_completed", status: "completed", finalText: "Done." };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        dataDir: path.join(dir, "data"),
        defaultProvider: "mock",
        autoWakeSupervisors: false,
      }),
    });

    try {
      runtime.recoverOnStartup();

      const oldPrimary = runtime.sendMainMessage("OLD_PRIMARY", {
        topicId: "top_journal",
      });
      const [oldTurn] = await waitForTurn(
        (ts) => ts.length === 1 && gatesByText.has("OLD_PRIMARY"),
      );

      let newHiddenTurnId: string | undefined;
      let newHiddenPromise: Promise<unknown> | undefined;
      adapter.interruptTurn = async () => {
        // OLD_PRIMARY finishes and NEW_HIDDEN starts before interruptTurn rejects.
        gatesByText.get("OLD_PRIMARY")?.();
        gatesByText.delete("OLD_PRIMARY");
        await oldPrimary;

        newHiddenPromise = runtime.sendMainMessage("NEW_HIDDEN", {
          topicId: "top_pitchfork",
        });
        const activeNow = await waitForTurn(
          (ts) =>
            ts.some((t) => t.topicIds?.[0] === "top_pitchfork") && gatesByText.has("NEW_HIDDEN"),
        );
        newHiddenTurnId = activeNow.find((t) => t.topicIds?.[0] === "top_pitchfork")?.turnId;
        throw new Error("provider interrupt failed after turn ended");
      };

      const res = await runtime.interruptOwner("main", undefined, {
        turnIds: [oldTurn!.turnId],
      });
      expect(res.interrupted).toBe(false);
      expect(newHiddenTurnId).toBeDefined();
      expect(newHiddenTurnId).not.toBe(oldTurn!.turnId);
      expect(adapter.stoppedSegments).toHaveLength(0);
      expect(runtime.listActiveTurns().some((t) => t.turnId === newHiddenTurnId)).toBe(true);

      gatesByText.get("NEW_HIDDEN")?.();
      gatesByText.delete("NEW_HIDDEN");
      await newHiddenPromise;
    } finally {
      for (const release of gatesByText.values()) release();
      gatesByText.clear();
      await runtime.shutdown();
      store.close();
    }
  });
});
