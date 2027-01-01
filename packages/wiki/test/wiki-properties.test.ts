import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InvolvementLevel } from "@pitchfork/core";
import {
  GitWikiStore,
  getAncestorPaths,
  MAX_MOUNT_DEPTH,
  MAX_MOUNTED_NODES,
} from "@pitchfork/wiki";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-properties-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function validWikiContent(title: string): string {
  return `---\ntitle: ${title}\nsummary: Generated containment probe.\n---\n\n## Rules\n- Stay inside the wiki root.\n`;
}

describe("GitWikiStore property-based path and DAG invariants", () => {
  it("rejects traversal, separator, dot-segment, and NUL path attacks without reads or writes escaping", async () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const outsidePath = path.join(dir, "outside.md");
    const secret = "outside the wiki root";
    fs.writeFileSync(outsidePath, secret, "utf8");

    const attacks = [
      "/../outside.md",
      "/domains/../../outside.md",
      "/domains/../outside.md",
      "/domains/..\\outside.md",
      "/domains//outside.md",
      "/domains/./../outside.md",
      "/domains/\0/outside.md",
      "/domains/..\0/outside.md",
      "../outside.md",
      "domains/../../outside.md",
    ];
    const arbitraryAttack = fc
      .string({ unit: "binary", maxLength: 80 })
      .map((suffix) => `/domains/${suffix}/../../outside.md`);
    const attackPath = fc.oneof(fc.constantFrom(...attacks), arbitraryAttack);

    await fc.assert(
      fc.property(attackPath, (wikiPath) => {
        expect(() => wiki.readRaw(wikiPath)).toThrow();
        expect(() =>
          wiki.applyCommit("upsert", wikiPath, validWikiContent("Escape attempt"), {
            reason: "Reject path escape",
            sourceEntries: ["system:property"],
          }),
        ).toThrow();
        expect(fs.readFileSync(outsidePath, "utf8")).toBe(secret);
        for (const listed of wiki.listPaths()) {
          expect(listed.startsWith("/")).toBe(true);
          expect(listed.includes("..")).toBe(false);
          expect(listed.includes("\\")).toBe(false);
          expect(listed.includes("\0")).toBe(false);
        }
      }),
      { numRuns: 80, seed: 900 },
    );
  });

  it("accepts arbitrary safe lowercase paths and reads back only paths inside the repository", async () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const outsidePath = path.join(dir, "outside.md");
    fs.writeFileSync(outsidePath, "unchanged", "utf8");
    const segment = fc.constantFrom("alpha", "beta", "gamma", "delta", "one", "two", "three");
    const pathArbitrary = fc
      .tuple(
        fc.array(segment, { minLength: 1, maxLength: 3 }),
        fc.constantFrom("index", "node", "alpha", "beta", "deep"),
      )
      .map(([directories, file]) => `/domains/${directories.join("/")}/${file}.md`);

    await fc.assert(
      fc.property(pathArbitrary, (wikiPath) => {
        const content = validWikiContent("Safe generated page");
        const result = wiki.applyCommit("upsert", wikiPath, content, {
          reason: "Accept safe generated page",
          sourceEntries: ["system:property"],
        });
        expect(result.path).toBe(wikiPath);
        expect(wiki.readRaw(wikiPath)).toBe(content);
        expect(wiki.readNode(wikiPath)?.frontmatter.title).toBe("Safe generated page");
        expect(fs.readFileSync(outsidePath, "utf8")).toBe("unchanged");
        const paths = wiki.listPaths();
        expect(paths).toContain(wikiPath);
        for (const listed of paths) {
          expect(listed.includes("..")).toBe(false);
          expect(listed.includes("\\")).toBe(false);
          expect(listed.includes("\0")).toBe(false);
        }
      }),
      { numRuns: 50, seed: 901 },
    );
  });

  it("terminates on cyclic, diamond, glob, deep, and arbitrary mount graphs within all bounds", async () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const involvement: InvolvementLevel[] = ["hands-off", "check-in", "deep-pair"];
    const strictness: Record<InvolvementLevel, number> = {
      "hands-off": 0,
      "check-in": 1,
      "deep-pair": 2,
    };

    interface FixtureNode {
      readonly path: string;
      readonly mounts: string[];
    }
    const fixtures: FixtureNode[] = [
      { path: "/domains/chain-0.md", mounts: ["/domains/chain-1.md"] },
      { path: "/domains/chain-1.md", mounts: ["/domains/chain-2.md"] },
      { path: "/domains/chain-2.md", mounts: ["/domains/chain-3.md"] },
      { path: "/domains/chain-3.md", mounts: ["/domains/chain-4.md"] },
      { path: "/domains/chain-4.md", mounts: ["/domains/chain-5.md"] },
      { path: "/domains/chain-5.md", mounts: ["/domains/chain-6.md"] },
      { path: "/domains/chain-6.md", mounts: ["/domains/chain-7.md"] },
      { path: "/domains/chain-7.md", mounts: ["/domains/chain-8.md"] },
      { path: "/domains/chain-8.md", mounts: [] },
      { path: "/domains/cycle-0.md", mounts: ["/domains/cycle-1.md"] },
      { path: "/domains/cycle-1.md", mounts: ["/domains/cycle-2.md"] },
      { path: "/domains/cycle-2.md", mounts: ["/domains/cycle-0.md"] },
      { path: "/domains/cycle-3.md", mounts: ["/domains/cycle-3.md"] },
      { path: "/domains/diamond-a.md", mounts: ["/domains/diamond-b.md", "/domains/diamond-c.md"] },
      { path: "/domains/diamond-b.md", mounts: ["/domains/diamond-d.md"] },
      { path: "/domains/diamond-c.md", mounts: ["/domains/diamond-d.md"] },
      { path: "/domains/diamond-d.md", mounts: [] },
      { path: "/projects/glob/index.md", mounts: ["/skills/*"] },
      ...Array.from({ length: 26 }, (_, index) => ({
        path: `/skills/fan-${index}.md`,
        mounts: [] as string[],
      })),
    ];

    const extraEdge = fc.array(fc.nat({ max: fixtures.length }), { minLength: 0, maxLength: 3 });
    const graphArbitrary = fc.tuple(
      fc.array(fc.nat({ max: fixtures.length - 1 }), { minLength: 1, maxLength: 10 }),
      fc.array(fc.nat({ max: 2 }), { minLength: fixtures.length, maxLength: fixtures.length }),
      fc.array(extraEdge, { minLength: fixtures.length, maxLength: fixtures.length }),
    );

    await fc.assert(
      fc.property(graphArbitrary, ([selected, involvementValues, extraMounts]) => {
        const nodes: FixtureNode[] = fixtures.map((node, index) => ({
          ...node,
          mounts: [
            ...node.mounts,
            ...extraMounts[index]!.map((target) =>
              target === fixtures.length ? "/skills/*" : fixtures[target]!.path,
            ),
          ],
        }));
        const nodeMap = new Map(nodes.map((node) => [node.path, node]));
        for (const [index, node] of nodes.entries()) {
          const absolute = path.join(wiki.repoDir, node.path.slice(1));
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          const mounts = [...new Set(node.mounts)];
          const mountBlock =
            mounts.length === 0
              ? ""
              : `mounts:\n${mounts.map((mount) => `  - ${mount}\n`).join("")}`;
          fs.writeFileSync(
            absolute,
            `---\ntitle: ${node.path}\nsummary: Cyclic DAG property fixture.\ninvolvement: ${involvement[involvementValues[index]]}\n${mountBlock}---\n\n## Rules\n- Fixture only.\n`,
            "utf8",
          );
        }

        const direct = selected.map((index) => fixtures[index]!.path);
        direct.push(fixtures[selected[0]!]!.path);
        const bundle = wiki.composeMountedNodes(direct);
        expect(bundle.nodes.length).toBeGreaterThan(0);
        expect(bundle.nodes.length).toBeLessThanOrEqual(MAX_MOUNTED_NODES);
        const paths = bundle.nodes.map((node) => node.path);
        expect(new Set(paths).size).toBe(paths.length);

        const directPaths = new Set<string>();
        const queue: { readonly path: string; readonly depth: number }[] = [
          { path: "/root.md", depth: 0 },
        ];
        const queued = new Set(["/root.md"]);
        const reachable = new Set<string>();
        for (const selectedPath of direct) {
          for (const ancestor of getAncestorPaths(selectedPath)) directPaths.add(ancestor);
        }
        for (const selectedPath of direct) {
          if (!queued.has(selectedPath)) {
            queued.add(selectedPath);
            queue.push({ path: selectedPath, depth: 0 });
          }
        }
        while (queue.length > 0) {
          const current = queue.shift()!;
          for (const ancestor of getAncestorPaths(current.path)) reachable.add(ancestor);
          if (current.depth >= MAX_MOUNT_DEPTH) continue;
          const node = nodeMap.get(current.path);
          if (!node) continue;
          for (const mount of node.mounts) {
            const targets = mount.endsWith("/*")
              ? wiki.listPaths().filter((candidate) => candidate.startsWith(mount.slice(0, -1)))
              : [mount];
            for (const target of targets) {
              if (!queued.has(target)) {
                queued.add(target);
                queue.push({ path: target, depth: current.depth + 1 });
              }
            }
          }
        }
        for (const node of bundle.nodes) expect(reachable.has(node.path)).toBe(true);
        expect(paths).toContain("/root.md");
        expect(paths).toContain(direct[0]);

        let expectedInvolvement: InvolvementLevel = "hands-off";
        for (const node of bundle.nodes) {
          const own = node.frontmatter.involvement;
          if (own && strictness[own] > strictness[expectedInvolvement]) expectedInvolvement = own;
          if (!directPaths.has(node.path) && own) {
            expect(strictness[bundle.effectiveInvolvement]).toBeGreaterThanOrEqual(strictness[own]);
          }
        }
        expect(strictness[bundle.effectiveInvolvement]).toBe(strictness[expectedInvolvement]);
      }),
      { numRuns: 20, seed: 1200 },
    );
  });

  it("stops a nine-page chain immediately after the fourth mounted hop", () => {
    const wiki = new GitWikiStore(path.join(makeTempDir(), "wiki"));
    for (let index = 0; index < 9; index++) {
      const wikiPath = `/domains/chain-${index}.md`;
      const absolute = path.join(wiki.repoDir, wikiPath.slice(1));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      const mounts = index < 8 ? `mounts:\n  - /domains/chain-${index + 1}.md\n` : "";
      fs.writeFileSync(
        absolute,
        `---\ntitle: Chain ${index}\nsummary: Deep chain fixture.\n${mounts}---\n\n## Rules\n- Fixture only.\n`,
        "utf8",
      );
    }
    const paths = new Set(
      wiki.composeMountedNodes(["/domains/chain-0.md"]).nodes.map((node) => node.path),
    );
    for (let index = 0; index <= MAX_MOUNT_DEPTH; index++) {
      expect(paths.has(`/domains/chain-${index}.md`)).toBe(true);
    }
    for (let index = MAX_MOUNT_DEPTH + 1; index < 9; index++) {
      expect(paths.has(`/domains/chain-${index}.md`)).toBe(false);
    }
  });

  it("never loosens an ancestor's stricter involvement through auto-mounted pages", () => {
    const wiki = new GitWikiStore(path.join(makeTempDir(), "wiki"));
    const write = (
      wikiPath: string,
      involvement: InvolvementLevel,
      mounts: string[] = [],
    ): void => {
      const absolute = path.join(wiki.repoDir, wikiPath.slice(1));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      const mountBlock =
        mounts.length === 0 ? "" : `mounts:\n${mounts.map((mount) => `  - ${mount}\n`).join("")}`;
      fs.writeFileSync(
        absolute,
        `---\ntitle: ${wikiPath}\nsummary: Involvement monotonicity.\ninvolvement: ${involvement}\n${mountBlock}---\n\n## Rules\n- Fixture only.\n`,
        "utf8",
      );
    };
    write("/domains/checked-base.md", "check-in", ["/domains/deep-mounted.md"]);
    write("/domains/deep-mounted.md", "deep-pair", ["/domains/hands-off-mounted.md"]);
    write("/domains/hands-off-mounted.md", "hands-off");
    expect(wiki.composeMountedNodes(["/domains/checked-base.md"]).effectiveInvolvement).toBe(
      "deep-pair",
    );

    write("/domains/deep-base.md", "deep-pair", ["/domains/relaxed-mounted.md"]);
    write("/domains/relaxed-mounted.md", "hands-off");
    expect(wiki.composeMountedNodes(["/domains/deep-base.md"]).effectiveInvolvement).toBe(
      "deep-pair",
    );
    expect(wiki.composeMountedNodes(["/domains/deep-base.md"]).nodes).toHaveLength(3);

    write("/domains/relaxed-base.md", "hands-off", ["/domains/check-in-mounted.md"]);
    write("/domains/check-in-mounted.md", "check-in");
    expect(wiki.composeMountedNodes(["/domains/relaxed-base.md"]).effectiveInvolvement).toBe(
      "check-in",
    );
  });
});
