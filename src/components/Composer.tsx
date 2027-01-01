import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  FileText,
  Film,
  Image as ImageIcon,
  Lock,
  Paperclip,
  Pencil,
  Reply,
  Send,
  Smile,
  X,
} from "lucide-react";
import { fileUrlFor, useStore } from "../lib/store";
import { channelCan } from "../lib/permissions";
import { formatBytes, isImageAttachment } from "../lib/format";
import { LARGE_GIF_BYTES, isGifAttachment } from "../lib/gif";
import { insertAtCaret, toEditableEmojiText } from "../lib/emojiText";
import { useT, formatNumber } from "../i18n";
import { channelLabel } from "../lib/channelText";
import {
  applyMention,
  filterMentionCandidates,
  findMentionQuery,
  toEditableMentionText,
  type MentionQuery,
} from "../lib/mentions";
import type { Attachment, CustomEmoji, UiMessage, User } from "../lib/types";
import { Avatar } from "./Avatar";
import { EmojiPicker, type EmojiPickerTab, type GifSendSource } from "./EmojiPicker";
import { MentionText } from "./MentionText";

const EMPTY_ATT: never[] = [];
const EMPTY_UPLOADS: never[] = [];
/** Mirrors the server's `MAX_COMMAND_CHARS` limit for slash commands. */
const MAX_COMMAND_CHARS = 2200;

interface ComposerProps {
  channelId: string;
  replyTo?: UiMessage | null;
  onCancelReply?: () => void;
  editing?: UiMessage | null;
  onDoneEdit?: () => void;
}

function excerpt(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function Composer({ channelId, replyTo, onCancelReply, editing, onDoneEdit }: ComposerProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channel = useStore((s) => s.channels.find((c) => c.id === channelId));
  const me = useStore((s) => s.me);
  const online = useStore((s) => s.connection.status === "online");
  const maxBytes = useStore((s) => s.server?.max_upload_bytes ?? 100 * 1024 * 1024);
  const attachments = useStore((s) => s.pendingAttachments[channelId]) ?? EMPTY_ATT;
  const uploads = useStore((s) => s.uploads[channelId]) ?? EMPTY_UPLOADS;
  const startUploads = useStore((s) => s.startUploads);
  const removePendingAttachment = useStore((s) => s.removePendingAttachment);
  const clearPendingAttachments = useStore((s) => s.clearPendingAttachments);
  const dismissUpload = useStore((s) => s.dismissUpload);
  const sendMessage = useStore((s) => s.sendMessage);
  const editMessage = useStore((s) => s.editMessage);
  const sendMusicCommand = useStore((s) => s.sendMusicCommand);
  const pushToast = useStore((s) => s.pushToast);
  const users = useStore((s) => s.users);
  const emojis = useStore((s) => s.emojis);
  const mentionable = useStore((s) => s.mentionable);
  const sendTyping = useStore((s) => s.sendTyping);
  const stopTyping = useStore((s) => s.stopTyping);
  const composerInsert = useStore((s) => s.composerInsert);
  const clearComposerInsert = useStore((s) => s.clearComposerInsert);

  const [text, setText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [pickerTab, setPickerTab] = useState<EmojiPickerTab | null>(null);
  const [confirmLargeGif, setConfirmLargeGif] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const skipLargeGifConfirmRef = useRef(false);
  const wasEditing = useRef(false);
  const composingRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(null);
  const editInitialRef = useRef("");
  const mentionListId = `mention-menu-${channelId}`;

  const sendAllowed = channelCan(me, channel, "send_messages");
  const canUseMusic = channelCan(me, channel, "use_music");
  const isEditing = Boolean(editing);
  const channelName = channel ? channelLabel(channel, t) : "";
  const tooLong = text.length > 4000;
  const trimmed = text.trim();
  // Slash-prefixed drafts are Siow Music commands: they are sent over the
  // WebSocket as `music.command` and never published as ordinary chat.
  const isCommand = !isEditing && trimmed.startsWith("/");
  const commandTooLong = isCommand && trimmed.length > MAX_COMMAND_CHARS;
  const canSendCommand = isCommand && canUseMusic && !commandTooLong;
  const canSend = (trimmed.length > 0 || attachments.length > 0) && !tooLong && sendAllowed;
  const canSubmit = isEditing ? true : isCommand ? canSendCommand : canSend;
  const canSaveEdit = trimmed.length > 0 && !tooLong && !savingEdit && trimmed !== editInitialRef.current.trim();
  const uploading = uploads.some((u) => u.status === "uploading");
  const largePendingGif = attachments.some((a) => isGifAttachment(a) && a.size > LARGE_GIF_BYTES);
  const hasLimitedAttachment = attachments.some((a) => !isGifAttachment(a));
  const canSendGif = sendAllowed && !tooLong && attachments.length < 10 && !isCommand;

  // Close the Emoji & GIF Center when clicking outside the composer.
  useEffect(() => {
    if (!pickerTab) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setPickerTab(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [pickerTab]);

  useEffect(() => {
    if (!largePendingGif) setConfirmLargeGif(false);
  }, [largePendingGif]);

  // Authorized mention targets for this channel come from `hello.mentionable`.
  // An absent key (older server) falls back to all directory users; an empty
  // array means no member may be mentioned.
  const allowedMentionIds = useMemo(
    () => (Object.prototype.hasOwnProperty.call(mentionable, channelId) ? mentionable[channelId] : undefined),
    [mentionable, channelId]
  );
  const mentionCandidates = useMemo(() => {
    if (!mention || isCommand || !sendAllowed) return [];
    return filterMentionCandidates(users, mention.query, {
      myId: me?.id,
      allowedIds: allowedMentionIds,
      limit: 8,
    });
  }, [mention, isCommand, sendAllowed, users, me?.id, allowedMentionIds]);
  const mentionOpen = Boolean(mention && mentionCandidates.length > 0 && sendAllowed && !isCommand);
  const activeMentionIndex = mentionOpen ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0;

  // Entering edit mode pre-fills the textarea (structured mentions become
  // editable @username tokens); leaving it clears the draft.
  useEffect(() => {
    setPickerTab(null);
    if (editing) {
      wasEditing.current = true;
      const editable = toEditableEmojiText(toEditableMentionText(editing.content, users), emojis);
      editInitialRef.current = editable;
      setText(editable);
      setMention(null);
      requestAnimationFrame(() => {
        const ta = taRef.current;
        if (ta) {
          ta.focus();
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
        }
      });
    } else if (wasEditing.current) {
      wasEditing.current = false;
      editInitialRef.current = "";
      setText("");
      setMention(null);
      requestAnimationFrame(() => taRef.current?.focus());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.id]);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 168)}px`;
    if (pendingCaretRef.current !== null) {
      const caret = pendingCaretRef.current;
      pendingCaretRef.current = null;
      if (document.activeElement === ta) ta.setSelectionRange(caret, caret);
    }
  }, [text]);

  // Leaving/unmounting the composer (channel switch, sign-out) ends the lease.
  useEffect(() => {
    return () => {
      stopTyping(channelId);
    };
  }, [channelId, stopTyping]);

  // One-shot text insertion requested by a profile card action (for example
  // "Message" inserts a mention token into this channel's draft).
  useEffect(() => {
    if (!composerInsert || composerInsert.channelId !== channelId) return;
    if (isEditing) {
      clearComposerInsert();
      return;
    }
    const ins = composerInsert.text;
    setText((cur) => {
      if (!ins) return cur;
      const sep = cur.length > 0 && !/\s$/.test(cur) && !/^\s/.test(ins) ? " " : "";
      const next = cur + sep + ins;
      pendingCaretRef.current = next.length;
      return next;
    });
    setMention(null);
    setMentionIndex(0);
    setPickerTab(null);
    clearComposerInsert();
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    });
    // Only react to a fresh insertion request or channel change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerInsert, channelId, clearComposerInsert]);

  const updateMentionFromText = (value: string, caret: number) => {
    if (composingRef.current) return;
    if (!isEditing && value.trim().startsWith("/")) {
      setMention(null);
      return;
    }
    const q = findMentionQuery(value, caret);
    setMention(q);
    setMentionIndex(0);
  };

  const onTextChange = (value: string, caret: number) => {
    setText(value);
    if (!composingRef.current) updateMentionFromText(value, caret);
    if (!isEditing && sendAllowed) {
      const hasDraft = value.trim().length > 0 && !value.trim().startsWith("/");
      if (hasDraft) sendTyping(channelId);
      else stopTyping(channelId);
    }
  };

  const pickMention = (user: User) => {
    if (!mention) return;
    const result = applyMention(text, mention, user);
    pendingCaretRef.current = result.caret;
    // Focus before the state update so the layout effect applies the caret once.
    // A deferred rAF caret would overwrite characters typed immediately after
    // accepting a mention with Enter/Tab/click.
    taRef.current?.focus();
    setText(result.text);
    setMention(null);
    setMentionIndex(0);
    if (!isEditing && sendAllowed && result.text.trim()) sendTyping(channelId);
  };

  const clearTypingLease = () => {
    stopTyping(channelId);
  };

  const insertEmojiText = (snippet: string) => {
    const ta = taRef.current;
    const start = ta?.selectionStart ?? text.length;
    const end = ta?.selectionEnd ?? start;
    const res = insertAtCaret(text, start, end, snippet);
    pendingCaretRef.current = res.caret;
    setText(res.text);
    if (!composingRef.current) updateMentionFromText(res.text, res.caret);
    setConfirmLargeGif(false);
    if (!isEditing && sendAllowed && res.text.trim() && !res.text.trim().startsWith("/")) {
      sendTyping(channelId);
    }
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(res.caret, res.caret);
    });
  };

  const pickUnicodeEmoji = (emoji: string) => {
    insertEmojiText(emoji);
  };

  const pickCustomEmoji = (emoji: CustomEmoji) => {
    // Always consult the live library so a just-disabled/deleted emoji cannot
    // be inserted from a stale picker view.
    const live = useStore.getState().emojis.find((e) => e.id === emoji.id);
    if (!live || !live.enabled) {
      pushToast("error", t("emoji.unavailableTitle"));
      return;
    }
    insertEmojiText(`:${live.shortcode}:`);
  };

  const sendGifAttachment = (att: Attachment, _source: GifSendSource) => {
    if (!sendAllowed || isCommand || isEditing) return;
    if (text.length > 4000 || attachments.length >= 10) {
      pushToast("error", t(text.length > 4000 ? "chat.tooLong" : "chat.tooMany"));
      return;
    }
    clearTypingLease();
    setMention(null);
    sendMessage(channelId, text, [...attachments, att], replyTo?.id ?? null);
    setText("");
    clearPendingAttachments(channelId);
    onCancelReply?.();
    setPickerTab(null);
    setConfirmLargeGif(false);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const doSend = () => {
    if (isEditing) {
      void doSaveEdit();
      return;
    }
    if (isCommand) {
      clearTypingLease();
      setMention(null);
      setPickerTab(null);
      if (!canSendCommand) return;
      if (!sendMusicCommand(channelId, trimmed)) {
        pushToast("error", t("music.err.offline"));
        return;
      }
      setText("");
      onCancelReply?.();
      requestAnimationFrame(() => taRef.current?.focus());
      return;
    }
    if (!canSend || !sendAllowed) return;
    if (largePendingGif && !confirmLargeGif && !skipLargeGifConfirmRef.current) {
      setConfirmLargeGif(true);
      return;
    }
    skipLargeGifConfirmRef.current = false;
    setConfirmLargeGif(false);
    clearTypingLease();
    setMention(null);
    setPickerTab(null);
    sendMessage(channelId, text, attachments, replyTo?.id ?? null);
    setText("");
    clearPendingAttachments(channelId);
    onCancelReply?.();
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const doSaveEdit = async () => {
    if (!editing || !canSaveEdit) return;
    setSavingEdit(true);
    try {
      const ok = await editMessage(editing.id, text.trim());
      if (ok) {
        setText("");
        setMention(null);
        wasEditing.current = false;
        editInitialRef.current = "";
        onDoneEdit?.();
        requestAnimationFrame(() => taRef.current?.focus());
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const cancelEdit = () => {
    if (savingEdit) return;
    setText("");
    setMention(null);
    wasEditing.current = false;
    editInitialRef.current = "";
    onDoneEdit?.();
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const onPickFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    startUploads(channelId, Array.from(files));
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (isEditing) return;
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      onPickFiles(files);
    }
  };

  if (!sendAllowed && !canUseMusic && !isEditing) {
    return (
      <div className="composer composer-readonly" role="note">
        <div className="composer-readonly-inner">
          <Lock size={18} aria-hidden="true" />
          <div>
            <strong>{t("chat.noPermissionSendTitle")}</strong>
            <span>{t("chat.noPermissionSend")}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className={`composer ${isEditing ? "composer-editing" : ""}`}>
      {pickerTab && (
        <EmojiPicker
          tab={pickerTab}
          onTabChange={setPickerTab}
          onClose={() => {
            setPickerTab(null);
            requestAnimationFrame(() => taRef.current?.focus());
          }}
          onPickUnicode={pickUnicodeEmoji}
          onPickCustom={pickCustomEmoji}
          onSendGif={sendGifAttachment}
          canSend={isEditing ? false : canSendGif}
        />
      )}
      {isEditing && editing && (
        <div className="composer-banner edit">
          <Pencil size={15} aria-hidden="true" />
          <div className="composer-banner-text">
            <strong>{t("chat.edit")}</strong>
            <MentionText as="span" interactive={false} className="composer-banner-inline" content={editing.content} />
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={cancelEdit}
            title={t("chat.cancelEdit")}
            aria-label={t("chat.cancelEdit")}
            disabled={savingEdit}
          >
            <X size={16} />
          </button>
        </div>
      )}
      {!isEditing && replyTo && (
        <div className="composer-banner reply">
          <Reply size={15} className="flip-rtl" aria-hidden="true" />
          <div className="composer-banner-text">
            <strong>{t("chat.replyingTo", { name: replyTo.user.display_name })}</strong>
            {replyTo.deleted_at ? (
              <span>{t("chat.replyDeleted")}</span>
            ) : replyTo.content ? (
              <MentionText as="span" interactive={false} className="composer-banner-inline" content={replyTo.content} />
            ) : (replyTo.attachments?.length ?? 0) > 0 ? (
              <span>
                {(replyTo.attachments ?? []).some((a) => isGifAttachment(a))
                  ? t("gif.replyPreview")
                  : t("chat.attachmentCount", { count: formatNumber(replyTo.attachments!.length, lang) })}
              </span>
            ) : (
              <span>{t("chat.replyUnavailable")}</span>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onCancelReply}
            title={t("chat.cancelReply")}
            aria-label={t("chat.cancelReply")}
          >
            <X size={16} />
          </button>
        </div>
      )}

      {!isEditing && !isCommand && largePendingGif && confirmLargeGif && (
        <div className="composer-banner gif-confirm" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <div className="composer-banner-text">
            <strong>{t("gif.largePendingTitle")}</strong>
            <span>{t("gif.largePendingBody")}</span>
          </div>
          <div className="composer-banner-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                skipLargeGifConfirmRef.current = true;
                doSend();
              }}
            >
              {t("gif.confirmSend")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setConfirmLargeGif(false)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}
      {!isEditing && isCommand && (
        <div className={`composer-banner command ${commandTooLong ? "is-error" : ""}`} role="status">
          <Bot size={15} aria-hidden="true" />
          <div className="composer-banner-text">
            <strong>{t("music.cmd.bannerTitle")}</strong>
            <span> — {commandTooLong ? t("music.cmd.tooLong") : t("music.cmd.bannerBody")}</span>
          </div>
        </div>
      )}
      {!isEditing && !sendAllowed && canUseMusic && !isCommand && (
        <div className="composer-banner command" role="note">
          <Bot size={15} aria-hidden="true" />
          <div className="composer-banner-text">{t("music.cmd.onlyCommands")}</div>
        </div>
      )}

      {!isEditing && !isCommand && (attachments.length > 0 || uploads.length > 0) && (
        <div className="composer-attachments">
          {attachments.map((att) => {
            const isImg = isImageAttachment(att.mime, att.filename);
            return (
              <div key={att.id} className="att-chip" title={`${att.filename} — ${formatBytes(att.size, lang)}`}>
                <div className="att-chip-thumb">
                  {isImg ? (
                    <img src={fileUrlFor(att)} alt={att.filename} loading="lazy" />
                  ) : (
                    <FileText size={20} />
                  )}
                </div>
                <div className="att-chip-info">
                  <div className="att-chip-name ltr" dir="ltr">
                    {att.filename}
                  </div>
                  <div className="att-chip-size">{formatBytes(att.size, lang)}</div>
                </div>
                <button
                  type="button"
                  className="att-chip-remove"
                  onClick={() => removePendingAttachment(channelId, att.id)}
                  title={t("chat.removeAttachment")}
                  aria-label={t("chat.removeAttachment")}
                >
                  <X size={14} />
                </button>
              </div>
            );
          })}
          {uploads.map((u) => {
            const pct = u.size > 0 ? Math.min(100, Math.round((u.loaded / u.size) * 100)) : u.status === "done" ? 100 : 0;
            return (
              <div key={u.id} className={`att-chip upload ${u.status === "error" ? "upload-error" : ""}`}>
                <div className="att-chip-thumb">
                  {u.status === "error" ? <AlertTriangle size={20} /> : <ImageIcon size={20} />}
                </div>
                <div className="att-chip-info">
                  <div className="att-chip-name ltr" dir="ltr">
                    {u.name}
                  </div>
                  {u.status === "error" ? (
                    <div className="att-chip-err">{u.error}</div>
                  ) : (
                    <>
                      <div className="upload-bar">
                        <div className="upload-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="att-chip-size">
                        {t("chat.uploadingShort")} {formatNumber(pct, lang)}٪ ·{" "}
                        <span dir="ltr">
                          {formatBytes(u.loaded, lang)} / {formatBytes(u.size, lang)}
                        </span>
                      </div>
                    </>
                  )}
                </div>
                {u.status === "error" && (
                  <button
                    type="button"
                    className="att-chip-remove"
                    onClick={() => dismissUpload(channelId, u.id)}
                    aria-label={t("common.remove")}
                    title={t("common.remove")}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {mentionOpen && (
        <div className="mention-menu" id={mentionListId} role="listbox" aria-label={t("mention.menuLabel")}>
          {mentionCandidates.map((user, index) => {
            const roleName = user.role_name || "";
            const roleColor = /^#[0-9a-fA-F]{3,8}$/.test(user.role_color ?? "") ? user.role_color! : "";
            return (
              <div
                key={user.id}
                id={`${mentionListId}-opt-${index}`}
                role="option"
                aria-selected={index === activeMentionIndex}
                className={`mention-option ${index === activeMentionIndex ? "is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setMentionIndex(index)}
                onClick={() => pickMention(user)}
              >
                <Avatar user={user} size={28} online={user.online} />
                <div className="mention-option-text">
                  <span className="mention-option-display" dir="auto">
                    {user.display_name}
                  </span>
                  <span className="mention-option-username ltr" dir="ltr">
                    @{user.username}
                  </span>
                </div>
                {roleName && (
                  <span
                    className="mention-role-badge"
                    style={roleColor ? { color: roleColor, borderColor: roleColor } : undefined}
                  >
                    {roleName}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="composer-box">
        {!isEditing && (
          <>
            <input
              ref={fileRef}
              type="file"
              multiple
              className="visually-hidden"
              onChange={(e) => {
                onPickFiles(e.target.files);
                e.target.value = "";
              }}
              tabIndex={-1}
            />
            {!isCommand && (
              <button
                type="button"
                className="icon-btn composer-attach"
                onClick={() => fileRef.current?.click()}
                title={t("chat.attach")}
                aria-label={t("chat.attach")}
              >
                <Paperclip size={20} />
              </button>
            )}
          </>
        )}
        {sendAllowed && !isCommand && (
          <button
            type="button"
            className={`icon-btn composer-attach composer-emoji-btn ${
              pickerTab === "emoji" || pickerTab === "server" ? "active" : ""
            }`}
            onClick={() => setPickerTab((cur) => (cur === "emoji" || cur === "server" ? null : "emoji"))}
            title={t("emoji.openPicker")}
            aria-label={t("emoji.openPicker")}
            aria-haspopup="dialog"
            aria-expanded={pickerTab === "emoji" || pickerTab === "server"}
          >
            <Smile size={20} />
          </button>
        )}
        {!isEditing && sendAllowed && !isCommand && (
          <button
            type="button"
            className={`icon-btn composer-attach composer-gif-btn ${pickerTab === "gif" ? "active" : ""}`}
            onClick={() => setPickerTab((cur) => (cur === "gif" ? null : "gif"))}
            title={t("gif.openPicker")}
            aria-label={t("gif.openPicker")}
            aria-haspopup="dialog"
            aria-expanded={pickerTab === "gif"}
          >
            <Film size={20} />
          </button>
        )}
        <textarea
          ref={taRef}
          className="composer-input"
          rows={1}
          value={text}
          onChange={(e) => onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onCompositionStart={() => {
            composingRef.current = true;
            setMention(null);
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const el = e.currentTarget;
            updateMentionFromText(el.value, el.selectionStart ?? el.value.length);
          }}
          onPaste={onPaste}
          onBlur={() => {
            stopTyping(channelId);
            setMention(null);
          }}
          onClick={(e) => {
            const el = e.currentTarget;
            updateMentionFromText(el.value, el.selectionStart ?? el.value.length);
          }}
          onKeyUp={(e) => {
            if (composingRef.current) return;
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
              const el = e.currentTarget;
              updateMentionFromText(el.value, el.selectionStart ?? el.value.length);
            }
          }}
          onKeyDown={(e) => {
            const composing = composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
            if (pickerTab && e.key === "Escape" && !composing) {
              e.preventDefault();
              e.stopPropagation();
              setPickerTab(null);
              return;
            }
            if (mentionOpen && !composing) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((activeMentionIndex + 1) % mentionCandidates.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex((activeMentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                const chosen = mentionCandidates[activeMentionIndex];
                if (chosen) pickMention(chosen);
                return;
              }
            }
            if (e.key === "Escape" && mention) {
              e.preventDefault();
              e.stopPropagation();
              setMention(null);
              setMentionIndex(0);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !composing) {
              e.preventDefault();
              doSend();
            } else if (e.key === "Escape" && !composing) {
              if (isEditing) cancelEdit();
              else if (replyTo) onCancelReply?.();
            }
          }}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={mentionOpen}
          aria-controls={mentionOpen ? mentionListId : undefined}
          aria-activedescendant={mentionOpen ? `${mentionListId}-opt-${activeMentionIndex}` : undefined}
          dir={isCommand ? "ltr" : undefined}
          placeholder={
            isEditing
              ? t("chat.editPlaceholder")
              : !sendAllowed
                ? t("music.cmd.placeholder")
                : online
                  ? t("chat.placeholder", { name: channelName })
                  : t("chat.offlinePlaceholder")
          }
          aria-label={isEditing ? t("chat.editPlaceholder") : t("chat.placeholder", { name: channelName })}
          maxLength={4200}
        />
        {isEditing ? (
          <div className="composer-edit-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={cancelEdit}
              disabled={savingEdit}
              title={t("chat.cancelEdit")}
            >
              {t("chat.cancelEdit")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void doSaveEdit()}
              disabled={!canSaveEdit}
              title={t("chat.saveEdit")}
            >
              <Check size={16} />
              {t("chat.saveEdit")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`btn btn-primary composer-send ${isCommand ? "is-command" : ""}`}
            onClick={doSend}
            disabled={!canSubmit}
            title={isCommand ? t("music.cmd.send") : t("chat.send")}
            aria-label={isCommand ? t("music.cmd.send") : t("chat.send")}
          >
            {isCommand ? <Bot size={18} /> : <Send size={18} className="flip-rtl" />}
          </button>
        )}
      </div>
      <div className="composer-meta">
        {isCommand && trimmed.length > 1800 && (
          <span className={commandTooLong ? "over" : ""} dir="ltr">
            {formatNumber(trimmed.length, lang)} / {formatNumber(MAX_COMMAND_CHARS, lang)}
          </span>
        )}
        {!isEditing && !isCommand && text.length > 3600 && (
          <span className={tooLong ? "over" : ""} dir="ltr">
            {formatNumber(text.length, lang)} / {formatNumber(4000, lang)}
          </span>
        )}
        {!isEditing && (uploading || !online) && (
          <span>
            {uploading ? t("chat.uploadingShort") : ""}
            {uploading && !online ? " · " : ""}
            {!online ? t("main.offlineBanner") : ""}
          </span>
        )}
        {!isEditing && online && maxBytes > 0 && hasLimitedAttachment && (
          <span className="composer-limit">{formatBytes(maxBytes, lang)}</span>
        )}
      </div>
    </div>
  );
}
