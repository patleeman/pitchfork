import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mermaidState = vi.hoisted(() => ({
  initCalls: [] as Array<Record<string, unknown>>,
  renderCalls: [] as Array<{ id: string; code: string }>,
  failNext: false,
  renderSvg: (id: string, code: string) =>
    `<svg id="${id}" viewBox="0 0 100 50"><text>${code.slice(0, 20)}</text></svg>`,
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: (cfg: Record<string, unknown>) => {
      mermaidState.initCalls.push(cfg);
    },
    render: async (id: string, code: string) => {
      mermaidState.renderCalls.push({ id, code });
      if (mermaidState.failNext) {
        mermaidState.failNext = false;
        throw new Error("Parse error on line 1");
      }
      return { svg: mermaidState.renderSvg(id, code) };
    },
  },
}));

vi.mock("dompurify", () => ({
  default: {
    sanitize: (input: string, opts?: { RETURN_DOM_FRAGMENT?: boolean }) => {
      if (opts?.RETURN_DOM_FRAGMENT) {
        const frag = {
          querySelector: (sel: string) => (sel === "svg" && input.includes("<svg") ? {} : null),
          _raw: input,
        };
        return frag;
      }
      return input;
    },
  },
}));

import {
  parseMermaidElementAttrs,
  selectFreshMermaidRender,
} from "../src/components/MermaidBlockNode";
import { hydrateMermaid, parseMarkdownToHtml, renderMermaidSvg } from "../src/lib/markdown";
import {
  decodeMermaidSource,
  getDocumentThemeMode,
  observeDocumentThemeMode,
} from "../src/lib/mermaid-lightbox";
import { serializeToMarkdown } from "../src/tabs/PageTab";

const REAL_FLOWCHART = [
  "flowchart LR",
  '  A["Agent or daemon event"] --> B{"Needs human ACK?"}',
  '  B -- "No, internal" --> T0["Tier 0: Silent\\n<silent/> -> Ledger only"]',
  '  B -- "No, FYI / optional" --> T1["Tier 1: Chat\\nProse + optional ::next{btw}\\nMax 1 ::visual card"]',
  '  B -- "Yes" --> T2["Tier 2: Needs You\\nEager ask_human -> Attention Queue"]',
  '  T2 -- "urgent: true" --> T3["Tier 3: Urgent Interrupt"]',
].join("\n");

class FakeNode {
  static readonly TEXT_NODE = 3;
  static readonly ELEMENT_NODE = 1;
  nodeType: number;
  textContent: string | null;
  childNodes: FakeNode[];
  parentElement: FakeHTMLElement | null = null;
  constructor(nodeType: number, textContent: string | null = null, children: FakeNode[] = []) {
    this.nodeType = nodeType;
    this.textContent = textContent;
    this.childNodes = children;
  }
}

class FakeHTMLElement extends FakeNode {
  tagName: string;
  className: string;
  attrs: Map<string, string>;
  dataset: Record<string, string> = {};
  isConnected = true;
  children: FakeNode[] = [];
  classList: { contains: (c: string) => boolean };
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(
    tag: string,
    opts: {
      className?: string;
      attrs?: Record<string, string>;
      children?: FakeNode[];
      text?: string;
    } = {},
  ) {
    const childNodes = opts.children ?? (opts.text !== undefined ? [makeText(opts.text)] : []);
    super(FakeNode.ELEMENT_NODE, opts.text ?? null, childNodes);
    this.tagName = tag.toUpperCase();
    this.className = opts.className ?? "";
    this.attrs = new Map(Object.entries(opts.attrs ?? {}));
    if (opts.attrs?.["data-mermaid"] !== undefined) {
      this.dataset.mermaid = opts.attrs["data-mermaid"];
    }
    for (const c of childNodes) {
      if (c instanceof FakeHTMLElement) {
        c.parentElement = this;
        this.children.push(c);
      }
    }
    this.classList = {
      contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    if (child instanceof FakeHTMLElement) {
      child.parentElement = this;
      this.children.push(child);
    }
    return child;
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.childNodes = [...nodes];
    this.children = nodes.filter((n): n is FakeHTMLElement => n instanceof FakeHTMLElement);
  }

  addEventListener(name: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }

  querySelector(selector: string): FakeHTMLElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeHTMLElement[] {
    const out: FakeHTMLElement[] = [];
    const matches = (el: FakeHTMLElement): boolean => {
      if (selector === "pre code") {
        return el.tagName === "CODE" && el.parentElement?.tagName === "PRE";
      }
      if (selector === "code") return el.tagName === "CODE";
      if (selector === ".md-mermaid[data-mermaid]") {
        return el.classList.contains("md-mermaid") && el.hasAttribute("data-mermaid");
      }
      if (selector === "tr") return el.tagName === "TR";
      return false;
    };
    const walk = (node: FakeHTMLElement) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeHTMLElement) {
          if (matches(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

function makeText(text: string): FakeNode {
  return new FakeNode(FakeNode.TEXT_NODE, text);
}

const origHTMLElement = globalThis.HTMLElement;
const origNode = globalThis.Node;
const origDocument = globalThis.document;
const origMutationObserver = globalThis.MutationObserver;

describe("Mermaid in Pages & Wiki", () => {
  let docMode = "dark";
  let observerCb: (() => void) | null = null;
  let observerDisconnected = false;

  beforeEach(() => {
    mermaidState.initCalls.length = 0;
    mermaidState.renderCalls.length = 0;
    mermaidState.failNext = false;
    docMode = "dark";
    observerCb = null;
    observerDisconnected = false;

    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: FakeHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: FakeNode,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: {
          dataset: {
            get mode() {
              return docMode;
            },
            set mode(v: string) {
              docMode = v;
              observerCb?.();
            },
          },
        },
        createElement: (tag: string) => new FakeHTMLElement(tag),
        getElementById: () => null,
      },
    });
    Object.defineProperty(globalThis, "MutationObserver", {
      configurable: true,
      value: class {
        private active = true;
        constructor(cb: () => void) {
          observerCb = () => {
            if (this.active) cb();
          };
        }
        observe() {}
        disconnect() {
          this.active = false;
          observerDisconnected = true;
        }
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: origHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", { configurable: true, value: origNode });
    Object.defineProperty(globalThis, "document", { configurable: true, value: origDocument });
    Object.defineProperty(globalThis, "MutationObserver", {
      configurable: true,
      value: origMutationObserver,
    });
  });

  it("decodes data-mermaid safely and observes document theme mode changes", () => {
    expect(decodeMermaidSource(encodeURIComponent(REAL_FLOWCHART))).toBe(REAL_FLOWCHART);
    expect(decodeMermaidSource("%E0%A4%A", "fallback")).toBe("fallback");
    expect(decodeMermaidSource("", "fallback")).toBe("fallback");

    expect(getDocumentThemeMode()).toBe("dark");
    const seen: string[] = [];
    const stop = observeDocumentThemeMode((m) => seen.push(m));
    document.documentElement.dataset.mode = "light";
    document.documentElement.dataset.mode = "light"; // no duplicate callback
    document.documentElement.dataset.mode = "dark";
    expect(seen).toEqual(["light", "dark"]);
    stop();
    expect(observerDisconnected).toBe(true);
    document.documentElement.dataset.mode = "light";
    expect(seen).toEqual(["light", "dark"]);
  });

  it("parses both div.md-mermaid[data-mermaid] and pre > code.language-mermaid", () => {
    const html = parseMarkdownToHtml(`\`\`\`mermaid\n${REAL_FLOWCHART}\n\`\`\``);
    const match = /data-mermaid="([^"]+)"/.exec(html);
    expect(match?.[1]).toBeTruthy();

    const mdDiv = new FakeHTMLElement("div", {
      className: "md-mermaid",
      attrs: { "data-mermaid": match?.[1] ?? "" },
    });
    expect(parseMermaidElementAttrs(mdDiv as unknown as HTMLElement)).toEqual({
      code: REAL_FLOWCHART,
    });

    const malformedDiv = new FakeHTMLElement("div", {
      className: "md-mermaid",
      attrs: { "data-mermaid": "%E0%A4%A" },
      children: [
        new FakeHTMLElement("pre", {
          children: [new FakeHTMLElement("code", { text: "flowchart TD\n  A --> B" })],
        }),
      ],
    });
    expect(parseMermaidElementAttrs(malformedDiv as unknown as HTMLElement)).toEqual({
      code: "flowchart TD\n  A --> B",
    });

    const preMermaid = new FakeHTMLElement("pre", {
      children: [
        new FakeHTMLElement("code", {
          className: "language-mermaid",
          text: `${REAL_FLOWCHART}\n`,
        }),
      ],
    });
    expect(parseMermaidElementAttrs(preMermaid as unknown as HTMLElement)).toEqual({
      code: REAL_FLOWCHART,
    });

    const preTs = new FakeHTMLElement("pre", {
      children: [new FakeHTMLElement("code", { className: "language-ts", text: "const x = 1;" })],
    });
    expect(parseMermaidElementAttrs(preTs as unknown as HTMLElement)).toBe(false);
  });

  it("serializes Mermaid blocks losslessly without leaking rendered SVG or controls", () => {
    const diagramWithBlankLine = "flowchart LR\n  A --> B\n\n  B --> C";
    const root = new FakeHTMLElement("div", {
      children: [
        new FakeHTMLElement("h2", { text: "Overview" }),
        new FakeHTMLElement("p", { text: "Before diagram." }),
        new FakeHTMLElement("div", {
          className: "md-mermaid",
          attrs: { "data-mermaid": encodeURIComponent(REAL_FLOWCHART) },
          children: [
            new FakeHTMLElement("div", { className: "md-mermaid-svg", text: "SHOULD_NOT_LEAK" }),
            new FakeHTMLElement("button", { text: "Edit" }),
            new FakeHTMLElement("button", { text: "Zoom" }),
          ],
        }),
        new FakeHTMLElement("div", {
          className: "md-mermaid",
          attrs: { "data-mermaid": encodeURIComponent(diagramWithBlankLine) },
        }),
        new FakeHTMLElement("pre", {
          children: [
            new FakeHTMLElement("code", {
              className: "language-mermaid",
              text: "sequenceDiagram\n  A->>B: ping\n",
            }),
          ],
        }),
        new FakeHTMLElement("p", { text: "After diagram." }),
      ],
    });

    const md = serializeToMarkdown(root as unknown as HTMLElement);
    expect(md).not.toContain("SHOULD_NOT_LEAK");
    expect(md).not.toContain("Zoom");
    expect(md).toContain(`\`\`\`mermaid\n${REAL_FLOWCHART}\n\`\`\``);
    expect(md).toContain(`\`\`\`mermaid\n${diagramWithBlankLine}\n\`\`\``);
    expect(md).toContain("```mermaid\nsequenceDiagram\n  A->>B: ping\n```");
    expect(md).toContain("## Overview\n\nBefore diagram.");
    expect(md).toContain("After diagram.");
  });

  it("suppresses stale rendered SVG when source code or theme mode changes", () => {
    const rendered = {
      code: "flowchart LR\n  A --> B",
      mode: "dark" as const,
      svg: "<svg>old</svg>",
    };
    expect(selectFreshMermaidRender(rendered, "flowchart LR\n  A --> B", "dark")).toBe(
      "<svg>old</svg>",
    );
    expect(selectFreshMermaidRender(rendered, "flowchart LR\n  A --> C", "dark")).toBeNull();
    expect(selectFreshMermaidRender(rendered, "flowchart LR\n  A --> B", "light")).toBeNull();
    expect(selectFreshMermaidRender(null, "flowchart LR\n  A --> B", "dark")).toBeNull();
  });

  it("serializes Mermaid blocks inside lists, task items, and nested lists without losing source", () => {
    const diagramWithBlankLine = "flowchart LR\n  A --> B\n\n  B --> C";
    const listRoot = new FakeHTMLElement("div", {
      children: [
        new FakeHTMLElement("ul", {
          children: [
            new FakeHTMLElement("li", {
              children: [
                new FakeHTMLElement("p", { text: "Plan" }),
                new FakeHTMLElement("div", {
                  className: "md-mermaid",
                  attrs: { "data-mermaid": encodeURIComponent(diagramWithBlankLine) },
                  children: [
                    new FakeHTMLElement("button", { text: "Edit" }),
                    new FakeHTMLElement("button", { text: "Zoom" }),
                  ],
                }),
                new FakeHTMLElement("ul", {
                  attrs: { "data-type": "taskList" },
                  children: [
                    new FakeHTMLElement("li", {
                      attrs: { "data-checked": "true" },
                      children: [
                        new FakeHTMLElement("div", {
                          children: [
                            new FakeHTMLElement("p", { text: "Nested diagram" }),
                            new FakeHTMLElement("div", {
                              className: "md-mermaid",
                              attrs: {
                                "data-mermaid": encodeURIComponent("flowchart TD\n  X --> Y"),
                              },
                            }),
                          ],
                        }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    });

    const md = serializeToMarkdown(listRoot as unknown as HTMLElement);
    expect(md).not.toContain("Edit");
    expect(md).not.toContain("Zoom");
    expect(md).toContain("- Plan\n  ```mermaid\n  flowchart LR\n    A --> B\n\n    B --> C\n  ```");
    expect(md).toContain(
      "  - [x] Nested diagram\n    ```mermaid\n    flowchart TD\n      X --> Y\n    ```",
    );

    // Ordered-list continuation indentation must match actual marker width (`1. ` -> 3 spaces, `10. ` -> 4).
    const orderedRoot = new FakeHTMLElement("div", {
      children: [
        new FakeHTMLElement("ol", {
          children: [
            new FakeHTMLElement("li", {
              children: [
                new FakeHTMLElement("p", { text: "Step one" }),
                new FakeHTMLElement("div", {
                  className: "md-mermaid",
                  attrs: { "data-mermaid": encodeURIComponent("flowchart LR\n  S1 --> S2") },
                }),
              ],
            }),
          ],
        }),
      ],
    });
    const orderedMd = serializeToMarkdown(orderedRoot as unknown as HTMLElement);
    expect(orderedMd).toBe("1. Step one\n   ```mermaid\n   flowchart LR\n     S1 --> S2\n   ```");
    const reloadedOrderedHtml = parseMarkdownToHtml(orderedMd);
    expect(reloadedOrderedHtml).toMatch(
      /<ol>\s*<li>[\s\S]*class="md-mermaid"[\s\S]*<\/li>\s*<\/ol>/,
    );
  });

  it("hydrates Mermaid blocks, caches by theme mode, re-hydrates on mode flip, and preserves fallback on error", async () => {
    const code = "flowchart LR\n  Alpha --> Beta";
    const block = new FakeHTMLElement("div", {
      className: "md-mermaid",
      attrs: { "data-mermaid": encodeURIComponent(code) },
      children: [
        new FakeHTMLElement("pre", {
          className: "md-mermaid-src",
          children: [new FakeHTMLElement("code", { text: code })],
        }),
      ],
    });
    const container = new FakeHTMLElement("div", { children: [block] });

    // Initial dark hydration.
    await hydrateMermaid(container as unknown as HTMLElement);
    expect(block.dataset.rendered).toBe("1");
    expect(block.dataset.mode).toBe("dark");
    expect(mermaidState.renderCalls.length).toBe(1);
    expect(mermaidState.initCalls.length).toBe(1);

    // Same mode skips re-render.
    await hydrateMermaid(container as unknown as HTMLElement);
    expect(mermaidState.renderCalls.length).toBe(1);

    // Switch to light -> re-initializes and re-renders for light theme.
    docMode = "light";
    await hydrateMermaid(container as unknown as HTMLElement);
    expect(block.dataset.mode).toBe("light");
    expect(mermaidState.renderCalls.length).toBe(2);
    expect(mermaidState.initCalls.length).toBe(2);

    // Switch back to dark -> served from shared LRU cache without another render call.
    docMode = "dark";
    await hydrateMermaid(container as unknown as HTMLElement);
    expect(block.dataset.mode).toBe("dark");
    expect(mermaidState.renderCalls.length).toBe(2);

    // Invalid syntax leaves source fallback untouched and returns structured error.
    mermaidState.failNext = true;
    const badCode = "flowchart INVALID %%%";
    const badBlock = new FakeHTMLElement("div", {
      className: "md-mermaid",
      attrs: { "data-mermaid": encodeURIComponent(badCode) },
      children: [
        new FakeHTMLElement("pre", {
          className: "md-mermaid-src",
          children: [new FakeHTMLElement("code", { text: badCode })],
        }),
      ],
    });
    const badContainer = new FakeHTMLElement("div", { children: [badBlock] });
    await hydrateMermaid(badContainer as unknown as HTMLElement);
    expect(badBlock.dataset.rendered).toBeUndefined();
    expect(badBlock.querySelector("pre code")?.textContent).toBe(badCode);

    mermaidState.failNext = true;
    const errRes = await renderMermaidSvg("graph BROKEN %%%", "dark");
    expect(errRes.svg).toBeNull();
    expect(errRes.mode).toBe("dark");
    expect(errRes.error).toContain("Parse error");
  });

  it("wires WikiTab to hydrateMermaid with theme-mode observation", () => {
    const wikiPath = path.resolve(import.meta.dirname, "../src/tabs/WikiTab.tsx");
    const src = readFileSync(wikiPath, "utf8");
    expect(src).toContain("hydrateMermaid");
    expect(src).toContain("observeDocumentThemeMode");
    expect(src).toContain("ref={bodyRef}");
  });
});
