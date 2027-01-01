import { useEffect, useMemo, useRef, useState } from "react";
import { Calendar, Filter, Hash, Loader2, Search, User, X } from "lucide-react";
import { useStore } from "../lib/store";
import { formatDateTimeWithYear } from "../lib/format";
import type { SearchHit } from "../lib/types";
import { useT, formatNumber } from "../i18n";
import { channelLabel } from "../lib/channelText";
import { MentionText } from "./MentionText";

interface SearchPanelProps {
  channelId?: string | null;
  onClose: () => void;
  onJump: (channelId: string, messageId: number) => void;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Wraps query terms in <mark> without using raw HTML (safe against injection). */
export function highlightTerms(text: string, query: string): React.ReactNode {
  const terms = query
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/^["']+|["']+$/g, "").replace(/\*+$/g, ""))
    .filter((term) => term.length > 0)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0 || !text) return text;
  let re: RegExp;
  try {
    re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "giu");
  } catch {
    return text;
  }
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="search-mark">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

export function SearchPanel({ channelId, onClose, onJump }: SearchPanelProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const searchMessages = useStore((s) => s.searchMessages);

  const [query, setQuery] = useState("");
  const [channelFilter, setChannelFilter] = useState<string>(channelId ?? "");
  const [sender, setSender] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const reqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Reset the channel filter when the panel is opened for a different channel.
  useEffect(() => {
    setChannelFilter(channelId ?? "");
  }, [channelId]);

  const textChannels = useMemo(() => channels.filter((c) => c.kind === "text"), [channels]);

  useEffect(() => {
    const q = query.trim();
    const reqId = ++reqRef.current;
    if (!q) {
      setResults([]);
      setLoading(false);
      setError(null);
      setSearched(false);
      return;
    }
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(async () => {
      try {
        const hits = await searchMessages({
          q,
          channelId: channelFilter || undefined,
          sender: sender.trim() ? sender.trim().replace(/^@/, "") : undefined,
          from: from || undefined,
          to: to || undefined,
          limit: 50,
        });
        if (reqRef.current !== reqId) return;
        setResults(hits);
        setSearched(true);
        setLoading(false);
      } catch (e) {
        if (reqRef.current !== reqId) return;
        setError(e instanceof Error && e.message ? e.message : t("search.failed"));
        setResults([]);
        setSearched(true);
        setLoading(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query, channelFilter, sender, from, to, searchMessages, t]);

  const hasFilters = Boolean(channelFilter || sender.trim() || from || to);
  const clearAll = () => {
    setQuery("");
    setSender("");
    setFrom("");
    setTo("");
    setChannelFilter("");
    inputRef.current?.focus();
  };

  return (
    <aside className="side-panel search-panel" aria-label={t("search.title")}>
      <div className="side-panel-head">
        <div className="side-panel-title">
          <Search size={17} aria-hidden="true" />
          <h3>{t("search.title")}</h3>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          title={t("chat.closePanel")}
          aria-label={t("chat.closePanel")}
        >
          <X size={18} />
        </button>
      </div>

      <div className="search-controls">
        <div className="search-input-wrap">
          <Search size={16} className="search-input-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            className="input search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
            }}
            placeholder={t("search.placeholder")}
            aria-label={t("search.placeholder")}
            maxLength={200}
            dir="auto"
          />
          {query && (
            <button
              type="button"
              className="icon-btn search-clear"
              onClick={() => setQuery("")}
              title={t("search.clear")}
              aria-label={t("search.clear")}
            >
              <X size={15} />
            </button>
          )}
        </div>

        <button
          type="button"
          className={`btn btn-ghost btn-sm search-filter-toggle ${showFilters || hasFilters ? "active" : ""}`}
          onClick={() => setShowFilters((v) => !v)}
          aria-expanded={showFilters}
        >
          <Filter size={14} aria-hidden="true" />
          {t("search.filters")}
        </button>

        {(showFilters || hasFilters) && (
          <div className="search-filters">
            <label className="search-field">
              <span>
                <Hash size={13} aria-hidden="true" /> {t("search.channelAll")}
              </span>
              <select
                className="input"
                value={channelFilter}
                onChange={(e) => setChannelFilter(e.target.value)}
                aria-label={t("search.channelAll")}
              >
                <option value="">{t("search.channelAll")}</option>
                {textChannels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {channelLabel(c, t)}
                  </option>
                ))}
              </select>
            </label>
            <label className="search-field">
              <span>
                <User size={13} aria-hidden="true" /> {t("search.sender")}
              </span>
              <input
                type="text"
                className="input ltr"
                dir="ltr"
                value={sender}
                onChange={(e) => setSender(e.target.value)}
                placeholder={t("search.senderPlaceholder")}
                aria-label={t("search.sender")}
                maxLength={64}
              />
            </label>
            <div className="search-date-row">
              <label className="search-field">
                <span>
                  <Calendar size={13} aria-hidden="true" /> {t("search.from")}
                </span>
                <input
                  type="date"
                  className="input ltr"
                  dir="ltr"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  aria-label={t("search.from")}
                />
              </label>
              <label className="search-field">
                <span>
                  <Calendar size={13} aria-hidden="true" /> {t("search.to")}
                </span>
                <input
                  type="date"
                  className="input ltr"
                  dir="ltr"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  aria-label={t("search.to")}
                />
              </label>
            </div>
          </div>
        )}
      </div>

      <div className="side-panel-body search-results" aria-live="polite">
        {!query.trim() && <div className="side-panel-empty">{t("search.hint")}</div>}
        {query.trim() && loading && results.length === 0 && (
          <>
            <div className="side-panel-state" role="status">
              <Loader2 size={20} className="spin" aria-hidden="true" />
              <span>{t("search.searching")}</span>
            </div>
            <div className="skeleton-list" aria-hidden="true">
              <span className="skeleton-row" />
              <span className="skeleton-row" />
              <span className="skeleton-row" />
            </div>
          </>
        )}
        {error && (
          <div className="side-panel-state error" role="alert">
            <span>{t("search.failed")}</span>
            {error !== t("search.failed") && <span className="side-panel-sub">{error}</span>}
          </div>
        )}
        {!loading && !error && searched && results.length === 0 && (
          <div className="side-panel-empty">{t("search.noResults")}</div>
        )}
        {results.length > 0 && (
          <>
            <div className="search-count">
              {loading ? <Loader2 size={12} className="spin" /> : null}
              {t("search.resultsCount", { count: formatNumber(results.length, lang) })}
            </div>
            <ul className="search-list">
              {results.map((hit) => (
                <li key={hit.id}>
                  <button
                    type="button"
                    className="search-hit"
                    onClick={() => onJump(hit.channel_id, hit.id)}
                  >
                    <div className="search-hit-head">
                      <span className="search-hit-channel">#{hit.channel_name}</span>
                      <span className="search-hit-author">{hit.user.display_name}</span>
                      <span className="search-hit-time ltr" dir="ltr">
                        {formatDateTimeWithYear(hit.created_at, lang)}
                      </span>
                    </div>
                    <MentionText
                      as="div"
                      className="search-hit-text"
                      interactive={false}
                      highlightQuery={query}
                      content={(() => {
                        const raw = hit.snippet || hit.content;
                        // A truncated structured mention in the FTS snippet is
                        // unreadable; fall back to the full content instead.
                        return /<@[^>]*$/.test(raw) ? hit.content : raw;
                      })()}
                    />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </aside>
  );
}
