// Read-only Guided Walkthrough playback bar rendered inside the Composer slot
// strictly when `?embed=1&tour=1`. Never renders an editable free-text input.

import { Pause, Play, RotateCcw } from "lucide-react";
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
  { id: "tour-fork", num: "01", label: "3 agents" },
  { id: "tour-wiki", num: "02", label: "Wiki" },
  { id: "tour-monologue", num: "03", label: "Monologue" },
];

export function TourPlaybackBar() {
  const state = useStore(tourState, (s) => s);
  const attentionItems = useStore(data, (s) => s.attention);
  const dockItems = sortAttentionItems(attentionItems);

  const isPlaying = state.status === "playing";
  const isPaused = state.status === "paused";
  const isEnded = state.status === "ended";
  const isEmbedded = typeof window !== "undefined" && window.parent !== window;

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

  const workerPillText =
    state.activeWorkers > 0
      ? `${state.activeWorkers} ${state.activeWorkers === 1 ? "agent" : "agents"} working`
      : null;

  return (
    <section
      data-composer-box=""
      data-tour-playback-bar=""
      className="shrink-0 bg-background px-5 pb-3 pt-1.5"
      aria-label="Guided walkthrough playback controls"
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

        <div className="relative overflow-hidden rounded-xl border border-border bg-surface-raised shadow-lift">
          {/* Thin GPU-composited progress bar */}
          <div className="h-[2px] w-full bg-border-hairline" aria-hidden="true">
            <div
              className={cn(
                "h-full origin-left bg-[var(--pf-green)]",
                !state.reducedMotion && "transition-transform duration-150 ease-linear",
              )}
              style={{
                transform: `scaleX(${isPlaying || isPaused || isEnded ? state.beatProgress : 0})`,
              }}
            />
          </div>

          {/* Read-only scripted prompt preview / live status readout */}
          <div className="flex min-h-[46px] items-center justify-between gap-3 px-3.5 py-2.5">
            {state.typingTarget ? (
              <p
                data-tour-typed-prompt=""
                className="min-w-0 flex-1 truncate text-[13.5px] leading-snug text-foreground"
                aria-live="polite"
              >
                <span className="mr-2 font-mono text-[10.5px] font-medium uppercase tracking-wider text-subtle-foreground">
                  Demo prompt
                </span>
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
                data-tour-step-label=""
                className="min-w-0 flex-1 truncate text-[13px] leading-snug text-muted-foreground"
                aria-live="polite"
              >
                {state.stepLabel}
              </p>
            )}

            {workerPillText && (
              <span
                data-tour-active-pill=""
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--pf-green)]/30 bg-[var(--pf-green)]/10 px-2.5 py-0.5 text-[11px] font-medium text-[var(--pf-green)] tabular-nums"
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full bg-[var(--pf-green)]",
                    !state.reducedMotion && "pf-live-dot",
                  )}
                  aria-hidden="true"
                />
                <span>{workerPillText}</span>
              </span>
            )}
          </div>

          {/* Bottom playback controls row */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border-hairline px-2.5 py-2 select-none">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-tour-bar-play=""
                onClick={handlePrimaryClick}
                className={cn(
                  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-recessed px-2.5 text-[12px] font-medium whitespace-nowrap text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                )}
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
                  title="Replay walkthrough from Beat 1"
                  aria-label="Replay walkthrough"
                  className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  <span>Replay</span>
                </button>
              )}
            </div>

            {!isEmbedded && (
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
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
