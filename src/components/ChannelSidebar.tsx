import { useState } from "react";
import { BellOff, ChevronDown, Hash, Inbox, LogOut, MicOff, Moon, ServerCog, Settings, Shield, Volume2, VolumeX } from "lucide-react";
import { desktopSettings, useStore } from "../lib/store";
import { canOpenAdmin, canViewChannel, hasAnyAdminTab } from "../lib/permissions";
import { useT, formatNumber } from "../i18n";
import { Avatar } from "./Avatar";
import { InboxModal } from "./InboxModal";
import { VoicePanel } from "./VoicePanel";
import { SidebarBottom } from "./SidebarBottom";
import { channelLabel } from "../lib/channelText";

export function ChannelSidebar() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const activeChannelId = useStore((s) => s.activeChannelId);
  const unread = useStore((s) => s.unread);
  const unreadInfo = useStore((s) => s.unreadInfo);
  const voice = useStore((s) => s.voice);
  const session = useStore((s) => s.session);
  const server = useStore((s) => s.server);
  const me = useStore((s) => s.me);
  const settings = useStore((s) => s.settings);
  const globalPerms = useStore((s) => s.globalPerms);
  const selectChannel = useStore((s) => s.selectChannel);
  const openHostModal = useStore((s) => s.openHostModal);
  const openAdminModal = useStore((s) => s.openAdminModal);
  const openSettings = useStore((s) => s.openSettings);
  const openProfile = useStore((s) => s.openProfile);
  const toggleDnd = useStore((s) => s.toggleDnd);
  const signOut = useStore((s) => s.signOut);
  const desktop = desktopSettings(settings);
  const dnd = desktop.dnd;
  const mutedChannels = desktop.mutedChannels;
  const showAdmin = canOpenAdmin(me);
  const adminLabel = hasAnyAdminTab(me, globalPerms, channels) ? t("main.admin") : t("admin.mySessionsTitle");
  const [inboxOpen, setInboxOpen] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [textOpen, setTextOpen] = useState(true);
  const [voiceOpen, setVoiceOpen] = useState(true);

  // Host controls exist only in Siow Host and only for the host's own session.
  const isHost = session?.mode === "host";
  const textChannels = channels.filter((c) => c.kind === "text");
  const voiceChannels = channels.filter((c) => c.kind === "voice");

  // Totals across channels this user may view; feeds the Inbox entry badges.
  let totalUnread = 0;
  let totalMentions = 0;
  for (const ch of channels) {
    if (!canViewChannel(me, ch)) continue;
    const info = unreadInfo[ch.id];
    if (!info) continue;
    totalUnread += info.unread;
    totalMentions += info.mentions;
  }

  const renderChannel = (ch: (typeof channels)[number]) => {
    const active = activeChannelId === ch.id;
    const count = unread[ch.id] ?? 0;
    const mentions = unreadInfo[ch.id]?.mentions ?? 0;
    const muted = mutedChannels.includes(ch.id);
    const voiceHere = ch.kind === "voice" && voice.roomChannelId === ch.id && voice.members.length > 0;
    const joinedHere = voiceHere && voice.joined;
    const joiningHere = ch.kind === "voice" && !voiceHere && voice.joining && voice.desiredChannelId === ch.id;
    return (
      <div key={ch.id} className="channel-wrap">
        <button
          type="button"
          className={`channel ${active ? "active" : ""} ${count > 0 && !active ? "unread" : ""} ${
            voiceHere ? "has-voice" : ""
          } ${joiningHere ? "is-joining" : ""} ${muted ? "channel-muted" : ""}`}
          onClick={() => selectChannel(ch.id)}
          aria-current={active ? "page" : undefined}
        >
          <span className="channel-icon">
            {ch.kind === "text" ? <Hash size={20} /> : <Volume2 size={20} />}
          </span>
          <span className="channel-name">{channelLabel(ch, t)}</span>
          {muted && <BellOff size={13} className="channel-muted-icon" aria-label={t("main.muted")} />}
          {ch.kind === "text" && !active && mentions > 0 && (
            <span
              key={`mention-${mentions}`}
              className="mention-badge"
              title={t("main.unreadMentions", { count: formatNumber(mentions, lang) })}
            >
              @{formatNumber(mentions, lang)}
            </span>
          )}
          {ch.kind === "text" && !active && count > 0 && mentions === 0 && (
            <span key={`unread-${count}`} className="unread-badge">{formatNumber(count, lang)}</span>
          )}
          {voiceHere && (
            <span key={`voice-${voice.members.length}`} className={`voice-count ${joinedHere ? "joined" : ""}`} title={t("main.inVoice")}>
              {formatNumber(voice.members.length, lang)}
            </span>
          )}
          {joiningHere && (
            <span className="channel-voice-joining" role="status" aria-label={t("voice.joining")}>
              <span className="spinner-sm" aria-hidden="true" />
            </span>
          )}
        </button>
        {voiceHere && (
          <div className="channel-voice-members">
            {voice.members.map((m) => {
              const speaking = Boolean(voice.speaking[m.user.id]);
              return (
                <div
                  key={m.user.id}
                  className={`channel-voice-member ${speaking ? "speaking" : ""}`}
                  title={m.user.display_name}
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    openProfile(m.user.id, e.currentTarget);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      openProfile(m.user.id, e.currentTarget);
                    }
                  }}
                >
                  <Avatar user={m.user} size={24} speaking={speaking} muted={m.muted} />
                  <span className="channel-voice-member-name">{m.user.display_name}</span>
                  {m.muted && <MicOff size={13} className="channel-voice-muted" aria-label={t("voice.mutedBadge")} />}
                  {m.deafened && <VolumeX size={13} className="channel-voice-muted" aria-label={t("voice.deafenedBadge")} />}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const section = (
    key: "text" | "voice",
    title: string,
    items: typeof channels,
    open: boolean,
    setOpen: (fn: (v: boolean) => boolean) => void
  ) => (
    <section className="sidebar-section">
      <button
        type="button"
        className="channel-section-title"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDown size={12} className={open ? "" : "collapsed"} aria-hidden="true" />
        <span>{title}</span>
      </button>
      {open && <div className="sidebar-section-body">{items.map(renderChannel)}</div>}
    </section>
  );

  return (
    <aside className="sidebar">
      <div className="server-head">
        <div className="server-head-badge" aria-hidden="true">
          {(server?.name ?? "S").trim().charAt(0).toUpperCase() || "S"}
        </div>
        <div className="server-head-text">
          <div className="server-head-name" title={server?.name}>
            {server?.name ?? "Siow"}
          </div>
          <div className="server-head-mode">
            {__SIOW_EDITION__ === "host" && isHost ? t("main.hostBadge") : t("main.clientBadge")}
            {server ? ` Â· ${formatNumber(server.user_count, lang)}/${formatNumber(server.max_users, lang)}` : ""}
          </div>
        </div>
      </div>

      <button
        type="button"
        className="inbox-entry"
        onClick={() => setInboxOpen(true)}
        title={t("inbox.title")}
        aria-label={t("inbox.title")}
      >
        <Inbox size={16} aria-hidden="true" />
        <span className="inbox-entry-label">{t("inbox.title")}</span>
        {totalMentions > 0 && (
          <span
            className="mention-badge"
            title={t("main.unreadMentions", { count: formatNumber(totalMentions, lang) })}
          >
            @{formatNumber(totalMentions, lang)}
          </span>
        )}
        {totalUnread > 0 && (
          <span className="unread-badge" title={t("inbox.unreadCount", { count: formatNumber(totalUnread, lang) })}>
            {formatNumber(totalUnread > 99 ? 99 : totalUnread, lang)}
          </span>
        )}
      </button>

      <nav className="channels" aria-label={t("main.channels")}>
        {textChannels.length > 0 && section("text", t("main.textChannels"), textChannels, textOpen, setTextOpen)}
        {voiceChannels.length > 0 && section("voice", t("main.voiceChannels"), voiceChannels, voiceOpen, setVoiceOpen)}
      </nav>

      <SidebarBottom />
      <InboxModal open={inboxOpen} onClose={() => setInboxOpen(false)} />
    </aside>
  );
}

