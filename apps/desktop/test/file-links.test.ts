import { beforeEach, describe, expect, it, vi } from "vitest";
import { findMatchingPageForPath, openFileLink, setCachedPages, ui } from "../src/lib/app";
import { highlightCodeLines } from "../src/lib/markdown";
import {
  formatFileTabRef,
  handleExternalLinkClick,
  parseFileHref,
  parseFileTabRef,
} from "../src/lib/native";
import type { PageSummary } from "../src/lib/types";
import { applyWorkbenchCommand, buildWorkbenchContextState } from "../src/lib/workbench-bridge";

function makeClick(overrides: Partial<Parameters<typeof handleExternalLinkClick>[0]> = {}) {
  let prevented = false;
  return {
    event: {
      href: "file:///workspace/project/src/index.ts",
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: () => {
        prevented = true;
      },
      ...overrides,
    },
    wasPrevented: () => prevented,
  };
}

const samplePages: PageSummary[] = [
  {
    id: "pg_arch",
    relPath: "architecture/overview.md",
    title: "Architecture Overview",
    kind: "spec",
    status: "active",
    pinned: false,
    rev: "r1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    bodyPreview: "System overview",
    openCommentCount: 0,
    absolutePath: "/workspace/demo-state/pages/architecture/overview.md",
  },
  {
    id: "pg_notes",
    relPath: "notes/weekly-plan.md",
    title: "Weekly Plan",
    kind: "note",
    status: "active",
    pinned: false,
    rev: "r2",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    bodyPreview: "This week",
    openCommentCount: 0,
  },
];

beforeEach(() => {
  ui.set({ tabs: [], activeTab: null, bench: "closed" });
  setCachedPages([]);
});

describe("parseFileHref", () => {
  it("parses plain paths, encoded spaces, line jumps, ranges, and localhost", () => {
    expect(parseFileHref("file:///workspace/src/app.ts")).toEqual({
      path: "/workspace/src/app.ts",
    });

    expect(parseFileHref("file:///workspace/My%20Docs/hello%20world.md")).toEqual({
      path: "/workspace/My Docs/hello world.md",
    });

    expect(parseFileHref("file:///workspace/src/app.ts#L42")).toEqual({
      path: "/workspace/src/app.ts",
      lineStart: 42,
    });

    expect(parseFileHref("file:///workspace/src/app.ts#L10-L25")).toEqual({
      path: "/workspace/src/app.ts",
      lineStart: 10,
      lineEnd: 25,
    });

    expect(parseFileHref("file:///workspace/src/app.ts#L25-L10")).toEqual({
      path: "/workspace/src/app.ts",
      lineStart: 10,
      lineEnd: 25,
    });

    expect(parseFileHref("file:///workspace/src/app.ts#L12-L12")).toEqual({
      path: "/workspace/src/app.ts",
      lineStart: 12,
    });

    expect(parseFileHref("file://localhost/workspace/notes.md#L7-L9")).toEqual({
      path: "/workspace/notes.md",
      lineStart: 7,
      lineEnd: 9,
    });
  });

  it("rejects non-file schemes, remote hosts, malformed escapes, and control characters", () => {
    expect(parseFileHref("")).toBeNull();
    expect(parseFileHref("https://example.com/a.ts")).toBeNull();
    expect(parseFileHref("/workspace/src/app.ts")).toBeNull();
    expect(parseFileHref("file://")).toBeNull();
    expect(parseFileHref("file://evil.example/etc/passwd")).toBeNull();
    expect(parseFileHref("file:///bad%E0%A4%Apath.ts")).toBeNull();
    expect(parseFileHref("file:///workspace/a\nb.ts")).toBeNull();
  });
});

describe("formatFileTabRef and parseFileTabRef", () => {
  it("round-trips paths with and without line ranges", () => {
    expect(formatFileTabRef({ path: "/workspace/a.ts" })).toBe("/workspace/a.ts");
    expect(formatFileTabRef({ path: "/workspace/a.ts", lineStart: 9 })).toBe("/workspace/a.ts#L9");
    expect(formatFileTabRef({ path: "/workspace/a.ts", lineStart: 9, lineEnd: 14 })).toBe(
      "/workspace/a.ts#L9-L14",
    );

    expect(parseFileTabRef("/workspace/a.ts#L9-L14")).toEqual({
      path: "/workspace/a.ts",
      lineStart: 9,
      lineEnd: 14,
    });
    expect(parseFileTabRef("file:///workspace/My%20File.ts#L3")).toEqual({
      path: "/workspace/My File.ts",
      lineStart: 3,
    });
  });
});

describe("handleExternalLinkClick for file:// links", () => {
  it("routes normal left-click to openFileLink", () => {
    const openFile = vi.fn();
    const onCopyFilePath = vi.fn();
    const openExternal = vi.fn();
    const openInBrowser = vi.fn();
    const click = makeClick({
      href: "file:///workspace/My%20Repo/src/main.ts#L10-L20",
    });

    const handled = handleExternalLinkClick(click.event, {
      openFileLink: openFile,
      onCopyFilePath,
      openExternal,
      openInBrowser,
    });

    expect(handled).toBe(true);
    expect(click.wasPrevented()).toBe(true);
    expect(openFile).toHaveBeenCalledWith(
      {
        path: "/workspace/My Repo/src/main.ts",
        lineStart: 10,
        lineEnd: 20,
      },
      "file:///workspace/My%20Repo/src/main.ts#L10-L20",
    );
    expect(onCopyFilePath).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("copies decoded path on Cmd, Ctrl, or Alt click", () => {
    const modifiers: Array<[string, Partial<Parameters<typeof handleExternalLinkClick>[0]>]> = [
      ["metaKey", { metaKey: true }],
      ["ctrlKey", { ctrlKey: true }],
      ["altKey", { altKey: true }],
    ];

    for (const [label, mod] of modifiers) {
      const openFile = vi.fn();
      const onCopyFilePath = vi.fn();
      const click = makeClick({
        href: "file:///workspace/My%20Repo/notes.md#L5",
        ...mod,
      });

      const handled = handleExternalLinkClick(click.event, {
        openFileLink: openFile,
        onCopyFilePath,
      });

      expect(handled, label).toBe(true);
      expect(click.wasPrevented(), label).toBe(true);
      expect(onCopyFilePath, label).toHaveBeenCalledWith("/workspace/My Repo/notes.md", {
        path: "/workspace/My Repo/notes.md",
        lineStart: 5,
      });
      expect(openFile, label).not.toHaveBeenCalled();
    }
  });

  it("blocks malformed file:// URLs cleanly", () => {
    const openFile = vi.fn();
    const onBlocked = vi.fn();
    const click = makeClick({ href: "file://remote.example/secret" });

    const handled = handleExternalLinkClick(click.event, {
      openFileLink: openFile,
      onBlocked,
    });

    expect(handled).toBe(true);
    expect(click.wasPrevented()).toBe(true);
    expect(openFile).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });
});

describe("Page smart routing and File tab reuse", () => {
  it("matches exact absolutePath and /pages/<relPath>", () => {
    expect(
      findMatchingPageForPath("/workspace/demo-state/pages/architecture/overview.md", samplePages)
        ?.id,
    ).toBe("pg_arch");
    expect(findMatchingPageForPath("/other/root/pages/notes/weekly-plan.md", samplePages)?.id).toBe(
      "pg_notes",
    );
    expect(findMatchingPageForPath("/workspace/src/index.ts", samplePages)).toBeUndefined();
  });

  it("opens matched Page tab directly when no line range is given", () => {
    setCachedPages(samplePages);
    openFileLink({ path: "/other/root/pages/notes/weekly-plan.md" });

    const state = ui.get();
    expect(state.bench).toBe("docked");
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({
      kind: "page",
      ref: "pg_notes",
      title: "Weekly Plan",
    });
  });

  it("opens File tab when a specific line jump is requested on a Page path", () => {
    setCachedPages(samplePages);
    openFileLink({ path: "/workspace/demo-state/pages/architecture/overview.md", lineStart: 12 });

    const state = ui.get();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({
      kind: "file",
      ref: "/workspace/demo-state/pages/architecture/overview.md#L12",
      title: "overview.md",
    });
  });

  it("reuses the existing File tab when jumping to another line in the same file", () => {
    openFileLink({ path: "/workspace/src/app.ts", lineStart: 10 });
    const firstTabId = ui.get().activeTab;
    openFileLink({ path: "/workspace/src/app.ts", lineStart: 42, lineEnd: 48 });

    const state = ui.get();
    expect(state.tabs).toHaveLength(1);
    expect(state.activeTab).toBe(firstTabId);
    expect(state.tabs[0]).toMatchObject({
      kind: "file",
      ref: "/workspace/src/app.ts#L42-L48",
      title: "app.ts",
    });
  });
});

describe("highlightCodeLines and workbench bridge integration", () => {
  it("preserves syntax tags across multiline comments and escapes unknown languages", () => {
    const tsLines = highlightCodeLines("/* line1\nline2 */\nconst x = 1;", "typescript");
    expect(tsLines).toHaveLength(3);
    expect(tsLines[0]).toContain("hljs-comment");
    expect(tsLines[1]).toContain("hljs-comment");
    expect(tsLines[2]).toContain("hljs-keyword");

    const plain = highlightCodeLines("<tag> & value", "unknownlang");
    expect(plain).toEqual(["&lt;tag&gt; &amp; value"]);
  });

  it("exposes File tab path in Workbench context and allows opening via command", () => {
    const res = applyWorkbenchCommand({
      type: "workbench_command",
      action: "open",
      tabKind: "file",
      path: "/workspace/src/app.ts#L12",
      title: "app.ts",
    });
    expect(res).toEqual({ ok: true });

    const ctx = buildWorkbenchContextState(ui.get());
    expect(ctx.activeTab).toMatchObject({
      kind: "file",
      title: "app.ts",
      path: "/workspace/src/app.ts",
    });
  });
});
