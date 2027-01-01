// Ported from BB Studio (MIT License) — packages/shared-ui/src/components/ui/activity-row*.ts
// + apps/app/src/components/ui/disclosure.tsx (Cadence compact borderless disclosure rows)
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { ActivityMotion } from "./activity-motion";
import { CONTROL_HOVER_TRANSITION } from "./motion";
import { cn } from "./utils";

export interface CadenceDisclosureRowProps {
  expanded: boolean;
  onToggle?: () => void;
  leadingIcon?: ReactNode;
  summary: ReactNode;
  trailing?: ReactNode;
  active?: boolean;
  tone?: "default" | "summary" | "destructive";
  className?: string;
  children?: ReactNode;
}

/**
 * BB Studio Cadence-style borderless disclosure row:
 * - Settled rows recede into `--readback-foreground` / `--subtle-foreground`
 * - Hover reveals the quiet chevron and lifts contrast to `--foreground`
 * - Active/running rows apply BB's compositor-accelerated shine sweep
 * - Expanded detail opens cleanly with a subtle bordered detail card below
 */
export function CadenceDisclosureRow({
  expanded,
  onToggle,
  leadingIcon,
  summary,
  trailing,
  active = false,
  tone = "default",
  className,
  children,
}: CadenceDisclosureRowProps) {
  const toneClass =
    tone === "destructive"
      ? "text-destructive-text"
      : expanded
        ? "text-foreground"
        : tone === "summary"
          ? `text-subtle-foreground ${CONTROL_HOVER_TRANSITION} hover:text-muted-foreground`
          : `text-readback-foreground ${CONTROL_HOVER_TRANSITION} hover:text-foreground`;

  const rowInner = (
    <>
      {leadingIcon ? (
        <span
          className={cn(
            "inline-flex size-3.5 shrink-0 items-center justify-center",
            tone === "destructive"
              ? "text-destructive-text"
              : active
                ? "text-foreground"
                : "text-subtle-foreground",
          )}
        >
          {leadingIcon}
        </span>
      ) : null}
      <span className="inline-flex min-w-0 max-w-full items-baseline gap-1.5 overflow-hidden">
        {active ? (
          <ActivityMotion motion="shine" active className="min-w-0 truncate">
            {summary}
          </ActivityMotion>
        ) : (
          summary
        )}
      </span>
      {trailing ? <span className="shrink-0">{trailing}</span> : null}
      {onToggle ? (
        <ChevronRight
          className={cn(
            "pointer-events-none size-3 shrink-0 text-subtle-foreground/65 transition-[opacity,transform] duration-200 ease-out",
            expanded
              ? "rotate-90 opacity-100"
              : "opacity-0 group-hover/toggle:opacity-100 group-focus-visible/toggle:opacity-100",
          )}
          aria-hidden="true"
        />
      ) : null}
    </>
  );

  return (
    <div className={cn("w-full rounded-md", className)}>
      {onToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className={cn(
            "group/toggle flex w-full max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-sm leading-5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            toneClass,
          )}
        >
          {rowInner}
        </button>
      ) : (
        <div
          className={cn(
            "flex w-full max-w-full items-center gap-1.5 px-2 py-0.5 text-left text-sm leading-5",
            toneClass,
          )}
        >
          {rowInner}
        </div>
      )}
      {children !== undefined && children !== null ? (
        <div
          aria-hidden={!expanded}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
            expanded
              ? "pointer-events-auto grid-rows-[1fr] opacity-100"
              : "pointer-events-none grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="overflow-hidden">
            {expanded ? <div className="px-2 pt-1 pb-1.5">{children}</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
