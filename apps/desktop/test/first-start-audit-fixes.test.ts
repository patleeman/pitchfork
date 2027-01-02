import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FkdClient } from "../src/lib/api";
import {
  connect,
  data,
  enterDemoMode,
  formatAttentionNotification,
  handleEvent,
  loadModels,
  resetNotifiedAttentionIds,
  resolveTokenForTarget,
  seedNotifiedAttentionIds,
  setAttentionNotificationSink,
  setClient,
  shouldEnterLiveOnAuthError,
  shouldNotifyAttentionItem,
  stopConnection,
} from "../src/lib/app";
import { wantsDemoMode, wantsTourMode } from "../src/lib/embed";
import {
  defaultLoginCommand,
  formatProviderLabel,
  isMissingExecutableHealth,
  isProviderReady,
  providerHealthBadge,
} from "../src/lib/provider-format";
import type { AttentionItem, ModelInfo, ProviderStatus } from "../src/lib/types";
import {
  createProviderModelDraftController,
  createSerializedProviderSaver,
} from "../src/tabs/SettingsTab";
import { isWorkerPanelEligible } from "../src/tabs/ThreadTab";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

function makeProvider(overrides: Partial<ProviderStatus> & { id: string }): ProviderStatus {
  return {
    enabled: true,
    capabilities: { reasoningLevels: ["low", "medium", "high"] },
    health: { status: "ok", authenticated: true },
    ...overrides,
  };
}

function makeAttention(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: "att_1",
    kind: "approval",
    threadId: "thr_1",
    title: "Run deploy script?",
    body: "Approving runs pnpm deploy.",
    status: "open",
    urgent: true,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  } as AttentionItem;
}

describe("provider formatting and health badges", () => {
  it("formats claude-code and acp-* labels cleanly and prefers displayName", () => {
    expect(formatProviderLabel("claude-code")).toBe("Claude Code");
    expect(formatProviderLabel("codex")).toBe("Codex");
    expect(formatProviderLabel("opencode")).toBe("OpenCode");
    expect(formatProviderLabel("acp-gemini")).toBe("Gemini CLI (ACP)");
    expect(formatProviderLabel("acp-copilot")).toBe("GitHub Copilot (ACP)");
    expect(formatProviderLabel("acp-custom-agent")).toBe("Custom Agent (ACP)");
    expect(formatProviderLabel("acp-gemini", "Google Gemini via ACP")).toBe(
      "Google Gemini via ACP",
    );
  });

  it("classifies missing_executable as Not installed even when message mentions login", () => {
    const claudeMissing = makeProvider({
      id: "claude-code",
      health: {
        status: "missing_executable",
        message: "Binary 'claude' not found on PATH. Install Claude Code and run `claude login`.",
      },
    });
    expect(isMissingExecutableHealth(claudeMissing.health)).toBe(true);
    expect(providerHealthBadge(claudeMissing, true)).toEqual({
      label: "Not installed",
      variant: "muted",
    });
    expect(isProviderReady(claudeMissing)).toBe(false);

    // Normalized server health ("unavailable") with missing-binary message still maps to Not installed.
    const normalizedMissing = makeProvider({
      id: "claude-code",
      health: {
        status: "unavailable",
        message: "Binary 'claude' not found on PATH. Install Claude Code and run `claude login`.",
      },
    });
    expect(providerHealthBadge(normalizedMissing, true).label).toBe("Not installed");
  });

  it("distinguishes needs_login, ready, disabled, and login commands", () => {
    const needsLogin = makeProvider({
      id: "acp-gemini",
      loginCommand: "gemini auth login",
      health: { status: "needs_login", authenticated: false, message: "Sign in required." },
    });
    expect(providerHealthBadge(needsLogin, true)).toEqual({
      label: "Needs login",
      variant: "attention",
    });
    expect(defaultLoginCommand(needsLogin)).toBe("gemini auth login");

    const ready = makeProvider({ id: "codex" });
    expect(providerHealthBadge(ready, true)).toEqual({ label: "Ready", variant: "default" });
    expect(isProviderReady(ready)).toBe(true);
    expect(providerHealthBadge(ready, false)).toEqual({ label: "Disabled", variant: "muted" });
  });
});

describe("loadModels retry after transient failure", () => {
  afterEach(() => {
    stopConnection();
    data.set({ models: {}, modelsLoaded: {}, modelsError: {} });
  });

  it("does not permanently cache [] on error and retries cleanly on the next call", async () => {
    let calls = 0;
    const expectedModels: ModelInfo[] = [{ id: "sonnet", label: "Claude Sonnet" }];
    const client = new FkdClient({
      baseUrl: "http://mock.local",
      transport: {
        request: async () => {
          calls += 1;
          if (calls === 1) {
            throw new Error("ECONNRESET");
          }
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ models: expectedModels }),
          };
        },
      },
    });
    setClient(client);
    data.set({ models: {}, modelsLoaded: {}, modelsError: {} });

    await loadModels("claude-code");
    expect(calls).toBe(1);
    expect(data.get().models["claude-code"]).toBeUndefined();
    expect(data.get().modelsLoaded["claude-code"]).toBeUndefined();
    expect(data.get().modelsError["claude-code"]).toContain("ECONNRESET");

    await loadModels("claude-code");
    expect(calls).toBe(2);
    expect(data.get().models["claude-code"]).toEqual(expectedModels);
    expect(data.get().modelsLoaded["claude-code"]).toBe(true);
    expect(data.get().modelsError["claude-code"]).toBeUndefined();

    // Subsequent call hits cache without re-fetching.
    await loadModels("claude-code");
    expect(calls).toBe(2);
  });

  it("retries empty [] model lists instead of permanently locking the cache", async () => {
    let calls = 0;
    const recovered: ModelInfo[] = [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }];
    const client = new FkdClient({
      baseUrl: "http://mock.local",
      transport: {
        request: async () => {
          calls += 1;
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ models: calls === 1 ? [] : recovered }),
          };
        },
      },
    });
    setClient(client);
    data.set({ models: {}, modelsLoaded: {}, modelsError: {} });

    await loadModels("empty-prov");
    expect(calls).toBe(1);
    expect(data.get().models["empty-prov"]).toEqual([]);
    expect(data.get().modelsLoaded["empty-prov"]).toBeUndefined();

    // Next open retries and caches once a non-empty list returns.
    await loadModels("empty-prov");
    expect(calls).toBe(2);
    expect(data.get().models["empty-prov"]).toEqual(recovered);
    expect(data.get().modelsLoaded["empty-prov"]).toBe(true);

    // Non-empty cached list does NOT re-fetch.
    await loadModels("empty-prov");
    expect(calls).toBe(2);
  });
});

describe("urgent attention OS notification rules", () => {
  afterEach(() => {
    resetNotifiedAttentionIds();
  });

  it("notifies only for open approval, secret, or urgent decision when unfocused and unseen", () => {
    expect(shouldNotifyAttentionItem(makeAttention({ kind: "approval" }), true, false)).toBe(true);
    expect(shouldNotifyAttentionItem(makeAttention({ kind: "secret" }), true, false)).toBe(true);
    expect(
      shouldNotifyAttentionItem(makeAttention({ kind: "decision", urgent: true }), true, false),
    ).toBe(true);
    expect(
      shouldNotifyAttentionItem(makeAttention({ kind: "decision", urgent: false }), true, false),
    ).toBe(false);
    expect(
      shouldNotifyAttentionItem(makeAttention({ kind: "notice", urgent: true }), true, false),
    ).toBe(false);
    // Focused, already notified, or resolved items never fire.
    expect(shouldNotifyAttentionItem(makeAttention({ kind: "approval" }), false, false)).toBe(
      false,
    );
    expect(shouldNotifyAttentionItem(makeAttention({ kind: "approval" }), true, true)).toBe(false);
    expect(
      shouldNotifyAttentionItem(
        makeAttention({ kind: "approval", status: "approved" }),
        true,
        false,
      ),
    ).toBe(false);
  });

  it("formats notification payloads with stable per-item tags and deduplicates hydrated IDs", () => {
    const payload = formatAttentionNotification(
      makeAttention({ id: "att_secret_9", kind: "secret", title: "API key", body: "Enter key." }),
    );
    expect(payload).toEqual({
      title: "Secret requested: API key",
      body: "Enter key.",
      tag: "attention:att_secret_9",
    });

    seedNotifiedAttentionIds(["att_secret_9"]);
    resetNotifiedAttentionIds();
    expect(shouldNotifyAttentionItem(makeAttention({ id: "att_secret_9" }), true, false)).toBe(
      true,
    );
  });

  it("deduplicates real notification deliveries across reconnect replay and 650+ items", () => {
    const delivered: Array<{ title: string; body: string; tag: string }> = [];
    const origDoc = globalThis.document;
    // Simulate an unfocused desktop window during real handleEvent dispatch.
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { hasFocus: () => false, visibilityState: "hidden" },
    });
    setAttentionNotificationSink((payload) => {
      delivered.push(payload);
    });
    try {
      const oldItem = makeAttention({
        id: "att_old_1",
        title: "First approval",
        createdAt: "2027-01-01T00:00:00.000Z",
      });
      const newerItem = makeAttention({
        id: "att_new_2",
        title: "Second approval",
        createdAt: "2027-01-01T00:05:00.000Z",
      });

      // Deliver initial item via real handleEvent.
      handleEvent({
        type: "attention_created",
        item: oldItem,
        counts: { total: 1, perTopic: {} },
      });
      expect(delivered).toHaveLength(1);

      // Replaying the same item across a reconnect (without reset) delivers 0 duplicates.
      handleEvent({
        type: "attention_created",
        item: oldItem,
        counts: { total: 1, perTopic: {} },
      });
      expect(delivered).toHaveLength(1);

      // A newer distinct item delivers exactly once.
      handleEvent({
        type: "attention_created",
        item: newerItem,
        counts: { total: 2, perTopic: {} },
      });
      expect(delivered).toHaveLength(2);

      // Push 650 more open items through the real tracker (exceeding the old 500 cap).
      for (let i = 0; i < 650; i += 1) {
        handleEvent({
          type: "attention_created",
          item: makeAttention({
            id: `att_backlog_${i}`,
            title: `Backlog ${i}`,
            createdAt: "2027-01-01T00:06:00.000Z",
          }),
          counts: { total: i + 3, perTopic: {} },
        });
      }
      expect(delivered).toHaveLength(652);

      // Replaying both the very first item and the first backlog item delivers 0 duplicates.
      handleEvent({
        type: "attention_created",
        item: oldItem,
        counts: { total: 652, perTopic: {} },
      });
      handleEvent({
        type: "attention_created",
        item: makeAttention({
          id: "att_backlog_0",
          title: "Backlog 0",
          createdAt: "2027-01-01T00:06:00.000Z",
        }),
        counts: { total: 652, perTopic: {} },
      });
      expect(delivered).toHaveLength(652);

      // After resetting for a brand-new server profile, the same ID notifies again.
      resetNotifiedAttentionIds();
      handleEvent({
        type: "attention_created",
        item: oldItem,
        counts: { total: 1, perTopic: {} },
      });
      expect(delivered).toHaveLength(653);
    } finally {
      setAttentionNotificationSink(null);
      if (origDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", { configurable: true, value: origDoc });
      }
    }
  });
});

describe("R3 discovery isolation, serialized provider saves, and stale-status contracts", () => {
  it("never forwards an explicit token to a different discovered origin and gates unverified 401/403", async () => {
    const sameOriginToken = await resolveTokenForTarget(
      "http://127.0.0.1:4790",
      "http://127.0.0.1:4790",
      "secret-4790",
      { prefsToken: "prefs-4790", savedServers: [] },
    );
    expect(sameOriginToken).toBe("secret-4790");

    // Different discovered port must NEVER receive the explicit token from :4790.
    const diffOriginToken = await resolveTokenForTarget(
      "http://127.0.0.1:4790",
      "http://127.0.0.1:39677",
      "secret-4790",
      { prefsToken: "prefs-4790", savedServers: [] },
    );
    expect(diffOriginToken).toBe("");

    // Matching saved profile for the exact discovered origin IS allowed.
    const matchedProfileToken = await resolveTokenForTarget(
      "http://127.0.0.1:4790",
      "http://127.0.0.1:39677",
      "secret-4790",
      {
        prefsToken: "prefs-4790",
        savedServers: [{ id: "srv_39677", name: "Local Alt", url: "http://127.0.0.1:39677" }],
        loadToken: async (id) => (id === "srv_39677" ? "token-39677" : ""),
      },
    );
    expect(matchedProfileToken).toBe("token-39677");

    // Unverified discovered endpoints returning 401/403 must stay disconnected.
    expect(
      shouldEnterLiveOnAuthError({ discoveredDifferentOrigin: true, verifiedDaemon: false }),
    ).toBe(false);
    expect(
      shouldEnterLiveOnAuthError({ discoveredDifferentOrigin: false, verifiedDaemon: false }),
    ).toBe(true);
    expect(
      shouldEnterLiveOnAuthError({ discoveredDifferentOrigin: true, verifiedDaemon: true }),
    ).toBe(true);
  });

  it("serializes overlapping provider PATCH writes so newer model-b wins over slower model-a", async () => {
    let settings: Record<string, unknown> | null = {
      providers: { codex: { defaultModel: "initial" }, pi: { enabled: true } },
    };
    const sent: Array<Record<string, Record<string, unknown>>> = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let callCount = 0;

    const saver = createSerializedProviderSaver({
      getLatestSettings: () => settings,
      applySettings: (next) => {
        settings = next;
      },
      patchSettings: async (patch) => {
        callCount += 1;
        sent.push(structuredClone(patch.providers));
        if (callCount === 1) {
          markFirstStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { settings: { providers: structuredClone(patch.providers) } };
      },
    });

    const p1 = saver.enqueue("codex", { defaultModel: "model-a" });
    const p2 = saver.enqueue("codex", { defaultModel: "model-b" });

    // Only the first PATCH is in flight until it completes (strict serialization).
    await firstStarted;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.codex?.defaultModel).toBe("model-a");

    // Complete first slow PATCH; its response is older than p2's seq so it must NOT win.
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.applied).toBe(false);
    expect(r2.ok).toBe(true);
    expect(r2.applied).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.codex?.defaultModel).toBe("model-b");
    expect(sent[1]?.pi?.enabled).toBe(true);
    expect(
      (settings?.providers as Record<string, Record<string, unknown>>)?.codex?.defaultModel,
    ).toBe("model-b");
  });

  it("preserves enabled: true when followed immediately by defaultModel: 'b' on the same provider", async () => {
    let settings: Record<string, unknown> | null = {
      providers: { codex: { enabled: false, defaultModel: "old" } },
    };
    const sent: Array<Record<string, Record<string, unknown>>> = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let callCount = 0;

    const saver = createSerializedProviderSaver({
      getLatestSettings: () => settings,
      applySettings: (next) => {
        settings = next;
      },
      patchSettings: async (patch) => {
        callCount += 1;
        sent.push(structuredClone(patch.providers));
        if (callCount === 1) {
          markFirstStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { settings: { providers: structuredClone(patch.providers) } };
      },
    });

    const p1 = saver.enqueue("codex", { enabled: true });
    const p2 = saver.enqueue("codex", { defaultModel: "b" });

    await firstStarted;
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.applied).toBe(false);
    expect(r2.ok).toBe(true);
    expect(r2.applied).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.codex).toEqual({ enabled: true, defaultModel: "b" });
    expect((settings?.providers as Record<string, Record<string, unknown>>)?.codex).toEqual({
      enabled: true,
      defaultModel: "b",
    });
  });

  it("clears queued merge snapshot on drain so a later external refresh is preserved", async () => {
    let settings: Record<string, unknown> | null = {
      providers: { codex: { enabled: false, defaultModel: "old" } },
    };
    const sent: Array<Record<string, Record<string, unknown>>> = [];
    const saver = createSerializedProviderSaver({
      getLatestSettings: () => settings,
      applySettings: (next) => {
        settings = next;
      },
      patchSettings: async (patch) => {
        sent.push(structuredClone(patch.providers));
        return { settings: { providers: structuredClone(patch.providers) } };
      },
    });

    // Save enabled: true and wait for the queue to drain completely.
    const r1 = await saver.enqueue("codex", { enabled: true });
    expect(r1.ok).toBe(true);
    expect(r1.applied).toBe(true);

    // External settings refresh disables Codex before the next model edit.
    settings = { providers: { codex: { enabled: false, defaultModel: "old" } } };

    // Next save must keep external enabled: false alongside defaultModel: "b".
    const r2 = await saver.enqueue("codex", { defaultModel: "b" });
    expect(r2.ok).toBe(true);
    expect(r2.applied).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.codex).toEqual({ enabled: false, defaultModel: "b" });
    expect((settings?.providers as Record<string, Record<string, unknown>>)?.codex).toEqual({
      enabled: false,
      defaultModel: "b",
    });
  });

  it("revalidates worker panel eligibility when status changes", () => {
    expect(
      isWorkerPanelEligible(
        "steer",
        { status: "active" },
        { isBranch: false, isRunning: true, sealed: false },
      ),
    ).toBe(true);
    expect(
      isWorkerPanelEligible(
        "steer",
        { status: "ready_to_land" },
        { isBranch: false, isRunning: false, sealed: false },
      ),
    ).toBe(false);
    expect(
      isWorkerPanelEligible(
        "land",
        { status: "ready_to_land" },
        { isBranch: false, isRunning: false, sealed: false },
      ),
    ).toBe(true);
    expect(
      isWorkerPanelEligible(
        "land",
        { status: "active" },
        { isBranch: false, isRunning: true, sealed: false },
      ),
    ).toBe(false);
    expect(
      isWorkerPanelEligible(
        "discard",
        { status: "landed" },
        { isBranch: false, isRunning: false, sealed: true },
      ),
    ).toBe(false);
    expect(
      isWorkerPanelEligible(
        "land",
        { status: "ready_to_land" },
        { isBranch: true, isRunning: false, sealed: false },
      ),
    ).toBe(false);
  });

  it("keeps dirty draft text across delayed PATCH responses and retries after failure", async () => {
    const ctrl = createProviderModelDraftController("model-a");
    ctrl.setDraft("model-b");

    // Delayed external sync from an older save must NOT clobber the dirty draft.
    expect(ctrl.syncExternalValue("model-old")).toBe(false);
    expect(ctrl.getDraft()).toBe("model-b");

    // Failed save leaves draft uncommitted so a subsequent blur/Enter retries cleanly.
    const failed = await ctrl.commit(async () => false);
    expect(failed).toBe(false);
    expect(ctrl.getLastCommitted()).toBe("model-a");
    expect(ctrl.isDirty()).toBe(true);

    // Retry succeeds and advances lastCommitted.
    let resolveSave!: (ok: boolean) => void;
    const pending = ctrl.commit(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    expect(ctrl.isInFlight()).toBe(true);
    expect(ctrl.syncExternalValue("model-stale")).toBe(false);
    resolveSave(true);
    expect(await pending).toBe(true);
    expect(ctrl.isInFlight()).toBe(false);
    expect(ctrl.getLastCommitted()).toBe("model-b");
    expect(ctrl.syncExternalValue("model-server")).toBe(true);
    expect(ctrl.getDraft()).toBe("model-server");
  });

  it("removes dead open_inbox handler, guards MergeMenuList filter, and isolates discovered origins", () => {
    const appSrc = readFileSync(path.join(DESKTOP_ROOT, "src/App.tsx"), "utf8");
    expect(appSrc).not.toContain('case "open_inbox"');

    const mergeSrc = readFileSync(
      path.join(DESKTOP_ROOT, "src/components/ProjectHeaderStrip.tsx"),
      "utf8",
    );
    expect(mergeSrc).toContain("targets.length > 8 || filter.length > 0");

    const connSrc = readFileSync(path.join(DESKTOP_ROOT, "src/lib/app/connection.ts"), "utf8");
    expect(connSrc).toContain("resolveTokenForTarget");
    expect(connSrc).toContain("verifyPitchforkDaemon");
    expect(connSrc).toContain("probeAndSwitch(rawTargetUrl, token, generation)");
  });
});

describe("first-start disconnected mode vs explicit demo/tour", () => {
  afterEach(() => {
    stopConnection();
    vi.restoreAllMocks();
  });

  it("preserves explicit ?demo=1 and ?embed=1&tour=1 detection", () => {
    expect(wantsDemoMode("")).toBe(false);
    expect(wantsDemoMode("?demo=1")).toBe(true);
    expect(wantsDemoMode("?embed=1&tour=1")).toBe(true);
    expect(wantsTourMode("?embed=1&tour=1")).toBe(true);
    expect(wantsTourMode("?demo=1")).toBe(false);
  });

  it("enters disconnected mode instead of silent autoDemo when fkd is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    await connect("http://127.0.0.1:49999", "");
    const state = data.get();
    expect(state.mode).toBe("disconnected");
    expect(state.autoDemo).toBe(false);
    expect(state.connError).toContain("ECONNREFUSED");
    stopConnection();
  });

  it("allows explicit opt-in demo mode via enterDemoMode()", async () => {
    await enterDemoMode();
    const state = data.get();
    expect(state.mode).toBe("demo");
    expect(state.autoDemo).toBe(false);
    stopConnection();
  });
});

describe("source contracts for SettingsTab, ProjectHeaderStrip, ThreadTab, and Tauri shell", () => {
  it("debounces fallback defaultModel input and formats provider labels in SettingsTab", () => {
    const src = readFileSync(path.join(DESKTOP_ROOT, "src/tabs/SettingsTab.tsx"), "utf8");
    expect(src).toContain("ProviderDefaultModelInput");
    expect(src).toContain("350");
    expect(src).toContain("onBlur={flush}");
    expect(src).toContain("formatProviderLabel(p.id");
    expect(src).not.toContain('return "opencode providers login"');
  });

  it("removes the 6-item cap from MergeMenuList with a bounded scrollable list", () => {
    const src = readFileSync(
      path.join(DESKTOP_ROOT, "src/components/ProjectHeaderStrip.tsx"),
      "utf8",
    );
    expect(src).not.toContain("targets.slice(0, 6)");
    expect(src).toContain("max-h-56 overflow-y-auto");
    expect(src).toContain("data-merge-menu-list");
  });

  it("wires steerWorker, landWorker, and discardWorker in ThreadTab", () => {
    const src = readFileSync(path.join(DESKTOP_ROOT, "src/tabs/ThreadTab.tsx"), "utf8");
    expect(src).toMatch(/steerWorker\(\s*threadId/);
    expect(src).toMatch(/landWorker\(\s*threadId/);
    expect(src).toMatch(/discardWorker\(\s*threadId/);
  });

  it("removes stale Inbox native menu item and adds daemon.json discovery in Tauri lib.rs", () => {
    const src = readFileSync(path.join(DESKTOP_ROOT, "src-tauri/src/lib.rs"), "utf8");
    expect(src).not.toContain('("open_inbox", "Inbox"');
    expect(src).not.toContain('.item(&item(app, "open_inbox")?)');
    expect(src).toContain("discover_local_daemon_url");
    expect(src).toContain("daemon.json");
  });
});
