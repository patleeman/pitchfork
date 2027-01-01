import { ArrowUp, Bookmark, ChevronDown, ListEnd, Square } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../ui/utils";

export type ComposerSendMode = "immediate" | "queue";

export interface SendSplitButtonProps {
  /** Whether an active turn is currently streaming for this composer owner. */
  isStreaming: boolean;
  /** Whether to render the red Stop button (defaults to `isStreaming`; hidden in quiet filtered Project views). */
  showStop?: boolean;
  /** Whether the composer has non-empty text or staged attachments. */
  canSend: boolean;
  /** Whether voice dictation is active. */
  dictating: boolean;
  /** Whether this composer targets Main (enables "Queue after turn" while streaming). */
  allowQueue: boolean;
  /** Optional hook to sync global overlay tracking (for app-level shortcuts). */
  onMenuOpenChange?: (open: boolean) => void;
  /** Sends the current draft immediately or queued after the active turn. */
  onSend: (mode: ComposerSendMode) => void;
  /** Saves the current message as a held draft that does not auto-send. */
  onSaveDraft?: () => void;
  /** Interrupts the active turn. */
  onStop: () => void;
  /** Refocuses the composer textarea after selecting a send action from the menu. */
  onAfterMenuSend?: () => void;
  /** Controlled initial open state (primarily for tests and visual verification). */
  defaultMenuOpen?: boolean;
}

export function queueShortcutLabel(): string {
  if (typeof navigator === "undefined") return "Alt+Enter";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform) ? "⌥Enter" : "Alt+Enter";
}

/**
 * Right-side composer action cluster:
 * - Idle + empty: single disabled Send button (no chevron)
 * - Idle + draft: unified [↑ | ▾] split pill ("Send now" / "Save draft")
 * - Busy + empty (or dictating): single crisp Stop button
 * - Busy + draft: compact Stop button + unified [↑ | ▾] split pill
 *   ("Send now" / "Queue after turn" on Main / "Save draft")
 */
export function SendSplitButton({
  isStreaming,
  showStop,
  canSend,
  dictating,
  allowQueue,
  onMenuOpenChange,
  onSend,
  onSaveDraft,
  onStop,
  onAfterMenuSend,
  defaultMenuOpen = false,
}: SendSplitButtonProps) {
  const canStop = showStop ?? isStreaming;
  const showQueueOption = isStreaming && allowQueue;
  const showSplit = canSend && !dictating && (showQueueOption || Boolean(onSaveDraft));
  const [menuOpen, setMenuOpen] = useState(defaultMenuOpen);
  const menuId = useId();
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closedByActionRef = useRef(false);
  const open = showSplit && menuOpen;
  const queueHint = queueShortcutLabel();

  useEffect(() => {
    if (!showSplit && menuOpen) {
      setMenuOpen(false);
    }
  }, [showSplit, menuOpen]);

  useEffect(() => {
    onMenuOpenChange?.(open);
    return () => {
      onMenuOpenChange?.(false);
    };
  }, [open, onMenuOpenChange]);

  const setOpen = (next: boolean) => {
    setMenuOpen(next && showSplit);
  };

  const handleSelectMode = (mode: ComposerSendMode) => {
    closedByActionRef.current = true;
    setMenuOpen(false);
    onSend(mode);
    onAfterMenuSend?.();
  };

  const handleSaveDraft = () => {
    closedByActionRef.current = true;
    setMenuOpen(false);
    onSaveDraft?.();
    onAfterMenuSend?.();
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      items[next]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev =
        currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
      items[prev]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const stopButton = canStop ? (
    <button
      type="button"
      data-composer-stop=""
      onClick={onStop}
      title="Interrupt turn (Esc Esc or ⌘.)"
      aria-label="Interrupt turn"
      className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-destructive text-destructive-foreground transition-colors duration-150 hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
    >
      <Square className="size-3 fill-current" />
    </button>
  ) : null;

  if (showSplit) {
    let nextIdx = 0;
    const sendNowIdx = nextIdx++;
    const queueIdx = showQueueOption ? nextIdx++ : -1;
    const saveDraftIdx = onSaveDraft ? nextIdx++ : -1;

    return (
      <div className="flex shrink-0 items-center gap-1.5" data-composer-actions="split">
        {stopButton}
        <Popover open={open} onOpenChange={setOpen}>
          <div
            data-composer-split-send=""
            className="group/split-send inline-flex h-7 shrink-0 items-stretch overflow-hidden rounded-lg bg-foreground text-background shadow-2xs transition-colors duration-150"
          >
            <button
              type="button"
              data-composer-send-primary=""
              onClick={() => onSend("immediate")}
              title={canStop ? "Send now (Enter)" : "Send message (Enter)"}
              aria-label={canStop ? "Send now" : "Send message"}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-l-lg transition-colors duration-150 hover:bg-background/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ArrowUp className="size-4" strokeWidth={2.1} />
            </button>
            <span aria-hidden="true" className="my-1.5 w-px shrink-0 bg-background/25" />
            <PopoverTrigger asChild>
              <button
                type="button"
                data-composer-send-chevron=""
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                aria-label="Send options"
                title="Send options"
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setOpen(true);
                  }
                }}
                className="inline-flex h-7 w-6 cursor-pointer items-center justify-center rounded-r-lg transition-colors duration-150 hover:bg-background/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring data-[state=open]:bg-background/15"
              >
                <ChevronDown
                  className="size-3.5 opacity-80 transition-opacity duration-150 group-hover/split-send:opacity-100 group-focus-within/split-send:opacity-100"
                  strokeWidth={2.1}
                />
              </button>
            </PopoverTrigger>
          </div>
          <PopoverContent
            id={menuId}
            role="menu"
            aria-label="Send options"
            side="top"
            align="end"
            sideOffset={6}
            collisionPadding={8}
            data-composer-send-menu=""
            className="w-[260px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            onKeyDown={handleMenuKeyDown}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              requestAnimationFrame(() => itemRefs.current[0]?.focus());
            }}
            onCloseAutoFocus={(event) => {
              if (closedByActionRef.current) {
                closedByActionRef.current = false;
                event.preventDefault();
              }
            }}
          >
            <button
              ref={(el) => {
                itemRefs.current[sendNowIdx] = el;
              }}
              type="button"
              role="menuitem"
              data-composer-send-option="immediate"
              onClick={() => handleSelectMode("immediate")}
              className={cn(
                "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-100",
                "hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
              )}
            >
              <ArrowUp className="mt-0.5 size-3.5 shrink-0 text-foreground" strokeWidth={2.1} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">Send now</span>
                  <kbd className="font-mono text-[10px] text-subtle-foreground">Enter</kbd>
                </div>
                <p className="mt-0.5 text-[11px] leading-snug text-subtle-foreground">
                  {showQueueOption
                    ? "Runs in parallel while Main finishes"
                    : "Send message immediately"}
                </p>
              </div>
            </button>
            {showQueueOption && (
              <button
                ref={(el) => {
                  itemRefs.current[queueIdx] = el;
                }}
                type="button"
                role="menuitem"
                data-composer-send-option="queue"
                onClick={() => handleSelectMode("queue")}
                className={cn(
                  "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-100",
                  "hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
                )}
              >
                <ListEnd className="mt-0.5 size-3.5 shrink-0 text-foreground" strokeWidth={1.9} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Queue after turn</span>
                    <kbd className="font-mono text-[10px] text-subtle-foreground">{queueHint}</kbd>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-subtle-foreground">
                    Sends once the current turn finishes
                  </p>
                </div>
              </button>
            )}
            {onSaveDraft && (
              <>
                <hr className="my-1 border-0 border-t border-border-seam" />
                <button
                  ref={(el) => {
                    itemRefs.current[saveDraftIdx] = el;
                  }}
                  type="button"
                  role="menuitem"
                  data-composer-send-option="save-draft"
                  onClick={handleSaveDraft}
                  className={cn(
                    "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-100",
                    "hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
                  )}
                >
                  <Bookmark
                    className="mt-0.5 size-3.5 shrink-0 text-foreground"
                    strokeWidth={1.9}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">Save draft</span>
                      <span className="text-[10px] text-subtle-foreground">Held</span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-snug text-subtle-foreground">
                      Keep in drafts without auto-sending
                    </p>
                  </div>
                </button>
              </>
            )}
          </PopoverContent>
        </Popover>
      </div>
    );
  }

  return (
    <div
      className="flex shrink-0 items-center gap-1.5"
      data-composer-actions={canStop ? "stop" : "send"}
    >
      {stopButton}
      {!canStop && (
        <button
          type="button"
          data-composer-send-primary=""
          disabled={dictating || !canSend}
          onClick={() => onSend("immediate")}
          title="Send message (Enter)"
          aria-label="Send message"
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-foreground text-background transition-colors duration-150 hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-45"
        >
          <ArrowUp className="size-4" strokeWidth={2.1} />
        </button>
      )}
    </div>
  );
}
