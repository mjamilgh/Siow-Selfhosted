//! Tauri commands shared by both editions (Server and Client): settings storage,
//! app info and opening the data folder.
//!
//! Host/admin commands live in `host_commands.rs` and are only compiled into
//! Siow Host (`host-edition` feature).

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

const SIOW_VERSION: &str = env!("CARGO_PKG_VERSION");

pub(crate) fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("could not resolve application data directory: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create application data directory: {e}"))?;
    Ok(dir)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("settings.json"))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub data_dir: String,
    pub server_dir: String,
    pub settings_path: String,
}

#[tauri::command]
pub async fn get_app_info(app: AppHandle) -> Result<AppInfo, String> {
    let data = app_data_dir(&app)?;
    #[cfg(feature = "host-edition")]
    let server_dir = crate::host_commands::server_data_dir(&app)?.to_string_lossy().to_string();
    #[cfg(not(feature = "host-edition"))]
    let server_dir = String::new();
    Ok(AppInfo {
        version: SIOW_VERSION.to_string(),
        data_dir: data.to_string_lossy().to_string(),
        server_dir,
        settings_path: settings_path(&app)?.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub async fn load_settings(app: AppHandle) -> Result<Value, String> {
    let path = settings_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({}))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(e) => Err(format!("could not read settings: {e}")),
    }
}

#[tauri::command]
pub async fn save_settings(app: AppHandle, settings: Value) -> Result<(), String> {
    let path = settings_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("could not write settings: {e}"))?;
    // Windows rename fails if the destination exists; replace explicitly.
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("could not save settings: {e}"))?;
    Ok(())
}

// ------------------------------------------------------------- native downloads
// Shared by both editions: the WebView streams an authenticated attachment
// response in chunks over raw Tauri IPC; these commands write the chunks to a
// temporary file next to the user-selected destination and atomically replace
// the destination on finish. No host-only command or HTTP/TLS crate is needed,
// and no arbitrary download size limit is imposed.

const MAX_ACTIVE_DOWNLOADS: usize = 32;
static DOWNLOAD_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct DownloadState {
    transfers: Mutex<HashMap<String, ActiveDownload>>,
}

struct ActiveDownload {
    temp_path: PathBuf,
    target_path: PathBuf,
    file: File,
    written: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadBegin {
    pub download_id: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadWrite {
    pub written: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFinish {
    pub path: String,
    pub filename: String,
    pub bytes: u64,
}

fn validate_download_target(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("no destination path was selected".into());
    }
    if raw.contains('\0') {
        return Err("download destination contains invalid characters".into());
    }
    if raw.ends_with('/') || raw.ends_with('\\') {
        return Err("the selected destination is a folder, not a file".into());
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err("download destination must be an absolute path".into());
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "download destination has no valid file name".to_string())?;
    if file_name.is_empty() || file_name == "." || file_name == ".." {
        return Err("download destination has no valid file name".into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "download destination has no parent folder".to_string())?;
    let parent_meta = std::fs::metadata(parent)
        .map_err(|_| "the selected destination folder no longer exists".to_string())?;
    if !parent_meta.is_dir() {
        return Err("the selected destination folder is not a directory".into());
    }
    if path.is_dir() {
        return Err("the selected destination is a folder, not a file".into());
    }
    Ok(path)
}

fn create_download_temp(parent: &Path) -> Result<(PathBuf, File), String> {
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for attempt in 0..16u64 {
        let seq = DOWNLOAD_COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = format!(".siow-download-{pid}-{seq}-{nanos}-{attempt}.part");
        let path = parent.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create a temporary download file: {e}")),
        }
    }
    Err("could not create a unique temporary download file".into())
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn MoveFileExW(
        lp_existing_file_name: *const u16,
        lp_new_file_name: *const u16,
        dw_flags: u32,
    ) -> i32;
}

fn finalize_download(temp_path: &Path, target_path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
        const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
        let from: Vec<u16> = temp_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let to: Vec<u16> = target_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            Err(format!(
                "could not save the downloaded file: {}",
                std::io::Error::last_os_error()
            ))
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(temp_path, target_path)
            .map_err(|e| format!("could not save the downloaded file: {e}"))
    }
}

impl DownloadState {
    pub(crate) fn begin_transfer(&self, target_path: &str) -> Result<String, String> {
        let target = validate_download_target(target_path)?;
        let parent = target
            .parent()
            .ok_or_else(|| "download destination has no parent folder".to_string())?;
        let (temp_path, file) = create_download_temp(parent)?;
        let mut transfers = self
            .transfers
            .lock()
            .map_err(|_| "download state is unavailable".to_string())?;
        if transfers.len() >= MAX_ACTIVE_DOWNLOADS {
            drop(file);
            let _ = std::fs::remove_file(&temp_path);
            return Err("too many downloads are already in progress".into());
        }
        let id = format!(
            "dl-{}-{}",
            std::process::id(),
            DOWNLOAD_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        transfers.insert(
            id.clone(),
            ActiveDownload {
                temp_path,
                target_path: target,
                file,
                written: 0,
            },
        );
        Ok(id)
    }

    pub(crate) fn write_transfer(&self, download_id: &str, bytes: &[u8]) -> Result<u64, String> {
        let mut transfers = self
            .transfers
            .lock()
            .map_err(|_| "download state is unavailable".to_string())?;
        let active = transfers
            .get_mut(download_id)
            .ok_or_else(|| "download transfer is no longer active".to_string())?;
        active
            .file
            .write_all(bytes)
            .map_err(|e| format!("could not write the downloaded file: {e}"))?;
        active.written = active
            .written
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| "downloaded file size overflowed".to_string())?;
        Ok(active.written)
    }

    pub(crate) fn finish_transfer(&self, download_id: &str) -> Result<DownloadFinish, String> {
        let active = {
            let mut transfers = self
                .transfers
                .lock()
                .map_err(|_| "download state is unavailable".to_string())?;
            transfers.remove(download_id)
        }
        .ok_or_else(|| "download transfer is no longer active".to_string())?;
        let ActiveDownload {
            temp_path,
            target_path,
            mut file,
            written,
        } = active;
        if let Err(e) = file.flush() {
            drop(file);
            let _ = std::fs::remove_file(&temp_path);
            return Err(format!("could not finish writing the downloaded file: {e}"));
        }
        if let Err(e) = file.sync_all() {
            drop(file);
            let _ = std::fs::remove_file(&temp_path);
            return Err(format!("could not flush the downloaded file to disk: {e}"));
        }
        drop(file);
        if let Err(e) = finalize_download(&temp_path, &target_path) {
            let _ = std::fs::remove_file(&temp_path);
            return Err(e);
        }
        let filename = target_path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        Ok(DownloadFinish {
            path: target_path.to_string_lossy().to_string(),
            filename,
            bytes: written,
        })
    }

    pub(crate) fn abort_transfer(&self, download_id: &str) -> Result<(), String> {
        let active = {
            let mut transfers = self
                .transfers
                .lock()
                .map_err(|_| "download state is unavailable".to_string())?;
            transfers.remove(download_id)
        };
        if let Some(active) = active {
            drop(active.file);
            let _ = std::fs::remove_file(&active.temp_path);
        }
        Ok(())
    }
}

#[tauri::command(async)]
pub fn download_begin(target_path: String, state: State<'_, DownloadState>) -> Result<DownloadBegin, String> {
    Ok(DownloadBegin {
        download_id: state.begin_transfer(&target_path)?,
    })
}

#[tauri::command(async)]
pub fn download_write(
    request: Request<'_>,
    state: State<'_, DownloadState>,
) -> Result<DownloadWrite, String> {
    let download_id = request
        .headers()
        .get("x-download-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing download id".to_string())?;
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        InvokeBody::Json(_) => return Err("download chunks must be sent as raw bytes".into()),
    };
    let written = state.write_transfer(download_id, bytes)?;
    Ok(DownloadWrite { written })
}

#[tauri::command(async)]
pub fn download_finish(
    download_id: String,
    state: State<'_, DownloadState>,
) -> Result<DownloadFinish, String> {
    state.finish_transfer(&download_id)
}

#[tauri::command(async)]
pub fn download_abort(download_id: String, state: State<'_, DownloadState>) -> Result<(), String> {
    state.abort_transfer(&download_id)
}

// ----------------------------------------------------------------- Client Edition
// Client-only internal endpoint configuration and local diagnostic log. These
// commands are registered only when building without `host-edition`, so the
// Siow Host binary is unchanged.

#[cfg(not(feature = "host-edition"))]
fn is_loopback_host(host: &str) -> bool {
    let h = host
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host.trim());
    if h.eq_ignore_ascii_case("localhost") {
        return true;
    }
    h.parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// Validate an internal Siow Client endpoint override.
///
/// Scheme-less values default to HTTPS. Plain `http://` is accepted only for
/// loopback development/test servers; remote plaintext endpoints are rejected
/// outright so the client can never be silently downgraded.
#[cfg(not(feature = "host-edition"))]
pub(crate) fn normalize_internal_endpoint(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 512 {
        return Err("internal endpoint is empty or too long".into());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("internal endpoint contains whitespace".into());
    }
    let lower = s.to_ascii_lowercase();
    let (scheme, rest) = if lower.starts_with("https://") {
        ("https", &s[8..])
    } else if lower.starts_with("http://") {
        ("http", &s[7..])
    } else if s.contains("://") {
        return Err("internal endpoint uses an unsupported scheme".into());
    } else {
        ("https", s)
    };
    let authority = rest.trim_end_matches('/');
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
    {
        return Err("internal endpoint must be scheme://host[:port]".into());
    }
    if !authority
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err("internal endpoint has invalid characters".into());
    }
    let port_ok = |p: &str| -> Result<(), String> {
        let n: u16 = p.parse().map_err(|_| "internal endpoint has an invalid port".to_string())?;
        if n == 0 {
            return Err("internal endpoint port must not be zero".into());
        }
        Ok(())
    };
    let host: &str;
    if let Some(after_open) = authority.strip_prefix('[') {
        let close = after_open
            .find(']')
            .ok_or_else(|| "internal endpoint has an invalid IPv6 host".to_string())?;
        host = &after_open[..close];
        let port_part = &after_open[close + 1..];
        if !port_part.is_empty() {
            let p = port_part
                .strip_prefix(':')
                .ok_or_else(|| "internal endpoint has an invalid IPv6 host".to_string())?;
            port_ok(p)?;
        }
    } else {
        if authority.contains('[') || authority.contains(']') {
            return Err("internal endpoint has invalid characters".into());
        }
        let mut parts = authority.split(':');
        host = parts.next().unwrap_or("");
        if host.is_empty() {
            return Err("internal endpoint has no host".into());
        }
        if let Some(p) = parts.next() {
            port_ok(p)?;
        }
        if parts.next().is_some() {
            return Err("internal endpoint has too many colons".into());
        }
    }
    if scheme == "http" && !is_loopback_host(host) {
        return Err(
            "plaintext http:// internal endpoints are only allowed for localhost development/testing; use https:// for remote servers"
                .into(),
        );
    }
    Ok(format!("{scheme}://{authority}"))
}

#[cfg(not(feature = "host-edition"))]
#[tauri::command]
pub async fn get_client_endpoint(app: AppHandle) -> Result<Option<String>, String> {
    // Internal runtime override (no rebuild needed):
    //   1) SIOW_CLIENT_ENDPOINT environment variable
    //   2) <app data directory>/endpoint.txt (single line, scheme://host[:port])
    let env_raw = std::env::var("SIOW_CLIENT_ENDPOINT")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let raw = match env_raw {
        Some(v) => Some(v),
        None => {
            let path = app_data_dir(&app)?.join("endpoint.txt");
            match std::fs::read_to_string(&path) {
                Ok(text) => Some(text),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(format!("could not read internal endpoint config: {e}")),
            }
        }
    };
    match raw {
        Some(v) => normalize_internal_endpoint(&v).map(Some),
        None => Ok(None),
    }
}

#[cfg(not(feature = "host-edition"))]
#[tauri::command]
pub async fn log_client_diagnostic(app: AppHandle, line: String) -> Result<(), String> {
    use std::io::Write;
    let clean: String = line
        .chars()
        .filter(|c| !c.is_control())
        .take(600)
        .collect();
    let path = app_data_dir(&app)?.join("client.log");
    // Keep the local log bounded.
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 512 * 1024 {
            let _ = std::fs::remove_file(&path);
        }
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("could not open client log: {e}"))?;
    writeln!(file, "{clean}").map_err(|e| format!("could not write client log: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn open_data_folder(app: AppHandle) -> Result<String, String> {
    let dir = app_data_dir(&app)?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("could not open folder: {e}"))?;
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("xdg-open").arg(&dir).spawn();
    }
    Ok(dir.to_string_lossy().to_string())
}

#[cfg(all(test, not(feature = "host-edition")))]
mod tests {
    use super::normalize_internal_endpoint;

    #[test]
    fn internal_endpoint_defaults_to_https_and_rejects_remote_plaintext() {
        // Scheme-less remote endpoints are upgraded to HTTPS (never HTTP).
        assert_eq!(
            normalize_internal_endpoint("chat.example.com:8787").unwrap(),
            "https://chat.example.com:8787"
        );
        assert_eq!(
            normalize_internal_endpoint("  chat.example.com  ").unwrap(),
            "https://chat.example.com"
        );
        assert_eq!(
            normalize_internal_endpoint("https://chat.example.com:8443/").unwrap(),
            "https://chat.example.com:8443"
        );
        assert_eq!(
            normalize_internal_endpoint("HTTPS://Chat.Example.com").unwrap(),
            "https://Chat.Example.com"
        );
        assert_eq!(
            normalize_internal_endpoint("https://[2001:db8::1]:8787").unwrap(),
            "https://[2001:db8::1]:8787"
        );

        // Remote plaintext endpoints are rejected outright, with or without a scheme.
        for bad in [
            "http://chat.example.com:8787",
            "http://chat.example.com",
            "HTTP://chat.example.com:8787",
            "http://192.168.1.20:8787",
            "http://[2001:db8::1]:8787",
            "http://10.0.0.5",
        ] {
            let err = normalize_internal_endpoint(bad).expect_err(bad);
            assert!(err.contains("only allowed for localhost"), "{bad}: {err}");
        }

        // Loopback plaintext stays available for local development and tests.
        assert_eq!(
            normalize_internal_endpoint("http://127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            normalize_internal_endpoint("http://localhost:8787/").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(
            normalize_internal_endpoint("http://[::1]:8787").unwrap(),
            "http://[::1]:8787"
        );

        // Other schemes, credentials, paths and malformed values are rejected.
        for bad in [
            "",
            "   ",
            "ws://chat.example.com:8787",
            "wss://chat.example.com:8787",
            "ftp://chat.example.com",
            "https://user:pass@chat.example.com",
            "https://chat.example.com/path",
            "https://chat.example.com?x=1",
            "https://chat.example.com#frag",
            "https://chat.example.com:0",
            "https://chat.example.com:notaport",
            "https://",
            "https://host with space",
            "chat.example.com:8787/path",
        ] {
            assert!(
                normalize_internal_endpoint(bad).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }
}

#[cfg(test)]
mod download_tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp dir")
    }

    fn dir_entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .map(|e| e.expect("entry").file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn validates_download_targets() {
        let dir = temp_dir();
        let file = dir.path().join("ok.txt");
        let valid = validate_download_target(file.to_str().unwrap()).unwrap();
        assert_eq!(valid, file);

        let missing_parent = dir.path().join("nope").join("x.txt");
        for (raw, expected) in [
            ("".to_string(), "no destination path"),
            ("   ".to_string(), "no destination path"),
            ("relative.txt".to_string(), "absolute path"),
            (format!("{}\0evil", file.to_string_lossy()), "invalid characters"),
            (format!("{}{}", file.to_string_lossy(), std::path::MAIN_SEPARATOR), "folder"),
            (dir.path().to_string_lossy().to_string(), "folder"),
            (missing_parent.to_string_lossy().to_string(), "no longer exists"),
        ] {
            let err = validate_download_target(&raw).expect_err(&raw);
            assert!(err.contains(expected), "{raw:?}: {err}");
        }
    }

    #[test]
    fn streams_binary_and_unicode_destination_and_removes_temp() {
        let dir = temp_dir();
        let target = dir.path().join("گزارش نهایی (v2) [نسخهٔ ۱].siowbin");
        let target_str = target.to_str().unwrap().to_string();
        let state = DownloadState::default();
        let id = state.begin_transfer(&target_str).unwrap();
        // Temp file lives beside the destination, not at the target.
        assert!(!target.exists());
        assert_eq!(dir_entries(dir.path()).len(), 1);

        let chunk_a: Vec<u8> = (0..=255u8).cycle().take(70_000).collect();
        let chunk_b = vec![0x00, 0xFF, 0x10, 0x80, 0x7F];
        assert_eq!(state.write_transfer(&id, &chunk_a).unwrap(), 70_000);
        assert_eq!(state.write_transfer(&id, &chunk_b).unwrap(), 70_005);
        assert!(!target.exists(), "target must not appear before finish");

        let finish = state.finish_transfer(&id).unwrap();
        assert_eq!(finish.bytes, 70_005);
        assert_eq!(finish.path, target_str);
        assert_eq!(finish.filename, "گزارش نهایی (v2) [نسخهٔ ۱].siowbin");
        let mut expected = chunk_a;
        expected.extend_from_slice(&chunk_b);
        assert_eq!(std::fs::read(&target).unwrap(), expected);
        assert_eq!(dir_entries(dir.path()), vec![finish.filename.clone()]);
        // The transfer is consumed; no further writes or second finish succeed.
        assert!(state.write_transfer(&id, b"x").is_err());
        assert!(state.finish_transfer(&id).is_err());
    }

    #[test]
    fn supports_zero_byte_and_overwrites_existing_target() {
        let dir = temp_dir();
        let target = dir.path().join("empty.dat");
        std::fs::write(&target, b"old content").unwrap();
        let state = DownloadState::default();
        let target_str = target.to_str().unwrap().to_string();

        let id = state.begin_transfer(&target_str).unwrap();
        // Existing destination stays untouched until the transfer finishes.
        assert_eq!(std::fs::read(&target).unwrap(), b"old content");
        let finish = state.finish_transfer(&id).unwrap();
        assert_eq!(finish.bytes, 0);
        assert_eq!(std::fs::read(&target).unwrap(), b"");
        assert_eq!(dir_entries(dir.path()), vec!["empty.dat".to_string()]);

        // A second transfer with real content replaces the stored file.
        let id = state.begin_transfer(&target_str).unwrap();
        state.write_transfer(&id, b"new content").unwrap();
        state.finish_transfer(&id).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new content");
    }

    #[test]
    fn abort_discards_partial_download_and_preserves_existing_target() {
        let dir = temp_dir();
        let target = dir.path().join("keep.txt");
        std::fs::write(&target, b"keep me").unwrap();
        let state = DownloadState::default();
        let id = state.begin_transfer(target.to_str().unwrap()).unwrap();
        state.write_transfer(&id, b"partial").unwrap();
        assert_eq!(dir_entries(dir.path()).len(), 2);

        state.abort_transfer(&id).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"keep me");
        assert_eq!(dir_entries(dir.path()), vec!["keep.txt".to_string()]);
        assert!(state.write_transfer(&id, b"more").is_err());
        assert!(state.finish_transfer(&id).is_err());
        // Aborting an unknown transfer is harmless.
        state.abort_transfer("missing").unwrap();
    }

    #[test]
    fn supports_multiple_concurrent_transfers() {
        let dir = temp_dir();
        let state = DownloadState::default();
        let targets: Vec<PathBuf> = (0..3)
            .map(|i| dir.path().join(format!("file-{i}.bin")))
            .collect();
        let ids: Vec<String> = targets
            .iter()
            .map(|t| state.begin_transfer(t.to_str().unwrap()).unwrap())
            .collect();
        assert_eq!(dir_entries(dir.path()).len(), 3);

        state.write_transfer(&ids[0], b"aaa").unwrap();
        state.write_transfer(&ids[2], b"cc").unwrap();
        state.write_transfer(&ids[1], b"b").unwrap();
        state.write_transfer(&ids[2], b"c").unwrap();

        // Finish out of order.
        assert_eq!(state.finish_transfer(&ids[2]).unwrap().bytes, 3);
        assert_eq!(state.finish_transfer(&ids[0]).unwrap().bytes, 3);
        state.abort_transfer(&ids[1]).unwrap();

        assert_eq!(std::fs::read(&targets[0]).unwrap(), b"aaa");
        assert_eq!(std::fs::read(&targets[2]).unwrap(), b"ccc");
        assert!(!targets[1].exists());
        assert_eq!(
            dir_entries(dir.path()),
            vec!["file-0.bin".to_string(), "file-2.bin".to_string()]
        );
    }
}
