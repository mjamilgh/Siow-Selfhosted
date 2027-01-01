//! Test-only fixture server for `e2e/emoji_gif.e2e.mjs`.
//!
//! Starts the real Siow server with the optional GIF provider pointed at a
//! local mock provider (test-only `base_url` + `allow_private_network` hooks)
//! so the browser E2E can exercise GIF search, preview and server-side
//! ingestion without touching the public internet.
//!
//! This is a Cargo example: it is never compiled into the desktop app, the
//! `siow-server` binary or any installer. The normal server entry points
//! (`siow-server` CLI and host commands) never set these test-only fields.

use std::path::PathBuf;

use siow_lib::server::models::{
    BootstrapOwner, GifOptions, MusicOptions, ServerOptions, DEFAULT_BIND_ADDR, DEFAULT_PORT,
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
        .unwrap_or_else(|| std::env::temp_dir().join("siow-emoji-gif-test-server"));
    let port: u16 = arg_value(&args, "--port")
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let bind_addr = arg_value(&args, "--bind").unwrap_or_else(|| DEFAULT_BIND_ADDR.into());
    let server_name =
        arg_value(&args, "--name").unwrap_or_else(|| "Siow Emoji GIF Test Server".into());
    let max_upload_mb: u64 = arg_value(&args, "--max-upload-mb")
        .and_then(|v| v.parse().ok())
        .unwrap_or(20);

    let bootstrap_owner = match (arg_value(&args, "--owner-user"), arg_value(&args, "--owner-pass")) {
        (Some(username), Some(password)) => Some(BootstrapOwner {
            username,
            display_name: arg_value(&args, "--owner-display").unwrap_or_else(|| "Owner".into()),
            password,
        }),
        _ => None,
    };

    // Optional test-only mock provider configuration.
    let gif_provider = arg_value(&args, "--gif-provider").filter(|v| !v.trim().is_empty());
    let gif_api_key = arg_value(&args, "--gif-key").filter(|v| !v.trim().is_empty());
    let gif_base_url = arg_value(&args, "--gif-base-url").filter(|v| !v.trim().is_empty());
    let gif_allow_private = args.iter().any(|a| a == "--gif-allow-private");
    let gifs = if gif_provider.is_some() || gif_base_url.is_some() {
        GifOptions {
            provider: gif_provider,
            api_key: gif_api_key.or_else(|| Some("test-gif-key".into())),
            base_url: gif_base_url,
            allow_private_network: gif_allow_private,
        }
    } else {
        GifOptions::default()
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
        music: MusicOptions::default(),
        gifs,
        profile: Default::default(),
    };

    let handle = match start_server(options).await {
        Ok(h) => h,
        Err(e) => {
            eprintln!("Siow emoji/gif test server failed to start: {e}");
            std::process::exit(1);
        }
    };
    let mut info = handle.info.clone();
    info.bootstrap_token = None;
    println!("SIOW_READY {}", serde_json::to_string(&info).unwrap());
    let _ = tokio::signal::ctrl_c().await;
    handle.stop().await;
}
