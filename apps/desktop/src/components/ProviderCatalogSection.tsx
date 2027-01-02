import {
  ArrowUpCircle,
  Check,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, data, notify, refreshProviderCatalog, refreshProviders } from "../lib/app";
import { useStore } from "../lib/store";
import type { ProviderCatalogEntry } from "../lib/types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

type CatalogFilter = "all" | "installed" | "available" | "acp";

const FILTER_TABS: readonly { id: CatalogFilter; label: string }[] = [
  { id: "available", label: "Available" },
  { id: "installed", label: "Installed" },
  { id: "acp", label: "ACP Registry" },
  { id: "all", label: "All" },
];

export interface ProviderCatalogSectionProps {
  defaultFilter?: CatalogFilter;
  onClose?: () => void;
  onUpdated?: () => void;
}

export function ProviderCatalogSection({
  defaultFilter = "available",
  onClose,
  onUpdated,
}: ProviderCatalogSectionProps) {
  const catalog = useStore(data, (s) => s.providerCatalog);
  const catalogSource = useStore(data, (s) => s.providerCatalogSource);
  const catalogError = useStore(data, (s) => s.providerCatalogError);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CatalogFilter>(defaultFilter);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedManualId, setExpandedManualId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const loadCatalog = useCallback(async (refresh = false) => {
    setLoading(true);
    try {
      await refreshProviderCatalog({ refresh });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (catalog.length === 0) {
      void loadCatalog(false);
    }
  }, [catalog.length, loadCatalog]);

  const copyText = useCallback(async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      notify(`${label} copied`, "info");
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      notify("Could not copy to clipboard", "error");
    }
  }, []);

  const runAction = useCallback(
    async (entry: ProviderCatalogEntry, action: "install" | "update") => {
      if (busyId) return;
      setBusyId(entry.id);
      setErrorById((prev) => {
        if (!(entry.id in prev)) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      try {
        const res =
          action === "install"
            ? await api().installProvider(entry.id)
            : await api().updateProvider(entry.id);
        if (res.ok) {
          notify(res.message, "info");
          await Promise.all([refreshProviders(), refreshProviderCatalog({ refresh: false })]);
          onUpdated?.();
        } else if (res.manualRequired) {
          setExpandedManualId(entry.id);
          setErrorById((prev) => ({ ...prev, [entry.id]: res.message }));
        } else {
          setErrorById((prev) => ({ ...prev, [entry.id]: res.message }));
          notify(res.message, "error");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : `${action} failed`;
        setErrorById((prev) => ({ ...prev, [entry.id]: msg }));
        notify(msg, "error");
      } finally {
        setBusyId(null);
      }
    },
    [busyId, onUpdated],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (filter === "installed" && !entry.installed) return false;
      if (filter === "available" && entry.installed) return false;
      if (filter === "acp" && entry.kind !== "acp") return false;
      if (!q) return true;
      return (
        entry.id.toLowerCase().includes(q) ||
        entry.displayName.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        (entry.binary?.toLowerCase().includes(q) ?? false) ||
        (entry.install.package?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [catalog, filter, query]);

  const sourceLabel =
    catalogSource === "live"
      ? "Live ACP Registry"
      : catalogSource === "cache"
        ? "Cached ACP Registry"
        : "Offline snapshot";

  return (
    <div data-provider-catalog="" className="mt-4 border-t border-border-seam pt-4">
      <div className="flex items-start justify-between gap-2 pb-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-xs font-semibold text-foreground">Add provider</h4>
            <span className="text-[11px] text-subtle-foreground tabular-nums">
              {sourceLabel} · {catalog.length}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Browse native coding CLIs and the official ACP Registry. Install supported packages or
            copy an instruction for your agent.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={loading}
            onClick={() => void loadCatalog(true)}
            title="Refresh ACP Registry"
          >
            <RefreshCw className={cn("size-3", loading && "animate-spin")} />
            <span>Sync</span>
          </Button>
          {onClose && (
            <Button variant="ghost" size="xs" aria-label="Close provider catalog" onClick={onClose}>
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Full-width search bar above filter tabs */}
      <div className="flex flex-col gap-2 pb-2.5">
        <div className="relative w-full">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground"
            strokeWidth={1.75}
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search providers…"
            aria-label="Search providers and ACP registry"
            className="h-8 w-full rounded-md border border-border bg-background pr-2.5 pl-8 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
          />
        </div>

        <div
          role="tablist"
          aria-label="Filter provider catalog"
          className="inline-flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-md border border-border-seam bg-surface-recessed p-0.5"
        >
          {FILTER_TABS.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={cn(
                  "cursor-pointer rounded-[4px] px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap",
                  active
                    ? "bg-background text-heading-ink shadow-xs"
                    : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {catalogError && (
        <div
          data-provider-catalog-error=""
          className="mb-2.5 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-1.5 text-[11px] text-destructive-foreground"
        >
          Could not sync catalog: {catalogError}
        </div>
      )}

      {/* Single clean hairline-divided list */}
      <div className="@container max-h-[480px] divide-y divide-border-seam overflow-y-auto rounded-md border border-border-seam bg-background">
        {loading && catalog.length === 0 && (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            Loading provider catalog…
          </div>
        )}

        {!loading && filtered.length === 0 && (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            No matching providers found.
          </div>
        )}

        {filtered.map((entry) => {
          const isBusy = busyId === entry.id;
          const promptCopied = copiedKey === `prompt:${entry.id}`;
          const cmdCopied = copiedKey === `cmd:${entry.id}`;
          const showManual = expandedManualId === entry.id;
          const rowError = errorById[entry.id];
          const kindLabel =
            entry.kind === "native" ? "Native" : entry.kind === "extension" ? "Extension" : "ACP";

          return (
            <div key={entry.id} data-catalog-row={entry.id} className="px-3 py-3">
              <div className="flex flex-col gap-2 @min-[430px]:flex-row @min-[430px]:items-center @min-[430px]:justify-between">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  <span className="text-xs font-semibold text-foreground">{entry.displayName}</span>
                  <Badge variant="muted">{kindLabel}</Badge>
                  {entry.installed && entry.updateAvailable && entry.latestVersion ? (
                    <span className="font-mono text-[11px] text-[var(--sem-info)] tabular-nums">
                      v{entry.installedVersion ?? "?"} → v{entry.latestVersion}
                    </span>
                  ) : entry.installedVersion ? (
                    <span className="font-mono text-[11px] text-subtle-foreground tabular-nums">
                      v{entry.installedVersion}
                    </span>
                  ) : entry.latestVersion ? (
                    <span className="font-mono text-[11px] text-subtle-foreground tabular-nums">
                      v{entry.latestVersion}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {entry.installed && entry.updateAvailable ? (
                    <Button
                      variant="default"
                      size="xs"
                      disabled={Boolean(busyId)}
                      onClick={() => void runAction(entry, "update")}
                    >
                      {isBusy ? (
                        <RefreshCw className="size-3 animate-spin" />
                      ) : (
                        <ArrowUpCircle className="size-3" />
                      )}
                      <span>{isBusy ? "Updating…" : "Update"}</span>
                    </Button>
                  ) : entry.installed ? (
                    <span className="inline-flex items-center gap-1 px-1.5 text-[11px] text-muted-foreground">
                      <Check className="size-3 text-success-foreground" />
                      <span>Installed</span>
                    </span>
                  ) : entry.install.automatable ? (
                    <Button
                      variant="default"
                      size="xs"
                      disabled={Boolean(busyId)}
                      onClick={() => void runAction(entry, "install")}
                    >
                      {isBusy ? (
                        <RefreshCw className="size-3 animate-spin" />
                      ) : (
                        <Download className="size-3" />
                      )}
                      <span>{isBusy ? "Installing…" : "Install"}</span>
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setExpandedManualId((cur) => (cur === entry.id ? null : entry.id))
                      }
                    >
                      <Terminal className="size-3" />
                      <span>Manual install</span>
                    </Button>
                  )}

                  {!entry.installed && (
                    <Button
                      variant="outline"
                      size="xs"
                      data-ask-agent-btn={entry.id}
                      title="Copy install instruction for your agent"
                      onClick={() =>
                        void copyText(
                          `prompt:${entry.id}`,
                          entry.agentPrompt,
                          "Agent install prompt",
                        )
                      }
                    >
                      {promptCopied ? (
                        <>
                          <Check className="size-3 text-success-foreground" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="size-3" />
                          <span>Copy for agent</span>
                        </>
                      )}
                    </Button>
                  )}
                </div>
              </div>

              <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                {entry.description}
              </p>

              {rowError && (
                <div className="mt-2 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-1.5 text-[11px] text-destructive-foreground">
                  {rowError}
                </div>
              )}

              {showManual && (
                <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-2 text-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                      {entry.install.displayCommand}
                    </code>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        className="h-6"
                        onClick={() =>
                          void copyText(`cmd:${entry.id}`, entry.install.displayCommand, "Command")
                        }
                      >
                        {cmdCopied ? (
                          <Check className="size-3 text-success-foreground" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        <span>{cmdCopied ? "Copied" : "Copy"}</span>
                      </Button>
                      {entry.install.url && (
                        <a
                          href={entry.install.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex h-6 items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-muted-foreground underline underline-offset-2 hover:bg-state-hover hover:text-foreground"
                        >
                          <span>Docs</span>
                          <ExternalLink className="size-3" />
                        </a>
                      )}
                    </div>
                  </div>
                  {entry.license && (
                    <div className="text-[10.5px] text-subtle-foreground">
                      License · {entry.license}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
