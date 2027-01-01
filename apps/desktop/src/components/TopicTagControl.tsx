import { Check, ExternalLink, Hash } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, attempt, data, focusProject, notify, refreshTopics } from "../lib/app";
import { useStore } from "../lib/store";
import type { Topic, TopicAssetKind } from "../lib/types";
import { cn } from "./ui/utils";

interface TopicTagControlProps {
  kind: Exclude<TopicAssetKind, "thread">;
  assetId: string;
  currentTopic: Topic | null;
  /** Compact inline label for collection rows & gallery cards vs editor header bars. */
  compact?: boolean;
  /** When true, hide the untagged "Tag" trigger until parent row/card is hovered or focused. */
  revealOnHover?: boolean;
  /** Align popover menu to right edge when control sits near the right side of a row. */
  align?: "left" | "right";
  onUpdated?: () => void;
}

/**
 * Quiet monochrome `# <Topic>` label + popover to attach/detach an existing Topic
 * via POST /api/v1/topics/:id/assets, or jump straight to its Topic Hub.
 */
export function TopicTagControl({
  kind,
  assetId,
  currentTopic,
  compact = false,
  revealOnHover = false,
  align = "left",
  onUpdated,
}: TopicTagControlProps) {
  const topics = useStore(data, (s) => s.topics);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggleTopic = async (target: Topic) => {
    if (busy) return;
    const isLinked =
      kind === "page"
        ? target.pageIds.includes(assetId)
        : (target.designIds ?? []).includes(assetId);
    setBusy(true);
    try {
      const res = await attempt("Update topic tag failed", () =>
        api().setTopicAsset(target.id, kind, assetId, isLinked ? "detach" : "attach"),
      );
      if (res) {
        await refreshTopics();
        notify(isLinked ? `Unlinked from #${target.title}` : `Tagged #${target.title}`);
        onUpdated?.();
      }
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  const openTopics = topics.filter((t) => t.status !== "done" && t.status !== "dropped");
  const list = (() => {
    const base = openTopics.length > 0 ? openTopics : topics;
    if (currentTopic && !base.some((t) => t.id === currentTopic.id)) {
      return [currentTopic, ...base];
    }
    return base;
  })();

  return (
    <div className="relative inline-flex items-center" ref={ref}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          currentTopic ? `Topic: #${currentTopic.title} (click to change)` : "Tag with a Topic"
        }
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={cn(
          "inline-flex cursor-pointer items-center gap-0.5 rounded transition-[color,background-color,opacity] hover:bg-state-hover hover:text-foreground focus-visible:opacity-100",
          compact ? "h-5 px-1 text-[11.5px]" : "h-6 px-1.5 text-[11.5px]",
          currentTopic ? "text-subtle-foreground" : "text-subtle-foreground/70",
          revealOnHover &&
            !currentTopic &&
            !open &&
            "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
        )}
      >
        <Hash className="size-2.5 shrink-0 opacity-65" strokeWidth={1.85} />
        <span className="max-w-[120px] truncate">{currentTopic ? currentTopic.title : "Tag"}</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Tag topic"
          className={cn(
            "absolute top-[calc(100%+4px)] z-50 w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-xl",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          {currentTopic && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  focusProject(currentTopic.id);
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover"
              >
                <ExternalLink className="size-3 shrink-0 text-subtle-foreground" />
                <span className="truncate">Filter Main to Project</span>
              </button>
              <div className="my-1 h-px bg-border-seam" />
            </>
          )}
          <div className="max-h-56 overflow-y-auto">
            {list.length === 0 ? (
              <div className="px-2 py-3 text-center text-[11px] text-subtle-foreground">
                No topics available.
              </div>
            ) : (
              list.map((t) => {
                const linked =
                  kind === "page"
                    ? t.pageIds.includes(assetId)
                    : (t.designIds ?? []).includes(assetId) || currentTopic?.id === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={() => void toggleTopic(t)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover disabled:opacity-50"
                  >
                    <span className="shrink-0 font-mono text-[11px] text-subtle-foreground">#</span>
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                    {linked && <Check className="size-3 shrink-0 text-foreground" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
