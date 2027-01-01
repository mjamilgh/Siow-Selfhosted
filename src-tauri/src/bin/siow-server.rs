//! Standalone headless Siow server. Useful for LAN hosting on a machine without
//! the desktop UI and for automated integration tests.

use std::path::PathBuf;

use siow_lib::server::models::{
    normalize_public_endpoint, BootstrapOwner, GifOptions, MusicOptions, ServerOptions,
    DEFAULT_BIND_ADDR, DEFAULT_MAX_USERS, DEFAULT_PORT,
};
use siow_lib::server::start_server;

/// Parses `--max-upload-mb`; the server accepts at most 4 GiB (4096 MiB).
fn parse_max_upload_mb(raw: &str) -> Option<u64> {
    raw.trim()
        .parse::<u64>()
        .ok()
        .filter(|n| (1..=4096).contains(n))
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

/// Collects every occurrence of `--name value` (or `--name=value`).
fn arg_values(args: &[String], name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let prefix = format!("{name}=");
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            if let Some(v) = args.get(i + 1) {
                out.push(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = args[i].strip_prefix(&prefix) {
            out.push(v.to_string());
        }
        i += 1;
    }
    out
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let default_data = dirs_data_dir();
    let data_dir = arg_value(&args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or(default_data);
    let port: u16 = arg_value(&args, "--port")
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let bind_addr = arg_value(&args, "--bind").unwrap_or_else(|| DEFAULT_BIND_ADDR.into());
    let server_name = arg_value(&args, "--name").unwrap_or_else(|| "Siow".into());
    let public_endpoint = match arg_value(&args, "--public-endpoint") {
        Some(raw) if !raw.trim().is_empty() => match normalize_public_endpoint(&raw) {
            Ok(value) => Some(value),
            Err(e) => {
                eprintln!("--public-endpoint is invalid: {e}");
                std::process::exit(2);
            }
        },
        _ => None,
    };
    let max_upload_mb: u64 = match arg_value(&args, "--max-upload-mb") {
        Some(raw) => match parse_max_upload_mb(&raw) {
            Some(n) => n,
            None => {
                eprintln!("--max-upload-mb must be an integer between 1 and 4096");
                std::process::exit(2);
            }
        },
        None => 100,
    };
    let max_music_sessions: usize = match arg_value(&args, "--music-max-sessions") {
        Some(raw) => match raw.parse::<usize>() {
            Ok(n) if (1..=8).contains(&n) => n,
            _ => {
                eprintln!("--music-max-sessions must be an integer between 1 and 8");
                std::process::exit(2);
            }
        },
        None => 2,
    };
    let music_allow_http_hosts: Vec<String> = arg_values(&args, "--music-allow-http-host")
        .into_iter()
        .map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .collect();
    // Optional Jamendo API client id. Only used server-side; never printed.
    let jamendo_client_id: Option<String> = match arg_value(&args, "--jamendo-client-id") {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                let valid = trimmed.len() <= 128
                    && trimmed
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
                if !valid {
                    eprintln!(
                        "--jamendo-client-id must be 1-128 characters using letters, digits, '-', '_' or '.'"
                    );
                    std::process::exit(2);
                }
                Some(trimmed)
            }
        }
        None => None,
    };

    let owner_username = arg_value(&args, "--owner-user");
    let owner_password = arg_value(&args, "--owner-pass");
    let owner_display = arg_value(&args, "--owner-display").unwrap_or_else(|| "Owner".into());
    let bootstrap_owner = match (owner_username, owner_password) {
        (Some(username), Some(password)) => Some(BootstrapOwner {
            username,
            display_name: owner_display,
            password,
        }),
        _ => None,
    };

    let options = ServerOptions {
        data_dir,
        bind_addr,
        port,
        server_name,
        public_endpoint,
        max_users: DEFAULT_MAX_USERS,
        max_upload_bytes: max_upload_mb
            .checked_mul(1024 * 1024)
            .expect("validated max upload size fits in u64"),
        tls_cert: arg_value(&args, "--tls-cert").map(PathBuf::from),
        tls_key: arg_value(&args, "--tls-key").map(PathBuf::from),
        bootstrap_owner,
        music: MusicOptions {
            max_sessions: max_music_sessions,
            allow_http_hosts: music_allow_http_hosts,
            jamendo_client_id,
            ..MusicOptions::default()
        },
        gifs: GifOptions::default(),
        profile: Default::default(),
    };

    let handle = match start_server(options).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("Siow server failed to start: {e}");
            std::process::exit(1);
        }
    };
    let mut info = handle.info.clone();
    info.bootstrap_token = None;
    println!("SIOW_READY {}", serde_json::to_string(&info).unwrap());
    eprintln!(
        "Siow server listening on {} (LAN addresses: {})",
        info.local_url,
        info.lan_urls
            .iter()
            .map(|a| a.url.clone())
            .collect::<Vec<_>>()
            .join(", ")
    );
    let _ = tokio::signal::ctrl_c().await;
    eprintln!("Stopping Siow server...");
    handle.stop().await;
}

fn dirs_data_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        // Same per-user server data directory as the Siow Host desktop app.
        PathBuf::from(appdata).join("com.siow.host").join("server")
    } else {
        PathBuf::from("./siow-data")
    }
}

#[cfg(test)]
mod tests {
    use super::parse_max_upload_mb;

    #[test]
    fn max_upload_mb_is_validated_without_overflow() {
        assert_eq!(parse_max_upload_mb("100"), Some(100));
        assert_eq!(parse_max_upload_mb("1"), Some(1));
        assert_eq!(parse_max_upload_mb("4096"), Some(4096));
        assert_eq!(parse_max_upload_mb("0"), None);
        assert_eq!(parse_max_upload_mb("4097"), None);
        assert_eq!(parse_max_upload_mb("18446744073709551615"), None);
        assert_eq!(parse_max_upload_mb("abc"), None);
        assert_eq!(parse_max_upload_mb("-5"), None);
    }
}
