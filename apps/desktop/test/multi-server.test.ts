import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveTokenAfterUrlChange,
  serverActionAriaLabel,
} from "../src/components/ConnectionSettingsSection";
import { FkdClient } from "../src/lib/api";
import {
  api,
  attempt,
  connRef,
  data,
  deleteServerProfile,
  getPrefsRef,
  loadModels,
  loadOlderHistory,
  refreshExtensions,
  refreshProviders,
  refreshStatusBoard,
  refreshThreads,
  refreshTopics,
  removeDraft,
  resetServerScopedState,
  resetSession,
  saveServerProfile,
  sendDrafts,
  setCachedDesigns,
  setCachedPages,
  setClient,
  switchModel,
  switchServer,
  turnsStore,
  ui,
} from "../src/lib/app";
import { DEFAULT_PREFS, loadPrefs, PREFS_STORAGE_KEY, savePrefs } from "../src/lib/prefs";
import {
  createDefaultLocalProfile,
  deleteServerToken,
  deriveServerName,
  formatServerDisplayName,
  loadServerToken,
  migrateSavedServers,
  normalizeServerUrl,
  removeServerProfile,
  SERVER_TOKENS_STORAGE_KEY,
  type SecretBridge,
  saveServerToken,
  upsertServerProfile,
  validateServerUrl,
} from "../src/lib/servers";

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

function createMemoryBridge(): SecretBridge & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    async get(account: string) {
      return entries.get(account) ?? null;
    },
    async set(account: string, token: string) {
      entries.set(account, token);
    },
    async delete(account: string) {
      entries.delete(account);
    },
  };
}

describe("multi-server profile store", () => {
  const storage = createMemoryStorage();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates strictly literal http:// and https:// URLs and strips credentials/query/hash", () => {
    expect(validateServerUrl("http://127.0.0.1:4790/")).toBe("http://127.0.0.1:4790");
    expect(validateServerUrl("https://user:pass@Daemon.Example:8443/base/?x=1#y")).toBe(
      "https://daemon.example:8443/base",
    );
    expect(validateServerUrl("javascript:alert(1)")).toBeNull();
    expect(validateServerUrl("file:///etc/passwd")).toBeNull();
    expect(validateServerUrl("ftp://example.com")).toBeNull();
    expect(validateServerUrl("example.com:4790")).toBeNull();
    expect(validateServerUrl("http://127.0.0.1:4790\nX-Inject: 1")).toBeNull();
    expect(validateServerUrl("   ")).toBeNull();
  });

  it("migrates legacy serverUrl + recentHosts + lastSeenSeq with zero data loss", () => {
    const migrated = migrateSavedServers({
      serverUrl: "https://primary.example:4790/",
      recentHosts: [
        "https://secondary.example:4790/",
        "https://primary.example:4790",
        "javascript:bad",
      ],
      lastSeenSeq: 412,
    });
    expect(migrated.savedServers).toHaveLength(2);
    expect(migrated.savedServers[0]?.url).toBe("https://primary.example:4790");
    expect(migrated.savedServers[0]?.lastSeenSeq).toBe(412);
    expect(migrated.savedServers[1]?.url).toBe("https://secondary.example:4790");
    expect(migrated.activeServerId).toBe(migrated.savedServers[0]?.id);
  });

  it("upserts, deduplicates by URL, and falls back safely on remove", () => {
    const base = [createDefaultLocalProfile("http://127.0.0.1:4790")];
    const added = upsertServerProfile(base, {
      name: "Remote A",
      url: "https://remote-a.example:4790/",
    });
    expect("error" in added).toBe(false);
    if ("error" in added) return;
    expect(added.profiles).toHaveLength(2);

    const dup = upsertServerProfile(added.profiles, {
      name: "Remote A Renamed",
      url: "https://remote-a.example:4790",
    });
    expect("error" in dup).toBe(false);
    if ("error" in dup) return;
    expect(dup.profiles).toHaveLength(2);
    expect(dup.saved.name).toBe("Remote A Renamed");

    const invalid = upsertServerProfile(dup.profiles, { name: "Bad", url: "file:///tmp" });
    expect("error" in invalid).toBe(true);

    const removedActive = removeServerProfile(dup.profiles, dup.saved.id, dup.saved.id);
    expect(removedActive.activeChanged).toBe(true);
    expect(removedActive.profiles).toHaveLength(1);
    expect(removedActive.activeServerId).toBe("local");

    const removedLast = removeServerProfile(removedActive.profiles, "local", "local");
    expect(removedLast.profiles).toHaveLength(1);
    expect(removedLast.profiles[0]?.url).toBe("http://127.0.0.1:4790");
  });

  it("isolates bearer tokens strictly per server in Tauri Keychain mode", async () => {
    const bridge = createMemoryBridge();
    const urlA = "https://server-a.example:4790";
    const urlB = "https://server-b.example:4790";

    await saveServerToken("srv-a", urlA, "tok-alpha", { tauriRuntime: true, bridge });
    await saveServerToken("srv-b", urlB, "tok-beta", { tauriRuntime: true, bridge });

    expect(bridge.entries.get(normalizeServerUrl(urlA))).toBe("tok-alpha");
    expect(bridge.entries.get(normalizeServerUrl(urlB))).toBe("tok-beta");
    expect(await loadServerToken("srv-a", urlA, { tauriRuntime: true, bridge })).toBe("tok-alpha");
    expect(await loadServerToken("srv-b", urlB, { tauriRuntime: true, bridge })).toBe("tok-beta");
    expect(
      await loadServerToken("srv-c", "https://server-c.example:4790", {
        tauriRuntime: true,
        bridge,
      }),
    ).toBe("");

    await deleteServerToken("srv-a", urlA, { tauriRuntime: true, bridge });
    expect(await loadServerToken("srv-a", urlA, { tauriRuntime: true, bridge })).toBe("");
    expect(await loadServerToken("srv-b", urlB, { tauriRuntime: true, bridge })).toBe("tok-beta");
  });

  it("isolates bearer tokens strictly per server profile ID in browser mode", async () => {
    await saveServerToken("srv-a", "https://a.example", "secret-a", { tauriRuntime: false });
    await saveServerToken("srv-b", "https://b.example", "secret-b", { tauriRuntime: false });

    expect(await loadServerToken("srv-a", "https://a.example", { tauriRuntime: false })).toBe(
      "secret-a",
    );
    expect(await loadServerToken("srv-b", "https://b.example", { tauriRuntime: false })).toBe(
      "secret-b",
    );
    expect(await loadServerToken("srv-none", "https://c.example", { tauriRuntime: false })).toBe(
      "",
    );

    const raw = JSON.parse(storage.getItem(SERVER_TOKENS_STORAGE_KEY) ?? "{}") as Record<
      string,
      string
    >;
    expect(raw["srv-a"]).toBe("secret-a");
    expect(raw["srv-b"]).toBe("secret-b");

    await deleteServerToken("srv-a", "https://a.example", { tauriRuntime: false });
    expect(await loadServerToken("srv-a", "https://a.example", { tauriRuntime: false })).toBe("");
    expect(await loadServerToken("srv-b", "https://b.example", { tauriRuntime: false })).toBe(
      "secret-b",
    );
  });

  it("derives clean short machine names while preserving IPs, loopback, and public domains", () => {
    expect(deriveServerName("http://127.0.0.1:4790")).toBe("Local");
    expect(deriveServerName("http://localhost:4790")).toBe("Local");
    expect(deriveServerName("http://[::1]:4790")).toBe("Local");

    // Tailscale MagicDNS and local/mDNS/LAN domains shorten to first DNS label.
    expect(deriveServerName("https://box.tail12345.ts.net:4790")).toBe("box");
    expect(deriveServerName("https://node-1.sub.tail12345.ts.net")).toBe("node-1");
    expect(deriveServerName("http://box.tail12345.ts.net.:4790")).toBe("box");
    expect(deriveServerName("http://studio.local:4790")).toBe("studio");
    expect(deriveServerName("http://build-box.lan:4790")).toBe("build-box");
    expect(deriveServerName("http://nas.home.arpa:4790")).toBe("nas");
    expect(deriveServerName("http://devbox.localdomain:4790")).toBe("devbox");

    // Bare suffixes stay intact rather than producing empty labels.
    expect(deriveServerName("https://ts.net:4790")).toBe("ts.net");
    expect(deriveServerName("http://local:4790")).toBe("local");

    // IPv4 and IPv6 literals are never split on dots or colons.
    expect(deriveServerName("http://100.64.1.2:4790")).toBe("100.64.1.2");
    expect(deriveServerName("http://192.168.10.25:4790")).toBe("192.168.10.25");
    expect(deriveServerName("http://[fd7a:115c:a1e0::42]:4790")).toBe("[fd7a:115c:a1e0::42]");

    // Regular public domains and single-label hosts stay recognizable.
    expect(deriveServerName("https://daemon.example.com:8443")).toBe("daemon.example.com");
    expect(deriveServerName("http://atlas:4790")).toBe("atlas");
  });

  it("formats saved profile display names without overwriting explicit custom nicknames", () => {
    // Legacy auto-derived raw hostnames / hosts / URLs render cleanly as short names.
    expect(
      formatServerDisplayName({
        name: "mybox.tail12345.ts.net",
        url: "http://mybox.tail12345.ts.net:4790",
      }),
    ).toBe("mybox");
    expect(
      formatServerDisplayName({
        name: "MYBOX.TAIL12345.TS.NET.",
        url: "http://mybox.tail12345.ts.net:4790",
      }),
    ).toBe("mybox");
    expect(
      formatServerDisplayName({
        name: "mybox.tail12345.ts.net:4790",
        url: "http://mybox.tail12345.ts.net:4790",
      }),
    ).toBe("mybox");
    expect(
      formatServerDisplayName({
        name: "http://studio.local:4790",
        url: "http://studio.local:4790",
      }),
    ).toBe("studio");
    expect(
      formatServerDisplayName({
        name: "studio.local",
        url: "http://studio.local:4790",
      }),
    ).toBe("studio");
    expect(
      formatServerDisplayName({
        name: "server.lan",
        url: "http://server.lan:4790",
      }),
    ).toBe("server");
    expect(
      formatServerDisplayName({
        name: "127.0.0.1",
        url: "http://127.0.0.1:4790",
      }),
    ).toBe("Local");
    expect(
      formatServerDisplayName({
        name: "   ",
        url: "http://nas.home.arpa:4790",
      }),
    ).toBe("nas");

    // IP addresses remain intact.
    expect(
      formatServerDisplayName({
        name: "100.64.1.2",
        url: "http://100.64.1.2:4790",
      }),
    ).toBe("100.64.1.2");

    // Explicit custom nicknames are preserved verbatim.
    expect(
      formatServerDisplayName({
        name: "Work Box",
        url: "http://workstation.tail12345.ts.net:4790",
      }),
    ).toBe("Work Box");
    expect(
      formatServerDisplayName({
        name: "Studio Mac",
        url: "http://studio.local:4790",
      }),
    ).toBe("Studio Mac");
    expect(
      formatServerDisplayName({
        name: "Local Dev",
        url: "http://127.0.0.1:4790",
      }),
    ).toBe("Local Dev");
    expect(
      formatServerDisplayName({
        name: "alias.tail99999.ts.net",
        url: "http://other.tail12345.ts.net:4790",
      }),
    ).toBe("alias.tail99999.ts.net");

    // Non-shortened hostnames must preserve intentional custom casing/suffix nicknames verbatim.
    expect(
      formatServerDisplayName({
        name: "BOX",
        url: "http://box:4790",
      }),
    ).toBe("BOX");
    expect(
      formatServerDisplayName({
        name: "Box.",
        url: "http://box:4790",
      }),
    ).toBe("Box.");
    expect(
      formatServerDisplayName({
        name: "Box:4790",
        url: "http://box:4790",
      }),
    ).toBe("Box:4790");
    expect(
      formatServerDisplayName({
        name: "LOCALHOST",
        url: "http://localhost:4790",
      }),
    ).toBe("LOCALHOST");
  });

  it("disambiguates Edit/Remove aria-labels when saved servers collide on short display name", () => {
    const profiles = [
      { id: "srv_ts", name: "box.tail1.ts.net", url: "http://box.tail1.ts.net:4790" },
      { id: "srv_mdns", name: "box.local", url: "http://box.local:4790" },
      { id: "srv_studio", name: "studio.local", url: "http://studio.local:4790" },
    ];
    expect(serverActionAriaLabel("Edit", profiles[0]!, profiles)).toBe(
      "Edit box (http://box.tail1.ts.net:4790)",
    );
    expect(serverActionAriaLabel("Remove", profiles[1]!, profiles)).toBe(
      "Remove box (http://box.local:4790)",
    );
    expect(serverActionAriaLabel("Edit", profiles[2]!, profiles)).toBe("Edit studio");
    expect(serverActionAriaLabel("Remove", profiles[2]!, profiles)).toBe("Remove studio");
  });
});

describe("atomic live server switch & state isolation", () => {
  const storage = createMemoryStorage();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wipes all server-scoped state, closes socket, bumps epochs, and keeps Settings tab", () => {
    const closeSpy = vi.fn();
    connRef.socket = { close: closeSpy };
    const startGen = connRef.connectGeneration;
    const startEpoch = connRef.attentionMutationEpoch;
    const startAttReq = connRef.attentionReqGen;
    const startBranchReq = connRef.branchReqGen;

    turnsStore.set({
      turns: {
        t1: {
          turnId: "t1",
          ownerId: "main",
          provider: "test",
          startedAt: new Date().toISOString(),
          text: "stale",
          thinking: "",
          tools: [],
        },
      },
    });
    setCachedPages([
      {
        id: "pg_1",
        title: "Old Server Page",
        kind: "note",
        status: "active",
        pinned: false,
        relPath: "old.md",
        rev: "rev1",
        openCommentCount: 0,
        createdAt: "",
        updatedAt: "",
        bodyPreview: "",
      },
    ]);
    setCachedDesigns([]);
    data.set({
      host: "old-host",
      latestSeq: 999,
      ledger: [
        {
          id: "e1",
          seq: 999,
          kind: "message",
          role: "user",
          text: "From Server A",
          createdAt: new Date().toISOString(),
        } as unknown as typeof data extends { get(): { ledger: infer L } }
          ? L extends (infer E)[]
            ? E
            : never
          : never,
      ],
      threads: {
        thr_a: {
          id: "thr_a",
          title: "Server A Worker",
          status: "active",
          role: "worker",
          createdAt: "",
          updatedAt: "",
        } as unknown as ReturnType<typeof data.get>["threads"][string],
      },
      attention: [
        {
          id: "att_a",
          kind: "approval",
          source: "system",
          threadKey: "main",
          threadId: null,
          segmentId: null,
          topicId: null,
          anchorEntryId: null,
          anchorEntrySeq: null,
          title: "Server A approval",
          body: "",
          options: null,
          action: null,
          secretMeta: null,
          blocking: true,
          urgent: false,
          dedupeKey: null,
          cooldownUntil: null,
          occurrenceCount: 1,
          status: "open",
          resolution: null,
          resolvedAt: null,
          legacyRef: null,
          createdAt: "",
          updatedAt: "",
        },
      ],
      extensions: [
        {
          id: "ext_a",
          name: "Server A Ext",
          version: "1.0.0",
          description: "",
          views: [],
          commands: [],
          tools: [],
        },
      ],
      queue: {
        main: [
          {
            id: "q1",
            text: "stale queued",
            createdAt: "",
          },
        ],
      },
    });
    ui.set({
      attentionDiscuss: { id: "att_a", title: "Server A approval", kind: "approval" },
      topicFilters: ["top_a"],
      topicFilter: "top_a",
      tabs: [
        { id: "tab-settings", kind: "settings", title: "Settings" },
        { id: "tab-page", kind: "page", title: "Old Page", ref: "pg_1" },
        { id: "tab-ext", kind: "ext_panel", title: "Metrics", ref: "metrics-panel/metrics" },
      ],
      activeTab: "tab-page",
    });

    resetServerScopedState("https://server-b.example:4790");

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(connRef.connectGeneration).toBeGreaterThan(startGen);
    expect(connRef.attentionMutationEpoch).toBeGreaterThan(startEpoch);
    expect(connRef.attentionReqGen).toBeGreaterThan(startAttReq);
    expect(connRef.branchReqGen).toBeGreaterThan(startBranchReq);

    const next = data.get();
    expect(next.baseUrl).toBe("https://server-b.example:4790");
    expect(next.ledger).toEqual([]);
    expect(next.threads).toEqual({});
    expect(next.attention).toEqual([]);
    expect(next.extensions).toEqual([]);
    expect(next.queue).toEqual({});
    expect(next.latestSeq).toBe(0);
    expect(next.mode).toBe("connecting");
    expect(Object.keys(turnsStore.get().turns)).toHaveLength(0);

    const nextUi = ui.get();
    expect(nextUi.attentionDiscuss).toBeNull();
    expect(nextUi.topicFilters).toEqual([]);
    expect(nextUi.tabs.map((t) => t.kind)).toEqual(["settings"]);
    expect(nextUi.activeTab).toBe("tab-settings");
  });

  it("switchServer persists outgoing lastSeenSeq and never carries Server A token to Server B", async () => {
    const bridge = createMemoryBridge();
    const prefs = getPrefsRef();
    prefs.savedServers = [
      { id: "srv-a", name: "Server A", url: "https://a.example:4790" },
      { id: "srv-b", name: "Server B", url: "https://b.example:4790" },
    ];
    prefs.activeServerId = "srv-a";
    prefs.serverUrl = "https://a.example:4790";
    prefs.token = "secret-a";
    await saveServerToken("srv-a", "https://a.example:4790", "secret-a", {
      tauriRuntime: true,
      bridge,
    });
    data.set({ latestSeq: 245 });

    // Switch to Server B (which has NO token).
    const ok = await switchServer("srv-b", { tauriRuntime: true, bridge });
    expect(ok).toBe(true);
    expect(prefs.activeServerId).toBe("srv-b");
    expect(prefs.token).toBe("");
    expect(prefs.savedServers.find((s) => s.id === "srv-a")?.lastSeenSeq).toBe(245);
    expect(data.get().baseUrl).toBe("https://b.example:4790");
    // Cancel retry timer opened by failed fetch to fake host in unit test.
    if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
    connRef.retryTimer = null;
  });

  it("drops inherited bearer token when editing a server URL (including A -> B -> C)", async () => {
    const step1 = resolveTokenAfterUrlChange({
      token: "secret-a",
      tokenBoundUrl: "https://a.example:4790",
      nextRawUrl: "https://b.example:4790/",
    });
    expect(step1.cleared).toBe(true);
    expect(step1.token).toBe("");
    expect(step1.tokenBoundUrl).toBe("https://b.example:4790");

    // Typing a new token for B binds it to B; then changing URL to C clears B's token too.
    const step2 = resolveTokenAfterUrlChange({
      token: "secret-b",
      tokenBoundUrl: "https://b.example:4790",
      nextRawUrl: "https://c.example:4790",
    });
    expect(step2.cleared).toBe(true);
    expect(step2.token).toBe("");

    // Also verify saveServerProfile scrubs A's token and never copies it to B on URL edit.
    const bridge = createMemoryBridge();
    const prefs = getPrefsRef();
    prefs.savedServers = [
      { id: "srv-edit", name: "Editable", url: "https://a.example:4790" },
      { id: "srv-other", name: "Other", url: "https://other.example:4790" },
    ];
    prefs.activeServerId = "srv-other";
    await saveServerToken("srv-edit", "https://a.example:4790", "secret-a", {
      tauriRuntime: true,
      bridge,
    });

    await saveServerProfile(
      {
        id: "srv-edit",
        name: "Editable B",
        url: "https://b.example:4790",
        updateToken: false,
      },
      { tauriRuntime: true, bridge },
    );
    expect(
      await loadServerToken("srv-edit", "https://a.example:4790", { tauriRuntime: true, bridge }),
    ).toBe("");
    expect(
      await loadServerToken("srv-edit", "https://b.example:4790", { tauriRuntime: true, bridge }),
    ).toBe("");
  });

  it("auto-detects Tauri runtime in loadServerToken/switchServer without explicit options", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const invokeCalls: { cmd: string; args: Record<string, unknown> }[] = [];
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          invokeCalls.push({ cmd, args });
          if (cmd === "secret_get_token") return "keychain-tok";
          return null;
        },
      },
    });
    try {
      // Seed a decoy browser token — Tauri mode must ignore it and use Keychain.
      storage.setItem(SERVER_TOKENS_STORAGE_KEY, JSON.stringify({ "srv-k": "wrong-browser-tok" }));
      const prefs = getPrefsRef();
      prefs.savedServers = [
        { id: "local", name: "Local", url: "http://127.0.0.1:4790" },
        { id: "srv-k", name: "Keychain Host", url: "https://k.example:4790" },
      ];
      prefs.activeServerId = "local";

      await switchServer("srv-k");
      expect(invokeCalls.some((c) => c.cmd === "secret_get_token")).toBe(true);
      expect(prefs.token).toBe("keychain-tok");
      if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
      connRef.retryTimer = null;
    } finally {
      if (prevWindow === undefined) vi.unstubAllGlobals();
      else vi.stubGlobal("window", prevWindow);
    }
  });

  it("never keeps duplicate plaintext token in browser prefs and never resurrects deleted credentials", async () => {
    storage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_PREFS,
        savedServers: [
          { id: "local", name: "Local", url: "http://127.0.0.1:4790" },
          { id: "srv-del", name: "Temp", url: "https://temp.example:4790" },
        ],
        activeServerId: "srv-del",
        serverUrl: "https://temp.example:4790",
        token: "legacy-plaintext-tok",
      }),
    );

    const loaded = loadPrefs(false);
    expect(loaded.token).toBe("");
    const storedAfterLoad = JSON.parse(storage.getItem(PREFS_STORAGE_KEY) ?? "{}") as {
      token?: string;
    };
    expect(storedAfterLoad.token).toBe("");

    savePrefs({ ...loaded, token: "should-not-persist" }, false);
    const storedAfterSave = JSON.parse(storage.getItem(PREFS_STORAGE_KEY) ?? "{}") as {
      token?: string;
    };
    expect(storedAfterSave.token).toBe("");

    // Deleting the profile scrubs its token map entry and never resurrects legacy token.
    const prefs = getPrefsRef();
    prefs.savedServers = loaded.savedServers;
    prefs.activeServerId = "srv-del";
    await deleteServerProfile("srv-del", { tauriRuntime: false });
    expect(
      await loadServerToken("srv-del", "https://temp.example:4790", { tauriRuntime: false }),
    ).toBe("");
    if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
    connRef.retryTimer = null;
  });

  it("propagates Keychain deletion failure without silently removing the profile", async () => {
    const failingBridge: SecretBridge = {
      async get() {
        return "tok-stuck";
      },
      async set() {},
      async delete() {
        throw new Error("Keychain locked");
      },
    };
    const prefs = getPrefsRef();
    prefs.savedServers = [
      { id: "local", name: "Local", url: "http://127.0.0.1:4790" },
      { id: "srv-fail", name: "Fail Host", url: "https://fail.example:4790" },
    ];
    prefs.activeServerId = "local";

    await expect(
      deleteServerProfile("srv-fail", { tauriRuntime: true, bridge: failingBridge }),
    ).rejects.toThrow("Keychain locked");
    expect(prefs.savedServers.some((s) => s.id === "srv-fail")).toBe(true);
  });

  it("synchronously swaps out stale API client and serializes concurrent switchServer calls", async () => {
    const closeSpy = vi.fn();
    connRef.socket = { close: closeSpy };
    setClient(
      new FkdClient({
        baseUrl: "https://a.example:4790",
        token: "secret-a",
        transport: {
          async request() {
            return { status: 200, contentType: "application/json", body: "{}" };
          },
        },
      }),
    );

    let resolveB!: (v: string | null) => void;
    let resolveC!: (v: string | null) => void;
    const bridge: SecretBridge = {
      async get(account) {
        if (account.includes("b.example")) {
          return new Promise((r) => {
            resolveB = r;
          });
        }
        return new Promise((r) => {
          resolveC = r;
        });
      },
      async set() {},
      async delete() {},
    };

    const prefs = getPrefsRef();
    prefs.savedServers = [
      { id: "srv-a", name: "A", url: "https://a.example:4790" },
      { id: "srv-b", name: "B", url: "https://b.example:4790" },
      { id: "srv-c", name: "C", url: "https://c.example:4790" },
    ];
    prefs.activeServerId = "srv-a";

    const switchB = switchServer("srv-b", { tauriRuntime: true, bridge });
    // Before B's token resolves, socket must already be closed and api() must NOT point at A.
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(api().baseUrl).toBe("https://b.example:4790");
    expect(api().token).toBe("");

    const switchC = switchServer("srv-c", { tauriRuntime: true, bridge });
    resolveC("token-c");
    const cWon = await switchC;
    expect(cWon).toBe(true);

    // Late resolution of B must be discarded cleanly.
    resolveB("token-b");
    const bWon = await switchB;
    expect(bWon).toBe(false);
    expect(prefs.activeServerId).toBe("srv-c");
    expect(prefs.token).toBe("token-c");
    if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
    connRef.retryTimer = null;
  });

  it("discards delayed Server A async responses after switching to Server B", async () => {
    const resolvers: (() => void)[] = [];
    const deferredClient = new FkdClient({
      baseUrl: "https://old.example:4790",
      token: "old-tok",
      transport: {
        async request(req) {
          await new Promise<void>((resolve) => resolvers.push(resolve));
          if (req.url.includes("/status-board")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ledgerTags: { 1: { topicId: "old" } } }),
            };
          }
          if (req.url.includes("/providers") && !req.url.includes("/models")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                providers: [{ id: "old-provider", available: true, health: {} }],
              }),
            };
          }
          if (req.url.includes("/models")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ models: [{ id: "old-model", label: "Old Model" }] }),
            };
          }
          if (req.url.includes("/topics")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                topics: [{ id: "top_old", title: "Old Topic", threadIds: [], pageIds: [] }],
              }),
            };
          }
          if (req.url.includes("/threads")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                threads: [{ id: "thr_old", title: "Old Thread", status: "active" }],
              }),
            };
          }
          if (req.url.includes("/ledger")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                entries: [
                  {
                    id: "old_e",
                    seq: 1,
                    kind: "message",
                    role: "user",
                    text: "old",
                    createdAt: "",
                  },
                ],
                latestSeq: 1,
              }),
            };
          }
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              registryOk: true,
              extensions: [
                {
                  id: "ext_old",
                  name: "Old",
                  version: "1.0.0",
                  description: "",
                  views: [],
                  commands: [],
                  tools: [],
                },
              ],
            }),
          };
        },
      },
    });
    setClient(deferredClient);
    data.set({
      ledger: [
        {
          id: "cur_e",
          seq: 5,
          kind: "message",
          role: "user",
          text: "current",
          createdAt: "",
        } as unknown as ReturnType<typeof data.get>["ledger"][number],
      ],
    });

    const staleGen = connRef.connectGeneration;
    const p1 = refreshStatusBoard(staleGen);
    const p2 = refreshProviders(staleGen);
    const p3 = loadModels("old-provider", staleGen);
    const p4 = refreshTopics(staleGen);
    const p5 = refreshThreads(staleGen);
    const p6 = loadOlderHistory(staleGen);
    const p7 = refreshExtensions(staleGen);

    // Switch servers while all Server A requests are in flight.
    resetServerScopedState("https://new.example:4790");

    // Flush every late Server A response.
    for (const r of resolvers) r();
    await Promise.all([p1, p2, p3, p4, p5, p6, p7]);

    const after = data.get();
    expect(after.statusBoard).toBeNull();
    expect(after.providers).toEqual([]);
    expect(after.models).toEqual({});
    expect(after.topics).toEqual([]);
    expect(after.threads).toEqual({});
    expect(after.ledger).toEqual([]);
    expect(after.extensions).toEqual([]);
  });

  it("discards a delayed switchModel status response from Server A after switching to Server B", async () => {
    let resolveSwitch!: () => void;
    let resolveStatus!: () => void;
    const serverAClient = new FkdClient({
      baseUrl: "https://server-a.example:4790",
      token: "tok-a",
      transport: {
        async request(req) {
          if (req.method === "POST") {
            await new Promise<void>((r) => {
              resolveSwitch = r;
            });
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: true }),
            };
          }
          await new Promise<void>((r) => {
            resolveStatus = r;
          });
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              latestSeq: 999,
              wikiCommit: "stale-a",
              activeThreads: [],
              activeMainSegment: { provider: "server-a-provider", model: "stale-a-model" },
            }),
          };
        },
      },
    });
    setClient(serverAClient);
    data.set({
      autoAdvance: false,
      status: null,
    });

    const pendingSwitchModel = switchModel("server-a-provider", "stale-a-model");
    // Switch servers while switchModel() is awaiting its POST /model response.
    resetServerScopedState("https://server-b.example:4790");
    expect(data.get().autoAdvance).toBe(true);

    resolveSwitch();
    resolveStatus?.();
    await pendingSwitchModel;

    // Server A's status must never overwrite Server B (which stays null).
    expect(data.get().status).toBeNull();
    expect(data.get().baseUrl).toBe("https://server-b.example:4790");
  });

  it("resets autoAdvance back to true across switchServer and discards late status after switchModel POST", async () => {
    let resolveModelPost!: () => void;
    let resolveStatusStarted!: () => void;
    const statusStarted = new Promise<void>((r) => {
      resolveStatusStarted = r;
    });
    let resolveLateStatus!: () => void;
    const serverAClient = new FkdClient({
      baseUrl: "https://a2.example:4790",
      token: "tok-a2",
      transport: {
        async request(req) {
          if (req.url.includes("/api/v1/status")) {
            resolveStatusStarted();
            await new Promise<void>((r) => {
              resolveLateStatus = r;
            });
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                latestSeq: 777,
                wikiCommit: "from-a2",
                activeThreads: [],
                activeMainSegment: { provider: "p-a2", model: "m-a2" },
              }),
            };
          }
          await new Promise<void>((r) => {
            resolveModelPost = r;
          });
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true }),
          };
        },
      },
    });
    setClient(serverAClient);
    data.set({ autoAdvance: false, status: null });

    const pending = switchModel("p-a2", "m-a2");
    resolveModelPost();
    // Deterministically wait until /api/v1/status is actually in flight before switching.
    await statusStarted;

    const prefs = getPrefsRef();
    prefs.savedServers = [
      { id: "srv-a2", name: "A2", url: "https://a2.example:4790" },
      { id: "srv-b2", name: "B2", url: "https://b2.example:4790" },
    ];
    prefs.activeServerId = "srv-a2";
    const switched = await switchServer("srv-b2", { tauriRuntime: false });
    expect(switched).toBe(true);
    expect(data.get().autoAdvance).toBe(true);

    resolveLateStatus();
    await pending;
    // Server A's late status ("from-a2") must never overwrite Server B (which may fall back to demo in tests).
    expect(data.get().status?.wikiCommit).not.toBe("from-a2");
    if (connRef.retryTimer) clearTimeout(connRef.retryTimer);
    connRef.retryTimer = null;
  });

  it("never deletes Server A drafts against Server B when removeDraft runs across a switch", async () => {
    const serverBRequests: string[] = [];

    setClient(
      new FkdClient({
        baseUrl: "https://draft-a.example:4790",
        token: "tok-a",
        transport: {
          async request() {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ comment: { id: "cmt_from_a" } }),
            };
          },
        },
      }),
    );

    // Seed a draft that is ALREADY persisted on Server A with a real commentId so
    // removeDraft WOULD send DELETE to Server B if the connectGeneration guard were absent.
    const draftId = "d_persisted_a";
    ui.set({
      drafts: [
        {
          id: draftId,
          commentId: "cmt_from_a",
          storedBody: "Comment on A",
          artifactKind: "page",
          artifactId: "pg_from_a",
          artifactTitle: "Page A",
          body: "Comment on A",
        },
      ],
    });

    // removeDraft captures `draft` (with commentId = "cmt_from_a") and queues its delete
    // inside `saving.catch(...).then(...)` on the microtask queue.
    removeDraft(draftId);

    // Switch to Server B synchronously before that microtask executes.
    resetServerScopedState("https://draft-b.example:4790");
    setClient(
      new FkdClient({
        baseUrl: "https://draft-b.example:4790",
        token: "tok-b",
        transport: {
          async request(req) {
            serverBRequests.push(`${req.method} ${req.url}`);
            return { status: 200, contentType: "application/json", body: "{}" };
          },
        },
      }),
    );

    // Deterministically drain the full saving.catch().then().catch() microtask chain.
    const drained = Promise.resolve()
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined);
    await drained;

    expect(serverBRequests).toEqual([]);
  });

  it("never bumps artifactsRev or flashes notices on Server B from stale sendDrafts", async () => {
    let resolveSendStarted!: () => void;
    const sendStarted = new Promise<void>((r) => {
      resolveSendStarted = r;
    });
    let resolveSend!: () => void;

    setClient(
      new FkdClient({
        baseUrl: "https://send-a.example:4790",
        token: "tok-a",
        transport: {
          async request() {
            resolveSendStarted();
            await new Promise<void>((r) => {
              resolveSend = r;
            });
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                ok: true,
                via: "reviews",
                sentCount: 1,
                sentDraftIds: ["d_stale"],
              }),
            };
          },
        },
      }),
    );

    ui.set({
      drafts: [
        {
          id: "d_stale",
          commentId: "cmt_stale",
          storedBody: "old body",
          artifactKind: "page",
          artifactId: "pg_a",
          artifactTitle: "Page A",
          body: "old body",
        },
      ],
    });
    data.set({ notice: null });

    const pendingSend = sendDrafts();
    await sendStarted;

    resetServerScopedState("https://send-b.example:4790");
    const revOnB = data.get().artifactsRev;
    data.set({ notice: null });

    resolveSend();
    await pendingSend;

    expect(data.get().artifactsRev).toBe(revOnB);
    expect(data.get().notice).toBeNull();
  });

  it("suppresses stale failure and success notices after switching servers", async () => {
    let rejectOld!: (err: Error) => void;
    let resolveReset!: () => void;
    setClient(
      new FkdClient({
        baseUrl: "https://notice-a.example:4790",
        token: "tok-a",
        transport: {
          async request() {
            await new Promise<void>((r) => {
              resolveReset = r;
            });
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: true }),
            };
          },
        },
      }),
    );

    const pendingFail = attempt(
      "Old op failed",
      () =>
        new Promise<void>((_res, rej) => {
          rejectOld = rej;
        }),
    );
    const pendingReset = resetSession();

    resetServerScopedState("https://notice-b.example:4790");
    data.set({ notice: null });

    rejectOld(new Error("boom from A"));
    resolveReset();
    await Promise.all([pendingFail, pendingReset]);

    expect(data.get().notice).toBeNull();
  });
});
