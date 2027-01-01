import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { Avatar } from "./Avatar";
import { BadgeIcon } from "./BadgeIcon";
import { useStore } from "../lib/store";
import { useT } from "../i18n";
import {
  BADGE_COLOR_SWATCHES,
  BADGE_ICON_NAMES,
  BRAND_ACCENT,
  charCount,
  describeProfileError,
  hexToRgba,
  isHexColor,
  normalizeHexColor,
} from "../lib/profile";
import type { BadgeAdmin, BadgeInput, User } from "../lib/types";

interface BadgeDraft {
  id: string | null;
  name: string;
  description: string;
  icon: string;
  color: string;
}

const PRESET_COLOR_SET = new Set<string>(BADGE_COLOR_SWATCHES);

function badgeColor(badge: { color?: string }): string {
  return isHexColor(badge.color) ? badge.color.toLowerCase() : BRAND_ACCENT;
}

function BadgePreview({ draft }: { draft: { name: string; icon: string; color: string; description?: string } }) {
  const color = badgeColor(draft);
  return (
    <span
      className="profile-badge-chip badge-preview-chip"
      style={{
        color,
        borderColor: hexToRgba(color, 0.42),
        background: hexToRgba(color, 0.14),
      }}
    >
      <BadgeIcon name={draft.icon} size={13} />
      <span>{draft.name.trim() || "—"}</span>
    </span>
  );
}

export function BadgesTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const badges = useStore((s) => s.badges);
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  const profileLimits = useStore((s) => s.profileLimits);
  const loadBadges = useStore((s) => s.loadBadges);
  const createBadge = useStore((s) => s.createBadge);
  const updateBadge = useStore((s) => s.updateBadge);
  const deleteBadge = useStore((s) => s.deleteBadge);
  const assignBadge = useStore((s) => s.assignBadge);
  const unassignBadge = useStore((s) => s.unassignBadge);
  const pushToast = useStore((s) => s.pushToast);

  const nameMax = profileLimits?.badge_name_max ?? 32;
  const descMax = profileLimits?.badge_description_max ?? 120;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<BadgeDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [manageId, setManageId] = useState<string | null>(null);
  const [memberBusy, setMemberBusy] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await loadBadges();
    } catch (e) {
      setLoadError(describeProfileError(e, t));
    } finally {
      setLoading(false);
    }
  }, [loadBadges, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const myRank = me?.is_owner ? 100 : me?.rank ?? 0;
  const iAmOwner = Boolean(me?.is_owner);

  const canManageMember = useCallback(
    (u: User): boolean => {
      if (!me) return false;
      if (iAmOwner) return true;
      if (u.id === me.id) return false;
      if (u.is_owner) return false;
      return (u.rank ?? 0) < myRank;
    },
    [me, iAmOwner, myRank]
  );

  const sortedUsers = useMemo(
    () =>
      users.slice().sort((a, b) => {
        if (a.is_owner !== b.is_owner) return a.is_owner ? -1 : 1;
        const ra = a.rank ?? 0;
        const rb = b.rank ?? 0;
        if (ra !== rb) return rb - ra;
        return a.display_name.localeCompare(b.display_name, lang === "fa" ? "fa" : "en");
      }),
    [users, lang]
  );

  const sortedBadges = useMemo(
    () =>
      badges
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name, lang === "fa" ? "fa" : "en")),
    [badges, lang]
  );

  const userById = useMemo(() => {
    const map = new Map<string, User>();
    for (const u of users) map.set(u.id, u);
    return map;
  }, [users]);

  const startCreate = () => {
    setFormError(null);
    setConfirmDeleteId(null);
    setEditor({ id: null, name: "", description: "", icon: "award", color: BRAND_ACCENT });
  };

  const startEdit = (badge: BadgeAdmin) => {
    setFormError(null);
    setConfirmDeleteId(null);
    setManageId(null);
    setEditor({
      id: badge.id,
      name: badge.name,
      description: badge.description,
      icon: badge.icon,
      color: badgeColor(badge),
    });
  };

  const draftNameLen = editor ? charCount(editor.name.trim()) : 0;
  const draftDescLen = editor ? charCount(editor.description.trim()) : 0;
  const draftColorValid = editor ? isHexColor(normalizeHexColor(editor.color) ?? "") : true;
  const draftBlocked = Boolean(
    editor && (draftNameLen === 0 || draftNameLen > nameMax || draftDescLen > descMax || !draftColorValid)
  );

  const save = async () => {
    if (!editor || saving || draftBlocked) return;
    const name = editor.name.trim();
    const description = editor.description.trim();
    const color = normalizeHexColor(editor.color);
    if (!name || !color) return;
    setSaving(true);
    setFormError(null);
    try {
      const input: BadgeInput = { name, description, icon: editor.icon, color };
      if (editor.id) {
        await updateBadge(editor.id, input);
        pushToast("success", t("admin.badges.updatedToast", { name }));
      } else {
        await createBadge(input);
        pushToast("success", t("admin.badges.createdToast", { name }));
      }
      setEditor(null);
    } catch (e) {
      const message = describeProfileError(e, t);
      setFormError(message);
      pushToast("error", message);
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async (badge: BadgeAdmin) => {
    if (deletingId) return;
    setDeletingId(badge.id);
    setMemberError(null);
    try {
      await deleteBadge(badge.id);
      pushToast("success", t("admin.badges.deletedToast", { name: badge.name }));
      setConfirmDeleteId(null);
      if (manageId === badge.id) setManageId(null);
      if (editor?.id === badge.id) setEditor(null);
    } catch (e) {
      pushToast("error", describeProfileError(e, t));
    } finally {
      setDeletingId(null);
    }
  };

  const toggleAssign = async (badge: BadgeAdmin, target: User) => {
    const assigned = badge.assignees.includes(target.id);
    const key = `${badge.id}:${target.id}`;
    if (memberBusy) return;
    setMemberBusy(key);
    setMemberError(null);
    try {
      if (assigned) await unassignBadge(target.id, badge.id);
      else await assignBadge(target.id, badge.id);
      pushToast(
        "success",
        t(assigned ? "admin.badges.unassignedToast" : "admin.badges.assignedToast", {
          badge: badge.name,
          member: target.display_name,
        })
      );
    } catch (e) {
      const message = describeProfileError(e, t);
      setMemberError(message);
      pushToast("error", message);
    } finally {
      setMemberBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="admin-section">
        <div className="admin-state" role="status">
          <Loader2 size={18} className="spin" />
          <span>{t("admin.badges.loading")}</span>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="admin-section">
        <div className="admin-state admin-state-error" role="alert">
          <AlertTriangle size={18} />
          <span>{loadError}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
            <RefreshCw size={14} />
            {t("common.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-section badges-admin" data-testid="badges-admin">
      <div className="admin-toolbar">
        <span className="field-hint">{t("admin.badges.intro")}</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={startCreate}
          disabled={Boolean(editor)}
          data-testid="badge-add"
        >
          <Plus size={15} />
          {t("admin.badges.add")}
        </button>
      </div>

      {editor && (
        <div
          className="admin-editor badge-editor"
          role="form"
          aria-label={editor.id ? t("admin.badges.edit") : t("admin.badges.add")}
          data-testid="badge-editor"
        >
          <div className="admin-editor-head">
            <h3>{editor.id ? t("admin.badges.edit") : t("admin.badges.add")}</h3>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setEditor(null);
                setFormError(null);
              }}
              aria-label={t("common.cancel")}
              title={t("common.cancel")}
              disabled={saving}
            >
              <X size={18} />
            </button>
          </div>

          {formError && (
            <div className="form-error" role="alert" data-testid="badge-form-error">
              <AlertTriangle size={15} />
              <span>{formError}</span>
            </div>
          )}

          <div className="form-grid three">
            <label className="field">
              <span>{t("admin.badges.name")}</span>
              <input
                className="input"
                value={editor.name}
                maxLength={nameMax * 2}
                onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                disabled={saving}
                aria-invalid={draftNameLen === 0 || draftNameLen > nameMax}
                data-testid="badge-name-input"
              />
              <span className={`profile-char-count ${draftNameLen > nameMax ? "is-over" : ""}`}>
                {t("profile.charCount", { count: draftNameLen, max: nameMax })}
              </span>
            </label>
            <label className="field">
              <span>{t("admin.badges.description")}</span>
              <input
                className="input"
                value={editor.description}
                maxLength={descMax * 2}
                onChange={(e) => setEditor({ ...editor, description: e.target.value })}
                disabled={saving}
                aria-invalid={draftDescLen > descMax}
                data-testid="badge-desc-input"
              />
              <span className={`profile-char-count ${draftDescLen > descMax ? "is-over" : ""}`}>
                {t("profile.charCount", { count: draftDescLen, max: descMax })}
              </span>
            </label>
            <div className="field">
              <span>{t("admin.badges.preview")}</span>
              <div className="badge-editor-preview">
                <BadgePreview draft={editor} />
              </div>
            </div>
          </div>

          <div className="field badge-color-field">
            <span>{t("admin.badges.color")}</span>
            <div className="badge-color-row">
              <div className="accent-swatches badge-swatches" role="group" aria-label={t("admin.badges.color")}>
                {BADGE_COLOR_SWATCHES.map((color) => {
                  const normalized = normalizeHexColor(editor.color);
                  const selected = normalized === color;
                  return (
                    <button
                      key={color}
                      type="button"
                      className={`accent-swatch ${selected ? "is-selected" : ""}`}
                      style={{ background: color }}
                      title={color}
                      aria-label={color}
                      aria-pressed={selected}
                      disabled={saving}
                      onClick={() => setEditor({ ...editor, color })}
                    />
                  );
                })}
              </div>
              <div className="accent-picker-controls">
                <input
                  type="color"
                  className="accent-color-input"
                  value={badgeColor(editor)}
                  disabled={saving}
                  onChange={(e) => setEditor({ ...editor, color: e.target.value.toLowerCase() })}
                  aria-label={t("admin.badges.color")}
                />
                <input
                  type="text"
                  className="input accent-hex-input ltr"
                  dir="ltr"
                  value={editor.color}
                  disabled={saving}
                  spellCheck={false}
                  onChange={(e) => setEditor({ ...editor, color: e.target.value.trim() })}
                  onBlur={(e) => {
                    const normalized = normalizeHexColor(e.target.value);
                    if (normalized) setEditor({ ...editor, color: normalized });
                  }}
                  aria-invalid={!draftColorValid}
                />
                {!existingPreset(editor.color) && draftColorValid && <span className="field-hint">{t("admin.badges.customColor")}</span>}
              </div>
            </div>
          </div>

          <div className="field badge-icon-field">
            <span>{t("admin.badges.icon")}</span>
            <div className="badge-icon-grid" role="radiogroup" aria-label={t("admin.badges.icon")}>
              {BADGE_ICON_NAMES.map((name) => {
                const active = editor.icon === name;
                const color = badgeColor(editor);
                return (
                  <button
                    key={name}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`badge-icon-option ${active ? "is-selected" : ""}`}
                    title={t(`admin.badges.iconName.${name}`)}
                    aria-label={t(`admin.badges.iconName.${name}`)}
                    disabled={saving}
                    style={
                      active
                        ? { color, borderColor: color, background: hexToRgba(color, 0.16) }
                        : undefined
                    }
                    onClick={() => setEditor({ ...editor, icon: name })}
                    data-icon={name}
                  >
                    <BadgeIcon name={name} size={18} />
                  </button>
                );
              })}
            </div>
          </div>

          {draftNameLen === 0 && (
            <p className="field-error" role="alert">
              {t("badges.err.nameRequired")}
            </p>
          )}
          {draftNameLen > nameMax && (
            <p className="field-error" role="alert">
              {t("badges.err.nameLength")}
            </p>
          )}
          {draftDescLen > descMax && (
            <p className="field-error" role="alert">
              {t("badges.err.description")}
            </p>
          )}
          {!draftColorValid && (
            <p className="field-error" role="alert">
              {t("badges.err.color")}
            </p>
          )}

          <div className="admin-editor-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setEditor(null);
                setFormError(null);
              }}
              disabled={saving}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void save()}
              disabled={saving || draftBlocked}
              data-testid="badge-save"
            >
              {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
              {saving ? t("admin.badges.saving") : t("admin.badges.save")}
            </button>
          </div>
        </div>
      )}

      {sortedBadges.length === 0 && !editor ? (
        <div className="admin-empty" data-testid="badges-empty">
          {t("admin.badges.empty")}
        </div>
      ) : (
        <div className="admin-list">
          {sortedBadges.map((badge) => {
            const color = badgeColor(badge);
            const assignees = badge.assignees ?? [];
            const manageOpen = manageId === badge.id;
            const removing = deletingId === badge.id;
            return (
              <div key={badge.id} className="admin-row badge-row" data-badge-row={badge.id}>
                <div className="badge-row-head">
                  <span
                    className="badge-row-icon"
                    style={{
                      color,
                      borderColor: hexToRgba(color, 0.45),
                      background: hexToRgba(color, 0.14),
                    }}
                    aria-hidden="true"
                  >
                    <BadgeIcon name={badge.icon} size={18} />
                  </span>
                  <div className="badge-row-text">
                    <div className="badge-row-title">
                      <strong style={{ color }} dir="auto">
                        {badge.name}
                      </strong>
                      <span className="badge-row-icon-name">{t(`admin.badges.iconName.${badge.icon}`)}</span>
                    </div>
                    {badge.description ? (
                      <p className="badge-row-desc" dir="auto">
                        {badge.description}
                      </p>
                    ) : (
                      <p className="badge-row-desc is-empty">{t("admin.badges.noDescription")}</p>
                    )}
                    <div className="badge-row-assignees" data-testid="badge-assignees">
                      {assignees.length === 0 ? (
                        <span className="field-hint">{t("admin.badges.noAssignees")}</span>
                      ) : (
                        assignees.map((uid) => {
                          const u = userById.get(uid);
                          return (
                            <span key={uid} className="badge-assignee-chip" title={u ? u.display_name : uid}>
                              {u ? (
                                <>
                                  <Avatar user={u} size={18} />
                                  <span>{u.display_name}</span>
                                </>
                              ) : (
                                <span>{uid}</span>
                              )}
                            </span>
                          );
                        })
                      )}
                    </div>
                  </div>
                  <div className="badge-row-actions">
                    <button
                      type="button"
                      className={`btn btn-secondary btn-sm ${manageOpen ? "is-active" : ""}`}
                      onClick={() => {
                        setManageId(manageOpen ? null : badge.id);
                        setMemberError(null);
                        setConfirmDeleteId(null);
                      }}
                      disabled={removing}
                      aria-expanded={manageOpen}
                      data-testid="badge-manage-members"
                    >
                      <Users size={14} aria-hidden="true" />
                      {t("admin.badges.members")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => startEdit(badge)}
                      disabled={Boolean(editor) || removing}
                      data-testid="badge-edit"
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {t("admin.badges.edit")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => {
                        setConfirmDeleteId(badge.id);
                        setManageId(null);
                      }}
                      disabled={removing || confirmDeleteId === badge.id}
                      data-testid="badge-delete"
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      {t("admin.badges.delete")}
                    </button>
                  </div>
                </div>

                {confirmDeleteId === badge.id && (
                  <div className="admin-confirm-box" role="alertdialog" data-testid="badge-delete-confirm">
                    <div className="admin-confirm-text">
                      <AlertTriangle size={15} />
                      <span>{t("admin.badges.deleteConfirm", { name: badge.name })}</span>
                    </div>
                    <div className="admin-confirm-controls">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={removing}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void doDelete(badge)}
                        disabled={removing}
                        data-testid="badge-delete-confirm-btn"
                      >
                        {removing ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                        {t("admin.badges.delete")}
                      </button>
                    </div>
                  </div>
                )}

                {manageOpen && (
                  <div className="badge-members-panel" data-testid="badge-members-panel">
                    <div className="badge-members-head">
                      <strong>
                        <UserCheck size={14} aria-hidden="true" /> {t("admin.badges.membersTitle", { name: badge.name })}
                      </strong>
                      <span className="field-hint">{t("admin.badges.membersHint")}</span>
                    </div>
                    {memberError && (
                      <div className="form-error" role="alert">
                        <AlertTriangle size={15} />
                        <span>{memberError}</span>
                      </div>
                    )}
                    <div className="badge-members-list">
                      {sortedUsers.map((u) => {
                        const manageable = canManageMember(u);
                        const assigned = assignees.includes(u.id);
                        const busy = memberBusy === `${badge.id}:${u.id}`;
                        const isSelf = Boolean(me && u.id === me.id);
                        let reason = "";
                        if (!manageable) {
                          if (isSelf) reason = t("admin.badges.cannotSelf");
                          else if (u.is_owner) reason = t("admin.badges.cannotOwner");
                          else reason = t("admin.badges.cannotRank");
                        }
                        return (
                          <button
                            key={u.id}
                            type="button"
                            className={`badge-member-row ${assigned ? "is-assigned" : ""}`}
                            disabled={!manageable || Boolean(memberBusy)}
                            title={reason || undefined}
                            onClick={() => void toggleAssign(badge, u)}
                            aria-pressed={assigned}
                            data-member-id={u.id}
                            data-assigned={assigned ? "true" : "false"}
                          >
                            <Avatar user={u} size={26} presence={u.presence} online={u.online} />
                            <span className="badge-member-text">
                              <strong>{u.display_name}</strong>
                              <small className="ltr" dir="ltr">
                                @{u.username}
                              </small>
                            </span>
                            {u.role_name && <span className="badge-member-role">{u.role_name}</span>}
                            <span className="badge-member-check" aria-hidden="true">
                              {busy ? (
                                <Loader2 size={14} className="spin" />
                              ) : assigned ? (
                                <Check size={15} />
                              ) : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="field-hint badges-admin-footnote">{t("admin.badges.footnote")}</div>
    </div>
  );
}

function existingPreset(color: string): boolean {
  const normalized = normalizeHexColor(color);
  return Boolean(normalized && PRESET_COLOR_SET.has(normalized));
}
