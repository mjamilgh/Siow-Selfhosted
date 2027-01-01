import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  CalendarDays,
  Check,
  Crown,
  Loader2,
  MessageSquare,
  MonitorUp,
  Music2,
  Pencil,
  Shield,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Volume2,
  X,
} from "lucide-react";
import { authFileUrl, useStore } from "../lib/store";
import {
  BRAND_ACCENT,
  formatJoinDate,
  hexToRgba,
  isHexColor,
  pickAccent,
  presenceKey,
  presenceLabel,
  shadeHex,
} from "../lib/profile";
import { formatDateTimeWithYear } from "../lib/format";
import { channelCan } from "../lib/permissions";
import { useT, type TFn } from "../i18n";
import type { Badge, ProfileActivity, ProfileVoiceRoom, PublicProfile } from "../lib/types";
import { Avatar } from "./Avatar";
import { BadgeIcon } from "./BadgeIcon";

/** Unified shape rendered by both the live profile card and the editor preview. */
export interface ProfileCardData {
  id?: string;
  username: string;
  display_name: string;
  avatar_color: string;
  accent_color?: string | null;
  avatar_url?: string | null;
  banner_url?: string | null;
  bio?: string | null;
  custom_status?: string | null;
  presence?: string | null;
  online?: boolean;
  role?: string;
  role_name?: string;
  role_color?: string;
  rank?: number;
  is_owner?: boolean;
  badges?: Badge[];
  activity?: ProfileActivity | null;
  voice_room?: ProfileVoiceRoom | null;
  created_at?: string;
}

export function roleDisplayName(roleId: string | undefined, roleName: string | undefined, t: TFn): string {
  const id = (roleId ?? "").trim();
  const name = (roleName ?? "").trim();
  if (id) {
    const key = `role.${id}`;
    const localized = t(key);
    if (localized && localized !== key) return localized;
  }
  return name || id;
}

export function ProfileBadgeChip({ badge }: { badge: Badge }) {
  const color = isHexColor(badge.color) ? badge.color : "#99aab5";
  return (
    <span
      className="profile-badge-chip"
      data-badge-id={badge.id}
      title={badge.description || badge.name}
      style={{
        color,
        borderColor: hexToRgba(color, 0.42),
        background: hexToRgba(color, 0.14),
      }}
    >
      <BadgeIcon name={badge.icon} size={13} />
      <span>{badge.name}</span>
    </span>
  );
}

function RoleChip({ data, t }: { data: ProfileCardData; t: TFn }) {
  const name = roleDisplayName(data.role, data.role_name, t);
  if (!name) return null;
  const roleId = (data.role ?? "").toLowerCase();
  const isOwner = Boolean(data.is_owner) || roleId === "owner";
  const color = isHexColor(data.role_color) ? data.role_color : isOwner ? "#f1c40f" : "#99aab5";
  const Icon = isOwner ? Crown : roleId === "administrator" ? ShieldCheck : roleId === "moderator" ? Shield : null;
  return (
    <span
      className="profile-role-chip"
      data-role={roleId || undefined}
      title={name}
      style={{
        color,
        borderColor: hexToRgba(color, 0.45),
        background: hexToRgba(color, 0.12),
      }}
    >
      {Icon && <Icon size={12} aria-hidden="true" />}
      <span>{name}</span>
    </span>
  );
}

interface ProfileCardViewProps {
  data: ProfileCardData;
  /** `preview` renders inline (profile editor); `card` is the floating card. */
  variant?: "card" | "preview";
  actions?: ReactNode;
  onClose?: () => void;
  /** Optional replacements for the banner/avatar layers (live crop previews). */
  bannerSlot?: ReactNode;
  avatarSlot?: ReactNode;
  loading?: boolean;
  error?: string | null;
}

export function ProfileCardView({
  data,
  variant = "card",
  actions,
  onClose,
  bannerSlot,
  avatarSlot,
  loading,
  error,
}: ProfileCardViewProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const accent = pickAccent(data.accent_color, data.avatar_color);
  const presence = presenceKey(data.presence ?? (data.online ? "online" : "offline"));
  const status = (data.custom_status ?? "").trim();
  const bio = (data.bio ?? "").trim();
  const roleName = roleDisplayName(data.role, data.role_name, t);
  const roleKey = `${data.role ?? ""}:${roleName}`;
  const badges = data.badges ?? [];
  const bannerUrl = data.banner_url ? authFileUrl(data.banner_url) : "";
  const joined = data.created_at ? formatJoinDate(data.created_at, lang) : "";
  const joinedFull = data.created_at ? formatDateTimeWithYear(data.created_at, lang) : "";
  const voiceRoom = data.voice_room ?? null;
  const activity = data.activity ?? null;

  return (
    <article
      className={`profile-card ${variant === "preview" ? "is-preview" : ""} ${error ? "has-error" : ""}`}
      data-testid="mention-user-card"
      data-profile-card="true"
      data-variant={variant}
      dir="auto"
    >
      <div
        className="profile-card-banner"
        style={{
          background: `linear-gradient(135deg, ${accent}, ${shadeHex(accent, -46)})`,
        }}
      >
        {bannerSlot ? (
          bannerSlot
        ) : bannerUrl ? (
          <img className="profile-card-banner-img" src={bannerUrl} alt="" draggable={false} />
        ) : (
          <div className="profile-card-banner-fallback" aria-hidden="true">
            <span className="profile-card-banner-glow" />
          </div>
        )}
        {onClose && (
          <button
            type="button"
            className="profile-card-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="profile-card-body">
        <div className="profile-card-avatar-row">
          <div className="profile-card-avatar">
            {avatarSlot ?? (
              <Avatar
                user={{
                  display_name: data.display_name,
                  username: data.username,
                  avatar_color: data.avatar_color,
                  avatar_url: data.avatar_url ?? null,
                }}
                size={84}
                presence={presence}
                online={data.online}
              />
            )}
          </div>
          {data.presence != null || typeof data.online === "boolean" ? (
            <span className={`profile-presence-label presence-text-${presence}`} data-testid="profile-presence">
              <span className={`presence-dot-inline presence-${presence}`} aria-hidden="true" />
              {presenceLabel(presence, t)}
            </span>
          ) : null}
        </div>

        <div className="profile-card-names">
          <h3 className="profile-card-display" dir="auto">
            {data.display_name}
          </h3>
          <span className="profile-card-username ltr" dir="ltr">
            @{data.username}
          </span>
        </div>

        {loading && (
          <div className="profile-card-loading" role="status">
            <Loader2 size={18} className="spin" aria-hidden="true" />
          </div>
        )}

        {error && !loading && (
          <div className="profile-card-error" role="alert">
            {error}
          </div>
        )}

        {!error && !loading && (
          <>
            {status && (
              <div className="profile-card-status" data-testid="profile-card-status">
                <span className="profile-card-status-dot" style={{ background: accent }} aria-hidden="true" />
                <span dir="auto">{status}</span>
              </div>
            )}

            {bio && (
              <p className="profile-card-bio" data-testid="profile-card-bio" dir="auto">
                {bio}
              </p>
            )}

            {(roleName || badges.length > 0) && (
              <div className="profile-card-chips" data-testid="profile-card-badges">
                <RoleChip data={data} t={t} />
                {badges.map((b) => (
                  <ProfileBadgeChip key={b.id} badge={b} />
                ))}
              </div>
            )}

            {(voiceRoom || activity) && (
              <div className="profile-card-activity" data-testid="profile-card-activity">
                {voiceRoom ? (
                  <>
                    <span className="profile-card-activity-icon" style={{ color: accent }}>
                      {voiceRoom.sharing ? <MonitorUp size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
                    </span>
                    <span>
                      {voiceRoom.sharing
                        ? t("profile.sharingIn", { channel: voiceRoom.channel_name })
                        : t("profile.inVoice", { channel: voiceRoom.channel_name })}
                    </span>
                  </>
                ) : activity ? (
                  <>
                    <span className="profile-card-activity-icon" style={{ color: accent }}>
                      {activity.kind === "screen_share" ? (
                        <MonitorUp size={15} aria-hidden="true" />
                      ) : activity.kind === "music" ? (
                        <Music2 size={15} aria-hidden="true" />
                      ) : (
                        <Volume2 size={15} aria-hidden="true" />
                      )}
                    </span>
                    <span>{t(`profile.activity.${activity.kind}`)}</span>
                  </>
                ) : null}
              </div>
            )}

            {joined && (
              <div className="profile-card-joined" data-testid="profile-card-joined" title={joinedFull}>
                <CalendarDays size={14} aria-hidden="true" />
                <span>{t("profile.memberSince", { date: joined })}</span>
              </div>
            )}
          </>
        )}

        {actions && <div className="profile-card-actions">{actions}</div>}
      </div>
    </article>
  );
}

function toCardData(p: PublicProfile): ProfileCardData {
  return {
    id: p.id,
    username: p.username,
    display_name: p.display_name,
    avatar_color: p.avatar_color,
    accent_color: p.accent_color,
    avatar_url: p.avatar_url ?? null,
    banner_url: p.banner_url ?? null,
    bio: p.bio ?? null,
    custom_status: p.custom_status ?? null,
    presence: p.presence,
    online: p.online,
    role: p.role,
    role_name: p.role_name,
    role_color: p.role_color,
    rank: p.rank,
    is_owner: p.is_owner,
    badges: p.badges,
    activity: p.activity ?? null,
    voice_room: p.voice_room ?? null,
    created_at: p.created_at,
  };
}

function placeCard(
  anchor: { top: number; left: number; right: number; bottom: number; width: number; height: number },
  cardW: number,
  cardH: number,
  vw: number,
  vh: number
): { top: number; left: number } {
  const gap = 12;
  const margin = 10;
  let left: number;
  if (vw >= 720) {
    const rightCandidate = anchor.right + gap;
    const leftCandidate = anchor.left - gap - cardW;
    if (rightCandidate + cardW <= vw - margin) left = rightCandidate;
    else if (leftCandidate >= margin) left = leftCandidate;
    else left = Math.max(margin, Math.min(vw - cardW - margin, anchor.left));
  } else {
    left = anchor.left + anchor.width / 2 - cardW / 2;
  }
  left = Math.max(margin, Math.min(vw - cardW - margin, left));
  let top = anchor.top + anchor.height / 2 - cardH / 2;
  const maxTop = Math.max(margin, vh - cardH - margin);
  top = Math.max(margin, Math.min(maxTop, top));
  return { top: Math.round(top), left: Math.round(left) };
}

/** Portal-mounted floating profile card driven by `store.profileCard`. */
export function ProfileCardHost() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const card = useStore((s) => s.profileCard);
  const closeProfile = useStore((s) => s.closeProfile);
  const profileRevision = useStore((s) => s.profileRevision);
  const fetchPublicProfile = useStore((s) => s.fetchPublicProfile);
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const channels = useStore((s) => s.channels);
  const activeChannelId = useStore((s) => s.activeChannelId);
  const selectChannel = useStore((s) => s.selectChannel);
  const insertComposerText = useStore((s) => s.insertComposerText);
  const openProfileEditor = useStore((s) => s.openProfileEditor);
  const friends = useStore((s) => s.friends);
  const openDmWithUser = useStore((s) => s.openDmWithUser);
  const sendFriendRequest = useStore((s) => s.sendFriendRequest);
  const acceptFriendRequest = useStore((s) => s.acceptFriendRequest);
  const declineFriendRequest = useStore((s) => s.declineFriendRequest);
  const removeFriend = useStore((s) => s.removeFriend);
  const blockUser = useStore((s) => s.blockUser);
  const unblockUser = useStore((s) => s.unblockUser);

  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [socialBusy, setSocialBusy] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const userId = card?.userId ?? null;

  useEffect(() => {
    setSocialBusy(null);
  }, [userId]);

  // Fetch the viewer-scoped public profile; refetch whenever the open target
  // or the profile revision changes (profile, presence, role or badge events).
  useEffect(() => {
    if (!userId) {
      setProfile(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setProfile((cur) => (cur && cur.id === userId ? cur : null));
    fetchPublicProfile(userId)
      .then((p) => {
        if (cancelled) return;
        setProfile(p);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setProfile(null);
        setLoading(false);
        const status =
          typeof e === "object" && e !== null && "status" in e ? Number((e as { status?: unknown }).status) : 0;
        setError(status === 404 ? t("profile.unavailable") : t("profile.loadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, profileRevision, fetchPublicProfile, t]);

  const reposition = useCallback(() => {
    const el = cardRef.current;
    const anchor = useStore.getState().profileCard?.anchor;
    if (!el || !anchor) return;
    const rect = el.getBoundingClientRect();
    const w = rect.width || 340;
    const h = el.scrollHeight || rect.height || 320;
    setPos(placeCard(anchor, w, h, window.innerWidth, window.innerHeight));
  }, []);

  // Measure and place after render; re-run when the content height changes.
  useLayoutEffect(() => {
    if (!card) {
      setPos(null);
      return;
    }
    reposition();
  }, [card, profile, loading, error, reposition]);

  useEffect(() => {
    if (!card) return;
    const onResize = () => reposition();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [card, reposition]);

  useEffect(() => {
    if (!card) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeProfile();
      }
    };
    const onDown = (e: MouseEvent) => {
      const el = cardRef.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) closeProfile();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [card, closeProfile]);

  useEffect(() => {
    if (card && cardRef.current) {
      // Move keyboard focus into the card for Esc/Tab interactions.
      cardRef.current.focus({ preventScroll: true });
    }
  }, [userId]);

  const targetChannel = useMemo(() => {
    if (!me) return null;
    const current = channels.find((c) => c.id === activeChannelId);
    if (current && current.kind === "text" && channelCan(me, current, "send_messages")) return current;
    return channels.find((c) => c.kind === "text" && channelCan(me, c, "send_messages")) ?? null;
  }, [channels, activeChannelId, me]);

  if (!card) return null;

  const isSelf = Boolean(me && profile && me.id === profile.id);
  const fallbackUser = userId ? users.find((u) => u.id === userId) ?? null : null;
  const data: ProfileCardData = profile
    ? toCardData(profile)
    : {
        id: userId ?? undefined,
        username: fallbackUser?.username ?? "",
        display_name: fallbackUser?.display_name ?? "",
        avatar_color: fallbackUser?.avatar_color ?? BRAND_ACCENT,
        accent_color: fallbackUser?.accent_color ?? BRAND_ACCENT,
        avatar_url: fallbackUser?.avatar_url ?? null,
      };

  const voiceChannelId = profile?.voice_room?.channel_id ?? null;
  const canGoToVoice = Boolean(voiceChannelId && channels.some((c) => c.id === voiceChannelId));

  const runSocial = async (kind: string, fn: () => Promise<unknown>) => {
    if (socialBusy) return;
    setSocialBusy(kind);
    try {
      await fn();
    } catch {
      // Store actions already surface a localized toast.
    } finally {
      setSocialBusy(null);
    }
  };

  const incomingReq =
    profile && !isSelf ? friends.incoming.find((r) => r.user.id === profile.id) ?? null : null;
  const relationship: "self" | "friends" | "blocked" | "incoming" | "outgoing" | "none" = !profile
    ? "none"
    : isSelf
      ? "self"
      : friends.friends.some((f) => f.user.id === profile.id)
        ? "friends"
        : friends.blocked.some((b) => b.user.id === profile.id)
          ? "blocked"
          : incomingReq
            ? "incoming"
            : friends.outgoing.some((r) => r.user.id === profile.id)
              ? "outgoing"
              : "none";

  const renderSocialAction = () => {
    if (!profile || relationship === "self") return null;
    const busy = socialBusy !== null;
    if (relationship === "friends") {
      return (
        <button
          type="button"
          className="btn btn-primary btn-sm profile-card-action"
          disabled={busy}
          onClick={() => {
            void runSocial("dm", async () => {
              const convId = await openDmWithUser(profile.id);
              if (convId) closeProfile();
            });
          }}
          data-testid="profile-dm-btn"
        >
          {socialBusy === "dm" ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : (
            <MessageSquare size={14} aria-hidden="true" />
          )}
          {t("profile.messageDm")}
        </button>
      );
    }
    if (relationship === "incoming" && incomingReq) {
      return (
        <>
          <button
            type="button"
            className="btn btn-primary btn-sm profile-card-action"
            disabled={busy}
            onClick={() => void runSocial("accept", () => acceptFriendRequest(incomingReq.id))}
            data-testid="profile-accept-btn"
          >
            {socialBusy === "accept" ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
            {t("friends.accept")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm profile-card-action"
            disabled={busy}
            onClick={() => void runSocial("decline", () => declineFriendRequest(incomingReq.id))}
            data-testid="profile-decline-btn"
          >
            <X size={14} aria-hidden="true" />
            {t("friends.decline")}
          </button>
        </>
      );
    }
    if (relationship === "outgoing") {
      return (
        <span className="tag tag-warn profile-card-friend-tag" data-testid="profile-request-sent">
          {t("friends.requestSent")}
        </span>
      );
    }
    if (relationship === "blocked") {
      return (
        <button
          type="button"
          className="btn btn-secondary btn-sm profile-card-action"
          disabled={busy}
          onClick={() => void runSocial("unblock", () => unblockUser(profile.id))}
          data-testid="profile-unblock-btn"
        >
          {socialBusy === "unblock" ? <Loader2 size={14} className="spin" /> : <UserPlus size={14} />}
          {t("friends.unblock")}
        </button>
      );
    }
    return (
      <button
        type="button"
        className="btn btn-primary btn-sm profile-card-action"
        disabled={busy}
        onClick={() => void runSocial("add", () => sendFriendRequest(profile.username))}
        data-testid="profile-add-friend-btn"
      >
        {socialBusy === "add" ? <Loader2 size={14} className="spin" /> : <UserPlus size={14} />}
        {t("profile.addFriend")}
      </button>
    );
  };

  const actions = profile ? (
    <>
      {isSelf ? (
        <button type="button" className="btn btn-primary btn-sm profile-card-action" onClick={() => openProfileEditor()}>
          <Pencil size={14} aria-hidden="true" />
          {t("profile.edit")}
        </button>
      ) : (
        <>
          {renderSocialAction()}
          <button
            type="button"
            className="btn btn-secondary btn-sm profile-card-action"
            disabled={!targetChannel}
            title={targetChannel ? undefined : t("profile.messageUnavailable")}
            onClick={() => {
              if (!targetChannel || !profile) return;
              selectChannel(targetChannel.id);
              insertComposerText(targetChannel.id, `<@${profile.id}> `);
              closeProfile();
            }}
          >
            <MessageSquare size={14} aria-hidden="true" />
            {t("profile.message")}
          </button>
        </>
      )}
      {!isSelf && relationship === "friends" && profile && (
        <>
          <button
            type="button"
            className="btn btn-secondary btn-sm profile-card-action"
            disabled={socialBusy !== null}
            onClick={() => void runSocial("remove", () => removeFriend(profile.id))}
            data-testid="profile-remove-friend-btn"
          >
            {socialBusy === "remove" ? <Loader2 size={14} className="spin" /> : <UserMinus size={14} />}
            {t("friends.remove")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm profile-card-action profile-card-danger"
            disabled={socialBusy !== null}
            onClick={() => void runSocial("block", () => blockUser(profile.id))}
            data-testid="profile-block-btn"
          >
            {socialBusy === "block" ? <Loader2 size={14} className="spin" /> : <Ban size={14} />}
            {t("friends.block")}
          </button>
        </>
      )}
      {!isSelf && relationship === "none" && profile && (
        <button
          type="button"
          className="btn btn-ghost btn-sm profile-card-action profile-card-danger"
          disabled={socialBusy !== null}
          onClick={() => void runSocial("block", () => blockUser(profile.id))}
          data-testid="profile-block-btn"
        >
          {socialBusy === "block" ? <Loader2 size={14} className="spin" /> : <Ban size={14} />}
          {t("friends.block")}
        </button>
      )}
      {!isSelf && canGoToVoice && voiceChannelId && (
        <button
          type="button"
          className="btn btn-secondary btn-sm profile-card-action"
          onClick={() => {
            selectChannel(voiceChannelId);
            closeProfile();
          }}
        >
          <Volume2 size={14} aria-hidden="true" />
          {t("profile.goToVoice")}
        </button>
      )}
    </>
  ) : undefined;

  return createPortal(
    <div
      ref={cardRef}
      className="profile-card-host"
      tabIndex={-1}
      style={{
        top: pos?.top ?? 0,
        left: pos?.left ?? 0,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <ProfileCardView
        data={data}
        onClose={closeProfile}
        actions={actions}
        loading={loading && !profile}
        error={error}
      />
    </div>,
    document.body
  );
}
