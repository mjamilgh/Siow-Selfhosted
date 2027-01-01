//! User profiles, personalization, profile images and server-assigned badges.
//!
//! * Profile text/color/privacy/presence edits always target the authenticated
//!   session user (the server never trusts a client-supplied user id).
//! * Avatar/banner uploads are sniffed from magic bytes, checked for animation
//!   and dimensions, then decoded and re-encoded server-side into fixed-size
//!   static images with fresh generated file names in `files_dir`.
//! * Public profiles are built per viewer with every privacy preference applied
//!   server-side before the response leaves the process.
//! * Custom badges are managed only by roles holding `manage_roles`, with rank
//!   checks preventing self-grant or managing equal/higher ranked members.

use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::auth::AuthUser;
use super::db::{BadgeWriteError, ProfileFields};
use super::error::ApiError;
use super::models::*;
use super::permissions::{self, Access};
use super::util::{new_id, validate_display_name};
use super::AppState;

pub const PROFILE_AVATAR: &str = "avatar";
pub const PROFILE_BANNER: &str = "banner";
pub const PRESENCE_VALUES: [&str; 4] = ["online", "idle", "dnd", "invisible"];

/// Hard cap for a single processed profile image before it is written to disk.
const MAX_PROCESSED_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct BadgeAdminDto {
    #[serde(flatten)]
    pub badge: BadgeDto,
    pub assignees: Vec<String>,
}

// ------------------------------------------------------------ validation

fn valid_color(color: &str) -> bool {
    let c = color.trim();
    (c.len() == 7 || c.len() == 4)
        && c.starts_with('#')
        && c[1..].chars().all(|ch| ch.is_ascii_hexdigit())
}

fn normalize_color(color: &str) -> String {
    let c = color.trim().to_ascii_lowercase();
    if c.len() == 4 {
        let b = c.as_bytes();
        format!(
            "#{}{}{}{}{}{}",
            b[1] as char, b[1] as char, b[2] as char, b[2] as char, b[3] as char, b[3] as char
        )
    } else {
        c
    }
}

fn clean_accent(raw: Option<&str>) -> Result<String, ApiError> {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(String::new());
    };
    if !valid_color(value) {
        return Err(ApiError::bad_request(
            "accent color must be a hex color such as #5865f2",
        ));
    }
    Ok(normalize_color(value))
}

fn clean_bio(raw: &str) -> Result<String, ApiError> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.chars().any(|c| c.is_control() && c != '\n') {
        return Err(ApiError::bad_request("bio contains invalid characters"));
    }
    if trimmed.chars().count() > BIO_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "bio must be at most {BIO_MAX_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn clean_status(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request(
            "custom status contains invalid characters",
        ));
    }
    if trimmed.chars().count() > STATUS_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "custom status must be at most {STATUS_MAX_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn clean_presence(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_ascii_lowercase();
    if !PRESENCE_VALUES.contains(&value.as_str()) {
        return Err(ApiError::bad_request(
            "presence must be online, idle, dnd or invisible",
        ));
    }
    Ok(value)
}

fn clean_badge_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > BADGE_NAME_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "badge name must be 1-{BADGE_NAME_MAX_CHARS} characters"
        )));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request(
            "badge name contains invalid characters",
        ));
    }
    Ok(name.to_string())
}

fn clean_badge_description(raw: &str) -> Result<String, ApiError> {
    let text = raw.trim();
    if text.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request(
            "badge description contains invalid characters",
        ));
    }
    if text.chars().count() > BADGE_DESC_MAX_CHARS {
        return Err(ApiError::bad_request(format!(
            "badge description must be at most {BADGE_DESC_MAX_CHARS} characters"
        )));
    }
    Ok(text.to_string())
}

fn clean_badge_icon(raw: &str) -> Result<String, ApiError> {
    let icon = raw.trim();
    if !BADGE_ICON_NAMES.contains(&icon) {
        return Err(ApiError::bad_request(
            "unknown badge icon (choose one of the built-in badge icons)",
        ));
    }
    Ok(icon.to_string())
}

fn clean_badge_color(raw: &str) -> Result<String, ApiError> {
    let color = raw.trim();
    if !valid_color(color) {
        return Err(ApiError::bad_request(
            "badge color must be a hex color such as #5865f2",
        ));
    }
    Ok(normalize_color(color))
}

fn map_badge_write_error(e: BadgeWriteError) -> ApiError {
    match e {
        BadgeWriteError::NameTaken => {
            ApiError::new(StatusCode::CONFLICT, "a badge with this name already exists")
        }
        BadgeWriteError::NotFound => ApiError::not_found("badge or user not found"),
        BadgeWriteError::Db(e) => ApiError::from(e),
    }
}

fn safe_internal_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && !name.contains(['/', '\\'])
        && Path::new(name)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s == name)
            .unwrap_or(false)
}

fn check_rate(state: &AppState, key: &str, max: usize, secs: u64, message: &str) -> Result<(), ApiError> {
    if state.rate.check(key, max, Duration::from_secs(secs)) {
        Ok(())
    } else {
        Err(ApiError::too_many(message))
    }
}

// ------------------------------------------------------------ image pipeline

fn sniff_profile_format(data: &[u8]) -> Option<ImageFormat> {
    if data.len() >= 8 && data[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(ImageFormat::Png);
    }
    if data.len() >= 3 && data[..3] == [0xFF, 0xD8, 0xFF] {
        return Some(ImageFormat::Jpeg);
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some(ImageFormat::WebP);
    }
    None
}

/// APNG files carry an `acTL` chunk before `IDAT`. Static PNGs never do.
fn png_is_animated(data: &[u8]) -> bool {
    let mut pos = 8usize;
    while pos + 8 <= data.len() {
        let len = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let ctype = &data[pos + 4..pos + 8];
        if ctype == b"acTL" {
            return true;
        }
        if ctype == b"IDAT" || ctype == b"IEND" {
            break;
        }
        let Some(next) = pos
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
        else {
            break;
        };
        if next <= pos || next > data.len() {
            break;
        }
        pos = next;
    }
    false
}

/// Extended WebP animations set the animation flag in `VP8X` and/or contain
/// `ANIM`/`ANMF` chunks. Only static WebP images are accepted for profiles.
fn webp_is_animated(data: &[u8]) -> bool {
    let mut pos = 12usize;
    while pos + 8 <= data.len() {
        let fourcc = &data[pos..pos + 4];
        if fourcc == b"ANIM" || fourcc == b"ANMF" {
            return true;
        }
        if fourcc == b"VP8X" && pos + 8 < data.len() && data[pos + 8] & 0x02 != 0 {
            return true;
        }
        let size = u32::from_le_bytes([data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]]) as usize;
        let Some(next) = pos
            .checked_add(8)
            .and_then(|v| v.checked_add(size))
            .and_then(|v| v.checked_add(size & 1))
        else {
            break;
        };
        if next <= pos || next > data.len() {
            break;
        }
        pos = next;
    }
    false
}

/// Decode untrusted image bytes with strict header limits. Returns a clear
/// client-facing error for unsupported, animated, oversized or corrupt data.
fn decode_profile_image(data: &[u8], options: &ProfileOptions) -> Result<DynamicImage, String> {
    let format = sniff_profile_format(data).ok_or_else(|| {
        "unsupported image format: only PNG, JPEG and WebP images are allowed".to_string()
    })?;
    match format {
        ImageFormat::Png if png_is_animated(data) => {
            return Err("animated images are not supported for profile pictures".into());
        }
        ImageFormat::WebP if webp_is_animated(data) => {
            return Err("animated images are not supported for profile pictures".into());
        }
        _ => {}
    }

    // Read the header first so oversized images are rejected with a clear
    // message before any pixel buffer is allocated.
    let header_reader = ImageReader::with_format(Cursor::new(data), format);
    let (width, height) = header_reader
        .into_dimensions()
        .map_err(|_| "image is corrupted or could not be decoded".to_string())?;
    if width == 0 || height == 0 {
        return Err("image dimensions are invalid".into());
    }
    if width > options.max_dimension || height > options.max_dimension {
        return Err(format!(
            "image dimensions exceed the maximum of {}x{} pixels",
            options.max_dimension, options.max_dimension
        ));
    }
    if (width as u64).saturating_mul(height as u64) > options.max_pixels {
        return Err("image pixel count is too large".into());
    }

    let mut limits = Limits::default();
    limits.max_image_width = Some(options.max_dimension);
    limits.max_image_height = Some(options.max_dimension);
    limits.max_alloc = Some(
        options
            .max_pixels
            .saturating_mul(8)
            .clamp(16 * 1024 * 1024, 512 * 1024 * 1024),
    );

    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    reader.limits(limits);
    reader
        .decode()
        .map_err(|_| "image is corrupted or could not be decoded".to_string())
}

fn flatten_on_dark(img: &DynamicImage) -> image::RgbImage {
    let rgba = img.to_rgba8();
    let mut out = image::RgbImage::new(rgba.width(), rgba.height());
    // Blend transparency onto the app's dark surface instead of black bars.
    let bg = [0x23u32, 0x24u32, 0x27u32];
    for (x, y, p) in rgba.enumerate_pixels() {
        let a = p[3] as u32;
        let inv = 255 - a;
        out.put_pixel(
            x,
            y,
            image::Rgb([
                ((p[0] as u32 * a + bg[0] * inv) / 255) as u8,
                ((p[1] as u32 * a + bg[1] * inv) / 255) as u8,
                ((p[2] as u32 * a + bg[2] * inv) / 255) as u8,
            ]),
        );
    }
    out
}

fn encode_jpeg(rgb: &image::RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut cursor = Cursor::new(&mut out);
        let mut encoder = JpegEncoder::new_with_quality(&mut cursor, quality);
        encoder
            .encode_image(rgb)
            .map_err(|_| "could not encode profile image".to_string())?;
    }
    Ok(out)
}

struct ProcessedImage {
    bytes: Vec<u8>,
    mime: &'static str,
    width: u32,
    height: u32,
    extension: &'static str,
}

fn process_profile_image(
    kind: &str,
    data: &[u8],
    options: &ProfileOptions,
) -> Result<ProcessedImage, String> {
    let img = decode_profile_image(data, options)?;
    if kind == PROFILE_BANNER {
        let width = options.banner_width.clamp(64, 2048);
        let height = options.banner_height.clamp(64, 1024);
        let sized = img.resize_to_fill(width, height, FilterType::Lanczos3);
        let rgb = flatten_on_dark(&sized);
        let bytes = encode_jpeg(&rgb, 86)?;
        if bytes.len() > MAX_PROCESSED_BYTES {
            return Err("processed banner image is too large".into());
        }
        Ok(ProcessedImage {
            bytes,
            mime: "image/jpeg",
            width: rgb.width(),
            height: rgb.height(),
            extension: "jpg",
        })
    } else {
        let size = options.avatar_size.clamp(64, 1024);
        let sized = img.resize_to_fill(size, size, FilterType::Lanczos3);
        let rgba = sized.to_rgba8();
        let has_transparency = rgba.pixels().any(|p| p[3] < 255);
        if has_transparency {
            let mut out = Vec::new();
            {
                let mut cursor = Cursor::new(&mut out);
                DynamicImage::ImageRgba8(rgba)
                    .write_to(&mut cursor, ImageFormat::Png)
                    .map_err(|_| "could not encode profile image".to_string())?;
            }
            if out.len() > MAX_PROCESSED_BYTES {
                return Err("processed avatar image is too large".into());
            }
            Ok(ProcessedImage {
                bytes: out,
                mime: "image/png",
                width: size,
                height: size,
                extension: "png",
            })
        } else {
            let rgb = DynamicImage::ImageRgba8(rgba).to_rgb8();
            let bytes = encode_jpeg(&rgb, 88)?;
            if bytes.len() > MAX_PROCESSED_BYTES {
                return Err("processed avatar image is too large".into());
            }
            Ok(ProcessedImage {
                bytes,
                mime: "image/jpeg",
                width: size,
                height: size,
                extension: "jpg",
            })
        }
    }
}

fn fmt_limit(bytes: u64) -> String {
    if bytes >= 1024 * 1024 && bytes % (1024 * 1024) == 0 {
        format!("{} MB", bytes / (1024 * 1024))
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} bytes")
    }
}

// ------------------------------------------------------------ DTO builders

pub fn own_profile_dto(state: &AppState, user: &UserRow) -> Result<OwnProfileDto, ApiError> {
    let access = permissions::access_for(&state.db, user)?;
    let role = if user.is_owner {
        permissions::OWNER_ROLE.to_string()
    } else {
        user.role.clone()
    };
    let badges: Vec<BadgeDto> = state
        .db
        .badges_for_user(&user.id)?
        .iter()
        .map(BadgeRow::dto)
        .collect();
    Ok(OwnProfileDto {
        id: user.id.clone(),
        username: user.username.clone(),
        display_name: user.display_name.clone(),
        avatar_color: user.avatar_color.clone(),
        accent_color: user.effective_accent(),
        bio: user.bio.clone(),
        custom_status: user.custom_status.clone(),
        presence: user.presence.clone(),
        privacy: PrivacyDto {
            bio: user.privacy_bio,
            status: user.privacy_status,
            activity: user.privacy_activity,
            voice: user.privacy_voice,
        },
        avatar_url: profile_avatar_url(&user.id, user.avatar_image_id.as_deref()),
        banner_url: profile_banner_url(&user.id, user.banner_image_id.as_deref()),
        role,
        role_name: access.role.name.clone(),
        role_color: access.role.color.clone(),
        rank: access.rank(),
        is_owner: user.is_owner,
        badges,
        created_at: user.created_at.clone(),
        updated_at: user.profile_updated_at.clone(),
    })
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Build the viewer-specific public profile. Every private field is omitted
/// here on the server before serialization.
pub fn public_profile_dto(
    state: &AppState,
    viewer: &UserRow,
    target: &UserRow,
) -> Result<PublicProfileDto, ApiError> {
    let is_self = viewer.id == target.id;
    let access = permissions::access_for(&state.db, target)?;
    let connected = state.is_online(&target.id);
    let badges: Vec<BadgeDto> = state
        .db
        .badges_for_user(&target.id)?
        .iter()
        .map(BadgeRow::dto)
        .collect();

    let bio = if is_self || target.privacy_bio {
        non_empty(&target.bio)
    } else {
        None
    };
    let custom_status = if is_self || target.privacy_status {
        non_empty(&target.custom_status)
    } else {
        None
    };

    // Voice room / activity: only when the member is actually in the active
    // voice room AND the viewer may view that channel. Lock ordering: read the
    // voice snapshot, release the lock, then touch the database.
    let (in_room, sharing) = {
        let voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
        let in_room = if voice.members.contains_key(&target.id) {
            voice.channel_id.clone()
        } else {
            None
        };
        let sharing = voice.sharer.as_deref() == Some(target.id.as_str());
        (in_room, sharing)
    };
    let mut voice_room = None;
    let mut activity = None;
    if let Some(cid) = in_room {
        let viewer_can_view = permissions::channel_allowed(&state.db, viewer, &cid, permissions::CH_VIEW)
            .unwrap_or(false);
        if viewer_can_view {
            let channel_name = state
                .db
                .channel_by_id(&cid)?
                .map(|c| c.name)
                .unwrap_or_default();
            if is_self || target.privacy_voice {
                voice_room = Some(ProfileVoiceRoomDto {
                    channel_id: cid,
                    channel_name,
                    sharing,
                });
            }
            if is_self || target.privacy_activity {
                activity = Some(ProfileActivityDto {
                    kind: if sharing { "screen_share" } else { "voice" }.to_string(),
                });
            }
        }
    }

    let (presence, online) = if is_self {
        let presence = if connected {
            match target.presence.as_str() {
                "idle" | "dnd" | "invisible" => target.presence.clone(),
                _ => "online".to_string(),
            }
        } else {
            "offline".to_string()
        };
        (presence, connected)
    } else {
        (
            target.public_presence(connected).to_string(),
            connected && target.presence != "invisible",
        )
    };

    let role = if target.is_owner {
        permissions::OWNER_ROLE.to_string()
    } else {
        target.role.clone()
    };

    Ok(PublicProfileDto {
        id: target.id.clone(),
        username: target.username.clone(),
        display_name: target.display_name.clone(),
        avatar_color: target.avatar_color.clone(),
        accent_color: target.effective_accent(),
        avatar_url: profile_avatar_url(&target.id, target.avatar_image_id.as_deref()),
        banner_url: profile_banner_url(&target.id, target.banner_image_id.as_deref()),
        bio,
        custom_status,
        presence,
        online,
        role,
        role_name: access.role.name.clone(),
        role_color: access.role.color.clone(),
        rank: access.rank(),
        is_owner: target.is_owner,
        badges,
        activity,
        voice_room,
        created_at: target.created_at.clone(),
    })
}

pub fn badge_admin_list(state: &AppState) -> Result<Vec<BadgeAdminDto>, ApiError> {
    let mut out = Vec::new();
    for badge in state.db.list_badges()? {
        let assignees = state.db.badge_assignees(&badge.id)?;
        out.push(BadgeAdminDto {
            badge: badge.dto(),
            assignees,
        });
    }
    Ok(out)
}

// ------------------------------------------------------------ broadcasts

/// Notify clients that a profile changed. With `Some(user_id)` only that
/// member's open profile card (and their own editor, on their own clients)
/// refreshes; with `None` every open profile card refreshes (role/badge
/// definition changes). No profile data is carried in the event itself, so
/// privacy filtering always happens on the follow-up authenticated GET.
pub fn broadcast_profile_updated(state: &AppState, user_id: Option<&str>) {
    let event = match user_id {
        Some(id) => json!({ "type": "profile.updated", "user_id": id }),
        None => json!({ "type": "profile.updated" }),
    };
    state.broadcast(&event);
}

pub fn broadcast_badges(state: &AppState) {
    if let Ok(badges) = badge_admin_list(state) {
        state.broadcast(&json!({ "type": "badges.update", "badges": badges }));
    }
}

// ------------------------------------------------------------ handlers

pub async fn get_own_profile(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Value>, ApiError> {
    let user = state
        .db
        .user_by_id(&auth.user.id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    Ok(Json(json!({
        "profile": own_profile_dto(&state, &user)?,
        "limits": state.options.profile.limits_dto(),
    })))
}

#[derive(Debug, Deserialize)]
pub struct PrivacyPatch {
    #[serde(default)]
    pub bio: Option<bool>,
    #[serde(default)]
    pub status: Option<bool>,
    #[serde(default)]
    pub activity: Option<bool>,
    #[serde(default)]
    pub voice: Option<bool>,
}

/// Distinguishes an absent `accent_color` (no change) from an explicit `null`
/// (reset to the generated avatar color).
fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

#[derive(Debug, Deserialize)]
pub struct ProfilePatch {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(default)]
    pub custom_status: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub accent_color: Option<Option<String>>,
    #[serde(default)]
    pub presence: Option<String>,
    #[serde(default)]
    pub privacy: Option<PrivacyPatch>,
}

pub async fn update_own_profile(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(patch): Json<ProfilePatch>,
) -> Result<Json<Value>, ApiError> {
    check_rate(
        &state,
        &format!("profile_update:{}", auth.user.id),
        120,
        600,
        "too many profile updates. Please wait a bit and try again.",
    )?;
    let current = state
        .db
        .user_by_id(&auth.user.id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;

    let privacy_patch_present = patch.privacy.as_ref().map_or(false, |p| {
        p.bio.is_some() || p.status.is_some() || p.activity.is_some() || p.voice.is_some()
    });
    if patch.display_name.is_none()
        && patch.bio.is_none()
        && patch.custom_status.is_none()
        && patch.accent_color.is_none()
        && patch.presence.is_none()
        && !privacy_patch_present
    {
        return Err(ApiError::bad_request("no profile changes were provided"));
    }

    let mut fields = ProfileFields {
        display_name: current.display_name.clone(),
        bio: current.bio.clone(),
        custom_status: current.custom_status.clone(),
        accent_color: current.accent_color.clone(),
        presence: current.presence.clone(),
        privacy_bio: current.privacy_bio,
        privacy_status: current.privacy_status,
        privacy_activity: current.privacy_activity,
        privacy_voice: current.privacy_voice,
    };
    let mut changed: Vec<&'static str> = Vec::new();

    if let Some(raw) = patch.display_name {
        let next = raw.trim().to_string();
        validate_display_name(&next).map_err(ApiError::bad_request)?;
        if next != fields.display_name {
            fields.display_name = next;
            changed.push("display_name");
        }
    }
    if let Some(raw) = patch.bio {
        let next = clean_bio(&raw)?;
        if next != fields.bio {
            fields.bio = next;
            changed.push("bio");
        }
    }
    if let Some(raw) = patch.custom_status {
        let next = clean_status(&raw)?;
        if next != fields.custom_status {
            fields.custom_status = next;
            changed.push("custom_status");
        }
    }
    if let Some(raw) = patch.accent_color {
        let next = clean_accent(raw.as_deref())?;
        if next != fields.accent_color {
            fields.accent_color = next;
            changed.push("accent_color");
        }
    }
    if let Some(raw) = patch.presence {
        let next = clean_presence(&raw)?;
        if next != fields.presence {
            fields.presence = next;
            changed.push("presence");
        }
    }
    if let Some(privacy) = patch.privacy {
        if let Some(v) = privacy.bio {
            if v != fields.privacy_bio {
                fields.privacy_bio = v;
                changed.push("privacy.bio");
            }
        }
        if let Some(v) = privacy.status {
            if v != fields.privacy_status {
                fields.privacy_status = v;
                changed.push("privacy.status");
            }
        }
        if let Some(v) = privacy.activity {
            if v != fields.privacy_activity {
                fields.privacy_activity = v;
                changed.push("privacy.activity");
            }
        }
        if let Some(v) = privacy.voice {
            if v != fields.privacy_voice {
                fields.privacy_voice = v;
                changed.push("privacy.voice");
            }
        }
    }

    let updated = state
        .db
        .update_profile(&auth.user.id, &fields)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;

    if !changed.is_empty() {
        let _ = state.db.log_moderation(
            "profile.update",
            &auth.user.id,
            Some(&updated.id),
            Some(&updated.display_name),
            None,
            Some(&format!("fields={}", changed.join(","))),
        );
        // `presence` carries the fresh UserDto list (display name, avatar,
        // accent, presence) to every connected client; `profile.updated`
        // refreshes any open profile card for this member.
        state.refresh_voice_member_profile(&updated);
        state.broadcast_presence();
        broadcast_profile_updated(&state, Some(&updated.id));
    }

    Ok(Json(json!({
        "profile": own_profile_dto(&state, &updated)?,
        "limits": state.options.profile.limits_dto(),
    })))
}

async fn handle_image_upload(
    state: Arc<AppState>,
    auth: AuthUser,
    kind: &'static str,
    mut multipart: Multipart,
) -> Result<Json<Value>, ApiError> {
    let label = if kind == PROFILE_BANNER { "banner" } else { "avatar" };
    let options = state.options.profile.clone();
    let max_bytes = if kind == PROFILE_BANNER {
        options.banner_max_bytes
    } else {
        options.avatar_max_bytes
    };
    check_rate(
        &state,
        &format!("profile_image:{}", auth.user.id),
        30,
        600,
        "too many profile image uploads. Please wait a bit and try again.",
    )?;

    let mut data: Option<Vec<u8>> = None;
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => {
                return Err(ApiError::bad_request(
                    "profile image upload failed or was interrupted",
                ))
            }
        };
        if field.name() != Some("file") {
            let _ = field.bytes().await;
            continue;
        }
        if data.is_some() {
            let _ = field.bytes().await;
            continue;
        }
        let mut bytes: Vec<u8> = Vec::new();
        let mut field = field;
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    if bytes.len() + chunk.len() > max_bytes as usize {
                        return Err(ApiError::payload_too_large(format!(
                            "{label} image is larger than the maximum allowed size of {}",
                            fmt_limit(max_bytes)
                        )));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => {
                    return Err(ApiError::bad_request(
                        "profile image upload failed or was interrupted",
                    ))
                }
            }
        }
        data = Some(bytes);
    }

    let data = data.ok_or_else(|| ApiError::bad_request("profile image file is required"))?;
    if data.is_empty() {
        return Err(ApiError::bad_request("profile image file is empty"));
    }

    let kind_owned = kind.to_string();
    let opts = options.clone();
    let processed = tokio::task::spawn_blocking(move || process_profile_image(&kind_owned, &data, &opts))
        .await
        .map_err(|_| ApiError::internal("could not process profile image"))?
        .map_err(ApiError::bad_request)?;

    let internal = format!("{}.{}", new_id(), processed.extension);
    if !safe_internal_name(&internal) {
        return Err(ApiError::internal("could not allocate profile image name"));
    }
    let disk_path = state.files_dir.join(&internal);
    tokio::fs::write(&disk_path, &processed.bytes)
        .await
        .map_err(|e| {
            tracing::error!("could not write profile image: {e}");
            ApiError::internal("could not store profile image")
        })?;

    let stored = state.db.replace_profile_image(
        &auth.user.id,
        kind,
        &internal,
        processed.mime,
        processed.bytes.len() as i64,
        processed.width as i64,
        processed.height as i64,
    );
    let (_new_row, old_row) = match stored {
        Ok(v) => v,
        Err(e) => {
            let _ = tokio::fs::remove_file(&disk_path).await;
            return Err(ApiError::from(e));
        }
    };
    if let Some(old) = old_row {
        if old.internal_name != internal && safe_internal_name(&old.internal_name) {
            let _ = tokio::fs::remove_file(state.files_dir.join(&old.internal_name)).await;
        }
    }

    let _ = state.db.log_moderation(
        "profile.image.update",
        &auth.user.id,
        Some(&auth.user.id),
        Some(&auth.user.display_name),
        None,
        Some(&format!(
            "kind={kind} mime={} bytes={} size={}x{}",
            processed.mime,
            processed.bytes.len(),
            processed.width,
            processed.height
        )),
    );

    let fresh = state
        .db
        .user_by_id(&auth.user.id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    state.refresh_voice_member_profile(&fresh);
    state.broadcast_presence();
    broadcast_profile_updated(&state, Some(&fresh.id));
    Ok(Json(json!({
        "profile": own_profile_dto(&state, &fresh)?,
        "limits": state.options.profile.limits_dto(),
    })))
}

pub async fn upload_avatar(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    multipart: Multipart,
) -> Result<Json<Value>, ApiError> {
    handle_image_upload(state, auth, PROFILE_AVATAR, multipart).await
}

pub async fn upload_banner(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    multipart: Multipart,
) -> Result<Json<Value>, ApiError> {
    handle_image_upload(state, auth, PROFILE_BANNER, multipart).await
}

async fn remove_image(
    state: &Arc<AppState>,
    auth: &AuthUser,
    kind: &'static str,
) -> Result<Json<Value>, ApiError> {
    check_rate(
        state,
        &format!("profile_image:{}", auth.user.id),
        30,
        600,
        "too many profile image changes. Please wait a bit and try again.",
    )?;
    let old = state.db.remove_profile_image(&auth.user.id, kind)?;
    let mut removed_file = false;
    if let Some(old) = &old {
        if safe_internal_name(&old.internal_name) {
            removed_file = tokio::fs::remove_file(state.files_dir.join(&old.internal_name))
                .await
                .is_ok();
        }
    }
    if old.is_some() {
        let _ = state.db.log_moderation(
            "profile.image.remove",
            &auth.user.id,
            Some(&auth.user.id),
            Some(&auth.user.display_name),
            None,
            Some(&format!("kind={kind} file_removed={removed_file}")),
        );
    }
    let fresh = state
        .db
        .user_by_id(&auth.user.id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    state.refresh_voice_member_profile(&fresh);
    state.broadcast_presence();
    broadcast_profile_updated(state, Some(&fresh.id));
    Ok(Json(json!({
        "profile": own_profile_dto(state, &fresh)?,
        "limits": state.options.profile.limits_dto(),
    })))
}

pub async fn delete_avatar(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Value>, ApiError> {
    remove_image(&state, &auth, PROFILE_AVATAR).await
}

pub async fn delete_banner(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Value>, ApiError> {
    remove_image(&state, &auth, PROFILE_BANNER).await
}

pub async fn get_public_profile(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(user_id): AxumPath<String>,
) -> Result<Json<Value>, ApiError> {
    let target = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    Ok(Json(json!({
        "profile": public_profile_dto(&state, &auth.user, &target)?,
    })))
}

/// Authenticated serving of profile images. Only metadata rows created by the
/// server are ever read; user-supplied names never become filesystem paths.
pub async fn download_profile_image(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    AxumPath((user_id, kind)): AxumPath<(String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Response, ApiError> {
    if kind != PROFILE_AVATAR && kind != PROFILE_BANNER {
        return Err(ApiError::not_found("profile image not found"));
    }
    if user_id.is_empty()
        || user_id.len() > 64
        || !user_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ApiError::not_found("profile image not found"));
    }
    let user = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("profile image not found"))?;
    let image_id = if kind == PROFILE_BANNER {
        user.banner_image_id.as_deref()
    } else {
        user.avatar_image_id.as_deref()
    };
    let Some(image_id) = image_id else {
        return Err(ApiError::not_found("profile image not found"));
    };
    let row = state
        .db
        .profile_image_by_id(image_id)?
        .filter(|r| r.user_id == user_id && r.kind == kind)
        .ok_or_else(|| ApiError::not_found("profile image not found"))?;
    // Generated URLs embed the current image row id as `v`. A request carrying
    // a stale id (for example a cached URL from before an image was replaced)
    // must not silently serve the new upload under the old URL.
    if let Some(v) = query.get("v") {
        if v != &row.id {
            return Err(ApiError::not_found("profile image not found"));
        }
    }
    if !safe_internal_name(&row.internal_name) {
        return Err(ApiError::not_found("profile image not found"));
    }
    let bytes = match tokio::fs::read(state.files_dir.join(&row.internal_name)).await {
        Ok(b) => b,
        Err(_) => return Err(ApiError::not_found("profile image is no longer available")),
    };
    let mime = match row.mime.as_str() {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        _ => return Err(ApiError::not_found("profile image not found")),
    };
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, bytes.len().to_string())
        .header("X-Content-Type-Options", "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .body(Body::from(bytes))
        .map_err(|_| ApiError::internal("could not build profile image response"))?;
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    Ok(res.into_response())
}

// ------------------------------------------------------------ badges admin

fn require_badge_manager(state: &AppState, actor: &UserRow) -> Result<Access, ApiError> {
    let access = permissions::access_for(&state.db, actor)?;
    if !access.has_global(permissions::GLOBAL_MANAGE_ROLES) {
        return Err(ApiError::forbidden(format!(
            "you do not have permission to manage badges ({})",
            permissions::GLOBAL_MANAGE_ROLES
        )));
    }
    Ok(access)
}

pub async fn list_badges(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!({ "badges": badge_admin_list(&state)? })))
}

#[derive(Debug, Deserialize)]
pub struct BadgeRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

pub async fn create_badge(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<BadgeRequest>,
) -> Result<Json<Value>, ApiError> {
    require_badge_manager(&state, &auth.user)?;
    check_rate(
        &state,
        &format!("badge_admin:{}", auth.user.id),
        120,
        600,
        "too many badge changes. Please wait a bit and try again.",
    )?;
    let name = clean_badge_name(
        req.name
            .as_deref()
            .ok_or_else(|| ApiError::bad_request("badge name is required"))?,
    )?;
    let icon = clean_badge_icon(
        req.icon
            .as_deref()
            .ok_or_else(|| ApiError::bad_request("badge icon is required"))?,
    )?;
    let description = clean_badge_description(req.description.as_deref().unwrap_or(""))?;
    let color = clean_badge_color(req.color.as_deref().unwrap_or("#5865f2"))?;
    let badge = state
        .db
        .create_badge(&name, &description, &icon, &color, &auth.user.id)
        .map_err(map_badge_write_error)?;
    let _ = state.db.log_moderation(
        "badge.create",
        &auth.user.id,
        Some(&badge.id),
        Some(&badge.name),
        None,
        Some(&format!("icon={} color={}", badge.icon, badge.color)),
    );
    broadcast_badges(&state);
    Ok(Json(json!({
        "badge": BadgeAdminDto { badge: badge.dto(), assignees: vec![] },
    })))
}

pub async fn update_badge(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<BadgeRequest>,
) -> Result<Json<Value>, ApiError> {
    require_badge_manager(&state, &auth.user)?;
    check_rate(
        &state,
        &format!("badge_admin:{}", auth.user.id),
        120,
        600,
        "too many badge changes. Please wait a bit and try again.",
    )?;
    if req.name.is_none() && req.description.is_none() && req.icon.is_none() && req.color.is_none()
    {
        return Err(ApiError::bad_request("no badge changes were provided"));
    }
    let existing = state
        .db
        .badge_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("badge not found"))?;
    let name = match req.name.as_deref() {
        Some(raw) => clean_badge_name(raw)?,
        None => existing.name,
    };
    let description = match req.description.as_deref() {
        Some(raw) => clean_badge_description(raw)?,
        None => existing.description,
    };
    let icon = match req.icon.as_deref() {
        Some(raw) => clean_badge_icon(raw)?,
        None => existing.icon,
    };
    let color = match req.color.as_deref() {
        Some(raw) => clean_badge_color(raw)?,
        None => existing.color,
    };
    let badge = state
        .db
        .update_badge(&id, &name, &description, &icon, &color)
        .map_err(map_badge_write_error)?;
    let _ = state.db.log_moderation(
        "badge.update",
        &auth.user.id,
        Some(&badge.id),
        Some(&badge.name),
        None,
        Some(&format!("icon={} color={}", badge.icon, badge.color)),
    );
    broadcast_badges(&state);
    broadcast_profile_updated(&state, None);
    let assignees = state.db.badge_assignees(&badge.id)?;
    Ok(Json(json!({
        "badge": BadgeAdminDto { badge: badge.dto(), assignees },
    })))
}

pub async fn delete_badge(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, ApiError> {
    require_badge_manager(&state, &auth.user)?;
    check_rate(
        &state,
        &format!("badge_admin:{}", auth.user.id),
        120,
        600,
        "too many badge changes. Please wait a bit and try again.",
    )?;
    let removed = state
        .db
        .delete_badge(&id)?
        .ok_or_else(|| ApiError::not_found("badge not found"))?;
    let _ = state.db.log_moderation(
        "badge.delete",
        &auth.user.id,
        Some(&removed.id),
        Some(&removed.name),
        None,
        None,
    );
    broadcast_badges(&state);
    broadcast_profile_updated(&state, None);
    Ok(Json(json!({ "ok": true, "id": removed.id })))
}

/// Shared authorization for changing a member's badge assignments: managers
/// need `manage_roles`, may never manage the owner unless they are the owner,
/// and may never manage themselves or a member of equal/higher rank.
fn authorize_badge_target(
    state: &AppState,
    actor: &UserRow,
    target_id: &str,
) -> Result<(Access, UserRow), ApiError> {
    let access = require_badge_manager(state, actor)?;
    let target = state
        .db
        .user_by_id(target_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_owner && !access.is_owner {
        return Err(ApiError::forbidden(
            "you cannot manage badges for the owner",
        ));
    }
    if access.is_owner {
        return Ok((access, target));
    }
    if target.id == actor.id {
        return Err(ApiError::forbidden(
            "you cannot assign or remove your own badges",
        ));
    }
    let target_rank = permissions::access_for(&state.db, &target)?.rank();
    if target_rank >= access.rank() {
        return Err(ApiError::forbidden(
            "you cannot manage badges for a member with an equal or higher role",
        ));
    }
    Ok((access, target))
}

pub async fn assign_badge(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath((user_id, badge_id)): AxumPath<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (_access, target) = authorize_badge_target(&state, &auth.user, &user_id)?;
    check_rate(
        &state,
        &format!("badge_admin:{}", auth.user.id),
        120,
        600,
        "too many badge changes. Please wait a bit and try again.",
    )?;
    let newly = state
        .db
        .assign_badge(&target.id, &badge_id, Some(&auth.user.id))
        .map_err(map_badge_write_error)?;
    if newly {
        let _ = state.db.log_moderation(
            "badge.assign",
            &auth.user.id,
            Some(&target.id),
            Some(&target.display_name),
            None,
            Some(&format!("badge={badge_id}")),
        );
        broadcast_badges(&state);
        broadcast_profile_updated(&state, Some(&target.id));
    }
    Ok(Json(json!({ "ok": true, "assigned": true, "newly_assigned": newly })))
}

pub async fn unassign_badge(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath((user_id, badge_id)): AxumPath<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (_access, target) = authorize_badge_target(&state, &auth.user, &user_id)?;
    check_rate(
        &state,
        &format!("badge_admin:{}", auth.user.id),
        120,
        600,
        "too many badge changes. Please wait a bit and try again.",
    )?;
    let removed = state.db.unassign_badge(&target.id, &badge_id)?;
    if removed {
        let _ = state.db.log_moderation(
            "badge.unassign",
            &auth.user.id,
            Some(&target.id),
            Some(&target.display_name),
            None,
            Some(&format!("badge={badge_id}")),
        );
        broadcast_badges(&state);
        broadcast_profile_updated(&state, Some(&target.id));
    }
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn color_validators_accept_hex_and_reject_others() {
        assert!(valid_color("#abc"));
        assert!(valid_color("#A1B2C3"));
        assert!(!valid_color("red"));
        assert!(!valid_color("#12345"));
        assert!(!valid_color("#gggggg"));
        assert_eq!(clean_accent(Some("#AbC")).unwrap(), "#aabbcc");
        assert_eq!(clean_accent(None).unwrap(), "");
        assert_eq!(clean_accent(Some("  ")).unwrap(), "");
        assert!(clean_accent(Some("javascript:alert(1)")).is_err());
    }

    #[test]
    fn text_validators_enforce_limits_and_controls() {
        assert_eq!(clean_bio("  hello\r\nworld  ").unwrap(), "hello\nworld");
        assert!(clean_bio(&"a".repeat(BIO_MAX_CHARS + 1)).is_err());
        assert!(clean_bio("bad\u{0000}bio").is_err());
        assert!(clean_status("line\nbreak").is_err());
        assert!(clean_status(&"a".repeat(STATUS_MAX_CHARS + 1)).is_err());
        assert_eq!(clean_presence(" DND ").unwrap(), "dnd");
        assert!(clean_presence("away").is_err());
        assert!(clean_badge_name("").is_err());
        assert!(clean_badge_icon("not-an-icon").is_err());
        assert!(clean_badge_color("blue").is_err());
    }

    #[test]
    fn animation_scanners_detect_apng_and_webp_animation() {
        // APNG-like chunk sequence: signature, acTL, then IDAT/anything.
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&8u32.to_be_bytes());
        png.extend_from_slice(b"acTL");
        png.extend_from_slice(&[0u8; 8]);
        png.extend_from_slice(&[0u8; 4]);
        assert!(png_is_animated(&png));
        let mut still = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        still.extend_from_slice(&0u32.to_be_bytes());
        still.extend_from_slice(b"IDAT");
        still.extend_from_slice(&[0u8; 4]);
        assert!(!png_is_animated(&still));

        let mut webp = b"RIFF\x00\x00\x00\x00WEBP".to_vec();
        webp.extend_from_slice(b"VP8X");
        webp.extend_from_slice(&10u32.to_le_bytes());
        let mut flags = [0u8; 10];
        flags[0] = 0x02;
        webp.extend_from_slice(&flags);
        assert!(webp_is_animated(&webp));
        flags[0] = 0;
        let mut still_webp = b"RIFF\x00\x00\x00\x00WEBP".to_vec();
        still_webp.extend_from_slice(b"VP8X");
        still_webp.extend_from_slice(&10u32.to_le_bytes());
        still_webp.extend_from_slice(&flags);
        assert!(!webp_is_animated(&still_webp));
    }
}
