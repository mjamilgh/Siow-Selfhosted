import { Loader2, RefreshCw, WifiOff } from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { ChannelSidebar } from "../components/ChannelSidebar";
import { FriendsSidebar } from "../components/FriendsSidebar";
import { FriendsView } from "../components/FriendsView";
import { DmChatView } from "../components/DmChatView";
import { ServerRail } from "../components/ServerRail";
import { MembersSidebar } from "../components/MembersSidebar";
import { ChatView } from "../components/ChatView";
import { VoiceRoomView } from "../components/VoiceRoomView";
import { ScreenShareView } from "../components/ScreenShareView";
import { HostDashboard } from "../components/HostDashboard";
import { SettingsModal } from "../components/SettingsModal";
import { AdminModal } from "../components/AdminModal";
import { ProfileCardHost } from "../components/ProfileCard";
import { ProfileEditorModal } from "../components/ProfileEditorModal";

export function MainLayout() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const activeChannelId = useStore((s) => s.activeChannelId);
  const view = useStore((s) => s.view);
  const activeDmId = useStore((s) => s.activeDmId);
  const dmConversations = useStore((s) => s.dmConversations);
  const connection = useStore((s) => s.connection);
  const session = useStore((s) => s.session);
  const hostModalOpen = useStore((s) => s.hostModalOpen);
  const settingsModalOpen = useStore((s) => s.settingsModalOpen);
  const adminModalOpen = useStore((s) => s.adminModalOpen);
  const reconnectNow = useStore((s) => s.reconnectNow);

  const active = channels.find((c) => c.id === activeChannelId) ?? null;
  const activeDm =
    view === "dm" && activeDmId ? dmConversations.find((c) => c.id === activeDmId) ?? null : null;
  // Host Dashboard exists only in Siow Host and only for the host's own session.
  const isHost = session?.mode === "host";
  const status = connection.status;
  const socialView = view !== "server";

  return (
    <div className={`app-shell ${socialView ? "app-shell-social" : ""}`}>
      <ServerRail />
      {socialView ? <FriendsSidebar /> : <ChannelSidebar />}

      <main className="main-col">
        {status !== "online" && (
          <div className={`conn-banner conn-${status}`} role="status" aria-live="polite">
            <WifiOff size={16} />
            <span className="conn-banner-text">
              {status === "offline"
                ? t("main.offlineBanner")
                : status === "reconnecting"
                  ? `${t("main.reconnecting")}${
                      connection.attempt > 0
                        ? ` (${t("main.reconnectAttempt", { n: formatNumber(connection.attempt, lang) })})`
                        : ""
                    }`
                  : t("main.connecting")}
            </span>
            {(status === "offline" || status === "reconnecting") && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={reconnectNow}>
                <RefreshCw size={14} />
                {t("main.reconnectNow")}
              </button>
            )}
          </div>
        )}

        <ScreenShareView />

        {socialView ? (
          activeDm ? (
            <DmChatView key={activeDm.id} conversationId={activeDm.id} />
          ) : (
            <FriendsView />
          )
        ) : active ? (
          active.kind === "voice" ? (
            <VoiceRoomView channel={active} />
          ) : (
            <ChatView channel={active} />
          )
        ) : (
          <div className="main-placeholder">
            <Loader2 size={26} className="spin" />
            <span>{t("common.connecting")}</span>
          </div>
        )}
      </main>

      {!socialView && <MembersSidebar />}

      {__SIOW_EDITION__ === "host" && isHost && <HostDashboard open={hostModalOpen} />}
      <SettingsModal open={settingsModalOpen} />
      <AdminModal open={adminModalOpen} />
      <ProfileCardHost />
      <ProfileEditorModal />
    </div>
  );
}
