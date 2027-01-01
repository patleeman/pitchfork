/**
 * Focus-aware in-document find state and non-mutating DOM range search/highlight engine.
 *
 * Uses the CSS Custom Highlight API (`CSS.highlights`) when available so Tiptap/ProseMirror
 * DOM, Markdown serialization, dirty state, and comment anchors are never mutated.
 * Falls back cleanly to geometry-only overlay rects (still zero DOM mutation inside content).
 */

import type { BenchMode, MainSurface, MainViewMode, TabKind } from "./app/state";
import { createStore } from "./store";

export type FindPane = "main" | "bench";

export type FindTarget =
  | { kind: "chat" }
  | { kind: "main-wiki"; key: string }
  | { kind: "bench-tab"; key: string; tabId: string; tabKind: TabKind };

export const MAIN_WIKI_FIND_KEY = "main-wiki";
export const DOC_FIND_HIGHLIGHT_ALL = "pf-doc-find";
export const DOC_FIND_HIGHLIGHT_ACTIVE = "pf-doc-find-active";

const FINDABLE_TAB_KINDS: ReadonlySet<TabKind> = new Set<TabKind>(["page", "wiki", "file"]);

export function benchTabFindKey(tabId: string): string {
  return `bench-tab:${tabId}`;
}

export function isFindableTabKind(kind: TabKind | undefined | null): kind is TabKind {
  return typeof kind === "string" && FINDABLE_TAB_KINDS.has(kind);
}

export interface ResolveFindTargetInput {
  bench: BenchMode;
  lastActivePane: FindPane;
  mainSurface: MainSurface;
  mainViewMode: MainViewMode;
  activeTab: { id: string; kind: TabKind } | null;
}

/**
 * Resolves which surface should receive Cmd/Ctrl+F based on layout posture and last focus/pointer pane.
 */
export function resolveFindTarget(input: ResolveFindTargetInput): FindTarget | null {
  const { bench, lastActivePane, mainSurface, mainViewMode, activeTab } = input;

  if (bench === "full") {
    if (activeTab && isFindableTabKind(activeTab.kind)) {
      return {
        kind: "bench-tab",
        key: benchTabFindKey(activeTab.id),
        tabId: activeTab.id,
        tabKind: activeTab.kind,
      };
    }
    return null;
  }

  const effectivePane: FindPane = bench === "closed" ? "main" : lastActivePane;

  if (effectivePane === "bench") {
    if (activeTab && isFindableTabKind(activeTab.kind)) {
      return {
        kind: "bench-tab",
        key: benchTabFindKey(activeTab.id),
        tabId: activeTab.id,
        tabKind: activeTab.kind,
      };
    }
    return null;
  }

  if (mainSurface === "wiki") {
    return { kind: "main-wiki", key: MAIN_WIKI_FIND_KEY };
  }

  if (mainSurface === "main" && mainViewMode === "chat") {
    return { kind: "chat" };
  }

  return null;
}

export interface DocumentFindState {
  activePane: FindPane;
  openTargetKey: string | null;
  focusNonce: number;
  chatFocusNonce: number;
}

export const documentFindStore = createStore<DocumentFindState>({
  activePane: "main",
  openTargetKey: null,
  focusNonce: 0,
  chatFocusNonce: 0,
});

export function setActiveFindPane(pane: FindPane): void {
  if (documentFindStore.get().activePane === pane) return;
  documentFindStore.set({ activePane: pane });
}

const searchableFindTargets = new Map<string, number>();

export function registerSearchableFindTarget(targetKey: string): () => void {
  searchableFindTargets.set(targetKey, (searchableFindTargets.get(targetKey) ?? 0) + 1);
  return () => {
    const next = (searchableFindTargets.get(targetKey) ?? 1) - 1;
    if (next <= 0) {
      searchableFindTargets.delete(targetKey);
      closeDocumentFind(targetKey);
    } else {
      searchableFindTargets.set(targetKey, next);
    }
  };
}

export function isSearchableFindTarget(targetKey: string): boolean {
  return (searchableFindTargets.get(targetKey) ?? 0) > 0;
}

export function openDocumentFind(
  targetKey: string,
  opts?: { requireRegistered?: boolean },
): boolean {
  const requireRegistered = opts?.requireRegistered ?? true;
  if (requireRegistered && !isSearchableFindTarget(targetKey)) {
    return false;
  }
  documentFindStore.set((s) => ({
    openTargetKey: targetKey,
    focusNonce: s.focusNonce + 1,
  }));
  return true;
}

export function closeDocumentFind(targetKey?: string): void {
  const cur = documentFindStore.get();
  if (targetKey && cur.openTargetKey !== targetKey) return;
  if (cur.openTargetKey === null) return;
  documentFindStore.set({ openTargetKey: null });
}

export function requestChatFindFocus(): void {
  documentFindStore.set((s) => ({
    openTargetKey: null,
    chatFocusNonce: s.chatFocusNonce + 1,
  }));
}

export function isDocumentFindOpen(): boolean {
  const key = documentFindStore.get().openTargetKey;
  return key !== null && isSearchableFindTarget(key);
}

export function resetDocumentFindState(): void {
  searchableFindTargets.clear();
  documentFindStore.set({
    activePane: "main",
    openTargetKey: null,
    focusNonce: 0,
    chatFocusNonce: 0,
  });
}

/** Infers which pane (`main` or `bench`) contains an event target, if any. */
export function inferFindPaneFromTarget(target: EventTarget | null): FindPane | null {
  if (!(target instanceof Element)) return null;
  if (target.closest("[data-pf-bench]")) return "bench";
  if (target.closest("[data-pf-main]")) return "main";
  return null;
}

// ----- Non-mutating DOM range search & CSS Custom Highlight manager ------------------

const EXCLUDED_SELECTOR = [
  "[data-document-find-bar]",
  "[data-find-exclude]",
  "[aria-hidden='true']",
  "[hidden]",
  "svg",
  "style",
  "script",
  "noscript",
  "template",
  "textarea",
  "input",
  "select",
  "button",
  "[role='toolbar']",
  "[role='dialog']",
  ".md-code-head",
  ".md-mermaid-actions",
  ".md-mermaid-fallback-head",
].join(",");

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

function isInsideHiddenElement(node: Element, stopAt: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== stopAt) {
    if (cur.hasAttribute("hidden") || cur.getAttribute("aria-hidden") === "true") return true;
    const inlineDisplay = (cur as HTMLElement).style?.display;
    const inlineVis = (cur as HTMLElement).style?.visibility;
    if (inlineDisplay === "none" || inlineVis === "hidden") return true;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function closestBlockContainer(node: Node, root: Element): Element {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    if (BLOCK_TAGS.has(cur.tagName)) return cur;
    cur = cur.parentElement;
  }
  return root;
}

interface TextSegment {
  nodes: { node: Text; start: number; end: number }[];
  text: string;
}

function collectTextSegments(root: Element): TextSegment[] {
  const doc = root.ownerDocument;
  const segments: TextSegment[] = [];
  let currentBlock: Element | null = null;
  let currentSegment: TextSegment | null = null;

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!(node instanceof Text) || !node.data) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(EXCLUDED_SELECTOR)) return NodeFilter.FILTER_REJECT;
      // Ensure an excluded ancestor strictly inside `root` wasn't bypassed.
      if (isInsideHiddenElement(parent, root)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let n = walker.nextNode();
  while (n) {
    if (n instanceof Text && n.data.length > 0) {
      const block = closestBlockContainer(n, root);
      if (block !== currentBlock || !currentSegment) {
        currentBlock = block;
        currentSegment = { nodes: [], text: "" };
        segments.push(currentSegment);
      }
      const start = currentSegment.text.length;
      currentSegment.text += n.data;
      currentSegment.nodes.push({ node: n, start, end: currentSegment.text.length });
    }
    n = walker.nextNode();
  }

  return segments;
}

export function findCaseInsensitiveSpans(haystack: string, needleRaw: string): [number, number][] {
  const needle = needleRaw.toLowerCase();
  if (!needle) return [];
  const lower = haystack.toLowerCase();
  const spans: [number, number][] = [];

  if (lower.length === haystack.length) {
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      spans.push([idx, idx + needle.length]);
      idx = lower.indexOf(needle, idx + needle.length);
    }
    return spans;
  }

  // Fallback for Unicode characters whose lowercase expansion changes string length (e.g. 'İ' -> "i\u0307").
  const lowerChars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  for (let i = 0; i < haystack.length; i++) {
    const ch = haystack[i] ?? "";
    const lch = ch.toLowerCase();
    for (let j = 0; j < lch.length; j++) {
      lowerChars.push(lch[j] ?? "");
      origStarts.push(i);
      origEnds.push(i + 1);
    }
  }
  const normalized = lowerChars.join("");
  let idx = normalized.indexOf(needle);
  while (idx !== -1) {
    const startOff = origStarts[idx] ?? 0;
    const endOff = origEnds[idx + needle.length - 1] ?? startOff;
    if (endOff > startOff) spans.push([startOff, endOff]);
    idx = normalized.indexOf(needle, idx + needle.length);
  }
  return spans;
}

function segmentOffsetToNodePos(
  nodes: TextSegment["nodes"],
  offset: number,
  isEnd: boolean,
): { node: Text; offset: number } | null {
  for (const entry of nodes) {
    if (isEnd) {
      if (offset <= entry.end && offset >= entry.start) {
        return { node: entry.node, offset: offset - entry.start };
      }
    } else if (offset < entry.end && offset >= entry.start) {
      return { node: entry.node, offset: offset - entry.start };
    }
  }
  const last = nodes[nodes.length - 1];
  if (last && offset === last.end) {
    return { node: last.node, offset: last.node.data.length };
  }
  return null;
}

/** Finds all case-insensitive non-overlapping DOM `Range` matches inside `root` without mutating it. */
export function findTextRanges(root: Element, query: string): Range[] {
  const trimmed = query;
  if (!trimmed || !trimmed.trim()) return [];
  const doc = root.ownerDocument;
  const segments = collectTextSegments(root);
  const ranges: Range[] = [];

  for (const seg of segments) {
    const spans = findCaseInsensitiveSpans(seg.text, trimmed);
    for (const [s, e] of spans) {
      const startPos = segmentOffsetToNodePos(seg.nodes, s, false);
      const endPos = segmentOffsetToNodePos(seg.nodes, e, true);
      if (!startPos || !endPos) continue;
      const range = doc.createRange();
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(endPos.node, endPos.offset);
      ranges.push(range);
    }
  }
  return ranges;
}

export interface TextareaMatch {
  start: number;
  end: number;
  line: number;
}

/** Finds case-insensitive matches inside a plain textarea value without mutating it. */
export function findTextareaMatches(text: string, query: string): TextareaMatch[] {
  if (!query || !query.trim()) return [];
  const spans = findCaseInsensitiveSpans(text, query);
  const matches: TextareaMatch[] = [];
  let lastEnd = 0;
  let line = 0;
  for (const [start, end] of spans) {
    for (let i = lastEnd; i < start; i++) {
      if (text.charCodeAt(i) === 10) line += 1;
    }
    lastEnd = start;
    matches.push({ start, end, line });
  }
  return matches;
}

/** Steps a match index cleanly with wrap-around in both directions. */
export function stepMatchIndex(current: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  return (((current + delta) % total) + total) % total;
}

// ----- Highlight API wrapper with ownership safety -----------------------------------

interface HighlightLike {
  priority?: number;
  add?(range: AbstractRange): unknown;
}

interface HighlightRegistryLike {
  set(name: string, highlight: HighlightLike): void;
  delete(name: string): boolean;
}

type CssWithHighlights = typeof CSS & {
  highlights?: HighlightRegistryLike;
};

type HighlightCtor = new (...ranges: AbstractRange[]) => HighlightLike;

function getHighlightRegistry(): {
  registry: HighlightRegistryLike;
  HighlightCtor: HighlightCtor;
} | null {
  if (typeof globalThis === "undefined") return null;
  const css = (globalThis as { CSS?: CssWithHighlights }).CSS;
  const ctor = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!css?.highlights || typeof ctor !== "function") return null;
  return { registry: css.highlights, HighlightCtor: ctor };
}

export function supportsCssHighlights(): boolean {
  return getHighlightRegistry() !== null;
}

let activeHighlightOwner: string | null = null;

/**
 * Applies non-mutating CSS Custom Highlights for the given owner.
 * Splits matches into `pf-doc-find` (inactive) and `pf-doc-find-active` (active)
 * so colors never double-composite. Returns true if CSS Custom Highlights were applied.
 */
export function applyCssHighlights(
  owner: string,
  ranges: readonly Range[],
  activeIndex: number,
): boolean {
  const api = getHighlightRegistry();
  if (!api) return false;
  const { registry, HighlightCtor } = api;

  activeHighlightOwner = owner;

  if (ranges.length === 0) {
    registry.delete(DOC_FIND_HIGHLIGHT_ALL);
    registry.delete(DOC_FIND_HIGHLIGHT_ACTIVE);
    return true;
  }

  const clamped = Math.max(0, Math.min(ranges.length - 1, activeIndex));
  const inactive: Range[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r && i !== clamped) inactive.push(r);
  }
  const active = ranges[clamped];

  if (inactive.length > 0) {
    const allHl = new HighlightCtor();
    if (typeof allHl.add === "function") {
      for (const r of inactive) allHl.add(r);
      allHl.priority = 1;
      registry.set(DOC_FIND_HIGHLIGHT_ALL, allHl);
    } else {
      registry.delete(DOC_FIND_HIGHLIGHT_ALL);
      return false;
    }
  } else {
    registry.delete(DOC_FIND_HIGHLIGHT_ALL);
  }

  if (active) {
    const activeHl = new HighlightCtor(active);
    activeHl.priority = 2;
    registry.set(DOC_FIND_HIGHLIGHT_ACTIVE, activeHl);
  } else {
    registry.delete(DOC_FIND_HIGHLIGHT_ACTIVE);
  }
  return true;
}

/** Clears CSS Custom Highlights only when called by the current owner (or unconditionally if omitted). */
export function clearCssHighlights(owner?: string): void {
  if (owner !== undefined && activeHighlightOwner !== null && activeHighlightOwner !== owner) {
    return;
  }
  activeHighlightOwner = null;
  const api = getHighlightRegistry();
  if (!api) return;
  api.registry.delete(DOC_FIND_HIGHLIGHT_ALL);
  api.registry.delete(DOC_FIND_HIGHLIGHT_ACTIVE);
}

export interface FallbackHighlightRect {
  key: string;
  top: number;
  left: number;
  width: number;
  height: number;
  active: boolean;
}

/**
 * Computes scroll-container-relative overlay rectangles for non-`CSS.highlights` engines.
 * Never mutates the searched DOM nodes.
 */
export function computeFallbackRects(
  ranges: readonly Range[],
  activeIndex: number,
  scrollEl: HTMLElement,
): FallbackHighlightRect[] {
  const scrollRect = scrollEl.getBoundingClientRect();
  const baseTop = scrollEl.scrollTop - scrollRect.top;
  const baseLeft = scrollEl.scrollLeft - scrollRect.left;
  const rects: FallbackHighlightRect[] = [];
  const clamped = Math.max(0, Math.min(ranges.length - 1, activeIndex));

  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (!range || typeof range.getClientRects !== "function") continue;
    const isActive = i === clamped;
    const clientRects = range.getClientRects();
    for (let j = 0; j < clientRects.length; j++) {
      const cr = clientRects[j];
      if (!cr || cr.width <= 0 || cr.height <= 0) continue;
      rects.push({
        key: `r-${i}-${j}`,
        top: cr.top + baseTop,
        left: cr.left + baseLeft,
        width: cr.width,
        height: cr.height,
        active: isActive,
      });
    }
  }
  return rects;
}

/** Scrolls `range` cleanly into view inside `scrollEl` with balanced top/bottom margin. */
export function scrollRangeIntoView(
  range: Range,
  scrollEl: HTMLElement,
  opts?: { topClearance?: number; bottomClearance?: number },
): void {
  if (typeof range.getBoundingClientRect !== "function") return;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  const containerRect = scrollEl.getBoundingClientRect();
  const topClearance = opts?.topClearance ?? 24;
  const bottomClearance = opts?.bottomClearance ?? 28;

  const isAbove = rect.top < containerRect.top + topClearance;
  const isBelow = rect.bottom > containerRect.bottom - bottomClearance;
  if (!isAbove && !isBelow) return;

  const desiredOffset = Math.max(topClearance, Math.round(containerRect.height * 0.36));
  const delta = rect.top - (containerRect.top + desiredOffset);
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const targetTop = Math.max(0, Math.min(maxScroll, scrollEl.scrollTop + delta));

  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (typeof scrollEl.scrollTo === "function") {
    scrollEl.scrollTo({ top: targetTop, behavior: reduced ? "auto" : "smooth" });
  } else {
    scrollEl.scrollTop = targetTop;
  }
}

/** Scrolls a `<textarea>` to approximately show the match line without stealing input focus. */
export function scrollTextareaMatchIntoView(
  textarea: HTMLTextAreaElement,
  match: TextareaMatch,
): void {
  const computed =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(textarea)
      : null;
  const fontSize = Number.parseFloat(computed?.fontSize || "12") || 12;
  const rawLineHeight = computed?.lineHeight || "";
  const lineHeight = rawLineHeight.endsWith("px")
    ? Number.parseFloat(rawLineHeight) || fontSize * 1.6
    : fontSize * 1.6;
  const paddingTop = Number.parseFloat(computed?.paddingTop || "12") || 12;
  const targetY = paddingTop + match.line * lineHeight;
  const viewTop = textarea.scrollTop + 56;
  const viewBottom = textarea.scrollTop + textarea.clientHeight - 32;
  if (targetY >= viewTop && targetY <= viewBottom) return;
  const maxScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
  textarea.scrollTop = Math.max(0, Math.min(maxScroll, targetY - textarea.clientHeight * 0.36));
}
