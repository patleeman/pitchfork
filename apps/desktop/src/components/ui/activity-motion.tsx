// Ported from BB Studio (MIT License) — packages/shared-ui/src/components/ui/activity-motion.tsx
import { type AriaAttributes, type CSSProperties, type ReactNode, useCallback } from "react";
import { cn } from "./utils";

export type ActivityMotionKind = "pulse" | "shine" | "spin" | "sweep";

const MOTION_CLASS: Record<ActivityMotionKind, string> = {
  pulse: "bb-motion-pulse",
  shine: "bb-motion-shine",
  spin: "bb-motion-spin",
  sweep: "bb-motion-sweep",
};

const OFFSCREEN_ATTRIBUTE = "data-motion-offscreen";
const DOCUMENT_HIDDEN_ATTRIBUTE = "data-bb-document-hidden";

let offscreenObserver: IntersectionObserver | null = null;
let documentVisibilityTracked = false;

function trackDocumentVisibility(): void {
  if (documentVisibilityTracked || typeof document === "undefined") return;
  documentVisibilityTracked = true;
  const sync = () => {
    document.documentElement.toggleAttribute(
      DOCUMENT_HIDDEN_ATTRIBUTE,
      document.visibilityState === "hidden",
    );
  };
  sync();
  document.addEventListener("visibilitychange", sync);
}

function observeOffscreen(element: Element): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  trackDocumentVisibility();
  offscreenObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      entry.target.toggleAttribute(OFFSCREEN_ATTRIBUTE, !entry.isIntersecting);
    }
  });
  const observer = offscreenObserver;
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    element.removeAttribute(OFFSCREEN_ATTRIBUTE);
  };
}

export interface ActivityMotionBinding {
  attach: (element: HTMLElement | null) => (() => void) | undefined;
  className: string | undefined;
  "data-motion": ActivityMotionKind | undefined;
}

export function useActivityMotion(
  motion: ActivityMotionKind,
  active = true,
): ActivityMotionBinding {
  const attach = useCallback(
    (element: HTMLElement | null) =>
      active && element !== null ? observeOffscreen(element) : undefined,
    [active],
  );
  return {
    attach,
    className: active ? MOTION_CLASS[motion] : undefined,
    "data-motion": active ? motion : undefined,
  };
}

export interface ActivityMotionProps {
  motion: ActivityMotionKind;
  active?: boolean;
  as?: "div" | "span";
  className?: string;
  style?: CSSProperties;
  role?: string;
  title?: string;
  "aria-hidden"?: AriaAttributes["aria-hidden"];
  "aria-label"?: string;
  "aria-live"?: "assertive" | "off" | "polite";
  children?: ReactNode;
}

export function ActivityMotion({
  motion,
  active = true,
  as: Element = "span",
  className,
  children,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
  ...rest
}: ActivityMotionProps) {
  const {
    attach,
    className: motionClassName,
    "data-motion": dataMotion,
  } = useActivityMotion(motion, active);

  return (
    <Element
      ref={attach}
      className={cn(motionClassName, className)}
      data-motion={dataMotion}
      aria-hidden={ariaHidden}
      aria-label={ariaLabel}
      {...rest}
    >
      {children}
    </Element>
  );
}
