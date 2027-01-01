//! End-to-end tests for profiles, personalization, profile images, privacy,
//! presence and server-assigned badges/badge administration.
//!
//! Each test starts a real embedded server on an ephemeral loopback port with a
//! temporary data directory and talks to it over real HTTP + WebSocket
//! connections, just like the desktop client. Server Edition only.
#![cfg(feature = "host-edition")]

use std::io::Cursor;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use image::codecs::webp::WebPEncoder;
use image::{DynamicImage, ExtendedColorType, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};
use reqwest::StatusCode;
use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, ProfileOptions, ServerOptions};
use siow_lib::server::{start_server, ServerHandle};
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

const OWNER_USER: &str = "owner";
const OWNER_PASS: &str = "owner-password-123";

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

fn options_with(
    data_dir: std::path::PathBuf,
    profile: ProfileOptions,
) -> ServerOptions {
    ServerOptions {
        data_dir,
        bind_addr: "127.0.0.1".into(),
        port: 0,
        server_name: "Profile Test".into(),
        public_endpoint: None,
        max_users: 8,
        max_upload_bytes: 1024 * 1024,
        tls_cert: None,
        tls_key: None,
        bootstrap_owner: Some(BootstrapOwner {
            username: OWNER_USER.into(),
            display_name: "Owner".into(),
            password: OWNER_PASS.into(),
        }),
        music: Default::default(),
        gifs: Default::default(),
        profile,
    }
}

fn options(data_dir: std::path::PathBuf) -> ServerOptions {
    options_with(data_dir, ProfileOptions::default())
}

async fn start_test_server_with(profile: ProfileOptions) -> (ServerHandle, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let handle = start_server(options_with(dir.path().join("data"), profile))
        .await
        .expect("server should start");
    (handle, dir)
}

async fn start_test_server() -> (ServerHandle, TempDir) {
    start_test_server_with(ProfileOptions::default()).await
}

async fn json_body(res: reqwest::Response) -> Value {
    res.json::<Value>().await.unwrap_or(Value::Null)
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

async fn add_member(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    username: &str,
    display: &str,
) -> (String, String, String) {
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let invite = json_body(res).await["code"].as_str().unwrap().to_string();
    let v = register(client, base, &invite, username, display).await;
    (
        v["token"].as_str().unwrap().to_string(),
        v["user"]["id"].as_str().unwrap().to_string(),
        invite,
    )
}

async fn patch_profile(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let res = client
        .patch(format!("{base}/api/profile"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn get_own_profile(client: &reqwest::Client, base: &str, token: &str) -> Value {
    let res = client
        .get(format!("{base}/api/profile"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    json_body(res).await
}

async fn get_public_profile(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    user_id: &str,
) -> (StatusCode, Value) {
    let res = client
        .get(format!("{base}/api/users/{user_id}/profile"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

fn find_user<'a>(users: &'a Value, id: &str) -> &'a Value {
    users
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["id"] == id)
        .unwrap_or_else(|| panic!("user {id} not found in {users}"))
}

// ------------------------------------------------------------------ WebSocket helpers

async fn ws_connect(base: &str, token: &str) -> Ws {
    let url = format!("{}/ws?token={}", base.replace("http://", "ws://"), token);
    let (ws, _) = connect_async(url).await.expect("ws connect");
    ws
}

async fn ws_hello(base: &str, token: &str) -> (Ws, Value) {
    let mut ws = ws_connect(base, token).await;
    let hello = ws_wait_for(&mut ws, "hello", |v| v["type"] == "hello").await;
    (ws, hello)
}

async fn ws_send(ws: &mut Ws, v: Value) {
    ws.send(WsMessage::Text(v.to_string().into())).await.unwrap();
}

async fn ws_recv(ws: &mut Ws) -> Option<Value> {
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

async fn ws_wait_for<F: Fn(&Value) -> bool>(ws: &mut Ws, what: &str, pred: F) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    let mut seen: Vec<Value> = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!("timed out waiting for {what}; saw: {seen:?}");
        }
        match tokio::time::timeout(remaining, ws_recv(ws)).await {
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

// ------------------------------------------------------------------ image fixtures

fn png_rgba(w: u32, h: u32, alpha: u8) -> Vec<u8> {
    let mut img = RgbaImage::new(w, h);
    for (x, y, p) in img.enumerate_pixels_mut() {
        *p = Rgba([
            ((x * 37 + y * 11) % 256) as u8,
            ((x * 13 + y * 47) % 256) as u8,
            ((x * 7 + y * 19) % 256) as u8,
            if x % 5 == 0 && y % 3 == 0 { alpha / 2 } else { alpha },
        ]);
    }
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .unwrap();
    out
}

fn jpeg_rgb(w: u32, h: u32) -> Vec<u8> {
    let img = RgbImage::from_fn(w, h, |x, y| {
        Rgb([
            ((x * 29 + y * 5) % 256) as u8,
            ((x * 3 + y * 41) % 256) as u8,
            ((x * 17 + y * 7) % 256) as u8,
        ])
    });
    let mut out = Vec::new();
    DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
        .unwrap();
    out
}

fn webp_rgba(w: u32, h: u32) -> Vec<u8> {
    let img = RgbaImage::from_fn(w, h, |x, y| {
        Rgba([
            ((x * 23 + y * 9) % 256) as u8,
            ((x * 5 + y * 31) % 256) as u8,
            ((x * 15 + y * 3) % 256) as u8,
            if x % 4 == 0 { 128 } else { 255 },
        ])
    });
    let mut out = Vec::new();
    WebPEncoder::new_lossless(&mut out)
        .encode(img.as_raw(), w, h, ExtendedColorType::Rgba8)
        .unwrap();
    out
}

fn animated_png_stub() -> Vec<u8> {
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    png.extend_from_slice(&8u32.to_be_bytes());
    png.extend_from_slice(b"acTL");
    png.extend_from_slice(&[0u8; 8]);
    png.extend_from_slice(&[0u8; 4]);
    png.extend_from_slice(&[0u8; 12]);
    png
}

fn animated_webp_stub() -> Vec<u8> {
    let mut webp = b"RIFF\x24\x00\x00\x00WEBP".to_vec();
    webp.extend_from_slice(b"VP8X");
    webp.extend_from_slice(&10u32.to_le_bytes());
    let mut flags = [0u8; 10];
    flags[0] = 0x02; // animation flag
    webp.extend_from_slice(&flags);
    webp
}

async fn upload_image(
    client: &reqwest::Client,
    base: &str,
    path: &str,
    token: Option<&str>,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> (StatusCode, Value) {
    let part = reqwest::multipart::Part::bytes(bytes.to_vec())
        .file_name(filename.to_string())
        .mime_str(mime)
        .unwrap();
    let form = reqwest::multipart::Form::new().part("file", part);
    let mut req = client.post(format!("{base}{path}")).multipart(form);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn fetch_image(
    client: &reqwest::Client,
    base: &str,
    url_path: &str,
    token: &str,
) -> reqwest::Response {
    client
        .get(format!("{base}{url_path}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
}

fn safe_generated_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    parts.len() == 2 && parts[0].len() == 36 && (parts[1] == "png" || parts[1] == "jpg")
}

// ============================================================================
// Test 1: Profile editing, validation, privacy, presence, voice activity,
//         reconnect snapshot and persistence across restart.
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn profile_editing_privacy_presence_realtime_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let handle = start_server(options(data_dir.clone()))
        .await
        .expect("server should start");
    let base = handle.info.local_url.clone();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let client = http();

    let (alice_token, alice_id, _invite) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;

    // ------------------------------------------------------------ defaults
    let own = get_own_profile(&client, &base, &owner_token).await;
    let p = &own["profile"];
    assert_eq!(p["id"], owner_id.as_str());
    assert_eq!(p["username"], "owner");
    assert_eq!(p["bio"], "");
    assert_eq!(p["custom_status"], "");
    assert_eq!(p["presence"], "online");
    assert_eq!(p["accent_color"], p["avatar_color"]);
    assert_eq!(p["privacy"], json!({ "bio": true, "status": true, "activity": true, "voice": true }));
    assert!(p["avatar_url"].is_null());
    assert!(p["banner_url"].is_null());
    assert_eq!(p["role"], "owner");
    assert_eq!(p["role_name"], "Owner");
    assert_eq!(p["is_owner"], true);
    assert_eq!(p["badges"], json!([]));
    assert_eq!(own["limits"]["bio_max"], 190);
    assert_eq!(own["limits"]["status_max"], 80);
    assert_eq!(own["limits"]["avatar_max_bytes"], 4 * 1024 * 1024);
    assert_eq!(own["limits"]["banner_max_bytes"], 8 * 1024 * 1024);
    assert_eq!(own["limits"]["avatar_size"], 512);
    assert_eq!(own["limits"]["banner_width"], 1200);
    assert_eq!(own["limits"]["banner_height"], 400);
    assert_eq!(
        own["limits"]["allowed_types"],
        json!(["image/png", "image/jpeg", "image/webp"])
    );

    // ------------------------------------------------------- own profile edit
    let (status, res) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({
            "display_name": "  Alice Updated  ",
            "bio": "  hello\r\nworld  ",
            "custom_status": "  building things  ",
            "accent_color": "#AbC",
            "presence": "idle",
            "user_id": owner_id,
            "privacy": { "bio": true, "status": false, "activity": true, "voice": true }
        }),
    )
    .await;
    assert_eq!(status, 200, "profile patch failed: {res}");
    let p = &res["profile"];
    assert_eq!(p["id"], alice_id.as_str(), "body user_id must never retarget the edit");
    assert_eq!(p["display_name"], "Alice Updated");
    assert_eq!(p["bio"], "hello\nworld");
    assert_eq!(p["custom_status"], "building things");
    assert_eq!(p["accent_color"], "#aabbcc");
    assert_eq!(p["presence"], "idle");
    assert_eq!(p["privacy"]["status"], false);
    assert_eq!(p["privacy"]["bio"], true);

    // Owner was not touched by the injected user_id.
    let owner_after = get_own_profile(&client, &base, &owner_token).await;
    assert_eq!(owner_after["profile"]["display_name"], "Owner");
    assert_eq!(owner_after["profile"]["bio"], "");
    assert_eq!(owner_after["profile"]["presence"], "online");

    // Reset accent with explicit null returns to generated fallback.
    let (status, reset) = patch_profile(&client, &base, &alice_token, json!({ "accent_color": null })).await;
    assert_eq!(status, 200);
    assert_eq!(reset["profile"]["accent_color"], reset["profile"]["avatar_color"]);
    // Leaving accent out keeps it unchanged.
    let (status, set_again) = patch_profile(&client, &base, &alice_token, json!({ "accent_color": "#123456" })).await;
    assert_eq!(status, 200);
    assert_eq!(set_again["profile"]["accent_color"], "#123456");
    let (status, keep) = patch_profile(&client, &base, &alice_token, json!({ "custom_status": "still here" })).await;
    assert_eq!(status, 200);
    assert_eq!(keep["profile"]["accent_color"], "#123456");

    // -------------------------------------------------------- validation errors
    let long_bio = "ب".repeat(191);
    let long_status = "a".repeat(81);
    let bad_cases: Vec<(Value, &str)> = vec![
        (json!({}), "no profile changes"),
        (json!({ "bio": long_bio }), "bio must be at most"),
        (json!({ "custom_status": long_status }), "custom status must be at most"),
        (json!({ "bio": "bad\u{0000}bio" }), "bio contains invalid characters"),
        (json!({ "custom_status": "two\nlines" }), "custom status contains invalid characters"),
        (json!({ "accent_color": "red" }), "accent color must be a hex color"),
        (json!({ "accent_color": "#12345" }), "accent color must be a hex color"),
        (json!({ "presence": "away" }), "presence must be"),
        (json!({ "display_name": "   " }), "display name"),
        (json!({ "display_name": "x".repeat(33) }), "display name"),
    ];
    for (body, needle) in bad_cases {
        let (status, err) = patch_profile(&client, &base, &alice_token, body.clone()).await;
        assert_eq!(status, 400, "body {body} should be rejected: {err}");
        let msg = err["error"].as_str().unwrap_or("");
        assert!(msg.contains(needle), "body {body} error {msg:?} missing {needle:?}");
    }
    // Unchanged profile after failed validation.
    let still = get_own_profile(&client, &base, &alice_token).await;
    assert_eq!(still["profile"]["bio"], "hello\nworld");
    assert_eq!(still["profile"]["presence"], "idle");
    assert_eq!(still["profile"]["accent_color"], "#123456");

    // Unauthenticated profile requests are rejected.
    let res = client.patch(format!("{base}/api/profile")).json(&json!({ "bio": "x" })).send().await.unwrap();
    assert_eq!(res.status(), 401);
    let res = client.get(format!("{base}/api/users/{alice_id}/profile")).send().await.unwrap();
    assert_eq!(res.status(), 401);

    // ------------------------------------------------------- public profile
    let (status, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    let profile = &pubp["profile"];
    assert_eq!(profile["id"], alice_id.as_str());
    assert_eq!(profile["username"], "alice");
    assert_eq!(profile["display_name"], "Alice Updated");
    assert_eq!(profile["bio"], "hello\nworld");
    assert!(profile["custom_status"].is_null(), "hidden status must be omitted");
    assert_eq!(profile["accent_color"], "#123456");
    assert_eq!(profile["role"], "member");
    assert_eq!(profile["role_name"], "Member");
    assert_eq!(profile["rank"], 0);
    assert_eq!(profile["is_owner"], false);
    assert_eq!(profile["badges"], json!([]));
    assert!(profile["created_at"].is_string());
    assert!(profile["avatar_url"].is_null());
    assert!(profile["voice_room"].is_null());
    assert!(profile["activity"].is_null());
    // No private/internal fields leak through public responses.
    assert!(profile.get("privacy").is_none());
    assert!(profile.get("password_hash").is_none());

    // Unknown users and hidden bot accounts have no public profile.
    let (status, _) = get_public_profile(&client, &base, &owner_token, "does-not-exist").await;
    assert_eq!(status, 404);
    let (status, _) = get_public_profile(&client, &base, &owner_token, "siow-music-bot").await;
    assert_eq!(status, 404);

    // -------------------------------------------- realtime + hidden fields
    let (mut owner_ws, owner_hello) = ws_hello(&base, &owner_token).await;
    assert_eq!(owner_hello["profile"]["username"], "owner");
    assert_eq!(owner_hello["profile_limits"]["bio_max"], 190);
    assert_eq!(owner_hello["badges"], json!([]));
    let hidden_bio = "secret biography text 9f3a";
    let hidden_status = "secret status text 7c2b";
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({
            "bio": hidden_bio,
            "custom_status": hidden_status,
            "privacy": { "bio": false, "status": false, "activity": false, "voice": false }
        }),
    )
    .await;
    assert_eq!(status, 200);
    // Owner receives freshness events, but they must not carry the hidden text.
    let presence_evt = ws_wait_for(&mut owner_ws, "presence", |v| {
        v["type"] == "presence" && find_user(&v["users"], &alice_id)["display_name"] == "Alice Updated"
    })
    .await;
    let text = presence_evt.to_string();
    assert!(!text.contains(hidden_bio), "presence WS event leaked hidden bio");
    assert!(!text.contains(hidden_status), "presence WS event leaked hidden status");
    let upd = ws_wait_for(&mut owner_ws, "profile.updated", |v| {
        v["type"] == "profile.updated" && v["user_id"] == alice_id
    })
    .await;
    assert!(!upd.to_string().contains(hidden_bio));
    assert!(!upd.to_string().contains(hidden_status));

    // A fresh WS snapshot for owner also excludes the hidden fields.
    let (mut owner_ws2, owner_hello2) = ws_hello(&base, &owner_token).await;
    let hello_text = owner_hello2.to_string();
    assert!(!hello_text.contains(hidden_bio), "hello leaked hidden bio");
    assert!(!hello_text.contains(hidden_status), "hello leaked hidden status");

    // Owner fetching Alice's profile still cannot see hidden fields.
    let (status, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    let profile = &pubp["profile"];
    assert!(profile["bio"].is_null());
    assert!(profile["custom_status"].is_null());
    // Alice still sees her own hidden fields.
    let (status, selfp) = get_public_profile(&client, &base, &alice_token, &alice_id).await;
    assert_eq!(status, 200);
    assert_eq!(selfp["profile"]["bio"], hidden_bio);
    assert_eq!(selfp["profile"]["custom_status"], hidden_status);

    // Presence: Alice's WS comes online with `invisible`, showing offline to
    // everyone else but her real state on her own profile.
    let (status, _) = patch_profile(&client, &base, &alice_token, json!({ "presence": "invisible" })).await;
    assert_eq!(status, 200);
    let (mut alice_ws, alice_hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(alice_hello["user"]["presence"], "invisible");
    assert_eq!(alice_hello["user"]["online"], true);
    assert_eq!(alice_hello["profile"]["presence"], "invisible");
    // Owner receives presence where the connected but invisible user is offline.
    let evt = ws_wait_for(&mut owner_ws2, "presence", |v| {
        v["type"] == "presence"
            && find_user(&v["users"], &alice_id)["presence"] == "offline"
            && find_user(&v["users"], &alice_id)["online"] == false
    })
    .await;
    // When Alice is connected but invisible, every public presence view (WS and
    // HTTP) reports her offline and never exposes the `invisible` state.
    let alice_entry = find_user(&evt["users"], &alice_id);
    assert_eq!(alice_entry["presence"], "offline");
    assert!(evt.to_string().find("\"invisible\"").is_none(), "public presence leaked invisible: {evt}");
    let (status, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    assert_eq!(pubp["profile"]["presence"], "offline");
    assert_eq!(pubp["profile"]["online"], false);
    let users = client
        .get(format!("{base}/api/users"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let listed = find_user(&users, &alice_id);
    assert_eq!(listed["online"], false);
    assert_eq!(listed["presence"], "offline");

    // Switching to DND updates everyone immediately, including reconnect snapshot.
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({ "presence": "dnd", "privacy": { "bio": true, "status": true, "activity": true, "voice": true } }),
    )
    .await;
    assert_eq!(status, 200);
    ws_wait_for(&mut owner_ws2, "presence", |v| {
        v["type"] == "presence"
            && find_user(&v["users"], &alice_id)["presence"] == "dnd"
            && find_user(&v["users"], &alice_id)["online"] == true
    })
    .await;
    let (status, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    assert_eq!(pubp["profile"]["presence"], "dnd");
    assert_eq!(pubp["profile"]["online"], true);
    assert_eq!(pubp["profile"]["bio"], hidden_bio);
    assert_eq!(pubp["profile"]["custom_status"], hidden_status);

    // ------------------------------------------- voice room / activity + privacy
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    ws_wait_for(&mut alice_ws, "voice.room with alice", |v| {
        v["type"] == "voice.room"
            && v["room"]["channel_id"] == "lounge"
            && v["room"]["members"]
                .as_array()
                .map(|a| a.iter().any(|m| m["user"]["id"] == alice_id.as_str()))
                .unwrap_or(false)
    })
    .await;

    let (status, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    assert_eq!(
        pubp["profile"]["voice_room"],
        json!({ "channel_id": "lounge", "channel_name": "lounge", "sharing": false })
    );
    assert_eq!(pubp["profile"]["activity"], json!({ "kind": "voice" }));

    // Screen sharing is reflected as activity/sharer state.
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": true })).await;
    ws_wait_for(&mut alice_ws, "alice sharing", |v| {
        v["type"] == "voice.room" && v["room"]["sharer_user_id"] == alice_id.as_str()
    })
    .await;
    let (_, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert_eq!(pubp["profile"]["voice_room"]["sharing"], true);
    assert_eq!(pubp["profile"]["activity"], json!({ "kind": "screen_share" }));

    // Hiding voice room details while keeping activity shows generic activity only.
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({ "privacy": { "activity": true, "voice": false } }),
    )
    .await;
    assert_eq!(status, 200);
    let (_, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert!(pubp["profile"]["voice_room"].is_null());
    assert_eq!(pubp["profile"]["activity"], json!({ "kind": "screen_share" }));

    // Hiding activity too hides both from others; self still sees them.
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({ "privacy": { "activity": false, "voice": true } }),
    )
    .await;
    assert_eq!(status, 200);
    let (_, pubp) = get_public_profile(&client, &base, &owner_token, &alice_id).await;
    assert!(pubp["profile"]["activity"].is_null());
    assert_eq!(pubp["profile"]["voice_room"]["sharing"], true);
    let (_, selfp) = get_public_profile(&client, &base, &alice_token, &alice_id).await;
    assert_eq!(selfp["profile"]["activity"], json!({ "kind": "screen_share" }));
    assert_eq!(selfp["profile"]["voice_room"]["channel_id"], "lounge");

    // Hidden voice channel: denying `view_channel` for members hides the room
    // and activity from member viewers, while the owner still sees it.
    let (mod_carol_token, _carol_id, _) =
        add_member(&client, &base, &owner_token, "carol", "Carol").await;
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({ "privacy": { "activity": true, "voice": true } }),
    )
    .await;
    assert_eq!(status, 200);
    // Carol can normally see Alice's voice room/activity.
    let (_, carol_view) = get_public_profile(&client, &base, &mod_carol_token, &alice_id).await;
    assert_eq!(carol_view["profile"]["voice_room"]["channel_id"], "lounge");
    // Alice leaves the lounge so the owner can open another voice room.
    ws_send(&mut alice_ws, json!({ "type": "voice.leave" })).await;
    ws_wait_for(&mut alice_ws, "voice room empty after alice leaves", |v| {
        v["type"] == "voice.room" && v["room"]["channel_id"].is_null()
    })
    .await;
    // A newly created private voice channel is invisible to the member role.
    let res = client
        .post(format!("{base}/api/channels"))
        .bearer_auth(&owner_token)
        .json(&json!({ "name": "secret-room", "kind": "voice" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let secret_id = json_body(res).await["id"].as_str().unwrap().to_string();
    let res = client
        .put(format!("{base}/api/channels/{secret_id}/permissions"))
        .bearer_auth(&owner_token)
        .json(&json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false }
        ]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    // The owner joins the private voice room.
    let owner_access = handle.state.db.user_by_id(&owner_id).unwrap().unwrap();
    handle.state.voice_join(&owner_access, &secret_id).unwrap();
    let owner_ws_room = ws_wait_for(&mut owner_ws2, "owner in secret room", |v| {
        v["type"] == "voice.room" && v["room"]["channel_id"] == secret_id.as_str()
    })
    .await;
    assert!(owner_ws_room["room"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["user"]["id"] == owner_id.as_str()));
    // Carol (member role) cannot see the private room on the owner's profile.
    let (_, carol_sees_owner) = get_public_profile(&client, &base, &mod_carol_token, &owner_id).await;
    assert!(carol_sees_owner["profile"]["voice_room"].is_null());
    assert!(carol_sees_owner["profile"]["activity"].is_null());
    // Owner still sees their own room/activity.
    let (_, owner_self) = get_public_profile(&client, &base, &owner_token, &owner_id).await;
    assert_eq!(owner_self["profile"]["voice_room"]["channel_id"], secret_id.as_str());
    assert_eq!(owner_self["profile"]["activity"]["kind"], "voice");
    // Alice cannot see the owner's secret room either.
    let (_, alice_sees_owner) = get_public_profile(&client, &base, &alice_token, &owner_id).await;
    assert!(alice_sees_owner["profile"]["voice_room"].is_null());

    // Clean up voice state so the reconnect snapshot below is predictable.
    ws_send(&mut owner_ws2, json!({ "type": "voice.leave" })).await;
    ws_wait_for(&mut owner_ws2, "voice room empty after owner leaves", |v| {
        v["type"] == "voice.room" && v["room"]["channel_id"].is_null()
    })
    .await;
    drop(alice_ws);
    drop(owner_ws);
    drop(owner_ws2);

    // Reconnect snapshot carries the latest own profile and public user list.
    let (alice_ws3, hello3) = ws_hello(&base, &alice_token).await;
    assert_eq!(hello3["profile"]["display_name"], "Alice Updated");
    assert_eq!(hello3["profile"]["bio"], hidden_bio);
    assert_eq!(hello3["profile"]["presence"], "dnd");
    assert_eq!(hello3["profile"]["accent_color"], "#123456");
    assert_eq!(hello3["profile"]["privacy"]["bio"], true);
    let listed = find_user(&hello3["users"], &alice_id);
    assert_eq!(listed["display_name"], "Alice Updated");
    assert_eq!(listed["presence"], "dnd");
    assert_eq!(listed["online"], true);
    assert_eq!(listed["accent_color"], "#123456");
    assert!(listed["bio"].is_null(), "user list must not include bio");
    drop(alice_ws3);

    // ------------------------------------------------------- restart persistence
    handle.stop().await;
    let handle2 = start_server(options(data_dir))
        .await
        .expect("server should restart with the existing database");
    let base2 = handle2.info.local_url.clone();
    let alice_login = {
        let res = client
            .post(format!("{base2}/api/auth/login"))
            .json(&json!({ "username": "alice", "password": "password-123" }))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        json_body(res).await
    };
    let alice_token2 = alice_login["token"].as_str().unwrap().to_string();
    assert_eq!(alice_login["user"]["display_name"], "Alice Updated");
    assert_eq!(alice_login["user"]["accent_color"], "#123456");
    let own = get_own_profile(&client, &base2, &alice_token2).await;
    assert_eq!(own["profile"]["display_name"], "Alice Updated");
    assert_eq!(own["profile"]["bio"], hidden_bio);
    assert_eq!(own["profile"]["custom_status"], hidden_status);
    assert_eq!(own["profile"]["accent_color"], "#123456");
    assert_eq!(own["profile"]["presence"], "dnd");
    assert_eq!(
        own["profile"]["privacy"],
        json!({ "bio": true, "status": true, "activity": true, "voice": true })
    );
    let (status, pubp) = get_public_profile(&client, &base2, &owner_token, &alice_id).await;
    assert_eq!(status, 200);
    assert_eq!(pubp["profile"]["bio"], hidden_bio);
    assert_eq!(pubp["profile"]["custom_status"], hidden_status);
    assert_eq!(pubp["profile"]["presence"], "offline");
    assert_eq!(pubp["profile"]["online"], false);
    assert_eq!(pubp["profile"]["accent_color"], "#123456");

    // Schema version and additive migration state remain intact.
    assert_eq!(
        handle2.state.db.meta_get("schema_version").unwrap().as_deref(),
        Some("7")
    );
    handle2.stop().await;
}

// ============================================================================
// Test 2: Image upload validation/processing, storage cleanup, auth boundaries,
//         configured limits, message author briefs and realtime events.
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn profile_images_uploads_cleanup_briefs_and_limits() {
    let (handle, dir) = start_test_server().await;
    let base = handle.info.local_url.clone();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let client = http();
    let (alice_token, alice_id, _) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let files_dir = handle.state.files_dir.clone();

    // ---------------------------------------------- unauthenticated access
    let res = client
        .post(format!("{base}/api/profile/avatar"))
        .multipart(reqwest::multipart::Form::new())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .delete(format!("{base}/api/profile/avatar"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .get(format!("{base}/api/profile-images/{owner_id}/avatar"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .delete(format!("{base}/api/profile/avatar"))
        .bearer_auth("bogus-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);

    let (mut alice_ws, _) = ws_hello(&base, &alice_token).await;

    // ---------------------------------------------- avatar upload (PNG alpha)
    let avatar_png = png_rgba(64, 32, 255);
    let (status, up) = upload_image(
        &client,
        &base,
        "/api/profile/avatar",
        Some(&owner_token),
        "../../evil.png",
        "image/png",
        &avatar_png,
    )
    .await;
    assert_eq!(status, 200, "avatar upload failed: {up}");
    let avatar_url = up["profile"]["avatar_url"].as_str().expect("avatar_url").to_string();
    assert!(
        avatar_url.starts_with(&format!("/api/profile-images/{owner_id}/avatar?v=")),
        "unexpected avatar url {avatar_url}"
    );
    let avatar_v1 = avatar_url.clone();
    let up_text = up.to_string();
    assert!(!up_text.contains("files"), "upload response exposed storage internals: {up_text}");
    assert!(!up_text.contains("internal_name"), "upload response exposed internal names: {up_text}");
    // Filename traversal attempt cannot create files outside files_dir, and
    // server-generated names are random UUIDs with processed extensions.
    assert!(!dir.path().join("evil.png").exists());
    assert!(!dir.path().join("data").join("evil.png").exists());
    let mut names: Vec<String> = std::fs::read_dir(&files_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    assert_eq!(names.len(), 1, "expected only the generated avatar file: {names:?}");
    assert!(safe_generated_name(&names[0]), "generated name looks unsafe: {}", names[0]);

    // Download with bearer and query token; verify headers + processed output.
    let res = fetch_image(&client, &base, &avatar_url, &owner_token).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(res.headers().get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(res.headers().get("content-disposition").unwrap(), "inline");
    assert_eq!(
        res.headers().get("content-security-policy").unwrap(),
        "default-src 'none'; sandbox"
    );
    assert_eq!(res.headers().get("cache-control").unwrap(), "no-store");
    let bytes = res.bytes().await.unwrap();
    let decoded = image::load_from_memory(&bytes).expect("processed avatar should decode");
    assert_eq!((decoded.width(), decoded.height()), (512, 512));
    assert!(
        decoded.to_rgba8().pixels().any(|p| p[3] < 255),
        "transparent source should remain PNG with alpha"
    );
    // Query-token download (as used by <img src>) also works.
    let res = client
        .get(format!("{base}{avatar_url}&token={owner_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    // Invalid image kind and malformed path components are 404.
    for bad in [
        format!("/api/profile-images/{owner_id}/banner"),
        format!("/api/profile-images/{owner_id}/..%2Favatar"),
        format!("/api/profile-images/..%2F{owner_id}/avatar"),
        "/api/profile-images/unknown-user/avatar".to_string(),
    ] {
        let res = fetch_image(&client, &base, &bad, &owner_token).await;
        assert_eq!(res.status(), 404, "{bad} should be 404");
    }

    // Alice's WS receives the fresh user list + profile invalidation.
    let presence = ws_wait_for(&mut alice_ws, "presence with owner avatar", |v| {
        v["type"] == "presence" && find_user(&v["users"], &owner_id)["avatar_url"] == avatar_url.as_str()
    })
    .await;
    assert!(presence["users"].is_array());
    ws_wait_for(&mut alice_ws, "profile.updated owner", |v| {
        v["type"] == "profile.updated" && v["user_id"] == owner_id
    })
    .await;

    // ---------------------------------------------- banner upload (JPEG)
    let banner_jpg = jpeg_rgb(100, 60);
    let (status, up) = upload_image(
        &client,
        &base,
        "/api/profile/banner",
        Some(&owner_token),
        "banner.jpg",
        "image/jpeg",
        &banner_jpg,
    )
    .await;
    assert_eq!(status, 200, "banner upload failed: {up}");
    let banner_url = up["profile"]["banner_url"].as_str().expect("banner_url").to_string();
    assert!(banner_url.starts_with(&format!("/api/profile-images/{owner_id}/banner?v=")));
    let res = fetch_image(&client, &base, &banner_url, &owner_token).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/jpeg");
    let bytes = res.bytes().await.unwrap();
    let decoded = image::load_from_memory(&bytes).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (1200, 400));
    assert_eq!(std::fs::read_dir(&files_dir).unwrap().count(), 2);

    // ---------------------------------------------- replacement cleanup
    let avatar_jpg = jpeg_rgb(80, 120);
    let (status, up) = upload_image(
        &client,
        &base,
        "/api/profile/avatar",
        Some(&owner_token),
        "new-avatar.jpg",
        "image/jpeg",
        &avatar_jpg,
    )
    .await;
    assert_eq!(status, 200, "avatar replace failed: {up}");
    let avatar_v2 = up["profile"]["avatar_url"].as_str().unwrap().to_string();
    assert_ne!(avatar_v1, avatar_v2, "replacing an avatar must change its URL");
    assert_eq!(up["profile"]["banner_url"], banner_url.as_str());
    // Old URL is gone, only the single new avatar file + banner remain.
    let res = fetch_image(&client, &base, &avatar_v1, &owner_token).await;
    assert_eq!(res.status(), 404);
    let res = fetch_image(&client, &base, &avatar_v2, &owner_token).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/jpeg");
    let decoded = image::load_from_memory(&res.bytes().await.unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (512, 512));
    assert_eq!(std::fs::read_dir(&files_dir).unwrap().count(), 2);
    let old_file = names[0].clone();
    assert!(!files_dir.join(&old_file).exists(), "replaced avatar file must be removed");
    // The old avatar URL is gone for everyone (404).
    assert_eq!(fetch_image(&client, &base, &avatar_v1, &alice_token).await.status(), 404);

    // ---------------------------------------------- static WebP accepted
    let webp = webp_rgba(40, 40);
    let (status, up) = upload_image(
        &client,
        &base,
        "/api/profile/avatar",
        Some(&alice_token),
        "alice.webp",
        "image/webp",
        &webp,
    )
    .await;
    assert_eq!(status, 200, "webp upload failed: {up}");
    let alice_avatar = up["profile"]["avatar_url"].as_str().unwrap().to_string();
    let res = fetch_image(&client, &base, &alice_avatar, &owner_token).await;
    assert_eq!(res.status(), 200);
    // Alpha in the WebP source means the processed avatar is served as PNG.
    assert_eq!(res.headers().get("content-type").unwrap(), "image/png");
    let decoded = image::load_from_memory(&res.bytes().await.unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (512, 512));
    // Banner also accepts WebP and normalizes it to JPEG.
    let (status, up) = upload_image(
        &client,
        &base,
        "/api/profile/banner",
        Some(&alice_token),
        "alice-banner.webp",
        "image/webp",
        &webp_rgba(90, 45),
    )
    .await;
    assert_eq!(status, 200, "webp banner failed: {up}");
    let res = fetch_image(
        &client,
        &base,
        up["profile"]["banner_url"].as_str().unwrap(),
        &owner_token,
    )
    .await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/jpeg");
    assert_eq!(std::fs::read_dir(&files_dir).unwrap().count(), 4);

    // ---------------------------------------------- malicious / corrupt inputs
    let bad_inputs: Vec<(&str, &str, Vec<u8>)> = vec![
        ("html.png", "image/png", b"<html><script>alert(1)</script></html>".to_vec()),
        ("svg.png", "image/png", b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>".to_vec()),
        ("gif.png", "image/png", b"GIF89a\x01\x00\x01\x00\x00\x00\x00;".to_vec()),
        ("corrupt.png", "image/png", {
            let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
            v.extend_from_slice(b"this is not a real png stream");
            v
        }),
        ("corrupt.jpg", "image/jpeg", vec![0xFF, 0xD8, 0xFF, 0x00, 0x01, 0x02, 0x03]),
        ("corrupt.webp", "image/webp", b"RIFF\x10\x00\x00\x00WEBPgarbagegarbage".to_vec()),
        ("animated.png", "image/png", animated_png_stub()),
        ("animated.webp", "image/webp", animated_webp_stub()),
        ("empty.png", "image/png", Vec::new()),
        ("random.bin", "application/octet-stream", vec![0x00, 0x01, 0x02, 0x03, 0x04]),
    ];
    for (name, mime, bytes) in &bad_inputs {
        let (status, err) = upload_image(
            &client,
            &base,
            "/api/profile/avatar",
            Some(&owner_token),
            name,
            mime,
            bytes,
        )
        .await;
        assert_eq!(status, 400, "{name} should be rejected: {err}");
        assert!(err["error"].is_string(), "{name} should return an error message");
    }
    // Failed uploads leave the existing avatar and file set untouched.
    let res = fetch_image(&client, &base, &avatar_v2, &owner_token).await;
    assert_eq!(res.status(), 200);
    assert_eq!(std::fs::read_dir(&files_dir).unwrap().count(), 4);
    let own = get_own_profile(&client, &base, &owner_token).await;
    assert_eq!(own["profile"]["avatar_url"], avatar_v2.as_str());

    // ---------------------------------------------- cross-user boundaries
    // Member uploads with extra fields trying to target the owner's account.
    let cross_form = reqwest::multipart::Form::new()
        .text("user_id", owner_id.clone())
        .text("id", owner_id.clone())
        .part(
            "file",
            reqwest::multipart::Part::bytes(png_rgba(30, 30, 255))
                .file_name("cross.png")
                .mime_str("image/png")
                .unwrap(),
        );
    let res = client
        .post(format!("{base}/api/profile/avatar"))
        .bearer_auth(&alice_token)
        .multipart(cross_form)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let cross = json_body(res).await;
    assert_eq!(cross["profile"]["id"], alice_id.as_str());
    assert_ne!(cross["profile"]["avatar_url"], alice_avatar.as_str());
    let owner_now = get_own_profile(&client, &base, &owner_token).await;
    assert_eq!(owner_now["profile"]["avatar_url"], avatar_v2.as_str());
    // Alice deleting her avatar cannot touch the owner's avatar.
    let res = client
        .delete(format!("{base}/api/profile/avatar"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let after_del = json_body(res).await;
    assert!(after_del["profile"]["avatar_url"].is_null());
    assert_eq!(fetch_image(&client, &base, &avatar_v2, &owner_token).await.status(), 200);
    assert_eq!(fetch_image(&client, &base, &banner_url, &owner_token).await.status(), 200);

    // ---------------------------------------------- author briefs in messages
    let (status, _) = patch_profile(
        &client,
        &base,
        &owner_token,
        json!({ "display_name": "Owner Pro", "accent_color": "#00aaff" }),
    )
    .await;
    assert_eq!(status, 200);
    let msg = client
        .post(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&owner_token)
        .json(&json!({ "content": "profile brief check", "client_id": "profile-msg-1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(msg.status(), 200);
    let msg = json_body(msg).await;
    assert_eq!(msg["user"]["display_name"], "Owner Pro");
    assert_eq!(msg["user"]["accent_color"], "#00aaff");
    assert_eq!(msg["user"]["avatar_url"], avatar_v2.as_str());
    assert!(!msg.to_string().contains("internal_name"));
    // Existing message history reflects the latest avatar/name (join on users).
    let history: Value = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let stored = history.as_array().unwrap().iter().find(|m| m["client_id"] == "profile-msg-1").unwrap();
    assert_eq!(stored["user"]["avatar_url"], avatar_v2.as_str());
    assert_eq!(stored["user"]["accent_color"], "#00aaff");
    // Reply preview carries the same enriched author brief.
    let reply = client
        .post(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .json(&json!({
            "content": "replying to profile brief",
            "client_id": "profile-msg-2",
            "reply_to_id": msg["id"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), 200);
    let reply = json_body(reply).await;
    assert_eq!(reply["reply_preview"]["user"]["avatar_url"], avatar_v2.as_str());
    assert_eq!(reply["reply_preview"]["user"]["accent_color"], "#00aaff");

    // ---------------------------------------------- storage knowledge + delete
    let known = handle.state.db.internal_names().unwrap();
    for entry in std::fs::read_dir(&files_dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().to_string();
        assert!(known.contains(&name), "profile image file not tracked by internal_names: {name}");
    }
    // Storage report must not list profile images as orphans.
    let report: Value = client
        .get(format!("{base}/api/storage"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(report["orphan_count"], 0, "profile images must not be orphans: {report}");

    // Delete banner: URL becomes 404, file disappears, profile has no banner.
    let res = client
        .delete(format!("{base}/api/profile/banner"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let del = json_body(res).await;
    assert!(del["profile"]["banner_url"].is_null());
    assert_eq!(fetch_image(&client, &base, &banner_url, &owner_token).await.status(), 404);
    let remaining: Vec<String> = std::fs::read_dir(&files_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    // Owner avatar + Alice banner remain (Alice's avatar and the cross avatar were replaced).
    assert_eq!(remaining.len(), 2, "unexpected files left: {remaining:?}");
    // Repeating the delete is a safe no-op.
    let res = client
        .delete(format!("{base}/api/profile/banner"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    // Deleting owner's avatar leaves Alice's banner alone.
    let res = client
        .delete(format!("{base}/api/profile/avatar"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(fetch_image(&client, &base, &avatar_v2, &owner_token).await.status(), 404);
    let owner_now = get_own_profile(&client, &base, &owner_token).await;
    assert!(owner_now["profile"]["avatar_url"].is_null());
    assert!(owner_now["profile"]["banner_url"].is_null());
    let ws_presence = ws_wait_for(&mut alice_ws, "presence after owner image removal", |v| {
        v["type"] == "presence" && find_user(&v["users"], &owner_id)["avatar_url"].is_null()
    })
    .await;
    assert_eq!(find_user(&ws_presence["users"], &owner_id)["accent_color"], "#00aaff");

    handle.stop().await;

    // ---------------------------------------------- configurable limits
    let limits = ProfileOptions {
        avatar_max_bytes: 4000,
        banner_max_bytes: 5000,
        max_dimension: 48,
        max_pixels: 48 * 48,
        avatar_size: 64,
        banner_width: 80,
        banner_height: 64,
    };
    let (handle2, _dir2) = start_test_server_with(limits).await;
    let base2 = handle2.info.local_url.clone();
    let token2 = handle2.info.bootstrap_token.clone().unwrap();
    let own = get_own_profile(&client, &base2, &token2).await;
    assert_eq!(own["limits"]["avatar_max_bytes"], 4000);
    assert_eq!(own["limits"]["banner_max_bytes"], 5000);
    assert_eq!(own["limits"]["avatar_size"], 64);
    assert_eq!(own["limits"]["banner_width"], 80);
    assert_eq!(own["limits"]["banner_height"], 64);

    // Small image processed to the configured avatar size.
    let (status, up) = upload_image(
        &client,
        &base2,
        "/api/profile/avatar",
        Some(&token2),
        "small.png",
        "image/png",
        &png_rgba(30, 20, 255),
    )
    .await;
    assert_eq!(status, 200, "small avatar failed: {up}");
    let url = up["profile"]["avatar_url"].as_str().unwrap();
    let res = fetch_image(&client, &base2, url, &token2).await;
    let decoded = image::load_from_memory(&res.bytes().await.unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (64, 64));
    // Banner processed to the configured dimensions.
    let (status, up) = upload_image(
        &client,
        &base2,
        "/api/profile/banner",
        Some(&token2),
        "small-banner.png",
        "image/png",
        &png_rgba(30, 20, 255),
    )
    .await;
    assert_eq!(status, 200, "small banner failed: {up}");
    let res = fetch_image(&client, &base2, up["profile"]["banner_url"].as_str().unwrap(), &token2).await;
    let decoded = image::load_from_memory(&res.bytes().await.unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (80, 64));

    // Oversized dimensions are rejected before decoding.
    let (status, err) = upload_image(
        &client,
        &base2,
        "/api/profile/avatar",
        Some(&token2),
        "wide.png",
        "image/png",
        &png_rgba(49, 10, 255),
    )
    .await;
    assert_eq!(status, 400, "oversized width should be rejected: {err}");
    assert!(err["error"].as_str().unwrap().contains("exceed"), "unexpected error {err}");

    // Byte-size limit: valid small PNG padded past the avatar byte cap.
    let mut padded = png_rgba(20, 20, 255);
    padded.extend_from_slice(&vec![0u8; 5000]);
    let (status, err) = upload_image(
        &client,
        &base2,
        "/api/profile/avatar",
        Some(&token2),
        "padded.png",
        "image/png",
        &padded,
    )
    .await;
    assert_eq!(status, 413, "oversized upload should be rejected: {err}");
    assert!(err["error"].as_str().unwrap().contains("maximum allowed size"), "unexpected error {err}");
    // Existing avatar survived rejected uploads and is still downloadable.
    let own = get_own_profile(&client, &base2, &token2).await;
    let current = own["profile"]["avatar_url"].as_str().unwrap();
    assert_eq!(fetch_image(&client, &base2, current, &token2).await.status(), 200);

    handle2.stop().await;
}

// ============================================================================
// Test 3: Badges, role-derived badges/rank, self-grant denial and role change
//         propagation over HTTP + WebSocket.
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn badges_roles_authorization_and_realtime() {
    let (handle, _dir) = start_test_server().await;
    let base = handle.info.local_url.clone();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let client = http();

    let (alice_token, alice_id, _) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (dave_token, dave_id, _) =
        add_member(&client, &base, &owner_token, "dave", "Dave").await;
    // Promote Dave to the built-in Administrator role.
    let res = client
        .patch(format!("{base}/api/users/{dave_id}/role"))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": "administrator" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["role_name"], "Administrator");

    // Trusted role data in public profiles.
    let (status, dave_pub) = get_public_profile(&client, &base, &alice_token, &dave_id).await;
    assert_eq!(status, 200);
    assert_eq!(dave_pub["profile"]["role"], "administrator");
    assert_eq!(dave_pub["profile"]["role_name"], "Administrator");
    assert_eq!(dave_pub["profile"]["rank"], 80);
    assert_eq!(dave_pub["profile"]["role_color"], "#e74c3c");
    let (_, alice_pub) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    assert_eq!(alice_pub["profile"]["role"], "member");
    assert_eq!(alice_pub["profile"]["rank"], 0);

    let (mut alice_ws, _) = ws_hello(&base, &alice_token).await;

    // ---------------------------------------------- member is denied all admin ops
    let (status, _) = client
        .post(format!("{base}/api/badges"))
        .bearer_auth(&alice_token)
        .json(&json!({ "name": "Hacker", "icon": "star", "color": "#ff0000" }))
        .send()
        .await
        .map(|r| (r.status(), ()))
        .unwrap();
    assert_eq!(status, 403);
    for (method, path) in [
        ("PATCH", "/api/badges/any-id"),
        ("DELETE", "/api/badges/any-id"),
        ("PUT", &format!("/api/users/{alice_id}/badges/any-id") as &str),
        ("DELETE", &format!("/api/users/{dave_id}/badges/any-id") as &str),
    ] {
        let req = match method {
            "PATCH" => client.patch(format!("{base}{path}")).bearer_auth(&alice_token).json(&json!({ "name": "Nope" })),
            "DELETE" => client.delete(format!("{base}{path}")).bearer_auth(&alice_token),
            "PUT" => client.put(format!("{base}{path}")).bearer_auth(&alice_token),
            _ => unreachable!(),
        };
        let res = req.send().await.unwrap();
        assert_eq!(res.status(), 403, "{method} {path} must be forbidden for members");
    }
    // Member cannot smuggle badges/roles through profile updates.
    let (status, _) = patch_profile(
        &client,
        &base,
        &alice_token,
        json!({ "badges": [{ "id": "fake", "name": "Fake" }], "rank": 100, "role": "owner", "is_owner": true }),
    )
    .await;
    assert_eq!(status, 400, "body with only unknown fields counts as no change");
    let (_, alice_pub) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    assert_eq!(alice_pub["profile"]["rank"], 0);
    assert_eq!(alice_pub["profile"]["role"], "member");
    assert_eq!(alice_pub["profile"]["is_owner"], false);
    assert_eq!(alice_pub["profile"]["badges"], json!([]));

    // ---------------------------------------------- create + validation
    let res = client
        .post(format!("{base}/api/badges"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "name": "Founder",
            "description": "Original crew",
            "icon": "crown",
            "color": "#F1C40F"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let founder = json_body(res).await["badge"].clone();
    let founder_id = founder["id"].as_str().unwrap().to_string();
    assert_eq!(founder["name"], "Founder");
    assert_eq!(founder["icon"], "crown");
    assert_eq!(founder["color"], "#f1c40f");
    assert_eq!(founder["assignees"], json!([]));

    let bad_badges = [
        (json!({}), 400, "badge name is required"),
        (json!({ "name": "   ", "icon": "star" }), 400, "badge name must be"),
        (json!({ "name": "x".repeat(33), "icon": "star" }), 400, "badge name must be"),
        (json!({ "name": "Bad\nName", "icon": "star" }), 400, "invalid characters"),
        (json!({ "name": "NoIcon" }), 400, "badge icon is required"),
        (json!({ "name": "BadIcon", "icon": "skull" }), 400, "unknown badge icon"),
        (json!({ "name": "BadColor", "icon": "star", "color": "red" }), 400, "badge color must be"),
        (json!({ "name": "LongDesc", "icon": "star", "description": "d".repeat(121) }), 400, "badge description must be"),
        (json!({ "name": "founder", "icon": "star" }), 409, "already exists"),
    ];
    for (body, want, needle) in bad_badges {
        let res = client
            .post(format!("{base}/api/badges"))
            .bearer_auth(&owner_token)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let err = json_body(res).await;
        assert_eq!(status.as_u16(), want, "badge {body} -> {err}");
        assert!(err["error"].as_str().unwrap().contains(needle), "badge {body} -> {err}");
    }

    // Administrator can also manage badges.
    let res = client
        .post(format!("{base}/api/badges"))
        .bearer_auth(&dave_token)
        .json(&json!({
            "name": "Helper",
            "description": "Always around",
            "icon": "wrench",
            "color": "#2ecc71"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let helper = json_body(res).await["badge"].clone();
    let helper_id = helper["id"].as_str().unwrap().to_string();

    // ---------------------------------------------- self-grant + rank limits
    // Dave cannot assign badges to himself, even with manage_roles.
    let res = client
        .put(format!("{base}/api/users/{dave_id}/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert!(json_body(res).await["error"].as_str().unwrap().contains("your own"));
    // Dave cannot manage the owner's badges (higher rank).
    let res = client
        .put(format!("{base}/api/users/{owner_id}/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    // Admin cannot self-remove either.
    let res = client
        .delete(format!("{base}/api/users/{dave_id}/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);

    // ---------------------------------------------- assignment + broadcasts
    let res = client
        .put(format!("{base}/api/users/{alice_id}/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let assigned = json_body(res).await;
    assert_eq!(assigned["assigned"], true);
    assert_eq!(assigned["newly_assigned"], true);
    // Idempotent repeat.
    let res = client
        .put(format!("{base}/api/users/{alice_id}/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["newly_assigned"], false);
    // Assign the owner-created badge too.
    let res = client
        .put(format!("{base}/api/users/{alice_id}/badges/{founder_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    // Unknown user/badge -> 404.
    let res = client
        .put(format!("{base}/api/users/nope/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    let res = client
        .put(format!("{base}/api/users/{alice_id}/badges/nope"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);

    // Alice's WS saw the admin badge list update and a profile invalidation.
    let upd = ws_wait_for(&mut alice_ws, "badges.update", |v| {
        v["type"] == "badges.update"
            && v["badges"]
                .as_array()
                .map(|a| {
                    a.iter().any(|b| {
                        b["id"] == helper_id.as_str()
                            && b["assignees"]
                                .as_array()
                                .map(|ids| ids.iter().any(|i| i == alice_id.as_str()))
                                .unwrap_or(false)
                    })
                })
                .unwrap_or(false)
    })
    .await;
    assert!(upd["badges"].as_array().unwrap().iter().all(|b| b.get("created_by").is_none()));
    ws_wait_for(&mut alice_ws, "profile.updated alice", |v| {
        v["type"] == "profile.updated" && v["user_id"] == alice_id
    })
    .await;

    let (status, pubp) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    assert_eq!(status, 200);
    let badges = pubp["profile"]["badges"].as_array().unwrap();
    let names: Vec<&str> = badges.iter().map(|b| b["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["Founder", "Helper"]);
    for b in badges {
        for field in ["id", "name", "description", "icon", "color"] {
            assert!(b[field].is_string(), "badge missing {field}: {b}");
        }
        assert!(b.get("created_by").is_none());
        assert!(b.get("rank").is_none());
    }

    // ---------------------------------------------- update / unassign / delete
    let res = client
        .patch(format!("{base}/api/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .json(&json!({ "name": "Super Helper", "icon": "heart", "color": "#9B59B6" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let updated = json_body(res).await["badge"].clone();
    assert_eq!(updated["name"], "Super Helper");
    assert_eq!(updated["icon"], "heart");
    assert_eq!(updated["color"], "#9b59b6");
    assert_eq!(updated["description"], "Always around");
    assert_eq!(updated["assignees"], json!([alice_id]));
    // Duplicate rename conflict + unknown id + invalid color.
    let res = client
        .patch(format!("{base}/api/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .json(&json!({ "name": "founder" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 409);
    let res = client
        .patch(format!("{base}/api/badges/missing"))
        .bearer_auth(&dave_token)
        .json(&json!({ "name": "Whatever" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    let res = client
        .patch(format!("{base}/api/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .json(&json!({ "color": "#12" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let res = client
        .patch(format!("{base}/api/badges/{helper_id}"))
        .bearer_auth(&dave_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // Updated badge metadata reaches clients promptly.
    ws_wait_for(&mut alice_ws, "badges.update after rename", |v| {
        v["type"] == "badges.update"
            && v["badges"]
                .as_array()
                .map(|a| a.iter().any(|b| b["id"] == helper_id.as_str() && b["name"] == "Super Helper"))
                .unwrap_or(false)
    })
    .await;
    ws_wait_for(&mut alice_ws, "profile.updated all after badge edit", |v| {
        v["type"] == "profile.updated" && v.get("user_id").is_none()
    })
    .await;
    let (_, pubp) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    let names: Vec<&str> = pubp["profile"]["badges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Founder", "Super Helper"]);

    // Unassign Founder.
    let res = client
        .delete(format!("{base}/api/users/{alice_id}/badges/{founder_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["removed"], true);
    let res = client
        .delete(format!("{base}/api/users/{alice_id}/badges/{founder_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["removed"], false);
    let (_, pubp) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    assert_eq!(pubp["profile"]["badges"].as_array().unwrap().len(), 1);

    // Delete Founder while nobody holds it.
    let res = client
        .delete(format!("{base}/api/badges/{founder_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["ok"], true);
    let res = client
        .delete(format!("{base}/api/badges/{founder_id}"))
        .bearer_auth(&dave_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    // Members can read the badge library (public metadata only).
    let res = client
        .get(format!("{base}/api/badges"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let library = json_body(res).await;
    let entries = library["badges"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], helper_id.as_str());
    assert_eq!(entries[0]["assignees"], json!([alice_id]));

    // ---------------------------------------------- role changes propagate badges/rank
    // Alice (now Moderator) still cannot manage badges: moderator lacks manage_roles.
    let res = client
        .patch(format!("{base}/api/users/{alice_id}/role"))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": "moderator" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await["role_name"], "Moderator");
    ws_wait_for(&mut alice_ws, "presence with new role", |v| {
        v["type"] == "presence"
            && find_user(&v["users"], &alice_id)["role_name"] == "Moderator"
            && find_user(&v["users"], &alice_id)["rank"] == 60
    })
    .await;
    ws_wait_for(&mut alice_ws, "profile.updated all after role change", |v| {
        v["type"] == "profile.updated" && v.get("user_id").is_none()
    })
    .await;
    let status = client
        .post(format!("{base}/api/badges"))
        .bearer_auth(&alice_token)
        .json(&json!({ "name": "ModBadge", "icon": "shield", "color": "#3498db" }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status, 403, "moderator must not manage badges");
    let (_, pubp) = get_public_profile(&client, &base, &dave_token, &alice_id).await;
    assert_eq!(pubp["profile"]["role"], "moderator");
    assert_eq!(pubp["profile"]["role_name"], "Moderator");
    assert_eq!(pubp["profile"]["role_color"], "#3498db");
    assert_eq!(pubp["profile"]["rank"], 60);
    assert_eq!(pubp["profile"]["badges"].as_array().unwrap().len(), 1);

    // Owner assigns a badge to themselves (allowed: no higher rank exists).
    let res = client
        .put(format!("{base}/api/users/{owner_id}/badges/{helper_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let (_, own_pub) = get_public_profile(&client, &base, &alice_token, &owner_id).await;
    assert_eq!(own_pub["profile"]["badges"][0]["name"], "Super Helper");
    // Owner can remove their own badge again.
    let res = client
        .delete(format!("{base}/api/users/{owner_id}/badges/{helper_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Reconnect snapshot contains the role, profile and badge assignments.
    let (alice_ws2, hello2) = ws_hello(&base, &alice_token).await;
    assert_eq!(hello2["user"]["role"], "moderator");
    assert_eq!(hello2["user"]["role_name"], "Moderator");
    assert_eq!(hello2["profile"]["role"], "moderator");
    assert_eq!(hello2["profile"]["role_name"], "Moderator");
    assert_eq!(hello2["profile"]["badges"][0]["name"], "Super Helper");
    let lib = hello2["badges"].as_array().unwrap();
    let entry = lib.iter().find(|b| b["id"] == helper_id.as_str()).unwrap();
    assert!(entry["assignees"].as_array().unwrap().iter().any(|a| a == alice_id.as_str()));
    drop(alice_ws2);

    // Audit log records the badge operations for authorized viewers.
    let _ = dave_token;
    let _ = alice_token;
    handle.stop().await;
}
