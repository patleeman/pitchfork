// BB Studio-style emoji reaction settings and parser.
// Defaults match BB Studio's built-in Reactions: 👍 Agree, 👎 Disagree, ✅ Do it, ❓ Clarify.

export interface EmojiReactionItem {
  /** Stable unique React key for rendering without array indices. */
  key: string;
  /** Exact emoji glyph(s), e.g. "👍" or "✅". */
  emoji: string;
  /** Optional short label, e.g. "Agree". Empty string for emoji-only reactions like "🚀". */
  label: string;
  /** Full display text used in tooltips and serialized replies, e.g. "👍 Agree" or "🚀". */
  text: string;
}

export interface ReactionsPrefs {
  /** Up to 8 `emoji label` items, separated by commas or newlines. Empty disables reaction buttons. */
  emojiItems: string;
  /** Show quick reaction buttons in the floating text-selection toolbar next to Quote. */
  showInSelectionMenu: boolean;
  /** Show quick reaction buttons in the message action bar under assistant messages. */
  showInAssistantBar: boolean;
}

export const MAX_EMOJI_REACTIONS = 8;

export const DEFAULT_EMOJI_ITEMS = "👍 Agree, 👎 Disagree, ✅ Do it, ❓ Clarify";

export const DEFAULT_REACTIONS_PREFS: ReactionsPrefs = {
  emojiItems: DEFAULT_EMOJI_ITEMS,
  showInSelectionMenu: true,
  showInAssistantBar: true,
};

/**
 * Splits a single reaction token such as "👍 Agree", "❤️ Love it", or "🚀"
 * into `{ emoji, label, text }` while preserving multi-codepoint emojis
 * (variation selectors, ZWJ sequences, skin tones).
 */
export function parseSingleEmojiReaction(raw: string): EmojiReactionItem | null {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return null;
  const firstSpace = cleaned.indexOf(" ");
  if (firstSpace < 0) {
    return { key: cleaned, emoji: cleaned, label: "", text: cleaned };
  }
  const emoji = cleaned.slice(0, firstSpace).trim();
  const label = cleaned.slice(firstSpace + 1).trim();
  if (!emoji) return null;
  const text = label ? `${emoji} ${label}` : emoji;
  return {
    key: text,
    emoji,
    label,
    text,
  };
}

/**
 * Parses up to 8 comma- or newline-separated emoji reactions.
 * Empty string returns `[]` (disabling reaction buttons cleanly).
 */
export function parseEmojiReactions(raw: string): EmojiReactionItem[] {
  if (!raw || !raw.trim()) return [];
  const parts = raw.split(/[,\n\r]+/);
  const items: EmojiReactionItem[] = [];
  const seenKeys = new Map<string, number>();
  for (const part of parts) {
    const parsed = parseSingleEmojiReaction(part);
    if (!parsed) continue;
    const count = (seenKeys.get(parsed.text) ?? 0) + 1;
    seenKeys.set(parsed.text, count);
    items.push(count === 1 ? parsed : { ...parsed, key: `${parsed.text}#${count}` });
    if (items.length >= MAX_EMOJI_REACTIONS) break;
  }
  return items;
}

/** Normalizes a partial reactions prefs object safely against malformed localStorage data. */
export function normalizeReactionsPrefs(raw: unknown): ReactionsPrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_REACTIONS_PREFS };
  const obj = raw as Record<string, unknown>;
  return {
    emojiItems:
      typeof obj.emojiItems === "string" ? obj.emojiItems : DEFAULT_REACTIONS_PREFS.emojiItems,
    showInSelectionMenu:
      typeof obj.showInSelectionMenu === "boolean"
        ? obj.showInSelectionMenu
        : DEFAULT_REACTIONS_PREFS.showInSelectionMenu,
    showInAssistantBar:
      typeof obj.showInAssistantBar === "boolean"
        ? obj.showInAssistantBar
        : DEFAULT_REACTIONS_PREFS.showInAssistantBar,
  };
}

/** Formats a reaction tooltip string cleanly for icon-only buttons. */
export function reactionTooltip(item: EmojiReactionItem, context?: string): string {
  const base = item.label ? `${item.emoji} ${item.label}` : item.emoji;
  return context ? `${base} — ${context}` : base;
}
