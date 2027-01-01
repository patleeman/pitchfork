import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SCRIPT = path.join(ROOT, "scripts/check-ratchets.mjs");
const TODAY = "2026-12-28";

const tempDirs: string[] = [];

function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "pitchfork-ratchets-"));
  tempDirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git("init", "-q");
  const write = (rel: string, content: string) => {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  const read = (rel: string) => readFileSync(path.join(dir, rel), "utf8");
  const run = (args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [SCRIPT, "--root", dir, "--today", TODAY, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  return { dir, git, write, read, run };
}

function seedCleanRepo(repo: ReturnType<typeof makeRepo>) {
  repo.write("AGENTS.md", "# Agents\nShort guide.\n");
  repo.write("packages/core/src/a.ts", 'export const ok = "hello";\n');
  repo.write("apps/desktop/src/styles/shell.css", ".app { color: var(--fg); }\n");
  repo.write("ratchets/docs-budget.tsv", ["# docs budget", "AGENTS.md\t100", ""].join("\n"));
  repo.write(
    "ratchets/symbol-ratchet.tsv",
    [
      "# symbol ratchet",
      "css_hex_color\tapps/desktop/src/styles/shell.css\t0\t# retired",
      "empty_catch\tpackages/core/src\t0\t# retired",
      "empty_catch_block\tpackages/core/src\t0\t# retired",
      "",
    ].join("\n"),
  );
  repo.git("add", ".");
  repo.git("commit", "-q", "-m", "initial");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-ratchets", () => {
  test("passes cleanly on valid baselines including --strict with docs headroom", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);

    const res = repo.run(["--strict"]);
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(res.stdout).toContain("ok   docs byte budgets (1 entries)");
    expect(res.stdout).toContain("ok   symbol ratchet (3 entries)");
    expect(res.stdout).toContain("ok   temporary expiry tags valid");
  });

  test("catches doc byte budget breach", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    repo.write("AGENTS.md", "x".repeat(120));

    const res = repo.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("FAIL docs byte budgets (1 violation(s))");
    expect(res.stderr).toContain("AGENTS.md: 120 bytes (cap 100, +20)");
  });

  test("detects AST-exact symbol breaches without regex/quote-inversion false positives", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    repo.write(
      "packages/core/src/a.ts",
      [
        "export function parse(s: string) {",
        "  // quote-like regex must not invert scanning",
        '  const stripped = s.replace(/^[\'"]|[\'"]$/g, "");',
        '  const notDirective = "@ts-ignore inside string literal";',
        "  const real = stripped as any;",
        "  // @ts-ignore trailing real directive",
        "  void Promise.resolve(real).catch(() => { /* ignored */ });",
        "  try { return notDirective; } catch { /* empty */ }",
        "}",
        "",
      ].join("\n"),
    );
    repo.write(
      "apps/desktop/src/styles/shell.css",
      "/* #fff comment */\n.app { color: #123456; }\n",
    );
    repo.write(
      "ratchets/symbol-ratchet.tsv",
      [
        "# symbol ratchet",
        "as_any\tpackages/core/src\t0",
        "css_hex_color\tapps/desktop/src/styles/shell.css\t0",
        "empty_catch\tpackages/core/src\t0",
        "empty_catch_block\tpackages/core/src\t0",
        "ts_ignore\tpackages/core/src\t0",
        "",
      ].join("\n"),
    );

    const res = repo.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("as_any\tpackages/core/src: 1 (cap 0, +1)");
    expect(res.stderr).toContain("ts_ignore\tpackages/core/src: 1 (cap 0, +1)");
    expect(res.stderr).toContain("empty_catch\tpackages/core/src: 1 (cap 0, +1)");
    expect(res.stderr).toContain("empty_catch_block\tpackages/core/src: 1 (cap 0, +1)");
    expect(res.stderr).toContain("css_hex_color\tapps/desktop/src/styles/shell.css: 1 (cap 0, +1)");
  });

  test("warns on slack in default mode and fails on slack under --strict", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    repo.write(
      "ratchets/symbol-ratchet.tsv",
      ["# sym", "as_any\tpackages/core/src\t2", ""].join("\n"),
    );
    repo.write("packages/core/src/a.ts", "export const x = 1 as any;\n");

    const warn = repo.run();
    expect(warn.status).toBe(0);
    expect(warn.stdout).toContain("warn stale symbol ratchet (1 entry(s))");
    expect(warn.stdout).toContain("as_any\tpackages/core/src: 1 (cap 2 -> lower to 1)");

    const strict = repo.run(["--strict"]);
    expect(strict.status).toBe(1);
    expect(strict.stderr).toContain("FAIL stale symbol ratchet (1 entry(s))");
  });

  test("--tighten monotonically lowers caps and never raises", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    const docsBefore = repo.read("ratchets/docs-budget.tsv");
    repo.write(
      "ratchets/symbol-ratchet.tsv",
      [
        "# sym header",
        "as_any\tpackages/core/src\t3\t# legacy",
        "empty_catch\tpackages/core/src\t0\t# retired",
        "",
      ].join("\n"),
    );
    // as_any shrinks from 3 -> 1, empty_catch breaches 0 -> 1 (must NOT be raised!)
    repo.write(
      "packages/core/src/a.ts",
      ["export const x = 1 as any;", "void Promise.resolve().catch(() => {});", ""].join("\n"),
    );

    const res = repo.run(["--tighten"]);
    expect(res.status).toBe(1);
    expect(repo.read("ratchets/docs-budget.tsv")).toBe(docsBefore);
    expect(repo.read("ratchets/symbol-ratchet.tsv")).toBe(
      [
        "# sym header",
        "as_any\tpackages/core/src\t1\t# legacy",
        "empty_catch\tpackages/core/src\t0\t# retired",
        "",
      ].join("\n"),
    );
  });

  test("--diff blocks cap raises, allows deleting retired 0-cap rows, and supports override", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);

    // Lowering docs cap passes
    repo.write("ratchets/docs-budget.tsv", ["# docs budget", "AGENTS.md\t80", ""].join("\n"));
    expect(repo.run(["--diff", "HEAD"]).status).toBe(0);

    // Deleting retired 0-cap rows (migrated to linter rules) passes
    repo.write(
      "ratchets/symbol-ratchet.tsv",
      ["# symbol ratchet", "empty_catch\tpackages/core/src\t0\t# retired", ""].join("\n"),
    );
    expect(repo.run(["--diff", "HEAD"]).status).toBe(0);

    // Raising cap fails
    repo.write("ratchets/docs-budget.tsv", ["# docs budget", "AGENTS.md\t200", ""].join("\n"));
    const fail = repo.run(["--diff", "HEAD"]);
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain("cap raised (AGENTS.md: 100 -> 200, +100)");

    const override = repo.run(["--diff", "HEAD"], { RATCHET_ALLOW_RAISE: "1" });
    expect(override.status).toBe(0);
    expect(override.stdout).toContain("warn ratchet-diff override enabled (1 relaxed entry(s)");
  });

  test("--diff blocks deleted ratchet file", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);

    rmSync(path.join(repo.dir, "ratchets/docs-budget.tsv"));
    const del = repo.run(["--diff", "HEAD"]);
    expect(del.status).toBe(1);
    expect(del.stderr).toContain("ratchets/docs-budget.tsv: ratchet file was deleted");
  });

  test("validates expiry tags (past, invalid calendar, >30d) and debt refs in --diff", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    const tag = (date: string, suffix: string) => `// comp${"at"}: expir${"es"}: ${date} ${suffix}`;

    // Valid tag within 30 days
    repo.write("packages/core/src/a.ts", `${tag("2027-01-10", "(#42)")}\nexport const ok = 1;\n`);
    expect(repo.run().status).toBe(0);
    expect(repo.run(["--diff", "HEAD"]).status).toBe(0);

    // Missing #N debt ref fails --diff
    repo.write(
      "packages/core/src/a.ts",
      `${tag("2027-01-10", "temporary")}\nexport const ok = 1;\n`,
    );
    const noRef = repo.run(["--diff", "HEAD"]);
    expect(noRef.status).toBe(1);
    expect(noRef.stderr).toContain("missing issue #N reference");

    // Expired, invalid calendar, and >30d horizon fail check mode
    repo.write(
      "packages/core/src/a.ts",
      [
        tag("2026-12-01", "(#1)"),
        tag("2026-02-30", "(#2)"),
        tag("2027-03-01", "(#3)"),
        "export const ok = 1;",
        "",
      ].join("\n"),
    );
    const bad = repo.run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("(expired < 2026-12-28)");
    expect(bad.stderr).toContain("(invalid expires date '2026-02-30', expected YYYY-MM-DD)");
    expect(bad.stderr).toContain("(exceeds 30-day horizon > 2027-01-27)");
  });

  test("rejects malformed TSV files", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    repo.write(
      "ratchets/docs-budget.tsv",
      [
        "README.md\t100",
        "AGENTS.md\t010",
        "bad\tcol\textra",
        "../escape.md\t50",
        "README.md\t90",
        "",
      ].join("\n"),
    );

    const res = repo.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("cap must be a non-negative integer, got '010'");
    expect(res.stderr).toContain("expected 2 tab-separated columns");
    expect(res.stderr).toContain("invalid path '../escape.md'");
    expect(res.stderr).toContain("duplicate entry 'README.md'");

    repo.write("ratchets/docs-budget.tsv", "AGENTS.md\t10\0\n");
    const nul = repo.run();
    expect(nul.status).toBe(1);
    expect(nul.stderr).toContain("contains NUL byte");
  });

  test("rejects out-of-order TSV rows", () => {
    const repo = makeRepo();
    seedCleanRepo(repo);
    repo.write("README.md", "# Readme\n");
    repo.write("ratchets/docs-budget.tsv", ["README.md\t100", "AGENTS.md\t100", ""].join("\n"));

    const res = repo.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("out of LC_ALL=C sort order");
  });
});
