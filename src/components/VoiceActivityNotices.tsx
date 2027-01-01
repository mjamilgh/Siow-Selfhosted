import { useStore } from "../lib/store";
import { channelLabel } from "../lib/channelText";
import type { VoiceNotice } from "../lib/types";
import { useT, type TFn } from "../i18n";

function noticeText(notice: VoiceNotice, channelName: string, t: TFn): string {
  const name = (notice.user.display_name || notice.user.username || "").trim();
  return t(`voice.notice.${notice.action}`, { name, channel: channelName });
}

/**
 * Localized transient voice activity notices. Purely local UI derived from
 * viewer-scoped `voice.activity` events; nothing here is persisted or replayed
 * from a `hello` snapshot.
 */
export function VoiceActivityNotices({
  channelId,
  compact = false,
}: {
  channelId: string;
  compact?: boolean;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channel = useStore((s) => s.channels.find((c) => c.id === channelId));
  const notices = useStore((s) => s.voiceNotices[channelId]);
  const list = notices ?? [];
  if (list.length === 0) return null;
  const channelName = channel ? channelLabel(channel, t) : "";
  const shown = compact ? list.slice(-1) : list;
  return (
    <div
      className={`voice-notices ${compact ? "is-compact" : ""}`}
      role="status"
      aria-live="polite"
      aria-label={t("voice.activityLabel")}
      data-testid="voice-notices"
    >
      {shown.map((n) => (
        <div
          key={n.id}
          className={`voice-notice ${n.self ? "is-self" : ""} action-${n.action}`}
          data-action={n.action}
        >
          <span className="voice-notice-dot" aria-hidden="true" />
          <span className="voice-notice-text" dir="auto">
            {noticeText(n, channelName, t)}
          </span>
        </div>
      ))}
    </div>
  );
}
