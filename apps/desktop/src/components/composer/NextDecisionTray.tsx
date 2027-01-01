import { X } from "lucide-react";
import { memo } from "react";
import type { ActiveDecisionTray } from "../../lib/next-tray";

export interface NextDecisionTrayProps {
  readonly tray: ActiveDecisionTray;
  readonly onDraft: (draftText: string) => void;
  readonly onDismiss: (key: string) => void;
}

/**
 * Single calm pinned slot right above the composer for the active turn's
 * unanswered `reply` / `do` decision chips. Tapping a chip drafts its text
 * into the composer (explicit send). Dismissing hides the tray until a newer
 * turn emits fresh chips.
 */
export const NextDecisionTray = memo(function NextDecisionTray({
  tray,
  onDraft,
  onDismiss,
}: NextDecisionTrayProps) {
  const hasChoices = tray.replies.length > 0 || tray.asks.length > 0;
  if (!hasChoices) return null;

  return (
    <section
      aria-label="Suggested replies"
      data-next-decision-tray="true"
      data-next-tray-key={tray.key}
      className="mb-1.5 flex items-start gap-2 rounded-xl border border-border-seam bg-surface-recessed/70 px-3 py-2"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {tray.summary ? (
          <p className="m-0 truncate text-[11.5px] leading-snug text-muted-foreground">
            {tray.summary}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          {tray.replies.map((chip) => (
            <button
              key={`reply:${chip.label}`}
              type="button"
              data-next-kind="reply"
              data-draft-text={chip.draftText}
              onClick={() => onDraft(chip.draftText)}
              title={`Draft in composer: ${chip.draftText}`}
              className="inline-flex cursor-pointer items-center rounded-full border border-[var(--sem-info-border)] bg-[var(--sem-info-surface)] px-2.5 py-1 text-left text-xs font-medium text-foreground transition-colors hover:border-sem-info/45 hover:bg-[color-mix(in_oklab,var(--sem-info)_14%,transparent)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {chip.label}
            </button>
          ))}
          {tray.asks.map((chip) => (
            <button
              key={`do:${chip.label}`}
              type="button"
              data-next-kind="do"
              data-draft-text={chip.draftText}
              onClick={() => onDraft(chip.draftText)}
              title={`Draft in composer: ${chip.draftText}`}
              className="inline-flex cursor-pointer items-center rounded-full border border-border-hairline bg-background/60 px-2.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {chip.label}
            </button>
          ))}
        </div>
      </div>
      <button
        type="button"
        data-next-tray-dismiss=""
        onClick={() => onDismiss(tray.key)}
        title="Dismiss suggestions"
        aria-label="Dismiss suggestions"
        className="mt-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3.5" strokeWidth={1.8} />
      </button>
    </section>
  );
});
