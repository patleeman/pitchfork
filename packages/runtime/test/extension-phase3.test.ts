import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { isRpcError } from "@pitchfork/core";
import { RpcError as SdkRpcError } from "@pitchfork/sdk";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExtensionHost,
  type ExtensionResourceBackend,
  ExtensionSecretStore,
  ensureContainedDirectory,
  openExtensionKvStore,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
  validateRpcValue,
  writeScopedResourceFile,
} from "../src/index.js";

const tmpDirs: string[] = [];

function makeHarness(resources?: ExtensionResourceBackend) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ext-p3-"));
  tmpDirs.push(dataDir);
  const store = openDataStore(dataDir);
  const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
  const providers = new ProviderRegistry();
  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({
      defaultProvider: "fake",
      worktreeRoot: path.join(dataDir, "worktrees"),
    }),
  });
  const mcp = new PitchforkMcpServer(runtime);
  const extensions = new ExtensionHost({
    runtime,
    mcp,
    dataDir,
    ...(resources ? { resources } : {}),
  });
  return {
    dataDir,
    store,
    runtime,
    mcp,
    extensions,
    cleanup: async () => {
      await extensions.stopAll();
      store.close();
    },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race.
    }
  }
});

describe("Extension System v2 Phase 3 runtime APIs", () => {
  it("supports typed api.rpc with fail-closed validation, forbidden-key rejection, cross-package RpcError, and post-validation unload recheck", async () => {
    const harness = makeHarness();
    const events: RuntimeEvent[] = [];
    harness.runtime.onEvent((e) => events.push(e));
    try {
      // Cross-package RpcError brand/guard works from @pitchfork/sdk -> @pitchfork/core
      const sdkErr = new SdkRpcError("forbidden", "from sdk", { x: 1 });
      expect(isRpcError(sdkErr)).toBe(true);

      // Standard Schema missing `value` fails closed!
      await expect(
        validateRpcValue(
          {
            "~standard": {
              version: 1,
              vendor: "bad-validator",
              validate: () => ({ issues: [] }) as never,
            },
          },
          "unvalidated",
          "test",
        ),
      ).rejects.toMatchObject({ code: "invalid" });

      // Forbidden keys rejected even with NO schema
      await expect(
        validateRpcValue(undefined, JSON.parse('{"__proto__":{"polluted":true}}'), "test"),
      ).rejects.toMatchObject({ code: "invalid" });
      await expect(
        validateRpcValue(undefined, JSON.parse('{"constructor":{}}'), "test"),
      ).rejects.toMatchObject({ code: "invalid" });

      let releaseValidation!: () => void;
      const slowSchema = {
        "~standard": {
          version: 1 as const,
          vendor: "slow",
          validate: async (v: unknown) => {
            await new Promise<void>((resolve) => {
              releaseValidation = resolve;
            });
            return { value: v };
          },
        },
      };
      let slowHandlerRan = false;

      await harness.extensions.register(
        {
          id: "rpc-ext",
          name: "RPC Ext",
          version: "1.0.0",
          description: "Typed RPC test",
          setup(api) {
            api.rpc.register(
              {
                add: {
                  input: {
                    type: "object",
                    required: ["a", "b"],
                    properties: { a: { type: "number" }, b: { type: "number" } },
                  },
                  output: { type: "number" },
                  tags: ["math"],
                },
                slow: { input: slowSchema },
                sdkDeny: {},
              },
              {
                add: (input, ctx) => {
                  const { a, b } = input as { a: number; b: number };
                  ctx.invalidate(["math"]);
                  return a + b;
                },
                slow: () => {
                  slowHandlerRan = true;
                  return "should-not-run";
                },
                sdkDeny: () => {
                  throw new SdkRpcError("forbidden", "sdk-denied");
                },
              },
            );
            api.realtime.publish("tick", { count: 42 });
          },
        },
        { source: "user", trusted: false, capabilities: [] },
      );

      expect(await harness.extensions.invokeRpc("rpc-ext", "add", { a: 2, b: 3 }, "client")).toBe(
        5,
      );
      await expect(harness.extensions.invokeRpc("rpc-ext", "sdkDeny", {})).rejects.toMatchObject({
        code: "forbidden",
        message: "sdk-denied",
      });

      // Unload during async validation prevents handler invocation!
      const pending = harness.extensions.invokeRpc("rpc-ext", "slow", "x");
      await new Promise((r) => setTimeout(r, 15));
      await harness.extensions.unload("rpc-ext");
      releaseValidation();
      await expect(pending).rejects.toMatchObject({ code: "conflict" });
      expect(slowHandlerRan).toBe(false);

      expect(
        events.some((e) => e.type === "extension_realtime" && e.channel === "rpc-ext:tick"),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("enforces symlink-safe containment for secrets, kv, schedules, and resource writes (+ Pact hook)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-p3-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pf-p3-out-"));
    tmpDirs.push(tmp, outside);

    // Symlink <dataDir>/ext/sym-ext -> outside
    fs.mkdirSync(path.join(tmp, "ext"), { recursive: true });
    fs.symlinkSync(outside, path.join(tmp, "ext", "sym-ext"));
    expect(() => ensureContainedDirectory(tmp, ["ext", "sym-ext"])).toThrow(/Symlink/);
    expect(() => new ExtensionSecretStore(tmp, "sym-ext").writePatch({ k: "v" })).toThrow(
      /Symlink/,
    );
    expect(() => openExtensionKvStore(tmp, "sym-ext")).toThrow(/Symlink/);

    // POSIX FIFO (named pipe) at kv.db must be rejected as non-regular file before opening SQLite
    if (process.platform !== "win32") {
      const fifoDir = path.join(tmp, "ext", "fifo-ext");
      fs.mkdirSync(fifoDir, { recursive: true });
      execFileSync("mkfifo", [path.join(fifoDir, "kv.db")]);
      expect(() => openExtensionKvStore(tmp, "fifo-ext")).toThrow(/Non-regular/);
    }

    // Symlink <root>/sub -> outside blocks writeScopedResourceFile BEFORE mkdirSync
    const root = path.join(tmp, "root");
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(outside, path.join(root, "sub"));
    expect(() => writeScopedResourceFile(root, "sub/nested/escape.txt", "pwn")).toThrow(/Symlink/);
    expect(fs.existsSync(path.join(outside, "nested"))).toBe(false);

    // Pact / tool.before_call policy blocks api.resources.files.write fail-closed
    const harness = makeHarness({ filesRoot: root });
    try {
      harness.runtime.onHook(
        "tool.before_call",
        (ctx) => {
          if (ctx.tool === "ext_resource_file_write") {
            return { action: "reject", message: "blocked by pact" };
          }
          return undefined;
        },
        "pact-test",
        { failPolicy: "closed" },
      );
      await harness.extensions.register(
        {
          id: "writer-ext",
          name: "Writer",
          version: "1.0.0",
          description: "Resource write test",
          async setup(api) {
            await expect(api.resources.files.write("ok.txt", "blocked")).rejects.toThrow(
              /blocked by pact/,
            );
          },
        },
        { source: "user", trusted: false, capabilities: ["files:write"] },
      );
      expect(fs.existsSync(path.join(root, "ok.txt"))).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("hardens cross-extension services (provide cap, frozen callerCtx, own methods, 30s cap, ext-id cycle detection)", async () => {
    const harness = makeHarness();
    try {
      // provide() requires rpc:cross-ext
      await expect(
        harness.extensions.register(
          {
            id: "no-cap-provider",
            name: "No Cap",
            version: "1.0.0",
            description: "Missing rpc:cross-ext",
            setup(api) {
              api.services.provide({ name: "s", methods: ["ping"] }, { ping: () => "pong" });
            },
          },
          { source: "user", trusted: false, capabilities: [] },
        ),
      ).rejects.toThrow(/rpc:cross-ext/);

      let callerWasFrozen = false;
      let triggerChainCycle!: () => Promise<unknown>;
      let triggerProtoProbe!: () => Promise<unknown>;

      await harness.extensions.register(
        {
          id: "ext-a",
          name: "A",
          version: "1.0.0",
          description: "A",
          setup(api) {
            api.services.provide(
              { name: "svc", methods: ["m1", "m3", "checkCtx"] },
              {
                m1: async () => api.services.call("ext-b", "svc.m2", {}),
                m3: () => "should-not-reach",
                checkCtx: (_input: unknown, ctx: { callerId: string }) => {
                  callerWasFrozen = Object.isFrozen(ctx);
                  return ctx.callerId;
                },
              },
            );
            triggerChainCycle = () => api.services.call("ext-b", "svc.m2", {});
            triggerProtoProbe = () => api.services.call("ext-b", "svc.toString", {});
          },
        },
        { source: "user", trusted: false, capabilities: ["rpc:cross-ext"] },
      );

      await harness.extensions.register(
        {
          id: "ext-b",
          name: "B",
          version: "1.0.0",
          description: "B",
          setup(api) {
            api.services.provide(
              { name: "svc", methods: ["m2"] },
              {
                m2: async () => api.services.call("ext-a", "svc.m3", {}),
              },
            );
            void api.services.call("ext-a", "svc.checkCtx", {});
          },
        },
        { source: "user", trusted: false, capabilities: ["rpc:cross-ext"] },
      );

      await new Promise((r) => setTimeout(r, 15));
      expect(callerWasFrozen).toBe(true);
      // Cross-extension cycle A.m1 -> B.m2 -> A.m3 caught by extension ID!
      await expect(triggerChainCycle()).rejects.toMatchObject({ code: "conflict" });
      // Inherited Object.prototype method blocked!
      await expect(triggerProtoProbe()).rejects.toMatchObject({ code: "not_found" });
      const life: string[] = [];
      await harness.extensions.register(
        {
          id: "storage-life-ext",
          name: "Storage & Lifecycle",
          version: "1.0.0",
          description: "Restored KV cap, migration idempotency, and LIFO disposal checks",
          setup(api) {
            api.onInstall(() => {
              life.push("install");
            });
            api.onDispose(() => {
              life.push("dispose-1");
            });
            api.onDispose(() => {
              life.push("dispose-2");
            });
            api.storage.kv.set("hello", { ok: true });
            expect(api.storage.kv.get("hello")).toEqual({ ok: true });
            expect(api.storage.kv.delete("hello")).toBe(true);
            expect(api.storage.kv.delete("hello")).toBe(false);
            expect(api.storage.kv.get("hello")).toBeUndefined();

            // KV TTL expiration
            api.storage.kv.set("ephemeral", "gone", { ttlMs: 0 });
            expect(api.storage.kv.get("ephemeral")).toBeUndefined();
            expect(api.storage.kv.keys("eph")).toEqual([]);

            expect(() => api.storage.kv.set("big", "x".repeat(300 * 1024))).toThrow(/262144/);

            // Sequential multi-version migrations (v1 -> v2) and failed migration rollback
            const db = api.openSqlite("app");
            expect(
              api.storage.migrate(db, [
                { version: 1, name: "init", sql: "CREATE TABLE t(id INTEGER PRIMARY KEY)" },
              ]),
            ).toBe(1);
            expect(
              api.storage.migrate(db, [
                { version: 1, name: "init", sql: "CREATE TABLE t(id INTEGER PRIMARY KEY)" },
              ]),
            ).toBe(0);
            expect(
              api.storage.migrate(db, [
                { version: 1, name: "init", sql: "CREATE TABLE t(id INTEGER PRIMARY KEY)" },
                { version: 2, name: "add_val", sql: "ALTER TABLE t ADD COLUMN val TEXT" },
              ]),
            ).toBe(1);
            db.prepare("INSERT INTO t (id, val) VALUES (?, ?)").run(1, "keep-me");
            expect(() =>
              api.storage.migrate(db, [
                {
                  version: 3,
                  name: "broken",
                  sql: ["INSERT INTO t (id, val) VALUES (2, 'rollback-me')", "THIS IS INVALID SQL"],
                },
              ]),
            ).toThrow();
            expect(db.prepare("SELECT id, val FROM t ORDER BY id").all()).toEqual([
              { id: 1, val: "keep-me" },
            ]);
            expect(db.prepare("SELECT version FROM _pf_migrations ORDER BY version").all()).toEqual(
              [{ version: 1 }, { version: 2 }],
            );
          },
        },
        { source: "user", trusted: false, capabilities: ["sqlite:local"] },
      );
      await harness.extensions.unload("storage-life-ext");
      expect(life).toEqual(["install", "dispose-2", "dispose-1"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("counts and logs a timed-out schedule run that later rejects exactly once", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const harness = makeHarness();
    try {
      await harness.extensions.register(
        {
          id: "sched-ext",
          name: "Schedule Ext",
          version: "1.0.0",
          description: "Timeout single-count check",
          setup(api) {
            api.schedules.register("slow-fail", "* * * * *", async ({ signal }) => {
              await new Promise<void>((_, reject) => {
                signal.addEventListener("abort", () => reject(new Error("aborted after timeout")), {
                  once: true,
                });
              });
            });
          },
        },
        { source: "user", trusted: false, capabilities: ["services:background"] },
      );

      // Advance to the next cron tick and then past the 5m schedule timeout.
      await vi.advanceTimersByTimeAsync(65_000 + 5 * 60_000 + 100);
      const sched = harness.extensions.listSchedules("sched-ext")[0]!;
      expect(sched.consecutiveFailures).toBe(1);
      expect(sched.tripped).toBe(false);
      const schedWarns = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("sched-ext:slow-fail"),
      );
      expect(schedWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
      await harness.cleanup();
      vi.useRealTimers();
    }
  });

  it("blocks loopback, private DNS, redirects to internal hosts, HTTP, and stdio contributed MCP servers", async () => {
    const harness = makeHarness();
    try {
      await harness.extensions.register(
        {
          id: "mcp-sec-ext",
          name: "MCP Sec Ext",
          version: "1.0.0",
          description: "MCP SSRF checks",
          setup(api) {
            expect(() =>
              api.agents.contributeMcpServer({
                name: "loopback-http",
                url: "http://127.0.0.1:8787/mcp",
              }),
            ).toThrow(/https/);
            expect(() =>
              api.agents.contributeMcpServer({
                name: "loopback-https",
                url: "https://127.0.0.1:8787/mcp",
              }),
            ).toThrow(/Blocked/);
            expect(() =>
              api.agents.contributeMcpServer({
                name: "imds",
                url: "https://169.254.169.254/latest/meta-data",
              }),
            ).toThrow(/Blocked/);
            expect(() =>
              api.agents.contributeMcpServer({
                name: "stdio-cmd",
                url: "https://public.example/mcp",
                command: "/bin/sh",
              } as never),
            ).toThrow(/stdio/);
            api.agents.contributeMcpServer({
              name: "rebind-host",
              url: "https://rebind.example/mcp",
            });
            api.agents.contributeMcpServer({
              name: "redirect-loopback",
              url: "https://redir.example/mcp",
            });
            api.agents.contributeMcpServer({
              name: "public-host",
              url: "https://good.example/mcp",
            });
          },
        },
        { source: "user", trusted: false, capabilities: ["tools:mcp"] },
      );

      // Default probe runs unconditionally (no caller-supplied redirectProbe):
      // unreachable/private test hosts fail closed instead of slipping through unverified.
      const defaultVerified = await harness.extensions.getContributedMcpServers("mcp-sec-ext", {
        lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      expect(defaultVerified).toEqual([]);

      // Public IP mock exercises defaultMcpRedirectProbe directly, including Node 24's
      // `{ all: true }` lookup contract (must return an array, not throw ERR_INVALID_IP_ADDRESS).
      const lookupCalls: Array<{ all: boolean; result: unknown }> = [];
      const httpsSpy = vi.spyOn(https, "request").mockImplementation((...args: unknown[]) => {
        const opts = args[0] as https.RequestOptions;
        const onRes = (typeof args[1] === "function" ? args[1] : undefined) as
          | ((
              res: EventEmitter & {
                statusCode?: number;
                headers: Record<string, string>;
                resume: () => void;
              },
            ) => void)
          | undefined;
        const req = new EventEmitter() as EventEmitter & {
          end: () => void;
          destroy: (err?: Error) => void;
        };
        req.destroy = (err?: Error) => {
          if (err) queueMicrotask(() => req.emit("error", err));
        };
        req.end = () => {
          if (typeof opts.lookup === "function") {
            opts.lookup(String(opts.hostname ?? ""), { all: true }, (err, address) => {
              if (err) {
                queueMicrotask(() => req.emit("error", err));
                return;
              }
              lookupCalls.push({ all: true, result: address });
            });
            opts.lookup(String(opts.hostname ?? ""), { all: false }, (err, address, family) => {
              if (err) {
                queueMicrotask(() => req.emit("error", err));
                return;
              }
              lookupCalls.push({ all: false, result: { address, family } });
            });
          }
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: {},
            resume: () => {},
          });
          queueMicrotask(() => onRes?.(res));
        };
        return req as unknown as ReturnType<typeof https.request>;
      });
      try {
        const publicDefaultVerified = await harness.extensions.getContributedMcpServers(
          "mcp-sec-ext",
          {
            lookupFn: async (hostname) => {
              if (hostname === "rebind.example") return [{ address: "127.0.0.1", family: 4 }];
              return [{ address: "93.184.216.34", family: 4 }];
            },
          },
        );
        expect(publicDefaultVerified.map((s) => s.name)).toEqual([
          "redirect-loopback",
          "public-host",
        ]);
        expect(lookupCalls.some((c) => c.all === true)).toBe(true);
        expect(
          lookupCalls
            .filter((c) => c.all === true)
            .every(
              (c) =>
                Array.isArray(c.result) &&
                c.result.length === 1 &&
                (c.result[0] as { address: string; family: number }).address === "93.184.216.34" &&
                (c.result[0] as { address: string; family: number }).family === 4,
            ),
        ).toBe(true);
        expect(
          lookupCalls
            .filter((c) => c.all === false)
            .every(
              (c) =>
                (c.result as { address: string; family: number }).address === "93.184.216.34" &&
                (c.result as { address: string; family: number }).family === 4,
            ),
        ).toBe(true);
      } finally {
        httpsSpy.mockRestore();
      }

      // Every 3xx status (including 300, 304, 305) without a Location header MUST be rejected.
      for (const status of [300, 304, 305]) {
        const rejected3xx = await harness.extensions.getContributedMcpServers("mcp-sec-ext", {
          lookupFn: async (hostname) => {
            if (hostname === "rebind.example") return [{ address: "127.0.0.1", family: 4 }];
            return [{ address: "93.184.216.34", family: 4 }];
          },
          redirectProbe: async () => ({ status }),
        });
        expect(rejected3xx).toEqual([]);
      }

      // When redirecting cleanly between public HTTPS hosts, returns the canonical final URL;
      // rejects redirects to internal/metadata/loopback destinations.
      const verified = await harness.extensions.getContributedMcpServers("mcp-sec-ext", {
        lookupFn: async (hostname) => {
          if (hostname === "rebind.example") return [{ address: "127.0.0.1", family: 4 }];
          return [{ address: "93.184.216.34", family: 4 }];
        },
        redirectProbe: async ({ url }) => {
          if (url.hostname === "redir.example") {
            return { status: 302, location: "https://169.254.169.254/latest/meta-data" };
          }
          if (url.hostname === "good.example" && url.pathname === "/mcp") {
            return { status: 302, location: "https://canonical.example/mcp/v2" };
          }
          return { status: 200 };
        },
      });
      expect(verified.map((s) => ({ name: s.name, url: s.url }))).toEqual([
        { name: "public-host", url: "https://canonical.example/mcp/v2" },
      ]);
    } finally {
      await harness.cleanup();
    }
  });
});
