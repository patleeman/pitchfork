import { Loader2, Pause, Play } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/app";
import type { AudioDirective } from "../lib/audio-directive";
import { sharedVisualBlobPool } from "../lib/visual-blobs";
import { formatMediaClock } from "../lib/visual-pins";
import { cn } from "./ui/utils";

const PLAYBACK_RATES = [1, 1.5, 2] as const;
const SHORT_TRANSCRIPT_CHAR_LIMIT = 220;
const SHORT_TRANSCRIPT_LINE_LIMIT = 3;

function parseHintedDuration(raw: string | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  const mmss = /^(\d+):([0-5]?\d)(?:\.(\d+))?$/.exec(trimmed);
  if (mmss) {
    const mins = Number(mmss[1]);
    const secs = Number(mmss[2]);
    const frac = mmss[3] ? Number(`0.${mmss[3]}`) : 0;
    return mins * 60 + secs + frac;
  }
  const secMatch = /^(\d+(?:\.\d+)?)\s*s?$/.exec(trimmed);
  if (secMatch) {
    const val = Number(secMatch[1]);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  return 0;
}

function isLongTranscript(text: string): boolean {
  if (text.length > SHORT_TRANSCRIPT_CHAR_LIMIT) return true;
  return text.split("\n").length > SHORT_TRANSCRIPT_LINE_LIMIT;
}

export const AudioClipCard = memo(function AudioClipCard({
  directive,
}: {
  directive: AudioDirective;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [loadState, setLoadState] = useState<{
    readonly status: "loading" | "ready" | "error";
    readonly url?: string;
    readonly errorMessage?: string;
  }>({ status: "loading" });
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(() => parseHintedDuration(directive.duration));
  const [rateIndex, setRateIndex] = useState(0);
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);

  const displayTitle = directive.title ?? "Audio clip";
  const playbackRate = PLAYBACK_RATES[rateIndex] ?? 1;
  const transcript = directive.transcript;
  const longTranscript = useMemo(
    () => (transcript ? isLongTranscript(transcript) : false),
    [transcript],
  );

  useEffect(() => {
    let cancelled = false;
    setLoadState({ status: "loading" });
    setPlaying(false);
    setCurrentTime(0);
    setDuration(parseHintedDuration(directive.duration));

    const handle = sharedVisualBlobPool.acquire(directive.blob, (h, signal) =>
      api()
        .fetchBlobData(h, signal)
        .then((r) => r.blob),
    );
    handle.metaPromise
      .then(({ url }) => {
        if (cancelled || !url) return;
        setLoadState({ status: "ready", url });
      })
      .catch(() => {
        if (cancelled) return;
        setLoadState({ status: "error", errorMessage: "Audio blob unavailable." });
      });

    return () => {
      cancelled = true;
      handle.release();
    };
  }, [directive.blob, directive.duration]);

  useEffect(() => {
    const el = audioRef.current;
    if (el) el.playbackRate = playbackRate;
  }, [playbackRate]);

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el || loadState.status !== "ready") return;
    if (el.paused) {
      if (el.ended) el.currentTime = 0;
      const playPromise = el.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => setPlaying(false));
      }
    } else {
      el.pause();
    }
  }, [loadState.status]);

  const handleSeek = useCallback((nextSec: number) => {
    const el = audioRef.current;
    if (!el) return;
    const clamped = Math.max(
      0,
      Number.isFinite(el.duration) ? Math.min(nextSec, el.duration) : nextSec,
    );
    el.currentTime = clamped;
    setCurrentTime(clamped);
  }, []);

  const cycleRate = useCallback(() => {
    setRateIndex((idx) => (idx + 1) % PLAYBACK_RATES.length);
  }, []);

  const effectiveDuration = duration > 0 ? duration : 0;
  const progressPct =
    effectiveDuration > 0 ? Math.min(100, Math.max(0, (currentTime / effectiveDuration) * 100)) : 0;
  const totalClock =
    effectiveDuration > 0
      ? formatMediaClock(effectiveDuration)
      : directive.duration?.trim() || "0:00";

  return (
    <figure className="pf-audio-card" data-audio-card="" aria-label={displayTitle}>
      {loadState.status === "ready" && loadState.url ? (
        // biome-ignore lint/a11y/useMediaCaption: inline transcript is rendered directly below the player
        <audio
          ref={audioRef}
          src={loadState.url}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
            e.currentTarget.playbackRate = playbackRate;
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            setPlaying(false);
            setCurrentTime(0);
          }}
          onError={() => {
            setPlaying(false);
            setLoadState({ status: "error", errorMessage: "Audio clip could not be played." });
          }}
        />
      ) : null}

      <div className="pf-audio-main">
        <button
          type="button"
          className="pf-audio-play-btn"
          onClick={togglePlay}
          disabled={loadState.status !== "ready"}
          aria-label={playing ? `Pause ${displayTitle}` : `Play ${displayTitle}`}
          aria-pressed={playing}
          data-audio-play=""
        >
          {loadState.status === "loading" ? (
            <Loader2 className="size-4 animate-spin" strokeWidth={1.9} aria-hidden="true" />
          ) : playing ? (
            <Pause className="size-4 fill-current" strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Play
              className="size-4 translate-x-[1px] fill-current"
              strokeWidth={1.8}
              aria-hidden="true"
            />
          )}
        </button>

        <div className="pf-audio-body">
          <div className="pf-audio-head">
            <span className="pf-audio-title">{displayTitle}</span>
            {directive.caption ? (
              <>
                <span className="pf-audio-caption" aria-hidden="true">
                  ·
                </span>
                <span className="pf-audio-caption">{directive.caption}</span>
              </>
            ) : null}
          </div>

          {loadState.status === "error" ? (
            <div className="pf-audio-error" role="alert" data-audio-error="">
              {loadState.errorMessage ?? "Audio blob unavailable."}
            </div>
          ) : (
            <>
              <input
                type="range"
                className="pf-audio-scrub"
                min={0}
                max={effectiveDuration > 0 ? effectiveDuration : 1}
                step={0.1}
                value={Math.min(currentTime, effectiveDuration > 0 ? effectiveDuration : 1)}
                disabled={loadState.status !== "ready" || effectiveDuration <= 0}
                aria-label={`Seek ${displayTitle}`}
                style={
                  {
                    "--pf-scrub-pct": `${progressPct}%`,
                  } as React.CSSProperties
                }
                onChange={(e) => handleSeek(Number(e.currentTarget.value))}
                data-audio-scrub=""
              />

              <div className="pf-audio-meta">
                <span className="pf-audio-clock" data-audio-clock="">
                  {formatMediaClock(currentTime)} / {totalClock}
                </span>
                <button
                  type="button"
                  className="pf-audio-rate-btn"
                  onClick={cycleRate}
                  aria-label={`Playback speed ${playbackRate}x, click to change`}
                  title="Change playback speed"
                  data-audio-rate=""
                >
                  {playbackRate}×
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {transcript ? (
        <div className="pf-audio-transcript-wrap" data-audio-transcript="">
          <p
            className={cn(
              "pf-audio-transcript",
              longTranscript && !transcriptExpanded && "pf-audio-transcript-clamped",
            )}
          >
            {transcript}
          </p>
          {longTranscript ? (
            <button
              type="button"
              className="pf-audio-transcript-toggle"
              aria-expanded={transcriptExpanded}
              onClick={() => setTranscriptExpanded((v) => !v)}
              data-audio-transcript-toggle=""
            >
              {transcriptExpanded ? "Hide transcript" : "Show transcript"}
            </button>
          ) : null}
        </div>
      ) : null}
    </figure>
  );
});
