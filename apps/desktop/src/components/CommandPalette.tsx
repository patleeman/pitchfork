import {
  ArrowLeftRight,
  BookOpen,
  GitBranch,
  Globe,
  LayoutGrid,
  ListTree,
  MessageSquare,
  Search,
  Settings,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  focusProject,
  forkBranch,
  jumpTo,
  openSettings,
  openTab,
  setMainSurface,
  setMainViewMode,
  stepOut,
  swapBenchSide,
  toggleBench,
  ui,
} from "../lib/app";
import { useStore } from "../lib/store";
import type { SearchHit } from "../lib/types";
import { cn } from "./ui/utils";

interface ActionItem {
  id: string;
  label: string;
  detail: string;
  icon: typeof Search;
  run: () => void;
}

export function CommandPalette() {
  const open = useStore(ui, (s) => s.palette);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const actions = useMemo<ActionItem[]>(
    () => [
      {
        id: "main",
        label: "Go to Main",
        detail: "Conversation stream & inline quiet updates",
        icon: MessageSquare,
        run: () => {
          setMainViewMode("chat");
          focusProject(null);
        },
      },
      {
        id: "ledger",
        label: "Toggle Main Ledger",
        detail: "Zoomed-out active and recent work tree inside Main",
        icon: ListTree,
        run: () => setMainViewMode(ui.get().mainViewMode === "ledger" ? "chat" : "ledger"),
      },
      {
        id: "library",
        label: "Open Library",
        detail: "Unified Pages and Designs collection",
        icon: LayoutGrid,
        run: () => setMainSurface("library"),
      },
      {
        id: "wiki",
        label: "Open Wiki",
        detail: "Agent policy, usage telemetry & cull review",
        icon: BookOpen,
        run: () => setMainSurface("wiki"),
      },
      {
        id: "browser",
        label: "Open Browser",
        detail: "Live preview frame",
        icon: Globe,
        run: () => openTab("browser"),
      },
      {
        id: "settings",
        label: "Open Settings",
        detail: "Themes, models, providers & daemon host",
        icon: Settings,
        run: () => openSettings(),
      },
      {
        id: "fork",
        label: "Fork New Branch",
        detail: "Create interactive branch from Main",
        icon: GitBranch,
        run: () => void forkBranch(),
      },
      {
        id: "swap",
        label: "Swap Workbench Side",
        detail: "Toggle Right 50/50 ⇄ Left 60/40",
        icon: ArrowLeftRight,
        run: () => swapBenchSide(),
      },
      {
        id: "bench",
        label: "Toggle Workbench",
        detail: "Show or hide docked Workbench",
        icon: LayoutGrid,
        run: () => toggleBench(),
      },
    ],
    [],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    setSelected(0);
    setTimeout(() => inputRef.current?.focus(), 10);
  }, [open]);

  useEffect(() => {
    if (!open || query.trim().length < 2) {
      setHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await api().search(query.trim(), 8);
        if (!cancelled) setHits(res);
      } catch {
        if (!cancelled) setHits([]);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filtered = q
    ? actions.filter((a) => a.label.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q))
    : actions;

  const totalCount = filtered.length + hits.length;

  const execute = (index: number) => {
    ui.set({ palette: false });
    if (index < filtered.length) {
      filtered[index]?.run();
      return;
    }
    const hit = hits[index - filtered.length];
    if (hit?.entrySeq) {
      stepOut();
      jumpTo(`e-${hit.entrySeq}`);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-[14vh] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) ui.set({ palette: false });
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-border-seam px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-subtle-foreground" />
          <input
            ref={inputRef}
            className="w-full bg-transparent text-sm text-foreground placeholder:text-subtle-foreground focus:outline-none"
            placeholder="Jump to tab, command, or search ledger…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") ui.set({ palette: false });
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelected((i) => (totalCount ? (i + 1) % totalCount : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((i) => (totalCount ? (i - 1 + totalCount) % totalCount : 0));
              } else if (e.key === "Enter" && totalCount > 0) {
                e.preventDefault();
                execute(selected);
              }
            }}
          />
        </div>
        <div className="max-h-[340px] overflow-y-auto p-1.5">
          {filtered.length > 0 && (
            <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">Commands</div>
          )}
          {filtered.map((item, idx) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors hover:bg-state-hover",
                  selected === idx && "bg-state-active",
                )}
                onMouseEnter={() => setSelected(idx)}
                onClick={() => execute(idx)}
              >
                <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="font-medium text-foreground">{item.label}</span>
                <span className="ml-auto truncate text-[11px] text-subtle-foreground">
                  {item.detail}
                </span>
              </button>
            );
          })}
          {hits.length > 0 && (
            <>
              <div className="my-1.5 h-px bg-border-seam" />
              <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">
                Ledger matches
              </div>
              {hits.map((hit, idx) => {
                const pos = filtered.length + idx;
                return (
                  <button
                    key={hit.docId}
                    type="button"
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors hover:bg-state-hover",
                      selected === pos && "bg-state-active",
                    )}
                    onMouseEnter={() => setSelected(pos)}
                    onClick={() => execute(pos)}
                  >
                    <Search className="mt-0.5 size-3.5 shrink-0 text-timeline-accent" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">{hit.title}</div>
                      <div className="truncate text-[11px] text-subtle-foreground">
                        {hit.snippet}
                      </div>
                    </div>
                  </button>
                );
              })}
            </>
          )}
          {totalCount === 0 && (
            <div className="px-3 py-5 text-center text-xs text-subtle-foreground">
              No matching commands or ledger entries.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
