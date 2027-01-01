import { useState } from "react";
import { LogOut, Moon, ServerCog, Settings, Shield } from "lucide-react";
import { desktopSettings, useStore } from "../lib/store";
import { canOpenAdmin, hasAnyAdminTab } from "../lib/permissions";
import { useT } from "../i18n";
import { Avatar } from "./Avatar";
import { VoicePanel } from "./VoicePanel";
import { ConnectionPill } from "./ConnectionPill";

/**
 * Shared sidebar footer: connection state, voice controls and the self user
 * dock. Used by both the server channel sidebar and the Friends sidebar so
 * settings / sign out stay reachable from every view.
 */
export function SidebarBottom() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const me = useStore((s) => s.me);
  const session = useStore((s) => s.session);
  const settings = useStore((s) => s.settings);
  const globalPerms = useStore((s) => s.globalPerms);
  const openHostModal = useStore((s) => s.openHostModal);
  const openAdminModal = useStore((s) => s.openAdminModal);
  const openSettings = useStore((s) => s.openSettings);
  const openProfile = useStore((s) => s.openProfile);
  const toggleDnd = useStore((s) => s.toggleDnd);
  const signOut = useStore((s) => s.signOut);
  const desktop = desktopSettings(settings);
  const dnd = desktop.dnd;
  const showAdmin = canOpenAdmin(me);
  const adminLabel = hasAnyAdminTab(me, globalPerms, channels) ? t("main.admin") : t("admin.mySessionsTitle");
  const isHost = session?.mode === "host";
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  return (
    <div className="sidebar-bottom">
      <ConnectionPill />
      <VoicePanel />
      <div className="user-dock">
        {me && (
          <button
            type="button"
            className="user-dock-avatar-btn"
            onClick={(e) => {
              e.stopPropagation();
              openProfile(me.id, e.currentTarget);
            }}
            title={t("profile.viewProfile")}
            aria-label={t("profile.viewProfile")}
          >
            <Avatar user={me} size={32} presence={me.presence} online />
          </button>
        )}
        <div className="user-dock-text">
          <div className="user-dock-name">
            <button
              type="button"
              className="user-dock-name-btn"
              onClick={(e) => {
                e.stopPropagation();
                if (me) openProfile(me.id, e.currentTarget);
              }}
            >
              {me?.display_name}
            </button>
            {dnd && <span className="dnd-pill">{t("main.dnd")}</span>}
          </div>
          <div className="user-dock-tag ltr" dir="ltr">
            @{me?.username}
          </div>
        </div>
        <div className="user-dock-actions">
          <button
            type="button"
            className={`icon-btn dnd-btn ${dnd ? "active" : ""}`}
            title={dnd ? t("main.dndDisable") : t("main.dndEnable")}
            aria-label={dnd ? t("main.dndDisable") : t("main.dndEnable")}
            aria-pressed={dnd}
            onClick={() => toggleDnd()}
          >
            <Moon size={18} />
          </button>
          {showAdmin && (
            <button
              type="button"
              className="icon-btn"
              title={adminLabel}
              aria-label={adminLabel}
              onClick={() => openAdminModal(true)}
            >
              <Shield size={18} />
            </button>
          )}
          {__SIOW_EDITION__ === "host" && isHost && (
            <button
              type="button"
              className="icon-btn"
              title={t("main.hostDashboard")}
              aria-label={t("main.hostDashboard")}
              onClick={() => openHostModal(true)}
            >
              <ServerCog size={18} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={t("main.settings")}
            aria-label={t("main.settings")}
            onClick={() => openSettings("general")}
          >
            <Settings size={18} />
          </button>
          <button
            type="button"
            className="icon-btn danger"
            title={t("main.disconnect")}
            aria-label={t("main.disconnect")}
            onClick={() => setConfirmSignOut(true)}
          >
            <LogOut size={18} className="flip-rtl" />
          </button>
        </div>
      </div>
      {confirmSignOut && (
        <div className="signout-pop" role="alertdialog" aria-label={t("main.disconnect")}>
          <div className="signout-pop-text">
            {__SIOW_EDITION__ === "host" && isHost ? t("settings.signOutHostConfirm") : t("settings.signOutConfirm")}
          </div>
          <div className="signout-pop-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmSignOut(false)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                setConfirmSignOut(false);
                void signOut();
              }}
            >
              {__SIOW_EDITION__ === "host" && isHost ? t("hostDash.stop") : t("settings.signOut")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
