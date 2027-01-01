import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";

const layers = new Map([
  ["core", 0],
  ["store", 1],
  ["wiki", 1],
  ["providers", 1],
  ["sdk", 1],
  ["runtime", 2],
  ["cli", 3],
]);
const personal =
  /\/(?:home|Users)\/patrick|\/data\/(?:src|bb-studio)|\bred[45]\b|mega[m]ac|plee\.nyc|slop[f]luencer|ken[s]ico|bufo\.cards|lake[n]ridge/i;

function fail(file, message) {
  console.error(file, message);
  process.exitCode = 1;
}

function gitFiles(...args) {
  return execFileSync("git", [...args, "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

function checkReferences(files, dir, expected) {
  const file = path.join(dir, "tsconfig.json");
  const { config, error } = ts.parseConfigFileTextToJson(file, files.get(file) ?? "");
  if (error || !files.has(file)) return fail(file, "missing or invalid project config");
  const actual = (config.references ?? []).map((ref) => path.join(dir, ref.path));
  if (actual.length !== expected.length || expected.some((p) => !actual.includes(p))) {
    fail(file, `expected references ${JSON.stringify(expected)}`);
  }
}

function checkWorkspace(files) {
  // The workspace uses a single block list. Reject changes to that layout explicitly.
  const workspace = files.get("pnpm-workspace.yaml") ?? "";
  const sections = workspace.replace(/#.*/g, "").split(/^(?=\S)/m);
  const lists = sections.filter((section) => section.startsWith("packages:"));
  if (lists.length !== 1 || !/^packages:\s+-\s+(["']?)packages\/\*\1$/.test(lists[0].trim())) {
    fail("pnpm-workspace.yaml", "expected one packages/* glob");
  }
  const dirs = [...layers.keys()].map((name) => `packages/${name}`);
  checkReferences(files, "", dirs);
  for (const file of files.keys()) {
    if (
      /^packages\/[^/]+\/(?:package|tsconfig)\.json$/.test(file) &&
      !dirs.includes(path.dirname(file))
    ) {
      fail(file, "unknown workspace package");
    }
  }
  const manifests = new Map();
  for (const [name, layer] of layers) {
    const dir = `packages/${name}`;
    const file = `${dir}/package.json`;
    const manifest = JSON.parse(files.get(file) ?? "{}");
    if (manifest.name !== `@pitchfork/${name}`) fail(file, "missing or incorrect package name");
    manifests.set(name, manifest);
    const refs = [];
    for (const field of ["dependencies", "devDependencies"]) {
      for (const [dep, version] of Object.entries(manifest[field] ?? {})) {
        if (!dep.startsWith("@pitchfork/")) {
          if (version.startsWith("workspace:")) fail(file, `unknown workspace dependency ${dep}`);
          continue;
        }
        const target = dep.split("/")[1];
        if (
          dep !== `@pitchfork/${target}` ||
          !version.startsWith("workspace:") ||
          !(layers.get(target) < layer)
        ) {
          fail(file, `invalid workspace dependency ${dep}`);
        }
        // Project references cover src only. Tests may use devDependencies.
        if (field === "dependencies") refs.push(`packages/${target}`);
      }
    }
    checkReferences(files, dir, refs);
  }
  return manifests;
}

function checkImports(file, code, manifests) {
  const match = /^packages\/([^/]+)\/(src|test)\//.exec(file);
  if (!match && !file.startsWith("scripts/")) return;
  const owner = match?.[1];
  const manifest = manifests.get(owner);
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  function check(node) {
    if (!node || !ts.isStringLiteralLike(node)) return;
    const spec = node.text;
    const report = (reason) =>
      fail(
        `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`,
        `${reason} ${spec}`,
      );
    const scoped = /^@pitchfork\/([^/]+)(.*)$/.exec(spec);
    const resolved = spec.startsWith(".") ? path.join(path.dirname(file), spec) : spec;
    const relative = /(?:^|\/)packages\/([^/]+)(.*)$/.exec(resolved);
    if (/(?:^|\/)node_modules\//.test(spec)) return report("private import");
    const target = scoped?.[1] ?? relative?.[1];
    if (!target || (!scoped && target === owner)) return;
    const pkg = manifests.get(target);
    if (!pkg) return report("unknown workspace import");
    if (
      scoped ? !Object.hasOwn(pkg.exports ?? {}, `.${scoped[2]}`) : relative[2] !== "/dist/index.js"
    ) {
      return report("private import");
    }
    if (!owner || target === owner) return;
    if (!(layers.get(target) < layers.get(owner))) return report("invalid DAG import");
    const dep = `@pitchfork/${target}`;
    if (
      !manifest?.dependencies?.[dep] &&
      !(match[2] === "test" && manifest?.devDependencies?.[dep])
    ) {
      report("undeclared import");
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      check(node.arguments[0]);
    if (ts.isImportTypeNode(node)) check(node.argument.literal);
    if (ts.isExternalModuleReference(node)) check(node.expression);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function checkRepo(root) {
  const files = new Map();
  for (const file of gitFiles("ls-files", "--cached")) {
    const full = path.join(root, file);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    const text = stat.isSymbolicLink() ? readlinkSync(full) : readFileSync(full, "utf8");
    files.set(file, text);
    if (personal.test(file) || personal.test(text)) fail(file, "machine-specific identifier");
  }
  const manifests = checkWorkspace(files);
  for (const [file, text] of files) {
    if (/\.[cm]?[jt]sx?$/.test(file)) checkImports(file, text, manifests);
  }
}

function run(command, args, cwd = ".") {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function checkStaged() {
  // Check both source and Biome config as staged, including partially staged files.
  const root = mkdtempSync(path.join(tmpdir(), "pitchfork-index-"));
  try {
    run("git", ["checkout-index", "--all", `--prefix=${root}/`]);
    checkRepo(root);
    const changed = gitFiles("diff", "--cached", "--name-only", "--diff-filter=ACMR");
    if (!process.exitCode && changed.length) {
      for (const command of ["lint", "format"]) {
        run(
          path.resolve(import.meta.dirname, "../node_modules/.bin/biome"),
          [command, "--no-errors-on-unmatched", ...changed.map((file) => `./${file}`)],
          root,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  run("git", ["diff", "--cached", "--check"]);
  if (process.argv.includes("--staged")) checkStaged();
  else {
    run("git", ["diff", "--check"]);
    checkRepo(".");
  }
} catch (error) {
  fail("check-repo", error.message);
}
