import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  MessageSquare,
  MoreHorizontal,
  UserMinus,
  UserPlus,
  UserRound,
  Users,
} from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber } from "../i18n";
import { dayKeyLocal, formatTime } from "../lib/format";
import type { DmConversation } from "../lib/types";
import { Avatar } from "./Avatar";
import { SidebarBottom } from "./SidebarBottom";

function shortStamp(iso: string | null | undefined, lang: "en" | "fa"): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (dayKeyLocal(iso) === dayKeyLocal(new Date().toISOString())) return formatTime(iso, lang);
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return formatTime(iso, lang);
  }
}

function previewOf(conv: DmConversation, t: ReturnType<typeof useT>, lang: "en" | "fa"): string {
  const last = conv.last_message;
  if (!last) return `@${conv.peer.username}`;
  if (last.deleted_at) return t("chat.deletedMessage");
  const text = (last.content ?? "").replace(/\s+/g, " ").trim();
  if (text) return text;
  const count = last.attachments?.length ?? 0;
  if (count > 0) return t("chat.attachmentCount", { count: formatNumber(count, lang) });
  return `@${conv.peer.username}`;
}

/**
 * Sidebar shown in the Friends and DM views. Mirrors the server channel
 * sidebar shell but lists Friends home, Add Friend and private conversations.
 */
export function FriendsSidebar() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const view = useStore((s) => s.view);
  const activeDmId = useStore((s) => s.activeDmId);
  const addFriendOpen = useStore((s) => s.addFriendOpen);
  const friends = useStore((s) => s.friends);
  const dmConversations = useStore((s) => s.dmConversations);
  const openFriends = useStore((s) => s.openFriends);
  const openAddFriend = useStore((s) => s.openAddFriend);
  const selectDm = useStore((s) => s.selectDm);
  const openProfile = useStore((s) => s.openProfile);
  const removeFriend = useStore((s) => s.removeFriend);
  const blockUser = useStore((s) => s.blockUser);
  const [menuFor, setMenuFor] = useState<string | null>(null);

  const friendIds = useMemo(() => new Set(friends.friends.map((f) => f.user.id)), [friends.friends]);
  const pendingCount = friends.incoming.length;

  useEffect(() => {
    if (!menuFor) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target || !target.closest(`[data-dm-menu="${CSS.escape(menuFor)}"]`)) setMenuFor(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuFor(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuFor]);

  useEffect(() => {
    if (view !== "dm") setMenuFor(null);
  }, [view]);

  const totalUnread = dmConversations.reduce(
    (sum, c) => sum + (view === "dm" && activeDmId === c.id ? 0 : c.unread),
    0
  );

  return (
    <aside className="sidebar friends-sidebar" data-testid="friends-sidebar" aria-label={t("friends.title")}>
      <div className="server-head friends-side-head">
        <div className="server-head-badge friends-head-badge" aria-hidden="true">
          <Users size={18} />
        </div>
        <div className="server-head-text">
          <div className="server-head-name">{t("friends.title")}</div>
          <div className="server-head-mode">
            {totalUnread > 0
              ? t("dm.unreadSummary", { count: formatNumber(totalUnread, lang) })
              : t("friends.subtitle")}
          </div>
        </div>
      </div>

      <nav className="friends-nav" aria-label={t("friends.navigation")}>
        <button
          type="button"
          className={`friends-nav-btn ${view === "friends" && !addFriendOpen ? "active" : ""}`}
          onClick={openFriends}
          aria-current={view === "friends" && !addFriendOpen ? "page" : undefined}
          data-testid="friends-home-btn"
        >
          <Users size={18} aria-hidden="true" />
          <span className="friends-nav-label">{t("friends.title")}</span>
          {pendingCount > 0 && (
            <span className="unread-badge" title={t("friends.pendingCount", { count: formatNumber(pendingCount, lang) })}>
              {formatNumber(pendingCount, lang)}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`friends-nav-btn ${view === "friends" && addFriendOpen ? "active" : ""}`}
          onClick={openAddFriend}
          aria-current={view === "friends" && addFriendOpen ? "page" : undefined}
          data-testid="add-friend-nav-btn"
        >
          <UserPlus size={18} aria-hidden="true" />
          <span className="friends-nav-label">{t("friends.addFriend")}</span>
        </button>
      </nav>

      <div className="friends-dm-section">
        <div className="friends-section-title">
          <span>{t("dm.directMessages")}</span>
          {dmConversations.length > 0 && (
            <span className="friends-section-count">{formatNumber(dmConversations.length, lang)}</span>
          )}
        </div>
        <div className="friends-dm-list" role="list" aria-label={t("dm.directMessages")}>
          {dmConversations.length === 0 && (
            <div className="friends-dm-empty" data-testid="dm-list-empty">
              {t("dm.emptyList")}
            </div>
          )}
          {dmConversations.map((conv) => {
            const active = view === "dm" && activeDmId === conv.id;
            const unread = active ? 0 : conv.unread;
            const isFriend = friendIds.has(conv.peer.id);
            const preview = previewOf(conv, t, lang);
            const stamp = shortStamp(conv.last_message_at ?? conv.created_at, lang);
            const menuOpen = menuFor === conv.id;
            return (
              <div
                key={conv.id}
                className={`dm-item-wrap ${active ? "active" : ""} ${unread > 0 ? "unread" : ""}`}
                data-dm-menu={conv.id}
              >
                <button
                  type="button"
                  className={`dm-item ${active ? "active" : ""}`}
                  role="listitem"
                  onClick={() => selectDm(conv.id)}
                  aria-current={active ? "page" : undefined}
                  data-testid={`dm-item-${conv.id}`}
                  data-peer-id={conv.peer.id}
                  title={`${conv.peer.display_name} (@${conv.peer.username})`}
                >
                  <Avatar
                    user={conv.peer}
                    size={36}
                    presence={conv.peer.presence}
                    online={conv.peer.online}
                  />
                  <span className="dm-item-body">
                    <span className="dm-item-top">
                      <span className="dm-item-name" dir="auto">
                        {conv.peer.display_name}
                      </span>
                      {stamp && (
                        <span className="dm-item-time ltr" dir="ltr">
                          {stamp}
                        </span>
                      )}
                    </span>
                    <span className="dm-item-bottom">
                      <span className="dm-item-preview" dir="auto">
                        {preview}
                      </span>
                      {unread > 0 && (
                        <span
                          key={`dm-unread-${conv.id}-${unread}`}
                          className="unread-badge dm-unread-badge"
                          title={t("dm.unreadMessages", { count: formatNumber(unread, lang) })}
                          data-testid={`dm-unread-${conv.id}`}
                        >
                          {formatNumber(unread > 99 ? 99 : unread, lang)}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`icon-btn dm-item-more ${menuOpen ? "active" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuFor((cur) => (cur === conv.id ? null : conv.id));
                  }}
                  aria-label={t("friends.moreActions", { name: conv.peer.display_name })}
                  title={t("friends.moreActions", { name: conv.peer.display_name })}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  data-testid={`dm-item-menu-${conv.id}`}
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
                {menuOpen && (
                  <div className="context-menu dm-context-menu" role="menu" aria-label={t("friends.moreActions", { name: conv.peer.display_name })}>
                    <button
                      type="button"
                      role="menuitem"
                      className="context-menu-item"
                      onClick={(e) => {
                        setMenuFor(null);
                        openProfile(conv.peer.id, e.currentTarget);
                      }}
                    >
                      <UserRound size={15} aria-hidden="true" />
                      {t("profile.viewProfile")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="context-menu-item"
                      onClick={() => {
                        setMenuFor(null);
                        selectDm(conv.id);
                      }}
                    >
                      <MessageSquare size={15} aria-hidden="true" />
                      {t("dm.openConversation")}
                    </button>
                    {isFriend && (
                      <button
                        type="button"
                        role="menuitem"
                        className="context-menu-item"
                        onClick={(e) => {
                          setMenuFor(null);
                          void removeFriend(conv.peer.id).catch(() => {});
                          // Keep the profile card anchor attached to a live element.
                          void e;
                        }}
                      >
                        <UserMinus size={15} aria-hidden="true" />
                        {t("friends.remove")}
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="context-menu-item danger"
                      onClick={() => {
                        setMenuFor(null);
                        void blockUser(conv.peer.id).catch(() => {});
                      }}
                    >
                      <Ban size={15} aria-hidden="true" />
                      {t("friends.block")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <SidebarBottom />
    </aside>
  );
}
