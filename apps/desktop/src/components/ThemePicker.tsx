import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { browserPreviewDeps, PreviewHub } from "../theme/preview";
import { gridMove, isGridKey, popoverGroups, type ThemeChoice, themeChoices } from "../theme/quick";
import type { ThemeRegistry } from "../theme/registry";
import { type Mode, type ThemePackage, variantFor } from "../theme/schema";
import { cn } from "./ui/utils";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function withAlpha(hex: string, alpha: number): string {
  const value = parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255} ${(value >> 8) & 255} ${value & 255} / ${alpha})`;
}

export function usePreviewHub(): PreviewHub | null {
  const [hub, setHub] = useState<PreviewHub | null>(null);
  useEffect(() => {
    const created = new PreviewHub(browserPreviewDeps(document));
    setHub(created);
    const media =
      typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_MOTION_QUERY) : null;
    const sync = () => {
      created.setReducedMotion(Boolean(media?.matches));
      created.setHidden(document.visibilityState === "hidden");
    };
    sync();
    media?.addEventListener?.("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      media?.removeEventListener?.("change", sync);
      document.removeEventListener("visibilitychange", sync);
      created.dispose();
    };
  }, []);
  return hub;
}

function SceneSketch({ theme }: { theme: ThemePackage }) {
  const [ground, line, light, worker] = theme.palette;
  if (theme.scene.kind === "shader" && theme.scene.fallback.image) {
    return (
      <span
        aria-hidden="true"
        className="absolute inset-0 bg-cover bg-center"
        style={{
          backgroundColor: ground,
          backgroundImage: `url("${theme.scene.fallback.image}")`,
        }}
      />
    );
  }
  const grid = withAlpha(line, 0.55);
  return (
    <span aria-hidden="true" className="absolute inset-0" style={{ background: ground }}>
      <span
        className="absolute inset-x-0 bottom-0 top-[55%]"
        style={{
          backgroundImage: `repeating-linear-gradient(90deg, ${grid} 0 1px, transparent 1px 12px), repeating-linear-gradient(0deg, ${grid} 0 1px, transparent 1px 9px)`,
        }}
      />
      <span
        className="absolute inset-x-0 top-[55%] h-px"
        style={{ background: light, boxShadow: `0 0 6px ${line}` }}
      />
      <span
        className="absolute left-[28%] top-[70%] size-1.5 rounded-full"
        style={{ background: worker, boxShadow: `0 0 6px ${worker}` }}
      />
    </span>
  );
}

export function ScenePreview({ theme, hub }: { theme: ThemePackage; hub: PreviewHub | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvasRef.current;
    if (!hub || !target) return;
    const unregister = hub.register(theme, target);
    const view = target.ownerDocument.defaultView;
    if (!view || typeof view.IntersectionObserver !== "function") return unregister;
    const observer = new view.IntersectionObserver((entries) => {
      for (const entry of entries) {
        hub.setVisible(theme.id, entry.isIntersecting);
      }
    });
    observer.observe(target);
    return () => {
      observer.disconnect();
      unregister();
    };
  }, [hub, theme]);

  return (
    <>
      <SceneSketch theme={theme} />
      <canvas
        ref={canvasRef}
        data-pf-live-preview={theme.id}
        className="pointer-events-none absolute inset-0 size-full"
      />
    </>
  );
}

export function SolidPreview({ theme, mode }: { theme: ThemePackage; mode: Mode }) {
  const { colors } = variantFor(theme, mode);
  return (
    <span
      aria-hidden="true"
      data-pf-solid-preview={theme.id}
      className="absolute inset-0 flex"
      style={{ background: colors.canvas }}
    >
      <span
        className="flex h-full w-[30%] flex-col gap-1 px-1.5 pt-2"
        style={{
          background: colors.sidebar,
          boxShadow: `inset -1px 0 0 ${withAlpha(colors.ink, 0.12)}`,
        }}
      >
        <span
          className="h-1 w-[80%] rounded-full"
          style={{ background: colors.ink, opacity: 0.7 }}
        />
        <span
          className="h-1.5 w-full rounded-[2px]"
          style={{ background: withAlpha(colors.selection, 0.35) }}
        />
        <span
          className="h-1 w-[60%] rounded-full"
          style={{ background: colors.ink, opacity: 0.45 }}
        />
      </span>
      <span className="flex flex-1 flex-col justify-end gap-1.5 px-2 pb-2">
        <span className="h-1 w-[70%] rounded-full" style={{ background: colors.ink }} />
        <span
          className="h-1 w-[45%] rounded-full"
          style={{ background: colors.ink, opacity: 0.6 }}
        />
        <span
          className="mt-0.5 flex h-3 items-center justify-end rounded-[2px] px-0.5"
          style={{
            background: colors.sidebar,
            boxShadow: `inset 0 0 0 1px ${withAlpha(colors.ink, 0.14)}`,
          }}
        >
          <span className="size-2 rounded-[2px]" style={{ background: colors.accent }} />
        </span>
      </span>
    </span>
  );
}

export interface ThemeGridProps {
  registry: ThemeRegistry;
  mode: Mode;
  selectedId: string;
  compact?: boolean;
  onPreview?(choice: ThemeChoice): void;
  onPick(choice: ThemeChoice): void;
}

export function ThemeGrid({
  registry,
  mode,
  selectedId,
  compact = false,
  onPreview,
  onPick,
}: ThemeGridProps) {
  const groups = useMemo(() => popoverGroups(themeChoices(registry)), [registry]);
  const flat = useMemo(() => groups.flatMap((group) => group.choices), [groups]);
  const sizes = useMemo(() => groups.map((group) => group.choices.length), [groups]);
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      flat.findIndex((choice) => choice.id === selectedId),
    ),
  );
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const hub = usePreviewHub();
  const previewRef = useRef(onPreview);
  previewRef.current = onPreview;
  const didMountRef = useRef(false);

  const current = flat[active] ?? null;

  useEffect(() => {
    hub?.setSelected(selectedId);
  }, [hub, selectedId]);

  useEffect(() => {
    hub?.setHovered(current?.theme.kind === "scene" ? current.theme.id : null);
  }, [hub, current]);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (current && previewRef.current) previewRef.current(current);
  }, [current]);

  const didFocusRef = useRef(false);
  useEffect(() => {
    if (!compact || didFocusRef.current) return;
    didFocusRef.current = true;
    buttonsRef.current[active]?.focus({ preventScroll: true });
  }, [compact, active]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isGridKey(event.key)) return;
    event.preventDefault();
    const nextIdx = gridMove(sizes, active, event.key);
    buttonsRef.current[nextIdx]?.focus({ preventScroll: true });
  };

  let index = -1;
  return (
    <div
      role="radiogroup"
      aria-label="Theme"
      data-pf-theme-grid=""
      onKeyDown={handleKeyDown}
      className="flex flex-col gap-3"
    >
      {groups.map((group) => (
        <fieldset
          key={group.label}
          aria-label={group.label}
          className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
        >
          <div className="px-0.5 text-[11px] font-medium uppercase tracking-[0.05em] text-subtle-foreground">
            {group.label}
          </div>
          <div
            className={cn(
              "grid gap-2",
              compact
                ? "grid-cols-3"
                : group.label === "Live Scenes"
                  ? "grid-cols-2 sm:grid-cols-3"
                  : "grid-cols-2 sm:grid-cols-5",
            )}
          >
            {group.choices.map((choice) => {
              index += 1;
              const at = index;
              const checked = choice.id === selectedId;
              const isScene = choice.theme.kind === "scene";
              return (
                <button
                  key={choice.id}
                  ref={(node) => {
                    buttonsRef.current[at] = node;
                  }}
                  type="button"
                  aria-pressed={checked}
                  aria-label={choice.name}
                  tabIndex={at === active ? 0 : -1}
                  data-pf-theme-card={choice.id}
                  data-active={at === active ? "1" : undefined}
                  onFocus={() => setActive(at)}
                  onPointerEnter={() => {
                    setActive(at);
                    hub?.setHovered(isScene ? choice.id : null);
                  }}
                  onPointerLeave={() => {
                    hub?.setHovered(null);
                  }}
                  onClick={() => onPick(choice)}
                  className="group flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    data-pf-theme-thumb=""
                    className={cn(
                      "relative w-full overflow-hidden rounded-[7px] transition-shadow",
                      compact ? "h-[62px]" : isScene ? "h-[86px]" : "h-[64px]",
                      checked
                        ? "ring-2 ring-primary"
                        : "group-hover:ring-1 group-hover:ring-foreground/35 group-data-[active=1]:ring-1 group-data-[active=1]:ring-ring",
                    )}
                  >
                    {isScene ? (
                      <ScenePreview theme={choice.theme} hub={hub} />
                    ) : (
                      <SolidPreview theme={choice.theme} mode={mode} />
                    )}
                  </span>
                  <span className="flex min-w-0 items-center gap-1 px-0.5 text-[11.5px] text-foreground">
                    <span className="truncate">{choice.name}</span>
                    {checked && (
                      <span
                        aria-hidden="true"
                        className="ml-auto size-1.5 shrink-0 rounded-full bg-primary"
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
