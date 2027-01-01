use std::path::{Path, PathBuf};

use rand::rngs::OsRng;
use rand::Rng;
use sha2::{Digest, Sha256};

/// Removes a partially written upload/temporary file when dropped unless
/// disarmed. Covers request futures cancelled by client disconnects after the
/// file was created and before the handler's explicit cleanup runs. The guard
/// must be declared before the open file handle so the handle is closed first
/// when both are dropped (required for deletion on Windows).
pub struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: Some(path.into()),
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    use rand::RngCore;
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn token_hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn new_invite_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = OsRng;
    (0..8)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

pub fn avatar_color(id: &str) -> String {
    // Stable FNV-1a hash so a user keeps the same colour everywhere.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in id.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    const PALETTE: [&str; 10] = [
        "#5865f2", "#7c5cff", "#eb459e", "#e67e22", "#1abc9c", "#00a8fc", "#e74c3c", "#f1c40f",
        "#2ecc71", "#9b59b6",
    ];
    PALETTE[(hash as usize) % PALETTE.len()].to_string()
}

/// Sanitize a user supplied file name for display and Content-Disposition.
/// The value is never used as an on-disk path.
pub fn sanitize_filename(name: &str) -> String {
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("file")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    let mut out = if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    };
    if out.chars().count() > 180 {
        let ext = std::path::Path::new(&out)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.chars().take(12).collect::<String>()))
            .unwrap_or_default();
        let keep = 180usize.saturating_sub(ext.chars().count());
        let stem: String = std::path::Path::new(&out)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("file")
            .chars()
            .take(keep)
            .collect();
        out = format!("{}{}", stem, ext);
    }
    out
}

/// Extract a safe lowercase extension (alphanumeric only, max 10 chars).
pub fn safe_extension(filename: &str) -> Option<String> {
    let ext = std::path::Path::new(filename).extension()?.to_str()?;
    let cleaned: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(10)
        .collect::<String>()
        .to_ascii_lowercase();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Determine the MIME type we are willing to serve for a given stored file.
/// We deliberately derive it from the sanitized extension instead of trusting
/// a client supplied Content-Type, and only allow safe inline types.
pub fn safe_mime_for(original_name: &str, internal_name: &str) -> (String, bool) {
    let ext = std::path::Path::new(internal_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .or_else(|| {
            std::path::Path::new(original_name)
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
        })
        .unwrap_or_default();

    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain; charset=utf-8",
        "zip" => "application/zip",
        "rar" => "application/vnd.rar",
        "7z" => "application/x-7z-compressed",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "json" => "application/json",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    };
    let inline = mime.starts_with("image/")
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime == "application/pdf";
    (mime.to_string(), inline)
}

pub fn validate_username(username: &str) -> Result<(), &'static str> {
    let len = username.chars().count();
    if !(3..=24).contains(&len) {
        return Err("username must be 3-24 characters");
    }
    if !username
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err("username may only contain letters, digits, dot, dash and underscore");
    }
    Ok(())
}

pub fn validate_display_name(name: &str) -> Result<(), &'static str> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 32 {
        return Err("display name must be 1-32 characters");
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("display name contains invalid characters");
    }
    Ok(())
}

pub fn validate_password(password: &str) -> Result<(), &'static str> {
    if password.chars().count() < 8 {
        return Err("password must be at least 8 characters");
    }
    if password.len() > 200 {
        return Err("password is too long");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filename_sanitization_strips_paths() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("C:\\Windows\\win.ini"), "win.ini");
        assert_eq!(sanitize_filename(".."), "file");
        assert_eq!(sanitize_filename("a\u{0000}b.txt"), "ab.txt");
    }

    #[test]
    fn extension_is_sanitized() {
        assert_eq!(safe_extension("Photo.JPG").as_deref(), Some("jpg"));
        assert_eq!(safe_extension("archive.tar.gz").as_deref(), Some("gz"));
        assert_eq!(safe_extension("noext"), None);
        assert_eq!(safe_extension("x.<>").as_deref(), None);
    }

    #[test]
    fn temp_file_guard_removes_abandoned_file_and_disarms_on_commit() {
        let dir = std::env::temp_dir();
        let abandoned = dir.join(format!("siow-guard-{}-a.tmp", new_id()));
        {
            let guard = TempFileGuard::new(abandoned.clone());
            assert_eq!(guard.path(), Some(abandoned.as_path()));
            std::fs::write(&abandoned, b"partial").unwrap();
            assert!(abandoned.exists());
        }
        assert!(!abandoned.exists(), "dropped guard must delete partial file");

        let committed = dir.join(format!("siow-guard-{}-b.tmp", new_id()));
        {
            let mut guard = TempFileGuard::new(committed.clone());
            std::fs::write(&committed, b"complete").unwrap();
            guard.disarm();
        }
        assert!(committed.exists(), "disarmed guard must preserve committed file");
        let _ = std::fs::remove_file(&committed);
    }

    #[test]
    fn mime_is_derived_safely() {
        let (m, inline) = safe_mime_for("a.png", "uuid.png");
        assert_eq!(m, "image/png");
        assert!(inline);
        let (m, inline) = safe_mime_for("a.html", "uuid.html");
        assert_eq!(m, "application/octet-stream");
        assert!(!inline);
    }
}
