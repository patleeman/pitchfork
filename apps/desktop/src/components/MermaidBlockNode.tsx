import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
} from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { renderMermaidSvg } from "../lib/markdown";
import {
  decodeMermaidSource,
  getDocumentThemeMode,
  type MermaidThemeMode,
  observeDocumentThemeMode,
  openMermaidLightbox,
  sanitizeMermaidSvgFragment,
} from "../lib/mermaid-lightbox";

/**
 * Normalizes a Mermaid source string from either `div.md-mermaid[data-mermaid]`
 * or `<pre><code class="language-mermaid">` for lossless editor parsing.
 */
export function parseMermaidElementAttrs(element: HTMLElement): { code: string } | false {
  if (element.classList.contains("md-mermaid") && element.hasAttribute("data-mermaid")) {
    const fallback = element.querySelector("pre code")?.textContent ?? "";
    return { code: decodeMermaidSource(element.getAttribute("data-mermaid"), fallback) };
  }
  if (element.tagName.toLowerCase() === "pre") {
    const codeEl = element.querySelector("code");
    if (!codeEl || !/\blanguage-mermaid\b/i.test(codeEl.className || "")) return false;
    return { code: (codeEl.textContent ?? "").replace(/\n$/, "") };
  }
  return false;
}

/**
 * Selects the rendered SVG only when it matches both the current Mermaid source
 * and active theme mode so pending re-renders never pair stale graphics with new source.
 */
export function selectFreshMermaidRender(
  rendered: { readonly code: string; readonly mode: MermaidThemeMode; readonly svg: string } | null,
  code: string,
  mode: MermaidThemeMode,
): string | null {
  return rendered && rendered.code === code && rendered.mode === mode ? rendered.svg : null;
}

function MermaidBlockView({ node, updateAttributes, selected }: ReactNodeViewProps) {
  const code = typeof node.attrs.code === "string" ? node.attrs.code : "";
  const [themeMode, setThemeMode] = useState<MermaidThemeMode>(() => getDocumentThemeMode());
  const [editing, setEditing] = useState(() => !code.trim());
  const [rendered, setRendered] = useState<{
    code: string;
    mode: MermaidThemeMode;
    svg: string;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    code: string;
    mode: MermaidThemeMode;
    message: string;
  } | null>(null);

  const currentSvg = selectFreshMermaidRender(rendered, code, themeMode);
  const currentError =
    errorState && errorState.code === code && errorState.mode === themeMode
      ? errorState.message
      : null;

  const wrapperRef = useRef<HTMLDivElement>(null);
  const svgWrapRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const savedBeforeEditRef = useRef(code);
  const renderGenRef = useRef(0);

  useEffect(() => observeDocumentThemeMode(setThemeMode), []);

  useEffect(() => {
    if (editing) return;
    const gen = ++renderGenRef.current;
    if (!code.trim()) {
      setRendered(null);
      setErrorState({ code, mode: themeMode, message: "Empty diagram" });
      return;
    }
    let cancelled = false;
    void renderMermaidSvg(code, themeMode).then((res) => {
      if (cancelled || gen !== renderGenRef.current) return;
      if (res.svg) {
        setRendered({ code, mode: res.mode, svg: res.svg });
        setErrorState(null);
      } else {
        setRendered(null);
        setErrorState({
          code,
          mode: res.mode,
          message: res.error ?? "Invalid Mermaid syntax",
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, themeMode, editing]);

  useEffect(() => {
    const el = svgWrapRef.current;
    if (!el || !currentSvg || editing) return;
    const fragment = sanitizeMermaidSvgFragment(currentSvg);
    if (!fragment) return;
    el.replaceChildren(fragment);
  }, [currentSvg, editing]);

  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    void code;
    el.style.height = "auto";
    el.style.height = `${Math.min(420, Math.max(120, el.scrollHeight))}px`;
  }, [editing, code]);

  useEffect(() => {
    if (editing) {
      const timer = setTimeout(() => textareaRef.current?.focus(), 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [editing]);

  const startEdit = () => {
    savedBeforeEditRef.current = code;
    setEditing(true);
  };

  const cancelEdit = () => {
    const prev = savedBeforeEditRef.current;
    if (prev !== code) {
      updateAttributes({ code: prev });
    }
    setEditing(false);
  };

  const finishEdit = () => {
    setEditing(false);
  };

  const openLightbox = () => {
    if (!currentSvg) return;
    openMermaidLightbox({
      svg: currentSvg,
      source: code,
      mode: themeMode,
      triggerElement: wrapperRef.current,
    });
  };

  return (
    <NodeViewWrapper
      ref={wrapperRef}
      as="div"
      className={`md-mermaid${selected ? " ProseMirror-selectednode" : ""}${editing ? " is-editing" : ""}`}
      data-mermaid={encodeURIComponent(code)}
      data-rendered={currentSvg && !editing ? "1" : undefined}
      data-mode={themeMode}
      contentEditable={false}
    >
      {editing ? (
        <div key="editor" className="md-mermaid-editor" data-mermaid-interactive="">
          <div className="md-mermaid-editor-head">
            <span className="md-mermaid-editor-label">Mermaid</span>
            <div className="md-mermaid-editor-btns">
              <button
                type="button"
                className="md-mermaid-action"
                data-mermaid-action="cancel"
                onClick={(ev) => {
                  ev.stopPropagation();
                  cancelEdit();
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="md-mermaid-action is-primary"
                data-mermaid-action="done"
                onClick={(ev) => {
                  ev.stopPropagation();
                  finishEdit();
                }}
              >
                Done
              </button>
            </div>
          </div>
          <textarea
            ref={textareaRef}
            className="md-mermaid-textarea"
            data-mermaid-editor="1"
            aria-label="Mermaid diagram source"
            spellCheck={false}
            rows={Math.max(5, Math.min(18, code.split("\n").length + 1))}
            value={code}
            onChange={(ev) => updateAttributes({ code: ev.target.value })}
            onKeyDown={(ev) => {
              if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                cancelEdit();
              } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
                ev.preventDefault();
                ev.stopPropagation();
                finishEdit();
              }
            }}
          />
        </div>
      ) : currentSvg ? (
        <div key="preview" className="md-mermaid-preview">
          <button
            ref={svgWrapRef}
            type="button"
            className="md-mermaid-svg"
            data-mermaid-interactive=""
            aria-label="Inspect Mermaid diagram"
            onClick={(ev) => {
              ev.stopPropagation();
              openLightbox();
            }}
          />
          <div className="md-mermaid-actions" data-mermaid-interactive="">
            <button
              type="button"
              className="md-mermaid-zoom"
              data-mermaid-action="edit"
              aria-label="Edit Mermaid source"
              title="Edit diagram source"
              onClick={(ev) => {
                ev.stopPropagation();
                startEdit();
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="md-mermaid-zoom"
              data-mermaid-action="zoom"
              aria-label="Zoom diagram"
              title="Inspect diagram"
              onClick={(ev) => {
                ev.stopPropagation();
                openLightbox();
              }}
            >
              Zoom
            </button>
          </div>
        </div>
      ) : (
        <div key="fallback" className="md-mermaid-fallback" data-mermaid-interactive="">
          <div className="md-mermaid-fallback-head">
            <span className="md-mermaid-error">
              {currentError ? "Diagram syntax error — showing source" : "Rendering diagram…"}
            </span>
            <button
              type="button"
              className="md-mermaid-action"
              data-mermaid-action="edit"
              aria-label="Edit Mermaid source"
              onClick={(ev) => {
                ev.stopPropagation();
                startEdit();
              }}
            >
              Edit
            </button>
          </div>
          <pre className="md-mermaid-src">
            <code className="language-mermaid">{code}</code>
          </pre>
        </div>
      )}
    </NodeViewWrapper>
  );
}

/**
 * Dedicated Tiptap atom block for fenced ```mermaid diagrams.
 * Preserves lossless Markdown round-trip and keeps ProseMirror selection isolated.
 */
export const MermaidBlock = Node.create({
  name: "mermaidBlock",
  group: "block",
  atom: true,
  selectable: true,
  isolating: true,
  draggable: false,

  addAttributes() {
    return {
      code: {
        default: "",
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "div.md-mermaid[data-mermaid]",
        priority: 60,
        getAttrs: (node) => (node instanceof HTMLElement ? parseMermaidElementAttrs(node) : false),
      },
      {
        tag: "pre",
        priority: 60,
        getAttrs: (node) => (node instanceof HTMLElement ? parseMermaidElementAttrs(node) : false),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const code = typeof node.attrs.code === "string" ? node.attrs.code : "";
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        class: "md-mermaid",
        "data-mermaid": encodeURIComponent(code),
      }),
      ["pre", { class: "md-mermaid-src" }, ["code", { class: "language-mermaid" }, code]],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MermaidBlockView, {
      stopEvent: ({ event }) => {
        const target = event.target;
        return target instanceof Element && target.closest("[data-mermaid-interactive]") !== null;
      },
      ignoreMutation: () => true,
    });
  },
});
