import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { expect, it } from "vitest";

const supClaims = {
  ownerId: "main" as const,
  role: "supervisor" as const,
  ownedWikiScopes: ["/"],
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-runtime-askhuman-"));
}

function makeRuntime(dir: string): {
  runtime: PitchforkRuntime;
  store: ReturnType<typeof openDataStore>;
} {
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock", attention: { idleDebounceMs: 0 } }),
  });
  return { runtime, store };
}

it("records blocking: false on non-blocking ask_human approvals and keeps Main drainable", async () => {
  const dir = makeTempDir();
  const { runtime, store } = makeRuntime(dir);
  try {
    expect(runtime.canDrainMainTasks()).toBe(true);
    const { approval } = await runtime.askHuman(supClaims, {
      question: "Automation 'nightly' failed: exit 1",
      blocking: false,
    });
    expect(approval.source).toBe("ask_human");
    expect(approval.status).toBe("pending");
    expect(approval.request["blocking"]).toBe(false);
    // A fire-and-forget notification must never occupy Main or freeze task draining.
    expect(runtime.canDrainMainTasks()).toBe(true);
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps blocking ask_human approvals occupying Main until answered", async () => {
  const dir = makeTempDir();
  const { runtime, store } = makeRuntime(dir);
  try {
    const pending = runtime.askHuman(supClaims, {
      question: "Ship release v1?",
      blocking: true,
    });
    await Promise.resolve();
    const approval = store.ledger.listApprovals("pending")[0]!;
    expect(approval.request["blocking"]).toBeUndefined();
    expect(runtime.canDrainMainTasks()).toBe(false);
    await runtime.resolveInteraction(approval.id, { kind: "user_question", answers: ["yes"] });
    await pending;
    expect(runtime.canDrainMainTasks()).toBe(true);
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not let batched ask_human Inbox items freeze Main draining but keeps urgent ones blocking", async () => {
  const dir = makeTempDir();
  const { runtime, store } = makeRuntime(dir);
  try {
    // A non-blocking approval does not occupy Main by itself...
    const { approval } = await runtime.askHuman(supClaims, {
      question: "Automation 'nightly' failed: exit 1",
      blocking: false,
    });
    expect(runtime.canDrainMainTasks()).toBe(true);

    // ...and its batched Inbox drip must not freeze draining either.
    const batched = store.ledger.upsertInboxItem({
      sourceKind: "ask_human",
      sourceId: approval.id,
      priority: 10,
      title: "Question for you",
    });
    expect(batched.wakeTier).toBe("batched");
    expect(runtime.canDrainMainTasks()).toBe(true);

    // An urgent ask_human item is a genuine attention item and still blocks.
    const { approval: urgentApproval } = await runtime.askHuman(supClaims, {
      question: "Urgent: production is on fire",
      blocking: false,
    });
    const urgent = store.ledger.upsertInboxItem({
      sourceKind: "ask_human",
      sourceId: urgentApproval.id,
      priority: 10,
      wakeTier: "urgent",
      title: "Question for you",
    });
    expect(runtime.canDrainMainTasks()).toBe(false);

    store.ledger.setInboxStatus(urgent.id, "dismissed");
    store.ledger.setInboxStatus(batched.id, "dismissed");
    runtime.inboxChanged();
    expect(runtime.canDrainMainTasks()).toBe(true);
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
