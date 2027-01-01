import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  Bell,
  BellOff,
  Download,
  Hash,
  Loader2,
  Lock,
  Pin,
  PinOff,
  Search,
  UploadCloud,
  X,
} from "lucide-react";
import { desktopSettings, fileUrlFor, useStore } from "../lib/store";
import { downloadAttachmentWithFeedback } from "../lib/downloadFeedback";
import { motionDurationMs, motionScrollBehavior } from "../lib/motion";
import { canPinMessage, canSendInChannel, canViewChannel } from "../lib/permissions";
import { dayKeyLocal, formatDateTimeWithYear, formatDayHeading } from "../lib/format";
import type { Attachment, Channel, UiMessage } from "../lib/types";
import { useT, formatNumber, type Lang, type TFn } from "../i18n";
import { channelLabel } from "../lib/channelText";
import { trapTabKey } from "../lib/focusTrap";
import { Composer } from "./Composer";
import { MessageItem } from "./MessageItem";
import { TypingIndicator } from "./TypingIndicator";
import { SearchPanel } from "./SearchPanel";

const EMPTY: UiMessage[] = [];
const EMPTY_PINS: import("../lib/types").Message[] = [];
const TEMP_ID_BASE_LOCAL = 1_000_000_000_000_000;

type SidePanel = "none" | "pins" | "search";

function dayLabel(iso: string, lang: Lang, t: TFn): string {
  const key = dayKeyLocal(iso);
  const today = dayKeyLocal(new Date().toISOString());
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const yesterday = dayKeyLocal(y.toISOString());
  if (key === today) return t("chat.today");
  if (key === yesterday) return t("chat.yesterday");
  return formatDayHeading(iso, lang);
}

function isRealId(id: number): boolean {
  return id > 0 && id < TEMP_ID_BASE_LOCAL;
}

function excerpt(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function PinsPanel({
  channel,
  onClose,
  onJump,
}: {
  channel: Channel;
  onClose: () => void;
  onJump: (channelId: string, messageId: number) => void;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const pins = useStore((s) => s.pins[channel.id]) ?? EMPTY_PINS;
  const loadPins = useStore((s) => s.loadPins);
  const setPinned = useStore((s) => s.setPinned);
  const me = useStore((s) => s.me);
  const globalPerms = useStore((s) => s.globalPerms);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const canUnpin = canPinMessage(me, channel, globalPerms);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailed(false);
    loadPins(channel.id)
      .then(() => {
        if (alive) setLoading(false);
      })
      .catch(() => {
        if (alive) {
          setLoading(false);
          setFailed(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [channel.id, loadPins]);

  return (
    <aside className="side-panel pins-panel" aria-label={t("chat.pinnedMessages")}>
      <div className="side-panel-head">
        <div className="side-panel-title">
          <Pin size={16} aria-hidden="true" />
          <h3>{t("chat.pinnedMessages")}</h3>
          {pins.length > 0 && <span className="side-panel-count">{formatNumber(pins.length, lang)}</span>}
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
      <div className="side-panel-body" aria-live="polite">
        {loading && (
          <div className="side-panel-state">
            <Loader2 size={20} className="spin" />
            <span>{t("chat.pinsLoading")}</span>
          </div>
        )}
        {!loading && failed && (
          <div className="side-panel-state error" role="alert">
            <span>{t("common.error")}</span>
          </div>
        )}
        {!loading && !failed && pins.length === 0 && (
          <div className="side-panel-empty">{t("chat.noPins")}</div>
        )}
        {!loading && pins.length > 0 && (
          <ul className="pins-list">
            {pins.map((p) => (
              <li key={p.id} className="pin-item">
                <div className="pin-item-head">
                  <span className="pin-item-author">{p.user.display_name}</span>
                  <span className="pin-item-time ltr" dir="ltr">
                    {formatDateTimeWithYear(p.pinned_at ?? p.created_at, lang)}
                  </span>
                </div>
                <button
                  type="button"
                  className="pin-item-body"
                  onClick={() => onJump(channel.id, p.id)}
                  title={t("chat.pinJump")}
                >
                  <span dir="auto">
                    {excerpt(p.content) || t("chat.attachmentCount", { count: p.attachments.length })}
                  </span>
                </button>
                <div className="pin-item-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onJump(channel.id, p.id)}
                  >
                    {t("chat.pinJump")}
                  </button>
                  {canUnpin && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void setPinned(p.id, false)}
                    >
                      <PinOff size={13} aria-hidden="true" />
                      {t("chat.unpin")}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

export function ChatView({ channel }: { channel: Channel }) {
  const channelId = channel.id;
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const me = useStore((s) => s.me);
  const meId = me?.id ?? "";
  const list = useStore((s) => s.messages[channelId]) ?? EMPTY;
  const hasMore = useStore((s) => Boolean(s.hasMore[channelId]));
  const loaded = useStore((s) => Boolean(s.loadedChannels[channelId]));
  const loading = useStore((s) => Boolean(s.loadingChannels[channelId]));
  const loadingOlder = useStore((s) => s.loadingOlder);
  const loadOlder = useStore((s) => s.loadOlder);
  const loadMessages = useStore((s) => s.loadMessages);
  const startUploads = useStore((s) => s.startUploads);
  const pushToast = useStore((s) => s.pushToast);
  const jumpTarget = useStore((s) => s.jumpTarget);
  const jumpToMessage = useStore((s) => s.jumpToMessage);
  const clearJumpTarget = useStore((s) => s.clearJumpTarget);
  const markChannelRead = useStore((s) => s.markChannelRead);
  const settings = useStore((s) => s.settings);
  const updateDesktopSettings = useStore((s) => s.updateDesktopSettings);

  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const prependRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const prevTailRef = useRef<string | null>(null);
  const dragDepth = useRef(0);
  const highlightTimer = useRef<number | null>(null);
  const lastReadKeyRef = useRef<string>("");
  const lightboxRef = useRef<HTMLDivElement>(null);
  const [showNewPill, setShowNewPill] = useState(false);
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const [downloading, setDownloading] = useState<{ id: string; percent: number | null } | null>(null);
  const downloadRef = useRef<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [panel, setPanel] = useState<SidePanel>("none");
  const [replyTo, setReplyTo] = useState<UiMessage | null>(null);
  const [editing, setEditing] = useState<UiMessage | null>(null);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [freshKeys, setFreshKeys] = useState<Set<string>>(() => new Set());
  const seenKeysRef = useRef<Set<string>>(new Set());
  const seenChannelRef = useRef<string | null>(null);
  const loadedForFreshRef = useRef(false);

  const channelName = channelLabel(channel, t);
  const canSend = canSendInChannel(me, channel);
  const allowed = canViewChannel(me, channel);
  const mutedChannels = desktopSettings(settings).mutedChannels;
  const isMuted = mutedChannels.includes(channelId);

  const last = list.length > 0 ? list[list.length - 1] : null;
  const tailClientId = last?.client_id ?? null;
  const tailIsMine = last ? last.user.id === meId : false;

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? motionScrollBehavior() : "auto" });
  }, []);

  // Reset per-channel interaction state when switching channels.
  useEffect(() => {
    setReplyTo(null);
    setEditing(null);
    setPanel("none");
    setShowNewPill(false);
    setHighlightId(null);
    initialScrolledRef.current = false;
    prevTailRef.current = null;
    nearBottomRef.current = true;
    lastReadKeyRef.current = "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId]);

  // Mark only messages that arrive after an already-seen tail so the entrance
  // plays for newly received messages — never for the initial history load,
  // channel switches, or older pages prepended on scroll. Purely presentational
  // state: message order, pagination and scroll anchoring are untouched.
  useLayoutEffect(() => {
    const keys = list.map((m) => m.client_id || String(m.id));
    const clearFresh = () => setFreshKeys((prev) => (prev.size === 0 ? prev : new Set()));
    if (seenChannelRef.current !== channelId) {
      seenChannelRef.current = channelId;
      seenKeysRef.current = new Set(keys);
      loadedForFreshRef.current = loaded;
      clearFresh();
      return;
    }
    // History is still loading (or just finished for the first time): track it
    // as the baseline so the initial page never plays an entrance.
    if (!loaded || !loadedForFreshRef.current) {
      loadedForFreshRef.current = loaded;
      seenKeysRef.current = new Set(keys);
      clearFresh();
      return;
    }
    const prevSeen = seenKeysRef.current;
    seenKeysRef.current = new Set(keys);
    let prevTail = -1;
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      if (prevSeen.has(keys[i])) {
        prevTail = i;
        break;
      }
    }
    const fresh = new Set<string>();
    for (let i = prevTail + 1; i < keys.length; i += 1) {
      const m = list[i];
      if (prevSeen.has(keys[i])) continue;
      if (m.user.id !== meId) fresh.add(keys[i]);
    }
    setFreshKeys((prev) => {
      if (prev.size === fresh.size && Array.from(fresh).every((k) => prev.has(k))) return prev;
      return fresh;
    });
  }, [list, channelId, meId, loaded]);

  // Drop the one-shot entrance class once the animation has finished so a
  // later rerender or remount never replays it for an old message.
  useEffect(() => {
    if (freshKeys.size === 0) return;
    const timer = window.setTimeout(() => {
      setFreshKeys((prev) => (prev.size === 0 ? prev : new Set()));
    }, motionDurationMs("normal") + 120);
    return () => window.clearTimeout(timer);
  }, [freshKeys]);

  // Fetch messages on mount if the channel has not been loaded yet.
  useEffect(() => {
    if (!allowed) return;
    if (!loaded && !loading) void loadMessages(channelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, allowed]);

  // Initial jump to the bottom + scroll anchoring when older history is prepended.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!initialScrolledRef.current) {
      if (!loaded) return;
      if (list.length > 0) {
        el.scrollTop = el.scrollHeight;
        prevTailRef.current = list[list.length - 1].client_id;
      }
      initialScrolledRef.current = true;
      nearBottomRef.current = true;
      return;
    }
    if (prependRef.current) {
      const { prevHeight, prevTop } = prependRef.current;
      prependRef.current = null;
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    }
  }, [list, loaded]);

  // Follow new tail messages when near the bottom; otherwise show the "new messages" pill.
  useEffect(() => {
    if (!initialScrolledRef.current) return;
    if (tailClientId === null) {
      prevTailRef.current = null;
      return;
    }
    const prev = prevTailRef.current;
    prevTailRef.current = tailClientId;
    if (prev === null || prev === tailClientId) return;
    if (tailIsMine || nearBottomRef.current) {
      scrollToBottom(true);
      nearBottomRef.current = true;
      setShowNewPill(false);
    } else {
      setShowNewPill(true);
    }
  }, [tailClientId, tailIsMine, scrollToBottom]);

  // Persist read state while this channel is open in a focused window.
  useEffect(() => {
    if (channel.kind !== "text" || !loaded || !allowed) return;
    const lastMsg = list.length > 0 ? list[list.length - 1] : null;
    const lastId = lastMsg && isRealId(lastMsg.id) ? lastMsg.id : null;
    const key = `${channelId}:${lastId ?? 0}`;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (lastReadKeyRef.current === key) return;
      lastReadKeyRef.current = key;
      void markChannelRead(channelId, lastId);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [channelId, channel.kind, list, loaded, allowed, markChannelRead]);

  // Catch up on read state when the window regains focus.
  useEffect(() => {
    const markIfFocused = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const st = useStore.getState();
      if (st.activeChannelId !== channelId) return;
      const l = st.messages[channelId] ?? [];
      const lastMsg = l.length > 0 ? l[l.length - 1] : null;
      const lastId = lastMsg && isRealId(lastMsg.id) ? lastMsg.id : null;
      const key = `${channelId}:${lastId ?? 0}`;
      if (lastReadKeyRef.current === key) return;
      lastReadKeyRef.current = key;
      void st.markChannelRead(channelId, lastId);
    };
    window.addEventListener("focus", markIfFocused);
    document.addEventListener("visibilitychange", markIfFocused);
    return () => {
      window.removeEventListener("focus", markIfFocused);
      document.removeEventListener("visibilitychange", markIfFocused);
    };
  }, [channelId]);

  // Handle "jump to message" requests from search, pins and reply previews.
  useEffect(() => {
    if (!jumpTarget || jumpTarget.channelId !== channelId) return;
    const root = scrollRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-message-id="${jumpTarget.messageId}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "auto" });
    nearBottomRef.current = false;
    setHighlightId(jumpTarget.messageId);
    clearJumpTarget();
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => {
      setHighlightId(null);
      highlightTimer.current = null;
    }, 2800);
  }, [jumpTarget, channelId, list, clearJumpTarget]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  // Lightbox dialog: move focus in, trap Tab, close on Escape, and restore
  // focus to the thumbnail that opened it.
  useEffect(() => {
    if (!lightbox) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    lightboxRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setLightbox(null);
        return;
      }
      trapTabKey(e, lightboxRef.current);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [lightbox]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottomRef.current = dist < 140;
    if (nearBottomRef.current && showNewPill) setShowNewPill(false);
  };

  const handleLoadOlder = async () => {
    const el = scrollRef.current;
    if (!el || loadingOlder) return;
    prependRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
    await loadOlder(channelId);
  };

  const handleJump = useCallback(
    (targetChannelId: string, messageId: number) => {
      if (targetChannelId === channelId) {
        const root = scrollRef.current;
        const el = root?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
        if (el) {
          el.scrollIntoView({ block: "center", behavior: motionScrollBehavior() });
          setHighlightId(messageId);
          if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
          highlightTimer.current = window.setTimeout(() => {
            setHighlightId(null);
            highlightTimer.current = null;
          }, 2800);
          return;
        }
      }
      setPanel("none");
      void jumpToMessage(targetChannelId, messageId);
    },
    [channelId, jumpToMessage]
  );

  const handleReply = useCallback((msg: UiMessage) => {
    setEditing(null);
    setReplyTo(msg);
  }, []);

  const handleEdit = useCallback((msg: UiMessage) => {
    setReplyTo(null);
    setEditing(msg);
  }, []);

  const toggleMute = () => {
    const next = isMuted ? mutedChannels.filter((id) => id !== channelId) : [...mutedChannels, channelId];
    updateDesktopSettings({ mutedChannels: next });
  };

  const rows = useMemo(() => {
    const out: React.ReactNode[] = [];
    let prevDay = "";
    let prevMsg: UiMessage | null = null;
    for (const m of list) {
      const day = dayKeyLocal(m.created_at);
      if (day !== prevDay) {
        out.push(
          <div key={`day-${day}-${m.id}`} className="day-divider">
            <span>{dayLabel(m.created_at, lang, t)}</span>
          </div>
        );
        prevDay = day;
        prevMsg = null;
      }
      const compact = Boolean(
        prevMsg &&
          prevMsg.user.id === m.user.id &&
          !m.status &&
          !prevMsg.status &&
          !m.reply_to_id &&
          !m.deleted_at &&
          !prevMsg.deleted_at &&
          Math.abs(new Date(m.created_at).getTime() - new Date(prevMsg.created_at).getTime()) < 5 * 60 * 1000
      );
      out.push(
        <MessageItem
          key={m.client_id || m.id}
          msg={m}
          compact={compact}
          fresh={freshKeys.has(m.client_id || String(m.id))}
          meId={meId}
          lang={lang}
          onOpenImage={setLightbox}
          highlighted={isRealId(m.id) && highlightId === m.id}
          onReply={handleReply}
          onEdit={handleEdit}
          onJump={(id) => handleJump(channelId, id)}
        />
      );
      prevMsg = m;
    }
    return out;
  }, [list, lang, meId, t, highlightId, freshKeys, handleReply, handleEdit, handleJump, channelId]);

  const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const downloadLabel = (att: Attachment): string => {
    if (downloading?.id !== att.id) return t("chat.download");
    if (downloading.percent !== null) {
      return t("chat.downloadingPercent", { percent: formatNumber(Math.round(downloading.percent), lang) });
    }
    return t("chat.downloading");
  };

  const downloadLightbox = async () => {
    const att = lightbox;
    if (!att || downloadRef.current) return;
    downloadRef.current = att.id;
    setDownloading({ id: att.id, percent: null });
    try {
      await downloadAttachmentWithFeedback(att, {
        t,
        pushToast,
        onProgress: (p) => {
          if (downloadRef.current !== att.id) return;
          setDownloading((cur) => (cur && cur.id === att.id ? { id: att.id, percent: p.percent } : cur));
        },
      });
    } finally {
      if (downloadRef.current === att.id) downloadRef.current = null;
      setDownloading((cur) => (cur && cur.id === att.id ? null : cur));
    }
  };

  const togglePanel = (next: SidePanel) => {
    setPanel((cur) => (cur === next ? "none" : next));
  };

  if (!allowed) {
    return (
      <div className="chat-view">
        <div className="chat-access-denied" role="alert">
          <div className="chat-empty-icon">
            <Lock size={28} />
          </div>
          <h3>{t("chat.noViewTitle")}</h3>
          <p>{t("chat.noViewBody")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="chat-view"
      onDragEnter={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth.current += 1;
        if (!dragActive) setDragActive(true);
      }}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!isFileDrag(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        if (!canSend) return;
        const files = e.dataTransfer.files;
        if (files && files.length > 0) startUploads(channelId, Array.from(files));
      }}
    >
      <header className="chat-head">
        <div className="chat-head-icon">
          <Hash size={20} />
        </div>
        <div className="chat-head-text">
          <h2>{channelName}</h2>
          {channel.topic && (
            <div className="chat-head-topic" title={channel.topic}>
              {channel.topic}
            </div>
          )}
        </div>
        <div className="chat-head-actions">
          <button
            type="button"
            className={`icon-btn chat-head-btn ${isMuted ? "active" : ""}`}
            onClick={toggleMute}
            title={isMuted ? t("chat.unmuteChannel") : t("chat.muteChannel")}
            aria-label={isMuted ? t("chat.unmuteChannel") : t("chat.muteChannel")}
            aria-pressed={isMuted}
          >
            {isMuted ? <BellOff size={18} /> : <Bell size={18} />}
          </button>
          <button
            type="button"
            className={`icon-btn chat-head-btn ${panel === "pins" ? "active" : ""}`}
            onClick={() => togglePanel("pins")}
            title={t("chat.pinnedMessages")}
            aria-label={t("chat.pinnedMessages")}
            aria-pressed={panel === "pins"}
          >
            <Pin size={18} />
          </button>
          <button
            type="button"
            className={`icon-btn chat-head-btn ${panel === "search" ? "active" : ""}`}
            onClick={() => togglePanel("search")}
            title={t("search.title")}
            aria-label={t("search.title")}
            aria-pressed={panel === "search"}
          >
            <Search size={18} />
          </button>
        </div>
      </header>

      <div className="chat-body">
        <div className="chat-panes">
          <div className="messages-scroll" ref={scrollRef} onScroll={onScroll}>
            <div className="messages-inner">
              {!loaded && list.length === 0 && (
                <div className="chat-state">
                  <Loader2 size={26} className="spin" />
                  <span>{t("chat.loading")}</span>
                </div>
              )}

              {loaded && list.length === 0 && (
                <div className="chat-empty">
                  <div className="chat-empty-icon">
                    <Hash size={28} />
                  </div>
                  <h3>{t("chat.empty")}</h3>
                </div>
              )}

              {list.length > 0 && loaded && (
                <div className="history-top">
                  {hasMore ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleLoadOlder()} disabled={loadingOlder}>
                      {loadingOlder ? <Loader2 size={14} className="spin" /> : null}
                      {loadingOlder ? t("chat.loading") : t("chat.loadOlder")}
                    </button>
                  ) : (
                    <span className="history-start">{t("chat.noOlder")}</span>
                  )}
                </div>
              )}

              {rows}
            </div>
          </div>

          {panel === "pins" && <PinsPanel channel={channel} onClose={() => setPanel("none")} onJump={handleJump} />}
          {panel === "search" && (
            <SearchPanel channelId={channelId} onClose={() => setPanel("none")} onJump={handleJump} />
          )}
        </div>

        {showNewPill && (
          <button
            type="button"
            className="new-pill"
            onClick={() => {
              scrollToBottom(true);
              setShowNewPill(false);
              nearBottomRef.current = true;
            }}
          >
            <ArrowDown size={15} />
            {t("chat.newMessages")}
          </button>
        )}
      </div>

      <TypingIndicator channelId={channelId} />

      <Composer
        key={channelId}
        channelId={channelId}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        editing={editing}
        onDoneEdit={() => setEditing(null)}
      />

      {dragActive && canSend && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-card">
            <UploadCloud size={36} />
            <strong>{t("chat.dropHere")}</strong>
          </div>
        </div>
      )}

      {lightbox &&
        createPortal(
          <div
            ref={lightboxRef}
            className="lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={t("chat.imagePreview")}
            tabIndex={-1}
            onClick={() => setLightbox(null)}
          >
            <div className="lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <div className="lightbox-bar">
                <span className="lightbox-name ltr" dir="ltr">
                  {lightbox.filename}
                </span>
                <div className="lightbox-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void downloadLightbox()}
                    disabled={downloading?.id === lightbox.id}
                    aria-busy={downloading?.id === lightbox.id || undefined}
                    title={downloadLabel(lightbox)}
                    aria-label={downloadLabel(lightbox)}
                  >
                    {downloading?.id === lightbox.id ? (
                      <Loader2 size={19} className="spin" />
                    ) : (
                      <Download size={19} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setLightbox(null)}
                    title={t("common.close")}
                    aria-label={t("common.close")}
                  >
                    <X size={22} />
                  </button>
                </div>
              </div>
              <div className="lightbox-img-wrap">
                <img className="lightbox-img" src={fileUrlFor(lightbox)} alt={lightbox.filename} />
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
