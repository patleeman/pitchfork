import Link from "@tiptap/extension-link";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  ArrowLeft,
  Bold,
  Code,
  FileText,
  Heading2,
  History,
  Italic,
  Link2,
  MessageSquare,
  MessageSquarePlus,
  Plus,
  Quote,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DiffBox } from "../components/DiffBox";
import { DocumentFindBar } from "../components/DocumentFindBar";
import { MermaidBlock } from "../components/MermaidBlockNode";
import { TopicTagControl } from "../components/TopicTagControl";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import { FkdError, type ReviewNote } from "../lib/api";
import {
  addDraft,
  api,
  attempt,
  clearTabRef,
  data,
  effectiveTopicFilters,
  notify,
  removeDraft,
  retitleTab,
  setCachedPages,
  setMainSurface,
  setOverlayOpen,
  type TabProps,
  ui,
  updateDraft,
} from "../lib/app";
import { benchTabFindKey } from "../lib/document-find";
import { clockTime } from "../lib/format";
import { renderMarkdown } from "../lib/markdown";
import { decodeMermaidSource } from "../lib/mermaid-lightbox";
import { useStore } from "../lib/store";
import {
  buildTopicByPageId,
  filterPagesByTopicScope,
  formatTopicFiltersLabel,
} from "../lib/topics";
import type { PageComment, PageDetail, PageRevision, PageSummary } from "../lib/types";
import { ActionButton, Stack, Text } from "../ui";

export const PAGE_KINDS = ["all", "plan", "spec", "research", "audit", "note"] as const;
export type PageKindFilter = (typeof PAGE_KINDS)[number];

const PAGE_KIND_TABS: readonly { id: PageKindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "plan", label: "Plan" },
  { id: "spec", label: "Spec" },
  { id: "research", label: "Research" },
  { id: "audit", label: "Audit" },
  { id: "note", label: "Note" },
];

function escapeTableCell(text: string): string {
  return text
    .replace(/\|/g, "\\|")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

function serializeTable(table: HTMLElement, walkInline: (n: Node) => string): string {
  const rows = [...table.querySelectorAll("tr")];
  if (rows.length === 0) return "";
  const matrix = rows.map((tr) =>
    [...tr.children]
      .filter((c) => {
        const t = c.tagName.toLowerCase();
        return t === "th" || t === "td";
      })
      .map((cell) => escapeTableCell([...cell.childNodes].map((n) => walkInline(n)).join(""))),
  );
  const colCount = Math.max(1, ...matrix.map((r) => r.length));
  const normalize = (row: string[]) => Array.from({ length: colCount }, (_, i) => row[i] ?? "");

  const header = normalize(matrix[0] ?? []);
  const separator = Array.from({ length: colCount }, () => "---");
  const bodyRows = matrix.slice(1).map(normalize);

  const fmt = (cols: string[]) => `| ${cols.join(" | ")} |`;
  return `${[fmt(header), fmt(separator), ...bodyRows.map(fmt)].join("\n")}\n\n`;
}

export function serializeToMarkdown(root: HTMLElement): string {
  const indentBlock = (text: string, prefix: string) =>
    text
      .split("\n")
      .map((line, idx) => (idx === 0 ? line : line ? `${prefix}${line}` : ""))
      .join("\n");

  const walk = (node: Node, listDepth = 0): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (!(node instanceof HTMLElement)) return "";
    const tag = node.tagName.toLowerCase();
    const inner = () => [...node.childNodes].map((n) => walk(n, listDepth)).join("");

    switch (tag) {
      case "h1":
        return `# ${inner().trim()}\n\n`;
      case "h2":
        return `## ${inner().trim()}\n\n`;
      case "h3":
        return `### ${inner().trim()}\n\n`;
      case "h4":
        return `#### ${inner().trim()}\n\n`;
      case "p": {
        const content = inner().trim();
        return listDepth > 0 ? content : content ? `${content}\n\n` : "";
      }
      case "br":
        return "\n";
      case "strong":
      case "b":
        return `**${inner()}**`;
      case "em":
      case "i":
        return `*${inner()}*`;
      case "s":
      case "del":
        return `~~${inner()}~~`;
      case "code":
        return node.parentElement?.tagName.toLowerCase() === "pre" ? inner() : `\`${inner()}\``;
      case "div": {
        if (node.classList.contains("md-mermaid")) {
          const encoded = node.getAttribute("data-mermaid");
          const fallback = node.querySelector("pre code")?.textContent ?? "";
          const rawCode = (
            encoded !== null ? decodeMermaidSource(encoded, fallback) : fallback
          ).replace(/\n$/, "");
          return `\`\`\`mermaid\n${rawCode}\n\`\`\`\n\n`;
        }
        return inner();
      }
      case "pre": {
        const codeEl = node.querySelector("code");
        const langMatch = /language-([\w+-]+)/.exec(codeEl?.className ?? "");
        const lang = langMatch?.[1] && langMatch[1] !== "code" ? langMatch[1] : "";
        const rawCode = (codeEl?.textContent ?? node.textContent ?? "").replace(/\n$/, "");
        return `\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
      }
      case "blockquote":
        return `${inner()
          .trim()
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n")}\n\n`;
      case "hr":
        return "---\n\n";
      case "img": {
        const alt = node.getAttribute("alt") ?? "";
        const src = node.getAttribute("src") ?? "";
        return src ? `![${alt}](${src})` : "";
      }
      case "a":
        return `[${inner()}](${node.getAttribute("href") ?? ""})`;
      case "table":
        return serializeTable(node, (n) => walk(n, listDepth + 1));
      case "ul": {
        const isTasks = node.getAttribute("data-type") === "taskList";
        const pad = " ".repeat(listDepth);
        const lines = [...node.children]
          .filter((el) => el.tagName.toLowerCase() === "li")
          .map((li) => {
            const bullet = isTasks
              ? `- [${li.getAttribute("data-checked") === "true" ? "x" : " "}] `
              : "- ";
            // CommonMark aligns continuation blocks under the list marker width (`- ` -> 2).
            const markerWidth = 2;
            return `${pad}${bullet}${serializeListItem(li as HTMLElement, listDepth + markerWidth)}`;
          })
          .join("\n");
        return listDepth > 0 ? `\n${lines}` : `${lines}\n\n`;
      }
      case "ol": {
        const pad = " ".repeat(listDepth);
        const lines = [...node.children]
          .filter((el) => el.tagName.toLowerCase() === "li")
          .map((li, i) => {
            const bullet = `${i + 1}. `;
            return `${pad}${bullet}${serializeListItem(li as HTMLElement, listDepth + bullet.length)}`;
          })
          .join("\n");
        return listDepth > 0 ? `\n${lines}` : `${lines}\n\n`;
      }
      default:
        return inner();
    }
  };

  const collapseBlankLinesOutsideFences = (text: string, maxNewlines: number): string => {
    const replacement = "\n".repeat(maxNewlines);
    const re = new RegExp(`\\n{${maxNewlines + 1},}`, "g");
    return text
      .split(/(```[\s\S]*?```)/g)
      .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(re, replacement)))
      .join("");
  };

  const serializeListItem = (
    li: HTMLElement,
    contentIndentSpaces: number,
    isAfterContent = false,
  ): string => {
    const pad = " ".repeat(contentIndentSpaces);
    const parts: { text: string; preIndented: boolean }[] = [];
    for (const child of li.childNodes) {
      if (child instanceof HTMLElement) {
        const t = child.tagName.toLowerCase();
        if (t === "label" && child.querySelector('input[type="checkbox"]')) continue;
        if (t === "ul" || t === "ol") {
          parts.push({ text: walk(child, contentIndentSpaces), preIndented: true });
          continue;
        }
        if (t === "div" && !child.classList.contains("md-mermaid")) {
          const inner = serializeListItem(
            child,
            contentIndentSpaces,
            isAfterContent || parts.length > 0,
          );
          if (inner) parts.push({ text: inner, preIndented: true });
          continue;
        }
      }
      const chunk = walk(child, contentIndentSpaces).trim();
      if (chunk) parts.push({ text: chunk, preIndented: false });
    }
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (part.preIndented) {
        out.push(part.text.replace(/^\n+/, ""));
      } else {
        const normalized = collapseBlankLinesOutsideFences(part.text, 1);
        const indented =
          i === 0 && !isAfterContent
            ? indentBlock(normalized, pad)
            : normalized
                .split("\n")
                .map((line) => (line ? `${pad}${line}` : ""))
                .join("\n");
        out.push(indented);
      }
    }
    return isAfterContent ? out.join("\n").replace(/\s+$/, "") : out.join("\n").trim();
  };

  const raw = [...root.childNodes].map((n) => walk(n, 0)).join("");
  return collapseBlankLinesOutsideFences(raw, 2).trim();
}

function stripLeadingH1(md: string, pageTitle: string): string {
  const trimmed = md.trimStart();
  const match = /^#\s+(.+?)\r?\n+/.exec(trimmed);
  if (match && match[1]?.trim().toLowerCase() === pageTitle.trim().toLowerCase()) {
    return trimmed.slice(match[0].length);
  }
  return md;
}

const SLASH_BLOCKS = [
  { id: "h1", label: "Heading 1", desc: "Large section title" },
  { id: "h2", label: "Heading 2", desc: "Subsection heading" },
  { id: "bullet", label: "Bullet list", desc: "Unordered list" },
  { id: "task", label: "Task list", desc: "Checkable task items" },
  { id: "table", label: "Table", desc: "3×3 Markdown table" },
  { id: "quote", label: "Quote", desc: "Callout blockquote" },
  { id: "code", label: "Code block", desc: "Monospace code fence" },
  { id: "mermaid", label: "Mermaid diagram", desc: "Flowchart or sequence diagram" },
  { id: "hr", label: "Divider", desc: "Horizontal rule" },
];

interface CommentThreadItem {
  id: string;
  isDraft: boolean;
  quote?: string;
  body: string;
  author: string;
  createdAt?: string;
}

interface AnchoredCommentGroup {
  key: string;
  top: number;
  items: CommentThreadItem[];
}

export function PageTab({ tab, active }: TabProps) {
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [page, setPage] = useState<PageDetail | null>(null);
  const [title, setTitle] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revisions, setRevisions] = useState<PageRevision[]>([]);
  const [diffText, setDiffText] = useState("");

  // Collection filters
  const [collectionQuery, setCollectionQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<PageKindFilter>("all");
  const topics = useStore(data, (s) => s.topics);
  const topicFiltersKey = useStore(ui, (s) => effectiveTopicFilters(s).join("\0"));
  const topicFilters = useMemo(
    () => (topicFiltersKey ? topicFiltersKey.split("\0") : []),
    [topicFiltersKey],
  );
  const [showAllForTopic, setShowAllForTopic] = useState<string | null>(null);
  const showAllScope = Boolean(topicFiltersKey && showAllForTopic === topicFiltersKey);

  const scopeLabel = useMemo(
    () => formatTopicFiltersLabel(topicFilters, topics),
    [topicFilters, topics],
  );
  const topicByPageId = useMemo(() => buildTopicByPageId(topics, pages), [topics, pages]);

  // Floating comment popover & inline composer
  const [headerCommentsOpen, setHeaderCommentsOpen] = useState(false);
  const [activeAnchorKey, setActiveAnchorKey] = useState<string | null>(null);
  const [anchoredGroups, setAnchoredGroups] = useState<AnchoredCommentGroup[]>([]);
  const [commentComposer, setCommentComposer] = useState<{
    top: number;
    left: number;
    quote: string;
    body: string;
  } | null>(null);

  const [bubble, setBubble] = useState<{
    top: number;
    left: number;
    quote: string;
    flipped?: boolean;
  } | null>(null);
  const [slashMenu, setSlashMenu] = useState<{
    top: number;
    left: number;
    anchorTop: number;
    anchorBottom: number;
    flipped?: boolean;
  } | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const docWrapRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const headerPopoverRef = useRef<HTMLDivElement>(null);
  const anchorPopoverRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);

  const loadedPageIdRef = useRef<string | null>(null);
  const loadedPageRevRef = useRef<string | null>(null);
  const loadGenRef = useRef(0);
  const editGenRef = useRef(0);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const artifactsRev = useStore(data, (s) => s.artifactsRev);
  const drafts = useStore(ui, (s) => s.drafts);

  const pageDrafts = useMemo(
    () => (page ? drafts.filter((d) => d.artifactKind === "page" && d.artifactId === page.id) : []),
    [drafts, page],
  );

  const openComments = useMemo(
    () =>
      (page?.comments ?? []).filter(
        (c) => c.status !== "resolved" && c.state !== "resolved" && c.state !== "draft",
      ),
    [page?.comments],
  );

  const allActiveNotes = useMemo<CommentThreadItem[]>(() => {
    const draftItems: CommentThreadItem[] = pageDrafts.map((d: ReviewNote) => ({
      id: d.id,
      isDraft: true,
      ...(d.quote ? { quote: d.quote } : {}),
      body: d.body,
      author: "Draft",
    }));
    const commentItems: CommentThreadItem[] = openComments.map((c: PageComment) => ({
      id: c.id,
      isDraft: false,
      ...(c.quote ? { quote: c.quote } : {}),
      body: c.body,
      author: c.author,
      createdAt: c.createdAt,
    }));
    return [...draftItems, ...commentItems];
  }, [pageDrafts, openComments]);

  const anyCommentOverlayOpen =
    headerCommentsOpen || activeAnchorKey !== null || commentComposer !== null;

  useEffect(() => {
    setOverlayOpen(`page-comments-${tab.id}`, anyCommentOverlayOpen);
    return () => setOverlayOpen(`page-comments-${tab.id}`, false);
  }, [tab.id, anyCommentOverlayOpen]);

  useEffect(() => {
    if (!headerCommentsOpen && !activeAnchorKey) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        headerCommentsOpen &&
        headerPopoverRef.current &&
        !headerPopoverRef.current.contains(target)
      ) {
        setHeaderCommentsOpen(false);
      }
      if (
        activeAnchorKey &&
        anchorPopoverRef.current &&
        !anchorPopoverRef.current.contains(target)
      ) {
        setActiveAnchorKey(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setHeaderCommentsOpen(false);
        setActiveAnchorKey(null);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [headerCommentsOpen, activeAnchorKey]);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: false }),
      MermaidBlock,
      Link.configure({ openOnClick: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({
        placeholder: "Write freely… select text to format or comment, or type / for blocks.",
      }),
    ],
    content: "",
    onUpdate({ editor: ed }) {
      editGenRef.current += 1;
      setDirty(true);
      const { from } = ed.state.selection;
      const textBefore = ed.state.doc.textBetween(Math.max(0, from - 2), from, "\n");
      const currentBlock = ed.state.selection.$from.parent.textContent;
      if (currentBlock === "/" && textBefore.endsWith("/")) {
        const coords = ed.view.coordsAtPos(from);
        const container = scrollRef.current;
        if (container) {
          const containerRect = container.getBoundingClientRect();
          const scrollTop = container.scrollTop;
          const approxMenuH = slashMenuRef.current?.offsetHeight ?? 290;
          const visibleBottom = Math.min(containerRect.bottom, window.innerHeight);
          const spaceBelow = visibleBottom - coords.bottom;
          const spaceAbove = coords.top - containerRect.top;
          const openUp = spaceBelow < approxMenuH + 12 && spaceAbove > spaceBelow;
          const anchorTop = coords.top - containerRect.top + scrollTop;
          const anchorBottom = coords.bottom - containerRect.top + scrollTop;
          const top = openUp ? Math.max(8, anchorTop - approxMenuH - 6) : anchorBottom + 6;
          const clampedLeft = Math.max(
            16,
            Math.min(Math.max(16, containerRect.width - 236), coords.left - containerRect.left),
          );
          setSlashMenu({ top, left: clampedLeft, anchorTop, anchorBottom, flipped: openUp });
        }
      } else {
        setSlashMenu(null);
      }
    },
    onSelectionUpdate({ editor: ed }) {
      const { from, to, empty } = ed.state.selection;
      if (empty || to - from < 1) {
        setBubble(null);
        return;
      }
      const quote = ed.state.doc.textBetween(from, to, " ").trim();
      if (!quote) {
        setBubble(null);
        return;
      }
      const startCoords = ed.view.coordsAtPos(from);
      const endCoords = ed.view.coordsAtPos(to);
      const container = scrollRef.current;
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      const scrollTop = container.scrollTop;
      const midX = (startCoords.left + endCoords.right) / 2 - containerRect.left;
      const aboveTop = startCoords.top - containerRect.top + scrollTop - 44;

      const titleBottom = titleInputRef.current
        ? titleInputRef.current.getBoundingClientRect().bottom - containerRect.top + scrollTop + 6
        : 54;
      const tooCloseToTop = startCoords.top - containerRect.top < 52 || aboveTop < titleBottom;
      const top = tooCloseToTop ? endCoords.bottom - containerRect.top + scrollTop + 8 : aboveTop;

      const halfWidth = (bubbleRef.current?.offsetWidth ?? 272) / 2 + 12;
      const clampedLeft = Math.max(halfWidth, Math.min(containerRect.width - halfWidth, midX));

      setBubble({
        top: Math.max(8, top),
        left: clampedLeft,
        quote: quote.slice(0, 140),
        flipped: tooCloseToTop,
      });
    },
  });

  useLayoutEffect(() => {
    if (!bubble || !bubbleRef.current || !scrollRef.current) return;
    const w = bubbleRef.current.offsetWidth;
    const containerW = scrollRef.current.clientWidth;
    const half = w / 2 + 12;
    const clamped = Math.max(half, Math.min(containerW - half, bubble.left));
    if (Math.abs(clamped - bubble.left) > 1) {
      setBubble((b) => (b ? { ...b, left: clamped } : null));
    }
  }, [bubble]);

  useLayoutEffect(() => {
    if (!slashMenu || !slashMenuRef.current || !scrollRef.current) return;
    const container = scrollRef.current;
    const menuH = slashMenuRef.current.offsetHeight;
    if (menuH <= 0) return;
    const containerRect = container.getBoundingClientRect();
    const visibleBottom = Math.min(containerRect.bottom, window.innerHeight);
    const cursorBottomClient = containerRect.top + (slashMenu.anchorBottom - container.scrollTop);
    const cursorTopClient = containerRect.top + (slashMenu.anchorTop - container.scrollTop);
    const spaceBelow = visibleBottom - cursorBottomClient;
    const spaceAbove = cursorTopClient - containerRect.top;
    const shouldFlip = spaceBelow < menuH + 12 && spaceAbove > spaceBelow;
    const desiredTop = shouldFlip
      ? Math.max(8, slashMenu.anchorTop - menuH - 6)
      : slashMenu.anchorBottom + 6;
    if (shouldFlip !== Boolean(slashMenu.flipped) || Math.abs(desiredTop - slashMenu.top) > 1) {
      setSlashMenu((cur) => (cur ? { ...cur, top: desiredTop, flipped: shouldFlip } : null));
    }
  }, [slashMenu]);

  // Measure subtle inline margin anchor positions for commented passages (no 2-column split!)
  const recomputeAnchors = useCallback(() => {
    const wrap = docWrapRef.current;
    if (!wrap || !editor || allActiveNotes.length === 0) {
      setAnchoredGroups([]);
      return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    const blocks = [
      ...editor.view.dom.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, blockquote, tr"),
    ];
    const buckets = new Map<number, CommentThreadItem[]>();
    for (const item of allActiveNotes) {
      const needle = (item.quote ?? "").trim().toLowerCase().slice(0, 48);
      if (!needle) continue;
      const match = blocks.find((el) => (el.textContent ?? "").toLowerCase().includes(needle));
      if (!match) continue;
      const top = Math.max(
        0,
        Math.round((match.getBoundingClientRect().top - wrapRect.top) / 28) * 28,
      );
      const list = buckets.get(top);
      if (list) list.push(item);
      else buckets.set(top, [item]);
    }
    const groups: AnchoredCommentGroup[] = [...buckets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([top, items]) => ({ key: `band-${top}`, top, items }));
    setAnchoredGroups(groups);
  }, [editor, allActiveNotes]);

  useEffect(() => {
    if (!page) {
      setAnchoredGroups([]);
      return;
    }
    const timer = setTimeout(recomputeAnchors, 60);
    window.addEventListener("resize", recomputeAnchors);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", recomputeAnchors);
    };
  }, [page, recomputeAnchors]);

  const loadPage = useCallback(
    async (id: string, preserveSelection = false, onlyIfClean = false) => {
      const gen = ++loadGenRef.current;
      const editGenAtStart = editGenRef.current;
      const detail = await attempt("Load page failed", () => api().readPage(id));
      if (!detail || gen !== loadGenRef.current) return;
      if (onlyIfClean && (dirtyRef.current || editGenRef.current !== editGenAtStart)) return;
      loadedPageIdRef.current = detail.id;
      loadedPageRevRef.current = detail.rev;
      setPage(detail);
      setTitle(detail.title);
      setDirty(false);
      setHistoryOpen(false);
      setHeaderCommentsOpen(false);
      setActiveAnchorKey(null);
      setCommentComposer(null);
      retitleTab(tab.id, detail.title, detail.id);
      if (editor) {
        const sel = preserveSelection ? editor.state.selection : null;
        editor.commands.setContent(
          renderMarkdown(stripLeadingH1(detail.body, detail.title), { entityPills: false }),
          { emitUpdate: false },
        );
        if (sel) {
          const maxPos = editor.state.doc.content.size;
          editor.commands.setTextSelection({
            from: Math.min(sel.from, maxPos),
            to: Math.min(sel.to, maxPos),
          });
        }
      }
    },
    [editor, tab.id],
  );

  // Sync collection vs open page view with `tab.ref`
  useEffect(() => {
    let cancelled = false;
    void artifactsRev;
    const editGenBeforeList = editGenRef.current;

    if (!tab.ref) {
      loadedPageIdRef.current = null;
      loadedPageRevRef.current = null;
      setPage(null);
      setHistoryOpen(false);
      setHeaderCommentsOpen(false);
      setActiveAnchorKey(null);
      setCommentComposer(null);
    }

    (async () => {
      try {
        const list = await api().listPages();
        if (cancelled) return;
        setPages(list);
        setCachedPages(list);
        if (!tab.ref) return;
        const currentId = loadedPageIdRef.current;
        if (currentId !== tab.ref) {
          await loadPage(tab.ref, false, false);
        } else if (!dirtyRef.current && editGenRef.current === editGenBeforeList) {
          const summary = list.find((p) => p.id === tab.ref);
          if (summary && loadedPageRevRef.current && summary.rev !== loadedPageRevRef.current) {
            await loadPage(tab.ref, true, true);
          }
        }
      } catch {
        // pages extension optional
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [artifactsRev, tab.ref, loadPage]);

  useEffect(() => {
    if (page && editor && editor.isEmpty && page.body && !dirtyRef.current) {
      editor.commands.setContent(
        renderMarkdown(stripLeadingH1(page.body, page.title), { entityPills: false }),
        { emitUpdate: false },
      );
    }
  }, [editor, page]);

  useEffect(() => {
    if (commentComposer) {
      setTimeout(() => composerInputRef.current?.focus(), 10);
    }
  }, [commentComposer]);

  const backToCollection = () => {
    loadedPageIdRef.current = null;
    loadedPageRevRef.current = null;
    setPage(null);
    setDirty(false);
    setHistoryOpen(false);
    setHeaderCommentsOpen(false);
    setActiveAnchorKey(null);
    setCommentComposer(null);
    clearTabRef(tab.id, "Pages");
  };

  const savePage = async () => {
    if (!page || !editor) return;
    setSaving(true);
    const saveGen = editGenRef.current;
    try {
      const bodyMd = serializeToMarkdown(editor.view.dom);
      const nextTitle = title.trim() || page.title;
      const md = `# ${nextTitle}\n\n${bodyMd}`;
      try {
        const updated = await api().editPage(page.id, page.rev, md, nextTitle);
        loadedPageRevRef.current = updated.rev;
        setPage(updated);
        if (editGenRef.current === saveGen) setDirty(false);
        retitleTab(tab.id, updated.title, updated.id);
        notify("Page saved");
      } catch (err) {
        if (err instanceof FkdError && err.status === 409) {
          const revHint = err.latestRev ? ` (latest ${err.latestRev.slice(0, 7)})` : "";
          notify(`Save conflict${revHint} — reload or review revisions before saving`, "error");
        } else {
          notify(`Save page failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const createNewPage = async () => {
    const targetTopicId = !showAllScope && topicFilters.length === 1 ? topicFilters[0] : undefined;
    const created = await attempt("Create page failed", () =>
      api().createPage("Untitled page", "# Untitled page\n\n", targetTopicId),
    );
    if (!created) return;
    setPages((prev) => [created, ...prev]);
    await loadPage(created.id);
  };

  const openHistory = async () => {
    if (!page) return;
    const next = !historyOpen;
    setHistoryOpen(next);
    if (!next) return;
    const revs = await attempt("Load revisions failed", () => api().pageRevisions(page.id));
    if (revs) setRevisions(revs);
    const diff = await attempt("Load diff failed", () => api().pageDiff(page.id));
    if (diff) setDiffText(diff.diff);
  };

  const insertSlashBlock = (id: string) => {
    if (!editor) return;
    const { from } = editor.state.selection;
    editor
      .chain()
      .focus()
      .deleteRange({ from: Math.max(0, from - 1), to: from })
      .run();
    switch (id) {
      case "h1":
        editor.chain().focus().toggleHeading({ level: 1 }).run();
        break;
      case "h2":
        editor.chain().focus().toggleHeading({ level: 2 }).run();
        break;
      case "bullet":
        editor.chain().focus().toggleBulletList().run();
        break;
      case "task":
        editor.chain().focus().toggleTaskList().run();
        break;
      case "table":
        editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
        break;
      case "quote":
        editor.chain().focus().toggleBlockquote().run();
        break;
      case "code":
        editor.chain().focus().toggleCodeBlock().run();
        break;
      case "mermaid":
        editor
          .chain()
          .focus()
          .insertContent({
            type: "mermaidBlock",
            attrs: { code: 'flowchart LR\n  A["Start"] --> B["End"]' },
          })
          .run();
        break;
      case "hr":
        editor.chain().focus().setHorizontalRule().run();
        break;
    }
    setSlashMenu(null);
  };

  const openSelectionCommentComposer = () => {
    if (!page || !bubble) return;
    const containerW = scrollRef.current?.clientWidth ?? 640;
    const clampedLeft = Math.max(16, Math.min(containerW - 316, bubble.left - 150));
    setCommentComposer({
      top: bubble.top + 38,
      left: clampedLeft,
      quote: bubble.quote,
      body: "",
    });
    setBubble(null);
  };

  const submitCommentDraft = () => {
    if (!page || !commentComposer) return;
    const trimmed = commentComposer.body.trim();
    if (!trimmed) return;
    addDraft({
      artifactKind: "page",
      artifactId: page.id,
      artifactTitle: page.title,
      quote: commentComposer.quote,
      body: trimmed,
    });
    setCommentComposer(null);
    notify("Added draft comment to review tray");
  };

  const filteredPages = useMemo(() => {
    const q = collectionQuery.trim().toLowerCase();
    const scoped =
      topicFilters.length > 0 && !showAllScope
        ? filterPagesByTopicScope(pages, topicFilters, topics)
        : pages;
    return [...scoped]
      .filter((p) => {
        if (kindFilter !== "all" && (p.kind || "note").toLowerCase() !== kindFilter) return false;
        if (!q) return true;
        return (
          p.title.toLowerCase().includes(q) ||
          (p.relPath || "").toLowerCase().includes(q) ||
          (p.bodyPreview || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }, [pages, collectionQuery, kindFilter, topicFilters, showAllScope, topics]);

  const draftCountByPage = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of drafts) {
      if (d.artifactKind === "page") {
        map.set(d.artifactId, (map.get(d.artifactId) ?? 0) + 1);
      }
    }
    return map;
  }, [drafts]);

  // ----- No Page Selected: point straight to unified Library -----------------------------
  if (!tab.ref && !page) {
    return (
      <div className="flex h-full min-h-0 flex-1 items-center justify-center bg-background p-6">
        <Stack gap="sm" align="center" className="max-w-sm text-center">
          <FileText className="size-6 text-subtle-foreground" strokeWidth={1.5} />
          <Text variant="heading" tone="heading">
            Browse pages in Library
          </Text>
          <Text variant="secondary" tone="muted">
            Pages and Designs now live together in the unified Library view.
          </Text>
          <Stack gap="xs" className="mt-2 flex-row items-center">
            <ActionButton variant="secondary" onClick={() => setMainSurface("library")}>
              Open Library
            </ActionButton>
            <ActionButton variant="primary" onClick={() => void createNewPage()}>
              <Plus className="size-3.5" />
              <span>New Page</span>
            </ActionButton>
          </Stack>
        </Stack>
      </div>
    );
  }

  // ----- Open Page View (Full-width, zero persistent right comment rail!) --------------
  const totalNotes = allActiveNotes.length;
  const hasDrafts = pageDrafts.length > 0;
  const activeAnchorGroup = anchoredGroups.find((g) => g.key === activeAnchorKey) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Quiet Page Context Bar — ← Pages breadcrumb + monochrome icons + floating comment pill only when >0 */}
      <div className="relative flex h-9 shrink-0 items-center gap-1.5 border-b border-border-seam/60 bg-background px-3.5 select-none">
        <button
          type="button"
          onClick={backToCollection}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          title="Back to Pages collection"
        >
          <ArrowLeft className="size-3.5" strokeWidth={1.75} />
          <span>Pages</span>
        </button>

        {page?.relPath && (
          <>
            <span className="text-xs text-subtle-foreground/60">/</span>
            <span className="min-w-0 truncate font-mono text-[11.5px] text-subtle-foreground">
              {page.relPath}
            </span>
          </>
        )}

        {page && (
          <TopicTagControl
            kind="page"
            assetId={page.id}
            currentTopic={topicByPageId.get(page.id) ?? null}
          />
        )}

        <div className="flex-1" />

        {totalNotes > 0 && (
          <div className="relative" ref={headerPopoverRef}>
            <button
              type="button"
              onClick={() => setHeaderCommentsOpen((o) => !o)}
              aria-expanded={headerCommentsOpen}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors",
                hasDrafts
                  ? "border-attention/40 bg-surface-attention text-warning-text hover:bg-surface-attention/80"
                  : "border-border-seam bg-surface-raised text-muted-foreground hover:bg-state-hover hover:text-foreground",
              )}
              title="View page comments"
            >
              <MessageSquare className="size-3" />
              <span className="tabular-nums">
                {totalNotes} {totalNotes === 1 ? "comment" : "comments"}
              </span>
            </button>

            {headerCommentsOpen && (
              <div
                role="dialog"
                aria-label="Page comments"
                className="absolute top-[calc(100%+6px)] right-0 z-40 w-80 max-h-[420px] overflow-y-auto rounded-lg border border-border bg-popover p-2.5 text-popover-foreground shadow-xl"
              >
                <div className="mb-2 flex items-center justify-between px-1">
                  <span className="text-[11px] font-medium text-subtle-foreground">
                    Comments ({totalNotes})
                  </span>
                  <button
                    type="button"
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                    onClick={() => setHeaderCommentsOpen(false)}
                    aria-label="Close comments"
                  >
                    <X className="size-3" />
                  </button>
                </div>
                <div className="flex flex-col gap-2">
                  {allActiveNotes.map((item) =>
                    item.isDraft ? (
                      <div
                        key={item.id}
                        className="rounded-md border border-attention/35 bg-surface-attention p-2.5 text-xs"
                      >
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-warning-text">Draft</span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-5"
                            onClick={() => removeDraft(item.id)}
                            title="Remove draft"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                        {item.quote && (
                          <div className="mb-1.5 rounded-[5px] bg-[var(--sem-warning-surface)] px-2 py-1 text-[11px] italic text-foreground/80">
                            {item.quote}
                          </div>
                        )}
                        <textarea
                          rows={2}
                          className="w-full resize-y bg-transparent text-xs text-foreground focus:outline-none"
                          value={item.body}
                          onChange={(e) => updateDraft(item.id, e.target.value)}
                        />
                      </div>
                    ) : (
                      <div key={item.id} className="rounded-md bg-surface-recessed p-2.5 text-xs">
                        <div className="mb-1 flex items-center justify-between text-[11px] text-subtle-foreground">
                          <span className="font-medium text-foreground/85">{item.author}</span>
                          {item.createdAt && (
                            <span className="tabular-nums">{clockTime(item.createdAt)}</span>
                          )}
                        </div>
                        {item.quote && (
                          <div className="mb-1.5 rounded-[5px] bg-surface-recessed px-2 py-1 text-[11px] italic text-muted-foreground">
                            {item.quote}
                          </div>
                        )}
                        <div className="leading-relaxed text-foreground/90">{item.body}</div>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void createNewPage()}
          title="New page"
          aria-label="New page"
        >
          <Plus className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={historyOpen}
          onClick={() => void openHistory()}
          title="Revision history and diff"
          aria-label="Revision history"
        >
          <History className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          className="relative"
          disabled={!dirty || saving}
          onClick={() => void savePage()}
          title={saving ? "Saving…" : dirty ? "Save page changes" : "All changes saved"}
          aria-label="Save page"
        >
          <Save className="size-3.5" />
          {dirty && (
            <span
              className="absolute top-1 right-1 size-1.5 rounded-full bg-timeline-accent"
              aria-hidden="true"
            />
          )}
        </Button>
      </div>

      {historyOpen && page && (
        <div className="max-h-52 shrink-0 overflow-y-auto border-b border-border-seam bg-surface-raised px-4 py-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <strong className="font-mono text-xs font-medium text-foreground">
              Revisions · {page.rev.slice(0, 7)}
            </strong>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-5"
              onClick={() => setHistoryOpen(false)}
              aria-label="Close history"
            >
              <X className="size-3" />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            {revisions.map((r) => (
              <div key={r.sha} className="flex items-center gap-2 text-xs">
                <code className="font-mono text-[11px] text-timeline-accent">
                  {r.sha.slice(0, 7)}
                </code>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.message}</span>
                <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
                  {clockTime(r.createdAt)}
                </span>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={async () => {
                    const restored = await attempt("Restore failed", () =>
                      api().restorePage(page.id, r.sha),
                    );
                    if (restored) {
                      setPage(restored);
                      setDirty(false);
                      editor?.commands.setContent(
                        renderMarkdown(stripLeadingH1(restored.body, restored.title), {
                          entityPills: false,
                        }),
                        { emitUpdate: false },
                      );
                      notify(`Restored ${r.sha.slice(0, 7)}`);
                    }
                  }}
                >
                  <RotateCcw className="size-3" />
                  <span>Restore</span>
                </Button>
              </div>
            ))}
          </div>
          {diffText && <DiffBox text={diffText} />}
        </div>
      )}

      {/* Full-width calm document pane */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <DocumentFindBar
          targetKey={benchTabFindKey(tab.id)}
          active={active}
          contentRef={docWrapRef}
          scrollRef={scrollRef}
          contentKey={`${page?.id ?? ""}:${page?.rev ?? ""}`}
          placeholder="Find in page…"
          ariaLabel="Find in page"
        />
        <div className="relative min-h-0 flex-1 overflow-y-auto px-7 py-6" ref={scrollRef}>
          {/* Floating Selection Bubble Bar */}
          {bubble && editor && (
            <div
              ref={bubbleRef}
              className="absolute z-30 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              role="toolbar"
              aria-label="Selection formatting"
              style={{ top: bubble.top, left: bubble.left }}
              onMouseDown={(e) => e.preventDefault()}
            >
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("bold") && "bg-state-active text-foreground",
                )}
                onClick={() => editor.chain().focus().toggleBold().run()}
                title="Bold"
              >
                <Bold className="size-3.5" />
              </button>
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("italic") && "bg-state-active text-foreground",
                )}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                title="Italic"
              >
                <Italic className="size-3.5" />
              </button>
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("code") && "bg-state-active text-foreground",
                )}
                onClick={() => editor.chain().focus().toggleCode().run()}
                title="Inline code"
              >
                <Code className="size-3.5" />
              </button>
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("heading", { level: 2 }) && "bg-state-active text-foreground",
                )}
                onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
                title="Heading 2"
              >
                <Heading2 className="size-3.5" />
              </button>
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("blockquote") && "bg-state-active text-foreground",
                )}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
                title="Quote"
              >
                <Quote className="size-3.5" />
              </button>
              <button
                type="button"
                className={cn(
                  "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  editor.isActive("link") && "bg-state-active text-foreground",
                )}
                onClick={() => {
                  const href = window.prompt("Link URL", "https://");
                  if (href && /^(?:https?:\/\/|mailto:)/i.test(href.trim())) {
                    editor.chain().focus().setLink({ href: href.trim() }).run();
                  }
                }}
                title="Link"
              >
                <Link2 className="size-3.5" />
              </button>
              <span className="mx-1 h-4 w-px bg-border-seam" />
              <button
                type="button"
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-xs font-medium text-warning-text transition-colors hover:bg-surface-attention"
                onClick={openSelectionCommentComposer}
                title="Add draft review comment"
              >
                <MessageSquarePlus className="size-3.5" />
                <span>Comment</span>
              </button>
            </div>
          )}

          {/* Lightweight Floating Comment Draft Composer */}
          {commentComposer && (
            <div
              role="dialog"
              aria-label="New comment draft"
              className="absolute z-40 w-[300px] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-xl"
              style={{ top: commentComposer.top, left: commentComposer.left }}
            >
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-warning-text">
                <span>Draft comment</span>
                <button
                  type="button"
                  className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                  onClick={() => setCommentComposer(null)}
                  aria-label="Cancel comment"
                >
                  <X className="size-3" />
                </button>
              </div>
              <div className="mb-2 line-clamp-2 rounded-[5px] bg-[var(--sem-warning-surface)] px-2 py-1 text-[11px] italic text-muted-foreground">
                {commentComposer.quote}
              </div>
              <textarea
                ref={composerInputRef}
                rows={3}
                className="w-full resize-none rounded-md border border-border bg-background p-2 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                placeholder="Write a review note… (⌘↵ to add)"
                value={commentComposer.body}
                onChange={(e) =>
                  setCommentComposer((c) => (c ? { ...c, body: e.target.value } : null))
                }
                onKeyDown={(e) => {
                  if (e.key === "Escape") setCommentComposer(null);
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    submitCommentDraft();
                  }
                }}
              />
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button variant="ghost" size="xs" onClick={() => setCommentComposer(null)}>
                  Cancel
                </Button>
                <Button
                  variant="default"
                  size="xs"
                  disabled={!commentComposer.body.trim()}
                  onClick={submitCommentDraft}
                >
                  Add draft
                </Button>
              </div>
            </div>
          )}

          {/* Slash Block Insert Menu */}
          {slashMenu && (
            <div
              ref={slashMenuRef}
              className="absolute z-30 w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              style={{ top: slashMenu.top, left: slashMenu.left }}
            >
              <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">
                Insert block
              </div>
              {SLASH_BLOCKS.map((blk) => (
                <button
                  key={blk.id}
                  type="button"
                  className="flex w-full cursor-pointer flex-col rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertSlashBlock(blk.id);
                  }}
                >
                  <span className="font-medium text-foreground">{blk.label}</span>
                  <span className="text-[11px] text-subtle-foreground">{blk.desc}</span>
                </button>
              ))}
            </div>
          )}

          <div className="relative mx-auto max-w-3xl" ref={docWrapRef}>
            <input
              ref={titleInputRef}
              className="mb-4 w-full bg-transparent text-2xl font-semibold tracking-tight text-foreground placeholder:text-subtle-foreground focus:outline-none"
              value={title}
              placeholder="Page title"
              onChange={(e) => {
                editGenRef.current += 1;
                setTitle(e.target.value);
                setDirty(true);
              }}
            />

            <div className="pf-tiptap">
              <EditorContent editor={editor} />
            </div>

            {/* Subtle floating inline anchor pills next to commented passages (zero persistent rail!) */}
            {anchoredGroups.map((group) => {
              const hasGroupDraft = group.items.some((i) => i.isDraft);
              const open = activeAnchorKey === group.key;
              return (
                <div
                  key={group.key}
                  className="pointer-events-auto absolute right-0 z-20"
                  style={{ top: group.top }}
                >
                  <button
                    type="button"
                    onClick={() => setActiveAnchorKey(open ? null : group.key)}
                    className={cn(
                      "inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border px-1.5 text-[10.5px] font-medium shadow-2xs transition-colors",
                      hasGroupDraft
                        ? "border-attention/45 bg-surface-attention text-warning-text"
                        : "border-border bg-popover/95 text-muted-foreground hover:text-foreground",
                    )}
                    title={`${group.items.length} comment${group.items.length === 1 ? "" : "s"} on this passage`}
                  >
                    <MessageSquare className="size-2.5" />
                    <span className="tabular-nums">{group.items.length}</span>
                  </button>
                </div>
              );
            })}

            {activeAnchorGroup && (
              <div
                ref={anchorPopoverRef}
                role="dialog"
                aria-label="Anchored passage comments"
                className="absolute right-0 z-40 mt-6 w-72 rounded-lg border border-border bg-popover p-2.5 text-popover-foreground shadow-xl"
                style={{ top: activeAnchorGroup.top }}
              >
                <div className="mb-1.5 flex items-center justify-between px-0.5">
                  <span className="text-[11px] font-medium text-subtle-foreground">
                    Passage notes
                  </span>
                  <button
                    type="button"
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                    onClick={() => setActiveAnchorKey(null)}
                    aria-label="Close passage comments"
                  >
                    <X className="size-3" />
                  </button>
                </div>
                <div className="flex flex-col gap-2">
                  {activeAnchorGroup.items.map((item) =>
                    item.isDraft ? (
                      <div
                        key={item.id}
                        className="rounded-md border border-attention/35 bg-surface-attention p-2 text-xs"
                      >
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-warning-text">Draft</span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-5"
                            onClick={() => removeDraft(item.id)}
                            title="Remove draft"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                        {item.quote && (
                          <div className="mb-1 rounded-[5px] bg-[var(--sem-warning-surface)] px-2 py-1 text-[11px] italic text-foreground/80">
                            {item.quote}
                          </div>
                        )}
                        <textarea
                          rows={2}
                          className="w-full resize-y bg-transparent text-xs text-foreground focus:outline-none"
                          value={item.body}
                          onChange={(e) => updateDraft(item.id, e.target.value)}
                        />
                      </div>
                    ) : (
                      <div key={item.id} className="rounded-md bg-surface-recessed p-2 text-xs">
                        <div className="mb-1 flex items-center justify-between text-[11px] text-subtle-foreground">
                          <span className="font-medium text-foreground/85">{item.author}</span>
                          {item.createdAt && (
                            <span className="tabular-nums">{clockTime(item.createdAt)}</span>
                          )}
                        </div>
                        {item.quote && (
                          <div className="mb-1 rounded-[5px] bg-surface-recessed px-2 py-1 text-[11px] italic text-muted-foreground">
                            {item.quote}
                          </div>
                        )}
                        <div className="leading-relaxed text-foreground/90">{item.body}</div>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default PageTab;
