//! HTTPS/WSS transport security for the embedded Siow server.
//!
//! The server always builds its own explicit `rustls` configuration:
//! TLS 1.3 is preferred, TLS 1.2 is kept as a compatibility floor, ALPN is
//! restricted to HTTP/1.1, and the certificate/key pair is validated before the
//! listener starts. Certificate files are watched so renewed certificates can
//! be hot-reloaded without dropping the server; a broken renewal attempt keeps
//! serving the previous, known-good certificate.

use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use axum_server::tls_rustls::RustlsConfig;
use chrono::{DateTime, SecondsFormat, Utc};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::ServerCertVerifier;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::crypto::CryptoProvider;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use x509_parser::extensions::GeneralName;
use x509_parser::prelude::*;

use super::ServerError;

/// How often the server checks whether the certificate/key files changed.
/// Short-lived IP certificates (Let's Encrypt `shortlived`, ~160 hours) are
/// renewed by an ACME client every few days, so a 30 second poll is ample.
pub const TLS_RENEWAL_POLL: Duration = Duration::from_secs(30);

/// Maximum remaining lifetime at which renewal is reported as due for normal
/// 90-day certificates. Short-lived certificates use one third of their own
/// lifetime instead, so they do not perpetually show a false renewal warning.
const RENEWAL_WARN_MAX_SECS: i64 = 14 * 24 * 60 * 60;
const RENEWAL_WARN_MIN_SECS: i64 = 2 * 60 * 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CertificateInfo {
    pub subject: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    pub not_before_unix: i64,
    pub not_after_unix: i64,
    pub seconds_remaining: i64,
    pub days_remaining: i64,
    pub renewal_threshold_secs: i64,
    pub renewal_due: bool,
    pub expired: bool,
    pub dns_names: Vec<String>,
    pub ip_addresses: Vec<String>,
    pub publicly_trusted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TlsDiagnostics {
    pub enabled: bool,
    pub cert: Option<CertificateInfo>,
    pub key_permissions_restricted: bool,
    pub key_permission_warning: Option<String>,
    pub last_reload_attempt: Option<String>,
    pub last_reload_success: Option<String>,
    pub last_reload_error: Option<String>,
    pub reload_count: u64,
    pub renewal_poll_secs: u64,
    pub min_version: String,
    pub max_version: String,
}

/// Result of a real TLS + HTTP `/api/health` probe against the running server.
/// No private key material or key path is ever exposed here.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TlsProbe {
    pub tcp_connected: bool,
    pub tls_handshake_ok: bool,
    pub http_health_ok: bool,
    /// True only if the served chain validates against the OS trusted store
    /// and the tested identity matches the certificate SAN.
    pub publicly_trusted: bool,
    /// True if the chain validates against the active certificate chain
    /// itself (proves the listener presents the configured certificate, but
    /// does NOT make a private/self-signed certificate trusted for clients).
    pub verified_against_active_chain: bool,
    pub server_name: Option<String>,
    pub http_status: Option<u16>,
    pub error: Option<String>,
    pub cert: Option<CertificateInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    cert_len: u64,
    cert_modified: Option<SystemTime>,
    key_len: u64,
    key_modified: Option<SystemTime>,
}

struct RuntimeState {
    cert_info: CertificateInfo,
    certs: Vec<CertificateDer<'static>>,
    stamp: FileStamp,
    key_permissions_restricted: bool,
    key_permission_warning: Option<String>,
    last_reload_attempt: Option<String>,
    last_reload_success: Option<String>,
    last_reload_error: Option<String>,
    reload_count: u64,
}

struct LoadedTls {
    config: Arc<ServerConfig>,
    cert_info: CertificateInfo,
    certs: Vec<CertificateDer<'static>>,
    stamp: FileStamp,
}

pub struct TlsManager {
    rustls_config: RustlsConfig,
    cert_path: PathBuf,
    key_path: PathBuf,
    state: Mutex<RuntimeState>,
    reload_lock: tokio::sync::Mutex<()>,
    poll_interval: Duration,
}

pub fn crypto_provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn rfc3339(unix: i64) -> String {
    DateTime::<Utc>::from_timestamp(unix, 0)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true))
        .unwrap_or_else(|| format!("unix:{unix}"))
}

fn file_stamp(cert_path: &Path, key_path: &Path) -> Result<FileStamp, String> {
    let cert_meta = fs::metadata(cert_path)
        .map_err(|e| format!("could not inspect TLS certificate file: {e}"))?;
    let key_meta = fs::metadata(key_path)
        .map_err(|e| format!("could not inspect TLS private key file: {e}"))?;
    Ok(FileStamp {
        cert_len: cert_meta.len(),
        cert_modified: cert_meta.modified().ok(),
        key_len: key_meta.len(),
        key_modified: key_meta.modified().ok(),
    })
}

/// On Unix, refuse a private key that is readable or writable by group/others.
#[cfg(unix)]
fn check_key_permissions(path: &Path) -> Result<(bool, Option<String>), String> {
    use std::os::unix::fs::PermissionsExt;
    let meta = fs::metadata(path)
        .map_err(|e| format!("could not inspect TLS private key permissions: {e}"))?;
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(format!(
            "TLS private key permissions are too open ({mode:04o}); restrict the key file to its owner (chmod 600)"
        ));
    }
    Ok((true, None))
}

/// Windows does not expose POSIX mode bits. Best-effort check: warn when the
/// key ACL explicitly grants read access to broad built-in principals. The
/// application never copies the key into its own data directory or logs.
#[cfg(windows)]
fn check_key_permissions(path: &Path) -> Result<(bool, Option<String>), String> {
    use std::process::Command;
    let output = Command::new("icacls").arg(path).output();
    match output {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let lower = text.to_lowercase();
            let broad = [
                "everyone:",
                "builtin\\users:",
                "authenticated users:",
                "nt authority\\authenticated users:",
            ];
            let exposed = lower.lines().any(|line| {
                broad.iter().any(|principal| line.contains(principal))
                    && (line.contains("(r)") || line.contains("(f)") || line.contains("(m)"))
            });
            if exposed {
                Ok((
                    false,
                    Some(
                        "private key ACL grants access to a broad Windows principal; restrict it with icacls to the server account (and SYSTEM/Administrators if needed)"
                            .to_string(),
                    ),
                ))
            } else {
                Ok((true, None))
            }
        }
        _ => Ok((false, Some("could not verify private key ACLs with icacls".to_string()))),
    }
}

#[cfg(not(any(unix, windows)))]
fn check_key_permissions(_path: &Path) -> Result<(bool, Option<String>), String> {
    Ok((false, Some("private key file permissions cannot be verified on this platform".into())))
}

fn parse_certificate_info(
    certs: &[CertificateDer<'static>],
    now_unix: i64,
) -> Result<CertificateInfo, String> {
    let leaf_der = certs
        .first()
        .ok_or_else(|| "TLS certificate file contains no certificates".to_string())?;
    let (_, leaf) = parse_x509_certificate(leaf_der.as_ref())
        .map_err(|e| format!("TLS certificate is not valid X.509: {e}"))?;

    let validity = leaf.validity();
    let not_before_unix = validity.not_before.timestamp();
    let not_after_unix = validity.not_after.timestamp();
    if not_after_unix <= not_before_unix {
        return Err("TLS certificate has an invalid validity period".into());
    }
    if now_unix >= not_after_unix {
        return Err(format!(
            "TLS certificate is expired (notAfter {})",
            rfc3339(not_after_unix)
        ));
    }
    if now_unix + 300 < not_before_unix {
        return Err(format!(
            "TLS certificate is not yet valid (notBefore {})",
            rfc3339(not_before_unix)
        ));
    }

    let mut dns_names = Vec::new();
    let mut ip_addresses = Vec::new();
    if let Ok(Some(san)) = leaf.subject_alternative_name() {
        for name in &san.value.general_names {
            match name {
                GeneralName::DNSName(dns) => {
                    let dns = dns.trim().trim_end_matches('.').to_lowercase();
                    if !dns.is_empty() && !dns_names.contains(&dns) {
                        dns_names.push(dns);
                    }
                }
                GeneralName::IPAddress(bytes) => {
                    let ip = match bytes.len() {
                        4 => Some(IpAddr::from([bytes[0], bytes[1], bytes[2], bytes[3]])),
                        16 => {
                            let mut octets = [0u8; 16];
                            octets.copy_from_slice(bytes);
                            Some(IpAddr::from(octets))
                        }
                        _ => None,
                    };
                    if let Some(ip) = ip {
                        let text = ip.to_string();
                        if !ip_addresses.contains(&text) {
                            ip_addresses.push(text);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if dns_names.is_empty() && ip_addresses.is_empty() {
        return Err("TLS certificate has no DNS or IP subjectAltName; clients will reject it".into());
    }

    let lifetime_secs = (not_after_unix - not_before_unix).max(1);
    let renewal_threshold_secs = (lifetime_secs / 3).clamp(
        RENEWAL_WARN_MIN_SECS.min(lifetime_secs / 2),
        RENEWAL_WARN_MAX_SECS,
    );
    let seconds_remaining = (not_after_unix - now_unix).max(0);

    let publicly_trusted = verify_public_trust(&certs[0], &certs[1..], &dns_names, &ip_addresses, now_unix);

    Ok(CertificateInfo {
        subject: leaf.subject().to_string(),
        issuer: leaf.issuer().to_string(),
        not_before: rfc3339(not_before_unix),
        not_after: rfc3339(not_after_unix),
        not_before_unix,
        not_after_unix,
        seconds_remaining,
        days_remaining: seconds_remaining / 86_400,
        renewal_threshold_secs,
        renewal_due: seconds_remaining <= renewal_threshold_secs,
        expired: false,
        dns_names,
        ip_addresses,
        publicly_trusted,
    })
}

fn verify_public_trust(
    leaf: &CertificateDer<'static>,
    intermediates: &[CertificateDer<'static>],
    dns_names: &[String],
    ip_addresses: &[String],
    now_unix: i64,
) -> bool {
    let native = rustls_native_certs::load_native_certs();
    let mut roots = RootCertStore::empty();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    if roots.is_empty() {
        return false;
    }
    let Ok(verifier) = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), crypto_provider()).build()
    else {
        return false;
    };
    let Some(name) = dns_names
        .first()
        .cloned()
        .or_else(|| ip_addresses.first().cloned())
    else {
        return false;
    };
    let Ok(server_name) = ServerName::try_from(name) else {
        return false;
    };
    let now = UnixTime::since_unix_epoch(Duration::from_secs(now_unix.max(0) as u64));
    verifier
        .verify_server_cert(leaf, intermediates, &server_name, &[], now)
        .is_ok()
}

fn read_cert_chain(path: &Path) -> Result<Vec<CertificateDer<'static>>, String> {
    let bytes = fs::read(path).map_err(|e| format!("could not read TLS certificate file: {e}"))?;
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut bytes.as_slice())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("could not parse PEM certificates: {e}"))?;
    if certs.is_empty() {
        return Err("TLS certificate file contains no PEM certificates".into());
    }
    Ok(certs)
}

fn read_private_key(path: &Path) -> Result<PrivateKeyDer<'static>, String> {
    let bytes = fs::read(path).map_err(|e| format!("could not read TLS private key file: {e}"))?;
    let mut keys = Vec::new();
    for item in rustls_pemfile::read_all(&mut bytes.as_slice()) {
        let item = item.map_err(|e| format!("could not parse TLS private key PEM: {e}"))?;
        match item {
            rustls_pemfile::Item::Pkcs1Key(key) => keys.push(PrivateKeyDer::Pkcs1(key)),
            rustls_pemfile::Item::Pkcs8Key(key) => keys.push(PrivateKeyDer::Pkcs8(key)),
            rustls_pemfile::Item::Sec1Key(key) => keys.push(PrivateKeyDer::Sec1(key)),
            _ => {}
        }
    }
    match keys.len() {
        0 => Err("TLS private key file contains no supported unencrypted PEM private key".into()),
        1 => Ok(keys.pop().unwrap()),
        _ => Err("TLS private key file contains multiple private keys; provide exactly one".into()),
    }
}

fn build_server_config(
    certs: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
) -> Result<Arc<ServerConfig>, String> {
    let mut config = ServerConfig::builder_with_provider(crypto_provider())
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|e| format!("could not enable TLS 1.2/1.3: {e}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("certificate and private key are invalid or do not match: {e}"))?;
    // This server only speaks HTTP/1.1 (axum/hyper) and WebSocket upgrades.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    // Use the provider's ordered, strong cipher suite preference.
    config.ignore_client_order = true;
    // No 0-RTT / early data: prevents replay of authenticated API requests.
    config.max_early_data_size = 0;
    config.send_half_rtt_data = false;
    Ok(Arc::new(config))
}

fn load_material(cert_path: &Path, key_path: &Path) -> Result<LoadedTls, String> {
    let stamp = file_stamp(cert_path, key_path)?;
    let certs = read_cert_chain(cert_path)?;
    let key = read_private_key(key_path)?;
    let now_unix = Utc::now().timestamp();
    let cert_info = parse_certificate_info(&certs, now_unix)?;
    let config = build_server_config(certs.clone(), key)?;
    Ok(LoadedTls {
        config,
        cert_info,
        certs,
        stamp,
    })
}

impl TlsManager {
    pub fn load(cert_path: &Path, key_path: &Path) -> Result<Arc<Self>, ServerError> {
        let (key_permissions_restricted, key_permission_warning) =
            check_key_permissions(key_path).map_err(ServerError::Tls)?;
        let loaded = load_material(cert_path, key_path).map_err(ServerError::Tls)?;
        let rustls_config = RustlsConfig::from_config(loaded.config);
        Ok(Arc::new(Self {
            rustls_config,
            cert_path: cert_path.to_path_buf(),
            key_path: key_path.to_path_buf(),
            state: Mutex::new(RuntimeState {
                cert_info: loaded.cert_info,
                certs: loaded.certs,
                stamp: loaded.stamp,
                key_permissions_restricted,
                key_permission_warning,
                last_reload_attempt: None,
                last_reload_success: None,
                last_reload_error: None,
                reload_count: 0,
            }),
            reload_lock: tokio::sync::Mutex::new(()),
            poll_interval: TLS_RENEWAL_POLL,
        }))
    }

    pub fn rustls_config(&self) -> RustlsConfig {
        self.rustls_config.clone()
    }

    /// The live axum-server TLS configuration; can be swapped atomically by
    /// `reload_now` while the listener keeps running.
    pub fn axum_config(&self) -> RustlsConfig {
        self.rustls_config.clone()
    }

    /// DER bytes of the leaf certificate currently served by the listener.
    /// Used only by the Siow Host desktop shell to pin its own WebView2
    /// connection to the local `https://127.0.0.1:<port>` listener.
    pub fn active_leaf_der(&self) -> Option<Vec<u8>> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.certs.first().map(|cert| cert.as_ref().to_vec())
    }

    pub fn diagnostics(&self) -> TlsDiagnostics {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        TlsDiagnostics {
            enabled: true,
            cert: Some(state.cert_info.clone()),
            key_permissions_restricted: state.key_permissions_restricted,
            key_permission_warning: state.key_permission_warning.clone(),
            last_reload_attempt: state.last_reload_attempt.clone(),
            last_reload_success: state.last_reload_success.clone(),
            last_reload_error: state.last_reload_error.clone(),
            reload_count: state.reload_count,
            renewal_poll_secs: self.poll_interval.as_secs(),
            min_version: "TLS 1.2".into(),
            max_version: "TLS 1.3".into(),
        }
    }

    /// Force a reload from the configured certificate/key files. On failure
    /// the previous certificate stays active and the error is recorded in
    /// diagnostics.
    pub async fn reload_now(self: &Arc<Self>) -> Result<CertificateInfo, String> {
        let _guard = self.reload_lock.lock().await;
        let attempt = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
        match load_material(&self.cert_path, &self.key_path) {
            Ok(loaded) => {
                self.rustls_config.reload_from_config(loaded.config);
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                state.cert_info = loaded.cert_info.clone();
                state.certs = loaded.certs;
                state.stamp = loaded.stamp;
                state.last_reload_attempt = Some(attempt.clone());
                state.last_reload_success = Some(attempt);
                state.last_reload_error = None;
                state.reload_count += 1;
                Ok(state.cert_info.clone())
            }
            Err(error) => {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                state.last_reload_attempt = Some(attempt);
                state.last_reload_error = Some(error.clone());
                Err(error)
            }
        }
    }

    /// Reload only if the certificate or key file metadata changed.
    pub async fn reload_if_changed(self: &Arc<Self>) -> Result<bool, String> {
        let current = file_stamp(&self.cert_path, &self.key_path)?;
        {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.stamp == current {
                return Ok(false);
            }
        }
        self.reload_now().await?;
        Ok(true)
    }

    /// Poll certificate/key files for renewal until shutdown. The task holds a
    /// clone of the manager and exits on cancellation.
    pub fn spawn_watcher(self: &Arc<Self>, cancel: CancellationToken) {
        self.spawn_watcher_with_interval(cancel, self.poll_interval);
    }

    /// Same as `spawn_watcher` with an explicit poll interval (used by tests
    /// to exercise automatic renewal detection without waiting 30 seconds).
    pub fn spawn_watcher_with_interval(self: &Arc<Self>, cancel: CancellationToken, interval: Duration) {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = ticker.tick() => {
                        match manager.reload_if_changed().await {
                            Ok(true) => {
                                let d = manager.diagnostics();
                                if let Some(cert) = d.cert {
                                    tracing::info!(
                                        "TLS certificate hot-reloaded (reload #{}, notAfter {}, renewal_due={})",
                                        d.reload_count,
                                        cert.not_after,
                                        cert.renewal_due
                                    );
                                }
                            }
                            Ok(false) => {}
                            Err(e) => {
                                tracing::error!(
                                    "TLS certificate reload failed; keeping the previous certificate active: {e}"
                                );
                            }
                        }
                    }
                }
            }
        });
    }

    /// Perform a real TLS handshake + HTTP `/api/health` request against the
    /// local listener. Public trust is verified against the OS trust store
    /// first; if that does not apply (for example an internal test CA), the
    /// probe falls back to verifying the active chain only, which is reported
    /// separately and never upgrades `publicly_trusted`.
    pub fn probe_local(&self, connect_ip: IpAddr, port: u16) -> TlsProbe {
        let (cert_info, certs) = {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (state.cert_info.clone(), state.certs.clone())
        };
        let target = SocketAddr::new(connect_ip, port);
        let server_name = cert_info
            .dns_names
            .first()
            .cloned()
            .or_else(|| cert_info.ip_addresses.first().cloned());
        let Some(name) = server_name.clone() else {
            return TlsProbe {
                tcp_connected: false,
                tls_handshake_ok: false,
                http_health_ok: false,
                publicly_trusted: false,
                verified_against_active_chain: false,
                server_name: None,
                http_status: None,
                error: Some("active certificate has no usable subjectAltName".into()),
                cert: Some(cert_info),
            };
        };

        // 1. Strict public verification using the OS/native trust store.
        let native = rustls_native_certs::load_native_certs();
        let mut public_roots = RootCertStore::empty();
        for cert in native.certs {
            let _ = public_roots.add(cert);
        }
        let public_attempt = if !public_roots.is_empty() {
            probe_once(
                target,
                &name,
                some_root_config(public_roots),
            )
        } else {
            ProbeAttempt::err("no OS trust anchors available")
        };

        if public_attempt.tcp_connected && public_attempt.tls_handshake_ok && public_attempt.http_health_ok {
            return TlsProbe {
                tcp_connected: true,
                tls_handshake_ok: true,
                http_health_ok: true,
                publicly_trusted: true,
                verified_against_active_chain: false,
                server_name: Some(name),
                http_status: public_attempt.http_status,
                error: None,
                cert: Some(cert_info),
            };
        }

        // 2. Verify the active server chain exclusively for local diagnostics.
        let mut pinned_roots = RootCertStore::empty();
        if let Some(anchor) = certs.last() {
            let _ = pinned_roots.add(anchor.clone());
        }
        let pinned_attempt = probe_once(target, &name, some_root_config(pinned_roots));

        let error: Option<String> = if public_attempt.tcp_connected && !public_attempt.tls_handshake_ok {
            Some(format!(
                "public trust validation failed: {}; active-chain validation {}",
                public_attempt.error.as_deref().unwrap_or("TLS handshake failed"),
                if pinned_attempt.tls_handshake_ok && pinned_attempt.http_health_ok {
                    "succeeded (certificate is not publicly trusted)"
                } else {
                    "also failed"
                }
            ))
        } else {
            public_attempt
                .error
                .or(pinned_attempt.error)
                .or_else(|| Some("TLS health probe failed".into()))
        };

        TlsProbe {
            tcp_connected: public_attempt.tcp_connected || pinned_attempt.tcp_connected,
            tls_handshake_ok: pinned_attempt.tls_handshake_ok,
            http_health_ok: pinned_attempt.http_health_ok,
            publicly_trusted: false,
            verified_against_active_chain: pinned_attempt.tls_handshake_ok && pinned_attempt.http_health_ok,
            server_name: Some(name),
            http_status: pinned_attempt.http_status.or(public_attempt.http_status),
            error,
            cert: Some(cert_info),
        }
    }
}

fn some_root_config(roots: RootCertStore) -> Arc<ClientConfig> {
    let config = ClientConfig::builder_with_provider(crypto_provider())
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .expect("TLS 1.2/1.3 supported by provider")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(config)
}

struct ProbeAttempt {
    tcp_connected: bool,
    tls_handshake_ok: bool,
    http_health_ok: bool,
    http_status: Option<u16>,
    error: Option<String>,
}

impl ProbeAttempt {
    fn err(message: &str) -> Self {
        Self {
            tcp_connected: false,
            tls_handshake_ok: false,
            http_health_ok: false,
            http_status: None,
            error: Some(message.to_string()),
        }
    }
}

fn probe_once(target: SocketAddr, server_name: &str, config: Arc<ClientConfig>) -> ProbeAttempt {
    let stream = match TcpStream::connect_timeout(&target, Duration::from_millis(1500)) {
        Ok(s) => s,
        Err(e) => {
            return ProbeAttempt {
                tcp_connected: false,
                tls_handshake_ok: false,
                http_health_ok: false,
                http_status: None,
                error: Some(format!("TCP connect failed: {e}")),
            };
        }
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));
    let Ok(name) = ServerName::try_from(server_name.to_string()) else {
        return ProbeAttempt {
            tcp_connected: true,
            tls_handshake_ok: false,
            http_health_ok: false,
            http_status: None,
            error: Some("certificate SAN is not a valid TLS server name".into()),
        };
    };
    let conn = match rustls::ClientConnection::new(config, name) {
        Ok(c) => c,
        Err(e) => {
            return ProbeAttempt {
                tcp_connected: true,
                tls_handshake_ok: false,
                http_health_ok: false,
                http_status: None,
                error: Some(format!("TLS client setup failed: {e}")),
            };
        }
    };
    let mut tls = rustls::StreamOwned::new(conn, stream);
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: {server_name}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if let Err(e) = tls.write_all(request.as_bytes()).and_then(|_| tls.flush()) {
        return ProbeAttempt {
            tcp_connected: true,
            tls_handshake_ok: false,
            http_health_ok: false,
            http_status: None,
            error: Some(format!("TLS handshake/request failed: {}", sanitize_probe_error(&e.to_string()))),
        };
    }
    let mut response = Vec::new();
    let mut buf = [0u8; 2048];
    loop {
        match tls.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                response.extend_from_slice(&buf[..n]);
                if response.len() >= 16 * 1024 {
                    break;
                }
                if response.windows(4).any(|w| w == b"\r\n\r\n") {
                    // Enough for the health endpoint; avoid waiting for a
                    // keep-alive timeout if the peer ignores Connection: close.
                    let text = String::from_utf8_lossy(&response);
                    if text.contains("\"ok\":true") || text.contains("\"ok\": true") {
                        break;
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                if response.is_empty() {
                    return ProbeAttempt {
                        tcp_connected: true,
                        tls_handshake_ok: false,
                        http_health_ok: false,
                        http_status: None,
                        error: Some("TLS handshake/response timed out".into()),
                    };
                }
                break;
            }
            Err(e) => {
                if response.is_empty() {
                    return ProbeAttempt {
                        tcp_connected: true,
                        tls_handshake_ok: false,
                        http_health_ok: false,
                        http_status: None,
                        error: Some(format!("TLS read failed: {}", sanitize_probe_error(&e.to_string()))),
                    };
                }
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&response);
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok());
    let http_ok = status == Some(200) && text.contains("\"ok\":true");
    ProbeAttempt {
        tcp_connected: true,
        tls_handshake_ok: true,
        http_health_ok: http_ok,
        http_status: status,
        error: if http_ok {
            None
        } else {
            Some(format!(
                "TLS handshake succeeded but /api/health did not return 200 ok (status {:?})",
                status
            ))
        },
    }
}

fn sanitize_probe_error(message: &str) -> String {
    message
        .chars()
        .filter(|c| !c.is_control())
        .take(240)
        .collect()
}
