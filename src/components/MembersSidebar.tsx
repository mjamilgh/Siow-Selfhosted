import { Crown, MonitorUp, Users, Volume2 } from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { Avatar } from "./Avatar";

export function MembersSidebar() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const users = useStore((s) => s.users);
  const voice = useStore((s) => s.voice);
  const server = useStore((s) => s.server);
  const openProfile = useStore((s) => s.openProfile);

  // Kicked and banned accounts are kept for audit/history (Admin), but they are
  // no longer members: they must not appear in the member list or fill a slot.
  const activeUsers = users.filter((u) => !u.kicked && !u.banned);
  const sorted = activeUsers.slice().sort((a, b) => {
    if (a.is_owner !== b.is_owner) return a.is_owner ? -1 : 1;
    return a.display_name.localeCompare(b.display_name, lang === "fa" ? "fa" : "en");
  });
  const online = sorted.filter((u) => u.online);
  const offline = sorted.filter((u) => !u.online);
  const voiceIds = new Set(voice.members.map((m) => m.user.id));
  const sharerId = voice.sharerUserId;

  const row = (u: (typeof users)[number]) => {
    const inVoice = voiceIds.has(u.id);
    const speaking = Boolean(voice.speaking[u.id]);
    const muted = voice.members.find((m) => m.user.id === u.id)?.muted ?? false;
    const roleTitle = u.role_name || "";
    return (
      <div
        key={u.id}
        className={`member-row ${u.online ? "" : "offline"} ${speaking ? "speaking" : ""}`}
        data-user-id={u.id}
      >
        <button
          type="button"
          className="member-avatar-btn"
          onClick={(e) => {
            e.stopPropagation();
            openProfile(u.id, e.currentTarget);
          }}
          title={t("profile.viewProfile")}
          aria-label={`${t("profile.viewProfile")}: ${u.display_name}`}
        >
          <Avatar
            user={u}
            size={34}
            presence={u.presence}
            online={u.online}
            speaking={speaking && u.online}
            muted={muted && inVoice}
          />
        </button>
        <div className="member-info">
          <div className="member-name-line">
            <button
              type="button"
              className="member-name"
              title={u.display_name}
              onClick={(e) => {
                e.stopPropagation();
                openProfile(u.id, e.currentTarget);
              }}
            >
              {u.display_name}
            </button>
            {u.is_owner ? (
              <span className="member-badge owner" title={t("common.owner")}>
                <Crown size={12} />
              </span>
            ) : (
              roleTitle &&
              u.role &&
              u.role !== "member" && (
                <span className="member-role-tag" title={roleTitle}>
                  {roleTitle}
                </span>
              )
            )}
          </div>
          <div className="member-tag ltr" dir="ltr">
            @{u.username}
          </div>
        </div>
        {inVoice && (
          <span className="member-badge voice" title={t("main.inVoice")}>
            {sharerId === u.id ? <MonitorUp size={13} /> : <Volume2 size={13} />}
          </span>
        )}
      </div>
    );
  };

  return (
    <aside className="members-sidebar" aria-label={t("main.members")}>
      <div className="members-head">
        <Users size={16} />
        <span>{t("main.members")}</span>
        {/* Keep the "used / max" ratio LTR so RTL layouts don't render it as max / used. */}
        <span className="members-count" dir="ltr">
          {formatNumber(activeUsers.length, lang)} / {formatNumber(server?.max_users ?? 5, lang)}
        </span>
      </div>
      <div className="members-scroll">
        {online.length > 0 && (
          <section className="members-section">
            <div className="members-section-title">
              {t("main.online")} — {formatNumber(online.length, lang)}
            </div>
            {online.map(row)}
          </section>
        )}
        {offline.length > 0 && (
          <section className="members-section">
            <div className="members-section-title">
              {t("main.offline")} — {formatNumber(offline.length, lang)}
            </div>
            {offline.map(row)}
          </section>
        )}
        {activeUsers.length === 0 && <div className="members-empty">{t("main.noMembers")}</div>}
      </div>
    </aside>
  );
}
