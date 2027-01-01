import { Check, ChevronDown, Mic, RefreshCw } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { type AudioInputDeviceOption, resolveAudioInputLabel } from "../../lib/dictation";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../ui/utils";

export interface MicDevicePickerProps {
  devices: readonly AudioInputDeviceOption[];
  selectedDeviceId: string;
  onSelectDevice: (deviceId: string) => void;
  onRefreshDevices: () => void;
  /** Called when opening the menu so overlay shortcut tracking stays accurate. */
  onMenuOpenChange?: (open: boolean) => void;
  /** Compact labeled button shown inside the active dictation bar. */
  compact?: boolean;
  /** Controlled initial open state (for tests and visual QA). */
  defaultMenuOpen?: boolean;
  /** Primary click handler for the resting Mic button when not compact. */
  onStartDictation?: () => void;
}

/**
 * Uncluttered microphone control + recording-device selector popover.
 * In resting mode, renders a sleek `[Mic | ▾]` button cluster; while dictating,
 * renders a compact device button that lets users see or switch the active mic.
 */
export function MicDevicePicker({
  devices,
  selectedDeviceId,
  onSelectDevice,
  onRefreshDevices,
  onMenuOpenChange,
  compact = false,
  defaultMenuOpen = false,
  onStartDictation,
}: MicDevicePickerProps) {
  const [open, setOpen] = useState(defaultMenuOpen);
  const menuId = useId();

  useEffect(() => {
    onMenuOpenChange?.(open);
    return () => {
      onMenuOpenChange?.(false);
    };
  }, [open, onMenuOpenChange]);

  const activeLabel = resolveAudioInputLabel(selectedDeviceId, devices);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) onRefreshDevices();
  };

  const handleSelect = (id: string) => {
    onSelectDevice(id === "default" ? "" : id);
    setOpen(false);
  };

  const selectableDevices = devices.filter((d) => d.deviceId !== "" && d.deviceId !== "default");

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {compact ? (
        <PopoverTrigger asChild>
          <button
            type="button"
            data-mic-device-trigger=""
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            aria-label={`Microphone: ${activeLabel}`}
            title={`Recording device: ${activeLabel}`}
            className="inline-flex h-7 max-w-[148px] shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-state-hover data-[state=open]:text-foreground"
          >
            <Mic className="size-3 shrink-0" strokeWidth={1.8} />
            <span className="truncate">{activeLabel}</span>
            <ChevronDown className="size-3 shrink-0 opacity-75" strokeWidth={1.8} />
          </button>
        </PopoverTrigger>
      ) : (
        <div
          data-mic-control=""
          className="inline-flex h-7 shrink-0 items-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        >
          <button
            type="button"
            onClick={onStartDictation}
            title={`Dictate message (${activeLabel})`}
            aria-label="Dictate message"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-l-md transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Mic className="size-3.5" strokeWidth={1.7} />
          </button>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-mic-device-trigger=""
              aria-haspopup="menu"
              aria-expanded={open}
              aria-controls={open ? menuId : undefined}
              aria-label="Select recording microphone"
              title={`Recording device: ${activeLabel}`}
              className="inline-flex h-7 w-4 cursor-pointer items-center justify-center rounded-r-md opacity-75 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:opacity-100"
            >
              <ChevronDown className="size-3" strokeWidth={1.9} />
            </button>
          </PopoverTrigger>
        </div>
      )}
      <PopoverContent
        id={menuId}
        role="menu"
        aria-label="Recording microphone"
        side="top"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        data-mic-device-menu=""
        className="w-[248px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      >
        <div className="flex items-center justify-between gap-2 px-2 py-1 text-[11px] font-medium text-subtle-foreground">
          <span>Recording device</span>
          <button
            type="button"
            onClick={onRefreshDevices}
            title="Refresh microphones"
            aria-label="Refresh microphones"
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <RefreshCw className="size-3" strokeWidth={1.8} />
          </button>
        </div>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!selectedDeviceId || selectedDeviceId === "default"}
          data-mic-option="default"
          onClick={() => handleSelect("")}
          className={cn(
            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
            (!selectedDeviceId || selectedDeviceId === "default") && "bg-state-active font-medium",
          )}
        >
          <span className="truncate">System default</span>
          {(!selectedDeviceId || selectedDeviceId === "default") && (
            <Check className="size-3.5 shrink-0" />
          )}
        </button>
        {selectableDevices.length > 0 && (
          <hr className="my-1 border-0 border-t border-border-seam" />
        )}
        {selectableDevices.map((device) => {
          const active = selectedDeviceId === device.deviceId;
          return (
            <button
              key={device.deviceId}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              data-mic-option={device.deviceId}
              onClick={() => handleSelect(device.deviceId)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
                active && "bg-state-active font-medium",
              )}
            >
              <span className="truncate">{device.label}</span>
              {active && <Check className="size-3.5 shrink-0" />}
            </button>
          );
        })}
        {selectableDevices.length === 0 && (
          <p className="px-2 py-1.5 text-[11px] leading-snug text-subtle-foreground">
            Grant microphone permission to show device names.
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
