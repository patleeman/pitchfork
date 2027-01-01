import { useEffect, useState } from "react";

export const NARROW_VIEWPORT_MAX_PX = 768;
export const NARROW_VIEWPORT_QUERY = `(max-width: ${NARROW_VIEWPORT_MAX_PX}px)`;

export function isNarrowViewportWidth(width: number): boolean {
  return Number.isFinite(width) && width <= NARROW_VIEWPORT_MAX_PX;
}

export interface MobileRailVisibility {
  mode: "hidden" | "inline" | "overlay";
  showBackdrop: boolean;
}

/**
 * Pure helper deciding whether the left rail sits inline (desktop), opens as an
 * overlay drawer (narrow viewport with toggle open), or stays hidden.
 */
export function resolveRailVisibility(
  isNarrow: boolean,
  mobileRailOpen: boolean,
  isFull: boolean,
): MobileRailVisibility {
  if (isFull) return { mode: "hidden", showBackdrop: false };
  if (!isNarrow) return { mode: "inline", showBackdrop: false };
  if (mobileRailOpen) return { mode: "overlay", showBackdrop: true };
  return { mode: "hidden", showBackdrop: false };
}

/**
 * Computes Main/Workbench pane widths. On narrow viewports a docked Workbench
 * takes the full width instead of crushing both panes into ~190px strips.
 */
export function resolvePaneWidths(
  isNarrow: boolean,
  benchOpen: boolean,
  isFull: boolean,
  effectiveBenchPct: number,
): { mainWidth: string; benchWidth: string; hideMainForBench: boolean; showResizer: boolean } {
  if (!benchOpen) {
    return { mainWidth: "100%", benchWidth: "0%", hideMainForBench: false, showResizer: false };
  }
  if (isFull || isNarrow) {
    return { mainWidth: "0%", benchWidth: "100%", hideMainForBench: true, showResizer: false };
  }
  return {
    mainWidth: `${100 - effectiveBenchPct}%`,
    benchWidth: `${effectiveBenchPct}%`,
    hideMainForBench: false,
    showResizer: true,
  };
}

function readNarrowMatch(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(NARROW_VIEWPORT_QUERY).matches;
  }
  return isNarrowViewportWidth(window.innerWidth);
}

/** Tracks whether the viewport is narrow (`<= 768px`) for mobile rail collapse. */
export function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(readNarrowMatch);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(NARROW_VIEWPORT_QUERY);
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  return narrow;
}

/**
 * Handles Escape inside a nested inline form (such as New Project) so it closes
 * only the inline form without dismissing an enclosing overlay drawer.
 */
export function handleNestedFormEscape(
  event: { key: string; preventDefault: () => void; stopPropagation: () => void },
  onClose: () => void,
): boolean {
  if (event.key !== "Escape") return false;
  event.preventDefault();
  event.stopPropagation();
  onClose();
  return true;
}

/** True when a window-level Escape keydown should dismiss the mobile overlay drawer. */
export function shouldDismissDrawerOnEscape(event: {
  key: string;
  defaultPrevented: boolean;
}): boolean {
  return event.key === "Escape" && !event.defaultPrevented;
}

/**
 * Computes the next element to focus when trapping Tab / Shift+Tab inside an
 * overlay drawer. Returns null when the browser's default tab step stays inside.
 */
export function nextDrawerTrapTarget<T>(
  focusable: readonly T[],
  active: T | null,
  shiftKey: boolean,
  containsActive: boolean,
): T | null {
  if (focusable.length === 0) return null;
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  if (shiftKey) {
    if (!active || active === first || !containsActive) return last;
  } else if (!active || active === last || !containsActive) {
    return first;
  }
  return null;
}
