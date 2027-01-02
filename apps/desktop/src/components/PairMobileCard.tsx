import { AlertTriangle, Check, Copy, ExternalLink, Link2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, data, getPrefs, notify } from "../lib/app";
import { openExternalUrl } from "../lib/native";
import {
  encodeQrMatrix,
  isLoopbackUrl,
  mergePairingInfo,
  type PairingInfo,
  qrMatrixToPath,
} from "../lib/qr";
import { useStore } from "../lib/store";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

const QUIET_ZONE = 4;
const IOS_TESTFLIGHT_URL = "https://pitchfork.work/testflight";

/** Identity key tying cached pairing state to one exact host/mode/token snapshot. */
export function makePairingConnectionKey(input: {
  mode: string;
  baseUrl: string;
  host: string;
  token: string;
}): string {
  return `${input.mode}\0${input.baseUrl}\0${input.host}\0${input.token}`;
}

export interface PairingRequestGuard {
  /** Sets the active connection key, invalidating any in-flight requests from prior keys. */
  setActiveKey(key: string): void;
  /** True when `key` is still the active connection key. */
  hasActiveKey(key: string): boolean;
  /** Begins a new request for the current active key and returns its token. */
  begin(): { key: string; reqId: number };
  /** True only when the response belongs to the latest request for the still-active key. */
  isCurrent(token: { key: string; reqId: number }): boolean;
  /** Invalidates all in-flight requests (e.g., on unmount or mode transition). */
  invalidate(): void;
}

/** Monotonic request/connection guard that discards late pairing responses across host switches. */
export function createPairingRequestGuard(initialKey = ""): PairingRequestGuard {
  let activeKey = initialKey;
  let seq = 0;
  return {
    setActiveKey(key: string) {
      if (key === activeKey) return;
      activeKey = key;
      seq += 1;
    },
    hasActiveKey(key: string) {
      return key === activeKey;
    },
    begin() {
      seq += 1;
      return { key: activeKey, reqId: seq };
    },
    isCurrent(token: { key: string; reqId: number }) {
      return token.reqId === seq && token.key === activeKey;
    },
    invalidate() {
      seq += 1;
    },
  };
}

/** True only when pairing/QR UI is safe to render (never while connecting or after a connection error, including demo fallback). */
export function canRenderPairingCard(input: {
  mode: string;
  baseUrl: string;
  connError: string;
}): boolean {
  if (input.connError) return false;
  return input.mode === "demo" || (input.mode === "live" && Boolean(input.baseUrl));
}

/** Copies a pairing value and delivers UI/toast feedback only while mounted on the same connection key. */
export async function copyPairingValueWithGuard(input: {
  value: string;
  field: "url" | "uri";
  key: string;
  writeText: (text: string) => Promise<void>;
  isStillActive: () => boolean;
  onCopied: () => void;
  onFallbackNotify: (msg: string) => void;
}): Promise<boolean> {
  try {
    await input.writeText(input.value);
    if (!input.isStillActive()) return false;
    input.onCopied();
    return true;
  } catch {
    if (!input.isStillActive()) return false;
    input.onFallbackNotify(input.field === "url" ? `URL: ${input.value}` : `Link: ${input.value}`);
    return false;
  }
}

export interface PairMobileCardProps {
  className?: string;
}

export function PairMobileCard({ className }: PairMobileCardProps) {
  const mode = useStore(data, (s) => s.mode);
  const baseUrl = useStore(data, (s) => s.baseUrl);
  const host = useStore(data, (s) => s.host);
  const connError = useStore(data, (s) => s.connError);
  const secretsRev = useStore(data, (s) => s.secretsRev);

  const token = useMemo(() => {
    void secretsRev;
    return getPrefs().token;
  }, [secretsRev]);

  const connectionKey = useMemo(
    () => makePairingConnectionKey({ mode, baseUrl, host, token }),
    [mode, baseUrl, host, token],
  );

  const [serverInfoState, setServerInfoState] = useState<{ key: string; info: PairingInfo | null }>(
    { key: connectionKey, info: null },
  );
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [selectedUrlState, setSelectedUrlState] = useState<{ key: string; url: string | null }>({
    key: connectionKey,
    url: null,
  });
  const [copiedState, setCopiedState] = useState<{ key: string; field: "url" | "uri" | null }>({
    key: connectionKey,
    field: null,
  });

  const guardRef = useRef<PairingRequestGuard | null>(null);
  if (guardRef.current === null) {
    guardRef.current = createPairingRequestGuard(connectionKey);
  }
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guardRef.current?.invalidate();
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Synchronously advance the guard so any in-flight fetch from the previous host is invalidated
  // before effects run.
  guardRef.current.setActiveKey(connectionKey);

  const fetchPairing = useCallback(async () => {
    const guard = guardRef.current;
    if (!guard) return;
    if (mode !== "live" || !baseUrl || connError) {
      guard.invalidate();
      setLoadingKey(null);
      setServerInfoState({ key: connectionKey, info: null });
      return;
    }
    const req = guard.begin();
    setLoadingKey(req.key);
    try {
      const info = await api().getPairingInfo();
      if (!mountedRef.current || !guard.isCurrent(req)) return;
      setServerInfoState({ key: req.key, info });
    } catch {
      if (!mountedRef.current || !guard.isCurrent(req)) return;
      setServerInfoState({ key: req.key, info: null });
    } finally {
      if (mountedRef.current && guard.isCurrent(req)) {
        setLoadingKey(null);
      }
    }
  }, [mode, baseUrl, connError, connectionKey]);

  useEffect(() => {
    // Clear any stale state from prior hosts immediately when connection identity changes.
    setServerInfoState((prev) =>
      prev.key === connectionKey ? prev : { key: connectionKey, info: null },
    );
    setSelectedUrlState((prev) =>
      prev.key === connectionKey ? prev : { key: connectionKey, url: null },
    );
    setCopiedState((prev) =>
      prev.key === connectionKey ? prev : { key: connectionKey, field: null },
    );
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (mode === "live" && baseUrl && !connError) {
      void fetchPairing();
    } else {
      setLoadingKey(null);
    }
  }, [connectionKey, mode, baseUrl, connError, fetchPairing]);

  const serverInfo = serverInfoState.key === connectionKey ? serverInfoState.info : null;
  const selectedUrl = selectedUrlState.key === connectionKey ? selectedUrlState.url : null;
  const copiedField = copiedState.key === connectionKey ? copiedState.field : null;
  const loading = loadingKey === connectionKey;

  const canRenderPairing = canRenderPairingCard({ mode, baseUrl, connError });

  const pairing = useMemo(
    () =>
      mergePairingInfo(serverInfo, {
        serverUrl: baseUrl,
        hostName: host,
        ...(token ? { token } : {}),
      }),
    [serverInfo, baseUrl, host, token],
  );

  const activeCandidate = useMemo(() => {
    if (selectedUrl) {
      const match = pairing.candidates.find((c) => c.url === selectedUrl);
      if (match) return match;
    }
    return (
      pairing.candidates.find((c) => c.url === pairing.url) ??
      pairing.candidates[0] ?? {
        label: "Current",
        url: pairing.url,
        uri: pairing.uri,
        transport: pairing.transport,
      }
    );
  }, [pairing, selectedUrl]);

  const loopback = isLoopbackUrl(activeCandidate.url);

  const qr = useMemo(() => {
    if (!canRenderPairing) return { total: 0, path: "", error: null as string | null };
    try {
      const matrix = encodeQrMatrix(activeCandidate.uri);
      return {
        total: matrix.size + QUIET_ZONE * 2,
        path: qrMatrixToPath(matrix, QUIET_ZONE),
        error: null as string | null,
      };
    } catch (err) {
      return {
        total: 0,
        path: "",
        error: err instanceof Error ? err.message : "Could not encode QR code",
      };
    }
  }, [canRenderPairing, activeCandidate.uri]);

  const copyText = async (value: string, field: "url" | "uri") => {
    const key = connectionKey;
    const isStillActive = () => mountedRef.current && Boolean(guardRef.current?.hasActiveKey(key));
    await copyPairingValueWithGuard({
      value,
      field,
      key,
      writeText: (text) => navigator.clipboard.writeText(text),
      isStillActive,
      onCopied: () => {
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        setCopiedState({ key, field });
        copyTimerRef.current = setTimeout(() => {
          setCopiedState((cur) =>
            cur.key === key && cur.field === field ? { key, field: null } : cur,
          );
        }, 1800);
      },
      onFallbackNotify: (msg) => notify(msg),
    });
  };

  if (!canRenderPairing) {
    return (
      <div
        data-pair-mobile-pending=""
        className={cn(
          "rounded-md border border-border-seam bg-surface-recessed px-3 py-2.5 text-xs text-muted-foreground",
          className,
        )}
      >
        {mode === "connecting"
          ? "Connecting to host… QR pairing will appear once connected."
          : connError || "Connect to a daemon before pairing a phone."}
      </div>
    );
  }

  return (
    <div className={cn("flex flex-wrap items-start gap-4", className)}>
      {/* Pure-white rounded QR card so iPhone Camera scans reliably in dark mode */}
      <div className="flex shrink-0 flex-col items-center justify-center self-start rounded-lg border border-black/10 bg-white p-3 shadow-xs">
        {qr.error ? (
          <div className="flex size-[176px] flex-col items-center justify-center gap-1.5 text-center text-[11px] text-neutral-600">
            <AlertTriangle className="size-5 text-amber-600" strokeWidth={1.75} />
            <span className="px-2 leading-snug">
              Pairing link exceeds QR size limit. Copy the link instead.
            </span>
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${qr.total} ${qr.total}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={`QR code to pair ${pairing.hostName}`}
            className="block size-[176px]"
          >
            <rect width={qr.total} height={qr.total} fill="#ffffff" />
            <path d={qr.path} fill="#000000" />
          </svg>
        )}
      </div>

      {/* Endpoint selection, preview, and copy controls */}
      <div className="flex min-w-[200px] flex-1 flex-col gap-2.5">
        {pairing.candidates.length > 1 && (
          <fieldset
            className="flex flex-wrap items-center gap-1 border-0 p-0"
            aria-label="Endpoint"
          >
            {pairing.candidates.map((cand) => {
              const active = cand.url === activeCandidate.url;
              return (
                <button
                  key={cand.url}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedUrlState({ key: connectionKey, url: cand.url })}
                  className={cn(
                    "cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    active
                      ? "border-foreground/40 bg-foreground text-background"
                      : "border-border-seam bg-background text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  )}
                >
                  {cand.label}
                </button>
              );
            })}
          </fieldset>
        )}

        <div className="flex items-center gap-1.5 rounded-md border border-border-seam bg-surface-recessed px-2 py-1.5">
          <code
            className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground"
            title={activeCandidate.url}
          >
            {activeCandidate.url}
          </code>
          <Button
            variant="ghost"
            size="xs"
            className="h-5 shrink-0 gap-1 px-1.5 text-[10.5px]"
            onClick={() => void copyText(activeCandidate.url, "url")}
            title="Copy server URL"
          >
            {copiedField === "url" ? (
              <>
                <Check className="size-3 text-success-foreground" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="size-3" />
                <span>Copy URL</span>
              </>
            )}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            className="h-6 gap-1 text-[11px]"
            onClick={() => void copyText(activeCandidate.uri, "uri")}
            title="Copy pitchfork://pair link"
          >
            {copiedField === "uri" ? (
              <>
                <Check className="size-3 text-success-foreground" />
                <span>Copied link</span>
              </>
            ) : (
              <>
                <Link2 className="size-3" />
                <span>Copy pair link</span>
              </>
            )}
          </Button>
          {mode !== "demo" && (
            <Button
              variant="ghost"
              size="xs"
              className="h-6 gap-1 text-[11px] text-muted-foreground"
              disabled={loading}
              onClick={() => void fetchPairing()}
              title="Refresh pairing endpoints"
            >
              <RefreshCw className={cn("size-3", loading && "animate-spin")} />
              <span>Refresh</span>
            </Button>
          )}
        </div>

        {loopback && (
          <div className="flex items-start gap-1.5 rounded-md border border-attention/35 bg-attention/10 px-2 py-1.5 text-[11px] leading-snug text-foreground">
            <AlertTriangle className="mt-0.5 size-3 shrink-0 text-attention" strokeWidth={1.9} />
            <span>
              Phones cannot reach loopback (<code>127.0.0.1</code> / <code>localhost</code>).
              Connect over Tailscale to pair your iPhone.
            </span>
          </div>
        )}

        <p className="text-[11px] leading-snug text-subtle-foreground">
          Requires Tailscale on your phone.{" "}
          <a
            href={IOS_TESTFLIGHT_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-pair-testflight-link=""
            onClick={(e) => {
              e.preventDefault();
              void openExternalUrl(IOS_TESTFLIGHT_URL).catch((err) =>
                notify(err instanceof Error ? err.message : String(err)),
              );
            }}
            className="inline-flex items-center gap-0.5 font-medium text-muted-foreground underline decoration-border-strong underline-offset-2 transition-colors hover:text-foreground"
          >
            <span>Get iOS beta (TestFlight)</span>
            <ExternalLink className="size-2.5 shrink-0" strokeWidth={1.9} />
          </a>
        </p>
      </div>
    </div>
  );
}
