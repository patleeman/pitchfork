import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { setOverlayOpen, ui } from "../lib/app";
import {
  applyCssHighlights,
  clearCssHighlights,
  closeDocumentFind,
  computeFallbackRects,
  documentFindStore,
  type FallbackHighlightRect,
  findTextareaMatches,
  findTextRanges,
  registerSearchableFindTarget,
  scrollRangeIntoView,
  scrollTextareaMatchIntoView,
  stepMatchIndex,
  supportsCssHighlights,
  type TextareaMatch,
} from "../lib/document-find";
import { useStore } from "../lib/store";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

export interface DocumentFindBarProps {
  /** Unique target key for this document surface (e.g. `main-wiki` or `bench-tab:<id>`). */
  targetKey: string;
  /** False when the tab/surface is mounted but hidden. */
  active: boolean;
  /** Root element whose text nodes are searched (never mutated). */
  contentRef: RefObject<HTMLElement | null>;
  /** Scroll container used to scroll active matches into view (and anchor fallback rects). */
  scrollRef: RefObject<HTMLElement | null>;
  /** Optional raw textarea when searching an edit-mode Markdown/code textarea. */
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  /** Changing this forces an immediate re-scan (e.g. page switch, mode switch, file load). */
  contentKey?: string;
  /** Placeholder copy for the query input. */
  placeholder?: string;
  /** Accessible label for the search landmark. */
  ariaLabel?: string;
  /** Extra classes for positioning adjustments. */
  className?: string;
}

const MAX_OBSERVER_DELAY_MS = 90;

export const DocumentFindBar = memo(function DocumentFindBar({
  targetKey,
  active,
  contentRef,
  scrollRef,
  textareaRef,
  contentKey = "",
  placeholder = "Find in document…",
  ariaLabel = "Find in document",
  className,
}: DocumentFindBarProps) {
  const openTargetKey = useStore(documentFindStore, (s) => s.openTargetKey);
  const focusNonce = useStore(documentFindStore, (s) => s.focusNonce);
  const isOpen = active && openTargetKey === targetKey;

  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [matchIdx, setMatchIdx] = useState(0);
  const [fallbackRects, setFallbackRects] = useState<FallbackHighlightRect[]>([]);

  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const taMatchesRef = useRef<TextareaMatch[]>([]);
  const queryRef = useRef(query);
  queryRef.current = query;
  const matchIdxRef = useRef(matchIdx);
  matchIdxRef.current = matchIdx;
  const lastQueryForResetRef = useRef("");
  const lastContentKeyRef = useRef(contentKey);
  const fallbackHostRef = useRef<HTMLDivElement | null>(null);
  const useFallback = !supportsCssHighlights();

  const clearHighlights = useCallback(() => {
    rangesRef.current = [];
    taMatchesRef.current = [];
    clearCssHighlights(targetKey);
    setFallbackRects([]);
  }, [targetKey]);

  const paintAndOptionallyScroll = useCallback(
    (nextIdx: number, shouldScroll: boolean) => {
      const ta = textareaRef?.current ?? null;
      if (ta) {
        clearCssHighlights(targetKey);
        setFallbackRects([]);
        const matches = taMatchesRef.current;
        const m = matches[nextIdx];
        if (shouldScroll && m) scrollTextareaMatchIntoView(ta, m);
        return;
      }

      const ranges = rangesRef.current;
      const scrollEl = scrollRef.current;
      if (shouldScroll && scrollEl && ranges[nextIdx]) {
        scrollRangeIntoView(ranges[nextIdx], scrollEl);
      }
      const applied = applyCssHighlights(targetKey, ranges, nextIdx);
      if (!applied && scrollEl) {
        setFallbackRects(computeFallbackRects(ranges, nextIdx, scrollEl));
      } else {
        setFallbackRects([]);
      }
    },
    [scrollRef, targetKey, textareaRef],
  );

  const runSearch = useCallback(
    (opts: { shouldScroll: boolean; resetIndex: boolean }) => {
      if (!isOpen) {
        clearHighlights();
        setMatchCount(0);
        setMatchIdx(0);
        return;
      }
      const q = queryRef.current;
      if (!q.trim()) {
        clearHighlights();
        setMatchCount(0);
        setMatchIdx(0);
        return;
      }

      const ta = textareaRef?.current ?? null;
      if (ta) {
        const matches = findTextareaMatches(ta.value, q);
        taMatchesRef.current = matches;
        rangesRef.current = [];
        const total = matches.length;
        const nextIdx =
          total === 0 ? 0 : opts.resetIndex ? 0 : Math.min(matchIdxRef.current, total - 1);
        setMatchCount(total);
        setMatchIdx(nextIdx);
        matchIdxRef.current = nextIdx;
        paintAndOptionallyScroll(nextIdx, opts.shouldScroll && total > 0);
        return;
      }

      const root = contentRef.current;
      if (!root) {
        clearHighlights();
        setMatchCount(0);
        setMatchIdx(0);
        return;
      }

      const ranges = findTextRanges(root, q);
      rangesRef.current = ranges;
      taMatchesRef.current = [];
      const total = ranges.length;
      const nextIdx =
        total === 0 ? 0 : opts.resetIndex ? 0 : Math.min(matchIdxRef.current, total - 1);
      setMatchCount(total);
      setMatchIdx(nextIdx);
      matchIdxRef.current = nextIdx;
      paintAndOptionallyScroll(nextIdx, opts.shouldScroll && total > 0);
    },
    [clearHighlights, contentRef, isOpen, paintAndOptionallyScroll, textareaRef],
  );

  const handleClose = useCallback(() => {
    clearHighlights();
    closeDocumentFind(targetKey);
  }, [clearHighlights, targetKey]);

  const step = useCallback(
    (delta: number) => {
      const total = textareaRef?.current ? taMatchesRef.current.length : rangesRef.current.length;
      if (total <= 0) return;
      const next = stepMatchIndex(matchIdxRef.current, total, delta);
      matchIdxRef.current = next;
      setMatchIdx(next);
      paintAndOptionallyScroll(next, true);
    },
    [paintAndOptionallyScroll, textareaRef],
  );

  // Register this mounted active surface so unavailable targets (loading/binary/error FileTab)
  // never receive stuck openTargetKey state.
  useEffect(() => {
    if (!active) return;
    return registerSearchableFindTarget(targetKey);
  }, [active, targetKey]);

  // Register overlay state only while visibly open in the active tab.
  useEffect(() => {
    const overlayKey = `doc-find-${targetKey}`;
    setOverlayOpen(overlayKey, isOpen);
    return () => setOverlayOpen(overlayKey, false);
  }, [isOpen, targetKey]);

  // Clear highlights when hidden, closed, or unmounted.
  useEffect(() => {
    if (!isOpen) clearHighlights();
    return () => clearHighlights();
  }, [isOpen, clearHighlights]);

  // Ensure openTargetKey never stays stuck when a tab is hidden or unmounted.
  useEffect(() => {
    if (!active) closeDocumentFind(targetKey);
  }, [active, targetKey]);

  useEffect(() => {
    return () => {
      closeDocumentFind(targetKey);
    };
  }, [targetKey]);

  // Re-focus and select query input whenever Cmd+F targets this open bar.
  useEffect(() => {
    if (!isOpen) return;
    void focusNonce;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [isOpen, focusNonce]);

  // Run search on open, query change, or contentKey change.
  useEffect(() => {
    if (!isOpen) return;
    const queryChanged = lastQueryForResetRef.current !== query;
    const keyChanged = lastContentKeyRef.current !== contentKey;
    lastQueryForResetRef.current = query;
    lastContentKeyRef.current = contentKey;
    runSearch({
      shouldScroll: queryChanged || keyChanged,
      resetIndex: queryChanged || keyChanged,
    });
  }, [isOpen, query, contentKey, runSearch]);

  // Live refresh when document text changes (Tiptap edits, Mermaid hydration, etc.) without losing index.
  useEffect(() => {
    if (!isOpen || !query.trim()) return;
    const ta = textareaRef?.current ?? null;
    if (ta) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onInput = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(
          () => runSearch({ shouldScroll: false, resetIndex: false }),
          MAX_OBSERVER_DELAY_MS,
        );
      };
      ta.addEventListener("input", onInput);
      return () => {
        ta.removeEventListener("input", onInput);
        if (timer) clearTimeout(timer);
      };
    }

    const root = contentRef.current;
    if (!root || typeof MutationObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => {
        const node = m.target instanceof Element ? m.target : m.target.parentElement;
        if (!node) return true;
        return !node.closest("[data-document-find-bar], [data-doc-find-fallback-layer]");
      });
      if (!relevant) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () => runSearch({ shouldScroll: false, resetIndex: false }),
        MAX_OBSERVER_DELAY_MS,
      );
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [isOpen, query, contentRef, textareaRef, runSearch]);

  // Global Cmd+G / Cmd+Shift+G and pane-scoped Escape while open and active.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      // Yield to higher-priority modals, dialogs, lightboxes, or command palette.
      if (ui.get().palette) return;
      const activeEl = document.activeElement;
      if (
        activeEl instanceof Element &&
        activeEl.closest("[role='dialog'], [data-mermaid-lightbox]")
      ) {
        return;
      }
      const insideThisBar =
        activeEl instanceof Element && Boolean(barRef.current?.contains(activeEl));
      const insideScroll =
        activeEl instanceof Element && Boolean(scrollRef.current?.contains(activeEl));
      if (!insideThisBar && !insideScroll) return;

      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.repeat && e.key.toLowerCase() === "g") {
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, step, handleClose, scrollRef]);

  // Create a non-mutating overlay layer inside scrollRef only when CSS.highlights is unavailable.
  useLayoutEffect(() => {
    if (!isOpen || !useFallback || !scrollRef.current || textareaRef?.current) {
      if (fallbackHostRef.current) {
        fallbackHostRef.current.remove();
        fallbackHostRef.current = null;
      }
      return;
    }
    const scrollEl = scrollRef.current;
    const host = document.createElement("div");
    host.setAttribute("data-doc-find-fallback-layer", "");
    host.setAttribute("aria-hidden", "true");
    host.className = "pointer-events-none absolute top-0 left-0 z-10 h-0 w-0 overflow-visible";
    scrollEl.appendChild(host);
    fallbackHostRef.current = host;

    const refresh = () => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) {
        setFallbackRects([]);
        return;
      }
      setFallbackRects(computeFallbackRects(ranges, matchIdxRef.current, scrollEl));
    };
    window.addEventListener("resize", refresh);
    return () => {
      window.removeEventListener("resize", refresh);
      host.remove();
      fallbackHostRef.current = null;
    };
  }, [isOpen, useFallback, scrollRef, textareaRef]);

  if (!isOpen) return null;

  const hasQuery = query.trim().length > 0;

  return (
    <>
      <search
        ref={barRef}
        data-document-find-bar=""
        aria-label={ariaLabel}
        className={cn(
          "flex shrink-0 items-center justify-end border-b border-border-seam/70 bg-surface-raised px-3.5 py-1.5 text-popover-foreground",
          className,
        )}
      >
        <div className="flex w-full max-w-[340px] items-center gap-1 rounded-[6px] border border-border-seam bg-background px-2 py-0.5 focus-within:border-input focus-within:ring-1 focus-within:ring-ring/30">
          <Search className="size-3.5 shrink-0 text-subtle-foreground" strokeWidth={1.75} />
          <input
            ref={inputRef}
            type="text"
            aria-label={ariaLabel}
            placeholder={placeholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                handleClose();
              } else if (e.key === "Enter") {
                e.preventDefault();
                step(e.shiftKey ? -1 : 1);
              }
            }}
            className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-subtle-foreground focus:outline-none"
          />
          <span
            data-document-find-count=""
            aria-live="polite"
            className="shrink-0 tabular-nums text-[11px] text-subtle-foreground"
          >
            {hasQuery ? (matchCount > 0 ? `${matchIdx + 1} / ${matchCount}` : "0 / 0") : ""}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-5"
            disabled={matchCount === 0}
            onClick={() => step(-1)}
            title="Previous match (Shift+Enter / ⌘⇧G)"
            aria-label="Previous match"
          >
            <ChevronUp className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-5"
            disabled={matchCount === 0}
            onClick={() => step(1)}
            title="Next match (Enter / ⌘G)"
            aria-label="Next match"
          >
            <ChevronDown className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-5"
            onClick={handleClose}
            title="Close find (Esc)"
            aria-label="Close find"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </search>

      {useFallback &&
        fallbackHostRef.current &&
        fallbackRects.length > 0 &&
        createPortal(
          fallbackRects.map((r) => (
            <div
              key={r.key}
              className={r.active ? "pf-doc-find-fallback-active" : "pf-doc-find-fallback-match"}
              style={{
                position: "absolute",
                top: r.top,
                left: r.left,
                width: r.width,
                height: r.height,
              }}
            />
          )),
          fallbackHostRef.current,
        )}
    </>
  );
});
