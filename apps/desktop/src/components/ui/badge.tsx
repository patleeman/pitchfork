// Ported from BB Studio (MIT License) — packages/shared-ui/src/components/ui/badge.tsx
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "./utils";

const badgeVariants = cva(
  "inline-flex items-center whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
  {
    variants: {
      variant: {
        default: "border-transparent bg-foreground text-background",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        muted: "border-border-seam bg-surface-recessed text-muted-foreground",
        destructive:
          "border-[var(--sem-danger-border)] bg-[var(--sem-danger-surface)] text-[var(--sem-danger)]",
        attention:
          "border-[var(--sem-warning-border)] bg-[var(--sem-warning-surface)] text-[var(--sem-warning)]",
        success:
          "border-[var(--sem-success-border)] bg-[var(--sem-success-surface)] text-[var(--sem-success)]",
        info: "border-[var(--sem-info-border)] bg-[var(--sem-info-surface)] text-[var(--sem-info)]",
        outline: "border-border text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "muted",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { badgeVariants };
