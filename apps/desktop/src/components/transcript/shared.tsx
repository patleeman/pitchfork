import {
  BookOpen,
  Check,
  Cpu,
  FileDiff,
  FileText,
  GitBranch,
  Hash,
  LayoutGrid,
  MoreHorizontal,
  Quote,
  Reply,
  RotateCcw,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  data,
  designsCacheStore,
  notify,
  openArtifact,
  pagesCacheStore,
  setOverlayOpen,
  setTopicFilter,
  stepIntoBranch,
  tagLedgerEntry,
} from "../../lib/app";
import { parseAudioDirectives } from "../../lib/audio-directive";
import { parseUserMessageParts } from "../../lib/composer-pills";
import { parseDesignDirectives } from "../../lib/design-directive";
import { splitRichEmbedSegments } from "../../lib/embed-segments";
import { hydrateMermaid, renderMarkdown, renderStreamingMarkdown } from "../../lib/markdown";
import { parseNextDirective } from "../../lib/next-directive";
import { parsePageDirectives } from "../../lib/page-directive";
import { type EmojiReactionItem, reactionTooltip } from "../../lib/reactions";
import { useStore } from "../../lib/store";
import { extractArtifacts, type ItemOf } from "../../lib/timeline";
import type { ToolCategory, ToolEntityLink, ToolEntityLookup } from "../../lib/tool-format";
import type { LedgerTag, Topic } from "../../lib/types";
import { parseVisualDirectives } from "../../lib/visual-directive";
import { AudioClipCard } from "../AudioClipCard";
import { DesignEmbedCard, HtmlEmbedCard, StreamingHtmlEmbedPlaceholder } from "../DesignEmbedCard";
import { NextCard } from "../NextCard";
import { CopyIconButton, useCopiedFeedback } from "../ui/copy-button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../ui/utils";
import { VisualMessageContext, VisualProofCard } from "../VisualProofCard";

export function focusComposerInput() {
  window.dispatchEvent(new Event("pitchfork:focus-composer"));
}

export function draftComposerText(text: string) {
  window.dispatchEvent(new CustomEvent("pitchfork:draft-composer", { detail: { text } }));
}

// ----- Stable WorkerCard expanded state (survives virtualized-row unmounts) ----------
// Lifted out of local useState so expanding a card stays open and rock-steady

export const UserMessageBody = memo(function UserMessageBody({
  text,
  onJumpQuote,
}: {
  text: string;
  onJumpQuote: (seq: number) => void;
}) {
  const parts = useMemo(() => parseUserMessageParts(text), [text]);
  if (parts.length === 1 && parts[0]?.type === "text") {
    return <>{text}</>;
  }
  return (
    <div className="flex flex-col gap-2">
      {parts.map((part) => {
        if (part.type === "quote") {
          return (
            <div key={part.key} className="pf-msg-quote" data-user-inline-quote="">
              <div className="pf-msg-quote-head">
                <Quote
                  className="mt-0.5 size-3 shrink-0 text-timeline-accent"
                  strokeWidth={2}
                  aria-hidden="true"
                />
                {part.seq !== undefined && (
                  <button
                    type="button"
                    className="pf-msg-quote-ref"
                    title={`Jump to message #${part.seq}`}
                    onClick={() => onJumpQuote(part.seq as number)}
                  >
                    #{part.seq}
                  </button>
                )}
                <span className="pf-msg-quote-text">&ldquo;{part.snippet}&rdquo;</span>
              </div>
              {part.emojiReaction && (
                <div className="text-[12.5px] font-medium leading-snug text-foreground">
                  {part.emojiReaction}
                </div>
              )}
            </div>
          );
        }
        if (part.type === "reaction") {
          return (
            <div key={part.key} className="pf-msg-reaction" data-user-inline-reaction="">
              {part.seq !== undefined && (
                <button
                  type="button"
                  className="pf-msg-quote-ref"
                  title={`Jump to message #${part.seq}`}
                  onClick={() => onJumpQuote(part.seq as number)}
                >
                  #{part.seq}
                </button>
              )}
              <span>{part.text}</span>
            </div>
          );
        }
        return (
          <div key={part.key} className="whitespace-pre-wrap break-words">
            {part.text}
          </div>
        );
      })}
    </div>
  );
});

export const AssistantMessageContent = memo(function AssistantMessageContent({
  item,
  inMain,
  timeText,
  showBtw = false,
  modelMeta,
  traceNode,
  onReply,
  onReact,
  reactions,
  onFork,
  topicMeta,
}: {
  item: ItemOf<"assistant">;
  inMain: boolean;
  timeText: string;
  showBtw?: boolean;
  modelMeta?: string;
  traceNode?: (open: boolean) => React.ReactNode;
  onReply?: () => void;
  onReact?: (reaction: EmojiReactionItem) => void;
  reactions?: readonly EmojiReactionItem[];
  onFork: () => void;
  topicMeta?: MessageTopicMetaConfig;
}) {
  const [traceOpen, setTraceOpen] = useState(false);
  const parsed = useMemo(() => parseNextDirective(item.text), [item.text]);
  const copyText = useMemo(() => {
    const withoutVisual = parseVisualDirectives(parsed.cleanMarkdown);
    const withoutMedia = parseAudioDirectives(withoutVisual.cleanMarkdown);
    const hadMediaDirective = withoutVisual.visuals.length > 0 || withoutMedia.audios.length > 0;
    return withoutMedia.cleanMarkdown || (hadMediaDirective ? "" : item.text);
  }, [parsed.cleanMarkdown, item.text]);
  const chipMarkdown = useMemo(
    () =>
      parseAudioDirectives(
        parseVisualDirectives(
          parseDesignDirectives(parsePageDirectives(parsed.cleanMarkdown).cleanMarkdown)
            .cleanMarkdown,
        ).cleanMarkdown,
      ).cleanMarkdown,
    [parsed.cleanMarkdown],
  );
  const visualMessageCtx = useMemo(
    () => ({
      ...(item.entryId ? { entryId: item.entryId } : {}),
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
    }),
    [item.entryId, item.seq],
  );
  const hasTrace = Boolean(traceNode && (item.toolCalls?.length || item.traceRef));
  return (
    <VisualMessageContext.Provider value={visualMessageCtx}>
      {hasTrace && traceOpen && traceNode ? traceNode(traceOpen) : null}
      {parsed.cleanMarkdown ? <MarkdownBody text={parsed.cleanMarkdown} /> : null}
      <ArtifactChips text={chipMarkdown} />
      {parsed.next && showBtw ? (
        <NextCard next={parsed.next} onDraft={draftComposerText} showBtw />
      ) : null}
      <MessageActions
        alignment="start"
        timeText={timeText}
        meta={modelMeta}
        copyText={copyText}
        seq={item.seq}
        onReply={onReply}
        onReact={onReact}
        reactions={reactions}
        onFork={onFork}
        hasTrace={hasTrace}
        traceOpen={traceOpen}
        onToggleTrace={hasTrace ? () => setTraceOpen((v) => !v) : undefined}
        topicMeta={topicMeta}
      />
      {void inMain}
    </VisualMessageContext.Provider>
  );
});

const MarkdownHtmlSegment = memo(function MarkdownHtmlSegment({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pagesById = useStore(pagesCacheStore, (s) => (text.includes("::page{") ? s.byId : null));
  const html = useMemo(() => {
    const options = pagesById
      ? { resolvePageTitle: (id: string) => pagesById[id]?.title }
      : undefined;
    return streaming ? renderStreamingMarkdown(text, options) : renderMarkdown(text, options);
  }, [text, streaming, pagesById]);
  const hasMermaid = !streaming && html.includes("md-mermaid");

  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMermaid || !html) return;
    void hydrateMermaid(el);
  }, [html, hasMermaid]);

  return (
    <div
      ref={ref}
      className="pf-prose bb-code-highlight"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized by DOMPurify in renderMarkdown
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

export const MarkdownBody = memo(function MarkdownBody({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const segments = useMemo(() => splitRichEmbedSegments(text, { streaming }), [text, streaming]);

  if (segments.length === 1 && segments[0]?.kind === "markdown") {
    return <MarkdownHtmlSegment text={segments[0].text} streaming={streaming} />;
  }

  return (
    <div className="flex flex-col gap-1.5">
      {segments.map((seg, idx) => {
        if (seg.kind === "markdown") {
          return (
            <MarkdownHtmlSegment
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered parsed message segments
              key={`md-${idx}`}
              text={seg.text}
              streaming={streaming}
            />
          );
        }
        if (seg.kind === "design") {
          return (
            <DesignEmbedCard
              // biome-ignore lint/suspicious/noArrayIndexKey: identical design directives may appear more than once
              key={`dsn-${seg.directive.id}-${seg.directive.screen ?? ""}-${idx}`}
              directive={seg.directive}
            />
          );
        }
        if (seg.kind === "visual") {
          return (
            <VisualProofCard
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered visual proof directives
              key={`vis-${seg.directive.mode}-${idx}`}
              directive={seg.directive}
            />
          );
        }
        if (seg.kind === "audio") {
          return (
            <AudioClipCard
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered audio clip directives
              key={`aud-${seg.directive.blob}-${idx}`}
              directive={seg.directive}
            />
          );
        }
        if (seg.kind === "html-embed-streaming") {
          return (
            <StreamingHtmlEmbedPlaceholder
              // biome-ignore lint/suspicious/noArrayIndexKey: trailing streaming placeholder
              key={`html-stream-${idx}`}
              lang={seg.lang}
            />
          );
        }
        return (
          <HtmlEmbedCard
            // biome-ignore lint/suspicious/noArrayIndexKey: ordered embedded html block
            key={`html-${idx}`}
            code={seg.code}
            lang={seg.lang}
          />
        );
      })}
    </div>
  );
});

const ArtifactChips = memo(function ArtifactChips({ text }: { text: string }) {
  const refs = useMemo(() => extractArtifacts(text), [text]);
  if (!refs.length) return null;
  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5">
      {refs.map((ref) => {
        const key = ref.kind === "wiki" ? ref.path : ref.id;
        const Icon = ref.kind === "page" ? FileText : ref.kind === "design" ? LayoutGrid : BookOpen;
        const label = ref.kind === "wiki" ? ref.path : ref.id;
        return (
          <button
            key={key}
            type="button"
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border-seam bg-surface-raised px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-state-hover hover:text-foreground"
            onClick={() => openArtifact(ref.kind, key)}
            title={`Open ${ref.kind} in Workbench`}
          >
            <Icon className="size-3.5 shrink-0 text-timeline-accent" strokeWidth={1.65} />
            <span className="font-mono text-[11.5px]">{label}</span>
          </button>
        );
      })}
    </div>
  );
});

export const ConcurrentReplyAnchor = memo(function ConcurrentReplyAnchor({
  replyToSeq,
  snippet,
  live = false,
  onJumpTarget,
}: {
  replyToSeq?: number;
  snippet?: string;
  live?: boolean;
  onJumpTarget?: (seq: number) => void;
}) {
  const clickable = replyToSeq !== undefined && Boolean(onJumpTarget);
  const content = (
    <>
      <span className="shrink-0 font-mono text-[11px] text-subtle-foreground" aria-hidden="true">
        ↳
      </span>
      {replyToSeq !== undefined && (
        <span className="shrink-0 font-mono text-[10.5px] text-subtle-foreground">
          #{replyToSeq}
        </span>
      )}
      {snippet ? (
        <span className="min-w-0 truncate italic text-muted-foreground">
          &ldquo;{snippet}&rdquo;
        </span>
      ) : replyToSeq === undefined ? (
        <span className="text-subtle-foreground">
          {live ? "concurrent reply" : "earlier message"}
        </span>
      ) : null}
      {live && <span className="shrink-0 text-[10.5px] text-subtle-foreground">· live</span>}
    </>
  );

  if (!clickable) {
    return (
      <div
        data-concurrent-anchor=""
        className="mb-1.5 inline-flex max-w-[74%] items-center gap-1.5 rounded-md bg-surface-recessed/75 px-2.5 py-1 text-left text-[11.5px] leading-snug text-muted-foreground"
      >
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-concurrent-anchor=""
      className="mb-1.5 inline-flex max-w-[74%] cursor-pointer items-center gap-1.5 rounded-md bg-surface-recessed/75 px-2.5 py-1 text-left text-[11.5px] leading-snug text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
      onClick={() => onJumpTarget?.(replyToSeq)}
      title={`Jump to message #${replyToSeq}`}
      aria-label={
        snippet ? `Jump to message #${replyToSeq}: ${snippet}` : `Jump to message #${replyToSeq}`
      }
    >
      {content}
    </button>
  );
});

export const QuotedTether = memo(function QuotedTether({
  replyToSeq,
  preview,
  alignment,
  onJumpTarget,
}: {
  replyToSeq?: number;
  preview: string;
  alignment: "start" | "end";
  onJumpTarget: (seq: number) => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        "mb-1.5 flex max-w-[74%] cursor-pointer items-center gap-1.5 rounded-md bg-surface-recessed/75 px-2.5 py-1 text-left text-[11.5px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground",
        alignment === "end" ? "self-end" : "self-start",
      )}
      onClick={() => {
        if (replyToSeq !== undefined) onJumpTarget(replyToSeq);
      }}
      title={replyToSeq !== undefined ? `Jump to message #${replyToSeq}` : "Quoted context"}
    >
      <Reply className="size-3 shrink-0 text-subtle-foreground" strokeWidth={1.75} />
      {replyToSeq !== undefined && (
        <span className="shrink-0 font-mono text-[10.5px] text-subtle-foreground">
          #{replyToSeq}
        </span>
      )}
      <span className="truncate pr-1 italic">&ldquo;{preview}&rdquo;</span>
    </button>
  );
});

export interface MessageTopicMetaConfig {
  seq?: number;
  topicId?: string;
  topicTitle?: string;
  topicFilter: string | null;
  tag?: LedgerTag;
  topics: readonly Topic[];
}

export function getMessageTopicMetaFlags(
  topicMeta?: Pick<MessageTopicMetaConfig, "seq" | "topicId" | "topicTitle" | "tag">,
) {
  const hasSeq = topicMeta?.seq !== undefined;
  const showTag = Boolean(topicMeta?.topicId && topicMeta?.topicTitle);
  const showAutoFork = Boolean(
    hasSeq && topicMeta?.tag && !topicMeta.tag.undone && topicMeta.tag.routing === "auto_fork",
  );
  const showQueued = Boolean(
    hasSeq && topicMeta?.tag && !topicMeta.tag.undone && topicMeta.tag.routing === "capture_queued",
  );
  return {
    showTag,
    showAutoFork,
    showQueued,
    hasVisible: showTag || showAutoFork || showQueued,
  };
}

export function hasVisibleMessageTopicMeta(
  topicMeta?: Pick<MessageTopicMetaConfig, "seq" | "topicId" | "topicTitle" | "tag">,
): boolean {
  return getMessageTopicMetaFlags(topicMeta).hasVisible;
}

const MessageTopicMenuPopover = memo(function MessageTopicMenuPopover({
  seq,
  topicId,
  topics,
  alignment,
  inline = false,
  onOpenChange,
}: {
  seq: number;
  topicId: string;
  topics: readonly Topic[];
  alignment: "start" | "end";
  /** When inside MessageActions controlsCluster, parent manages opacity reveal. */
  inline?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    onOpenChange?.(menuOpen);
  }, [menuOpen, onOpenChange]);

  useEffect(() => {
    if (!menuOpen) return;
    setOverlayOpen(`topic-menu-${seq}`, true);
    return () => setOverlayOpen(`topic-menu-${seq}`, false);
  }, [menuOpen, seq]);

  return (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-topic-menu-trigger=""
          className={cn(
            "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            inline
              ? "data-[state=open]:bg-state-active data-[state=open]:text-foreground"
              : "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100",
          )}
          title="Reassign topic or undo tag"
          aria-label="Reassign topic or undo tag"
        >
          <MoreHorizontal className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="bottom" align={alignment} className="w-52 p-1">
        <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">
          Assign Topic (#{seq})
        </div>
        {topics.map((t) => (
          <button
            key={t.id}
            type="button"
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
              t.id === topicId && "bg-state-active font-medium text-foreground",
            )}
            onClick={() => {
              setMenuOpen(false);
              void tagLedgerEntry(seq, { topicId: t.id, undone: false });
              notify(`Tagged #${seq} → ${t.title}`);
            }}
          >
            <span
              className="shrink-0 font-mono text-[11px] text-subtle-foreground"
              aria-hidden="true"
            >
              #
            </span>
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
            {t.id === topicId && <Check className="size-3 shrink-0" />}
          </button>
        ))}
        <div className="my-1 h-px bg-border-seam" />
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          onClick={() => {
            setMenuOpen(false);
            void tagLedgerEntry(seq, { topicId: null, undone: true });
            notify(`Cleared tag on #${seq}`);
          }}
        >
          <RotateCcw className="size-3 shrink-0" />
          <span>Undo / clear tag</span>
        </button>
      </PopoverContent>
    </Popover>
  );
});

export const MessageTopicMeta = memo(function MessageTopicMeta({
  seq,
  topicId,
  topicTitle,
  topicFilter,
  tag,
  topics,
  alignment,
  inline = false,
  onMenuOpenChange,
}: MessageTopicMetaConfig & {
  alignment: "start" | "end";
  /** Render inline inside the bottom metadata row next to the timestamp. */
  inline?: boolean;
  /** Notify parent footer when the reassign popover opens/closes so the trigger stays visible. */
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const { showTag, showAutoFork, showQueued, hasVisible } = getMessageTopicMetaFlags({
    seq,
    topicId,
    topicTitle,
    tag,
  });
  if (!hasVisible) return null;

  const activeZoom = Boolean(topicId && topicFilter === topicId);

  return (
    <div
      data-message-topic-meta=""
      className={cn(
        "flex min-w-0 max-w-full flex-wrap items-center gap-1.5",
        inline ? "inline-flex" : "mb-1",
        alignment === "end" ? "justify-end" : "justify-start",
      )}
    >
      {showTag && topicId && topicTitle && (
        <div className="inline-flex min-w-0 max-w-full items-center rounded-md">
          <button
            type="button"
            className={cn(
              "inline-flex h-5 min-w-0 max-w-full cursor-pointer items-center gap-0.5 rounded px-1 text-[11px] leading-none transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              activeZoom ? "bg-state-active font-medium text-foreground" : "text-subtle-foreground",
            )}
            onClick={() => setTopicFilter(activeZoom ? null : topicId)}
            title={activeZoom ? "Exit Topic scope" : `Filter to Topic: ${topicTitle}`}
          >
            <span className="shrink-0 font-mono text-[10.5px]" aria-hidden="true">
              #
            </span>
            <span className="max-w-[160px] truncate">{topicTitle}</span>
          </button>
          {!inline && seq !== undefined && (
            <MessageTopicMenuPopover
              seq={seq}
              topicId={topicId}
              topics={topics}
              alignment={alignment}
              onOpenChange={onMenuOpenChange}
            />
          )}
        </div>
      )}

      {showAutoFork && seq !== undefined && (
        <span className="inline-flex h-5 max-w-full items-center gap-1 rounded-md border border-border-seam bg-surface-recessed px-2 text-[11px] text-muted-foreground">
          <GitBranch className="size-3 shrink-0 text-timeline-accent" />
          <span className="min-w-0 truncate">Forked → {topicTitle || "Worker"}</span>
          <span className="shrink-0 text-subtle-foreground" aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            className="shrink-0 cursor-pointer font-medium text-foreground hover:underline"
            onClick={() => {
              void tagLedgerEntry(seq, { undone: true, moveToMain: true });
              notify(`Undid auto-fork on #${seq}`);
            }}
          >
            Undo
          </button>
        </span>
      )}

      {showQueued && seq !== undefined && (
        <span className="inline-flex h-5 max-w-full items-center gap-1 rounded-md border border-border-seam bg-surface-recessed px-2 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">Queued{topicTitle ? ` under ${topicTitle}` : ""}</span>
          <span className="shrink-0 text-subtle-foreground" aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            className="shrink-0 cursor-pointer font-medium text-foreground hover:underline"
            onClick={() => {
              void tagLedgerEntry(seq, { undone: true });
              notify(`Dismissed queued capture on #${seq}`);
            }}
          >
            Dismiss
          </button>
        </span>
      )}
    </div>
  );
});

export const TOOL_CATEGORY_ICONS: Record<ToolCategory, typeof Wrench> = {
  read: FileText,
  edit: FileDiff,
  shell: Terminal,
  worker: Cpu,
  wiki: BookOpen,
  page: FileText,
  design: LayoutGrid,
  search: Search,
  topic: Hash,
  tool: Wrench,
};

export function openToolEntityLink(link: ToolEntityLink, title?: string): void {
  switch (link.kind) {
    case "thread":
      stepIntoBranch(link.id);
      break;
    case "page":
      openArtifact("page", link.id, title);
      break;
    case "design":
      openArtifact("design", link.id, title);
      break;
    case "topic":
      setTopicFilter(link.id);
      break;
  }
}

export function toolEntityLinkTitle(link: ToolEntityLink, subject?: string): string {
  switch (link.kind) {
    case "thread":
      return subject ? `Open worker: ${subject}` : "Open worker";
    case "page":
      return subject ? `Open page: ${subject}` : "Open page";
    case "design":
      return subject ? `Open design: ${subject}` : "Open design";
    case "topic":
      return subject ? `Filter to topic: ${subject}` : "Filter to topic";
  }
}

export function useToolEntityLookup(): ToolEntityLookup {
  const threads = useStore(data, (s) => s.threads);
  const topics = useStore(data, (s) => s.topics);
  const pages = useStore(pagesCacheStore, (s) => s.byId);
  const designs = useStore(designsCacheStore, (s) => s.byId);
  return useMemo(() => ({ threads, topics, pages, designs }), [threads, topics, pages, designs]);
}

export function MessageActions({
  alignment,
  timeText,
  meta,
  copyText,
  onFork,
  onReply,
  onReact,
  reactions,
  seq,
  hasTrace = false,
  traceOpen = false,
  onToggleTrace,
  topicMeta,
}: {
  alignment: "start" | "end";
  timeText: string;
  meta?: string;
  copyText: string;
  onFork: () => void;
  onReply?: () => void;
  onReact?: (reaction: EmojiReactionItem) => void;
  reactions?: readonly EmojiReactionItem[];
  seq?: number;
  hasTrace?: boolean;
  traceOpen?: boolean;
  onToggleTrace?: () => void;
  topicMeta?: MessageTopicMetaConfig;
}) {
  const { copied, markCopied } = useCopiedFeedback();
  const [topicMenuOpen, setTopicMenuOpen] = useState(false);
  const showReactions = Boolean(onReact && reactions && reactions.length > 0);
  const topicFlags = getMessageTopicMetaFlags(topicMeta);
  const hasTopicMeta = topicFlags.hasVisible;
  const keepRowVisible = hasTopicMeta || topicMenuOpen;
  const topicMenuButton =
    topicFlags.showTag && topicMeta?.topicId && topicMeta.seq !== undefined ? (
      <MessageTopicMenuPopover
        seq={topicMeta.seq}
        topicId={topicMeta.topicId}
        topics={topicMeta.topics}
        alignment={alignment}
        inline
        onOpenChange={setTopicMenuOpen}
      />
    ) : null;

  const metaCluster = (
    <div
      data-message-meta=""
      className={cn(
        "inline-flex min-w-0 max-w-full flex-wrap items-center gap-1",
        alignment === "end" ? "justify-end" : "justify-start",
      )}
    >
      <time className="shrink-0 tabular-nums">{timeText}</time>
      {meta && <span className="shrink-0">{meta}</span>}
      {seq !== undefined && alignment === "end" && (
        <>
          <span className="select-none text-subtle-foreground" aria-hidden="true">
            ·
          </span>
          <span className="shrink-0 tabular-nums">#{seq}</span>
        </>
      )}
      {hasTopicMeta && topicMeta && (
        <>
          <span
            className={cn("select-none text-subtle-foreground", topicFlags.showTag && "-mr-1")}
            aria-hidden="true"
          >
            ·
          </span>
          <MessageTopicMeta {...topicMeta} alignment={alignment} inline />
        </>
      )}
    </div>
  );

  const controlsCluster = (
    <div
      data-message-controls=""
      className={cn(
        "inline-flex shrink-0 items-center gap-1 transition-opacity",
        topicMenuOpen
          ? "opacity-100"
          : hasTopicMeta
            ? "opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100"
            : undefined,
      )}
    >
      {alignment === "start" && topicMenuButton}
      {showReactions && (
        <fieldset
          className="m-0 inline-flex min-w-0 items-center gap-0.5 border-0 p-0"
          aria-label="Quick emoji responses"
          data-message-reactions=""
        >
          {reactions!.map((item) => {
            const tooltip = reactionTooltip(
              item,
              seq !== undefined ? `reply to #${seq}` : "insert reaction pill",
            );
            return (
              <button
                key={item.key}
                type="button"
                data-message-reaction={item.emoji}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-[12.5px] leading-none transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                title={tooltip}
                aria-label={tooltip}
                onClick={() => onReact?.(item)}
              >
                <span aria-hidden="true">{item.emoji}</span>
              </button>
            );
          })}
          <span className="mx-1 h-3.5 w-px bg-border-seam" aria-hidden="true" />
        </fieldset>
      )}
      {onReply && (
        <button
          type="button"
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          title="Quote message into composer"
          aria-label="Reply to message"
          onClick={onReply}
        >
          <Reply className="size-3" />
        </button>
      )}
      <CopyIconButton
        copied={copied}
        label="Copy message"
        onCopy={() => {
          void navigator.clipboard?.writeText(copyText);
          markCopied();
          notify("Copied to clipboard");
        }}
      />
      <button
        type="button"
        className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        title="Fork Branch from here"
        aria-label="Fork Branch"
        onClick={onFork}
      >
        <GitBranch className="size-3" />
      </button>
      {hasTrace && onToggleTrace && (
        <button
          type="button"
          data-toggle-tool-trace=""
          aria-expanded={traceOpen}
          className={cn(
            "inline-flex size-5 cursor-pointer items-center justify-center rounded transition-colors hover:bg-state-hover hover:text-foreground",
            traceOpen ? "bg-state-active text-foreground" : "text-muted-foreground",
          )}
          title={traceOpen ? "Hide tool activity" : "Show tool activity"}
          aria-label={traceOpen ? "Hide tool activity" : "Show tool activity"}
          onClick={onToggleTrace}
        >
          <Wrench className="size-3" />
        </button>
      )}
      {alignment === "end" && topicMenuButton}
    </div>
  );

  return (
    <div
      data-message-actions=""
      data-has-topic-meta={hasTopicMeta ? "1" : undefined}
      className={cn(
        "mt-1 flex min-h-6 max-w-full items-center gap-x-2 gap-y-1 text-[11px] text-subtle-foreground",
        alignment === "end" ? "flex-wrap-reverse justify-end pr-1" : "flex-wrap justify-start",
        keepRowVisible
          ? "opacity-100 transition-opacity"
          : "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100",
      )}
    >
      {alignment === "end" ? (
        <>
          {controlsCluster}
          {metaCluster}
        </>
      ) : (
        <>
          {metaCluster}
          {controlsCluster}
        </>
      )}
    </div>
  );
}
