//! Online music discovery through public, license-aware provider APIs.
//!
//! Providers:
//! - Internet Archive Advanced Search + item metadata (`archive`)
//! - Wikimedia Commons MediaWiki API (`commons`)
//! - Jamendo official API (`jamendo`, only when an owner-configured client id
//!   is present)
//! - Radio Browser public API (`radio`)
//!
//! Design rules:
//! - Every resolved media URL is validated through
//!   [`super::music_url::validate_music_url`] (HTTPS-only by default,
//!   allowlisted HTTP exceptions, private/loopback/reserved address blocking)
//!   and the hardened client validates DNS, redirects, timeouts and response
//!   sizes.
//! - Catalog results are only returned when the provider supplies explicit
//!   public-domain / CC0 / CC BY / CC BY-SA metadata and a real audio file.
//!   Non-commercial / no-derivatives / unknown licenses are filtered out.
//! - Radio stations are labeled as station-provided streams whose license is
//!   not verified by Siow, never as verified licensed music.
//! - Provider credentials (Jamendo client id) and full provider URLs are never
//!   logged or exposed in results/errors.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::Value;
use url::Url;

use super::models::*;
use super::music_i18n::{t, BotLang};
use super::music_url::{
    effective_read_timeout, validate_music_url, MusicSourceError, MAX_FINITE_TRACK_BYTES,
    MAX_URL_LEN,
};

pub const MAX_RESULTS_PER_PROVIDER: usize = 5;
pub const MAX_SEARCH_RESULTS: usize = 12;
const MAX_JSON_BYTES: usize = 512 * 1024;
const MAX_PROVIDER_TEXT_CHARS: usize = 160;
const MAX_CONTEXTS: usize = 512;
pub const DEFAULT_SEARCH_TTL: Duration = Duration::from_secs(300);

pub const PROVIDER_ARCHIVE: &str = "archive";
pub const PROVIDER_COMMONS: &str = "commons";
pub const PROVIDER_JAMENDO: &str = "jamendo";
pub const PROVIDER_RADIO: &str = "radio";
pub const PROVIDER_DIRECT: &str = "direct";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LicenseKind {
    /// Explicit public-domain / CC0 / CC BY / CC BY-SA metadata from a catalog.
    Verified,
    /// Public internet radio stream; license not verified by Siow.
    RadioUnverified,
    /// User-supplied direct URL; license not verified by Siow.
    DirectUnverified,
}

#[derive(Debug, Clone)]
pub struct SearchCandidate {
    /// Media URL that already passed the server URL policy (no DNS/connect
    /// check yet; real playback verifies the decodable stream).
    pub url: Url,
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<u64>,
    pub provider_id: &'static str,
    pub provider_label: &'static str,
    /// Verified license label (language-neutral, e.g. "CC BY 4.0").
    pub license_label: Option<String>,
    pub license_url: Option<String>,
    pub license_kind: LicenseKind,
    pub is_radio: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchKind {
    Catalog,
    Radio,
}

impl SearchKind {
    pub fn is_radio(self) -> bool {
        self == Self::Radio
    }
}

#[derive(Debug, Clone)]
pub struct SearchOutcome {
    pub query: String,
    pub kind: SearchKind,
    pub candidates: Vec<SearchCandidate>,
    /// At least one provider returned a valid (possibly empty) response.
    pub any_ok: bool,
    /// At least one provider failed (timeout / HTTP / malformed / unavailable).
    pub any_failed: bool,
    /// Provider id + machine-readable error code for diagnostics/tests. Never
    /// contains URLs, query strings or credentials.
    pub failures: Vec<(&'static str, &'static str)>,
}

impl SearchOutcome {
    pub fn providers_unavailable(&self) -> bool {
        self.candidates.is_empty() && self.any_failed && !self.any_ok
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderError {
    Timeout,
    Http(u16),
    Malformed,
    Busy,
    Unavailable,
    RedirectBlocked,
}

impl ProviderError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Http(_) => "http_error",
            Self::Malformed => "malformed",
            Self::Busy => "too_busy",
            Self::Unavailable => "unavailable",
            Self::RedirectBlocked => "redirect_blocked",
        }
    }
}

pub fn provider_label(provider_id: &str) -> &'static str {
    match provider_id {
        PROVIDER_ARCHIVE => "Internet Archive",
        PROVIDER_COMMONS => "Wikimedia Commons",
        PROVIDER_JAMENDO => "Jamendo",
        PROVIDER_RADIO => "Radio Browser",
        PROVIDER_DIRECT => "Direct URL",
        _ => "Unknown",
    }
}

// --------------------------------------------------------------- text helpers

fn clean_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut last_space = false;
    for ch in raw.chars() {
        if count >= max_chars {
            break;
        }
        let c = if ch.is_control() { ' ' } else { ch };
        if c.is_whitespace() {
            if last_space {
                continue;
            }
            last_space = true;
            out.push(' ');
        } else {
            last_space = false;
            out.push(c);
        }
        count += 1;
    }
    out.trim().to_string()
}

fn strip_html(raw: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#039;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

fn json_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(arr) => arr.iter().find_map(json_text),
        _ => None,
    }
}

fn json_text_joined(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().filter_map(json_text).take(4).collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(", "))
            }
        }
        _ => None,
    }
}

fn json_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(n) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f.round() as u64)),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn json_seconds_to_ms(value: &Value) -> Option<u64> {
    let seconds = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if !seconds.is_finite() || seconds <= 0.0 || seconds > 24.0 * 3600.0 {
        return None;
    }
    Some((seconds * 1000.0).round() as u64)
}

fn sanitize_ia_query(query: &str) -> String {
    let cleaned: String = query
        .chars()
        .filter(|c| !matches!(c, '"' | '\\' | '(' | ')' | '{' | '}' | '[' | ']'))
        .take(200)
        .collect();
    cleaned.trim().to_string()
}

// ------------------------------------------------------------ license helpers

/// Classifies an explicit Creative Commons / public-domain license URL.
/// Returns `(label, normalized_url)` only for public domain, CC0, CC BY and
/// CC BY-SA. Non-commercial, no-derivatives and unknown licenses return None.
pub fn classify_license_url(raw: &str) -> Option<(String, String)> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_URL_LEN {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host != "creativecommons.org" && host != "www.creativecommons.org" {
        return None;
    }
    let segs: Vec<String> = url
        .path_segments()?
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if segs.len() < 2 {
        return None;
    }
    let version_ok = |s: &str| !s.is_empty() && s.len() <= 8 && s.chars().all(|c| c.is_ascii_digit() || c == '.');
    match (segs[0].as_str(), segs[1].as_str()) {
        ("publicdomain", "zero") => Some((
            "CC0 1.0".to_string(),
            "https://creativecommons.org/publicdomain/zero/1.0/".to_string(),
        )),
        ("publicdomain", "mark") => Some((
            "Public Domain Mark 1.0".to_string(),
            "https://creativecommons.org/publicdomain/mark/1.0/".to_string(),
        )),
        ("licenses", "by-sa") => {
            let label = match segs.get(2).filter(|v| version_ok(v)) {
                Some(v) => format!("CC BY-SA {v}"),
                None => "CC BY-SA".to_string(),
            };
            Some((label, "https://creativecommons.org/licenses/by-sa/".to_string()))
        }
        ("licenses", "by") => {
            let label = match segs.get(2).filter(|v| version_ok(v)) {
                Some(v) => format!("CC BY {v}"),
                None => "CC BY".to_string(),
            };
            Some((label, "https://creativecommons.org/licenses/by/".to_string()))
        }
        _ => None,
    }
}

/// Classifies a Wikimedia Commons `LicenseShortName` value. Only explicit
/// public-domain / CC0 / CC BY / CC BY-SA labels are accepted; anything with
/// NC/ND or an unrecognized name returns None.
pub fn classify_license_short_name(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.len() > 80 {
        return None;
    }
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.iter().any(|t| *t == "nc" || *t == "nd") {
        return None;
    }
    let compact: String = tokens.concat();
    if compact.starts_with("cc0") || compact == "cczero" {
        return Some("CC0 1.0".to_string());
    }
    if lower.starts_with("publicdomain")
        || lower == "pd"
        || lower.starts_with("pd-")
        || lower.starts_with("pd ")
        || lower.starts_with("public domain")
    {
        return Some("Public Domain".to_string());
    }
    let stripped = compact.strip_prefix("cc")?;
    let rest = stripped.trim_start_matches(['-', '_']);
    // Normalize separators to inspect the license family and optional version.
    let parts: Vec<&str> = lower
        .trim_start_matches("cc")
        .split(|c: char| c == '-' || c == '_' || c == ' ')
        .filter(|s| !s.is_empty())
        .collect();
    if parts.first() == Some(&"by") {
        if parts.get(1) == Some(&"sa") {
            let version = parts
                .get(2)
                .filter(|v| v.len() <= 8 && v.chars().all(|c| c.is_ascii_digit() || c == '.'));
            return Some(match version {
                Some(v) => format!("CC BY-SA {v}"),
                None => "CC BY-SA".to_string(),
            });
        }
        let version = parts
            .get(1)
            .filter(|v| v.len() <= 8 && v.chars().all(|c| c.is_ascii_digit() || c == '.'));
        return Some(match version {
            Some(v) => format!("CC BY {v}"),
            None => "CC BY".to_string(),
        });
    }
    let _ = rest;
    None
}

fn ext_value(ext: Option<&Value>, key: &str) -> Option<String> {
    let value = ext?.get(key)?;
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Object(map) => map.get("value").and_then(json_text),
        _ => json_text(value),
    }
}

// ---------------------------------------------------------- provider fetching

fn provider_base(provider_id: &str, options: &MusicOptions, default_base: &str) -> String {
    for (key, value) in &options.test_hooks.provider_overrides {
        if key.eq_ignore_ascii_case(provider_id) && !value.trim().is_empty() {
            return value.trim().trim_end_matches('/').to_string();
        }
    }
    default_base.trim_end_matches('/').to_string()
}

fn provider_url(base: &str, path: &str) -> Result<Url, ProviderError> {
    let mut url = Url::parse(base).map_err(|_| ProviderError::Unavailable)?;
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(ProviderError::Unavailable);
    }
    if !url.username().is_empty() || url.password().is_some() || url.host_str().is_none() {
        return Err(ProviderError::Unavailable);
    }
    let base_path = url.path().trim_end_matches('/').to_string();
    let full_path = if path.starts_with('/') {
        format!("{base_path}{path}")
    } else {
        format!("{base_path}/{path}")
    };
    url.set_path(&full_path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn map_reqwest_error(e: &reqwest::Error) -> ProviderError {
    if e.is_timeout() {
        ProviderError::Timeout
    } else if e.is_redirect() {
        ProviderError::RedirectBlocked
    } else {
        ProviderError::Unavailable
    }
}

async fn fetch_json(
    client: &reqwest::Client,
    options: &MusicOptions,
    url: Url,
) -> Result<Value, ProviderError> {
    let timeout = effective_read_timeout(options).min(Duration::from_secs(8));
    let req = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .header("icy-metadata", "0");
    let fut = async move {
        let mut resp = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(ProviderError::Http(status.as_u16()));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let json_like = content_type.is_empty()
            || content_type == "application/json"
            || content_type.ends_with("+json")
            || content_type == "text/json"
            || content_type == "text/javascript"
            || content_type == "application/javascript"
            || content_type == "text/plain";
        if !json_like {
            return Err(ProviderError::Malformed);
        }
        if let Some(len) = resp.content_length() {
            if len > MAX_JSON_BYTES as u64 {
                return Err(ProviderError::Malformed);
            }
        }
        let mut body: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| map_reqwest_error(&e))? {
            if body.len().saturating_add(chunk.len()) > MAX_JSON_BYTES {
                return Err(ProviderError::Malformed);
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<Value>(&body).map_err(|_| ProviderError::Malformed)
    };
    match tokio::time::timeout(timeout, fut).await {
        Ok(result) => result,
        Err(_) => Err(ProviderError::Timeout),
    }
}

// -------------------------------------------------------------- Internet Archive

fn valid_archive_identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && id != "."
        && id != ".."
        && !id.contains("..")
}

fn archive_file_score(name: &str) -> Option<u8> {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit('.').next()?;
    match ext {
        "ogg" | "oga" | "opus" => Some(0),
        "mp3" => Some(1),
        "flac" => Some(2),
        "wav" => Some(3),
        "m4a" | "aac" | "mp4" => Some(4),
        _ => None,
    }
}

fn archive_download_url(base: &str, identifier: &str, file_name: &str) -> Option<Url> {
    let file_name = file_name.trim();
    if file_name.is_empty() || file_name.len() > 512 || file_name.contains('\\') {
        return None;
    }
    if file_name.chars().any(|c| c.is_control()) {
        return None;
    }
    let mut url = provider_url(base, "/download").ok()?;
    {
        let mut segs = url.path_segments_mut().ok()?;
        segs.push(identifier);
        for part in file_name.split('/') {
            if part.is_empty() {
                continue;
            }
            if part == "." || part == ".." {
                return None;
            }
            segs.push(part);
        }
    }
    Some(url)
}

fn pick_archive_file(
    base: &str,
    identifier: &str,
    files: &[Value],
    options: &MusicOptions,
) -> Option<(Url, Option<u64>)> {
    let mut scored: Vec<(u8, usize, &Value)> = Vec::new();
    for (idx, file) in files.iter().enumerate() {
        let Some(name) = file.get("name").and_then(json_text) else { continue };
        let Some(score) = archive_file_score(&name) else { continue };
        if let Some(size) = file.get("size").and_then(json_u64) {
            if size > MAX_FINITE_TRACK_BYTES {
                continue;
            }
        }
        scored.push((score, idx, file));
    }
    scored.sort_by_key(|(score, idx, _)| (*score, *idx));
    for (_, _, file) in scored {
        let Some(name) = file.get("name").and_then(json_text) else { continue };
        let Some(candidate) = archive_download_url(base, identifier, &name) else { continue };
        let raw = candidate.as_str().to_string();
        let Ok(validated) = validate_music_url(&raw, options) else { continue };
        let duration_ms = file.get("length").and_then(json_seconds_to_ms);
        return Some((validated, duration_ms));
    }
    None
}

async fn build_archive_candidate(
    client: &reqwest::Client,
    options: &MusicOptions,
    base: &str,
    identifier: &str,
    doc: &Value,
) -> Result<Option<SearchCandidate>, ProviderError> {
    let metadata_url = provider_url(&format!("{base}/metadata"), identifier)
        .map_err(|_| ProviderError::Unavailable)?;
    let value = fetch_json(client, options, metadata_url).await?;
    let root = value.get("result").unwrap_or(&value);
    let metadata = root.get("metadata");
    let files = root
        .get("files")
        .and_then(|f| f.as_array())
        .ok_or(ProviderError::Malformed)?;

    let meta_license = metadata
        .and_then(|m| m.get("licenseurl"))
        .and_then(json_text)
        .filter(|s| !s.trim().is_empty());
    let doc_license = doc
        .get("licenseurl")
        .and_then(json_text)
        .filter(|s| !s.trim().is_empty());
    let license_raw = match meta_license.or(doc_license) {
        Some(v) => v,
        None => return Ok(None),
    };
    let Some((license_label, license_url)) = classify_license_url(&license_raw) else {
        return Ok(None);
    };

    let Some((url, file_duration)) = pick_archive_file(base, identifier, files, options) else {
        return Ok(None);
    };

    let title = metadata
        .and_then(|m| m.get("title"))
        .and_then(json_text_joined)
        .or_else(|| doc.get("title").and_then(json_text_joined))
        .map(|s| clean_text(&s, MAX_PROVIDER_TEXT_CHARS))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| clean_text(identifier, MAX_PROVIDER_TEXT_CHARS));
    let artist = metadata
        .and_then(|m| m.get("creator"))
        .and_then(json_text_joined)
        .or_else(|| doc.get("creator").and_then(json_text_joined))
        .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
        .unwrap_or_default();
    let duration_ms = file_duration.or_else(|| {
        metadata
            .and_then(|m| m.get("length"))
            .and_then(json_seconds_to_ms)
    });
    Ok(Some(SearchCandidate {
        url,
        title,
        artist,
        duration_ms,
        provider_id: PROVIDER_ARCHIVE,
        provider_label: provider_label(PROVIDER_ARCHIVE),
        license_label: Some(license_label),
        license_url: Some(license_url),
        license_kind: LicenseKind::Verified,
        is_radio: false,
    }))
}

async fn search_archive(
    client: &reqwest::Client,
    options: &MusicOptions,
    query: &str,
) -> Result<Vec<SearchCandidate>, ProviderError> {
    let base = provider_base(PROVIDER_ARCHIVE, options, "https://archive.org");
    let mut url = provider_url(&base, "/advancedsearch.php")?;
    let safe_q = sanitize_ia_query(query);
    if safe_q.is_empty() {
        return Err(ProviderError::Malformed);
    }
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair(
            "q",
            &format!(
                "mediatype:(audio) AND (title:(\"{safe_q}\") OR creator:(\"{safe_q}\") OR subject:(\"{safe_q}\")) AND licenseurl:(*)"
            ),
        );
        for field in ["identifier", "title", "creator", "licenseurl", "mediatype"] {
            qp.append_pair("fl[]", field);
        }
        qp.append_pair("rows", "8");
        qp.append_pair("page", "1");
        qp.append_pair("output", "json");
    }
    let value = fetch_json(client, options, url).await?;
    let docs = value
        .get("response")
        .and_then(|r| r.get("docs"))
        .and_then(|d| d.as_array())
        .ok_or(ProviderError::Malformed)?;
    let mut ids: Vec<(String, Value)> = Vec::new();
    for doc in docs {
        let Some(id) = doc.get("identifier").and_then(json_text) else { continue };
        let id = id.trim().to_string();
        if !valid_archive_identifier(&id) {
            continue;
        }
        if ids.iter().any(|(existing, _)| existing == &id) {
            continue;
        }
        ids.push((id, doc.clone()));
        if ids.len() >= 4 {
            break;
        }
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let futures = ids.into_iter().map(|(id, doc)| {
        let client = client.clone();
        let options = options.clone();
        let base = base.clone();
        async move { build_archive_candidate(&client, &options, &base, &id, &doc).await }
    });
    let results = futures_util::future::join_all(futures).await;
    let mut out = Vec::new();
    let mut any_ok = false;
    let mut first_err: Option<ProviderError> = None;
    for result in results {
        match result {
            Ok(Some(candidate)) => {
                any_ok = true;
                out.push(candidate);
            }
            Ok(None) => {
                any_ok = true;
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    if out.is_empty() && !any_ok {
        return Err(first_err.unwrap_or(ProviderError::Malformed));
    }
    out.truncate(MAX_RESULTS_PER_PROVIDER);
    Ok(out)
}

// -------------------------------------------------------------- Wikimedia Commons

fn clean_commons_title(raw: &str) -> String {
    let mut title = raw.trim();
    if let Some(rest) = title
        .strip_prefix("File:")
        .or_else(|| title.strip_prefix("file:"))
    {
        title = rest;
    }
    let title = title.replace('_', " ");
    let lower = title.to_ascii_lowercase();
    let mut out = title.as_str();
    for ext in [".ogg", ".oga", ".opus", ".mp3", ".flac", ".wav", ".m4a", ".aac"] {
        if lower.ends_with(ext) {
            out = &title[..title.len() - ext.len()];
            break;
        }
    }
    clean_text(out, MAX_PROVIDER_TEXT_CHARS)
}

fn commons_audio_mime(mime: &str) -> bool {
    let mime = mime.trim().to_ascii_lowercase();
    if mime.is_empty() {
        return false;
    }
    mime.starts_with("audio/") || mime == "application/ogg"
}

fn commons_extract_candidates(
    pages: &[Value],
    options: &MusicOptions,
) -> Vec<SearchCandidate> {
    let mut out = Vec::new();
    for page in pages {
        let page_title = page
            .get("title")
            .and_then(|v| v.as_str())
            .map(clean_commons_title)
            .unwrap_or_default();
        let Some(infos) = page.get("imageinfo").and_then(|v| v.as_array()) else {
            continue;
        };
        for info in infos {
            let mime = info.get("mime").and_then(|v| v.as_str()).unwrap_or("");
            if !commons_audio_mime(mime) {
                continue;
            }
            if let Some(size) = info.get("size").and_then(json_u64) {
                if size > MAX_FINITE_TRACK_BYTES {
                    continue;
                }
            }
            let Some(raw_url) = info.get("url").and_then(|v| v.as_str()) else {
                continue;
            };
            let Ok(url) = validate_music_url(raw_url, options) else {
                continue;
            };
            let ext = info.get("extmetadata");
            let short_name = ext_value(ext, "LicenseShortName")
                .map(|s| strip_html(&s))
                .unwrap_or_default();
            let license_url_raw = ext_value(ext, "LicenseUrl")
                .map(|s| strip_html(&s))
                .unwrap_or_default();
            let license: Option<(String, Option<String>)> = if !license_url_raw.trim().is_empty() {
                match classify_license_url(&license_url_raw) {
                    Some((label, normalized)) => Some((label, Some(normalized))),
                    None => None,
                }
            } else if !short_name.trim().is_empty() {
                classify_license_short_name(&short_name).map(|label| (label, None))
            } else {
                None
            };
            let Some((license_label, license_url)) = license else {
                continue;
            };
            let artist = ext_value(ext, "Artist")
                .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    ext_value(ext, "Credit")
                        .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_default();
            let title = if page_title.is_empty() {
                "Untitled".to_string()
            } else {
                page_title
            };
            let duration_ms = info.get("duration").and_then(json_seconds_to_ms);
            out.push(SearchCandidate {
                url,
                title,
                artist,
                duration_ms,
                provider_id: PROVIDER_COMMONS,
                provider_label: provider_label(PROVIDER_COMMONS),
                license_label: Some(license_label),
                license_url,
                license_kind: LicenseKind::Verified,
                is_radio: false,
            });
            break;
        }
        if out.len() >= MAX_RESULTS_PER_PROVIDER {
            break;
        }
    }
    out
}

async fn search_commons(
    client: &reqwest::Client,
    options: &MusicOptions,
    query: &str,
) -> Result<Vec<SearchCandidate>, ProviderError> {
    let base = provider_base(PROVIDER_COMMONS, options, "https://commons.wikimedia.org");
    let build_url = || -> Result<Url, ProviderError> {
        let mut url = provider_url(&base, "/w/api.php")?;
        {
            let mut qp = url.query_pairs_mut();
            qp.append_pair("action", "query");
            qp.append_pair("format", "json");
            qp.append_pair("generator", "search");
            qp.append_pair("gsrnamespace", "6");
            qp.append_pair("gsrsearch", &format!("filetype:audio {query}"));
            qp.append_pair("gsrlimit", "8");
            qp.append_pair("prop", "imageinfo");
            qp.append_pair("iiprop", "url|mime|size|extmetadata");
        }
        Ok(url)
    };
    let parse = |value: Value| -> Result<Vec<SearchCandidate>, ProviderError> {
        if let Some(error) = value.get("error") {
            let code = error.get("code").and_then(|v| v.as_str()).unwrap_or("");
            if code == "cirrussearch-too-busy-error" {
                return Err(ProviderError::Busy);
            }
            return Err(ProviderError::Malformed);
        }
        let Some(pages_value) = value.get("query").and_then(|q| q.get("pages")) else {
            // MediaWiki returns `query` omitted when zero results matched.
            if value.get("batchcomplete").is_some() {
                return Ok(Vec::new());
            }
            return Err(ProviderError::Malformed);
        };
        let pages: Vec<Value> = match pages_value {
            Value::Array(arr) => arr.clone(),
            Value::Object(map) => map.values().cloned().collect(),
            _ => return Err(ProviderError::Malformed),
        };
        let mut candidates = commons_extract_candidates(&pages, options);
        candidates.truncate(MAX_RESULTS_PER_PROVIDER);
        Ok(candidates)
    };

    let first = fetch_json(client, options, build_url()?).await;
    match first {
        Ok(value) => parse(value),
        Err(ProviderError::Busy) => {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let value = fetch_json(client, options, build_url()?).await?;
            parse(value)
        }
        Err(e) => Err(e),
    }
}

// -------------------------------------------------------------------- Jamendo

fn jamendo_client_id(options: &MusicOptions) -> Option<&str> {
    options
        .jamendo_client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn search_jamendo(
    client: &reqwest::Client,
    options: &MusicOptions,
    query: &str,
) -> Result<Vec<SearchCandidate>, ProviderError> {
    let Some(client_id) = jamendo_client_id(options) else {
        return Ok(Vec::new());
    };
    let base = provider_base(PROVIDER_JAMENDO, options, "https://api.jamendo.com/v3.0");
    let mut url = provider_url(&base, "/tracks/")?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("client_id", client_id);
        qp.append_pair("format", "json");
        qp.append_pair("limit", "8");
        qp.append_pair("search", query);
        qp.append_pair("audioformat", "mp32");
        qp.append_pair("include", "licenses");
    }
    let value = fetch_json(client, options, url).await?;
    let results = value
        .get("results")
        .and_then(|r| r.as_array())
        .ok_or(ProviderError::Malformed)?;
    let mut out = Vec::new();
    for item in results {
        let Some(license_raw) = item.get("license_ccurl").and_then(json_text) else {
            continue;
        };
        let Some((license_label, license_url)) = classify_license_url(&license_raw) else {
            continue;
        };
        let Some(raw_audio) = item.get("audio").and_then(json_text) else {
            continue;
        };
        let Ok(url) = validate_music_url(&raw_audio, options) else {
            continue;
        };
        let title = item
            .get("name")
            .and_then(json_text)
            .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Untitled".to_string());
        let artist = item
            .get("artist_name")
            .and_then(json_text)
            .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
            .unwrap_or_default();
        let duration_ms = item.get("duration").and_then(json_seconds_to_ms);
        out.push(SearchCandidate {
            url,
            title,
            artist,
            duration_ms,
            provider_id: PROVIDER_JAMENDO,
            provider_label: provider_label(PROVIDER_JAMENDO),
            license_label: Some(license_label),
            license_url: Some(license_url),
            license_kind: LicenseKind::Verified,
            is_radio: false,
        });
        if out.len() >= MAX_RESULTS_PER_PROVIDER {
            break;
        }
    }
    Ok(out)
}

// --------------------------------------------------------------- Radio Browser

fn radio_codec_allowed(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_uppercase().as_str(),
        "MP3" | "AAC" | "AAC+" | "OGG" | "OPUS" | "FLAC"
    )
}

fn radio_checked_ok(station: &Value) -> bool {
    match station.get("lastcheckok") {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64() == Some(1),
        Some(Value::String(s)) => s.trim() == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn radio_is_hls(station: &Value) -> bool {
    match station.get("hls") {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => s.trim() == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

async fn search_radio(
    client: &reqwest::Client,
    options: &MusicOptions,
    query: &str,
) -> Result<Vec<SearchCandidate>, ProviderError> {
    let base = provider_base(PROVIDER_RADIO, options, "https://de1.api.radio-browser.info");
    let mut url = provider_url(&base, "/json/stations/search")?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("name", query);
        qp.append_pair("hidebroken", "true");
        qp.append_pair("limit", "12");
        qp.append_pair("order", "votes");
        qp.append_pair("reverse", "true");
    }
    let value = fetch_json(client, options, url).await?;
    let stations = value.as_array().ok_or(ProviderError::Malformed)?;
    let mut out = Vec::new();
    for station in stations {
        if radio_is_hls(station) || !radio_checked_ok(station) {
            continue;
        }
        let codec = station.get("codec").and_then(|v| v.as_str()).unwrap_or("");
        if !radio_codec_allowed(codec) {
            continue;
        }
        let Some(raw_url) = station.get("url_resolved").and_then(|v| v.as_str()) else {
            continue;
        };
        let Ok(url) = validate_music_url(raw_url, options) else {
            continue;
        };
        let title = station
            .get("name")
            .and_then(json_text)
            .map(|s| clean_text(&strip_html(&s), MAX_PROVIDER_TEXT_CHARS))
            .filter(|s| !s.is_empty());
        let Some(title) = title else { continue };
        let tags = station
            .get("tags")
            .and_then(|v| v.as_str())
            .map(|s| s.split(',').map(str::trim).filter(|t| !t.is_empty()).take(4).collect::<Vec<_>>().join(", "))
            .unwrap_or_default();
        let country = station
            .get("country")
            .and_then(|v| v.as_str())
            .map(|s| clean_text(s, 60))
            .unwrap_or_default();
        let artist = if !tags.is_empty() {
            clean_text(&tags, MAX_PROVIDER_TEXT_CHARS)
        } else {
            country
        };
        out.push(SearchCandidate {
            url,
            title,
            artist,
            duration_ms: None,
            provider_id: PROVIDER_RADIO,
            provider_label: provider_label(PROVIDER_RADIO),
            license_label: None,
            license_url: None,
            license_kind: LicenseKind::RadioUnverified,
            is_radio: true,
        });
        if out.len() >= MAX_RESULTS_PER_PROVIDER {
            break;
        }
    }
    Ok(out)
}

// -------------------------------------------------------------- orchestration

fn dedupe_candidates(list: Vec<SearchCandidate>) -> Vec<SearchCandidate> {
    let mut out = Vec::new();
    for candidate in list {
        if out.iter().any(|c: &SearchCandidate| c.url == candidate.url) {
            continue;
        }
        out.push(candidate);
        if out.len() >= MAX_SEARCH_RESULTS {
            break;
        }
    }
    out
}

fn interleave(providers: Vec<Vec<SearchCandidate>>) -> Vec<SearchCandidate> {
    let mut out = Vec::new();
    let mut index = 0usize;
    loop {
        let mut added = false;
        for list in &providers {
            if let Some(candidate) = list.get(index) {
                out.push(candidate.clone());
                added = true;
                if out.len() >= MAX_SEARCH_RESULTS {
                    return dedupe_candidates(out);
                }
            }
        }
        if !added {
            break;
        }
        index += 1;
    }
    dedupe_candidates(out)
}

/// Runs the enabled providers for a query. Provider failures are isolated:
/// partial results are still returned when at least one provider responds.
pub async fn run_search(
    options: &MusicOptions,
    client: Option<&reqwest::Client>,
    query: &str,
    kind: SearchKind,
) -> SearchOutcome {
    let Some(client) = client else {
        return SearchOutcome {
            query: query.to_string(),
            kind,
            candidates: Vec::new(),
            any_ok: false,
            any_failed: true,
            failures: vec![("client", "unavailable")],
        };
    };
    match kind {
        SearchKind::Radio => match search_radio(client, options, query).await {
            Ok(list) => SearchOutcome {
                query: query.to_string(),
                kind,
                candidates: dedupe_candidates(list),
                any_ok: true,
                any_failed: false,
                failures: Vec::new(),
            },
            Err(e) => SearchOutcome {
                query: query.to_string(),
                kind,
                candidates: Vec::new(),
                any_ok: false,
                any_failed: true,
                failures: vec![(PROVIDER_RADIO, e.code())],
            },
        },
        SearchKind::Catalog => {
            let jamendo_enabled = jamendo_client_id(options).is_some();
            let (archive_res, commons_res, jamendo_res) = if jamendo_enabled {
                let (a, c, j) = tokio::join!(
                    search_archive(client, options, query),
                    search_commons(client, options, query),
                    search_jamendo(client, options, query)
                );
                (a, c, Some(j))
            } else {
                let (a, c) = tokio::join!(
                    search_archive(client, options, query),
                    search_commons(client, options, query)
                );
                (a, c, None)
            };
            let mut lists: Vec<Vec<SearchCandidate>> = Vec::new();
            let mut any_ok = false;
            let mut any_failed = false;
            let mut failures: Vec<(&'static str, &'static str)> = Vec::new();
            let mut handle = |id: &'static str, res: Result<Vec<SearchCandidate>, ProviderError>| match res {
                Ok(mut list) => {
                    any_ok = true;
                    list.truncate(MAX_RESULTS_PER_PROVIDER);
                    lists.push(list);
                }
                Err(e) => {
                    any_failed = true;
                    failures.push((id, e.code()));
                    tracing::debug!("music provider {id} failed: {}", e.code());
                }
            };
            handle(PROVIDER_ARCHIVE, archive_res);
            handle(PROVIDER_COMMONS, commons_res);
            if let Some(res) = jamendo_res {
                handle(PROVIDER_JAMENDO, res);
            }
            let candidates = interleave(lists);
            SearchOutcome {
                query: query.to_string(),
                kind,
                candidates,
                any_ok,
                any_failed,
                failures,
            }
        }
    }
}

// ------------------------------------------------------------- search context

#[derive(Debug, Clone)]
struct SearchContext {
    created_at: Instant,
    candidates: Vec<SearchCandidate>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchLookupError {
    NoSearch,
    Expired,
    BadIndex { max: usize },
}

/// Per-(user, channel) search result contexts. Selection is strictly scoped so
/// another user or another channel cannot select someone else's result index.
#[derive(Debug, Default)]
pub struct SearchStore {
    contexts: HashMap<(String, String), SearchContext>,
}

impl SearchStore {
    fn prune(&mut self, ttl: Duration, now: Instant) {
        self.contexts.retain(|_, ctx| {
            now.checked_duration_since(ctx.created_at)
                .map(|age| age <= ttl)
                .unwrap_or(true)
        });
    }

    pub fn store(
        &mut self,
        user_id: &str,
        channel_id: &str,
        candidates: Vec<SearchCandidate>,
        ttl: Duration,
        now: Instant,
    ) {
        self.prune(ttl, now);
        let key = (user_id.to_string(), channel_id.to_string());
        if !self.contexts.contains_key(&key) && self.contexts.len() >= MAX_CONTEXTS {
            if let Some(oldest) = self
                .contexts
                .iter()
                .min_by_key(|(_, ctx)| ctx.created_at)
                .map(|(k, _)| k.clone())
            {
                self.contexts.remove(&oldest);
            }
        }
        self.contexts.insert(
            key,
            SearchContext {
                created_at: now,
                candidates,
            },
        );
    }

    pub fn lookup(
        &mut self,
        user_id: &str,
        channel_id: &str,
        index: u64,
        ttl: Duration,
        now: Instant,
    ) -> Result<SearchCandidate, SearchLookupError> {
        let key = (user_id.to_string(), channel_id.to_string());
        let expired = match self.contexts.get(&key) {
            None => return Err(SearchLookupError::NoSearch),
            Some(ctx) => now
                .checked_duration_since(ctx.created_at)
                .map(|age| age > ttl)
                .unwrap_or(false),
        };
        if expired {
            self.contexts.remove(&key);
            return Err(SearchLookupError::Expired);
        }
        let ctx = self.contexts.get(&key).unwrap();
        if ctx.candidates.is_empty() {
            return Err(SearchLookupError::NoSearch);
        }
        let max = ctx.candidates.len();
        let Some(idx) = usize::try_from(index).ok().filter(|i| *i >= 1 && *i <= max) else {
            return Err(SearchLookupError::BadIndex { max });
        };
        Ok(ctx.candidates[idx - 1].clone())
    }

    pub fn remove_channel(&mut self, channel_id: &str) {
        self.contexts.retain(|(_, cid), _| cid != channel_id);
    }

    pub fn len(&self) -> usize {
        self.contexts.len()
    }
}

pub fn candidate_to_dto(
    lang: BotLang,
    index: usize,
    candidate: &SearchCandidate,
) -> MusicSearchResultDto {
    let (license, license_verified) = match candidate.license_kind {
        LicenseKind::Verified => (
            candidate
                .license_label
                .clone()
                .unwrap_or_else(|| t(lang, "label.unknown", &[])),
            true,
        ),
        LicenseKind::RadioUnverified => (t(lang, "label.radio_license", &[]), false),
        LicenseKind::DirectUnverified => (t(lang, "label.direct_license", &[]), false),
    };
    MusicSearchResultDto {
        index,
        provider: candidate.provider_label.to_string(),
        title: candidate.title.clone(),
        artist: candidate.artist.clone(),
        duration_ms: candidate.duration_ms,
        license,
        license_url: candidate.license_url.clone(),
        license_verified,
        // Candidates are only kept after their media URL passed the server URL
        // policy. Real decodability is verified when playback opens the stream.
        playable: true,
        is_radio: candidate.is_radio,
    }
}

pub fn candidates_to_dtos(lang: BotLang, candidates: &[SearchCandidate]) -> Vec<MusicSearchResultDto> {
    candidates
        .iter()
        .enumerate()
        .map(|(i, c)| candidate_to_dto(lang, i + 1, c))
        .collect()
}

// Keep unused-import lint quiet if MusicSourceError isn't referenced directly.
#[allow(dead_code)]
fn _source_error_code(e: &MusicSourceError) -> &'static str {
    e.code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn license_url_allowlist_rejects_nc_nd_and_unknown() {
        assert!(classify_license_url("https://creativecommons.org/publicdomain/zero/1.0/").is_some());
        assert!(classify_license_url("https://creativecommons.org/publicdomain/mark/1.0/").is_some());
        assert!(classify_license_url("https://creativecommons.org/licenses/by/4.0/").is_some());
        assert!(classify_license_url("http://creativecommons.org/licenses/by-sa/3.0/").is_some());
        assert!(classify_license_url("https://creativecommons.org/licenses/by-nc/4.0/").is_none());
        assert!(classify_license_url("https://creativecommons.org/licenses/by-nd/4.0/").is_none());
        assert!(classify_license_url("https://creativecommons.org/licenses/by-nc-sa/4.0/").is_none());
        assert!(classify_license_url("https://creativecommons.org/licenses/by-nc-nd/4.0/").is_none());
        assert!(classify_license_url("https://example.com/license").is_none());
        assert!(classify_license_url("").is_none());
        let (label, url) = classify_license_url("http://creativecommons.org/licenses/by/4.0/").unwrap();
        assert_eq!(label, "CC BY 4.0");
        assert!(url.starts_with("https://creativecommons.org/"));
    }

    #[test]
    fn license_short_name_allowlist() {
        assert_eq!(classify_license_short_name("CC0").as_deref(), Some("CC0 1.0"));
        assert_eq!(classify_license_short_name("Public domain").as_deref(), Some("Public Domain"));
        assert_eq!(classify_license_short_name("CC BY 4.0").as_deref(), Some("CC BY 4.0"));
        assert_eq!(classify_license_short_name("CC BY-SA 3.0").as_deref(), Some("CC BY-SA 3.0"));
        assert!(classify_license_short_name("CC BY-NC 4.0").is_none());
        assert!(classify_license_short_name("CC BY-ND 4.0").is_none());
        assert!(classify_license_short_name("GFDL").is_none());
        assert!(classify_license_short_name("All rights reserved").is_none());
    }

    #[test]
    fn search_store_is_scoped_and_expires() {
        let mut store = SearchStore::default();
        let ttl = Duration::from_millis(100);
        let now = Instant::now();
        let cand = SearchCandidate {
            url: Url::parse("https://example.org/a.mp3").unwrap(),
            title: "A".into(),
            artist: "B".into(),
            duration_ms: None,
            provider_id: PROVIDER_ARCHIVE,
            provider_label: provider_label(PROVIDER_ARCHIVE),
            license_label: Some("CC BY 4.0".into()),
            license_url: None,
            license_kind: LicenseKind::Verified,
            is_radio: false,
        };
        store.store("u1", "c1", vec![cand], ttl, now);
        assert!(store.lookup("u1", "c1", 1, ttl, now).is_ok());
        assert_eq!(
            store.lookup("u2", "c1", 1, ttl, now).unwrap_err(),
            SearchLookupError::NoSearch
        );
        assert_eq!(
            store.lookup("u1", "c2", 1, ttl, now).unwrap_err(),
            SearchLookupError::NoSearch
        );
        assert_eq!(
            store.lookup("u1", "c1", 0, ttl, now).unwrap_err(),
            SearchLookupError::BadIndex { max: 1 }
        );
        assert_eq!(
            store.lookup("u1", "c1", 2, ttl, now).unwrap_err(),
            SearchLookupError::BadIndex { max: 1 }
        );
        let later = now + Duration::from_millis(101);
        assert_eq!(
            store.lookup("u1", "c1", 1, ttl, later).unwrap_err(),
            SearchLookupError::Expired
        );
        assert_eq!(store.len(), 0);
    }
}
