// Quiet, authentic read-only composer rendered inside `?embed=1&tour=1`.
// Never renders a fake progress bar, status ticker, or editable free-text input.
// When opened standalone (!isEmbedded), exposes minimal Play/Beat controls below.

import { ArrowUp, Pause, Play, RotateCcw } from "lucide-react";
import {
  ackAttention,
  answerAttention,
  approveAttention,
  cancelAttention,
  data,
  pauseTour,
  playTour,
  replayTour,
  runAttentionAction,
  selectTourBeat,
  submitAttentionSecret,
  ui,
} from "../lib/app";
import { sortAttentionItems } from "../lib/attention";
import type { TourScenario } from "../lib/embed";
import { useStore } from "../lib/store";
import { tourState } from "../lib/tour-player";
import { AttentionDock } from "./composer/AttentionDock";
import { cn } from "./ui/utils";

const BEAT_PILLS: readonly { id: TourScenario; num: string; label: string }[] = [
  { id: "tour-fork", num: "01", label: "3 tasks" },
  { id: "tour-wiki", num: "02", label: "Wiki" },
  { id: "tour-monologue", num: "03", label: "Overnight" },
];

export function TourPlaybackBar() {
  const state = useStore(tourState, (s) => s);
  const attentionItems = useStore(data, (s) => s.attention);
  const dockItems = sortAttentionItems(attentionItems);

  const isPlaying = state.status === "playing";
  const isPaused = state.status === "paused";
  const isEnded = state.status === "ended";
  const isEmbedded = typeof window !== "undefined" && window.parent !== window;
  const isTyping = Boolean(state.typingTarget);

  const handlePrimaryClick = () => {
    if (isPlaying) {
      pauseTour();
    } else if (isPaused) {
      playTour();
    } else if (isEnded) {
      replayTour("tour-fork");
    } else {
      playTour(state.beat);
    }
  };

  const primaryLabel = isPlaying ? "Pause" : isPaused ? "Resume" : isEnded ? "Replay" : "Play demo";

  return (
    <section
      data-composer-box=""
      data-tour-playback-bar=""
      className="shrink-0 bg-background px-5 pb-3 pt-1.5"
      aria-label={isEmbedded ? "Read-only demo composer" : "Guided walkthrough playback controls"}
    >
      <div className="mx-auto w-full max-w-3xl">
        {dockItems.length > 0 && (
          <AttentionDock
            items={dockItems}
            hideDiscuss
            onAnswer={(id, body) => answerAttention(id, body)}
            onApprove={(id, decision) => approveAttention(id, decision)}
            onAck={(id) => ackAttention(id)}
            onCancel={(id) => cancelAttention(id)}
            onAction={(id) => runAttentionAction(id)}
            onSecret={(id, value) => submitAttentionSecret(id, value)}
            onDiscuss={() => {}}
            onJump={(item) => {
              if (item.anchorEntrySeq != null) {
                ui.set({
                  jump: {
                    key: `e-${item.anchorEntrySeq}`,
                    nonce: Date.now(),
                    originLabel: item.title,
                  },
                });
              }
            }}
          />
        )}

        {/* Authentic quiet Pitchfork composer chrome */}
        <div className="overflow-hidden rounded-xl border border-border bg-surface-raised shadow-lift">
          <div className="flex min-h-[44px] items-center gap-3 px-3.5 py-2.5">
            {isTyping ? (
              <p
                data-tour-typed-prompt=""
                className="m-0 min-w-0 flex-1 truncate text-[13.5px] leading-snug text-foreground"
                aria-live="polite"
              >
                <span>{state.typingText}</span>
                {!state.reducedMotion && (
                  <span
                    className="ml-0.5 inline-block h-[14px] w-[1.5px] translate-y-[2px] bg-foreground/75"
                    aria-hidden="true"
                  />
                )}
              </p>
            ) : (
              <p
                data-tour-composer-placeholder=""
                className="m-0 min-w-0 flex-1 truncate text-[13px] leading-snug text-subtle-foreground select-none"
              >
                Interactive demo — click agents, projects, Wiki, or cards above
              </p>
            )}

            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors",
                isTyping
                  ? "bg-primary text-primary-foreground"
                  : "bg-surface-recessed text-subtle-foreground/60",
              )}
            >
              <ArrowUp className="size-3.5" strokeWidth={2.2} />
            </span>
          </div>

          {/* Standalone full-screen tour controls ONLY when not embedded in pitchfork.work */}
          {!isEmbedded && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border-hairline px-2.5 py-1.5 select-none">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-tour-bar-play=""
                  onClick={handlePrimaryClick}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-recessed px-2.5 text-[12px] font-medium whitespace-nowrap text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {isPlaying ? (
                    <Pause className="size-3.5 fill-current" aria-hidden="true" />
                  ) : isEnded ? (
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Play className="size-3.5 fill-current" aria-hidden="true" />
                  )}
                  <span>{primaryLabel}</span>
                </button>

                {(isPlaying || isPaused) && (
                  <button
                    type="button"
                    data-tour-bar-replay=""
                    onClick={() => replayTour("tour-fork")}
                    title="Replay walkthrough from step 1"
                    aria-label="Replay walkthrough"
                    className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    <span>Replay</span>
                  </button>
                )}
              </div>

              <fieldset
                className="m-0 flex items-center gap-0.5 border-0 p-0"
                aria-label="Walkthrough beats"
              >
                {BEAT_PILLS.map((beat) => {
                  const active = state.beat === beat.id;
                  return (
                    <button
                      key={beat.id}
                      type="button"
                      data-tour-beat={beat.id}
                      aria-pressed={active}
                      onClick={() => selectTourBeat(beat.id)}
                      className={cn(
                        "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                        active
                          ? "bg-state-active font-medium text-heading-ink"
                          : "text-subtle-foreground hover:bg-state-hover hover:text-foreground",
                      )}
                    >
                      <span className="font-mono text-[10px] opacity-75">{beat.num}</span>
                      <span>{beat.label}</span>
                    </button>
                  );
                })}
              </fieldset>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
