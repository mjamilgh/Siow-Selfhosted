import { Hash, ServerCog, Users, Volume2 } from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { Logo } from "./Logo";

/**
 * Discord-style guild/server rail on the far inline-start edge of the app.
 * Every control calls the same existing store actions as the channel sidebar.
 */
export function ServerRail() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const activeChannelId = useStore((s) => s.activeChannelId);
  const unread = useStore((s) => s.unread);
  const voice = useStore((s) => s.voice);
  const session = useStore((s) => s.session);
  const server = useStore((s) => s.server);
  const view = useStore((s) => s.view);
  const activeDmId = useStore((s) => s.activeDmId);
  const dmConversations = useStore((s) => s.dmConversations);
  const friendsIncoming = useStore((s) => s.friends.incoming.length);
  const selectChannel = useStore((s) => s.selectChannel);
  const openFriends = useStore((s) => s.openFriends);
  const openHostModal = useStore((s) => s.openHostModal);

  const textChannels = channels.filter((c) => c.kind === "text");
  const voiceChannels = channels.filter((c) => c.kind === "voice");
  const firstText = textChannels[0];
  const firstVoice = voiceChannels[0];
  const inServer = view === "server";
  const activeKind = inServer ? channels.find((c) => c.id === activeChannelId)?.kind ?? null : null;

  const textUnread = textChannels.reduce(
    (sum, c) => sum + (c.id === activeChannelId ? 0 : unread[c.id] ?? 0),
    0
  );
  const dmUnread = dmConversations.reduce(
    (sum, c) => sum + (view === "dm" && c.id === activeDmId ? 0 : c.unread),
    0
  );
  const socialUnread = dmUnread + friendsIncoming;
  const voiceLive = Boolean(voice.roomChannelId && voice.members.length > 0);

  const isHost = session?.mode === "host";
  const serverName = server?.name ?? "Siow";
  const initial = (serverName.trim().charAt(0) || "S").toUpperCase();

  const openDefault = () => {
    if (firstText) {
      selectChannel(firstText.id);
      return;
    }
    if (firstVoice) {
      selectChannel(firstVoice.id);
      return;
    }
    openFriends();
  };

  return (
    <nav className="server-rail" aria-label={serverName}>
      <div className="rail-logo" aria-hidden="true">
        <Logo size={36} />
      </div>

      {/* Friends & DMs live at the very top of the rail, above the server icon
          and the channel shortcuts, matching Discord's layout in LTR and RTL. */}
      <div className="rail-group rail-group-social">
        <button
          type="button"
          className={`rail-btn rail-friends ${!inServer ? "active" : ""}`}
          onClick={openFriends}
          aria-label={t("friends.title")}
          aria-current={!inServer ? "page" : undefined}
          title={t("friends.railTitle")}
          data-testid="rail-friends-btn"
        >
          <span className="rail-pill" aria-hidden="true" />
          <Users size={22} />
          {socialUnread > 0 && (
            <span
              key={`rail-social-unread-${socialUnread}`}
              className="rail-badge"
              data-testid="rail-social-badge"
            >
              {formatNumber(socialUnread > 99 ? 99 : socialUnread, lang)}
            </span>
          )}
        </button>
      </div>

      <div className="rail-divider rail-divider-social" role="separator" />

      {/* Independent server navigation: server home icon and channel shortcuts. */}
      <div className="rail-group rail-group-server" data-testid="rail-server-group">
        <button
          type="button"
          className="rail-btn rail-server"
          onClick={openDefault}
          aria-label={serverName}
          title={serverName}
          data-testid="rail-server-btn"
        >
          <span className="rail-pill" aria-hidden="true" />
          <span className="rail-server-badge">{initial}</span>
        </button>

        {(firstText || firstVoice) && <div className="rail-divider" role="separator" />}

        {firstText && (
          <button
            type="button"
            className={`rail-btn ${activeKind === "text" ? "active" : ""}`}
            onClick={() => selectChannel(firstText.id)}
            aria-label={t("main.textChannels")}
            title={t("main.textChannels")}
          >
            <span className="rail-pill" aria-hidden="true" />
            <Hash size={22} />
            {textUnread > 0 && (
              <span key={`rail-unread-${textUnread}`} className="rail-badge">{formatNumber(textUnread > 99 ? 99 : textUnread, lang)}</span>
            )}
          </button>
        )}

        {firstVoice && (
          <button
            type="button"
            className={`rail-btn ${activeKind === "voice" ? "active" : ""}`}
            onClick={() => selectChannel(firstVoice.id)}
            aria-label={t("main.voiceChannels")}
            title={t("main.voiceChannels")}
          >
            <span className="rail-pill" aria-hidden="true" />
            <Volume2 size={22} />
            {voiceLive && <span className="rail-voice-dot" aria-hidden="true" />}
          </button>
        )}
      </div>

      <div className="rail-spacer" />

      {__SIOW_EDITION__ === "host" && isHost && (
        <div className="rail-group">
          <button
            type="button"
            className="rail-btn rail-host"
            onClick={() => openHostModal(true)}
            aria-label={t("main.hostDashboard")}
            title={t("main.hostDashboard")}
          >
            <ServerCog size={22} />
          </button>
        </div>
      )}
    </nav>
  );
}
