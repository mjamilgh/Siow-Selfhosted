import { useMemo, type ReactNode } from "react";
import { emojiUrlFor, useStore } from "../lib/store";
import { mentionLabel, tokenizeMentions } from "../lib/mentions";
import type { CustomEmoji } from "../lib/types";
import { useT } from "../i18n";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Safe search-term highlighting for plain text segments (never raw HTML). */
export function highlightTextTerms(text: string, query?: string): ReactNode {
  if (!query || !text) return text;
  const terms = query
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/^["']+|["']+$/g, "").replace(/\*+$/g, ""))
    .filter((term) => term.length > 0)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return text;
  let re: RegExp;
  try {
    re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  } catch {
    return text;
  }
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="mention-search-hit">
        {part}
      </mark>
    ) : (
      <span key={index}>{part}</span>
    )
  );
}

interface MentionTextProps {
  content: string;
  className?: string;
  /** Optional search query whose plain-text matches are highlighted. */
  highlightQuery?: string;
  /** Set false when nested inside another button/link (for example reply previews). */
  interactive?: boolean;
  dir?: "auto" | "ltr" | "rtl";
  title?: string;
  as?: "span" | "div";
}

/**
 * Render message content with safe React mention chips. Structured `<@id>`
 * tokens resolve their current display name from the live user directory;
 * historical `@username` tokens are highlighted when they match a member.
 * Clicking a known mention opens the unified profile card.
 */
export function MentionText({
  content,
  className,
  highlightQuery,
  interactive = true,
  dir = "auto",
  title,
  as = "span",
}: MentionTextProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const users = useStore((s) => s.users);
  const emojis = useStore((s) => s.emojis);
  const openProfile = useStore((s) => s.openProfile);
  const emojiById = useMemo(() => {
    const map = new Map<string, CustomEmoji>();
    // The library snapshot includes disabled entries (WS/hello) so historical
    // messages keep rendering them; deleted emojis are absent and render as
    // unavailable placeholders while their stable `<ce:id>` token stays stored.
    for (const e of emojis) map.set(e.id, e);
    return map;
  }, [emojis]);
  const tokens = useMemo(() => tokenizeMentions(content ?? "", users), [content, users]);
  const Wrapper = as;

  return (
    <Wrapper className={className} dir={dir} title={title}>
      {tokens.map((tok, index) => {
        if (tok.type === "text") {
          return <span key={index}>{highlightTextTerms(tok.text, highlightQuery)}</span>;
        }
        if (tok.type === "custom_emoji") {
          const emoji = emojiById.get(tok.emojiId);
          if (!emoji) {
            return (
              <span
                key={index}
                className="emoji-missing"
                title={t("emoji.unavailableTitle")}
                data-emoji-id={tok.emojiId}
              >
                {t("emoji.unavailable")}
              </span>
            );
          }
          return (
            <img
              key={index}
              className="msg-emoji"
              src={emojiUrlFor(emoji)}
              alt={`:${emoji.shortcode}:`}
              title={`:${emoji.shortcode}: — ${emoji.name}`}
              draggable={false}
              loading="lazy"
              data-emoji-id={emoji.id}
              data-emoji-shortcode={emoji.shortcode}
            />
          );
        }
        const current = tok.user;
        if (!current) {
          return (
            <span
              key={index}
              className="mention mention-unknown"
              title={t("mention.unknownTooltip")}
              data-mention-id={tok.userId}
            >
              @{t("mention.unknownUser")}
            </span>
          );
        }
        const label = mentionLabel(current);
        const color = /^#[0-9a-fA-F]{3,8}$/.test(current.avatar_color ?? "") ? current.avatar_color : undefined;
        const style = color ? ({ "--mention-color": color } as React.CSSProperties) : undefined;
        if (!interactive) {
          return (
            <span key={index} className="mention mention-chip" style={style} title={`@${current.username}`} dir="auto">
              {label}
            </span>
          );
        }
        return (
          <button
            key={index}
            type="button"
            className="mention mention-chip mention-clickable"
            style={style}
            title={`@${current.username}`}
            dir="auto"
            onClick={(e) => {
              e.stopPropagation();
              openProfile(current.id, e.currentTarget);
            }}
          >
            {label}
          </button>
        );
      })}
    </Wrapper>
  );
}
