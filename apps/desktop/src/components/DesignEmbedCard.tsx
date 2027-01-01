import {
  Code2,
  ExternalLink,
  Eye,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { api, data, openArtifact } from "../lib/app";
import {
  DEFAULT_DESIGN_EMBED_HEIGHT,
  type DesignDirective,
  wrapSandboxedHtmlEmbed,
} from "../lib/design-directive";
import {
  computeEmbedFrameLayout,
  computeEmbedModalLayout,
  type DesignViewportSize,
} from "../lib/design-layout";
import { highlightCodeLines } from "../lib/markdown";
import { useStore } from "../lib/store";
import type { DesignDetail, DesignScreen } from "../lib/types";

export { computeEmbedFrameLayout, computeEmbedModalLayout };

const MAX_CACHE_ENTRIES = 120;
const COMPACT_HTML_HEIGHT = 360;
const EXPANDED_HTML_HEIGHT = 640;

interface CachedDesignMeta {
  readonly title: string;
  readonly screenId?: string;
  readonly screenTitle?: string;
  readonly htmlRev?: string;
  readonly viewport?: DesignViewportSize;
}

const screenHtmlCache = new Map<string, string>();
const designMetaCache = new Map<string, CachedDesignMeta>();

function htmlCacheKey(designId: string, screenId: string, htmlRev?: string): string {
  return `${designId}\0${screenId}\0${htmlRev ?? ""}`;
}

function cacheSet<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Exposes cache helpers for unit tests and deterministic verification. */
export function clearDesignEmbedCache(): void {
  screenHtmlCache.clear();
  designMetaCache.clear();
}

export function seedDesignEmbedCache(
  designId: string,
  screenId: string,
  html: string,
  htmlRev?: string,
  meta?: CachedDesignMeta,
): void {
  cacheSet(screenHtmlCache, htmlCacheKey(designId, screenId, htmlRev), html);
  if (meta) {
    cacheSet(designMetaCache, designId, meta);
  }
}

function pickDefaultScreen(
  screens: readonly DesignScreen[],
  requestedScreen?: string,
): DesignScreen | undefined {
  if (screens.length === 0) return undefined;
  if (requestedScreen) {
    const exact = screens.find((s) => s.id === requestedScreen);
    if (exact) return exact;
    const byTitle = screens.find((s) => s.title.toLowerCase() === requestedScreen.toLowerCase());
    if (byTitle) return byTitle;
  }
  // Prefer the most recently updated screen, falling back to the last/first screen.
  let latest = screens[screens.length - 1] ?? screens[0];
  let latestTime = latest ? Date.parse(latest.updatedAt || "") : Number.NaN;
  for (const screen of screens) {
    const ts = Date.parse(screen.updatedAt || "");
    if (Number.isFinite(ts) && (!Number.isFinite(latestTime) || ts > latestTime)) {
      latest = screen;
      latestTime = ts;
    }
  }
  return latest;
}

type DesignLoadState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly html: string;
      readonly screenId: string;
      readonly screenLabel: string;
      readonly designTitle: string;
      readonly viewport?: DesignViewportSize;
    }
  | { readonly status: "empty"; readonly designTitle: string }
  | { readonly status: "error"; readonly designTitle: string };

function readScreenViewport(screen?: DesignScreen): DesignViewportSize | undefined {
  const w = screen?.viewport?.width;
  const h = screen?.viewport?.height;
  if (
    typeof w === "number" &&
    typeof h === "number" &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  ) {
    return { width: w, height: h };
  }
  return undefined;
}

export const DesignEmbedCard = memo(function DesignEmbedCard({
  directive,
}: {
  directive: DesignDirective;
}) {
  const artifactsRev = useStore(data, (s) => s.artifactsRev);
  const [expanded, setExpanded] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const [windowSize, setWindowSize] = useState<{ width: number; height: number }>(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1440, height: 900 },
  );
  const bodyRef = useCallback((el: HTMLDivElement | null) => {
    setBodyEl(el);
  }, []);

  const initialMeta = designMetaCache.get(directive.id);
  const initialScreenId = directive.screen ?? initialMeta?.screenId;
  const initialCachedHtml = initialScreenId
    ? screenHtmlCache.get(htmlCacheKey(directive.id, initialScreenId, initialMeta?.htmlRev))
    : undefined;

  const [state, setState] = useState<DesignLoadState>(() => {
    if (initialCachedHtml !== undefined && initialScreenId) {
      return {
        status: "ready",
        html: initialCachedHtml,
        screenId: initialScreenId,
        screenLabel: initialMeta?.screenTitle ?? initialScreenId,
        designTitle: directive.title ?? initialMeta?.title ?? directive.id,
        ...(initialMeta?.viewport ? { viewport: initialMeta.viewport } : {}),
      };
    }
    return { status: "loading" };
  });

  useEffect(() => {
    if (!bodyEl) return;
    const updateWidth = (next: number) => {
      const rounded = Math.max(0, Math.round(next));
      setContainerWidth((prev) => (prev === rounded ? prev : rounded));
    };
    updateWidth(bodyEl.getBoundingClientRect().width || bodyEl.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") updateWidth(width);
    });
    observer.observe(bodyEl);
    return () => observer.disconnect();
  }, [bodyEl]);

  useEffect(() => {
    if (!expanded || typeof window === "undefined") return;
    setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    const onResize = () => {
      setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  useEffect(() => {
    let cancelled = false;
    void artifactsRev;

    const load = async () => {
      try {
        const detail = (await api().readDesign(directive.id)) as DesignDetail;
        if (cancelled) return;
        const designTitle = directive.title ?? detail.title ?? directive.id;
        const screens = Array.isArray(detail.screens) ? detail.screens : [];
        const targetScreen = pickDefaultScreen(screens, directive.screen);

        if (!targetScreen && !directive.screen) {
          cacheSet(designMetaCache, directive.id, { title: designTitle });
          setState({ status: "empty", designTitle });
          return;
        }

        const resolvedScreenId = targetScreen?.id ?? (directive.screen as string);
        const resolvedHtmlRev = targetScreen?.htmlRev;
        const screenLabel = targetScreen?.title || resolvedScreenId;
        const viewport = readScreenViewport(targetScreen);

        cacheSet(designMetaCache, directive.id, {
          title: designTitle,
          screenId: resolvedScreenId,
          screenTitle: screenLabel,
          ...(resolvedHtmlRev ? { htmlRev: resolvedHtmlRev } : {}),
          ...(viewport ? { viewport } : {}),
        });

        const key = htmlCacheKey(directive.id, resolvedScreenId, resolvedHtmlRev);
        const cached = screenHtmlCache.get(key);
        if (cached !== undefined) {
          setState({
            status: "ready",
            html: cached,
            screenId: resolvedScreenId,
            screenLabel,
            designTitle,
            ...(viewport ? { viewport } : {}),
          });
          return;
        }

        const html = await api().screenHtml(directive.id, resolvedScreenId);
        if (cancelled) return;
        cacheSet(screenHtmlCache, key, html);
        setState({
          status: "ready",
          html,
          screenId: resolvedScreenId,
          screenLabel,
          designTitle,
          ...(viewport ? { viewport } : {}),
        });
      } catch {
        if (cancelled) return;
        const fallbackTitle =
          directive.title ?? designMetaCache.get(directive.id)?.title ?? directive.id;
        // Keep previously rendered HTML if a background refresh fails.
        setState((prev) =>
          prev.status === "ready" ? prev : { status: "error", designTitle: fallbackTitle },
        );
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [directive.id, directive.screen, directive.title, artifactsRev]);

  const displayTitle =
    state.status === "ready" || state.status === "empty" || state.status === "error"
      ? state.designTitle
      : (directive.title ?? initialMeta?.title ?? directive.id);
  const screenBadge =
    state.status === "ready"
      ? state.screenLabel
      : (directive.screen ?? initialMeta?.screenTitle ?? undefined);
  const viewport = state.status === "ready" ? state.viewport : initialMeta?.viewport;

  const baseHeight = directive.height ?? DEFAULT_DESIGN_EMBED_HEIGHT;
  const inlineLayout = computeEmbedFrameLayout(containerWidth, viewport, directive.height, false);
  const modalLayout = useMemo(
    () => computeEmbedModalLayout(windowSize.width, windowSize.height, viewport),
    [windowSize.width, windowSize.height, viewport],
  );
  const srcDoc = useMemo(
    () =>
      state.status === "ready"
        ? wrapSandboxedHtmlEmbed(state.html, { title: displayTitle })
        : undefined,
    [state, displayTitle],
  );

  return (
    <div
      className="pf-embed-card"
      data-design-id={directive.id}
      data-design-screen={state.status === "ready" ? state.screenId : (directive.screen ?? "")}
      data-embed-scale={state.status === "ready" ? inlineLayout.scale.toFixed(4) : undefined}
    >
      <div className="pf-embed-head">
        <div className="pf-embed-title-group">
          <span className="pf-embed-icon" aria-hidden="true">
            <LayoutGrid className="size-3.5" strokeWidth={1.75} />
          </span>
          <span className="pf-embed-title" title={directive.subtitle ?? displayTitle}>
            {displayTitle}
          </span>
          {screenBadge ? <span className="pf-embed-badge">{screenBadge}</span> : null}
        </div>
        <div className="pf-embed-actions">
          {state.status === "ready" ? (
            <button
              type="button"
              className="pf-embed-btn"
              onClick={() => setExpanded((prev) => !prev)}
              aria-label={expanded ? "Close expanded design preview" : "Expand design preview"}
            >
              {expanded ? (
                <>
                  <Minimize2 className="size-3" strokeWidth={1.75} />
                  <span>Collapse</span>
                </>
              ) : (
                <>
                  <Maximize2 className="size-3" strokeWidth={1.75} />
                  <span>Expand</span>
                </>
              )}
            </button>
          ) : null}
          <button
            type="button"
            className="pf-embed-btn"
            onClick={() => openArtifact("design", directive.id, displayTitle)}
            title="Open design in Workbench"
          >
            <ExternalLink className="size-3" strokeWidth={1.75} />
            <span>Open in Workbench</span>
          </button>
        </div>
      </div>

      {state.status === "ready" && srcDoc ? (
        <div
          ref={bodyRef}
          className={
            inlineLayout.centered
              ? "pf-embed-viewport pf-embed-viewport-centered"
              : "pf-embed-viewport"
          }
          style={{ height: `${inlineLayout.wrapperHeight}px` }}
        >
          <iframe
            className="pf-embed-frame"
            style={
              inlineLayout.scaled
                ? {
                    width: `${inlineLayout.iframeWidth}px`,
                    height: `${inlineLayout.iframeHeight}px`,
                    transform: `scale(${inlineLayout.scale})`,
                    transformOrigin: "top left",
                  }
                : inlineLayout.centered
                  ? {
                      width: `${inlineLayout.iframeWidth}px`,
                      height: `${inlineLayout.iframeHeight}px`,
                    }
                  : {
                      width: "100%",
                      height: `${inlineLayout.iframeHeight}px`,
                    }
            }
            title={displayTitle}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        </div>
      ) : state.status === "loading" ? (
        <div className="pf-embed-fallback" style={{ minHeight: `${Math.min(180, baseHeight)}px` }}>
          <Loader2 className="size-4 animate-spin text-subtle-foreground" strokeWidth={1.75} />
          <span>Loading design preview…</span>
        </div>
      ) : (
        <div className="pf-embed-fallback">
          <span>
            {state.status === "empty"
              ? "This design has no screens yet."
              : "Design preview unavailable."}
          </span>
          <button
            type="button"
            className="pf-embed-fallback-btn"
            onClick={() => openArtifact("design", directive.id, displayTitle)}
          >
            Open Design in Workbench
          </button>
        </div>
      )}

      {expanded && state.status === "ready" && srcDoc && typeof document !== "undefined"
        ? createPortal(
            <div
              className="pf-embed-modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label={`${displayTitle} preview`}
              onClick={(e) => {
                if (e.target === e.currentTarget) setExpanded(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setExpanded(false);
                }
              }}
            >
              <div className="pf-embed-modal">
                <div className="pf-embed-head">
                  <div className="pf-embed-title-group">
                    <span className="pf-embed-icon" aria-hidden="true">
                      <LayoutGrid className="size-3.5" strokeWidth={1.75} />
                    </span>
                    <span className="pf-embed-title">{displayTitle}</span>
                    {screenBadge ? <span className="pf-embed-badge">{screenBadge}</span> : null}
                    {viewport ? (
                      <span className="pf-embed-badge">
                        {viewport.width}×{viewport.height}
                        {modalLayout.scale < 0.999
                          ? ` · ${Math.round(modalLayout.scale * 100)}%`
                          : ""}
                      </span>
                    ) : null}
                  </div>
                  <div className="pf-embed-actions">
                    <button
                      type="button"
                      className="pf-embed-btn"
                      onClick={() => {
                        setExpanded(false);
                        openArtifact("design", directive.id, displayTitle);
                      }}
                    >
                      <ExternalLink className="size-3" strokeWidth={1.75} />
                      <span>Open in Workbench</span>
                    </button>
                    <button
                      type="button"
                      className="pf-embed-btn"
                      onClick={() => setExpanded(false)}
                      aria-label="Close expanded design preview"
                    >
                      <X className="size-3.5" strokeWidth={1.75} />
                      <span>Close</span>
                    </button>
                  </div>
                </div>
                <div className="pf-embed-modal-stage">
                  <div
                    className="pf-embed-modal-viewport"
                    style={{
                      width: `${modalLayout.boxWidth}px`,
                      height: `${modalLayout.boxHeight}px`,
                    }}
                  >
                    <iframe
                      className="pf-embed-frame"
                      style={{
                        width: `${modalLayout.iframeWidth}px`,
                        height: `${modalLayout.iframeHeight}px`,
                        ...(modalLayout.scale < 1
                          ? {
                              transform: `scale(${modalLayout.scale})`,
                              transformOrigin: "top left",
                            }
                          : {}),
                      }}
                      title={`${displayTitle} (expanded)`}
                      sandbox="allow-scripts"
                      referrerPolicy="no-referrer"
                      srcDoc={srcDoc}
                    />
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});

export const HtmlEmbedCard = memo(function HtmlEmbedCard({
  code,
  lang,
}: {
  code: string;
  lang: string;
}) {
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const srcDoc = useMemo(() => wrapSandboxedHtmlEmbed(code, { title: "Interactive HTML" }), [code]);
  const highlightedLines = useMemo(
    () => (showSource ? highlightCodeLines(code, "html") : []),
    [showSource, code],
  );
  const frameHeight = expanded ? EXPANDED_HTML_HEIGHT : COMPACT_HTML_HEIGHT;

  return (
    <div className="pf-embed-card" data-html-embed-lang={lang}>
      <div className="pf-embed-head">
        <div className="pf-embed-title-group">
          <span className="pf-embed-icon" aria-hidden="true">
            <Code2 className="size-3.5" strokeWidth={1.75} />
          </span>
          <span className="pf-embed-title">Interactive HTML</span>
        </div>
        <div className="pf-embed-actions">
          <button
            type="button"
            className="pf-embed-btn"
            onClick={() => setShowSource((prev) => !prev)}
            aria-label={showSource ? "Show live HTML preview" : "Show HTML source"}
          >
            {showSource ? (
              <>
                <Eye className="size-3" strokeWidth={1.75} />
                <span>Preview</span>
              </>
            ) : (
              <>
                <Code2 className="size-3" strokeWidth={1.75} />
                <span>Source</span>
              </>
            )}
          </button>
          <button
            type="button"
            className="pf-embed-btn"
            onClick={() => setExpanded((prev) => !prev)}
            aria-label={expanded ? "Collapse HTML preview" : "Expand HTML preview"}
          >
            {expanded ? (
              <>
                <Minimize2 className="size-3" strokeWidth={1.75} />
                <span>Collapse</span>
              </>
            ) : (
              <>
                <Maximize2 className="size-3" strokeWidth={1.75} />
                <span>Expand</span>
              </>
            )}
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="pf-embed-source" style={{ maxHeight: `${frameHeight}px` }}>
          <code className="hljs language-html">
            {highlightedLines.map((lineHtml, idx) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: static highlighted source lines
                key={idx}
                className="block"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped/highlighted by highlight.js
                dangerouslySetInnerHTML={{ __html: lineHtml || " " }}
              />
            ))}
          </code>
        </pre>
      ) : (
        <iframe
          className="pf-embed-frame"
          style={{ height: `${frameHeight}px` }}
          title="Interactive HTML preview"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
        />
      )}
    </div>
  );
});

export const StreamingHtmlEmbedPlaceholder = memo(function StreamingHtmlEmbedPlaceholder({
  lang,
}: {
  lang: string;
}) {
  return (
    <div className="pf-embed-card pf-embed-streaming" data-html-embed-streaming={lang}>
      <div className="pf-embed-head">
        <div className="pf-embed-title-group">
          <span className="pf-embed-icon" aria-hidden="true">
            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
          </span>
          <span className="pf-embed-title">Interactive HTML</span>
        </div>
      </div>
      <div className="pf-embed-fallback pf-embed-fallback-compact">
        <span>Building interactive HTML preview…</span>
      </div>
    </div>
  );
});
