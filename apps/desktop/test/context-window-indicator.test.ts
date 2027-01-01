import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ContextWindowIndicator } from "../src/components/Composer";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { describeContextUsage } from "../src/lib/context-window";

function renderIndicator(used: number, max: number | undefined, modelName?: string): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(ContextWindowIndicator, { used, max, modelName }),
    ),
  );
}

describe("ContextWindowIndicator", () => {
  it("renders only the circular SVG ring without inline token or percent text", () => {
    const html = renderIndicator(400_000, 1_000_000, "Gemini 4 Neon High");
    expect(html).toContain("<svg");
    expect(html).toContain("<circle");
    // No inline text inside the trigger button.
    const buttonMatch = html.match(/<button[^>]*>([\s\S]*?)<\/button>/);
    expect(buttonMatch).not.toBeNull();
    const inner = buttonMatch?.[1] ?? "";
    expect(inner).not.toMatch(/400k|1M|40%|\/0|tok/i);
    expect(inner.replace(/<[^>]+>/g, "").trim()).toBe("");
    // Exact numbers live in accessible label & hover tooltip title.
    expect(html).toContain('aria-label="Context window: 400,000 / 1,000,000 tokens (40%)"');
    expect(html).toContain('title="Context window: 400,000 / 1,000,000 tokens (40%)"');
  });

  it("never displays /0 when max is missing or zero", () => {
    for (const max of [undefined, 0, -100, Number.NaN]) {
      const html = renderIndicator(400_000, max);
      expect(html).not.toContain("/0");
      expect(html).not.toContain("/ 0");
      expect(html).toContain('aria-label="Context usage: 400,000 tokens"');
      expect(html).toContain('title="Context usage: 400,000 tokens"');
    }

    const emptyHtml = renderIndicator(0, 0);
    expect(emptyHtml).not.toContain("/0");
    expect(emptyHtml).toContain('aria-label="Context usage pending first turn"');
  });

  it("applies muted, amber (>=75%), and coral/red (>=90%) ring colors cleanly", () => {
    expect(describeContextUsage(749_999, 1_000_000).tone).toBe("ok");
    expect(describeContextUsage(750_000, 1_000_000).tone).toBe("warn");
    expect(describeContextUsage(899_999, 1_000_000).tone).toBe("warn");
    expect(describeContextUsage(900_000, 1_000_000).tone).toBe("high");

    expect(renderIndicator(400_000, 1_000_000)).toContain("text-muted-foreground");
    expect(renderIndicator(750_000, 1_000_000)).toContain("text-warning-text");
    expect(renderIndicator(920_000, 1_000_000)).toContain("text-destructive-text");
  });
});
