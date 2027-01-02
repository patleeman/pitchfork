// Inline quote & emoji-response pill composer built on TipTap v3 / ProseMirror.
// Owns the live editor document so typing, selection, Backspace/Delete removal,
// and Cmd+Z undo/redo stay native and lag-free.

import Placeholder from "@tiptap/extension-placeholder";
import {
  EditorContent,
  mergeAttributes,
  Node,
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Quote, X } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  appendComposerSegments,
  type ComposerPillData,
  type ComposerSegment,
  createPillId,
  hasOnlyComposerPills,
  isImeComposingKeyEvent,
  pillAccessibleLabel,
  pillPreviewText,
  plainTextToTipTapContent,
  segmentsToTipTapDoc,
  type TipTapJsonNode,
  tipTapDocToSegments,
} from "../../lib/composer-pills";
import { stripMacosControlAndFunctionChars } from "../../lib/macos-key-guard";

export interface ComposerEditorHandle {
  focus: () => void;
  focusEnd: () => void;
  getSegments: () => ComposerSegment[];
  setSegments: (segments: readonly ComposerSegment[]) => void;
  appendSegments: (segments: readonly ComposerSegment[]) => void;
  insertPill: (pill: Omit<ComposerPillData, "id"> & { id?: string }) => void;
  setPlainText: (text: string) => void;
}

export interface ComposerEditorProps {
  placeholder: string;
  initialSegments?: readonly ComposerSegment[];
  onChange: (segments: ComposerSegment[]) => void;
  onKeyDown?: (event: KeyboardEvent) => boolean;
  onPasteFiles?: (files: File[]) => void;
}

function ComposerPillNodeView({ node, deleteNode, selected }: NodeViewProps) {
  const attrs = node.attrs as {
    id?: string;
    kind?: "quote" | "emoji";
    entryId?: string;
    seq?: number | null;
    snippet?: string;
    emoji?: string;
    label?: string;
  };
  const pill: ComposerPillData = {
    id: attrs.id || "pill",
    kind: attrs.kind === "emoji" ? "emoji" : "quote",
    entryId: attrs.entryId || "",
    ...(typeof attrs.seq === "number" ? { seq: attrs.seq } : {}),
    ...(attrs.snippet ? { snippet: attrs.snippet } : {}),
    ...(attrs.emoji ? { emoji: attrs.emoji } : {}),
    ...(attrs.label ? { label: attrs.label } : {}),
  };

  const tooltip = pillAccessibleLabel(pill);
  const preview = pillPreviewText(pill.snippet, pill.kind === "emoji" ? 32 : 42);

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      data-composer-pill={pill.kind}
      data-pill-seq={pill.seq !== undefined ? String(pill.seq) : undefined}
      data-pill-entry={pill.entryId || undefined}
      data-selected={selected ? "1" : undefined}
      className="pf-composer-pill"
      title={tooltip}
      aria-label={tooltip}
    >
      {pill.kind === "emoji" ? (
        <span className="pf-composer-pill-emoji" aria-hidden="true">
          {pill.emoji}
        </span>
      ) : (
        <Quote className="pf-composer-pill-icon" aria-hidden="true" strokeWidth={2} />
      )}
      {pill.seq !== undefined && <span className="pf-composer-pill-seq">#{pill.seq}</span>}
      {preview ? (
        <span className="pf-composer-pill-text">&ldquo;{preview}&rdquo;</span>
      ) : pill.kind === "emoji" && pill.label ? (
        <span className="pf-composer-pill-text">{pill.label}</span>
      ) : null}
      <button
        type="button"
        className="pf-composer-pill-remove"
        aria-label={`Remove ${pill.kind === "emoji" ? "reaction" : "quote"} pill`}
        title="Remove (Backspace)"
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          deleteNode();
        }}
      >
        <X className="size-2.5" strokeWidth={2.4} />
      </button>
    </NodeViewWrapper>
  );
}

const ComposerPillNode = Node.create({
  name: "composerPill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return {
      id: { default: "" },
      kind: { default: "quote" },
      entryId: { default: "" },
      seq: { default: null },
      snippet: { default: "" },
      emoji: { default: "" },
      label: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-composer-pill]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-composer-pill": HTMLAttributes.kind })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ComposerPillNodeView);
  },
});

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    { placeholder, initialSegments, onChange, onKeyDown, onPasteFiles },
    ref,
  ) {
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onKeyDownRef = useRef(onKeyDown);
    onKeyDownRef.current = onKeyDown;
    const onPasteFilesRef = useRef(onPasteFiles);
    onPasteFilesRef.current = onPasteFiles;
    const placeholderRef = useRef(placeholder);
    placeholderRef.current = placeholder;
    const editorRef = useRef<ReturnType<typeof useEditor>>(null);
    const [pillsOnly, setPillsOnly] = useState(() => hasOnlyComposerPills(initialSegments ?? []));

    const extensions = useMemo(
      () => [
        StarterKit.configure({
          blockquote: false,
          bold: false,
          bulletList: false,
          code: false,
          codeBlock: false,
          heading: false,
          horizontalRule: false,
          italic: false,
          link: false,
          listItem: false,
          listKeymap: false,
          orderedList: false,
          strike: false,
          trailingNode: false,
          underline: false,
          dropcursor: false,
        }),
        Placeholder.configure({
          placeholder: () => placeholderRef.current,
          showOnlyWhenEditable: true,
          emptyEditorClass: "is-editor-empty",
        }),
        ComposerPillNode,
      ],
      [],
    );

    const editor = useEditor({
      extensions,
      content: segmentsToTipTapDoc(initialSegments ?? []),
      autofocus: false,
      immediatelyRender: true,
      editorProps: {
        attributes: {
          class: "pf-composer-editor",
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": placeholder,
          spellcheck: "true",
        },
        handleKeyDown(_view, event) {
          // Never submit, trigger slash actions, or intercept keys mid-IME composition.
          if (isImeComposingKeyEvent(event)) return false;
          return onKeyDownRef.current ? onKeyDownRef.current(event) : false;
        },
        handleTextInput(view, from, to, text) {
          const cleaned = stripMacosControlAndFunctionChars(text);
          if (cleaned === text) return false;
          if (!cleaned) return true;
          view.dispatch(view.state.tr.insertText(cleaned, from, to));
          return true;
        },
        handlePaste(_view, event) {
          const files: File[] = [];
          for (const item of Array.from(event.clipboardData?.items ?? [])) {
            if (item.kind === "file") {
              const file = item.getAsFile();
              if (file) files.push(file);
            }
          }
          if (files.length === 0 && event.clipboardData?.files?.length) {
            files.push(...Array.from(event.clipboardData.files));
          }
          const plain = event.clipboardData?.getData("text/plain") ?? "";
          if (files.length > 0) {
            onPasteFilesRef.current?.(files);
            if (!plain.trim()) {
              event.preventDefault();
              return true;
            }
          }
          // Preserve single newlines as hardBreaks instead of ProseMirror's default
          // paragraph-per-line paste behavior (which doubles `\n` into `\n\n`).
          const ed = editorRef.current;
          if (ed && !ed.isDestroyed && plain.includes("\n")) {
            event.preventDefault();
            const cleaned = stripMacosControlAndFunctionChars(plain);
            const blocks = plainTextToTipTapContent(cleaned);
            const payload = blocks.length === 1 && blocks[0]?.content ? blocks[0].content : blocks;
            ed.chain().focus().insertContent(payload).run();
            return true;
          }
          return false;
        },
      },
      onUpdate({ editor: ed }) {
        const segs = tipTapDocToSegments(ed.getJSON() as TipTapJsonNode);
        setPillsOnly(hasOnlyComposerPills(segs));
        onChangeRef.current(segs);
      },
    });
    editorRef.current = editor;

    // Keep aria-label and empty placeholder synced when scope changes (Main / Branch / Project).
    // Mutate only the DOM attribute + dispatch meta so editorProps handlers are never clobbered.
    useEffect(() => {
      if (!editor || editor.isDestroyed) return;
      editor.view.dom.setAttribute("aria-label", placeholder);
      editor.view.dispatch(editor.state.tr.setMeta("placeholder-refresh", true));
    }, [editor, placeholder]);

    useImperativeHandle(
      ref,
      () => ({
        focus() {
          if (!editor || editor.isDestroyed) return;
          editor.commands.focus();
        },
        focusEnd() {
          if (!editor || editor.isDestroyed) return;
          editor.commands.focus("end");
        },
        getSegments() {
          if (!editor || editor.isDestroyed) return [];
          return tipTapDocToSegments(editor.getJSON() as TipTapJsonNode);
        },
        setSegments(segments) {
          if (!editor || editor.isDestroyed) return;
          const doc = segmentsToTipTapDoc(segments);
          editor.commands.setContent(doc, { emitUpdate: false });
          setPillsOnly(hasOnlyComposerPills(segments));
        },
        appendSegments(segments) {
          if (!editor || editor.isDestroyed) return;
          const current = tipTapDocToSegments(editor.getJSON() as TipTapJsonNode);
          const merged = appendComposerSegments(current, segments);
          editor.commands.setContent(segmentsToTipTapDoc(merged), { emitUpdate: true });
          editor.commands.focus("end");
        },
        insertPill(pillInput) {
          if (!editor || editor.isDestroyed) return;
          const pill: ComposerPillData = {
            ...pillInput,
            id: pillInput.id?.trim() ? pillInput.id : createPillId(),
          };
          const { state } = editor;
          const { from, to } = state.selection;
          const beforeText =
            from > 1 ? state.doc.textBetween(Math.max(1, from - 1), from, "\n", "\0") : "";
          const afterText =
            to < state.doc.content.size - 1
              ? state.doc.textBetween(to, Math.min(state.doc.content.size, to + 1), "\n", "\0")
              : "";
          const needLeadSpace = beforeText.length > 0 && !/\s/.test(beforeText);
          const needTrailSpace = afterText.length === 0 || !/\s/.test(afterText);

          const nodes: TipTapJsonNode[] = [];
          if (needLeadSpace) nodes.push({ type: "text", text: " " });
          nodes.push({
            type: "composerPill",
            attrs: {
              id: pill.id,
              kind: pill.kind,
              entryId: pill.entryId,
              seq: pill.seq ?? null,
              snippet: pill.snippet ?? "",
              emoji: pill.emoji ?? "",
              label: pill.label ?? "",
            },
          });
          if (needTrailSpace) nodes.push({ type: "text", text: " " });

          editor.chain().focus().insertContent(nodes).run();
        },
        setPlainText(text) {
          if (!editor || editor.isDestroyed) return;
          const segs: ComposerSegment[] = text ? [{ type: "text", text }] : [];
          editor.commands.setContent(segmentsToTipTapDoc(segs), { emitUpdate: true });
          editor.commands.focus("end");
        },
      }),
      [editor],
    );

    return (
      <div className="pf-composer-editor-wrap" data-has-pills-only={pillsOnly ? "1" : undefined}>
        <EditorContent editor={editor} />
      </div>
    );
  },
);
