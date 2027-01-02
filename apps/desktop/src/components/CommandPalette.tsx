import {
  ArrowLeftRight,
  BookOpen,
  GitBranch,
  Globe,
  LayoutGrid,
  LayoutPanelLeft,
  ListTree,
  MessageSquare,
  Puzzle,
  Search,
  Settings,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  data,
  focusProject,
  forkBranch,
  jumpTo,
  openExtensionPanel,
  openExtensionView,
  openSettings,
  openTab,
  runExtensionCommand,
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
  section: "commands" | "extensions";
  searchOnly?: boolean;
  run: () => void;
}

export function CommandPalette() {
  const open = useStore(ui, (s) => s.palette);
  const extensions = useStore(data, (s) => s.extensions);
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
        section: "commands",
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
        section: "commands",
        run: () => setMainViewMode(ui.get().mainViewMode === "ledger" ? "chat" : "ledger"),
      },
      {
        id: "library",
        label: "Open Library",
        detail: "Unified Pages and Designs collection",
        icon: LayoutGrid,
        section: "commands",
        run: () => setMainSurface("library"),
      },
      {
        id: "wiki",
        label: "Open Wiki",
        detail: "Agent policy, usage telemetry & cull review",
        icon: BookOpen,
        section: "commands",
        run: () => setMainSurface("wiki"),
      },
      {
        id: "browser",
        label: "Open Browser",
        detail: "Live preview frame",
        icon: Globe,
        section: "commands",
        run: () => openTab("browser"),
      },
      {
        id: "settings",
        label: "Open Settings",
        detail: "Themes, models, providers & daemon host",
        icon: Settings,
        section: "commands",
        run: () => openSettings(),
      },
      {
        id: "fork",
        label: "Fork New Branch",
        detail: "Create interactive branch from Main",
        icon: GitBranch,
        section: "commands",
        run: () => void forkBranch(),
      },
      {
        id: "swap",
        label: "Swap Workbench Side",
        detail: "Toggle Right 50/50 ⇄ Left 60/40",
        icon: ArrowLeftRight,
        section: "commands",
        run: () => swapBenchSide(),
      },
      {
        id: "bench",
        label: "Toggle Workbench",
        detail: "Show or hide docked Workbench",
        icon: LayoutGrid,
        section: "commands",
        run: () => toggleBench(),
      },
    ],
    [],
  );

  const extensionActions = useMemo<ActionItem[]>(() => {
    const out: ActionItem[] = [];
    for (const ext of extensions) {
      if (ext.loaded === false || ext.enabled === false) continue;
      const isUser = ext.source === "user";
      for (const view of ext.views ?? []) {
        const detail = /\bview$/i.test(ext.name.trim()) ? ext.name : `${ext.name} · View`;
        out.push({
          id: `ext-view:${ext.id}:${view.id}`,
          label: view.title,
          detail,
          icon: Puzzle,
          section: "extensions",
          searchOnly: !isUser,
          run: () => openExtensionView(ext.id, view.id, view.title),
        });
      }
      for (const panel of ext.panels ?? []) {
        const detail = /\bpanel$/i.test(ext.name.trim()) ? ext.name : `${ext.name} · Panel`;
        out.push({
          id: `ext-panel:${ext.id}:${panel.id}`,
          label: panel.title,
          detail,
          icon: LayoutPanelLeft,
          section: "extensions",
          searchOnly: !isUser,
          run: () => openExtensionPanel(ext.id, panel.id, panel.title),
        });
      }
      for (const cmd of ext.commands ?? []) {
        const cleanCmd = cmd.name.replace(/^\/+/, "");
        if (!cleanCmd) continue;
        out.push({
          id: `ext-cmd:${ext.id}:${cmd.name}`,
          label: `/${cleanCmd}`,
          detail: cmd.description || `${ext.name} · Command`,
          icon: Terminal,
          section: "extensions",
          searchOnly: !isUser,
          run: () => void runExtensionCommand(ext.id, cmd.name, []),
        });
      }
    }
    return out;
  }, [extensions]);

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
  const filteredCore = q
    ? actions.filter((a) => a.label.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q))
    : actions;
  const filteredExt = q
    ? extensionActions.filter(
        (a) => a.label.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q),
      )
    : extensionActions.filter((a) => !a.searchOnly);
  const filtered = [...filteredCore, ...filteredExt];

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
        <div className="max-h-[min(560px,64vh)] overflow-y-auto p-1.5">
          {filteredCore.length > 0 && (
            <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">Commands</div>
          )}
          {filteredCore.map((item, idx) => {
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
          {filteredExt.length > 0 && (
            <>
              {filteredCore.length > 0 && <div className="my-1.5 h-px bg-border-seam" />}
              <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">
                Extensions
              </div>
              {filteredExt.map((item, idx) => {
                const pos = filteredCore.length + idx;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors hover:bg-state-hover",
                      selected === pos && "bg-state-active",
                    )}
                    onMouseEnter={() => setSelected(pos)}
                    onClick={() => execute(pos)}
                  >
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-medium text-foreground">{item.label}</span>
                    <span className="ml-auto truncate text-[11px] text-subtle-foreground">
                      {item.detail}
                    </span>
                  </button>
                );
              })}
            </>
          )}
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
