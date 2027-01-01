import { beforeEach, describe, expect, it } from "vitest";
import {
  clearTabRef,
  hasFloatingOverlay,
  openTab,
  replaceTab,
  setOverlayOpen,
  ui,
} from "../src/lib/app";
import {
  describeContextUsage,
  inferModelContextWindow,
  resolveContextWindow,
} from "../src/lib/context-window";
import { validateBrowserUrl } from "../src/lib/native";
import {
  addRecentHost,
  DEFAULT_PREFS,
  hydratePrefsToken,
  loadPrefs,
  normalizeDaemonUrl,
  PREFS_STORAGE_KEY,
  type SecretBridge,
  saveConnectionSecrets,
  savePrefs,
} from "../src/lib/prefs";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function createMemoryBridge(): SecretBridge & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(account: string) {
      return store.get(account) ?? null;
    },
    async set(account: string, token: string) {
      store.set(account, token);
    },
    async delete(account: string) {
      store.delete(account);
    },
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: createMemoryStorage(),
    configurable: true,
    writable: true,
  });
});

describe("Browser URL scheme validation", () => {
  it("allows http:// and https:// URLs and bare dev hosts", () => {
    expect(validateBrowserUrl("https://github.com/pitchfork")).toBe("https://github.com/pitchfork");
    expect(validateBrowserUrl("http://127.0.0.1:5173/app?tab=1")).toBe(
      "http://127.0.0.1:5173/app?tab=1",
    );
    expect(validateBrowserUrl("http://[::1]:4173/")).toBe("http://[::1]:4173/");
    expect(validateBrowserUrl("127.0.0.1:5173")).toBe("http://127.0.0.1:5173/");
    expect(validateBrowserUrl("localhost:3000/docs")).toBe("http://localhost:3000/docs");
  });

  it("strictly rejects non-http(s) schemes and control characters", () => {
    expect(validateBrowserUrl("")).toBeNull();
    expect(validateBrowserUrl("   ")).toBeNull();
    expect(validateBrowserUrl("file:///etc/passwd")).toBeNull();
    expect(validateBrowserUrl("javascript:alert(1)")).toBeNull();
    expect(validateBrowserUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(validateBrowserUrl("tauri://localhost/index.html")).toBeNull();
    expect(validateBrowserUrl("about:blank")).toBeNull();
    expect(validateBrowserUrl("blob:https://example.com/123")).toBeNull();
    expect(validateBrowserUrl("https://example.com/bad\r\nheader")).toBeNull();
    expect(validateBrowserUrl("https://example.com/with space")).toBeNull();
  });
});

describe("macOS Keychain credential storage & legacy migration", () => {
  it("normalizes daemon URLs without trailing slashes, query params, or userinfo", () => {
    expect(normalizeDaemonUrl("HTTPS://Atlas.Tailnet.ts.net///?token=leak#x")).toBe(
      "https://atlas.tailnet.ts.net",
    );
    expect(normalizeDaemonUrl("http://user:pass@127.0.0.1:4790/")).toBe("http://127.0.0.1:4790");
  });

  it("never persists bearer tokens to localStorage inside Tauri and migrates legacy tokens", async () => {
    const bridge = createMemoryBridge();

    // Simulate legacy plaintext token stored in localStorage prior to Keychain upgrade.
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_PREFS,
        serverUrl: "https://atlas.tailnet.ts.net/",
        token: "legacy-secret-token",
      }),
    );

    // loadPrefs in Tauri does not surface plaintext directly.
    const loaded = loadPrefs(true);
    expect(loaded.token).toBe("");

    // hydratePrefsToken migrates legacy token into Keychain and scrubs localStorage.
    const migrated = await hydratePrefsToken(loaded, { tauriRuntime: true, bridge });
    expect(migrated).toBe("legacy-secret-token");
    expect(bridge.store.get("https://atlas.tailnet.ts.net")).toBe("legacy-secret-token");

    const storedAfterMigration = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) ?? "{}") as {
      token?: string;
    };
    expect(storedAfterMigration.token).toBe("");

    // Updating token writes to Keychain and never touches localStorage token field.
    const updated = await saveConnectionSecrets(
      loaded,
      "https://atlas.tailnet.ts.net",
      "rotated-token-99",
      { tauriRuntime: true, bridge },
    );
    expect(updated.token).toBe("rotated-token-99");
    expect(bridge.store.get("https://atlas.tailnet.ts.net")).toBe("rotated-token-99");
    expect(
      (JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) ?? "{}") as { token?: string }).token,
    ).toBe("");

    // Clearing token deletes the Keychain entry.
    await saveConnectionSecrets(updated, "https://atlas.tailnet.ts.net", "   ", {
      tauriRuntime: true,
      bridge,
    });
    expect(bridge.store.has("https://atlas.tailnet.ts.net")).toBe(false);
  });

  it("stores browser tokens strictly in the isolated per-profile map instead of prefs", async () => {
    const prefs = { ...DEFAULT_PREFS, serverUrl: "http://127.0.0.1:4790", token: "" };
    // Plain savePrefs never keeps a duplicate plaintext token inside PREFS_STORAGE_KEY.
    savePrefs({ ...prefs, token: "dev-browser-token" }, false);
    expect(loadPrefs(false).token).toBe("");
    const saved = await saveConnectionSecrets(prefs, prefs.serverUrl, "dev-browser-token", {
      tauriRuntime: false,
    });
    expect(saved.token).toBe("dev-browser-token");
    expect(
      (JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) ?? "{}") as { token?: string }).token,
    ).toBe("");
    expect(await hydratePrefsToken(loadPrefs(false), { tauriRuntime: false })).toBe(
      "dev-browser-token",
    );
  });
});

describe("Floating overlay hygiene", () => {
  it("tracks floating overlays cleanly without double-counting leaks", () => {
    ui.set({ palette: false });
    setOverlayOpen("jump-menu", false);
    setOverlayOpen("bench-plus", false);
    expect(hasFloatingOverlay(ui.get())).toBe(false);

    setOverlayOpen("jump-menu", true);
    setOverlayOpen("jump-menu", true); // idempotent
    expect(hasFloatingOverlay(ui.get())).toBe(true);
    expect(ui.get().overlayCount).toBe(1);

    setOverlayOpen("bench-plus", true);
    expect(ui.get().overlayCount).toBe(2);

    setOverlayOpen("jump-menu", false);
    expect(hasFloatingOverlay(ui.get())).toBe(true);
    expect(ui.get().overlayCount).toBe(1);

    setOverlayOpen("bench-plus", false);
    expect(hasFloatingOverlay(ui.get())).toBe(false);
    expect(ui.get().overlayCount).toBe(0);
  });
});

describe("Model context window resolution and usage formatting", () => {
  it("infers real context windows for active model families", () => {
    expect(inferModelContextWindow("gemini-4-neon-high")).toBe(1_000_000);
    expect(inferModelContextWindow("antigravity/claude-opus-5-5-high")).toBe(1_000_000);
    expect(inferModelContextWindow("llmgw/worker")).toBe(311_000);
    expect(inferModelContextWindow("gpt-6.3-astra")).toBe(400_000);
    expect(inferModelContextWindow("default")).toBeUndefined();
  });

  it("prefers reportedMaxTokens, then catalog contextWindow, then model inference", () => {
    expect(
      resolveContextWindow({
        model: "gemini-4-neon-high",
        models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon", contextWindow: 500_000 }],
        reportedMaxTokens: 256_000,
      }),
    ).toBe(256_000);

    expect(
      resolveContextWindow({
        model: "custom-model",
        models: [{ id: "custom-model", label: "Custom", contextWindow: 128_000 }],
      }),
    ).toBe(128_000);

    expect(resolveContextWindow({ model: "gemini-4-neon-high" })).toBe(1_000_000);
  });

  it("renders normal window occupancy vs cumulative multi-step session totals honestly", () => {
    const normal = describeContextUsage(142_000, 1_000_000);
    expect(normal.mode).toBe("window");
    expect(normal.label).toBe("142k / 1M");
    expect(normal.pct).toBe(14);
    expect(normal.tone).toBe("ok");

    const cumulative = describeContextUsage(1_320_000, 1_000_000);
    expect(cumulative.mode).toBe("cumulative");
    expect(cumulative.label).toBe("1.3M tok");
    expect(cumulative.pct).toBeNull();
    expect(cumulative.tone).toBe("neutral");
    expect(cumulative.tooltip).toContain("model window 1M");
  });
});

describe("Workbench tabs, New Tab replacement, and recent hosts", () => {
  it("replaces a New Tab in-place without accumulating blank tabs and resets collection refs cleanly", () => {
    ui.set({ tabs: [], activeTab: null, bench: "closed" });
    openTab("newtab");
    expect(ui.get().tabs).toHaveLength(1);
    const newTabId = ui.get().tabs[0]?.id as string;
    expect(ui.get().tabs[0]?.kind).toBe("newtab");

    replaceTab(newTabId, "page", "pg_desktop_spec", "Desktop Workbench Spec");
    expect(ui.get().tabs).toHaveLength(1);
    expect(ui.get().tabs[0]?.kind).toBe("page");
    expect(ui.get().tabs[0]?.ref).toBe("pg_desktop_spec");

    clearTabRef(newTabId, "Pages");
    expect(ui.get().tabs[0]?.ref).toBeUndefined();
    expect(ui.get().tabs[0]?.title).toBe("Pages");

    openTab("library");
    expect(ui.get().tabs.some((t) => t.kind === "library")).toBe(true);
    openTab("newtab");
    const nt2 = ui.get().tabs.find((t) => t.kind === "newtab")?.id as string;
    // Replacing New Tab with an already-open singleton focuses the singleton and removes New Tab.
    replaceTab(nt2, "library");
    expect(ui.get().tabs.filter((t) => t.kind === "newtab")).toHaveLength(0);
    expect(ui.get().tabs.filter((t) => t.kind === "library")).toHaveLength(1);
  });

  it("tracks user-entered recent hosts generically without loopback duplication", () => {
    expect(addRecentHost([], "http://127.0.0.1:4790")).toEqual([]);
    const list1 = addRecentHost([], "https://workstation.example.ts.net/");
    expect(list1).toEqual(["https://workstation.example.ts.net"]);
    const list2 = addRecentHost(list1, "https://workstation.example.ts.net");
    expect(list2).toEqual(["https://workstation.example.ts.net"]);
  });
});
