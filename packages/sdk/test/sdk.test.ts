import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type * as Sdk from "../src/index.js";
import {
  assertValidProviderAdapter,
  defineCommand,
  defineDecisionProvider,
  defineExtension,
  defineProvider,
  defineRpcContract,
  defineService,
  formatNamespacedToolName,
  PROVIDER_ID_RE,
  RpcError,
} from "../src/index.js";
import {
  acpProviderBridge,
  buildAcpInitializeRequest,
  mapAcpSessionUpdateToEvents,
  parseAcpInitializeResponse,
} from "../src/provider.js";
import {
  createExtensionHarness,
  createFakeExtensionApi,
  runProviderConformance,
  scanPublicSdkOnly,
} from "../src/testing.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(pkgRoot, "dist");

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

describe("@pitchfork/sdk standalone package", () => {
  it("keeps package.json publish-ready with ., ./provider, and ./testing exports", () => {
    const raw = fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8");
    expect(raw).not.toContain("workspace:");
    expect(raw).not.toContain("@pitchfork/core");

    const pkg = JSON.parse(raw) as {
      name: string;
      private?: boolean;
      license?: string;
      exports: Record<string, { types: string; import: string }>;
      files?: string[];
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      engines?: { node?: string };
      publishConfig?: { access?: string };
      sideEffects?: boolean;
    };

    expect(pkg.name).toBe("@pitchfork/sdk");
    expect(pkg.private).toBeUndefined();
    expect(pkg.license).toBe("MIT");
    expect(pkg.sideEffects).toBe(false);
    expect(pkg.engines?.node).toBe(">=22");
    expect(pkg.publishConfig?.access).toBe("public");
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    expect(Object.keys(pkg.exports).sort()).toEqual([".", "./provider", "./testing"]);
  });

  it("emits zero unpublished workspace imports across dist/ and zero node: imports in root entry", () => {
    expect(fs.existsSync(distDir)).toBe(true);
    const violations = scanPublicSdkOnly(distDir);
    expect(violations).toEqual([]);

    const files = collectFiles(distDir).filter((f) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(f));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(pkgRoot, file);
      expect(content, `${rel} must not reference @pitchfork/core`).not.toContain("@pitchfork/core");
      expect(content, `${rel} must not contain workspace:`).not.toContain("workspace:");
      if (/^(?:index|types|provider-core)\./.test(path.basename(file))) {
        expect(content, `${rel} must not import node: modules`).not.toMatch(/["']node:[^"']+["']/);
      }
    }
  });

  it("validates providers, helpers, hooks, RpcError, and fake API cleanly", async () => {
    const makeAdapter = (id: string): Sdk.ProviderAdapter => ({
      id: () => id,
      capabilities: () => ({
        steerMode: "queue",
        supportsResume: false,
        supportsUsage: false,
        permissionModes: ["ask"],
        reasoningLevels: [],
      }),
      health: async () => ({ status: "ready" }),
      listModels: async () => [{ id: "m1", label: "Model 1", isDefault: true }],
      startSegment: async (cfg) => ({
        segmentId: cfg.segmentId,
        ownerId: cfg.ownerId,
        provider: id,
        restorable: false,
      }),
      resumeSegment: async (seg) => ({
        segmentId: seg.id,
        ownerId: seg.ownerId,
        provider: id,
        restorable: false,
      }),
      sendTurn: async function* () {
        yield { kind: "text_delta", text: "pong" };
        yield { kind: "turn_completed", status: "completed" };
      },
      steerTurn: async function* () {},
      resolveInteraction: async () => {},
      stopSegment: async () => {},
    });

    expect(PROVIDER_ID_RE.test("sample-acp")).toBe(true);
    expect(assertValidProviderAdapter(makeAdapter("sample-acp"))).toBe("sample-acp");
    expect(() => defineProvider({} as Sdk.ProviderAdapter)).toThrow(/Invalid ProviderAdapter/);
    expect(() => defineProvider(makeAdapter("BAD ID!"))).toThrow(/Invalid ProviderAdapter id/);

    expect(formatNamespacedToolName("my-ext", "search")).toBe("ext_my_ext_search");
    expect(formatNamespacedToolName("my-ext", "ext_my_ext_search")).toBe("ext_my_ext_search");

    const err = new RpcError("forbidden", "Denied", { role: "worker" });
    expect(err.toJSON()).toEqual({
      code: "forbidden",
      message: "Denied",
      details: { role: "worker" },
    });

    const svc = defineService({ name: "indexer", methods: ["search"] });
    expect(svc.name).toBe("indexer");

    const rpc = defineRpcContract({ ping: { tags: ["health"] } });
    expect(rpc.ping.tags).toEqual(["health"]);

    const ext = defineExtension({
      id: "smoke-ext",
      name: "Smoke",
      version: "0.1.0",
      description: "Smoke test",
      setup(api) {
        api.registerCommand(
          defineCommand({
            name: "ping",
            description: "Ping",
            run: async () => ({ ok: true, output: "pong" }),
          }).descriptor,
          async () => ({ ok: true, output: "pong" }),
        );
        api.registerProvider(defineProvider(makeAdapter("smoke-provider")));
        api.registerDecisionProvider(
          defineDecisionProvider({
            id: "smoke-decision",
            displayName: "Smoke Decision",
            description: "Decision test",
            capabilities: {
              nativeSystemOne: false,
              supportsBatchQuestions: false,
              supportsJsonSchema: false,
              supportsLocal: true,
            },
            decide: async () => ({
              providerId: "smoke-decision",
              model: "rule",
              answers: {},
              latencyMs: 0,
            }),
            health: async () => ({ ok: true, latencyMs: 0 }),
          }),
        );
        api.onHook("turn.before_dispatch", () => ({ action: "proceed" }));
        // @ts-expect-error invalid hook name must be rejected by HookName union
        api.onHook("unknown.hook", () => {});
      },
    });
    const fake = createFakeExtensionApi("smoke-ext");
    await ext.setup(fake.api);
    expect(fake.registrations).toEqual([
      { kind: "command", id: "ping" },
      { kind: "provider", id: "smoke-provider" },
      { kind: "decisionProvider", id: "smoke-decision" },
    ]);

    const conf = await runProviderConformance(makeAdapter("smoke-provider"), {
      exerciseSegment: true,
    });
    expect(conf.ok).toBe(true);
    expect(conf.providerId).toBe("smoke-provider");
  });

  it("supports createExtensionHarness lifecycle, reload, RPC, secrets, and scanPublicSdkOnly", async () => {
    const events: string[] = [];
    const ext = defineExtension({
      id: "harness-ext",
      name: "Harness Ext",
      version: "0.1.0",
      description: "Harness test",
      setup(api) {
        api.onInstall?.(() => {
          events.push("install");
        });
        api.onDispose?.(() => {
          events.push("dispose");
        });
        api.settings.define([
          {
            key: "apiKey",
            label: "API Key",
            description: "Secret",
            type: "string",
            default: "",
            secret: true,
          },
          { key: "mode", label: "Mode", description: "Mode", type: "string", default: "fast" },
        ]);
        api.rpc?.register(
          { greet: { tags: ["greeting"] } },
          {
            greet: (input, ctx) => {
              ctx.invalidate(["greeting"]);
              return `hi ${String(input)}`;
            },
          },
        );
        api.realtime?.publish("tick", { n: 1 });
        api.registerTool({ name: "status", description: "Status", supervisorOnly: false }, () => ({
          ok: true,
        }));
      },
    });

    const h = await createExtensionHarness(ext, {
      capabilities: ["settings:own", "tools:mcp"],
    });
    expect(events).toEqual(["install"]);
    expect(await h.callRpc("greet", "world")).toBe("hi world");
    expect(h.invalidatedTags).toEqual([["greeting"]]);
    expect(h.realtimeEvents).toEqual([{ channel: "harness-ext:tick", payload: { n: 1 } }]);
    h.api.settings.update({ apiKey: "s3cr3t", mode: "safe" });
    expect(h.secrets.apiKey).toBe("s3cr3t");
    expect(await h.callTool("status")).toEqual({ ok: true });
    await h.reload();
    expect(events).toEqual(["install", "dispose"]);
    await h.dispose();
    expect(events).toEqual(["install", "dispose", "dispose"]);

    const badScan = scanPublicSdkOnly({
      "index.ts": `import { x } from "@pitchfork/core";`,
      "ok.ts": `import { defineExtension } from "@pitchfork/sdk";`,
    });
    expect(badScan).toEqual([{ file: "index.ts", importTarget: "@pitchfork/core" }]);
  });

  it("provides ACP dialect helpers in @pitchfork/sdk/provider", async () => {
    const req = buildAcpInitializeRequest(1, { clientName: "test" });
    expect(req.method).toBe("initialize");
    const parsed = parseAcpInitializeResponse({
      protocolVersion: 1,
      agentInfo: { name: "demo-acp", version: "2.0.0" },
      agentCapabilities: { loadSession: true },
    });
    expect(parsed.supportsResume).toBe(true);
    expect(parsed.agentName).toBe("demo-acp");

    const mapped = mapAcpSessionUpdateToEvents({
      update: { sessionUpdate: "agent_message_chunk", content: { text: "hello" } },
    });
    expect(mapped).toEqual([{ kind: "text_delta", text: "hello" }]);

    const bridge = acpProviderBridge({
      config: { id: "demo-acp", command: "nonexistent-acp-bin-xyz" },
      resolveBin: () => null,
    });
    expect(bridge.id()).toBe("demo-acp");
    expect((await bridge.health()).status).toBe("missing_executable");
  });
});
