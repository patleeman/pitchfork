import { describe, expect, it } from "vitest";
import { compactTokens, modelLabel, shortSha } from "../src/lib/format";
import { THEMES, themeInfo } from "../src/lib/themes";

describe("themes and format helpers", () => {
  it("exposes all 5 curated non-brown themes with light/dark modes", () => {
    expect(THEMES.map((t) => t.id)).toEqual(["mineral", "mist", "cobalt", "spruce", "alabaster"]);
    expect(themeInfo("mineral").mode).toBe("dark");
    expect(themeInfo("mist").mode).toBe("light");
    expect(themeInfo("alabaster").mode).toBe("light");
    expect(themeInfo("cobalt").mode).toBe("dark");
    expect(themeInfo("spruce").mode).toBe("dark");
  });

  it("formats token counts, model names, and shas", () => {
    expect(compactTokens(68_400)).toBe("68k");
    expect(compactTokens(1_000_000)).toBe("1M");
    expect(modelLabel("claude-opus-5-5-high")).toBe("Opus 5.5 High");
    expect(shortSha("a4f82c19d3e0")).toBe("a4f82c1");
  });
});
