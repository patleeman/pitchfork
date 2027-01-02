import { describe, expect, it } from "vitest";
import { buildSlashAutocompleteItems } from "../src/components/Composer";
import { resolveCommandOpenTarget } from "../src/lib/app/mutations";
import type { ExtensionManifest } from "../src/lib/types";

describe("Phase 3 Desktop Composer slash & openView integration", () => {
  const skills = [
    { slug: "design", title: "Design", summary: "UI design workflow", source: "builtin" },
  ];

  const extensions: ExtensionManifest[] = [
    {
      id: "ops-status-view",
      name: "Ops Status View",
      version: "1.0.0",
      description: "Ops checks",
      source: "user",
      loaded: true,
      enabled: true,
      approved: true,
      status: "loaded",
      views: [{ id: "status", title: "Ops Status", description: "Live status", kind: "kv" }],
      commands: [{ name: "ops-status", description: "Show ops status" }],
      tools: [],
      panels: [{ id: "metrics", title: "Metrics", description: "Panel", asset: "panel.html" }],
    },
    {
      id: "leading-slash-ext",
      name: "Leading Slash",
      version: "1.0.0",
      description: "Slash test",
      source: "user",
      loaded: true,
      enabled: true,
      approved: true,
      status: "loaded",
      views: [],
      commands: [{ name: "/deploy-check", description: "Verify deploy" }],
      tools: [],
    },
    {
      id: "unloaded-ext",
      name: "Unloaded",
      version: "1.0.0",
      description: "Escalation",
      source: "user",
      loaded: false,
      enabled: true,
      approved: false,
      status: "escalation",
      views: [{ id: "hidden", title: "Hidden", description: "Unloaded", kind: "kv" }],
      commands: [{ name: "release-notes", description: "Should be hidden" }],
      tools: [],
    },
    {
      id: "collision-ext",
      name: "Collision",
      version: "1.0.0",
      description: "Collides with built-in /help",
      source: "user",
      loaded: true,
      enabled: true,
      approved: true,
      status: "loaded",
      views: [],
      commands: [{ name: "help", description: "Must not override built-in" }],
      tools: [],
    },
  ];

  it("merges loaded user extension commands alongside built-ins and skills", () => {
    const items = buildSlashAutocompleteItems(skills, "/", extensions);
    const cmds = items.map((i) => i.cmd);
    expect(cmds).toContain("/ops-status");
    expect(cmds).toContain("/deploy-check");
    expect(cmds).toContain("/design");
    expect(cmds).not.toContain("/release-notes");
    expect(items.filter((i) => i.cmd === "/help")).toHaveLength(1);
    expect(items.find((i) => i.cmd === "/help")?.isExtensionCommand).toBeUndefined();
    expect(items.find((i) => i.cmd === "/ops-status")?.isExtensionCommand).toBe(true);
    expect(items.find((i) => i.cmd === "/ops-status")?.extensionId).toBe("ops-status-view");
  });

  it("filters extension commands by prefix", () => {
    const items = buildSlashAutocompleteItems(skills, "/ops", extensions);
    expect(items.map((i) => i.cmd)).toEqual(["/ops-status"]);
  });

  it("only honors openView on successful commands matching a loaded extension view or panel", () => {
    expect(
      resolveCommandOpenTarget(
        { ok: false, openView: { extensionId: "ops-status-view", viewId: "status" } },
        extensions,
      ),
    ).toBeNull();
    expect(
      resolveCommandOpenTarget(
        { ok: true, openView: { extensionId: "unloaded-ext", viewId: "hidden" } },
        extensions,
      ),
    ).toBeNull();
    expect(
      resolveCommandOpenTarget(
        { ok: true, openView: { extensionId: "ops-status-view", viewId: "missing" } },
        extensions,
      ),
    ).toBeNull();
    expect(
      resolveCommandOpenTarget(
        { ok: true, openView: { extensionId: "ops-status-view", viewId: "status" } },
        extensions,
      ),
    ).toEqual({
      kind: "view",
      extensionId: "ops-status-view",
      id: "status",
      title: "Ops Status",
    });
    expect(
      resolveCommandOpenTarget(
        { ok: true, openView: { extensionId: "ops-status-view", viewId: "metrics" } },
        extensions,
      ),
    ).toEqual({
      kind: "panel",
      extensionId: "ops-status-view",
      id: "metrics",
      title: "Metrics",
    });
  });
});
