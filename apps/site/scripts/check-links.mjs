import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const distDir = path.resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
const realDist = existsSync(distDir) ? realpathSync(distDir) : distDir;
const ALLOWED_REDIRECT_STATUSES = new Set(["301", "302", "303", "307", "308"]);

function isLexicallyInsideDist(candidatePath) {
  const resolved = path.resolve(candidatePath);
  return resolved === realDist || resolved.startsWith(realDist + path.sep);
}

function isInsideDist(candidatePath) {
  const resolved = path.resolve(candidatePath);
  if (!isLexicallyInsideDist(resolved)) return false;
  if (!existsSync(resolved)) return false;
  const realCandidate = realpathSync(resolved);
  return realCandidate === realDist || realCandidate.startsWith(realDist + path.sep);
}

function isValidRedirectSource(source) {
  if (!source?.startsWith("/") || source.startsWith("//")) return false;
  if (source.includes("?") || source.includes("#") || source.includes("\\")) return false;
  if (source.split("/").includes("..")) return false;
  const resolved = path.resolve(realDist, source.slice(1));
  if (!isLexicallyInsideDist(resolved)) return false;
  // If the source path itself exists in dist/, verify its realpath stays inside dist/.
  if (existsSync(resolved) && !isInsideDist(resolved)) return false;
  return true;
}

const redirectsFile = path.join(distDir, "_redirects");
const redirectPaths = new Set();
const redirectErrors = [];
if (existsSync(redirectsFile)) {
  if (!isInsideDist(redirectsFile)) {
    redirectErrors.push("_redirects: symlink or path escapes dist/");
  } else {
    const lines = readFileSync(redirectsFile, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const lineLabel = `_redirects:${i + 1}`;
      if (rawLine !== trimmed) {
        redirectErrors.push(`${lineLabel}: unexpected leading or trailing whitespace "${rawLine}"`);
        continue;
      }
      const parts = rawLine.split(/\s+/);
      const [source, dest, statusRaw] = parts;
      const status = statusRaw === undefined ? "302" : statusRaw;
      if (parts.length < 2 || parts.length > 3 || !isValidRedirectSource(source)) {
        redirectErrors.push(`${lineLabel}: invalid redirect rule "${rawLine}"`);
        continue;
      }
      if (!ALLOWED_REDIRECT_STATUSES.has(status)) {
        redirectErrors.push(`${lineLabel}: invalid redirect status "${statusRaw ?? ""}"`);
        continue;
      }
      let validDest = false;
      if (/^https:\/\//i.test(dest)) {
        try {
          const parsed = new URL(dest);
          validDest = parsed.protocol === "https:" && Boolean(parsed.hostname);
        } catch {
          validDest = false;
        }
      } else if (dest.startsWith("/")) {
        const target = resolveFile(path.join(distDir, "index.html"), dest);
        validDest = Boolean(target && isInsideDist(target));
      }
      if (!validDest) {
        redirectErrors.push(`${lineLabel}: invalid or missing redirect destination "${dest}"`);
        continue;
      }
      redirectPaths.add(source);
    }
  }
}

const symlinkErrors = [];

function walk(dir, out = [], visited = new Set()) {
  if (!isInsideDist(dir)) {
    symlinkErrors.push(`${path.relative(distDir, dir) || dir}: directory escapes dist/`);
    return out;
  }
  const realDir = realpathSync(dir);
  if (visited.has(realDir)) return out;
  visited.add(realDir);

  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, dirent.name);
    const lstat = lstatSync(full);
    if (lstat.isSymbolicLink() && !isInsideDist(full)) {
      symlinkErrors.push(`${path.relative(distDir, full)}: symlink escapes dist/`);
      continue;
    }
    if (!isInsideDist(full)) {
      symlinkErrors.push(`${path.relative(distDir, full)}: path escapes dist/`);
      continue;
    }
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out, visited);
    else if (dirent.name.endsWith(".html") && stat.isFile()) out.push(full);
  }
  return out;
}

const attrPattern = /(?:href|src)="([^"]*)"/g;
const idPattern = /(?<![\w-])(?:id|name)=["']([^"']+)["']/g;

function resolveFile(fromFile, url) {
  const clean = url.split("#")[0].split("?")[0];
  if (!clean) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  const base = clean.startsWith("/") ? distDir : path.dirname(fromFile);
  const target = path.resolve(base, clean.startsWith("/") ? `.${clean}` : clean);
  if (target !== realDist && !target.startsWith(realDist + path.sep)) return undefined;
  const candidates = [target, `${target}.html`, path.join(target, "index.html")];
  return candidates.find((candidate) => isInsideDist(candidate) && statSync(candidate).isFile());
}

const pages = walk(distDir);
const htmlByFile = new Map(pages.map((file) => [file, readFileSync(file, "utf8")]));
const broken = [];
let checkedLinks = 0;
let checkedFragments = 0;

for (const file of pages) {
  const html = htmlByFile.get(file);
  for (const match of html.matchAll(attrPattern)) {
    const url = match[1];
    const fragment = url.split("#")[1];
    if (!url.split("#")[0].split("?")[0]) {
      // Fragment-only link (e.g. TOC "#heading"): validate against this page.
      if (fragment) {
        checkedLinks++;
        checkedFragments++;
        if (!new Set(html.matchAll(idPattern).map((m) => m[1])).has(fragment)) {
          broken.push(
            `${path.relative(distDir, file)} -> ${url} (missing id="${fragment}" on this page)`,
          );
        }
      }
      continue;
    }
    const cleanPath = url.split("#")[0].split("?")[0];
    if (isValidRedirectSource(cleanPath) && redirectPaths.has(cleanPath)) {
      checkedLinks++;
      continue;
    }
    const target = resolveFile(file, url);
    if (target === null) continue; // external or protocol-relative
    checkedLinks++;
    if (!target) {
      broken.push(`${path.relative(distDir, file)} -> ${url} (no such file in dist/)`);
      continue;
    }
    if (fragment) {
      checkedFragments++;
      const targetHtml = htmlByFile.get(target) ?? readFileSync(target, "utf8");
      if (!new Set(targetHtml.matchAll(idPattern).map((m) => m[1])).has(fragment)) {
        broken.push(
          `${path.relative(distDir, file)} -> ${url} (missing id="${fragment}" in ${path.relative(distDir, target)})`,
        );
      }
    }
  }
}

if (symlinkErrors.length) {
  console.error(`Disallowed symlinks or escaping paths (${symlinkErrors.length}):`);
  for (const item of symlinkErrors) console.error(`  ${item}`);
  process.exitCode = 1;
} else if (redirectErrors.length) {
  console.error(`Invalid _redirects entries (${redirectErrors.length}):`);
  for (const item of redirectErrors) console.error(`  ${item}`);
  process.exitCode = 1;
} else if (checkedLinks === 0) {
  console.error("check-links: no internal links checked (extraction bug?)");
  process.exitCode = 1;
} else if (broken.length) {
  console.error(`Broken internal links (${broken.length}):`);
  for (const item of broken) console.error(`  ${item}`);
  process.exitCode = 1;
} else {
  console.log(
    `check-links: ${checkedLinks} internal links and ${checkedFragments} fragments checked, no broken links across ${pages.length} HTML files in ${distDir}`,
  );
}
