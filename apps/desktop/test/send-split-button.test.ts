import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import { queueShortcutLabel, SendSplitButton } from "../src/components/composer/SendSplitButton";
import splitSrc from "../src/components/composer/SendSplitButton.tsx?raw";

const noop = () => undefined;

describe("SendSplitButton", () => {
  it("renders a single disabled Send button when idle and empty", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: false,
        canSend: false,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="send"');
    expect(html).toContain('aria-label="Send message"');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain("data-composer-stop");
    expect(html).not.toContain("data-composer-split-send");
    expect(html).not.toContain("data-composer-send-chevron");
  });

  it("renders a split Send button with Save draft when idle with a draft", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: false,
        canSend: true,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="split"');
    expect(html).toContain("data-composer-split-send");
    expect(html).toContain('aria-label="Send message"');
    expect(html).toContain('aria-label="Send options"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-composer-stop");
  });

  it("renders a single enabled Send button when idle with a draft and no Save draft callback", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: false,
        canSend: true,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="send"');
    expect(html).toContain('aria-label="Send message"');
    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain("data-composer-split-send");
  });

  it("renders only a Stop button when busy and empty", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        canSend: false,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="stop"');
    expect(html).toContain("data-composer-stop");
    expect(html).toContain('aria-label="Interrupt turn"');
    expect(html).not.toContain("data-composer-send-primary");
    expect(html).not.toContain("data-composer-split-send");
  });

  it("renders Stop plus the unified split Send button when busy with a draft on Main", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        canSend: true,
        dictating: false,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="split"');
    expect(html).toContain("data-composer-stop");
    expect(html).toContain("data-composer-split-send");
    expect(html).toContain('aria-label="Send now"');
    expect(html).toContain('aria-label="Send options"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-send-mode-toggle");
  });

  it("renders Stop plus split Send button on a Branch with a draft (without Queue)", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        canSend: true,
        dictating: false,
        allowQueue: false,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="split"');
    expect(html).toContain("data-composer-stop");
    expect(html).toContain("data-composer-split-send");
  });

  it("renders only Stop when busy with a draft during active dictation", () => {
    const html = renderToStaticMarkup(
      createElement(SendSplitButton, {
        isStreaming: true,
        canSend: true,
        dictating: true,
        allowQueue: true,
        onSend: noop,
        onSaveDraft: noop,
        onStop: noop,
      }),
    );

    expect(html).toContain('data-composer-actions="stop"');
    expect(html).not.toContain("data-composer-split-send");
  });

  it("wires Send now, conditional Queue after turn, and Save draft options cleanly", () => {
    expect(composerSrc).not.toContain("data-send-mode-toggle");
    expect(composerSrc).not.toContain("setSendMode");
    expect(composerSrc).not.toContain("sendMode");
    expect(composerSrc).toContain('e.altKey && !branchId ? "queue" : "immediate"');
    expect(composerSrc).toContain("onSaveDraft={handleSaveDraft}");
    expect(composerSrc).toContain("allowQueue={!branchId}");

    expect(splitSrc).toContain('role="menu"');
    expect(splitSrc).toContain('role="menuitem"');
    expect(splitSrc).toContain("Send now");
    expect(splitSrc).toContain("Queue after turn");
    expect(splitSrc).toContain("Save draft");
    expect(splitSrc).toContain("Held");
    expect(splitSrc).toContain("Keep in drafts without auto-sending");
    expect(splitSrc).toContain("Runs in parallel while Main finishes");
    expect(splitSrc).toContain("Sends once the current turn finishes");
    expect(splitSrc).toContain('event.key === "ArrowDown"');
    expect(splitSrc).toContain('event.key === "ArrowUp"');
    expect(queueShortcutLabel()).toMatch(/^(⌥Enter|Alt\+Enter)$/);
  });
});
