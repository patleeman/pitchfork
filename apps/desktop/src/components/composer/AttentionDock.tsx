import { ChevronDown, ChevronLeft, ChevronRight, MessageSquare } from "lucide-react";
import { memo, useEffect, useState } from "react";
import {
  attentionKindLabel,
  canAck,
  canCancel,
  pruneSecretDrafts,
  resolveActiveAttentionIndex,
  sortAttentionItems,
} from "../../lib/attention";
import type { AttentionItem } from "../../lib/types";
import { StatusDot } from "../../ui/primitives";
import { cn } from "../ui/utils";

export interface AttentionDockCallbacks {
  onAnswer: (id: string, body: { optionId?: string; text?: string }) => Promise<boolean> | boolean;
  onApprove: (
    id: string,
    decision: "allow" | "allow_session" | "deny",
  ) => Promise<boolean> | boolean;
  onAck: (id: string) => Promise<boolean> | boolean;
  onCancel: (id: string) => Promise<boolean> | boolean;
  onAction: (id: string) => Promise<boolean> | boolean;
  onSecret: (id: string, value: string) => Promise<boolean> | boolean;
  onDiscuss: (item: AttentionItem) => void;
  onJump?: (item: AttentionItem) => void;
}

export interface AttentionDockProps extends AttentionDockCallbacks {
  items: readonly AttentionItem[];
  /** Hides the Discuss button when no free-text composer is available (e.g. read-only tour mode). */
  hideDiscuss?: boolean;
}

const PRIMARY_BTN =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-foreground bg-foreground px-2.5 text-xs font-medium whitespace-nowrap text-background transition-colors hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const SECONDARY_BTN =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border border-border bg-background/60 px-2.5 text-xs font-medium whitespace-nowrap text-foreground transition-colors hover:bg-state-hover disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const MUTED_BTN =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border border-border bg-background/40 px-2.5 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const QUIET_BTN =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-hairline px-2.5 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** One calm above-composer queue. Hidden at zero; never clears on scroll. */
export const AttentionDock = memo(function AttentionDock({
  items: rawItems,
  hideDiscuss = false,
  ...cb
}: AttentionDockProps) {
  const items = sortAttentionItems(rawItems);
  // Track the active card by stable item.id — never by array index — so queue reorders
  // or new urgent arrivals never shift focus onto a different request mid-typing.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  // Secret drafts keyed by stable item.id — never by array index, never in global store.
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});

  // Prune any secret drafts whose item is no longer open.
  const openIdsKey = items.map((i) => i.id).join("\0");
  useEffect(() => {
    const openSet = new Set(openIdsKey ? openIdsKey.split("\0") : []);
    setSecretDrafts((prev) => {
      const pruned = pruneSecretDrafts(prev, openSet);
      return pruned.changed ? pruned.next : prev;
    });
  }, [openIdsKey]);

  if (items.length === 0) return null;

  const activeIdx = resolveActiveAttentionIndex(items, activeId);
  const current = items[activeIdx]!;

  const step = (dir: 1 | -1) => {
    const nextIdx = (activeIdx + dir + items.length) % items.length;
    const nextItem = items[nextIdx];
    if (nextItem) setActiveId(nextItem.id);
  };
  const run = async (id: string, fn: () => Promise<boolean> | boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    try {
      await fn();
    } finally {
      setBusyIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const clearSecretDraft = (targetId: string) => {
    setSecretDrafts((d) => {
      if (!(targetId in d)) return d;
      const next = { ...d };
      delete next[targetId];
      return next;
    });
  };
  const submitSecret = async () => {
    const targetId = current.id;
    const value = secretDrafts[targetId] ?? "";
    if (!value) return;
    // Clear the secret draft synchronously before awaiting so it is never held in memory
    // while the network request is in flight.
    clearSecretDraft(targetId);
    await run(targetId, () => cb.onSecret(targetId, value));
  };
  const cancelSecret = async () => {
    const targetId = current.id;
    // Clear any in-progress secret draft synchronously before cancelling.
    clearSecretDraft(targetId);
    await run(targetId, () => cb.onCancel(targetId));
  };

  return (
    <section
      aria-label="Attention dock"
      data-attention-dock="true"
      data-active-attention-id={current.id}
      className="mb-1.5 rounded-xl border border-border-seam bg-surface-recessed/70 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 text-[11.5px] font-medium text-muted-foreground tabular-nums">
          {activeIdx + 1} of {items.length} waiting on you
        </span>
        <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5 text-[11px] text-subtle-foreground">
          <span>{attentionKindLabel(current.kind)}</span>
          {current.urgent && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-medium text-[var(--sem-danger)]">
                <StatusDot tone="danger" />
                Urgent
              </span>
            </>
          )}
        </span>
        {items.length > 1 && (
          <span className="inline-flex shrink-0 items-center">
            <button
              type="button"
              aria-label="Previous item"
              onClick={() => step(-1)}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <ChevronLeft className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="Next item"
              onClick={() => step(1)}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <ChevronRight className="size-3.5" />
            </button>
          </span>
        )}
        {items.length > 1 && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] whitespace-nowrap text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {expanded ? "Collapse" : "Expand"}{" "}
            <ChevronDown
              className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
            />
          </button>
        )}
      </div>

      {expanded && (
        <ul className="mt-2 flex flex-col gap-1">
          {items.map((item) => (
            <li key={item.id} className="min-w-0">
              <button
                type="button"
                onClick={() => {
                  setActiveId(item.id);
                  setExpanded(false);
                }}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors",
                  item.id === current.id
                    ? "border-border bg-background/70 text-foreground"
                    : "border-border-hairline text-muted-foreground hover:bg-state-hover hover:text-foreground",
                )}
              >
                {item.urgent && <StatusDot tone="danger" />}
                <span className="shrink-0 font-medium">{attentionKindLabel(item.kind)}</span>
                <span className="shrink-0 text-subtle-foreground" aria-hidden="true">
                  ·
                </span>
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-1.5 flex min-w-0 flex-col gap-1.5">
        <button
          type="button"
          onClick={() => cb.onJump?.(current)}
          className="min-w-0 cursor-pointer text-left text-[13px] font-medium leading-snug text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="line-clamp-2 break-words">{current.title}</span>
        </button>
        {current.body && (
          <p className="m-0 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {current.body}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {current.kind === "decision" &&
            current.options?.map((opt, optIdx) => (
              <button
                key={`${current.id}:${opt.id}`}
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() =>
                  void run(current.id, () => cb.onAnswer(current.id, { optionId: opt.id }))
                }
                className={optIdx === 0 && !current.action ? PRIMARY_BTN : SECONDARY_BTN}
              >
                {opt.label}
              </button>
            ))}
          {current.kind === "approval" && (
            <>
              <button
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() => void run(current.id, () => cb.onApprove(current.id, "allow"))}
                className={PRIMARY_BTN}
              >
                Approve
              </button>
              <button
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() =>
                  void run(current.id, () => cb.onApprove(current.id, "allow_session"))
                }
                className={MUTED_BTN}
              >
                Session
              </button>
              <button
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() => void run(current.id, () => cb.onApprove(current.id, "deny"))}
                className={MUTED_BTN}
              >
                Deny
              </button>
            </>
          )}
          {current.kind === "secret" && (
            <form
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                void submitSecret();
              }}
            >
              <label className="sr-only" htmlFor={`secret-input-${current.id}`}>
                Secret value for {current.secretMeta?.name ?? "secret"}
              </label>
              <input
                id={`secret-input-${current.id}`}
                data-secret-input={current.id}
                type="password"
                autoComplete="off"
                placeholder={
                  current.secretMeta?.name ? `${current.secretMeta.name} value` : "Secret value"
                }
                value={secretDrafts[current.id] ?? ""}
                onFocus={() => {
                  const targetId = current.id;
                  setActiveId(targetId);
                }}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  const targetId = current.id;
                  setActiveId(targetId);
                  setSecretDrafts((d) => ({ ...d, [targetId]: nextVal }));
                }}
                className="h-7 min-w-[160px] flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
              />
              <button
                type="submit"
                disabled={busyIds.has(current.id) || !(secretDrafts[current.id] ?? "")}
                className={PRIMARY_BTN}
              >
                Save secret
              </button>
            </form>
          )}
          {current.action && (
            <button
              type="button"
              disabled={busyIds.has(current.id)}
              onClick={() => void run(current.id, () => cb.onAction(current.id))}
              className={PRIMARY_BTN}
            >
              {current.action.label}
            </button>
          )}
          <div className="flex shrink-0 items-center gap-1.5">
            {!hideDiscuss && (
              <button type="button" onClick={() => cb.onDiscuss(current)} className={MUTED_BTN}>
                <MessageSquare className="size-3.5" /> Discuss
              </button>
            )}
            {canCancel(current) && (
              <button
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() =>
                  void (current.kind === "secret"
                    ? cancelSecret()
                    : run(current.id, () => cb.onCancel(current.id)))
                }
                className={QUIET_BTN}
              >
                {current.kind === "secret" ? "Cancel" : "Dismiss"}
              </button>
            )}
            {current.kind === "notice" && canAck(current) && (
              <button
                type="button"
                disabled={busyIds.has(current.id)}
                onClick={() => void run(current.id, () => cb.onAck(current.id))}
                className={QUIET_BTN}
              >
                Got it
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
});
