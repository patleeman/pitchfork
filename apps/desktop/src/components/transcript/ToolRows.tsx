import { ChevronRight, Sparkles, Wrench } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { api } from "../../lib/app";
import type { ItemOf, LedgerToolCall } from "../../lib/timeline";
import {
  formatToolCallDisplay,
  summarizeToolRun,
  type ToolEntityLink,
} from "../../lib/tool-format";
import { ActivityMotion } from "../ui/activity-motion";
import { CadenceDisclosureRow } from "../ui/activity-row";
import { cn } from "../ui/utils";
import {
  openToolEntityLink,
  TOOL_CATEGORY_ICONS,
  toolEntityLinkTitle,
  useToolEntityLookup,
} from "./shared";

export const ToolCallDetailBlock = memo(function ToolCallDetailBlock({
  toolName,
  input,
  output,
}: {
  toolName: string;
  input: unknown;
  output?: string;
}) {
  const formattedInput = useMemo(() => {
    if (input === undefined) return "";
    if (typeof input === "string") return input;
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }, [input]);
  const hasOutput = Boolean(output && output.trim().length > 0);

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="max-h-72 overflow-y-auto px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground/80">
        <div className="font-semibold text-foreground">{toolName}</div>
        {formattedInput ? (
          <pre className="mt-1 whitespace-pre-wrap break-words text-[11.5px] text-muted-foreground">
            {formattedInput}
          </pre>
        ) : null}
        {hasOutput ? (
          <div className="mt-2 border-t border-border-seam pt-2">
            <pre className="m-0 overflow-x-auto whitespace-pre text-[11.5px] text-foreground/85">
              {output}
            </pre>
          </div>
        ) : null}
      </div>
    </div>
  );
});

export const ThinkingRow = memo(function ThinkingRow({
  text,
  live,
}: {
  text: string;
  live?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(live));
  const firstLine = useMemo(() => {
    const trimmed = text.trim();
    if (!trimmed) return live ? "Thinking…" : "Thought";
    const line = trimmed.split("\n")[0]?.trim() ?? "";
    return line.length > 72 ? `${line.slice(0, 72)}…` : line;
  }, [text, live]);

  return (
    <CadenceDisclosureRow
      expanded={open}
      onToggle={() => setOpen((o) => !o)}
      active={Boolean(live)}
      tone="summary"
      leadingIcon={<Sparkles className="size-3.5" strokeWidth={1.65} />}
      summary={
        <span className="truncate">
          <span className="font-medium">{live ? "Thinking" : "Thought"}</span>
          {firstLine && firstLine !== "Thinking…" && firstLine !== "Thought" ? (
            <span className="ml-1.5 text-subtle-foreground">{firstLine}</span>
          ) : null}
        </span>
      }
    >
      <div className="rounded-lg border border-border-seam bg-surface-raised px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {text}
      </div>
    </CadenceDisclosureRow>
  );
});

export const ToolRow = memo(function ToolRow({ item }: { item: ItemOf<"tool"> }) {
  const [open, setOpen] = useState(false);
  const lookup = useToolEntityLookup();
  const isRunning = item.status === "pending";
  const isError = item.status === "error";
  const hasDetail = item.input !== undefined || Boolean(item.output);
  const display = useMemo(
    () =>
      formatToolCallDisplay(
        {
          name: item.tool,
          summary: item.summary,
          input: item.input,
          output: item.output,
          status: item.status,
        },
        lookup,
      ),
    [item.tool, item.summary, item.input, item.output, item.status, lookup],
  );
  const Icon = TOOL_CATEGORY_ICONS[display.category];
  const showFailedBadge = isError && !(display.detail && /\b(fail|error)\b/i.test(display.detail));

  if (display.link) {
    const link = display.link;
    return (
      <div data-item-key={item.key} className="w-full rounded-md">
        <div
          className={cn(
            "group/toggle flex w-full max-w-full items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-xs leading-5",
            isError ? "text-destructive-text" : open ? "text-foreground" : "text-subtle-foreground",
          )}
        >
          <span
            className={cn(
              "inline-flex size-3.5 shrink-0 items-center justify-center",
              isError
                ? "text-destructive-text"
                : isRunning
                  ? "text-foreground"
                  : "text-subtle-foreground",
            )}
          >
            <Icon className="size-3.5" strokeWidth={1.65} />
          </span>
          {hasDetail ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
              className="shrink-0 cursor-pointer text-left text-xs text-subtle-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {isRunning ? (
                <ActivityMotion motion="shine" active>
                  {display.verb}
                </ActivityMotion>
              ) : (
                display.verb
              )}
            </button>
          ) : (
            <span className="shrink-0 text-xs text-subtle-foreground">{display.verb}</span>
          )}
          {display.subject ? (
            <button
              type="button"
              onClick={() => openToolEntityLink(link, display.subject)}
              title={toolEntityLinkTitle(link, display.subject)}
              className="min-w-0 cursor-pointer truncate text-left text-xs font-medium text-foreground/90 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {display.subject}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => openToolEntityLink(link)}
              title={toolEntityLinkTitle(link)}
              className="shrink-0 cursor-pointer text-xs text-sem-info hover:underline"
            >
              Open
            </button>
          )}
          {display.detail ? (
            <span
              className={cn(
                "min-w-0 truncate text-xs",
                isError ? "text-destructive-text/90" : "text-subtle-foreground/85",
              )}
            >
              {display.detail}
            </span>
          ) : null}
          {showFailedBadge ? (
            <span className="shrink-0 font-mono text-[11px] text-destructive-text">failed</span>
          ) : isRunning ? (
            <span className="shrink-0 font-mono text-[11px] text-subtle-foreground">running</span>
          ) : null}
          {hasDetail ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? "Collapse tool details" : "Expand tool details"}
              onClick={() => setOpen((o) => !o)}
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground/70 transition-colors hover:text-foreground"
            >
              <ChevronRight
                className={cn(
                  "size-3 transition-transform duration-200 ease-out",
                  open && "rotate-90",
                )}
              />
            </button>
          ) : null}
        </div>
        {hasDetail ? (
          <div
            aria-hidden={!open}
            className={cn(
              "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
              open
                ? "pointer-events-auto grid-rows-[1fr] opacity-100"
                : "pointer-events-none grid-rows-[0fr] opacity-0",
            )}
          >
            <div className="overflow-hidden">
              {open ? (
                <div className="px-2 pt-1 pb-1.5">
                  <ToolCallDetailBlock
                    toolName={item.tool}
                    input={item.input}
                    output={item.output}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div data-item-key={item.key}>
      <CadenceDisclosureRow
        expanded={open}
        onToggle={hasDetail ? () => setOpen((o) => !o) : undefined}
        active={isRunning}
        tone={isError ? "destructive" : "default"}
        leadingIcon={<Icon className="size-3.5" strokeWidth={1.65} />}
        summary={
          <>
            <span className="shrink-0 text-xs text-subtle-foreground">{display.verb}</span>
            {display.subject ? (
              <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
                {display.subject}
              </span>
            ) : null}
            {display.detail ? (
              <span
                className={cn(
                  "min-w-0 truncate text-xs",
                  isError ? "text-destructive-text/90" : "text-subtle-foreground/85",
                )}
              >
                {display.detail}
              </span>
            ) : null}
          </>
        }
        trailing={
          showFailedBadge ? (
            <span className="font-mono text-[11px] text-destructive-text">failed</span>
          ) : isRunning ? (
            <span className="font-mono text-[11px] text-subtle-foreground">running</span>
          ) : null
        }
      >
        {hasDetail ? (
          <ToolCallDetailBlock toolName={item.tool} input={item.input} output={item.output} />
        ) : null}
      </CadenceDisclosureRow>
    </div>
  );
});

export const ToolGroupRow = memo(function ToolGroupRow({
  tools,
}: {
  tools: readonly ItemOf<"tool">[];
}) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => {
    const times = tools.map((t) => Date.parse(t.at)).filter((t) => Number.isFinite(t));
    const durationMs = times.length > 1 ? Math.max(...times) - Math.min(...times) : undefined;
    return summarizeToolRun(
      tools.map((t) => ({ tool: t.tool, ok: t.status !== "error" })),
      durationMs,
    );
  }, [tools]);

  return (
    <CadenceDisclosureRow
      expanded={open}
      onToggle={() => setOpen((o) => !o)}
      tone="summary"
      leadingIcon={<Wrench className="size-3.5" strokeWidth={1.65} />}
      summary={<span className="min-w-0 truncate text-xs font-medium">{summary}</span>}
    >
      <div className="flex flex-col gap-0.5 border-l border-border-seam pl-2">
        {tools.map((tool) => (
          <ToolRow key={tool.key} item={tool} />
        ))}
      </div>
    </CadenceDisclosureRow>
  );
});

/**
 * Dimmed single-line collapsed tool tombstone for finished assistant replies:
 * `› Read 4 files, ran 1 command · 1.8s`. Expanding lazy-loads the full trace
 * from `GET /api/v1/ledger/:seq/trace` when the entry only carries a traceRef.
 */
const ToolTombstoneList = memo(function ToolTombstoneList({
  tools,
  loading,
  failed,
}: {
  tools: readonly LedgerToolCall[];
  loading: boolean;
  failed: boolean;
}) {
  const lookup = useToolEntityLookup();

  return (
    <div className="mt-1 flex flex-col gap-1 border-l border-border-seam pl-3">
      {loading && <div className="text-[11px] text-subtle-foreground">Loading tool trace…</div>}
      {failed && !loading && (
        <div className="text-[11px] text-subtle-foreground">Trace unavailable</div>
      )}
      {!loading &&
        tools.map((tool, idx) => {
          const display = formatToolCallDisplay(
            {
              name: tool.name,
              label: tool.label,
              summary: tool.summary,
              ok: tool.ok,
              durationMs: tool.durationMs,
            },
            lookup,
          );
          const Icon = TOOL_CATEGORY_ICONS[display.category];
          const showFailedBadge =
            display.failed && !(display.detail && /\b(fail|error)\b/i.test(display.detail));
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: trace tools carry no stable id
              key={`${idx}:${tool.name}`}
              className="flex min-w-0 items-center gap-1.5 py-0.5 text-[11.5px] leading-4 text-subtle-foreground"
            >
              <Icon
                className={cn(
                  "size-3 shrink-0",
                  display.failed ? "text-destructive-text/90" : "text-subtle-foreground/80",
                )}
                strokeWidth={1.65}
              />
              {!display.subject && display.link ? (
                <button
                  type="button"
                  onClick={() => openToolEntityLink(display.link as ToolEntityLink)}
                  title={toolEntityLinkTitle(display.link)}
                  className="shrink-0 cursor-pointer text-left text-subtle-foreground transition-colors hover:text-foreground hover:underline"
                >
                  {display.verb}
                </button>
              ) : (
                <span className="shrink-0 text-subtle-foreground">{display.verb}</span>
              )}
              {display.subject ? (
                display.link ? (
                  <button
                    type="button"
                    onClick={() =>
                      openToolEntityLink(display.link as ToolEntityLink, display.subject)
                    }
                    title={toolEntityLinkTitle(display.link, display.subject)}
                    className="min-w-0 cursor-pointer truncate text-left font-medium text-foreground/90 transition-colors hover:text-foreground hover:underline"
                  >
                    {display.subject}
                  </button>
                ) : (
                  <span className="min-w-0 truncate font-medium text-foreground/85">
                    {display.subject}
                  </span>
                )
              ) : null}
              {display.detail ? (
                <span
                  className={cn(
                    "min-w-0 truncate",
                    display.failed ? "text-destructive-text/90" : "text-subtle-foreground/85",
                  )}
                >
                  {display.detail}
                </span>
              ) : null}
              {showFailedBadge && <span className="shrink-0 text-destructive-text">failed</span>}
            </div>
          );
        })}
    </div>
  );
});

export const ToolTombstone = memo(function ToolTombstone({
  seq,
  toolCalls,
  traceRef,
}: {
  seq: number;
  toolCalls?: readonly LedgerToolCall[];
  traceRef?: string;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<readonly LedgerToolCall[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const tools = toolCalls ?? loaded ?? [];
  const summary = useMemo(
    () => (tools.length > 0 ? summarizeToolRun(tools) : "Ran tools"),
    [tools],
  );

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !toolCalls && !loaded && !loading && !failed) {
      setLoading(true);
      api()
        .get<{ tools?: readonly LedgerToolCall[] }>(`/api/v1/ledger/${seq}/trace`)
        .then((res) => setLoaded(res.tools ?? []))
        .catch(() => setFailed(true))
        .finally(() => setLoading(false));
    }
  };

  return (
    <div className="mb-1.5">
      <button
        type="button"
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[11.5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-muted-foreground"
        onClick={toggle}
        title={open ? "Collapse tool activity" : "Expand tools"}
      >
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="truncate">{summary}</span>
      </button>
      {open && <ToolTombstoneList tools={tools} loading={loading} failed={failed} />}
    </div>
  );
});
