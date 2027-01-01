// Hardened DOM-based srcDoc builder for Tier-B sandboxed extension Web Panels.
//
// Never uses regex injection into untrusted HTML to apply Content Security Policy:
// parses with the browser's native DOMParser, strips attacker-supplied CSP meta
// and <base> tags, and inserts the strict CSP <meta> as the VERY FIRST child of
// <head> before any <script>, <style>, <link>, or body markup.

export const STRICT_PANEL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

const ALLOWED_ORBIT_VARS = new Set([
  "--orbit-bg",
  "--orbit-surface",
  "--orbit-text",
  "--orbit-muted",
  "--orbit-border",
  "--orbit-accent",
]);

function sanitizeCssValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Block any characters capable of breaking out of a CSS declaration or <style> tag.
  if (/[;<>{}\\/]|url\s*\(|expression\s*\(/i.test(trimmed)) return null;
  return trimmed;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildThemeCssText(themeVars?: Readonly<Record<string, string>>): string {
  if (!themeVars) return "";
  const declarations: string[] = [];
  for (const [key, value] of Object.entries(themeVars)) {
    if (!ALLOWED_ORBIT_VARS.has(key)) continue;
    const clean = sanitizeCssValue(value);
    if (clean) declarations.push(`${key}: ${clean};`);
  }
  if (declarations.length === 0) return "";
  return `:root { ${declarations.join(" ")} }`;
}

/**
 * Constructs a strict sandboxed `srcDoc` HTML document for an untrusted Tier-B
 * extension panel. Guarantees:
 * 1. All existing `<meta http-equiv="Content-Security-Policy">` and `<base>` tags are stripped.
 * 2. Our strict `<meta http-equiv="Content-Security-Policy">` is the FIRST child of `<head>`.
 * 3. Orbit theme variables are injected safely as a separate `<style>` right after CSP.
 * 4. Fails closed with escaped text when no real `DOMParser` is available.
 */
export function buildSandboxedPanelSrcDoc(
  rawHtml: string,
  options: {
    title?: string;
    themeVars?: Readonly<Record<string, string>>;
    parser?: DOMParser;
  } = {},
): string {
  const parser = options.parser ?? (typeof DOMParser !== "undefined" ? new DOMParser() : undefined);

  if (!parser) {
    // Fail closed when no real HTML parser is available rather than falling back to regex.
    const safeTitle = escapeHtmlText(options.title || "Extension Panel");
    const safeText = escapeHtmlText(rawHtml ?? "");
    return [
      "<!DOCTYPE html>",
      '<html lang="en">',
      `<head><meta http-equiv="Content-Security-Policy" content="${STRICT_PANEL_CSP}"><meta charset="utf-8"><title>${safeTitle}</title></head>`,
      `<body><pre>${safeText}</pre></body>`,
      "</html>",
    ].join("\n");
  }

  const doc = parser.parseFromString(rawHtml ?? "", "text/html");

  // Strip every attacker-supplied CSP meta tag and <base> tag anywhere in the document.
  const allMetas = doc.querySelectorAll("meta[http-equiv]");
  for (const meta of allMetas) {
    const equiv = meta.getAttribute("http-equiv")?.trim().toLowerCase() ?? "";
    if (equiv === "content-security-policy" || equiv === "refresh") {
      meta.remove();
    }
  }
  for (const base of doc.querySelectorAll("base")) {
    base.remove();
  }

  // Ensure <head> exists and sits as the first child of <html>.
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  } else if (doc.documentElement.firstElementChild !== head) {
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  }

  // Inject Orbit theme variables right after the CSP meta tag (never before it).
  const themeCss = buildThemeCssText(options.themeVars);
  if (themeCss) {
    const styleEl = doc.createElement("style");
    styleEl.setAttribute("data-pf-orbit-theme", "");
    styleEl.textContent = themeCss;
    head.insertBefore(styleEl, head.firstChild);
  }

  // Guarantee <meta http-equiv="Content-Security-Policy"> is the VERY FIRST child of <head>.
  const cspMeta = doc.createElement("meta");
  cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
  cspMeta.setAttribute("content", STRICT_PANEL_CSP);
  head.insertBefore(cspMeta, head.firstChild);

  if (options.title && !head.querySelector("title")) {
    const titleEl = doc.createElement("title");
    titleEl.textContent = options.title;
    head.appendChild(titleEl);
  }

  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}
