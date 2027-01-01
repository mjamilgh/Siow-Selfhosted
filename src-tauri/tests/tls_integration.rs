//! HTTPS / WSS transport-security integration tests for the embedded server.
//!
//! These tests start a real server on 127.0.0.1:0 with generated X.509
//! certificates and talk to it over real TLS, HTTPS and WSS connections.
//! They cover certificate validation (trust, expiry, validity window, SAN
//! hostname/IP matching, key matching), TLS protocol versions, WSS auth +
//! heartbeat + voice signaling, HTTPS auth/session restore, uploads/downloads,
//! certificate hot-reload/rollback and the loopback-only plaintext policy.
#![cfg(feature = "host-edition")]

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, ServerOptions};
use siow_lib::server::{start_server, ServerError, ServerHandle};
use tempfile::TempDir;
use time::{Duration as TimeDuration, OffsetDateTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{client_async, WebSocketStream};
use tokio_util::sync::CancellationToken;

const OWNER_USER: &str = "owner";
const OWNER_PASS: &str = "owner-password-123";

type WssStream = tokio_rustls::client::TlsStream<TcpStream>;
type Wss = WebSocketStream<WssStream>;

// ============================================================================
// Certificate helpers (rcgen, test-only)
// ============================================================================

fn now() -> OffsetDateTime {
    OffsetDateTime::now_utc()
}

fn leaf_params(sans: &[&str], not_before: OffsetDateTime, not_after: OffsetDateTime) -> CertificateParams {
    let mut params =
        CertificateParams::new(sans.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap();
    params
        .distinguished_name
        .push(DnType::CommonName, sans.first().copied().unwrap_or("siow-test"));
    params.not_before = not_before;
    params.not_after = not_after;
    params.use_authority_key_identifier_extension = true;
    params.key_usages.push(KeyUsagePurpose::DigitalSignature);
    params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ServerAuth);
    params
}

/// Returns `(cert_pem, key_pem)` for a self-signed server certificate.
fn self_signed(sans: &[&str], not_before: OffsetDateTime, not_after: OffsetDateTime) -> (String, String) {
    let params = leaf_params(sans, not_before, not_after);
    let key = KeyPair::generate().unwrap();
    let cert = params.self_signed(&key).unwrap();
    (cert.pem(), key.serialize_pem())
}

/// Returns `(ca_pem, leaf_plus_ca_chain_pem, leaf_key_pem)` signed by a test root CA.
fn ca_and_leaf(sans: &[&str]) -> (String, String, String) {
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Siow Test Root CA");
    ca_params.not_before = now() - TimeDuration::hours(48);
    ca_params.not_after = now() + TimeDuration::hours(24 * 365);
    ca_params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
    ];
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let ca_pem = ca_cert.pem();
    let issuer = Issuer::new(ca_params, ca_key);

    let params = leaf_params(sans, now() - TimeDuration::hours(24), now() + TimeDuration::hours(24 * 90));
    let leaf_key = KeyPair::generate().unwrap();
    let leaf_cert = params.signed_by(&leaf_key, &issuer).unwrap();
    let chain = format!("{}{}", leaf_cert.pem(), ca_pem);
    (ca_pem, chain, leaf_key.serialize_pem())
}

fn write_pem(cert_path: &Path, key_path: &Path, cert_pem: &str, key_pem: &str) {
    std::fs::write(cert_path, cert_pem).unwrap();
    std::fs::write(key_path, key_pem).unwrap();
    restrict_key(key_path);
}

#[cfg(unix)]
fn restrict_key(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

#[cfg(not(unix))]
fn restrict_key(_path: &Path) {}

// ============================================================================
// Server + client helpers
// ============================================================================

fn base_options(data_dir: PathBuf) -> ServerOptions {
    ServerOptions {
        data_dir,
        bind_addr: "127.0.0.1".into(),
        port: 0,
        server_name: "TLS Siow".into(),
        public_endpoint: None,
        max_users: 5,
        max_upload_bytes: 64 * 1024,
        tls_cert: None,
        tls_key: None,
        bootstrap_owner: Some(BootstrapOwner {
            username: OWNER_USER.into(),
            display_name: "Owner".into(),
            password: OWNER_PASS.into(),
        }),
        music: Default::default(),
        gifs: Default::default(),
        profile: Default::default(),
    }
}

struct TlsFixture {
    dir: TempDir,
    cert_path: PathBuf,
    key_path: PathBuf,
}

impl TlsFixture {
    fn new(cert_pem: &str, key_pem: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let cert_path = dir.path().join("cert.pem");
        let key_path = dir.path().join("key.pem");
        write_pem(&cert_path, &key_path, cert_pem, key_pem);
        Self {
            dir,
            cert_path,
            key_path,
        }
    }

    fn data_dir(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    fn options(&self) -> ServerOptions {
        let mut o = base_options(self.data_dir());
        o.tls_cert = Some(self.cert_path.clone());
        o.tls_key = Some(self.key_path.clone());
        o
    }
}

async fn start_tls_server(fixture: &TlsFixture) -> ServerHandle {
    start_server(fixture.options())
        .await
        .expect("TLS server should start")
}

/// HTTPS client that trusts only the given PEM certificate(s) in addition to
/// the bundled webpki roots. Certificate validation is never disabled.
fn https_client(trust_pem: &str) -> reqwest::Client {
    let cert = reqwest::Certificate::from_pem(trust_pem.as_bytes()).expect("test PEM root");
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .add_root_certificate(cert)
        .build()
        .unwrap()
}

/// Default HTTPS client using only the built-in trust store.
fn untrusting_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .build()
        .unwrap()
}

fn tls_client_config(
    trust_pem: &str,
    versions: &[&'static rustls::SupportedProtocolVersion],
) -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    let mut cursor = trust_pem.as_bytes();
    for cert in rustls_pemfile::certs(&mut cursor) {
        roots.add(cert.unwrap()).unwrap();
    }
    let config = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(versions)
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    Arc::new(config)
}

fn default_tls_config(trust_pem: &str) -> Arc<ClientConfig> {
    tls_client_config(
        trust_pem,
        &[&rustls::version::TLS13, &rustls::version::TLS12],
    )
}

fn error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut text = err.to_string();
    let mut cur = err.source();
    while let Some(src) = cur {
        text.push_str(" | ");
        text.push_str(&src.to_string());
        cur = src.source();
    }
    text.to_lowercase()
}

async fn json_body(res: reqwest::Response) -> Value {
    res.json::<Value>().await.unwrap_or(Value::Null)
}

async fn login(client: &reqwest::Client, base: &str, username: &str, password: &str) -> Value {
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": username, "password": password }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body = json_body(res).await;
    assert_eq!(status, 200, "login for {username} failed: {body}");
    body
}

async fn register(
    client: &reqwest::Client,
    base: &str,
    invite: &str,
    username: &str,
    display: &str,
) -> Value {
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": invite,
            "username": username,
            "display_name": display,
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body = json_body(res).await;
    assert_eq!(status, 200, "register {username} failed: {body}");
    body
}

async fn create_invite(client: &reqwest::Client, base: &str, owner_token: &str) -> String {
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    json_body(res).await["code"].as_str().expect("invite code").to_string()
}

async fn upload(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    filename: &str,
    data: &[u8],
) -> (reqwest::StatusCode, Value) {
    let part = reqwest::multipart::Part::bytes(data.to_vec()).file_name(filename.to_string());
    let form = reqwest::multipart::Form::new().part("file", part);
    let res = client
        .post(format!("{base}/api/uploads"))
        .bearer_auth(token)
        .multipart(form)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

// ------------------------------------------------------------------ WSS helpers

async fn wss_connect(
    port: u16,
    server_name: &str,
    token: &str,
    config: Arc<ClientConfig>,
) -> Result<Wss, String> {
    let tcp = TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| format!("tcp connect failed: {e}"))?;
    let connector = TlsConnector::from(config);
    let name = ServerName::try_from(server_name.to_string()).map_err(|e| e.to_string())?;
    let tls = tokio::time::timeout(Duration::from_secs(8), connector.connect(name, tcp))
        .await
        .map_err(|_| "TLS handshake timed out".to_string())?
        .map_err(|e| format!("TLS handshake failed: {e}"))?;
    let url = format!("wss://{server_name}:{port}/ws?token={token}");
    let (ws, _resp) = client_async(url, tls)
        .await
        .map_err(|e| format!("WSS upgrade failed: {e}"))?;
    Ok(ws)
}

async fn wss_hello(
    port: u16,
    server_name: &str,
    token: &str,
    config: Arc<ClientConfig>,
) -> (Wss, Value) {
    let mut ws = wss_connect(port, server_name, token, config)
        .await
        .expect("WSS connect");
    let hello = wss_wait_for(&mut ws, "hello", |v| v["type"] == "hello").await;
    (ws, hello)
}

async fn wss_send(ws: &mut Wss, v: Value) {
    ws.send(WsMessage::Text(v.to_string().into())).await.unwrap();
}

async fn wss_recv(ws: &mut Wss) -> Option<Value> {
    loop {
        match ws.next().await {
            Some(Ok(WsMessage::Text(t))) => return Some(serde_json::from_str(t.as_str()).unwrap()),
            Some(Ok(WsMessage::Ping(_))) | Some(Ok(WsMessage::Pong(_))) => continue,
            Some(Ok(WsMessage::Close(_))) | None => return None,
            Some(Ok(_)) => continue,
            Some(Err(_)) => return None,
        }
    }
}

async fn wss_wait_for<F: Fn(&Value) -> bool>(ws: &mut Wss, what: &str, pred: F) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    let mut seen: Vec<Value> = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!("timed out waiting for {what}; saw: {seen:?}");
        }
        match tokio::time::timeout(remaining, wss_recv(ws)).await {
            Ok(Some(v)) => {
                if pred(&v) {
                    return v;
                }
                seen.push(v);
            }
            Ok(None) => panic!("websocket closed while waiting for {what}; saw: {seen:?}"),
            Err(_) => panic!("timed out waiting for {what}; saw: {seen:?}"),
        }
    }
}

async fn wss_assert_none<F: Fn(&Value) -> bool>(ws: &mut Wss, ms: u64, what: &str, pred: F) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        match tokio::time::timeout(remaining, wss_recv(ws)).await {
            Err(_) => return,
            Ok(None) => return,
            Ok(Some(v)) => assert!(!pred(&v), "unexpected {what} arrived: {v}"),
        }
    }
}

// ============================================================================
// Test 1: HTTPS startup, health, security headers, SAN acceptance, diagnostics
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn https_startup_serves_health_with_security_headers_and_tls_diagnostics() {
    let (cert_pem, key_pem) = self_signed(
        &["127.0.0.1", "localhost", "::1"],
        now() - TimeDuration::hours(24),
        now() + TimeDuration::hours(24 * 90),
    );
    let fixture = TlsFixture::new(&cert_pem, &key_pem);
    let handle = start_tls_server(&fixture).await;
    let port = handle.info.port;
    let base = handle.info.local_url.clone();

    assert!(handle.info.tls, "server info must report TLS enabled");
    assert_eq!(base, format!("https://127.0.0.1:{port}"));
    assert!(
        handle.info.lan_urls.is_empty(),
        "a loopback-only bind must not advertise LAN addresses"
    );

    // The OS trust store does not trust our test certificate, so an ordinary
    // client must reject it before any HTTP request is sent.
    let untrusting = untrusting_client();
    let err = untrusting
        .get(format!("{base}/api/health"))
        .send()
        .await
        .expect_err("untrusted certificate must be rejected");
    let chain = error_chain(&err);
    assert!(
        chain.contains("certificate") || chain.contains("unknown") || chain.contains("issuer"),
        "unexpected untrusted error: {chain}"
    );

    // A client that trusts this certificate over HTTPS succeeds.
    let client = https_client(&cert_pem);
    let res = client.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.version(), reqwest::Version::HTTP_11, "ALPN must stay HTTP/1.1");
    let headers = res.headers().clone();
    let hsts = headers
        .get("strict-transport-security")
        .expect("HSTS header on HTTPS")
        .to_str()
        .unwrap()
        .to_string();
    assert!(hsts.contains("max-age=31536000"), "unexpected HSTS: {hsts}");
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(headers.get("referrer-policy").unwrap(), "no-referrer");
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    assert_eq!(headers.get("pragma").unwrap(), "no-cache");
    assert_eq!(headers.get("x-permitted-cross-domain-policies").unwrap(), "none");
    let csp = headers.get("content-security-policy").unwrap().to_str().unwrap();
    assert!(csp.contains("default-src 'none'") && csp.contains("frame-ancestors 'none'"));
    let perm = headers.get("permissions-policy").unwrap().to_str().unwrap();
    assert!(perm.contains("camera=()") && perm.contains("microphone=(self)") && perm.contains("geolocation=()"));
    let health = json_body(res).await;
    assert_eq!(health["ok"], true);
    assert_eq!(health["secure"], true);
    assert_eq!(health["name"], "TLS Siow");

    // The same certificate also validates for its DNS SAN when the TLS
    // handshake targets `localhost` (even though the socket is 127.0.0.1).
    {
        let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let connector = TlsConnector::from(default_tls_config(&cert_pem));
        let name = ServerName::try_from("localhost".to_string()).unwrap();
        let tls = connector.connect(name, tcp).await.expect("DNS SAN handshake");
        assert_eq!(
            tls.get_ref().1.protocol_version(),
            Some(rustls::ProtocolVersion::TLSv1_3),
            "TLS 1.3 should be negotiated by default"
        );
    }

    // An HTTPS client that validates the wrong host name/IP must reject the connection.
    // (127.0.0.1 is in the SAN, so use the loopback IPv6 literal which is only
    // in the SAN as `::1` — connecting over IPv4 with a name not in the SAN is
    // covered in the mismatch test below.)

    // Certificate metadata diagnostics (no key material or key path exposed).
    let diagnostics = handle.state.tls.as_ref().expect("TLS manager").diagnostics();
    assert!(diagnostics.enabled);
    let cert = diagnostics.cert.as_ref().expect("certificate metadata");
    assert!(cert.dns_names.contains(&"localhost".to_string()));
    assert!(cert.ip_addresses.contains(&"127.0.0.1".to_string()));
    assert!(cert.issuer.contains("127.0.0.1"), "issuer: {}", cert.issuer);
    assert!(!cert.expired);
    assert!(!cert.renewal_due, "fresh 90-day cert must not be due for renewal");
    assert!(cert.days_remaining >= 89 && cert.days_remaining <= 90, "days: {}", cert.days_remaining);
    assert_eq!(cert.renewal_threshold_secs, 14 * 24 * 60 * 60);
    assert!(!cert.publicly_trusted, "a self-signed test cert is not publicly trusted");
    assert!(diagnostics.key_permissions_restricted, "warning: {:?}", diagnostics.key_permission_warning);
    assert!(diagnostics.key_permission_warning.is_none());
    assert_eq!(diagnostics.min_version, "TLS 1.2");
    assert_eq!(diagnostics.max_version, "TLS 1.3");
    assert_eq!(diagnostics.reload_count, 0);
    let serialized = serde_json::to_string(&diagnostics).unwrap();
    assert!(!serialized.contains("PRIVATE KEY"), "diagnostics leaked key material");
    assert!(!serialized.contains("key.pem"), "diagnostics leaked key path: {serialized}");

    // The local TLS health probe performs a real verified handshake + health call.
    let probe = handle
        .state
        .tls
        .as_ref()
        .unwrap()
        .probe_local(IpAddr::from([127, 0, 0, 1]), port);
    assert!(probe.tcp_connected && probe.tls_handshake_ok && probe.http_health_ok, "probe: {probe:?}");
    assert!(!probe.publicly_trusted, "test cert must not be reported as publicly trusted");
    assert!(
        probe.verified_against_active_chain,
        "active-chain verification should succeed: {probe:?}"
    );
    assert_eq!(probe.http_status, Some(200));
    assert_eq!(
        probe.server_name.as_deref(),
        Some("localhost"),
        "the probe verifies the certificate's own first SAN"
    );

    // Plaintext HTTP sent to the TLS port must never be served or downgraded.
    {
        let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tcp.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut buf = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(3), tcp.read_to_end(&mut buf)).await;
        let text = String::from_utf8_lossy(&buf);
        assert!(!text.contains("200 OK") && !text.contains("\"ok\":true"), "plaintext was served on TLS port: {text:?}");
    }

    handle.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn https_on_all_interfaces_advertises_https_urls_only() {
    let (cert_pem, key_pem) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24 * 30),
    );
    let fixture = TlsFixture::new(&cert_pem, &key_pem);
    let mut opts = fixture.options();
    opts.bind_addr = "0.0.0.0".into();
    let handle = start_server(opts).await.expect("TLS server on 0.0.0.0 should start");
    assert!(handle.info.tls);
    assert!(handle.info.local_url.starts_with("https://127.0.0.1:"));
    for addr in &handle.info.lan_urls {
        assert!(addr.url.starts_with("https://"), "LAN URL must be https: {}", addr.url);
    }
    let client = https_client(&cert_pem);
    let res = client
        .get(format!("{}/api/health", handle.info.local_url))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["secure"], true);
    handle.stop().await;
}

// ============================================================================
// Test 2: Invalid / expired / mismatched / malformed certificates are rejected
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invalid_expired_mismatched_and_untrusted_certificates_are_rejected() {
    // --- expired certificate: refused at startup, never served
    let (expired_cert, expired_key) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(48),
        now() - TimeDuration::hours(1),
    );
    let expired = TlsFixture::new(&expired_cert, &expired_key);
    match start_server(expired.options()).await {
        Err(ServerError::Tls(msg)) => assert!(msg.contains("expired"), "unexpected error: {msg}"),
        other => panic!("expired cert must be rejected, got {:?}", other.map(|_| ())),
    }

    // --- not-yet-valid certificate (beyond the 5 minute clock-skew allowance)
    let (future_cert, future_key) = self_signed(
        &["127.0.0.1"],
        now() + TimeDuration::hours(24),
        now() + TimeDuration::hours(48),
    );
    let future = TlsFixture::new(&future_cert, &future_key);
    match start_server(future.options()).await {
        Err(ServerError::Tls(msg)) => assert!(msg.contains("not yet valid"), "unexpected error: {msg}"),
        other => panic!("not-yet-valid cert must be rejected, got {:?}", other.map(|_| ())),
    }

    // --- certificate without any DNS/IP SAN
    let (no_san_cert, no_san_key) = self_signed(&[], now() - TimeDuration::hours(1), now() + TimeDuration::hours(24));
    let no_san = TlsFixture::new(&no_san_cert, &no_san_key);
    match start_server(no_san.options()).await {
        Err(ServerError::Tls(msg)) => assert!(msg.contains("subjectAltName"), "unexpected error: {msg}"),
        other => panic!("SAN-less cert must be rejected, got {:?}", other.map(|_| ())),
    }

    // --- certificate and private key that do not belong together
    let (cert_a, _key_a) = self_signed(&["127.0.0.1"], now() - TimeDuration::hours(1), now() + TimeDuration::hours(24));
    let (_cert_b, key_b) = self_signed(&["127.0.0.1"], now() - TimeDuration::hours(1), now() + TimeDuration::hours(24));
    let mismatched = TlsFixture::new(&cert_a, &key_b);
    match start_server(mismatched.options()).await {
        Err(ServerError::Tls(msg)) => {
            assert!(msg.contains("do not match") || msg.contains("invalid"), "unexpected error: {msg}")
        }
        other => panic!("mismatched cert/key must be rejected, got {:?}", other.map(|_| ())),
    }

    // --- malformed PEM files
    let malformed = TlsFixture::new("not a certificate", "not a key");
    assert!(matches!(start_server(malformed.options()).await, Err(ServerError::Tls(_))));

    // --- missing files
    let missing_dir = tempfile::tempdir().unwrap();
    let mut missing = base_options(missing_dir.path().join("missing-data"));
    missing.tls_cert = Some(missing_dir.path().join("does-not-exist-cert.pem"));
    missing.tls_key = Some(missing_dir.path().join("does-not-exist-key.pem"));
    assert!(matches!(start_server(missing).await, Err(ServerError::Tls(_))));

    // --- certificate valid but issued for a different host/IP: the server
    //     starts, but a correctly validating client rejects the mismatch.
    let (mismatch_cert, mismatch_key) = self_signed(
        &["other.example", "10.9.8.7"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24 * 30),
    );
    let mismatch = TlsFixture::new(&mismatch_cert, &mismatch_key);
    let handle = start_tls_server(&mismatch).await;
    let base = handle.info.local_url.clone();
    let port = handle.info.port;

    let trusting = https_client(&mismatch_cert);
    let err = trusting
        .get(format!("{base}/api/health"))
        .send()
        .await
        .expect_err("IP-mismatched certificate must be rejected by the client");
    let chain = error_chain(&err);
    assert!(
        chain.contains("certificate") || chain.contains("not valid for name"),
        "unexpected mismatch error: {chain}"
    );

    // The same mismatch is rejected for WebSocket (WSS) connections.
    let config = default_tls_config(&mismatch_cert);
    let wss_err = wss_connect(port, "127.0.0.1", "whatever-token", config)
        .await
        .expect_err("WSS connection must reject a mismatched certificate");
    assert!(
        wss_err.contains("TLS handshake failed") || wss_err.contains("handshake"),
        "unexpected WSS error: {wss_err}"
    );

    // DNS mismatch: the server cert has SANs for other.example / 10.9.8.7 only,
    // so even targeting the DNS name `localhost` fails.
    let config = default_tls_config(&mismatch_cert);
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let connector = TlsConnector::from(config);
    let name = ServerName::try_from("localhost".to_string()).unwrap();
    assert!(
        connector.connect(name, tcp).await.is_err(),
        "DNS hostname mismatch must fail the TLS handshake"
    );

    // Diagnostics expose the certificate SANs so the host can see that this
    // certificate does not cover the address friends would use. (The local
    // active-chain probe verifies the cert's own SAN; public trust is still
    // reported false and `connect_page`/clients will reject the mismatch.)
    let diag = handle.state.tls.as_ref().unwrap().diagnostics();
    let cert = diag.cert.unwrap();
    assert!(!cert.publicly_trusted);
    assert!(cert.dns_names.contains(&"other.example".to_string()));
    assert!(cert.ip_addresses.contains(&"10.9.8.7".to_string()));
    assert!(!cert.dns_names.contains(&"localhost".to_string()));
    assert!(!cert.ip_addresses.contains(&"127.0.0.1".to_string()));
    let probe = handle.state.tls.as_ref().unwrap().probe_local(IpAddr::from([127, 0, 0, 1]), port);
    assert_eq!(probe.server_name.as_deref(), Some("other.example"));
    assert!(!probe.publicly_trusted, "mismatched cert must never be publicly trusted: {probe:?}");

    handle.stop().await;
}

// ============================================================================
// Test 3: CA-signed chain, TLS 1.2 + TLS 1.3, rejection of TLS 1.0
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca_signed_chain_supports_tls12_and_tls13_and_rejects_legacy_tls() {
    let (ca_pem, chain_pem, leaf_key_pem) = ca_and_leaf(&["127.0.0.1", "localhost"]);
    let fixture = TlsFixture::new(&chain_pem, &leaf_key_pem);
    let handle = start_tls_server(&fixture).await;
    let port = handle.info.port;

    // Trust only the CA root: validates the served leaf + intermediate chain.
    let client = https_client(&ca_pem);
    let res = client
        .get(format!("https://127.0.0.1:{port}/api/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.version(), reqwest::Version::HTTP_11);
    assert_eq!(json_body(res).await["secure"], true);

    // An unrelated trust anchor must reject the server certificate.
    let (other_cert, _) = self_signed(&["127.0.0.1"], now() - TimeDuration::hours(1), now() + TimeDuration::hours(24));
    let wrong_trust = https_client(&other_cert);
    let err = wrong_trust
        .get(format!("https://127.0.0.1:{port}/api/health"))
        .send()
        .await
        .expect_err("unrelated trust anchor must reject the chain");
    let chain = error_chain(&err);
    assert!(chain.contains("certificate") || chain.contains("issuer") || chain.contains("unknown"), "unexpected: {chain}");

    // --- explicit TLS 1.2-only client: handshake succeeds and negotiates TLS 1.2
    let tls12 = tls_client_config(&ca_pem, &[&rustls::version::TLS12]);
    let mut stream12 = TlsConnector::from(tls12)
        .connect(ServerName::try_from("127.0.0.1").unwrap(), TcpStream::connect(("127.0.0.1", port)).await.unwrap())
        .await
        .expect("TLS 1.2 client must connect");
    assert_eq!(stream12.get_ref().1.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_2));
    stream12
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), stream12.read_to_end(&mut raw))
        .await
        .expect("TLS 1.2 response timeout")
        .unwrap();
    let text = String::from_utf8_lossy(&raw);
    assert!(text.starts_with("HTTP/1.1 200 OK"), "unexpected TLS 1.2 response: {text}");
    assert!(text.contains("\"secure\":true"));

    // --- explicit TLS 1.3-only client: handshake succeeds and negotiates TLS 1.3
    let tls13 = tls_client_config(&ca_pem, &[&rustls::version::TLS13]);
    let stream13 = TlsConnector::from(tls13)
        .connect(ServerName::try_from("127.0.0.1").unwrap(), TcpStream::connect(("127.0.0.1", port)).await.unwrap())
        .await
        .expect("TLS 1.3 client must connect");
    assert_eq!(stream13.get_ref().1.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));

    // --- legacy TLS 1.0 ClientHello must be refused (no ServerHello, alert/close only)
    let mut hello_body = Vec::new();
    hello_body.extend_from_slice(&[0x03, 0x01]); // client_version = TLS 1.0
    hello_body.extend_from_slice(&[0x42; 32]); // random
    hello_body.push(0x00); // session id length
    hello_body.extend_from_slice(&[0x00, 0x02, 0x00, 0x2f]); // one legacy cipher suite
    hello_body.extend_from_slice(&[0x01, 0x00]); // null compression
    let mut legacy = vec![0x16, 0x03, 0x01]; // handshake record, TLS 1.0 record version
    legacy.extend_from_slice(&((hello_body.len() + 4) as u16).to_be_bytes());
    legacy.push(0x01); // ClientHello
    legacy.extend_from_slice(&(hello_body.len() as u32).to_be_bytes()[1..]); // 24-bit length
    legacy.extend_from_slice(&hello_body);
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tcp.write_all(&legacy).await.unwrap();
    let mut reply = vec![0u8; 64];
    match tokio::time::timeout(Duration::from_secs(3), tcp.read(&mut reply)).await {
        Ok(Ok(0)) => {}                     // closed
        Ok(Ok(n)) => assert_eq!(reply[0], 0x15, "only a TLS alert may be returned, got: {:?}", &reply[..n]),
        Ok(Err(_)) => {}                    // reset
        Err(_) => {}                        // server ignored and closed later, also acceptable
    }

    // Diagnostics: issuer is our test CA, not publicly trusted (test CA is not
    // in the OS store), and the local probe verifies via the active chain only.
    let diag = handle.state.tls.as_ref().unwrap().diagnostics();
    let cert = diag.cert.unwrap();
    assert!(cert.issuer.contains("Siow Test Root CA"), "issuer: {}", cert.issuer);
    assert!(!cert.publicly_trusted);
    let probe = handle.state.tls.as_ref().unwrap().probe_local(IpAddr::from([127, 0, 0, 1]), port);
    assert!(probe.tls_handshake_ok && probe.http_health_ok, "probe: {probe:?}");
    assert!(probe.verified_against_active_chain);
    assert!(!probe.publicly_trusted);

    handle.stop().await;
}

// ============================================================================
// Test 4: HTTPS auth, session restore after restart, uploads and downloads
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn https_auth_session_restore_uploads_and_downloads() {
    let (cert_pem, key_pem) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(24),
        now() + TimeDuration::hours(24 * 60),
    );
    let fixture = TlsFixture::new(&cert_pem, &key_pem);
    let handle = start_tls_server(&fixture).await;
    let base = handle.info.local_url.clone();
    let client = https_client(&cert_pem);

    let owner_token = handle.info.bootstrap_token.clone().expect("bootstrap token");
    let invite = handle.info.active_invite_code.clone().expect("bootstrap invite");

    // owner bootstrap session works over HTTPS
    let res = client
        .get(format!("{base}/api/me"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["user"]["username"], OWNER_USER);

    // wrong password is rejected over HTTPS; correct login returns a token
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": OWNER_USER, "password": "wrong-password" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let owner_login = login(&client, &base, OWNER_USER, OWNER_PASS).await;
    let owner_login_token = owner_login["token"].as_str().unwrap().to_string();
    assert_eq!(owner_login["server"]["name"], "TLS Siow");

    // register Alice through an invite over HTTPS
    let alice = register(&client, &base, &invite, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();

    // ------------------------------------------------- upload + download
    let payload = b"secret TLS attachment payload \x00\x01\x02";
    let (status, att) = upload(&client, &base, &alice_token, "notes.bin", payload).await;
    assert_eq!(status, 200, "upload failed: {att}");
    let att_id = att["id"].as_str().unwrap().to_string();
    assert_eq!(att["url"], format!("/api/files/{att_id}"));

    // downloading requires the bearer token (query token for <img>/<a> URLs)
    let res = client.get(format!("{base}/api/files/{att_id}")).send().await.unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .get(format!("{base}/api/files/{att_id}?token={alice_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let headers = res.headers().clone();
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    assert_eq!(headers.get("strict-transport-security").unwrap(), "max-age=31536000");
    assert_eq!(res.bytes().await.unwrap().as_ref(), payload);

    // range request
    let res = client
        .get(format!("{base}/api/files/{att_id}?token={alice_token}"))
        .header("Range", "bytes=7-10")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"TLS ");

    // send a message referencing the attachment and read it back over HTTPS
    let res = client
        .post(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .json(&json!({
            "content": "see attached over https",
            "client_id": "https-1",
            "attachment_ids": [att_id],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let msg = json_body(res).await;
    assert_eq!(msg["attachments"][0]["id"], att_id);
    assert_eq!(msg["attachments"][0]["url"], format!("/api/files/{att_id}"));

    // new invite works over HTTPS
    let second_invite = create_invite(&client, &base, &owner_login_token).await;
    assert!(!second_invite.is_empty());

    // logout invalidates the session token
    let res = client
        .post(format!("{base}/api/auth/logout"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert!(res.status().is_success(), "logout failed: {}", res.status());
    let res = client
        .get(format!("{base}/api/me"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);

    // ------------------------------------------- restart + session restore
    handle.stop().await;
    let handle2 = start_tls_server(&fixture).await;
    let base2 = handle2.info.local_url.clone();
    assert!(handle2.info.bootstrap_token.is_none(), "existing owner must not get a new bootstrap token");

    // Saved Alice session token still authenticates over HTTPS after restart.
    let res = client
        .get(format!("{base2}/api/me"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["user"]["username"], "alice");

    // Stored file still downloads with the same token after restart (with range).
    let res = client
        .get(format!("{base2}/api/files/{att_id}?token={alice_token}"))
        .header("Range", "bytes=7-")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"TLS attachment payload \x00\x01\x02");

    // Message history with the attachment survived the restart.
    let res = client
        .get(format!("{base2}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let messages = json_body(res).await;
    let history = messages.as_array().unwrap();
    assert_eq!(history.last().unwrap()["content"], "see attached over https");
    assert_eq!(history.last().unwrap()["attachments"][0]["id"], att_id);

    // Owner can sign in again over HTTPS with the stored Argon2 password hash.
    let owner_again = login(&client, &base2, OWNER_USER, OWNER_PASS).await;
    assert_eq!(owner_again["user"]["is_owner"], true);

    // The bootstrap invite was consumed; the newly created invite can register Bob.
    let res = client
        .post(format!("{base2}/api/auth/register"))
        .json(&json!({
            "invite_code": second_invite,
            "username": "bob",
            "display_name": "Bob",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    handle2.stop().await;
}

// ============================================================================
// Test 5: WSS authentication, heartbeat, messaging and WebRTC signaling
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wss_auth_heartbeat_messaging_and_webrtc_signaling() {
    let (cert_pem, key_pem) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(24),
        now() + TimeDuration::hours(24 * 60),
    );
    let fixture = TlsFixture::new(&cert_pem, &key_pem);
    let handle = start_tls_server(&fixture).await;
    let port = handle.info.port;
    let base = handle.info.local_url.clone();
    let client = https_client(&cert_pem);

    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let invite = handle.info.active_invite_code.clone().unwrap();
    let alice = register(&client, &base, &invite, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let alice_id = alice["user"]["id"].as_str().unwrap().to_string();
    let owner_me = json_body(
        client
            .get(format!("{base}/api/me"))
            .bearer_auth(&owner_token)
            .send()
            .await
            .unwrap(),
    )
    .await;
    let owner_id = owner_me["user"]["id"].as_str().unwrap().to_string();

    let config = default_tls_config(&cert_pem);

    // --- WSS rejects missing and invalid tokens (before the upgrade)
    let err = wss_connect(port, "127.0.0.1", "not-a-valid-token", config.clone())
        .await
        .expect_err("WSS with an invalid token must be rejected");
    assert!(err.contains("WSS upgrade failed") || err.contains("401"), "unexpected error: {err}");

    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let tls = TlsConnector::from(config.clone())
        .connect(ServerName::try_from("127.0.0.1").unwrap(), tcp)
        .await
        .unwrap();
    assert!(
        client_async(format!("wss://127.0.0.1:{port}/ws"), tls).await.is_err(),
        "WSS without a token must be rejected"
    );

    // --- owner + alice connect over WSS; TLS 1.3 and HTTP/1.1 are negotiated
    let (mut owner_ws, hello) = wss_hello(port, "127.0.0.1", &owner_token, config.clone()).await;
    assert_eq!(
        owner_ws.get_ref().get_ref().1.protocol_version(),
        Some(rustls::ProtocolVersion::TLSv1_3)
    );
    assert_eq!(hello["user"]["username"], OWNER_USER);
    assert_eq!(hello["server"]["name"], "TLS Siow");
    let channel_ids: Vec<&str> = hello["channels"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["id"].as_str())
        .collect();
    assert!(channel_ids.contains(&"general"), "channels: {channel_ids:?}");
    assert!(channel_ids.contains(&"lounge"), "channels: {channel_ids:?}");
    let (mut alice_ws, hello_a) = wss_hello(port, "127.0.0.1", &alice_token, config.clone()).await;
    assert_eq!(hello_a["user"]["username"], "alice");

    // --- authenticated heartbeat with correlation id + legacy ping
    wss_send(&mut owner_ws, json!({ "type": "ping", "id": "wss-hb-1" })).await;
    let pong = wss_wait_for(&mut owner_ws, "pong", |v| v["type"] == "pong" && v["id"] == "wss-hb-1").await;
    assert_eq!(pong["id"], "wss-hb-1");
    wss_send(&mut alice_ws, json!({ "type": "ping" })).await;
    let pong = wss_wait_for(&mut alice_ws, "legacy pong", |v| v["type"] == "pong").await;
    assert!(pong.get("id").is_none());

    // invalid heartbeat id is refused
    wss_send(&mut alice_ws, json!({ "type": "ping", "id": "bad id" })).await;
    let err = wss_wait_for(&mut alice_ws, "bad ping error", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "bad_request");

    // --- real-time message over WSS
    wss_send(
        &mut alice_ws,
        json!({
            "type": "message.send",
            "channel_id": "general",
            "content": "hello over wss",
            "client_id": "wss-msg-1",
            "attachment_ids": [],
        }),
    )
    .await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = wss_wait_for(ws, "message.new", |v| {
            v["type"] == "message.new" && v["message"]["client_id"] == "wss-msg-1"
        })
        .await;
        assert_eq!(evt["message"]["content"], "hello over wss");
        assert_eq!(evt["message"]["user"]["username"], "alice");
    }

    // --- voice join + state + WebRTC signaling relayed exclusively over WSS
    wss_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = wss_wait_for(ws, "voice.room alice", |v| {
            v["type"] == "voice.room" && v["room"]["channel_id"] == "lounge"
        })
        .await;
        assert_eq!(evt["room"]["members"].as_array().unwrap().len(), 1);
        assert_eq!(evt["room"]["members"][0]["user"]["id"], alice_id.as_str());
    }
    wss_send(&mut owner_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = wss_wait_for(ws, "voice.room owner", |v| {
            v["type"] == "voice.room" && v["room"]["members"].as_array().map(|m| m.len()) == Some(2)
        })
        .await;
        assert_eq!(evt["room"]["members"].as_array().unwrap().len(), 2);
    }

    wss_send(&mut alice_ws, json!({ "type": "voice.state", "muted": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        wss_wait_for(ws, "voice.state muted", |v| {
            v["type"] == "voice.room"
                && v["room"]["members"]
                    .as_array()
                    .map(|m| m.iter().any(|x| x["user"]["id"] == alice_id.as_str() && x["muted"] == true))
                    .unwrap_or(false)
        })
        .await;
    }

    // DTLS/SDP-style offer is relayed to the target peer only, over WSS.
    let offer = json!({
        "kind": "offer",
        "sdp": "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
    });
    wss_send(
        &mut alice_ws,
        json!({ "type": "voice.signal", "target": owner_id, "payload": offer }),
    )
    .await;
    let sig = wss_wait_for(&mut owner_ws, "voice.signal from alice", |v| v["type"] == "voice.signal").await;
    assert_eq!(sig["from"], alice_id.as_str());
    assert_eq!(sig["payload"], offer);
    wss_assert_none(&mut alice_ws, 200, "signal echo", |v| v["type"] == "voice.signal").await;

    // Answer + candidate travel back over WSS.
    let answer = json!({ "kind": "answer", "sdp": "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" });
    wss_send(
        &mut owner_ws,
        json!({ "type": "voice.signal", "target": alice_id, "payload": answer }),
    )
    .await;
    let sig = wss_wait_for(&mut alice_ws, "voice.signal from owner", |v| v["type"] == "voice.signal").await;
    assert_eq!(sig["from"], owner_id.as_str());
    assert_eq!(sig["payload"], answer);

    let candidate = json!({ "kind": "candidate", "candidate": { "candidate": "candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host" } });
    wss_send(
        &mut alice_ws,
        json!({ "type": "voice.signal", "target": owner_id, "payload": candidate }),
    )
    .await;
    let sig = wss_wait_for(&mut owner_ws, "voice.signal candidate", |v| v["type"] == "voice.signal").await;
    assert_eq!(sig["payload"], candidate);

    // Signaling from a user that is not in the voice room is dropped.
    wss_send(&mut alice_ws, json!({ "type": "voice.leave" })).await;
    wss_wait_for(&mut owner_ws, "alice left voice", |v| {
        v["type"] == "voice.room" && v["room"]["members"].as_array().map(|m| m.len()) == Some(1)
    })
    .await;
    wss_wait_for(&mut alice_ws, "own leave room", |v| v["type"] == "voice.room").await;
    wss_send(
        &mut alice_ws,
        json!({ "type": "voice.signal", "target": owner_id, "payload": { "kind": "candidate" } }),
    )
    .await;
    wss_assert_none(&mut owner_ws, 300, "signal from non-member", |v| v["type"] == "voice.signal").await;

    // Graceful shutdown notification + close over WSS.
    let stop_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        handle.stop().await;
    });
    let stopping = wss_wait_for(&mut owner_ws, "server.stopping", |v| v["type"] == "server.stopping").await;
    assert_eq!(stopping["type"], "server.stopping");
    let closed = tokio::time::timeout(Duration::from_secs(5), wss_recv(&mut owner_ws)).await;
    assert!(matches!(closed, Ok(None)), "WSS socket should close after server.stopping");
    stop_task.await.unwrap();
}

// ============================================================================
// Test 6: Hot reload / renewal, automatic watcher, rollback on broken files
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tls_certificate_hot_reload_renewal_and_rollback() {
    let (cert_a, key_a) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(24),
        now() + TimeDuration::hours(24 * 30),
    );
    let fixture = TlsFixture::new(&cert_a, &key_a);
    let handle = start_tls_server(&fixture).await;
    let port = handle.info.port;
    let base = handle.info.local_url.clone();
    let manager = handle.state.tls.clone().expect("TLS manager");

    let client_a = https_client(&cert_a);
    let res = client_a.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let first_not_after = manager.diagnostics().cert.unwrap().not_after;

    // --- renewed certificate B (different key + later expiry)
    let (cert_b, key_b) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24 * 75),
    );
    assert_ne!(cert_a, cert_b);
    let client_b = https_client(&cert_b);
    assert!(
        client_b.get(format!("{base}/api/health")).send().await.is_err(),
        "client trusting only certificate B must fail before the reload"
    );
    write_pem(&fixture.cert_path, &fixture.key_path, &cert_b, &key_b);

    // reload_if_changed detects the changed files and swaps atomically.
    assert!(manager.reload_if_changed().await.expect("reload B should succeed"));
    let diag = manager.diagnostics();
    assert_eq!(diag.reload_count, 1);
    assert!(diag.last_reload_success.is_some());
    assert!(diag.last_reload_error.is_none());
    let cert_b_meta = diag.cert.unwrap();
    assert_ne!(cert_b_meta.not_after, first_not_after);
    assert!(cert_b_meta.days_remaining >= 74 && cert_b_meta.days_remaining <= 75, "days: {}", cert_b_meta.days_remaining);
    assert!(cert_b_meta.days_remaining > 70);
    assert!(diag.key_permission_warning.is_none());

    // The listener now serves B and no longer serves A.
    let res = client_b.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("strict-transport-security").unwrap(), "max-age=31536000");
    assert!(
        client_a.get(format!("{base}/api/health")).send().await.is_err(),
        "old certificate A must no longer be served after reload"
    );

    // A manual reload when nothing changed succeeds and keeps the same cert.
    assert!(!manager.reload_if_changed().await.unwrap());
    assert!(manager.reload_now().await.is_ok());
    assert_eq!(manager.diagnostics().reload_count, 2);

    // --- broken renewal attempt: expired certificate must be refused and the
    //     previously active certificate B must stay in service (rollback).
    let (expired_cert, expired_key) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(48),
        now() - TimeDuration::hours(2),
    );
    write_pem(&fixture.cert_path, &fixture.key_path, &expired_cert, &expired_key);
    let err = manager
        .reload_if_changed()
        .await
        .expect_err("expired renewal must be rejected");
    assert!(err.contains("expired"), "unexpected reload error: {err}");
    let diag = manager.diagnostics();
    assert_eq!(diag.reload_count, 2, "failed reloads must not count as success");
    assert!(diag.last_reload_error.as_deref().unwrap_or("").contains("expired"));
    assert_eq!(diag.cert.as_ref().unwrap().not_after, cert_b_meta.not_after);
    let res = client_b.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200, "previous certificate must remain active after a failed reload");

    // --- mismatched key renewal is also refused, old cert stays active.
    let (_cert_c, key_c) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24 * 80),
    );
    write_pem(&fixture.cert_path, &fixture.key_path, &cert_b, &key_c);
    // (cert_b + key_c is unchanged from the file-stamp perspective? key changed.)
    let _ = manager.reload_if_changed().await;
    // Whether the stamp changed or not, the listener must still serve B.
    let res = client_b.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);

    // Explicit reload_now on mismatched material returns an error and keeps B.
    let err = manager.reload_now().await.expect_err("mismatched key must fail");
    assert!(err.contains("do not match") || err.contains("invalid"), "unexpected error: {err}");
    let res = client_b.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);

    // --- recovery: automatic file watcher picks up the next valid renewal.
    // Using a short test-only interval avoids waiting for the 30s production poll.
    // Keep the expiry a few minutes inside the 45-day boundary so the integer
    // `days_remaining` snapshot cannot flip between 45 and 44 mid-assertion.
    let (cert_d, key_d) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24 * 45) - TimeDuration::minutes(5),
    );
    write_pem(&fixture.cert_path, &fixture.key_path, &cert_d, &key_d);
    let before = manager.diagnostics().reload_count;
    let watcher_cancel = CancellationToken::new();
    manager.spawn_watcher_with_interval(watcher_cancel.clone(), Duration::from_millis(120));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let diag = manager.diagnostics();
        if diag.reload_count > before && diag.last_reload_error.is_none() {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "automatic certificate reload did not happen: {diag:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    watcher_cancel.cancel();
    let diag = manager.diagnostics();
    assert!(diag.cert.as_ref().unwrap().days_remaining <= 45);
    assert!(diag.cert.as_ref().unwrap().days_remaining >= 44);
    assert_ne!(diag.cert.as_ref().unwrap().not_after, cert_b_meta.not_after);
    let client_d = https_client(&cert_d);
    let res = client_d.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(client_b.get(format!("{base}/api/health")).send().await.is_err());
    assert!(!manager.reload_if_changed().await.unwrap(), "watcher should have recorded the latest stamp");

    // Reload still works through the public ServerHandle helper.
    let info = handle.reload_tls().await.expect("handle reload_tls");
    assert_eq!(info.days_remaining, diag.cert.as_ref().unwrap().days_remaining);

    // The local probe now validates certificate D via the active chain.
    let probe = manager.probe_local(IpAddr::from([127, 0, 0, 1]), port);
    assert!(probe.tls_handshake_ok && probe.http_health_ok && probe.verified_against_active_chain, "probe: {probe:?}");
    assert!(!probe.publicly_trusted);

    handle.stop().await;
}

// ============================================================================
// Test 7: Plaintext policy — reject non-loopback plaintext, keep localhost dev
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plaintext_is_rejected_for_remote_binds_but_preserved_for_loopback_dev() {
    let dir = tempfile::tempdir().unwrap();

    // Non-loopback without TLS must be refused before anything binds or is created.
    for (i, bind) in ["0.0.0.0", "::", "192.168.1.20", "example.com"].iter().enumerate() {
        let mut opts = base_options(dir.path().join(format!("reject-{i}")));
        opts.bind_addr = (*bind).to_string();
        match start_server(opts).await {
            Err(ServerError::Config(msg)) => {
                assert!(msg.contains("HTTPS/TLS is required"), "bind {bind}: {msg}");
            }
            other => panic!("plaintext bind {bind} must be rejected, got {:?}", other.map(|_| ())),
        }
        assert!(
            !dir.path().join(format!("reject-{i}")).exists(),
            "rejected plaintext config must not create a data directory"
        );
    }

    // Loopback without TLS remains available for local development and tests.
    let handle = start_server(base_options(dir.path().join("local-dev")))
        .await
        .expect("loopback plaintext server should start");
    assert!(!handle.info.tls);
    let base = handle.info.local_url.clone();
    assert!(base.starts_with("http://127.0.0.1:"));
    assert!(handle.info.lan_urls.is_empty());

    let plain = untrusting_client();
    let res = plain.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(
        res.headers().get("strict-transport-security").is_none(),
        "plaintext dev server must not send HSTS"
    );
    assert_eq!(res.headers().get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(res.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(json_body(res).await["secure"], false);

    // reload_tls / host reload is a clear error in plaintext mode.
    let err = handle.reload_tls().await.expect_err("plaintext server has no TLS to reload");
    assert!(err.contains("not enabled"), "unexpected error: {err}");
    assert!(handle.state.tls.is_none());

    handle.stop().await;
}

// ============================================================================
// Test 8: Unix key-file permission enforcement (skipped on Windows)
// ============================================================================

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unix_rejects_private_key_readable_by_group_or_others() {
    use std::os::unix::fs::PermissionsExt;
    let (cert_pem, key_pem) = self_signed(
        &["127.0.0.1"],
        now() - TimeDuration::hours(1),
        now() + TimeDuration::hours(24),
    );
    let fixture = TlsFixture::new(&cert_pem, &key_pem);
    std::fs::set_permissions(&fixture.key_path, std::fs::Permissions::from_mode(0o644)).unwrap();
    match start_server(fixture.options()).await {
        Err(ServerError::Tls(msg)) => assert!(msg.contains("permissions"), "unexpected error: {msg}"),
        other => panic!("world-readable key must be rejected, got {:?}", other.map(|_| ())),
    }
    // After fixing permissions the same files load.
    std::fs::set_permissions(&fixture.key_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let handle = start_tls_server(&fixture).await;
    assert!(handle.state.tls.as_ref().unwrap().diagnostics().key_permissions_restricted);
    handle.stop().await;
}
