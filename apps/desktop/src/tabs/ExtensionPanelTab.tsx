import type { PanelRpcEventMessage, PanelRpcResponseMessage } from "@pitchfork/core";
import { Loader2, RefreshCw, Shield } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, data, openExtensionView, type TabProps, ui } from "../lib/app";
import {
  buildSandboxedPanelSrcDoc,
  generatePanelChannelNonce,
  PANEL_RPC_PROTOCOL,
  parseAndValidatePanelRpcRequest,
} from "../lib/extension-panel-csp";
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

function isAllowedExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Opaque-origin sandboxed `srcDoc` iframes ALWAYS emit origin `"null"`.
 * Reject any non-null origin or mismatched window source fail-closed.
 */
export function isTrustedSandboxedPanelMessage(
  origin: string,
  source: MessageEventSource | null,
  expectedWindow: Window | null,
): boolean {
  if (!expectedWindow || source !== expectedWindow) return false;
  return origin === "null";
}

/**
 * Fails closed on capability checks: missing capability metadata NEVER defaults to allow.
 */
export function canInvokePanelMethod(
  method: "action.invoke" | "route.fetch",
  capabilities: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(capabilities) || capabilities.length === 0) return false;
  const caps = new Set(capabilities);
  if (method === "action.invoke") {
    return caps.has("ui:slots") || caps.has("ui:web-panel");
  }
  return caps.has("routes:private") || caps.has("routes:public");
}

export function ExtensionPanelTab({ tab }: TabProps) {
  const parsed = useMemo(() => parsePanelRef(tab.ref), [tab.ref]);
  const theme = useStore(ui, (s) => s.theme);
  const appearance = useStore(ui, (s) => s.appearance);
  const appearanceMode = appearance?.mode ?? "dark";
  const manifest = useStore(data, (s) =>
    parsed ? s.extensions.find((e) => e.id === parsed.extId) : undefined,
  );
  const lastExtUpdate = useStore(data, (s) => s.lastExtensionUpdate);
  const panelDesc = useMemo(
    () => manifest?.panels?.find((p) => p.id === parsed?.panelId),
    [manifest, parsed],
  );

  const [rawHtml, setRawHtml] = useState<string | null>(null);
  const [mountKey, setMountKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);
  const reqGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activeMountIdRef = useRef(0);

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
      setMountKey((k) => k + 1);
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

  const channelNonce = useMemo(() => {
    void mountKey;
    void parsed?.extId;
    void parsed?.panelId;
    activeMountIdRef.current += 1;
    return generatePanelChannelNonce();
  }, [mountKey, parsed?.extId, parsed?.panelId]);

  const postToIframe = useCallback(
    (
      msg: PanelRpcResponseMessage | PanelRpcEventMessage,
      expected?: { readonly mountId: number; readonly targetWin: Window },
    ) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      if (
        expected &&
        (activeMountIdRef.current !== expected.mountId || win !== expected.targetWin)
      ) {
        return;
      }
      win.postMessage(msg, "*");
    },
    [],
  );

  // Push live theme updates into the sandboxed iframe without re-mounting it.
  useEffect(() => {
    if (rawHtml === null) return;
    postToIframe({
      protocol: PANEL_RPC_PROTOCOL,
      nonce: channelNonce,
      event: "theme",
      data: {
        theme,
        mode: appearanceMode,
        vars: readOrbitThemeVars(),
      },
    });
  }, [theme, appearanceMode, rawHtml, channelNonce, postToIframe]);

  // Push live daemon `extension_updated` notifications matching this extension.
  useEffect(() => {
    if (!parsed || !lastExtUpdate || rawHtml === null) return;
    if (lastExtUpdate.extensionId !== "*" && lastExtUpdate.extensionId !== parsed.extId) return;
    postToIframe({
      protocol: PANEL_RPC_PROTOCOL,
      nonce: channelNonce,
      event: "update",
      data: {
        extensionId: lastExtUpdate.extensionId,
        ...(lastExtUpdate.viewId !== undefined ? { viewId: lastExtUpdate.viewId } : {}),
        seq: lastExtUpdate.seq,
      },
    });
  }, [lastExtUpdate, parsed, rawHtml, channelNonce, postToIframe]);

  // Strict nonce-scoped `pf-panel-rpc/v1` message bridge handler.
  useEffect(() => {
    if (!parsed) return;
    const handleMessage = async (event: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow ?? null;
      if (!isTrustedSandboxedPanelMessage(event.origin, event.source, iframeWin) || !iframeWin) {
        return;
      }
      const boundMount = { mountId: activeMountIdRef.current, targetWin: iframeWin };
      const checked = parseAndValidatePanelRpcRequest(event.data, channelNonce);
      if (!checked.ok) {
        if (checked.id) {
          postToIframe(
            {
              protocol: PANEL_RPC_PROTOCOL,
              nonce: channelNonce,
              id: checked.id,
              ok: false,
              error: { code: checked.code, message: checked.message },
            },
            boundMount,
          );
        }
        return;
      }

      const { id, method, params = {} } = checked.request;
      const respondOk = (result: unknown) =>
        postToIframe(
          { protocol: PANEL_RPC_PROTOCOL, nonce: channelNonce, id, ok: true, result },
          boundMount,
        );
      const respondErr = (code: string, message: string) =>
        postToIframe(
          {
            protocol: PANEL_RPC_PROTOCOL,
            nonce: channelNonce,
            id,
            ok: false,
            error: { code, message },
          },
          boundMount,
        );

      try {
        switch (method) {
          case "theme.get": {
            respondOk({
              theme,
              mode: appearanceMode,
              vars: readOrbitThemeVars(),
            });
            return;
          }
          case "view.get": {
            const viewId = typeof params.viewId === "string" ? params.viewId.trim() : "";
            if (!viewId) {
              respondErr("bad_params", "viewId is required");
              return;
            }
            const payload = await api().extensionView(parsed.extId, viewId);
            respondOk(payload);
            return;
          }
          case "action.invoke": {
            if (!canInvokePanelMethod("action.invoke", manifest?.capabilities)) {
              respondErr("forbidden", "Extension lacks ui:slots or ui:web-panel capability");
              return;
            }
            const actionId = typeof params.actionId === "string" ? params.actionId.trim() : "";
            if (!actionId) {
              respondErr("bad_params", "actionId is required");
              return;
            }
            const payload =
              params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
                ? (params.payload as Record<string, unknown>)
                : {};
            const result = await api().extensionAction(parsed.extId, actionId, payload);
            respondOk(result);
            return;
          }
          case "route.fetch": {
            if (!canInvokePanelMethod("route.fetch", manifest?.capabilities)) {
              respondErr("forbidden", "Extension lacks routes:private capability");
              return;
            }
            const reqMethod = typeof params.method === "string" ? params.method : "GET";
            const subPath = typeof params.subPath === "string" ? params.subPath : "";
            if (!subPath.startsWith("/")) {
              respondErr("bad_params", "subPath must start with '/'");
              return;
            }
            const res = await api().extensionRouteFetch(
              parsed.extId,
              reqMethod,
              subPath,
              params.body,
            );
            respondOk(res);
            return;
          }
          case "nav.openFallbackView": {
            if (!panelDesc?.fallbackViewId) {
              respondErr("not_found", "Panel has no declared fallbackViewId");
              return;
            }
            openExtensionView(parsed.extId, panelDesc.fallbackViewId, `${panelDesc.title} (View)`);
            respondOk({ opened: true, viewId: panelDesc.fallbackViewId });
            return;
          }
          case "nav.openExternalUrl": {
            const rawUrl = typeof params.url === "string" ? params.url : "";
            const safeUrl = isAllowedExternalUrl(rawUrl);
            if (!safeUrl) {
              respondErr("forbidden", "Only https:// URLs may be opened from panels");
              return;
            }
            setPendingExternalUrl(safeUrl);
            respondOk({ pendingConfirmation: true, url: safeUrl });
            return;
          }
        }
      } catch (err) {
        respondErr("host_error", err instanceof Error ? err.message : String(err));
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [
    parsed,
    channelNonce,
    manifest?.capabilities,
    panelDesc,
    theme,
    appearanceMode,
    postToIframe,
  ]);

  const srcDoc = useMemo(() => {
    if (rawHtml === null) return undefined;
    // Note: intentionally NOT depending on `theme` here so live theme updates flow
    // via `postMessage` without reloading iframe state; initial theme vars seed `:root`.
    return buildSandboxedPanelSrcDoc(rawHtml, {
      title: panelDesc?.title ?? tab.title,
      themeVars: readOrbitThemeVars(),
      channelNonce,
    });
  }, [rawHtml, panelDesc?.title, tab.title, channelNonce]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-ext-panel-tab={tab.ref ?? ""}>
      <Surface level="canvas" bordered="bottom" padding="md" className="shrink-0">
        <Row justify="between" align="center" gap="sm" wrap>
          <Stack gap="none" className="min-w-[180px] flex-1">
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

      {pendingExternalUrl && (
        <Surface
          level="recessed"
          bordered="bottom"
          padding="sm"
          className="shrink-0 px-4"
          data-ext-panel-external-confirm=""
        >
          <Row justify="between" align="center" gap="sm" wrap>
            <Text variant="muted" tone="heading" truncate className="min-w-0 flex-1">
              Open external link: <span className="font-mono">{pendingExternalUrl}</span>
            </Text>
            <Row gap="xs" className="shrink-0">
              <ActionButton
                variant="primary"
                size="xs"
                onClick={() => {
                  const target = pendingExternalUrl;
                  setPendingExternalUrl(null);
                  window.open(target, "_blank", "noopener,noreferrer");
                }}
              >
                <span>Open</span>
              </ActionButton>
              <ActionButton variant="ghost" size="xs" onClick={() => setPendingExternalUrl(null)}>
                <span>Cancel</span>
              </ActionButton>
            </Row>
          </Row>
        </Surface>
      )}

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
            ref={iframeRef}
            key={mountKey}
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
