import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

test("repo guard checks the index independently of working tree edits", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const cwd = mkdtempSync(path.join(tmpdir(), "repo-guard-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  const guard = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(root, "scripts/check-repo.mjs"), ...args], {
      cwd,
      encoding: "utf8",
    });
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };
  try {
    git("init", "-q");
    for (const file of ["tsconfig.json", "pnpm-workspace.yaml"]) {
      copyFileSync(path.join(root, file), path.join(cwd, file));
    }
    for (const name of ["core", "providers", "wiki", "store", "sdk", "runtime", "cli"]) {
      const dir = `packages/${name}`;
      mkdirSync(path.join(cwd, dir), { recursive: true });
      for (const file of ["package.json", "tsconfig.json"]) {
        copyFileSync(path.join(root, dir, file), path.join(cwd, dir, file));
      }
    }
    const source = "packages/core/test/example.ts";
    const script = "scripts/example.mjs";
    const doc = "docs/feature-draft.md";
    write(source, 'export * from "@pitchfork/runtime";\nawait import("@pitchfork/cli");\n');
    write(script, 'import "../packages/wiki/src/index.js";\n');
    write(doc, ["/home", "patrick", "project"].join("/"));
    write("tsconfig.json", "{}");
    git("add", ".");
    write(source, 'import "@pitchfork/core";\n');
    write(script, 'import "../packages/wiki/dist/index.js";\n');
    copyFileSync(path.join(root, "tsconfig.json"), path.join(cwd, "tsconfig.json"));
    rmSync(path.join(cwd, doc));
    const clean = guard();
    expect(clean.status, clean.stderr).toBe(0);
    const staged = guard("--staged");
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain("invalid DAG import @pitchfork/runtime");
    expect(staged.stderr).toContain("invalid DAG import @pitchfork/cli");
    expect(staged.stderr).toContain("private import");
    expect(staged.stderr).toContain("machine-specific identifier");
    expect(staged.stderr).not.toContain("temporary document");
    expect(staged.stderr).toContain("expected references");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
