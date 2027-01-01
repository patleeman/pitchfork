import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpPitchforkClient, loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import type { SegmentConfig } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";

function makeTrackingAdapter(
  id: string,
  started: { ownerId: string; provider: string; model?: string }[],
) {
  const adapter = new MockProviderAdapter(id);
  const origStart = adapter.startSegment.bind(adapter);
  adapter.startSegment = async (config: SegmentConfig) => {
    started.push({
      ownerId: config.ownerId,
      provider: id,
      ...(config.options?.model !== undefined ? { model: config.options.model } : {}),
    });
    return origStart(config);
  };
  return adapter;
}

describe("routing extension rules", () => {
  it("skips interactive Branches for any and supervisor rules and prevents cross-provider model leaks", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-routing-"));
    const started: { ownerId: string; provider: string; model?: string }[] = [];
    const providers = new ProviderRegistry();
    providers.register(makeTrackingAdapter("antigravity", started));
    providers.register(makeTrackingAdapter("pi", started));
    providers.register(makeTrackingAdapter("remotebox:pi", started));
    providers.register(makeTrackingAdapter("codex", started));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "routing-test-tok",
        defaultProvider: "antigravity",
        autoWakeSupervisors: false,
      }),
      providers,
    });
    const client = createHttpPitchforkClient({
      baseUrl: daemon.baseUrl,
      apiToken: "routing-test-tok",
    });

    try {
      // 1. Add a catch-all `role: "any"` rule first and verify interactive Branches skip it.
      const addAnyRule = await client.runExtensionCommand!("routing", "routing", [
        "add",
        "catch-all-codex",
        "--priority",
        "30",
        "--role",
        "any",
        "--provider",
        "codex",
        "--model",
        "codex-any",
      ]);
      expect(addAnyRule.ok).toBe(true);

      // Interactive Branch (via HTTP parseForkRequest) defaults to role=supervisor
      // and is skipped by the `role: "any"` rule.
      const branchAgainstAny = await client.forkThread!({
        interactive: true,
        prompt: "",
      });
      expect(branchAgainstAny).toMatchObject({
        interactive: true,
        role: "supervisor",
        host: "local",
      });
      expect(started.find((s) => s.ownerId === branchAgainstAny.id)).toEqual({
        ownerId: branchAgainstAny.id,
        provider: "antigravity",
      });

      // 2. Add higher-priority `role: "supervisor"` and `role: "worker"` rules.
      const addSupRule = await client.runExtensionCommand!("routing", "routing", [
        "add",
        "supervisors-to-codex",
        "--priority",
        "10",
        "--role",
        "supervisor",
        "--provider",
        "codex",
        "--model",
        "codex-sup",
      ]);
      expect(addSupRule.ok).toBe(true);

      const addWorkerRule = await client.runExtensionCommand!("routing", "routing", [
        "add",
        "workers-to-pi",
        "--priority",
        "20",
        "--role",
        "worker",
        "--provider",
        "pi",
        "--model",
        "llmgw/worker",
        "--host",
        "remotebox",
      ]);
      expect(addWorkerRule.ok).toBe(true);

      // Interactive Branch is also skipped by `role: "supervisor"` rules and keeps chosen provider/model.
      const branchChosen = await client.forkThread!({
        interactive: true,
        prompt: "",
        provider: "antigravity",
        model: "gemini-custom",
      });
      expect(branchChosen).toMatchObject({
        interactive: true,
        role: "supervisor",
        host: "local",
      });
      expect(started.find((s) => s.ownerId === branchChosen.id)).toEqual({
        ownerId: branchChosen.id,
        provider: "antigravity",
        model: "gemini-custom",
      });

      // Interactive Branch explicitly requesting role="worker" is still skipped.
      const branchAsWorker = await client.forkThread!({
        interactive: true,
        role: "worker",
        prompt: "",
      });
      expect(started.find((s) => s.ownerId === branchAsWorker.id)).toEqual({
        ownerId: branchAsWorker.id,
        provider: "antigravity",
      });

      // 2. Explicit provider="antigravity" (without model or host) matching the worker rule
      //    (provider="pi", model="llmgw/worker", host="remotebox") must NOT leak model, provider, or host.
      const explicitOther = await client.forkThread!({
        role: "worker",
        title: "Agy worker",
        goal: "Run on antigravity",
        prompt: "hello",
        provider: "antigravity",
      });
      expect(explicitOther.host).toBe("local");
      expect(started.find((s) => s.ownerId === explicitOther.id)).toEqual({
        ownerId: explicitOther.id,
        provider: "antigravity",
      });

      // 3. Explicit matching provider="pi" (without model) applies rule.model and rule.host.
      const explicitSame = await client.forkThread!({
        role: "worker",
        title: "Pi worker",
        goal: "Run on pi",
        prompt: "hello",
        provider: "pi",
      });
      expect(explicitSame.host).toBe("remotebox");
      expect(started.find((s) => s.ownerId === explicitSame.id)).toEqual({
        ownerId: explicitSame.id,
        provider: "remotebox:pi",
        model: "llmgw/worker",
      });

      // 4. Omitted provider applies rule.provider, rule.model, and rule.host.
      const omittedProvider = await client.forkThread!({
        role: "worker",
        title: "Default worker",
        goal: "Route via rule",
        prompt: "hello",
      });
      expect(omittedProvider.host).toBe("remotebox");
      expect(started.find((s) => s.ownerId === omittedProvider.id)).toEqual({
        ownerId: omittedProvider.id,
        provider: "remotebox:pi",
        model: "llmgw/worker",
      });

      // 5. Non-interactive supervisor still matches the supervisor rule.
      const supWorker = await client.forkThread!({
        role: "supervisor",
        title: "Lead",
        goal: "Coordinate",
        prompt: "lead",
      });
      expect(started.find((s) => s.ownerId === supWorker.id)).toEqual({
        ownerId: supWorker.id,
        provider: "codex",
        model: "codex-sup",
      });
    } finally {
      await client.close();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
