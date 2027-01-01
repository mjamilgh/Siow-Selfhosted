//! Optional online GIF provider adapter (Giphy / Tenor).
//!
//! Security properties:
//! - Credentials are read from server-side `GifOptions` only and never appear in
//!   responses, WebSocket payloads, logs or error messages.
//! - Request URLs are constructed only from fixed provider endpoints and
//!   validated IDs; arbitrary user URLs are never fetched.
//! - Provider responses and media URLs are checked against an allowlist of
//!   provider hosts (or the explicit test-only loopback override), redirects
//! - Provider JSON responses are size/timeout bounded and configuration is
//!   never exposed, and only a GIF the member explicitly selected is streamed
//!   into the existing attachment store in bounded memory (no byte ceiling on
//!   the selected GIF itself).
//! - Every downloaded GIF goes through the same structural validation as
//!   member-uploaded GIFs before an attachment row is created.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use url::Url;

use super::auth::AuthUser;
use super::error::ApiError;
use super::media;
use super::models::{AttachmentDto, GifOptions, GifResultDto, GifSearchResponseDto};
use super::permissions;
use super::util::{new_id, TempFileGuard};
use super::AppState;

const MAX_JSON_BYTES: usize = 512 * 1024;
const MAX_RESULTS: usize = 24;

#[derive(Debug)]
enum GifError {
    Unavailable,
    InvalidResponse,
    RateLimited,
    BadRequest(&'static str),
}

impl GifError {
    fn into_api(self) -> ApiError {
        match self {
            GifError::Unavailable => ApiError::new(
                StatusCode::BAD_GATEWAY,
                "GIF provider is currently unavailable",
            ),
            GifError::InvalidResponse => ApiError::new(
                StatusCode::BAD_GATEWAY,
                "GIF provider returned an invalid response",
            ),
            GifError::RateLimited => ApiError::too_many("GIF provider rate limit reached. Please wait a moment."),
            GifError::BadRequest(msg) => ApiError::bad_request(msg),
        }
    }
}

fn provider_base(_gifs: &GifOptions, provider: &str) -> &'static str {
    // The override is stored in GifOptions for tests; production config never
    // sets it. We still return an owned String-free static by matching both.
    match provider {
        "giphy" => "https://api.giphy.com/v1/gifs",
        "tenor" => "https://tenor.googleapis.com/v2",
        _ => "",
    }
}

fn base_url_for(gifs: &GifOptions, provider: &str) -> String {
    match gifs.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => base.trim_end_matches('/').to_string(),
        None => provider_base(gifs, provider).to_string(),
    }
}

fn http_client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(4))
        .user_agent("Siow/1.0 (GIF provider client)")
        .build()
        .map_err(|_| ApiError::internal("could not initialize GIF provider client"))
}

fn valid_gif_id(id: &str) -> bool {
    let len = id.len();
    (1..=64).contains(&len)
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim_matches(['[', ']']);
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    trimmed
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// Validate a provider-supplied media/preview URL. Only provider-owned HTTPS
/// hosts are accepted in production. A test-only base override allows exactly
/// the configured host/port (and only loopback http when explicitly enabled).
fn validate_media_url(gifs: &GifOptions, provider: &str, raw: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if let Some(base) = gifs.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let base = Url::parse(base).ok()?;
        let base_host = base.host_str()?.to_ascii_lowercase();
        if host != base_host || url.port_or_known_default() != base.port_or_known_default() {
            return None;
        }
        match url.scheme() {
            "https" => return Some(url),
            "http" if is_loopback_host(&host) && gifs.allow_private_network => return Some(url),
            _ => return None,
        }
    }
    if url.scheme() != "https" || url.port().is_some() {
        return None;
    }
    let allowed = match provider {
        "giphy" => host == "giphy.com" || host.ends_with(".giphy.com"),
        "tenor" => host == "tenor.com" || host.ends_with(".tenor.com"),
        _ => false,
    };
    if allowed {
        Some(url)
    } else {
        None
    }
}

/// Read a bounded provider JSON response. Exceeding the bound is reported as
/// an invalid provider response (never as a limit on GIF media itself).
async fn read_limited(mut res: reqwest::Response, limit: usize) -> Result<Vec<u8>, GifError> {
    if let Some(len) = res.content_length() {
        if len as usize > limit {
            return Err(GifError::InvalidResponse);
        }
    }
    let mut out: Vec<u8> = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(chunk)) => {
                if out.len() + chunk.len() > limit {
                    return Err(GifError::InvalidResponse);
                }
                out.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(GifError::Unavailable),
        }
    }
    Ok(out)
}

async fn fetch_json(_client: &reqwest::Client, req: reqwest::RequestBuilder) -> Result<Value, GifError> {
    let res = req.send().await.map_err(|_| GifError::Unavailable)?;
    if res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(GifError::RateLimited);
    }
    if !res.status().is_success() {
        return Err(GifError::Unavailable);
    }
    let bytes = read_limited(res, MAX_JSON_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|_| GifError::InvalidResponse)
}

fn parse_u32(v: &Value) -> Option<u32> {
    match v {
        Value::Number(n) => n.as_u64().and_then(|n| u32::try_from(n).ok()),
        Value::String(s) => s.trim().parse::<u32>().ok(),
        _ => None,
    }
}

fn parse_giphy_item(gifs: &GifOptions, item: &Value) -> Option<GifResultDto> {
    let id = item.get("id")?.as_str()?.trim().to_string();
    if !valid_gif_id(&id) {
        return None;
    }
    let title = item
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(120)
        .collect::<String>();
    let images = item.get("images")?;
    let preview = images
        .get("fixed_width")
        .or_else(|| images.get("downsized"))
        .or_else(|| images.get("original"))?;
    let raw_url = preview.get("url")?.as_str()?;
    let url = validate_media_url(gifs, "giphy", raw_url)?;
    let width = parse_u32(preview.get("width").unwrap_or(&Value::Null)).unwrap_or(0);
    let height = parse_u32(preview.get("height").unwrap_or(&Value::Null)).unwrap_or(0);
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    Some(GifResultDto {
        id,
        title,
        preview_url: url.to_string(),
        width,
        height,
        provider: "giphy".into(),
    })
}

fn parse_tenor_item(gifs: &GifOptions, item: &Value) -> Option<GifResultDto> {
    let id = item.get("id")?.as_str()?.trim().to_string();
    if !valid_gif_id(&id) {
        return None;
    }
    let title = item
        .get("content_description")
        .or_else(|| item.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(120)
        .collect::<String>();
    let formats = item.get("media_formats")?.as_object()?;
    let preview = formats
        .get("tinygif")
        .or_else(|| formats.get("gif"))
        .or_else(|| formats.get("nanogif"))?;
    let raw_url = preview.get("url")?.as_str()?;
    let url = validate_media_url(gifs, "tenor", raw_url)?;
    let dims = preview.get("dims").and_then(Value::as_array);
    let width = dims.and_then(|d| d.first()).and_then(parse_u32).unwrap_or(0);
    let height = dims.and_then(|d| d.get(1)).and_then(parse_u32).unwrap_or(0);
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    Some(GifResultDto {
        id,
        title,
        preview_url: url.to_string(),
        width,
        height,
        provider: "tenor".into(),
    })
}

fn parse_search(gifs: &GifOptions, provider: &str, body: &Value) -> Result<Vec<GifResultDto>, GifError> {
    let items = match provider {
        "giphy" => body
            .get("data")
            .and_then(Value::as_array)
            .ok_or(GifError::InvalidResponse)?,
        "tenor" => body
            .get("results")
            .and_then(Value::as_array)
            .ok_or(GifError::InvalidResponse)?,
        _ => return Ok(Vec::new()),
    };
    let mut out = Vec::new();
    for item in items {
        let parsed = if provider == "giphy" {
            parse_giphy_item(gifs, item)
        } else {
            parse_tenor_item(gifs, item)
        };
        if let Some(dto) = parsed {
            out.push(dto);
            if out.len() >= MAX_RESULTS {
                break;
            }
        }
    }
    Ok(out)
}

fn check_rate(state: &AppState, key: &str, max: usize, secs: u64) -> Result<(), ApiError> {
    if state.rate.check(key, max, Duration::from_secs(secs)) {
        Ok(())
    } else {
        Err(ApiError::too_many("too many GIF requests. Please wait a moment."))
    }
}

pub fn configured_status(state: &AppState) -> (bool, Option<String>) {
    match state.options.gifs.configured_provider() {
        Some(p) => (true, Some(p.to_string())),
        None => (false, None),
    }
}

pub async fn search_gifs(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Json<GifSearchResponseDto>, ApiError> {
    check_rate(&state, &format!("gif_search:{}", auth.user.id), 30, 60)?;
    let gifs = &state.options.gifs;
    let Some(provider) = gifs.configured_provider().map(|s| s.to_string()) else {
        return Ok(Json(GifSearchResponseDto {
            configured: false,
            provider: None,
            results: Vec::new(),
        }));
    };
    let raw_query = params.get("q").map(|s| s.as_str()).unwrap_or("");
    let cleaned: String = raw_query
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let query = cleaned.trim();
    let api_key = gifs.api_key.as_deref().unwrap_or("").trim();
    let client = http_client()?;
    let base = base_url_for(gifs, &provider);
    let body = match provider.as_str() {
        "giphy" => {
            let path = if query.is_empty() { "/trending" } else { "/search" };
            let mut pairs: Vec<(&str, String)> = vec![
                ("api_key", api_key.to_string()),
                ("limit", MAX_RESULTS.to_string()),
                ("rating", "pg-13".into()),
            ];
            if !query.is_empty() {
                pairs.push(("q", query.to_string()));
                pairs.push(("lang", "en".into()));
            }
            fetch_json(&client, client.get(format!("{base}{path}")).query(&pairs))
                .await
                .map_err(GifError::into_api)?
        }
        "tenor" => {
            let path = if query.is_empty() { "/featured" } else { "/search" };
            let mut pairs: Vec<(&str, String)> = vec![
                ("key", api_key.to_string()),
                ("limit", MAX_RESULTS.to_string()),
                ("media_filter", "tinygif,gif".into()),
                ("contentfilter", "high".into()),
            ];
            if !query.is_empty() {
                pairs.push(("q", query.to_string()));
            }
            fetch_json(&client, client.get(format!("{base}{path}")).query(&pairs))
                .await
                .map_err(GifError::into_api)?
        }
        _ => Value::Null,
    };
    let results = parse_search(gifs, &provider, &body).map_err(GifError::into_api)?;
    Ok(Json(GifSearchResponseDto {
        configured: true,
        provider: Some(provider),
        results,
    }))
}

async fn provider_media_url(
    client: &reqwest::Client,
    gifs: &GifOptions,
    provider: &str,
    id: &str,
) -> Result<String, GifError> {
    let api_key = gifs.api_key.as_deref().unwrap_or("").trim();
    let base = base_url_for(gifs, provider);
    let body = if provider == "giphy" {
        fetch_json(
            client,
            client
                .get(format!("{base}/gifs/{id}"))
                .query(&[("api_key", api_key)]),
        )
        .await?
    } else {
        fetch_json(
            client,
            client.get(format!("{base}/posts")).query(&[
                ("key", api_key),
                ("ids", id),
                ("media_filter", "gif"),
            ]),
        )
        .await?
    };
    let raw = if provider == "giphy" {
        let data = body.get("data").ok_or(GifError::InvalidResponse)?;
        if data.get("id").and_then(Value::as_str) != Some(id) {
            return Err(GifError::InvalidResponse);
        }
        data.get("images")
            .and_then(|i| i.get("original"))
            .and_then(|o| o.get("url"))
            .and_then(Value::as_str)
            .ok_or(GifError::InvalidResponse)?
            .to_string()
    } else {
        let result = body
            .get("results")
            .and_then(Value::as_array)
            .and_then(|r| r.first())
            .ok_or(GifError::InvalidResponse)?;
        if result.get("id").and_then(Value::as_str) != Some(id) {
            return Err(GifError::InvalidResponse);
        }
        result
            .get("media_formats")
            .and_then(|m| m.get("gif"))
            .and_then(|g| g.get("url"))
            .and_then(Value::as_str)
            .ok_or(GifError::InvalidResponse)?
            .to_string()
    };
    let url = validate_media_url(gifs, provider, &raw).ok_or(GifError::BadRequest(
        "GIF provider returned an unsafe media URL",
    ))?;
    Ok(url.to_string())
}

fn can_upload(state: &AppState, user: &super::models::UserRow) -> Result<bool, ApiError> {
    let access = permissions::access_for(&state.db, user)?;
    if access.is_owner {
        return Ok(true);
    }
    for c in state.db.list_channels()? {
        if c.kind == "text"
            && permissions::channel_allowed(&state.db, user, &c.id, permissions::CH_SEND)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Debug, Deserialize)]
pub struct IngestRequest {
    pub id: String,
}

pub async fn ingest_gif(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<IngestRequest>,
) -> Result<Json<AttachmentDto>, ApiError> {
    let gifs = &state.options.gifs;
    let Some(provider) = gifs.configured_provider().map(|s| s.to_string()) else {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "online GIF provider is not configured; you can still upload GIF files",
        ));
    };
    if !can_upload(&state, &auth.user)? {
        return Err(ApiError::forbidden(
            "you do not have permission to upload files in any channel",
        ));
    }
    check_rate(&state, &format!("gif_ingest:{}", auth.user.id), 20, 60)?;
    let id = req.id.trim();
    if !valid_gif_id(id) {
        return Err(ApiError::bad_request("invalid GIF id"));
    }
    let client = http_client()?;
    let media_url = provider_media_url(&client, gifs, &provider, id)
        .await
        .map_err(GifError::into_api)?;
    // Re-validate immediately before the actual server-side fetch.
    if validate_media_url(gifs, &provider, &media_url).is_none() {
        return Err(ApiError::bad_request("unsafe GIF media URL"));
    }
    // Stream provider media straight to a temporary file in bounded memory;
    // selected GIFs have no application-level byte ceiling, only structural
    // validation (dimensions, frames, pixels, duration, integrity).
    let mut res = client
        .get(&media_url)
        .send()
        .await
        .map_err(|_| GifError::Unavailable.into_api())?;
    if res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(GifError::RateLimited.into_api());
    }
    if !res.status().is_success() {
        return Err(GifError::Unavailable.into_api());
    }
    let temp_path = state
        .files_dir
        .join(format!(".gif-ingest-{}.tmp", new_id()));
    // Declared before the handle so cancellation closes it before cleanup.
    let mut cleanup = TempFileGuard::new(temp_path.clone());
    let mut file = tokio::fs::File::create(&temp_path).await.map_err(|e| {
        tracing::error!("could not create GIF temp file: {e}");
        ApiError::internal("could not store GIF file")
    })?;
    let mut size: u64 = 0;
    loop {
        match res.chunk().await {
            Ok(Some(chunk)) => {
                if let Err(e) = file.write_all(&chunk).await {
                    tracing::error!("could not write selected GIF: {e}");
                    drop(file);
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    return Err(ApiError::internal("could not store GIF file"));
                }
                size = size.saturating_add(chunk.len() as u64);
            }
            Ok(None) => break,
            Err(_) => {
                drop(file);
                let _ = tokio::fs::remove_file(&temp_path).await;
                return Err(GifError::Unavailable.into_api());
            }
        }
    }
    if let Err(e) = file.flush().await {
        tracing::error!("could not flush selected GIF: {e}");
        drop(file);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(ApiError::internal("could not store GIF file"));
    }
    drop(file);

    let validate_path = temp_path.clone();
    match tokio::task::spawn_blocking(move || media::validate_gif_file(&validate_path)).await {
        Ok(Ok(_info)) => {}
        Ok(Err(e)) => {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(ApiError::bad_request(e.to_string()));
        }
        Err(_) => {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(ApiError::internal("could not verify GIF file"));
        }
    }

    let internal = format!("{}.gif", new_id());
    let disk_path = state.files_dir.join(&internal);
    if let Err(e) = tokio::fs::rename(&temp_path, &disk_path).await {
        tracing::error!("could not store selected GIF: {e}");
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(ApiError::internal("could not store GIF file"));
    }
    cleanup.disarm();
    let original_name = format!("{id}.gif");
    match state
        .db
        .create_attachment(&auth.user.id, &original_name, &internal, "image/gif", size as i64)
    {
        Ok(row) => Ok(Json(row.dto())),
        Err(e) => {
            let _ = tokio::fs::remove_file(&disk_path).await;
            Err(ApiError::from(e))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_opts(base: &str) -> GifOptions {
        GifOptions {
            provider: Some("giphy".into()),
            api_key: Some("secret-key".into()),
            base_url: Some(base.into()),
            allow_private_network: true,
        }
    }

    #[test]
    fn media_url_allowlist_rejects_arbitrary_hosts_and_http() {
        let prod = GifOptions {
            provider: Some("giphy".into()),
            api_key: Some("k".into()),
            base_url: None,
            allow_private_network: false,
        };
        assert!(validate_media_url(&prod, "giphy", "https://media.giphy.com/media/x/a.gif").is_some());
        assert!(validate_media_url(&prod, "giphy", "http://media.giphy.com/media/x/a.gif").is_none());
        assert!(validate_media_url(&prod, "giphy", "https://evil.example/a.gif").is_none());
        assert!(validate_media_url(&prod, "giphy", "https://media.giphy.com.evil.example/a.gif").is_none());
        assert!(validate_media_url(&prod, "giphy", "https://user:pass@media.giphy.com/a.gif").is_none());
        assert!(validate_media_url(&prod, "tenor", "https://media.tenor.com/abc.gif").is_some());

        let local = test_opts("http://127.0.0.1:9999");
        assert!(validate_media_url(&local, "giphy", "http://127.0.0.1:9999/a.gif").is_some());
        assert!(validate_media_url(&local, "giphy", "http://127.0.0.1:9998/a.gif").is_none());
        assert!(validate_media_url(&local, "giphy", "http://169.254.169.254/latest").is_none());
    }

    #[test]
    fn gif_ids_are_strictly_validated() {
        assert!(valid_gif_id("abc123_-"));
        assert!(!valid_gif_id(""));
        assert!(!valid_gif_id("https://evil.example/x.gif"));
        assert!(!valid_gif_id("../x"));
        assert!(!valid_gif_id(&"a".repeat(65)));
    }

    #[test]
    fn parses_and_filters_search_results() {
        let gifs = GifOptions {
            provider: Some("giphy".into()),
            api_key: Some("k".into()),
            base_url: None,
            allow_private_network: false,
        };
        let body = serde_json::json!({
            "data": [
                {
                    "id": "good1",
                    "title": "Hello",
                    "images": {
                        "fixed_width": {
                            "url": "https://media.giphy.com/media/good1/200w.gif",
                            "width": "200",
                            "height": "150"
                        }
                    }
                },
                {
                    "id": "badhost",
                    "title": "Bad",
                    "images": {
                        "fixed_width": {
                            "url": "https://evil.example/x.gif",
                            "width": "200",
                            "height": "150"
                        }
                    }
                }
            ]
        });
        let out = parse_search(&gifs, "giphy", &body).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "good1");
        assert_eq!(out[0].provider, "giphy");
    }
}
