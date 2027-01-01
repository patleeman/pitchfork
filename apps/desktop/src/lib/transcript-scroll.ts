// Pure scroll and virtual-window math for the Main chat transcript.
// Kept DOM-free so every jump-up, sticky-bottom, hidden-mount, and blank-viewport
// invariant can be verified exhaustively in unit tests.

export const BOTTOM_THRESHOLD = 72;
export const DEFAULT_OVERSCAN = 8;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  clientWidth: number;
}

export interface VirtualWindowInput {
  count: number;
  offsets: Float64Array;
  totalHeight: number;
  scrollTop: number;
  viewportHeight: number;
  atBottom: boolean;
  overscan?: number;
  extraStart?: number;
  extraEnd?: number;
  /** Optional index that must remain mounted (e.g. active one-shot jump target). */
  requiredIndex?: number | null;
}

export interface VirtualWindow {
  startIdx: number;
  endIdx: number;
  rawStartIdx: number;
  topPad: number;
  bottomPad: number;
}

export function findIndexForOffset(offsets: Float64Array, count: number, y: number): number {
  let lo = 0;
  let hi = Math.max(0, count - 1);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((offsets[mid + 1] ?? 0) <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const {
    count,
    offsets,
    totalHeight,
    scrollTop,
    viewportHeight,
    atBottom,
    overscan = DEFAULT_OVERSCAN,
    extraStart = 0,
    extraEnd = 0,
    requiredIndex = null,
  } = input;

  if (count <= 0) {
    return { startIdx: 0, endIdx: -1, rawStartIdx: 0, topPad: 0, bottomPad: 0 };
  }

  const safeTotal = Number.isFinite(totalHeight) && totalHeight > 0 ? totalHeight : 0;
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
  const maxTop = Math.max(0, safeTotal - safeHeight);

  let top: number;
  let rawStart: number;
  let rawEnd: number;

  if (atBottom) {
    // When pinned at the bottom, always keep the tail mounted with bottomPad === 0
    // so live appends or estimate drift can never expose a blank bottom spacer.
    top = maxTop;
    rawStart = findIndexForOffset(offsets, count, top);
    rawEnd = count - 1;
  } else {
    const safeScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0;
    top = Math.min(Math.max(0, safeScrollTop), maxTop);
    const bot = top + Math.max(400, safeHeight);
    rawStart = findIndexForOffset(offsets, count, top);
    rawEnd = findIndexForOffset(offsets, count, bot);
  }

  let s = Math.max(0, rawStart - overscan - Math.max(0, extraStart));
  let e = atBottom ? count - 1 : Math.min(count - 1, rawEnd + overscan + Math.max(0, extraEnd));

  if (requiredIndex !== null && requiredIndex >= 0 && requiredIndex < count) {
    s = Math.min(s, Math.max(0, requiredIndex - 2));
    e = Math.max(e, Math.min(count - 1, requiredIndex + 2));
  }

  const topPad = Math.max(0, offsets[s] ?? 0);
  const bottomPad = atBottom ? 0 : Math.max(0, safeTotal - (offsets[e + 1] ?? safeTotal));

  return {
    startIdx: s,
    endIdx: e,
    rawStartIdx: rawStart,
    topPad,
    bottomPad,
  };
}

export interface StickyBottomDecision {
  atBottom: boolean;
  shouldSnapBottom: boolean;
  cancelProgrammatic: boolean;
}

export function decideStickyBottom(params: {
  prev: ScrollMetrics | null;
  next: ScrollMetrics;
  wasAtBottom: boolean;
  programmatic: boolean;
  programmaticTargetTop?: number | null;
  scrollingToBottom: boolean;
  userScrolledUp: boolean;
  threshold?: number;
}): StickyBottomDecision {
  const {
    prev,
    next,
    wasAtBottom,
    programmatic,
    programmaticTargetTop = null,
    scrollingToBottom,
    userScrolledUp,
    threshold = BOTTOM_THRESHOLD,
  } = params;

  // Never clobber sticky state while hidden (`display: none` reports 0x0).
  if (next.clientWidth <= 0 || next.clientHeight <= 0) {
    return { atBottom: wasAtBottom, shouldSnapBottom: false, cancelProgrammatic: false };
  }

  const distFromBottom = next.scrollHeight - (next.scrollTop + next.clientHeight);
  const movedUp = Boolean(prev && next.scrollTop < prev.scrollTop - 2);
  const hasPrev = Boolean(prev && prev.clientWidth > 0 && prev.clientHeight > 0);
  const shrunkViewport = Boolean(hasPrev && prev && next.clientHeight < prev.clientHeight - 1);
  const resizedWidth = Boolean(hasPrev && prev && next.clientWidth !== prev.clientWidth);
  const grewContent = Boolean(hasPrev && prev && next.scrollHeight > prev.scrollHeight + 1);
  const movedPastProgrammaticTarget =
    programmatic &&
    programmaticTargetTop !== null &&
    Number.isFinite(programmaticTargetTop) &&
    next.scrollTop < programmaticTargetTop - 4;

  // Explicit upward user intent or scrolling upward past the last programmatic target
  // MUST win immediately over any renewed programmatic/streaming window.
  if (userScrolledUp && (movedUp || movedPastProgrammaticTarget || distFromBottom >= 4)) {
    return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true };
  }
  if (movedPastProgrammaticTarget && !shrunkViewport && !resizedWidth) {
    return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true };
  }

  if (distFromBottom < threshold) {
    return { atBottom: true, shouldSnapBottom: false, cancelProgrammatic: false };
  }

  if (scrollingToBottom) {
    return { atBottom: true, shouldSnapBottom: false, cancelProgrammatic: false };
  }

  if (programmatic) {
    if (movedUp && !shrunkViewport && !resizedWidth) {
      return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true };
    }
    return { atBottom: wasAtBottom, shouldSnapBottom: wasAtBottom, cancelProgrammatic: false };
  }

  if (!wasAtBottom) {
    return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: false };
  }

  if (!hasPrev) {
    return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: false };
  }

  if (movedUp && !shrunkViewport && !resizedWidth) {
    return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true };
  }

  // Composer growth, reply-chip trays, split-pane width reflows, or >72px live
  // appends change dimensions without the user scrolling up — stay pinned at bottom.
  if (shrunkViewport || resizedWidth || grewContent) {
    return { atBottom: true, shouldSnapBottom: true, cancelProgrammatic: false };
  }

  return { atBottom: false, shouldSnapBottom: false, cancelProgrammatic: false };
}

export function shouldHandleJump(
  lastHandledNonce: number | null,
  jump: { key: string; nonce: number } | null,
): boolean {
  return jump !== null && jump.nonce !== lastHandledNonce;
}

export interface CoverageAdjustment {
  expandStart: number;
  expandEnd: number;
  blank: boolean;
  hasGap: boolean;
}

export function computeCoverageAdjustment(params: {
  startIdx: number;
  endIdx: number;
  count: number;
  viewTop: number;
  viewBot: number;
  renderedTop: number;
  renderedBot: number;
  step?: number;
}): CoverageAdjustment {
  const { startIdx, endIdx, count, viewTop, viewBot, renderedTop, renderedBot, step = 12 } = params;
  if (count <= 0 || endIdx < startIdx) {
    return { expandStart: 0, expandEnd: 0, blank: false, hasGap: false };
  }
  const missingTop = startIdx > 0 && renderedTop > viewTop + 2;
  const missingBottom = endIdx < count - 1 && renderedBot < viewBot - 2;
  const blank = renderedBot <= viewTop || renderedTop >= viewBot;
  const expandStart = missingTop ? Math.min(startIdx, blank ? step * 2 : step) : 0;
  const expandEnd = missingBottom ? Math.min(count - 1 - endIdx, blank ? step * 2 : step) : 0;
  return {
    expandStart,
    expandEnd,
    blank: blank && (missingTop || missingBottom),
    hasGap: missingTop || missingBottom,
  };
}

export function computeTopAnchorDelta(anchorOffsetTop: number, currentOffsetTop: number): number {
  const delta = currentOffsetTop - anchorOffsetTop;
  return Math.abs(delta) >= 1 ? delta : 0;
}

export function clampScrollTop(target: number, scrollHeight: number, clientHeight: number): number {
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (!Number.isFinite(target)) return 0;
  return Math.min(Math.max(0, target), maxScroll);
}
