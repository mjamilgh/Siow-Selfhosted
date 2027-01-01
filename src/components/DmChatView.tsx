import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowDown,
  Clock3,
  Download,
  File as FileIcon,
  FileText,
  FileVideo,
  Loader2,
  MessageSquare,
  RotateCw,
  UploadCloud,
  UserRound,
  X,
} from "lucide-react";
import { fileUrlFor, useStore } from "../lib/store";
import { downloadAttachmentWithFeedback } from "../lib/downloadFeedback";
import { motionScrollBehavior } from "../lib/motion";
import {
  canPlayVideo,
  dayKeyLocal,
  formatBytes,
  formatDateTimeWithYear,
  formatDayHeading,
  formatTime,
  isAudioAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../lib/format";
import { trapTabKey } from "../lib/focusTrap";
import { socialErrorKey } from "../lib/socialError";
import { useT, formatNumber, type Lang, type TFn } from "../i18n";
import type { Attachment, DmConversation, DmUiMessage, UserBrief } from "../lib/types";
import { Avatar } from "./Avatar";
import { MentionText } from "./MentionText";
import { DmComposer, dmDraftKey } from "./DmComposer";

const EMPTY: DmUiMessage[] = [];
const EMPTY_TYPING: UserBrief[] = [];
const TEMP_ID_BASE_LOCAL = 1_000_000_000_000_000;

function isRealId(id: number): boolean {
  return id > 0 && id < TEMP_ID_BASE_LOCAL;
}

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

function dmErrorText(raw: string | undefined, t: TFn): string {
  const code = (raw ?? "").trim();
  if (!code) return t("dm.errGeneric");
  if (code === "timeout") return t("chat.failedTimeout");
  if (code === "offline") return t("friends.errNetwork");
  const key = socialErrorKey(code);
  return t(key === "friends.errGeneric" ? "dm.errGeneric" : key);
}

function peerPresenceKey(peer: DmConversation["peer"]): string {
  return peer.presence && peer.presence !== "offline" ? peer.presence : peer.online ? "online" : "offline";
}

/** Private 1:1 conversation view backed by the shared DM store slice. */
export function DmChatView({ conversationId }: { conversationId: string }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const me = useStore((s) => s.me);
  const meId = me?.id ?? "";
  const conv = useStore((s) => s.dmConversations.find((c) => c.id === conversationId) ?? null);
  const list = useStore((s) => s.dmMessages[conversationId]) ?? EMPTY;
  const loaded = useStore((s) => Boolean(s.dmLoaded[conversationId]));
  const hasMore = useStore((s) => Boolean(s.dmHasMore[conversationId]));
  const loadingOlder = useStore((s) => s.dmLoadingOlder);
  const typingList = useStore((s) => s.dmTyping[conversationId]) ?? EMPTY_TYPING;
  const loadDmMessages = useStore((s) => s.loadDmMessages);
  const loadOlderDm = useStore((s) => s.loadOlderDm);
  const markDmRead = useStore((s) => s.markDmRead);
  const retryDmMessage = useStore((s) => s.retryDmMessage);
  const startUploads = useStore((s) => s.startUploads);
  const openProfile = useStore((s) => s.openProfile);
  const pushToast = useStore((s) => s.pushToast);

  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const prependRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const prevTailRef = useRef<string | null>(null);
  const lastReadKeyRef = useRef<string>("");
  const dragDepth = useRef(0);
  const lightboxRef = useRef<HTMLDivElement>(null);

  const [showNewPill, setShowNewPill] = useState(false);
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [downloading, setDownloading] = useState<{ id: string; percent: number | null } | null>(null);
  const downloadRef = useRef<string | null>(null);

  const canSend = Boolean(conv?.can_send);

  const last = list.length > 0 ? list[list.length - 1] : null;
  const tailKey = last ? `${last.client_id || last.id}` : null;
  const tailIsMine = last ? last.user.id === meId : false;

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? motionScrollBehavior() : "auto" });
  }, []);

  // Reset interaction state when switching conversations.
  useEffect(() => {
    setShowNewPill(false);
    setLightbox(null);
    setDragActive(false);
    dragDepth.current = 0;
    initialScrolledRef.current = false;
    prevTailRef.current = null;
    nearBottomRef.current = true;
    lastReadKeyRef.current = "";
  }, [conversationId]);

  // Fetch history on mount if it has not been loaded yet.
  useEffect(() => {
    if (!conversationId) return;
    const st = useStore.getState();
    if (!st.dmLoaded[conversationId] && !st.dmLoading[conversationId]) {
      void loadDmMessages(conversationId);
    }
  }, [conversationId, loadDmMessages]);

  // Initial jump to the bottom + scroll anchoring when older history is prepended.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!initialScrolledRef.current) {
      if (!loaded) return;
      if (list.length > 0) {
        el.scrollTop = el.scrollHeight;
        const tail = list[list.length - 1];
        prevTailRef.current = `${tail.client_id || tail.id}`;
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
    if (tailKey === null) {
      prevTailRef.current = null;
      return;
    }
    const prev = prevTailRef.current;
    prevTailRef.current = tailKey;
    if (prev === null || prev === tailKey) return;
    if (tailIsMine || nearBottomRef.current) {
      scrollToBottom(true);
      nearBottomRef.current = true;
      setShowNewPill(false);
    } else {
      setShowNewPill(true);
    }
  }, [tailKey, tailIsMine, scrollToBottom]);

  // Persist read state while this conversation is open in a focused window.
  useEffect(() => {
    if (!loaded || list.length === 0) return;
    const lastMsg = list[list.length - 1];
    const lastId = isRealId(lastMsg.id) ? lastMsg.id : null;
    const key = `${conversationId}:${lastId ?? 0}`;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (lastReadKeyRef.current === key) return;
      lastReadKeyRef.current = key;
      void markDmRead(conversationId, lastId);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [conversationId, list, loaded, markDmRead]);

  // Catch up on read state when the window regains focus.
  useEffect(() => {
    const markIfFocused = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const st = useStore.getState();
      if (st.view !== "dm" || st.activeDmId !== conversationId) return;
      const l = st.dmMessages[conversationId] ?? [];
      const lastMsg = l.length > 0 ? l[l.length - 1] : null;
      const lastId = lastMsg && isRealId(lastMsg.id) ? lastMsg.id : null;
      const key = `${conversationId}:${lastId ?? 0}`;
      if (lastReadKeyRef.current === key) return;
      lastReadKeyRef.current = key;
      void st.markDmRead(conversationId, lastId);
    };
    window.addEventListener("focus", markIfFocused);
    document.addEventListener("visibilitychange", markIfFocused);
    return () => {
      window.removeEventListener("focus", markIfFocused);
      document.removeEventListener("visibilitychange", markIfFocused);
    };
  }, [conversationId]);

  // Lightbox dialog: move focus in, trap Tab, close on Escape, restore focus on close.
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
    await loadOlderDm(conversationId);
  };

  const handleDownload = async (att: Attachment) => {
    if (downloadRef.current) return;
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

  const downloadLabel = (att: Attachment): string => {
    if (downloading?.id !== att.id) return t("chat.download");
    if (downloading.percent !== null) {
      return t("chat.downloadingPercent", { percent: formatNumber(Math.round(downloading.percent), lang) });
    }
    return t("chat.downloading");
  };

  const downloadLightbox = async () => {
    if (!lightbox) return;
    await handleDownload(lightbox);
  };

  const rows = useMemo(() => {
    if (!conv) return null;
    const out: React.ReactNode[] = [];
    let prevDay = "";
    let prevMsg: DmUiMessage | null = null;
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
          Math.abs(new Date(m.created_at).getTime() - new Date(prevMsg.created_at).getTime()) < 5 * 60 * 1000
      );
      const isMine = m.user.id === meId;
      const author = m.user.id === conv.peer.id ? conv.peer : m.user;
      const authorPresence = m.user.id === conv.peer.id ? conv.peer.presence : me?.presence;
      const authorOnline = m.user.id === conv.peer.id ? conv.peer.online : true;
      const time = formatTime(m.created_at, lang);
      const fullTime = formatDateTimeWithYear(m.created_at, lang);
      const pending = m.status === "pending";
      const failed = m.status === "failed";
      const images = (m.attachments ?? []).filter((a) => isImageAttachment(a.mime, a.filename));
      const videos = (m.attachments ?? []).filter((a) => isVideoAttachment(a.mime, a.filename));
      const audios = (m.attachments ?? []).filter((a) => isAudioAttachment(a.mime, a.filename));
      const files = (m.attachments ?? []).filter(
        (a) =>
          !isImageAttachment(a.mime, a.filename) &&
          !isVideoAttachment(a.mime, a.filename) &&
          !isAudioAttachment(a.mime, a.filename)
      );
      const downloadBtn = (att: Attachment, extra = "") => {
        const active = downloading?.id === att.id;
        const label = downloadLabel(att);
        return (
          <button
            type="button"
            className={`icon-btn att-download-btn ${extra} ${active ? "is-downloading" : ""}`.trim()}
            onClick={(e) => {
              e.stopPropagation();
              void handleDownload(att);
            }}
            disabled={Boolean(downloading)}
            aria-busy={active || undefined}
            title={label}
            aria-label={label}
          >
            {active ? <Loader2 size={17} className="spin" /> : <Download size={17} />}
          </button>
        );
      };

      out.push(
        <article
          key={m.client_id || m.id}
          className={`msg dm-msg ${compact ? "compact" : ""} ${pending ? "msg-pending" : ""} ${
            failed ? "msg-failed" : ""
          }`}
          data-testid={`dm-message-${m.client_id || m.id}`}
          data-message-id={isRealId(m.id) ? m.id : undefined}
          data-mine={isMine ? "true" : "false"}
        >
          {compact ? (
            <div className="msg-gutter">
              <span className="msg-gutter-time" dir="auto">
                {time}
              </span>
            </div>
          ) : (
            <div className="msg-avatar">
              <button
                type="button"
                className="msg-avatar-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  openProfile(m.user.id, e.currentTarget);
                }}
                title={t("profile.viewProfile")}
                aria-label={`${t("profile.viewProfile")}: ${m.user.display_name}`}
              >
                <Avatar user={author} size={40} presence={authorPresence} online={authorOnline} />
              </button>
            </div>
          )}
          <div className="msg-main">
            {!compact && (
              <div className="msg-head">
                <button
                  type="button"
                  className="msg-author msg-author-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    openProfile(m.user.id, e.currentTarget);
                  }}
                >
                  {m.user.display_name}
                </button>
                {isMine && <span className="tag tag-you">{t("common.you")}</span>}
                <span className="msg-time" title={fullTime} dir="auto">
                  {time}
                </span>
              </div>
            )}
            {compact && (
              <span className="visually-hidden">
                {m.user.display_name} {time}
              </span>
            )}

            {m.deleted_at ? (
              <div className="msg-deleted" role="note">
                <FileText size={14} aria-hidden="true" />
                <span>{t("chat.deletedMessage")}</span>
              </div>
            ) : (
              <>
                {m.content && <MentionText as="div" className="msg-text" content={m.content} dir="auto" />}

                {images.length > 0 && (
                  <div className={`att-images count-${Math.min(images.length, 4)}`}>
                    {images.map((att) => (
                      <div key={att.id} className="att-image">
                        <button
                          type="button"
                          className="att-image-btn"
                          onClick={() => setLightbox(att)}
                          title={att.filename}
                          aria-label={t("chat.imagePreview")}
                        >
                          <img src={fileUrlFor(att)} alt={att.filename} loading="lazy" />
                        </button>
                        {downloadBtn(att, "att-image-download")}
                      </div>
                    ))}
                  </div>
                )}

                {videos.map((att) => {
                  const playable = canPlayVideo(att.mime, att.filename);
                  return (
                    <div key={att.id} className="att-video-wrap">
                      {playable ? (
                        <video className="att-video" src={fileUrlFor(att)} controls preload="metadata" playsInline>
                          {t("chat.videoUnsupported")}
                        </video>
                      ) : (
                        <div className="att-note">
                          <FileVideo size={18} />
                          <span>{t("chat.videoUnsupported")}</span>
                        </div>
                      )}
                      <div className="att-meta">
                        <FileVideo size={15} />
                        <span className="att-meta-name ltr" dir="ltr">
                          {att.filename}
                        </span>
                        <span className="att-meta-size">
                          {downloading?.id === att.id ? downloadLabel(att) : formatBytes(att.size, lang)}
                        </span>
                        {downloadBtn(att, "inline")}
                      </div>
                    </div>
                  );
                })}

                {audios.map((att) => (
                  <div key={att.id} className="att-audio-wrap">
                    <audio className="att-audio" src={fileUrlFor(att)} controls preload="metadata" />
                    <div className="att-meta">
                      <FileIcon size={15} />
                      <span className="att-meta-name ltr" dir="ltr">
                        {att.filename}
                      </span>
                      <span className="att-meta-size">
                        {downloading?.id === att.id ? downloadLabel(att) : formatBytes(att.size, lang)}
                      </span>
                      {downloadBtn(att, "inline")}
                    </div>
                  </div>
                ))}

                {files.length > 0 && (
                  <div className="att-files">
                    {files.map((att) => (
                      <div key={att.id} className="att-file">
                        <div className="att-file-icon">
                          <FileText size={22} />
                        </div>
                        <div className="att-file-info">
                          <div className="att-file-name ltr" dir="ltr" title={att.filename}>
                            {att.filename}
                          </div>
                          <div className="att-file-size">
                            {downloading?.id === att.id ? downloadLabel(att) : formatBytes(att.size, lang)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => void handleDownload(att)}
                          disabled={Boolean(downloading)}
                          aria-busy={downloading?.id === att.id || undefined}
                          title={downloadLabel(att)}
                          aria-label={downloadLabel(att)}
                        >
                          {downloading?.id === att.id ? (
                            <Loader2 size={18} className="spin" />
                          ) : (
                            <Download size={18} />
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {pending && (
                  <div className="msg-status pending">
                    <Clock3 size={13} />
                    <span>{t("chat.pending")}</span>
                  </div>
                )}
                {failed && (
                  <div className="msg-status failed" role="status">
                    <AlertTriangle size={14} />
                    <span>
                      {t("chat.failed")}: {dmErrorText(m.error, t)}
                    </span>
                    <button type="button" className="msg-retry" onClick={() => retryDmMessage(m.client_id)}>
                      <RotateCw size={13} />
                      {t("chat.retry")}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </article>
      );
      prevMsg = m;
    }
    return out;
  }, [conv, list, lang, meId, me?.presence, t, downloading, openProfile, retryDmMessage, handleDownload]);

  if (!conv) {
    return (
      <div className="chat-view dm-chat-view" data-testid="dm-chat-view">
        <div className="chat-state">
          <MessageSquare size={26} aria-hidden="true" />
          <span>{t("dm.errUnavailable")}</span>
        </div>
      </div>
    );
  }

  const peer = conv.peer;
  const presenceKey = peerPresenceKey(peer);
  const typingUsers = typingList.filter((u) => u.id !== meId);
  let typingText = "";
  if (typingUsers.length === 1) {
    typingText = t("typing.one", { name: typingUsers[0].display_name || typingUsers[0].username });
  } else if (typingUsers.length > 1) {
    typingText = t("typing.many", { count: formatNumber(typingUsers.length, lang) });
  }

  const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

  return (
    <div
      className="chat-view dm-chat-view"
      data-testid="dm-chat-view"
      data-conversation-id={conversationId}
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
        if (files && files.length > 0) startUploads(dmDraftKey(conversationId), Array.from(files));
      }}
    >
      <header className="chat-head dm-head">
        <button
          type="button"
          className="dm-head-peer"
          onClick={(e) => openProfile(peer.id, e.currentTarget)}
          title={t("profile.viewProfile")}
          aria-label={`${t("profile.viewProfile")}: ${peer.display_name}`}
          data-testid="dm-peer-profile-btn"
        >
          <Avatar user={peer} size={36} presence={peer.presence} online={peer.online} />
          <span className="dm-head-text">
            <span className="dm-head-name" dir="auto" data-testid="dm-peer-name">
              {peer.display_name}
            </span>
            <span className="dm-head-sub ltr" dir="ltr" data-testid="dm-peer-username">
              @{peer.username}
            </span>
          </span>
        </button>
        <span className={`dm-head-presence presence-text presence-${presenceKey}`} data-testid="dm-peer-presence">
          <span className={`presence-dot-inline presence-${presenceKey}`} aria-hidden="true" />
          {t(`presence.${presenceKey}`)}
        </span>
        <div className="chat-head-actions">
          {!canSend && (
            <span className="tag tag-warn dm-readonly-tag" data-testid="dm-readonly-tag">
              {t("dm.readOnlyTag")}
            </span>
          )}
          <button
            type="button"
            className="icon-btn chat-head-btn"
            onClick={(e) => openProfile(peer.id, e.currentTarget)}
            title={t("profile.viewProfile")}
            aria-label={t("profile.viewProfile")}
          >
            <UserRound size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="chat-body">
        <div className="chat-panes">
          <div className="messages-scroll" ref={scrollRef} onScroll={onScroll}>
            <div className="messages-inner">
              {!loaded && list.length === 0 && (
                <div className="chat-state" data-testid="dm-loading">
                  <Loader2 size={26} className="spin" />
                  <span>{t("dm.loading")}</span>
                </div>
              )}

              {loaded && list.length === 0 && (
                <div className="chat-empty" data-testid="dm-empty">
                  <div className="chat-empty-icon">
                    <MessageSquare size={28} aria-hidden="true" />
                  </div>
                  <h3>{t("dm.emptyTitle", { name: peer.display_name })}</h3>
                  <p>{t("dm.emptyBody", { name: peer.display_name })}</p>
                </div>
              )}

              {list.length > 0 && loaded && (
                <div className="history-top">
                  {hasMore ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void handleLoadOlder()}
                      disabled={loadingOlder}
                      data-testid="dm-load-older"
                    >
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

      <div
        className={`typing-indicator ${typingUsers.length > 0 ? "is-visible" : ""}`}
        role="status"
        aria-live="polite"
        aria-label={t("typing.ariaLabel")}
        data-testid="dm-typing-indicator"
      >
        {typingUsers.length > 0 && (
          <>
            <span className="typing-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            <span className="typing-text" dir="auto" data-testid="dm-typing-text">
              {typingText}
            </span>
          </>
        )}
      </div>

      <DmComposer key={conversationId} conversation={conv} />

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
                    disabled={Boolean(downloading)}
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
