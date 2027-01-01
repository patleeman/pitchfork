import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".html")) out.push(full);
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
  const target = path.normalize(path.join(base, clean));
  const candidates = [target, `${target}.html`, path.join(target, "index.html")];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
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

if (checkedLinks === 0) {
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
