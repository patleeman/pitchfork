import { Quote } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addComposerPill, ui } from "../../lib/app";
import { parseEmojiReactions, reactionTooltip } from "../../lib/reactions";
import { useStore } from "../../lib/store";
import { focusComposerInput } from "./shared";

export interface SelectionQuoteState {
  x: number;
  y: number;
  wrapWidth: number;
  entryId: string;
  seq?: number;
  snippet: string;
}

/** Tracks partial text selections inside the Main transcript and computes floating Quote + emoji position. */
export function useSelectionQuote(
  scrollRef: RefObject<HTMLDivElement | null>,
  wrapRef: RefObject<HTMLDivElement | null>,
  disabled: boolean,
): [SelectionQuoteState | null, () => void] {
  const [quoteFloat, setQuoteFloat] = useState<SelectionQuoteState | null>(null);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const wrapEl = wrapRef.current;
    if (!scrollEl || !wrapEl || disabled) {
      setQuoteFloat(null);
      return;
    }

    const inspectSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setQuoteFloat(null);
        return;
      }
      const selectedText = sel.toString().replace(/\s+/g, " ").trim();
      if (selectedText.length < 3) {
        setQuoteFloat(null);
        return;
      }
      const anchorNode = sel.anchorNode;
      const hostEl = (
        anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement
      )?.closest<HTMLElement>("[data-msg-id]");
      if (!hostEl || !scrollEl.contains(hostEl)) {
        setQuoteFloat(null);
        return;
      }
      const entryId = hostEl.dataset.msgId;
      if (!entryId) {
        setQuoteFloat(null);
        return;
      }
      const seqRaw = hostEl.dataset.msgSeq;
      const seq = seqRaw ? Number(seqRaw) : undefined;
      const rangeRect = sel.getRangeAt(0).getBoundingClientRect();
      const wrapRect = wrapEl.getBoundingClientRect();
      if (rangeRect.width === 0 && rangeRect.height === 0) {
        setQuoteFloat(null);
        return;
      }
      const x = rangeRect.left - wrapRect.left + rangeRect.width / 2;
      const y = Math.max(40, rangeRect.top - wrapRect.top - 36);
      setQuoteFloat({
        x,
        y,
        wrapWidth: wrapRect.width,
        entryId,
        ...(seq !== undefined && Number.isFinite(seq) ? { seq } : {}),
        snippet:
          selectedText.length > 180 ? `${selectedText.slice(0, 179).trimEnd()}…` : selectedText,
      });
    };

    const onClear = () => setQuoteFloat(null);
    const onOutsideMouseDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.("[data-selection-quote-toolbar]")) return;
      if (scrollEl.contains(target as Node)) return;
      setQuoteFloat(null);
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setQuoteFloat(null);
    };
    scrollEl.addEventListener("mouseup", inspectSelection);
    scrollEl.addEventListener("keyup", inspectSelection);
    scrollEl.addEventListener("scroll", onClear, { passive: true });
    document.addEventListener("mousedown", onOutsideMouseDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      scrollEl.removeEventListener("mouseup", inspectSelection);
      scrollEl.removeEventListener("keyup", inspectSelection);
      scrollEl.removeEventListener("scroll", onClear);
      document.removeEventListener("mousedown", onOutsideMouseDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [scrollRef, wrapRef, disabled]);

  return [quoteFloat, () => setQuoteFloat(null)];
}

export function SelectionQuoteToolbar({
  quoteFloat,
  onClear,
}: {
  quoteFloat: SelectionQuoteState;
  onClear: () => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [clampedLeft, setClampedLeft] = useState(quoteFloat.x);
  const reactionsPrefs = useStore(ui, (s) => s.reactions);
  const emojiItems = useMemo(
    () =>
      reactionsPrefs.showInSelectionMenu ? parseEmojiReactions(reactionsPrefs.emojiItems) : [],
    [reactionsPrefs.showInSelectionMenu, reactionsPrefs.emojiItems],
  );

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    const width = el?.getBoundingClientRect().width ?? 0;
    const wrapWidth = quoteFloat.wrapWidth || Number.POSITIVE_INFINITY;
    const pad = 8;
    const half = width > 0 ? width / 2 : 0;
    if (Number.isFinite(wrapWidth) && width > 0 && wrapWidth > width + pad * 2) {
      setClampedLeft(Math.max(half + pad, Math.min(wrapWidth - half - pad, quoteFloat.x)));
    } else if (Number.isFinite(wrapWidth) && width > 0) {
      setClampedLeft(wrapWidth / 2);
    } else {
      setClampedLeft(quoteFloat.x);
    }
  }, [quoteFloat.x, quoteFloat.wrapWidth]);

  const commit = (pill: { kind: "quote" | "emoji"; emoji?: string; label?: string }) => {
    addComposerPill({
      kind: pill.kind,
      entryId: quoteFloat.entryId,
      ...(quoteFloat.seq !== undefined ? { seq: quoteFloat.seq } : {}),
      snippet: quoteFloat.snippet,
      ...(pill.emoji ? { emoji: pill.emoji } : {}),
      ...(pill.label ? { label: pill.label } : {}),
    });
    window.getSelection()?.removeAllRanges();
    onClear();
    focusComposerInput();
  };

  return (
    <div
      ref={toolbarRef}
      data-selection-quote-toolbar=""
      role="toolbar"
      aria-label="Quote or react to selected text"
      className="absolute z-30 inline-flex h-8 max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-popover p-0.5 text-popover-foreground shadow-md"
      style={{ left: clampedLeft, top: quoteFloat.y }}
    >
      <button
        type="button"
        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        title="Insert quote pill into composer"
        onMouseDown={(e) => {
          e.preventDefault();
          commit({ kind: "quote" });
        }}
      >
        <Quote className="size-3 text-timeline-accent" />
        <span>Quote</span>
      </button>

      {emojiItems.length > 0 && (
        <>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-border-seam" aria-hidden="true" />
          {emojiItems.map((item) => {
            const tooltip = reactionTooltip(
              item,
              quoteFloat.seq !== undefined ? `quote from #${quoteFloat.seq}` : "quote selection",
            );
            return (
              <button
                key={item.key}
                type="button"
                data-selection-reaction={item.emoji}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[14px] leading-none transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                title={tooltip}
                aria-label={tooltip}
                onMouseDown={(e) => {
                  e.preventDefault();
                  commit({ kind: "emoji", emoji: item.emoji, label: item.label });
                }}
              >
                <span aria-hidden="true">{item.emoji}</span>
              </button>
            );
          })}
        </>
      )}
    </div>
  );
}
