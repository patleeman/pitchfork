#!/usr/bin/env node
// Render packaging/homebrew/pitchfork.rb.tmpl into a Homebrew formula.
// Usage:
//   node scripts/render-homebrew-formula.mjs --version v0.1.0 \
//     --checksums SHA256SUMS.txt [--repo owner/name] [--template PATH] [--output PATH]
// Fail-closed: every required placeholder must be filled with a valid
// 64-hex SHA-256 taken from the checksums file; missing, duplicate,
// or malformed checksums abort before any output is written.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HEX64 = /^[0-9a-f]{64}$/i;
// Strict SemVer 2.0 prefixed with "v": no leading zeros, no empty dot segments,
// no newlines or whitespace.
const VERSION_RE =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_REPO = process.env.PITCHFORK_REPO || "patleeman/pitchfork";

const ARTIFACT_SPECS = [
  {
    urlKey: "URL_DARWIN_ARM64",
    shaKey: "SHA256_DARWIN_ARM64",
    filename: (tag) => `pitchfork-cli-darwin-arm64-${tag}.tar.gz`,
  },
  {
    urlKey: "URL_DARWIN_X86_64",
    shaKey: "SHA256_DARWIN_X86_64",
    filename: (tag) => `pitchfork-cli-darwin-x86_64-${tag}.tar.gz`,
  },
  {
    urlKey: "URL_LINUX_X86_64",
    shaKey: "SHA256_LINUX_X86_64",
    filename: (tag) => `pitchfork-cli-linux-x86_64-${tag}.tar.gz`,
  },
  {
    urlKey: "URL_REX_DARWIN_ARM64",
    shaKey: "SHA256_REX_DARWIN_ARM64",
    filename: (tag) => `fk-rex-aarch64-apple-darwin-${tag}.tar.gz`,
  },
  {
    urlKey: "URL_REX_DARWIN_X86_64",
    shaKey: "SHA256_REX_DARWIN_X86_64",
    filename: (tag) => `fk-rex-x86_64-apple-darwin-${tag}.tar.gz`,
  },
  {
    urlKey: "URL_REX_LINUX_X86_64",
    shaKey: "SHA256_REX_LINUX_X86_64",
    filename: (tag) => `fk-rex-x86_64-unknown-linux-gnu-${tag}.tar.gz`,
  },
];

function parseArgs(argv) {
  const args = { version: null, checksums: null, template: null, output: null, repo: null };
  const flagMap = {
    "--version": "version",
    "--checksums": "checksums",
    "--template": "template",
    "--output": "output",
    "--repo": "repo",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const key = flagMap[flag];
    if (!key) {
      throw new Error(`unknown argument: ${flag}`);
    }
    if (i + 1 >= argv.length) {
      throw new Error(`${flag} requires a value`);
    }
    args[key] = argv[++i];
  }
  return args;
}

function parseChecksums(text) {
  const sums = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})[ \t]+\*?([^\s]+)$/i.exec(line);
    if (!match) {
      throw new Error(`malformed checksum line: ${JSON.stringify(rawLine)}`);
    }
    const sha = match[1].toLowerCase();
    const name = match[2];
    if (sums.has(name)) {
      throw new Error(`duplicate checksum entry for ${name}`);
    }
    sums.set(name, sha);
  }
  return sums;
}

export function renderFormula({ version, checksumsText, template, repo = DEFAULT_REPO }) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error(`invalid --version: ${JSON.stringify(version)} (expected vX.Y.Z SemVer 2.0)`);
  }
  if (typeof repo !== "string" || !REPO_RE.test(repo)) {
    throw new Error(`invalid --repo: ${JSON.stringify(repo)} (expected owner/name)`);
  }
  const tag = version;
  const formulaVersion = version.slice(1);
  const sums = parseChecksums(checksumsText);
  const urlBase = `https://github.com/${repo}/releases/download`;
  const values = {
    VERSION: formulaVersion,
    HOMEPAGE: `https://github.com/${repo}`,
  };
  for (const spec of ARTIFACT_SPECS) {
    const filename = spec.filename(tag);
    const sha = sums.get(filename);
    if (!sha) {
      throw new Error(`missing checksum for ${filename} in checksums file`);
    }
    if (!HEX64.test(sha)) {
      throw new Error(`invalid SHA-256 for ${filename}: ${sha}`);
    }
    values[spec.shaKey] = sha;
    values[spec.urlKey] = `${urlBase}/${tag}/${filename}`;
  }
  let rendered = template;
  for (const [placeholder, value] of Object.entries(values)) {
    rendered = rendered.split(`{{${placeholder}}}`).join(value);
  }
  const leftover = rendered.match(/\{\{[^}\n]*\}\}/);
  if (leftover) {
    throw new Error(`unresolved placeholder remains: ${leftover[0]}`);
  }
  return rendered;
}

function writeAtomic(outputPath, content) {
  const resolved = path.resolve(outputPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp.${process.pid}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, resolved);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.version || !args.checksums) {
    throw new Error(
      "usage: render-homebrew-formula.mjs --version vX.Y.Z --checksums SHA256SUMS.txt [--repo owner/name] [--template PATH] [--output PATH]",
    );
  }
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const templatePath = args.template ?? path.join(root, "packaging/homebrew/pitchfork.rb.tmpl");
  const template = fs.readFileSync(templatePath, "utf8");
  const checksumsText = fs.readFileSync(args.checksums, "utf8");
  const rendered = renderFormula({
    version: args.version,
    checksumsText,
    template,
    repo: args.repo ?? DEFAULT_REPO,
  });
  if (args.output) {
    writeAtomic(args.output, rendered);
    console.log(`Wrote ${args.output}`);
  } else {
    process.stdout.write(rendered);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`render-homebrew-formula: ${error.message}`);
    process.exit(1);
  }
}
