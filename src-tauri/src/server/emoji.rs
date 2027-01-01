//! Server-wide custom emoji library: Owner/Administrator managed uploads,
//! metadata updates, deletion and authenticated image serving.
//!
//! Uploads are validated from magic bytes (never from extension or client
//! MIME), stored in the existing `files_dir` with generated names, and
//! referenced in messages by stable internal IDs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Multipart, Path as AxumPath, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

use super::auth::{AuthUser, RateGuard};
use super::db::EmojiWriteError;
use super::error::ApiError;
use super::media;
use super::models::{EmojiDto, EmojiRow};
use super::permissions;
use super::util::{new_id, TempFileGuard};
use super::AppState;

pub fn clean_emoji_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim();
    let count = name.chars().count();
    if count == 0 || count > 32 {
        return Err(ApiError::bad_request(
            "emoji name must be 1-32 characters",
        ));
    }
    if name
        .chars()
        .any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '/' | '\\'))
    {
        return Err(ApiError::bad_request(
            "emoji name contains invalid characters",
        ));
    }
    Ok(name.to_string())
}

pub fn clean_shortcode(raw: &str) -> Result<String, ApiError> {
    let code = raw.trim().trim_matches(':').to_ascii_lowercase();
    let len = code.len();
    if !(2..=32).contains(&len) {
        return Err(ApiError::bad_request(
            "emoji shortcode must be 2-32 characters",
        ));
    }
    let mut chars = code.chars();
    let first_ok = chars.next().map(|c| c.is_ascii_lowercase()).unwrap_or(false);
    let rest_ok = chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if !first_ok || !rest_ok {
        return Err(ApiError::bad_request(
            "emoji shortcode must start with a letter and use only lowercase letters, digits and underscores",
        ));
    }
    Ok(code)
}

fn require_manager(state: &AppState, user: &super::models::UserRow) -> Result<(), ApiError> {
    let access = permissions::access_for(&state.db, user)?;
    if access.has_global(permissions::GLOBAL_MANAGE_EMOJIS) {
        Ok(())
    } else {
        Err(ApiError::forbidden(format!(
            "you do not have permission to manage emojis ({})",
            permissions::GLOBAL_MANAGE_EMOJIS
        )))
    }
}

/// Per-user emoji mutation limits. Each action type has its own sliding
/// window bucket keyed by the authenticated user id (never global, never by
/// IP), and failed/validation/duplicate requests are refunded so only
/// committed changes count against the budget.
pub const EMOJI_UPLOAD_RATE_LIMIT: usize = 60;
pub const EMOJI_UPDATE_RATE_LIMIT: usize = 240;
pub const EMOJI_DELETE_RATE_LIMIT: usize = 120;
pub const EMOJI_RATE_WINDOW_SECS: u64 = 600;
const EMOJI_RATE_WINDOW: Duration = Duration::from_secs(EMOJI_RATE_WINDOW_SECS);

fn reserve_rate<'a>(
    state: &'a AppState,
    action: &str,
    user_id: &str,
    max: usize,
) -> Result<RateGuard<'a>, ApiError> {
    let key = format!("{action}:{user_id}");
    state
        .rate
        .guard(&key, max, EMOJI_RATE_WINDOW)
        .map_err(|info| {
            ApiError::too_many_retry(
                "too many emoji changes. Please wait a moment and try again.",
                info.retry_after_secs,
                info.retry_at_unix,
            )
        })
}

fn map_emoji_write_error(e: EmojiWriteError) -> ApiError {
    match e {
        EmojiWriteError::NameTaken => {
            ApiError::new(StatusCode::CONFLICT, "an emoji with this name already exists")
        }
        EmojiWriteError::ShortcodeTaken => {
            ApiError::new(StatusCode::CONFLICT, "this emoji shortcode is already taken")
        }
        EmojiWriteError::DuplicateImage => {
            ApiError::new(StatusCode::CONFLICT, "this emoji image has already been uploaded")
        }
        EmojiWriteError::NotFound => ApiError::not_found("emoji not found"),
        EmojiWriteError::Db(e) => ApiError::from(e),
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

pub async fn list_emojis(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = permissions::access_for(&state.db, &auth.user)?;
    let manager = access.has_global(permissions::GLOBAL_MANAGE_EMOJIS);
    let rows = state.db.list_emojis(manager)?;
    let emojis: Vec<EmojiDto> = rows.iter().map(EmojiRow::dto).collect();
    Ok(Json(json!({ "emojis": emojis })))
}

pub async fn upload_emoji(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> Result<Json<EmojiDto>, ApiError> {
    require_manager(&state, &auth.user)?;
    let rate_guard = reserve_rate(&state, "emoji_upload", &auth.user.id, EMOJI_UPLOAD_RATE_LIMIT)?;

    struct PendingUpload {
        temp_path: PathBuf,
        sha256: String,
        size: u64,
        cleanup: TempFileGuard,
    }
    let mut name: Option<String> = None;
    let mut shortcode: Option<String> = None;
    let mut upload: Option<PendingUpload> = None;
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => {
                if let Some(old) = upload.take() {
                    let _ = tokio::fs::remove_file(&old.temp_path).await;
                }
                return Err(ApiError::bad_request("emoji upload failed or was interrupted"));
            }
        };
        match field.name().unwrap_or("") {
            "name" => {
                let text = match field.text().await {
                    Ok(text) => text,
                    Err(_) => {
                        if let Some(old) = upload.take() {
                            let _ = tokio::fs::remove_file(&old.temp_path).await;
                        }
                        return Err(ApiError::bad_request("invalid emoji name field"));
                    }
                };
                name = Some(text);
            }
            "shortcode" => {
                let text = match field.text().await {
                    Ok(text) => text,
                    Err(_) => {
                        if let Some(old) = upload.take() {
                            let _ = tokio::fs::remove_file(&old.temp_path).await;
                        }
                        return Err(ApiError::bad_request("invalid emoji shortcode field"));
                    }
                };
                shortcode = Some(text);
            }
            "file" => {
                let mut field = field;
                let temp_path = state
                    .files_dir
                    .join(format!(".emoji-upload-{}.tmp", new_id()));
                // Declared before the handle so cancellation closes it before cleanup.
                let cleanup = TempFileGuard::new(temp_path.clone());
                let mut file = tokio::fs::File::create(&temp_path).await.map_err(|e| {
                    tracing::error!("could not create emoji temp file: {e}");
                    ApiError::internal("could not store emoji file")
                })?;
                let mut hasher = Sha256::new();
                let mut size: u64 = 0;
                loop {
                    match field.chunk().await {
                        Ok(Some(chunk)) => {
                            if let Err(e) = file.write_all(&chunk).await {
                                tracing::error!("could not write emoji upload: {e}");
                                drop(file);
                                let _ = tokio::fs::remove_file(&temp_path).await;
                                return Err(ApiError::internal("could not store emoji file"));
                            }
                            hasher.update(&chunk);
                            size = size.saturating_add(chunk.len() as u64);
                        }
                        Ok(None) => break,
                        Err(_) => {
                            drop(file);
                            let _ = tokio::fs::remove_file(&temp_path).await;
                            return Err(ApiError::bad_request(
                                "emoji upload failed or was interrupted",
                            ));
                        }
                    }
                }
                if let Err(e) = file.flush().await {
                    tracing::error!("could not flush emoji upload: {e}");
                    drop(file);
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    return Err(ApiError::internal("could not store emoji file"));
                }
                drop(file);
                let sha256 = hex::encode(hasher.finalize());
                let pending = PendingUpload {
                    temp_path,
                    sha256,
                    size,
                    cleanup,
                };
                if let Some(old) = upload.replace(pending) {
                    let _ = tokio::fs::remove_file(&old.temp_path).await;
                }
            }
            _ => {}
        }
    }

    let name = match name.as_deref().map(clean_emoji_name) {
        Some(Ok(v)) => v,
        Some(Err(e)) => {
            if let Some(old) = upload.take() {
                let _ = tokio::fs::remove_file(&old.temp_path).await;
            }
            return Err(e);
        }
        None => {
            if let Some(old) = upload.take() {
                let _ = tokio::fs::remove_file(&old.temp_path).await;
            }
            return Err(ApiError::bad_request("emoji name is required"));
        }
    };
    let shortcode = match shortcode.as_deref().map(clean_shortcode) {
        Some(Ok(v)) => v,
        Some(Err(e)) => {
            if let Some(old) = upload.take() {
                let _ = tokio::fs::remove_file(&old.temp_path).await;
            }
            return Err(e);
        }
        None => {
            if let Some(old) = upload.take() {
                let _ = tokio::fs::remove_file(&old.temp_path).await;
            }
            return Err(ApiError::bad_request("emoji shortcode is required"));
        }
    };
    let mut upload = upload.ok_or_else(|| ApiError::bad_request("emoji image file is required"))?;

    let validate_path = upload.temp_path.clone();
    let (info, mime) = match tokio::task::spawn_blocking(move || {
        media::validate_emoji_file(&validate_path)
    })
    .await
    {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => {
            let _ = tokio::fs::remove_file(&upload.temp_path).await;
            return Err(ApiError::bad_request(e.to_string()));
        }
        Err(_) => {
            let _ = tokio::fs::remove_file(&upload.temp_path).await;
            return Err(ApiError::internal("could not verify emoji file"));
        }
    };

    let internal = format!("{}.{}", new_id(), info.kind.ext());
    let disk_path = state.files_dir.join(&internal);
    if let Err(e) = tokio::fs::rename(&upload.temp_path, &disk_path).await {
        tracing::error!("could not store emoji file: {e}");
        let _ = tokio::fs::remove_file(&upload.temp_path).await;
        return Err(ApiError::internal("could not store emoji file"));
    }
    upload.cleanup.disarm();
    let sha256 = upload.sha256;
    let size = upload.size;

    let created = state.db.create_emoji(
        &name,
        &shortcode,
        &internal,
        &sha256,
        &mime,
        size as i64,
        info.width as i64,
        info.height as i64,
        info.animated,
        &auth.user.id,
    );
    let row = match created {
        Ok(row) => row,
        Err(e) => {
            let _ = tokio::fs::remove_file(&disk_path).await;
            return Err(map_emoji_write_error(e));
        }
    };
    let _ = state.db.log_moderation(
        "emoji.create",
        &auth.user.id,
        Some(&row.id),
        Some(&row.name),
        None,
        Some(&format!("shortcode={} mime={} bytes={}", row.shortcode, row.mime, row.size)),
    );
    state.broadcast_emoji_library();
    rate_guard.commit();
    Ok(Json(row.dto()))
}

#[derive(Debug, Deserialize)]
pub struct EmojiPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub shortcode: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

pub async fn update_emoji(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<EmojiPatch>,
) -> Result<Json<EmojiDto>, ApiError> {
    require_manager(&state, &auth.user)?;
    let rate_guard = reserve_rate(&state, "emoji_update", &auth.user.id, EMOJI_UPDATE_RATE_LIMIT)?;
    if patch.name.is_none() && patch.shortcode.is_none() && patch.enabled.is_none() {
        return Err(ApiError::bad_request("no emoji changes were provided"));
    }
    let name = match patch.name {
        Some(raw) => Some(clean_emoji_name(&raw)?),
        None => None,
    };
    let shortcode = match patch.shortcode {
        Some(raw) => Some(clean_shortcode(&raw)?),
        None => None,
    };
    // A duplicate submission of a change that is already in place is an
    // idempotent success: return the current record without writing, without
    // broadcasting a spurious update and without consuming rate budget.
    let existing = state
        .db
        .emoji_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("emoji not found"))?;
    let name_unchanged = name.as_deref().map(|v| v == existing.name).unwrap_or(true);
    let shortcode_unchanged = shortcode
        .as_deref()
        .map(|v| v == existing.shortcode)
        .unwrap_or(true);
    let enabled_unchanged = patch
        .enabled
        .map(|v| v == existing.enabled)
        .unwrap_or(true);
    if name_unchanged && shortcode_unchanged && enabled_unchanged {
        rate_guard.cancel();
        return Ok(Json(existing.dto()));
    }
    let row = state
        .db
        .update_emoji(&id, name.as_deref(), shortcode.as_deref(), patch.enabled)
        .map_err(map_emoji_write_error)?;
    let _ = state.db.log_moderation(
        "emoji.update",
        &auth.user.id,
        Some(&row.id),
        Some(&row.name),
        None,
        Some(&format!(
            "shortcode={} enabled={}",
            row.shortcode, row.enabled
        )),
    );
    state.broadcast_emoji_library();
    rate_guard.commit();
    Ok(Json(row.dto()))
}

pub async fn delete_emoji(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_manager(&state, &auth.user)?;
    let rate_guard = reserve_rate(&state, "emoji_delete", &auth.user.id, EMOJI_DELETE_RATE_LIMIT)?;
    let row = state
        .db
        .delete_emoji(&id)?
        .ok_or_else(|| ApiError::not_found("emoji not found"))?;
    let mut removed_file = false;
    if safe_internal_name(&row.internal_name) {
        let path = state.files_dir.join(&row.internal_name);
        if tokio::fs::remove_file(&path).await.is_ok() {
            removed_file = true;
        }
    }
    let _ = state.db.log_moderation(
        "emoji.delete",
        &auth.user.id,
        Some(&row.id),
        Some(&row.name),
        None,
        Some(&format!(
            "shortcode={} file_removed={}",
            row.shortcode, removed_file
        )),
    );
    state.broadcast_emoji_library();
    rate_guard.commit();
    Ok(Json(json!({ "ok": true, "id": row.id })))
}

pub async fn download_emoji(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiError> {
    let row = state
        .db
        .emoji_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("emoji not found"))?;
    // Disabled emojis stay renderable so historical messages keep displaying
    // them; they are hidden from the picker and rejected for new reactions.
    if !safe_internal_name(&row.internal_name) {
        return Err(ApiError::not_found("emoji not found"));
    }
    let file = match tokio::fs::File::open(state.files_dir.join(&row.internal_name)).await {
        Ok(f) => f,
        Err(_) => return Err(ApiError::not_found("emoji image is no longer available")),
    };
    let size = file
        .metadata()
        .await
        .map_err(|_| ApiError::not_found("emoji image is no longer available"))?
        .len();
    let mime = match row.mime.as_str() {
        "image/png" | "image/webp" | "image/gif" => row.mime.as_str(),
        _ => "application/octet-stream",
    };
    let stream = ReaderStream::with_capacity(file, 64 * 1024);
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, size.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=600")
        .header("X-Content-Type-Options", "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .body(Body::from_stream(stream))
        .map_err(|_| ApiError::internal("could not build emoji response"))?;
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    Ok(res.into_response())
}

/// Helper for the WebSocket `hello` payload and tests.
pub fn emoji_library_map(state: &AppState) -> HashMap<String, EmojiDto> {
    state
        .db
        .list_emojis(false)
        .unwrap_or_default()
        .into_iter()
        .map(|e| (e.id.clone(), e.dto()))
        .collect()
}
