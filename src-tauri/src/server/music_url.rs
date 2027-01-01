//! URL validation, SSRF protection and safe fetching for music sources.
//!
//! Security properties:
//! - HTTPS only by default; plain `http://` is accepted only for hostnames the
//!   server owner explicitly allowlisted (and never as a redirect downgrade
//!   from HTTPS).
//! - URLs with credentials, non-HTTP(S) schemes, internal hostnames, or IP
//!   literals in loopback/private/link-local/multicast/reserved ranges are
//!   rejected before any network I/O.
//! - Hostnames are resolved through [`SafeResolver`], which validates every
//!   resolved address and returns only validated addresses to the connector
//!   (preventing DNS rebinding between validation and connect).
//! - Every redirect target is re-validated with the same rules, redirects are
//!   bounded, downgrades from HTTPS to HTTP are refused, and redirect errors
//!   never echo the URL.
//! - Requests carry a fixed header set (no user supplied headers/cookies/auth),
//!   ignore proxy environment variables, cap finite-track sizes and reject
//!   unsupported content types.
//! - Error messages and logs never contain the full URL.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_TYPE, USER_AGENT};
use reqwest::redirect::Policy;
use reqwest::Url;

use super::models::MusicOptions;

pub const MAX_URL_LEN: usize = 2048;
pub const MAX_REDIRECTS: usize = 5;
/// Hard cap for finite (known Content-Length) audio files. Live streams have no
/// total byte cap by design, but their buffers are bounded by the audio pipeline.
pub const MAX_FINITE_TRACK_BYTES: u64 = 256 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(12);

/// Supported media content types for direct audio files and radio streams.
pub const SUPPORTED_CONTENT_TYPES: &[&str] = &[
    "audio/mpeg",
    "audio/mp3",
    "audio/mpga",
    "audio/aac",
    "audio/aacp",
    "audio/x-aac",
    "audio/adts",
    "audio/ogg",
    "application/ogg",
    "audio/opus",
    "audio/vorbis",
    "audio/flac",
    "audio/x-flac",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/vnd.wave",
    "audio/mp4",
    "audio/x-m4a",
    "audio/m4a",
    "application/octet-stream",
];

/// Structured source error. Messages never include the URL or resolved address.
#[derive(Debug, Clone)]
pub struct MusicSourceError {
    pub code: &'static str,
    pub message: String,
}

impl MusicSourceError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn err(code: &'static str, message: &str) -> MusicSourceError {
    MusicSourceError::new(code, message)
}

// ----------------------------------------------------------------- IP checks

/// Returns true for addresses that must never be contacted for user-supplied
/// audio URLs: loopback, private, link-local, CGNAT, multicast, documentation,
/// benchmarking, unspecified, broadcast and other reserved ranges, including
/// IPv4-mapped/compatible/NAT64/6to4/Teredo forms that embed such addresses.
pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => is_forbidden_v6(v6),
    }
}

fn is_forbidden_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    // 0.0.0.0/8 "this network"
    if a == 0 {
        return true;
    }
    // 10.0.0.0/8 private
    if a == 10 {
        return true;
    }
    // 100.64.0.0/10 carrier-grade NAT
    if a == 100 && (64..=127).contains(&b) {
        return true;
    }
    // 127.0.0.0/8 loopback
    if a == 127 {
        return true;
    }
    // 169.254.0.0/16 link-local (cloud metadata etc.)
    if a == 169 && b == 254 {
        return true;
    }
    // 172.16.0.0/12 private
    if a == 172 && (16..=31).contains(&b) {
        return true;
    }
    // 192.0.0.0/24 IETF protocol assignments, 192.0.2.0/24 documentation
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return true;
    }
    // 192.31.196.0/24 AS112, 192.52.193.0/24 AMT, 192.88.99.0/24 6to4 relay
    if a == 192 && b == 31 && c == 196 {
        return true;
    }
    if a == 192 && b == 52 && c == 193 {
        return true;
    }
    if a == 192 && b == 88 && c == 99 {
        return true;
    }
    // 192.168.0.0/16 private
    if a == 192 && b == 168 {
        return true;
    }
    // 192.175.48.0/24 direct delegation AS112
    if a == 192 && b == 175 && c == 48 {
        return true;
    }
    // 198.18.0.0/15 benchmarking
    if a == 198 && (b == 18 || b == 19) {
        return true;
    }
    // 198.51.100.0/24 documentation
    if a == 198 && b == 51 && c == 100 {
        return true;
    }
    // 203.0.113.0/24 documentation
    if a == 203 && b == 0 && c == 113 {
        return true;
    }
    // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255 broadcast
    if a >= 224 {
        return true;
    }
    false
}

fn is_forbidden_v6(ip: Ipv6Addr) -> bool {
    let seg = ip.segments();
    if ip.is_unspecified() || ip.is_loopback() {
        return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_v4(v4);
    }
    // Deprecated IPv4-compatible ::a.b.c.d
    if seg[0] == 0 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0 {
        let v4 = Ipv4Addr::new(
            (seg[6] >> 8) as u8,
            seg[6] as u8,
            (seg[7] >> 8) as u8,
            seg[7] as u8,
        );
        if is_forbidden_v4(v4) {
            return true;
        }
    }
    // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address
    if seg[0] == 0x0064
        && seg[1] == 0xff9b
        && seg[2] == 0
        && seg[3] == 0
        && seg[4] == 0
        && seg[5] == 0
    {
        return true;
    }
    // 6to4 2002::/16 embeds IPv4 and can bypass naive filters
    if seg[0] == 0x2002 {
        return true;
    }
    // Unique local fc00::/7
    if (seg[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if (seg[0] & 0xffc0) == 0xfe80 || (seg[0] & 0xffc0) == 0xfec0 {
        return true;
    }
    // Multicast ff00::/8
    if (seg[0] & 0xff00) == 0xff00 {
        return true;
    }
    // Only global unicast 2000::/3 is allowed beyond this point.
    if (seg[0] & 0xe000) != 0x2000 {
        return true;
    }
    if seg[0] == 0x2001 {
        // 2001::/23 IETF protocol assignments (includes Teredo 2001::/32)
        if seg[1] < 0x0200 {
            return true;
        }
        // 2001:db8::/32 documentation
        if seg[1] == 0x0db8 {
            return true;
        }
    }
    // 3fff::/20 documentation (RFC 9637)
    if seg[0] == 0x3fff && (seg[1] & 0xf000) == 0 {
        return true;
    }
    false
}

// ------------------------------------------------------------ URL validation

fn normalize_host_entry(entry: &str) -> String {
    let trimmed = entry.trim().to_ascii_lowercase();
    let trimmed = trimmed.trim_start_matches('[').trim_end_matches(']');
    trimmed.trim_end_matches('.').to_string()
}

fn host_http_allowed(host: &str, opts: &MusicOptions) -> bool {
    let host = normalize_host_entry(host);
    opts.allow_http_hosts
        .iter()
        .any(|h| normalize_host_entry(h) == host)
}

fn blocked_hostname_suffix(host: &str) -> bool {
    const BLOCKED: &[&str] = &[
        "localhost",
        "local",
        "internal",
        "home.arpa",
        "lan",
        "intranet",
        "corp",
        "localdomain",
        "arpa",
    ];
    for suffix in BLOCKED {
        if host == *suffix || host.ends_with(&format!(".{suffix}")) {
            return true;
        }
    }
    false
}

fn validate_domain(host: &str, opts: &MusicOptions) -> Result<String, MusicSourceError> {
    if host.len() > 253 {
        return Err(err("invalid_url", "the audio URL hostname is too long"));
    }
    let test_localhost = opts.test_hooks.allow_private_network && host == "localhost";
    if blocked_hostname_suffix(host) && !test_localhost {
        return Err(err(
            "blocked_host",
            "the audio URL points to a local or internal hostname",
        ));
    }
    if !host.contains('.') && !test_localhost {
        return Err(err(
            "blocked_host",
            "the audio URL must use a public fully-qualified hostname",
        ));
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(err("invalid_url", "the audio URL hostname is malformed"));
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(err("invalid_url", "the audio URL hostname is malformed"));
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(err("invalid_url", "the audio URL hostname is malformed"));
        }
    }
    Ok(host.to_string())
}

/// Validates a single URL under the fetch policy and returns the parsed URL.
pub fn validate_music_url(raw: &str, opts: &MusicOptions) -> Result<Url, MusicSourceError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(err("invalid_url", "an audio URL is required"));
    }
    if raw.len() > MAX_URL_LEN {
        return Err(err("invalid_url", "the audio URL is too long"));
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(err("invalid_url", "the audio URL contains invalid characters"));
    }
    let url = Url::parse(raw).map_err(|_| err("invalid_url", "the audio URL is not valid"))?;
    validate_url_parts(&url, opts)?;
    Ok(url)
}

fn validate_url_parts(url: &Url, opts: &MusicOptions) -> Result<(), MusicSourceError> {
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(err(
            "unsupported_scheme",
            "only https audio URLs are supported",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(err(
            "invalid_url",
            "audio URLs must not contain credentials",
        ));
    }
    if let Some(port) = url.port() {
        if port == 0 {
            return Err(err("invalid_url", "the audio URL contains an invalid port"));
        }
    }
    let host = url
        .host()
        .ok_or_else(|| err("invalid_url", "the audio URL must include a hostname"))?;
    let host_display = match &host {
        url::Host::Domain(d) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            if scheme == "http" && d == "localhost" && opts.test_hooks.allow_private_network {
                d
            } else {
                validate_domain(&d, opts)?
            }
        }
        url::Host::Ipv4(v4) => {
            let ip = IpAddr::V4(*v4);
            if is_forbidden_ip(ip) && !opts.test_hooks.allow_private_network {
                return Err(err(
                    "blocked_address",
                    "the audio URL points to a private or reserved address",
                ));
            }
            v4.to_string()
        }
        url::Host::Ipv6(v6) => {
            let ip = IpAddr::V6(*v6);
            if is_forbidden_ip(ip) && !opts.test_hooks.allow_private_network {
                return Err(err(
                    "blocked_address",
                    "the audio URL points to a private or reserved address",
                ));
            }
            v6.to_string()
        }
    };
    if scheme == "http" && !host_http_allowed(&host_display, opts) {
        return Err(err(
            "insecure_scheme",
            "only https audio URLs are allowed",
        ));
    }
    Ok(())
}

/// Validates a redirect hop from `prev` to `next`. HTTPS-to-HTTP downgrades
/// are always refused, even if the target host is in the HTTP allowlist.
pub fn validate_redirect_target(
    prev: &Url,
    next: &Url,
    opts: &MusicOptions,
) -> Result<(), MusicSourceError> {
    if prev.scheme() == "https" && next.scheme() == "http" {
        return Err(err(
            "insecure_redirect",
            "the audio source attempted to redirect from https to http",
        ));
    }
    if next.scheme() != "https" && next.scheme() != "http" {
        return Err(err(
            "unsupported_scheme",
            "the audio source redirected to an unsupported scheme",
        ));
    }
    validate_url_parts(next, opts)
}

// ------------------------------------------------------------ DNS resolution

struct SafeResolver {
    allow_private: bool,
    overrides: HashMap<String, Vec<IpAddr>>,
}

impl Resolve for SafeResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_ascii_lowercase();
        let host = host.trim_end_matches('.').to_string();
        let allow_private = self.allow_private;
        let overridden = self.overrides.get(&host).cloned();
        Box::pin(async move {
            let ips: Vec<IpAddr> = match overridden {
                Some(list) => list,
                None => {
                    let resolved = tokio::net::lookup_host((host.as_str(), 0))
                        .await
                        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { Box::new(e) })?;
                    resolved.map(|sa| sa.ip()).collect()
                }
            };
            if ips.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "audio source host did not resolve",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            if !allow_private {
                for ip in &ips {
                    if is_forbidden_ip(*ip) {
                        // Fail the entire resolution if any returned address is
                        // non-public: an attacker-controlled DNS answer must not
                        // be able to mix a public and a private address.
                        return Err(Box::new(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "audio source host resolved to a blocked address",
                        )) as Box<dyn std::error::Error + Send + Sync>);
                    }
                }
            }
            let out: Vec<SocketAddr> = ips.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect();
            Ok(Box::new(out.into_iter()) as Addrs)
        })
    }
}

// ------------------------------------------------------------------- client

fn redirect_policy(opts: &MusicOptions) -> Policy {
    let opts = opts.clone();
    Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        let Some(prev) = attempt.previous().last() else {
            return attempt.error("invalid redirect");
        };
        match validate_redirect_target(prev, attempt.url(), &opts) {
            Ok(()) => attempt.follow(),
            Err(e) => attempt.error(e.message),
        }
    })
}

/// Builds the hardened HTTP client used for every music source request. No
/// cookies, proxies or connection reuse across requests are enabled.
pub fn build_music_client(opts: &MusicOptions) -> Result<reqwest::Client, MusicSourceError> {
    let mut overrides = HashMap::new();
    for (host, ips) in &opts.test_hooks.resolver_overrides {
        overrides.insert(host.to_ascii_lowercase(), ips.clone());
    }
    let resolver = Arc::new(SafeResolver {
        allow_private: opts.test_hooks.allow_private_network,
        overrides,
    });
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static("SiowMusic/1.0"));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static(
            "audio/mpeg, audio/aac, audio/ogg, audio/opus, audio/flac, audio/wav, audio/mp4, application/ogg;q=0.9, */*;q=0.1",
        ),
    );
    headers.insert("icy-metadata", HeaderValue::from_static("1"));
    let read_timeout = opts
        .test_hooks
        .read_timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_READ_TIMEOUT);
    reqwest::Client::builder()
        .dns_resolver(resolver)
        .redirect(redirect_policy(opts))
        .no_proxy()
        .default_headers(headers)
        .pool_max_idle_per_host(0)
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(read_timeout)
        .build()
        .map_err(|_| err("client_error", "could not initialize the audio source client"))
}

pub fn effective_read_timeout(opts: &MusicOptions) -> Duration {
    opts.test_hooks
        .read_timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_READ_TIMEOUT)
}

// --------------------------------------------------------------- open stream

pub struct OpenedStream {
    pub response: reqwest::Response,
    pub is_live: bool,
    pub content_length: Option<u64>,
    pub icy_metaint: Option<usize>,
    pub mime: String,
    pub has_icy: bool,
}

pub fn supported_content_type(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    SUPPORTED_CONTENT_TYPES.contains(&base.as_str())
}

fn map_reqwest_error(e: &reqwest::Error) -> MusicSourceError {
    if e.is_redirect() {
        err(
            "redirect_blocked",
            "the audio source tried to redirect to a blocked or invalid address",
        )
    } else if e.is_timeout() {
        err("timeout", "the audio source timed out")
    } else if e.is_connect() {
        err("connect_failed", "could not connect to the audio source")
    } else {
        err("fetch_failed", "could not open the audio source")
    }
}

/// Opens the remote audio source and validates status, content type and size
/// classification. DNS and redirect validation happen inside the hardened
/// client built by [`build_music_client`].
pub async fn open_music_stream(
    client: &reqwest::Client,
    url: Url,
) -> Result<OpenedStream, MusicSourceError> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| map_reqwest_error(&e))?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(err("not_found", "the audio source was not found"));
    }
    if !status.is_success() {
        return Err(MusicSourceError::new(
            "http_error",
            format!("the audio source returned HTTP {}", status.as_u16()),
        ));
    }
    let headers = response.headers();
    let raw_type = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mime = raw_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !supported_content_type(&mime) {
        return Err(err(
            "unsupported_content_type",
            "the audio source returned an unsupported content type",
        ));
    }
    let content_length = headers
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let icy_metaint = headers
        .get("icy-metaint")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|n| (16..=1_048_576).contains(n));
    let is_live = icy_metaint.is_some() || content_length.is_none();
    if !is_live {
        let len = content_length.unwrap_or(0);
        if len == 0 {
            return Err(err("empty_source", "the audio source is empty"));
        }
        if len > MAX_FINITE_TRACK_BYTES {
            return Err(err(
                "source_too_large",
                "the audio file exceeds the maximum allowed size",
            ));
        }
    }
    Ok(OpenedStream {
        response,
        is_live,
        content_length,
        icy_metaint,
        mime,
        has_icy: icy_metaint.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> MusicOptions {
        MusicOptions::default()
    }

    fn opts_http(hosts: &[&str]) -> MusicOptions {
        MusicOptions {
            allow_http_hosts: hosts.iter().map(|s| s.to_string()).collect(),
            ..MusicOptions::default()
        }
    }

    #[test]
    fn blocks_private_and_reserved_ipv4() {
        for raw in [
            "0.0.0.0",
            "10.1.2.3",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "127.10.20.30",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.2.10",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.7",
            "203.0.113.9",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_forbidden_ip(ip), "{raw} should be blocked");
        }
        for raw in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "151.101.1.69", "172.15.0.1", "172.32.0.1"] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_forbidden_ip(ip), "{raw} should be allowed");
        }
    }

    #[test]
    fn blocks_private_and_reserved_ipv6() {
        for raw in [
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::1",
            "2001:db8::1",
            "2001::1",
            "2002:7f00:1::1",
            "64:ff9b::7f00:1",
            "3fff::1",
            "fec0::1",
        ] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_forbidden_ip(ip), "{raw} should be blocked");
        }
        for raw in ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001::1"] {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_forbidden_ip(ip), "{raw} should be allowed");
        }
    }

    #[test]
    fn url_accepts_public_https() {
        let u = validate_music_url("https://stream.example.com:8443/radio.mp3?token=abc", &opts()).unwrap();
        assert_eq!(u.host_str(), Some("stream.example.com"));
        let u = validate_music_url("https://93.184.216.34/track.flac", &opts()).unwrap();
        assert_eq!(u.scheme(), "https");
    }

    #[test]
    fn url_rejects_http_by_default_and_non_https_schemes() {
        for raw in [
            "http://stream.example.com/radio.mp3",
            "ftp://example.com/a.mp3",
            "file:///etc/passwd",
            "data:audio/wav;base64,AAAA",
            "javascript:alert(1)",
            "rtsp://example.com/live",
        ] {
            assert!(validate_music_url(raw, &opts()).is_err(), "{raw} should be rejected");
        }
    }

    #[test]
    fn url_rejects_local_internal_and_private_targets() {
        for raw in [
            "https://localhost/a.mp3",
            "https://foo.localhost/a.mp3",
            "https://service.local/a.mp3",
            "https://printer.lan/a.mp3",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://intranet/a.mp3",
            "https://127.0.0.1/a.mp3",
            "https://[::1]/a.mp3",
            "https://10.0.0.5/a.mp3",
            "https://169.254.169.254/latest/meta-data/",
            "https://192.168.0.10/a.mp3",
            "https://[fe80::1]/a.mp3",
            "https://[::ffff:127.0.0.1]/a.mp3",
            "https://user:pass@example.com/a.mp3",
            "https://example.com:0/a.mp3",
            "https://example.com/a b.mp3",
            "not a url",
            "",
        ] {
            assert!(validate_music_url(raw, &opts()).is_err(), "{raw} should be rejected");
        }
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN + 10));
        assert!(validate_music_url(&long, &opts()).is_err());
    }

    #[test]
    fn http_exception_is_per_host_only() {
        let o = opts_http(&["Radio.Example.com", "plain.example.org"]);
        assert!(validate_music_url("http://radio.example.com/live", &o).is_ok());
        assert!(validate_music_url("http://plain.example.org:8000/live", &o).is_ok());
        assert!(validate_music_url("http://other.example.com/live", &o).is_err());
        // Private addresses stay blocked even for allowlisted hosts.
        assert!(validate_music_url("http://127.0.0.1/live", &o).is_err());
        let o2 = opts_http(&["127.0.0.1"]);
        assert!(validate_music_url("http://127.0.0.1:8000/live", &o2).is_err());
        // HTTPS to an allowlisted host is fine.
        assert!(validate_music_url("https://radio.example.com/live", &o).is_ok());
    }

    #[test]
    fn https_to_http_redirect_is_rejected() {
        let prev = Url::parse("https://radio.example.com/live").unwrap();
        let next = Url::parse("http://radio.example.com/live").unwrap();
        let o = opts_http(&["radio.example.com"]);
        let e = validate_redirect_target(&prev, &next, &o).unwrap_err();
        assert_eq!(e.code, "insecure_redirect");
        // HTTP -> HTTPS upgrade is fine.
        assert!(validate_redirect_target(
            &Url::parse("http://radio.example.com/live").unwrap(),
            &Url::parse("https://cdn.example.com/live").unwrap(),
            &o
        )
        .is_ok());
        // HTTPS -> private HTTPS is rejected.
        let e = validate_redirect_target(
            &prev,
            &Url::parse("https://169.254.169.254/latest/meta-data/").unwrap(),
            &o,
        )
        .unwrap_err();
        assert_eq!(e.code, "blocked_address");
        // Redirect to another scheme is rejected.
        let e = validate_redirect_target(&prev, &Url::parse("file:///etc/passwd").unwrap(), &o).unwrap_err();
        assert_eq!(e.code, "unsupported_scheme");
        // Redirect from https to an allowlisted http host is still a downgrade.
        let e = validate_redirect_target(&prev, &Url::parse("http://plain.example.org/x").unwrap(), &o).unwrap_err();
        assert_eq!(e.code, "insecure_redirect");
    }

    #[test]
    fn http_redirect_target_requires_allowlist() {
        let prev = Url::parse("http://radio.example.com/live").unwrap();
        let o = opts_http(&["radio.example.com"]);
        let next = Url::parse("http://cdn.example.com/live").unwrap();
        let e = validate_redirect_target(&prev, &next, &o).unwrap_err();
        assert_eq!(e.code, "insecure_scheme");
    }

    #[test]
    fn content_type_allowlist() {
        assert!(supported_content_type("audio/mpeg"));
        assert!(supported_content_type("Audio/OGG; charset=utf-8"));
        assert!(supported_content_type("application/ogg"));
        assert!(supported_content_type("audio/aacp"));
        assert!(!supported_content_type("text/html"));
        assert!(!supported_content_type("application/json"));
        assert!(!supported_content_type("image/png"));
        assert!(!supported_content_type("video/mp4"));
        assert!(!supported_content_type(""));
    }

    #[tokio::test]
    async fn resolver_blocks_hostnames_resolving_to_internal_addresses() {
        let resolver = SafeResolver {
            allow_private: false,
            overrides: HashMap::from([
                ("rebind.example".to_string(), vec!["127.0.0.1".parse().unwrap()]),
                (
                    "mixed.example".to_string(),
                    vec![
                        "93.184.216.34".parse().unwrap(),
                        "10.0.0.4".parse().unwrap(),
                    ],
                ),
                ("public.example".to_string(), vec!["93.184.216.34".parse().unwrap()]),
            ]),
        };
        use std::str::FromStr;
        let name = |h: &str| -> Name { Name::from_str(h).expect("valid dns name") };
        assert!(resolver.resolve(name("rebind.example")).await.is_err());
        assert!(resolver.resolve(name("mixed.example")).await.is_err());
        let addrs: Vec<SocketAddr> = resolver
            .resolve(name("public.example"))
            .await
            .unwrap()
            .collect();
        assert_eq!(addrs, vec!["93.184.216.34:0".parse::<SocketAddr>().unwrap()]);
    }
}
