//! Host / server administration Tauri commands. These are only compiled into the
//! Siow Host (`host-edition` feature); the Siow Client binary does not contain or
//! register any of them.

use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};
use tokio::sync::Mutex;

use crate::commands::app_data_dir;
use crate::server::models::*;
use crate::server::util::{now_iso, validate_display_name, validate_password, validate_username};
use crate::server::{start_server, ServerHandle};

#[derive(Default)]
pub struct HostState {
    server: Mutex<Option<ServerHandle>>,
    /// Host app WebView2 certificate pin for the local `https://127.0.0.1:<port>`
    /// listener. Present only while a TLS server is running in this process.
    #[cfg(windows)]
    local_tls: std::sync::RwLock<Option<LocalTlsTarget>>,
}

#[cfg(windows)]
struct LocalTlsTarget {
    port: u16,
    manager: std::sync::Arc<crate::server::tls::TlsManager>,
}

#[cfg(windows)]
impl HostState {
    fn local_tls_target<R>(&self, f: impl FnOnce(u16, &crate::server::tls::TlsManager) -> R) -> Option<R> {
        let guard = self.local_tls.read().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|target| f(target.port, target.manager.as_ref()))
    }
}

pub(crate) fn server_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("server");
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create server data directory: {e}"))?;
    Ok(dir)
}

#[cfg(windows)]
fn hidden_command(program: &str) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new(program);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(not(windows))]
fn hidden_command(program: &str) -> Command {
    Command::new(program)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStartResult {
    pub info: ServerInfo,
    pub stats: Value,
    pub already_running: bool,
    pub token: Option<String>,
    pub user: Option<UserDto>,
}

fn clean_info(info: &ServerInfo) -> ServerInfo {
    let mut i = info.clone();
    i.bootstrap_token = None;
    i
}

#[tauri::command]
pub async fn host_start(
    app: AppHandle,
    state: State<'_, HostState>,
    config: HostConfig,
) -> Result<HostStartResult, String> {
    let mut guard = state.server.lock().await;
    if let Some(handle) = guard.as_mut() {
        if let Some(limit) = config.max_users {
            let info = handle.state.set_max_users(limit)?;
            handle.info.max_users = info.max_users;
        }
        return Ok(HostStartResult {
            info: clean_info(&handle.info),
            stats: handle.state.stats(),
            already_running: true,
            token: None,
            user: None,
        });
    }

    let data_dir = server_data_dir(&app)?;
    let bind_addr = if config.bind_addr.trim().is_empty() {
        DEFAULT_BIND_ADDR.to_string()
    } else {
        config.bind_addr.trim().to_string()
    };
    let port = config.port;
    if port == 0 {
        return Err("invalid configuration: port must be between 1 and 65535".into());
    }
    let max_upload_mb = config.max_upload_mb.unwrap_or(100);
    if !(1..=4096).contains(&max_upload_mb) {
        return Err("invalid configuration: maximum attachment size must be between 1 and 4096 MB".into());
    }
    let server_name = config.server_name.trim().to_string();
    if server_name.is_empty() || server_name.chars().count() > 48 {
        return Err("invalid configuration: server name must be 1-48 characters".into());
    }
    let public_endpoint = match config
        .public_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            normalize_public_endpoint(raw)
                .map_err(|e| format!("invalid configuration: {e}"))?,
        ),
        None => None,
    };
    let max_users = config.max_users.unwrap_or(DEFAULT_MAX_USERS);
    validate_member_limit(max_users).map_err(|e| format!("invalid configuration: {e}"))?;

    let tls_cert = config
        .tls_cert
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let tls_key = config
        .tls_key
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let bootstrap = match (
        config.owner_username.as_ref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        config.owner_password.clone().filter(|s| !s.is_empty()),
        config
            .owner_display_name
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
    ) {
        (Some(username), Some(password), display) => {
            validate_username(&username).map_err(|e| format!("invalid configuration: {e}"))?;
            validate_password(&password).map_err(|e| format!("invalid configuration: {e}"))?;
            let display_name = display.unwrap_or_else(|| username.clone());
            validate_display_name(&display_name).map_err(|e| format!("invalid configuration: {e}"))?;
            Some(BootstrapOwner {
                username,
                display_name,
                password,
            })
        }
        (None, None, _) => None,
        _ => {
            return Err(
                "invalid configuration: owner username, display name and password are required for first-time setup"
                    .into(),
            )
        }
    };

    let max_music_sessions = config.max_music_sessions.unwrap_or(2);
    if !(1..=8).contains(&max_music_sessions) {
        return Err(
            "invalid configuration: maximum concurrent music sessions must be between 1 and 8"
                .into(),
        );
    }
    let music_allow_http_hosts = config
        .music_allow_http_hosts
        .unwrap_or_default()
        .into_iter()
        .map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .collect::<Vec<_>>();
    for host in &music_allow_http_hosts {
        let valid = host.len() <= 253
            && !host.contains('/')
            && !host.contains(':')
            && !host.contains('@')
            && !host.chars().any(|c| c.is_whitespace() || c.is_control());
        if !valid {
            return Err(format!(
                "invalid configuration: invalid music HTTP host exception '{}'",
                host.escape_default()
            ));
        }
    }
    // Optional Jamendo API client id: never logged or exposed to clients.
    let jamendo_client_id = match config.jamendo_client_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                let valid = trimmed.len() <= 128
                    && trimmed
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
                if !valid {
                    return Err(
                        "invalid configuration: jamendo_client_id must be 1-128 characters using letters, digits, '-', '_' or '.'"
                            .into(),
                    );
                }
                Some(trimmed.to_string())
            }
        }
        None => None,
    };
    // Optional online GIF provider ("giphy" or "tenor") and server-side key.
    // Online GIF search is disabled unless a supported provider AND a key are
    // configured; neither the provider key nor provider errors with secrets are
    // ever exposed to clients.
    let gif_provider = match config.gif_provider {
        Some(raw) => {
            let normalized = raw.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                None
            } else if normalized == "giphy" || normalized == "tenor" {
                Some(normalized)
            } else {
                return Err(
                    "invalid configuration: gif_provider must be 'giphy' or 'tenor'".into(),
                );
            }
        }
        None => None,
    };
    let gif_api_key = match config.gif_api_key {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                let valid = trimmed.len() <= 200
                    && trimmed
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
                if !valid {
                    return Err(
                        "invalid configuration: gif_api_key must be 1-200 characters using letters, digits, '-', '_' or '.'"
                            .into(),
                    );
                }
                Some(trimmed.to_string())
            }
        }
        None => None,
    };
    let options = ServerOptions {
        data_dir,
        bind_addr,
        port,
        server_name,
        public_endpoint,
        max_users,
        max_upload_bytes: max_upload_mb * 1024 * 1024,
        tls_cert,
        tls_key,
        bootstrap_owner: bootstrap,
        music: MusicOptions {
            max_sessions: max_music_sessions,
            allow_http_hosts: music_allow_http_hosts,
            jamendo_client_id,
            ..MusicOptions::default()
        },
        gifs: GifOptions {
            provider: gif_provider,
            api_key: gif_api_key,
            ..GifOptions::default()
        },
        profile: Default::default(),
    };

    let mut handle = start_server(options).await.map_err(|e| e.to_string())?;
    // An explicitly configured member limit is applied to the persisted server
    // settings on every start, so edits saved while the server was stopped take
    // effect for existing databases too (lowering never removes members).
    if let Some(limit) = config.max_users {
        let info = handle.state.set_max_users(limit)?;
        handle.info.max_users = info.max_users;
    }
    let info = clean_info(&handle.info);
    let stats = handle.state.stats();
    let token = handle.info.bootstrap_token.clone();
    let user = handle
        .info
        .owner
        .clone()
        .map(|mut u| {
            u.online = false;
            u
        });
    #[cfg(windows)]
    let local_tls = if handle.info.tls {
        handle.state.tls.clone().map(|manager| LocalTlsTarget {
            port: handle.info.port,
            manager,
        })
    } else {
        None
    };
    *guard = Some(handle);
    #[cfg(windows)]
    {
        let mut pin = state.local_tls.write().unwrap_or_else(|e| e.into_inner());
        *pin = local_tls;
    }
    Ok(HostStartResult {
        info,
        stats,
        already_running: false,
        token,
        user,
    })
}

#[tauri::command]
pub async fn host_stop(state: State<'_, HostState>) -> Result<(), String> {
    let handle = {
        let mut guard = state.server.lock().await;
        guard.take()
    };
    #[cfg(windows)]
    {
        let mut pin = state.local_tls.write().unwrap_or_else(|e| e.into_inner());
        *pin = None;
    }
    if let Some(handle) = handle {
        handle.stop().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn host_status(state: State<'_, HostState>) -> Result<Value, String> {
    let guard = state.server.lock().await;
    match guard.as_ref() {
        Some(handle) => Ok(json!({
            "running": true,
            "info": clean_info(&handle.info),
            "stats": handle.state.stats(),
            "uptimeSecs": handle.uptime_secs(),
        })),
        None => Ok(json!({ "running": false })),
    }
}

/// Owner-only live update of the persisted membership limit. Applies
/// immediately (new joins/voice slots follow it) and survives restarts.
#[tauri::command]
pub async fn host_set_max_users(
    state: State<'_, HostState>,
    max_users: usize,
) -> Result<ServerInfo, String> {
    let mut guard = state.server.lock().await;
    let handle = guard
        .as_mut()
        .ok_or_else(|| "the server is not running".to_string())?;
    let info = handle.state.set_max_users(max_users)?;
    handle.info.max_users = info.max_users;
    Ok(clean_info(&handle.info))
}

fn require_handle<'a>(
    guard: &'a tokio::sync::MutexGuard<'_, Option<ServerHandle>>,
) -> Result<&'a ServerHandle, String> {
    guard
        .as_ref()
        .ok_or_else(|| "the server is not running".to_string())
}

#[tauri::command]
pub async fn host_create_invite(state: State<'_, HostState>) -> Result<InviteDto, String> {
    let guard = state.server.lock().await;
    let handle = require_handle(&guard)?;
    let owner_id = handle
        .info
        .owner
        .as_ref()
        .map(|o| o.id.clone())
        .ok_or_else(|| "owner account not found".to_string())?;
    let code = handle
        .state
        .db
        .create_invite(&owner_id)
        .map_err(|e| e.to_string())?;
    Ok(InviteDto {
        code,
        created_at: now_iso(),
        expires_at: None,
        max_uses: Some(1),
        uses: 0,
        revoked_at: None,
        state: "active".into(),
        created_by_name: None,
    })
}

#[tauri::command]
pub async fn host_list_invites(state: State<'_, HostState>) -> Result<Vec<InviteDto>, String> {
    let guard = state.server.lock().await;
    let handle = require_handle(&guard)?;
    handle.state.db.list_active_invites().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn host_revoke_invite(state: State<'_, HostState>, code: String) -> Result<bool, String> {
    let guard = state.server.lock().await;
    let handle = require_handle(&guard)?;
    handle.state.db.revoke_invite(&code).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn host_users(state: State<'_, HostState>) -> Result<Vec<UserDto>, String> {
    let guard = state.server.lock().await;
    let handle = require_handle(&guard)?;
    handle.state.users_with_presence().map_err(|e| e.to_string())
}

fn check_local_http(
    port: u16,
    tls: bool,
    bind_addr: &str,
    tls_manager: Option<&crate::server::tls::TlsManager>,
) -> (bool, bool, Option<crate::server::tls::TlsProbe>) {
    use std::io::{Read, Write};
    // 0.0.0.0 accepts loopback connections; for a specific bind address test that address instead.
    let host_ip: IpAddr = match bind_addr.trim() {
        "" | "0.0.0.0" | "::" | "127.0.0.1" | "localhost" => IpAddr::from([127, 0, 0, 1]),
        other => other
            .trim_matches(|c| c == '[' || c == ']')
            .parse()
            .unwrap_or(IpAddr::from([127, 0, 0, 1])),
    };
    if tls {
        let probe = match tls_manager {
            Some(manager) => manager.probe_local(host_ip, port),
            None => crate::server::tls::TlsProbe {
                tcp_connected: false,
                tls_handshake_ok: false,
                http_health_ok: false,
                publicly_trusted: false,
                verified_against_active_chain: false,
                server_name: None,
                http_status: None,
                error: Some("TLS manager is unavailable".into()),
                cert: None,
            },
        };
        let ok = probe.tcp_connected && probe.tls_handshake_ok && probe.http_health_ok;
        return (probe.tcp_connected, ok, Some(probe));
    }
    let addr = SocketAddr::new(host_ip, port);
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(1500)) {
        Ok(s) => s,
        Err(_) => return (false, false, None),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));
    let host_header = if host_ip.is_ipv6() {
        format!("[{host_ip}]:{port}")
    } else {
        format!("{host_ip}:{port}")
    };
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return (true, false, None);
    }
    let mut buf = [0u8; 512];
    let n = stream.read(&mut buf).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..n]);
    let http_ok = text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200");
    (true, http_ok, None)
}

fn check_tcp(ip: &str, port: u16) -> bool {
    let Ok(addr_ip) = ip.parse::<IpAddr>() else {
        return false;
    };
    let addr = SocketAddr::new(addr_ip, port);
    TcpStream::connect_timeout(&addr, Duration::from_millis(1200)).is_ok()
}

fn firewall_rule_name(port: u16) -> String {
    format!("Siow Host (TCP {port})")
}

fn firewall_rule_present(port: u16) -> Option<bool> {
    let rule = format!("name={}", firewall_rule_name(port));
    match hidden_command("netsh")
        .args(["advfirewall", "firewall", "show", "rule", &rule])
        .output()
    {
        Ok(out) => Some(out.status.success()),
        Err(_) => None,
    }
}

/// Builds the PowerShell command that asks for elevation and adds the Windows Firewall
/// inbound rule for Siow's single TCP port. `Start-Process` joins an argument array with
/// spaces without quoting it, so the netsh arguments are passed as one pre-quoted string
/// (the rule name itself contains spaces and parentheses).
fn firewall_add_script(port: u16, include_public: bool) -> String {
    let profiles = if include_public {
        "private,domain,public"
    } else {
        "private,domain"
    };
    let rule_name = firewall_rule_name(port);
    format!(
        "try {{ $arguments = 'advfirewall firewall add rule name=\"{rule_name}\" dir=in action=allow enable=yes protocol=TCP localport={port} profile={profiles}'; $p = Start-Process -FilePath netsh.exe -ArgumentList $arguments -Verb RunAs -PassThru -Wait -ErrorAction Stop; exit $p.ExitCode }} catch {{ Write-Error $_.Exception.Message; exit 1 }}"
    )
}

fn network_profiles() -> Vec<Value> {
    let script = "Get-NetConnectionProfile | Select-Object Name,InterfaceAlias,NetworkCategory | ConvertTo-Json -Compress";
    let out = hidden_command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout);
            let text = text.trim().trim_start_matches('\u{feff}');
            match serde_json::from_str::<Value>(text) {
                Ok(Value::Array(a)) => a,
                Ok(v @ Value::Object(_)) => vec![v],
                _ => vec![],
            }
        }
        _ => vec![],
    }
}

#[tauri::command]
pub async fn host_diagnostics(state: State<'_, HostState>) -> Result<Value, String> {
    let (running, info, stats, tls_manager) = {
        let guard = state.server.lock().await;
        match guard.as_ref() {
            Some(h) => (
                true,
                Some(clean_info(&h.info)),
                h.state.stats(),
                h.state.tls.clone(),
            ),
            None => (false, None, Value::Null, None),
        }
    };
    if !running {
        return Ok(json!({ "running": false }));
    }
    let info = info.unwrap();
    tokio::task::spawn_blocking(move || {
        let (local_tcp, local_http, tls_probe) =
            check_local_http(info.port, info.tls, &info.bind_addr, tls_manager.as_deref());
        let tls_diagnostics = tls_manager.as_ref().map(|m| m.diagnostics());
        let lan_checks: Vec<Value> = info
            .lan_urls
            .iter()
            .map(|a| {
                json!({
                    "ip": a.ip,
                    "url": a.url,
                    "interface": a.interface,
                    "kind": a.kind,
                    "tcpReachable": check_tcp(&a.ip, info.port),
                })
            })
            .collect();
        let firewall_rule = firewall_rule_present(info.port);
        let profiles = network_profiles();
        let any_public = profiles.iter().any(|p| {
            p.get("NetworkCategory")
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case("public") || s == "0")
                .unwrap_or(false)
        });
        json!({
            "running": true,
            "port": info.port,
            "bindAddr": info.bind_addr,
            "tls": info.tls,
            "dataDir": info.data_dir,
            "filesDir": info.files_dir,
            "dbPath": info.db_path,
            "localTcpListening": local_tcp,
            "localHttpHealthy": local_http,
            "tlsProbe": tls_probe,
            "tlsDiagnostics": tls_diagnostics,
            "lanChecks": lan_checks,
            "firewallRulePresent": firewall_rule,
            "firewallRuleName": firewall_rule_name(info.port),
            "networkProfiles": profiles,
            "hasPublicProfile": any_public,
            "stats": stats,
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Re-read the configured TLS certificate/key files on demand (for example
/// right after an ACME client renews them) without restarting the server.
/// Returns `{ ok, cert?, error?, diagnostics }`; on failure the previous
/// certificate stays active.
#[tauri::command]
pub async fn host_reload_tls(state: State<'_, HostState>) -> Result<Value, String> {
    let manager = {
        let guard = state.server.lock().await;
        let handle = require_handle(&guard)?;
        handle.state.tls.clone()
    };
    let Some(manager) = manager else {
        return Err("HTTPS/TLS is not enabled on this server".into());
    };
    match manager.reload_now().await {
        Ok(cert) => Ok(json!({
            "ok": true,
            "cert": cert,
            "diagnostics": manager.diagnostics(),
        })),
        Err(error) => Ok(json!({
            "ok": false,
            "error": error,
            "diagnostics": manager.diagnostics(),
        })),
    }
}

#[tauri::command]
pub async fn host_add_firewall_rule(port: u16, include_public: Option<bool>) -> Result<String, String> {
    if !(1024..=65535).contains(&port) {
        return Err("invalid port: expected 1024-65535".into());
    }
    let include_public = include_public.unwrap_or(false);
    let script = firewall_add_script(port, include_public);
    let rule_name = firewall_rule_name(port);
    let output = tokio::task::spawn_blocking(move || {
        hidden_command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("could not launch PowerShell: {e}"))?;
    if output.status.success() {
        Ok(format!("Firewall rule '{rule_name}' was added (TCP {port})."))
    } else {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if err.is_empty() && out.is_empty() {
            "The firewall rule was not added (the UAC prompt may have been cancelled).".into()
        } else {
            format!("The firewall rule was not added: {err} {out}").trim().to_string()
        })
    }
}

#[tauri::command]
pub async fn get_public_ip() -> Result<Option<String>, String> {
    let output = tokio::task::spawn_blocking(|| {
        hidden_command("curl")
            .args(["-s", "--max-time", "6", "https://api.ipify.org"])
            .output()
    })
    .await
    .map_err(|e| e.to_string())?;
    match output {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if text.parse::<IpAddr>().is_ok() {
                Ok(Some(text))
            } else {
                Ok(None)
            }
        }
        _ => Ok(None),
    }
}

// ============================================================================
// Siow Host local WebView2 certificate pinning
// ============================================================================
//
// The Siow Host window is both the server console and a regular client.
// Its local session talks to `https://127.0.0.1:<port>` so it works even when
// the router has no NAT loopback and no public domain resolves locally. A
// publicly trusted certificate is normally issued for a domain or the public
// IP, so it cannot validate for `127.0.0.1`. Instead of weakening validation
// globally, the Host app pins its own WebView2 to the exact leaf certificate
// currently served by the in-process Siow server:
//   * only https/wss requests to 127.0.0.1 on the running server's port;
//   * only when the presented leaf certificate matches the active configured
//     certificate byte-for-byte (reload updates the pin automatically);
//   * every other certificate error is cancelled and remote endpoints are
//     never affected.
// Remote clients (Siow Client, browsers) keep normal OS trust-store and
// hostname validation with no bypass.

#[cfg(windows)]
pub(crate) fn install_local_tls_pin(app: &AppHandle) {
    use tauri::Manager;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{CoTaskMemPWSTR, ServerCertificateErrorDetectedEventHandler};
    use windows_core::{Interface, PWSTR};

    let Some(window) = app.get_webview_window("main") else {
        tracing::warn!("Siow Host: main window not found; local TLS pinning was not installed");
        return;
    };
    let app_handle = app.clone();
    let result = window.with_webview(move |platform| {
        let controller = platform.controller();
        let webview = match unsafe { controller.CoreWebView2() } {
            Ok(w) => w,
            Err(e) => {
                tracing::warn!("Siow Host: could not access WebView2 for local TLS pinning: {e}");
                return;
            }
        };
        let webview14 = match webview.cast::<ICoreWebView2_14>() {
            Ok(w) => w,
            Err(e) => {
                tracing::warn!("Siow Host: WebView2 runtime has no certificate-error API: {e}");
                return;
            }
        };
        let handler = ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_sender, args| {
            let Some(args) = args else { return Ok(()) };
            let deny = || {
                let _ = unsafe { args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL) };
            };
            let mut uri_raw = PWSTR::null();
            if unsafe { args.RequestUri(&mut uri_raw) }.is_err() {
                deny();
                return Ok(());
            }
            let request_uri = CoTaskMemPWSTR::from(uri_raw).to_string();
            let cert = match unsafe { args.ServerCertificate() } {
                Ok(c) => c,
                Err(_) => {
                    deny();
                    return Ok(());
                }
            };
            let mut pem_raw = PWSTR::null();
            if unsafe { cert.ToPemEncoding(&mut pem_raw) }.is_err() {
                deny();
                return Ok(());
            }
            let cert_pem = CoTaskMemPWSTR::from(pem_raw).to_string();
            let allowed = app_handle
                .state::<HostState>()
                .local_tls_target(|port, manager| {
                    manager
                        .active_leaf_der()
                        .map(|leaf| local_pin_allows(&request_uri, &cert_pem, port, &leaf))
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            if allowed {
                // WebView2 caches ALWAYS_ALLOW per host and certificate, so this
                // is logged once per active certificate, not once per request.
                tracing::info!(
                    "Siow Host: pinned WebView2 to the active local Siow server certificate"
                );
                let _ = unsafe {
                    args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW)
                };
            } else {
                tracing::warn!(
                    "Siow Host: rejected an unexpected WebView2 certificate error (endpoint is not the configured local Siow server)"
                );
                deny();
            }
            Ok(())
        }));
        let mut token = 0i64;
        if let Err(e) = unsafe { webview14.add_ServerCertificateErrorDetected(&handler, &mut token) } {
            tracing::warn!("Siow Host: could not install WebView2 certificate handler: {e}");
        }
    });
    if let Err(e) = result {
        tracing::warn!("Siow Host: local TLS pinning setup failed: {e}");
    }
}

/// Pure decision used by the WebView2 certificate-error callback.
#[cfg(windows)]
fn local_pin_allows(request_uri: &str, cert_pem: &str, port: u16, active_leaf_der: &[u8]) -> bool {
    if active_leaf_der.is_empty() {
        return false;
    }
    let Ok(url) = tauri::Url::parse(request_uri) else {
        return false;
    };
    if !matches!(url.scheme(), "https" | "wss") {
        return false;
    }
    if url.host_str() != Some("127.0.0.1") {
        return false;
    }
    if url.port() != Some(port) {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let mut cursor = cert_pem.as_bytes();
    let Some(Ok(cert)) = rustls_pemfile::certs(&mut cursor).next() else {
        return false;
    };
    cert.as_ref() == active_leaf_der
}

#[cfg(all(test, windows))]
mod local_tls_pin_tests {
    use super::local_pin_allows;

    fn test_cert() -> (Vec<u8>, String) {
        let params = rcgen::CertificateParams::new(vec!["127.0.0.1".to_string()]).unwrap();
        let key = rcgen::KeyPair::generate().unwrap();
        let cert = params.self_signed(&key).unwrap();
        (cert.der().as_ref().to_vec(), cert.pem())
    }

    #[test]
    fn pin_allows_only_exact_certificate_on_own_loopback_listener() {
        let (der, pem) = test_cert();
        assert!(local_pin_allows("https://127.0.0.1:8787/api/health", &pem, 8787, &der));
        assert!(local_pin_allows("wss://127.0.0.1:8787/ws", &pem, 8787, &der));
        assert!(!local_pin_allows("https://127.0.0.1:9999/api/health", &pem, 8787, &der));
        assert!(!local_pin_allows("https://127.0.0.2:8787/api/health", &pem, 8787, &der));
        assert!(!local_pin_allows("https://example.com:8787/api/health", &pem, 8787, &der));
        assert!(!local_pin_allows("http://127.0.0.1:8787/api/health", &pem, 8787, &der));
        assert!(!local_pin_allows("https://user@127.0.0.1:8787/api/health", &pem, 8787, &der));
        let (other_der, _) = test_cert();
        assert!(!local_pin_allows("https://127.0.0.1:8787/api/health", &pem, 8787, &other_der));
        assert!(!local_pin_allows("https://127.0.0.1:8787/api/health", "not a certificate", 8787, &der));
        assert!(!local_pin_allows("https://127.0.0.1:8787/api/health", &pem, 8787, &[]));
    }
}
