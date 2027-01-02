import { Check, Copy, Settings2 } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { data, notify, openSettings } from "../lib/app";
import { formatProviderLabel, isProviderReady, providerHealthBadge } from "../lib/provider-format";
import { useStore } from "../lib/store";
import { Button } from "./ui/button";

const SETUP_CMD = "fk setup";

/**
 * Calm welcome surface shown when connected to a real fresh `fkd` daemon
 * with zero ledger entries yet. Disappears as soon as the first message lands.
 */
export const EmptyLedgerWelcome = memo(function EmptyLedgerWelcome() {
  const providers = useStore(data, (s) => s.providers);
  const [copied, setCopied] = useState(false);

  const { readyLabels, needsLoginLabels } = useMemo(() => {
    const ready: string[] = [];
    const login: string[] = [];
    for (const p of providers) {
      if (p.enabled === false) continue;
      const badge = providerHealthBadge(p, true);
      const label = formatProviderLabel(p.id, p.displayName);
      if (isProviderReady(p)) ready.push(label);
      else if (badge.label === "Needs login") login.push(label);
    }
    return { readyLabels: ready, needsLoginLabels: login };
  }, [providers]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(SETUP_CMD);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      notify("Clipboard unavailable — select and copy manually.", "error");
    }
  };

  const hasReady = readyLabels.length > 0;

  return (
    <div
      data-empty-ledger-welcome=""
      className="flex w-full max-w-[540px] flex-1 flex-col items-start justify-center py-8 text-left"
    >
      {hasReady ? (
        <>
          <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-heading-ink">
            Ready when you are
          </h2>
          <p className="mt-2 max-w-[48ch] text-[13.5px] leading-relaxed text-muted-foreground">
            Send a message below to start working in this workspace.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-subtle-foreground">
            <span>{readyLabels.length === 1 ? "Active harness:" : "Active harnesses:"}</span>
            <span className="font-medium text-foreground">{readyLabels.join(", ")}</span>
          </div>
          {needsLoginLabels.length > 0 ? (
            <p className="m-0 mt-2 text-[12px] text-subtle-foreground">
              {needsLoginLabels.join(", ")}{" "}
              {needsLoginLabels.length === 1 ? "needs login" : "need login"} — open{" "}
              <button
                type="button"
                onClick={() => openSettings("providers")}
                className="cursor-pointer font-medium text-foreground underline decoration-border-seam underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                Providers
              </button>
              .
            </p>
          ) : null}
        </>
      ) : (
        <>
          <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-heading-ink">
            No agent harness is ready yet
          </h2>
          <p className="mt-2 max-w-[48ch] text-[13.5px] leading-relaxed text-muted-foreground">
            Run one command in your terminal to detect and configure an installed harness, or open{" "}
            <button
              type="button"
              onClick={() => openSettings("providers")}
              className="cursor-pointer font-medium text-foreground underline decoration-border-seam underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              Providers
            </button>{" "}
            in Settings.
          </p>
          <div className="mt-4 flex w-full items-center justify-between gap-3 rounded-md border border-border-seam bg-surface-recessed px-3.5 py-2.5">
            <code className="select-all font-mono text-[12.5px] text-foreground">{SETUP_CMD}</code>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void handleCopy()}
              className="h-7 shrink-0"
            >
              {copied ? (
                <>
                  <Check className="size-3" strokeWidth={1.8} aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="size-3" strokeWidth={1.8} aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </Button>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => openSettings("providers")}
            className="mt-3 -ml-2 h-8 text-[12px] text-muted-foreground"
          >
            <Settings2 className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
            <span>Open Providers in Settings</span>
          </Button>
        </>
      )}
    </div>
  );
});
