import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Circle,
  EyeOff,
  Image as ImageIcon,
  Loader2,
  MinusCircle,
  Moon,
  RotateCcw,
  Save,
  Trash2,
  Upload,
  UserRound,
  ZoomIn,
} from "lucide-react";
import { Modal } from "./Modal";
import { Avatar } from "./Avatar";
import {
  CropImage,
  CropStage,
  DEFAULT_CROP_TRANSFORM,
  loadImageElement,
  renderCropBlob,
  type CropNatural,
  type CropTransform,
} from "./ImageCrop";
import { ProfileCardView, type ProfileCardData } from "./ProfileCard";
import { authFileUrl, useStore } from "../lib/store";
import { useT, type TFn } from "../i18n";
import {
  ACCENT_SWATCHES,
  BRAND_ACCENT,
  PRESENCE_PREFERENCES,
  charCount,
  describeProfileError,
  isHexColor,
  normalizeHexColor,
} from "../lib/profile";
import { formatBytes } from "../lib/format";
import type { PresencePreference, ProfileImageKind, ProfilePatch, ProfilePrivacy } from "../lib/types";

interface Draft {
  display_name: string;
  bio: string;
  custom_status: string;
  /** `#rrggbb`, or empty string when accent should fall back to the generated colour. */
  accent: string;
  presence: PresencePreference;
  privacy: ProfilePrivacy;
}

interface ImageDraft {
  /** Original user-selected file (still needs client-side cropping before upload). */
  file: File | null;
  /** Object URL of `file` (revoked on replace/reset/close). */
  src: string | null;
  name: string;
  natural: CropNatural | null;
  transform: CropTransform;
  /** Remove the saved image (or staged file) when saving. */
  remove: boolean;
}

const EMPTY_IMAGE: ImageDraft = {
  file: null,
  src: null,
  name: "",
  natural: null,
  transform: DEFAULT_CROP_TRANSFORM,
  remove: false,
};

function normalizeBio(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function draftFromProfile(p: {
  display_name: string;
  bio: string;
  custom_status: string;
  accent_color: string;
  presence: PresencePreference;
  privacy: ProfilePrivacy;
}): Draft {
  return {
    display_name: p.display_name,
    bio: p.bio,
    custom_status: p.custom_status,
    accent: isHexColor(p.accent_color) ? p.accent_color.toLowerCase() : "",
    presence: p.presence,
    privacy: { ...p.privacy },
  };
}

function buildPatch(draft: Draft, current: {
  display_name: string;
  bio: string;
  custom_status: string;
  accent_color: string;
  presence: PresencePreference;
  privacy: ProfilePrivacy;
}, accentReset: boolean): ProfilePatch {
  const patch: ProfilePatch = {};
  const display = draft.display_name.trim();
  if (display !== current.display_name) patch.display_name = display;
  const bio = normalizeBio(draft.bio);
  if (bio !== current.bio) patch.bio = bio;
  const status = draft.custom_status.trim();
  if (status !== current.custom_status) patch.custom_status = status;
  if (draft.presence !== current.presence) patch.presence = draft.presence;
  if (accentReset) {
    patch.accent_color = null;
  } else if (draft.accent) {
    const normalized = normalizeHexColor(draft.accent);
    if (normalized && normalized !== current.accent_color.toLowerCase()) patch.accent_color = normalized;
  }
  const privacy: Partial<ProfilePrivacy> = {};
  if (draft.privacy.bio !== current.privacy.bio) privacy.bio = draft.privacy.bio;
  if (draft.privacy.status !== current.privacy.status) privacy.status = draft.privacy.status;
  if (draft.privacy.activity !== current.privacy.activity) privacy.activity = draft.privacy.activity;
  if (draft.privacy.voice !== current.privacy.voice) privacy.voice = draft.privacy.voice;
  if (Object.keys(privacy).length > 0) patch.privacy = privacy;
  return patch;
}

const PRESENCE_ICON: Record<PresencePreference, ReactNode> = {
  online: <Circle size={13} aria-hidden="true" />,
  idle: <Moon size={13} aria-hidden="true" />,
  dnd: <MinusCircle size={13} aria-hidden="true" />,
  invisible: <EyeOff size={13} aria-hidden="true" />,
};

interface ImageFieldProps {
  variant: ProfileImageKind;
  label: string;
  hint: string;
  image: ImageDraft;
  savedUrl: string | null | undefined;
  inputRef: React.RefObject<HTMLInputElement | null>;
  accept: string;
  busy: boolean;
  busyNow: boolean;
  onPick: (file: File) => void;
  onTransform: (next: CropTransform) => void;
  onReset: () => void;
  onRemove: () => void;
  onUndoRemove: () => void;
  t: TFn;
}

function ProfileImageField({
  variant,
  label,
  hint,
  image,
  savedUrl,
  inputRef,
  accept,
  busy,
  busyNow,
  onPick,
  onTransform,
  onReset,
  onRemove,
  onUndoRemove,
  t,
}: ImageFieldProps) {
  const inputId = `profile-${variant}-file`;
  const hasStaged = Boolean(image.file && image.src && image.natural);
  const hasExisting = Boolean(savedUrl) && !image.remove;
  return (
    <div className={`profile-image-field is-${variant}`} data-testid={`profile-image-${variant}`}>
      <div className="profile-image-field-head">
        <div className="profile-image-field-title">
          <strong>{label}</strong>
          <p className="field-hint">{hint}</p>
        </div>
        <div className="profile-image-buttons">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            data-testid={`profile-${variant}-upload-btn`}
          >
            {busyNow ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Upload size={14} aria-hidden="true" />}
            {busyNow
              ? t("profile.uploading")
              : hasStaged || hasExisting
                ? t("profile.replaceImage")
                : t("profile.uploadImage")}
          </button>
          {hasStaged && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onReset} disabled={busy}>
              <RotateCcw size={14} aria-hidden="true" />
              {t("profile.resetImage")}
            </button>
          )}
          {(hasStaged || hasExisting) && (
            <button
              type="button"
              className="btn btn-secondary btn-sm profile-danger-button"
              onClick={onRemove}
              disabled={busy}
              data-testid={`profile-${variant}-remove-btn`}
            >
              <Trash2 size={14} aria-hidden="true" />
              {t("profile.removeImage")}
            </button>
          )}
          {image.remove && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onUndoRemove} disabled={busy}>
              <RotateCcw size={14} aria-hidden="true" />
              {t("profile.undoRemove")}
            </button>
          )}
        </div>
      </div>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        className="visually-hidden"
        accept={accept}
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          // Reset the input so picking the same file again still fires `change`.
          e.target.value = "";
          if (f) onPick(f);
        }}
        data-testid={`profile-${variant}-input`}
      />
      {hasStaged && image.src && image.natural ? (
        <div className="profile-crop">
          <CropStage
            src={image.src}
            natural={image.natural}
            transform={image.transform}
            onChange={onTransform}
            aspect={variant === "avatar" ? "1 / 1" : "3 / 1"}
            label={t("profile.cropArea", { label })}
          />
          <div className="profile-crop-controls">
            <label className="profile-crop-zoom">
              <ZoomIn size={14} aria-hidden="true" />
              <span>{t("profile.zoom")}</span>
              <input
                type="range"
                min={1}
                max={3}
                step={0.01}
                value={image.transform.zoom}
                onChange={(e) => onTransform({ ...image.transform, zoom: Number(e.target.value) })}
                aria-label={t("profile.zoom")}
              />
            </label>
            <span className="profile-crop-file" title={image.name}>
              {image.name}
            </span>
          </div>
          <p className="field-hint">{t("profile.cropHint")}</p>
        </div>
      ) : image.remove ? (
        <div className="profile-image-placeholder is-removing" data-testid={`profile-${variant}-removed`}>
          {t("profile.willRemove")}
        </div>
      ) : savedUrl ? (
        <div className="profile-image-saved">
          {variant === "avatar" ? (
            <Avatar user={{ avatar_url: savedUrl, display_name: "A", avatar_color: BRAND_ACCENT }} size={64} />
          ) : (
            <img className="profile-banner-thumb" src={authFileUrl(savedUrl)} alt="" draggable={false} />
          )}
        </div>
      ) : (
        <div className="profile-image-placeholder">{t("profile.noImage")}</div>
      )}
    </div>
  );
}

/** Dedicated profile editor: live preview, image crop/upload, privacy and presence. */
export function ProfileEditorModal() {
  const open = useStore((s) => s.profileEditorOpen);
  const closeProfileEditor = useStore((s) => s.closeProfileEditor);
  const myProfile = useStore((s) => s.myProfile);
  const profileLimits = useStore((s) => s.profileLimits);
  const loadMyProfile = useStore((s) => s.loadMyProfile);
  const saveMyProfile = useStore((s) => s.saveMyProfile);
  const uploadMyProfileImage = useStore((s) => s.uploadMyProfileImage);
  const removeMyProfileImage = useStore((s) => s.removeMyProfileImage);
  const pushToast = useStore((s) => s.pushToast);

  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [accentReset, setAccentReset] = useState(false);
  const [avatar, setAvatar] = useState<ImageDraft>(EMPTY_IMAGE);
  const [banner, setBanner] = useState<ImageDraft>(EMPTY_IMAGE);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyKind, setBusyKind] = useState<ProfileImageKind | "profile" | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const hydratedRef = useRef(false);
  const avatarUrlRef = useRef<string | null>(null);
  const bannerUrlRef = useRef<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const bannerInputRef = useRef<HTMLInputElement>(null);

  const revoke = useCallback((kind: ProfileImageKind) => {
    const ref = kind === "avatar" ? avatarUrlRef : bannerUrlRef;
    if (ref.current) {
      URL.revokeObjectURL(ref.current);
      ref.current = null;
    }
  }, []);

  // (Re)hydrate each time the editor is opened; refresh the own profile from the server.
  useEffect(() => {
    if (!open) return;
    hydratedRef.current = false;
    setError(null);
    setConfirmDiscard(false);
    setBusy(false);
    setBusyKind(null);
    setAccentReset(false);
    setDraft(null);
    revoke("avatar");
    revoke("banner");
    setAvatar(EMPTY_IMAGE);
    setBanner(EMPTY_IMAGE);
    void loadMyProfile().catch(() => {});
    return () => {
      // Release any previews if the editor is closed/unmounted while staged.
      revoke("avatar");
      revoke("banner");
    };
  }, [open, loadMyProfile, revoke]);

  // First profile snapshot after opening fills the form. Later `myProfile`
  // updates (for example after an image upload during save) never overwrite
  // unsaved text edits.
  useEffect(() => {
    if (!open || !myProfile || hydratedRef.current) return;
    hydratedRef.current = true;
    setDraft(draftFromProfile(myProfile));
  }, [open, myProfile]);

  const limits = profileLimits ?? {
    display_name_max: 32,
    bio_max: 190,
    status_max: 80,
    badge_name_max: 32,
    badge_description_max: 120,
    avatar_max_bytes: 4 * 1024 * 1024,
    banner_max_bytes: 8 * 1024 * 1024,
    avatar_size: 512,
    banner_width: 1200,
    banner_height: 400,
    allowed_types: ["image/png", "image/jpeg", "image/webp"],
  };
  const accept = limits.allowed_types.join(",");

  const dirty = useMemo(() => {
    if (!draft || !myProfile) return false;
    if (accentReset) return true;
    if (avatar.file || avatar.remove || banner.file || banner.remove) return true;
    const patch = buildPatch(draft, myProfile, false);
    if (Object.keys(patch).length > 0) return true;
    if (draft.accent && draft.accent.toLowerCase() !== myProfile.accent_color.toLowerCase()) return true;
    return false;
  }, [draft, myProfile, accentReset, avatar, banner]);

  // Protect against accidental tab close / reload while changes are unsaved.
  useEffect(() => {
    if (!open || !dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [open, dirty]);

  const closeClean = useCallback(() => {
    revoke("avatar");
    revoke("banner");
    hydratedRef.current = false;
    setAvatar(EMPTY_IMAGE);
    setBanner(EMPTY_IMAGE);
    setDraft(null);
    setError(null);
    setConfirmDiscard(false);
    closeProfileEditor();
  }, [closeProfileEditor, revoke]);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (dirty || confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    closeClean();
  }, [busy, dirty, confirmDiscard, closeClean]);

  const discardAndClose = useCallback(() => {
    if (busy) return;
    closeClean();
  }, [busy, closeClean]);

  const selectImage = useCallback(
    async (kind: ProfileImageKind, file: File) => {
      setError(null);
      const maxBytes = kind === "avatar" ? limits.avatar_max_bytes : limits.banner_max_bytes;
      if (limits.allowed_types.length > 0 && file.type && !limits.allowed_types.includes(file.type)) {
        setError(t("profile.err.invalidImage"));
        return;
      }
      if (file.size > maxBytes) {
        setError(t("profile.err.tooLarge"));
        return;
      }
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImageElement(url);
        if (!(img.naturalWidth > 0) || !(img.naturalHeight > 0)) throw new Error("invalid image");
        revoke(kind);
        if (kind === "avatar") {
          avatarUrlRef.current = url;
          setAvatar({
            file,
            src: url,
            name: file.name,
            natural: { w: img.naturalWidth, h: img.naturalHeight },
            transform: DEFAULT_CROP_TRANSFORM,
            remove: false,
          });
        } else {
          bannerUrlRef.current = url;
          setBanner({
            file,
            src: url,
            name: file.name,
            natural: { w: img.naturalWidth, h: img.naturalHeight },
            transform: DEFAULT_CROP_TRANSFORM,
            remove: false,
          });
        }
      } catch {
        URL.revokeObjectURL(url);
        setError(t("profile.err.invalidImage"));
      }
    },
    [limits, revoke, t]
  );

  const resetImage = (kind: ProfileImageKind) => {
    setError(null);
    revoke(kind);
    if (kind === "avatar") setAvatar(EMPTY_IMAGE);
    else setBanner(EMPTY_IMAGE);
  };

  const removeImage = (kind: ProfileImageKind) => {
    setError(null);
    revoke(kind);
    const savedUrl = kind === "avatar" ? myProfile?.avatar_url : myProfile?.banner_url;
    if (kind === "avatar") setAvatar({ ...EMPTY_IMAGE, remove: Boolean(savedUrl) });
    else setBanner({ ...EMPTY_IMAGE, remove: Boolean(savedUrl) });
  };

  const undoRemove = (kind: ProfileImageKind) => {
    revoke(kind);
    if (kind === "avatar") setAvatar(EMPTY_IMAGE);
    else setBanner(EMPTY_IMAGE);
  };

  const validate = (d: Draft): string | null => {
    const display = d.display_name.trim();
    if (display.length === 0 || charCount(display) > limits.display_name_max) {
      return t("profile.err.displayNameLength");
    }
    if (charCount(normalizeBio(d.bio)) > limits.bio_max) return t("profile.err.bio");
    if (charCount(d.custom_status.trim()) > limits.status_max) return t("profile.err.status");
    if (!accentReset && d.accent) {
      if (!normalizeHexColor(d.accent)) return t("profile.err.accent");
    }
    return null;
  };

  const uploadStaged = async (kind: ProfileImageKind, img: ImageDraft) => {
    if (!img.src || !img.natural) return;
    const outW = kind === "avatar" ? limits.avatar_size : limits.banner_width;
    const outH = kind === "avatar" ? limits.avatar_size : limits.banner_height;
    const mime = kind === "avatar" ? "image/png" : "image/jpeg";
    const blob = await renderCropBlob(img.src, img.natural, img.transform, outW, outH, mime, 0.9);
    const ext = mime === "image/png" ? "png" : "jpg";
    const file = new File([blob], `${kind}.${ext}`, { type: mime });
    await uploadMyProfileImage(kind, file);
  };

  const handleSave = async () => {
    if (!draft || !myProfile || busy) return;
    setError(null);
    const validation = validate(draft);
    if (validation) {
      setError(validation);
      return;
    }
    setBusy(true);
    setBusyKind(null);
    try {
      if (avatar.remove) {
        setBusyKind("avatar");
        await removeMyProfileImage("avatar");
        revoke("avatar");
        setAvatar(EMPTY_IMAGE);
      } else if (avatar.file) {
        setBusyKind("avatar");
        await uploadStaged("avatar", avatar);
        revoke("avatar");
        setAvatar(EMPTY_IMAGE);
      }
      if (banner.remove) {
        setBusyKind("banner");
        await removeMyProfileImage("banner");
        revoke("banner");
        setBanner(EMPTY_IMAGE);
      } else if (banner.file) {
        setBusyKind("banner");
        await uploadStaged("banner", banner);
        revoke("banner");
        setBanner(EMPTY_IMAGE);
      }
      setBusyKind("profile");
      const latest = useStore.getState().myProfile;
      if (!latest) throw new Error(t("profile.err.network"));
      // Normalize a valid accent before diffing.
      const normalizedDraft: Draft = {
        ...draft,
        accent: draft.accent ? normalizeHexColor(draft.accent) ?? draft.accent : "",
      };
      const patch = buildPatch(normalizedDraft, latest, accentReset);
      if (Object.keys(patch).length > 0) {
        await saveMyProfile(patch);
      }
      pushToast("success", t("profile.savedToast"));
      closeClean();
    } catch (e) {
      setError(describeProfileError(e, t));
    } finally {
      setBusy(false);
      setBusyKind(null);
    }
  };

  const previewData: ProfileCardData | null = useMemo(() => {
    if (!myProfile || !draft) return null;
    const previewAccent = draft.accent || (accentReset ? myProfile.avatar_color : myProfile.accent_color);
    const previewAvatarUrl = avatar.remove ? null : myProfile.avatar_url ?? null;
    const previewBannerUrl = banner.remove ? null : myProfile.banner_url ?? null;
    return {
      id: myProfile.id,
      username: myProfile.username,
      display_name: draft.display_name.trim() || myProfile.display_name,
      avatar_color: myProfile.avatar_color,
      accent_color: previewAccent,
      avatar_url: previewAvatarUrl,
      banner_url: previewBannerUrl,
      bio: normalizeBio(draft.bio) || null,
      custom_status: draft.custom_status.trim() || null,
      presence: draft.presence,
      online: true,
      role: myProfile.role,
      role_name: myProfile.role_name,
      role_color: myProfile.role_color,
      rank: myProfile.rank,
      is_owner: myProfile.is_owner,
      badges: myProfile.badges,
      created_at: myProfile.created_at,
      activity: null,
      voice_room: null,
    };
  }, [myProfile, draft, accentReset, avatar.remove, banner.remove]);

  const updateDraft = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((cur) => (cur ? { ...cur, [key]: value } : cur));
  };
  const updatePrivacy = (key: keyof ProfilePrivacy, value: boolean) => {
    setDraft((cur) => (cur ? { ...cur, privacy: { ...cur.privacy, [key]: value } } : cur));
  };

  const accentValue = draft?.accent ?? "";
  const accentValid = !accentValue || isHexColor(accentValue);
  const previewAccentForPicker = isHexColor(accentValue)
    ? accentValue
    : myProfile
      ? accentReset
        ? myProfile.avatar_color
        : myProfile.accent_color
      : BRAND_ACCENT;

  const avatarSlot =
    avatar.file && avatar.src && avatar.natural ? (
      <div className="avatar profile-preview-avatar-crop" style={{ width: 84, height: 84, background: "#0c111b" }}>
        <CropImage
          className="profile-preview-crop-img"
          src={avatar.src}
          natural={avatar.natural}
          transform={avatar.transform}
        />
      </div>
    ) : undefined;
  const bannerSlot =
    banner.file && banner.src && banner.natural ? (
      <CropImage
        className="profile-card-banner-img profile-preview-banner-crop"
        src={banner.src}
        natural={banner.natural}
        transform={banner.transform}
      />
    ) : undefined;

  return (
    <Modal
      open={open}
      onClose={requestClose}
      title={t("profile.editTitle")}
      icon={<UserRound size={20} />}
      size="xl"
      className="profile-editor-modal"
      closeOnBackdrop={!busy}
    >
      {!draft || !myProfile || !previewData ? (
        <div className="profile-editor-loading" role="status">
          <Loader2 size={22} className="spin" aria-hidden="true" />
          <span>{t("profile.loading")}</span>
        </div>
      ) : (
        <div className="profile-editor" data-testid="profile-editor">
          <div className="profile-editor-grid">
            <aside className="profile-editor-preview" aria-label={t("profile.preview")}>
              <div className="profile-editor-preview-label">{t("profile.preview")}</div>
              <div className="profile-editor-preview-card">
                <ProfileCardView
                  data={previewData}
                  variant="preview"
                  avatarSlot={avatarSlot}
                  bannerSlot={bannerSlot}
                />
              </div>
              <p className="field-hint">{t("profile.previewHint")}</p>
              <div className="profile-editor-account">
                <span className="ltr" dir="ltr">
                  @{myProfile.username}
                </span>
              </div>
            </aside>

            <div className="profile-editor-form">
              {error && (
                <div className="form-error profile-editor-error" role="alert" data-testid="profile-editor-error">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              <section className="profile-editor-section">
                <h3 className="section-title">
                  <ImageIcon size={16} aria-hidden="true" />
                  {t("profile.imagesSection")}
                </h3>
                <ProfileImageField
                  variant="avatar"
                  label={t("profile.avatarLabel")}
                  hint={t("profile.avatarHint", {
                    size: formatBytes(limits.avatar_max_bytes, lang),
                    width: limits.avatar_size,
                  })}
                  image={avatar}
                  savedUrl={myProfile.avatar_url}
                  inputRef={avatarInputRef}
                  accept={accept}
                  busy={busy}
                  busyNow={busyKind === "avatar"}
                  onPick={(f) => void selectImage("avatar", f)}
                  onTransform={(next) => setAvatar((cur) => ({ ...cur, transform: next }))}
                  onReset={() => resetImage("avatar")}
                  onRemove={() => removeImage("avatar")}
                  onUndoRemove={() => undoRemove("avatar")}
                  t={t}
                />
                <ProfileImageField
                  variant="banner"
                  label={t("profile.bannerLabel")}
                  hint={t("profile.bannerHint", {
                    size: formatBytes(limits.banner_max_bytes, lang),
                    width: limits.banner_width,
                    height: limits.banner_height,
                  })}
                  image={banner}
                  savedUrl={myProfile.banner_url}
                  inputRef={bannerInputRef}
                  accept={accept}
                  busy={busy}
                  busyNow={busyKind === "banner"}
                  onPick={(f) => void selectImage("banner", f)}
                  onTransform={(next) => setBanner((cur) => ({ ...cur, transform: next }))}
                  onReset={() => resetImage("banner")}
                  onRemove={() => removeImage("banner")}
                  onUndoRemove={() => undoRemove("banner")}
                  t={t}
                />
              </section>

              <section className="profile-editor-section">
                <h3 className="section-title">{t("profile.identitySection")}</h3>

                <div className="field">
                  <label htmlFor="profile-display-name">{t("profile.displayName")}</label>
                  <input
                    id="profile-display-name"
                    className="input"
                    type="text"
                    value={draft.display_name}
                    maxLength={limits.display_name_max * 2}
                    disabled={busy}
                    dir="auto"
                    onChange={(e) => updateDraft("display_name", e.target.value)}
                    aria-invalid={!draft.display_name.trim() || charCount(draft.display_name.trim()) > limits.display_name_max}
                  />
                  <div className="profile-field-meta">
                    <span className="field-hint">{t("profile.displayNameHint")}</span>
                    <span
                      className={`profile-char-count ${
                        charCount(draft.display_name.trim()) > limits.display_name_max ? "is-over" : ""
                      }`}
                    >
                      {t("profile.charCount", {
                        count: charCount(draft.display_name.trim()),
                        max: limits.display_name_max,
                      })}
                    </span>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="profile-status">{t("profile.customStatus")}</label>
                  <input
                    id="profile-status"
                    className="input"
                    type="text"
                    value={draft.custom_status}
                    disabled={busy}
                    dir="auto"
                    onChange={(e) => updateDraft("custom_status", e.target.value.replace(/[\r\n]+/g, " "))}
                    aria-invalid={charCount(draft.custom_status.trim()) > limits.status_max}
                  />
                  <div className="profile-field-meta">
                    <span className="field-hint">{t("profile.customStatusHint")}</span>
                    <span
                      className={`profile-char-count ${
                        charCount(draft.custom_status.trim()) > limits.status_max ? "is-over" : ""
                      }`}
                    >
                      {t("profile.charCount", {
                        count: charCount(draft.custom_status.trim()),
                        max: limits.status_max,
                      })}
                    </span>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="profile-bio">{t("profile.bio")}</label>
                  <textarea
                    id="profile-bio"
                    className="input profile-bio-input"
                    rows={4}
                    value={draft.bio}
                    disabled={busy}
                    dir="auto"
                    onChange={(e) => updateDraft("bio", e.target.value)}
                    aria-invalid={charCount(normalizeBio(draft.bio)) > limits.bio_max}
                  />
                  <div className="profile-field-meta">
                    <span className="field-hint">{t("profile.bioHint")}</span>
                    <span
                      className={`profile-char-count ${
                        charCount(normalizeBio(draft.bio)) > limits.bio_max ? "is-over" : ""
                      }`}
                    >
                      {t("profile.charCount", {
                        count: charCount(normalizeBio(draft.bio)),
                        max: limits.bio_max,
                      })}
                    </span>
                  </div>
                </div>
              </section>

              <section className="profile-editor-section">
                <h3 className="section-title">{t("profile.presenceSection")}</h3>
                <div className="presence-options" role="radiogroup" aria-label={t("profile.presenceSection")}>
                  {PRESENCE_PREFERENCES.map((value) => {
                    const active = draft.presence === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`presence-option presence-${value} ${active ? "is-active" : ""}`}
                        disabled={busy}
                        onClick={() => updateDraft("presence", value)}
                        data-presence={value}
                      >
                        <span className="presence-option-icon">{PRESENCE_ICON[value]}</span>
                        <span className="presence-option-text">
                          <strong>{t(`presence.${value}`)}</strong>
                          <small>{t(`presence.${value}Hint`)}</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="profile-editor-section">
                <h3 className="section-title">{t("profile.accentSection")}</h3>
                <div className="accent-swatches" role="group" aria-label={t("profile.accentSection")}>
                  {ACCENT_SWATCHES.map((color) => {
                    const selected = !accentReset && accentValue.toLowerCase() === color;
                    return (
                      <button
                        key={color}
                        type="button"
                        className={`accent-swatch ${selected ? "is-selected" : ""}`}
                        style={{ background: color }}
                        title={color}
                        aria-label={color}
                        aria-pressed={selected}
                        disabled={busy}
                        onClick={() => {
                          setAccentReset(false);
                          updateDraft("accent", color);
                        }}
                      />
                    );
                  })}
                </div>
                <div className="accent-custom-row">
                  <label className="accent-picker-label" htmlFor="profile-accent-picker">
                    {t("profile.accentCustom")}
                  </label>
                  <div className="accent-picker-controls">
                    <input
                      id="profile-accent-picker"
                      type="color"
                      className="accent-color-input"
                      value={previewAccentForPicker}
                      disabled={busy}
                      onChange={(e) => {
                        setAccentReset(false);
                        updateDraft("accent", e.target.value.toLowerCase());
                      }}
                      aria-label={t("profile.accentCustom")}
                    />
                    <input
                      id="profile-accent-hex"
                      type="text"
                      className="input accent-hex-input ltr"
                      dir="ltr"
                      value={accentValue}
                      placeholder={t("profile.accentAuto")}
                      disabled={busy}
                      spellCheck={false}
                      onChange={(e) => {
                        setAccentReset(false);
                        updateDraft("accent", e.target.value.trim());
                      }}
                      onBlur={(e) => {
                        const normalized = normalizeHexColor(e.target.value);
                        if (normalized) updateDraft("accent", normalized);
                      }}
                      aria-invalid={!accentValid}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setAccentReset(true);
                        updateDraft("accent", "");
                      }}
                      data-testid="profile-accent-reset"
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      {t("profile.accentReset")}
                    </button>
                  </div>
                  {!accentValid && (
                    <span className="field-error" role="alert">
                      {t("profile.err.accent")}
                    </span>
                  )}
                </div>
              </section>

              <section className="profile-editor-section">
                <h3 className="section-title">{t("profile.privacySection")}</h3>
                <p className="field-hint profile-privacy-intro">{t("profile.privacyIntro")}</p>
                <div className="profile-privacy-list">
                  {(["bio", "status", "activity", "voice"] as const).map((key) => (
                    <label key={key} className="profile-toggle" htmlFor={`profile-privacy-${key}`}>
                      <input
                        id={`profile-privacy-${key}`}
                        type="checkbox"
                        className="profile-toggle-input"
                        checked={draft.privacy[key]}
                        disabled={busy}
                        onChange={(e) => updatePrivacy(key, e.target.checked)}
                        data-privacy={key}
                      />
                      <span className="profile-toggle-track" aria-hidden="true">
                        <span className="profile-toggle-thumb" />
                      </span>
                      <span className="profile-toggle-text">
                        <strong>{t(`profile.privacy.${key}`)}</strong>
                        <small>{t(`profile.privacy.${key}Hint`)}</small>
                      </span>
                    </label>
                  ))}
                </div>
              </section>
            </div>
          </div>

          <div className="profile-editor-actions">
            {confirmDiscard && (
              <div className="profile-discard-bar" role="alert" data-testid="profile-discard-bar">
                <span className="profile-discard-text">
                  <AlertTriangle size={15} aria-hidden="true" />
                  {t("profile.unsavedChanges")}
                </span>
                <div className="profile-discard-buttons">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setConfirmDiscard(false)}
                    disabled={busy}
                    data-testid="profile-keep-editing"
                  >
                    {t("profile.keepEditing")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={discardAndClose}
                    disabled={busy}
                    data-testid="profile-discard"
                  >
                    {t("profile.discardChanges")}
                  </button>
                </div>
              </div>
            )}
            <div className="profile-editor-buttons">
              <span className={`profile-dirty-hint ${dirty ? "is-dirty" : ""}`} aria-live="polite">
                {dirty ? t("profile.unsavedShort") : t("profile.noChanges")}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={requestClose}
                disabled={busy}
                data-testid="profile-cancel"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSave()}
                disabled={busy || !dirty}
                data-testid="profile-save"
              >
                {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
                {busy ? t("profile.saving") : t("profile.saveChanges")}
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
