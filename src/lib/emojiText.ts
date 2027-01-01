import type { CustomEmoji } from "./types";

const SHORTCODE_RE = /:([a-z][a-z0-9_]{1,31}):/g;
const TOKEN_RE = /<ce:([a-z0-9_-]{1,64})>/gi;

/**
 * Convert `:shortcode:` tokens of enabled server emojis into stable `<ce:id>`
 * references before sending/editing. Unknown shortcodes remain literal text.
 * The server applies the same normalization authoritatively.
 */
export function normalizeEmojiTextForSend(text: string, emojis: CustomEmoji[]): string {
  if (!text.includes(":")) return text;
  const byCode = new Map<string, CustomEmoji>();
  for (const e of emojis) {
    if (e.enabled) byCode.set(e.shortcode.toLowerCase(), e);
  }
  if (byCode.size === 0) return text;
  return text.replace(SHORTCODE_RE, (raw, code: string) => {
    const emoji = byCode.get(code.toLowerCase());
    return emoji ? `<ce:${emoji.id}>` : raw;
  });
}

/** Editable draft text: stable `<ce:id>` tokens become human-readable `:shortcode:`. */
export function toEditableEmojiText(content: string, emojis: CustomEmoji[]): string {
  if (!content.includes("<ce:")) return content;
  const byId = new Map<string, CustomEmoji>();
  for (const e of emojis) byId.set(e.id, e);
  return content.replace(TOKEN_RE, (raw, id: string) => {
    const emoji = byId.get(id);
    return emoji ? `:${emoji.shortcode}:` : raw;
  });
}

/** Extract custom emoji ids referenced by `<ce:id>` tokens (stable, ordered). */
export function extractCustomEmojiIds(content: string): string[] {
  const ids: string[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(content)) !== null) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

/**
 * Insert a literal snippet at the current textarea selection, preserving all
 * code points (ZWJ sequences, skin tone modifiers, variation selectors) as one
 * atomic insertion point. Returns the next value and caret offset.
 */
export function insertAtCaret(
  text: string,
  start: number,
  end: number,
  snippet: string
): { text: string; caret: number } {
  const safeStart = Math.max(0, Math.min(text.length, start));
  const safeEnd = Math.max(safeStart, Math.min(text.length, end));
  const before = text.slice(0, safeStart);
  const after = text.slice(safeEnd);
  return {
    text: before + snippet + after,
    caret: before.length + snippet.length,
  };
}
