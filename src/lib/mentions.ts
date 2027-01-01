import type { User, UserBrief } from "./types";

/** User id of the synthetic Music Bot; it can never be mentioned. */
export const MENTION_BOT_ID = "siow-music-bot";

/** Active `@query` under the caret, used to open the autocomplete menu. */
export interface MentionQuery {
  /** Index of the triggering `@`. */
  start: number;
  /** Caret index (exclusive end of the query). */
  end: number;
  /** Raw text between `@` and the caret. */
  query: string;
}

export interface MentionInsertResult {
  text: string;
  /** Caret position after insertion. */
  caret: number;
}

export interface MentionFilterOptions {
  myId?: string | null;
  /**
   * Authorized user ids for the channel from `hello.mentionable`.
   * `undefined` keeps all candidates (compatibility with older servers), while
   * an empty set means nobody is mentionable in the channel.
   */
  allowedIds?: Iterable<string> | null;
  limit?: number;
}

export type MentionToken =
  | { type: "text"; text: string }
  | {
      type: "mention";
      /** Stable internal user id (for `<@id>`) or the resolved user's id. */
      userId: string;
      /** Resolved current user, or null for a deleted/unknown structured id. */
      user: UserBrief | null;
      /** Original token text in the message content. */
      raw: string;
      legacy: boolean;
    }
  | {
      type: "custom_emoji";
      /** Stable server emoji id from `<ce:id>`; resolved from the live library. */
      emojiId: string;
      raw: string;
    };

const MAX_QUERY_CHARS = 32;
const STRUCTURED_MENTION_RE = /<@([A-Za-z0-9_-]{1,64})>/g;
const STRUCTURED_RICH_RE = /<@([A-Za-z0-9_-]{1,64})>|<ce:([a-z0-9-]{1,64})>/g;
const LEGACY_MENTION_RE = /(?<![\p{L}\p{N}_@.+\-])@([A-Za-z0-9_.-]{3,24})/gu;
const OPENING_BOUNDARY_RE = /[\s([{<"'«»„‚،؛:;!?]/u;
const QUERY_RE = /^[\p{L}\p{N}\p{M}_\-.\u200c ]*$/u;

/** Normalize text for case/accent-insensitive matching (Persian-aware). */
export function normalizeMentionText(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/[يىئ]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isBoundaryBeforeAt(text: string, at: number): boolean {
  if (at <= 0) return true;
  const before = text[at - 1];
  if (/\s/.test(before)) return true;
  return OPENING_BOUNDARY_RE.test(before);
}

/**
 * Find the mention query ending at `caret`. Returns null for emails and other
 * non-mention uses of `@` (for example `ali@example.com`).
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  const pos = Math.max(0, Math.min(text.length, caret));
  const prefix = text.slice(0, pos);
  const at = prefix.lastIndexOf("@");
  if (at < 0) return null;
  if (!isBoundaryBeforeAt(prefix, at)) return null;
  const after = prefix.slice(at + 1);
  if (after.length > MAX_QUERY_CHARS) return null;
  if (after.includes("@")) return null;
  // A trailing space means the user has moved on past the mention token.
  if (/\s$/.test(after)) return null;
  if (!QUERY_RE.test(after)) return null;
  // Reject double spaces inside a display-name query.
  if (/\s{2,}/.test(after)) return null;
  return { start: at, end: pos, query: after };
}

function scoreCandidate(user: User, query: string): number {
  if (!query) return 6;
  const username = normalizeMentionText(user.username);
  const display = normalizeMentionText(user.display_name);
  if (username === query) return 0;
  if (display === query) return 1;
  if (username.startsWith(query)) return 2;
  if (display.startsWith(query)) return 3;
  const words = display.split(" ");
  if (words.some((w) => w.startsWith(query))) return 4;
  if (username.includes(query)) return 5;
  if (display.includes(query)) return 6;
  return -1;
}

/** Filter and rank mention candidates by display name and username. */
export function filterMentionCandidates(users: User[], query: string, options: MentionFilterOptions = {}): User[] {
  const allowed = options.allowedIds === undefined || options.allowedIds === null ? null : new Set(options.allowedIds);
  const limit = Math.max(1, options.limit ?? 8);
  const q = normalizeMentionText(query);
  const ranked: { user: User; score: number; index: number }[] = [];
  users.forEach((user, index) => {
    if (!user || !user.id) return;
    if (user.id === MENTION_BOT_ID || user.id === options.myId) return;
    if (user.banned || user.kicked) return;
    if (allowed && !allowed.has(user.id)) return;
    const score = scoreCandidate(user, q);
    if (score < 0) return;
    ranked.push({ user, score, index });
  });
  ranked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const ao = a.user.online ? 0 : 1;
    const bo = b.user.online ? 0 : 1;
    if (ao !== bo) return ao - bo;
    const an = normalizeMentionText(a.user.display_name || a.user.username);
    const bn = normalizeMentionText(b.user.display_name || b.user.username);
    return an.localeCompare(bn) || a.index - b.index;
  });
  return ranked.slice(0, limit).map((r) => r.user);
}

/** Replace the active `@query` with the stable `<@user-id>` token. */
export function applyMention(text: string, range: MentionQuery, user: Pick<User, "id">): MentionInsertResult {
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const token = `<@${user.id}>${needsSpace ? " " : ""}`;
  return { text: before + token + after, caret: before.length + token.length };
}

/** Editable draft text: structured `<@id>` tokens become exact `@username`. */
export function toEditableMentionText(content: string, users: Pick<User, "id" | "username">[]): string {
  if (!content.includes("<@")) return content;
  const byId = new Map(users.map((u) => [u.id, u]));
  return content.replace(STRUCTURED_MENTION_RE, (raw, id: string) => {
    const user = byId.get(id);
    if (!user) return raw;
    const name = user.username;
    if (name.length < 3 || name.length > 24 || !/^[A-Za-z0-9_.-]+$/.test(name)) return raw;
    return `@${name}`;
  });
}

function briefOf(user: User): UserBrief {
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    avatar_color: user.avatar_color,
  };
}

function scanLegacyMentions(
  text: string,
  byUsername: Map<string, User>,
  out: MentionToken[]
): void {
  if (!text) return;
  let cursor = 0;
  LEGACY_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LEGACY_MENTION_RE.exec(text)) !== null) {
    let name = match[1];
    // Match the server's punctuation trimming for historical `@username` text.
    const trimmed = name.replace(/[.,:;!?)\]}'"]+$/g, "");
    if (trimmed.length < 3) continue;
    name = trimmed;
    const user = byUsername.get(name.toLowerCase());
    if (!user) continue;
    const start = match.index;
    if (start > cursor) out.push({ type: "text", text: text.slice(cursor, start) });
    const end = start + 1 + name.length;
    out.push({
      type: "mention",
      userId: user.id,
      user: briefOf(user),
      raw: text.slice(start, end),
      legacy: true,
    });
    cursor = end;
    LEGACY_MENTION_RE.lastIndex = end;
  }
  if (cursor < text.length) out.push({ type: "text", text: text.slice(cursor) });
}

function pushText(out: MentionToken[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === "text") last.text += text;
  else out.push({ type: "text", text });
}

/**
 * Split message content into plain text and mention tokens without ever
 * interpreting HTML. Structured `<@id>` tokens stay keyed by id and resolve
 * their current display name from `users`.
 */
export function tokenizeMentions(content: string, users: Pick<User, "id" | "username" | "display_name" | "avatar_color">[]): MentionToken[] {
  const out: MentionToken[] = [];
  if (!content) return out;
  const byId = new Map<string, Pick<User, "id" | "username" | "display_name" | "avatar_color">>();
  const byUsername = new Map<string, User>();
  for (const u of users as User[]) {
    if (!u || !u.id) continue;
    byId.set(u.id, u);
    if (u.id !== MENTION_BOT_ID && u.username) byUsername.set(u.username.toLowerCase(), u);
  }

  let cursor = 0;
  STRUCTURED_RICH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STRUCTURED_RICH_RE.exec(content)) !== null) {
    const start = match.index;
    if (start > cursor) {
      const legacyTokens: MentionToken[] = [];
      scanLegacyMentions(content.slice(cursor, start), byUsername, legacyTokens);
      for (const t of legacyTokens) {
        if (t.type === "text") pushText(out, t.text);
        else out.push(t);
      }
    }
    if (match[2]) {
      out.push({ type: "custom_emoji", emojiId: match[2], raw: match[0] });
    } else {
      const id = match[1];
      const found = byId.get(id);
      out.push({
        type: "mention",
        userId: id,
        user: found ? { ...briefOf(found as User) } : null,
        raw: match[0],
        legacy: false,
      });
    }
    cursor = start + match[0].length;
  }
  if (cursor < content.length) {
    const legacyTokens: MentionToken[] = [];
    scanLegacyMentions(content.slice(cursor), byUsername, legacyTokens);
    for (const t of legacyTokens) {
      if (t.type === "text") pushText(out, t.text);
      else out.push(t);
    }
  }
  return out;
}

/** Display label for a resolved mention token: `@Display Name`. */
export function mentionLabel(user: Pick<UserBrief, "display_name" | "username"> | null): string {
  if (!user) return "@?";
  return `@${(user.display_name || user.username || "").trim() || user.username}`;
}

/** List of structured user ids present in a draft (used for tests/previews). */
export function extractMentionIds(content: string): string[] {
  const ids: string[] = [];
  STRUCTURED_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STRUCTURED_MENTION_RE.exec(content)) !== null) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}
