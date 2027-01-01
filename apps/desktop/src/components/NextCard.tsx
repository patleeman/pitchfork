import { memo } from "react";
import { isBugBtwNote, type NextDirective } from "../lib/next-directive";

export interface NextCardProps {
  readonly next: NextDirective;
  readonly onDraft: (draftText: string) => void;
  /** Render `btw` notes (only enabled for the latest relevant turn in Main chat). */
  readonly showBtw?: boolean;
}

/**
 * Quiet inline `btw` note strip for the latest relevant assistant turn.
 * `reply` / `do` decision chips never render in scrollback — they live in the
 * single pinned `NextDecisionTray` above the composer.
 */
export const NextCard = memo(function NextCard({ next, onDraft, showBtw = true }: NextCardProps) {
  if (!showBtw || next.btw.length === 0) return null;

  return (
    <aside aria-label="By the way" data-next-card="true" className="mt-1.5 flex flex-col gap-0.5">
      {next.btw.map((note) => {
        const isBug = isBugBtwNote(note.text);
        const fallbackDraft = `Tell me more about: ${note.text}`;
        return (
          <div
            key={note.text}
            data-next-btw-note="true"
            data-next-btw-bug={isBug ? "true" : "false"}
            className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11.5px] leading-relaxed text-subtle-foreground"
          >
            {isBug ? (
              <span
                aria-hidden="true"
                data-next-bug-dot="true"
                className="inline-block size-1.5 shrink-0 -translate-y-px rounded-full bg-sem-danger"
              />
            ) : null}
            <span className={isBug ? "min-w-0 text-muted-foreground" : "min-w-0"}>{note.text}</span>
            {note.actions.length > 0 ? (
              note.actions.map((action) => {
                const isFixAction = isBug && /\bfix\b/i.test(action.label);
                return (
                  <button
                    key={action.label}
                    type="button"
                    data-next-kind="btw-action"
                    data-next-action-accent={isFixAction ? "bug" : undefined}
                    data-draft-text={action.draftText}
                    onClick={() => onDraft(action.draftText)}
                    title={`Draft in composer: ${action.draftText}`}
                    className={
                      isFixAction
                        ? "cursor-pointer text-[11.5px] font-medium text-sem-danger/90 underline decoration-sem-danger/35 underline-offset-2 transition-colors hover:text-sem-danger hover:decoration-sem-danger focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        : "cursor-pointer text-[11.5px] text-muted-foreground underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    }
                  >
                    {action.label}
                  </button>
                );
              })
            ) : (
              <button
                type="button"
                data-next-kind="btw-ask"
                data-draft-text={fallbackDraft}
                onClick={() => onDraft(fallbackDraft)}
                title={`Draft in composer: ${fallbackDraft}`}
                className="cursor-pointer text-[11.5px] text-muted-foreground underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                Ask
              </button>
            )}
          </div>
        );
      })}
    </aside>
  );
});
