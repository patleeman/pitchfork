import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  FileWarning,
  RefreshCw,
  Save,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DocumentFindBar } from "../components/DocumentFindBar";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import { FkdError } from "../lib/api";
import { api, notify, replaceTab, type TabProps } from "../lib/app";
import { benchTabFindKey } from "../lib/document-find";
import { highlightCodeLines, hydrateMermaid, renderMarkdown } from "../lib/markdown";
import { parseFileTabRef } from "../lib/native";
import type { HostFileRecord, HostFileResolvedTarget } from "../lib/types";

type FileViewMode = "preview" | "view" | "edit";

interface FileLoadError {
  message: string;
  isMissingRoute: boolean;
}

function isMarkdownFile(file: HostFileRecord): boolean {
  const lang = file.language.toLowerCase();
  if (lang === "markdown" || lang === "md" || lang === "mdx") return true;
  return /\.(?:md|mdx|markdown)$/i.test(file.name);
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function nativeTargetLabel(target: HostFileResolvedTarget): string {
  if (target.kind === "page") return "Open in Pages";
  if (target.kind === "wiki") return "Open in Wiki";
  return "Open in Design";
}

function nativeTargetKindText(target: HostFileResolvedTarget): string {
  if (target.kind === "page") return "Pitchfork Page";
  if (target.kind === "wiki") return "Wiki node";
  return "Design";
}

function openResolvedTarget(tabId: string, target: HostFileResolvedTarget): void {
  if (target.kind === "page") {
    replaceTab(tabId, "page", target.id, target.title);
    return;
  }
  if (target.kind === "wiki") {
    const title = target.path.split("/").filter(Boolean).pop() ?? target.path;
    replaceTab(tabId, "wiki", target.path, title);
    return;
  }
  replaceTab(tabId, "design", target.id);
}

function languageToHljs(language: string, fileName: string): string {
  const lang = language.toLowerCase().trim();
  if (lang && lang !== "text" && lang !== "plain" && lang !== "plaintext") return lang;
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return ext;
}

export function FileTab({ tab, active }: TabProps) {
  const parsedRef = useMemo(() => parseFileTabRef(tab.ref ?? ""), [tab.ref]);
  const filePath = parsedRef?.path ?? "";
  const lineStart = parsedRef?.lineStart;
  const lineEnd = parsedRef?.lineEnd;
  const hasLineJump = lineStart !== undefined;

  const [file, setFile] = useState<HostFileRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<FileLoadError | null>(null);
  const [mode, setMode] = useState<FileViewMode>("view");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [copied, setCopied] = useState(false);
  const [scrollNonce, setScrollNonce] = useState(0);

  const autoSwitchedPathRef = useRef<string | null>(null);
  const lastLoadedPathRef = useRef<string | null>(null);
  const lastLineKeyRef = useRef<string>("");
  const previewRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const lineRowRef = useRef<HTMLTableRowElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isMd = file ? isMarkdownFile(file) : false;
  const canEdit = Boolean(file && !file.readonly && !file.binary && file.content !== null);
  const dirty = Boolean(file && file.content !== null && draft !== file.content);
  const displayName = file?.name || filePath.split("/").filter(Boolean).pop() || "File";
  const resolvedTarget = file?.resolvedTarget;
  const lineRangeLabel =
    lineStart !== undefined
      ? lineEnd && lineEnd !== lineStart
        ? `L${lineStart}–L${lineEnd}`
        : `L${lineStart}`
      : null;

  const copyPath = useCallback(() => {
    if (!filePath) return;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(filePath).catch(() => undefined);
    }
    setCopied(true);
    notify("Copied path");
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1400);
  }, [filePath]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadFile = useCallback(
    async (opts: { preserveMode?: boolean; allowAutoSwitch?: boolean } = {}) => {
      if (!filePath) {
        setFile(null);
        setError({ message: "No file path specified.", isMissingRoute: false });
        return;
      }
      setLoading(true);
      setError(null);
      setConflict(false);
      try {
        const record = await api().readHostFile(filePath);
        if (
          opts.allowAutoSwitch &&
          record.resolvedTarget &&
          !hasLineJump &&
          autoSwitchedPathRef.current !== record.path
        ) {
          autoSwitchedPathRef.current = record.path;
          openResolvedTarget(tab.id, record.resolvedTarget);
          return;
        }
        setFile(record);
        setDraft(record.content ?? "");
        lastLoadedPathRef.current = record.path;
        if (!opts.preserveMode) {
          if (isMarkdownFile(record) && !hasLineJump) {
            setMode("preview");
          } else {
            setMode("view");
          }
        }
        if (hasLineJump) {
          setScrollNonce((n) => n + 1);
        }
      } catch (err) {
        const missing = err instanceof FkdError && err.missingRoute;
        const message = missing
          ? "File viewer requires updated fkd"
          : err instanceof Error
            ? err.message
            : String(err);
        setFile(null);
        setError({ message, isMissingRoute: missing });
      } finally {
        setLoading(false);
      }
    },
    [filePath, hasLineJump, tab.id],
  );

  // Load whenever the target file path changes.
  useEffect(() => {
    if (!filePath) return;
    if (lastLoadedPathRef.current === filePath) return;
    autoSwitchedPathRef.current = null;
    void loadFile({ preserveMode: false, allowAutoSwitch: true });
  }, [filePath, loadFile]);

  // When only the `#L...` range changes on an already-open file, switch to line-numbered Code view and scroll.
  useEffect(() => {
    const key = lineRangeLabel ?? "";
    if (!file || file.path !== filePath || !hasLineJump) {
      lastLineKeyRef.current = key;
      return;
    }
    if (lastLineKeyRef.current === key) return;
    lastLineKeyRef.current = key;
    setMode((prev) => (prev === "preview" ? "view" : prev));
    setScrollNonce((n) => n + 1);
  }, [file, filePath, hasLineJump, lineRangeLabel]);

  // Auto-scroll to the highlighted line in Code view.
  useEffect(() => {
    if (!active || mode !== "view" || !hasLineJump) return;
    if (scrollNonce < 0) return;
    const raf = requestAnimationFrame(() => {
      lineRowRef.current?.scrollIntoView({ block: "center", behavior: "auto" });
    });
    return () => cancelAnimationFrame(raf);
  }, [active, mode, hasLineJump, scrollNonce]);

  const saveFile = useCallback(
    async (overwrite = false) => {
      if (!file || !canEdit || saving) return;
      setSaving(true);
      setConflict(false);
      try {
        const res = await api().writeHostFile(
          file.path,
          draft,
          overwrite ? undefined : file.mtimeMs,
        );
        setFile((prev) =>
          prev
            ? {
                ...prev,
                content: draft,
                sizeBytes: res.sizeBytes,
                lineCount: res.lineCount,
                mtimeMs: res.mtimeMs,
              }
            : prev,
        );
        notify(`Saved ${file.name}`);
      } catch (err) {
        if (err instanceof FkdError && err.status === 409) {
          setConflict(true);
          notify("File changed on disk — review conflict before saving", "error");
        } else {
          notify(err instanceof Error ? err.message : String(err), "error");
        }
      } finally {
        setSaving(false);
      }
    },
    [file, canEdit, saving, draft],
  );

  // Cmd/Ctrl+S saves when editing inside the active File tab.
  useEffect(() => {
    if (!active || mode !== "edit") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.repeat) return;
      if (e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      e.stopPropagation();
      if (dirty && canEdit) {
        void saveFile(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, mode, dirty, canEdit, saveFile]);

  const renderedMarkdown = useMemo(() => {
    if (!file || !isMd || mode !== "preview" || file.content === null) return "";
    return renderMarkdown(file.content);
  }, [file, isMd, mode]);

  useEffect(() => {
    const el = previewRef.current;
    if (!active || mode !== "preview" || !el || !renderedMarkdown) return;
    void hydrateMermaid(el);
    const handleCopyClick = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const btn = target.closest<HTMLButtonElement>("button.md-code-copy");
      if (!btn) return;
      const raw = decodeURIComponent(btn.dataset.copy ?? "");
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(raw).catch(() => undefined);
      }
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev ?? "Copy";
      }, 1200);
    };
    el.addEventListener("click", handleCopyClick);
    return () => el.removeEventListener("click", handleCopyClick);
  }, [active, mode, renderedMarkdown]);

  const highlightedLines = useMemo(() => {
    if (!file || file.content === null || mode !== "view") return [];
    const text = file.content.endsWith("\n") ? file.content.slice(0, -1) : file.content;
    if (text === "" && file.lineCount === 0) return [];
    return highlightCodeLines(text, languageToHljs(file.language, file.name));
  }, [file, mode]);

  const highlightEnd = lineStart !== undefined ? (lineEnd ?? lineStart) : undefined;

  const FileIcon = isMd ? FileText : FileCode2;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Compact Header */}
      <div className="flex h-10 shrink-0 select-none items-center gap-2 border-b border-border-seam/70 bg-background px-3.5">
        <FileIcon className="size-3.5 shrink-0 text-subtle-foreground" strokeWidth={1.65} />
        <div className="flex min-w-0 items-center gap-1.5">
          <strong className="truncate text-xs font-medium text-foreground">{displayName}</strong>
          {dirty && (
            <span className="size-1.5 shrink-0 rounded-full bg-warning" title="Unsaved changes">
              <span className="sr-only">Unsaved changes</span>
            </span>
          )}
          {filePath && (
            <span
              className="hidden min-w-0 truncate font-mono text-[11px] text-subtle-foreground sm:inline"
              title={filePath}
            >
              {filePath}
            </span>
          )}
        </div>

        <div className="flex-1" />

        {lineRangeLabel && (
          <button
            type="button"
            onClick={() => {
              if (mode === "preview") setMode("view");
              setScrollNonce((n) => n + 1);
            }}
            className="shrink-0 rounded-md border border-border-hairline bg-surface-raised px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            title="Jump to highlighted line"
          >
            {lineRangeLabel}
          </button>
        )}

        {file && (
          <>
            {file.language && file.language !== "text" && (
              <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                {file.language}
              </Badge>
            )}
            <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-subtle-foreground md:inline">
              {file.lineCount} {file.lineCount === 1 ? "line" : "lines"}
            </span>
            {file.readonly && (
              <Badge variant="outline" className="shrink-0 text-[10px]">
                Read-only
              </Badge>
            )}
          </>
        )}

        {file && !file.binary && file.content !== null && (
          <fieldset
            className="flex shrink-0 items-center gap-0.5 rounded-md border border-border-seam bg-surface-recessed p-0.5"
            aria-label="File view mode"
          >
            {isMd ? (
              <>
                <button
                  type="button"
                  onClick={() => setMode("preview")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    mode === "preview"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Eye className="size-3" strokeWidth={1.75} />
                  <span>Preview</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMode("view")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    mode === "view"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Code2 className="size-3" strokeWidth={1.75} />
                  <span>Code</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setMode("view")}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                  mode === "view"
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Code2 className="size-3" strokeWidth={1.75} />
                <span>View</span>
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                onClick={() => setMode("edit")}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                  mode === "edit"
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Edit3 className="size-3" strokeWidth={1.75} />
                <span>Edit</span>
              </button>
            )}
          </fieldset>
        )}

        {(mode === "edit" || dirty) && canEdit && (
          <Button
            variant={dirty ? "default" : "outline"}
            size="sm"
            disabled={!dirty || saving}
            onClick={() => void saveFile(false)}
            title="Save changes (⌘S)"
            className="h-7 shrink-0 gap-1 px-2 text-xs"
          >
            <Save className="size-3" strokeWidth={1.75} />
            <span>{saving ? "Saving…" : "Save"}</span>
          </Button>
        )}

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={copyPath}
          disabled={!filePath}
          title="Copy path"
          aria-label="Copy path"
        >
          {copied ? (
            <Check className="size-3.5 text-success" strokeWidth={1.85} />
          ) : (
            <Copy className="size-3.5" strokeWidth={1.65} />
          )}
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void loadFile({ preserveMode: true, allowAutoSwitch: false })}
          disabled={loading || !filePath}
          title="Reload file"
          aria-label="Reload file"
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} strokeWidth={1.65} />
        </Button>
      </div>

      {/* Native Pitchfork target banner (shown when a line jump kept FileTab open) */}
      {resolvedTarget && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-seam/70 bg-surface-raised px-3.5 py-1.5 text-xs">
          <span className="text-muted-foreground">
            This file belongs to a {nativeTargetKindText(resolvedTarget)}.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openResolvedTarget(tab.id, resolvedTarget)}
            className="h-6 gap-1 px-2 text-[11px]"
          >
            <ExternalLink className="size-3" strokeWidth={1.75} />
            <span>{nativeTargetLabel(resolvedTarget)}</span>
          </Button>
        </div>
      )}

      {/* 409 Conflict Banner */}
      {conflict && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-surface-destructive-border bg-surface-destructive px-3.5 py-2 text-xs"
          role="alert"
        >
          <div className="flex items-center gap-1.5 text-destructive-text">
            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.8} />
            <span>File changed on disk since you opened it.</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => void loadFile({ preserveMode: true, allowAutoSwitch: false })}
            >
              Reload from disk
            </Button>
            <Button
              variant="destructive-outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={saving}
              onClick={() => void saveFile(true)}
            >
              Overwrite
            </Button>
          </div>
        </div>
      )}

      {/* Body */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {file && !file.binary && file.content !== null && !error && (
          <DocumentFindBar
            targetKey={benchTabFindKey(tab.id)}
            active={active}
            contentRef={mode === "preview" ? previewRef : codeRef}
            scrollRef={mode === "preview" ? previewScrollRef : codeRef}
            textareaRef={mode === "edit" ? editorRef : undefined}
            contentKey={`${file.path}:${mode}`}
            placeholder="Find in file…"
            ariaLabel="Find in file"
          />
        )}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {loading && !file && (
            <div className="flex h-full items-center justify-center text-xs text-subtle-foreground">
              Loading file…
            </div>
          )}

          {!loading && error && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <FileWarning className="size-7 text-subtle-foreground" strokeWidth={1.5} />
              <div className="max-w-md space-y-1">
                <div className="text-sm font-medium text-foreground">{error.message}</div>
                {error.isMissingRoute && (
                  <p className="text-xs text-muted-foreground">
                    Restart or update <span className="font-mono">fkd</span> to enable host file
                    viewing and editing.
                  </p>
                )}
                {filePath && (
                  <div className="break-all font-mono text-[11px] text-subtle-foreground">
                    {filePath}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={copyPath} disabled={!filePath}>
                  <Copy className="size-3" />
                  <span>Copy path</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadFile({ preserveMode: false, allowAutoSwitch: true })}
                >
                  <RefreshCw className="size-3" />
                  <span>Retry</span>
                </Button>
              </div>
            </div>
          )}

          {!error && file && (file.binary || file.content === null) && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <FileWarning className="size-7 text-subtle-foreground" strokeWidth={1.5} />
              <div className="max-w-md space-y-1">
                <div className="text-sm font-medium text-foreground">
                  {file.binary ? "Binary file cannot be previewed" : "File is too large to display"}
                </div>
                <p className="text-xs text-muted-foreground">
                  {file.name}
                  {file.sizeBytes ? ` · ${formatSize(file.sizeBytes)}` : ""}
                </p>
                <div className="break-all font-mono text-[11px] text-subtle-foreground">
                  {file.path}
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={copyPath}>
                <Copy className="size-3" />
                <span>Copy path</span>
              </Button>
            </div>
          )}

          {!error && file && !file.binary && file.content !== null && mode === "preview" && (
            <div ref={previewScrollRef} className="relative h-full overflow-y-auto px-6 py-5">
              <div
                ref={previewRef}
                className="pf-prose bb-code-highlight max-w-3xl"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized by DOMPurify in renderMarkdown
                dangerouslySetInnerHTML={{ __html: renderedMarkdown }}
              />
            </div>
          )}

          {!error && file && !file.binary && file.content !== null && mode === "view" && (
            <div
              ref={codeRef}
              className="bb-code-highlight relative h-full overflow-auto bg-background"
            >
              {highlightedLines.length === 0 ? (
                <div className="px-4 py-6 font-mono text-xs text-subtle-foreground">Empty file</div>
              ) : (
                <table className="w-full border-collapse font-mono text-xs leading-[1.6]">
                  <tbody>
                    {highlightedLines.map((html, idx) => {
                      const lineNo = idx + 1;
                      const isHighlighted =
                        lineStart !== undefined &&
                        highlightEnd !== undefined &&
                        lineNo >= lineStart &&
                        lineNo <= highlightEnd;
                      const isAnchor = lineNo === lineStart;
                      return (
                        <tr
                          key={lineNo}
                          ref={isAnchor ? lineRowRef : undefined}
                          className={cn(
                            "group",
                            isHighlighted &&
                              "bg-surface-selected shadow-[inset_2px_0_0_var(--timeline-accent)]",
                          )}
                        >
                          <td
                            data-find-exclude=""
                            className={cn(
                              "sticky left-0 w-px select-none border-r border-border-seam/50 bg-background px-3 text-right align-top tabular-nums text-[11px] text-subtle-foreground",
                              isHighlighted && "bg-surface-selected text-foreground",
                            )}
                          >
                            {lineNo}
                          </td>
                          <td
                            className="whitespace-pre px-4 align-top text-foreground"
                            // biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes all source text
                            dangerouslySetInnerHTML={{ __html: html || " " }}
                          />
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {!error && file && !file.binary && file.content !== null && mode === "edit" && (
            <textarea
              ref={editorRef}
              aria-label={`Edit ${file.name}`}
              className="h-full w-full resize-none bg-background px-4 py-3 font-mono text-xs leading-[1.6] text-foreground placeholder:text-subtle-foreground focus:outline-none"
              spellCheck={false}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (conflict) setConflict(false);
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export default FileTab;
