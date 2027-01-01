import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  FileText,
  Film,
  Image as ImageIcon,
  Lock,
  Paperclip,
  Send,
  Smile,
  X,
} from "lucide-react";
import { fileUrlFor, useStore } from "../lib/store";
import { formatBytes, isImageAttachment } from "../lib/format";
import { isGifAttachment } from "../lib/gif";
import { insertAtCaret } from "../lib/emojiText";
import { useT, formatNumber } from "../i18n";
import type { Attachment, CustomEmoji, DmConversation } from "../lib/types";
import { EmojiPicker, type EmojiPickerTab, type GifSendSource } from "./EmojiPicker";

const EMPTY_ATT: never[] = [];
const EMPTY_UPLOADS: never[] = [];

/** Draft upload bucket for a DM conversation; keeps DM drafts separate from channels. */
export function dmDraftKey(conversationId: string): string {
  return `dm:${conversationId}`;
}

interface DmComposerProps {
  conversation: DmConversation;
}

/**
 * Direct-message composer. Reuses the channel composer's upload pipeline,
 * emoji/GIF picker, and typing lease while targeting a private conversation.
 */
export function DmComposer({ conversation }: DmComposerProps) {
  const conversationId = conversation.id;
  const draftKey = dmDraftKey(conversationId);
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const online = useStore((s) => s.connection.status === "online");
  const maxBytes = useStore((s) => s.server?.max_upload_bytes ?? 100 * 1024 * 1024);
  const attachments = useStore((s) => s.pendingAttachments[draftKey]) ?? EMPTY_ATT;
  const uploads = useStore((s) => s.uploads[draftKey]) ?? EMPTY_UPLOADS;
  const startUploads = useStore((s) => s.startUploads);
  const removePendingAttachment = useStore((s) => s.removePendingAttachment);
  const clearPendingAttachments = useStore((s) => s.clearPendingAttachments);
  const dismissUpload = useStore((s) => s.dismissUpload);
  const sendDmMessage = useStore((s) => s.sendDmMessage);
  const sendDmTyping = useStore((s) => s.sendDmTyping);
  const stopDmTyping = useStore((s) => s.stopDmTyping);
  const pushToast = useStore((s) => s.pushToast);
  const blockedMe = useStore((s) => s.friends.blocked.some((b) => b.user.id === conversation.peer.id));

  const [text, setText] = useState("");
  const [pickerTab, setPickerTab] = useState<EmojiPickerTab | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(null);
  const sendAllowed = conversation.can_send;
  const tooLong = text.length > 4000;
  const trimmed = text.trim();
  const uploading = uploads.some((u) => u.status === "uploading");
  const hasLimitedAttachment = attachments.some((a) => !isGifAttachment(a));
  const canSend = (trimmed.length > 0 || attachments.length > 0) && !tooLong && sendAllowed && !uploading;
  const canSendGif = sendAllowed && !tooLong && attachments.length < 10;

  // Close the picker when clicking elsewhere in the composer.
  useEffect(() => {
    if (!pickerTab) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setPickerTab(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [pickerTab]);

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

  // Switching conversations or unmounting ends the typing lease and closes the picker.
  useEffect(() => {
    return () => {
      stopDmTyping(conversationId);
    };
  }, [conversationId, stopDmTyping]);

  // Refresh the typing lease while a draft is present so it never lapses mid-typing.
  useEffect(() => {
    if (!sendAllowed || !trimmed) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && trimmed) sendDmTyping(conversationId);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [conversationId, sendAllowed, trimmed, sendDmTyping]);

  const onTextChange = (value: string) => {
    setText(value);
    if (!sendAllowed) return;
    if (value.trim().length > 0) sendDmTyping(conversationId);
    else stopDmTyping(conversationId);
  };

  const clearTypingLease = () => {
    stopDmTyping(conversationId);
  };

  const insertEmojiText = (snippet: string) => {
    const ta = taRef.current;
    const start = ta?.selectionStart ?? text.length;
    const end = ta?.selectionEnd ?? start;
    const res = insertAtCaret(text, start, end, snippet);
    pendingCaretRef.current = res.caret;
    setText(res.text);
    if (sendAllowed && res.text.trim()) sendDmTyping(conversationId);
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
    const live = useStore.getState().emojis.find((e) => e.id === emoji.id);
    if (!live || !live.enabled) {
      pushToast("error", t("emoji.unavailableTitle"));
      return;
    }
    insertEmojiText(`:${live.shortcode}:`);
  };

  const sendGifAttachment = (att: Attachment, _source: GifSendSource) => {
    if (!sendAllowed) return;
    if (text.length > 4000 || attachments.length >= 10) {
      pushToast("error", t(text.length > 4000 ? "chat.tooLong" : "chat.tooMany"));
      return;
    }
    clearTypingLease();
    sendDmMessage(conversationId, text, [...attachments, att]);
    setText("");
    clearPendingAttachments(draftKey);
    setPickerTab(null);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const doSend = () => {
    if (!canSend) return;
    clearTypingLease();
    setPickerTab(null);
    sendDmMessage(conversationId, text, attachments);
    setText("");
    clearPendingAttachments(draftKey);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const onPickFiles = (files: FileList | null) => {
    if (!files || files.length === 0 || !sendAllowed) return;
    startUploads(draftKey, Array.from(files));
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0 && sendAllowed) {
      e.preventDefault();
      onPickFiles(files);
    }
  };

  if (!sendAllowed) {
    return (
      <div className="composer composer-readonly dm-composer-readonly" role="note" data-testid="dm-composer-readonly">
        <div className="composer-readonly-inner">
          <Lock size={18} aria-hidden="true" />
          <div>
            <strong>{t("dm.cannotSendTitle")}</strong>
            <span>{blockedMe ? t("dm.cannotSendBlocked") : t("dm.cannotSendNotFriends")}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="composer dm-composer">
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
          canSend={canSendGif}
        />
      )}

      {(attachments.length > 0 || uploads.length > 0) && (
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
                  onClick={() => removePendingAttachment(draftKey, att.id)}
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
                    onClick={() => dismissUpload(draftKey, u.id)}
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

      <div className="composer-box">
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
        <button
          type="button"
          className="icon-btn composer-attach"
          onClick={() => fileRef.current?.click()}
          title={t("chat.attach")}
          aria-label={t("chat.attach")}
        >
          <Paperclip size={20} />
        </button>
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
        <textarea
          ref={taRef}
          className="composer-input"
          rows={1}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onPaste={onPaste}
          onBlur={() => {
            stopDmTyping(conversationId);
          }}
          onKeyDown={(e) => {
            const composing = composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
            if (pickerTab && e.key === "Escape" && !composing) {
              e.preventDefault();
              e.stopPropagation();
              setPickerTab(null);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !composing) {
              e.preventDefault();
              doSend();
            }
          }}
          placeholder={online ? t("dm.placeholder", { name: conversation.peer.display_name }) : t("chat.offlinePlaceholder")}
          aria-label={t("dm.placeholder", { name: conversation.peer.display_name })}
          maxLength={4200}
          data-testid="dm-composer-input"
        />
        <button
          type="button"
          className="btn btn-primary composer-send"
          onClick={doSend}
          disabled={!canSend}
          title={t("dm.send")}
          aria-label={t("dm.send")}
          data-testid="dm-send-btn"
        >
          <Send size={18} className="flip-rtl" />
        </button>
      </div>
      <div className="composer-meta">
        {text.length > 3600 && (
          <span className={tooLong ? "over" : ""} dir="ltr">
            {formatNumber(text.length, lang)} / {formatNumber(4000, lang)}
          </span>
        )}
        {(uploading || !online) && (
          <span>
            {uploading ? t("chat.uploadingShort") : ""}
            {uploading && !online ? " · " : ""}
            {!online ? t("main.offlineBanner") : ""}
          </span>
        )}
        {online && maxBytes > 0 && hasLimitedAttachment && (
          <span className="composer-limit">{formatBytes(maxBytes, lang)}</span>
        )}
      </div>
    </div>
  );
}
