import { describe, expect, it, vi } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import {
  containsMacosFunctionKeyChars,
  installMacosFunctionKeyGuard,
  MACOS_FUNCTION_KEY_PUA_RE,
  stripMacosControlAndFunctionChars,
  stripMacosFunctionKeyChars,
} from "../src/lib/macos-key-guard";
import mainSrc from "../src/main.tsx?raw";

function createFakeDocument() {
  const listeners = new Map<string, { fn: EventListener; capture: boolean }[]>();
  const doc = {
    addEventListener(type: string, fn: EventListener, capture?: boolean | AddEventListenerOptions) {
      const useCapture = typeof capture === "boolean" ? capture : Boolean(capture?.capture);
      const list = listeners.get(type) ?? [];
      list.push({ fn, capture: useCapture });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListener, capture?: boolean | EventListenerOptions) {
      const useCapture = typeof capture === "boolean" ? capture : Boolean(capture?.capture);
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== useCapture),
      );
    },
  } as unknown as Document;

  const dispatch = (type: string, event: Event) => {
    for (const entry of listeners.get(type) ?? []) entry.fn(event);
  };

  return { doc, listeners, dispatch };
}

describe("macOS WKWebView PUA function-key guard", () => {
  it("strips AppKit PUA function keys U+F700..U+F747 and preserves normal text and emojis", () => {
    const pua = "\uF700\uF701\uF702\uF703\uF747";
    expect(containsMacosFunctionKeyChars(pua)).toBe(true);
    expect(pua.replace(MACOS_FUNCTION_KEY_PUA_RE, "")).toBe("");
    expect(stripMacosFunctionKeyChars("hi \uF702\uF702 there 🚀 café")).toBe("hi  there 🚀 café");
    expect(stripMacosFunctionKeyChars("hello\n\tworld")).toBe("hello\n\tworld");
    expect(containsMacosFunctionKeyChars("hello 🚀 world — ok?")).toBe(false);
    expect(containsMacosFunctionKeyChars("line1\n\tline2\r\n")).toBe(false);
  });

  it("strips WKWebView arrow control codes U+001C..U+001F and stray C0/DEL controls", () => {
    const raw = "hello\u001c\u001c\u001d\u001e\u001f\u0000\u0007\u007fworld";
    expect(containsMacosFunctionKeyChars(raw)).toBe(true);
    expect(stripMacosControlAndFunctionChars(raw)).toBe("helloworld");
    expect(stripMacosFunctionKeyChars(raw)).toBe("helloworld");
    expect(stripMacosControlAndFunctionChars("a\tb\nc\rd")).toBe("a\tb\nc\rd");
  });

  it("prevents default on beforeinput for \\u001C-\\u001F and \\uF700-\\uF747 and allows normal text", () => {
    const { doc, listeners, dispatch } = createFakeDocument();
    const dispose = installMacosFunctionKeyGuard(doc);

    expect(listeners.get("beforeinput")?.[0]?.capture).toBe(true);
    expect(listeners.get("input")?.[0]?.capture).toBe(true);

    for (const bad of [
      "\u001c",
      "\u001d",
      "\u001e",
      "\u001f",
      "\uF700",
      "\uF701",
      "\uF702",
      "\uF703",
      "\uF747",
      "x\uF702y",
    ]) {
      const preventDefault = vi.fn();
      dispatch("beforeinput", { data: bad, preventDefault } as unknown as Event);
      expect(preventDefault).toHaveBeenCalledTimes(1);
    }

    for (const ok of ["a", " ", "\n", "\t", "🚀"]) {
      const preventDefault = vi.fn();
      dispatch("beforeinput", { data: ok, preventDefault } as unknown as Event);
      expect(preventDefault).not.toHaveBeenCalled();
    }

    dispose();
    expect(listeners.get("beforeinput")).toHaveLength(0);
    expect(listeners.get("input")).toHaveLength(0);
  });

  it("strips leaked PUA chars on input fallback while preserving caret offsets", () => {
    const { doc, dispatch } = createFakeDocument();
    const dispose = installMacosFunctionKeyGuard(doc);

    const setSelectionRange = vi.fn();
    const target = {
      tagName: "TEXTAREA",
      value: "ab\uF702\uF702cd",
      selectionStart: 5,
      selectionEnd: 5,
      setSelectionRange,
    };

    dispatch("input", { target } as unknown as Event);
    expect(target.value).toBe("abcd");
    expect(setSelectionRange).toHaveBeenCalledWith(3, 3);

    dispose();
  });

  it("is installed globally in main.tsx and sanitizes Composer controlled onChange", () => {
    expect(mainSrc).toContain("installMacosFunctionKeyGuard()");
    expect(composerSrc).toContain("stripMacosControlAndFunctionChars(e.target.value)");
  });
});
