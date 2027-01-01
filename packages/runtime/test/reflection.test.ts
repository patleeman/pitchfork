import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { expect, it, vi } from "vitest";

it.each([
  "unsupported",
  "clean",
  "summary",
  "duplicate",
  "tool",
  "interaction",
  "conflict",
  "manual",
])("checks scheduled reflection safety for %s", async (scenario) => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-reflection-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const manual = scenario === "manual";
  const turns: string[] = [];
  const adapter = new MockProviderAdapter("mock", async function* ({ input, segment }) {
    if (segment.ownerId !== "main") turns.push(input.options?.permissionMode ?? "");
    if (scenario === "tool") {
      yield { kind: "tool_call", callId: "write", tool: "write_file", input: {} };
      yield {
        kind: "tool_result",
        callId: "write",
        tool: "write_file",
        ok: true,
        summary: "Changed files",
      };
    }
    if (scenario === "interaction") {
      yield {
        kind: "interaction_requested",
        interactionId: "write",
        payload: { kind: "approval", subject: "file_change", title: "Allow edit?" },
      };
    }
    if (scenario === "conflict") yield { kind: "text_delta", text: "I changed files." };
    const finalText =
      scenario === "summary"
        ? '{"outcome":"noop","summary":"I changed files"}'
        : scenario === "duplicate"
          ? '{"outcome":"failed","outcome":"noop"}'
          : '{"outcome":"noop"}';
    yield { kind: "turn_completed", status: "completed", finalText };
  });
  const capabilities = adapter.capabilities();
  if (manual || scenario === "unsupported")
    adapter.capabilities = () => ({ ...capabilities, supportsToolFreeReflection: false });
  providers.register(adapter);
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  try {
    const fork = runtime.forkThread(
      { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
      {
        role: "worker",
        title: "Reflection",
        goal: "Review",
        prompt: "Reflect",
        wikiPaths: ["/root.md"],
        origin: "reflection",
        wakeTier: manual ? "urgent" : "silent",
        options: { permissionMode: "full", envVars: { EXTRA: "value" } },
      },
    );
    if (scenario === "unsupported") {
      const failed = await fork;
      expect(failed).toMatchObject({ status: "failed", wakeTier: "urgent" });
      expect(adapter.startedConfigs).toHaveLength(0);
      expect(store.ledger.getActiveSegment(failed.id)).toBeFalsy();
      adapter.capabilities = () => capabilities;
      await runtime.steerThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        failed.id,
        "Retry",
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(adapter.startedConfigs[0]).toMatchObject({
        readOnlyReflection: true,
        mcpServer: { bearerToken: "" },
      });
      return;
    }
    const thread = await fork;
    await vi.advanceTimersByTimeAsync(10);
    const config = adapter.startedConfigs[0]!;
    expect(turns).toEqual([manual ? "full" : "ask"]);
    if (manual) {
      expect(config.systemInstructions).toContain("pages_create");
      expect(config.options.permissionMode).toBe("full");
      expect(runtime.tokens.verify(config.mcpServer.bearerToken)?.ownerId).toBe(thread.id);
    } else {
      expect(config).toMatchObject({
        readOnlyReflection: true,
        mcpServer: { url: "", bearerToken: "" },
      });
      expect(config.systemInstructions).not.toContain("pages_create");
      expect(config.options.permissionMode).toBe("ask");
      expect(config.options.envVars).toBeUndefined();
    }
    if (scenario === "clean") {
      expect(store.ledger.getThread(thread.id)?.status).toBe("landed");
      return;
    }
    if (scenario === "interaction") {
      expect(adapter.resolvedInteractions).toMatchObject([{ response: { decision: "deny" } }]);
    }
    const failed = scenario === "interaction" || scenario === "conflict";
    expect(store.ledger.getThread(thread.id)?.status).toBe(failed ? "failed" : "ready_to_land");
    if (failed) expect(store.ledger.getThread(thread.id)?.wakeTier).toBe("urgent");
    expect(store.ledger.getThread(thread.id)?.verification).toBeUndefined();
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it("projects structured reflection recommendations into readable Inbox bodies and refreshes stale rows", async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-reflection-format-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const payload = JSON.stringify({
    outcome: "recommendations",
    summary: "Two wiki diffs proposed. Autonomy unchanged; see note 2.",
    recommendations: [
      {
        target: "/domains/design/anti-slop.md",
        action: "patch Rules",
        draft_rules: ["- Avoid colored left borders on cards."],
        why: "Repeated correction across reviews.",
        sources: ["ledger:ent_01TEST00000000000000000001"],
      },
      {
        note: "Autonomy upgrade not recommended",
        target: "none",
        action: "noop",
        why: "All landings happened in a single session.",
        sources: [],
      },
    ],
    skipped: ["#101 routine status check"],
  });
  const adapter = new MockProviderAdapter("mock", async function* () {
    yield { kind: "turn_completed", status: "completed", finalText: payload };
  });
  providers.register(adapter);
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  try {
    const thread = await runtime.forkThread(
      { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
      {
        role: "worker",
        title: "Ledger reflection (#100..#110)",
        goal: "Distill durable user habits and corrections into Tree Wiki proposals.",
        prompt: "Reflect",
        wikiPaths: ["/root.md"],
        origin: "reflection",
        wakeTier: "batched",
      },
    );
    await vi.advanceTimersByTimeAsync(10);
    const current = store.ledger.getThread(thread.id)!;
    expect(current.status).toBe("ready_to_land");

    runtime.reconcileThreadInbox();
    const inboxItems = store.ledger.listThreadInbox();
    expect(inboxItems).toHaveLength(1);
    const item = inboxItems[0]!;
    expect(item.body).toContain("`/domains/design/anti-slop.md`");
    expect(item.body).toContain("Avoid colored left borders on cards.");
    expect(item.body).toContain("Autonomy upgrade not recommended");
    expect(item.body).toContain("Skipped");
    expect(item.body).not.toContain('{"outcome":');
    const brief = item.payload["reflectionSummary"];
    expect(typeof brief).toBe("string");
    expect(brief).not.toMatch(/see note 2/i);

    // Simulate an older pre-fix DB row with the summary-only teaser body and verify in-place refresh.
    store.ledger.upsertInboxItem({
      id: item.id,
      sourceKind: "thread",
      sourceId: current.id,
      sourceVersion: current.updatedAt,
      priority: item.priority,
      groupKey: item.groupKey,
      wakeTier: item.wakeTier,
      title: item.title,
      body: "Two wiki diffs proposed. Autonomy unchanged; see note 2.",
      payload: { threadId: current.id },
      createdAt: current.updatedAt,
    });
    expect(runtime.reconcileThreadInbox()).toBe(true);
    const refreshed = store.ledger.getInboxItem(item.id)!;
    expect(refreshed.body).toContain("`/domains/design/anti-slop.md`");
    expect(refreshed.body).toContain("Autonomy upgrade not recommended");
    expect(refreshed.status).toBe("queued");

    // Re-running reconciliation once refreshed is a clean no-op.
    expect(runtime.reconcileThreadInbox()).toBe(false);
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});
