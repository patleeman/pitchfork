import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AttentionDock } from "../src/components/composer/AttentionDock";
import { FkdClient } from "../src/lib/api";
import { refreshAttention } from "../src/lib/app/connection";
import { ackAttention } from "../src/lib/app/mutations";
import {
  clearAttentionDiscuss,
  connRef,
  data,
  setAttentionDiscuss,
  setClient,
  ui,
} from "../src/lib/app/state";
import { handleEvent } from "../src/lib/app/turns-deltas";
import {
  applyAttentionEvent,
  canAck,
  canCancel,
  pruneSecretDrafts,
  resolveActiveAttentionIndex,
  sortAttentionItems,
} from "../src/lib/attention";
import { createDemoBackend } from "../src/lib/demo";
import { buildMainTimeline } from "../src/lib/timeline";
import type { AttentionItem, LedgerEntry } from "../src/lib/types";

const base: Omit<AttentionItem, "kind" | "title"> = {
  id: "att_1",
  source: "ask_human",
  threadKey: "main",
  threadId: null,
  segmentId: null,
  topicId: null,
  anchorEntryId: null,
  anchorEntrySeq: null,
  body: "Body text",
  options: null,
  action: null,
  secretMeta: null,
  blocking: false,
  urgent: false,
  dedupeKey: null,
  cooldownUntil: null,
  occurrenceCount: 1,
  status: "open",
  resolution: null,
  legacyRef: null,
  createdAt: "2027-01-01T10:00:00.000Z",
  updatedAt: "2027-01-01T10:00:00.000Z",
  resolvedAt: null,
};
const item = (patch: Partial<AttentionItem> & { kind: AttentionItem["kind"] }): AttentionItem => ({
  ...base,
  title: "Title",
  ...patch,
});

const cbs = {
  onAnswer: vi.fn(async () => true),
  onApprove: vi.fn(async () => true),
  onAck: vi.fn(async () => true),
  onCancel: vi.fn(async () => true),
  onAction: vi.fn(async () => true),
  onSecret: vi.fn(async () => true),
  onDiscuss: vi.fn(),
};

describe("AttentionDock", () => {
  it("hides at zero items and shows tabular count, semantic urgent signal, and highest priority first", () => {
    expect(renderToStaticMarkup(createElement(AttentionDock, { items: [], ...cbs }))).toBe("");
    const html = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [
          item({
            id: "d1",
            kind: "decision",
            title: "Pick one",
            options: [{ id: "a", label: "A" }],
          }),
          item({ id: "a1", kind: "approval", title: "Approve gate", urgent: true }),
        ],
        ...cbs,
      }),
    );
    expect(html).toContain("1 of 2 waiting on you");
    expect(html).toContain("tabular-nums");
    expect(html).toContain("Urgent");
    expect(html).toContain("bg-[var(--sem-danger)]");
    expect(html).toContain('data-active-attention-id="a1"');
    expect(html).toContain("Approve gate");
  });

  it("renders distinct primary vs secondary action hierarchy and Got it rules", () => {
    const decision = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [
          item({
            kind: "decision",
            title: "Pick",
            options: [
              { id: "ship", label: "Ship it" },
              { id: "wait", label: "Wait" },
            ],
          }),
        ],
        ...cbs,
      }),
    );
    expect(decision).toContain("Ship it");
    expect(decision).toContain("bg-foreground");
    expect(decision).toContain("Dismiss");
    expect(decision).not.toContain("Got it");
    const blockingDecision = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [
          item({
            kind: "decision",
            title: "Blocking pick",
            blocking: true,
            options: [{ id: "yes", label: "Yes" }],
          }),
        ],
        ...cbs,
      }),
    );
    expect(blockingDecision).toContain("Dismiss");
    expect(blockingDecision).not.toContain("Got it");
    const approval = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [item({ kind: "approval", title: "Gate", blocking: true })],
        ...cbs,
      }),
    );
    expect(approval).toContain("Approve");
    expect(approval).toContain("Session");
    expect(approval).toContain("Deny");
    expect(approval).toContain("bg-foreground");
    expect(approval).not.toContain("Got it");
    expect(approval).not.toContain("Dismiss");
    expect(approval).not.toContain("Cancel");
    expect(approval).not.toContain("rounded-full");
    const notice = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [
          item({
            kind: "notice",
            title: "Paused",
            action: { label: "Resume", kind: "resume_monologue" },
          }),
        ],
        ...cbs,
      }),
    );
    expect(notice).toContain("Resume");
    expect(notice).toContain("Got it");
    expect(notice).not.toContain("Dismiss");
    expect(canAck(item({ kind: "decision", blocking: true }))).toBe(false);
    expect(canAck(item({ kind: "notice" }))).toBe(true);
    expect(canCancel(item({ kind: "secret" }))).toBe(true);
    expect(canCancel(item({ kind: "decision", blocking: true }))).toBe(true);
    expect(canCancel(item({ kind: "decision", blocking: false }))).toBe(true);
    expect(canCancel(item({ kind: "approval" }))).toBe(false);
    expect(canCancel(item({ kind: "notice" }))).toBe(false);
  });

  it("pins masked secret input by stable item id with min-w floor and prunes closed drafts", () => {
    const html = renderToStaticMarkup(
      createElement(AttentionDock, {
        items: [
          item({
            id: "att_secret_9",
            kind: "secret",
            title: "Add key",
            secretMeta: { name: "STRIPE_API_KEY", injectThreads: false },
          }),
        ],
        ...cbs,
      }),
    );
    expect(html).toContain('data-secret-input="att_secret_9"');
    expect(html).toContain('type="password"');
    expect(html).toContain("min-w-[160px]");
    expect(html).toContain("Save secret");
    expect(html).toContain("Cancel");

    // Reordering / new urgent item arriving mid-secret-typing keeps activeId pinned.
    const before = sortAttentionItems([
      item({ id: "att_secret_9", kind: "secret", createdAt: "2027-01-01T10:00:00.000Z" }),
      item({ id: "att_d1", kind: "decision", createdAt: "2027-01-01T09:00:00.000Z" }),
    ]);
    expect(resolveActiveAttentionIndex(before, "att_secret_9")).toBe(0);

    const reordered = sortAttentionItems([
      item({
        id: "att_urgent_new",
        kind: "approval",
        urgent: true,
        createdAt: "2027-01-01T10:01:00.000Z",
      }),
      ...before,
    ]);
    expect(reordered[0]?.id).toBe("att_urgent_new");
    const pinnedIdx = resolveActiveAttentionIndex(reordered, "att_secret_9");
    expect(reordered[pinnedIdx]?.id).toBe("att_secret_9");

    // Closing an item prunes its secret draft while keeping still-open drafts.
    const pruned = pruneSecretDrafts(
      { att_secret_9: "sk_live_abc", att_closed: "sk_old_xyz" },
      new Set(["att_secret_9"]),
    );
    expect(pruned.changed).toBe(true);
    expect(pruned.next).toEqual({ att_secret_9: "sk_live_abc" });
  });

  it("sorts urgent first then oldest and applies SSE attention events", () => {
    const sorted = sortAttentionItems([
      item({ id: "n", kind: "notice", createdAt: "2027-01-01T09:00:00.000Z" }),
      item({ id: "u", kind: "decision", urgent: true, createdAt: "2027-01-01T11:00:00.000Z" }),
    ]);
    expect(sorted.map((i) => i.id)).toEqual(["u", "n"]);
    const after = applyAttentionEvent(sorted, {
      type: "attention_resolved",
      item: item({ id: "u", kind: "decision", status: "answered" }),
    });
    expect(after.map((i) => i.id)).toEqual(["n"]);
  });

  it("pins initial activeId when focusing or typing in a secret input and preserves its draft across urgent arrivals", async () => {
    type AnyProps = Record<string, unknown> & { children?: ReactNode };
    const findNode = (
      node: ReactNode,
      pred: (el: ReactElement<AnyProps>) => boolean,
    ): ReactElement<AnyProps> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!node || typeof node !== "object" || !("props" in node)) return null;
      const el = node as ReactElement<AnyProps>;
      if (pred(el)) return el;
      return findNode(el.props.children, pred);
    };

    const runScenario = async (trigger: "focus" | "change") => {
      const states: unknown[] = [];
      let hookIdx = 0;
      const effects: Array<() => void> = [];
      const mockUseState = (initial: unknown) => {
        const idx = hookIdx++;
        if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
        const setState = (next: unknown) => {
          states[idx] =
            typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
        };
        return [states[idx], setState] as const;
      };

      vi.resetModules();
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          memo: (fn: unknown) => fn,
          useState: mockUseState,
          useEffect: (fn: () => void) => {
            effects.push(fn);
          },
        };
      });

      try {
        const mod = await import("../src/components/composer/AttentionDock");
        const DockFn = mod.AttentionDock as unknown as (
          props: Parameters<typeof AttentionDock>[0],
        ) => ReactElement<AnyProps>;
        const render = (items: AttentionItem[]) => {
          hookIdx = 0;
          effects.length = 0;
          const tree = DockFn({ items, ...cbs });
          for (const ef of effects) ef();
          return tree;
        };

        const secretItem = item({
          id: "att_secret_pin",
          kind: "secret",
          title: "Add API key",
          secretMeta: { name: "OPENAI_API_KEY", injectThreads: false },
          createdAt: "2027-01-01T10:00:00.000Z",
        });
        const urgentItem = item({
          id: "att_urgent_arrival",
          kind: "approval",
          urgent: true,
          title: "Urgent approval",
          createdAt: "2027-01-01T10:01:00.000Z",
        });

        // Initial render has activeId === null.
        const initialTree = render([secretItem]);
        expect(initialTree.props["data-active-attention-id"]).toBe("att_secret_pin");
        expect(states[0]).toBeNull();

        const inputBefore = findNode(
          initialTree,
          (el) => el.props["data-secret-input"] === "att_secret_pin",
        );
        expect(inputBefore).not.toBeNull();

        if (trigger === "focus") {
          (inputBefore!.props.onFocus as () => void)();
          expect(states[0]).toBe("att_secret_pin");
          // Also type after focusing so we verify draft preservation.
          (inputBefore!.props.onChange as (e: { target: { value: string } }) => void)({
            target: { value: "sk_focus_123" },
          });
        } else {
          // Typing without a prior focus must still pin activeId.
          (inputBefore!.props.onChange as (e: { target: { value: string } }) => void)({
            target: { value: "sk_type_456" },
          });
          expect(states[0]).toBe("att_secret_pin");
        }

        // Urgent item arrives ahead of the secret item in sort order.
        const afterUrgent = render([urgentItem, secretItem]);
        expect(afterUrgent.props["data-active-attention-id"]).toBe("att_secret_pin");
        const inputAfter = findNode(
          afterUrgent,
          (el) => el.props["data-secret-input"] === "att_secret_pin",
        );
        expect(inputAfter).not.toBeNull();
        expect(inputAfter!.props.value).toBe(trigger === "focus" ? "sk_focus_123" : "sk_type_456");
      } finally {
        vi.doUnmock("react");
        vi.resetModules();
      }
    };

    await runScenario("focus");
    await runScenario("change");
  });

  it("clears secretDrafts synchronously before awaiting onCancel", async () => {
    type AnyProps = Record<string, unknown> & { children?: ReactNode };
    const findNode = (
      node: ReactNode,
      pred: (el: ReactElement<AnyProps>) => boolean,
    ): ReactElement<AnyProps> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!node || typeof node !== "object" || !("props" in node)) return null;
      const el = node as ReactElement<AnyProps>;
      if (pred(el)) return el;
      return findNode(el.props.children, pred);
    };

    const states: unknown[] = [];
    let hookIdx = 0;
    const mockUseState = (initial: unknown) => {
      const idx = hookIdx++;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
      const setState = (next: unknown) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setState] as const;
    };

    let draftSnapshotAtCancel: unknown = "unset";
    let resolveCancel!: (v: boolean) => void;
    const onCancel = vi.fn(() => {
      draftSnapshotAtCancel = states[3];
      return new Promise<boolean>((r) => {
        resolveCancel = r;
      });
    });

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        memo: (fn: unknown) => fn,
        useState: mockUseState,
        useEffect: () => {},
      };
    });

    try {
      const mod = await import("../src/components/composer/AttentionDock");
      const DockFn = mod.AttentionDock as unknown as (
        props: Parameters<typeof AttentionDock>[0],
      ) => ReactElement<AnyProps>;
      const render = (items: AttentionItem[]) => {
        hookIdx = 0;
        return DockFn({ items, ...cbs, onCancel });
      };
      const secretItem = item({
        id: "att_sec_cancel",
        kind: "secret",
        title: "Phone",
        secretMeta: { name: "CONTACT_PHONE", injectThreads: false },
      });

      const tree1 = render([secretItem]);
      const input = findNode(tree1, (el) => el.props["data-secret-input"] === "att_sec_cancel")!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "super-sensitive-draft" },
      });
      expect(states[3]).toEqual({ att_sec_cancel: "super-sensitive-draft" });

      const tree2 = render([secretItem]);
      const cancelBtn = findNode(
        tree2,
        (el) => el.type === "button" && el.props.children === "Cancel",
      )!;
      (cancelBtn.props.onClick as () => void)();
      expect(onCancel).toHaveBeenCalledWith("att_sec_cancel");
      expect(draftSnapshotAtCancel).toEqual({});
      expect(states[3]).toEqual({});
      // Even if onCancel fails (returns false), the cleared secret draft stays empty.
      resolveCancel(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(states[3]).toEqual({});
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("tracks busy state per item id so overlapping actions on two cards never clobber each other", async () => {
    type AnyProps = Record<string, unknown> & { children?: ReactNode };
    const findNode = (
      node: ReactNode,
      pred: (el: ReactElement<AnyProps>) => boolean,
    ): ReactElement<AnyProps> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!node || typeof node !== "object" || !("props" in node)) return null;
      const el = node as ReactElement<AnyProps>;
      if (pred(el)) return el;
      return findNode(el.props.children, pred);
    };

    const states: unknown[] = [];
    let hookIdx = 0;
    const mockUseState = (initial: unknown) => {
      const idx = hookIdx++;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
      const setState = (next: unknown) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setState] as const;
    };

    const resolvers = new Map<string, (v: boolean) => void>();
    const onCancel = vi.fn(
      (id: string) =>
        new Promise<boolean>((resolve) => {
          resolvers.set(id, resolve);
        }),
    );

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        memo: (fn: unknown) => fn,
        useState: mockUseState,
        useEffect: () => {},
      };
    });

    try {
      const mod = await import("../src/components/composer/AttentionDock");
      const DockFn = mod.AttentionDock as unknown as (
        props: Parameters<typeof AttentionDock>[0],
      ) => ReactElement<AnyProps>;
      const render = (items: AttentionItem[]) => {
        hookIdx = 0;
        return DockFn({ items, ...cbs, onCancel });
      };

      const cardA = item({
        id: "att_busy_a",
        kind: "decision",
        title: "First card",
        createdAt: "2027-01-01T09:00:00.000Z",
      });
      const cardB = item({
        id: "att_busy_b",
        kind: "decision",
        title: "Second card",
        createdAt: "2027-01-01T10:00:00.000Z",
      });

      // Start Dismiss on card A.
      const treeA1 = render([cardA, cardB]);
      expect(treeA1.props["data-active-attention-id"]).toBe("att_busy_a");
      const dismissA = findNode(
        treeA1,
        (el) => el.type === "button" && el.props.children === "Dismiss",
      )!;
      (dismissA.props.onClick as () => void)();
      expect([...(states[2] as ReadonlySet<string>)]).toEqual(["att_busy_a"]);

      // Step to card B and start Dismiss on card B while A is still pending.
      const nextBtn = findNode(treeA1, (el) => el.props["aria-label"] === "Next item")!;
      (nextBtn.props.onClick as () => void)();
      const treeB1 = render([cardA, cardB]);
      expect(treeB1.props["data-active-attention-id"]).toBe("att_busy_b");
      const dismissB = findNode(
        treeB1,
        (el) => el.type === "button" && el.props.children === "Dismiss",
      )!;
      expect(dismissB.props.disabled).toBe(false);
      (dismissB.props.onClick as () => void)();
      expect(states[2]).toEqual(new Set(["att_busy_a", "att_busy_b"]));

      // Resolve card B first: card A must stay busy!
      resolvers.get("att_busy_b")!(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(states[2]).toEqual(new Set(["att_busy_a"]));

      const treeB2 = render([cardA, cardB]);
      expect(
        findNode(treeB2, (el) => el.type === "button" && el.props.children === "Dismiss")!.props
          .disabled,
      ).toBe(false);

      // Step back to card A: still disabled until A resolves.
      const prevBtn = findNode(treeB2, (el) => el.props["aria-label"] === "Previous item")!;
      (prevBtn.props.onClick as () => void)();
      const treeA2 = render([cardA, cardB]);
      expect(
        findNode(treeA2, (el) => el.type === "button" && el.props.children === "Dismiss")!.props
          .disabled,
      ).toBe(true);

      // Resolve card A: busy set becomes empty.
      resolvers.get("att_busy_a")!(true);
      await Promise.resolve();
      await Promise.resolve();
      expect((states[2] as ReadonlySet<string>).size).toBe(0);
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("prevents stale reconnect snapshots from resurrecting resolutions even after >500 SSE events", async () => {
    const prevClient = connRef.client;
    const prevAttention = data.get().attention;
    const prevDiscuss = ui.get().attentionDiscuss;
    const prevTimer = connRef.inboxTimer;
    let resolveSnap!: (value: { items: AttentionItem[] }) => void;

    const fakeAttention = vi.fn(
      () =>
        new Promise<{ items: AttentionItem[] }>((resolve) => {
          resolveSnap = resolve;
        }),
    );
    const fakeClient = {
      attention: fakeAttention,
      clearThumbnailCache: vi.fn(),
    } as unknown as FkdClient;

    try {
      setClient(fakeClient);
      const target = item({
        id: "att_old_resolved",
        kind: "notice",
        title: "Old notice",
        createdAt: "2027-01-01T10:00:00.000Z",
      });
      data.set({ attention: [target] });
      setAttentionDiscuss({ id: target.id, title: target.title, kind: target.kind });

      // Start snapshot fetch before the resolution and burst of >500 events.
      const pendingRefresh = refreshAttention(connRef.connectGeneration);

      // Resolve target via SSE, then emit 550 distinct attention_created events.
      handleEvent({
        type: "attention_resolved",
        item: { ...target, status: "acknowledged" },
        counts: { total: 0, perTopic: {} },
      });
      expect(ui.get().attentionDiscuss).toBeNull();
      for (let i = 0; i < 550; i += 1) {
        handleEvent({
          type: "attention_created",
          item: item({
            id: `att_burst_${i}`,
            kind: "notice",
            title: `Burst ${i}`,
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
          counts: { total: i + 1, perTopic: {} },
        });
      }

      // Old snapshot returns with att_old_resolved still open: epoch guard must discard it.
      resolveSnap({ items: [target] });
      await pendingRefresh;

      const ids = data.get().attention.map((i) => i.id);
      expect(ids).not.toContain("att_old_resolved");
      expect(ids).toHaveLength(550);
    } finally {
      if (connRef.inboxTimer) clearTimeout(connRef.inboxTimer);
      connRef.inboxTimer = prevTimer;
      setClient(prevClient);
      data.set({ attention: prevAttention });
      ui.set({ attentionDiscuss: prevDiscuss });
    }
  });

  it("clears stale attentionDiscuss on snapshot replace and immediately on local resolution, and guards local resolution against in-flight snapshots", async () => {
    const prevClient = connRef.client;
    const prevAttention = data.get().attention;
    const prevDiscuss = ui.get().attentionDiscuss;
    const prevTimer = connRef.inboxTimer;

    try {
      const attGone = item({ id: "att_gone", kind: "notice", title: "Gone on server" });
      const attOther = item({ id: "att_other", kind: "notice", title: "Still open" });
      const attLocal = item({ id: "att_local", kind: "notice", title: "Local ack" });

      // 1. Fresh snapshot replaces attention and clears stale attentionDiscuss.
      setClient({
        attention: vi.fn(async () => ({ items: [attOther] })),
        clearThumbnailCache: vi.fn(),
      } as unknown as FkdClient);
      data.set({ attention: [attGone, attOther] });
      setAttentionDiscuss({ id: attGone.id, title: attGone.title, kind: attGone.kind });

      await refreshAttention(connRef.connectGeneration);
      expect(data.get().attention.map((i) => i.id)).toEqual(["att_other"]);
      expect(ui.get().attentionDiscuss).toBeNull();

      // 2. Local resolution immediately clears attentionDiscuss and bumps epoch so an
      //    in-flight snapshot started before the mutation cannot resurrect the item.
      let resolveStale!: (value: { items: AttentionItem[] }) => void;
      setClient({
        attention: vi.fn(
          () =>
            new Promise<{ items: AttentionItem[] }>((resolve) => {
              resolveStale = resolve;
            }),
        ),
        attentionAck: vi.fn(async (id: string) => ({
          item: { ...attLocal, id, status: "acknowledged" as const },
        })),
        clearThumbnailCache: vi.fn(),
      } as unknown as FkdClient);
      data.set({ attention: [attLocal] });
      setAttentionDiscuss({ id: attLocal.id, title: attLocal.title, kind: attLocal.kind });

      const inFlight = refreshAttention(connRef.connectGeneration);
      const epochBefore = connRef.attentionMutationEpoch;
      const ok = await ackAttention(attLocal.id);
      expect(ok).toBe(true);
      expect(connRef.attentionMutationEpoch).toBeGreaterThan(epochBefore);
      expect(data.get().attention).toEqual([]);
      expect(ui.get().attentionDiscuss).toBeNull();

      resolveStale({ items: [attLocal] });
      await inFlight;
      expect(data.get().attention).toEqual([]);
    } finally {
      if (connRef.inboxTimer) clearTimeout(connRef.inboxTimer);
      connRef.inboxTimer = prevTimer;
      setClient(prevClient);
      data.set({ attention: prevAttention });
      clearAttentionDiscuss();
      ui.set({ attentionDiscuss: prevDiscuss });
    }
  });

  it("keeps attention anchors pinned at their original creation event seq when resolved", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "e1",
        actor: "assistant",
        createdAt: "2027-01-01T10:00:00.000Z",
        refs: [],
        kind: "attention",
        attentionId: "att_pin",
        attentionKind: "approval",
        threadId: "main",
        status: "opened",
        urgent: true,
        summary: "Approve migration?",
      },
      {
        seq: 2,
        id: "e2",
        actor: "human",
        createdAt: "2027-01-01T10:01:00.000Z",
        refs: [],
        kind: "message",
        role: "human",
        text: "Following up here.",
      },
      {
        seq: 3,
        id: "e3",
        actor: "assistant",
        createdAt: "2027-01-01T10:02:00.000Z",
        refs: [],
        kind: "attention",
        attentionId: "att_pin",
        attentionKind: "approval",
        threadId: "main",
        status: "resolved",
        summary: "Approve migration?",
        resolution: "Approved",
      },
    ];
    const items = buildMainTimeline({
      ledger,
      threads: {},
      now: new Date("2027-01-01T12:00:00.000Z"),
    });
    const anchors = items.filter((i) => i.type === "attention_anchor");
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.seq).toBe(1);
    expect(anchors[0]?.key).toBe("e-1");
    expect(anchors[0]?.status).toBe("resolved");
    expect(anchors[0]?.resolution).toBe("Approved");
  });
});

describe("demo attention backend", () => {
  it("serves 4 open items, accurate perTopic counts, status filters, and strict kind validation", async () => {
    const client = new FkdClient({
      baseUrl: "http://demo",
      transport: createDemoBackend().transport,
    });
    const snap = await client.attention();
    expect(snap.items.length).toBeGreaterThanOrEqual(4);
    expect(new Set(snap.items.map((i) => i.kind))).toEqual(
      new Set(["decision", "approval", "notice", "secret"]),
    );
    expect(snap.perTopic.top_parity).toBe(1);
    expect(snap.perTopic.top_workbench).toBe(1);

    const decision = snap.items.find((i) => i.kind === "decision")!;
    const approval = snap.items.find((i) => i.kind === "approval")!;
    const notice = snap.items.find((i) => i.kind === "notice")!;
    const secret = snap.items.find((i) => i.kind === "secret")!;

    // Strict kind validation
    await expect(client.attentionAnswer(approval.id, { optionId: "x" })).rejects.toThrow();
    await expect(client.attentionApprove(decision.id, "allow")).rejects.toThrow();
    await expect(client.attentionSecret(notice.id, "nope")).rejects.toThrow();
    await expect(client.attentionAck(approval.id)).rejects.toThrow();
    await expect(client.attentionAck(secret.id)).rejects.toThrow();
    await expect(client.attentionCancel(approval.id)).rejects.toThrow();

    // Seeded anchor exists in ledger matching att_demo_approval
    const ledgerRes = await client.ledger({ limit: 500 });
    expect(
      ledgerRes.entries.some(
        (e) =>
          e.kind === "attention" &&
          e.attentionId === approval.id &&
          e.seq === approval.anchorEntrySeq,
      ),
    ).toBe(true);

    // Answer returns updated perTopic count
    const answered = await client.attentionAnswer(decision.id, { optionId: "drain" });
    expect(answered.counts?.perTopic.top_parity ?? 0).toBe(0);
    expect((await client.attention()).items.some((i) => i.id === decision.id)).toBe(false);

    // Status filters: resolved vs all vs open
    const resolvedOnly = await client.attention({ status: "resolved" });
    expect(resolvedOnly.items.map((i) => i.id)).toEqual([decision.id]);
    const allItems = await client.attention({ status: "all" });
    expect(allItems.items.length).toBe(snap.items.length);

    await client.attentionSecret(secret.id, "sk_test_123");
    expect((await client.attention()).items.some((i) => i.id === secret.id)).toBe(false);

    // Discuss on a notice resolves it via main/message replyToAttentionId
    await client.sendMessage("main", "Resume it please", { replyToAttentionId: notice.id });
    expect((await client.attention()).items.some((i) => i.id === notice.id)).toBe(false);

    // Approval stays open through a Discuss send
    await client.sendMessage("main", "I am thinking about it", { replyToAttentionId: approval.id });
    expect((await client.attention()).items.some((i) => i.id === approval.id)).toBe(true);
    await client.attentionApprove(approval.id, "allow");
    expect((await client.attention()).items.some((i) => i.id === approval.id)).toBe(false);
  });

  it("acks notices cleanly and no longer serves legacy /api/v1/inbox routes", async () => {
    const backend = createDemoBackend();
    const client = new FkdClient({
      baseUrl: "http://demo",
      transport: backend.transport,
    });
    const snap = await client.attention();
    const notice = snap.items.find((i) => i.kind === "notice")!;
    await client.attentionAck(notice.id);
    expect((await client.attention()).items.some((i) => i.id === notice.id)).toBe(false);

    const legacyList = await backend.transport.request({
      method: "GET",
      url: "http://demo/api/v1/inbox",
      headers: [],
    });
    expect(legacyList.status).toBe(404);
    const legacyDismiss = await backend.transport.request({
      method: "POST",
      url: "http://demo/api/v1/inbox/inb_1",
      headers: [],
    });
    expect(legacyDismiss.status).toBe(404);
  });

  it("cancels secret and decision items cleanly in demo mode while rejecting approval cancellation", async () => {
    const client = new FkdClient({
      baseUrl: "http://demo",
      transport: createDemoBackend().transport,
    });
    const snap = await client.attention();
    const secret = snap.items.find((i) => i.kind === "secret")!;
    const decision = snap.items.find((i) => i.kind === "decision")!;
    const approval = snap.items.find((i) => i.kind === "approval")!;

    const cancelledSecret = await client.attentionCancel(secret.id, "Not needed");
    expect(cancelledSecret.item.status).toBe("cancelled");
    expect(cancelledSecret.item.resolution).toMatchObject({
      actor: "human",
      method: "cancel",
      reason: "Not needed",
    });

    const cancelledDecision = await client.attentionCancel(decision.id);
    expect(cancelledDecision.item.status).toBe("cancelled");
    await expect(client.attentionCancel(approval.id)).rejects.toThrow();
    expect((await client.attention()).items.some((i) => i.id === approval.id)).toBe(true);
  });
});
