import { ArrowLeft, ArrowRight, ExternalLink, Globe, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import { hasFloatingOverlay, notify, retitleTab, type TabProps, ui } from "../lib/app";
import {
  browserAction,
  browserClose,
  browserNavigate,
  browserSync,
  listenBrowserEvents,
  openExternalUrl,
  validateBrowserUrl,
} from "../lib/native";
import { useStore } from "../lib/store";
import { isTauri } from "../lib/transport";
import { type BrowserStateSnapshot, registerBrowserController } from "../lib/workbench-bridge";

const QUICK_PRESETS = [
  { label: "Local Vite (5173)", url: "http://127.0.0.1:5173" },
  { label: "Preview (4173)", url: "http://127.0.0.1:4173" },
  { label: "Next / App (3000)", url: "http://127.0.0.1:3000" },
];

export function BrowserTab({ tab, active }: TabProps) {
  const nativeMode = isTauri();
  const initialValidated = tab.ref ? validateBrowserUrl(tab.ref) : null;
  const [history, setHistory] = useState<string[]>(initialValidated ? [initialValidated] : []);
  const [index, setIndex] = useState(initialValidated ? 0 : -1);
  const [input, setInput] = useState(initialValidated ?? "");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const nativeCreatedRef = useRef(false);
  const stateRef = useRef<BrowserStateSnapshot>({
    open: true,
    tabId: tab.id,
    url: initialValidated,
    title: tab.title,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });
  const navHandlersRef = useRef<{
    navigate: (raw: string) => void;
    goBack: () => void;
    goForward: () => void;
    reload: () => void;
  }>({
    navigate: () => undefined,
    goBack: () => undefined,
    goForward: () => undefined,
    reload: () => undefined,
  });

  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  const overlayOpen = useStore(ui, hasFloatingOverlay);

  const currentUrl = index >= 0 ? (history[index] ?? null) : null;
  const nativeVisible =
    nativeMode && Boolean(currentUrl) && active && bench !== "closed" && !overlayOpen;

  const syncNativeBounds = useCallback(
    (explicitUrl?: string | null, forceVisible?: boolean) => {
      if (!nativeMode) return;
      const el = viewportRef.current;
      const rect = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const shouldShow = forceVisible ?? nativeVisible;
      const urlToInit = !nativeCreatedRef.current ? (explicitUrl ?? currentUrl) : null;
      if (!nativeCreatedRef.current && !urlToInit) return;
      if (urlToInit) nativeCreatedRef.current = true;
      void browserSync({
        tabId: tab.id,
        url: urlToInit,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible: shouldShow && rect.width >= 1 && rect.height >= 1,
      }).catch((err) => {
        if (urlToInit) nativeCreatedRef.current = false;
        notify(err instanceof Error ? err.message : String(err), "error");
      });
    },
    [currentUrl, nativeMode, nativeVisible, tab.id],
  );

  useEffect(() => {
    if (!nativeMode) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenBrowserEvents((ev) => {
      if (ev.tabId !== tab.id) return;
      setLoading(ev.state === "loading");
      const validated = validateBrowserUrl(ev.url);
      if (validated) {
        setInput(validated);
        try {
          retitleTab(tab.id, new URL(validated).host || "Browser", validated);
        } catch {
          retitleTab(tab.id, "Browser", validated);
        }
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [nativeMode, tab.id]);

  useEffect(() => {
    if (!nativeMode) return;
    syncNativeBounds();

    const el = viewportRef.current;
    const onResize = () => syncNativeBounds();
    window.addEventListener("resize", onResize);

    const benchPane = el?.closest(".bench-pane");
    const onTransitionEnd = () => syncNativeBounds();
    benchPane?.addEventListener("transitionend", onTransitionEnd);

    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncNativeBounds());
      ro.observe(el);
    }

    const settleDelay = side === "left" ? 240 : 220;
    const settleTimers =
      bench === "closed"
        ? []
        : [
            setTimeout(() => syncNativeBounds(), 80),
            setTimeout(() => syncNativeBounds(), settleDelay),
          ];

    return () => {
      window.removeEventListener("resize", onResize);
      benchPane?.removeEventListener("transitionend", onTransitionEnd);
      ro?.disconnect();
      for (const timer of settleTimers) clearTimeout(timer);
    };
  }, [bench, side, nativeMode, syncNativeBounds]);

  useEffect(() => {
    if (!nativeMode) return;
    return () => {
      const stillOpen = ui.get().tabs.some((t) => t.id === tab.id);
      if (!stillOpen && nativeCreatedRef.current) {
        nativeCreatedRef.current = false;
        void browserClose(tab.id).catch(() => undefined);
      }
    };
  }, [nativeMode, tab.id]);

  const navigate = (raw: string) => {
    const validated = validateBrowserUrl(raw);
    if (!validated) {
      notify("Only http:// and https:// URLs are allowed in Browser", "error");
      return;
    }
    const next = [...history.slice(0, index + 1), validated];
    setHistory(next);
    setIndex(next.length - 1);
    setInput(validated);
    try {
      retitleTab(tab.id, new URL(validated).host || "Browser", validated);
    } catch {
      retitleTab(tab.id, "Browser", validated);
    }

    if (nativeMode) {
      setLoading(true);
      if (nativeCreatedRef.current) {
        void browserNavigate(tab.id, validated).catch((err) => {
          setLoading(false);
          notify(err instanceof Error ? err.message : String(err), "error");
        });
      } else {
        syncNativeBounds(validated, active && bench !== "closed" && !overlayOpen);
      }
    }
  };

  const goBack = () => {
    if (nativeMode) {
      if (!nativeCreatedRef.current) return;
      void browserAction(tab.id, "back").catch(() => undefined);
      return;
    }
    if (index <= 0) return;
    const nextIdx = index - 1;
    setIndex(nextIdx);
    setInput(history[nextIdx] ?? "");
  };

  const goForward = () => {
    if (nativeMode) {
      if (!nativeCreatedRef.current) return;
      void browserAction(tab.id, "forward").catch(() => undefined);
      return;
    }
    if (index >= history.length - 1) return;
    const nextIdx = index + 1;
    setIndex(nextIdx);
    setInput(history[nextIdx] ?? "");
  };

  const reload = () => {
    if (!currentUrl) return;
    if (nativeMode) {
      setLoading(true);
      void browserAction(tab.id, "reload").catch(() => setLoading(false));
      return;
    }
    setReloadNonce((n) => n + 1);
  };

  const openExternal = () => {
    if (!currentUrl) return;
    if (nativeMode && nativeCreatedRef.current) {
      void browserAction(tab.id, "open_external").catch((err) =>
        notify(err instanceof Error ? err.message : String(err), "error"),
      );
      return;
    }
    void openExternalUrl(currentUrl).catch((err) =>
      notify(err instanceof Error ? err.message : String(err), "error"),
    );
  };

  stateRef.current = {
    open: active,
    tabId: tab.id,
    url: currentUrl,
    title: tab.title,
    loading,
    canGoBack: nativeMode ? Boolean(currentUrl) : index > 0,
    canGoForward: nativeMode ? Boolean(currentUrl) : index < history.length - 1,
  };
  navHandlersRef.current = { navigate, goBack, goForward, reload };

  useEffect(() => {
    return registerBrowserController({
      tabId: tab.id,
      getState: () => ({ ...stateRef.current }),
      async navigate(url: string) {
        navHandlersRef.current.navigate(url);
        return { ...stateRef.current, url };
      },
      async back() {
        navHandlersRef.current.goBack();
        return { ...stateRef.current };
      },
      async forward() {
        navHandlersRef.current.goForward();
        return { ...stateRef.current };
      },
      async reload() {
        navHandlersRef.current.reload();
        return { ...stateRef.current, loading: true };
      },
    });
  }, [tab.id]);

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      data-browser-overlay-hidden={overlayOpen ? "1" : "0"}
    >
      <div className="relative flex h-10 shrink-0 items-center gap-1 border-b border-border-seam/70 bg-background px-3">
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={nativeMode ? !currentUrl : index <= 0}
          onClick={goBack}
          title="Back"
          aria-label="Back"
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={nativeMode ? !currentUrl : index >= history.length - 1}
          onClick={goForward}
          title="Forward"
          aria-label="Forward"
        >
          <ArrowRight className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={!currentUrl}
          onClick={reload}
          title="Reload"
          aria-label="Reload"
        >
          <RotateCw className={cn("size-3.5", loading && "bb-motion-spin")} />
        </Button>

        <form
          className="flex min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            navigate(input);
          }}
        >
          <input
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface-recessed px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:bg-background focus:outline-none"
            aria-label="Browser URL"
            placeholder="https://example.com or http://127.0.0.1:5173"
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
        </form>

        <Button
          variant="ghost"
          size="icon-sm"
          disabled={!currentUrl}
          onClick={openExternal}
          title="Open in default browser"
          aria-label="Open externally"
        >
          <ExternalLink className="size-3.5" />
        </Button>

        {loading && (
          <div
            className="bb-motion-pulse absolute inset-x-0 bottom-0 h-0.5 bg-timeline-accent"
            aria-hidden="true"
          />
        )}
      </div>

      <div ref={viewportRef} className="relative min-h-0 flex-1 bg-sidebar">
        {currentUrl ? (
          nativeMode ? (
            <section className="absolute inset-0 bg-sidebar" aria-label="Native browser viewport">
              {overlayOpen && (
                <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
                  <Globe className="size-5 text-subtle-foreground" strokeWidth={1.5} />
                  <div className="text-xs text-subtle-foreground">{currentUrl}</div>
                </div>
              )}
            </section>
          ) : (
            <iframe
              key={`${currentUrl}-${reloadNonce}`}
              title="Workbench Browser"
              src={currentUrl}
              className="size-full border-0 bg-background"
              sandbox="allow-scripts allow-forms allow-popups"
            />
          )
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <Globe className="size-6 text-subtle-foreground" strokeWidth={1.5} />
            <div className="text-sm font-medium text-foreground">
              {nativeMode
                ? "Open any http(s) URL side-by-side"
                : "Enter a local dev URL to preview"}
            </div>
            <div className="max-w-xs text-xs text-subtle-foreground">
              {nativeMode
                ? "Runs in an isolated native webview alongside Main — works with docs, PRs, and local apps."
                : "Preview running web apps side-by-side with Main in a sandboxed frame."}
            </div>
            <div className="mt-2 flex flex-wrap justify-center gap-1.5">
              {QUICK_PRESETS.map((preset) => (
                <Button
                  key={preset.url}
                  variant="outline"
                  size="sm"
                  onClick={() => navigate(preset.url)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default BrowserTab;
