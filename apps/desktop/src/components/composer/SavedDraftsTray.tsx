import { Bookmark, Paperclip, Pencil, Send, Trash2 } from "lucide-react";
import { memo } from "react";
import type { SavedDraftItem } from "../../lib/saved-drafts";
import { Button } from "../ui/button";
import { cn } from "../ui/utils";

export interface SavedDraftsTrayProps {
  items: readonly SavedDraftItem[];
  dockedTop?: boolean;
  sendingId?: string | null;
  onSend: (item: SavedDraftItem) => void;
  onEdit: (item: SavedDraftItem) => void;
  onDelete: (id: string) => void;
}

/**
 * Held drafts tray docked above the composer. Visually distinct from auto-sending
 * queued messages so users always know saved drafts wait for an explicit click.
 */
export const SavedDraftsTray = memo(function SavedDraftsTray({
  items,
  dockedTop = true,
  sendingId = null,
  onSend,
  onEdit,
  onDelete,
}: SavedDraftsTrayProps) {
  if (items.length === 0) return null;

  return (
    <section
      data-saved-drafts-tray=""
      aria-label="Saved drafts"
      className={cn(
        "flex flex-col gap-1 border border-b-0 border-dashed border-border bg-surface-recessed/70 px-2.5 py-1.5",
        dockedTop && "rounded-t-xl",
      )}
    >
      <div className="flex items-center justify-between gap-2 px-0.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Bookmark className="size-3 shrink-0 text-muted-foreground" strokeWidth={1.85} />
          <span>{items.length === 1 ? "Saved draft" : `Saved drafts · ${items.length}`}</span>
        </span>
        <span className="text-subtle-foreground">Won&rsquo;t auto-send</span>
      </div>
      <div className="flex flex-col gap-0.5">
        {items.map((item) => {
          const attCount = item.attachments?.length ?? 0;
          const label =
            item.text.trim() ||
            (attCount === 1
              ? item.attachments?.[0]?.filename || "Attachment"
              : `${attCount} attachments`);
          return (
            <div
              key={item.id}
              data-saved-draft-row=""
              className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs text-foreground transition-colors hover:bg-background/60"
            >
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {attCount > 0 && item.text.trim() && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-background/70 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                  <Paperclip className="size-2.5" strokeWidth={1.8} />
                  <span>{attCount}</span>
                </span>
              )}
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-5"
                  disabled={sendingId === item.id}
                  title="Send draft"
                  aria-label="Send draft"
                  onClick={() => onSend(item)}
                >
                  <Send className="size-3" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-5"
                  title="Edit draft in composer"
                  aria-label="Edit draft"
                  onClick={() => onEdit(item)}
                >
                  <Pencil className="size-3" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-5"
                  title="Delete saved draft"
                  aria-label="Delete draft"
                  onClick={() => onDelete(item.id)}
                >
                  <Trash2 className="size-3" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});
