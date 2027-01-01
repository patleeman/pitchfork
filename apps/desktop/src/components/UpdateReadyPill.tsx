import { RefreshCw, X } from "lucide-react";
import { memo, useCallback, useState } from "react";
import { data, notify, ui } from "../lib/app";
import { attentionStore } from "../lib/presence";
import { useStore } from "../lib/store";
import {
  dismissDesktopBundleUpdate,
  getManualReloadRisk,
  reloadIntoDesktopBundle,
  uiBundleStore,
} from "../lib/ui-bundle";
import { cn } from "./ui/utils";

export function captureCurrentReloadSnapshot() {
  const uiState = ui.get();
  const dataState = data.get();
  return {
    bench: uiState.bench,
    side: uiState.side,
    tabs: uiState.tabs.map((t) => ({ ...t })),
    activeTab: uiState.activeTab,
    mainSurface: uiState.mainSurface,
    mainViewMode: uiState.mainViewMode,
    topicFilters: [...uiState.topicFilters],
    branchId: dataState.branchId,
    settingsSection: uiState.settingsSection,
    drafts: uiState.drafts.map((d) => ({ ...d })),
  };
}

export const UpdateReadyPill = memo(function UpdateReadyPill({
  className,
  floating = false,
}: {
  className?: string;
  floating?: boolean;
}) {
  const status = useStore(uiBundleStore, (s) => s.status);
  const readyHash = useStore(uiBundleStore, (s) => s.readyHash);
  const dismissedHash = useStore(uiBundleStore, (s) => s.dismissedHash);
  const [reloading, setReloading] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<string | null>(null);

  const visible = status === "ready" && Boolean(readyHash) && dismissedHash !== readyHash;

  const currentManualRisk = useCallback(() => {
    const attachmentCount = Object.values(data.get().attachments).reduce(
      (sum, list) => sum + list.length,
      0,
    );
    return getManualReloadRisk({
      isDictating: attentionStore.get().isDictating,
      attachmentCount,
    });
  }, []);

  const executeReload = useCallback(
    (allowVolatileWork = false) => {
      if (!readyHash || reloading) return;
      setConfirmRisk(null);
      setReloading(true);
      void reloadIntoDesktopBundle({
        hash: readyHash,
        captureSnapshot: captureCurrentReloadSnapshot,
        shouldAbort: allowVolatileWork ? undefined : () => currentManualRisk() !== null,
      })
        .then((res) => {
          if (!res.reloaded) {
            setReloading(false);
            if (res.reason === "persist_failed") {
              notify("Could not save workspace state before reload — update paused", "error");
            } else if (res.reason === "aborted_unsafe" && !allowVolatileWork) {
              setConfirmRisk(currentManualRisk() ?? "Active work detected");
            }
          }
        })
        .catch((err) => {
          setReloading(false);
          notify(err instanceof Error ? err.message : "Could not reload update", "error");
        });
    },
    [readyHash, reloading, currentManualRisk],
  );

  const handleReload = useCallback(() => {
    if (!readyHash || reloading) return;
    const risk = currentManualRisk();
    if (risk) {
      setConfirmRisk(risk);
      return;
    }
    executeReload(false);
  }, [readyHash, reloading, currentManualRisk, executeReload]);

  const handleDismiss = useCallback(() => {
    if (!readyHash) return;
    setConfirmRisk(null);
    dismissDesktopBundleUpdate(readyHash);
  }, [readyHash]);

  if (!visible || !readyHash) return null;

  if (confirmRisk) {
    return (
      <div
        data-pf-update-pill=""
        role="alertdialog"
        aria-label="Confirm reload"
        className={cn(
          "flex flex-col gap-1.5 rounded-[7px] border border-border bg-popover/92 p-2 text-[11px] text-foreground shadow-sm backdrop-blur-md",
          floating && "fixed bottom-3.5 left-3.5 z-40 w-60 shadow-md",
          className,
        )}
      >
        <span className="leading-snug text-muted-foreground">{confirmRisk}. Reload now?</span>
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={() => setConfirmRisk(null)}
            className="cursor-pointer rounded-[4px] px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => executeReload(true)}
            className="cursor-pointer rounded-[4px] bg-state-active px-1.5 py-0.5 font-medium text-heading-ink transition-colors hover:bg-state-hover"
          >
            Reload anyway
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-pf-update-pill=""
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center justify-between gap-1 rounded-[7px] border border-border bg-popover/92 px-2 py-1 text-[11.5px] text-foreground shadow-sm backdrop-blur-md transition-colors",
        floating && "fixed bottom-3.5 left-3.5 z-40 shadow-md",
        className,
      )}
    >
      <button
        type="button"
        onClick={handleReload}
        disabled={reloading}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[4px] px-1 py-0.5 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60"
      >
        <RefreshCw
          className={cn("size-3 shrink-0 text-muted-foreground", reloading && "animate-spin")}
          strokeWidth={1.75}
        />
        <span className="truncate text-muted-foreground">Update ready</span>
        <span className="text-subtle-foreground" aria-hidden="true">
          ·
        </span>
        <span className="shrink-0 font-medium text-heading-ink">
          {reloading ? "Reloading…" : "Reload"}
        </span>
      </button>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label="Dismiss update notification"
        title="Dismiss"
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3" strokeWidth={1.75} />
      </button>
    </div>
  );
});
