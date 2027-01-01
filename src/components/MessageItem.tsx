import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Clock3,
  Copy,
  Download,
  File as FileIcon,
  FileText,
  FileVideo,
  Film,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Play,
  Reply,
  RotateCw,
  SmilePlus,
  Trash2,
  Users,
} from "lucide-react";
import { emojiUrlFor, fileUrlFor, useStore } from "../lib/store";
import { downloadAttachmentWithFeedback } from "../lib/downloadFeedback";
import {
  canDeleteMessage,
  canEditMessage,
  canPinMessage,
  canReact,
} from "../lib/permissions";
import {
  canPlayVideo,
  formatBytes,
  formatDateTimeWithYear,
  formatTime,
  isAudioAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../lib/format";
import { LARGE_GIF_BYTES, isGifAttachment } from "../lib/gif";
import { desktopPrefersReducedMotion, useEffectiveReduceMotion } from "../lib/motion";
import { MUSIC_BOT_ID, type Attachment, type CustomEmoji, type Reaction, type UiMessage } from "../lib/types";
import { formatNumber, useT, type Lang, type TFn } from "../i18n";
import { Avatar } from "./Avatar";
import { MentionText } from "./MentionText";

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "🔥"];

interface MessageItemProps {
  msg: UiMessage;
  compact: boolean;
  meId: string;
  lang: Lang;
  onOpenImage: (att: Attachment) => void;
  highlighted?: boolean;
  /** True only for a message that newly arrived at the tail of the list. */
  fresh?: boolean;
  onReply?: (msg: UiMessage) => void;
  onEdit?: (msg: UiMessage) => void;
  onJump?: (messageId: number) => void;
}

export function describeSendError(err: string | undefined, t: TFn): string {
  if (!err) return t("chat.failed");
  const l = err.toLowerCase();
  if (l === "timeout") return t("chat.failedTimeout");
  if (l.includes("too quickly")) return t("chat.errTooFast");
  if (l.includes("too long")) return t("chat.tooLong");
  if (l.includes("attachment")) return t("chat.errAttachment");
  if (l.includes("empty")) return t("chat.emptyMessage");
  return err;
}

interface GifAttachmentViewProps {
  att: Attachment;
  reducedMotion: boolean;
  t: TFn;
  lang: Lang;
  onOpen: (att: Attachment) => void;
  downloadBtn: ReactNode;
}

function GifAttachmentView({ att, reducedMotion, t, lang, onOpen, downloadBtn }: GifAttachmentViewProps) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [allowPlay, setAllowPlay] = useState(false);
  const large = att.size > LARGE_GIF_BYTES;
  const gated = (reducedMotion || large) && !allowPlay;
  const ratio = dims ? Math.min(2.2, Math.max(0.55, dims.w / dims.h)) : 16 / 9;
  const baseWidth = dims ? (ratio >= 1 ? 380 : Math.round(380 * ratio)) : 340;
  return (
    <div className={`msg-gif ${large ? "is-large" : ""} ${gated ? "is-gated" : ""}`} data-gif-attachment={att.id}>
      <div
        className="msg-gif-frame"
        style={{ aspectRatio: `${ratio}`, width: `min(${baseWidth}px, 100%)` }}
      >
        {gated ? (
          <div className="msg-gif-static">
            <Film size={26} aria-hidden="true" />
            <span className="msg-gif-static-title">GIF</span>
            <span className="msg-gif-static-meta">
              {formatBytes(att.size, lang)} · {reducedMotion ? t("gif.reducedMotionShort") : t("gif.largeTapToPlay")}
            </span>
            <button type="button" className="btn btn-secondary btn-sm msg-gif-play" onClick={() => setAllowPlay(true)}>
              <Play size={13} aria-hidden="true" /> {t("gif.showAnimation")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="msg-gif-btn"
            onClick={() => onOpen(att)}
            title={att.filename}
            aria-label={t("gif.openLightbox")}
          >
            <img
              src={fileUrlFor(att)}
              alt={att.filename}
              loading="lazy"
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDims((cur) =>
                    cur && cur.w === img.naturalWidth && cur.h === img.naturalHeight
                      ? cur
                      : { w: img.naturalWidth, h: img.naturalHeight }
                  );
                }
              }}
            />
          </button>
        )}
      </div>
      <div className="msg-gif-meta">
        <Film size={13} aria-hidden="true" />
        <span className="msg-gif-name ltr" dir="ltr">
          {att.filename}
        </span>
        <span className="msg-gif-size">{formatBytes(att.size, lang)}</span>
        <span className="msg-gif-download">{downloadBtn}</span>
      </div>
    </div>
  );
}

export function MessageItem({ msg, compact, fresh, meId, lang, onOpenImage, highlighted, onReply, onEdit, onJump }: MessageItemProps) {
  const t = useT(lang);
  const retryMessage = useStore((s) => s.retryMessage);
  const pushToast = useStore((s) => s.pushToast);
  const me = useStore((s) => s.me);
  const channel = useStore((s) => s.channels.find((c) => c.id === msg.channel_id));
  const globalPerms = useStore((s) => s.globalPerms);
  const toggleReaction = useStore((s) => s.toggleReaction);
  const setPinned = useStore((s) => s.setPinned);
  const deleteMessage = useStore((s) => s.deleteMessage);
  const settings = useStore((s) => s.settings);
  const emojis = useStore((s) => s.emojis);
  const emojisReady = useStore((s) => s.emojisReady);
  const openProfile = useStore((s) => s.openProfile);
  const authorUser = useStore((s) => s.users.find((u) => u.id === msg.user.id));
  const reduceMotion = useEffectiveReduceMotion(desktopPrefersReducedMotion(settings));

  const [downloading, setDownloading] = useState<{ id: string; percent: number | null } | null>(null);
  const downloadRef = useRef<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerDown, setPickerDown] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [openReactionUsers, setOpenReactionUsers] = useState<string | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);

  const isMe = msg.user.id === meId;
  // Server-authored replies from the Siow Music bot are rendered in the same
  // chat stream but tagged and styled so they stay distinguishable.
  const isBot = msg.user.id === MUSIC_BOT_ID;
  const time = formatTime(msg.created_at, lang);
  const fullTime = formatDateTimeWithYear(msg.created_at, lang);
  const deleted = Boolean(msg.deleted_at);
  const pending = Boolean(msg.status);

  const canEdit = !deleted && !isBot && canEditMessage(me, channel, msg);
  const canDelete = !deleted && canDeleteMessage(me, channel, msg, globalPerms);
  const canPin = !deleted && canPinMessage(me, channel, globalPerms);
  const reactAllowed = !deleted && !isBot && canReact(me, channel, msg);

  const gifAttachments = useMemo(() => msg.attachments.filter((a) => isGifAttachment(a)), [msg.attachments]);
  const images = useMemo(
    () => msg.attachments.filter((a) => isImageAttachment(a.mime, a.filename) && !isGifAttachment(a)),
    [msg.attachments]
  );
  const enabledCustomEmojis = useMemo(() => emojis.filter((e) => e.enabled), [emojis]);
  const videos = useMemo(
    () => msg.attachments.filter((a) => isVideoAttachment(a.mime, a.filename)),
    [msg.attachments]
  );
  const audios = useMemo(
    () => msg.attachments.filter((a) => isAudioAttachment(a.mime, a.filename)),
    [msg.attachments]
  );
  const files = useMemo(
    () =>
      msg.attachments.filter(
        (a) =>
          !isImageAttachment(a.mime, a.filename) &&
          !isVideoAttachment(a.mime, a.filename) &&
          !isAudioAttachment(a.mime, a.filename)
      ),
    [msg.attachments]
  );

  // Flip the reaction menu downward when it would be clipped above the
  // scroll viewport (e.g. on the first message in a channel).
  useLayoutEffect(() => {
    if (!pickerOpen) {
      setPickerDown(false);
      return;
    }
    const wrap = pickerRef.current;
    const menu = wrap?.querySelector<HTMLElement>(".emoji-picker");
    if (!wrap || !menu) return;
    if (pickerDown) return;
    const scroll = wrap.closest<HTMLElement>(".messages-scroll");
    const menuRect = menu.getBoundingClientRect();
    const boundTop = scroll ? scroll.getBoundingClientRect().top : 0;
    if (menuRect.top < boundTop + 4) setPickerDown(true);
  }, [pickerOpen, enabledCustomEmojis.length, pickerDown]);

  // Close the emoji picker on outside click / Escape.
  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  // Escape closes an open reaction-users popover.
  useEffect(() => {
    if (!openReactionUsers) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenReactionUsers(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openReactionUsers]);

  const handleDownload = async (att: Attachment) => {
    // Synchronous ref guard closes the double-click window before React
    // re-renders the disabled button; the store de-dupes repeated calls too.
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

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      pushToast("error", t("common.error"));
    }
  };

  const handleReaction = (emoji: string) => {
    setPickerOpen(false);
    if (!reactAllowed) return;
    void toggleReaction(msg.id, emoji);
  };

  const handlePin = async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await setPinned(msg.id, !msg.pinned_at);
    } finally {
      setBusyAction(false);
    }
  };

  const handleDelete = async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const ok = await deleteMessage(msg.id);
      if (ok) setConfirmDelete(false);
    } finally {
      setBusyAction(false);
    }
  };

  const downloadBtn = (att: Attachment, extraClass = "") => {
    const active = downloading?.id === att.id;
    const label = downloadLabel(att);
    return (
      <button
        type="button"
        className={`att-download-btn ${extraClass} ${active ? "is-downloading" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          void handleDownload(att);
        }}
        disabled={Boolean(downloading)}
        aria-busy={active || undefined}
        title={label}
        aria-label={label}
      >
        {active ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
      </button>
    );
  };

  const reply = msg.reply_preview ?? null;
  const replyMedia = reply ? (reply.attachments ?? []).find((a) => isImageAttachment(a.mime, a.filename)) ?? null : null;
  const hasReactions = (msg.reactions ?? []).length > 0;

  // Reactions resolve custom emojis from the live library snapshot so renames,
  // disables and deletions update existing reaction chips immediately without
  // a reload. Existing reactions keep rendering a disabled emoji (matching
  // historical messages) while new uses are blocked; deleted emojis render as
  // unavailable; `r.custom_emoji` is only a fallback for older servers whose
  // snapshots do not carry the library.
  const resolveReactionEmoji = (r: Reaction): CustomEmoji | null => {
    if (!r.emoji.startsWith("ce:")) return null;
    const id = r.emoji.slice(3);
    const live = emojis.find((e) => e.id === id);
    if (live) return live;
    // Once the live library is authoritative, a missing emoji means it was
    // deleted; only fall back to the embedded snapshot for servers that never
    // send a library snapshot.
    if (emojisReady) return null;
    return r.custom_emoji ?? null;
  };
  const reactionLabel = (r: Reaction): string => {
    if (r.emoji.startsWith("ce:")) {
      const customEmoji = resolveReactionEmoji(r);
      return customEmoji ? `:${customEmoji.shortcode}:` : t("emoji.unavailable");
    }
    return r.emoji;
  };

  return (
    <div
      className={`msg ${compact ? "compact" : ""} ${msg.status ? `msg-${msg.status}` : ""} ${
        deleted ? "msg-is-deleted" : ""
      } ${highlighted ? "msg-highlight" : ""} ${fresh ? "msg-enter" : ""} ${isBot ? "msg-bot" : ""}`}
      data-client-id={msg.client_id}
      data-message-id={msg.id > 0 && msg.id < 1_000_000_000_000_000 ? msg.id : undefined}
      data-pinned={msg.pinned_at ? "true" : undefined}
      data-bot={isBot ? "true" : undefined}
    >
      {compact ? (
        <div className="msg-gutter">
          <span className="msg-gutter-time">{time}</span>
        </div>
      ) : (
        <div className="msg-avatar">
          {isBot ? (
            <Avatar user={msg.user} size={40} />
          ) : (
            <button
              type="button"
              className="msg-avatar-btn"
              onClick={(e) => {
                e.stopPropagation();
                openProfile(msg.user.id, e.currentTarget);
              }}
              title={t("profile.viewProfile")}
              aria-label={`${t("profile.viewProfile")}: ${msg.user.display_name}`}
            >
              <Avatar
                user={msg.user}
                size={40}
                presence={authorUser?.presence}
                online={authorUser?.online}
              />
            </button>
          )}
        </div>
      )}
      <div className="msg-main">
        {!compact && (
          <div className="msg-head">
            {isBot ? (
              <span className="msg-author">{msg.user.display_name}</span>
            ) : (
              <button
                type="button"
                className="msg-author msg-author-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  openProfile(msg.user.id, e.currentTarget);
                }}
              >
                {msg.user.display_name}
              </button>
            )}
            {isMe && <span className="tag tag-you">{t("common.you")}</span>}
            {isBot && <span className="tag tag-bot msg-bot-tag">{t("music.botMessageTag")}</span>}
            <span className="msg-time" title={fullTime} dir="auto">
              {time}
            </span>
            {msg.edited_at && !deleted && (
              <span
                className="msg-edited"
                title={t("chat.editedTooltip", {
                  time: formatDateTimeWithYear(msg.edited_at, lang),
                  original: fullTime,
                })}
              >
                ({t("chat.edited")})
              </span>
            )}
            {msg.pinned_at && !deleted && (
              <span className="msg-pinned-tag" title={t("chat.pinned")}>
                <Pin size={12} aria-hidden="true" />
                <span className="visually-hidden">{t("chat.pinned")}</span>
              </span>
            )}
          </div>
        )}
        {compact && (
          <span className="visually-hidden">
            {msg.user.display_name} {time}
          </span>
        )}

        {reply && !deleted && (
          <button
            type="button"
            className="msg-reply-preview"
            onClick={() => {
              if (reply.id > 0) onJump?.(reply.id);
            }}
            title={t("chat.replyJump")}
            aria-label={t("chat.replyJump")}
          >
            <Reply size={13} className="flip-rtl" aria-hidden="true" />
            <span className="msg-reply-author">{reply.user.display_name}</span>
            {reply.deleted ? (
              <span className="msg-reply-text is-deleted">{t("chat.replyDeleted")}</span>
            ) : (
              <>
                <MentionText
                  as="span"
                  interactive={false}
                  className="msg-reply-text"
                  content={reply.content}
                />
                {replyMedia &&
                  (reduceMotion && isGifAttachment(replyMedia) ? (
                    <span className="msg-reply-media is-static">
                      <Film size={12} aria-hidden="true" /> {t("gif.replyPreview")}
                    </span>
                  ) : (
                    <img
                      className="msg-reply-thumb"
                      src={fileUrlFor(replyMedia)}
                      alt={replyMedia.filename}
                      draggable={false}
                      loading="lazy"
                    />
                  ))}
              </>
            )}
          </button>
        )}

        {deleted ? (
          <div className="msg-deleted" role="note">
            <Trash2 size={14} aria-hidden="true" />
            <span>{t("chat.deletedMessage")}</span>
          </div>
        ) : (
          <>
            {msg.content && (
              <MentionText as="div" className="msg-text" content={msg.content} dir="auto" />
            )}

            {gifAttachments.length > 0 && (
              <div className="msg-gifs">
                {gifAttachments.map((att) => (
                  <GifAttachmentView
                    key={att.id}
                    att={att}
                    reducedMotion={reduceMotion}
                    t={t}
                    lang={lang}
                    onOpen={onOpenImage}
                    downloadBtn={downloadBtn(att, "inline")}
                  />
                ))}
              </div>
            )}

            {images.length > 0 && (
              <div className={`att-images count-${Math.min(images.length, 4)}`}>
                {images.map((att) => (
                  <div key={att.id} className="att-image">
                    <button
                      type="button"
                      className="att-image-btn"
                      onClick={() => onOpenImage(att)}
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

            {hasReactions && (
              <div className="msg-reactions" role="group" aria-label={t("chat.reactionsLabel")}>
                {(msg.reactions ?? []).map((r) => {
                  const mine = r.users.some((u) => u.id === meId);
                  const names = r.users.map((u) => u.display_name).join(", ");
                  const custom = r.emoji.startsWith("ce:");
                  const reactionEmoji = resolveReactionEmoji(r);
                  const label = reactionLabel(r);
                  const usersOpen = openReactionUsers === r.emoji;
                  return (
                    <div key={r.emoji} className="reaction-item" data-reaction-key={r.emoji}>
                      <button
                        type="button"
                        className={`reaction-chip ${mine ? "mine" : ""}`}
                        onClick={() => handleReaction(r.emoji)}
                        disabled={!reactAllowed}
                        title={names}
                        aria-pressed={mine}
                        aria-label={`${label} ${r.count} — ${names}`}
                      >
                        {custom ? (
                          reactionEmoji ? (
                            <img
                              className="reaction-custom-img"
                              src={emojiUrlFor(reactionEmoji)}
                              alt={label}
                              draggable={false}
                              loading="lazy"
                            />
                          ) : (
                            <span className="reaction-missing" aria-hidden="true">
                              ?
                            </span>
                          )
                        ) : (
                          <span className="reaction-emoji">{r.emoji}</span>
                        )}
                        <span className="reaction-count">{r.count}</span>
                      </button>
                      <button
                        type="button"
                        className="reaction-users-btn"
                        aria-label={t("chat.reactionUsers", { count: r.count })}
                        title={t("chat.reactionUsers", { count: r.count })}
                        aria-expanded={usersOpen}
                        aria-haspopup="true"
                        onClick={() => setOpenReactionUsers((cur) => (cur === r.emoji ? null : r.emoji))}
                      >
                        <Users size={11} aria-hidden="true" />
                      </button>
                      {usersOpen && (
                        <div className="reaction-users-pop" role="group" aria-label={t("chat.reactionUsersList")}>
                          <div className="reaction-users-title">
                            <span>
                              {label} · {r.count}
                            </span>
                          </div>
                          <ul className="reaction-users-list">
                            {r.users.map((u) => (
                              <li key={u.id}>
                                <Avatar user={u} size={18} />
                                <span dir="auto">{u.display_name}</span>
                                {u.id === meId && <span className="reaction-users-you">{t("common.you")}</span>}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {msg.status === "pending" && (
              <div className="msg-status pending">
                <Clock3 size={13} />
                <span>{t("chat.pending")}</span>
              </div>
            )}
            {msg.status === "failed" && (
              <div className="msg-status failed" role="status">
                <AlertTriangle size={14} />
                <span>
                  {t("chat.failed")}
                  {msg.error ? `: ${describeSendError(msg.error, t)}` : ""}
                </span>
                <button type="button" className="msg-retry" onClick={() => retryMessage(msg.client_id)}>
                  <RotateCw size={13} />
                  {t("chat.retry")}
                </button>
              </div>
            )}

            {confirmDelete && (
              <div className="msg-confirm" role="alertdialog" aria-label={t("chat.delete")}>
                <span>
                  {isMe
                    ? t("chat.deleteOwnConfirm")
                    : t("chat.deleteOtherConfirm", { name: msg.user.display_name })}
                </span>
                <div className="msg-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setConfirmDelete(false)}
                    disabled={busyAction}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => void handleDelete()}
                    disabled={busyAction}
                  >
                    {busyAction ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                    {t("chat.deleteConfirmYes")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {!deleted && !pending && (
        <div className="msg-actions" role="toolbar" aria-label={t("chat.reactionsLabel")}>
          {reactAllowed && (
            <div className="msg-emoji-wrap" ref={pickerRef}>
              <button
                type="button"
                className="icon-btn msg-action-btn"
                title={t("chat.react")}
                aria-label={t("chat.react")}
                aria-haspopup="true"
                aria-expanded={pickerOpen}
                onClick={() => setPickerOpen((v) => !v)}
              >
                <SmilePlus size={16} />
              </button>
              {pickerOpen && (
                <div
                  className={`emoji-picker ${pickerDown ? "emoji-picker--down" : ""}`}
                  role="menu"
                  aria-label={t("chat.react")}
                >
                  {QUICK_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      role="menuitem"
                      className="emoji-pick"
                      onClick={() => handleReaction(emoji)}
                      aria-label={emoji}
                    >
                      {emoji}
                    </button>
                  ))}
                  {enabledCustomEmojis.length > 0 && (
                    <>
                      <div className="emoji-picker-sep" role="separator" />
                      {enabledCustomEmojis.map((ce) => (
                        <button
                          key={ce.id}
                          type="button"
                          role="menuitem"
                          className="emoji-pick emoji-pick-custom"
                          data-emoji-id={ce.id}
                          data-emoji-shortcode={ce.shortcode}
                          title={`:${ce.shortcode}: — ${ce.name}`}
                          aria-label={t("emoji.reactWith", { shortcode: ce.shortcode })}
                          onClick={() => handleReaction(`ce:${ce.id}`)}
                        >
                          <img src={emojiUrlFor(ce)} alt="" draggable={false} loading="lazy" />
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {!isBot && onReply && (
            <button
              type="button"
              className="icon-btn msg-action-btn"
              title={t("chat.reply")}
              aria-label={t("chat.reply")}
              onClick={() => onReply(msg)}
            >
              <Reply size={16} className="flip-rtl" />
            </button>
          )}
          {canEdit && onEdit && (
            <button
              type="button"
              className="icon-btn msg-action-btn"
              title={t("chat.edit")}
              aria-label={t("chat.edit")}
              onClick={() => onEdit(msg)}
            >
              <Pencil size={15} />
            </button>
          )}
          {canPin && (
            <button
              type="button"
              className="icon-btn msg-action-btn"
              title={msg.pinned_at ? t("chat.unpin") : t("chat.pin")}
              aria-label={msg.pinned_at ? t("chat.unpin") : t("chat.pin")}
              onClick={() => void handlePin()}
              disabled={busyAction}
            >
              {msg.pinned_at ? <PinOff size={15} /> : <Pin size={15} />}
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              className="icon-btn msg-action-btn danger"
              title={t("chat.delete")}
              aria-label={t("chat.delete")}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={15} />
            </button>
          )}
          {msg.content && (
            <button
              type="button"
              className="icon-btn msg-action-btn"
              title={copied ? t("common.copied") : t("common.copy")}
              aria-label={t("common.copy")}
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
