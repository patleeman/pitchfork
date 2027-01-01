// Ported from BB Studio (MIT License) — packages/shared-ui/src/components/ui/copy-button.tsx
import { Check, Copy } from "lucide-react";
import { type ComponentPropsWithoutRef, forwardRef, useCallback, useEffect, useState } from "react";
import { CONTROL_HOVER_TRANSITION } from "./motion";
import { cn } from "./utils";

const COPIED_FEEDBACK_MS = 2000;

export function useCopiedFeedback() {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeoutId = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timeoutId);
  }, [copied]);

  const markCopied = useCallback(() => setCopied(true), []);

  return { copied, markCopied };
}

interface CopyIconButtonProps extends Omit<ComponentPropsWithoutRef<"button">, "type" | "onClick"> {
  copied: boolean;
  onCopy: () => void;
  iconClassName?: string;
  label?: string;
}

export const CopyIconButton = forwardRef<HTMLButtonElement, CopyIconButtonProps>(
  function CopyIconButton(
    { copied, onCopy, className, iconClassName, label = "Copy to clipboard", ...rest },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        title={copied ? "Copied" : label}
        {...rest}
        className={cn(
          `inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground ${CONTROL_HOVER_TRANSITION} hover:bg-state-hover hover:text-foreground focus-visible:opacity-100`,
          className,
        )}
        onClick={onCopy}
      >
        {copied ? (
          <Check className={cn("size-3", iconClassName)} />
        ) : (
          <Copy className={cn("size-3", iconClassName)} />
        )}
      </button>
    );
  },
);
