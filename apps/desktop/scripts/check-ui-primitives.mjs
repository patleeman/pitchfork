#!/usr/bin/env node
/**
 * Deterministic UI primitives guardrail for Pitchfork Desktop screens.
 *
 * Ensures `apps/desktop/src/tabs/` screens stay grounded on `src/ui/` primitives
 * and OKLCH design tokens from `theme.css` instead of introducing ad-hoc card soup,
 * raw color literals, left accent stripes, or inline color/border overrides.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tabsDir = path.resolve(here, "../src/tabs");

const RULES = [
  {
    id: "raw_hex_color",
    message: "Use semantic design tokens from theme.css / src/ui instead of raw hex colors",
    re: /#[0-9a-fA-F]{3,8}\b/g,
  },
  {
    id: "raw_functional_color",
    message:
      "Use semantic design tokens from theme.css / src/ui instead of rgb()/rgba()/hsl()/oklch()/oklab()/color-mix()",
    re: /\b(?:rgba?|hsla?|oklch|oklab|color-mix)\s*\(/g,
  },
  {
    id: "arbitrary_tailwind_color",
    message:
      "Avoid arbitrary Tailwind color classes like bg-[#...], bg-[rgba(...)], or text-[oklch(...)]",
    re: /\b(?:bg|text|border|ring|fill|stroke)-\[(?:#|rgba?\(|hsla?\(|oklch\(|oklab\(|color-mix\()[^\]]+\]/g,
  },
  {
    id: "raw_palette_tailwind_color",
    message: "Avoid raw Tailwind palette classes (use semantic theme tokens instead)",
    re: /\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)\b/g,
  },
  {
    id: "left_accent_stripe",
    message:
      "Avoid thick left accent border stripes (border-l-2 / border-l-3 / border-l-4 / border-l-8 / border-l-[...px])",
    re: /\bborder-l-(?:[2348]|\[\d+(?:\.\d+)?px\])\b/g,
  },
  {
    id: "inline_color_style",
    message: "Avoid inline style color/background/border/borderLeft overrides inside tab screens",
    re: /style=\{\{[^}]*\b(?:color|background|backgroundColor|borderColor|borderLeft|border)\s*:/g,
  },
  {
    id: "adhoc_card_box",
    message:
      "Use <Surface> from src/ui instead of ad-hoc rounded bordered bg-surface-raised/bg-card boxes",
    re: /\brounded(?:-\[[^\]]+\]|-(?:sm|md|lg|xl|2xl))?\s+border\s+border-[^\s"']+\s+bg-(?:surface-raised|card)\b/g,
  },
];

function collectFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(?:ts|tsx)$/.test(name)) out.push(full);
  }
  return out.sort();
}

const files = collectFiles(tabsDir);
const violations = [];

for (const file of files) {
  const rel = path.relative(path.resolve(here, ".."), file);
  const content = readFileSync(file, "utf8");
  const lines = content.split("\n");

  for (const rule of RULES) {
    if (rule.id === "inline_color_style") {
      rule.re.lastIndex = 0;
      let match = rule.re.exec(content);
      while (match !== null) {
        const lineNo = content.slice(0, match.index).split("\n").length;
        violations.push({ rel, lineNo, rule: rule.id, snippet: match[0], message: rule.message });
        match = rule.re.exec(content);
      }
      continue;
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) continue;
      rule.re.lastIndex = 0;
      let match = rule.re.exec(line);
      while (match !== null) {
        if (rule.id === "raw_hex_color") {
          const prev = line[match.index - 1] ?? "";
          if (prev === "&") {
            match = rule.re.exec(line);
            continue;
          }
        }
        if (rule.id === "adhoc_card_box") {
          const before = lines.slice(0, i + 1).join("\n");
          const openTagMatch = before.match(/<([a-zA-Z][\w.]*)(?:(?!<)[\s\S])*$/);
          const tag = openTagMatch?.[1] ?? "";
          if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button") {
            match = rule.re.exec(line);
            continue;
          }
        }
        violations.push({
          rel,
          lineNo: i + 1,
          rule: rule.id,
          snippet: match[0],
          message: rule.message,
        });
        match = rule.re.exec(line);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`UI primitive check failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  ${v.rel}:${v.lineNo} [${v.rule}] "${v.snippet}" — ${v.message}`);
  }
  process.exit(1);
}

console.log(`UI primitive check passed (${files.length} tab screen(s) scanned, 0 violations).`);
