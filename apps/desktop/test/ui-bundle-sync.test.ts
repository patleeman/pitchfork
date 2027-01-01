import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeBundleSyncResult } from "../src/lib/native";

const nativeMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  syncDesktopBundle: vi.fn<
    (serverUrl: string, token: string) => Promise<NativeBundleSyncResult | null>
  >(async () => ({
    status: "up_to_date",
    hash: "a".repeat(64),
    activeHash: "a".repeat(64),
    downloadedFiles: 0,
    reusedFiles: 1,
  })),
  applyDesktopBundle: vi.fn(async () => null),
  cancelDesktopBundleApply: vi.fn(async () => null),
  confirmDesktopBundleReady: vi.fn(async () => null),
  getDesktopBundleState: vi.fn(async () => null),
  clearStagedDesktopBundle: vi.fn(async () => null),
}));

vi.mock("../src/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/transport")>();
  return {
    ...actual,
    isTauri: nativeMocks.isTauri,
    createAutoTransport: () => ({
      async request(req: { url: string }) {
        if (req.url.includes("/api/v1/health")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              latestSeq: 10,
              wikiCommit: "abc123",
              activeTurns: 0,
            }),
          };
        }
        if (req.url.includes("/api/v1/snapshot")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              status: {
                latestSeq: 10,
                wikiCommit: "abc123",
                activeThreads: [],
                activeTurns: [],
              },
              ledger: { entries: [], latestSeq: 10 },
              threads: [],
            }),
          };
        }
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ entries: [], latestSeq: 10, ok: true }),
        };
      },
    }),
  };
});

vi.mock("../src/lib/native", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/native")>();
  return {
    ...actual,
    syncDesktopBundle: nativeMocks.syncDesktopBundle,
    applyDesktopBundle: nativeMocks.applyDesktopBundle,
    cancelDesktopBundleApply: nativeMocks.cancelDesktopBundleApply,
    confirmDesktopBundleReady: nativeMocks.confirmDesktopBundleReady,
    getDesktopBundleState: nativeMocks.getDesktopBundleState,
    clearStagedDesktopBundle: nativeMocks.clearStagedDesktopBundle,
  };
});

import { FkdClient } from "../src/lib/api";
import { connect, resyncAfterReconnect, stopConnection } from "../src/lib/app/connection";
import { connRef, data, setClient } from "../src/lib/app/state";
import {
  handleDesktopBundleUpdated,
  isTransientBundleSyncError,
  resetUiBundleState,
  syncDesktopBundleFromServer,
  uiBundleStore,
} from "../src/lib/ui-bundle";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  resetUiBundleState();
  await new Promise((r) => setTimeout(r, 0));
  nativeMocks.isTauri.mockReturnValue(true);
  nativeMocks.syncDesktopBundle.mockReset();
  nativeMocks.clearStagedDesktopBundle.mockReset();
  nativeMocks.clearStagedDesktopBundle.mockResolvedValue(null);
  nativeMocks.syncDesktopBundle.mockResolvedValue({
    status: "up_to_date",
    hash: "a".repeat(64),
    activeHash: "a".repeat(64),
    downloadedFiles: 0,
    reusedFiles: 1,
  });
  stopConnection();
  data.set({ mode: "live", latestSeq: 10, branchId: null, notice: null });
});

afterEach(() => {
  stopConnection();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ui-bundle sync error surfacing and reconnect resync", () => {
  it("classifies transient offline errors separately from actionable sync failures", () => {
    expect(isTransientBundleSyncError("Connection refused")).toBe(true);
    expect(isTransientBundleSyncError("request timed out")).toBe(true);
    expect(isTransientBundleSyncError("Failed to fetch")).toBe(true);
    expect(isTransientBundleSyncError("Unexpected EOF")).toBe(true);
    expect(isTransientBundleSyncError("DNS lookup failed")).toBe(true);
    expect(isTransientBundleSyncError("DNS resolution error")).toBe(true);
    expect(isTransientBundleSyncError("could not resolve host")).toBe(true);
    expect(isTransientBundleSyncError("getaddrinfo EAI_AGAIN peer.ts.net")).toBe(true);
    expect(isTransientBundleSyncError("getaddrinfo ENOTFOUND peer.ts.net")).toBe(true);
    expect(isTransientBundleSyncError("network is unreachable")).toBe(true);
    expect(isTransientBundleSyncError("host is unreachable")).toBe(true);
    expect(isTransientBundleSyncError("transport error: broken pipe")).toBe(true);

    // Asset names containing "dns", filesystem errors, and broad "network" messages must not be suppressed.
    expect(isTransientBundleSyncError("SHA-256 mismatch for 'assets/dns.js'")).toBe(false);
    expect(isTransientBundleSyncError("Permission denied (os error 13)")).toBe(false);
    expect(isTransientBundleSyncError("No space left on device (os error 28)")).toBe(false);
    expect(isTransientBundleSyncError("Invalid network policy for bundle host")).toBe(false);
    expect(
      isTransientBundleSyncError(
        "A non-empty bearer token is required to sync UI bundles from non-loopback, non-Tailscale host 'example.com'.",
      ),
    ).toBe(false);
    expect(isTransientBundleSyncError("Manifest request failed (401): Unauthorized")).toBe(false);
    expect(isTransientBundleSyncError("SHA-256 mismatch for 'index.html'")).toBe(false);
  });

  it("dedupes console warnings and non-transient onError callbacks until a sync succeeds on the same server", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onError = vi.fn();
    const errMsg = "Manifest request failed (401): Unauthorized";
    nativeMocks.syncDesktopBundle.mockRejectedValue(new Error(errMsg));

    await syncDesktopBundleFromServer("https://example.com", "same-tok", undefined, { onError });
    await syncDesktopBundleFromServer("https://example.com", "same-tok", undefined, { onError });

    expect(uiBundleStore.get().status).toBe("error");
    expect(uiBundleStore.get().error).toBe(errMsg);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(errMsg);

    // Same server URL and token: a successful sync resets dedupe so a later failure surfaces again.
    nativeMocks.syncDesktopBundle.mockResolvedValueOnce({
      status: "up_to_date",
      hash: "a".repeat(64),
      activeHash: "a".repeat(64),
      downloadedFiles: 0,
      reusedFiles: 1,
    });
    await syncDesktopBundleFromServer("https://example.com", "same-tok", undefined, { onError });
    expect(uiBundleStore.get().error).toBeNull();

    nativeMocks.syncDesktopBundle.mockRejectedValueOnce(new Error(errMsg));
    await syncDesktopBundleFromServer("https://example.com", "same-tok", undefined, { onError });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("logs transient errors quietly without triggering toast onError", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onError = vi.fn();
    nativeMocks.syncDesktopBundle.mockRejectedValueOnce(new Error("Connection reset by peer"));

    await syncDesktopBundleFromServer("http://peer.tailnet.ts.net:4790", "", undefined, {
      onError,
    });

    expect(uiBundleStore.get().status).toBe("error");
    expect(uiBundleStore.get().error).toBe("Connection reset by peer");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("queues a follow-up sync when desktop_bundle_updated arrives mid-flight", async () => {
    const first = deferred<NativeBundleSyncResult | null>();
    const second = deferred<NativeBundleSyncResult | null>();
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    nativeMocks.syncDesktopBundle
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = syncDesktopBundleFromServer("http://peer.tailnet.ts.net:4790", "");
    handleDesktopBundleUpdated(hashB, "2027-01-01T00:00:00.000Z");

    // Must remain single-flight while the first native invoke is running.
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);

    first.resolve({
      status: "up_to_date",
      hash: hashA,
      activeHash: hashA,
      downloadedFiles: 0,
      reusedFiles: 2,
    });
    await p1;
    await Promise.resolve();

    // Poll returned hashA while desktop_bundle_updated announced hashB -> follow-up runs.
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(2);
    second.resolve({
      status: "ready",
      hash: hashB,
      activeHash: hashA,
      builtAt: "2027-01-01T00:00:00.000Z",
      downloadedFiles: 1,
      reusedFiles: 1,
    });
    await second.promise;
    await new Promise((r) => setTimeout(r, 0));

    expect(uiBundleStore.get().status).toBe("ready");
    expect(uiBundleStore.get().readyHash).toBe(hashB);
  });

  it("skips queued follow-up when the in-flight sync already staged the announced hash", async () => {
    const first = deferred<NativeBundleSyncResult | null>();
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    nativeMocks.syncDesktopBundle.mockReturnValueOnce(first.promise);

    const p1 = syncDesktopBundleFromServer("http://peer.tailnet.ts.net:4790", "");
    handleDesktopBundleUpdated(hashB);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);

    first.resolve({
      status: "ready",
      hash: hashB,
      activeHash: hashA,
      downloadedFiles: 1,
      reusedFiles: 1,
    });
    await p1;
    await new Promise((r) => setTimeout(r, 0));

    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(uiBundleStore.get().readyHash).toBe(hashB);
  });

  it("resyncAfterReconnect triggers bundle sync with the live tokenless Tailscale client", async () => {
    const ledger = vi.fn(async () => ({ entries: [], latestSeq: 12 }));
    const client = new FkdClient({
      baseUrl: "http://peer.tailnet.ts.net:4790",
      token: "",
      transport: {
        async request(req) {
          if (req.url.includes("/api/v1/ledger")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify(await ledger()),
            };
          }
          return { status: 200, contentType: "application/json", body: "{}" };
        },
      },
    });
    setClient(client);
    data.set({ mode: "live", latestSeq: 10, branchId: null });

    await resyncAfterReconnect(connRef.connectGeneration);

    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith(
      "http://peer.tailnet.ts.net:4790",
      "",
    );
  });

  it("resyncAfterReconnect still triggers bundle sync when incremental ledger sync throws", async () => {
    const client = new FkdClient({
      baseUrl: "http://peer.tailnet.ts.net:4790",
      token: "",
      transport: {
        async request(req) {
          if (req.url.includes("/api/v1/ledger")) {
            return { status: 500, contentType: "application/json", body: '{"error":"boom"}' };
          }
          if (req.url.includes("/api/v1/snapshot")) {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                status: {
                  latestSeq: 12,
                  wikiCommit: "def456",
                  activeThreads: [],
                  activeTurns: [],
                },
                ledger: { entries: [], latestSeq: 12 },
                threads: [],
              }),
            };
          }
          return { status: 200, contentType: "application/json", body: "{}" };
        },
      },
    });
    setClient(client);
    data.set({ mode: "live", latestSeq: 10, branchId: null });

    await resyncAfterReconnect(connRef.connectGeneration);

    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith(
      "http://peer.tailnet.ts.net:4790",
      "",
    );
  });

  it("resyncAfterReconnect skips bundle sync in demo mode or stale generation", async () => {
    setClient(
      new FkdClient({
        baseUrl: "http://demo.fkd",
        transport: {
          async request() {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ entries: [], latestSeq: 10 }),
            };
          },
        },
      }),
    );

    data.set({ mode: "demo" });
    await resyncAfterReconnect(connRef.connectGeneration);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    data.set({ mode: "live" });
    await resyncAfterReconnect(connRef.connectGeneration - 1);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();
  });

  it("connect initializes bundle sync before opening the WebSocket and surfaces errors", async () => {
    const callOrder: string[] = [];
    const hashB = "b".repeat(64);
    interface FakeSocket {
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onclose: (() => void) | null;
      close: () => void;
    }
    const sockets: FakeSocket[] = [];

    nativeMocks.syncDesktopBundle.mockImplementation(async () => {
      callOrder.push("sync");
      return {
        status: "up_to_date",
        hash: "a".repeat(64),
        activeHash: "a".repeat(64),
        downloadedFiles: 0,
        reusedFiles: 1,
      };
    });

    class FakeWebSocket implements FakeSocket {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(_url: string) {
        callOrder.push("ws");
        sockets.push(this);
      }
      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);

    await connect("http://peer.tailnet.ts.net:4790", "");

    expect(callOrder.slice(0, 2)).toEqual(["sync", "ws"]);
    const sock = sockets[0];
    expect(sock).toBeDefined();
    // Simulate a desktop_bundle_updated event arriving immediately on the socket.
    nativeMocks.syncDesktopBundle.mockClear();
    sock?.onmessage?.({
      data: JSON.stringify({
        type: "desktop_bundle_updated",
        hash: hashB,
        builtAt: "2027-01-01T00:00:00.000Z",
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith(
      "http://peer.tailnet.ts.net:4790",
      "",
    );
  });

  it("connect and resyncAfterReconnect surface non-transient errors through notify", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errMsg =
      "Host 'peer.tailnet.ts.net' is not an authenticated peer in local Tailscale status.";
    nativeMocks.syncDesktopBundle.mockRejectedValueOnce(new Error(errMsg));

    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);

    await connect("http://peer.tailnet.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));
    expect(data.get().notice?.tone).toBe("error");
    expect(data.get().notice?.text).toContain("UI update sync failed:");
    expect(data.get().notice?.text).toContain(errMsg);

    // Clear notice and verify resyncAfterReconnect also surfaces a new non-transient error.
    data.set({ notice: null });
    const errMsg2 = "SHA-256 mismatch for 'index.html'";
    nativeMocks.syncDesktopBundle.mockRejectedValueOnce(new Error(errMsg2));
    await resyncAfterReconnect(connRef.connectGeneration);
    await new Promise((r) => setTimeout(r, 0));
    expect(data.get().notice?.tone).toBe("error");
    expect(data.get().notice?.text).toContain(errMsg2);
  });

  it("queues a second same-server poll arriving mid-flight instead of dropping it", async () => {
    const first = deferred<NativeBundleSyncResult | null>();
    const second = deferred<NativeBundleSyncResult | null>();
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    nativeMocks.syncDesktopBundle
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = syncDesktopBundleFromServer("http://peer.tailnet.ts.net:4790", "");
    const p2 = syncDesktopBundleFromServer("http://peer.tailnet.ts.net:4790", "");
    await p2;

    // Must remain strictly single-flight while the first invoke is active.
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);

    first.resolve({
      status: "up_to_date",
      hash: hashA,
      activeHash: hashA,
      downloadedFiles: 0,
      reusedFiles: 1,
    });
    await p1;
    await new Promise((r) => setTimeout(r, 0));

    // The queued reconnect poll must now run sequentially.
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(2);
    second.resolve({
      status: "ready",
      hash: hashB,
      activeHash: hashA,
      builtAt: "2027-01-01T00:00:00.000Z",
      downloadedFiles: 1,
      reusedFiles: 0,
    });
    await second.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(uiBundleStore.get().readyHash).toBe(hashB);
  });

  it("resetUiBundleState mid-flight suppresses stale callbacks and serializes the next native call", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const oldErr = vi.fn();
    const first = deferred<NativeBundleSyncResult | null>();
    const second = deferred<NativeBundleSyncResult | null>();
    const hashB = "b".repeat(64);

    nativeMocks.syncDesktopBundle
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = syncDesktopBundleFromServer("http://server-a.ts.net:4790", "", undefined, {
      onError: oldErr,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);

    resetUiBundleState();
    expect(nativeMocks.clearStagedDesktopBundle).toHaveBeenCalledTimes(1);

    // Next sync requested before first native promise settles must NOT overlap.
    const p2 = syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    await p2;
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);

    // Reject the stale first call; must not mutate store, warn, or invoke oldErr.
    first.reject(new Error("old server boom"));
    await p1;
    await new Promise((r) => setTimeout(r, 0));

    expect(oldErr).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(uiBundleStore.get().error).toBeNull();

    // Now the serialized second call runs and completes cleanly.
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(2);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenLastCalledWith(
      "http://server-b.ts.net:4790",
      "",
    );
    second.resolve({
      status: "ready",
      hash: hashB,
      downloadedFiles: 1,
      reusedFiles: 0,
    });
    await second.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(uiBundleStore.get().readyHash).toBe(hashB);
  });

  it("server switch clears staged bundle state and does not inherit the old onError callback", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const oldOnError = vi.fn();
    const hashA = "a".repeat(64);

    nativeMocks.syncDesktopBundle.mockResolvedValueOnce({
      status: "ready",
      hash: hashA,
      downloadedFiles: 1,
      reusedFiles: 0,
    });
    await syncDesktopBundleFromServer("http://server-a.ts.net:4790", "", undefined, {
      onError: oldOnError,
    });
    expect(uiBundleStore.get().readyHash).toBe(hashA);

    nativeMocks.clearStagedDesktopBundle.mockClear();
    nativeMocks.syncDesktopBundle.mockRejectedValueOnce(new Error("server-b 401 unauthorized"));
    await syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));

    expect(nativeMocks.clearStagedDesktopBundle).toHaveBeenCalledTimes(1);
    expect(uiBundleStore.get().readyHash).toBeNull();
    expect(uiBundleStore.get().error).toBe("server-b 401 unauthorized");
    expect(oldOnError).not.toHaveBeenCalled();
  });

  it("serializes rapid A -> B -> C switches so C waits for BOTH deferred clears in FIFO order", async () => {
    const clear1 = deferred<null>();
    const clear2 = deferred<null>();
    const clearOrder: string[] = [];

    // Seed server A.
    await syncDesktopBundleFromServer("http://server-a.ts.net:4790", "");
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    nativeMocks.syncDesktopBundle.mockClear();

    nativeMocks.clearStagedDesktopBundle
      .mockImplementationOnce(() => {
        clearOrder.push("clear1-start");
        return clear1.promise;
      })
      .mockImplementationOnce(() => {
        clearOrder.push("clear2-start");
        return clear2.promise;
      });

    const pB = syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    const pC = syncDesktopBundleFromServer("http://server-c.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));

    // Only clear1 should have started; clear2 waits behind it, and sync(C) must NOT start yet.
    expect(clearOrder).toEqual(["clear1-start"]);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    clear1.resolve(null);
    await new Promise((r) => setTimeout(r, 0));

    // clear2 is now running, and sync(C) must STILL wait for clear2.
    expect(clearOrder).toEqual(["clear1-start", "clear2-start"]);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    clear2.resolve(null);
    await Promise.all([pB, pC]);
    await new Promise((r) => setTimeout(r, 0));

    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith("http://server-c.ts.net:4790", "");
  });

  it("waits for both deferred clears after two consecutive resetUiBundleState calls", async () => {
    const clear1 = deferred<null>();
    const clear2 = deferred<null>();
    const clearOrder: string[] = [];

    // Seed prior state so the first reset enqueues a native clear.
    await syncDesktopBundleFromServer("http://server-a.ts.net:4790", "");
    nativeMocks.syncDesktopBundle.mockClear();

    nativeMocks.clearStagedDesktopBundle
      .mockImplementationOnce(() => {
        clearOrder.push("clear1-start");
        return clear1.promise;
      })
      .mockImplementationOnce(() => {
        clearOrder.push("clear2-start");
        return clear2.promise;
      });

    resetUiBundleState();
    resetUiBundleState();
    const pNext = syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));

    expect(clearOrder).toEqual(["clear1-start"]);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    clear1.resolve(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(clearOrder).toEqual(["clear1-start", "clear2-start"]);
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    clear2.resolve(null);
    await pNext;
    await new Promise((r) => setTimeout(r, 0));

    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith("http://server-b.ts.net:4790", "");
  });

  it("logs and surfaces staged clear failure without syncing over an uncleared pointer", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onError = vi.fn();

    await syncDesktopBundleFromServer("http://server-a.ts.net:4790", "");
    nativeMocks.syncDesktopBundle.mockClear();
    nativeMocks.clearStagedDesktopBundle.mockRejectedValueOnce(new Error("disk read-only"));

    await syncDesktopBundleFromServer("http://server-b.ts.net:4790", "", undefined, { onError });
    await new Promise((r) => setTimeout(r, 0));

    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();
    expect(uiBundleStore.get().status).toBe("error");
    expect(uiBundleStore.get().error).toContain("disk read-only");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain("disk read-only");
    expect(warnSpy).toHaveBeenCalledWith(
      "[ui-bundle] Failed to clear staged UI bundle:",
      "disk read-only",
    );

    // Subsequent retry succeeds once clear recovers (chain must not stay wedged).
    nativeMocks.clearStagedDesktopBundle.mockResolvedValueOnce(null);
    await syncDesktopBundleFromServer("http://server-b.ts.net:4790", "", undefined, { onError });
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith("http://server-b.ts.net:4790", "");
  });

  it("retries staged clear on a second reset after an earlier clear failure settles", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // Seed server A.
    await syncDesktopBundleFromServer("http://server-a.ts.net:4790", "");
    nativeMocks.syncDesktopBundle.mockClear();
    nativeMocks.clearStagedDesktopBundle.mockClear();

    // First reset's clear fails and settles.
    nativeMocks.clearStagedDesktopBundle.mockRejectedValueOnce(new Error("clear failed once"));
    resetUiBundleState();
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.clearStagedDesktopBundle).toHaveBeenCalledTimes(1);

    // Second reset must enqueue a retry rather than wiping lastClearError silently.
    const retryClear = deferred<null>();
    nativeMocks.clearStagedDesktopBundle.mockImplementationOnce(() => retryClear.promise);
    resetUiBundleState();
    expect(nativeMocks.clearStagedDesktopBundle).toHaveBeenCalledTimes(2);

    // sync B must wait for the retry clear to settle before invoking native sync.
    const pB = syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();

    // If the retry fails too, sync B is blocked and surfaces the error.
    retryClear.reject(new Error("clear failed twice"));
    await pB;
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.syncDesktopBundle).not.toHaveBeenCalled();
    expect(uiBundleStore.get().status).toBe("error");
    expect(uiBundleStore.get().error).toContain("clear failed twice");

    // Once another reset's retry succeeds, sync B proceeds cleanly.
    nativeMocks.clearStagedDesktopBundle.mockResolvedValueOnce(null);
    resetUiBundleState();
    await syncDesktopBundleFromServer("http://server-b.ts.net:4790", "");
    await new Promise((r) => setTimeout(r, 0));
    expect(nativeMocks.clearStagedDesktopBundle).toHaveBeenCalledTimes(3);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledTimes(1);
    expect(nativeMocks.syncDesktopBundle).toHaveBeenCalledWith("http://server-b.ts.net:4790", "");
  });
});
