import { Loader2, RefreshCw, Shield } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, data, openExtensionView, type TabProps, ui } from "../lib/app";
import { buildSandboxedPanelSrcDoc } from "../lib/extension-panel-csp";
import { useStore } from "../lib/store";
import { ActionButton, Row, Stack, Surface, Text } from "../ui";

function parsePanelRef(ref?: string): { extId: string; panelId: string } | null {
  if (!ref) return null;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) return null;
  return {
    extId: ref.slice(0, slash),
    panelId: ref.slice(slash + 1),
  };
}

/** Reads current Orbit semantic theme vars from `:root` for clean iframe theming without leaking tokens. */
function readOrbitThemeVars(): Record<string, string> {
  if (typeof window === "undefined" || typeof document === "undefined") return {};
  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue("--background").trim();
  const surface =
    cs.getPropertyValue("--surface-raised").trim() || cs.getPropertyValue("--card").trim();
  const text = cs.getPropertyValue("--foreground").trim();
  const muted = cs.getPropertyValue("--muted-foreground").trim();
  const border = cs.getPropertyValue("--border").trim();
  const accent = cs.getPropertyValue("--primary").trim();
  return {
    ...(bg ? { "--orbit-bg": bg } : {}),
    ...(surface ? { "--orbit-surface": surface } : {}),
    ...(text ? { "--orbit-text": text } : {}),
    ...(muted ? { "--orbit-muted": muted } : {}),
    ...(border ? { "--orbit-border": border } : {}),
    ...(accent ? { "--orbit-accent": accent } : {}),
  };
}

export function ExtensionPanelTab({ tab }: TabProps) {
  const parsed = useMemo(() => parsePanelRef(tab.ref), [tab.ref]);
  const theme = useStore(ui, (s) => s.theme);
  const manifest = useStore(data, (s) =>
    parsed ? s.extensions.find((e) => e.id === parsed.extId) : undefined,
  );
  const panelDesc = useMemo(
    () => manifest?.panels?.find((p) => p.id === parsed?.panelId),
    [manifest, parsed],
  );

  const [rawHtml, setRawHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const reqGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadPanel = useCallback(async () => {
    const reqGen = ++reqGenRef.current;
    abortRef.current?.abort();
    if (!parsed) {
      setError("Invalid extension panel reference.");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const html = await api().extensionPanelHtml(parsed.extId, parsed.panelId, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || reqGen !== reqGenRef.current) return;
      setRawHtml(html);
    } catch (err) {
      if (controller.signal.aborted || reqGen !== reqGenRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (!controller.signal.aborted && reqGen === reqGenRef.current) {
        setLoading(false);
      }
    }
  }, [parsed]);

  useEffect(() => {
    void loadPanel();
    return () => {
      reqGenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadPanel]);

  const srcDoc = useMemo(() => {
    if (rawHtml === null) return undefined;
    void theme;
    return buildSandboxedPanelSrcDoc(rawHtml, {
      title: panelDesc?.title ?? tab.title,
      themeVars: readOrbitThemeVars(),
    });
  }, [rawHtml, panelDesc?.title, tab.title, theme]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-ext-panel-tab={tab.ref ?? ""}>
      <Surface level="canvas" bordered="bottom" padding="md" className="shrink-0">
        <Row justify="between" align="center" gap="sm" wrap>
          <Stack gap="none" className="min-w-0 flex-1">
            <Row gap="xs" align="center">
              <Text variant="heading" tone="heading" truncate className="text-[15px]">
                {panelDesc?.title ?? tab.title}
              </Text>
              <Text variant="micro" tone="subtle" className="inline-flex items-center gap-1">
                <Shield className="size-3" strokeWidth={1.75} />
                <span>Sandboxed</span>
              </Text>
            </Row>
            {panelDesc?.description && (
              <Text variant="muted" tone="subtle" className="mt-0.5">
                {panelDesc.description}
              </Text>
            )}
          </Stack>

          <Row gap="xs" className="shrink-0">
            {panelDesc?.fallbackViewId && parsed && (
              <ActionButton
                variant="secondary"
                size="xs"
                onClick={() =>
                  openExtensionView(
                    parsed.extId,
                    panelDesc.fallbackViewId!,
                    `${panelDesc.title} (View)`,
                  )
                }
              >
                <span>Open fallback view</span>
              </ActionButton>
            )}
            <ActionButton
              variant="secondary"
              size="xs"
              disabled={loading}
              onClick={() => void loadPanel()}
            >
              <RefreshCw className={loading ? "size-3 animate-spin" : "size-3"} />
              <span>Refresh</span>
            </ActionButton>
          </Row>
        </Row>
      </Surface>

      <div className="min-h-0 flex-1 overflow-hidden">
        {loading && rawHtml === null ? (
          <Row gap="xs" align="center" className="px-5 py-10 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <Text variant="muted" tone="subtle">
              Loading sandboxed panel…
            </Text>
          </Row>
        ) : error ? (
          <div className="p-5">
            <Surface level="recessed" bordered="all" radius="md" padding="md">
              <Text variant="muted" tone="danger">
                {error}
              </Text>
            </Surface>
          </div>
        ) : srcDoc ? (
          <iframe
            data-ext-panel-iframe={tab.ref ?? ""}
            className="h-full w-full border-0 bg-background"
            title={panelDesc?.title ?? tab.title}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        ) : null}
      </div>
    </div>
  );
}

export default ExtensionPanelTab;
