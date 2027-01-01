use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Multipart, Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use super::auth::AuthUser;
use super::error::ApiError;
use super::models::AttachmentDto;
use super::permissions;
use super::util::{new_id, safe_extension, safe_mime_for, sanitize_filename, TempFileGuard};
use super::AppState;

fn human_mb(bytes: u64) -> u64 {
    bytes / (1024 * 1024)
}

/// Streams an uploaded file to disk. The file is never fully buffered in RAM.
pub async fn upload(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> Result<Json<AttachmentDto>, ApiError> {
    if !state
        .rate
        .check(&format!("upload:{}", auth.user.id), 60, std::time::Duration::from_secs(600))
    {
        return Err(ApiError::too_many("too many uploads. Please wait a bit and try again."));
    }
    {
        let access = permissions::access_for(&state.db, &auth.user)?;
        if !access.is_owner {
            let mut can_upload = false;
            for c in state.db.list_channels()? {
                if c.kind == "text"
                    && permissions::channel_allowed(&state.db, &auth.user, &c.id, permissions::CH_SEND)?
                {
                    can_upload = true;
                    break;
                }
            }
            if !can_upload {
                // Friends who can exchange direct messages may upload files
                // for those conversations even without channel send rights.
                let dms = state.db.list_dm_conversations(&auth.user.id).unwrap_or_default();
                for conv in dms {
                    if let Some(peer) = conv.other(&auth.user.id) {
                        if state.db.dm_pair_can_send(&auth.user.id, peer).unwrap_or(false) {
                            can_upload = true;
                            break;
                        }
                    }
                }
            }
            if !can_upload {
                return Err(ApiError::forbidden(
                    "you do not have permission to upload files in any channel",
                ));
            }
        }
    }
    let max = state.options.max_upload_bytes;

    loop {
        let mut field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                tracing::warn!("multipart error: {e}");
                return Err(ApiError::bad_request("upload failed or was interrupted"));
            }
        };
        if field.name().unwrap_or("") != "file" {
            continue;
        }
        let original = sanitize_filename(field.file_name().unwrap_or("file"));
        let claims_gif = field
            .content_type()
            .map(|m| m.eq_ignore_ascii_case("image/gif"))
            .unwrap_or(false)
            || original.to_ascii_lowercase().ends_with(".gif");
        let ext = safe_extension(&original);
        let internal = match &ext {
            Some(e) => format!("{}.{}", new_id(), e),
            None => new_id(),
        };
        let (mut mime, _inline) = safe_mime_for(&original, &internal);
        let disk_path = state.files_dir.join(&internal);
        // Declared before `file` so a cancelled request drops the handle before
        // the guard removes the partial file (Windows cannot delete open files).
        let mut cleanup = TempFileGuard::new(disk_path.clone());

        let mut file = tokio::fs::File::create(&disk_path)
            .await
            .map_err(|e| {
                tracing::error!("could not create upload file: {e}");
                ApiError::internal("could not store file")
            })?;
        let mut size: u64 = 0;
        let mut head = [0u8; 6];
        let mut head_len = 0usize;
        // GIFs (detected by magic bytes or by a GIF claim from the client) are
        // validated structurally after streaming and are not subject to the
        // attachment byte limit. Other files keep `max_upload_bytes`.
        let mut candidate_gif = claims_gif;
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    let new_size = size.saturating_add(chunk.len() as u64);
                    if head_len < head.len() {
                        let take = (head.len() - head_len).min(chunk.len());
                        head[head_len..head_len + take].copy_from_slice(&chunk[..take]);
                        head_len += take;
                    }
                    if !candidate_gif && head_len == head.len() {
                        if &head == b"GIF87a" || &head == b"GIF89a" {
                            candidate_gif = true;
                        }
                    }
                    if candidate_gif && head_len == head.len() && &head != b"GIF87a" && &head != b"GIF89a" {
                        // A file claiming to be a GIF must start with a GIF
                        // signature; reject before streaming more bytes to disk.
                        drop(file);
                        let _ = tokio::fs::remove_file(&disk_path).await;
                        return Err(ApiError::bad_request("file is not a valid GIF"));
                    }
                    if !candidate_gif && head_len == head.len() && new_size > max {
                        drop(file);
                        let _ = tokio::fs::remove_file(&disk_path).await;
                        return Err(ApiError::payload_too_large(format!(
                            "file is larger than the maximum allowed size of {} MB",
                            human_mb(max)
                        )));
                    }
                    size = new_size;
                    if let Err(e) = file.write_all(&chunk).await {
                        tracing::error!("could not write upload: {e}");
                        drop(file);
                        let _ = tokio::fs::remove_file(&disk_path).await;
                        return Err(ApiError::internal("could not store file"));
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    tracing::warn!("upload stream error: {e}");
                    drop(file);
                    let _ = tokio::fs::remove_file(&disk_path).await;
                    return Err(ApiError::bad_request("upload failed or was interrupted"));
                }
            }
        }
        if !candidate_gif && size > max {
            drop(file);
            let _ = tokio::fs::remove_file(&disk_path).await;
            return Err(ApiError::payload_too_large(format!(
                "file is larger than the maximum allowed size of {} MB",
                human_mb(max)
            )));
        }
        if let Err(e) = file.flush().await {
            tracing::error!("could not flush upload: {e}");
            drop(file);
            let _ = tokio::fs::remove_file(&disk_path).await;
            return Err(ApiError::internal("could not store file"));
        }
        drop(file);

        // GIF candidates receive strict structural validation regardless of
        // extension or client MIME, streaming from disk with no byte ceiling.
        if candidate_gif {
            let path = disk_path.clone();
            match tokio::task::spawn_blocking(move || super::media::validate_gif_file(&path)).await
            {
                Ok(Ok(_info)) => {
                    mime = "image/gif".to_string();
                }
                Ok(Err(e)) => {
                    let _ = tokio::fs::remove_file(&disk_path).await;
                    return Err(ApiError::bad_request(e.to_string()));
                }
                Err(_) => {
                    let _ = tokio::fs::remove_file(&disk_path).await;
                    return Err(ApiError::internal("could not verify upload"));
                }
            }
        }

        let row = match state
            .db
            .create_attachment(&auth.user.id, &original, &internal, &mime, size as i64)
        {
            Ok(row) => row,
            Err(e) => {
                let _ = tokio::fs::remove_file(&disk_path).await;
                return Err(ApiError::from(e));
            }
        };
        cleanup.disarm();
        return Ok(Json(row.dto()));
    }
    Err(ApiError::bad_request("no file was provided (expected multipart field named 'file')"))
}

enum RangeOutcome {
    Full,
    Partial(u64, u64),
    Unsatisfiable,
}

fn parse_range(header: Option<&str>, len: u64) -> RangeOutcome {
    let h = match header {
        Some(h) if !h.trim().is_empty() => h.trim(),
        _ => return RangeOutcome::Full,
    };
    let rest = match h.strip_prefix("bytes=") {
        Some(r) => r,
        None => return RangeOutcome::Unsatisfiable,
    };
    if rest.contains(',') {
        return RangeOutcome::Unsatisfiable;
    }
    let (s, e) = match rest.split_once('-') {
        Some(v) => v,
        None => return RangeOutcome::Unsatisfiable,
    };
    if len == 0 {
        return RangeOutcome::Unsatisfiable;
    }
    if s.trim().is_empty() {
        let suffix: u64 = match e.trim().parse() {
            Ok(v) if v > 0 => v,
            _ => return RangeOutcome::Unsatisfiable,
        };
        let start = len.saturating_sub(suffix);
        return RangeOutcome::Partial(start, len - 1);
    }
    let start: u64 = match s.trim().parse() {
        Ok(v) => v,
        Err(_) => return RangeOutcome::Unsatisfiable,
    };
    let end = if e.trim().is_empty() {
        len - 1
    } else {
        match e.trim().parse::<u64>() {
            Ok(v) => v.min(len - 1),
            Err(_) => return RangeOutcome::Unsatisfiable,
        }
    };
    if start >= len || start > end {
        return RangeOutcome::Unsatisfiable;
    }
    RangeOutcome::Partial(start, end)
}

fn content_disposition(name: &str, inline: bool) -> String {
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ' | '(' | ')') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii = if ascii.trim().is_empty() { "file".to_string() } else { ascii };
    let encoded = utf8_percent_encode(name, NON_ALPHANUMERIC).to_string();
    format!(
        "{}; filename=\"{}\"; filename*=UTF-8''{}",
        if inline { "inline" } else { "attachment" },
        ascii,
        encoded
    )
}

/// Streams a stored file to an authenticated member, with HTTP Range support
/// so videos can play and seek inside the app.
pub async fn download(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let att = state
        .db
        .get_attachment(&id)?
        .ok_or_else(|| ApiError::not_found("file not found"))?;

    // Authorization: attached files inherit their message's channel visibility.
    // Unattached uploads remain downloadable by any authenticated member (as
    // before) and are only reachable through their unguessable id.
    if let Some(mid) = att.message_id {
        let Some((channel_id, _, _)) = state.db.message_meta(mid)? else {
            return Err(ApiError::not_found("file not found"));
        };
        if !permissions::channel_allowed(&state.db, &auth.user, &channel_id, permissions::CH_VIEW)? {
            return Err(ApiError::not_found("file not found"));
        }
    } else if let Some(conversation_id) = state.db.dm_attachment_conversation(&att.id)? {
        // Private-message attachments are readable only by the two participants.
        let allowed = state
            .db
            .dm_conversation(&conversation_id)?
            .map(|c| c.has_participant(&auth.user.id))
            .unwrap_or(false);
        if !allowed {
            return Err(ApiError::not_found("file not found"));
        }
    }

    // Defence in depth: the internal name must be a single plain filename.
    let safe_name = Path::new(&att.internal_name)
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string());
    if safe_name.as_deref() != Some(att.internal_name.as_str())
        || att.internal_name.contains("..")
        || att.internal_name.contains(['/', '\\'])
    {
        return Err(ApiError::not_found("file not found"));
    }
    let disk_path = state.files_dir.join(&att.internal_name);
    let mut file = match tokio::fs::File::open(&disk_path).await {
        Ok(f) => f,
        Err(_) => return Err(ApiError::not_found("file is no longer available on the server")),
    };
    let len = file
        .metadata()
        .await
        .map_err(|e| {
            tracing::error!("metadata error: {e}");
            ApiError::internal("could not read file")
        })?
        .len();

    // The stored MIME type is authoritative for validated GIFs (GIF bytes may
    // have been uploaded under any filename); everything else keeps deriving
    // the type from the safe extension allowlist.
    let (mime, inline) = if att.mime == "image/gif" {
        ("image/gif".to_string(), true)
    } else {
        safe_mime_for(&att.original_name, &att.internal_name)
    };
    let disposition = content_disposition(&att.original_name, inline);

    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let outcome = parse_range(range_header, len);

    if let RangeOutcome::Unsatisfiable = outcome {
        let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
        res.headers_mut()
            .insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{len}")).unwrap());
        res.headers_mut()
            .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        return Ok(res);
    }

    let (status, start, end) = match outcome {
        RangeOutcome::Full => (StatusCode::OK, 0u64, len.saturating_sub(1)),
        RangeOutcome::Partial(s, e) => (StatusCode::PARTIAL_CONTENT, s, e),
        RangeOutcome::Unsatisfiable => unreachable!(),
    };
    let body_len = if len == 0 { 0 } else { end - start + 1 };
    if start > 0 {
        file.seek(std::io::SeekFrom::Start(start)).await.map_err(|e| {
            tracing::error!("seek error: {e}");
            ApiError::internal("could not read file")
        })?;
    }
    let stream = ReaderStream::with_capacity(file.take(body_len), 64 * 1024);
    let body = Body::from_stream(stream);

    let mut res = Response::builder().status(status);
    {
        let h = res.headers_mut().unwrap();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")));
        h.insert(header::CONTENT_LENGTH, HeaderValue::from_str(&body_len.to_string()).unwrap());
        h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&disposition).unwrap_or(HeaderValue::from_static("attachment")));
        h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=600"));
        if let RangeOutcome::Partial(_, _) = outcome {
            if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                h.insert(header::CONTENT_RANGE, v);
            }
        }
        // Never let uploaded content run scripts even if directly navigated to.
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
    }
    res.body(body).map_err(|_| ApiError::internal("could not build response"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_parsing() {
        assert!(matches!(parse_range(None, 100), RangeOutcome::Full));
        assert!(matches!(parse_range(Some("bytes=0-9"), 100), RangeOutcome::Partial(0, 9)));
        assert!(matches!(parse_range(Some("bytes=90-"), 100), RangeOutcome::Partial(90, 99)));
        assert!(matches!(parse_range(Some("bytes=-10"), 100), RangeOutcome::Partial(90, 99)));
        assert!(matches!(parse_range(Some("bytes=50-999"), 100), RangeOutcome::Partial(50, 99)));
        assert!(matches!(parse_range(Some("bytes=100-"), 100), RangeOutcome::Unsatisfiable));
        assert!(matches!(parse_range(Some("bytes=0-1,5-6"), 100), RangeOutcome::Unsatisfiable));
        assert!(matches!(parse_range(Some("bytes=5-2"), 100), RangeOutcome::Unsatisfiable));
        assert!(matches!(parse_range(Some("bytes=0-0"), 0), RangeOutcome::Unsatisfiable));
    }
}
