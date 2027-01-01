import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Hash, Inbox, Loader2, RefreshCw, Volume2 } from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { formatDateTimeWithYear } from "../lib/format";
import { Avatar } from "./Avatar";
import { MentionText } from "./MentionText";
import { Modal } from "./Modal";

/**
 * Server-wide unread and mention overview. Every row jumps straight to the
 * relevant message (latest mention or first unread) in its channel.
 */
export function InboxModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const inbox = useStore((s) => s.inbox);
  const unreadInfo = useStore((s) => s.unreadInfo);
  const channels = useStore((s) => s.channels);
  const refreshInbox = useStore((s) => s.refreshInbox);
  const jumpToMessage = useStore((s) => s.jumpToMessage);
  const pushToast = useStore((s) => s.pushToast);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jumping, setJumping] = useState<string | null>(null);

  // Any unread, mention or read-state change while the dialog is open refreshes
  // the list, so it stays accurate across this user's active sessions.
  const signature = useMemo(
    () =>
      Object.values(unreadInfo)
        .map((u) => `${u.channel_id}:${u.unread}:${u.mentions}:${u.first_unread_id ?? 0}:${u.latest_mention_id ?? 0}`)
        .sort()
        .join("|"),
    [unreadInfo]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await refreshInbox();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t("common.error"));
    } finally {
      setLoading(false);
    }
  }, [refreshInbox, t]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load, signature]);

  const visibleIds = useMemo(() => new Set(channels.map((c) => c.id)), [channels]);
  const rows = useMemo(() => inbox.filter((item) => visibleIds.has(item.channel_id)), [inbox, visibleIds]);

  const jump = async (channelId: string, messageId: number) => {
    setJumping(`${channelId}:${messageId}`);
    try {
      onClose();
      await jumpToMessage(channelId, messageId);
    } catch (e) {
      pushToast("error", e instanceof Error && e.message ? e.message : t("common.error"));
    } finally {
      setJumping(null);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("inbox.title")}
      icon={<Inbox size={20} aria-hidden="true" />}
      size="md"
      headerExtra={
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          disabled={loading}
          title={t("common.refresh")}
          aria-label={t("common.refresh")}
        >
          <RefreshCw size={16} className={loading ? "spin" : ""} />
        </button>
      }
    >
      <p className="field-hint inbox-hint">{t("inbox.hint")}</p>
      <div className="inbox-body" aria-live="polite">
        {loading && rows.length === 0 && (
          <div className="side-panel-state" role="status">
            <Loader2 size={20} className="spin" aria-hidden="true" />
            <span>{t("admin.loading")}</span>
          </div>
        )}
        {!loading && error && (
          <div className="side-panel-state error" role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <span>{t("admin.failed", { error })}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
              <RefreshCw size={14} aria-hidden="true" />
              {t("common.retry")}
            </button>
          </div>
        )}
        {!loading && !error && rows.length === 0 && <div className="side-panel-empty">{t("inbox.empty")}</div>}
        {!error && rows.length > 0 && (
          <ul className="inbox-list">
            {rows.map((item) => {
              const mentionTarget = item.latest_mention_id;
              const unreadTarget = item.first_unread_id;
              return (
                <li key={item.channel_id} className="inbox-item">
                  <div className="inbox-item-head">
                    <span className="inbox-item-channel">
                      {item.channel_kind === "voice" ? (
                        <Volume2 size={15} aria-hidden="true" />
                      ) : (
                        <Hash size={15} aria-hidden="true" />
                      )}
                      <span className="inbox-item-name">{item.channel_name}</span>
                    </span>
                    <span className="inbox-item-badges">
                      {item.mentions > 0 && (
                        <span
                          className="mention-badge"
                          title={t("main.unreadMentions", { count: formatNumber(item.mentions, lang) })}
                        >
                          @{formatNumber(item.mentions, lang)}
                        </span>
                      )}
                      {item.unread > 0 && (
                        <span
                          className="unread-badge"
                          title={t("inbox.unreadCount", { count: formatNumber(item.unread, lang) })}
                        >
                          {formatNumber(item.unread, lang)}
                        </span>
                      )}
                    </span>
                  </div>
                  {item.latest_mention_content && (
                    <div className="inbox-mention">
                      <div className="inbox-mention-head">
                        {item.latest_mention_user && <Avatar user={item.latest_mention_user} size={20} />}
                        <span className="inbox-mention-author">{item.latest_mention_user?.display_name ?? ""}</span>
                        {item.latest_mention_at && (
                          <span className="inbox-mention-time ltr" dir="ltr">
                            {formatDateTimeWithYear(item.latest_mention_at, lang)}
                          </span>
                        )}
                      </div>
                      <MentionText
                        as="div"
                        className="inbox-mention-text"
                        content={item.latest_mention_content}
                      />
                    </div>
                  )}
                  <div className="inbox-item-actions">
                    {mentionTarget != null && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={jumping !== null}
                        onClick={() => void jump(item.channel_id, mentionTarget)}
                      >
                        {t("inbox.jumpMention")}
                      </button>
                    )}
                    {unreadTarget != null && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={jumping !== null}
                        onClick={() => void jump(item.channel_id, unreadTarget)}
                      >
                        {t("inbox.jumpUnread")}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
