import { AlertTriangle, Headphones, Mic, MicOff, MonitorUp, PhoneOff, Volume2, VolumeX } from "lucide-react";
import { useStore } from "../lib/store";
import { voiceEngine } from "../lib/voice";
import { useT, formatNumber } from "../i18n";
import { Avatar } from "./Avatar";
import { MUSIC_BOT_ID } from "../lib/types";
import { channelLabel } from "../lib/channelText";
import { VoiceActivityNotices } from "./VoiceActivityNotices";
import { describeShareError, describeVoiceError } from "./voiceText";

export function VoicePanel() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const voice = useStore((s) => s.voice);
  const channels = useStore((s) => s.channels);
  const me = useStore((s) => s.me);
  const selectChannel = useStore((s) => s.selectChannel);
  const openProfile = useStore((s) => s.openProfile);
  const users = useStore((s) => s.users);

  if (!voice.joined && !voice.joining) return null;

  // While joining/switching, prefer the channel we are connecting to so the
  // panel never shows the previous room during the short switch window.
  const channelId = voice.joining
    ? voice.desiredChannelId ?? voice.roomChannelId
    : voice.roomChannelId ?? voice.desiredChannelId;
  const channel = channels.find((c) => c.id === channelId);
  const channelName = channel ? channelLabel(channel, t) : "";

  const myId = me?.id ?? "";
  const peers = voice.members.filter((m) => m.user.id !== myId);
  const someoneElseSharing = Boolean(voice.sharerUserId && voice.sharerUserId !== myId);
  const localErr = describeVoiceError(voice.localError, t);
  const shareErr = describeShareError(voice.shareError, t);
  const anyPeerError = Object.keys(voice.peerErrors).length > 0;

  const goToRoom = () => {
    if (channelId) selectChannel(channelId);
  };

  return (
    <div className={`voice-panel ${voice.joined ? "is-connected" : "is-joining"}`} aria-label={t("voice.connected")}>
      <button type="button" className="voice-panel-head" onClick={goToRoom} title={channelName}>
        <span className="voice-panel-icon">
          {voice.joining ? <span className="spinner-sm" /> : <Volume2 size={16} />}
        </span>
        <span className="voice-panel-title">
          <strong>{voice.joining ? t("voice.joining") : t("voice.connected")}</strong>
          <small>{channelName}</small>
        </span>
        {voice.joined && <span className="voice-panel-signal" aria-hidden="true" />}
      </button>

      {voice.joined && (
        <div className="voice-panel-members">
          {voice.members.map((m) => {
            const speaking = Boolean(voice.speaking[m.user.id]);
            const peerErr = voice.peerErrors[m.user.id];
            const isBot = m.user.id === MUSIC_BOT_ID;
            const dirUser = users.find((u) => u.id === m.user.id);
            const avatarEl = (
              <Avatar
                user={m.user}
                size={24}
                speaking={speaking}
                muted={m.muted}
                title={m.user.display_name}
                presence={dirUser?.presence}
              />
            );
            return (
              <div key={m.user.id} className={`voice-panel-member ${speaking ? "speaking" : ""}`}>
                {isBot ? (
                  avatarEl
                ) : (
                  <button
                    type="button"
                    className="voice-panel-avatar-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      openProfile(m.user.id, e.currentTarget);
                    }}
                    title={t("profile.viewProfile")}
                    aria-label={`${t("profile.viewProfile")}: ${m.user.display_name}`}
                  >
                    {avatarEl}
                  </button>
                )}
                {isBot ? (
                  <span className="voice-panel-member-name">{m.user.display_name}</span>
                ) : (
                  <button
                    type="button"
                    className="voice-panel-member-name voice-panel-name-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      openProfile(m.user.id, e.currentTarget);
                    }}
                  >
                    {m.user.display_name}
                  </button>
                )}
                {peerErr && (
                  <span className="badge-icon danger" title={t("voice.peerFailedShort", { name: m.user.display_name })}>
                    <AlertTriangle size={13} />
                  </span>
                )}
                {m.sharing && (
                  <span className="badge-icon accent" title={t("voice.sharing")}>
                    <MonitorUp size={13} />
                  </span>
                )}
                {m.muted && (
                  <span className="badge-icon muted" title={t("voice.mutedBadge")}>
                    <MicOff size={13} />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {voice.joined && channelId && <VoiceActivityNotices channelId={channelId} compact />}

      {voice.joined && peers.length > 0 && anyPeerError && (
        <div className="voice-panel-status has-error">
          {t("voice.peerFailedShort", { name: peers.find((m) => voice.peerErrors[m.user.id])?.user.display_name ?? "" })}
        </div>
      )}

      {localErr && (
        <div className="voice-panel-error">
          <AlertTriangle size={13} />
          <span>{localErr}</span>
        </div>
      )}
      {shareErr && (
        <div className="voice-panel-error">
          <AlertTriangle size={13} />
          <span>{shareErr}</span>
        </div>
      )}

      <div className="voice-panel-actions">
        <button
          type="button"
          className={`voice-action ${voice.muted ? "active-danger" : ""}`}
          onClick={() => voiceEngine.toggleMute()}
          disabled={!voice.joined}
          title={voice.muted ? t("voice.unmute") : t("voice.mute")}
          aria-label={voice.muted ? t("voice.unmute") : t("voice.mute")}
          aria-pressed={voice.muted}
        >
          {voice.muted ? <MicOff size={18} /> : <Mic size={18} />}
          <span>{voice.muted ? t("voice.mutedBadge") : t("voice.muteShort")}</span>
        </button>
        <button
          type="button"
          className={`voice-action ${voice.deafened ? "active-danger" : ""}`}
          onClick={() => voiceEngine.toggleDeafen()}
          disabled={!voice.joined}
          title={voice.deafened ? t("voice.undeafen") : t("voice.deafen")}
          aria-label={voice.deafened ? t("voice.undeafen") : t("voice.deafen")}
          aria-pressed={voice.deafened}
        >
          {voice.deafened ? <VolumeX size={18} /> : <Headphones size={18} />}
          <span>{voice.deafened ? t("voice.deafenedBadge") : t("voice.deafenShort")}</span>
        </button>
        <button
          type="button"
          className={`voice-action ${voice.screenSharing ? "active-accent" : ""}`}
          onClick={() => {
            if (voice.screenSharing) voiceEngine.stopScreenShare(true);
            else void voiceEngine.startScreenShare(true);
          }}
          disabled={!voice.joined || (!voice.screenSharing && someoneElseSharing)}
          title={
            voice.screenSharing
              ? t("voice.stopShare")
              : someoneElseSharing
                ? t("voice.onlyOneSharer")
                : t("voice.share")
          }
          aria-label={voice.screenSharing ? t("voice.stopShare") : t("voice.share")}
          aria-pressed={voice.screenSharing}
        >
          <MonitorUp size={18} />
          <span>{voice.screenSharing ? t("voice.sharingShort") : t("voice.shareShort")}</span>
        </button>
        <button
          type="button"
          className="voice-action leave-action"
          onClick={() => voiceEngine.leave()}
          title={t("voice.leave")}
          aria-label={t("voice.leave")}
        >
          <PhoneOff size={18} />
          <span>{t("voice.leaveShort")}</span>
        </button>
      </div>
    </div>
  );
}
