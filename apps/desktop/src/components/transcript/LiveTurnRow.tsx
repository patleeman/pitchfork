import { memo, useLayoutEffect, useMemo } from "react";
import { data, turnsStore } from "../../lib/app";
import { cleanAssistantStreamingText } from "../../lib/next-directive";
import { useStore } from "../../lib/store";
import { resolveInterleavedReply } from "../../lib/timeline";
import { ActivityMotion } from "../ui/activity-motion";
import { ConcurrentReplyAnchor, MarkdownBody } from "./shared";
import { ThinkingRow, ToolRow } from "./ToolRows";

/**
 * Isolated LiveTurnRow — the only subscriber to `turnsStore` in the main Transcript.
 * Deltas are already rAF-coalesced in `lib/app.ts`, so no redundant 32 ms setTimeout
 * throttle is applied here.
 */
export const LiveTurnRow = memo(function LiveTurnRow({
  ownerId,
  turnId,
  onStreamGrow,
  onJumpQuote,
}: {
  ownerId: string;
  turnId: string;
  onStreamGrow: () => void;
  onJumpQuote: (seq: number) => void;
}) {
  const activeTurn = useStore(turnsStore, (s) => {
    const turn = s.turns[turnId];
    return turn && turn.ownerId === ownerId ? turn : null;
  });
  const ledger = useStore(data, (s) => (ownerId === "main" ? s.ledger : null));

  const replyToEntryId = activeTurn?.replyToEntryId;
  const concurrentFork = activeTurn?.concurrentFork;
  const interleavedInfo = useMemo(
    () =>
      replyToEntryId || concurrentFork
        ? ledger
          ? resolveInterleavedReply({ replyToEntryId, concurrentFork }, ledger)
          : { interleaved: Boolean(concurrentFork) }
        : { interleaved: false },
    [replyToEntryId, concurrentFork, ledger],
  );

  const renderedText = activeTurn?.text ?? "";

  useLayoutEffect(() => {
    if (activeTurn && renderedText.length >= 0) onStreamGrow();
  }, [activeTurn, renderedText, onStreamGrow]);

  if (!activeTurn) return null;

  const isConcurrent = interleavedInfo.interleaved;

  return (
    <div
      data-concurrent-reply={isConcurrent ? "1" : undefined}
      className="my-2 flex flex-col gap-1"
    >
      {isConcurrent && (
        <div className="flex px-2">
          <ConcurrentReplyAnchor
            replyToSeq={interleavedInfo.replyToSeq}
            snippet={interleavedInfo.snippet}
            live
            onJumpTarget={onJumpQuote}
          />
        </div>
      )}
      {activeTurn.thinking && <ThinkingRow text={activeTurn.thinking} live />}
      {activeTurn.tools.map((tool) => (
        <ToolRow
          key={tool.callId}
          item={{
            type: "tool",
            key: tool.callId,
            at: activeTurn.startedAt,
            callId: tool.callId,
            tool: tool.tool,
            input: tool.input,
            status: tool.status,
            summary: tool.summary,
            output: tool.output,
          }}
        />
      ))}
      {renderedText ? (
        <div className="px-2 pt-1">
          <MarkdownBody text={cleanAssistantStreamingText(renderedText)} streaming />
        </div>
      ) : (
        <div className="flex min-h-7 items-center px-2 text-sm text-muted-foreground">
          <ActivityMotion motion="shine" active>
            Working…
          </ActivityMotion>
        </div>
      )}
    </div>
  );
});
