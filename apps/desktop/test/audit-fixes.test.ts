import { describe, expect, it } from "vitest";
import { PAGE_KINDS } from "../src/tabs/PageTab";
import { compareWikiTreeEntries } from "../src/tabs/WikiTab";

describe("Pages collection kind filters", () => {
  it("includes Audit alongside all canonical page kinds", () => {
    expect(PAGE_KINDS).toEqual(["all", "plan", "spec", "research", "audit", "note"]);
    expect(PAGE_KINDS).toContain("audit");
  });
});

describe("compareWikiTreeEntries", () => {
  it("places /root.md first above folders and other files", () => {
    const entries = [
      { path: "/skills/design.md", isDirectory: false },
      { path: "/domains", isDirectory: true },
      { path: "/notes.md", isDirectory: false },
      { path: "/projects", isDirectory: true },
      { path: "/root.md", isDirectory: false },
      { path: "/about.md", isDirectory: false },
    ];

    const sorted = [...entries].sort(compareWikiTreeEntries).map((e) => e.path);
    expect(sorted).toEqual([
      "/root.md",
      "/domains",
      "/projects",
      "/about.md",
      "/notes.md",
      "/skills/design.md",
    ]);
  });

  it("handles paths with or without leading slashes consistently", () => {
    expect(
      compareWikiTreeEntries(
        { path: "root.md", isDirectory: false },
        { path: "domains/", isDirectory: true },
      ),
    ).toBeLessThan(0);
    expect(
      compareWikiTreeEntries(
        { path: "projects/", isDirectory: true },
        { path: "/root.md", isDirectory: false },
      ),
    ).toBeGreaterThan(0);
  });
});
