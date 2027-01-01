#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const RATCHET_DIR = "ratchets";
const DOCS_BUDGET_FILE = `${RATCHET_DIR}/docs-budget.tsv`;
const SYMBOL_RATCHET_FILE = `${RATCHET_DIR}/symbol-ratchet.tsv`;
const EXPIRES_HORIZON_DAYS = 30;
const TEST_PATH_RE = /(?:^|\/)(?:test|Tests)\/|\.test\.[jt]sx?$|Tests\.swift$/;
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const CSS_EXT_RE = /\.css$/;

const SYMBOL_RULES = new Map([
  [
    "as_any",
    {
      ext: CODE_EXT_RE,
      kind: "ast",
      fix: "use a concrete type or `unknown` with narrowing",
    },
  ],
  [
    "ts_ignore",
    {
      ext: CODE_EXT_RE,
      kind: "ast",
      fix: "fix the underlying type error instead of suppressing it",
    },
  ],
  [
    "empty_catch",
    {
      ext: CODE_EXT_RE,
      kind: "ast",
      fix: "handle, log, or explicitly annotate the ignored rejection",
    },
  ],
  [
    "empty_catch_block",
    {
      ext: CODE_EXT_RE,
      kind: "ast",
      fix: "handle, log, or preserve the caught error cause",
    },
  ],
  [
    "css_hex_color",
    {
      ext: CSS_EXT_RE,
      re: /#[0-9a-fA-F]{3,8}\b/g,
      strip: "css",
      fix: "use a semantic CSS custom property token from theme.css",
    },
  ],
]);

const USAGE = `Usage: node scripts/check-ratchets.mjs [options]

Validate Pitchfork's shrink-only TSV ratchets, doc byte budgets, and
compat/expires markers.

Options:
  --strict           Fail if any shrink-only ratchet row has slack (actual < cap)
  --tighten          Monotonically lower shrink-only ratchet caps to measured values
  --diff [base-ref]  Fail if any TSV cap increased
                     (default base: origin/main, falling back to HEAD~1)
  --head <ref>       Head Git ref for --diff (default: live working tree)
  --allow-raise      Allow intentional cap raises in --diff
                     (also enabled via RATCHET_ALLOW_RAISE=1)
  --root <dir>       Repository root (default: current working directory)
  --today YYYY-MM-DD Override UTC date used for expiry validation
  -h, --help         Show this help
`;

function cOrder(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function splitLines(text) {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseNonNegInt(raw) {
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

function isValidRelPath(p, allowWildcard = false) {
  if (allowWildcard && p === "*") return true;
  if (p.length === 0 || p.startsWith("/") || p.endsWith("/") || p.includes("\\")) return false;
  if (/[\s\0]/.test(p)) return false;
  const parts = p.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function parseDataLine(raw) {
  if (raw.includes("\0")) return { error: "contains NUL byte" };
  const trimmedStart = raw.trimStart();
  if (trimmedStart.length === 0 || trimmedStart.startsWith("#")) return { skip: true };
  // Split optional trailing "\t# comment" without breaking "#" inside data cells.
  let body = raw;
  let comment = "";
  const commentIdx = raw.indexOf("\t#");
  if (commentIdx !== -1) {
    body = raw.slice(0, commentIdx);
    comment = raw.slice(commentIdx + 1);
  }
  return { cols: body.split("\t"), comment };
}

export function parseDocsBudget(text) {
  const rows = [];
  const errors = [];
  const seen = new Set();
  let prevKey = null;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const parsed = parseDataLine(lines[i]);
    if (parsed.skip) continue;
    if (parsed.error) {
      errors.push(`${DOCS_BUDGET_FILE}:${lineNum}: ${parsed.error}`);
      continue;
    }
    if (parsed.cols.length !== 2) {
      errors.push(
        `${DOCS_BUDGET_FILE}:${lineNum}: expected 2 tab-separated columns (path, cap), got ${parsed.cols.length}`,
      );
      continue;
    }
    const [file, capRaw] = parsed.cols;
    if (!isValidRelPath(file)) {
      errors.push(`${DOCS_BUDGET_FILE}:${lineNum}: invalid path '${file}'`);
      continue;
    }
    const cap = parseNonNegInt(capRaw);
    if (cap === null) {
      errors.push(
        `${DOCS_BUDGET_FILE}:${lineNum}: cap must be a non-negative integer, got '${capRaw}'`,
      );
      continue;
    }
    if (seen.has(file)) {
      errors.push(`${DOCS_BUDGET_FILE}:${lineNum}: duplicate entry '${file}'`);
      continue;
    }
    if (prevKey !== null && cOrder(file, prevKey) < 0) {
      errors.push(
        `${DOCS_BUDGET_FILE}:${lineNum}: out of LC_ALL=C sort order ('${file}' after '${prevKey}')`,
      );
    }
    seen.add(file);
    prevKey = file;
    rows.push({ file, cap, comment: parsed.comment, lineNum });
  }
  return { rows, errors };
}

export function parseSymbolRatchet(text) {
  const rows = [];
  const errors = [];
  const seen = new Set();
  let prevKey = null;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const parsed = parseDataLine(lines[i]);
    if (parsed.skip) continue;
    if (parsed.error) {
      errors.push(`${SYMBOL_RATCHET_FILE}:${lineNum}: ${parsed.error}`);
      continue;
    }
    if (parsed.cols.length !== 3) {
      errors.push(
        `${SYMBOL_RATCHET_FILE}:${lineNum}: expected 3 tab-separated columns (symbol, dir, cap), got ${parsed.cols.length}`,
      );
      continue;
    }
    const [symbol, dir, capRaw] = parsed.cols;
    if (!/^[A-Za-z0-9_.-]+$/.test(symbol) || symbol.startsWith(".") || symbol.endsWith(".")) {
      errors.push(`${SYMBOL_RATCHET_FILE}:${lineNum}: invalid symbol '${symbol}'`);
      continue;
    }
    if (!isValidRelPath(dir)) {
      errors.push(`${SYMBOL_RATCHET_FILE}:${lineNum}: invalid path '${dir}'`);
      continue;
    }
    const cap = parseNonNegInt(capRaw);
    if (cap === null) {
      errors.push(
        `${SYMBOL_RATCHET_FILE}:${lineNum}: cap must be a non-negative integer, got '${capRaw}'`,
      );
      continue;
    }
    const sortKey = `${symbol}\t${dir}`;
    if (seen.has(sortKey)) {
      errors.push(`${SYMBOL_RATCHET_FILE}:${lineNum}: duplicate entry (${symbol}, ${dir})`);
      continue;
    }
    if (prevKey !== null && cOrder(sortKey, prevKey) < 0) {
      errors.push(
        `${SYMBOL_RATCHET_FILE}:${lineNum}: out of LC_ALL=C sort order ('${sortKey}' after '${prevKey}')`,
      );
    }
    seen.add(sortKey);
    prevKey = sortKey;
    rows.push({ symbol, dir, cap, comment: parsed.comment, lineNum });
  }
  return { rows, errors };
}

function stripCssComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    if (source[i] === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    out += source[i];
    i += 1;
  }
  return out;
}

function analyzeCodeFile(ts, filePath, text) {
  const counts = {
    as_any: 0,
    ts_ignore: 0,
    empty_catch: 0,
    empty_catch_block: 0,
  };
  const isJsx = /\.[jt]sx$/.test(filePath);
  const sf = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    false,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  function visit(node) {
    if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      counts.as_any += 1;
    }
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      counts.empty_catch_block += 1;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "catch" &&
      node.arguments.length === 1 &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0])) &&
      ts.isBlock(node.arguments[0].body) &&
      node.arguments[0].body.statements.length === 0
    ) {
      counts.empty_catch += 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  // Match @ts-ignore / @ts-expect-error only inside comment trivia (not string literals).
  if (text.includes("@ts-")) {
    const seenComments = new Set();
    const checkRanges = (ranges) => {
      if (!ranges) return;
      for (const range of ranges) {
        if (seenComments.has(range.pos)) continue;
        seenComments.add(range.pos);
        const raw = text.slice(range.pos, range.end);
        const hits = raw.match(/@ts-(?:ignore|expect-error)\b/g);
        if (hits) counts.ts_ignore += hits.length;
      }
    };
    const scanTrivia = (node) => {
      checkRanges(ts.getLeadingCommentRanges(text, node.pos));
      checkRanges(ts.getTrailingCommentRanges(text, node.end));
      ts.forEachChild(node, scanTrivia);
    };
    scanTrivia(sf);
  }
  return counts;
}

function countRuleMatches(text, rule) {
  const haystack = rule.strip === "css" ? stripCssComments(text) : text;
  const re = new RegExp(rule.re.source, rule.re.flags);
  const matches = haystack.match(re);
  return matches ? matches.length : 0;
}

function matchesTarget(filePath, target) {
  return filePath === target || filePath.startsWith(`${target}/`);
}

function parseYmd(raw) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return Math.floor(ms / 86_400_000);
}

function formatDay(dayNum) {
  return new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
}

function lineExpiresIssues(line, today, todayDay, maxDateStr) {
  const issues = [];
  const re = /(?:^|[^A-Za-z0-9_])(compat:[ \t]*)?expires:[ \t]*(\S+)/g;
  let match = re.exec(line);
  while (match !== null) {
    const isCompat = Boolean(match[1]);
    const tokenRaw = match[2];
    const token = tokenRaw.replace(/[),.;:`'"]+$/, "");
    if (!/^\d/.test(token)) {
      match = re.exec(line);
      continue;
    }
    const looksDated = isCompat || token.includes("-");
    if (!looksDated) {
      match = re.exec(line);
      continue;
    }
    const day = parseYmd(token);
    if (day === null) {
      issues.push(`(invalid expires date '${token}', expected YYYY-MM-DD)`);
    } else if (day < todayDay) {
      issues.push(`(expired < ${today})`);
    } else if (day > todayDay + EXPIRES_HORIZON_DAYS) {
      issues.push(`(exceeds ${EXPIRES_HORIZON_DAYS}-day horizon > ${maxDateStr})`);
    }
    match = re.exec(line);
  }
  return issues;
}

function lineMissingDebtRef(line) {
  if (!/(?:^|[^A-Za-z0-9_])compat:[ \t]*expires:[ \t]*\d/.test(line)) return false;
  return !/(?:^|[^A-Za-z0-9_])#[1-9][0-9]*\b/.test(line);
}

function gitRun(root, args, allowFail = false) {
  try {
    return {
      code: 0,
      stdout: execFileSync("git", ["--no-replace-objects", ...args], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    };
  } catch (err) {
    if (allowFail && typeof err.status === "number") {
      return {
        code: err.status,
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? ""),
      };
    }
    throw new Error(`git ${args.join(" ")} failed: ${String(err.stderr ?? err.message).trim()}`);
  }
}

function listRepoFiles(root) {
  const res = gitRun(root, [
    "-c",
    "core.quotepath=false",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const seen = new Set();
  for (const rel of res.stdout.split("\0")) {
    if (rel) seen.add(rel);
  }
  return [...seen].sort(cOrder);
}

function readTextIfRegular(fullPath) {
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  const buf = readFileSync(fullPath);
  if (buf.includes(0)) return null;
  return buf.toString("utf8");
}

function readRatchetText(fullPath) {
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { error: "not a regular file" };
  const buf = readFileSync(fullPath);
  if (buf.includes(0)) return { error: "contains NUL byte" };
  return { text: buf.toString("utf8") };
}

function formatTsvHeader(text) {
  const header = [];
  for (const line of splitLines(text)) {
    if (line.trimStart().startsWith("#") || line.trim().length === 0) header.push(line);
    else break;
  }
  return header;
}

function writeTightenedSymbolRatchet(fullPath, originalText, rows, counts) {
  const header = formatTsvHeader(originalText);
  const out = [...header];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const nextCap = Math.min(r.cap, counts[i]);
    const suffix = r.comment ? `\t${r.comment}` : "";
    out.push(`${r.symbol}\t${r.dir}\t${nextCap}${suffix}`);
  }
  writeFileSync(fullPath, `${out.join("\n")}\n`, "utf8");
}

function readGitBlob(root, ref, relPath) {
  const res = gitRun(root, ["cat-file", "-e", `${ref}:${relPath}`], true);
  if (res.code !== 0) return null;
  return gitRun(root, ["show", `${ref}:${relPath}`]).stdout;
}

function resolveDefaultBaseRef(root) {
  for (const candidate of ["origin/main", "HEAD~1"]) {
    const res = gitRun(root, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], true);
    if (res.code === 0 && res.stdout.trim().length > 0) return candidate;
  }
  return null;
}

function rowKey(specName, row) {
  if (specName === SYMBOL_RATCHET_FILE) return `${row.symbol}\t${row.dir}`;
  return row.file;
}

function compareRatchetMaps(specName, baseText, headText) {
  const parsers = {
    [DOCS_BUDGET_FILE]: parseDocsBudget,
    [SYMBOL_RATCHET_FILE]: parseSymbolRatchet,
  };
  const parse = parsers[specName];
  const violations = [];
  const changes = [];
  if (baseText === null) return { violations, changes };
  if (headText === null) {
    violations.push(`${specName}: ratchet file was deleted`);
    return { violations, changes };
  }
  const baseParsed = parse(baseText);
  const headParsed = parse(headText);
  if (headParsed.errors.length > 0) {
    for (const err of headParsed.errors) violations.push(err);
    return { violations, changes };
  }
  const headMap = new Map();
  for (const r of headParsed.rows) headMap.set(rowKey(specName, r), r);

  for (const br of baseParsed.rows) {
    const key = rowKey(specName, br);
    const label = specName === SYMBOL_RATCHET_FILE ? `${br.symbol}\t${br.dir}` : br.file;
    const hr = headMap.get(key);
    if (!hr) {
      changes.push(`${specName}: removed entry (${label}, was ${br.cap})`);
      continue;
    }
    if (hr.cap > br.cap) {
      violations.push(
        `${specName}: cap raised (${label}: ${br.cap} -> ${hr.cap}, +${hr.cap - br.cap})`,
      );
    } else if (hr.cap < br.cap) {
      changes.push(`${specName}: cap lowered (${label}: ${br.cap} -> ${hr.cap})`);
    }
  }
  return { violations, changes };
}

function runDiffCheck(root, baseRefArg, headRef, allowRaise) {
  const baseRef = baseRefArg ?? resolveDefaultBaseRef(root);
  if (!baseRef) {
    console.error("ratchets: could not resolve a default base ref (origin/main or HEAD~1)");
    return 2;
  }
  const verify = gitRun(root, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], true);
  if (verify.code !== 0) {
    console.error(`ratchets: base ref '${baseRef}' is not a valid commit`);
    return 2;
  }
  const baseSha = verify.stdout.trim();
  const baseShort = baseSha.slice(0, 10);

  if (headRef) {
    const verifyHead = gitRun(
      root,
      ["rev-parse", "--verify", "--quiet", `${headRef}^{commit}`],
      true,
    );
    if (verifyHead.code !== 0) {
      console.error(`ratchets: head ref '${headRef}' is not a valid commit`);
      return 2;
    }
  }

  const violations = [];
  const changes = [];
  for (const specName of [DOCS_BUDGET_FILE, SYMBOL_RATCHET_FILE]) {
    const baseText = readGitBlob(root, baseSha, specName);
    const headText = headRef
      ? readGitBlob(root, headRef, specName)
      : readTextIfRegular(path.join(root, specName));
    const res = compareRatchetMaps(specName, baseText, headText);
    violations.push(...res.violations);
    changes.push(...res.changes);
  }

  // Check newly added compat: expires: lines for a #N debt reference.
  const diffArgs = [
    "-c",
    "core.quotepath=false",
    "diff",
    "--unified=0",
    "--no-ext-diff",
    "-G",
    "expires:",
    baseSha,
  ];
  if (headRef) diffArgs.push(headRef);
  diffArgs.push("--", ".");
  const diffRes = gitRun(root, diffArgs);
  const debtViolations = [];
  let curFile = "";
  let inHeader = false;
  for (const line of splitLines(diffRes.stdout)) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      curFile = "";
      continue;
    }
    if (inHeader) {
      if (line.startsWith("+++ b/")) curFile = line.slice(6);
      else if (line.startsWith("@@ ")) inHeader = false;
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const added = line.slice(1);
      if (lineMissingDebtRef(added)) {
        debtViolations.push(`${curFile}: ${added.trim()}`);
      }
    }
  }

  let failed = 0;
  if (violations.length > 0) {
    if (allowRaise) {
      console.log(
        `warn ratchet-diff override enabled (${violations.length} relaxed entry(s) vs ${baseShort})`,
      );
      for (const v of violations) console.log(`  ${v}`);
    } else {
      failed += 1;
      console.error(
        `\nFAIL ratchet-diff regression (${violations.length} violation(s) vs ${baseShort})`,
      );
      for (const v of violations) console.error(`  ${v}`);
      console.error(
        "  fix: lower the metric instead of raising caps (override only when intentional with RATCHET_ALLOW_RAISE=1 or --allow-raise)",
      );
    }
  } else {
    console.log(`ok   ratchet-diff TSV caps monotonic vs ${baseShort}`);
  }

  if (debtViolations.length > 0) {
    failed += 1;
    console.error(
      `\nFAIL new compat: expires tag(s) missing issue #N reference (${debtViolations.length} line(s) vs ${baseShort})`,
    );
    for (const v of debtViolations) console.error(`  ${v}`);
    console.error(
      "  fix: add an issue reference (#N) on the same line as compat: expires: YYYY-MM-DD",
    );
  } else {
    console.log(`ok   new compat: expires tags carry a debt reference vs ${baseShort}`);
  }

  if (changes.length > 0) {
    console.log(`info ratchet-diff reductions (${changes.length}):`);
    for (const c of changes) console.log(`  ${c}`);
  }

  return failed > 0 ? 1 : 0;
}

async function runChecks(root, options) {
  const { strict, tighten, today } = options;
  const todayDay = parseYmd(today);
  if (todayDay === null) {
    console.error(`ratchets: invalid --today date '${today}' (expected YYYY-MM-DD)`);
    return 2;
  }
  const maxDateStr = formatDay(todayDay + EXPIRES_HORIZON_DAYS);

  const files = listRepoFiles(root);
  const failures = [];
  const warnings = [];
  let tightened = 0;

  // 1. Docs byte budgets
  const docsPath = path.join(root, DOCS_BUDGET_FILE);
  if (existsSync(docsPath)) {
    const docsRead = readRatchetText(docsPath);
    if (docsRead.error) {
      const msg = `${DOCS_BUDGET_FILE}: ${docsRead.error}`;
      console.error(`\nFAIL docs byte budgets invalid`);
      console.error(`  ${msg}`);
      failures.push(msg);
    } else {
      const parsed = parseDocsBudget(docsRead.text);
      if (parsed.errors.length > 0) {
        console.error(`\nFAIL docs byte budgets invalid (${parsed.errors.length} issue(s))`);
        for (const e of parsed.errors) console.error(`  ${e}`);
        failures.push(...parsed.errors);
      } else {
        const docBreaches = [];
        for (const r of parsed.rows) {
          const full = path.join(root, r.file);
          const st = lstatSync(full, { throwIfNoEntry: false });
          if (!st?.isFile()) {
            docBreaches.push(`${r.file}: missing file (cap ${r.cap} bytes)`);
            continue;
          }
          const size = st.size;
          if (size > r.cap) {
            docBreaches.push(`${r.file}: ${size} bytes (cap ${r.cap}, +${size - r.cap})`);
          }
        }
        if (docBreaches.length > 0) {
          console.error(`\nFAIL docs byte budgets (${docBreaches.length} violation(s))`);
          for (const b of docBreaches) console.error(`  ${b}`);
          console.error(
            `  fix: trim prose or link to source; raise ${DOCS_BUDGET_FILE} only when covering a new subject`,
          );
          failures.push(...docBreaches);
        } else {
          console.log(`ok   docs byte budgets (${parsed.rows.length} entries)`);
        }
      }
    }
  } else {
    console.log(`ok   docs byte budgets (0 entries, ${DOCS_BUDGET_FILE} absent)`);
  }

  // 2. Symbol ratchets
  const symPath = path.join(root, SYMBOL_RATCHET_FILE);
  if (existsSync(symPath)) {
    const symRead = readRatchetText(symPath);
    if (symRead.error) {
      const msg = `${SYMBOL_RATCHET_FILE}: ${symRead.error}`;
      console.error(`\nFAIL symbol ratchet invalid`);
      console.error(`  ${msg}`);
      failures.push(msg);
    } else {
      const symText = symRead.text;
      const parsed = parseSymbolRatchet(symText);
      if (parsed.errors.length > 0) {
        console.error(`\nFAIL symbol ratchet invalid (${parsed.errors.length} issue(s))`);
        for (const e of parsed.errors) console.error(`  ${e}`);
        failures.push(...parsed.errors);
      } else {
        const counts = new Array(parsed.rows.length).fill(0);
        const unknownSymbols = [];
        const validIndices = [];
        for (let i = 0; i < parsed.rows.length; i += 1) {
          const rule = SYMBOL_RULES.get(parsed.rows[i].symbol);
          if (!rule)
            unknownSymbols.push(
              `${SYMBOL_RATCHET_FILE}:${parsed.rows[i].lineNum}: unknown symbol rule '${parsed.rows[i].symbol}'`,
            );
          else validIndices.push(i);
        }
        if (unknownSymbols.length > 0) {
          console.error(`\nFAIL symbol ratchet invalid (${unknownSymbols.length} unknown rule(s))`);
          for (const u of unknownSymbols) console.error(`  ${u}`);
          failures.push(...unknownSymbols);
        } else {
          const needsTs = validIndices.some(
            (i) => SYMBOL_RULES.get(parsed.rows[i].symbol).kind === "ast",
          );
          const tsMod = needsTs ? (await import("typescript")).default : null;
          // Cache raw file contents and AST counts across overlapping directory rules.
          const fileCache = new Map();
          const astCache = new Map();
          for (const rel of files) {
            if (TEST_PATH_RE.test(rel)) continue;
            if (!CODE_EXT_RE.test(rel) && !CSS_EXT_RE.test(rel)) continue;
            const matched = [];
            for (const idx of validIndices) {
              const r = parsed.rows[idx];
              const rule = SYMBOL_RULES.get(r.symbol);
              if (rule.ext.test(rel) && matchesTarget(rel, r.dir)) matched.push(idx);
            }
            if (matched.length === 0) continue;
            let text = fileCache.get(rel);
            if (text === undefined) {
              text = readTextIfRegular(path.join(root, rel));
              fileCache.set(rel, text);
            }
            if (text === null) continue;
            for (const idx of matched) {
              const r = parsed.rows[idx];
              const rule = SYMBOL_RULES.get(r.symbol);
              if (rule.kind === "ast") {
                let astCounts = astCache.get(rel);
                if (astCounts === undefined) {
                  astCounts = analyzeCodeFile(tsMod, rel, text);
                  astCache.set(rel, astCounts);
                }
                counts[idx] += astCounts[r.symbol];
              } else {
                counts[idx] += countRuleMatches(text, rule);
              }
            }
          }

          const symBreaches = [];
          const symSlack = [];
          for (let i = 0; i < parsed.rows.length; i += 1) {
            const r = parsed.rows[i];
            const c = counts[i];
            if (c > r.cap) {
              symBreaches.push(`${r.symbol}\t${r.dir}: ${c} (cap ${r.cap}, +${c - r.cap})`);
            } else if (c < r.cap) {
              symSlack.push(`${r.symbol}\t${r.dir}: ${c} (cap ${r.cap} -> lower to ${c})`);
            }
          }
          if (symBreaches.length > 0) {
            console.error(`\nFAIL symbol ratchet regression (${symBreaches.length} violation(s))`);
            for (const b of symBreaches) console.error(`  ${b}`);
            console.error(`  fix: remove the new occurrences; do not raise ${SYMBOL_RATCHET_FILE}`);
            failures.push(...symBreaches);
          } else {
            console.log(`ok   symbol ratchet (${parsed.rows.length} entries)`);
          }
          if (symSlack.length > 0) {
            if (tighten) {
              writeTightenedSymbolRatchet(symPath, symText, parsed.rows, counts);
              tightened += symSlack.length;
              console.log(`ok   tightened ${SYMBOL_RATCHET_FILE} (${symSlack.length} row(s))`);
            } else {
              const tag = strict ? "FAIL" : "warn";
              const out = strict ? console.error : console.log;
              out(`\n${tag} stale symbol ratchet (${symSlack.length} entry(s))`);
              for (const s of symSlack) out(`  ${s}`);
              out(`  fix: run pnpm ratchets:tighten to lower ${SYMBOL_RATCHET_FILE}`);
              if (strict) failures.push(...symSlack);
              else warnings.push(...symSlack);
            }
          }
        }
      }
    }
  } else {
    console.log(`ok   symbol ratchet (0 entries, ${SYMBOL_RATCHET_FILE} absent)`);
  }

  // 3. Temporary expiry tags (compat: expires: YYYY-MM-DD and dated expires: YYYY-MM-DD)
  const expiryBad = [];
  for (const rel of files) {
    const text = readTextIfRegular(path.join(root, rel));
    if (text === null || !text.includes("expires:")) continue;
    const lines = splitLines(text);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes("expires:")) continue;
      for (const reason of lineExpiresIssues(lines[i], today, todayDay, maxDateStr)) {
        expiryBad.push(`${rel}:${i + 1}: ${lines[i].trim()} ${reason}`);
      }
    }
  }
  if (expiryBad.length > 0) {
    console.error(
      `\nFAIL invalid, expired, or >${EXPIRES_HORIZON_DAYS}d expiry tag(s) (${expiryBad.length})`,
    );
    for (const b of expiryBad) console.error(`  ${b}`);
    console.error(
      `  fix: use a real calendar date YYYY-MM-DD between ${today} and ${maxDateStr}, or delete the temporary workaround`,
    );
    failures.push(...expiryBad);
  } else {
    console.log(
      `ok   temporary expiry tags valid and within ${EXPIRES_HORIZON_DAYS}d (${today}..${maxDateStr})`,
    );
  }

  if (failures.length > 0) {
    console.error(
      `\ncheck-ratchets: ${failures.length} failure(s)${warnings.length ? `, ${warnings.length} warning(s)` : ""}`,
    );
    return 1;
  }
  if (tighten && tightened > 0) {
    console.log(`\ncheck-ratchets: tightened ${tightened} ratchet row(s)`);
  }
  return 0;
}

function parseArgs(argv) {
  const opts = {
    help: false,
    strict: false,
    tighten: false,
    diff: false,
    baseRef: null,
    headRef: null,
    allowRaise: process.env.RATCHET_ALLOW_RAISE === "1",
    root: process.cwd(),
    today: new Date().toISOString().slice(0, 10),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--tighten") {
      opts.tighten = true;
    } else if (arg === "--allow-raise") {
      opts.allowRaise = true;
    } else if (arg === "--diff") {
      opts.diff = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        opts.baseRef = argv[i + 1];
        i += 1;
      }
    } else if (arg === "--head") {
      if (i + 1 >= argv.length) return { error: "--head requires a Git ref" };
      opts.headRef = argv[i + 1];
      i += 1;
    } else if (arg === "--root") {
      if (i + 1 >= argv.length) return { error: "--root requires a directory" };
      opts.root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--today") {
      if (i + 1 >= argv.length) return { error: "--today requires YYYY-MM-DD" };
      opts.today = argv[i + 1];
      i += 1;
    } else {
      return { error: `unknown option '${arg}'` };
    }
  }
  if (opts.diff && opts.tighten) {
    return { error: "--diff and --tighten cannot be combined" };
  }
  return { opts };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`ratchets: ${parsed.error}\n`);
    console.error(USAGE);
    process.exit(2);
  }
  const { opts } = parsed;
  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  try {
    const code = opts.diff
      ? runDiffCheck(opts.root, opts.baseRef, opts.headRef, opts.allowRaise)
      : await runChecks(opts.root, opts);
    process.exit(code);
  } catch (err) {
    console.error(`ratchets: ${err.message}`);
    process.exit(2);
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) void main();
