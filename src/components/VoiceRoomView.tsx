import {
  AlertTriangle,
  Headphones,
  Mic,
  MicOff,
  MonitorUp,
  Music2,
  PhoneOff,
  RotateCw,
  Shield,
  ShieldCheck,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useStore } from "../lib/store";
import { voiceEngine } from "../lib/voice";
import { channelLabel } from "../lib/channelText";
import { canViewChannel, channelCan } from "../lib/permissions";
import { MUSIC_BOT_ID, type Channel, type MusicState } from "../lib/types";
import { useT, formatNumber } from "../i18n";
import { Avatar } from "./Avatar";
import { VoiceActivityNotices } from "./VoiceActivityNotices";
import { describeShareError, describeVoiceError } from "./voiceText";

function botPlaybackStatus(state: MusicState | undefined): string | null {
  if (!state || !state.active) return null;
  switch (state.status) {
    case "playing":
    case "paused":
    case "loading":
    case "buffering":
    case "error":
      return state.status;
    default:
      return "idle";
  }
}

/**
 * Discord-like voice channel view: selecting a voice channel joins it
 * automatically (see store.selectChannel); this view only renders the live
 * participant tiles and a compact contextual control bar. No explanatory
 * "you are in this room" information panel or empty info cards.
 */
export function VoiceRoomView({ channel }: { channel: Channel }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const voice = useStore((s) => s.voice);
  const me = useStore((s) => s.me);
  const connection = useStore((s) => s.connection);
  const musicState = useStore((s) => s.music[channel.id]);
  const openProfile = useStore((s) => s.openProfile);
  const users = useStore((s) => s.users);

  const myId = me?.id ?? "";
  const roomHere = voice.roomChannelId === channel.id;
  const joinedHere = voice.joined && roomHere;
  const joiningHere = !joinedHere && voice.joining && voice.desiredChannelId === channel.id;
  const members = roomHere ? voice.members : [];
  const localErr = describeVoiceError(voice.localError, t);
  const shareErr = describeShareError(voice.shareError, t);
  const online = connection.status === "online";
  const canJoin = canViewChannel(me, channel) && channelCan(me, channel, "join_voice");

  const someoneElseSharing = Boolean(voice.sharerUserId && voice.sharerUserId !== myId);

  return (
    <div className="voice-room">
      <header className="voice-room-head">
        <div className="chat-head-icon">
          <Volume2 size={20} />
        </div>
        <div className="chat-head-text">
          <h2>{channelLabel(channel, t)}</h2>
        </div>
        {(joinedHere || joiningHere) && (
          <div
            className={`voice-head-status ${joinedHere ? "is-connected" : "is-joining"}`}
            role="status"
            aria-live="polite"
          >
            {joiningHere ? (
              <span className="spinner-sm" aria-hidden="true" />
            ) : (
              <span className="voice-status-dot" aria-hidden="true" />
            )}
            <span>{joiningHere ? t("voice.joining") : t("voice.connected")}</span>
          </div>
        )}
      </header>

      <div className="voice-room-body">
        <section className="voice-stage" aria-busy={joiningHere || undefined}>
          <VoiceActivityNotices channelId={channel.id} />

          {members.length > 0 ? (
            <>
              <div className="voice-stage-head">
                <span>{t("voice.peopleInRoom", { n: formatNumber(members.length, lang) })}</span>
              </div>
              <div className="voice-members-grid">
                {members.map((m) => {
                  const isMe = m.user.id === myId;
                  const isBot = m.user.id === MUSIC_BOT_ID;
                  const botStatus = isBot ? botPlaybackStatus(musicState) : null;
                  const peerState = isMe ? null : voice.peerStates[m.user.id];
                  const peerErr = isMe ? null : voice.peerErrors[m.user.id];
                  const peerEnc = isMe ? null : voice.peerEncryption[m.user.id];
                  const encTitle = peerEnc
                    ? [peerEnc.tlsVersion, peerEnc.dtlsCipher, peerEnc.srtpCipher].filter(Boolean).join(" · ")
                    : "";
                  const speaking = Boolean(voice.speaking[m.user.id]) && (isMe || peerState === "connected");
                  const dirUser = users.find((u) => u.id === m.user.id);
                  const avatarEl = (
                    <Avatar
                      user={m.user}
                      size={84}
                      speaking={speaking}
                      muted={m.muted}
                      ring={isMe}
                      presence={dirUser?.presence}
                    />
                  );
                  return (
                    <div
                      key={m.user.id}
                      className={`voice-member-tile ${speaking ? "speaking" : ""} ${m.muted ? "muted" : ""}`}
                      data-user-id={m.user.id}
                    >
                      <div className="voice-member-avatar">
                        {isBot ? (
                          avatarEl
                        ) : (
                          <button
                            type="button"
                            className="voice-member-avatar-btn"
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
                      </div>
                      <div className="voice-member-name">
                        {isBot ? (
                          <span>{m.user.display_name}</span>
                        ) : (
                          <button
                            type="button"
                            className="voice-member-name-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              openProfile(m.user.id, e.currentTarget);
                            }}
                          >
                            {m.user.display_name}
                          </button>
                        )}
                        {isMe && <span className="tag tag-you">{t("common.you")}</span>}
                        {isBot && <span className="tag tag-bot">{t("music.botBadge")}</span>}
                      </div>
                      <div className="voice-member-tags">
                        {isBot && botStatus && (
                          <span className={`voice-chip music is-${botStatus}`}>
                            {botStatus === "loading" || botStatus === "buffering" ? (
                              <span className="spinner-sm" aria-hidden="true" />
                            ) : (
                              <Music2 size={12} aria-hidden="true" />
                            )}
                            {t(`music.status.${botStatus}`)}
                          </span>
                        )}
                        {m.muted && (
                          <span className="voice-chip danger">
                            <MicOff size={12} />
                            {t("voice.mutedBadge")}
                          </span>
                        )}
                        {m.deafened && (
                          <span className="voice-chip danger">
                            <VolumeX size={12} />
                            {t("voice.deafenedBadge")}
                          </span>
                        )}
                        {m.sharing && (
                          <span className="voice-chip accent">
                            <MonitorUp size={12} />
                            {t("voice.sharing")}
                          </span>
                        )}
                      </div>
                      {!isMe && joinedHere && (
                        <div className="voice-member-link">
                          {peerErr ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => voiceEngine.retryPeer(m.user.id)}
                            >
                              <RotateCw size={13} />
                              {t("voice.retryPeer")}
                            </button>
                          ) : peerState ? (
                            <span className={`peer-state peer-${peerState}`}>
                              {t(`voice.connection.${peerState}`)}
                            </span>
                          ) : null}
                        </div>
                      )}
                      {!isMe && joinedHere && peerEnc && (
                        <div
                          className={`peer-encryption enc-${peerEnc.status}`}
                          title={encTitle || undefined}
                        >
                          {peerEnc.status === "verified" ? <ShieldCheck size={12} /> : <Shield size={12} />}
                          <span>{t(`voice.encryption.${peerEnc.status}`)}</span>
                          {peerEnc.status === "verified" && peerEnc.srtpCipher && (
                            <span className="peer-encryption-cipher">{peerEnc.srtpCipher}</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : joiningHere ? (
            <div className="voice-stage-empty is-joining" role="status" aria-live="polite">
              <span className="spinner-sm" aria-hidden="true" />
              <span>{t("voice.joining")}</span>
            </div>
          ) : !canJoin ? (
            <div className="voice-stage-empty">
              <AlertTriangle size={17} aria-hidden="true" />
              <span>{t("voice.noPermission")}</span>
            </div>
          ) : !online ? (
            <div className="voice-stage-empty">
              <AlertTriangle size={17} aria-hidden="true" />
              <span>{t("main.offlineBanner")}</span>
            </div>
          ) : (
            <div className="voice-stage-empty">
              <span>{t("voice.roomEmpty")}</span>
            </div>
          )}

          {localErr && !joiningHere && (
            <div className="voice-note danger voice-stage-error" role="alert">
              <AlertTriangle size={14} />
              <span>{localErr}</span>
              {online && canJoin && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void voiceEngine.join(channel.id)}
                >
                  <RotateCw size={13} />
                  {t("voice.retry")}
                </button>
              )}
            </div>
          )}
          {shareErr && shareErr !== localErr && (
            <div className="voice-note danger voice-stage-error" role="alert">
              <AlertTriangle size={14} />
              <span>{shareErr}</span>
            </div>
          )}

          {joinedHere && (
            <div className="voice-control-bar" role="toolbar" aria-label={t("voice.controls")}>
              <button
                type="button"
                className={`voice-bar-btn ${voice.muted ? "is-danger" : ""}`}
                onClick={() => voiceEngine.toggleMute()}
                aria-label={voice.muted ? t("voice.unmute") : t("voice.mute")}
                aria-pressed={voice.muted}
                title={voice.muted ? t("voice.unmute") : t("voice.mute")}
                data-testid="voice-bar-mute"
              >
                {voice.muted ? <MicOff size={20} /> : <Mic size={20} />}
              </button>
              <button
                type="button"
                className={`voice-bar-btn ${voice.deafened ? "is-danger" : ""}`}
                onClick={() => voiceEngine.toggleDeafen()}
                aria-label={voice.deafened ? t("voice.undeafen") : t("voice.deafen")}
                aria-pressed={voice.deafened}
                title={voice.deafened ? t("voice.undeafen") : t("voice.deafen")}
                data-testid="voice-bar-deafen"
              >
                {voice.deafened ? <VolumeX size={20} /> : <Headphones size={20} />}
              </button>
              <button
                type="button"
                className={`voice-bar-btn ${voice.screenSharing ? "is-accent" : ""}`}
                onClick={() => {
                  if (voice.screenSharing) voiceEngine.stopScreenShare(true);
                  else void voiceEngine.startScreenShare(true);
                }}
                disabled={!voice.screenSharing && someoneElseSharing}
                aria-label={voice.screenSharing ? t("voice.stopShare") : t("voice.share")}
                aria-pressed={voice.screenSharing}
                title={
                  voice.screenSharing
                    ? t("voice.stopShare")
                    : someoneElseSharing
                      ? t("voice.onlyOneSharer")
                      : t("voice.share")
                }
                data-testid="voice-bar-share"
              >
                <MonitorUp size={20} />
              </button>
              <button
                type="button"
                className="voice-bar-btn is-leave"
                onClick={() => voiceEngine.leave()}
                aria-label={t("voice.leave")}
                title={t("voice.leave")}
                data-testid="voice-bar-leave"
              >
                <PhoneOff size={20} />
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
