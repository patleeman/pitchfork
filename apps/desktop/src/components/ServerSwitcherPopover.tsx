import { Check, ChevronsUpDown, Plus, Settings2 } from "lucide-react";
import { memo, useState } from "react";
import {
  attempt,
  data,
  getPrefs,
  notify,
  openSettings,
  setOverlayOpen,
  switchServer,
} from "../lib/app";
import { isEmbedRequest } from "../lib/embed";
import { formatServerDisplayName } from "../lib/servers";
import { useStore } from "../lib/store";
import { Row, Stack, StatusDot, Text } from "../ui";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { cn } from "./ui/utils";

/** Maps live connection state to a calm StatusDot tone. */
export function hostStatusTone(
  mode: string,
  wsState: "open" | "connecting" | "closed",
): "info" | "success" | "warning" | "danger" {
  if (mode === "demo") return "info";
  if (wsState === "open") return "success";
  if (wsState === "connecting") return "warning";
  return "danger";
}

/**
 * Short secondary cue shown ONLY when the connection is not live and healthy.
 * Returns `null` at rest when live + connected so the rail footer stays calm.
 */
export function hostStatusCue(
  mode: string,
  wsState: "open" | "connecting" | "closed",
): string | null {
  if (mode === "demo") return "Demo";
  if (mode === "disconnected") return "Offline";
  if (mode === "connecting" || wsState === "connecting") return "Connecting…";
  if (wsState === "open") return null;
  return "Offline";
}

/** Builds a concise native tooltip summarizing host connection metadata. */
export function formatHostTooltip(input: {
  hostLabel: string;
  mode: string;
  baseUrl: string;
  latencyMs: number | null;
  latestSeq: number;
}): string {
  const parts = [`Host: ${input.hostLabel}`, input.baseUrl || input.mode || "local"];
  if (input.latencyMs !== null) parts.push(`${input.latencyMs}ms`);
  parts.push(`ledger #${input.latestSeq}`);
  return `${parts.join(" · ")} — Switch server or open Connection settings`;
}

/**
 * Full-width Orbit Server Switcher popover rendered as the top row of the left-rail footer.
 * Shortens Tailscale/mDNS hostnames cleanly, stays quiet at rest when live and connected,
 * and opens an aligned menu showing full URLs, latency, and Connection settings access.
 */
export const ServerSwitcherPopover = memo(function ServerSwitcherPopover() {
  const mode = useStore(data, (s) => s.mode);
  const wsState = useStore(data, (s) => s.wsState);
  const host = useStore(data, (s) => s.host);
  const baseUrl = useStore(data, (s) => s.baseUrl);
  const latencyMs = useStore(data, (s) => s.latencyMs);
  const latestSeq = useStore(data, (s) => s.latestSeq);
  useStore(data, (s) => s.secretsRev);

  const [open, setOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const prefs = getPrefs();
  const savedServers = prefs.savedServers;
  const activeServerId = prefs.activeServerId;
  const embedMode = isEmbedRequest();

  const dotTone = hostStatusTone(mode, wsState);
  const statusCue = hostStatusCue(mode, wsState);
  const activeProfile = savedServers.find((p) => p.id === activeServerId);
  const hostLabel = activeProfile
    ? formatServerDisplayName(activeProfile)
    : host || (mode === "demo" ? "demo" : "local");
  const tooltip = formatHostTooltip({
    hostLabel,
    mode,
    baseUrl: baseUrl || activeProfile?.url || "",
    latencyMs,
    latestSeq,
  });
  const cueToneClass =
    dotTone === "warning"
      ? "text-[var(--sem-warning)]"
      : dotTone === "danger"
        ? "text-[var(--sem-danger)]"
        : "text-muted-foreground";

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    setOverlayOpen("server-switcher", next);
  };

  const handleSwitch = async (id: string, displayName: string) => {
    if (embedMode) {
      handleOpenChange(false);
      openSettings("connection");
      return;
    }
    if (id === activeServerId && mode === "live") {
      handleOpenChange(false);
      return;
    }
    setSwitchingId(id);
    try {
      const switched = await attempt("Switch server failed", () => switchServer(id));
      if (switched) {
        notify(`Switched to ${displayName}`);
        handleOpenChange(false);
      }
    } finally {
      setSwitchingId(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-host-status-btn=""
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={
            statusCue
              ? `Switch server (${hostLabel}, ${statusCue})`
              : `Switch server (${hostLabel})`
          }
          title={tooltip}
          className={cn(
            "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-[6px] pl-2 pr-[7px] text-left text-[12px] text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            open && "bg-state-active text-heading-ink",
          )}
        >
          <span className="flex w-3.5 shrink-0 items-center justify-center">
            <StatusDot tone={dotTone} />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">{hostLabel}</span>
          {statusCue && (
            <span data-host-status-cue="" className={cn("shrink-0 text-[11px]", cueToneClass)}>
              {statusCue}
            </span>
          )}
          <ChevronsUpDown
            className="size-3.5 shrink-0 text-subtle-foreground"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        data-server-switcher-popover=""
        className="w-[280px] max-w-[calc(100vw-16px)] p-1.5"
      >
        <div className="px-2 pt-1 pb-1.5">
          <Text variant="micro" tone="subtle" className="font-semibold uppercase tracking-[0.06em]">
            Servers
          </Text>
        </div>

        <ul className="flex flex-col gap-0.5" aria-label="Saved servers">
          {savedServers.map((server) => {
            const isActive = server.id === activeServerId;
            const isBusy = switchingId === server.id;
            const displayName = formatServerDisplayName(server);
            const activeMeta = isActive
              ? (statusCue ?? (latencyMs !== null ? `${latencyMs}ms` : null))
              : null;
            return (
              <li key={server.id}>
                <button
                  type="button"
                  aria-current={isActive ? "true" : undefined}
                  data-server-switch-item={server.id}
                  disabled={isBusy}
                  onClick={() => void handleSwitch(server.id, displayName)}
                  className={cn(
                    "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60 max-md:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]",
                    isActive
                      ? "bg-state-active text-heading-ink"
                      : "text-foreground hover:bg-state-hover",
                  )}
                >
                  <StatusDot tone={isActive ? dotTone : "muted"} className="shrink-0" />
                  <Stack gap="none" className="min-w-0 flex-1">
                    <Row justify="between" align="center" gap="xs" className="min-w-0">
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                        {displayName}
                      </span>
                      {activeMeta && (
                        <span
                          className={cn(
                            "shrink-0 text-[10.5px] tabular-nums",
                            statusCue && (dotTone === "warning" || dotTone === "danger")
                              ? cueToneClass
                              : "text-foreground/80",
                          )}
                        >
                          {activeMeta}
                        </span>
                      )}
                    </Row>
                    <span
                      className={cn(
                        "truncate font-mono text-[10.5px]",
                        isActive ? "text-foreground/80" : "text-subtle-foreground",
                      )}
                    >
                      {server.url}
                    </span>
                  </Stack>
                  {isActive && (
                    <Check
                      className="size-3.5 shrink-0 text-foreground"
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  )}
                </button>
              </li>
            );
          })}
        </ul>

        <div className="my-1.5 border-t border-border-seam" />

        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            data-server-manage-btn=""
            onClick={() => {
              handleOpenChange(false);
              openSettings("connection");
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]"
          >
            {savedServers.length <= 1 ? (
              <Plus className="size-3.5 shrink-0" strokeWidth={1.75} />
            ) : (
              <Settings2 className="size-3.5 shrink-0" strokeWidth={1.75} />
            )}
            <span>{savedServers.length <= 1 ? "Add server…" : "Manage connections…"}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
});
