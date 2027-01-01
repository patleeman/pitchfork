import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { appendComposerDraft } from "../src/components/Composer";
import { NextDecisionTray } from "../src/components/composer/NextDecisionTray";
import { NextCard } from "../src/components/NextCard";
import {
  cleanAssistantStreamingText,
  type NextDirective,
  parseNextDirective,
} from "../src/lib/next-directive";
import { resolveActiveDecisionTray } from "../src/lib/next-tray";
import type { TimelineItem } from "../src/lib/timeline";
import { buildAgentRepliesPatch, extractNextRowEnabled } from "../src/tabs/SettingsTab";

function collectButtons(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === "button") {
    out.push(el);
  }
  const children = el.props.children as ReactNode;
  if (children !== undefined) collectButtons(children, out);
  return out;
}

describe("NextCard (flattened scrollback btw notes)", () => {
  const sampleNext: NextDirective = {
    summary: "Retry patch ready",
    result: "Unit tests green",
    replies: [
      { label: "Ship it", draftText: "Ship it" },
      { label: "Add tests first", draftText: "Add tests first" },
    ],
    asks: [{ label: "Write up the plan", draftText: "Write up the plan" }],
    btw: [
      {
        text: "Queue has no max size.",
        actions: [{ label: "Fix this", draftText: "Fix this: Queue has no max size." }],
      },
      {
        text: "a -> b mapping drops defaults",
        actions: [
          { label: "Update mapping", draftText: "Update mapping: a -> b mapping drops defaults" },
          { label: "Ignore", draftText: "Ignore: a -> b mapping drops defaults" },
        ],
      },
      {
        text: "README mentions an older flag.",
        actions: [],
      },
    ],
  };

  it("renders flat muted btw lines with inline text links and never renders Reply/Do stacks in scrollback", () => {
    const html = renderToStaticMarkup(
      createElement(NextCard, { next: sampleNext, onDraft: vi.fn(), showBtw: true }),
    );
    expect(html).not.toContain("What next?");
    expect(html).not.toContain("Retry patch ready");
    expect(html).not.toContain("Unit tests green");
    expect(html).not.toContain("Ship it");
    expect(html).not.toContain("Add tests first");
    expect(html).not.toContain("Write up the plan");
    expect(html).not.toContain("By the way</span>");
    expect(html).not.toContain("rounded-full border");
    expect(html).toContain("Queue has no max size.");
    expect(html).toContain("Fix this");
    expect(html).toContain("Update mapping");
    expect(html).toContain("Ignore");
    expect(html).toContain("README mentions an older flag.");
    expect(html).toContain("Ask");
  });

  it("returns empty markup when showBtw is false, btw is empty, or directive only has reply/do choices", () => {
    expect(
      renderToStaticMarkup(
        createElement(NextCard, { next: sampleNext, onDraft: vi.fn(), showBtw: false }),
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        createElement(NextCard, { next: { replies: [], asks: [], btw: [] }, onDraft: vi.fn() }),
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        createElement(NextCard, {
          next: {
            replies: [{ label: "Looks good", draftText: "Looks good" }],
            asks: [],
            btw: [],
          },
          onDraft: vi.fn(),
        }),
      ),
    ).toBe("");
  });

  it("keeps bug catches marked with a subtle coral dot and inline fix link without card boxes", () => {
    const bugNext: NextDirective = {
      replies: [],
      asks: [],
      btw: [
        {
          text: "🐛 Queue has no max size.",
          actions: [{ label: "Fix this", draftText: "Fix this: Queue has no max size." }],
        },
        {
          text: "bug: Retry timer leaks on unmount.",
          actions: [{ label: "Fix this", draftText: "Fix this: Retry timer leaks on unmount." }],
        },
        {
          text: "README mentions an older flag.",
          actions: [],
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(NextCard, { next: bugNext, onDraft: vi.fn() }));
    expect(html).toContain('data-next-card="true"');
    expect(html).not.toContain("border-t");
    expect(html).not.toContain("bg-surface-raised");
    expect(html).not.toContain("rounded-lg border");
    expect(html).not.toContain("border-l-");
    expect(html).toContain('data-next-btw-bug="true"');
    expect(html).toContain('data-next-btw-bug="false"');
    expect(html).toContain('data-next-bug-dot="true"');
    expect(html).toContain("bg-sem-danger");
    expect(html).toContain('data-next-action-accent="bug"');
    expect(html).toContain("underline");
  });

  it("drafts btw action text via onDraft without auto-sending", () => {
    const onDraft = vi.fn();
    const cardFn = (
      NextCard as unknown as {
        type: (p: {
          next: NextDirective;
          onDraft: (s: string) => void;
          showBtw?: boolean;
        }) => ReactNode;
      }
    ).type;
    const tree = cardFn({ next: sampleNext, onDraft, showBtw: true });
    const buttons = collectButtons(tree);
    for (const button of buttons) {
      (button.props.onClick as (() => void) | undefined)?.();
    }
    expect(onDraft).toHaveBeenCalledTimes(4);
    expect(onDraft).toHaveBeenCalledWith("Fix this: Queue has no max size.");
    expect(onDraft).toHaveBeenCalledWith("Update mapping: a -> b mapping drops defaults");
    expect(onDraft).toHaveBeenCalledWith("Ignore: a -> b mapping drops defaults");
    expect(onDraft).toHaveBeenCalledWith("Tell me more about: README mentions an older flag.");
  });
});

describe("NextDecisionTray (pinned above composer)", () => {
  it("renders reply and do chips plus a quiet dismiss button and drafts/dismisses cleanly", () => {
    const items: TimelineItem[] = [
      {
        type: "assistant",
        key: "e-10",
        seq: 10,
        at: "2026-12-28T10:00:00.000Z",
        text: 'Pick a path\n::next{summary="Choose merge mode" reply="Fast-forward | Squash" do="Review diff"}',
      },
    ];
    const tray = resolveActiveDecisionTray(items);
    expect(tray).not.toBeNull();
    if (!tray) return;

    const html = renderToStaticMarkup(
      createElement(NextDecisionTray, { tray, onDraft: vi.fn(), onDismiss: vi.fn() }),
    );
    expect(html).toContain('data-next-decision-tray="true"');
    expect(html).toContain('data-next-tray-key="e-10"');
    expect(html).toContain("Choose merge mode");
    expect(html).toContain("Fast-forward");
    expect(html).toContain("Squash");
    expect(html).toContain("Review diff");
    expect(html).toContain('data-next-tray-dismiss=""');

    const onDraft = vi.fn();
    const onDismiss = vi.fn();
    const trayFn = (
      NextDecisionTray as unknown as {
        type: (p: {
          tray: typeof tray;
          onDraft: (s: string) => void;
          onDismiss: (k: string) => void;
        }) => ReactNode;
      }
    ).type;
    const buttons = collectButtons(trayFn({ tray, onDraft, onDismiss }));
    for (const button of buttons) {
      (button.props.onClick as (() => void) | undefined)?.();
    }
    expect(onDraft).toHaveBeenCalledWith("Fast-forward");
    expect(onDraft).toHaveBeenCalledWith("Squash");
    expect(onDraft).toHaveBeenCalledWith("Review diff");
    expect(onDismiss).toHaveBeenCalledWith("e-10");
  });
});

describe("desktop ::next helpers", () => {
  it("appends tapped draft text without overwriting unsent composer text", () => {
    expect(appendComposerDraft("", "Ship it")).toBe("Ship it");
    expect(appendComposerDraft("   ", "Ship it")).toBe("Ship it");
    expect(appendComposerDraft("Also check logs", "Fix this: Queue has no max size.")).toBe(
      "Also check logs\nFix this: Queue has no max size.",
    );
    expect(appendComposerDraft("Keep this", "   ")).toBe("Keep this");
  });

  it("extracts and builds agentReplies.nextRow settings patch defaulting to true", () => {
    expect(extractNextRowEnabled(undefined)).toBe(true);
    expect(extractNextRowEnabled({})).toBe(true);
    expect(extractNextRowEnabled({ agentReplies: { nextRow: true } })).toBe(true);
    expect(extractNextRowEnabled({ agentReplies: { nextRow: false } })).toBe(false);
    expect(buildAgentRepliesPatch(false)).toEqual({ agentReplies: { nextRow: false } });
    expect(buildAgentRepliesPatch(true)).toEqual({ agentReplies: { nextRow: true } });
  });

  it("cleans both incomplete and completed directives during desktop streaming", () => {
    expect(cleanAssistantStreamingText('Reply body\n::next{reply="Half')).toBe("Reply body");
    expect(cleanAssistantStreamingText('Reply body\n::next{reply="Full"}')).toBe("Reply body");
    expect(cleanAssistantStreamingText('Reply body\n::page{id="pg_half')).toBe("Reply body");
    const parsed = parseNextDirective('Reply body\n::next{btw="a -> b -> Do A ; Do B"}');
    expect(parsed.cleanMarkdown).toBe("Reply body");
    expect(parsed.next?.btw[0]?.actions.map((a) => a.label)).toEqual(["Do A", "Do B"]);
  });
});
