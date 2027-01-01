import { SlidersHorizontal, SwatchBook } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  openSettings,
  setOverlayOpen,
  setTheme,
  setThemeAppearance,
  setThemePreview,
  ui,
} from "../lib/app";
import type { AppearancePrefs, ThemeId } from "../lib/prefs";
import { useStore } from "../lib/store";
import { solidCounterpart, themeHasBothModes } from "../theme/appearance";
import { canonicalThemeId, getThemePackage, THEME_REGISTRY } from "../theme/registry";
import type { Mode } from "../theme/schema";
import { ActionButton, Row, SegmentedControl, Text } from "../ui";
import { ThemeGrid } from "./ThemePicker";
import { cn } from "./ui/utils";

const MODE_OPTIONS = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
] as const;

export interface PopoverRevertSnapshot {
  theme: ThemeId;
  appearance: AppearancePrefs | null;
}

/** Reverts live hover preview back to the last explicitly committed snapshot inside the popover. */
export function revertPopoverPreview(
  snapshot: PopoverRevertSnapshot | null,
  applyCommitted: (theme: ThemeId, appearance: AppearancePrefs | null) => void,
  clearPreview: () => void,
): void {
  clearPreview();
  if (snapshot) {
    applyCommitted(snapshot.theme, snapshot.appearance);
  }
}

export function ThemePopoverTrigger() {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number }>({ left: 12, bottom: 48 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Snapshot of the theme/mode currently committed while the popover is open.
  // Toggling Dark/Light updates this snapshot (keeping Escape revert active for subsequent hovers).
  // Only clicking a theme card sets committedAndClosedRef = true.
  const revertSnapshotRef = useRef<PopoverRevertSnapshot | null>(null);
  const committedAndClosedRef = useRef(false);

  const theme = useStore(ui, (s) => s.theme);
  const appearance = useStore(ui, (s) => s.appearance);
  const activeId = canonicalThemeId(theme);
  const activePkg = getThemePackage(activeId);
  const currentMode: Mode =
    appearance?.mode && activePkg?.variants[appearance.mode]
      ? appearance.mode
      : activePkg?.variants.dark
        ? "dark"
        : "light";
  const supportsBoth = activePkg ? themeHasBothModes(activePkg) : false;

  useEffect(() => {
    setOverlayOpen("theme-popover", open);
    return () => setOverlayOpen("theme-popover", false);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const left = Math.max(10, Math.min(rect.left - 80, window.innerWidth - 400));
      const bottom = Math.max(10, window.innerHeight - rect.top + 8);
      setPos({ left, bottom });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    committedAndClosedRef.current = false;
    const cur = ui.get();
    revertSnapshotRef.current = {
      theme: cur.theme,
      appearance: cur.appearance ? { ...cur.appearance } : null,
    };

    const revertIfNeeded = () => {
      if (committedAndClosedRef.current) return;
      const snap = revertSnapshotRef.current;
      revertPopoverPreview(
        snap,
        (t, a) => {
          setTheme(t, a?.mode);
        },
        () => setThemePreview(null),
      );
    };

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      revertIfNeeded();
      committedAndClosedRef.current = true;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        revertIfNeeded();
        committedAndClosedRef.current = true;
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      revertIfNeeded();
    };
  }, [open]);

  const handleToggle = () => {
    if (open) {
      if (!committedAndClosedRef.current) {
        const snap = revertSnapshotRef.current;
        revertPopoverPreview(
          snap,
          (t, a) => setTheme(t, a?.mode),
          () => setThemePreview(null),
        );
        committedAndClosedRef.current = true;
      }
      setOpen(false);
    } else {
      setOpen(true);
    }
  };

  const handlePickMode = (nextMode: Mode) => {
    if (!activePkg) return;
    if (supportsBoth) {
      setThemeAppearance({ mode: nextMode });
      const updated = ui.get();
      revertSnapshotRef.current = {
        theme: updated.theme,
        appearance: updated.appearance ? { ...updated.appearance } : null,
      };
      return;
    }
    if (activePkg.kind === "classic") {
      const nextId = solidCounterpart(activeId, nextMode) as ThemeId;
      setTheme(nextId, nextMode);
      const updated = ui.get();
      revertSnapshotRef.current = {
        theme: updated.theme,
        appearance: updated.appearance ? { ...updated.appearance } : null,
      };
    }
  };

  const canSwitchMode = supportsBoth || activePkg?.kind === "classic";

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Theme & Appearance"
            data-pf-theme-popover=""
            data-pf-glass-popover=""
            style={{ left: `${pos.left}px`, bottom: `${pos.bottom}px` }}
            className="fixed z-50 w-[392px] max-w-[calc(100vw-20px)] rounded-[10px] border border-border bg-popover p-3 text-popover-foreground shadow-xl"
            onPointerLeave={() => {
              if (!committedAndClosedRef.current) setThemePreview(null);
            }}
          >
            <Row justify="between" align="center" gap="sm" className="mb-2.5">
              <div className="min-w-0">
                <Text variant="heading" tone="heading" truncate className="block text-[13px]">
                  {activePkg?.name ?? "Theme"}
                </Text>
              </div>
              {canSwitchMode && (
                <SegmentedControl
                  ariaLabel="Color mode"
                  items={MODE_OPTIONS}
                  value={currentMode}
                  onChange={handlePickMode}
                />
              )}
            </Row>

            <ThemeGrid
              registry={THEME_REGISTRY}
              mode={currentMode}
              selectedId={activeId}
              compact
              onPreview={(choice) => {
                const pkg = choice.theme;
                const previewMode: Mode | undefined =
                  appearance?.mode && pkg.variants[appearance.mode]
                    ? appearance.mode
                    : pkg.variants.dark
                      ? "dark"
                      : "light";
                setThemePreview({
                  themeId: choice.id as ThemeId,
                  appearance: {
                    ...(appearance ?? {}),
                    ...(previewMode ? { mode: previewMode } : {}),
                  },
                });
              }}
              onPick={(choice) => {
                committedAndClosedRef.current = true;
                const pkg = choice.theme;
                const nextMode: Mode | undefined =
                  appearance?.mode && pkg.variants[appearance.mode] ? appearance.mode : undefined;
                setTheme(choice.id as ThemeId, nextMode);
                setOpen(false);
              }}
            />

            <div className="mt-3 flex items-center justify-between border-t border-border-seam pt-2">
              <Text variant="micro" tone="subtle">
                Hover to preview · Esc reverts
              </Text>
              <ActionButton
                variant="ghost"
                size="xs"
                onClick={() => {
                  if (!committedAndClosedRef.current) {
                    const snap = revertSnapshotRef.current;
                    revertPopoverPreview(
                      snap,
                      (t, a) => setTheme(t, a?.mode),
                      () => setThemePreview(null),
                    );
                    committedAndClosedRef.current = true;
                  }
                  setOpen(false);
                  openSettings("appearance");
                }}
              >
                <SlidersHorizontal className="size-3" />
                <span>Customize</span>
              </ActionButton>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-pf-theme-trigger=""
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Theme & Appearance"
        title="Theme & Appearance"
        onClick={handleToggle}
        className={cn(
          "inline-flex size-7 cursor-pointer items-center justify-center rounded-[5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground",
          open && "bg-state-active text-foreground",
        )}
      >
        <SwatchBook className="size-3.5" strokeWidth={1.7} />
      </button>
      {popover}
    </div>
  );
}
