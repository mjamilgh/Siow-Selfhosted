//! Test-only fixture server for `e2e/music.e2e.mjs`.
//!
//! Starts the real Siow server with the music fetcher test hooks enabled
//! (`allow_private_network` plus a resolver override for the fixture hostname)
//! so the browser E2E can point the Music panel at local HTTP audio fixtures.
//!
//! This is a Cargo example: it is never compiled into the desktop app, the
//! `siow-server` binary or any installer, and production URL validation is
//! unchanged. The normal server entry points (`siow-server` CLI and host
//! commands) always use `MusicTestHooks::default()`.

use std::net::IpAddr;
use std::path::PathBuf;

use siow_lib::server::models::{
    BootstrapOwner, GifOptions, MusicOptions, MusicTestHooks, ServerOptions, DEFAULT_BIND_ADDR,
    DEFAULT_PORT,
};
use siow_lib::server::start_server;

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let data_dir = arg_value(&args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("siow-music-test-server"));
    let port: u16 = arg_value(&args, "--port")
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let bind_addr = arg_value(&args, "--bind").unwrap_or_else(|| DEFAULT_BIND_ADDR.into());
    let server_name = arg_value(&args, "--name").unwrap_or_else(|| "Siow Music Test Server".into());
    let max_upload_mb: u64 = arg_value(&args, "--max-upload-mb")
        .and_then(|v| v.parse().ok())
        .unwrap_or(10);
    let max_music_sessions: usize = arg_value(&args, "--music-max-sessions")
        .and_then(|v| v.parse().ok())
        .unwrap_or(2);
    let music_read_timeout_ms: u64 = arg_value(&args, "--music-read-timeout-ms")
        .and_then(|v| v.parse().ok())
        .unwrap_or(4000);
    let fixture_host = arg_value(&args, "--music-test-host")
        .map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "music.test".into());
    let mut provider_overrides: Vec<(String, String)> = Vec::new();
    {
        let mut i = 0usize;
        while i < args.len() {
            if args[i] == "--music-provider" {
                if let Some(spec) = args.get(i + 1) {
                    if let Some((id, base)) = spec.split_once('=') {
                        let id = id.trim().to_ascii_lowercase();
                        let base = base.trim().to_string();
                        if !id.is_empty() && !base.is_empty() {
                            provider_overrides.push((id, base));
                        }
                    }
                }
                i += 2;
                continue;
            }
            i += 1;
        }
    }
    let search_ttl_ms: Option<u64> = arg_value(&args, "--music-search-ttl-ms")
        .and_then(|v| v.parse().ok());
    let jamendo_client_id: Option<String> =
        arg_value(&args, "--jamendo-client-id").filter(|v| !v.trim().is_empty());

    let bootstrap_owner = match (arg_value(&args, "--owner-user"), arg_value(&args, "--owner-pass")) {
        (Some(username), Some(password)) => Some(BootstrapOwner {
            username,
            display_name: arg_value(&args, "--owner-display").unwrap_or_else(|| "Owner".into()),
            password,
        }),
        _ => None,
    };

    let options = ServerOptions {
        data_dir,
        bind_addr,
        port,
        server_name,
        public_endpoint: None,
        max_users: 5,
        max_upload_bytes: max_upload_mb * 1024 * 1024,
        tls_cert: None,
        tls_key: None,
        bootstrap_owner,
        music: MusicOptions {
            max_sessions: max_music_sessions,
            allow_http_hosts: vec![fixture_host.clone()],
            jamendo_client_id,
            test_hooks: MusicTestHooks {
                allow_private_network: true,
                resolver_overrides: vec![(fixture_host, vec![IpAddr::from([127, 0, 0, 1])])],
                read_timeout_ms: Some(music_read_timeout_ms),
                provider_overrides,
                search_ttl_ms,
            },
        },
        gifs: GifOptions::default(),
        profile: Default::default(),
    };

    let handle = match start_server(options).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("Siow music test server failed to start: {e}");
            std::process::exit(1);
        }
    };
    let mut info = handle.info.clone();
    info.bootstrap_token = None;
    println!("SIOW_READY {}", serde_json::to_string(&info).unwrap());
    let _ = tokio::signal::ctrl_c().await;
    handle.stop().await;
}
