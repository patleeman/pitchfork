import { describe, expect, it } from "vitest";
import appTsx from "../src/App.tsx?raw";
import {
  createEntityPillResolver,
  entityPillCacheSalt,
  formatShortEntityLabel,
  isUlidEntityId,
  parseEntityId,
  threadStatusTone,
  transformEntityPillsInHtml,
} from "../src/lib/entity-pills";
import { parseMarkdownToHtml } from "../src/lib/markdown";
import shellCss from "../src/styles/shell.css?raw";

const THR_ID = "thr_01MAYAXHHZD056G4F1EX9BTA4F";
const THR_WAIT = "thr_01MAYAXHHZD056G4F1EX9BWAIT";
const THR_DONE = "thr_01MAYAXHHZD056G4F1EX9BDONE";
const THR_MISSING = "thr_01MAYAXHHZD056G4F1EX9BMISS";
const PG_ID = "pg_01MAYAXHHZD056G4F1EX9BGYNH";
const DSN_ID = "dsn_01MAYAXHHZD056G4F1EX9BZVGQ";
const TOP_ID = "top_01MAYAXHHZD056G4F1EX9BWJGS";

const SAMPLE_RESOLVER = createEntityPillResolver({
  threads: {
    [THR_ID]: { title: "Desktop pill renderer", status: "active" },
    [THR_WAIT]: { title: "Review PR diff", status: "ready_to_land" },
    [THR_DONE]: { title: "Old audit pass", status: "landed", sealedAt: "2026-12-28T00:00:00Z" },
    thr_canvas_zoom: { title: "Canvas zoom fix", status: "waiting_human" },
  },
  pages: {
    [PG_ID]: { title: "Desktop Architecture Spec" },
    pg_desktop_spec: { title: "Desktop Spec" },
  },
  designs: {
    [DSN_ID]: { title: "Workbench v2" },
    dsn_workbench_v2: { title: "Workbench Layout" },
  },
  topics: [
    { id: TOP_ID, title: "Inline Entity Pills" },
    { id: "top_parity", title: "Provider Parity" },
  ],
});

function extractRule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  expect(idx, `missing selector ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("}", idx);
  return css.slice(idx, end + 1);
}

describe("entity ID helpers", () => {
  it("parses exact IDs, detects ULID shape, and formats compact fallback labels", () => {
    expect(parseEntityId(THR_ID)).toEqual({ kind: "thread", id: THR_ID });
    expect(parseEntityId(PG_ID)).toEqual({ kind: "page", id: PG_ID });
    expect(parseEntityId(DSN_ID)).toEqual({ kind: "design", id: DSN_ID });
    expect(parseEntityId(TOP_ID)).toEqual({ kind: "topic", id: TOP_ID });
    expect(parseEntityId("thr_")).toBeNull();
    expect(parseEntityId("ent_01MAYAXHHZD056G4F1EX9BTA4F")).toBeNull();

    expect(isUlidEntityId(THR_ID)).toBe(true);
    expect(isUlidEntityId("pg_dump")).toBe(false);
    expect(isUlidEntityId("top_parity")).toBe(false);

    expect(formatShortEntityLabel("thread", THR_ID)).toBe("Thread · 01MA…TA4F");
    expect(formatShortEntityLabel("page", PG_ID)).toBe("Page · 01MA…GYNH");
    expect(formatShortEntityLabel("design", DSN_ID)).toBe("Design · 01MA…ZVGQ");
    expect(formatShortEntityLabel("topic", TOP_ID)).toBe("Topic · 01MA…WJGS");

    expect(threadStatusTone("active")).toBe("active");
    expect(threadStatusTone("ready_to_land")).toBe("waiting");
    expect(threadStatusTone("waiting_approval")).toBe("waiting");
    expect(threadStatusTone("waiting_human")).toBe("waiting");
    expect(threadStatusTone("waiting_children")).toBe("waiting");
    expect(threadStatusTone("landed")).toBe("done");
    expect(threadStatusTone("discarded")).toBe("done");
    expect(threadStatusTone("active", "2026-12-28T00:00:00Z")).toBe("done");
    expect(threadStatusTone(undefined)).toBeUndefined();
  });
});

describe("inline entity pill Markdown rendering", () => {
  it("resolves bare and single-backticked thr_, pg_, dsn_, top_ IDs to clickable pills", () => {
    const md = [
      `Worker ${THR_ID} finished and updated \`${PG_ID}\`.`,
      `See design \`${DSN_ID}\` under topic ${TOP_ID}.`,
    ].join("\n\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: SAMPLE_RESOLVER });

    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="thread" data-entity-id="${THR_ID}" data-entity-resolved="1"`,
    );
    expect(html).toContain(`title="Desktop pill renderer (${THR_ID})"`);
    expect(html).toContain('data-entity-icon="thread"');
    expect(html).toContain('data-entity-status="active"');
    expect(html).toContain('<span class="md-entity-pill-label">Desktop pill renderer</span>');

    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="page" data-entity-id="${PG_ID}" data-entity-resolved="1"`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Desktop Architecture Spec</span>');
    expect(html).not.toContain(`<code>${PG_ID}</code>`);

    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="design" data-entity-id="${DSN_ID}" data-entity-resolved="1"`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Workbench v2</span>');
    expect(html).not.toContain(`<code>${DSN_ID}</code>`);

    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="topic" data-entity-id="${TOP_ID}" data-entity-resolved="1"`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Inline Entity Pills</span>');
  });

  it("renders waiting and done status dots for threads and omits the dot when unloaded", () => {
    const md = `${THR_WAIT} and ${THR_DONE} and ${THR_MISSING}.`;
    const html = parseMarkdownToHtml(md, { resolveEntity: SAMPLE_RESOLVER });

    expect(html).toContain(
      `data-entity-id="${THR_WAIT}" data-entity-resolved="1" title="Review PR diff (${THR_WAIT})"`,
    );
    expect(html).toContain('data-entity-status="waiting"');
    expect(html).toContain(
      `data-entity-id="${THR_DONE}" data-entity-resolved="1" title="Old audit pass (${THR_DONE})"`,
    );
    expect(html).toContain('data-entity-status="done"');

    // Unloaded thread keeps a clickable short fallback pill with no status dot
    expect(html).toContain(
      `data-entity-id="${THR_MISSING}" data-entity-resolved="0" title="Thread · 01MA…MISS (${THR_MISSING})"`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Thread · 01MA…MISS</span>');
  });

  it("falls back to clean clickable short labels when entities are not yet loaded", () => {
    const md = `Check ${THR_ID}, \`${PG_ID}\`, ${DSN_ID}, and \`${TOP_ID}\`.`;
    const html = parseMarkdownToHtml(md);

    expect(html).toContain('<span class="md-entity-pill-label">Thread · 01MA…TA4F</span>');
    expect(html).toContain('<span class="md-entity-pill-label">Page · 01MA…GYNH</span>');
    expect(html).toContain('<span class="md-entity-pill-label">Design · 01MA…ZVGQ</span>');
    expect(html).toContain('<span class="md-entity-pill-label">Topic · 01MA…WJGS</span>');
    expect(html).toContain('data-entity-resolved="0"');
    expect(html).not.toContain("md-entity-pill-dot");
  });

  it("resolves known non-ULID slug IDs while ignoring ordinary snake_case code names", () => {
    const md =
      "Open thr_canvas_zoom, `pg_desktop_spec`, dsn_workbench_v2, top_parity — not `pg_dump`, top_k, or thr_count.";
    const html = parseMarkdownToHtml(md, { resolveEntity: SAMPLE_RESOLVER });

    expect(html).toContain("Canvas zoom fix");
    expect(html).toContain("Desktop Spec");
    expect(html).toContain("Workbench Layout");
    expect(html).toContain("Provider Parity");
    expect(html).toContain("<code>pg_dump</code>");
    expect(html).toContain("top_k");
    expect(html).toContain("thr_count");
  });

  it("does NOT rewrite inside fenced code blocks, indented code, or multi-token inline code", () => {
    const md = [
      "```ts",
      `const id = "${THR_ID}";`,
      `const page = "${PG_ID}";`,
      "```",
      "",
      "~~~bash",
      `fk thread read ${THR_ID}`,
      "~~~",
      "",
      `    indented ${DSN_ID}`,
      "",
      `Inline command: \`fk topic show ${TOP_ID}\``,
    ].join("\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: SAMPLE_RESOLVER });

    expect(html).not.toContain("md-entity-pill");
    expect(html).toContain(THR_ID);
    expect(html).toContain(PG_ID);
    expect(html).toContain(DSN_ID);
    expect(html).toContain(TOP_ID);
  });

  it("does NOT rewrite URLs, markdown links, file paths, or ::page / ::design / ::next directives", () => {
    const md = [
      `Bare URL: https://example.com/threads/${THR_ID}?ref=${PG_ID}`,
      `File URL: file:///tmp/${PG_ID}.md`,
      `Markdown link: [view ${THR_ID}](https://example.com/designs/${DSN_ID})`,
      `Domain path: app.example.com/topics/${TOP_ID}`,
      `Path segment: docs/${PG_ID}.md`,
      "",
      `::page{id="${PG_ID}" title="Embedded Card"}`,
      `::design{id="${DSN_ID}" screen="overview"}`,
      `::next{title="Follow up" prompt="Inspect ${THR_ID}"}`,
      "",
      `Real prose reference: ${THR_ID}.`,
    ].join("\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: SAMPLE_RESOLVER });

    // Exactly one pill — only the bare prose reference on the last line
    const pillMatches = html.match(/class="md-entity-pill"/g) ?? [];
    expect(pillMatches).toHaveLength(1);
    expect(html).toContain(
      `Real prose reference: <button type="button" class="md-entity-pill" data-entity-kind="thread" data-entity-id="${THR_ID}"`,
    );

    // URLs, links, and directives remain intact
    expect(html).toContain(`https://example.com/threads/${THR_ID}?ref=${PG_ID}`);
    expect(html).toContain(`file:///tmp/${PG_ID}.md`);
    expect(html).toContain(`href="https://example.com/designs/${DSN_ID}"`);
    expect(html).toContain(`app.example.com/topics/${TOP_ID}`);
    expect(html).toContain(`docs/${PG_ID}.md`);
    expect(html).toContain(`class="md-page-card" data-page-id="${PG_ID}"`);
    expect(html).toContain(`::design{id=&quot;${DSN_ID}&quot; screen=&quot;overview&quot;}`);
    expect(html).toContain(
      `::next{title=&quot;Follow up&quot; prompt=&quot;Inspect ${THR_ID}&quot;}`,
    );
  });

  it("escapes resolved titles safely against HTML injection", () => {
    const xssResolver = createEntityPillResolver({
      threads: {
        [THR_ID]: { title: '<img src=x onerror="alert(1)"> & friends', status: "active" },
      },
    });
    const html = parseMarkdownToHtml(`See ${THR_ID}`, { resolveEntity: xssResolver });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; friends");
  });

  it("respects entityPills: false for editable TipTap markdown loads", () => {
    const html = parseMarkdownToHtml(`See ${THR_ID} and \`${PG_ID}\`.`, {
      resolveEntity: SAMPLE_RESOLVER,
      entityPills: false,
    });
    expect(html).not.toContain("md-entity-pill");
    expect(html).toContain(THR_ID);
    expect(html).toContain(`<code>${PG_ID}</code>`);
  });

  it("does not re-process already rendered entity pills or HTML attributes", () => {
    const once = parseMarkdownToHtml(`See ${THR_ID}`, { resolveEntity: SAMPLE_RESOLVER });
    const twice = transformEntityPillsInHtml(once, SAMPLE_RESOLVER);
    expect(twice).toBe(once);
  });

  it("changes cache salt when an entity title resolves or status updates", () => {
    const before = entityPillCacheSalt(`Check ${THR_ID}`);
    const afterActive = entityPillCacheSalt(`Check ${THR_ID}`, SAMPLE_RESOLVER);
    const afterLanded = entityPillCacheSalt(
      `Check ${THR_ID}`,
      createEntityPillResolver({
        threads: { [THR_ID]: { title: "Desktop pill renderer", status: "landed" } },
      }),
    );
    expect(before).not.toBe(afterActive);
    expect(afterActive).not.toBe(afterLanded);
  });
});

describe("entity pill styling and click wiring", () => {
  it("uses subtle neutral pill chrome with zero colored left borders", () => {
    const pillRule = extractRule(shellCss, ".pf-prose .md-entity-pill");
    expect(pillRule).toContain("border-radius: 5px;");
    expect(pillRule).toContain("max-width: 260px;");
    expect(pillRule).toContain("font-size: 12px;");
    expect(pillRule).not.toContain("border-left");

    const dotRule = extractRule(shellCss, ".pf-prose .md-entity-pill-dot");
    expect(dotRule).toContain("width: 5px;");
    expect(dotRule).toContain("height: 5px;");

    expect(
      extractRule(shellCss, '.pf-prose .md-entity-pill-dot[data-entity-status="active"]'),
    ).toContain("var(--success)");
    expect(
      extractRule(shellCss, '.pf-prose .md-entity-pill-dot[data-entity-status="waiting"]'),
    ).toContain("var(--attention)");
    expect(
      extractRule(shellCss, '.pf-prose .md-entity-pill-dot[data-entity-status="done"]'),
    ).toContain("var(--muted-foreground)");
  });

  it("routes pill clicks to the right Workbench surface in App.tsx", () => {
    expect(appTsx).toContain(".md-entity-pill[data-entity-kind][data-entity-id]");
    expect(appTsx).toContain("openThreadTab(");
    expect(appTsx).toContain('openArtifact("page"');
    expect(appTsx).toContain('openArtifact(\n                "design"');
    expect(appTsx).toContain("focusProject(entityId)");
    expect(appTsx).toContain("setDefaultEntityResolver");
    expect(appTsx).toContain("hydrateEntityPillsInElement");
  });
});
