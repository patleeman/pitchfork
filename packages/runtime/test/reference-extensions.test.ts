import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeExtensionDigest,
  ExtensionHost,
  loadExternalExtensions,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parsePitchforkManifest,
  resolveRuntimeConfig,
  resolveWithinExtensionDir,
  validateManifestPaths,
  writeExtensionRegistry,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const examples = path.resolve(__dirname, "../../../examples/extensions");
const ids = ["custom-decision-provider", "ops-status-view", "metrics-panel"] as const;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ref-ext-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeHost(dataDir: string) {
  const store = openDataStore(dataDir);
  const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("fake"));
  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({
      defaultProvider: "fake",
      worktreeRoot: path.join(dataDir, "worktrees"),
    }),
  });
  const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir });
  return { runtime, host };
}

/** Copy the real example folders outside the repo into `<dataDir>/extensions/`. */
function copyExamples(dataDir: string): string[] {
  const extRoot = path.join(dataDir, "extensions");
  fs.mkdirSync(extRoot, { recursive: true });
  const dirs: string[] = [];
  for (const id of ids) {
    const target = path.join(extRoot, id);
    fs.cpSync(path.join(examples, id), target, { recursive: true });
    dirs.push(target);
  }
  return dirs;
}

/** Approve the copied manifests with exactly their declared capabilities. */
function approveAll(dataDir: string): void {
  const extRoot = path.join(dataDir, "extensions");
  writeExtensionRegistry(
    dataDir,
    ids.map((id) => {
      const extDir = path.join(extRoot, id);
      const m = parsePitchforkManifest(
        fs.readFileSync(path.join(extDir, "pitchfork.json"), "utf8"),
      );
      return {
        id,
        version: m.version,
        enabled: true,
        approved: true,
        approvedCapabilities: m.capabilities ?? [],
        approvedHash: computeExtensionDigest(extDir, m),
      };
    }),
  );
}

async function load(
  host: ExtensionHost,
  dataDir: string,
): Promise<Awaited<ReturnType<typeof loadExternalExtensions>>> {
  return loadExternalExtensions(host, { dataDir });
}

describe("reference extensions (copy-install)", () => {
  it("manifests parse cleanly and realpath containment passes", () => {
    for (const id of ids) {
      const dir = path.join(examples, id);
      const m = parsePitchforkManifest(fs.readFileSync(path.join(dir, "pitchfork.json"), "utf8"));
      expect(m.id).toBe(id);
      expect(() => validateManifestPaths(m, dir)).not.toThrow();
      const entry = m.entry ?? "index.mjs";
      expect(resolveWithinExtensionDir(dir, entry)).toBe(fs.realpathSync(path.join(dir, entry)));
    }
    const panel = fs.readFileSync(path.join(examples, "metrics-panel", "panel.html"), "utf8");
    expect(panel).not.toMatch(/https?:\/\//);
  });

  it("ops-status-view declares only ui:slots and attention:write", () => {
    const m = parsePitchforkManifest(
      fs.readFileSync(path.join(examples, "ops-status-view", "pitchfork.json"), "utf8"),
    );
    expect(m.capabilities).toEqual(["ui:slots", "attention:write"]);
  });

  it("loads all three copied extensions and exercises each surface", async () => {
    const dataDir = makeTempDir();
    const copied = copyExamples(dataDir);
    approveAll(dataDir);
    const { runtime, host } = makeHost(dataDir);
    const res = await load(host, dataDir);
    expect(res.errors).toEqual([]);
    expect(res.loaded).toEqual([...ids].sort());

    const dp = host.getDecisionProvider("custom-keyword");
    expect(dp).toBeDefined();
    const resp = await host.decideWithDecisionProvider("custom-keyword", {
      purpose: "custom",
      state: "approve this change",
      questions: { q1: { type: "noul", instructions: "should this proceed?" } },
    });
    expect(resp.answers.q1).toMatchObject({ type: "noul", noul: 1 });
    const deny = await host.decideWithDecisionProvider("custom-keyword", {
      purpose: "custom",
      state: "deny this change",
      questions: { q1: { type: "noul", instructions: "should this proceed?" } },
    });
    expect(deny.answers.q1).toMatchObject({ type: "noul", noul: 0 });
    expect(host.listDecisionProviders()).toHaveLength(1);

    const snap = host.listContributions("ops-status-view")[0]!;
    expect(snap.views.map((v) => v.id)).toEqual(["status"]);
    expect(snap.commands.map((c) => c.name)).toEqual(["ops-status"]);
    const sys = runtime.createAttention({
      kind: "approval",
      source: "provider",
      threadId: "main",
      title: "System approval",
      blocking: true,
      urgent: true,
      legacyRef: "apr_ref_1",
    }).item;
    for (const flag of ["--help", "-h"]) {
      const help = await host.runCommand("ops-status-view", "ops-status", [flag]);
      expect(help.ok).toBe(true);
      expect(help.output?.startsWith("ops-status [")).toBe(true);
      expect(help.output).not.toContain("ops-status ops-status");
    }
    expect((await host.runCommand("ops-status-view", "ops-status", ["--notice"])).ok).toBe(true);
    const view = (await host.getView("ops-status-view", "status")) as {
      entries: { key: string; value: string }[];
    };
    expect(view.entries.find((e) => e.key === "open notices")?.value).toBe("1");
    expect((await host.runCommand("ops-status-view", "ops-status", ["--ack"])).ok).toBe(true);
    const after = (await host.getView("ops-status-view", "status")) as {
      entries: { key: string; value: string }[];
    };
    expect(after.entries.find((e) => e.key === "open notices")?.value).toBe("0");
    // The extension cannot touch system attention items.
    expect(runtime.store.ledger.getAttentionItem(sys.id)?.status).toBe("open");

    const panelSnap = host.listContributions("metrics-panel")[0]!;
    expect(panelSnap.panels[0]?.asset).toBe("panel.html");
    expect(Object.isFrozen(panelSnap.panels[0])).toBe(true);
    const copiedPanel = path.join(copied[2], "panel.html");
    expect(resolveWithinExtensionDir(copied[2], "panel.html")).toBe(fs.realpathSync(copiedPanel));
    expect(fs.readFileSync(copiedPanel, "utf8")).toContain("Metrics");

    expect(await host.unload("custom-decision-provider")).toBe(true);
    expect(host.getDecisionProvider("custom-keyword")).toBeUndefined();
  });

  it("refuses all three without registry approval", async () => {
    const dataDir = makeTempDir();
    copyExamples(dataDir);
    const { host } = makeHost(dataDir);
    const res = await load(host, dataDir);
    expect(res.loaded).toEqual([]);
    expect(res.skipped).toEqual([...ids].sort().map((id) => ({ id, reason: "unapproved" })));
    expect(res.errors).toEqual([]);
    expect(host.listContributions()).toHaveLength(0);
  });
});
