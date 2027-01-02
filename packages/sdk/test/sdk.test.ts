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
  PROVIDER_ID_RE,
} from "../src/index.js";
import { createFakeExtensionApi } from "../src/testing.js";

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
  it("keeps package.json publish-ready with zero runtime or workspace dependencies", () => {
    const raw = fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8");
    expect(raw).not.toContain("workspace:");
    expect(raw).not.toContain("@pitchfork/core");

    const pkg = JSON.parse(raw) as {
      name: string;
      private?: boolean;
      license?: string;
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
  });

  it("emits zero @pitchfork/core, workspace:, or node: imports across built dist/ files", () => {
    expect(fs.existsSync(distDir)).toBe(true);
    const files = collectFiles(distDir).filter((f) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(f));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(pkgRoot, file);
      expect(content, `${rel} must not reference @pitchfork/core`).not.toContain("@pitchfork/core");
      expect(content, `${rel} must not contain workspace:`).not.toContain("workspace:");
      expect(content, `${rel} must not import node: modules`).not.toMatch(/["']node:[^"']+["']/);
    }
  });

  it("validates providers, helpers, hooks, and fake API cleanly", async () => {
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
      listModels: async () => [],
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
      sendTurn: async function* () {},
      steerTurn: async function* () {},
      resolveInteraction: async () => {},
      stopSegment: async () => {},
    });

    expect(PROVIDER_ID_RE.test("sample-acp")).toBe(true);
    expect(assertValidProviderAdapter(makeAdapter("sample-acp"))).toBe("sample-acp");
    expect(() => defineProvider({} as Sdk.ProviderAdapter)).toThrow(/Invalid ProviderAdapter/);
    expect(() => defineProvider(makeAdapter("BAD ID!"))).toThrow(/Invalid ProviderAdapter id/);

    const rpc = defineRpcContract({ ping: { ok: true } });
    expect(rpc.ping.ok).toBe(true);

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
  });
});
