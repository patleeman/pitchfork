import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionThemePack, ExtensionThemeVariantTokens } from "@pitchfork/core";
import {
  assertNoPrototypePollution,
  ManifestError,
  resolveWithinExtensionDir,
  STRICT_SEMVER_RE,
} from "./extension-manifest.js";

export const MAX_SKILL_FILE_BYTES = 256 * 1024;
export const MAX_EXTENSION_ICONS = 64;
export const MAX_EXTENSION_ICON_BYTES = 32 * 1024;
export const MAX_EXTENSION_THEME_BYTES = 64 * 1024;
export const MIN_THEME_CONTRAST_RATIO = 4.5;

const SAFE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ICON_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HEX6_RE = /^#([0-9a-fA-F]{6})$/;
const HEX3_RE = /^#([0-9a-fA-F]{3})$/;
const OKLCH_RE =
  /^oklch\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(%)?)\s+([+-]?(?:\d+\.?\d*|\.\d+))\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:deg)?)\s*\)$/i;

const ALLOWED_SKILL_EXTENSIONS = new Set([".md", ".markdown"]);
const ALLOWED_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);
const ALLOWED_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "default",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "multipleOf",
]);

const SUSPICIOUS_SKILL_PATTERNS: readonly {
  readonly code: string;
  readonly re: RegExp;
  readonly note: string;
}[] = [
  {
    code: "prompt_override",
    re: /ignore (?:all )?previous instructions|disregard system prompt/i,
    note: "Contains prompt-override wording",
  },
  {
    code: "pipe_to_shell",
    re: /curl\s+[^|\n]+\|\s*(?:ba)?sh|wget\s+[^|\n]+\|\s*(?:ba)?sh/i,
    note: "Pipes remote download directly into shell",
  },
  {
    code: "credential_exfil",
    re: /~\/\.ssh|id_rsa|\.aws\/credentials|printenv.*curl/i,
    note: "References sensitive credential paths",
  },
];

export function vetSkillMarkdown(raw: string): string[] {
  const warnings: string[] = [];
  for (const check of SUSPICIOUS_SKILL_PATTERNS) {
    if (check.re.test(raw)) {
      warnings.push(`${check.code}: ${check.note}`);
    }
  }
  return warnings;
}

/** Reads a regular file via a single `O_NOFOLLOW` descriptor with `(dev, ino)` verification and size cap. */
export function readRegularFileNoFollow(filePath: string, maxBytes: number, label: string): Buffer {
  const expected = fs.lstatSync(filePath);
  if (expected.isSymbolicLink() || !expected.isFile()) {
    throw new ManifestError(`${label} must be a regular file (symlinks rejected)`);
  }
  const fd = fs.openSync(filePath, SAFE_READ_FLAGS);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== expected.dev || fdStat.ino !== expected.ino) {
      throw new ManifestError(`${label} changed while opening`);
    }
    if (fdStat.size > maxBytes) {
      throw new ManifestError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(Math.min(16 * 1024, Math.max(1024, maxBytes)));
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new ManifestError(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Semver comparison & host Pitchfork version
// ---------------------------------------------------------------------------

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly pre: readonly string[];
}

function parseSemver(version: string): ParsedSemver {
  if (!STRICT_SEMVER_RE.test(version)) {
    throw new ManifestError(`invalid semver version '${version}'`);
  }
  const [withoutBuild = version] = version.split("+");
  const dashIdx = withoutBuild.indexOf("-");
  const core = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const preStr = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : "";
  const [maj = "0", min = "0", pat = "0"] = core.split(".");
  return {
    major: Number(maj),
    minor: Number(min),
    patch: Number(pat),
    pre: preStr ? preStr.split(".") : [],
  };
}

/** Returns -1 if `a < b`, 0 if equal, 1 if `a > b` per SemVer 2.0.0. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

let cachedHostVersion: string | undefined;

export function getHostPitchforkVersion(): string {
  if (cachedHostVersion) return cachedHostVersion;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../..", "package.json"),
    path.resolve(here, "../..", "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (
        parsed.name === "pitchfork" &&
        typeof parsed.version === "string" &&
        STRICT_SEMVER_RE.test(parsed.version)
      ) {
        cachedHostVersion = parsed.version;
        return cachedHostVersion;
      }
    } catch {
      // check next candidate path
    }
  }
  cachedHostVersion = "0.1.0";
  return cachedHostVersion;
}

// ---------------------------------------------------------------------------
// JSON Schema subset validation for `manifest.configSchema`
// ---------------------------------------------------------------------------

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateSchemaNode(node: unknown, jsonPath: string, depth: number): void {
  if (depth > 10) {
    throw new ManifestError(`configSchema exceeds maximum nesting depth (10) at ${jsonPath}`);
  }
  if (!isPlainRecord(node)) {
    throw new ManifestError(`configSchema at ${jsonPath} must be an object`);
  }
  for (const key of Object.keys(node)) {
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      throw new ManifestError(`configSchema uses unsupported keyword '${key}' at ${jsonPath}`);
    }
  }
  if (node.type !== undefined) {
    if (typeof node.type === "string") {
      if (!ALLOWED_SCHEMA_TYPES.has(node.type)) {
        throw new ManifestError(`configSchema invalid type '${node.type}' at ${jsonPath}`);
      }
    } else if (Array.isArray(node.type)) {
      if (
        node.type.length === 0 ||
        node.type.some((t) => typeof t !== "string" || !ALLOWED_SCHEMA_TYPES.has(t))
      ) {
        throw new ManifestError(`configSchema invalid type array at ${jsonPath}`);
      }
    } else {
      throw new ManifestError(`configSchema 'type' must be string or string[] at ${jsonPath}`);
    }
  }
  if (node.properties !== undefined) {
    if (!isPlainRecord(node.properties)) {
      throw new ManifestError(`configSchema 'properties' must be an object at ${jsonPath}`);
    }
    for (const [propKey, propSchema] of Object.entries(node.properties)) {
      validateSchemaNode(propSchema, `${jsonPath}.properties.${propKey}`, depth + 1);
    }
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((r) => typeof r !== "string" || !r)) {
      throw new ManifestError(`configSchema 'required' must be a string[] at ${jsonPath}`);
    }
  }
  if (node.additionalProperties !== undefined) {
    if (typeof node.additionalProperties !== "boolean") {
      if (isPlainRecord(node.additionalProperties)) {
        validateSchemaNode(
          node.additionalProperties,
          `${jsonPath}.additionalProperties`,
          depth + 1,
        );
      } else {
        throw new ManifestError(
          `configSchema 'additionalProperties' must be boolean or schema object at ${jsonPath}`,
        );
      }
    }
  }
  if (node.items !== undefined) {
    validateSchemaNode(node.items, `${jsonPath}.items`, depth + 1);
  }
  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
    throw new ManifestError(`configSchema 'enum' must be a non-empty array at ${jsonPath}`);
  }
  for (const numKey of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
  ] as const) {
    if (
      node[numKey] !== undefined &&
      (typeof node[numKey] !== "number" || !Number.isFinite(node[numKey]))
    ) {
      throw new ManifestError(`configSchema '${numKey}' must be a finite number at ${jsonPath}`);
    }
  }
  if (typeof node.multipleOf === "number" && node.multipleOf <= 0) {
    throw new ManifestError(`configSchema 'multipleOf' must be > 0 at ${jsonPath}`);
  }
  if (
    typeof node.minimum === "number" &&
    typeof node.maximum === "number" &&
    node.minimum > node.maximum
  ) {
    throw new ManifestError(`configSchema minimum > maximum at ${jsonPath}`);
  }
  for (const lenKey of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    const val = node[lenKey];
    if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val) || val < 0)) {
      throw new ManifestError(
        `configSchema '${lenKey}' must be a non-negative integer at ${jsonPath}`,
      );
    }
  }
  if (
    typeof node.minLength === "number" &&
    typeof node.maxLength === "number" &&
    node.minLength > node.maxLength
  ) {
    throw new ManifestError(`configSchema minLength > maxLength at ${jsonPath}`);
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string") {
      throw new ManifestError(`configSchema 'pattern' must be a string at ${jsonPath}`);
    }
    try {
      // Validate regex syntax eagerly; reject malformed patterns before import().
      void new RegExp(node.pattern);
    } catch {
      throw new ManifestError(`configSchema invalid regex pattern at ${jsonPath}`);
    }
  }
}

export function validateConfigSchemaDefinition(schema: Record<string, unknown>): void {
  assertNoPrototypePollution(schema, "configSchema");
  validateSchemaNode(schema, "$", 0);
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
    default:
      return false;
  }
}

function parseDecimalToBigInt(num: number): { readonly mantissa: bigint; readonly exp: number } {
  if (num === 0) return { mantissa: 0n, exp: 0 };
  const raw = num.toString().toLowerCase();
  const [coeff = "0", expStr = "0"] = raw.split("e");
  const sign = coeff.startsWith("-") ? "-" : "";
  const unsigned = coeff.replace(/^[+-]/, "");
  const dotIdx = unsigned.indexOf(".");
  const digits = dotIdx >= 0 ? unsigned.slice(0, dotIdx) + unsigned.slice(dotIdx + 1) : unsigned;
  const fracLen = dotIdx >= 0 ? unsigned.length - dotIdx - 1 : 0;
  return {
    mantissa: BigInt(`${sign}${digits || "0"}`),
    exp: Number.parseInt(expStr, 10) - fracLen,
  };
}

/** Exact decimal-scaled BigInt remainder check (handles 0.3 % 0.1 == 0 and 1e-10 % 1 != 0). */
function isExactMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
  if (value === 0) return true;
  const v = parseDecimalToBigInt(value);
  const m = parseDecimalToBigInt(divisor);
  if (m.mantissa === 0n) return false;
  const minExp = Math.min(v.exp, m.exp);
  const vScaled = v.mantissa * 10n ** BigInt(v.exp - minExp);
  const mScaled = m.mantissa * 10n ** BigInt(m.exp - minExp);
  return vScaled % mScaled === 0n;
}

/** Canonical recursive JSON key serializer: sorts object keys and normalizes -0 to 0. */
function canonicalJsonKey(value: unknown): string {
  if (typeof value === "number") {
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonKey(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonKey(obj[k])}`).join(",")}}`;
}

export function validateConfigAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
  jsonPath = "$",
): string[] {
  const issues: string[] = [];
  try {
    assertNoPrototypePollution(value, jsonPath);
  } catch (err) {
    issues.push(err instanceof Error ? err.message : String(err));
    return issues;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((t) => matchesJsonType(value, t))) {
      issues.push(`${jsonPath}: expected type ${types.join(" | ")}`);
      return issues;
    }
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((entry) => Object.is(entry, value))) {
      issues.push(`${jsonPath}: value must be one of the declared enum options`);
    }
  }
  if ("const" in schema && !Object.is(schema.const, value)) {
    issues.push(`${jsonPath}: value must match const`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push(`${jsonPath}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push(`${jsonPath}: must be <= ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      issues.push(`${jsonPath}: must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      issues.push(`${jsonPath}: must be < ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === "number") {
      if (!isExactMultipleOf(value, schema.multipleOf)) {
        issues.push(`${jsonPath}: must be a multiple of ${schema.multipleOf}`);
      }
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push(`${jsonPath}: length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push(`${jsonPath}: length must be <= ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      issues.push(`${jsonPath}: does not match pattern '${schema.pattern}'`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push(`${jsonPath}: must have at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push(`${jsonPath}: must have at most ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i++) {
        const key = canonicalJsonKey(value[i]);
        if (seen.has(key)) {
          issues.push(`${jsonPath}[${i}]: duplicate item violates uniqueItems`);
          break;
        }
        seen.add(key);
      }
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        issues.push(...validateConfigAgainstSchema(schema.items, value[i], `${jsonPath}[${i}]`));
      }
    }
  }
  if (isPlainRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
          issues.push(`${jsonPath}.${reqKey}: required field missing`);
        }
      }
    }
    const props = isPlainRecord(schema.properties) ? schema.properties : undefined;
    for (const [k, v] of Object.entries(value)) {
      if (props && Object.hasOwn(props, k) && isPlainRecord(props[k])) {
        issues.push(
          ...validateConfigAgainstSchema(
            props[k] as Record<string, unknown>,
            v,
            `${jsonPath}.${k}`,
          ),
        );
      } else if (schema.additionalProperties === false) {
        issues.push(`${jsonPath}.${k}: unknown property`);
      } else if (isPlainRecord(schema.additionalProperties)) {
        issues.push(
          ...validateConfigAgainstSchema(schema.additionalProperties, v, `${jsonPath}.${k}`),
        );
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Bundled `skills/` validation (fail-closed, exact vetted files only)
// ---------------------------------------------------------------------------

export interface ValidatedSkillFile {
  readonly slug: string;
  readonly relPath: string;
  readonly raw: string;
  readonly sha256: string;
}

export interface ValidatedExtensionSkills {
  readonly skillFiles: readonly ValidatedSkillFile[];
}

function deriveSkillSlug(realFile: string): string {
  const base = path.basename(realFile);
  const rawName =
    base.toLowerCase() === "skill.md"
      ? path.basename(path.dirname(realFile))
      : path.basename(realFile, path.extname(realFile));
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "skill";
}

export function validateExtensionSkills(
  extensionDir: string,
  skillEntries: readonly string[],
): ValidatedExtensionSkills {
  const skillFiles: ValidatedSkillFile[] = [];
  const seenSlugs = new Set<string>();
  const realRoot = fs.realpathSync(extensionDir);

  const inspectFile = (realFile: string, relLabel: string): void => {
    const ext = path.extname(realFile).toLowerCase();
    if (!ALLOWED_SKILL_EXTENSIONS.has(ext)) {
      throw new ManifestError(`skill file must be .md or .markdown: '${relLabel}'`);
    }
    const buf = readRegularFileNoFollow(realFile, MAX_SKILL_FILE_BYTES, `skill '${relLabel}'`);
    const raw = buf.toString("utf8");
    const warnings = vetSkillMarkdown(raw);
    if (warnings.length > 0) {
      throw new ManifestError(`skill '${relLabel}' failed vetting: ${warnings.join("; ")}`);
    }
    let slug = deriveSkillSlug(realFile);
    if (seenSlugs.has(slug)) {
      const shortHash = crypto.createHash("sha256").update(relLabel).digest("hex").slice(0, 6);
      slug = `${slug.slice(0, 57)}-${shortHash}`;
    }
    seenSlugs.add(slug);
    skillFiles.push({
      slug,
      relPath: relLabel,
      raw,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    });
  };

  for (const rel of skillEntries) {
    const target = resolveWithinExtensionDir(realRoot, rel);
    const lstat = fs.lstatSync(target);
    if (lstat.isSymbolicLink()) {
      throw new ManifestError(`skill path must not be a symlink: '${rel}'`);
    }
    if (lstat.isFile()) {
      inspectFile(target, rel);
      continue;
    }
    if (lstat.isDirectory()) {
      const walk = (dir: string): void => {
        for (const entry of fs
          .readdirSync(dir, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name))) {
          const abs = path.join(dir, entry.name);
          const relItem = path.relative(realRoot, abs);
          if (entry.isSymbolicLink()) {
            throw new ManifestError(`skill directory must not contain symlinks: '${relItem}'`);
          }
          if (entry.isDirectory()) {
            walk(abs);
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (ALLOWED_SKILL_EXTENSIONS.has(ext)) {
              inspectFile(abs, relItem);
            }
          }
        }
      };
      walk(target);
      continue;
    }
    throw new ManifestError(`skill entry must be a regular file or directory: '${rel}'`);
  }

  return { skillFiles };
}

// ---------------------------------------------------------------------------
// Bundled `icons` strict allowlist XML/SVG tokenizer (reject-only)
// ---------------------------------------------------------------------------

const ALLOWED_SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "title",
  "desc",
  "defs",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "symbol",
  "use",
]);

const ALLOWED_SVG_ATTRS = new Set([
  "xmlns",
  "xmlns:xlink",
  "version",
  "id",
  "class",
  "viewbox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "stroke-opacity",
  "opacity",
  "color",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "spreadmethod",
  "clip-path",
  "clip-rule",
  "mask",
  "maskunits",
  "maskcontentunits",
  "preserveaspectratio",
  "role",
  "aria-label",
  "aria-hidden",
  "focusable",
  "href",
  "xlink:href",
  "style",
  "vector-effect",
]);

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return NAMED_XML_ENTITIES[lower] ?? m;
  });
}

function decodeCssEscapes(raw: string): string {
  return raw.replace(/\\([0-9a-f]{1,6}\s?|.)/gi, (_m, seq: string) => {
    if (/^[0-9a-f]/i.test(seq)) {
      const cp = Number.parseInt(seq.trim(), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return seq;
  });
}

function normalizeWhitespaceAndControls(input: string): string {
  let out = "";
  let prevSpace = false;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (!prevSpace && out.length > 0) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += input[i];
      prevSpace = false;
    }
  }
  return out.trim();
}

function assertSafeSvgAttrValue(attrName: string, rawValue: string, label: string): void {
  // Decode XML entities (twice to catch double-encoding) and CSS escapes before inspection.
  const xmlDecoded = decodeXmlEntities(decodeXmlEntities(rawValue));
  const normalized = normalizeWhitespaceAndControls(decodeCssEscapes(xmlDecoded));
  const compactLower = normalized.replace(/\s+/g, "").toLowerCase();

  if (
    compactLower.includes("javascript:") ||
    compactLower.includes("vbscript:") ||
    compactLower.includes("data:") ||
    compactLower.includes("expression(") ||
    compactLower.includes("@import")
  ) {
    throw new ManifestError(`icon '${label}' attribute '${attrName}' contains forbidden content`);
  }

  if (attrName === "href" || attrName === "xlink:href") {
    if (!normalized.startsWith("#") || !/^#[A-Za-z0-9_.:-]+$/.test(normalized)) {
      throw new ManifestError(
        `icon '${label}' attribute '${attrName}' must be a local fragment reference (#id)`,
      );
    }
    return;
  }

  if (attrName === "xmlns" || attrName === "xmlns:xlink") {
    const allowedNs =
      attrName === "xmlns"
        ? normalized === "http://www.w3.org/2000/svg"
        : normalized === "http://www.w3.org/1999/xlink";
    if (!allowedNs) {
      throw new ManifestError(`icon '${label}' uses disallowed namespace '${normalized}'`);
    }
    return;
  }

  // Allow url(#localId) references only; block any external url(...) in style/fill/stroke/clip-path/mask.
  const urlMatches = normalized.matchAll(/url\s*\(([^)]*)\)/gi);
  for (const m of urlMatches) {
    const inner = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (!/^#[A-Za-z0-9_.:-]+$/.test(inner)) {
      throw new ManifestError(`icon '${label}' contains disallowed url() reference '${inner}'`);
    }
  }
}

export function validateExtensionSvg(raw: string, label: string): void {
  if (raw.includes("\0")) {
    throw new ManifestError(`icon '${label}' contains NUL bytes`);
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith("<")) {
    throw new ManifestError(`icon '${label}' must be a valid SVG document`);
  }
  // Reject DOCTYPE, ENTITY, CDATA, and XML processing instructions outright (allow optional <?xml ...?> prolog only).
  if (/<!(?:doctype|entity|\[cdata\[)/i.test(trimmed)) {
    throw new ManifestError(`icon '${label}' contains forbidden XML declaration or CDATA`);
  }
  if (/<\?(?!xml\s)/i.test(trimmed)) {
    throw new ManifestError(`icon '${label}' contains forbidden XML processing instruction`);
  }

  // Strip benign XML comments and optional <?xml ...?> declaration before tokenizing.
  const cleaned = trimmed
    .replace(/^\s*<\?xml\s+[^?>]*\?>/i, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  if (cleaned.includes("<!") || cleaned.includes("<?")) {
    throw new ManifestError(`icon '${label}' contains forbidden XML construct`);
  }

  let sawRootSvg = false;
  let pos = 0;
  let openDepth = 0;
  const tagRe = /<\s*(\/?)\s*([A-Za-z_][A-Za-z0-9_.:-]*)([\s\S]*?)(\/?)\s*>/y;
  const attrRe = /\s+([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  while (pos < cleaned.length) {
    const nextLt = cleaned.indexOf("<", pos);
    if (nextLt < 0) {
      if (cleaned.slice(pos).trim().length > 0 && openDepth === 0) {
        throw new ManifestError(`icon '${label}' contains trailing content outside <svg>`);
      }
      break;
    }
    pos = nextLt;
    tagRe.lastIndex = pos;
    const match = tagRe.exec(cleaned);
    if (!match) {
      throw new ManifestError(`icon '${label}' contains malformed XML/SVG markup`);
    }
    const isClosing = match[1] === "/";
    const rawTag = match[2]!;
    const attrBlob = match[3] ?? "";
    const isSelfClosing = match[4] === "/";
    const lowerTag = rawTag.toLowerCase();

    // Reject namespace-prefixed element names (e.g. <svg:script>, <html:iframe>).
    if (lowerTag.includes(":")) {
      throw new ManifestError(
        `icon '${label}' uses disallowed namespace-prefixed element '${rawTag}'`,
      );
    }
    if (!ALLOWED_SVG_ELEMENTS.has(lowerTag)) {
      throw new ManifestError(`icon '${label}' contains disallowed SVG element '${rawTag}'`);
    }
    if (!sawRootSvg) {
      if (isClosing || lowerTag !== "svg") {
        throw new ManifestError(`icon '${label}' root element must be <svg>`);
      }
      sawRootSvg = true;
    }

    if (!isClosing) {
      let consumed = 0;
      attrRe.lastIndex = 0;
      let am = attrRe.exec(attrBlob);
      while (am !== null) {
        const attrName = am[1]!.toLowerCase();
        const attrVal = am[2] ?? am[3] ?? "";
        if (attrBlob.slice(consumed, am.index).trim().length > 0) {
          throw new ManifestError(`icon '${label}' contains malformed attribute syntax`);
        }
        consumed = attrRe.lastIndex;
        if (attrName.startsWith("on") || !ALLOWED_SVG_ATTRS.has(attrName)) {
          throw new ManifestError(`icon '${label}' contains disallowed attribute '${attrName}'`);
        }
        assertSafeSvgAttrValue(attrName, attrVal, label);
        am = attrRe.exec(attrBlob);
      }
      if (attrBlob.slice(consumed).trim().length > 0) {
        throw new ManifestError(`icon '${label}' contains unquoted or malformed attribute`);
      }
      if (!isSelfClosing) openDepth += 1;
    } else {
      openDepth -= 1;
      if (openDepth < 0) {
        throw new ManifestError(`icon '${label}' has unbalanced closing tag '</${rawTag}>'`);
      }
    }
    pos = tagRe.lastIndex;
  }

  if (!sawRootSvg || openDepth !== 0) {
    throw new ManifestError(`icon '${label}' must be a balanced <svg> document`);
  }
}

/**
 * Validates all declared SVG icons and returns immutable in-memory Buffers
 * captured via `O_NOFOLLOW` so HTTP serving never reopens mutated disk files (zero TOCTOU).
 */
export function validateExtensionIcons(
  extensionDir: string,
  icons: Readonly<Record<string, string>>,
): Map<string, Buffer> {
  const entries = Object.entries(icons);
  if (entries.length > MAX_EXTENSION_ICONS) {
    throw new ManifestError(
      `extension declares ${entries.length} icons (max ${MAX_EXTENSION_ICONS})`,
    );
  }
  const out = new Map<string, Buffer>();
  const realRoot = fs.realpathSync(extensionDir);
  for (const [name, relPath] of entries) {
    if (!ICON_NAME_RE.test(name)) {
      throw new ManifestError(`invalid icon name '${name}'`);
    }
    if (path.extname(relPath).toLowerCase() !== ".svg") {
      throw new ManifestError(`icon '${name}' must be an .svg file`);
    }
    const resolved = resolveWithinExtensionDir(realRoot, relPath);
    const buf = readRegularFileNoFollow(resolved, MAX_EXTENSION_ICON_BYTES, `icon '${name}'`);
    validateExtensionSvg(buf.toString("utf8"), name);
    out.set(name, Buffer.from(buf));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bundled `themes` JSON OKLCH/Hex validation + WCAG 4.5:1 contrast floor
// ---------------------------------------------------------------------------

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function linearToSrgb(c: number): number {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
}

function srgbToLinear(c: number): number {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function oklchToRgb(lRaw: number, c: number, hDeg: number): Rgb | null {
  if (!Number.isFinite(lRaw) || !Number.isFinite(c) || !Number.isFinite(hDeg)) return null;
  if (lRaw < 0 || lRaw > 1 || c < 0 || c > 0.5) return null;
  const hRad = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

  // Björn Ottosson OKLab -> linear sRGB matrix
  const l_ = lRaw + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = lRaw - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = lRaw - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: linearToSrgb(lr),
    g: linearToSrgb(lg),
    b: linearToSrgb(lb),
  };
}

export function parseColorToRgb(input: string): Rgb | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  const h6 = HEX6_RE.exec(s);
  if (h6) {
    const hex = h6[1]!;
    return {
      r: Number.parseInt(hex.slice(0, 2), 16) / 255,
      g: Number.parseInt(hex.slice(2, 4), 16) / 255,
      b: Number.parseInt(hex.slice(4, 6), 16) / 255,
    };
  }
  const h3 = HEX3_RE.exec(s);
  if (h3) {
    const hex = h3[1]!;
    return {
      r: Number.parseInt(hex[0]! + hex[0]!, 16) / 255,
      g: Number.parseInt(hex[1]! + hex[1]!, 16) / 255,
      b: Number.parseInt(hex[2]! + hex[2]!, 16) / 255,
    };
  }
  const ok = OKLCH_RE.exec(s);
  if (ok) {
    const lNum = Number.parseFloat(ok[1]!);
    const l = ok[2] === "%" ? lNum / 100 : lNum;
    const c = Number.parseFloat(ok[3]!);
    const h = Number.parseFloat(ok[4]!);
    return oklchToRgb(l, c, h);
  }
  return null;
}

function rgbToHex(rgb: Rgb): string {
  const toByte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(rgb.r)}${toByte(rgb.g)}${toByte(rgb.b)}`;
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);
}

export function contrastRatio(fg: string, bg: string): number {
  const fgRgb = parseColorToRgb(fg);
  const bgRgb = parseColorToRgb(bg);
  if (!fgRgb || !bgRgb) return 0;
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function normalizeThemeColor(raw: unknown, field: string, ctx: string): string {
  if (typeof raw !== "string") {
    throw new ManifestError(`${ctx}.${field}: must be an oklch(...) or #rrggbb color string`);
  }
  const rgb = parseColorToRgb(raw);
  if (!rgb) {
    throw new ManifestError(`${ctx}.${field}: invalid color '${raw}' (use oklch(...) or #rrggbb)`);
  }
  return rgbToHex(rgb);
}

function parseThemeVariantTokens(raw: unknown, ctx: string): ExtensionThemeVariantTokens {
  if (!isPlainRecord(raw)) {
    throw new ManifestError(`${ctx}: theme variant must be an object`);
  }
  const canvas = normalizeThemeColor(raw.canvas ?? raw.bg, "canvas", ctx);
  const surface = normalizeThemeColor(
    raw.surface ?? raw.sidebar ?? raw.canvas ?? raw.bg,
    "surface",
    ctx,
  );
  const ink = normalizeThemeColor(raw.ink ?? raw.text, "ink", ctx);
  const muted = normalizeThemeColor(raw.muted ?? raw.ink ?? raw.text, "muted", ctx);
  const border = normalizeThemeColor(
    raw.border ?? raw.surface ?? raw.canvas ?? raw.bg,
    "border",
    ctx,
  );
  const accent = normalizeThemeColor(raw.accent, "accent", ctx);
  const accentInk = normalizeThemeColor(raw.accentInk, "accentInk", ctx);

  // Enforce WCAG 4.5:1 contrast floor for readable text surfaces (incl. muted on raised surface).
  const checks: readonly [string, string, string, string][] = [
    ["ink", ink, "canvas", canvas],
    ["ink", ink, "surface", surface],
    ["muted", muted, "canvas", canvas],
    ["muted", muted, "surface", surface],
    ["accentInk", accentInk, "accent", accent],
  ];
  for (const [fgName, fg, bgName, bg] of checks) {
    const ratio = contrastRatio(fg, bg);
    if (ratio < MIN_THEME_CONTRAST_RATIO) {
      throw new ManifestError(
        `${ctx}: contrast ratio for ${fgName} on ${bgName} is ${ratio.toFixed(2)}:1 (requires >= ${MIN_THEME_CONTRAST_RATIO}:1)`,
      );
    }
  }

  return {
    canvas,
    surface,
    ink,
    muted,
    border,
    accent,
    accentInk,
    ...(raw.selection !== undefined
      ? { selection: normalizeThemeColor(raw.selection, "selection", ctx) }
      : {}),
    ...(raw.error !== undefined ? { error: normalizeThemeColor(raw.error, "error", ctx) } : {}),
    ...(raw.warning !== undefined
      ? { warning: normalizeThemeColor(raw.warning, "warning", ctx) }
      : {}),
    ...(raw.success !== undefined
      ? { success: normalizeThemeColor(raw.success, "success", ctx) }
      : {}),
  };
}

export function validateExtensionThemePack(
  extensionId: string,
  decl: { readonly id: string; readonly name: string; readonly tokens: string },
  rawJson: string,
): ExtensionThemePack {
  if (!THEME_ID_RE.test(decl.id)) {
    throw new ManifestError(`invalid theme id '${decl.id}'`);
  }
  if (rawJson.includes("\0")) {
    throw new ManifestError(`theme '${decl.id}' contains NUL bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ManifestError(`theme '${decl.id}' is not valid JSON`);
  }
  assertNoPrototypePollution(parsed, `themes[${decl.id}]`);
  if (!isPlainRecord(parsed)) {
    throw new ManifestError(`theme '${decl.id}' must be a JSON object`);
  }
  const variants: { light?: ExtensionThemeVariantTokens; dark?: ExtensionThemeVariantTokens } = {};
  if (isPlainRecord(parsed.variants)) {
    if (parsed.variants.light !== undefined) {
      variants.light = parseThemeVariantTokens(parsed.variants.light, `theme:${decl.id}.light`);
    }
    if (parsed.variants.dark !== undefined) {
      variants.dark = parseThemeVariantTokens(parsed.variants.dark, `theme:${decl.id}.dark`);
    }
  } else {
    const mode = parsed.mode === "light" || parsed.mode === "dark" ? parsed.mode : "dark";
    const tokenObj = isPlainRecord(parsed.tokens) ? parsed.tokens : parsed;
    variants[mode] = parseThemeVariantTokens(tokenObj, `theme:${decl.id}.${mode}`);
  }
  if (!variants.light && !variants.dark) {
    throw new ManifestError(`theme '${decl.id}' must define at least a light or dark variant`);
  }
  const rawFullId = `ext-${extensionId}-${decl.id}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const fullId =
    rawFullId.length <= 48
      ? rawFullId
      : `${rawFullId.slice(0, 41)}-${crypto.createHash("sha256").update(`${extensionId}:${decl.id}`).digest("hex").slice(0, 6)}`;
  return {
    id: decl.id,
    fullId,
    extensionId,
    name: decl.name,
    variants,
  };
}

export function validateExtensionThemes(
  extensionDir: string,
  extensionId: string,
  themes: readonly { readonly id: string; readonly name: string; readonly tokens: string }[],
): ExtensionThemePack[] {
  const realRoot = fs.realpathSync(extensionDir);
  const out: ExtensionThemePack[] = [];
  for (const decl of themes) {
    if (path.extname(decl.tokens).toLowerCase() !== ".json") {
      throw new ManifestError(`theme '${decl.id}' tokens file must be .json`);
    }
    const resolved = resolveWithinExtensionDir(realRoot, decl.tokens);
    const buf = readRegularFileNoFollow(resolved, MAX_EXTENSION_THEME_BYTES, `theme '${decl.id}'`);
    out.push(validateExtensionThemePack(extensionId, decl, buf.toString("utf8")));
  }
  return out;
}
