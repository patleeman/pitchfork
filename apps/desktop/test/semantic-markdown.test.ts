import { describe, expect, it } from "vitest";
import appTsx from "../src/App.tsx?raw";
import transcriptTsx from "../src/components/Transcript.tsx?raw";
import {
  classifyTableStatusCell,
  matchTableStatusCell,
  parseMarkdownToHtml,
} from "../src/lib/markdown";
import codeHighlightCss from "../src/styles/markdown-code-highlight.css?raw";
import shellCss from "../src/styles/shell.css?raw";
import themeCss from "../src/styles/theme.css?raw";

function extractRule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  expect(idx, `missing selector ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("}", idx);
  return css.slice(idx, end + 1);
}

describe("GitHub callout block parsing and rendering", () => {
  it.each([
    ["NOTE", "note", "Note"],
    ["TIP", "tip", "Tip"],
    ["IMPORTANT", "important", "Important"],
    ["ACTION", "action", "Action"],
    ["WARNING", "warning", "Warning"],
    ["CAUTION", "caution", "Caution"],
  ] as const)(
    "renders > [!%s] callout with semantic class, attribute, and label",
    (tag, kind, label) => {
      const md = `> [!${tag}]\n> Body text with \`cmd\`.`;
      const html = parseMarkdownToHtml(md);

      expect(html).toContain(`class="md-callout md-callout-${kind}"`);
      expect(html).toContain(`data-callout="${kind}"`);
      expect(html).toContain(`<div class="md-callout-title">${label}</div>`);
      expect(html).toContain(
        '<div class="md-callout-body"><p>Body text with <code>cmd</code>.</p></div>',
      );
    },
  );

  it("handles case-insensitive tags, inline same-line text, multi-paragraph bodies, and empty bodies", () => {
    const inlineHtml = parseMarkdownToHtml("> [!tip] Run `pnpm test` first.");
    expect(inlineHtml).toContain('data-callout="tip"');
    expect(inlineHtml).toContain(
      '<div class="md-callout-body"><p>Run <code>pnpm test</code> first.</p></div>',
    );

    const actionHtml = parseMarkdownToHtml("> [!ACTION] Confirm deploy target.");
    expect(actionHtml).toContain('data-callout="action"');
    expect(actionHtml).toContain(
      '<div class="md-callout-body"><p>Confirm deploy target.</p></div>',
    );

    const multiHtml = parseMarkdownToHtml(
      "> [!WARNING]\n> First paragraph.\n>\n> Second paragraph.",
    );
    expect(multiHtml).toContain('data-callout="warning"');
    expect(multiHtml).toContain("<p>First paragraph.</p>");
    expect(multiHtml).toContain("<p>Second paragraph.</p>");

    const emptyHtml = parseMarkdownToHtml("> [!CAUTION]");
    expect(emptyHtml).toContain('data-callout="caution"');
    expect(emptyHtml).not.toContain("md-callout-body");
  });

  it("keeps regular blockquotes as plain <blockquote> without callout chrome", () => {
    const html = parseMarkdownToHtml("> Just a normal quotation.\n> Second line.");
    expect(html).toContain("<blockquote>");
    expect(html).not.toContain("md-callout");
    expect(html).not.toContain("data-callout");

    const nonTagHtml = parseMarkdownToHtml("> [!NOTE]no-space");
    expect(nonTagHtml).toContain("<blockquote>");
    expect(nonTagHtml).not.toContain("md-callout");
  });
});

describe("collapsible <details> disclosures", () => {
  it("renders inner Markdown even without a blank line after </summary>", () => {
    const md = [
      "<details><summary>Supporting **logs**</summary>",
      "- item **one**",
      "- `inline code`",
      "- [docs](https://example.com)",
      "</details>",
    ].join("\n");

    const html = parseMarkdownToHtml(md);
    expect(html).toContain('<details class="md-details">');
    expect(html).toContain(
      '<summary class="md-details-summary">Supporting <strong>logs</strong></summary>',
    );
    expect(html).toContain('<div class="md-details-body">');
    expect(html).toContain("<li>item <strong>one</strong></li>");
    expect(html).toContain("<li><code>inline code</code></li>");
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toContain("**one**");
  });

  it("preserves open attribute and leaves fenced code block examples intact", () => {
    const openHtml = parseMarkdownToHtml(
      "<details open>\n<summary>Open</summary>\nBody\n</details>",
    );
    expect(openHtml).toContain('<details class="md-details" open>');
    expect(openHtml).toContain("<p>Body</p>");

    const fenced = parseMarkdownToHtml(
      "```html\n<details><summary>Raw</summary>*literal*</details>\n```",
    );
    expect(fenced).not.toContain('class="md-details"');
    expect(fenced).toContain('<span class="hljs-name">details</span>');
    expect(fenced).toContain("*literal*");
  });
});

describe("inline diff and patch code highlighting", () => {
  it("renders semantic per-line diff classes while excluding +++ and --- headers", () => {
    const md = [
      "```diff",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,3 +1,3 @@",
      " const keep = true;",
      "-const oldVal = 1;",
      "+const newVal = 2;",
      "```",
    ].join("\n");

    const html = parseMarkdownToHtml(md);
    expect(html).toContain('class="md-code-block md-code-diff"');
    expect(html).toContain('<pre class="md-diff-pre">');
    expect(html).toContain('<span class="md-diff-line md-diff-meta">--- a/foo.ts</span>');
    expect(html).toContain('<span class="md-diff-line md-diff-meta">+++ b/foo.ts</span>');
    expect(html).toContain('<span class="md-diff-line md-diff-hunk">@@ -1,3 +1,3 @@</span>');
    expect(html).toContain('<span class="md-diff-line md-diff-ctx"> const keep = true;</span>');
    expect(html).toContain(
      '<span class="md-diff-line md-diff-remove"><span class="md-diff-sigil">-</span>const oldVal = 1;</span>',
    );
    expect(html).toContain(
      '<span class="md-diff-line md-diff-add"><span class="md-diff-sigil">+</span>const newVal = 2;</span>',
    );
  });

  it("supports patch fence language identically to diff", () => {
    const html = parseMarkdownToHtml("```patch\n+added\n-removed\n```");
    expect(html).toContain("md-diff-add");
    expect(html).toContain("md-diff-remove");
  });
});

describe("inline ::page cards", () => {
  it("renders clickable 1-line page cards with live title lookup fallback", () => {
    const md = [
      "See the spec:",
      '::page{id="pg_spec1" title="Design Spec" subtitle="Draft v2"}',
      '::page{id="pg_live2"}',
      '::page{id="pg_missing3"}',
    ].join("\n");

    const html = parseMarkdownToHtml(md, {
      resolvePageTitle: (id) => (id === "pg_live2" ? "Live Loaded Title" : undefined),
    });

    expect(html).toContain('class="md-page-card"');
    expect(html).toContain('data-page-id="pg_spec1"');
    expect(html).toContain('<span class="md-page-card-title">Design Spec</span>');
    expect(html).toContain('<span class="md-page-card-subtitle">Draft v2</span>');
    expect(html).toContain('<span class="md-page-card-open" aria-hidden="true">›</span>');

    expect(html).toContain('data-page-id="pg_live2"');
    expect(html).toContain('<span class="md-page-card-title">Live Loaded Title</span>');

    expect(html).toContain('data-page-id="pg_missing3"');
    expect(html).toContain('<span class="md-page-card-title">pg_missing3</span>');
    expect(html).not.toContain("::page{");
  });

  it("preserves ::page examples inside fenced code blocks and wires click-to-open in App.tsx", () => {
    const html = parseMarkdownToHtml('```md\n::page{id="pg_example" title="Nope"}\n```');
    expect(html).not.toContain('class="md-page-card"');
    expect(html).toContain("::page{id=");

    expect(appTsx).toContain(".md-page-card[data-page-id]");
    expect(appTsx).toContain('openArtifact("page", pageId');
  });
});

describe("table status cell semantic classification", () => {
  it("classifies exact emerald, coral, and amber status tokens", () => {
    expect(classifyTableStatusCell("PASS")).toBe("success");
    expect(classifyTableStatusCell("UP")).toBe("success");
    expect(classifyTableStatusCell("OK")).toBe("success");
    expect(classifyTableStatusCell("LIVE")).toBe("success");
    expect(classifyTableStatusCell("Migrated")).toBe("success");

    expect(classifyTableStatusCell("FAIL")).toBe("danger");
    expect(classifyTableStatusCell("FAILED")).toBe("danger");
    expect(classifyTableStatusCell("DOWN")).toBe("danger");
    expect(classifyTableStatusCell("ERROR")).toBe("danger");
    expect(classifyTableStatusCell("Off")).toBe("danger");

    expect(classifyTableStatusCell("WARN")).toBe("warning");
    expect(classifyTableStatusCell("PENDING")).toBe("warning");
    expect(classifyTableStatusCell("RATE-LIMITED")).toBe("warning");
    expect(classifyTableStatusCell("Snoozed")).toBe("warning");
  });

  it("classifies leading uppercase status tokens followed by separators or numeric codes", () => {
    expect(matchTableStatusCell("PASS (12/12)")).toEqual({
      tone: "success",
      token: "PASS",
      detail: "(12/12)",
      exact: false,
    });
    expect(matchTableStatusCell("FAIL — timeout")).toEqual({
      tone: "danger",
      token: "FAIL",
      detail: "— timeout",
      exact: false,
    });
    expect(matchTableStatusCell("WARN: high memory")).toEqual({
      tone: "warning",
      token: "WARN",
      detail: ": high memory",
      exact: false,
    });
    expect(matchTableStatusCell("OK 200")).toEqual({
      tone: "success",
      token: "OK",
      detail: "200",
      exact: false,
    });
    expect(matchTableStatusCell("RATE-LIMITED (429)")).toEqual({
      tone: "warning",
      token: "RATE-LIMITED",
      detail: "(429)",
      exact: false,
    });
  });

  it("does not falsely color normal prose cells", () => {
    const proseCells = [
      "Error handling is strict",
      "Pass the config flag to enable",
      "Off by default in prod",
      "OK we should discuss this tomorrow",
      "Pending user feedback on the layout",
      "Migrated 3 legacy tables yesterday",
      "This row mentions FAIL in prose",
      "The live server is up",
      "Update documentation",
      "Normal summary",
      "",
    ];
    for (const cell of proseCells) {
      expect(classifyTableStatusCell(cell), cell).toBeNull();
    }
  });

  it("renders status badges in GFM data cells while leaving headers and prose untagged", () => {
    const md = [
      "| Service | Status | Notes |",
      "| --- | --- | --- |",
      "| API | PASS | Error handling is strict |",
      "| Worker | FAIL — timeout | Retry scheduled |",
      "| Queue | RATE-LIMITED (429) | Backoff active |",
      "| Legacy | Migrated | Off by default |",
    ].join("\n");

    const html = parseMarkdownToHtml(md);

    expect(html).toContain("<th>Status</th>");
    expect(html).toContain(
      '<td data-status-tone="success"><span class="md-status-badge md-status-success">PASS</span></td>',
    );
    expect(html).toContain(
      '<td data-status-tone="danger"><span class="md-status-badge md-status-danger">FAIL</span> <span class="md-status-detail">— timeout</span></td>',
    );
    expect(html).toContain(
      '<td data-status-tone="warning"><span class="md-status-badge md-status-warning">RATE-LIMITED</span> <span class="md-status-detail">(429)</span></td>',
    );
    expect(html).toContain(
      '<td data-status-tone="success"><span class="md-status-badge md-status-success">Migrated</span></td>',
    );
    expect(html).toContain("<td>Error handling is strict</td>");
    expect(html).toContain("<td>Off by default</td>");
  });
});

describe("semantic links and fenced code highlighting", () => {
  it("tags file:// links and external links separately", () => {
    const html = parseMarkdownToHtml(
      "See [app.ts](file:///workspace/src/app.ts#L10) and [docs](https://example.com).",
    );
    expect(html).toContain(
      'class="md-file-link" data-file-href="file:///workspace/src/app.ts#L10"',
    );
    expect(html).toContain('href="https://example.com" class="md-ext-link"');
  });

  it("highlights fenced code blocks and emits a language badge", () => {
    const html = parseMarkdownToHtml("```ts\nconst count = 42;\n```");
    expect(html).toContain('<span class="md-code-lang">ts</span>');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("hljs-number");
  });
});

describe("restrained attention-only desktop chat styling", () => {
  it("removes colored left borders and tints from H1-H3 headings", () => {
    for (const heading of [".pf-prose h1", ".pf-prose h2", ".pf-prose h3"]) {
      const rule = extractRule(shellCss, heading);
      expect(rule).not.toContain("border-left");
      expect(rule).toContain("color: var(--heading-ink);");
    }
  });

  it("differentiates tinted action/warn/caution callouts, elevated ::page tiles, and borderless recessed <details> with zero thick colored left borders", () => {
    const calloutRule = extractRule(shellCss, ".pf-prose .md-callout");
    expect(calloutRule).not.toContain("border-left");
    expect(calloutRule).toContain("border: 1px solid var(--border);");
    expect(calloutRule).toContain("background: var(--surface-raised);");

    // Neutral informational callouts stay calm surface-raised cards
    for (const neutral of [
      ".pf-prose .md-callout-note",
      ".pf-prose .md-callout-tip",
      ".pf-prose .md-callout-important",
    ]) {
      const rule = extractRule(shellCss, neutral);
      expect(rule).not.toContain("background:");
      expect(rule).not.toContain("border-left");
    }

    // Only Action, Warning, and Caution lift as gently tinted all-around surface cards
    const actionRule = extractRule(shellCss, ".pf-prose .md-callout-action");
    expect(actionRule).toContain("--callout-color: var(--sem-info);");
    expect(actionRule).toContain("background: var(--sem-info-surface);");
    expect(actionRule).toContain("border-color: var(--sem-info-border);");
    expect(actionRule).not.toContain("border-left");

    const warningRule = extractRule(shellCss, ".pf-prose .md-callout-warning");
    expect(warningRule).toContain("--callout-color: var(--sem-warning);");
    expect(warningRule).toContain("background: var(--sem-warning-surface);");
    expect(warningRule).toContain("border-color: var(--sem-warning-border);");
    expect(warningRule).not.toContain("border-left");

    const cautionRule = extractRule(shellCss, ".pf-prose .md-callout-caution");
    expect(cautionRule).toContain("--callout-color: var(--sem-danger);");
    expect(cautionRule).toContain("background: var(--sem-danger-surface);");
    expect(cautionRule).toContain("border-color: var(--sem-danger-border);");
    expect(cautionRule).not.toContain("border-left");

    // <details> collapses to a borderless transparent inline trigger and expands softly recessed
    const detailsRule = extractRule(shellCss, ".pf-prose .md-details");
    expect(detailsRule).toContain("border: 0;");
    expect(detailsRule).toContain("background: transparent;");
    expect(detailsRule).not.toContain("border-left");
    expect(detailsRule).not.toContain("surface-raised");

    const detailsSummaryRule = extractRule(shellCss, ".pf-prose .md-details-summary");
    expect(detailsSummaryRule).toContain("display: inline-block;");
    expect(detailsSummaryRule).toContain("color: var(--subtle-foreground);");

    const detailsBodyRule = extractRule(shellCss, ".pf-prose .md-details-body");
    expect(detailsBodyRule).toContain("background: var(--surface-recessed);");
    expect(detailsBodyRule).toContain("border-left: 1px solid var(--border-seam);");
    expect(detailsBodyRule).toContain("14px");

    // ::page renders as an elevated attachment tile with a 28×28 rounded-square icon well and chevron
    const pageCardRule = extractRule(shellCss, ".pf-prose .md-page-card");
    expect(pageCardRule).toContain("border: 1px solid var(--border-hairline);");
    expect(pageCardRule).toContain("background: var(--surface-elevated);");
    expect(pageCardRule).not.toContain("border-left");

    const pageIconRule = extractRule(shellCss, ".pf-prose .md-page-card-icon");
    expect(pageIconRule).toContain("width: 1.75rem;");
    expect(pageIconRule).toContain("height: 1.75rem;");
    expect(pageIconRule).toContain("background: var(--sem-info-surface);");
    expect(pageIconRule).toContain("border: 1px solid var(--sem-info-border);");

    expect(themeCss).toContain("--surface-elevated:");
    expect(themeCss).toContain("--color-surface-elevated: var(--surface-elevated);");
    expect(themeCss).toContain("color-mix(in oklab, var(--sem-info) 10%, transparent)");
    expect(themeCss).toContain("color-mix(in oklab, var(--sem-info) 38%, transparent)");

    const quoteRule = extractRule(shellCss, ".pf-prose blockquote");
    expect(quoteRule).toContain("border-left: 1.5px solid var(--border);");
    expect(quoteRule).toContain("background: transparent;");
  });

  it("defines subtle light and dark theme diff line tints in markdown-code-highlight.css", () => {
    expect(codeHighlightCss).toContain(".bb-code-highlight .md-diff-add");
    expect(codeHighlightCss).toContain(".bb-code-highlight .md-diff-remove");
    expect(codeHighlightCss).toContain(".bb-code-highlight .md-diff-hunk");
    expect(codeHighlightCss).toContain(".dark .bb-code-highlight .md-diff-add");
    expect(codeHighlightCss).toContain(".dark .bb-code-highlight .md-diff-remove");
  });

  it("keeps inline code neutral, unifies links on one calm accent, and renders table status as dot + text", () => {
    const inlineCodeRule = extractRule(shellCss, ".pf-prose :not(pre) > code");
    expect(inlineCodeRule).toContain("background: var(--surface-recessed);");
    expect(inlineCodeRule).toContain("border: 1px solid var(--border-seam);");
    expect(inlineCodeRule).toContain("color: var(--foreground);");
    expect(inlineCodeRule).not.toContain("sem-code");

    const linkRule = extractRule(shellCss, ".pf-prose a");
    expect(linkRule).toContain("color: var(--sem-info);");

    const fileLinkRule = extractRule(shellCss, ".pf-prose a.md-file-link");
    expect(fileLinkRule).toContain("color: var(--sem-info);");
    expect(fileLinkRule).not.toContain("sem-file");
    expect(fileLinkRule).not.toContain("padding:");

    const fileHoverRule = extractRule(shellCss, ".pf-prose a.md-file-link:hover");
    expect(fileHoverRule).not.toContain("background:");

    const statusBadgeRule = extractRule(shellCss, ".pf-prose .md-status-badge");
    expect(statusBadgeRule).not.toContain("background:");
    expect(statusBadgeRule).not.toContain("border:");

    const successRule = extractRule(shellCss, ".pf-prose .md-status-success");
    expect(successRule).toContain("color: var(--sem-success);");
    expect(successRule).not.toContain("background:");

    const codeLangRule = extractRule(shellCss, ".pf-prose .md-code-lang");
    expect(codeLangRule).toContain("color: var(--subtle-foreground);");
    expect(codeLangRule).not.toContain("background:");
    expect(codeLangRule).not.toContain("border:");

    expect(themeCss).toContain("--sem-file: var(--sem-info);");
    expect(themeCss).toContain("--sem-code: var(--foreground);");
    expect(themeCss).toContain("--user-bubble-bg: var(--surface-recessed);");
    expect(themeCss).toContain("--user-bubble-border: var(--border-seam);");
  });

  it("removes 3px colored left border stripes from Transcript event cards and user bubble blue wash", () => {
    expect(transcriptTsx).not.toContain("border-l-[3px]");
    expect(transcriptTsx).not.toContain("user-bubble-bg");
    expect(transcriptTsx).not.toContain("user-bubble-border");
  });
});
