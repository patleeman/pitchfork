import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildGuidedHydration,
  createOnboardingExtension,
  GuidedOnboardingStore,
  loadDaemonConfig,
  startPitchforkDaemon,
  validateGuidedAdvance,
} from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
function makeTempDir(prefix = "pitchfork-guided-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function openStore(file: string): GuidedOnboardingStore {
  return new GuidedOnboardingStore(new DatabaseSync(file));
}

describe("guided onboarding store", () => {
  it("fresh empty store starts pending at step 1 and injects only step 1", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    const state = store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    expect(state).toMatchObject({ step: 1, status: "pending", source: "fresh" });
    const hydration = buildGuidedHydration(state);
    expect(hydration).toContain("step 1 of 6");
    expect(hydration).not.toContain("step 2 of 6");
    expect(hydration?.split("\n").length).toBeLessThan(12);
  });

  it("pre-existing workspace grandfathers and never injects", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    const byLedger = store.ensureInitial({ ledgerEntryCount: 3, personalizedRoot: false });
    expect(byLedger).toMatchObject({ status: "skipped", step: 0 });
    expect(byLedger.answers.grandfathered).toBe(true);
    expect(buildGuidedHydration(byLedger)).toBeNull();

    const dir2 = makeTempDir();
    const store2 = openStore(path.join(dir2, "guided.db"));
    expect(store2.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: true })).toMatchObject({
      status: "skipped",
    });
  });

  it("advances through all 6 steps, persists across reopen, then stops injecting", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "guided.db");
    let store = openStore(file);
    store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    // Steps 1..5 advance one at a time; step 4 records involvement.
    expect(store.advance()).toMatchObject({ step: 2, status: "in_progress" });
    expect(store.advance()).toMatchObject({ step: 3 });
    expect(store.advance()).toMatchObject({ step: 4 });
    const s4 = store.advance({ involvement: "check-in" });
    expect(s4).toMatchObject({ step: 5 });
    expect(s4.answers.involvement).toBe("check-in");
    expect(buildGuidedHydration(s4)).toContain("step 5 of 6");
    // Reopen: state must resume at step 5.
    store = openStore(file);
    expect(store.load()).toMatchObject({ step: 5, status: "in_progress" });
    expect(store.advance()).toMatchObject({ step: 6 });
    const done = store.advance({ first_task: "Summarize a workspace repo" });
    expect(done).toMatchObject({ step: 6, status: "completed" });
    expect(buildGuidedHydration(done)).toBeNull();
    expect(store.load()?.status).toBe("completed");
  });

  it("skip silences immediately and restart resets to step 1", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    store.advance();
    const skipped = store.skip();
    expect(skipped.status).toBe("skipped");
    expect(buildGuidedHydration(skipped)).toBeNull();
    const restarted = store.restart();
    expect(restarted).toMatchObject({ step: 1, status: "in_progress", answers: {} });
    expect(buildGuidedHydration(restarted)).toContain("step 1 of 6");
  });

  it("start resumes an in-progress walkthrough and restarts a skipped one", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    store.advance();
    expect(store.start()).toMatchObject({ step: 2, status: "in_progress" });
    store.skip();
    expect(store.start()).toMatchObject({ step: 1, status: "in_progress" });
  });

  it("preserves persisted source on completed and skipped loads", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    for (let i = 0; i < 5; i++) store.advance();
    const done = store.advance();
    expect(done.source).toBe("fresh");
    expect(store.load()?.source).toBe("fresh");
    const skipped = store.skip();
    expect(skipped.source).toBe("fresh");
    expect(store.load()?.source).toBe("fresh");
    const explicit = store.restart();
    expect(explicit.source).toBe("explicit");
    expect(store.load()?.source).toBe("explicit");
  });

  it("rejects nested invalid answers fail-closed with no mutation", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    const cur = store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    expect(validateGuidedAdvance({ answer: { involvement: "bogus" } }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ answer: { preference: 42 } }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ answer: { unknown_key: "x" } }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ answer: { first_task: "x".repeat(501) } }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ answer: { involvement: "check-in" } }, cur)).toMatchObject({
      ok: true,
      answer: { involvement: "check-in" },
    });
  });

  it("validateGuidedAdvance fails closed on bad step/involvement/payloads", () => {
    const dir = makeTempDir();
    const store = openStore(path.join(dir, "guided.db"));
    const cur = store.ensureInitial({ ledgerEntryCount: 0, personalizedRoot: false });
    expect(validateGuidedAdvance({ step: 2 }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ step: "1" }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ involvement: "maybe" }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ preference: "  " }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ answer: [] }, cur).ok).toBe(false);
    expect(validateGuidedAdvance({ step: 1, involvement: "deep-pair" }, cur)).toMatchObject({
      ok: true,
      answer: { involvement: "deep-pair" },
    });
  });
});

function makeMockProvider(id: string, onStart?: (config: SegmentConfig) => void): ProviderAdapter {
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
      supportsResume: false,
      supportsUsage: false,
      permissionModes: ["ask", "auto"],
      reasoningLevels: [],
    }),
    healthCheck: async () => ({ status: "ready" }),
    startSegment: async (config: SegmentConfig): Promise<ActiveSegment> => {
      onStart?.(config);
      return {
        segmentId: config.segmentId,
        providerId: id,
        ownerId: config.ownerId,
        nativeSessionId: `nat_${config.segmentId}`,
      };
    },
    resumeSegment: async (
      _nativeSessionId: string,
      config: SegmentConfig,
    ): Promise<ActiveSegment> => {
      onStart?.(config);
      return {
        segmentId: config.segmentId,
        providerId: id,
        ownerId: config.ownerId,
        nativeSessionId: `nat_${config.segmentId}`,
      };
    },
    async *sendTurn(_segment: ActiveSegment, _input: TurnInput): AsyncIterable<CanonicalEvent> {
      yield { kind: "text_delta", text: "Hello back!" };
      yield { kind: "turn_completed", status: "completed", finalText: "Hello back!" };
    },
    cancelTurn: async () => {},
    disposeSegment: async () => {},
  } as unknown as ProviderAdapter;
}

describe("guided onboarding HTTP routes (daemon)", () => {
  it("serves guided status and validates advance payloads", async () => {
    const dir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "g-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
      extensions: [createOnboardingExtension({ homeDir: makeTempDir() })],
    });
    const headers = { Authorization: "Bearer g-tok", "Content-Type": "application/json" };
    try {
      const get = await fetch(`${daemon.baseUrl}/ext/onboarding/guided`, { headers });
      expect(get.status).toBe(200);
      const state = (await get.json()) as { step: number; status: string };
      // Fresh daemon boot: bootstrap-only Wiki + empty ledger must start pending at step 1.
      expect(state.status).toBe("pending");
      expect(state.step).toBe(1);
      const bad = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({ step: 99, involvement: "nope" }),
      });
      expect(bad.status).toBe(400);
      const nestedBad = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({ answer: { involvement: "bogus" } }),
      });
      expect(nestedBad.status).toBe(400);
      const afterBad = (await (
        await fetch(`${daemon.baseUrl}/ext/onboarding/guided`, { headers })
      ).json()) as { step: number; status: string; answers: Record<string, unknown> };
      expect(afterBad.status).toBe("pending");
      expect(afterBad.step).toBe(1);
      expect(afterBad.answers).toEqual({});
      const restart = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/restart`, {
        method: "POST",
        headers,
      });
      expect(((await restart.json()) as { step: number }).step).toBe(1);
      const good = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({ involvement: "hands-off" }),
      });
      expect(good.status).toBe(200);
      expect(((await good.json()) as { step: number }).step).toBe(2);
      const skip = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/skip`, {
        method: "POST",
        headers,
      });
      expect(skip.status).toBe(200);
      expect(((await skip.json()) as { status: string }).status).toBe("skipped");
      const restart2 = await fetch(`${daemon.baseUrl}/ext/onboarding/guided/restart`, {
        method: "POST",
        headers,
      });
      expect(((await restart2.json()) as { step: number }).step).toBe(1);
    } finally {
      await daemon.close();
    }
  });

  it("exposes onboard_guided MCP tool", async () => {
    const dir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "g2-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
      extensions: [createOnboardingExtension({ homeDir: makeTempDir() })],
    });
    try {
      const tok = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const res = await daemon.mcp.handleRequest(tok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "onboard_guided", arguments: { action: "status" } },
      });
      expect(res.error).toBeUndefined();
      const sc = (res.result as { structuredContent: { status: string; step: number } })
        .structuredContent;
      expect(sc.status).toBe("pending");
      expect(sc.step).toBe(1);
      const workerTok = daemon.runtime.tokens.issue({
        ownerId: "thr_worker_1",
        role: "worker",
        ownedWikiScopes: [],
      });
      const workerRes = await daemon.mcp.handleRequest(workerTok, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "onboard_guided", arguments: { action: "restart" } },
      });
      expect((workerRes.result as { isError?: boolean } | undefined)?.isError).toBe(true);
      const workerErrText = (
        workerRes.result as { content?: readonly { text?: string }[] } | undefined
      )?.content?.[0]?.text;
      expect(workerErrText).toContain("Main-only");

      // onboard_status exposes guided state strictly to Main, omitting it for workers and non-Main supervisors.
      const mainStatusRes = await daemon.mcp.handleRequest(tok, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "onboard_status", arguments: {} },
      });
      expect(mainStatusRes.error).toBeUndefined();
      const mainStatus = (
        mainStatusRes.result as {
          structuredContent: {
            summary: unknown;
            artifacts: unknown[];
            guided?: { status: string; step: number };
          };
        }
      ).structuredContent;
      expect(mainStatus).toHaveProperty("summary");
      expect(Array.isArray(mainStatus.artifacts)).toBe(true);
      expect(mainStatus.guided).toMatchObject({ status: "pending", step: 1 });

      const workerStatusRes = await daemon.mcp.handleRequest(workerTok, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "onboard_status", arguments: {} },
      });
      expect(workerStatusRes.error).toBeUndefined();
      const workerStatus = (
        workerStatusRes.result as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(workerStatus).toHaveProperty("summary");
      expect(Array.isArray(workerStatus["artifacts"])).toBe(true);
      expect("guided" in workerStatus).toBe(false);

      const nonMainSupTok = daemon.runtime.tokens.issue({
        ownerId: "thr_sup_1",
        role: "supervisor",
        ownedWikiScopes: ["/projects/demo"],
      });
      const nonMainSupStatusRes = await daemon.mcp.handleRequest(nonMainSupTok, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "onboard_status", arguments: {} },
      });
      expect(nonMainSupStatusRes.error).toBeUndefined();
      const nonMainSupStatus = (
        nonMainSupStatusRes.result as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect("guided" in nonMainSupStatus).toBe(false);
      daemon.runtime.tokens.revokeToken(nonMainSupTok);

      daemon.runtime.tokens.revokeToken(workerTok);
      const bad = await daemon.mcp.handleRequest(tok, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "onboard_guided", arguments: { action: "bogus" } },
      });
      expect((bad.result as { isError?: boolean } | undefined)?.isError).toBe(true);
      daemon.runtime.tokens.revokeToken(tok);
    } finally {
      await daemon.close();
    }
  });

  it("fresh daemon stays pending at step 1 and injects step 1 hydration on first Main message without prior status call", async () => {
    const dir = makeTempDir();
    const capturedSegments: SegmentConfig[] = [];
    const providers = new ProviderRegistry();
    providers.register(makeMockProvider("codex", (cfg) => capturedSegments.push(cfg)));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "g3-tok",
        defaultProvider: "codex",
      }),
      providers,
      enableUnixSocket: true,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
      extensions: [createOnboardingExtension({ homeDir: makeTempDir() })],
    });
    const headers = { Authorization: "Bearer g3-tok", "Content-Type": "application/json" };
    try {
      // Do NOT call onboard_status or /ext/onboarding/guided before the first message.
      await daemon.runtime.sendMainMessage("Hello Pitchfork, this is my very first message.");
      expect(capturedSegments.length).toBeGreaterThanOrEqual(1);
      const extraSections = capturedSegments[0]!.hydrationInput.extraSections ?? [];
      const joined = extraSections.join("\n");
      expect(joined).toContain("# Guided onboarding — step 1 of 6");
      expect(joined).not.toContain("step 2 of 6");

      const get = await fetch(`${daemon.baseUrl}/ext/onboarding/guided`, { headers });
      expect(get.status).toBe(200);
      const state = (await get.json()) as { step: number; status: string; source?: string };
      expect(state).toMatchObject({ status: "pending", step: 1, source: "fresh" });
      expect(daemon.runtime.store.ledger.getLatestSeq()).toBeGreaterThanOrEqual(2);
    } finally {
      await daemon.close();
    }
  });

  it("detectEstablished fallback treats a single initial human message as fresh, not established", async () => {
    const runSetup = (
      entries: readonly { kind: string; role?: string; actor: string; seq: number }[],
    ) => {
      const db = new DatabaseSync(path.join(makeTempDir(), "onboarding.sqlite"));
      const tools = new Map<
        string,
        (claims: { ownerId: string; role: string }, args: Record<string, unknown>) => unknown
      >();
      let hydrationHook:
        | ((ctx: { ownerId: string }) => { hydrationSections?: string[] } | undefined)
        | undefined;
      const ext = createOnboardingExtension({ homeDir: makeTempDir() });
      ext.setup({
        openSqlite: () => db,
        onHook: (name: string, fn: unknown) => {
          if (name === "hydration.extend") {
            hydrationHook = fn as typeof hydrationHook;
          }
        },
        registerTool: (def: { name: string }, handler: unknown) => {
          tools.set(def.name, handler as typeof tools extends Map<string, infer V> ? V : never);
        },
        registerView: () => {},
        registerAction: () => {},
        registerCommand: () => {},
        registerRoute: () => {},
        runtime: {
          store: {
            ledger: {
              getLatestSeq: () => entries.length,
              readRange: (opts: { afterSeq?: number; limit: number }) =>
                entries.filter((e) => e.seq > (opts.afterSeq ?? 0)).slice(0, opts.limit),
            },
          },
          wiki: {
            listPaths: () => ["/root.md"],
            readRaw: () => {
              throw new Error("skip wiki diff in unit stub");
            },
            repoDir: makeTempDir(),
          },
        },
      } as never);
      const status = tools.get("onboard_guided")!(
        { ownerId: "main", role: "supervisor" },
        { action: "status" },
      ) as { status: string; step: number; source?: string };
      const hydration = hydrationHook?.({ ownerId: "main" });
      return { status, hydration };
    };

    const singleHuman = runSetup([{ seq: 1, kind: "message", role: "human", actor: "human" }]);
    expect(singleHuman.status).toMatchObject({ status: "pending", step: 1, source: "fresh" });
    expect(singleHuman.hydration?.hydrationSections?.[0]).toContain("step 1 of 6");

    const withAssistantReply = runSetup([
      { seq: 1, kind: "message", role: "human", actor: "human" },
      { seq: 2, kind: "message", role: "assistant", actor: "main" },
    ]);
    expect(withAssistantReply.status).toMatchObject({
      status: "skipped",
      step: 0,
      source: "grandfathered",
    });
    expect(withAssistantReply.hydration).toBeUndefined();

    const nonHumanActor = runSetup([
      { seq: 1, kind: "message", role: "human", actor: "automation" },
    ]);
    expect(nonHumanActor.status).toMatchObject({
      status: "skipped",
      step: 0,
      source: "grandfathered",
    });
    expect(nonHumanActor.hydration).toBeUndefined();
  });
});
