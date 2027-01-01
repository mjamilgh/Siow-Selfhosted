import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Award,
  Ban,
  Check,
  ChevronLeft,
  Copy,
  HardDrive,
  Hash,
  Image as ImageIcon,
  KeyRound,
  Link2,
  Loader2,
  MonitorSmartphone,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Save,
  ScrollText,
  Shield,
  ShieldCheck,
  Ticket,
  Trash2,
  UploadCloud,
  UserMinus,
  Users,
  Volume2,
  X,
} from "lucide-react";
import { Modal } from "./Modal";
import { Avatar } from "./Avatar";
import { BadgesTab } from "./BadgesTab";
import { emojiUrlFor, errText, useStore } from "../lib/store";
import {
  ALL_CHANNEL_PERMISSIONS,
  ALL_GLOBAL_PERMISSIONS,
  canManageChannel,
  hasGlobal,
} from "../lib/permissions";
import { formatBytes, formatDateTimeWithYear } from "../lib/format";
import { BRAND_ACCENT } from "../lib/profile";
import { formatNumber, useT, type Lang, type TFn } from "../i18n";
import type {
  Channel,
  ChannelPermissionMatrix,
  CustomEmoji,
  Invite,
  ModerationEvent,
  Role,
  SessionInfo,
  StorageFile,
  StorageReport,
} from "../lib/types";

type AdminTab =
  | "members"
  | "roles"
  | "badges"
  | "channels"
  | "emojis"
  | "invites"
  | "sessions"
  | "storage"
  | "audit";

const TAB_ORDER: AdminTab[] = [
  "members",
  "roles",
  "badges",
  "channels",
  "emojis",
  "invites",
  "sessions",
  "storage",
  "audit",
];

function emojiRetryAfterSecs(e: unknown): number | null {
  if (typeof e !== "object" || e === null) return null;
  const rec = e as { retryAfterSecs?: unknown; retryAt?: unknown };
  if (typeof rec.retryAfterSecs === "number" && Number.isFinite(rec.retryAfterSecs) && rec.retryAfterSecs > 0) {
    return Math.ceil(rec.retryAfterSecs);
  }
  if (typeof rec.retryAt === "number" && Number.isFinite(rec.retryAt)) {
    const secs = Math.ceil(rec.retryAt - Date.now() / 1000);
    if (secs > 0) return secs;
  }
  return null;
}

function formatEmojiRetryWait(secs: number, t: TFn, lang: Lang): string {
  const total = Math.max(1, Math.ceil(secs));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  const m = formatNumber(minutes, lang);
  const s = formatNumber(seconds, lang);
  if (minutes > 0 && seconds > 0) return t("admin.emoji.waitMinSec", { minutes: m, seconds: s });
  if (minutes > 0) return t("admin.emoji.waitMin", { minutes: m });
  return t("admin.emoji.waitSec", { seconds: s });
}

function describeEmojiError(e: unknown, t: TFn, lang: Lang): string {
  const raw = typeof e === "string" ? e : e instanceof Error ? e.message : String(e ?? "");
  const status =
    typeof e === "object" && e !== null && "status" in e ? Number((e as { status?: unknown }).status) : 0;
  const l = raw.toLowerCase();
  if (l.includes("name already exists")) return t("admin.emoji.errNameTaken");
  if (l.includes("shortcode is already taken")) return t("admin.emoji.errShortcodeTaken");
  if (l.includes("already been uploaded")) return t("admin.emoji.errDuplicateImage");
  if (l.includes("larger than the maximum allowed size") || status === 413) return t("admin.emoji.errTooLarge");
  if (l.includes("emoji name")) return t("admin.emoji.errNameRule");
  if (l.includes("shortcode")) return t("admin.emoji.errShortcodeRule");
  if (l.includes("too many") || l.includes("rate") || status === 429) {
    const wait = emojiRetryAfterSecs(e);
    if (wait !== null) return t("admin.emoji.errRateLimitRetry", { time: formatEmojiRetryWait(wait, t, lang) });
    return t("admin.emoji.errRateLimit");
  }
  if (status === 403 || l.includes("permission")) return t("admin.emoji.errForbidden");
  if (
    l.includes("png") ||
    l.includes("webp") ||
    l.includes("gif") ||
    l.includes("image") ||
    l.includes("unsupported") ||
    l.includes("corrupt") ||
    l.includes("invalid") ||
    l.includes("truncated") ||
    l.includes("too large") ||
    l.includes("checksum") ||
    l.includes("header") ||
    l.includes("pixel") ||
    l.includes("frame") ||
    l.includes("duration") ||
    l.includes("empty")
  ) {
    return t("admin.emoji.errInvalidImage");
  }
  return raw || t("common.error");
}

function fromUnix(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "";
  return new Date(secs * 1000).toISOString();
}

export function AdminModal({ open }: { open: boolean }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const me = useStore((s) => s.me);
  const globalPerms = useStore((s) => s.globalPerms);
  const channels = useStore((s) => s.channels);
  const openAdminModal = useStore((s) => s.openAdminModal);
  const refreshUsers = useStore((s) => s.refreshUsers);
  const [tab, setTab] = useState<AdminTab>("members");

  const allowed = useMemo(() => {
    if (!me) return [] as AdminTab[];
    if (me.is_owner) return TAB_ORDER;
    const can = (p: string) => globalPerms.includes(p);
    const anyChannelManage = channels.some((c) => Boolean(c.permissions?.manage_channel));
    const out: AdminTab[] = [];
    if (can("manage_roles") || can("manage_members") || can("ban_members")) out.push("members");
    if (can("manage_roles")) out.push("roles");
    if (can("manage_roles")) out.push("badges");
    if (can("manage_channels") || anyChannelManage) out.push("channels");
    if (can("manage_emojis")) out.push("emojis");
    if (can("manage_invites")) out.push("invites");
    // Any signed-in user may review and revoke their own sessions; administrators
    // with manage_sessions see everyone's devices.
    out.push("sessions");
    if (can("manage_storage")) out.push("storage");
    if (can("view_audit")) out.push("audit");
    return out;
  }, [me, globalPerms, channels]);

  useEffect(() => {
    if (!open) return;
    void refreshUsers().catch(() => {});
  }, [open, refreshUsers]);

  useEffect(() => {
    if (!open) return;
    if (allowed.length > 0 && !allowed.includes(tab)) setTab(allowed[0]);
  }, [open, allowed, tab]);

  const tabs: { id: AdminTab; label: string; icon: React.ReactNode }[] = [
    { id: "members", label: t("admin.tabMembers"), icon: <Users size={16} aria-hidden="true" /> },
    { id: "roles", label: t("admin.tabRoles"), icon: <ShieldCheck size={16} aria-hidden="true" /> },
    { id: "badges", label: t("admin.tabBadges"), icon: <Award size={16} aria-hidden="true" /> },
    { id: "channels", label: t("admin.tabChannels"), icon: <Hash size={16} aria-hidden="true" /> },
    { id: "emojis", label: t("admin.tabEmojis"), icon: <ImageIcon size={16} aria-hidden="true" /> },
    { id: "invites", label: t("admin.tabInvites"), icon: <Ticket size={16} aria-hidden="true" /> },
    { id: "sessions", label: t("admin.tabSessions"), icon: <MonitorSmartphone size={16} aria-hidden="true" /> },
    { id: "storage", label: t("admin.tabStorage"), icon: <HardDrive size={16} aria-hidden="true" /> },
    { id: "audit", label: t("admin.tabAudit"), icon: <ScrollText size={16} aria-hidden="true" /> },
  ];

  const visibleTabs = tabs.filter((x) => allowed.includes(x.id));
  const sessionsOnly = Boolean(
    me && !me.is_owner && visibleTabs.length === 1 && visibleTabs[0].id === "sessions"
  );

  return (
    <Modal
      open={open}
      onClose={() => openAdminModal(false)}
      title={sessionsOnly ? t("admin.mySessionsTitle") : t("admin.title")}
      icon={<Shield size={20} />}
      size="xl"
    >
      {visibleTabs.length === 0 ? (
        <div className="admin-empty">{t("admin.notAllowed")}</div>
      ) : (
        <div className="settings-shell admin-shell">
          <div className="tabs settings-tabs admin-tabs" role="tablist" aria-orientation="vertical">
            {visibleTabs.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={`tab ${tab === item.id ? "active" : ""}`}
                onClick={() => setTab(item.id)}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
          <div className="admin-content" role="tabpanel">
            {tab === "members" && <MembersTab />}
            {tab === "roles" && <RolesTab />}
            {tab === "badges" && <BadgesTab />}
            {tab === "channels" && <ChannelsTab />}
            {tab === "emojis" && <EmojisTab />}
            {tab === "invites" && <InvitesTab />}
            {tab === "sessions" && <SessionsTab />}
            {tab === "storage" && <StorageTab />}
            {tab === "audit" && <AuditTab />}
          </div>
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------- helpers

function LoadingBlock({ label }: { label: string }) {
  return (
    <div className="admin-state" role="status">
      <Loader2 size={18} className="spin" />
      <span>{label}</span>
    </div>
  );
}

function ErrorBlock({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry: () => void }) {
  return (
    <div className="admin-state admin-state-error" role="alert">
      <AlertTriangle size={18} />
      <span>{message}</span>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
        <RefreshCw size={14} />
        {retryLabel}
      </button>
    </div>
  );
}

function roleColor(role: Role | undefined): string {
  return role && /^#[0-9a-fA-F]{6}$/.test(role.color) ? role.color : "#99aab5";
}

// ------------------------------------------------------------------- members

function MembersTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const users = useStore((s) => s.users);
  const roles = useStore((s) => s.roles);
  const me = useStore((s) => s.me);
  const globalPerms = useStore((s) => s.globalPerms);
  const refreshUsers = useStore((s) => s.refreshUsers);
  const setUserRole = useStore((s) => s.setUserRole);
  const kickUser = useStore((s) => s.kickUser);
  const banUser = useStore((s) => s.banUser);
  const unbanUser = useStore((s) => s.unbanUser);
  const pushToast = useStore((s) => s.pushToast);

  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<{ userId: string; kind: "kick" | "ban"; reason: string; busy: boolean } | null>(
    null
  );
  const [unbanBusy, setUnbanBusy] = useState<string | null>(null);

  const canRoles = hasGlobal(me, globalPerms, "manage_roles");
  const canKick = hasGlobal(me, globalPerms, "manage_members");
  const canBan = hasGlobal(me, globalPerms, "ban_members");
  const myRank = me?.is_owner ? 100 : me?.rank ?? 0;

  const sorted = useMemo(() => {
    return users.slice().sort((a, b) => {
      if (a.is_owner !== b.is_owner) return a.is_owner ? -1 : 1;
      const ra = a.rank ?? (a.role ? 0 : 0);
      const rb = b.rank ?? 0;
      if (ra !== rb) return rb - ra;
      return a.display_name.localeCompare(b.display_name, lang === "fa" ? "fa" : "en");
    });
  }, [users, lang]);

  const assignableRoles = useMemo(() => {
    return roles
      .filter((r) => r.id !== "owner")
      .slice()
      .sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));
  }, [roles]);

  const roleById = useMemo(() => {
    const map = new Map<string, Role>();
    for (const r of roles) map.set(r.id, r);
    return map;
  }, [roles]);

  const outranks = (targetRank: number | undefined) => Boolean(me?.is_owner) || (targetRank ?? 0) < myRank;

  const onRoleChange = async (userId: string, roleId: string) => {
    setRoleBusy(userId);
    try {
      await setUserRole(userId, roleId);
      pushToast("success", t("admin.members.roleChanged"));
      void refreshUsers().catch(() => {});
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setRoleBusy(null);
    }
  };

  const confirmPending = async () => {
    if (!pending) return;
    setPending({ ...pending, busy: true });
    try {
      if (pending.kind === "kick") await kickUser(pending.userId, pending.reason.trim() || undefined);
      else await banUser(pending.userId, pending.reason.trim() || undefined);
      pushToast("success", t(pending.kind === "kick" ? "admin.members.kickedDone" : "admin.members.bannedDone"));
      setPending(null);
    } catch (e) {
      pushToast("error", errText(e));
      setPending((p) => (p ? { ...p, busy: false } : p));
    }
  };

  const onUnban = async (userId: string) => {
    setUnbanBusy(userId);
    try {
      await unbanUser(userId);
      pushToast("success", t("admin.members.unbannedDone"));
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setUnbanBusy(null);
    }
  };

  if (sorted.length === 0) {
    return <div className="admin-empty">{t("admin.members.empty")}</div>;
  }

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refreshUsers().catch(() => {})}>
          <RefreshCw size={14} />
          {t("common.refresh")}
        </button>
      </div>

      <div className="admin-list">
        {sorted.map((u) => {
          const isMe = u.id === me?.id;
          const role = roleById.get(u.role ?? "member");
          const color = roleColor(role);
          const rank = u.rank ?? role?.rank ?? 0;
          const canEditRole = canRoles && !u.is_owner && !isMe && outranks(rank);
          const canKickThis = canKick && !u.is_owner && !isMe && outranks(rank) && !u.kicked && !u.banned;
          const canBanThis = canBan && !u.is_owner && !isMe && outranks(rank) && !u.banned;
          const canUnbanThis = canBan && Boolean(u.banned);
          const confirming = pending?.userId === u.id ? pending : null;

          return (
            <div key={u.id} className={`admin-row admin-member ${u.banned || u.kicked ? "is-inactive" : ""}`}>
              <div className="admin-member-main">
                <Avatar user={u} size={38} online={u.online} />
                <div className="admin-member-text">
                  <div className="admin-member-name">
                    <span style={role && !u.is_owner ? { color } : undefined}>{u.display_name}</span>
                    {isMe && <span className="tag tag-you">{t("admin.members.you")}</span>}
                    {u.is_owner && <span className="tag tag-owner">{t("role.owner")}</span>}
                    {!u.is_owner && role && (
                      <span className="tag role-tag" style={{ color, borderColor: `${color}55` }}>
                        {t(`role.${role.id}`) !== `role.${role.id}` ? t(`role.${role.id}`) : role.name}
                      </span>
                    )}
                    {u.banned && <span className="tag tag-danger">{t("admin.members.bannedTag")}</span>}
                    {!u.banned && u.kicked && <span className="tag tag-warn">{t("admin.members.kickedTag")}</span>}
                  </div>
                  <div className="admin-member-sub">
                    <span className="ltr" dir="ltr">
                      @{u.username}
                    </span>
                    {u.banned && u.ban_reason && (
                      <span className="admin-member-reason" title={t("admin.members.banReason", { reason: u.ban_reason })}>
                        {t("admin.members.banReason", { reason: u.ban_reason })}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="admin-member-actions">
                {!u.is_owner && (
                  <label className="admin-role-select">
                    <span className="sr-only">{t("admin.members.role")}</span>
                    {canEditRole ? (
                      <select
                        className="input input-sm"
                        value={u.role ?? "member"}
                        disabled={roleBusy === u.id}
                        onChange={(e) => void onRoleChange(u.id, e.target.value)}
                        aria-label={t("admin.members.role")}
                      >
                        {!assignableRoles.some((r) => r.id === (u.role ?? "member")) && (
                          <option value={u.role ?? "member"}>{role?.name ?? u.role ?? "member"}</option>
                        )}
                        {assignableRoles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {t(`role.${r.id}`) !== `role.${r.id}` ? t(`role.${r.id}`) : r.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="admin-role-readonly">{role?.name ?? u.role ?? "member"}</span>
                    )}
                    {roleBusy === u.id && <Loader2 size={14} className="spin" />}
                  </label>
                )}
                {canKickThis && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setPending({ userId: u.id, kind: "kick", reason: "", busy: false })}
                  >
                    <UserMinus size={14} />
                    {t("admin.members.kick")}
                  </button>
                )}
                {canBanThis && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm btn-danger-ghost"
                    onClick={() => setPending({ userId: u.id, kind: "ban", reason: "", busy: false })}
                  >
                    <Ban size={14} />
                    {t("admin.members.ban")}
                  </button>
                )}
                {canUnbanThis && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={unbanBusy === u.id}
                    onClick={() => void onUnban(u.id)}
                  >
                    {unbanBusy === u.id ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                    {t("admin.members.unban")}
                  </button>
                )}
              </div>

              {confirming && (
                <div className="admin-confirm-box" role="alertdialog" aria-label={t("admin.confirm")}>
                  <div className="admin-confirm-text">
                    <AlertTriangle size={15} />
                    <span>
                      {t(confirming.kind === "kick" ? "admin.members.kickConfirm" : "admin.members.banConfirm", {
                        name: u.display_name,
                      })}
                    </span>
                  </div>
                  <div className="admin-confirm-controls">
                    <input
                      className="input input-sm"
                      value={confirming.reason}
                      maxLength={300}
                      placeholder={t("admin.members.reasonPlaceholder")}
                      aria-label={t("admin.members.reason")}
                      onChange={(e) => setPending({ ...confirming, reason: e.target.value })}
                      disabled={confirming.busy}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setPending(null)}
                      disabled={confirming.busy}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void confirmPending()}
                      disabled={confirming.busy}
                    >
                      {confirming.busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                      {t("admin.confirm")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// --------------------------------------------------------------------- roles

interface RoleEditorState {
  id: string | null;
  name: string;
  color: string;
  rank: number;
  global: string[];
  channel: string[];
}

function RolesTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const roles = useStore((s) => s.roles);
  const me = useStore((s) => s.me);
  const createRole = useStore((s) => s.createRole);
  const updateRole = useStore((s) => s.updateRole);
  const deleteRole = useStore((s) => s.deleteRole);
  const pushToast = useStore((s) => s.pushToast);

  const [editor, setEditor] = useState<RoleEditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const sorted = useMemo(
    () => roles.slice().sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name)),
    [roles]
  );

  const myRank = me?.is_owner ? 100 : me?.rank ?? 0;

  const startCreate = () => {
    const suggestedRank = Math.max(0, Math.min(90, me?.is_owner ? 10 : myRank - 1));
    setEditor({
      id: null,
      name: "",
      color: BRAND_ACCENT,
      rank: suggestedRank,
      global: [],
      channel: ["view_channel", "send_messages", "edit_own_messages", "delete_own_messages", "add_reactions"],
    });
    setConfirmDelete(null);
  };

  const startEdit = (role: Role) => {
    setEditor({
      id: role.id,
      name: role.name,
      color: roleColor(role),
      rank: role.rank,
      global: [...role.global_permissions],
      channel: [...role.channel_permissions],
    });
    setConfirmDelete(null);
  };

  const toggle = (field: "global" | "channel", value: string) => {
    setEditor((cur) => {
      if (!cur) return cur;
      const list = cur[field];
      const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
      return { ...cur, [field]: next };
    });
  };

  const save = async () => {
    if (!editor) return;
    const name = editor.name.trim();
    if (!name) return;
    const rank = Number(editor.rank);
    if (!Number.isFinite(rank) || rank < 0 || rank > 90) return;
    setSaving(true);
    try {
      const input = {
        name,
        color: editor.color,
        rank: Math.round(rank),
        global_permissions: editor.global,
        channel_permissions: editor.channel,
      };
      if (editor.id) {
        await updateRole(editor.id, input);
        pushToast("success", t("admin.roles.updated"));
      } else {
        await createRole(input);
        pushToast("success", t("admin.roles.created"));
      }
      setEditor(null);
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async (id: string) => {
    setDeleting(id);
    try {
      await deleteRole(id);
      pushToast("success", t("admin.roles.deleted"));
      setConfirmDelete(null);
      if (editor?.id === id) setEditor(null);
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setDeleting(null);
    }
  };

  const editorRankError = editor && (!Number.isFinite(editor.rank) || editor.rank < 0 || editor.rank > 90);
  const editorNameError = editor && editor.name.trim().length === 0;
  const editorBlocked = Boolean(editor && !me?.is_owner && editor.rank >= myRank);

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <span className="field-hint">{t("admin.roles.builtinHint")}</span>
        <button type="button" className="btn btn-primary btn-sm" onClick={startCreate} disabled={Boolean(editor)}>
          <Plus size={15} />
          {t("admin.roles.add")}
        </button>
      </div>

      <div className="admin-list">
        {sorted.map((role) => {
          const system = role.system;
          const builtinKey = `role.${role.id}`;
          const builtinLabel = t(builtinKey);
          const label = builtinLabel !== builtinKey ? builtinLabel : role.name;
          const color = roleColor(role);
          const editable = !system && (Boolean(me?.is_owner) || role.rank < myRank);
          return (
            <div key={role.id} className="admin-row admin-role">
              <div className="admin-role-head">
                <span className="role-dot" style={{ background: color }} aria-hidden="true" />
                <div className="admin-role-title">
                  <strong style={{ color: system ? undefined : color }}>{label}</strong>
                  {role.name !== label && <span className="admin-role-alias">{role.name}</span>}
                  {system && <span className="tag tag-system">{t("admin.roles.system")}</span>}
                </div>
                <span className="admin-rank-badge" title={t("admin.roles.rank")}>
                  #{formatNumber(role.rank, lang)}
                </span>
                {editable && (
                  <div className="admin-role-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => startEdit(role)}
                      disabled={Boolean(editor)}
                    >
                      <Pencil size={13} />
                      {t("admin.channels.edit")}
                    </button>
                    {confirmDelete !== role.id && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm btn-danger-ghost"
                        onClick={() => setConfirmDelete(role.id)}
                        disabled={Boolean(editor)}
                      >
                        <Trash2 size={13} />
                        {t("admin.roles.delete")}
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="admin-role-perms">
                {role.global_permissions.length > 0 && (
                  <div className="perm-chip-group">
                    <span className="perm-chip-label">{t("admin.roles.globalPerms")}</span>
                    {role.global_permissions.map((p) => (
                      <span key={p} className="perm-chip">
                        {permLabel(t, "g", p)}
                      </span>
                    ))}
                  </div>
                )}
                {role.channel_permissions.length > 0 && (
                  <div className="perm-chip-group">
                    <span className="perm-chip-label">{t("admin.roles.channelPerms")}</span>
                    {role.channel_permissions.map((p) => (
                      <span key={p} className="perm-chip">
                        {permLabel(t, "c", p)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {confirmDelete === role.id && (
                <div className="admin-confirm-box" role="alertdialog">
                  <div className="admin-confirm-text">
                    <AlertTriangle size={15} />
                    <span>{t("admin.roles.deleteConfirm", { name: role.name })}</span>
                  </div>
                  <div className="admin-confirm-controls">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setConfirmDelete(null)}
                      disabled={deleting === role.id}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void doDelete(role.id)}
                      disabled={deleting === role.id}
                    >
                      {deleting === role.id ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                      {t("admin.roles.delete")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {editor && (
        <div className="admin-editor" role="form" aria-label={editor.id ? t("admin.roles.edit") : t("admin.roles.add")}>
          <div className="admin-editor-head">
            <h3>{editor.id ? t("admin.roles.edit") : t("admin.roles.add")}</h3>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setEditor(null)}
              aria-label={t("common.cancel")}
              disabled={saving}
            >
              <X size={18} />
            </button>
          </div>
          <div className="form-grid three">
            <label className="field">
              <span>{t("admin.roles.name")}</span>
              <input
                className="input"
                value={editor.name}
                maxLength={32}
                onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                disabled={saving}
              />
            </label>
            <label className="field">
              <span>{t("admin.roles.color")}</span>
              <div className="role-color-field">
                <input
                  type="color"
                  className="role-color-input"
                  value={roleColor({ color: editor.color } as Role)}
                  onChange={(e) => setEditor({ ...editor, color: e.target.value })}
                  disabled={saving}
                  aria-label={t("admin.roles.color")}
                />
                <code className="ltr" dir="ltr">
                  {editor.color}
                </code>
              </div>
            </label>
            <label className="field">
              <span>{t("admin.roles.rank")}</span>
              <input
                className="input ltr"
                dir="ltr"
                type="number"
                min={0}
                max={90}
                value={Number.isFinite(editor.rank) ? editor.rank : 0}
                onChange={(e) => setEditor({ ...editor, rank: Number(e.target.value) })}
                disabled={saving}
              />
            </label>
          </div>
          <p className="field-hint">{t("admin.roles.rankHint")}</p>
          {(editorRankError || editorNameError || editorBlocked) && (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              <span>{t("admin.roles.rankHint")}</span>
            </div>
          )}

          <div className="perm-editor-grid">
            <fieldset className="perm-fieldset">
              <legend>{t("admin.roles.globalPerms")}</legend>
              {ALL_GLOBAL_PERMISSIONS.map((perm) => (
                <label key={perm} className="check perm-check">
                  <input
                    type="checkbox"
                    checked={editor.global.includes(perm)}
                    onChange={() => toggle("global", perm)}
                    disabled={saving}
                  />
                  <span>{permLabel(t, "g", perm)}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className="perm-fieldset">
              <legend>{t("admin.roles.channelPerms")}</legend>
              {ALL_CHANNEL_PERMISSIONS.map((perm) => (
                <label key={perm} className="check perm-check">
                  <input
                    type="checkbox"
                    checked={editor.channel.includes(perm)}
                    onChange={() => toggle("channel", perm)}
                    disabled={saving}
                  />
                  <span>{permLabel(t, "c", perm)}</span>
                </label>
              ))}
            </fieldset>
          </div>

          <div className="admin-editor-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setEditor(null)} disabled={saving}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void save()}
              disabled={saving || Boolean(editorNameError) || Boolean(editorRankError)}
            >
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
              {editor.id ? t("admin.roles.save") : t("admin.roles.create")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function permLabel(t: TFn, kind: "g" | "c", perm: string): string {
  const key = `perm.${kind}.${perm}`;
  const label = t(key);
  return label === key ? perm : label;
}

function auditLabel(t: TFn, action: string): string {
  const map: Record<string, string> = {
    "member.kick": "admin.audit.event.member.kick",
    "member.ban": "admin.audit.event.member.ban",
    "member.unban": "admin.audit.event.member.unban",
    "member.role": "admin.audit.event.member.role",
    "member.join": "admin.audit.event.member.join",
    "role.create": "admin.audit.event.role.create",
    "role.update": "admin.audit.event.role.update",
    "role.delete": "admin.audit.event.role.delete",
    "channel.create": "admin.audit.event.channel.create",
    "channel.update": "admin.audit.event.channel.update",
    "channel.delete": "admin.audit.event.channel.delete",
    "channel.permissions": "admin.audit.event.channel.permissions",
    "message.delete": "admin.audit.event.message.delete",
    "session.revoke": "admin.audit.event.session.revoke",
    "storage.delete": "admin.audit.event.storage.delete",
    "storage.cleanup": "admin.audit.event.storage.cleanup",
    "invite.create": "admin.audit.event.invite.create",
    "invite.revoke": "admin.audit.event.invite.revoke",
  };
  const key = map[action];
  return key ? t(key) : action;
}

// ------------------------------------------------------------------ channels

function ChannelsTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const me = useStore((s) => s.me);
  const globalPerms = useStore((s) => s.globalPerms);
  const createChannel = useStore((s) => s.createChannel);
  const updateChannel = useStore((s) => s.updateChannel);
  const deleteChannel = useStore((s) => s.deleteChannel);
  const pushToast = useStore((s) => s.pushToast);

  const canCreate = hasGlobal(me, globalPerms, "manage_channels");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"text" | "voice">("text");
  const [newTopic, setNewTopic] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editTopic, setEditTopic] = useState("");
  const [editBusy, setEditBusy] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState<string | null>(null);

  const [permChannelId, setPermChannelId] = useState<string | null>(null);

  const sorted = useMemo(
    () => channels.slice().sort((a, b) => (a.kind === b.kind ? a.position - b.position : a.kind === "text" ? -1 : 1)),
    [channels]
  );

  if (permChannelId) {
    return (
      <ChannelPermissionsEditor
        channelId={permChannelId}
        onBack={() => setPermChannelId(null)}
      />
    );
  }

  const startEdit = (ch: Channel) => {
    setEditingId(ch.id);
    setEditName(ch.name);
    setEditTopic(ch.topic ?? "");
    setConfirmDelete(null);
  };

  const submitCreate = async () => {
    const name = newName.trim();
    if (!name) return;
    setCreateBusy(true);
    try {
      await createChannel(name, newKind, newTopic.trim() || undefined);
      pushToast("success", t("admin.channels.created"));
      setCreating(false);
      setNewName("");
      setNewKind("text");
      setNewTopic("");
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setCreateBusy(false);
    }
  };

  const submitEdit = async (id: string) => {
    const name = editName.trim();
    if (!name) return;
    setEditBusy(true);
    try {
      await updateChannel(id, { name, topic: editTopic.trim() });
      pushToast("success", t("admin.channels.updated"));
      setEditingId(null);
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setEditBusy(false);
    }
  };

  const doDelete = async (id: string) => {
    setDeleteBusy(id);
    try {
      await deleteChannel(id);
      pushToast("success", t("admin.channels.deleted"));
      setConfirmDelete(null);
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setDeleteBusy(null);
    }
  };

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <span className="field-hint">{t("admin.channels.permissionsHint")}</span>
        {canCreate && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setCreating((v) => !v);
              setEditingId(null);
            }}
          >
            <Plus size={15} />
            {t("admin.channels.add")}
          </button>
        )}
      </div>

      {creating && (
        <div className="admin-editor" role="form" aria-label={t("admin.channels.add")}>
          <div className="admin-editor-head">
            <h3>{t("admin.channels.add")}</h3>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setCreating(false)}
              aria-label={t("common.cancel")}
              disabled={createBusy}
            >
              <X size={18} />
            </button>
          </div>
          <div className="form-grid three">
            <label className="field">
              <span>{t("admin.channels.name")}</span>
              <input
                className="input ltr"
                dir="ltr"
                value={newName}
                maxLength={40}
                placeholder="general"
                onChange={(e) => setNewName(e.target.value)}
                disabled={createBusy}
              />
            </label>
            <label className="field">
              <span>{t("admin.channels.kind")}</span>
              <select
                className="input"
                value={newKind}
                onChange={(e) => setNewKind(e.target.value === "voice" ? "voice" : "text")}
                disabled={createBusy}
              >
                <option value="text">{t("admin.channels.kindText")}</option>
                <option value="voice">{t("admin.channels.kindVoice")}</option>
              </select>
            </label>
            <label className="field">
              <span>{t("admin.channels.topic")}</span>
              <input
                className="input"
                value={newTopic}
                maxLength={300}
                onChange={(e) => setNewTopic(e.target.value)}
                disabled={createBusy}
              />
            </label>
          </div>
          <div className="admin-editor-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setCreating(false)} disabled={createBusy}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void submitCreate()}
              disabled={createBusy || newName.trim().length === 0}
            >
              {createBusy ? <Loader2 size={15} className="spin" /> : <Plus size={15} />}
              {t("admin.channels.create")}
            </button>
          </div>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="admin-empty">{t("admin.channels.empty")}</div>
      ) : (
        <div className="admin-list">
          {sorted.map((ch) => {
            const manages = canManageChannel(me, ch, globalPerms);
            const isEditing = editingId === ch.id;
            const confirming = confirmDelete === ch.id;
            return (
              <div key={ch.id} className="admin-row admin-channel">
                <div className="admin-channel-main">
                  <span className="admin-channel-icon" aria-hidden="true">
                    {ch.kind === "text" ? <Hash size={18} /> : <Volume2 size={18} />}
                  </span>
                  {isEditing ? (
                    <div className="admin-channel-edit-form">
                      <input
                        className="input input-sm ltr"
                        dir="ltr"
                        value={editName}
                        maxLength={40}
                        aria-label={t("admin.channels.name")}
                        onChange={(e) => setEditName(e.target.value)}
                        disabled={editBusy}
                      />
                      <input
                        className="input input-sm"
                        value={editTopic}
                        maxLength={300}
                        placeholder={t("admin.channels.topic")}
                        aria-label={t("admin.channels.topic")}
                        onChange={(e) => setEditTopic(e.target.value)}
                        disabled={editBusy}
                      />
                    </div>
                  ) : (
                    <div className="admin-channel-text">
                      <strong className="ltr" dir="ltr">
                        {ch.kind === "text" ? `#${ch.name}` : ch.name}
                      </strong>
                      <span className="admin-channel-meta">
                        {ch.kind === "text" ? t("admin.channels.kindText") : t("admin.channels.kindVoice")}
                        {ch.topic ? ` · ${ch.topic}` : ""}
                      </span>
                    </div>
                  )}
                </div>
                <div className="admin-channel-actions">
                  {isEditing ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setEditingId(null)}
                        disabled={editBusy}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void submitEdit(ch.id)}
                        disabled={editBusy || editName.trim().length === 0}
                      >
                        {editBusy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
                        {t("admin.channels.save")}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setPermChannelId(ch.id)}
                        disabled={!manages}
                      >
                        <KeyRound size={14} />
                        {t("admin.channels.permissions")}
                      </button>
                      {manages && (
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => startEdit(ch)}>
                          <Pencil size={14} />
                          {t("admin.channels.edit")}
                        </button>
                      )}
                      {manages && !confirming && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm btn-danger-ghost"
                          onClick={() => setConfirmDelete(ch.id)}
                        >
                          <Trash2 size={14} />
                          {t("admin.channels.delete")}
                        </button>
                      )}
                    </>
                  )}
                </div>
                {confirming && (
                  <div className="admin-confirm-box" role="alertdialog">
                    <div className="admin-confirm-text">
                      <AlertTriangle size={15} />
                      <span>{t("admin.channels.deleteConfirm", { name: ch.kind === "text" ? `#${ch.name}` : ch.name })}</span>
                    </div>
                    <div className="admin-confirm-controls">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirmDelete(null)}
                        disabled={deleteBusy === ch.id}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void doDelete(ch.id)}
                        disabled={deleteBusy === ch.id}
                      >
                        {deleteBusy === ch.id ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                        {t("admin.channels.delete")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

type TriState = "" | "allow" | "deny";

function triFromAllow(allow: boolean | null): TriState {
  return allow === true ? "allow" : allow === false ? "deny" : "";
}

function allowFromTri(v: TriState): boolean | null {
  return v === "allow" ? true : v === "deny" ? false : null;
}

function ChannelPermissionsEditor({ channelId, onBack }: { channelId: string; onBack: () => void }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const channels = useStore((s) => s.channels);
  const loadChannelPermissions = useStore((s) => s.loadChannelPermissions);
  const setChannelPermissions = useStore((s) => s.setChannelPermissions);
  const pushToast = useStore((s) => s.pushToast);

  const channel = channels.find((c) => c.id === channelId);
  const channelName = channel ? (channel.kind === "text" ? `#${channel.name}` : channel.name) : "";

  const [matrix, setMatrix] = useState<ChannelPermissionMatrix | null>(null);
  const [initial, setInitial] = useState<Record<string, TriState>>({});
  const [draft, setDraft] = useState<Record<string, TriState>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const keyOf = (targetType: string, targetId: string, permission: string) =>
    `${targetType}:${targetId}:${permission}`;

  const applyMatrix = useCallback((m: ChannelPermissionMatrix) => {
    const values: Record<string, TriState> = {};
    for (const e of m.entries) values[keyOf(e.target_type, e.target_id, e.permission)] = triFromAllow(e.allow);
    setMatrix(m);
    setInitial(values);
    setDraft(values);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const m = await loadChannelPermissions(channelId);
      applyMatrix(m);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [channelId, loadChannelPermissions, applyMatrix]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirtyKeys = useMemo(() => {
    if (!matrix) return [] as string[];
    const out: string[] = [];
    for (const e of matrix.entries) {
      const k = keyOf(e.target_type, e.target_id, e.permission);
      if ((draft[k] ?? "") !== (initial[k] ?? "")) out.push(k);
    }
    return out;
  }, [matrix, draft, initial]);

  const groups = useMemo(() => {
    if (!matrix) return { roles: [] as { id: string; name: string }[], users: [] as { id: string; name: string }[] };
    const seenRole = new Set<string>();
    const seenUser = new Set<string>();
    const roles: { id: string; name: string }[] = [];
    const users: { id: string; name: string }[] = [];
    for (const e of matrix.entries) {
      if (e.target_type === "role" && !seenRole.has(e.target_id)) {
        seenRole.add(e.target_id);
        roles.push({ id: e.target_id, name: roleDisplayName(t, e.target_id, e.target_name) });
      }
      if (e.target_type === "user" && !seenUser.has(e.target_id)) {
        seenUser.add(e.target_id);
        users.push({ id: e.target_id, name: e.target_name });
      }
    }
    return { roles, users };
  }, [matrix, t]);

  const setTri = (targetType: string, targetId: string, permission: string, value: TriState) => {
    const k = keyOf(targetType, targetId, permission);
    setDraft((cur) => ({ ...cur, [k]: value }));
  };

  const save = async () => {
    if (!matrix) return;
    const entries: { target_type: "role" | "user"; target_id: string; permission: string; allow: boolean | null }[] = [];
    for (const e of matrix.entries) {
      const k = keyOf(e.target_type, e.target_id, e.permission);
      const next = draft[k] ?? "";
      const prev = initial[k] ?? "";
      if (next === prev) continue;
      entries.push({
        target_type: e.target_type as "role" | "user",
        target_id: e.target_id,
        permission: e.permission,
        allow: allowFromTri(next),
      });
    }
    if (entries.length === 0) {
      onBack();
      return;
    }
    setSaving(true);
    try {
      const updated = await setChannelPermissions(channelId, entries);
      applyMatrix(updated);
      pushToast("success", t("admin.channels.permissionsSaved"));
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setSaving(false);
    }
  };

  const triLabel = (v: TriState) =>
    v === "allow" ? t("admin.channels.allow") : v === "deny" ? t("admin.channels.deny") : t("admin.channels.inherit");

  const overrideCount = (targetType: string, targetId: string) => {
    if (!matrix) return 0;
    let n = 0;
    for (const e of matrix.entries) {
      if (e.target_type !== targetType || e.target_id !== targetId) continue;
      const v = draft[keyOf(targetType, targetId, e.permission)] ?? "";
      if (v !== "") n++;
    }
    return n;
  };

  const renderTarget = (targetType: "role" | "user", targetId: string, name: string) => {
    if (!matrix) return null;
    const perms = matrix.permissions;
    const overrides = overrideCount(targetType, targetId);
    return (
      <details key={`${targetType}:${targetId}`} className="perm-target">
        <summary className="perm-target-summary">
          <span className="perm-target-name">{name}</span>
          {targetType === "role" && (
            <span className="perm-target-kind">{t("admin.channels.rolesGroup")}</span>
          )}
          {overrides > 0 && (
            <span className="perm-target-count" dir="ltr">
              {formatNumber(overrides, lang)} / {formatNumber(perms.length, lang)}
            </span>
          )}
        </summary>
        <div className="perm-matrix-grid">
          {perms.map((perm) => {
            const k = keyOf(targetType, targetId, perm);
            const value = draft[k] ?? "";
            return (
              <div key={perm} className="perm-matrix-row">
                <span className="perm-matrix-label">{permLabel(t, "c", perm)}</span>
                <div className="tri-toggle" role="group" aria-label={permLabel(t, "c", perm)}>
                  {(["", "allow", "deny"] as TriState[]).map((opt) => (
                    <button
                      key={opt || "inherit"}
                      type="button"
                      className={`tri-btn tri-${opt || "inherit"} ${value === opt ? "active" : ""}`}
                      aria-pressed={value === opt}
                      onClick={() => setTri(targetType, targetId, perm, opt)}
                      disabled={saving}
                    >
                      {triLabel(opt)}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </details>
    );
  };

  return (
    <div className="admin-section perm-editor">
      <div className="admin-toolbar">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          <ChevronLeft size={15} className="flip-rtl" />
          {t("admin.channels.back")}
        </button>
        <h3 className="perm-editor-title">
          {channelName
            ? t("admin.channels.permissionsTitle", { name: channelName })
            : t("admin.channels.permissionsTitleGeneric")}
        </h3>
      </div>
      <p className="field-hint">{t("admin.channels.permissionsHint")}</p>
      <div className="notice notice-info">
        <ShieldCheck size={15} />
        <span>{t("admin.channels.ownerFixed")}</span>
      </div>

      {loading ? (
        <LoadingBlock label={t("admin.loading")} />
      ) : error ? (
        <ErrorBlock message={t("admin.failed", { error: error })} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : matrix ? (
        <>
          <div className="perm-groups">
            <section className="perm-group">
              <h4>{t("admin.channels.rolesGroup")}</h4>
              {groups.roles.map((r) => renderTarget("role", r.id, r.name))}
            </section>
            <section className="perm-group">
              <h4>{t("admin.channels.usersGroup")}</h4>
              {groups.users.length === 0 ? (
                <div className="admin-empty">{t("admin.members.empty")}</div>
              ) : (
                groups.users.map((u) => renderTarget("user", u.id, u.name))
              )}
            </section>
          </div>
          <div className="admin-editor-actions perm-save-bar">
            <button type="button" className="btn btn-ghost" onClick={onBack} disabled={saving}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void save()}
              disabled={saving || dirtyKeys.length === 0}
            >
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
              {t("admin.channels.savePermissions")}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function roleDisplayName(t: TFn, roleId: string, fallback: string): string {
  const key = `role.${roleId}`;
  const label = t(key);
  return label !== key ? label : fallback;
}

// ------------------------------------------------------------------ invites

function inviteStateLabel(t: TFn, state: string | undefined): string {
  switch (state) {
    case "active":
      return t("admin.invites.st.active");
    case "exhausted":
      return t("admin.invites.st.exhausted");
    case "expired":
      return t("admin.invites.st.expired");
    case "revoked":
      return t("admin.invites.st.revoked");
    default:
      return state ?? "";
  }
}

function InvitesTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const loadInvites = useStore((s) => s.loadInvites);
  const createInvite = useStore((s) => s.createInvite);
  const revokeInvite = useStore((s) => s.revokeInvite);
  const pushToast = useStore((s) => s.pushToast);

  const [invites, setInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [expiry, setExpiry] = useState<string>("604800");
  const [maxUses, setMaxUses] = useState<string>("");
  const [note, setNote] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setInvites(await loadInvites(true));
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [loadInvites]);

  useEffect(() => {
    void load();
  }, [load]);

  const maxUsesError = maxUses.trim() !== "" && (!/^\d+$/.test(maxUses.trim()) || Number(maxUses.trim()) > 100000);

  const submitCreate = async () => {
    if (maxUsesError) return;
    setCreating(true);
    try {
      const expiresInSecs = expiry === "never" ? null : Number(expiry);
      const parsedMax = maxUses.trim() === "" ? undefined : Number(maxUses.trim());
      await createInvite({
        expiresInSecs,
        maxUses: parsedMax,
        note: note.trim() || null,
      });
      pushToast("success", t("admin.invites.createdDone"));
      setNote("");
      setMaxUses("");
      await load();
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setCreating(false);
    }
  };

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      pushToast("success", t("admin.invites.copied"));
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  const copyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      pushToast("success", t("admin.invites.linkCopied"));
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  const doRevoke = async (code: string) => {
    setRevoking(code);
    try {
      await revokeInvite(code);
      pushToast("success", t("admin.invites.revoked"));
      setConfirmRevoke(null);
      await load();
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setRevoking(null);
    }
  };

  return (
    <div className="admin-section">
      <div className="admin-editor" role="form" aria-label={t("admin.invites.create")}>
        <div className="admin-editor-head">
          <h3>{t("admin.invites.create")}</h3>
        </div>
        <div className="form-grid three">
          <label className="field">
            <span>{t("admin.invites.expiry")}</span>
            <select className="input" value={expiry} onChange={(e) => setExpiry(e.target.value)} disabled={creating}>
              <option value="never">{t("admin.invites.expiryNever")}</option>
              <option value="3600">{t("admin.invites.expiry1h")}</option>
              <option value="86400">{t("admin.invites.expiry1d")}</option>
              <option value="604800">{t("admin.invites.expiry7d")}</option>
              <option value="2592000">{t("admin.invites.expiry30d")}</option>
            </select>
          </label>
          <label className="field">
            <span>{t("admin.invites.maxUses")}</span>
            <input
              className="input ltr"
              dir="ltr"
              inputMode="numeric"
              value={maxUses}
              placeholder={t("admin.invites.singleUse")}
              onChange={(e) => setMaxUses(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
              disabled={creating}
            />
            <small className="field-hint">{t("admin.invites.maxUsesHint")}</small>
          </label>
          <label className="field">
            <span>{t("admin.invites.note")}</span>
            <input
              className="input"
              value={note}
              maxLength={120}
              placeholder={t("admin.invites.notePlaceholder")}
              onChange={(e) => setNote(e.target.value)}
              disabled={creating}
            />
          </label>
        </div>
        <div className="admin-editor-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void submitCreate()}
            disabled={creating || maxUsesError}
          >
            {creating ? <Loader2 size={15} className="spin" /> : <Plus size={15} />}
            {t("admin.invites.create")}
          </button>
        </div>
      </div>

      {loading ? (
        <LoadingBlock label={t("admin.loading")} />
      ) : error ? (
        <ErrorBlock message={t("admin.failed", { error: error })} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : invites.length === 0 ? (
        <div className="admin-empty">{t("admin.invites.empty")}</div>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t("admin.invites.code")}</th>
                <th>{t("admin.invites.state")}</th>
                <th>{t("admin.invites.uses")}</th>
                <th>{t("admin.invites.expires")}</th>
                <th>{t("admin.invites.created")}</th>
                <th>{t("admin.invites.createdBy")}</th>
                <th>{t("admin.invites.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {invites.map((inv) => {
                const active = inv.state === "active";
                const usesLimit = inv.max_uses ?? 1;
                return (
                  <tr key={inv.code} className={active ? "" : "is-inactive"}>
                    <td>
                      <div className="invite-code-cell">
                        <code className="invite-code ltr" dir="ltr">
                          {inv.code}
                        </code>
                        {inv.invite_url && (
                          <span className="invite-url ltr" dir="ltr" title={inv.invite_url}>
                            {inv.invite_url}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <span className={`tag invite-state invite-${inv.state ?? "unknown"}`}>
                        {inviteStateLabel(t, inv.state)}
                      </span>
                    </td>
                    <td>
                      <span dir="ltr">
                        {formatNumber(inv.uses ?? 0, lang)} /{" "}
                        {usesLimit === 0 ? t("admin.invites.unlimited") : formatNumber(usesLimit, lang)}
                      </span>
                    </td>
                    <td>
                      {inv.expires_at
                        ? formatDateTimeWithYear(fromUnix(inv.expires_at), lang)
                        : t("admin.invites.neverExpires")}
                    </td>
                    <td>{inv.created_at ? formatDateTimeWithYear(inv.created_at, lang) : "—"}</td>
                    <td>{inv.created_by_name ?? "—"}</td>
                    <td>
                      <div className="admin-table-actions">
                        {inv.invite_url && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => void copyLink(inv.invite_url!)}
                            title={t("admin.invites.copyLink")}
                          >
                            <Link2 size={13} />
                            {t("admin.invites.copyLink")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => void copyCode(inv.code)}
                          title={t("admin.invites.copy")}
                        >
                          <Copy size={13} />
                          {inv.invite_url ? t("admin.invites.copy") : t("admin.copy")}
                        </button>
                        {active && confirmRevoke !== inv.code && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm btn-danger-ghost"
                            onClick={() => setConfirmRevoke(inv.code)}
                          >
                            <Ban size={13} />
                            {t("admin.invites.revoke")}
                          </button>
                        )}
                      </div>
                      {confirmRevoke === inv.code && (
                        <div className="admin-inline-confirm" role="alertdialog">
                          <span>{t("admin.invites.revokeConfirm", { code: inv.code })}</span>
                          <div className="admin-table-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => setConfirmRevoke(null)}
                              disabled={revoking === inv.code}
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => void doRevoke(inv.code)}
                              disabled={revoking === inv.code}
                            >
                              {revoking === inv.code ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                              {t("admin.confirm")}
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- sessions

function SessionsTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const loadSessions = useStore((s) => s.loadSessions);
  const revokeSession = useStore((s) => s.revokeSession);
  const pushToast = useStore((s) => s.pushToast);

  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await loadSessions();
      // Online first, then most recently active.
      list.sort((a, b) => Number(b.online) - Number(a.online) || b.last_seen_at - a.last_seen_at);
      setSessions(list);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [loadSessions]);

  useEffect(() => {
    void load();
  }, [load]);

  const doRevoke = async (id: string) => {
    setBusy(id);
    try {
      await revokeSession(id);
      pushToast("success", t("admin.sessions.revoked"));
      setConfirm(null);
      await load();
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setBusy(null);
    }
  };

  const sessionLabel = (s: SessionInfo) => {
    const clientName = s.client_name?.trim() || t("admin.sessions.unknownClient");
    if (!s.display_name || !s.username) return clientName;
    return `${s.display_name} · ${clientName} (${s.platform || "—"})`;
  };

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <span className="field-hint">{t("admin.sessions.hint")}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} />
          {t("common.refresh")}
        </button>
      </div>

      {loading ? (
        <LoadingBlock label={t("admin.loading")} />
      ) : error ? (
        <ErrorBlock message={t("admin.failed", { error: error })} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : sessions.length === 0 ? (
        <div className="admin-empty">{t("admin.sessions.empty")}</div>
      ) : (
        <div className="admin-list">
          {sessions.map((s) => {
            const confirming = confirm === s.id;
            return (
              <div key={s.id} className="admin-row admin-session">
                <div className="admin-session-main">
                  <Avatar user={s} size={36} online={s.online} />
                  <div className="admin-session-text">
                    <div className="admin-session-name">
                      <span>{s.display_name}</span>
                      <span className="admin-session-username ltr" dir="ltr">
                        @{s.username}
                      </span>
                      {s.current && <span className="tag tag-you">{t("admin.sessions.current")}</span>}
                      {s.online && <span className="tag tag-online">{t("admin.sessions.online")}</span>}
                    </div>
                    <div className="admin-session-meta">
                      <span>
                        {t("admin.sessions.client")}: {s.client_name?.trim() || t("admin.sessions.unknownClient")}
                        {s.client_version ? ` ${s.client_version}` : ""}
                      </span>
                      <span>
                        {t("admin.sessions.platform")}: {s.platform || "—"}
                      </span>
                    </div>
                    <div className="admin-session-meta">
                      <span>
                        {t("admin.sessions.created")}: {formatDateTimeWithYear(fromUnix(s.created_at), lang)}
                      </span>
                      <span>
                        {t("admin.sessions.lastSeen")}: {formatDateTimeWithYear(fromUnix(s.last_seen_at), lang)}
                      </span>
                      <span>
                        {t("admin.sessions.expires")}: {formatDateTimeWithYear(fromUnix(s.expires_at), lang)}
                      </span>
                    </div>
                  </div>
                  {!s.current && !confirming && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm btn-danger-ghost"
                      onClick={() => setConfirm(s.id)}
                    >
                      <X size={14} />
                      {t("admin.sessions.revoke")}
                    </button>
                  )}
                </div>
                {confirming && (
                  <div className="admin-confirm-box" role="alertdialog">
                    <div className="admin-confirm-text">
                      <AlertTriangle size={15} />
                      <span>
                        {t("admin.sessions.revokeConfirm", {
                          name: s.display_name,
                          client: s.client_name?.trim() || t("admin.sessions.unknownClient"),
                          platform: s.platform || "—",
                        })}
                      </span>
                    </div>
                    <div className="admin-confirm-controls">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirm(null)}
                        disabled={busy === s.id}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void doRevoke(s.id)}
                        disabled={busy === s.id}
                      >
                        {busy === s.id ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                        {t("admin.confirm")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ storage

type StorageConfirm =
  | { kind: "file"; file: StorageFile; rowKey: string }
  | { kind: "cleanup" }
  | null;

function StorageTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const loadStorage = useStore((s) => s.loadStorage);
  const deleteStorageFile = useStore((s) => s.deleteStorageFile);
  const cleanupOrphans = useStore((s) => s.cleanupOrphans);
  const pushToast = useStore((s) => s.pushToast);

  const [report, setReport] = useState<StorageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<StorageConfirm>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await loadStorage());
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [loadStorage]);

  useEffect(() => {
    void load();
  }, [load]);

  const doDeleteFile = async (file: StorageFile) => {
    setBusy(true);
    try {
      const res = await deleteStorageFile(file.id);
      pushToast("success", t("admin.storage.deleted", { size: formatBytes(res.freed_bytes ?? file.size, lang) }));
      setConfirm(null);
      await load();
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setBusy(false);
    }
  };

  const doCleanup = async () => {
    if (!report) return;
    setBusy(true);
    try {
      const res = await cleanupOrphans();
      pushToast(
        "success",
        t("admin.storage.cleanupDone", {
          count: formatNumber(res.removed ?? 0, lang),
          size: formatBytes(res.freed_bytes ?? 0, lang),
        })
      );
      setConfirm(null);
      await load();
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setBusy(false);
    }
  };

  const maxUserBytes = report ? Math.max(1, ...report.by_user.map((u) => u.bytes)) : 1;
  const maxChannelBytes = report ? Math.max(1, ...report.by_channel.map((c) => c.bytes)) : 1;

  const fileRow = (f: StorageFile, idx: string, scope: string) => {
    // The same file can be listed in both "Largest files" and "All files";
    // scope the confirmation state to one table row so only one prompt opens.
    const rowKey = `${scope}:${f.id}`;
    const confirming = confirm?.kind === "file" && confirm.rowKey === rowKey;
    return (
      <tr key={`${idx}:${f.id}`} className={f.exists_on_disk ? "" : "is-inactive"}>
        <td>
          <span className="storage-file-name" title={f.filename}>
            {f.filename}
          </span>
        </td>
        <td>{f.uploader.display_name}</td>
        <td>
          {f.channel_name
            ? f.channel_name
            : f.channel_id
              ? f.channel_id
              : t("admin.storage.unknownChannel")}
        </td>
        <td>{formatBytes(f.size, lang)}</td>
        <td>{f.created_at ? formatDateTimeWithYear(f.created_at, lang) : "—"}</td>
        <td>
          {!confirming && (
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-danger-ghost"
              onClick={() => setConfirm({ kind: "file", file: f, rowKey })}
            >
              <Trash2 size={13} />
              {t("admin.storage.delete")}
            </button>
          )}
          {confirming && (
            <div className="admin-inline-confirm" role="alertdialog">
              <span>{t("admin.storage.deleteConfirm", { name: f.filename, size: formatBytes(f.size, lang) })}</span>
              <div className="admin-table-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setConfirm(null)}
                  disabled={busy}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void doDeleteFile(f)}
                  disabled={busy}
                >
                  {busy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                  {t("admin.confirm")}
                </button>
              </div>
            </div>
          )}
        </td>
      </tr>
    );
  };

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <span className="field-hint admin-storage-dir ltr" dir="ltr" title={report?.files_dir}>
          {t("admin.storage.dir")}: {report?.files_dir ?? "—"}
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} />
          {t("admin.storage.refresh")}
        </button>
      </div>

      {loading && !report ? (
        <LoadingBlock label={t("admin.loading")} />
      ) : error ? (
        <ErrorBlock message={t("admin.failed", { error: error })} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : report ? (
        <>
          <div className="storage-stats">
            <div className="storage-stat">
              <span className="storage-stat-label">{t("admin.storage.used")}</span>
              <strong className="storage-stat-value">{formatBytes(report.attachment_bytes, lang)}</strong>
              <span className="storage-stat-sub">
                {t("admin.storage.files")}: {formatNumber(report.file_count, lang)}
              </span>
            </div>
            <div className="storage-stat">
              <span className="storage-stat-label">{t("admin.storage.orphans")}</span>
              <strong className="storage-stat-value">{formatBytes(report.orphan_bytes, lang)}</strong>
              <span className="storage-stat-sub">{formatNumber(report.orphan_count, lang)}</span>
            </div>
            <div className="storage-stat">
              <span className="storage-stat-label">{t("admin.storage.diskFree")}</span>
              <strong className="storage-stat-value">
                {report.disk_free_bytes !== null && report.disk_free_bytes !== undefined
                  ? formatBytes(report.disk_free_bytes, lang)
                  : "—"}
              </strong>
              <span className="storage-stat-sub">
                {t("admin.storage.diskTotal")}:{" "}
                {report.disk_total_bytes !== null && report.disk_total_bytes !== undefined
                  ? formatBytes(report.disk_total_bytes, lang)
                  : "—"}
              </span>
            </div>
          </div>

          <div className="storage-columns">
            <section className="storage-panel">
              <h4>{t("admin.storage.byUser")}</h4>
              {report.by_user.length === 0 ? (
                <div className="admin-empty">{t("admin.storage.empty")}</div>
              ) : (
                <div className="storage-bars">
                  {report.by_user.map((row) => (
                    <div key={row.user.id} className="storage-bar-row">
                      <div className="storage-bar-head">
                        <span className="storage-bar-name">{row.user.display_name}</span>
                        <span className="storage-bar-value">
                          {formatBytes(row.bytes, lang)} · {formatNumber(row.count, lang)}
                        </span>
                      </div>
                      <div className="storage-bar-track" aria-hidden="true">
                        <div
                          className="storage-bar-fill"
                          style={{ width: `${Math.max(2, Math.round((row.bytes / maxUserBytes) * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="storage-panel">
              <h4>{t("admin.storage.byChannel")}</h4>
              {report.by_channel.length === 0 ? (
                <div className="admin-empty">{t("admin.storage.empty")}</div>
              ) : (
                <div className="storage-bars">
                  {report.by_channel.map((row) => (
                    <div key={row.channel_id ?? "none"} className="storage-bar-row">
                      <div className="storage-bar-head">
                        <span className="storage-bar-name">
                          {row.channel_name ?? t("admin.storage.unknownChannel")}
                        </span>
                        <span className="storage-bar-value">
                          {formatBytes(row.bytes, lang)} · {formatNumber(row.count, lang)}
                        </span>
                      </div>
                      <div className="storage-bar-track" aria-hidden="true">
                        <div
                          className="storage-bar-fill storage-bar-fill-alt"
                          style={{ width: `${Math.max(2, Math.round((row.bytes / maxChannelBytes) * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="storage-panel">
            <h4>{t("admin.storage.orphans")}</h4>
            <p className="field-hint">{t("admin.storage.orphanHint")}</p>
            {report.orphans.length === 0 ? (
              <div className="admin-empty">{t("admin.storage.orphanEmpty")}</div>
            ) : (
              <>
                <ul className="orphan-list">
                  {report.orphans.map((o) => (
                    <li key={o.name}>
                      <code className="ltr" dir="ltr">
                        {o.name}
                      </code>
                      <span>{formatBytes(o.size, lang)}</span>
                    </li>
                  ))}
                </ul>
                {confirm?.kind === "cleanup" ? (
                  <div className="admin-confirm-box" role="alertdialog">
                    <div className="admin-confirm-text">
                      <AlertTriangle size={15} />
                      <span>
                        {t("admin.storage.cleanupConfirm", {
                          count: formatNumber(report.orphan_count, lang),
                          size: formatBytes(report.orphan_bytes, lang),
                        })}
                      </span>
                    </div>
                    <div className="admin-confirm-controls">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirm(null)}
                        disabled={busy}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void doCleanup()}
                        disabled={busy}
                      >
                        {busy ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                        {t("admin.confirm")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirm({ kind: "cleanup" })}
                  >
                    <Trash2 size={14} />
                    {t("admin.storage.cleanup")}
                  </button>
                )}
              </>
            )}
          </section>

          <section className="storage-panel">
            <h4>{t("admin.storage.largest")}</h4>
            {report.largest.length === 0 ? (
              <div className="admin-empty">{t("admin.storage.empty")}</div>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>{t("admin.storage.files")}</th>
                      <th>{t("admin.storage.uploader")}</th>
                      <th>{t("admin.storage.channel")}</th>
                      <th>{t("admin.storage.size")}</th>
                      <th>{t("admin.storage.date")}</th>
                      <th>{t("admin.invites.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>{report.largest.map((f, i) => fileRow(f, `largest-${i}`, "largest"))}</tbody>
                </table>
              </div>
            )}
          </section>

          <section className="storage-panel">
            <h4>{t("admin.storage.allFiles")}</h4>
            {report.files.length === 0 ? (
              <div className="admin-empty">{t("admin.storage.empty")}</div>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>{t("admin.storage.files")}</th>
                      <th>{t("admin.storage.uploader")}</th>
                      <th>{t("admin.storage.channel")}</th>
                      <th>{t("admin.storage.size")}</th>
                      <th>{t("admin.storage.date")}</th>
                      <th>{t("admin.invites.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>{report.files.map((f, i) => fileRow(f, `all-${i}`, "all"))}</tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

// -------------------------------------------------------------------- audit

function AuditTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const loadModeration = useStore((s) => s.loadModeration);

  const [events, setEvents] = useState<ModerationEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setEvents(await loadModeration(200));
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [loadModeration]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="admin-section">
      <div className="admin-toolbar">
        <span className="field-hint">{t("admin.tabAudit")}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} />
          {t("common.refresh")}
        </button>
      </div>

      {loading ? (
        <LoadingBlock label={t("admin.loading")} />
      ) : error ? (
        <ErrorBlock message={t("admin.failed", { error: error })} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : events.length === 0 ? (
        <div className="admin-empty">{t("admin.audit.empty")}</div>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t("admin.audit.when")}</th>
                <th>{t("admin.audit.action")}</th>
                <th>{t("admin.audit.actor")}</th>
                <th>{t("admin.audit.target")}</th>
                <th>{t("admin.audit.reason")}</th>
                <th>{t("admin.audit.details")}</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev) => (
                <tr key={ev.id}>
                  <td>{formatDateTimeWithYear(ev.created_at, lang)}</td>
                  <td>
                    <span className="audit-action">{auditLabel(t, ev.action)}</span>
                  </td>
                  <td>{ev.actor_name}</td>
                  <td>{ev.target_name ?? "—"}</td>
                  <td>{ev.reason ?? "—"}</td>
                  <td>
                    <code className="audit-details ltr" dir="ltr">
                      {ev.details ?? "—"}
                    </code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// --------------------------------------------------------------------- emojis

function normalizeShortcodeDraft(raw: string): string {
  return raw
    .trim()
    .replace(/^:+|:+$/g, "")
    .toLowerCase();
}

function draftShortcodeFromFilename(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, "").toLowerCase();
  let sc = base
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(sc)) sc = `emoji_${sc}`.replace(/_+/g, "_");
  if (sc.length < 2) sc = `${sc}_e`;
  sc = sc.slice(0, 32).replace(/_+$/g, "");
  return sc || "emoji";
}

function EmojisTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const emojis = useStore((s) => s.emojis);
  const refreshEmojis = useStore((s) => s.refreshEmojis);
  const uploadEmoji = useStore((s) => s.uploadEmoji);
  const updateEmoji = useStore((s) => s.updateEmoji);
  const deleteEmoji = useStore((s) => s.deleteEmoji);
  const pushToast = useStore((s) => s.pushToast);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const previewUrlRef = useRef<string | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPreview, setUploadPreview] = useState<string | null>(null);
  const [uploadName, setUploadName] = useState("");
  const [uploadShortcode, setUploadShortcode] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editShortcode, setEditShortcode] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Synchronous in-flight guards close the double-click window before React
  // re-renders disabled buttons; the store also de-dupes identical mutations.
  const uploadBusyRef = useRef(false);
  const editBusyRef = useRef(false);
  const rowBusyRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await refreshEmojis();
    } catch (e) {
      setLoadError(describeEmojiError(e, t, lang));
    } finally {
      setLoading(false);
    }
  }, [refreshEmojis, t, lang]);

  useEffect(() => {
    void load();
  }, [load]);

  const revokePreview = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  }, []);

  useEffect(() => () => revokePreview(), [revokePreview]);

  const resetUpload = () => {
    revokePreview();
    setUploadFile(null);
    setUploadPreview(null);
    setUploadName("");
    setUploadShortcode("");
    setUploadError(null);
    if (fileRef.current) fileRef.current.value = "";
  };

  const chooseFile = (file: File | null | undefined) => {
    if (!file) return;
    setUploadError(null);
    // Emoji uploads have no client-side byte ceiling; the server streams the
    // file to disk and validates its format and structural limits.
    revokePreview();
    const url = URL.createObjectURL(file);
    previewUrlRef.current = url;
    setUploadFile(file);
    setUploadPreview(url);
    const base = file.name.replace(/\.[^.]+$/, "");
    setUploadName((cur) => (cur.trim() ? cur : base.replace(/[_-]+/g, " ").trim().slice(0, 32)));
    setUploadShortcode((cur) => (cur.trim() ? cur : draftShortcodeFromFilename(file.name)));
  };

  const submitUpload = async () => {
    if (uploading || uploadBusyRef.current) return;
    const name = uploadName.trim().replace(/:+/g, "").trim();
    const sc = normalizeShortcodeDraft(uploadShortcode);
    if (!uploadFile) {
      setUploadError(t("admin.emoji.errFileRequired"));
      return;
    }
    if (!name) {
      setUploadError(t("admin.emoji.errNameRequired"));
      return;
    }
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(sc)) {
      setUploadError(t("admin.emoji.errShortcodeRule"));
      return;
    }
    uploadBusyRef.current = true;
    setUploading(true);
    setUploadError(null);
    try {
      const created = await uploadEmoji(uploadFile, name, sc);
      pushToast("success", t("admin.emoji.uploadedToast", { name: created.name }));
      resetUpload();
    } catch (e) {
      setUploadError(describeEmojiError(e, t, lang));
    } finally {
      uploadBusyRef.current = false;
      setUploading(false);
    }
  };

  const toggleEnabled = async (emoji: CustomEmoji) => {
    if (rowBusyId || rowBusyRef.current) return;
    rowBusyRef.current = emoji.id;
    setRowBusyId(emoji.id);
    try {
      const updated = await updateEmoji(emoji.id, { enabled: !emoji.enabled });
      pushToast(
        "success",
        t(updated.enabled ? "admin.emoji.enabledToast" : "admin.emoji.disabledToast", { name: updated.name })
      );
    } catch (e) {
      pushToast("error", describeEmojiError(e, t, lang));
    } finally {
      if (rowBusyRef.current === emoji.id) rowBusyRef.current = null;
      setRowBusyId((cur) => (cur === emoji.id ? null : cur));
    }
  };

  const startEdit = (emoji: CustomEmoji) => {
    setEditId(emoji.id);
    setEditName(emoji.name);
    setEditShortcode(emoji.shortcode);
    setEditError(null);
    setConfirmDeleteId(null);
  };

  const saveEdit = async (emoji: CustomEmoji) => {
    if (editBusy || editBusyRef.current) return;
    const name = editName.trim().replace(/:+/g, "").trim();
    const sc = normalizeShortcodeDraft(editShortcode);
    if (!name) {
      setEditError(t("admin.emoji.errNameRequired"));
      return;
    }
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(sc)) {
      setEditError(t("admin.emoji.errShortcodeRule"));
      return;
    }
    if (name === emoji.name && sc === emoji.shortcode) {
      setEditId(null);
      return;
    }
    editBusyRef.current = true;
    setEditBusy(true);
    setEditError(null);
    try {
      const patch: { name?: string; shortcode?: string } = {};
      if (name !== emoji.name) patch.name = name;
      if (sc !== emoji.shortcode) patch.shortcode = sc;
      const updated = await updateEmoji(emoji.id, patch);
      pushToast("success", t("admin.emoji.renamedToast", { name: updated.name }));
      setEditId(null);
    } catch (e) {
      setEditError(describeEmojiError(e, t, lang));
    } finally {
      editBusyRef.current = false;
      setEditBusy(false);
    }
  };

  const removeEmoji = async (emoji: CustomEmoji) => {
    if (rowBusyId || rowBusyRef.current) return;
    rowBusyRef.current = emoji.id;
    setRowBusyId(emoji.id);
    try {
      await deleteEmoji(emoji.id);
      pushToast("success", t("admin.emoji.deletedToast", { name: emoji.name }));
      setConfirmDeleteId((cur) => (cur === emoji.id ? null : cur));
      setEditId((cur) => (cur === emoji.id ? null : cur));
    } catch (e) {
      pushToast("error", describeEmojiError(e, t, lang));
    } finally {
      if (rowBusyRef.current === emoji.id) rowBusyRef.current = null;
      setRowBusyId((cur) => (cur === emoji.id ? null : cur));
    }
  };

  return (
    <div className="admin-tab emoji-admin" data-emoji-admin>
      <div className="admin-tab-head">
        <div>
          <h2 className="admin-tab-title">{t("admin.emoji.title")}</h2>
          <p className="admin-tab-sub">{t("admin.emoji.subtitle")}</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void load()}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? "spin" : ""} aria-hidden="true" />
          {t("admin.emoji.refresh")}
        </button>
      </div>

      <form
        className="emoji-admin-upload"
        data-emoji-upload-form
        onSubmit={(e) => {
          e.preventDefault();
          void submitUpload();
        }}
      >
        <h3 className="emoji-admin-section-title">
          <UploadCloud size={15} aria-hidden="true" /> {t("admin.emoji.uploadTitle")}
        </h3>
        <div className="emoji-admin-upload-grid">
          <div className="emoji-admin-drop">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/webp,image/gif"
              className="visually-hidden"
              data-emoji-upload-input
              onChange={(e) => chooseFile(e.target.files?.[0])}
              tabIndex={-1}
            />
            {uploadPreview ? (
              <div className="emoji-admin-upload-preview">
                <img src={uploadPreview} alt={t("admin.emoji.previewAlt")} />
                <div className="emoji-admin-upload-file">
                  <span className="ltr" dir="ltr">
                    {uploadFile?.name}
                  </span>
                  {uploadFile && <span>{formatBytes(uploadFile.size, lang)}</span>}
                </div>
              </div>
            ) : (
              <div className="emoji-admin-upload-empty">
                <ImageIcon size={22} aria-hidden="true" />
                <span>{t("admin.emoji.fileHint")}</span>
              </div>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
            >
              <UploadCloud size={14} aria-hidden="true" />
              {uploadFile ? t("admin.emoji.chooseAnother") : t("admin.emoji.chooseFile")}
            </button>
          </div>
          <div className="emoji-admin-fields">
            <label className="field">
              <span>{t("admin.emoji.nameLabel")}</span>
              <input
                type="text"
                className="input"
                value={uploadName}
                data-emoji-name-input
                onChange={(e) => setUploadName(e.target.value)}
                placeholder={t("admin.emoji.namePlaceholder")}
                maxLength={32}
                disabled={uploading}
                autoComplete="off"
              />
            </label>
            <label className="field">
              <span>{t("admin.emoji.shortcodeLabel")}</span>
              <div className="emoji-admin-code-input">
                <span aria-hidden="true">:</span>
                <input
                  type="text"
                  className="input ltr"
                  dir="ltr"
                  value={uploadShortcode}
                  data-emoji-shortcode-input
                  onChange={(e) => setUploadShortcode(e.target.value)}
                  placeholder={t("admin.emoji.shortcodePlaceholder")}
                  maxLength={34}
                  disabled={uploading}
                  autoComplete="off"
                  spellCheck={false}
                />
                <span aria-hidden="true">:</span>
              </div>
            </label>
            <p className="field-hint">{t("admin.emoji.shortcodeHint")}</p>
            <p className="field-hint">{t("admin.emoji.fileTypesHint")}</p>
          </div>
        </div>
        {uploadError && (
          <div className="emoji-admin-error" role="alert" data-emoji-upload-error>
            <AlertTriangle size={14} aria-hidden="true" /> {uploadError}
          </div>
        )}
        <div className="emoji-admin-upload-actions">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            data-emoji-upload-submit
            disabled={uploading || !uploadFile}
          >
            {uploading ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {uploading ? t("admin.emoji.uploading") : t("admin.emoji.uploadButton")}
          </button>
          {(uploadFile || uploadName || uploadShortcode) && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={resetUpload} disabled={uploading}>
              {t("admin.emoji.clearForm")}
            </button>
          )}
        </div>
      </form>

      <div className="emoji-admin-list-head">
        <h3 className="emoji-admin-section-title">
          <ImageIcon size={15} aria-hidden="true" /> {t("admin.emoji.libraryTitle")}
        </h3>
        <span className="emoji-admin-count">{t("admin.emoji.libraryCount", { count: emojis.length })}</span>
      </div>

      {loading && emojis.length === 0 ? (
        <LoadingBlock label={t("admin.emoji.loading")} />
      ) : loadError && emojis.length === 0 ? (
        <ErrorBlock message={loadError} retryLabel={t("admin.retry")} onRetry={() => void load()} />
      ) : emojis.length === 0 ? (
        <div className="admin-empty">{t("admin.emoji.empty")}</div>
      ) : (
        <>
          {loadError && (
            <div className="emoji-admin-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /> {loadError}
            </div>
          )}
          <div className="emoji-admin-list" data-emoji-list>
            {emojis.map((emoji) => {
              const editing = editId === emoji.id;
              const busy = rowBusyId === emoji.id;
              const confirming = confirmDeleteId === emoji.id;
              return (
                <div
                  key={emoji.id}
                  className={`emoji-admin-row ${emoji.enabled ? "" : "is-disabled"} ${editing ? "is-editing" : ""}`}
                  data-emoji-admin-row={emoji.id}
                  data-emoji-shortcode={emoji.shortcode}
                  data-emoji-enabled={emoji.enabled ? "true" : "false"}
                >
                  <div className="emoji-admin-thumb">
                    <img
                      src={emojiUrlFor(emoji)}
                      alt={t("admin.emoji.previewAlt")}
                      draggable={false}
                      loading="lazy"
                    />
                  </div>
                  <div className="emoji-admin-main">
                    {editing ? (
                      <div className="emoji-admin-edit">
                        <div className="emoji-admin-edit-grid">
                          <label className="field">
                            <span>{t("admin.emoji.nameLabel")}</span>
                            <input
                              type="text"
                              className="input"
                              value={editName}
                              data-emoji-edit-name
                              onChange={(e) => setEditName(e.target.value)}
                              maxLength={32}
                              disabled={editBusy}
                              autoComplete="off"
                            />
                          </label>
                          <label className="field">
                            <span>{t("admin.emoji.shortcodeLabel")}</span>
                            <div className="emoji-admin-code-input">
                              <span aria-hidden="true">:</span>
                              <input
                                type="text"
                                className="input ltr"
                                dir="ltr"
                                value={editShortcode}
                                data-emoji-edit-shortcode
                                onChange={(e) => setEditShortcode(e.target.value)}
                                maxLength={34}
                                disabled={editBusy}
                                autoComplete="off"
                                spellCheck={false}
                              />
                              <span aria-hidden="true">:</span>
                            </div>
                          </label>
                        </div>
                        {editError && (
                          <div className="emoji-admin-error" role="alert" data-emoji-edit-error>
                            <AlertTriangle size={14} aria-hidden="true" /> {editError}
                          </div>
                        )}
                        <div className="emoji-admin-row-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            data-emoji-save
                            onClick={() => void saveEdit(emoji)}
                            disabled={editBusy}
                          >
                            {editBusy ? (
                              <Loader2 size={14} className="spin" aria-hidden="true" />
                            ) : (
                              <Save size={14} aria-hidden="true" />
                            )}
                            {t("common.save")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            data-emoji-edit-cancel
                            onClick={() => setEditId(null)}
                            disabled={editBusy}
                          >
                            {t("common.cancel")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="emoji-admin-title-row">
                          <strong className="emoji-admin-name" dir="auto">
                            {emoji.name}
                          </strong>
                          <code className="emoji-admin-shortcode ltr" dir="ltr">
                            :{emoji.shortcode}:
                          </code>
                          <span className={`tag ${emoji.enabled ? "tag-ok" : "tag-off"}`}>
                            {emoji.enabled ? t("admin.emoji.badgeEnabled") : t("admin.emoji.badgeDisabled")}
                          </span>
                          <span className="tag">
                            {emoji.animated ? t("admin.emoji.animated") : t("admin.emoji.static")}
                          </span>
                        </div>
                        <div className="emoji-admin-meta">
                          <span>{emoji.mime.replace("image/", "").toUpperCase()}</span>
                          <span>
                            {emoji.width}×{emoji.height}
                          </span>
                          <span>{formatBytes(emoji.size, lang)}</span>
                          <span>{t("admin.emoji.uploadedBy", { name: emoji.created_by_name })}</span>
                          <span>{formatDateTimeWithYear(emoji.created_at, lang)}</span>
                        </div>
                        <div className="emoji-admin-usage">
                          {t("admin.emoji.usage", {
                            messages: formatNumber(emoji.usage_messages, lang),
                            reactions: formatNumber(emoji.usage_reactions, lang),
                          })}
                        </div>
                        {confirming ? (
                          <div
                            className="emoji-admin-confirm"
                            role="alertdialog"
                            aria-label={t("admin.emoji.deleteConfirmTitle")}
                          >
                            <span>{t("admin.emoji.deleteConfirm", { name: emoji.name, shortcode: emoji.shortcode })}</span>
                            <div className="emoji-admin-row-actions">
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                data-emoji-delete-confirm
                                onClick={() => void removeEmoji(emoji)}
                                disabled={busy}
                              >
                                {busy ? (
                                  <Loader2 size={14} className="spin" aria-hidden="true" />
                                ) : (
                                  <Trash2 size={14} aria-hidden="true" />
                                )}
                                {t("admin.emoji.confirmDelete")}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                data-emoji-delete-cancel
                                onClick={() => setConfirmDeleteId(null)}
                                disabled={busy}
                              >
                                {t("common.cancel")}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="emoji-admin-row-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-emoji-toggle
                              onClick={() => void toggleEnabled(emoji)}
                              disabled={busy}
                            >
                              {busy ? (
                                <Loader2 size={14} className="spin" aria-hidden="true" />
                              ) : (
                                <Power size={14} aria-hidden="true" />
                              )}
                              {emoji.enabled ? t("admin.emoji.disable") : t("admin.emoji.enable")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-emoji-edit
                              onClick={() => startEdit(emoji)}
                              disabled={busy}
                            >
                              <Pencil size={14} aria-hidden="true" /> {t("admin.emoji.rename")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              data-emoji-delete
                              onClick={() => {
                                setConfirmDeleteId(emoji.id);
                                setEditId(null);
                              }}
                              disabled={busy}
                            >
                              <Trash2 size={14} aria-hidden="true" /> {t("admin.emoji.delete")}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
