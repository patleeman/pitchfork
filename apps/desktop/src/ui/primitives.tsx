import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../components/ui/utils";

const stackVariants = cva("flex flex-col", {
  variants: {
    gap: {
      none: "gap-0",
      xs: "gap-1",
      sm: "gap-2",
      md: "gap-3",
      lg: "gap-4",
      xl: "gap-6",
    },
    align: {
      stretch: "items-stretch",
      start: "items-start",
      center: "items-center",
      end: "items-end",
    },
  },
  defaultVariants: {
    gap: "none",
    align: "stretch",
  },
});

export interface StackProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof stackVariants> {}

export const Stack = forwardRef<HTMLDivElement, StackProps>(function Stack(
  { className, gap, align, ...props },
  ref,
) {
  return <div ref={ref} className={cn(stackVariants({ gap, align }), className)} {...props} />;
});

const rowVariants = cva("flex flex-row", {
  variants: {
    gap: {
      none: "gap-0",
      xs: "gap-1",
      sm: "gap-2",
      md: "gap-3",
      lg: "gap-4",
      xl: "gap-6",
    },
    align: {
      center: "items-center",
      start: "items-start",
      end: "items-end",
      baseline: "items-baseline",
      stretch: "items-stretch",
    },
    justify: {
      start: "justify-start",
      between: "justify-between",
      end: "justify-end",
      center: "justify-center",
    },
    wrap: {
      true: "flex-wrap",
      false: "flex-nowrap",
    },
  },
  defaultVariants: {
    gap: "sm",
    align: "center",
    justify: "start",
    wrap: false,
  },
});

export interface RowProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof rowVariants> {}

export const Row = forwardRef<HTMLDivElement, RowProps>(function Row(
  { className, gap, align, justify, wrap, ...props },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cn(rowVariants({ gap, align, justify, wrap }), className)}
      {...props}
    />
  );
});

const textVariants = cva("", {
  variants: {
    variant: {
      title: "text-[22px] font-semibold tracking-[-0.025em] leading-[1.25]",
      heading: "text-[14px] font-semibold tracking-[-0.015em] leading-[1.35]",
      body: "text-[13px] leading-[1.5]",
      secondary: "text-[12.5px] leading-[1.45]",
      muted: "text-[12px] leading-[1.4]",
      label: "text-[11px] font-medium uppercase tracking-[0.06em] leading-[1.3]",
      mono: "font-mono text-[12px] leading-[1.45]",
      micro: "text-[11px] leading-[1.3]",
    },
    tone: {
      default: "text-foreground",
      heading: "text-heading-ink",
      muted: "text-muted-foreground",
      subtle: "text-subtle-foreground",
      info: "text-[var(--sem-info)]",
      success: "text-[var(--sem-success)]",
      warning: "text-[var(--sem-warning)]",
      danger: "text-[var(--sem-danger)]",
    },
    truncate: {
      true: "truncate",
      false: "",
    },
    tabular: {
      true: "tabular-nums",
      false: "",
    },
  },
  defaultVariants: {
    variant: "body",
    tone: "default",
    truncate: false,
    tabular: false,
  },
});

export interface TextProps extends HTMLAttributes<HTMLElement>, VariantProps<typeof textVariants> {
  as?: "span" | "p" | "div" | "h1" | "h2" | "h3" | "h4" | "code" | "label";
}

export function Text({
  as: Tag = "span",
  className,
  variant,
  tone,
  truncate,
  tabular,
  ...props
}: TextProps) {
  return (
    <Tag className={cn(textVariants({ variant, tone, truncate, tabular }), className)} {...props} />
  );
}

const surfaceVariants = cva("", {
  variants: {
    level: {
      transparent: "bg-transparent",
      canvas: "bg-background",
      raised: "bg-surface-raised",
      recessed: "bg-surface-recessed",
      elevated: "bg-surface-elevated shadow-[var(--surface-elevated-shadow)]",
      attention: "bg-[var(--sem-warning-surface)]",
      danger: "bg-surface-destructive",
    },
    bordered: {
      none: "",
      all: "border border-border-seam",
      strong: "border border-border",
      warning: "border border-[var(--sem-warning-border)]",
      danger: "border border-surface-destructive-border",
      bottom: "border-b border-border-seam",
      top: "border-t border-border-seam",
      right: "border-r border-border-seam",
    },
    radius: {
      none: "rounded-none",
      sm: "rounded-[5px]",
      md: "rounded-[8px]",
      lg: "rounded-[10px]",
    },
    padding: {
      none: "p-0",
      xs: "px-2 py-1",
      sm: "px-3 py-2",
      md: "px-4 py-3",
      lg: "px-5 py-4",
    },
  },
  defaultVariants: {
    level: "transparent",
    bordered: "none",
    radius: "none",
    padding: "none",
  },
});

export interface SurfaceProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof surfaceVariants> {}

export const Surface = forwardRef<HTMLDivElement, SurfaceProps>(function Surface(
  { className, level, bordered, radius, padding, ...props },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cn(surfaceVariants({ level, bordered, radius, padding }), className)}
      {...props}
    />
  );
});

export interface ListRowProps extends HTMLAttributes<HTMLDivElement> {
  active?: boolean;
  muted?: boolean;
  interactive?: boolean;
  bordered?: boolean;
}

export const ListRow = forwardRef<HTMLDivElement, ListRowProps>(function ListRow(
  { className, active = false, muted = false, interactive = true, bordered = true, ...props },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cn(
        "flex w-full items-center gap-3 px-2.5 py-2.5 transition-colors",
        bordered && "border-b border-border-seam/70",
        interactive && "cursor-pointer hover:bg-state-hover",
        active && "bg-state-active",
        muted && "opacity-60",
        className,
      )}
      {...props}
    />
  );
});

export interface SectionHeaderProps {
  title: ReactNode;
  count?: number;
  actions?: ReactNode;
  className?: string;
}

export function SectionHeader({ title, count, actions, className }: SectionHeaderProps) {
  return (
    <div
      className={cn("flex select-none items-center justify-between gap-2 pt-3 pb-1.5", className)}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-subtle-foreground">
          {title}
        </span>
        {count !== undefined && (
          <span className="text-[11px] text-subtle-foreground/75 tabular-nums">{count}</span>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );
}

const actionButtonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[6px] font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45",
  {
    variants: {
      variant: {
        primary: "border border-border bg-primary text-primary-foreground hover:opacity-90",
        secondary:
          "border border-border-seam bg-surface-elevated text-foreground hover:bg-state-hover",
        ghost:
          "border border-transparent bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground",
        danger:
          "border border-surface-destructive-border bg-surface-destructive text-destructive-text hover:bg-state-hover",
        approve:
          "border border-[var(--sem-success-border)] bg-[var(--pf-approve-bg)] text-[var(--pf-approve-ink)] hover:bg-[var(--pf-approve-bg-hover)]",
      },
      size: {
        xs: "h-6 px-2 text-[11.5px]",
        sm: "h-7 px-2.5 text-[12px]",
        md: "h-8 px-3 text-[12.5px]",
        icon: "size-7 p-0",
        "icon-sm": "size-6 p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "sm",
    },
  },
);

export interface ActionButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof actionButtonVariants> {}

export const ActionButton = forwardRef<HTMLButtonElement, ActionButtonProps>(function ActionButton(
  { className, variant, size, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(actionButtonVariants({ variant, size }), className)}
      {...props}
    />
  );
});

export interface SegmentedOption<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly title?: string;
}

export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  items: readonly SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex shrink-0 items-center rounded-[6px] border border-border-seam bg-surface-recessed/80 p-0.5",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            title={item.title}
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={cn(
              "inline-flex h-[22px] cursor-pointer items-center justify-center rounded-[4px] px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              active
                ? "bg-background text-heading-ink shadow-[var(--surface-elevated-shadow)]"
                : "text-subtle-foreground hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

const statusDotVariants = cva("inline-block size-1.5 shrink-0 rounded-full", {
  variants: {
    tone: {
      muted: "bg-subtle-foreground/60",
      info: "bg-[var(--sem-info)]",
      success: "bg-[var(--sem-success)]",
      warning: "bg-[var(--sem-warning)]",
      danger: "bg-[var(--sem-danger)]",
    },
  },
  defaultVariants: {
    tone: "muted",
  },
});

export interface StatusDotProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof statusDotVariants> {}

export function StatusDot({ tone, className, ...props }: StatusDotProps) {
  return (
    <span aria-hidden="true" className={cn(statusDotVariants({ tone }), className)} {...props} />
  );
}

export interface UnderlineTabItem<T extends string> {
  readonly id: T;
  readonly label: string;
}

export function UnderlineTabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  items: readonly UnderlineTabItem<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn("no-scrollbar flex min-w-0 items-center gap-4 overflow-x-auto", className)}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.id)}
            className={cn(
              "relative shrink-0 cursor-pointer py-1.5 text-[12.5px] whitespace-nowrap transition-colors focus-visible:text-foreground focus-visible:outline-none",
              selected
                ? "font-medium text-heading-ink"
                : "text-subtle-foreground hover:text-foreground",
            )}
          >
            {item.label}
            {selected && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-foreground"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
