import { Check, Plus, Settings2 } from "lucide-react";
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
 * Compact Orbit Server Switcher popover attached to the left-rail footer host indicator.
 * Keeps the default single-local footer identical (`• host`) while giving 1-click access
 * to switch between saved remote/local daemons or open Connection settings.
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
  const activeProfile = savedServers.find((p) => p.id === activeServerId);
  const hostLabel = activeProfile?.name || host || (mode === "demo" ? "demo" : "local");
  const tooltip = formatHostTooltip({ hostLabel, mode, baseUrl, latencyMs, latestSeq });

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    setOverlayOpen("server-switcher", next);
  };

  const handleSwitch = async (id: string, name: string) => {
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
        notify(`Switched to ${name}`);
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
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Switch server (${hostLabel})`}
          title={tooltip}
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[5px] px-2 text-[11.5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <StatusDot tone={dotTone} />
          <span className="max-w-[96px] truncate">{hostLabel}</span>
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        data-server-switcher-popover=""
        className="w-[248px] p-1.5"
      >
        <div className="px-2 py-1">
          <Text variant="micro" tone="subtle" className="font-semibold uppercase tracking-[0.06em]">
            Servers
          </Text>
        </div>

        <div className="flex flex-col gap-0.5" role="menu" aria-label="Saved servers">
          {savedServers.map((server) => {
            const isActive = server.id === activeServerId;
            const isBusy = switchingId === server.id;
            return (
              <button
                key={server.id}
                type="button"
                role="menuitemradio"
                aria-checked={isActive}
                data-server-switch-item={server.id}
                disabled={isBusy}
                onClick={() => void handleSwitch(server.id, server.name)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isActive
                    ? "bg-state-active text-heading-ink"
                    : "text-foreground hover:bg-state-hover",
                )}
              >
                <StatusDot tone={isActive ? dotTone : "muted"} className="shrink-0" />
                <Stack gap="none" className="min-w-0 flex-1">
                  <Row justify="between" gap="xs" className="min-w-0">
                    <span className="truncate text-[12px] font-medium">{server.name}</span>
                    {isActive && latencyMs !== null && (
                      <span className="shrink-0 text-[10.5px] text-subtle-foreground tabular-nums">
                        {latencyMs}ms
                      </span>
                    )}
                  </Row>
                  <span className="truncate font-mono text-[10.5px] text-subtle-foreground">
                    {server.url}
                  </span>
                </Stack>
                {isActive && (
                  <Check className="size-3.5 shrink-0 text-foreground" strokeWidth={2} />
                )}
              </button>
            );
          })}
        </div>

        <div className="my-1.5 border-t border-border-seam" />

        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            data-server-manage-btn=""
            onClick={() => {
              handleOpenChange(false);
              openSettings("connection");
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
