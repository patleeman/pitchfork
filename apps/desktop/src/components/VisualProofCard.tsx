import {
  Columns2,
  Film,
  Image as ImageIcon,
  Images,
  Loader2,
  MapPin,
  Maximize2,
  Pause,
  Play,
  SendHorizontal,
  Trash2,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { api, notify } from "../lib/app";
import { ADD_COMPOSER_PILL_EVENT } from "../lib/composer-pills";
import { sharedVisualBlobPool } from "../lib/visual-blobs";
import { listVisualDirectiveBlobs, type VisualDirective } from "../lib/visual-directive";
import {
  addVisualPin,
  buildVisualFeedbackPills,
  clampPct,
  clampTimestampSec,
  computeFittedMediaRect,
  computePinPopoverPlacement,
  describeVisualRegion,
  formatMediaClock,
  formatPinTimestamp,
  removeVisualPin,
  updateVisualPinNote,
  type VisualPin,
} from "../lib/visual-pins";
import { cn } from "./ui/utils";

export interface VisualMessageContextValue {
  readonly entryId?: string;
  readonly seq?: number;
}

export const VisualMessageContext = createContext<VisualMessageContextValue>({});

interface BlobLoadState {
  readonly status: "loading" | "ready" | "error";
  readonly url?: string;
  readonly mimeType?: string;
  readonly isVideo?: boolean;
}

function useVisualBlobs(hashes: readonly string[]): Record<string, BlobLoadState> {
  const key = hashes.join("|");
  const [states, setStates] = useState<Record<string, BlobLoadState>>(() => {
    const initial: Record<string, BlobLoadState> = {};
    for (const h of hashes) initial[h] = { status: "loading" };
    return initial;
  });

  useEffect(() => {
    let cancelled = false;
    const unique = key ? key.split("|") : [];
    setStates((prev) => {
      const next: Record<string, BlobLoadState> = {};
      for (const h of unique) {
        next[h] = prev[h]?.status === "ready" ? prev[h] : { status: "loading" };
      }
      return next;
    });

    const releases: Array<() => void> = [];
    const loadBlob = (h: string, signal: AbortSignal) =>
      api()
        .fetchBlobData(h, signal)
        .then((r) => r.blob);

    for (const hash of unique) {
      const handle = sharedVisualBlobPool.acquire(hash, loadBlob);
      releases.push(handle.release);
      handle.metaPromise
        .then(({ url, mimeType }) => {
          if (cancelled || !url) return;
          setStates((prev) => ({
            ...prev,
            [hash]: {
              status: "ready",
              url,
              ...(mimeType ? { mimeType } : {}),
              isVideo: Boolean(mimeType?.startsWith("video/")),
            },
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setStates((prev) => ({
            ...prev,
            [hash]: { status: "error" },
          }));
        });
    }

    return () => {
      cancelled = true;
      for (const release of releases) release();
    };
  }, [key]);

  return states;
}

function MotionClipPlayer({
  src,
  posterUrl,
  alt,
  loop = true,
  className,
  videoRef: externalVideoRef,
  onClickFrame,
  onTimeChange,
  interactivePinMode = false,
  overlay,
  compact = false,
}: {
  src: string;
  posterUrl?: string;
  alt: string;
  loop?: boolean;
  className?: string;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  onClickFrame?: (xPct: number, yPct: number, timestampSec: number) => void;
  onTimeChange?: (timestampSec: number) => void;
  interactivePinMode?: boolean;
  overlay?: React.ReactNode;
  compact?: boolean;
}) {
  const internalRef = useRef<HTMLVideoElement>(null);
  const videoRef = externalVideoRef ?? internalRef;
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [decodeError, setDecodeError] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset decode error whenever clip source changes
  useEffect(() => {
    setDecodeError(false);
  }, [src]);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      if (el.ended) el.currentTime = 0;
      const promise = el.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch(() => setPlaying(false));
      }
    } else {
      el.pause();
    }
  }, [videoRef]);

  const handleSeek = useCallback(
    (nextSec: number) => {
      const el = videoRef.current;
      if (!el) return;
      const clamped = Math.max(
        0,
        Number.isFinite(el.duration) ? Math.min(nextSec, el.duration) : nextSec,
      );
      el.currentTime = clamped;
      setCurrentTime(clamped);
      onTimeChange?.(clamped);
    },
    [onTimeChange, videoRef],
  );

  const handleFrameClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest("[data-visual-pin-ui]")) return;
      const video = videoRef.current;
      if (!video) return;
      if (!interactivePinMode) {
        togglePlay();
        return;
      }
      if (!onClickFrame) return;
      video.pause();
      setPlaying(false);
      const elemRect = video.getBoundingClientRect();
      const fitted = computeFittedMediaRect(elemRect, video.videoWidth, video.videoHeight);
      if (
        e.clientX < fitted.left ||
        e.clientX > fitted.left + fitted.width ||
        e.clientY < fitted.top ||
        e.clientY > fitted.top + fitted.height ||
        fitted.width <= 0 ||
        fitted.height <= 0
      ) {
        return;
      }
      const xPct = clampPct(((e.clientX - fitted.left) / fitted.width) * 100);
      const yPct = clampPct(((e.clientY - fitted.top) / fitted.height) * 100);
      const ts = clampTimestampSec(video.currentTime);
      setCurrentTime(ts);
      onTimeChange?.(ts);
      onClickFrame(xPct, yPct, ts);
    },
    [interactivePinMode, onClickFrame, onTimeChange, togglePlay, videoRef],
  );

  const effectiveDuration = duration > 0 ? duration : 0;
  const progressPct =
    effectiveDuration > 0 ? Math.min(100, Math.max(0, (currentTime / effectiveDuration) * 100)) : 0;

  if (decodeError) {
    return (
      <div className="pf-visual-state" role="alert" data-visual-video-error="">
        Motion clip could not be decoded.
      </div>
    );
  }

  return (
    <div className={cn("pf-visual-video-wrap", compact && "pf-visual-video-wrap-compact")}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: video frame click pauses and drops timestamped pins in lightbox; transport controls below are keyboard focusable buttons */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: play/pause/seek/drop-pin controls are exposed as focusable buttons and range input */}
      <div
        className={cn(
          interactivePinMode ? "pf-visual-pin-stage" : "pf-visual-video-stage",
          !interactivePinMode && "cursor-pointer",
        )}
        onClick={handleFrameClick}
        data-visual-video-stage=""
      >
        <video
          ref={videoRef}
          src={src}
          poster={posterUrl}
          aria-label={alt}
          muted={muted}
          loop={loop}
          playsInline
          preload="metadata"
          className={cn("pf-visual-video", className)}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onTimeUpdate={(e) => {
            const t = e.currentTarget.currentTime;
            setCurrentTime(t);
            onTimeChange?.(t);
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => {
            setPlaying(false);
            setDecodeError(true);
          }}
        />
        {overlay}
      </div>

      <div className="pf-visual-video-controls" data-visual-video-controls="">
        <button
          type="button"
          className="pf-visual-video-btn"
          onClick={togglePlay}
          aria-label={playing ? `Pause ${alt}` : `Play ${alt}`}
          aria-pressed={playing}
          data-visual-video-play=""
        >
          {playing ? (
            <Pause className="size-3.5 fill-current" strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Play
              className="size-3.5 translate-x-[0.5px] fill-current"
              strokeWidth={1.8}
              aria-hidden="true"
            />
          )}
        </button>

        <input
          type="range"
          className="pf-visual-video-scrub"
          min={0}
          max={effectiveDuration > 0 ? effectiveDuration : 1}
          step={0.05}
          value={Math.min(currentTime, effectiveDuration > 0 ? effectiveDuration : 1)}
          disabled={effectiveDuration <= 0}
          aria-label={`Scrub ${alt}`}
          style={{ "--pf-scrub-pct": `${progressPct}%` } as React.CSSProperties}
          onChange={(e) => handleSeek(Number(e.currentTarget.value))}
          data-visual-video-scrub=""
        />

        <span className="pf-visual-video-clock" data-visual-video-clock="">
          {formatMediaClock(currentTime, true)}
          {effectiveDuration > 0 ? ` / ${formatMediaClock(effectiveDuration, true)}` : ""}
        </span>

        <button
          type="button"
          className="pf-visual-video-btn"
          onClick={() => setMuted((m) => !m)}
          aria-label={muted ? `Unmute ${alt}` : `Mute ${alt}`}
          aria-pressed={!muted}
          data-visual-video-mute=""
        >
          {muted ? (
            <VolumeX className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Volume2 className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}

export const VisualProofCard = memo(function VisualProofCard({
  directive,
}: {
  directive: VisualDirective;
}) {
  const msgCtx = useContext(VisualMessageContext);
  const hashes = useMemo(() => listVisualDirectiveBlobs(directive), [directive]);
  const blobStates = useVisualBlobs(hashes);

  const [galleryIndex, setGalleryIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const [pins, setPins] = useState<VisualPin[]>([]);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [lightboxVideoTime, setLightboxVideoTime] = useState(0);
  const [decodeStateByUrl, setDecodeStateByUrl] = useState<Record<string, "decoded" | "error">>({});
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const lightboxImgRef = useRef<HTMLImageElement>(null);
  const lightboxVideoRef = useRef<HTMLVideoElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const posterUrl = directive.poster ? blobStates[directive.poster]?.url : undefined;
  const clipLoop = directive.loop !== false;
  const anyInlineVideo = useMemo(
    () => hashes.some((h) => h !== directive.poster && blobStates[h]?.isVideo),
    [blobStates, directive.poster, hashes],
  );

  const displayTitle =
    directive.title ??
    (directive.mode === "compare"
      ? "Before / After"
      : directive.mode === "gallery"
        ? "Visual gallery"
        : "Visual proof");
  const beforeLabel = directive.beforeLabel ?? "Before";
  const afterLabel = directive.afterLabel ?? "After";
  const galleryItems = useMemo(() => {
    if (directive.mode === "compare" && directive.before && directive.after) {
      return [
        { blob: directive.before, key: `before:${directive.before}`, label: beforeLabel },
        { blob: directive.after, key: `after:${directive.after}`, label: afterLabel },
      ];
    }
    return (directive.items ?? []).map((item, position) => ({
      ...item,
      key: `${item.blob}:${item.label ?? ""}:${position}`,
      label: item.label ?? `View ${position + 1}`,
    }));
  }, [afterLabel, beforeLabel, directive.after, directive.before, directive.items, directive.mode]);
  const hasMultipleViews = galleryItems.length > 1;
  const safeGalleryIndex =
    galleryItems.length > 0 ? Math.min(galleryIndex, galleryItems.length - 1) : 0;
  const safeLightboxIndex =
    galleryItems.length > 0 ? Math.min(lightboxIndex, galleryItems.length - 1) : 0;

  const activeLightboxHash =
    directive.mode === "single"
      ? (directive.blob ?? "")
      : (galleryItems[safeLightboxIndex]?.blob ?? "");

  const activeLightboxLabel =
    directive.mode === "single"
      ? directive.label
      : (galleryItems[safeLightboxIndex]?.label ?? `Image ${safeLightboxIndex + 1}`);

  const activeLightboxState = activeLightboxHash ? blobStates[activeLightboxHash] : undefined;
  const activeLightboxUrl = activeLightboxState?.url;
  const activeLightboxBlobReady =
    activeLightboxState?.status === "ready" && Boolean(activeLightboxUrl);
  const activeLightboxIsVideo = Boolean(activeLightboxBlobReady && activeLightboxState?.isVideo);
  const activeLightboxDecodeState = activeLightboxUrl
    ? decodeStateByUrl[activeLightboxUrl]
    : undefined;
  const activeLightboxReady =
    activeLightboxBlobReady && (activeLightboxIsVideo || activeLightboxDecodeState === "decoded");
  const activeLightboxFailed = Boolean(
    activeLightboxHash &&
      activeLightboxState &&
      (activeLightboxState.status === "error" ||
        (activeLightboxState.status === "ready" && !activeLightboxUrl) ||
        (!activeLightboxIsVideo && activeLightboxDecodeState === "error")),
  );

  // Handle already-cached lightbox <img> elements that finish decoding before onLoad attaches.
  useEffect(() => {
    if (!lightboxOpen || activeLightboxIsVideo || !activeLightboxUrl) return;
    const img = lightboxImgRef.current;
    if (!img || !img.complete) return;
    const next: "decoded" | "error" = img.naturalWidth > 0 ? "decoded" : "error";
    setDecodeStateByUrl((prev) =>
      prev[activeLightboxUrl] === next ? prev : { ...prev, [activeLightboxUrl]: next },
    );
  }, [activeLightboxIsVideo, activeLightboxUrl, lightboxOpen]);

  const openLightbox = useCallback((index = 0) => {
    cardRef.current?.querySelectorAll("video").forEach((v) => {
      v.pause();
    });
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      openerRef.current = document.activeElement;
    }
    setLightboxIndex(index);
    setZoomed(false);
    setActivePinId(null);
    setLightboxOpen(true);
  }, []);

  const closeLightbox = useCallback(() => {
    setLightboxOpen(false);
    setActivePinId(null);
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener && opener.isConnected) {
      requestAnimationFrame(() => opener.focus());
    }
  }, []);

  const activePinIdRef = useRef<string | null>(activePinId);
  activePinIdRef.current = activePinId;

  // Initial-open focus runs strictly when lightboxOpen transitions to true,
  // never when activePinId changes (so pin textarea focus is never stolen).
  useEffect(() => {
    if (!lightboxOpen || typeof window === "undefined") return;
    const rafId = requestAnimationFrame(() => closeBtnRef.current?.focus());
    return () => cancelAnimationFrame(rafId);
  }, [lightboxOpen]);

  useEffect(() => {
    if (!lightboxOpen || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (activePinIdRef.current) {
          setActivePinId(null);
        } else {
          closeLightbox();
        }
        return;
      }
      if (
        (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        galleryItems.length > 1 &&
        !activePinIdRef.current &&
        !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)
      ) {
        e.preventDefault();
        const delta = e.key === "ArrowRight" ? 1 : -1;
        setLightboxIndex((cur) => (cur + delta + galleryItems.length) % galleryItems.length);
        setActivePinId(null);
        return;
      }
      if (e.key === "Tab" && lightboxRef.current) {
        const focusables = Array.from(
          lightboxRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !lightboxRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !lightboxRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeLightbox, galleryItems.length, lightboxOpen]);

  useEffect(() => {
    if (activePinId && noteInputRef.current) {
      noteInputRef.current.focus();
    }
  }, [activePinId]);

  const handleDropPin = useCallback(
    (blobHash: string, xPct: number, yPct: number, viewLabel?: string, timestampSec?: number) => {
      setPins((prev) => {
        const res = addVisualPin(prev, {
          blobHash,
          xPct,
          yPct,
          note: "",
          ...(viewLabel ? { viewLabel } : {}),
          ...(timestampSec !== undefined ? { timestampSec } : {}),
        });
        setActivePinId(res.created.id);
        return res.pins;
      });
    },
    [],
  );

  const handleUpdatePin = useCallback((pinId: string, note: string) => {
    setPins((prev) => updateVisualPinNote(prev, pinId, note));
  }, []);

  const handleRemovePin = useCallback((pinId: string) => {
    setPins((prev) => removeVisualPin(prev, pinId));
    setActivePinId((cur) => (cur === pinId ? null : cur));
  }, []);

  const handleSendPins = useCallback(() => {
    if (pins.length === 0) return;
    const payloads = buildVisualFeedbackPills(pins, {
      visualTitle: displayTitle,
      ...(msgCtx.entryId ? { entryId: msgCtx.entryId } : {}),
      ...(msgCtx.seq !== undefined ? { seq: msgCtx.seq } : {}),
    });
    for (const detail of payloads) {
      window.dispatchEvent(new CustomEvent(ADD_COMPOSER_PILL_EVENT, { detail }));
    }
    window.dispatchEvent(new Event("pitchfork:focus-composer"));
    notify(`Added ${pins.length} visual pin${pins.length === 1 ? "" : "s"} to reply`);
    setPins([]);
    setActivePinId(null);
    openerRef.current = null;
    setLightboxOpen(false);
  }, [displayTitle, msgCtx.entryId, msgCtx.seq, pins]);

  const handleKeyboardDropPin = useCallback(() => {
    if (!activeLightboxHash || !activeLightboxReady) return;
    const offset = (pins.length % 5) * 4 - 8;
    const xPct = clampPct(50 + offset);
    const yPct = clampPct(50 + offset);
    let timestampSec: number | undefined;
    if (activeLightboxIsVideo && lightboxVideoRef.current) {
      lightboxVideoRef.current.pause();
      timestampSec = clampTimestampSec(lightboxVideoRef.current.currentTime);
      setLightboxVideoTime(timestampSec);
    }
    handleDropPin(activeLightboxHash, xPct, yPct, activeLightboxLabel, timestampSec);
  }, [
    activeLightboxHash,
    activeLightboxIsVideo,
    activeLightboxLabel,
    activeLightboxReady,
    handleDropPin,
    pins.length,
  ]);

  const renderPinsOverlay = (targetBlobHash: string) => {
    const visible = pins.filter((p) => p.blobHash === targetBlobHash);
    return visible.map((pin) => {
      const isActive = activePinId === pin.id;
      const isOtherFrame =
        activeLightboxIsVideo &&
        pin.timestampSec !== undefined &&
        Math.abs(lightboxVideoTime - pin.timestampSec) > 0.25;
      const placement = computePinPopoverPlacement(pin.xPct, pin.yPct);
      const region = describeVisualRegion(pin.xPct, pin.yPct);
      const timeLabel = pin.timestampSec !== undefined ? formatPinTimestamp(pin.timestampSec) : "";
      return (
        <div
          key={pin.id}
          data-visual-pin-ui=""
          className={cn(
            "pf-visual-pin-anchor",
            isOtherFrame && !isActive && "pf-visual-pin-anchor-dim",
          )}
          style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
        >
          <button
            type="button"
            className={cn("pf-visual-pin", isActive && "pf-visual-pin-active")}
            aria-label={`Pin ${pin.index}${timeLabel ? ` at ${timeLabel}` : ""}${pin.note ? `: ${pin.note}` : ""}`}
            aria-expanded={isActive}
            title={timeLabel ? `Pin #${pin.index} · ${timeLabel} (click to jump)` : undefined}
            onClick={(e) => {
              e.stopPropagation();
              if (pin.timestampSec !== undefined && lightboxVideoRef.current) {
                lightboxVideoRef.current.pause();
                lightboxVideoRef.current.currentTime = pin.timestampSec;
                setLightboxVideoTime(pin.timestampSec);
              }
              setActivePinId(isActive ? null : pin.id);
            }}
          >
            {pin.index}
          </button>
          {isActive ? (
            <div
              role="dialog"
              aria-label={`Pin ${pin.index} note`}
              className={cn(
                "pf-visual-pin-popover",
                placement.alignX === "end" && "pf-visual-pin-popover-end",
                placement.alignY === "above" && "pf-visual-pin-popover-above",
              )}
              data-visual-pin-popover=""
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <div className="pf-visual-pin-popover-head">
                <span className="pf-visual-pin-meta">
                  #{pin.index}
                  {timeLabel ? ` · ${timeLabel}` : ""} · {Math.round(pin.xPct)}%,{" "}
                  {Math.round(pin.yPct)}%{pin.viewLabel ? ` · ${pin.viewLabel}` : ""} · {region}
                </span>
                <button
                  type="button"
                  className="pf-visual-icon-btn"
                  aria-label={`Delete pin ${pin.index}`}
                  title="Delete pin"
                  onClick={() => handleRemovePin(pin.id)}
                >
                  <Trash2 className="size-3" strokeWidth={2} />
                </button>
              </div>
              <textarea
                ref={noteInputRef}
                className="pf-visual-pin-input"
                rows={2}
                placeholder="Note for this spot… (Enter to save)"
                value={pin.note}
                onChange={(e) => handleUpdatePin(pin.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    setActivePinId(null);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setActivePinId(null);
                  }
                }}
              />
              <div className="pf-visual-pin-popover-foot">
                <button
                  type="button"
                  className="pf-visual-popover-done"
                  onClick={() => setActivePinId(null)}
                >
                  Done
                </button>
              </div>
            </div>
          ) : null}
        </div>
      );
    });
  };

  const ModeIcon =
    directive.mode === "compare"
      ? Columns2
      : directive.mode === "gallery"
        ? Images
        : anyInlineVideo
          ? Film
          : ImageIcon;

  const modeBadge =
    directive.mode === "gallery" && galleryItems.length >= 3
      ? `${galleryItems.length} views`
      : undefined;

  const renderInlineBody = () => {
    if (directive.mode === "single" && directive.blob) {
      const st = blobStates[directive.blob];
      if (!st || st.status === "loading") {
        return (
          <div className="pf-visual-state">
            <Loader2 className="size-4 animate-spin text-subtle-foreground" strokeWidth={1.75} />
            <span>Loading image…</span>
          </div>
        );
      }
      if (st.status === "error" || !st.url) {
        return <div className="pf-visual-state">Visual blob unavailable.</div>;
      }
      if (st.isVideo) {
        return (
          <MotionClipPlayer
            src={st.url}
            posterUrl={posterUrl}
            alt={displayTitle}
            loop={clipLoop}
            className="pf-visual-img-inline"
          />
        );
      }
      return (
        <button
          type="button"
          className="pf-visual-single-btn"
          onClick={() => openLightbox(0)}
          aria-label={`Inspect ${displayTitle}`}
        >
          <img src={st.url} alt={displayTitle} className="pf-visual-img pf-visual-img-inline" />
        </button>
      );
    }

    // Compare and 2-image gallery modes share the same 2-up side-by-side grid; 3+ galleries use tabs
    if (galleryItems.length === 2) {
      return (
        <div className="pf-visual-pair-grid">
          {galleryItems.map((item, idx) => {
            const st = blobStates[item.blob];
            const label = item.label;
            if (st?.status === "ready" && st.url && st.isVideo) {
              return (
                <div key={item.key} className="pf-visual-tile pf-visual-tile-video">
                  <MotionClipPlayer
                    src={st.url}
                    posterUrl={posterUrl}
                    alt={`${displayTitle} (${label})`}
                    loop={clipLoop}
                    className="pf-visual-img-pair"
                    compact
                  />
                  <span className="pf-visual-tile-label">{label}</span>
                </div>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                className="pf-visual-tile"
                onClick={() => openLightbox(idx)}
                aria-label={`Inspect ${displayTitle} — ${label}`}
              >
                {!st || st.status === "loading" ? (
                  <div className="pf-visual-state pf-visual-state-compact">
                    <Loader2 className="size-3.5 animate-spin text-subtle-foreground" />
                  </div>
                ) : st.status === "error" || !st.url ? (
                  <div className="pf-visual-state pf-visual-state-compact">Unavailable</div>
                ) : (
                  <img
                    src={st.url}
                    alt={`${displayTitle} (${label})`}
                    className="pf-visual-img pf-visual-img-pair"
                  />
                )}
                <span className="pf-visual-tile-label">{label}</span>
              </button>
            );
          })}
        </div>
      );
    }

    const current = galleryItems[safeGalleryIndex];
    const currentSt = current ? blobStates[current.blob] : undefined;
    return (
      <div className="pf-visual-gallery">
        <div className="pf-visual-tabs" role="tablist" aria-label={`${displayTitle} views`}>
          {galleryItems.map((item, idx) => {
            const label = item.label;
            const active = idx === safeGalleryIndex;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={cn("pf-visual-tab", active && "pf-visual-tab-active")}
                onClick={() => setGalleryIndex(idx)}
              >
                {label}
              </button>
            );
          })}
        </div>
        {!currentSt || currentSt.status === "loading" ? (
          <div className="pf-visual-state">
            <Loader2 className="size-4 animate-spin text-subtle-foreground" strokeWidth={1.75} />
            <span>Loading image…</span>
          </div>
        ) : currentSt.status === "error" || !currentSt.url ? (
          <div className="pf-visual-state">Image unavailable.</div>
        ) : currentSt.isVideo ? (
          <MotionClipPlayer
            src={currentSt.url}
            posterUrl={posterUrl}
            alt={`${displayTitle} (${current?.label ?? `View ${safeGalleryIndex + 1}`})`}
            loop={clipLoop}
            className="pf-visual-img-inline"
          />
        ) : (
          <button
            type="button"
            className="pf-visual-single-btn"
            onClick={() => openLightbox(safeGalleryIndex)}
            aria-label={`Inspect ${displayTitle} — ${current?.label ?? `View ${safeGalleryIndex + 1}`}`}
          >
            <img
              src={currentSt.url}
              alt={`${displayTitle} (${current?.label ?? `View ${safeGalleryIndex + 1}`})`}
              className="pf-visual-img pf-visual-img-inline"
            />
          </button>
        )}
      </div>
    );
  };

  const renderLightboxBody = () => {
    const st = activeLightboxState;
    if (!st || st.status === "loading") {
      return (
        <div className="pf-visual-state">
          <Loader2 className="size-4 animate-spin text-subtle-foreground" strokeWidth={1.75} />
          <span>Loading image…</span>
        </div>
      );
    }
    if (st.status === "error" || !st.url || (!st.isVideo && decodeStateByUrl[st.url] === "error")) {
      return (
        <div className="pf-visual-state" role="alert" data-visual-lightbox-error="">
          Visual unavailable.
        </div>
      );
    }
    if (st.isVideo) {
      return (
        <div
          className={cn("pf-visual-lightbox-canvas", zoomed && "pf-visual-lightbox-canvas-zoom")}
        >
          <MotionClipPlayer
            src={st.url}
            posterUrl={posterUrl}
            alt={activeLightboxLabel ? `${displayTitle} (${activeLightboxLabel})` : displayTitle}
            loop={clipLoop}
            videoRef={lightboxVideoRef}
            interactivePinMode
            className={cn("pf-visual-lightbox-img", zoomed && "pf-visual-lightbox-img-zoom")}
            onTimeChange={setLightboxVideoTime}
            onClickFrame={(xPct, yPct, ts) =>
              handleDropPin(activeLightboxHash, xPct, yPct, activeLightboxLabel, ts)
            }
            overlay={renderPinsOverlay(activeLightboxHash)}
          />
        </div>
      );
    }
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: image click drops numbered feedback pins while keyboard users dismiss and manage pins via buttons
      // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard dismissal and pin controls are exposed as focusable buttons
      <div
        className={cn("pf-visual-lightbox-canvas", zoomed && "pf-visual-lightbox-canvas-zoom")}
        onClick={(e) => {
          if (!activeLightboxReady) return;
          if ((e.target as HTMLElement).closest("[data-visual-pin-ui]")) return;
          const img = e.currentTarget.querySelector("img");
          if (!img || img.naturalWidth <= 0) return;
          const rect = img.getBoundingClientRect();
          if (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom ||
            rect.width <= 0 ||
            rect.height <= 0
          ) {
            return;
          }
          const xPct = clampPct(((e.clientX - rect.left) / rect.width) * 100);
          const yPct = clampPct(((e.clientY - rect.top) / rect.height) * 100);
          handleDropPin(activeLightboxHash, xPct, yPct, activeLightboxLabel);
        }}
      >
        <div className="pf-visual-pin-stage">
          <img
            ref={lightboxImgRef}
            key={st.url}
            src={st.url}
            alt={activeLightboxLabel ? `${displayTitle} (${activeLightboxLabel})` : displayTitle}
            className={cn("pf-visual-lightbox-img", zoomed && "pf-visual-lightbox-img-zoom")}
            draggable={false}
            onLoad={(e) => {
              const url = st.url!;
              const next: "decoded" | "error" =
                e.currentTarget.naturalWidth > 0 ? "decoded" : "error";
              setDecodeStateByUrl((prev) => (prev[url] === next ? prev : { ...prev, [url]: next }));
            }}
            onError={() => {
              const url = st.url!;
              setDecodeStateByUrl((prev) =>
                prev[url] === "error" ? prev : { ...prev, [url]: "error" },
              );
            }}
          />
          {renderPinsOverlay(activeLightboxHash)}
        </div>
      </div>
    );
  };

  return (
    <figure ref={cardRef} className="pf-visual-card" data-visual-card={directive.mode}>
      <div className="pf-embed-head">
        <div className="pf-embed-title-group">
          <span className="pf-embed-icon" aria-hidden="true">
            <ModeIcon className="size-3.5" strokeWidth={1.75} />
          </span>
          <span className="pf-embed-title">{displayTitle}</span>
          {modeBadge ? <span className="pf-embed-badge">{modeBadge}</span> : null}
        </div>
        <div className="pf-embed-actions">
          <button
            type="button"
            className="pf-embed-btn"
            onClick={() => openLightbox(safeGalleryIndex)}
            title="Inspect full size and drop feedback pins"
          >
            <Maximize2 className="size-3" strokeWidth={1.75} />
            <span>Inspect</span>
          </button>
        </div>
      </div>

      <div className="pf-visual-body">{renderInlineBody()}</div>

      {directive.caption ? (
        <figcaption className="pf-visual-caption">{directive.caption}</figcaption>
      ) : null}

      {lightboxOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              className="pf-embed-modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label={`${displayTitle} visual inspection`}
              onClick={(e) => {
                if (e.target === e.currentTarget) closeLightbox();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !activePinId) closeLightbox();
              }}
            >
              <div ref={lightboxRef} className="pf-visual-lightbox" data-visual-lightbox="">
                <div className="pf-embed-head">
                  <div className="pf-embed-title-group">
                    <span className="pf-embed-icon" aria-hidden="true">
                      <ModeIcon className="size-3.5" strokeWidth={1.75} />
                    </span>
                    <span className="pf-embed-title">{displayTitle}</span>
                    {hasMultipleViews ? (
                      <div className="pf-visual-tabs pf-visual-tabs-inline" role="tablist">
                        {galleryItems.map((item, idx) => {
                          const label = item.label;
                          const active = idx === safeLightboxIndex;
                          return (
                            <button
                              key={item.key}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={cn("pf-visual-tab", active && "pf-visual-tab-active")}
                              onClick={() => {
                                setLightboxIndex(idx);
                                setActivePinId(null);
                              }}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    ) : modeBadge ? (
                      <span className="pf-embed-badge">{modeBadge}</span>
                    ) : null}
                  </div>
                  <div className="pf-embed-actions">
                    <button
                      type="button"
                      className="pf-embed-btn"
                      onClick={() => setZoomed((z) => !z)}
                      aria-label={zoomed ? "Fit to window" : "Zoom to actual size"}
                      title={zoomed ? "Fit to window" : "Actual size (100%)"}
                    >
                      {zoomed ? (
                        <ZoomOut className="size-3" strokeWidth={1.75} />
                      ) : (
                        <ZoomIn className="size-3" strokeWidth={1.75} />
                      )}
                      <span>{zoomed ? "Fit" : "100%"}</span>
                    </button>
                    <button
                      ref={closeBtnRef}
                      type="button"
                      className="pf-embed-btn"
                      onClick={closeLightbox}
                      aria-label="Close inspection dialog"
                    >
                      <X className="size-3.5" strokeWidth={1.9} />
                    </button>
                  </div>
                </div>

                <div className="pf-visual-lightbox-stage">{renderLightboxBody()}</div>

                <div className="pf-visual-lightbox-foot">
                  <div className="pf-visual-hint">
                    <MapPin className="size-3.5 shrink-0 text-timeline-accent" strokeWidth={1.8} />
                    <span>
                      {pins.length === 0
                        ? !activeLightboxReady
                          ? activeLightboxFailed
                            ? "Visual unavailable — pin placement disabled."
                            : "Loading image…"
                          : activeLightboxIsVideo
                            ? "Click any frame to pause and drop a timestamped feedback pin."
                            : "Click anywhere on the image to drop a numbered feedback pin."
                        : `${pins.length} pin${pins.length === 1 ? "" : "s"} ready for reply`}
                    </span>
                  </div>
                  <div className="pf-embed-actions">
                    <button
                      type="button"
                      className="pf-embed-btn"
                      disabled={!activeLightboxReady}
                      onClick={handleKeyboardDropPin}
                      data-visual-drop-pin=""
                    >
                      <MapPin className="size-3" strokeWidth={1.8} />
                      <span>Drop pin</span>
                    </button>
                    {pins.length > 0 ? (
                      <button
                        type="button"
                        className="pf-embed-btn"
                        onClick={() => {
                          setPins([]);
                          setActivePinId(null);
                        }}
                      >
                        Clear
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="pf-visual-send-btn"
                      disabled={pins.length === 0}
                      onClick={handleSendPins}
                    >
                      <SendHorizontal className="size-3.5" strokeWidth={1.9} />
                      <span>
                        {pins.length > 0
                          ? `Add ${pins.length} pin${pins.length === 1 ? "" : "s"} to reply`
                          : "Add to reply"}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </figure>
  );
});
