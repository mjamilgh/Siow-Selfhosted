import type { Attachment, GifResult } from "./types";

/** Recently used GIF entry: online provider items can be re-ingested at any time. */
export type RecentGif =
  | { kind: "online"; result: GifResult; usedAt: number }
  | { kind: "upload"; attachment: Attachment; usedAt: number };

export interface EmojiPrefs {
  unicodeRecent: string[];
  unicodeFreq: Record<string, number>;
  customRecent: string[];
  gifRecent: RecentGif[];
}

const KEY = "siow.emojiCenter.prefs.v1";
const MAX_RECENT_UNICODE = 24;
const MAX_RECENT_CUSTOM = 16;
const MAX_RECENT_GIF = 12;

function emptyPrefs(): EmojiPrefs {
  return { unicodeRecent: [], unicodeFreq: {}, customRecent: [], gifRecent: [] };
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadEmojiPrefs(): EmojiPrefs {
  const store = storage();
  if (!store) return emptyPrefs();
  try {
    const raw = store.getItem(KEY);
    if (!raw) return emptyPrefs();
    const parsed = JSON.parse(raw) as Partial<EmojiPrefs> | null;
    if (!parsed || typeof parsed !== "object") return emptyPrefs();
    const unicodeRecent = Array.isArray(parsed.unicodeRecent)
      ? parsed.unicodeRecent.filter((v): v is string => typeof v === "string").slice(0, MAX_RECENT_UNICODE)
      : [];
    const customRecent = Array.isArray(parsed.customRecent)
      ? parsed.customRecent.filter((v): v is string => typeof v === "string").slice(0, MAX_RECENT_CUSTOM)
      : [];
    const freq: Record<string, number> = {};
    if (parsed.unicodeFreq && typeof parsed.unicodeFreq === "object" && !Array.isArray(parsed.unicodeFreq)) {
      for (const [k, v] of Object.entries(parsed.unicodeFreq)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) freq[k] = Math.min(9999, Math.floor(v));
      }
    }
    const gifRecent = Array.isArray(parsed.gifRecent)
      ? (parsed.gifRecent as unknown[]).filter((g): g is RecentGif => {
          if (!g || typeof g !== "object") return false;
          const r = g as Record<string, unknown>;
          if (r.kind === "online") {
            const res = r.result as Record<string, unknown> | undefined;
            return Boolean(res && typeof res.id === "string" && typeof res.preview_url === "string");
          }
          if (r.kind === "upload") {
            const att = r.attachment as Record<string, unknown> | undefined;
            return Boolean(att && typeof att.id === "string" && typeof att.url === "string");
          }
          return false;
        }).slice(0, MAX_RECENT_GIF)
      : [];
    return { unicodeRecent, unicodeFreq: freq, customRecent, gifRecent };
  } catch {
    return emptyPrefs();
  }
}

export function saveEmojiPrefs(prefs: EmojiPrefs): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Storage may be full or disabled; preferences are best-effort only.
  }
}

export function recordUnicodeUse(e: string): EmojiPrefs {
  const prefs = loadEmojiPrefs();
  prefs.unicodeRecent = [e, ...prefs.unicodeRecent.filter((x) => x !== e)].slice(0, MAX_RECENT_UNICODE);
  prefs.unicodeFreq[e] = Math.min(9999, (prefs.unicodeFreq[e] ?? 0) + 1);
  saveEmojiPrefs(prefs);
  return prefs;
}

export function recordCustomUse(id: string): EmojiPrefs {
  const prefs = loadEmojiPrefs();
  prefs.customRecent = [id, ...prefs.customRecent.filter((x) => x !== id)].slice(0, MAX_RECENT_CUSTOM);
  saveEmojiPrefs(prefs);
  return prefs;
}

export function recordGifUse(entry: RecentGif): EmojiPrefs {
  const prefs = loadEmojiPrefs();
  const keyOf = (g: RecentGif) => (g.kind === "online" ? `o:${g.result.provider}:${g.result.id}` : `u:${g.attachment.id}`);
  const key = keyOf(entry);
  prefs.gifRecent = [entry, ...prefs.gifRecent.filter((g) => keyOf(g) !== key)].slice(0, MAX_RECENT_GIF);
  saveEmojiPrefs(prefs);
  return prefs;
}

/** Frequently used Unicode emojis, most frequent first (minimum 2 uses). */
export function frequentUnicode(prefs: EmojiPrefs, limit = 16): string[] {
  return Object.entries(prefs.unicodeFreq)
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([e]) => e);
}
