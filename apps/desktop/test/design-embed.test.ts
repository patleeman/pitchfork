import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import indexHtml from "../index.html?raw";
import {
  clearDesignEmbedCache,
  computeEmbedFrameLayout,
  computeEmbedModalLayout,
  DesignEmbedCard,
  HtmlEmbedCard,
  StreamingHtmlEmbedPlaceholder,
  seedDesignEmbedCache,
} from "../src/components/DesignEmbedCard";
import {
  parseDesignDirectiveLine,
  SANDBOX_HTML_CSP,
  stripTrailingIncompleteDesignDirective,
  wrapSandboxedHtmlEmbed,
} from "../src/lib/design-directive";
import {
  computeDesignScreenPositions,
  DESIGN_LAYOUT_ORIGIN_X,
  DESIGN_LAYOUT_ORIGIN_Y,
  DESIGN_ROUND_GAP_Y,
  DESIGN_SCREEN_GAP_X,
  DESIGN_SCREEN_HEADER_HEIGHT,
} from "../src/lib/design-layout";
import { splitRichEmbedSegments, stripInlineCodeSpans } from "../src/lib/embed-segments";
import { cleanAssistantStreamingText } from "../src/lib/next-directive";
import shellCss from "../src/styles/shell.css?raw";
import tauriConfRaw from "../src-tauri/tauri.conf.json?raw";

function extractRule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  expect(idx, `missing selector ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("}", idx);
  return css.slice(idx, end + 1);
}

beforeEach(() => {
  clearDesignEmbedCache();
});

describe("desktop design directive mirror & CSP wrapper", () => {
  it("parses attributes, clamps height, and strips incomplete trailing syntax", () => {
    expect(
      parseDesignDirectiveLine('::design{id="dsn_abc" screen="scr_1" title="Card" height="900"}'),
    ).toEqual({
      id: "dsn_abc",
      screen: "scr_1",
      title: "Card",
      height: 720,
    });

    expect(stripTrailingIncompleteDesignDirective('Hi\n::design{id="dsn_half')).toBe("Hi");
    expect(cleanAssistantStreamingText('Hi\n::design{id="dsn_half')).toBe("Hi");
  });

  it("injects strict CSP and strips existing CSP and <base> tags", () => {
    const html =
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://bad.test/"></head><body>Ok</body></html>';
    const wrapped = wrapSandboxedHtmlEmbed(html);
    expect(wrapped).toContain(SANDBOX_HTML_CSP);
    expect(wrapped).not.toContain("default-src *");
    expect(wrapped).not.toContain("bad.test");
  });
});

describe("splitRichEmbedSegments", () => {
  it("splits standalone ::design directives and html-embed / html-preview fences", () => {
    const md = [
      "Intro text.",
      '::design{id="dsn_1" screen="scr_main" title="Main Screen"}',
      "",
      "```html-embed",
      "<button>Go</button>",
      "```",
      "",
      "```html-preview",
      "<div>Alt</div>",
      "```",
      "",
      "```html",
      "<div>Normal code block stays markdown</div>",
      "```",
    ].join("\n");

    const segments = splitRichEmbedSegments(md);
    expect(segments).toEqual([
      { kind: "markdown", text: "Intro text." },
      {
        kind: "design",
        directive: { id: "dsn_1", screen: "scr_main", title: "Main Screen" },
      },
      { kind: "html-embed", code: "<button>Go</button>", lang: "html-embed" },
      { kind: "html-embed", code: "<div>Alt</div>", lang: "html-preview" },
      {
        kind: "markdown",
        text: "```html\n<div>Normal code block stays markdown</div>\n```",
      },
    ]);
  });

  it("emits streaming placeholder for unclosed html-embed fence while streaming", () => {
    const md = "Previewing:\n```html-embed\n<div>partial";
    expect(splitRichEmbedSegments(md, { streaming: true })).toEqual([
      { kind: "markdown", text: "Previewing:" },
      { kind: "html-embed-streaming", lang: "html-embed" },
    ]);

    expect(splitRichEmbedSegments(md, { streaming: false })).toEqual([
      { kind: "markdown", text: "Previewing:" },
      { kind: "html-embed", code: "<div>partial", lang: "html-embed" },
    ]);
  });

  it("ignores inline backtick </details> when keeping <details> blocks intact", () => {
    expect(stripInlineCodeSpans("Talk about `</details>` and `` `</details>` ``.")).toBe(
      "Talk about  and .",
    );

    const md = [
      "<details><summary>Notes</summary>",
      "Explained `</details>` inside.",
      '::design{id="dsn_inside"}',
      "</details>",
      '::design{id="dsn_outside" title="Outside"}',
    ].join("\n");

    const segments = splitRichEmbedSegments(md);
    expect(segments.length).toBe(2);
    expect(segments[0]?.kind).toBe("markdown");
    expect(segments[1]).toEqual({
      kind: "design",
      directive: { id: "dsn_outside", title: "Outside" },
    });
  });
});

describe("embed card components & visual rules", () => {
  it("renders DesignEmbedCard with strict sandbox='allow-scripts' and no allow-same-origin", () => {
    seedDesignEmbedCache("dsn_live1", "scr_hero", "<h1>Live</h1>", "rev_1", {
      title: "Hero Mock",
      screenId: "scr_hero",
      screenTitle: "Hero",
      htmlRev: "rev_1",
    });

    const markup = renderToStaticMarkup(
      createElement(DesignEmbedCard, {
        directive: { id: "dsn_live1", screen: "scr_hero", title: "Hero Mock" },
      }),
    );

    expect(markup).toContain('sandbox="allow-scripts"');
    expect(markup).not.toContain("allow-same-origin");
    expect(markup).toContain('referrerPolicy="no-referrer"');
    expect(markup).toContain("Hero Mock");
    expect(markup).toContain("Hero");
    expect(markup).toContain("Expand");
    expect(markup).toContain("Open in Workbench");
    expect(markup).toContain("Content-Security-Policy");
  });

  it("renders HtmlEmbedCard with strict sandbox, Source toggle, and Expand toggle", () => {
    const markup = renderToStaticMarkup(
      createElement(HtmlEmbedCard, {
        code: '<button onclick="alert(1)">Tap</button>',
        lang: "html-embed",
      }),
    );

    expect(markup).toContain('sandbox="allow-scripts"');
    expect(markup).not.toContain("allow-same-origin");
    expect(markup).toContain('referrerPolicy="no-referrer"');
    expect(markup).toContain("Interactive HTML");
    expect(markup).toContain("Source");
    expect(markup).toContain("Expand");
  });

  it("renders calm streaming placeholder for unclosed html-embed fences", () => {
    const markup = renderToStaticMarkup(
      createElement(StreamingHtmlEmbedPlaceholder, { lang: "html-embed" }),
    );
    expect(markup).toContain("Building interactive HTML preview…");
    expect(markup).not.toContain("<iframe");
  });

  it("uses zero border-left stripes on embed card styles", () => {
    for (const selector of [
      ".pf-embed-card",
      ".pf-embed-head",
      ".pf-embed-icon",
      ".pf-embed-btn",
      ".pf-embed-viewport",
      ".pf-embed-frame",
      ".pf-embed-modal",
      ".pf-embed-modal-stage",
      ".pf-embed-fallback",
    ]) {
      expect(extractRule(shellCss, selector)).not.toContain("border-left");
    }
  });
});

describe("multi-screen design layout & proportional embed scaling", () => {
  it("lays out multi-round wide & narrow screens without overlap and respects explicit position", () => {
    const screens = [
      { id: "v1-desktop", round: 1, viewport: { width: 1440, height: 900 } },
      { id: "v2-desktop", round: 2, viewport: { width: 1440, height: 900 } },
      { id: "v2-duo", round: 2, viewport: { width: 390, height: 560 } },
    ];
    const positions = computeDesignScreenPositions(screens);

    const p1 = positions.get("v1-desktop");
    const p2 = positions.get("v2-desktop");
    const p3 = positions.get("v2-duo");
    expect(p1).toEqual({ x: DESIGN_LAYOUT_ORIGIN_X, y: DESIGN_LAYOUT_ORIGIN_Y });
    expect(p2).toEqual({
      x: DESIGN_LAYOUT_ORIGIN_X,
      y: DESIGN_LAYOUT_ORIGIN_Y + 900 + DESIGN_SCREEN_HEADER_HEIGHT + DESIGN_ROUND_GAP_Y,
    });
    expect(p3).toEqual({
      x: DESIGN_LAYOUT_ORIGIN_X + 1440 + DESIGN_SCREEN_GAP_X,
      y: p2?.y,
    });

    // Verify pairwise zero overlap across bounding boxes (including header clearance).
    const boxes = screens.map((s) => {
      const pos = positions.get(s.id);
      if (!pos) throw new Error(`missing position for ${s.id}`);
      return {
        id: s.id,
        x1: pos.x,
        y1: pos.y,
        x2: pos.x + s.viewport.width,
        y2: pos.y + s.viewport.height + DESIGN_SCREEN_HEADER_HEIGHT,
      };
    });
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        if (!a || !b) continue;
        const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }

    // Respects explicit position while still placing unpositioned screens cleanly.
    const mixed = computeDesignScreenPositions([
      {
        id: "pinned",
        round: 1,
        viewport: { width: 1440, height: 900 },
        position: { x: 2200, y: 150 },
      },
      { id: "auto-a", round: 2, viewport: { width: 1440, height: 900 } },
      { id: "auto-b", viewport: { width: 400, height: 700 } },
    ]);
    expect(mixed.get("pinned")).toEqual({ x: 2200, y: 150 });
    expect(mixed.get("auto-b")).toEqual({ x: DESIGN_LAYOUT_ORIGIN_X, y: DESIGN_LAYOUT_ORIGIN_Y });
    expect(mixed.get("auto-a")).toEqual({
      x: DESIGN_LAYOUT_ORIGIN_X,
      y: DESIGN_LAYOUT_ORIGIN_Y + 700 + DESIGN_SCREEN_HEADER_HEIGHT + DESIGN_ROUND_GAP_Y,
    });
  });

  it("scales wide desktop screens proportionally and centers narrow Duo screens at 1:1", () => {
    const wide = computeEmbedFrameLayout(480, { width: 1440, height: 900 }, undefined, false);
    expect(wide.scaled).toBe(true);
    expect(wide.centered).toBe(false);
    expect(wide.scale).toBeCloseTo(480 / 1440, 6);
    expect(wide.iframeWidth).toBe(1440);
    expect(wide.iframeHeight).toBe(900);
    expect(wide.wrapperHeight).toBe(300);

    // Tall requested height cap still respects wrapperHeight when unexpanded, lifts when expanded.
    const tallWide = computeEmbedFrameLayout(480, { width: 960, height: 1400 }, undefined, false);
    expect(tallWide.wrapperHeight).toBe(480);
    const tallWideExpanded = computeEmbedFrameLayout(
      480,
      { width: 960, height: 1400 },
      undefined,
      true,
    );
    expect(tallWideExpanded.wrapperHeight).toBe(700);

    // Narrow Duo screen fits natively inside 500px chat column.
    const duo = computeEmbedFrameLayout(500, { width: 390, height: 560 }, undefined, false);
    expect(duo.scaled).toBe(false);
    expect(duo.centered).toBe(true);
    expect(duo.scale).toBe(1);
    expect(duo.iframeWidth).toBe(390);
    expect(duo.wrapperHeight).toBe(420);

    const duoExpanded = computeEmbedFrameLayout(500, { width: 390, height: 560 }, undefined, true);
    expect(duoExpanded.scale).toBe(1);
    expect(duoExpanded.wrapperHeight).toBe(560);

    // Missing viewport metadata falls back to full width at scale 1.
    const unknown = computeEmbedFrameLayout(480, undefined, 360, false);
    expect(unknown.scale).toBe(1);
    expect(unknown.iframeWidth).toBe("100%");
    expect(unknown.wrapperHeight).toBe(360);

    // Modal fits near 1:1 with proportional scale-down when window is narrower than viewport.
    const modalFit = computeEmbedModalLayout(1600, 1100, { width: 1440, height: 900 });
    expect(modalFit.scale).toBe(1);
    expect(modalFit.boxWidth).toBe(1440);
    expect(modalFit.boxHeight).toBe(900);

    const modalScaled = computeEmbedModalLayout(1200, 800, { width: 1440, height: 900 });
    expect(modalScaled.scale).toBeCloseTo(Math.min((1200 - 96) / 1440, (800 - 140) / 900), 6);
    expect(modalScaled.iframeWidth).toBe(1440);
    expect(modalScaled.iframeHeight).toBe(900);
    expect(modalScaled.boxWidth).toBeLessThanOrEqual(1200 - 96);
    expect(modalScaled.boxHeight).toBeLessThanOrEqual(800 - 140);
  });
});

describe("desktop Tauri CSP allows srcDoc inline scripts safely", () => {
  it("allows 'unsafe-inline' in script-src and protects it from Tauri hash/nonce injection", () => {
    const conf = JSON.parse(tauriConfRaw) as {
      app?: {
        security?: {
          csp?: string;
          dangerousDisableAssetCspModification?: boolean | string[];
        };
      };
    };
    const security = conf.app?.security;
    const csp = security?.csp ?? "";
    const scriptSrcMatch = /(?:^|;)\s*script-src\s+([^;]+)/i.exec(csp);
    expect(scriptSrcMatch, "missing script-src directive in tauri.conf.json").not.toBeNull();
    expect(scriptSrcMatch?.[1]).toContain("'unsafe-inline'");

    const disabled = security?.dangerousDisableAssetCspModification;
    const protectsScriptSrc =
      disabled === true || (Array.isArray(disabled) && disabled.includes("script-src"));
    expect(
      protectsScriptSrc,
      "dangerousDisableAssetCspModification must be true or include 'script-src'",
    ).toBe(true);
  });

  it("has no inline <script> body in apps/desktop/index.html", () => {
    const scriptTags = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const match of scriptTags) {
      const attrs = match[1] ?? "";
      const body = match[2] ?? "";
      expect(attrs, `script tag missing src attribute: <script${attrs}>`).toMatch(/\bsrc\s*=/i);
      expect(body.trim(), `inline script body found in index.html: ${body.trim()}`).toBe("");
    }
  });
});
