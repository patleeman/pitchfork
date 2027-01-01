// Ported from BB Studio (MIT License) — apps/app/src/components/ui/tab-pill.tsx
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { LIST_HOVER_TRANSITION } from "./motion";
import { cn } from "./utils";

export interface TabPillProps {
  label: string;
  leadingVisual?: ReactNode;
  hasDraft?: boolean;
  title?: string;
  isActive: boolean;
  onSelect: () => void;
  onClose?: () => void;
}

export function TabPill({
  label,
  leadingVisual,
  hasDraft = false,
  title,
  isActive,
  onSelect,
  onClose,
}: TabPillProps) {
  return (
    <div
      data-tab-pill=""
      role="tab"
      aria-selected={isActive}
      tabIndex={isActive ? 0 : -1}
      onAuxClick={(event) => {
        if (event.button !== 1 || !onClose) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      title={title ?? label}
      className={cn(
        `group/tab-pill relative inline-flex h-7 max-w-[196px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs select-none ${LIST_HOVER_TRANSITION} focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring`,
        isActive
          ? "bg-state-active font-medium text-foreground"
          : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
      )}
    >
      {leadingVisual ? (
        <span
          className={cn(
            "inline-flex size-3.5 shrink-0 items-center justify-center",
            isActive ? "text-foreground" : "text-subtle-foreground",
          )}
        >
          {leadingVisual}
        </span>
      ) : null}
      <span className="min-w-0 truncate">{label}</span>
      {hasDraft ? (
        <span className="size-1.5 shrink-0 rounded-full bg-attention" title="Unsent review draft" />
      ) : null}
      {onClose ? (
        <button
          type="button"
          data-tab-pill-close=""
          aria-label={`Close ${label}`}
          title="Close tab"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          className={cn(
            "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground hover:bg-state-active hover:text-foreground focus-visible:opacity-100",
            isActive
              ? "opacity-75 hover:opacity-100"
              : "w-0 overflow-hidden opacity-0 group-hover/tab-pill:w-4 group-hover/tab-pill:opacity-75 hover:opacity-100",
          )}
        >
          <X className="size-3" />
        </button>
      ) : null}
    </div>
  );
}
