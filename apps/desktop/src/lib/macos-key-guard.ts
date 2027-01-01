// Guard against macOS WKWebView / AppKit leaking arrow-key and function-key
// control / Private Use Area characters into text inputs (rendering as ⊠ tofu).
// Observed in WKWebView when holding arrow keys:
// - ASCII C0 arrow control codes: Left=\u001C, Right=\u001D, Up=\u001E, Down=\u001F
// - AppKit PUA function keys: \uF700-\uF747 (e.g., NSLeftArrowFunctionKey=\uF702)
// Also strips stray non-whitespace C0 control chars and DEL while keeping \t, \n, \r.

/** AppKit / macOS Private Use Area function-key range (U+F700..U+F747). */
export const MACOS_FUNCTION_KEY_PUA_RE = /[\uF700-\uF747]/g;

/** Stray non-whitespace C0 controls (including arrows U+001C..U+001F), DEL, and AppKit PUA keys. */
export const MACOS_CONTROL_AND_FUNCTION_KEY_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips macOS WKWebView control chars
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uF700-\uF747]/g;

// Non-global sibling so repeated `.test()` calls never drift via `lastIndex`.
const MACOS_CONTROL_AND_FUNCTION_KEY_TEST_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally detects macOS WKWebView control chars
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uF700-\uF747]/;

/** Returns true if text contains any macOS arrow control, stray C0 control, DEL, or PUA function-key char. */
export function containsMacosFunctionKeyChars(text: string): boolean {
  return MACOS_CONTROL_AND_FUNCTION_KEY_TEST_RE.test(text);
}

/** Strips stray non-whitespace C0 controls (including \u001C-\u001F), DEL, and \uF700-\uF747. */
export function stripMacosControlAndFunctionChars(text: string): string {
  if (!containsMacosFunctionKeyChars(text)) return text;
  return text.replace(MACOS_CONTROL_AND_FUNCTION_KEY_RE, "");
}

/** Alias for stripping macOS function-key PUA and arrow/control characters. */
export function stripMacosFunctionKeyChars(text: string): string {
  return stripMacosControlAndFunctionChars(text);
}

interface TextInputLike {
  tagName?: string;
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  setSelectionRange?: (start: number, end: number) => void;
}

function isTextInputLike(target: EventTarget | null): target is EventTarget & TextInputLike {
  if (!target || typeof target !== "object") return false;
  const el = target as Partial<TextInputLike>;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return (tag === "INPUT" || tag === "TEXTAREA") && typeof el.value === "string";
}

/**
 * Installs global capturing listeners on `doc` to prevent macOS WKWebView
 * arrow/function-key control and PUA characters from entering text inputs.
 * Returns a cleanup function that removes both listeners.
 */
export function installMacosFunctionKeyGuard(doc: Document = document): () => void {
  const onBeforeInput = (event: Event) => {
    const data = (event as InputEvent).data;
    if (typeof data === "string" && data.length > 0 && containsMacosFunctionKeyChars(data)) {
      event.preventDefault();
    }
  };

  const onInputFallback = (event: Event) => {
    const target = event.target;
    if (!isTextInputLike(target)) return;
    const raw = target.value;
    if (!containsMacosFunctionKeyChars(raw)) return;

    const start = typeof target.selectionStart === "number" ? target.selectionStart : null;
    const end = typeof target.selectionEnd === "number" ? target.selectionEnd : null;
    const cleaned = stripMacosControlAndFunctionChars(raw);
    target.value = cleaned;

    if (start !== null && end !== null && typeof target.setSelectionRange === "function") {
      const nextStart = stripMacosControlAndFunctionChars(raw.slice(0, start)).length;
      const nextEnd = stripMacosControlAndFunctionChars(raw.slice(0, end)).length;
      try {
        target.setSelectionRange(nextStart, nextEnd);
      } catch {
        // Non-selectable input types (e.g., email/number) ignore selection restoration.
      }
    }
  };

  doc.addEventListener("beforeinput", onBeforeInput, true);
  doc.addEventListener("input", onInputFallback, true);
  return () => {
    doc.removeEventListener("beforeinput", onBeforeInput, true);
    doc.removeEventListener("input", onInputFallback, true);
  };
}
