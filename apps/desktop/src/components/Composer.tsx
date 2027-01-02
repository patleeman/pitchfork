// Styled directly after BB Studio's ComposerBox, ThreadContextWindowIndicator & VoiceRecordingBar
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronUp,
  GitFork,
  GripVertical,
  Layers,
  Monitor,
  Paperclip,
  Pencil,
  Plus,
  Search,
  Send,
  Split,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ackAttention,
  activeTurnsForOwner,
  answerAttention,
  api,
  approveAttention,
  attachFile,
  cancelAttention,
  clearAttachments,
  clearAttentionDiscuss,
  clearReplyTo,
  currentOwner,
  cycleReasoningLevel,
  data,
  editQueued,
  effectiveTopicFilters,
  forkBranch,
  interruptTurn,
  isDemo,
  isOwnerStreaming,
  loadModels,
  notify,
  openSettings,
  openThreadTab,
  refreshThreads,
  removeAttachment,
  removeDraft,
  removeQueued,
  resetSession,
  runAttentionAction,
  runExtensionCommand,
  sendDrafts,
  sendMessage,
  setAttentionDiscuss,
  setMainSurface,
  setMainViewMode,
  setOverlayOpen,
  setReasoningLevel,
  setTheme,
  setTopicFilter,
  stepOut,
  submitAttentionSecret,
  switchModel,
  turnsStore,
  ui,
} from "../lib/app";
import { filterAttentionByTopics, sortAttentionItems } from "../lib/attention";
import {
  appendComposerDraft,
  clearDraft,
  clearDraftDoc,
  DRAFT_STORAGE_PREFIX,
  draftDocKeyForOwner,
  draftKeyForOwner,
  readDraft,
  readDraftDoc,
  readReplyTargetDraft,
  replyTargetDraftKey,
  threadDraftKey,
  writeDraft,
  writeDraftDoc,
  writeReplyTargetDraft,
} from "../lib/composer-draft";
import {
  ADD_COMPOSER_PILL_EVENT,
  type AddPillEventDetail,
  appendComposerSegments,
  appendDictationTranscriptToSegments,
  type ComposerSegment,
  hasComposerPills,
  hasSendableSegments,
  isImeComposingKeyEvent,
  plainTextFromSegments,
  resolveFailedSendRecovery,
  resolveSingleReplyEntryId,
  serializeComposerSegments,
} from "../lib/composer-pills";
import { describeContextUsage, resolveContextWindow } from "../lib/context-window";
import {
  DEMO_DICTATION_TEXT,
  demoDictationProgress,
  dictationDeviceStore,
  encodePcm16Wav,
  foldDraftTextIntoDictationBase,
  openAudioInputStream,
  pcmDurationMs,
  prepareDictationRestart,
  refreshAudioInputDevices,
  resolveDictationFinishCommit,
  setSelectedDictationDevice,
  stopMediaStreamTracks,
  TARGET_DICTATION_SAMPLE_RATE,
} from "../lib/dictation";
import { wantsTourMode } from "../lib/embed";
import { compactTokens, modelLabel } from "../lib/format";
import { stripMacosControlAndFunctionChars } from "../lib/macos-key-guard";
import {
  base64PngToFile,
  type ComposerScreenshotMode,
  captureComposerScreenshot,
} from "../lib/native";
import { clearTypingTimers, recordComposerDictating, recordComposerTyping } from "../lib/presence";
import {
  applyQueueOrder,
  buildQueueDisplayGroups,
  filterQueuedForTopics,
  forkQueueNow,
  groupQueue,
  pickQueueGroupDecision,
  reorderQueue,
  reorderQueueGroupIds,
  sendQueueNow,
  tagLedgerEntry,
  ungroupQueue,
} from "../lib/queue-api";
import {
  formatSavedDraftPayload,
  readSavedDrafts,
  removeSavedDraftItem,
  resolveReplyTargetOnEditDraft,
  type SavedDraftItem,
  saveDraftToStorage,
  writeSavedDrafts,
} from "../lib/saved-drafts";
import { useStore } from "../lib/store";
import { THEMES } from "../lib/themes";
import { filterLiveTurnsForTopics, liveTurnAttributionKey } from "../lib/timeline";
import { isTauri } from "../lib/transport";
import type { ExtensionManifest, QueuedMessage, StagedAttachment, Topic } from "../lib/types";
import { AttentionDock } from "./composer/AttentionDock";
import { ComposerEditor, type ComposerEditorHandle } from "./composer/ComposerEditor";
import { MicDevicePicker } from "./composer/MicDevicePicker";
import { SavedDraftsTray } from "./composer/SavedDraftsTray";
import { type ComposerSendMode, SendSplitButton } from "./composer/SendSplitButton";
import { ModelReasoningPicker } from "./ModelReasoningPicker";
import { TourPlaybackBar } from "./TourPlaybackBar";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { cn } from "./ui/utils";

export {
  appendComposerDraft,
  clearDraft,
  clearDraftDoc,
  DRAFT_STORAGE_PREFIX,
  draftDocKeyForOwner,
  draftKeyForOwner,
  readDraft,
  readDraftDoc,
  readReplyTargetDraft,
  replyTargetDraftKey,
  threadDraftKey,
  writeDraft,
  writeDraftDoc,
  writeReplyTargetDraft,
};

const WAVE_SLOTS = Array.from({ length: 24 }, (_, n) => `w${n}`);

export interface SlashCommandEntry {
  cmd: string;
  desc: string;
  isSkill?: boolean;
  isExtensionCommand?: boolean;
  extensionId?: string;
  extensionName?: string;
  commandName?: string;
  source?: string;
}

const SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  { cmd: "/fork", desc: "Fork an interactive Branch from Main" },
  { cmd: "/new", desc: "Seal current session and start fresh" },
  { cmd: "/compact", desc: "Compact and start a fresh session segment" },
  { cmd: "/thinking", desc: "Cycle reasoning level (low / medium / high / xhigh)" },
  { cmd: "/attach", desc: "Attach a file via the blob store" },
  { cmd: "/detach", desc: "Clear staged file attachments" },
  { cmd: "/model", desc: "Open model & provider picker" },
  { cmd: "/provider", desc: "Switch active provider" },
  { cmd: "/back", desc: "Step back out to Main trunk" },
  { cmd: "/library", desc: "Open unified Library (Pages & Designs)" },
  { cmd: "/wiki", desc: "Open Wiki view" },
  { cmd: "/ledger", desc: "Toggle Main Ledger view" },
  { cmd: "/theme", desc: "Cycle desktop theme" },
  { cmd: "/settings", desc: "Open Settings tab" },
  { cmd: "/help", desc: "Show available slash commands" },
];

/** Builds merged built-in slash commands + installed skills + loaded extension commands. */
export function buildSlashAutocompleteItems(
  installedSkills: readonly { slug: string; title: string; summary: string; source: string }[],
  input: string,
  extensions: readonly ExtensionManifest[] = [],
): SlashCommandEntry[] {
  if (!input.startsWith("/") || input.includes("\n") || input.includes(" ")) return [];
  const prefix = input.trim().toLowerCase();
  const seenCmds = new Set(SLASH_COMMANDS.map((c) => c.cmd));
  const skillEntries: SlashCommandEntry[] = [];
  for (const s of installedSkills) {
    const cmd = `/${s.slug}`;
    if (!s.slug || seenCmds.has(cmd.toLowerCase())) continue;
    seenCmds.add(cmd.toLowerCase());
    skillEntries.push({
      cmd,
      desc: s.summary || s.title || "Installed skill",
      isSkill: true,
      source: s.source,
    });
  }
  const extEntries: SlashCommandEntry[] = [];
  for (const ext of extensions) {
    if (ext.loaded === false || ext.enabled === false || ext.source !== "user") continue;
    for (const c of ext.commands ?? []) {
      const cleanName = c.name.replace(/^\/+/, "");
      if (!cleanName) continue;
      const cmd = `/${cleanName}`;
      if (seenCmds.has(cmd.toLowerCase())) continue;
      seenCmds.add(cmd.toLowerCase());
      extEntries.push({
        cmd,
        desc: c.description || `${ext.name} command`,
        isExtensionCommand: true,
        extensionId: ext.id,
        extensionName: ext.name,
        commandName: c.name,
        source: ext.id,
      });
    }
  }
  return [...SLASH_COMMANDS, ...extEntries, ...skillEntries].filter((c) =>
    c.cmd.toLowerCase().startsWith(prefix),
  );
}

export function ContextWindowIndicator({
  used,
  max,
  modelName,
}: {
  used: number;
  max: number | undefined;
  modelName?: string;
}) {
  const hasPositiveUsage = Number.isFinite(used) && used > 0;
  const safeMax =
    typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.round(max) : undefined;
  const info = useMemo(() => {
    if (!hasPositiveUsage) {
      return {
        mode: "window" as const,
        ratio: 0,
        pct: null,
        label: safeMax ? `0 / ${compactTokens(safeMax)}` : "—",
        tooltip: safeMax
          ? `0 / ${compactTokens(safeMax)} · Pending first turn`
          : "Context usage pending first turn",
        tone: "neutral" as const,
      };
    }
    return describeContextUsage(used, safeMax);
  }, [hasPositiveUsage, used, safeMax]);
  const r = 6.5;
  const c = 2 * Math.PI * r;
  const dashOffset = c * (1 - info.ratio);

  const toneClass =
    info.tone === "high"
      ? "text-destructive-text"
      : info.tone === "warn"
        ? "text-warning-text"
        : info.tone === "neutral"
          ? "text-muted-foreground/75"
          : "text-muted-foreground";

  const tooltipSummary = !hasPositiveUsage
    ? info.tooltip
    : info.pct !== null
      ? `${info.label} (${info.pct}%)`
      : `${compactTokens(Math.round(used))}`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-label={info.tooltip}
          title={info.tooltip}
        >
          <svg
            viewBox="0 0 16 16"
            className={cn("size-4 shrink-0 transition-colors duration-300 ease-out", toneClass)}
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              strokeWidth="2.5"
              className="stroke-border-hairline"
            />
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 8 8)"
              className="transition-[stroke-dashoffset,stroke] duration-300 ease-out"
            />
          </svg>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" className="tabular-nums">
        <div className="flex flex-col gap-0.5">
          <span>{tooltipSummary}</span>
          {safeMax && modelName ? (
            <span className="text-[10.5px] opacity-75">{modelName}</span>
          ) : null}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/** Returns the dismissible topic chip label for the composer, or null when viewing All Topics. */
export function composerTopicChipLabel(
  branchId: string | null,
  topicFilter: string | null,
  topics: readonly Pick<Topic, "id" | "title">[],
): string | null {
  if (branchId || !topicFilter) return null;
  return topics.find((t) => t.id === topicFilter)?.title ?? topicFilter;
}

export function Composer() {
  if (wantsTourMode()) {
    return <TourPlaybackBar />;
  }
  return <InteractiveComposer />;
}

function InteractiveComposer() {
  const branchId = useStore(data, (s) => s.branchId);
  const owner = branchId ?? "main";

  const [draftsByOwner, setDraftsByOwner] = useState<Record<string, string>>({});
  const [segmentsByOwner, setSegmentsByOwner] = useState<Record<string, ComposerSegment[]>>({});
  const text = draftsByOwner[owner] ?? "";
  const segments = segmentsByOwner[owner] ?? [];
  const hasPills = hasComposerPills(segments);
  const editorRef = useRef<ComposerEditorHandle>(null);

  const setText = useCallback(
    (updater: string | ((prev: string) => string)) => {
      const cur = draftsByOwnerRef.current[owner] ?? "";
      const next = typeof updater === "function" ? updater(cur) : updater;
      const segs: ComposerSegment[] = next ? [{ type: "text", text: next }] : [];
      setDraftsByOwner((map) => (map[owner] === next ? map : { ...map, [owner]: next }));
      setSegmentsByOwner((map) => ({ ...map, [owner]: segs }));
      editorRef.current?.setSegments(segs);
    },
    [owner],
  );

  const replaceEditorPlainText = useCallback(
    (next: string) => {
      const segs: ComposerSegment[] = next ? [{ type: "text", text: next }] : [];
      setDraftsByOwner((map) => ({ ...map, [owner]: next }));
      setSegmentsByOwner((map) => ({ ...map, [owner]: segs }));
      editorRef.current?.setPlainText(next);
    },
    [owner],
  );

  const [plusOpen, setPlusOpen] = useState(false);
  const [topicPickerOpen, setTopicPickerOpen] = useState(false);
  const [selectedMultiTopicId, setSelectedMultiTopicId] = useState<string | null>(null);
  const [queuedFeedback, setQueuedFeedback] = useState(false);
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState("");
  const [dragQueueKey, setDragQueueKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; pos: "before" | "after" } | null>(
    null,
  );
  const [busyQueueAction, setBusyQueueAction] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [thumbByHash, setThumbByHash] = useState<Record<string, string>>({});
  const dragDepthRef = useRef(0);
  const thumbUrlsRef = useRef<Record<string, string>>({});
  const topicTagCleanupsRef = useRef<Set<() => void>>(new Set());

  // Held non-sending saved drafts (persisted per owner in localStorage)
  const [savedDraftsByOwner, setSavedDraftsByOwner] = useState<Record<string, SavedDraftItem[]>>(
    {},
  );
  const [busySavedDraftId, setBusySavedDraftId] = useState<string | null>(null);
  const [capturingScreenshot, setCapturingScreenshot] = useState<ComposerScreenshotMode | null>(
    null,
  );
  const savedDrafts = savedDraftsByOwner[owner] ?? [];

  // Dictation state
  const [dictating, setDictating] = useState(false);
  const [dictSeconds, setDictSeconds] = useState(0);
  const [dictPhase, setDictPhase] = useState<"listening" | "transcribing" | "finalizing">(
    "listening",
  );
  const [dictInterimText, setDictInterimText] = useState("");
  const [dictBaseText, setDictBaseText] = useState("");
  const [bars, setBars] = useState<number[]>(() => Array.from({ length: 24 }, () => 5));
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const pcmChunksRef = useRef<Float32Array[]>([]);
  const pcmTotalSamplesRef = useRef(0);
  const pcmSampleRateRef = useRef(48_000);
  const dictIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dictInFlightRef = useRef(false);
  const dictBaseTextRef = useRef("");
  const dictInterimTextRef = useRef("");
  const dictatingRef = useRef(false);
  dictatingRef.current = dictating;
  const dictDemoModeRef = useRef(false);
  const dictStartedAtRef = useRef(0);
  const dictGenRef = useRef(0);
  const dictOwnerRef = useRef(owner);
  const draftsByOwnerRef = useRef(draftsByOwner);
  draftsByOwnerRef.current = draftsByOwner;
  const segmentsByOwnerRef = useRef(segmentsByOwner);
  segmentsByOwnerRef.current = segmentsByOwner;
  const savedDraftsByOwnerRef = useRef(savedDraftsByOwner);
  savedDraftsByOwnerRef.current = savedDraftsByOwner;
  const promotedLegacyReplyKeysRef = useRef<Set<string>>(new Set());

  const lastEscRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const plusRef = useRef<HTMLDivElement>(null);
  const topicPickerRef = useRef<HTMLDivElement>(null);
  const queuedFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSlashItemRef = useRef<HTMLButtonElement | null>(null);

  const status = useStore(data, (s) => s.status);
  const ledger = useStore(data, (s) => s.ledger);
  const ledgerTags = useStore(data, (s) => s.ledgerTags);
  const providers = useStore(data, (s) => s.providers);
  const models = useStore(data, (s) => s.models);
  const isStreaming = useStore(turnsStore, (s) => isOwnerStreaming(s.turns, owner));
  const activeTurnMetaKey = useStore(turnsStore, (s) =>
    liveTurnAttributionKey(activeTurnsForOwner(s.turns, owner)),
  );
  const ctxUsage = useStore(data, (s) => s.context[owner] ?? s.context.main ?? { used: 0 });
  const topicFilter = useStore(ui, (s) => s.topicFilter);
  const topicFiltersKey = useStore(ui, (s) => effectiveTopicFilters(s).join("\0"));
  const topicFilters = useMemo(
    () => (topicFiltersKey ? topicFiltersKey.split("\0") : []),
    [topicFiltersKey],
  );
  const queued = useStore(data, (s) => s.queue[owner] ?? []);
  const visibleQueued = useMemo(
    () => (branchId ? queued : filterQueuedForTopics(queued, topicFilters)),
    [branchId, queued, topicFilters],
  );
  const displayQueueGroups = useMemo(() => buildQueueDisplayGroups(visibleQueued), [visibleQueued]);
  const attentionItems = useStore(data, (s) => s.attention);
  const attentionDiscuss = useStore(ui, (s) => s.attentionDiscuss);
  const dockItems = useMemo(
    () =>
      branchId ? [] : sortAttentionItems(filterAttentionByTopics(attentionItems, topicFilters)),
    [branchId, attentionItems, topicFilters],
  );
  const handleDiscuss = useCallback((item: import("../lib/types").AttentionItem) => {
    setAttentionDiscuss({ id: item.id, title: item.title, kind: item.kind });
    requestAnimationFrame(() => editorRef.current?.focusEnd());
  }, []);
  const handleClearDiscuss = useCallback(() => clearAttentionDiscuss(), []);
  const stagedAttachments = useStore(data, (s) => s.attachments[owner] ?? []);
  const reasoningLevel = useStore(data, (s) => s.reasoning[owner] ?? "");
  const drafts = useStore(ui, (s) => s.drafts);
  const replyTo = useStore(ui, (s) => (branchId ? null : s.replyTo));
  const visibleActiveTurnIds = useMemo<string[] | undefined>(() => {
    void activeTurnMetaKey;
    if (branchId || topicFilters.length === 0) return undefined;
    const turns = activeTurnsForOwner(turnsStore.get().turns, owner);
    return filterLiveTurnsForTopics(turns, {
      topicFilters,
      ledger,
      ledgerTags,
    }).map((t) => t.turnId);
  }, [activeTurnMetaKey, owner, branchId, topicFilters, ledger, ledgerTags]);
  const hasVisibleActiveTurns =
    visibleActiveTurnIds !== undefined ? visibleActiveTurnIds.length > 0 : isStreaming;
  const handleInterrupt = useCallback(() => {
    if (visibleActiveTurnIds !== undefined) {
      if (visibleActiveTurnIds.length === 0) return;
      void interruptTurn(visibleActiveTurnIds);
      return;
    }
    void interruptTurn();
  }, [visibleActiveTurnIds]);
  const topics = useStore(data, (s) => s.topics);
  const dictationDeviceId = useStore(dictationDeviceStore, (s) => s.selectedDeviceId);
  const dictationDevices = useStore(dictationDeviceStore, (s) => s.devices);
  const activeTopicLabel = useMemo(
    () => composerTopicChipLabel(branchId, topicFilter, topics),
    [branchId, topicFilter, topics],
  );
  const isMultiTopicScope = !branchId && topicFilters.length >= 2;
  const effectiveSelectedMultiTopicId =
    isMultiTopicScope && selectedMultiTopicId && topicFilters.includes(selectedMultiTopicId)
      ? selectedMultiTopicId
      : null;
  const selectedMultiTopicLabel = useMemo(
    () =>
      effectiveSelectedMultiTopicId
        ? (topics.find((t) => t.id === effectiveSelectedMultiTopicId)?.title ??
          effectiveSelectedMultiTopicId)
        : null,
    [effectiveSelectedMultiTopicId, topics],
  );

  useEffect(() => {
    recordComposerDictating(dictating);
  }, [dictating]);

  useEffect(() => {
    return () => {
      recordComposerDictating(false);
      recordComposerTyping(false);
      clearTypingTimers();
    };
  }, []);

  useEffect(() => {
    if (!topicPickerOpen) return;
    setOverlayOpen("composer-topic-picker", true);
    const onDown = (e: MouseEvent) => {
      if (topicPickerRef.current && !topicPickerRef.current.contains(e.target as Node)) {
        setTopicPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTopicPickerOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      setOverlayOpen("composer-topic-picker", false);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [topicPickerOpen]);

  useEffect(() => {
    if (!attentionDiscuss) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.repeat) clearAttentionDiscuss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [attentionDiscuss]);

  const prevDiscussScopeRef = useRef(`${owner}\0${topicFiltersKey}`);
  useEffect(() => {
    const nextScope = `${owner}\0${topicFiltersKey}`;
    if (prevDiscussScopeRef.current !== nextScope) {
      prevDiscussScopeRef.current = nextScope;
      clearAttentionDiscuss();
    }
    if (queuedFeedbackTimerRef.current) {
      clearTimeout(queuedFeedbackTimerRef.current);
      queuedFeedbackTimerRef.current = null;
    }
    setQueuedFeedback(false);
    return () => {
      if (queuedFeedbackTimerRef.current) {
        clearTimeout(queuedFeedbackTimerRef.current);
        queuedFeedbackTimerRef.current = null;
      }
    };
  }, [owner, topicFiltersKey]);

  const activeProvider =
    status?.activeMainSegment?.provider ?? status?.defaultProvider ?? "antigravity";
  const activeModel = status?.activeMainSegment?.model;
  const resolvedMaxTokens = useMemo(
    () =>
      resolveContextWindow({
        model: activeModel,
        models: models[activeProvider],
        reportedMaxTokens: ctxUsage.max,
      }),
    [activeModel, activeProvider, models, ctxUsage.max],
  );
  const activeModelLabel = modelLabel(activeModel, activeProvider);

  // Hydrate the unsent draft (inline pills + text) for the active owner from localStorage.
  const skipDraftPersistRef = useRef(true);
  useEffect(() => {
    skipDraftPersistRef.current = true;
    const savedDoc = readDraftDoc(draftDocKeyForOwner(owner));
    if (savedDoc && savedDoc.length > 0) {
      setSegmentsByOwner((map) => ({ ...map, [owner]: savedDoc }));
      setDraftsByOwner((map) => ({ ...map, [owner]: plainTextFromSegments(savedDoc) }));
      editorRef.current?.setSegments(savedDoc);
      return;
    }
    const saved = readDraft(draftKeyForOwner(owner));
    const segs: ComposerSegment[] = saved ? [{ type: "text", text: saved }] : [];
    setSegmentsByOwner((map) => (map[owner]?.length ? map : { ...map, [owner]: segs }));
    if (saved) {
      setDraftsByOwner((map) => (map[owner] ? map : { ...map, [owner]: saved }));
      editorRef.current?.setSegments(segs);
    } else {
      editorRef.current?.setSegments(segmentsByOwnerRef.current[owner] ?? []);
    }
  }, [owner]);

  // Persist both structured segments (when pills exist) and plain text fallback.
  useEffect(() => {
    if (skipDraftPersistRef.current) {
      skipDraftPersistRef.current = false;
      return;
    }
    const activeSegs = segmentsByOwner[owner] ?? [];
    writeDraftDoc(draftDocKeyForOwner(owner), activeSegs);
    writeDraft(draftKeyForOwner(owner), hasComposerPills(activeSegs) ? "" : text);
  }, [owner, text, segmentsByOwner]);

  // Hydrate held non-sending saved drafts for the active owner from localStorage.
  const skipSavedDraftsPersistRef = useRef(true);
  useEffect(() => {
    skipSavedDraftsPersistRef.current = true;
    const saved = readSavedDrafts(owner);
    setSavedDraftsByOwner((map) => (map[owner] !== undefined ? map : { ...map, [owner]: saved }));
  }, [owner]);

  useEffect(() => {
    if (skipSavedDraftsPersistRef.current) {
      skipSavedDraftsPersistRef.current = false;
      return;
    }
    const items = savedDraftsByOwner[owner];
    if (items !== undefined) {
      const res = writeSavedDrafts(owner, items);
      if (!res.ok) {
        notify(`Could not persist saved drafts: ${res.error}`, "error");
      }
    }
  }, [owner, savedDraftsByOwner]);

  // Keep enumerated recording devices fresh when microphones are plugged/unplugged.
  useEffect(() => {
    void refreshAudioInputDevices();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md || typeof md.addEventListener !== "function") return;
    const onDeviceChange = () => {
      void refreshAudioInputDevices();
    };
    md.addEventListener("devicechange", onDeviceChange);
    return () => {
      md.removeEventListener("devicechange", onDeviceChange);
    };
  }, []);

  // Promote any legacy single-slot replyTo (including persisted ones) into an inline
  // quote pill inside the editor so there is strictly one unified quoting mechanism.
  // Deduplicate by target key so persisted + live hydration never insert the same quote twice.
  const replyHydratedRef = useRef(false);
  useEffect(() => {
    if (branchId) return;
    const legacyKey = (t: { entryId: string; seq?: number; snippet: string }) =>
      `${t.entryId}:${t.seq ?? ""}:${t.snippet}`;
    const promoteLegacy = (target: { entryId: string; seq?: number; snippet: string }) => {
      const k = legacyKey(target);
      if (promotedLegacyReplyKeysRef.current.has(k)) return;
      promotedLegacyReplyKeysRef.current.add(k);
      const pill = {
        kind: "quote" as const,
        entryId: target.entryId,
        ...(target.seq !== undefined ? { seq: target.seq } : {}),
        snippet: target.snippet,
      };
      if (editorRef.current) {
        editorRef.current.insertPill(pill);
      } else {
        setSegmentsByOwner((map) => ({
          ...map,
          main: [
            ...(map.main ?? []),
            {
              type: "pill",
              pill: { ...pill, id: `cp_legacy_${target.entryId}_${target.seq ?? 0}` },
            },
          ],
        }));
      }
      requestAnimationFrame(() => {
        if (ownerRef.current === "main") editorRef.current?.focusEnd();
      });
    };

    if (!replyHydratedRef.current) {
      replyHydratedRef.current = true;
      const saved = readReplyTargetDraft();
      if (saved) {
        writeReplyTargetDraft(null);
        promoteLegacy(saved);
      }
    }
    if (replyTo) {
      clearReplyTo();
      promoteLegacy(replyTo);
    }
  }, [branchId, replyTo]);

  const attachWithPreview = useCallback(async (file: File, targetOwner: string) => {
    const item = await attachFile(file, targetOwner);
    if (!item || !file.type.startsWith("image/")) return;
    if (thumbUrlsRef.current[item.hash]) return;
    const url = URL.createObjectURL(file);
    thumbUrlsRef.current[item.hash] = url;
    setThumbByHash((prev) => ({ ...prev, [item.hash]: url }));
  }, []);

  useEffect(() => {
    const preventFileNav = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };
    window.addEventListener("dragover", preventFileNav);
    window.addEventListener("drop", preventFileNav);
    return () => {
      window.removeEventListener("dragover", preventFileNav);
      window.removeEventListener("drop", preventFileNav);
    };
  }, []);

  useEffect(() => {
    const activeHashes = new Set(stagedAttachments.map((a) => a.hash));
    let removed = false;
    for (const [hash, url] of Object.entries(thumbUrlsRef.current)) {
      if (!activeHashes.has(hash)) {
        URL.revokeObjectURL(url);
        delete thumbUrlsRef.current[hash];
        removed = true;
      }
    }
    if (removed) setThumbByHash({ ...thumbUrlsRef.current });
  }, [stagedAttachments]);

  useEffect(() => {
    return () => {
      for (const url of Object.values(thumbUrlsRef.current)) URL.revokeObjectURL(url);
      thumbUrlsRef.current = {};
      for (const dispose of topicTagCleanupsRef.current) dispose();
      topicTagCleanupsRef.current.clear();
    };
  }, []);

  const installedSkills = useStore(data, (s) => s.installedSkills);
  const extensions = useStore(data, (s) => s.extensions);
  const slashMatches = useMemo(
    () => (hasPills ? [] : buildSlashAutocompleteItems(installedSkills, text, extensions)),
    [installedSkills, extensions, text, hasPills],
  );

  useEffect(() => {
    setOverlayOpen("composer-plus", plusOpen);
    return () => setOverlayOpen("composer-plus", false);
  }, [plusOpen]);

  const slashOpen = slashMatches.length > 0;
  const safeSlashIndex = slashOpen ? Math.min(slashIndex, slashMatches.length - 1) : 0;

  useEffect(() => {
    setOverlayOpen("composer-slash", slashOpen);
    return () => setOverlayOpen("composer-slash", false);
  }, [slashOpen]);

  useEffect(() => {
    if (!slashOpen) return;
    void safeSlashIndex;
    activeSlashItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [slashOpen, safeSlashIndex]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (plusRef.current && !plusRef.current.contains(target)) setPlusOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, []);

  useEffect(() => {
    if (!dictating) return;
    const timer = setInterval(() => setDictSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [dictating]);

  const cleanupAudio = useCallback(() => {
    if (dictIntervalRef.current !== null) {
      clearInterval(dictIntervalRef.current);
      dictIntervalRef.current = null;
    }
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    dictInFlightRef.current = false;
  }, []);

  const startDictation = useCallback(
    async (opts?: { deviceId?: string; preserveBase?: boolean }) => {
      const gen = ++dictGenRef.current;
      const targetOwner = opts?.preserveBase ? dictOwnerRef.current : currentOwner();
      dictOwnerRef.current = targetOwner;
      const nextDict = prepareDictationRestart(
        { baseText: dictBaseTextRef.current, interimText: dictInterimTextRef.current },
        Boolean(opts?.preserveBase),
        draftsByOwnerRef.current[targetOwner] ?? "",
      );
      dictBaseTextRef.current = nextDict.baseText;
      dictInterimTextRef.current = nextDict.interimText;
      setDictBaseText(nextDict.baseText);
      setDictInterimText(nextDict.interimText);
      cleanupAudio();
      pcmChunksRef.current = [];
      pcmTotalSamplesRef.current = 0;
      dictDemoModeRef.current = false;
      dictStartedAtRef.current = Date.now();
      setDictating(true);
      setDictPhase("listening");
      if (!opts?.preserveBase) setDictSeconds(0);

      const animateSynthetic = () => {
        if (gen !== dictGenRef.current) return;
        const t = performance.now() / 160;
        setBars(
          Array.from({ length: 24 }, (_, i) => {
            const wave = Math.abs(Math.sin(t + i * 0.5) * Math.cos(t * 0.41 + i * 0.22));
            return Math.round(4 + wave * 20);
          }),
        );
        rafRef.current = requestAnimationFrame(animateSynthetic);
      };

      const startDemoStream = () => {
        dictDemoModeRef.current = true;
        animateSynthetic();
        dictIntervalRef.current = setInterval(() => {
          if (gen !== dictGenRef.current) return;
          const elapsed = Date.now() - dictStartedAtRef.current;
          const progress = demoDictationProgress(elapsed);
          if (progress) {
            dictInterimTextRef.current = progress;
            setDictInterimText(progress);
            setDictPhase(progress === DEMO_DICTATION_TEXT ? "listening" : "transcribing");
          }
        }, 320);
      };

      const preferredDeviceId =
        opts?.deviceId !== undefined ? opts.deviceId : dictationDeviceStore.get().selectedDeviceId;

      let acquiredStream: MediaStream | null = null;
      try {
        const opened = await openAudioInputStream(preferredDeviceId);
        if (gen !== dictGenRef.current) {
          for (const track of opened.stream.getTracks()) track.stop();
          return;
        }
        acquiredStream = opened.stream;
        if (opened.usedFallback && opened.fallbackReason) {
          notify(opened.fallbackReason, "info");
        }
        streamRef.current = opened.stream;
        // Refresh device list now that permission has been granted so real labels appear.
        void refreshAudioInputDevices();

        const audioCtx = new AudioContext();
        audioCtxRef.current = audioCtx;
        pcmSampleRateRef.current = audioCtx.sampleRate || 48_000;
        if (audioCtx.state === "suspended") {
          void audioCtx.resume().catch(() => undefined);
        }

        const source = audioCtx.createMediaStreamSource(opened.stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        source.connect(analyser);

        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        processor.onaudioprocess = (ev) => {
          if (gen !== dictGenRef.current) return;
          const channel = ev.inputBuffer.getChannelData(0);
          if (!channel || channel.length === 0) return;
          const copy = new Float32Array(channel.length);
          copy.set(channel);
          pcmChunksRef.current.push(copy);
          pcmTotalSamplesRef.current += copy.length;
        };
        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(audioCtx.destination);
        processorRef.current = processor;

        const bins = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (gen !== dictGenRef.current) return;
          analyser.getByteFrequencyData(bins);
          setBars(
            Array.from({ length: 24 }, (_, i) => {
              const val = bins[i % bins.length] ?? 0;
              return Math.max(4, Math.min(24, Math.round((val / 255) * 24)));
            }),
          );
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);

        // Progressive streaming transcription every ~1.75s with single in-flight lock.
        dictIntervalRef.current = setInterval(() => {
          if (gen !== dictGenRef.current || dictInFlightRef.current) return;
          const capturedMs = pcmDurationMs(pcmTotalSamplesRef.current, pcmSampleRateRef.current);
          if (capturedMs < 600) return;
          const wavBytes = encodePcm16Wav(
            pcmChunksRef.current,
            pcmSampleRateRef.current,
            TARGET_DICTATION_SAMPLE_RATE,
          );
          if (wavBytes.byteLength <= 44) return;
          dictInFlightRef.current = true;
          setDictPhase("transcribing");
          void api()
            .transcribe(wavBytes, "audio/wav")
            .then((partial) => {
              if (gen !== dictGenRef.current) return;
              const trimmed = partial.trim();
              if (trimmed) {
                dictInterimTextRef.current = trimmed;
                setDictInterimText(trimmed);
              }
            })
            .catch(() => {
              // Keep live recording active; final pass surfaces fatal transcription errors.
            })
            .finally(() => {
              if (gen !== dictGenRef.current) return;
              dictInFlightRef.current = false;
              setDictPhase("listening");
            });
        }, 1750);
      } catch (err) {
        stopMediaStreamTracks(acquiredStream);
        cleanupAudio();
        if (gen !== dictGenRef.current) return;
        if (isDemo()) {
          startDemoStream();
          return;
        }
        setDictating(false);
        setDictPhase("listening");
        notify(
          `Microphone unavailable: ${err instanceof Error ? err.message : "permission denied"}`,
          "error",
        );
      }
    },
    [cleanupAudio],
  );

  const startDictationRef = useRef(startDictation);
  startDictationRef.current = startDictation;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  useEffect(() => {
    const onStartDict = () => void startDictationRef.current();
    const onFocusComposer = () => editorRef.current?.focusEnd();
    const onDraftComposer = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: unknown; preserveTrailingSpace?: unknown }>)
        .detail;
      const incoming = typeof detail?.text === "string" ? detail.text : "";
      if (!incoming.trim()) return;
      const preserveTrailingSpace = detail?.preserveTrailingSpace === true;
      const targetOwner = ownerRef.current;
      const currentSegs =
        editorRef.current?.getSegments() ?? segmentsByOwnerRef.current[targetOwner] ?? [];
      const currentPlain = plainTextFromSegments(currentSegs);
      if (!hasComposerPills(currentSegs)) {
        const nextText = appendComposerDraft(currentPlain, incoming, preserveTrailingSpace);
        const segs: ComposerSegment[] = nextText ? [{ type: "text", text: nextText }] : [];
        setDraftsByOwner((map) => ({ ...map, [targetOwner]: nextText }));
        setSegmentsByOwner((map) => ({ ...map, [targetOwner]: segs }));
        editorRef.current?.setSegments(segs);
      } else {
        const chunk = preserveTrailingSpace ? incoming.trimStart() : incoming.trim();
        const incomingSegs: ComposerSegment[] = [{ type: "text", text: chunk }];
        const merged = appendComposerSegments(currentSegs, incomingSegs);
        setSegmentsByOwner((map) => ({ ...map, [targetOwner]: merged }));
        setDraftsByOwner((map) => ({ ...map, [targetOwner]: plainTextFromSegments(merged) }));
        editorRef.current?.appendSegments(incomingSegs);
      }
      requestAnimationFrame(() => editorRef.current?.focusEnd());
    };
    const onAddPill = (event: Event) => {
      const detail = (event as CustomEvent<AddPillEventDetail>).detail;
      if (!detail?.pill) return;
      const targetOwner = ownerRef.current;
      if (dictatingRef.current || !editorRef.current) {
        const pill = {
          ...detail.pill,
          id:
            detail.pill.id?.trim() ||
            `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        };
        const currentSegs = segmentsByOwnerRef.current[targetOwner] ?? [];
        const updatedSegs: ComposerSegment[] = [...currentSegs, { type: "pill", pill }];
        segmentsByOwnerRef.current = {
          ...segmentsByOwnerRef.current,
          [targetOwner]: updatedSegs,
        };
        setSegmentsByOwner((map) => ({
          ...map,
          [targetOwner]: updatedSegs,
        }));
        if (dictatingRef.current && dictOwnerRef.current === targetOwner) {
          const updatedPlain = plainTextFromSegments(updatedSegs);
          dictBaseTextRef.current = updatedPlain;
          setDictBaseText(updatedPlain);
        }
        return;
      }
      editorRef.current.insertPill(detail.pill);
      requestAnimationFrame(() => editorRef.current?.focus());
    };
    window.addEventListener("pitchfork:dictation-start", onStartDict);
    window.addEventListener("pitchfork:focus-composer", onFocusComposer);
    window.addEventListener("pitchfork:draft-composer", onDraftComposer);
    window.addEventListener(ADD_COMPOSER_PILL_EVENT, onAddPill);
    return () => {
      window.removeEventListener("pitchfork:dictation-start", onStartDict);
      window.removeEventListener("pitchfork:focus-composer", onFocusComposer);
      window.removeEventListener("pitchfork:draft-composer", onDraftComposer);
      window.removeEventListener(ADD_COMPOSER_PILL_EVENT, onAddPill);
      ++dictGenRef.current;
      cleanupAudio();
    };
  }, [cleanupAudio]);

  const cancelDictation = () => {
    ++dictGenRef.current;
    cleanupAudio();
    pcmChunksRef.current = [];
    pcmTotalSamplesRef.current = 0;
    dictInterimTextRef.current = "";
    dictBaseTextRef.current = "";
    dictDemoModeRef.current = false;
    setDictInterimText("");
    setDictBaseText("");
    setDictPhase("listening");
    setDictating(false);
    setDictSeconds(0);
    requestAnimationFrame(() => editorRef.current?.focusEnd());
  };

  const finishDictation = async () => {
    const targetOwner = dictOwnerRef.current;
    const interimFallback = dictInterimTextRef.current;
    const wasDemo = dictDemoModeRef.current;
    const chunks = pcmChunksRef.current;
    const sampleRate = pcmSampleRateRef.current;
    const totalSamples = pcmTotalSamplesRef.current;

    const gen = ++dictGenRef.current;
    cleanupAudio();
    pcmChunksRef.current = [];
    pcmTotalSamplesRef.current = 0;
    dictDemoModeRef.current = false;

    const commitAndReset = (finalTranscript: string, hadNewAudio: boolean, isDemoMode: boolean) => {
      // Read live base text at commit time (after any await) so drafts edited during
      // `Finalizing…` and speech folded during a mic switch are never overwritten.
      const liveBaseText = dictBaseTextRef.current;
      const result = resolveDictationFinishCommit({
        liveBaseText,
        interimText: interimFallback,
        finalTranscript,
        hadNewAudio,
        isDemoMode,
      });
      setDictating(false);
      setDictInterimText("");
      dictInterimTextRef.current = "";
      dictBaseTextRef.current = "";
      setDictBaseText("");
      setDictPhase("listening");
      setDictSeconds(0);
      if (result.shouldCommit) {
        // Extract only the newly spoken text so earlier interleaved pills & mid-dictation
        // insertions stay in their exact original order without hoisting pills ahead of prose.
        const spokenDelta = (
          finalTranscript.trim() ||
          interimFallback.trim() ||
          (isDemoMode ? DEMO_DICTATION_TEXT : "")
        ).trim();
        const liveSegs = segmentsByOwnerRef.current[targetOwner] ?? [];
        const nextSegs: ComposerSegment[] = spokenDelta
          ? appendDictationTranscriptToSegments(liveSegs, spokenDelta)
          : liveSegs.length > 0
            ? [...liveSegs]
            : result.committedText
              ? [{ type: "text", text: result.committedText }]
              : [];
        const nextPlain = plainTextFromSegments(nextSegs);
        segmentsByOwnerRef.current = { ...segmentsByOwnerRef.current, [targetOwner]: nextSegs };
        draftsByOwnerRef.current = { ...draftsByOwnerRef.current, [targetOwner]: nextPlain };
        setDraftsByOwner((map) => ({ ...map, [targetOwner]: nextPlain }));
        setSegmentsByOwner((map) => ({ ...map, [targetOwner]: nextSegs }));
        writeDraftDoc(draftDocKeyForOwner(targetOwner), nextSegs);
        writeDraft(draftKeyForOwner(targetOwner), hasComposerPills(nextSegs) ? "" : nextPlain);
        requestAnimationFrame(() => {
          // Only update the mounted live editor if the user is still viewing `targetOwner`.
          if (ownerRef.current === targetOwner) {
            editorRef.current?.setSegments(nextSegs);
            editorRef.current?.focusEnd();
          }
        });
      } else if (result.showNoAudioError) {
        notify("No audio captured", "error");
      }
    };

    if (wasDemo) {
      commitAndReset(interimFallback.trim() || DEMO_DICTATION_TEXT, false, true);
      return;
    }

    if (totalSamples === 0) {
      commitAndReset("", false, isDemo());
      return;
    }

    setDictPhase("finalizing");
    try {
      const finalWav = encodePcm16Wav(chunks, sampleRate, TARGET_DICTATION_SAMPLE_RATE);
      const transcript = await api().transcribe(finalWav, "audio/wav");
      if (gen !== dictGenRef.current) return;
      commitAndReset(transcript, true, false);
    } catch (err) {
      if (gen !== dictGenRef.current) return;
      commitAndReset("", true, false);
      notify(
        err instanceof Error ? err.message : "Audio transcription unavailable on this daemon",
        "error",
      );
    }
  };

  const runSlash = async (cmdLine: string) => {
    const [cmd, ...rest] = cmdLine.trim().split(/\s+/);
    const arg = rest.join(" ");
    switch (cmd) {
      case "/fork":
        setText("");
        await forkBranch(arg || undefined, arg || "New branch");
        break;
      case "/new":
      case "/compact":
        setText("");
        await resetSession();
        break;
      case "/thinking":
        setText("");
        cycleReasoningLevel(owner);
        break;
      case "/attach":
        setText("");
        fileInputRef.current?.click();
        break;
      case "/detach":
        setText("");
        clearAttachments(owner);
        notify("Cleared staged attachments");
        break;
      case "/model":
      case "/provider":
        setText("");
        modelPickerRef.current?.querySelector("button")?.click();
        void loadModels(activeProvider);
        break;
      case "/back":
        setText("");
        stepOut();
        break;
      case "/library":
        setText("");
        setMainSurface("library");
        break;
      case "/wiki":
        setText("");
        setMainSurface("wiki");
        break;
      case "/ledger":
      case "/search":
        setText("");
        setMainViewMode(ui.get().mainViewMode === "ledger" ? "chat" : "ledger");
        break;
      case "/theme": {
        setText("");
        const current = ui.get().theme;
        const idx = THEMES.findIndex((t) => t.id === current);
        const next = THEMES[(idx + 1) % THEMES.length] ?? THEMES[0];
        if (next) {
          setTheme(next.id);
          notify(`Theme: ${next.name}`);
        }
        break;
      }
      case "/settings":
        setText("");
        openSettings();
        break;
      case "/help":
        setText("");
        notify(
          "Commands: /fork /new /compact /thinking /attach /model /library /wiki /ledger /theme (plus skills & extension commands)",
        );
        break;
      default: {
        const cleanCmd = (cmd ?? "").replace(/^\/+/, "").toLowerCase();
        let matchedExt: { extId: string; cmdName: string } | undefined;
        for (const ext of data.get().extensions) {
          if (ext.loaded === false || ext.enabled === false) continue;
          const found = (ext.commands ?? []).find(
            (c) => c.name.replace(/^\/+/, "").toLowerCase() === cleanCmd,
          );
          if (found) {
            matchedExt = { extId: ext.id, cmdName: found.name };
            break;
          }
        }
        if (matchedExt) {
          setText("");
          await runExtensionCommand(matchedExt.extId, matchedExt.cmdName, rest);
        } else {
          notify(`Unknown command ${cmd}. Prefix with a space to send literally.`, "error");
        }
        break;
      }
    }
  };

  const applyTopicTagForNewMessage = useCallback(
    (topicId: string, prevMaxSeq: number, sentText: string, prevQueueIds: ReadonlySet<string>) => {
      const expectedText = sentText.trim();
      const hasNewMatchingQueueItem = () =>
        (data.get().queue.main ?? []).some(
          (q) => !prevQueueIds.has(q.id) && q.text.trim() === expectedText,
        );
      const findNewHumanSeq = (): number | null => {
        const ledger = data.get().ledger;
        for (let i = ledger.length - 1; i >= 0; i -= 1) {
          const entry = ledger[i];
          if (!entry || entry.seq <= prevMaxSeq) break;
          if (
            entry.kind === "message" &&
            entry.role === "human" &&
            entry.text.trim() === expectedText
          ) {
            return entry.seq;
          }
        }
        return null;
      };

      const commitTag = (seq: number) => {
        void tagLedgerEntry(seq, topicId)
          .then((res) => {
            const tag = res?.tag;
            if (tag) {
              data.set((s) => ({
                ledgerTags: { ...s.ledgerTags, [seq]: tag },
              }));
            }
          })
          .catch((err) => {
            notify(
              `Could not tag message to topic: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          });
      };

      if (hasNewMatchingQueueItem()) return;
      const immediateSeq = findNewHumanSeq();
      if (immediateSeq !== null) {
        commitTag(immediateSeq);
        return;
      }

      let finished = false;
      const dispose = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        unsub();
        topicTagCleanupsRef.current.delete(dispose);
      };
      const unsub = data.subscribe(() => {
        if (hasNewMatchingQueueItem()) {
          dispose();
          return;
        }
        const seq = findNewHumanSeq();
        if (seq !== null) {
          dispose();
          commitTag(seq);
        }
      });
      const timer = setTimeout(dispose, 10_000);
      topicTagCleanupsRef.current.add(dispose);
    },
    [],
  );

  const handleSendMenuOpenChange = useCallback((open: boolean) => {
    setOverlayOpen("composer-send-menu", open);
  }, []);

  const handleMicMenuOpenChange = useCallback((open: boolean) => {
    setOverlayOpen("composer-mic-menu", open);
  }, []);

  const handleSaveDraft = useCallback(() => {
    const targetOwner = owner;
    const liveSegments =
      editorRef.current?.getSegments() ?? segmentsByOwnerRef.current[targetOwner] ?? [];
    const hasInlinePills = hasComposerPills(liveSegments);
    const currentText = hasInlinePills
      ? serializeComposerSegments(liveSegments)
      : (draftsByOwnerRef.current[targetOwner] ?? "");
    const currentAttachments = data.get().attachments[targetOwner] ?? [];
    const currentReply = targetOwner === "main" ? ui.get().replyTo : null;
    const existing = savedDraftsByOwnerRef.current[targetOwner] ?? readSavedDrafts(targetOwner);
    const saved = saveDraftToStorage(targetOwner, existing, {
      text: currentText,
      attachments: currentAttachments,
      replyTo: hasInlinePills ? null : currentReply,
      ...(hasInlinePills ? { segments: liveSegments } : {}),
    });
    if (!saved.ok) {
      if (!saved.empty) {
        notify(`Could not save draft: ${saved.error}`, "error");
      }
      return;
    }

    setSavedDraftsByOwner((map) => ({ ...map, [targetOwner]: saved.items }));
    setDraftsByOwner((map) => (map[targetOwner] ? { ...map, [targetOwner]: "" } : map));
    setSegmentsByOwner((map) => (map[targetOwner]?.length ? { ...map, [targetOwner]: [] } : map));
    editorRef.current?.setSegments([]);
    if (currentAttachments.length > 0) clearAttachments(targetOwner);
    if (currentReply) clearReplyTo();
    notify("Saved draft — won't auto-send");
  }, [owner]);

  const handleSendSavedDraft = useCallback(
    async (item: SavedDraftItem) => {
      const targetOwner = owner;
      const hasInlinePills = Boolean(item.segments && hasComposerPills(item.segments));
      const payloadText =
        hasInlinePills && item.segments
          ? serializeComposerSegments(item.segments)
          : formatSavedDraftPayload(item);
      if (!payloadText) return;
      const singleReplyEntryId =
        hasInlinePills && item.segments
          ? resolveSingleReplyEntryId(item.segments)
          : item.replyTo?.entryId;
      setBusySavedDraftId(item.id);
      try {
        const reasoningLevel = data.get().reasoning[targetOwner];
        const currentFilters = effectiveTopicFilters(ui.get());
        const activeTopicId =
          targetOwner !== "main"
            ? undefined
            : currentFilters.length === 1
              ? currentFilters[0]
              : undefined;
        await api().sendMessage(targetOwner, payloadText, {
          ...(reasoningLevel ? { reasoningLevel } : {}),
          ...(item.attachments?.length
            ? { attachmentBlobs: item.attachments.map((a) => a.hash) }
            : {}),
          ...(singleReplyEntryId ? { replyToEntryId: singleReplyEntryId } : {}),
          ...(!hasInlinePills && item.replyTo?.snippet ? { quotedText: item.replyTo.snippet } : {}),
          ...(activeTopicId ? { topicId: activeTopicId } : {}),
          mode: "immediate",
        });
        setSavedDraftsByOwner((map) => ({
          ...map,
          [targetOwner]: removeSavedDraftItem(map[targetOwner] ?? [], item.id),
        }));
      } catch (err) {
        notify(`Send draft failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusySavedDraftId((cur) => (cur === item.id ? null : cur));
      }
    },
    [owner],
  );

  const handleEditSavedDraft = useCallback(
    (item: SavedDraftItem) => {
      const targetOwner = owner;
      setSavedDraftsByOwner((map) => ({
        ...map,
        [targetOwner]: removeSavedDraftItem(map[targetOwner] ?? [], item.id),
      }));
      const currentSegs =
        editorRef.current?.getSegments() ?? segmentsByOwnerRef.current[targetOwner] ?? [];
      const merged =
        item.segments && hasComposerPills(item.segments)
          ? appendComposerSegments(currentSegs, item.segments)
          : item.text
            ? appendComposerSegments(currentSegs, [{ type: "text", text: item.text }])
            : currentSegs;
      if (merged !== currentSegs) {
        const mergedPlain = plainTextFromSegments(merged);
        segmentsByOwnerRef.current = { ...segmentsByOwnerRef.current, [targetOwner]: merged };
        draftsByOwnerRef.current = { ...draftsByOwnerRef.current, [targetOwner]: mergedPlain };
        setSegmentsByOwner((map) => ({ ...map, [targetOwner]: merged }));
        setDraftsByOwner((map) => ({ ...map, [targetOwner]: mergedPlain }));
        if (!dictatingRef.current && ownerRef.current === targetOwner) {
          editorRef.current?.setSegments(merged);
        }
        if (dictatingRef.current && dictOwnerRef.current === targetOwner) {
          const addedText =
            item.segments && hasComposerPills(item.segments)
              ? plainTextFromSegments(item.segments)
              : item.text;
          if (addedText) {
            const nextBase = foldDraftTextIntoDictationBase(dictBaseTextRef.current, addedText);
            dictBaseTextRef.current = nextBase;
            setDictBaseText(nextBase);
          }
        }
      }
      if (item.attachments?.length) {
        data.set((s) => {
          const existing = s.attachments[targetOwner] ?? [];
          const seen = new Set(existing.map((a) => a.hash));
          const merged: StagedAttachment[] = [...existing];
          for (const att of item.attachments ?? []) {
            if (!seen.has(att.hash)) {
              merged.push(att);
              seen.add(att.hash);
            }
          }
          return { attachments: { ...s.attachments, [targetOwner]: merged } };
        });
      }
      if (targetOwner === "main" && item.replyTo && !item.segments?.length) {
        const resolved = resolveReplyTargetOnEditDraft(ui.get().replyTo, item.replyTo);
        if (resolved.nextReply) {
          editorRef.current?.insertPill({
            kind: "quote",
            entryId: resolved.nextReply.entryId,
            ...(resolved.nextReply.seq !== undefined ? { seq: resolved.nextReply.seq } : {}),
            snippet: resolved.nextReply.snippet,
          });
        }
      }
      requestAnimationFrame(() => editorRef.current?.focusEnd());
    },
    [owner],
  );

  const handleDeleteSavedDraft = useCallback(
    (id: string) => {
      const targetOwner = owner;
      setSavedDraftsByOwner((map) => ({
        ...map,
        [targetOwner]: removeSavedDraftItem(map[targetOwner] ?? [], id),
      }));
    },
    [owner],
  );

  const canCaptureScreenshot = isTauri() || isDemo();

  const handleCaptureScreenshot = useCallback(
    async (mode: ComposerScreenshotMode) => {
      const targetOwner = owner;
      setCapturingScreenshot(mode);
      try {
        if (isTauri()) {
          const res = await captureComposerScreenshot(mode);
          if (res.cancelled) return;
          if (!res.bytesBase64) {
            throw new Error("Screenshot returned no image data");
          }
          const filename = res.filename || `screenshot-${mode}-${Date.now()}.png`;
          const file = base64PngToFile(res.bytesBase64, filename, res.mimeType || "image/png");
          await attachWithPreview(file, targetOwner);
          requestAnimationFrame(() => editorRef.current?.focusEnd());
          return;
        }
        if (isDemo()) {
          const canvas = document.createElement("canvas");
          canvas.width = 480;
          canvas.height = 300;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#1f2430";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.strokeStyle = "#5c667a";
            ctx.lineWidth = 2;
            ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48);
            ctx.fillStyle = "#e6ebf5";
            ctx.font = "600 18px system-ui, sans-serif";
            ctx.fillText(
              mode === "window" ? "Window screenshot (demo)" : "Screen screenshot (demo)",
              48,
              140,
            );
            ctx.fillStyle = "#9aa4b8";
            ctx.font = "13px system-ui, sans-serif";
            ctx.fillText("Native macOS capture runs inside Pitchfork Desktop.", 48, 170);
          }
          const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/png"),
          );
          if (blob) {
            const file = new File([blob], `screenshot-${mode}-demo.png`, { type: "image/png" });
            await attachWithPreview(file, targetOwner);
            requestAnimationFrame(() => editorRef.current?.focusEnd());
          }
          return;
        }
        notify("Screenshot capture requires Pitchfork Desktop", "error");
      } catch (err) {
        notify(err instanceof Error ? err.message : "Screenshot capture failed", "error");
      } finally {
        setCapturingScreenshot(null);
      }
    },
    [owner, attachWithPreview],
  );

  const handleSubmit = async (modeOverride: ComposerSendMode = "immediate") => {
    const submitOwner = owner;
    const liveSegments =
      editorRef.current?.getSegments() ?? segmentsByOwnerRef.current[submitOwner] ?? [];
    const submittedHasPills = hasComposerPills(liveSegments);
    const submittedRaw = plainTextFromSegments(liveSegments);
    const trimmed = submittedRaw.trim();
    const currentAttachments = data.get().attachments[submitOwner] ?? [];
    if (!hasSendableSegments(liveSegments) && currentAttachments.length === 0) return;
    if (!submittedHasPills && trimmed.startsWith("/")) {
      const leadingCmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
      const isInstalledSkill = data
        .get()
        .installedSkills.some((s) => `/${s.slug.toLowerCase()}` === leadingCmd);
      if (!isInstalledSkill) {
        await runSlash(trimmed);
        return;
      }
    }
    const payloadText = submittedHasPills
      ? serializeComposerSegments(liveSegments)
      : trimmed ||
        (currentAttachments.length === 1
          ? `[Attached: ${currentAttachments[0]?.filename ?? "file"}]`
          : `[Attached ${currentAttachments.length} files: ${currentAttachments.map((a) => a.filename).join(", ")}]`);
    const singleReplyEntryId = submittedHasPills
      ? resolveSingleReplyEntryId(liveSegments)
      : undefined;
    const currentFilters = effectiveTopicFilters(ui.get());
    const submitTopicFiltersKey = currentFilters.join("\0");
    const activeTopicId =
      submitOwner !== "main"
        ? null
        : currentFilters.length === 1
          ? (currentFilters[0] ?? null)
          : effectiveSelectedMultiTopicId;
    const requestedMode = submitOwner === "main" ? modeOverride : "immediate";
    const prevMaxSeq = activeTopicId
      ? data
          .get()
          .ledger.reduce((maxSeq, entry) => Math.max(maxSeq, entry.seq), data.get().latestSeq)
      : 0;
    const prevQueueIds = activeTopicId
      ? new Set((data.get().queue.main ?? []).map((q) => q.id))
      : new Set<string>();
    setDraftsByOwner((map) => (map[submitOwner] ? { ...map, [submitOwner]: "" } : map));
    setSegmentsByOwner((map) => (map[submitOwner]?.length ? { ...map, [submitOwner]: [] } : map));
    editorRef.current?.setSegments([]);
    const discussTether =
      submitOwner === "main" && requestedMode === "immediate" ? ui.get().attentionDiscuss : null;
    const ok = await sendMessage(payloadText, submitOwner, {
      mode: requestedMode,
      ...(submitOwner === "main" ? { topicId: activeTopicId } : {}),
      ...(singleReplyEntryId ? { replyToEntryId: singleReplyEntryId } : {}),
      ...(discussTether ? { replyToAttentionId: discussTether.id } : {}),
    });
    if (!ok) {
      const activeOwnerNow = ownerRef.current;
      const currentActiveSegs =
        activeOwnerNow === submitOwner
          ? (editorRef.current?.getSegments() ?? segmentsByOwnerRef.current[activeOwnerNow] ?? [])
          : (segmentsByOwnerRef.current[activeOwnerNow] ?? []);
      const currentSubmitSegs = segmentsByOwnerRef.current[submitOwner] ?? [];
      const recovery = resolveFailedSendRecovery({
        submitOwner,
        activeOwner: activeOwnerNow,
        failedSegments: liveSegments,
        currentActiveSegments: currentActiveSegs,
        currentSubmitOwnerSegments: currentSubmitSegs,
      });
      if (recovery.shouldWriteStorage) {
        const recoveredPlain = plainTextFromSegments(recovery.nextOwnerSegments);
        segmentsByOwnerRef.current = {
          ...segmentsByOwnerRef.current,
          [submitOwner]: recovery.nextOwnerSegments,
        };
        draftsByOwnerRef.current = {
          ...draftsByOwnerRef.current,
          [submitOwner]: recoveredPlain,
        };
        setDraftsByOwner((map) => ({ ...map, [submitOwner]: recoveredPlain }));
        setSegmentsByOwner((map) => ({ ...map, [submitOwner]: recovery.nextOwnerSegments }));
        writeDraftDoc(draftDocKeyForOwner(submitOwner), recovery.nextOwnerSegments);
        writeDraft(
          draftKeyForOwner(submitOwner),
          hasComposerPills(recovery.nextOwnerSegments) ? "" : recoveredPlain,
        );
        if (recovery.restoreToLiveEditor) {
          editorRef.current?.setSegments(recovery.nextOwnerSegments);
        }
      }
      return;
    }
    const scopeUnchanged =
      ownerRef.current === submitOwner &&
      effectiveTopicFilters(ui.get()).join("\0") === submitTopicFiltersKey;
    if (discussTether && scopeUnchanged && ui.get().attentionDiscuss?.id === discussTether.id) {
      clearAttentionDiscuss();
    }
    if (requestedMode === "queue" && scopeUnchanged) {
      setQueuedFeedback(true);
      if (queuedFeedbackTimerRef.current) clearTimeout(queuedFeedbackTimerRef.current);
      queuedFeedbackTimerRef.current = setTimeout(() => {
        queuedFeedbackTimerRef.current = null;
        setQueuedFeedback(false);
      }, 2200);
    }
    if (effectiveSelectedMultiTopicId) {
      setSelectedMultiTopicId(null);
    }
    if (activeTopicId && requestedMode !== "queue") {
      applyTopicTagForNewMessage(activeTopicId, prevMaxSeq, payloadText, prevQueueIds);
    }
  };

  const updateOwnerQueue = useCallback(
    (items: QueuedMessage[]) => {
      data.set((s) => ({ queue: { ...s.queue, [owner]: items } }));
    },
    [owner],
  );

  const handleSendQueueNow = useCallback(
    async (id: string) => {
      setBusyQueueAction(id);
      try {
        const res = await sendQueueNow(id);
        updateOwnerQueue(res.items);
      } catch (err) {
        notify(`Send failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyQueueAction((cur) => (cur === id ? null : cur));
      }
    },
    [updateOwnerQueue],
  );

  const handleForkQueueNow = useCallback(
    async (id: string) => {
      setBusyQueueAction(id);
      try {
        const res = await forkQueueNow(id);
        data.set((s) => ({
          queue: { ...s.queue, [owner]: res.items },
          threads: { ...s.threads, [res.thread.id]: res.thread },
          threadMeta: {
            ...s.threadMeta,
            [res.thread.id]: {
              title: res.thread.title,
              ...(res.thread.interactive !== undefined
                ? { interactive: res.thread.interactive }
                : {}),
            },
          },
        }));
        void refreshThreads();
        notify(`Forked "${res.thread.title}"`);
      } catch (err) {
        notify(`Fork failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyQueueAction((cur) => (cur === id ? null : cur));
      }
    },
    [owner],
  );

  const handleGroupWithPrevious = useCallback(
    async (groupIdx: number) => {
      const prevGroup = displayQueueGroups[groupIdx - 1];
      const curGroup = displayQueueGroups[groupIdx];
      if (!prevGroup || !curGroup) return;
      const ids = [...prevGroup.items.map((i) => i.id), ...curGroup.items.map((i) => i.id)];
      const actionKey = curGroup.key;
      setBusyQueueAction(actionKey);
      try {
        const res = await groupQueue(ids, prevGroup.groupId);
        updateOwnerQueue(res.items);
      } catch (err) {
        notify(`Group failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyQueueAction((cur) => (cur === actionKey ? null : cur));
      }
    },
    [displayQueueGroups, updateOwnerQueue],
  );

  const handleUngroup = useCallback(
    async (opts: { id?: string; groupId?: string }, actionKey: string) => {
      setBusyQueueAction(actionKey);
      try {
        const res = await ungroupQueue(opts);
        updateOwnerQueue(res.items);
      } catch (err) {
        notify(`Ungroup failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyQueueAction((cur) => (cur === actionKey ? null : cur));
      }
    },
    [updateOwnerQueue],
  );

  const handleQueueDrop = useCallback(
    async (targetKey: string, pos: "before" | "after") => {
      const draggedKey = dragQueueKey;
      setDragQueueKey(null);
      setDropTarget(null);
      if (!draggedKey || draggedKey === targetKey) return;
      const prevItems = data.get().queue[owner] ?? [];
      const nextOrderedIds = reorderQueueGroupIds(prevItems, draggedKey, targetKey, pos);
      const prevIds = prevItems.map((i) => i.id);
      if (
        nextOrderedIds.length === prevIds.length &&
        nextOrderedIds.every((id, i) => id === prevIds[i])
      ) {
        return;
      }
      updateOwnerQueue(applyQueueOrder(prevItems, nextOrderedIds));
      try {
        const res = await reorderQueue(nextOrderedIds, owner);
        updateOwnerQueue(res.items);
      } catch (err) {
        updateOwnerQueue(prevItems);
        notify(`Reorder failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
    [dragQueueKey, owner, updateOwnerQueue],
  );

  const renderQueueDecisionBadge = (groupItems: readonly QueuedMessage[]) => {
    const picked = pickQueueGroupDecision(groupItems);
    if (!picked) return null;
    const { item, decision } = picked;
    if (decision.action === "sequence") {
      return (
        <span
          className="shrink-0 rounded border border-border-seam bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
          title={decision.reason || "Sequenced behind current turn"}
        >
          Sequenced
        </span>
      );
    }
    if (decision.action === "would_fork") {
      return (
        <span className="inline-flex shrink-0 items-center gap-1">
          <span
            className="rounded border border-attention/35 bg-surface-attention px-1.5 py-0.5 text-[10px] font-medium text-warning-text"
            title={decision.reason || "Suggested to fork into a separate Worker"}
          >
            Would fork
          </span>
          <button
            type="button"
            disabled={busyQueueAction === item.id}
            className="inline-flex h-5 cursor-pointer items-center gap-1 rounded border border-attention/40 bg-background px-1.5 text-[10px] font-medium text-warning-text transition-colors hover:bg-surface-attention disabled:opacity-50"
            title={decision.reason ? `Fork now: ${decision.reason}` : "Fork into a Worker now"}
            onClick={() => void handleForkQueueNow(item.id)}
          >
            <GitFork className="size-2.5" />
            <span>Fork now</span>
          </button>
        </span>
      );
    }
    if (decision.action === "auto_fork") {
      return (
        <button
          type="button"
          disabled={!decision.forkedThreadId}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-timeline-accent/35 bg-timeline-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-timeline-accent transition-colors hover:bg-timeline-accent/20 disabled:cursor-default disabled:opacity-70"
          title={
            decision.reason
              ? `${decision.reason} — click to open in Workbench`
              : "Auto-forked — click to open in Workbench"
          }
          onClick={() => {
            if (decision.forkedThreadId) openThreadTab(decision.forkedThreadId);
          }}
        >
          <GitFork className="size-2.5" />
          <span>Auto-forked</span>
        </button>
      );
    }
    return null;
  };

  const hasDraggedFiles = (e: React.DragEvent): boolean => {
    const types = e.dataTransfer?.types;
    return Boolean(types && Array.from(types).includes("Files"));
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragOver(false);
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    const targetOwner = owner;
    for (const file of files) void attachWithPreview(file, targetOwner);
    editorRef.current?.focusEnd();
  };

  const handlePasteFiles = useCallback(
    (files: File[]) => {
      const targetOwner = owner;
      for (const file of files) void attachWithPreview(file, targetOwner);
    },
    [owner, attachWithPreview],
  );

  const formatTimer = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

  const hasSavedDraftsTray = savedDrafts.length > 0;
  const hasQueueTray = visibleQueued.length > 0;
  const hasTray = drafts.length > 0;
  const hasDockedAbove = hasSavedDraftsTray || hasQueueTray || hasTray;
  const canSend = hasSendableSegments(segments) || stagedAttachments.length > 0;

  return (
    <section
      data-composer-box=""
      className="shrink-0 bg-background px-5 pb-3 pt-1.5"
      aria-label="Message composer"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="mx-auto w-full max-w-3xl">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            for (const file of files) void attachWithPreview(file, owner);
          }}
        />

        {/* Staged Attachment Chips & Image Tiles */}
        {stagedAttachments.length > 0 && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            {stagedAttachments.map((att) => {
              const thumbUrl = thumbByHash[att.hash];
              if (thumbUrl) {
                return (
                  <div
                    key={att.hash}
                    className="group/att relative h-12 w-16 overflow-hidden rounded-md border border-border bg-surface-raised shadow-2xs"
                    title={att.filename}
                  >
                    <img className="h-full w-full object-cover" src={thumbUrl} alt={att.filename} />
                    <button
                      type="button"
                      className="absolute top-1 right-1 inline-flex size-4 cursor-pointer items-center justify-center rounded-full bg-background/85 text-foreground opacity-0 shadow-xs backdrop-blur-xs transition-opacity hover:bg-background group-hover/att:opacity-100 focus-visible:opacity-100"
                      aria-label={`Remove ${att.filename}`}
                      title={`Remove ${att.filename}`}
                      onClick={() => removeAttachment(owner, att.hash)}
                    >
                      <X className="size-2.5" strokeWidth={2.2} />
                    </button>
                  </div>
                );
              }
              return (
                <span
                  key={att.hash}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-raised py-1 pr-1.5 pl-2 text-xs text-foreground"
                  title={att.hash}
                >
                  <Paperclip className="size-3 text-subtle-foreground" />
                  <span className="max-w-[180px] truncate">{att.filename}</span>
                  <button
                    type="button"
                    className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                    aria-label={`Remove ${att.filename}`}
                    onClick={() => removeAttachment(owner, att.hash)}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        {/* Unified attention dock above composer (replaces NextDecisionTray) */}
        {!branchId && !dictating && dockItems.length > 0 && (
          <AttentionDock
            items={dockItems}
            onAnswer={(id, body) => answerAttention(id, body)}
            onApprove={(id, decision) => approveAttention(id, decision)}
            onAck={(id) => ackAttention(id)}
            onCancel={(id) => cancelAttention(id)}
            onAction={(id) => runAttentionAction(id)}
            onSecret={(id, value) => submitAttentionSecret(id, value)}
            onDiscuss={handleDiscuss}
            onJump={(item) => {
              if (item.anchorEntrySeq != null) {
                ui.set({
                  jump: {
                    key: `e-${item.anchorEntrySeq}`,
                    nonce: Date.now(),
                    originLabel: item.title,
                  },
                });
              }
            }}
          />
        )}

        {/* Held Saved Drafts Tray (never auto-sends — distinct from Queued messages) */}
        {hasSavedDraftsTray && (
          <SavedDraftsTray
            items={savedDrafts}
            sendingId={busySavedDraftId}
            onSend={(item) => void handleSendSavedDraft(item)}
            onEdit={handleEditSavedDraft}
            onDelete={handleDeleteSavedDraft}
          />
        )}

        {/* BB-Style Smart Queue Tray (docked flush above composer) */}
        {hasQueueTray && (
          <section
            className={cn(
              "flex flex-col gap-1 border border-b-0 border-border bg-surface-recessed px-2 py-1.5",
              !hasSavedDraftsTray && "rounded-t-xl",
            )}
            aria-label="Queued messages"
          >
            {displayQueueGroups.map((group, groupIdx) => {
              const firstItem = group.items[0];
              if (!firstItem) return null;
              const isDropBefore = dropTarget?.key === group.key && dropTarget.pos === "before";
              const isDropAfter = dropTarget?.key === group.key && dropTarget.pos === "after";
              const isBatchCard = group.isBatch || Boolean(group.groupId);
              const isDragging = dragQueueKey === group.key;

              const dragHandlers = {
                draggable: editingQueueId === null,
                onDragStart: (e: React.DragEvent<HTMLDivElement>) => {
                  e.stopPropagation();
                  setDragQueueKey(group.key);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-pitchfork-queue-key", group.key);
                },
                onDragOver: (e: React.DragEvent<HTMLDivElement>) => {
                  if (!dragQueueKey || dragQueueKey === group.key) return;
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos = e.clientY >= rect.top + rect.height / 2 ? "after" : "before";
                  setDropTarget((cur) =>
                    cur && cur.key === group.key && cur.pos === pos ? cur : { key: group.key, pos },
                  );
                },
                onDragLeave: (e: React.DragEvent<HTMLDivElement>) => {
                  e.stopPropagation();
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDropTarget((cur) => (cur?.key === group.key ? null : cur));
                  }
                },
                onDrop: (e: React.DragEvent<HTMLDivElement>) => {
                  if (!dragQueueKey) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos = e.clientY >= rect.top + rect.height / 2 ? "after" : "before";
                  void handleQueueDrop(group.key, pos);
                },
                onDragEnd: () => {
                  setDragQueueKey(null);
                  setDropTarget(null);
                },
              };

              if (isBatchCard) {
                return (
                  <div
                    key={group.key}
                    {...dragHandlers}
                    className={cn(
                      "relative rounded-md border border-border-seam bg-background/70 px-2 py-1.5 text-xs transition-opacity",
                      isDragging && "opacity-45",
                    )}
                  >
                    {isDropBefore && (
                      <span
                        className="pointer-events-none absolute -top-0.5 right-1 left-1 h-0.5 rounded-full bg-timeline-accent"
                        aria-hidden="true"
                      />
                    )}
                    {isDropAfter && (
                      <span
                        className="pointer-events-none absolute right-1 -bottom-0.5 left-1 h-0.5 rounded-full bg-timeline-accent"
                        aria-hidden="true"
                      />
                    )}
                    <div className="flex items-center gap-1.5">
                      <span
                        className="inline-flex shrink-0 cursor-grab items-center text-subtle-foreground/65 hover:text-muted-foreground active:cursor-grabbing"
                        title="Drag to reorder"
                        aria-hidden="true"
                      >
                        <GripVertical className="size-3.5" />
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-surface-recessed px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        <Layers className="size-2.5" />
                        <span>Batch · {group.items.length}</span>
                      </span>
                      {renderQueueDecisionBadge(group.items)}
                      <div className="min-w-1 flex-1" />
                      <div className="flex shrink-0 items-center gap-0.5">
                        {groupIdx > 0 && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-5"
                            disabled={busyQueueAction === group.key}
                            title="Group with previous"
                            aria-label="Group with previous"
                            onClick={() => void handleGroupWithPrevious(groupIdx)}
                          >
                            <Layers className="size-3" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-5"
                          disabled={busyQueueAction === firstItem.id}
                          title="Send now"
                          aria-label="Send now"
                          onClick={() => void handleSendQueueNow(firstItem.id)}
                        >
                          <Send className="size-3" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-5"
                          disabled={busyQueueAction === group.key}
                          title="Ungroup batch"
                          aria-label="Ungroup batch"
                          onClick={() =>
                            void handleUngroup(
                              group.groupId ? { groupId: group.groupId } : { id: firstItem.id },
                              group.key,
                            )
                          }
                        >
                          <Split className="size-3" />
                        </Button>
                      </div>
                    </div>
                    <div className="mt-1 ml-2 flex flex-col gap-0.5 border-l border-border-seam pl-2.5">
                      {group.items.map((item) => (
                        <div key={item.id} className="flex items-center gap-2 py-0.5">
                          {editingQueueId === item.id ? (
                            <form
                              className="flex min-w-0 flex-1 items-center gap-1.5"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void editQueued(
                                  owner,
                                  item.id,
                                  editingQueueText.trim() || item.text,
                                );
                                setEditingQueueId(null);
                              }}
                            >
                              <input
                                className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground focus:border-input focus:outline-none"
                                value={editingQueueText}
                                onChange={(e) =>
                                  setEditingQueueText(
                                    stripMacosControlAndFunctionChars(e.target.value),
                                  )
                                }
                              />
                              <Button type="submit" size="xs" variant="secondary">
                                Save
                              </Button>
                            </form>
                          ) : (
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {item.text}
                              {item.attachments?.length ? (
                                <span className="ml-1.5 text-[11px] text-subtle-foreground">
                                  · {item.attachments.length}{" "}
                                  {item.attachments.length === 1 ? "file" : "files"}
                                </span>
                              ) : null}
                            </span>
                          )}
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-5"
                              title="Edit queued message"
                              aria-label="Edit queued message"
                              onClick={() => {
                                setEditingQueueId(item.id);
                                setEditingQueueText(item.text);
                              }}
                            >
                              <Pencil className="size-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-5"
                              title="Remove from queue"
                              aria-label="Remove from queue"
                              onClick={() => void removeQueued(owner, item.id)}
                            >
                              <Trash2 className="size-3" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              }

              const item = firstItem;
              return (
                <div
                  key={group.key}
                  {...dragHandlers}
                  className={cn(
                    "relative flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-opacity hover:bg-background/55",
                    isDragging && "opacity-45",
                  )}
                >
                  {isDropBefore && (
                    <span
                      className="pointer-events-none absolute -top-0.5 right-1 left-1 h-0.5 rounded-full bg-timeline-accent"
                      aria-hidden="true"
                    />
                  )}
                  {isDropAfter && (
                    <span
                      className="pointer-events-none absolute right-1 -bottom-0.5 left-1 h-0.5 rounded-full bg-timeline-accent"
                      aria-hidden="true"
                    />
                  )}
                  <span
                    className="inline-flex shrink-0 cursor-grab items-center text-subtle-foreground/65 hover:text-muted-foreground active:cursor-grabbing"
                    title="Drag to reorder"
                    aria-hidden="true"
                  >
                    <GripVertical className="size-3.5" />
                  </span>
                  {editingQueueId === item.id ? (
                    <form
                      className="flex min-w-0 flex-1 items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void editQueued(owner, item.id, editingQueueText.trim() || item.text);
                        setEditingQueueId(null);
                      }}
                    >
                      <input
                        className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground focus:border-input focus:outline-none"
                        value={editingQueueText}
                        onChange={(e) =>
                          setEditingQueueText(stripMacosControlAndFunctionChars(e.target.value))
                        }
                      />
                      <Button type="submit" size="xs" variant="secondary">
                        Save
                      </Button>
                    </form>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {item.text}
                      {item.attachments?.length ? (
                        <span className="ml-1.5 text-[11px] text-subtle-foreground">
                          · {item.attachments.length}{" "}
                          {item.attachments.length === 1 ? "file" : "files"}
                        </span>
                      ) : null}
                    </span>
                  )}
                  {renderQueueDecisionBadge(group.items)}
                  <div className="flex shrink-0 items-center gap-0.5">
                    {groupIdx > 0 && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-5"
                        disabled={busyQueueAction === group.key}
                        title="Group with previous"
                        aria-label="Group with previous"
                        onClick={() => void handleGroupWithPrevious(groupIdx)}
                      >
                        <Layers className="size-3" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-5"
                      disabled={busyQueueAction === item.id}
                      title="Send now"
                      aria-label="Send now"
                      onClick={() => void handleSendQueueNow(item.id)}
                    >
                      <Send className="size-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-5"
                      title="Edit queued message"
                      aria-label="Edit queued message"
                      onClick={() => {
                        setEditingQueueId(item.id);
                        setEditingQueueText(item.text);
                      }}
                    >
                      <Pencil className="size-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-5"
                      title="Remove from queue"
                      aria-label="Remove from queue"
                      onClick={() => void removeQueued(owner, item.id)}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* Unified Ochre Draft -> Send Review Tray (docked flush onto composer box) */}
        {hasTray && (
          <div
            className={cn(
              "border border-b-0 border-attention/35 bg-surface-attention px-3 py-2",
              !hasQueueTray && !hasSavedDraftsTray && "rounded-t-xl",
            )}
          >
            <div className="flex items-center gap-2 text-xs">
              <span className="size-2 shrink-0 rounded-full bg-attention" />
              <span className="min-w-0 flex-1 truncate text-foreground">
                <strong className="font-semibold">
                  {drafts.length} draft review {drafts.length === 1 ? "note" : "notes"}
                </strong>{" "}
                <span className="text-muted-foreground">
                  ready to send to {branchId ? "Branch" : "Main"}
                </span>
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-6 text-warning-text"
                onClick={() => setTrayExpanded((v) => !v)}
                title={trayExpanded ? "Hide drafts" : "Inspect drafts"}
              >
                {trayExpanded ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronUp className="size-3.5" />
                )}
              </Button>
              <Button variant="attention" size="xs" onClick={() => void sendDrafts()}>
                Send review
              </Button>
            </div>
            {trayExpanded && (
              <div className="mt-2 flex flex-col gap-1 border-t border-attention/20 pt-2">
                {drafts.map((d) => (
                  <div key={d.id} className="flex items-center gap-2 text-xs">
                    <span className="shrink-0 font-medium text-warning-text">
                      {d.artifactKind === "page" ? "Page" : `Pin ${d.pin ?? ""}`}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{d.body}</span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-5"
                      onClick={() => removeDraft(d.id)}
                      title="Remove draft"
                    >
                      <X className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Main BB Studio ComposerBox Surface (neutral focus border — never orange) */}
        <div
          className={cn(
            "relative w-full rounded-xl border border-border bg-surface-raised shadow-lift transition-colors focus-within:border-input",
            hasDockedAbove && "rounded-t-none",
            dragOver && "border-timeline-accent ring-1 ring-timeline-accent/40",
          )}
        >
          {attentionDiscuss && owner === "main" && (
            <div
              className="flex min-w-0 items-center gap-1.5 border-b border-border-hairline px-3 py-1.5"
              data-attention-discuss="true"
            >
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-surface-recessed px-2 py-0.5 text-xs whitespace-nowrap text-foreground">
                <span className="shrink-0 text-muted-foreground">Discussing:</span>
                <span className="min-w-0 truncate font-medium">{attentionDiscuss.title}</span>
              </span>
              <button
                type="button"
                aria-label="Clear Discuss tether"
                onClick={handleClearDiscuss}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}
          {dragOver && (
            <div
              className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-xl bg-background/90 text-xs font-medium text-foreground backdrop-blur-xs"
              aria-hidden="true"
            >
              <Paperclip className="size-4 text-timeline-accent" />
              <span>Drop images or files to attach</span>
            </div>
          )}

          {slashMatches.length > 0 && (
            <div
              className="absolute bottom-[calc(100%+6px)] left-0 right-0 z-50 max-h-64 overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              role="listbox"
              aria-label="Slash commands"
            >
              {slashMatches.map((item, idx) => {
                const isActive = idx === safeSlashIndex;
                return (
                  <button
                    key={item.cmd}
                    ref={isActive ? activeSlashItemRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
                      isActive && "bg-state-active",
                    )}
                    onMouseEnter={() => setSlashIndex(idx)}
                    onClick={() => {
                      if (item.isSkill) {
                        replaceEditorPlainText(`${item.cmd} `);
                      } else {
                        void runSlash(item.cmd);
                      }
                    }}
                  >
                    <code className="font-mono font-medium text-timeline-accent">{item.cmd}</code>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {item.desc}
                    </span>
                    {item.isSkill && (
                      <span className="shrink-0 rounded border border-border-hairline bg-surface-recessed-solid px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        Skill
                      </span>
                    )}
                    {item.isExtensionCommand && (
                      <span className="shrink-0 rounded border border-border-hairline bg-surface-recessed-solid px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        Ext
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {dictating ? (
            <section
              className="flex flex-col gap-2 px-3 pt-2.5 pb-2"
              aria-label="Voice dictation active"
              data-dictation-active=""
            >
              <div className="min-h-[28px] rounded-md border border-border-seam bg-surface-recessed/75 px-2.5 py-1.5 text-sm leading-relaxed">
                {dictBaseText.trim() && (
                  <span className="text-muted-foreground">{dictBaseText.trim()} </span>
                )}
                {dictInterimText ? (
                  <span data-dictation-transcript="" className="text-foreground">
                    {dictInterimText}
                  </span>
                ) : (
                  <span className="text-subtle-foreground">
                    {dictPhase === "finalizing"
                      ? "Finalizing transcript…"
                      : dictPhase === "transcribing"
                        ? "Transcribing speech…"
                        : "Listening… speak naturally"}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-full"
                  onClick={cancelDictation}
                  title="Cancel dictation"
                  aria-label="Cancel dictation"
                >
                  <X className="size-3.5" />
                </Button>
                <div
                  className="flex h-6 flex-1 items-center justify-center gap-1 overflow-hidden px-1"
                  aria-hidden="true"
                >
                  {WAVE_SLOTS.map((slot, i) => (
                    <span
                      key={slot}
                      className="w-[3px] rounded-full bg-foreground/80 transition-[height] duration-75"
                      style={{ height: `${Math.max(4, Math.round((bars[i] ?? 5) * 0.85))}px` }}
                    />
                  ))}
                </div>
                <span
                  data-dictation-status=""
                  className="shrink-0 text-[11px] font-medium text-muted-foreground"
                >
                  {dictPhase === "finalizing"
                    ? "Finalizing…"
                    : dictPhase === "transcribing"
                      ? "Transcribing…"
                      : "Listening…"}
                </span>
                <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                  {formatTimer(dictSeconds)}
                </span>
                <MicDevicePicker
                  compact
                  devices={dictationDevices}
                  selectedDeviceId={dictationDeviceId}
                  onRefreshDevices={() => void refreshAudioInputDevices()}
                  onMenuOpenChange={handleMicMenuOpenChange}
                  onSelectDevice={(deviceId) => {
                    const nextId = setSelectedDictationDevice(deviceId);
                    void startDictation({ deviceId: nextId, preserveBase: true });
                  }}
                />
                <Button
                  variant="default"
                  size="icon"
                  className="size-7 rounded-md"
                  disabled={dictPhase === "finalizing"}
                  onClick={() => void finishDictation()}
                  title="Finish and insert transcript"
                  aria-label="Finish dictation"
                >
                  <Check className="size-3.5" />
                </Button>
              </div>
            </section>
          ) : (
            <ComposerEditor
              key={owner}
              ref={editorRef}
              initialSegments={segments}
              placeholder={
                branchId
                  ? "Message Branch… (/ for commands)"
                  : activeTopicLabel
                    ? `Message Main · ${activeTopicLabel}`
                    : "Message Main…"
              }
              onPasteFiles={handlePasteFiles}
              onChange={(nextSegments) => {
                const nextPlain = plainTextFromSegments(nextSegments);
                setSegmentsByOwner((map) => ({ ...map, [owner]: nextSegments }));
                setDraftsByOwner((map) => ({ ...map, [owner]: nextPlain }));
                recordComposerTyping(hasSendableSegments(nextSegments));
                setSlashIndex(0);
              }}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e)) return false;
                if (slashMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % slashMatches.length);
                    return true;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                    return true;
                  }
                  if (e.key === "Tab" && !e.shiftKey) {
                    e.preventDefault();
                    const chosen = slashMatches[safeSlashIndex];
                    if (chosen) {
                      replaceEditorPlainText(`${chosen.cmd} `);
                    }
                    return true;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    const chosen = slashMatches[safeSlashIndex];
                    if (chosen) {
                      if (chosen.isSkill) {
                        replaceEditorPlainText(`${chosen.cmd} `);
                      } else {
                        void runSlash(chosen.cmd);
                      }
                    }
                    return true;
                  }
                  if (e.key === "Escape") {
                    replaceEditorPlainText("");
                    return true;
                  }
                }

                if (e.key === "Escape" && hasVisibleActiveTurns && !e.repeat) {
                  const now = Date.now();
                  if (now - lastEscRef.current < 450) {
                    handleInterrupt();
                    lastEscRef.current = 0;
                  } else {
                    lastEscRef.current = now;
                    notify("Press Esc again to interrupt turn");
                  }
                  return true;
                }

                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit(e.altKey && !branchId ? "queue" : "immediate");
                  return true;
                }

                return false;
              }}
            />
          )}

          {/* Bottom Composer Action Row */}
          <div className="flex items-center gap-1 px-2 pb-2 pt-0.5 select-none">
            <div ref={plusRef} className="relative shrink-0">
              <Button
                variant="ghost"
                size="icon"
                aria-pressed={plusOpen}
                onClick={() => setPlusOpen((o) => !o)}
                title="Actions & slash commands"
                aria-label="Actions"
              >
                <Plus className="size-4" strokeWidth={1.7} />
              </Button>
              {plusOpen && (
                <div
                  role="menu"
                  aria-label="Composer actions"
                  data-composer-plus-menu=""
                  className="absolute bottom-[calc(100%+6px)] left-0 z-50 w-60 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover"
                    onClick={() => {
                      setPlusOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <Paperclip
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                    <span className="flex-1 truncate">Attach file…</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-screenshot-action="window"
                    disabled={!canCaptureScreenshot || capturingScreenshot !== null}
                    title={
                      canCaptureScreenshot
                        ? "Pick a macOS window to capture and attach"
                        : "Native screenshot capture requires Pitchfork Desktop"
                    }
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => {
                      setPlusOpen(false);
                      void handleCaptureScreenshot("window");
                    }}
                  >
                    <AppWindow
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                    <span className="flex-1 truncate">Screenshot window…</span>
                    {!canCaptureScreenshot && (
                      <span className="shrink-0 text-[10px] text-subtle-foreground">Desktop</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-screenshot-action="screen"
                    disabled={!canCaptureScreenshot || capturingScreenshot !== null}
                    title={
                      canCaptureScreenshot
                        ? "Capture the whole screen and attach"
                        : "Native screenshot capture requires Pitchfork Desktop"
                    }
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => {
                      setPlusOpen(false);
                      void handleCaptureScreenshot("screen");
                    }}
                  >
                    <Monitor
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                    <span className="flex-1 truncate">Screenshot screen</span>
                    {!canCaptureScreenshot && (
                      <span className="shrink-0 text-[10px] text-subtle-foreground">Desktop</span>
                    )}
                  </button>
                  <hr className="my-1 border-0 border-t border-border-seam" />
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover"
                    onClick={() => {
                      setPlusOpen(false);
                      void forkBranch();
                    }}
                  >
                    <GitFork
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                    <span className="flex-1 truncate">Fork interactive Branch</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover"
                    onClick={() => {
                      setPlusOpen(false);
                      ui.set({ palette: true });
                    }}
                  >
                    <Search
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                    <span className="flex-1 truncate">Command palette</span>
                  </button>
                </div>
              )}
            </div>

            <div ref={modelPickerRef} className="min-w-0 shrink">
              <ModelReasoningPicker
                providers={providers}
                modelsByProvider={models}
                activeProvider={activeProvider}
                activeModel={activeModel}
                reasoningLevel={reasoningLevel}
                onSelectModel={(providerId, modelId) => switchModel(providerId, modelId)}
                onSelectReasoning={(level) => setReasoningLevel(owner, level)}
                onLoadModels={loadModels}
                side="top"
                align="start"
              />
            </div>

            {activeTopicLabel &&
              (() => {
                const scopedTopic = topics.find((t) => t.id === topicFilter);
                return (
                  <span
                    data-composer-topic-chip=""
                    className="inline-flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-md bg-surface-recessed pr-1 pl-2 text-[11.5px] font-medium text-foreground"
                    title={`Scoped to ${activeTopicLabel}`}
                  >
                    {scopedTopic && (
                      <span
                        className={cn(
                          "size-[6px] shrink-0 rounded-full",
                          scopedTopic.ownershipMode === "delegated"
                            ? "bg-[var(--sem-info)]"
                            : "bg-subtle-foreground/60",
                        )}
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">Scoped to {activeTopicLabel}</span>
                    <button
                      type="button"
                      className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                      onClick={() => setTopicFilter(null)}
                      title="Clear topic scope"
                      aria-label={`Remove topic filter ${activeTopicLabel}`}
                    >
                      <X className="size-2.5" strokeWidth={2.2} />
                    </button>
                  </span>
                );
              })()}

            {isMultiTopicScope && (
              <div ref={topicPickerRef} className="relative shrink-0">
                <span
                  data-composer-topic-chip=""
                  className="inline-flex h-6 max-w-[200px] items-center gap-0.5 rounded-md bg-surface-recessed pr-1 pl-1.5 text-[11.5px] text-muted-foreground"
                >
                  <button
                    type="button"
                    className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded px-0.5 text-left transition-colors hover:text-foreground"
                    onClick={() => setTopicPickerOpen((o) => !o)}
                    aria-expanded={topicPickerOpen}
                    title="Choose which watched topic to tag, or leave untagged for auto-routing"
                  >
                    <span
                      className="shrink-0 font-mono text-[11px] text-subtle-foreground"
                      aria-hidden="true"
                    >
                      #
                    </span>
                    <span className="truncate">
                      {selectedMultiTopicLabel ?? `${topicFilters.length} topics`}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                    onClick={() => {
                      setSelectedMultiTopicId(null);
                      setTopicPickerOpen(false);
                      setTopicFilter(null);
                    }}
                    title="Clear watched topics"
                    aria-label="Clear watched topics"
                  >
                    <X className="size-2.5" strokeWidth={2.2} />
                  </button>
                </span>
                {topicPickerOpen && (
                  <div
                    role="menu"
                    aria-label="Tag message topic"
                    className="absolute bottom-[calc(100%+6px)] left-0 z-50 w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
                        effectiveSelectedMultiTopicId === null && "bg-state-active font-medium",
                      )}
                      onClick={() => {
                        setSelectedMultiTopicId(null);
                        setTopicPickerOpen(false);
                      }}
                    >
                      <span className="truncate">Auto-route (untagged)</span>
                      {effectiveSelectedMultiTopicId === null && <Check className="size-3" />}
                    </button>
                    <div className="my-1 h-px bg-border-seam" />
                    {topicFilters.map((id) => {
                      const title = topics.find((t) => t.id === id)?.title ?? id;
                      const chosen = effectiveSelectedMultiTopicId === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="menuitem"
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
                            chosen && "bg-state-active font-medium",
                          )}
                          onClick={() => {
                            setSelectedMultiTopicId(id);
                            setTopicPickerOpen(false);
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <span className="font-mono text-[11px] text-subtle-foreground">#</span>
                            <span className="truncate">{title}</span>
                          </span>
                          {chosen && <Check className="size-3 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="min-w-1 flex-1" />

            <ContextWindowIndicator
              used={ctxUsage.used}
              max={resolvedMaxTokens}
              modelName={activeModelLabel}
            />

            {!branchId && !dictating && queuedFeedback && (
              <span
                data-queued-feedback=""
                className="shrink-0 pr-0.5 text-[11px] text-subtle-foreground transition-opacity"
              >
                Queued
              </span>
            )}

            {!dictating && (
              <MicDevicePicker
                devices={dictationDevices}
                selectedDeviceId={dictationDeviceId}
                onRefreshDevices={() => void refreshAudioInputDevices()}
                onMenuOpenChange={handleMicMenuOpenChange}
                onSelectDevice={(deviceId) => {
                  setSelectedDictationDevice(deviceId);
                }}
                onStartDictation={() => void startDictation()}
              />
            )}

            <SendSplitButton
              isStreaming={isStreaming}
              showStop={hasVisibleActiveTurns}
              canSend={canSend}
              dictating={dictating}
              allowQueue={!branchId}
              onMenuOpenChange={handleSendMenuOpenChange}
              onSend={(mode) => void handleSubmit(mode)}
              onSaveDraft={handleSaveDraft}
              onStop={handleInterrupt}
              onAfterMenuSend={() => {
                requestAnimationFrame(() => editorRef.current?.focusEnd());
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
