import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { setOverlayOpen } from "../../lib/app";
import { documentFindStore } from "../../lib/document-find";
import { useStore } from "../../lib/store";
import { type FindScope, searchTimelineItems, type TimelineItem } from "../../lib/timeline";
import { Button } from "../ui/button";
import { cn } from "../ui/utils";

const FIND_SCOPES: { id: FindScope; label: string }[] = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "workers", label: "Workers" },
  { id: "pages", label: "Pages" },
];

export const InlineFindBar = memo(function InlineFindBar({
  items,
  onStepMatch,
  onClose,
}: {
  items: readonly TimelineItem[];
  onStepMatch: (key: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<FindScope>("all");
  const [matchIdx, setMatchIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const chatFocusNonce = useStore(documentFindStore, (s) => s.chatFocusNonce);

  const matches = useMemo(() => searchTimelineItems(items, query, scope), [items, query, scope]);

  useEffect(() => {
    setOverlayOpen("transcript-find", true);
    return () => setOverlayOpen("transcript-find", false);
  }, []);

  useEffect(() => {
    void chatFocusNonce;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [chatFocusNonce]);

  useEffect(() => {
    setMatchIdx(0);
    if (matches[0]) onStepMatch(matches[0]);
  }, [matches, onStepMatch]);

  const step = (delta: number) => {
    if (matches.length === 0) return;
    const next = (matchIdx + delta + matches.length) % matches.length;
    setMatchIdx(next);
    const key = matches[next];
    if (key) onStepMatch(key);
  };

  return (
    <search
      className="absolute right-9 top-2.5 z-30 flex w-[328px] max-w-[calc(100%-48px)] flex-col gap-1.5 rounded-lg border border-border bg-popover/98 p-2 text-popover-foreground shadow-lg backdrop-blur-xs"
      aria-label="Find in conversation"
    >
      <div className="flex items-center gap-1.5">
        <Search className="size-3.5 shrink-0 text-subtle-foreground" />
        <input
          ref={inputRef}
          className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-subtle-foreground focus:outline-none"
          placeholder="Find in chat…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            }
          }}
        />
        <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
          {query.trim()
            ? matches.length > 0
              ? `${matchIdx + 1} / ${matches.length}`
              : "0 / 0"
            : ""}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-5"
          disabled={matches.length === 0}
          onClick={() => step(-1)}
          title="Previous match (Shift+Enter)"
          aria-label="Previous match"
        >
          <ChevronUp className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-5"
          disabled={matches.length === 0}
          onClick={() => step(1)}
          title="Next match (Enter)"
          aria-label="Next match"
        >
          <ChevronDown className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-5"
          onClick={onClose}
          title="Close find (Esc)"
          aria-label="Close find"
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div className="flex items-center gap-1">
        {FIND_SCOPES.map((s) => (
          <button
            key={s.id}
            type="button"
            className={cn(
              "h-5 cursor-pointer rounded px-1.5 text-[11px] transition-colors",
              scope === s.id
                ? "bg-state-active font-medium text-foreground"
                : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
            )}
            onClick={() => setScope(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
    </search>
  );
});
