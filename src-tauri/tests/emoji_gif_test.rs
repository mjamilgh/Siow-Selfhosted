//! End-to-end integration tests for the Emoji & GIF Center backend:
//! custom emoji library lifecycle & permissions, stable `<ce:id>` message /
//! reaction references across renames/deletions, GIF upload validation,
//! attachments/WS sync/storage accounting, and the optional online GIF
//! provider adapter (mock HTTP provider, never the public internet).
#![cfg(feature = "host-edition")]

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, GifOptions, ServerOptions};
use siow_lib::server::{start_server, ServerHandle};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

const OWNER_USER: &str = "owner";
const OWNER_PASS: &str = "owner-password-123";

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
}

fn options(
    data_dir: std::path::PathBuf,
    max_users: usize,
    max_upload_bytes: u64,
    gifs: GifOptions,
) -> ServerOptions {
    ServerOptions {
        data_dir,
        bind_addr: "127.0.0.1".into(),
        port: 0,
        server_name: "Test Siow".into(),
        public_endpoint: None,
        max_users,
        max_upload_bytes,
        tls_cert: None,
        tls_key: None,
        bootstrap_owner: Some(BootstrapOwner {
            username: OWNER_USER.into(),
            display_name: "Owner".into(),
            password: OWNER_PASS.into(),
        }),
        music: Default::default(),
        gifs,
        profile: Default::default(),
    }
}

async fn start_test_server(
    max_users: usize,
    max_upload_bytes: u64,
    gifs: GifOptions,
) -> (ServerHandle, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let handle = start_server(options(dir.path().join("data"), max_users, max_upload_bytes, gifs))
        .await
        .expect("server should start");
    (handle, dir)
}

async fn json_body(res: reqwest::Response) -> Value {
    res.json::<Value>().await.unwrap_or(Value::Null)
}

async fn api(
    client: &reqwest::Client,
    method: &str,
    base: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (reqwest::StatusCode, Value) {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
    let mut req = client.request(method, format!("{base}{path}")).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn add_member(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    username: &str,
    display: &str,
) -> (String, String) {
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let invite = json_body(res).await["code"].as_str().unwrap().to_string();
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
    let v = json_body(res).await;
    assert_eq!(status, 200, "register {username} failed: {v}");
    (
        v["token"].as_str().unwrap().to_string(),
        v["user"]["id"].as_str().unwrap().to_string(),
    )
}

async fn upload_raw(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    filename: &str,
    content_type: Option<&str>,
    data: &[u8],
) -> (reqwest::StatusCode, Value) {
    let mut part = reqwest::multipart::Part::bytes(data.to_vec()).file_name(filename.to_string());
    if let Some(ct) = content_type {
        part = part.mime_str(ct).unwrap();
    }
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

async fn upload_emoji(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    name: &str,
    shortcode: &str,
    filename: &str,
    data: &[u8],
) -> (reqwest::StatusCode, Value) {
    let form = reqwest::multipart::Form::new()
        .text("name", name.to_string())
        .text("shortcode", shortcode.to_string())
        .part(
            "file",
            reqwest::multipart::Part::bytes(data.to_vec()).file_name(filename.to_string()),
        );
    let res = client
        .post(format!("{base}/api/emojis"))
        .bearer_auth(token)
        .multipart(form)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn send_message(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel: &str,
    content: &str,
    client_id: &str,
    attachment_ids: &[String],
    reply_to_id: Option<i64>,
) -> (reqwest::StatusCode, Value) {
    let mut body = json!({ "content": content, "client_id": client_id, "attachment_ids": attachment_ids });
    if let Some(reply) = reply_to_id {
        body["reply_to_id"] = json!(reply);
    }
    let res = client
        .post(format!("{base}/api/channels/{channel}/messages"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn history(client: &reqwest::Client, base: &str, token: &str) -> Vec<Value> {
    let res = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    json_body(res).await.as_array().cloned().unwrap_or_default()
}

// ---------------------------------------------------------------- WS helpers

async fn ws_hello(base: &str, token: &str) -> (Ws, Value) {
    let url = format!("{}/ws?token={}", base.replace("http://", "ws://"), token);
    let (mut ws, _) = connect_async(url).await.expect("ws connect");
    let hello = ws_wait_for(&mut ws, "hello", |v| v["type"] == "hello").await;
    (ws, hello)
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
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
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

/// Drain any already-queued events briefly so unrelated WS frames don't hide
/// the next assertion target.
async fn ws_drain(ws: &mut Ws, ms: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        if tokio::time::timeout(remaining, ws_recv(ws)).await.ok().flatten().is_none() {
            return;
        }
    }
}

// ----------------------------------------------------------- image fixtures

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn png_chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let mut crc_in = Vec::from(&kind[..]);
    crc_in.extend_from_slice(payload);
    out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
    out
}

fn tiny_png(width: u32, height: u32) -> Vec<u8> {
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    png.extend(png_chunk(b"IHDR", &ihdr));
    png.extend(png_chunk(
        b"IDAT",
        &[0x78, 0x9C, 0x63, 0x60, 0x60, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01],
    ));
    png.extend(png_chunk(b"IEND", &[]));
    png
}

fn tiny_gif() -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(b"GIF89a");
    v.extend_from_slice(&[1, 0, 1, 0, 0x80, 0, 0]);
    v.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
    v.extend_from_slice(&[0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]);
    v.push(0x3B);
    v
}

fn gif_frames(frames: u16, delay: u16, width: u16, height: u16) -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(b"GIF89a");
    v.extend_from_slice(&width.to_le_bytes());
    v.extend_from_slice(&height.to_le_bytes());
    v.push(0x80);
    v.extend_from_slice(&[0, 0]);
    v.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
    for _ in 0..frames {
        v.extend_from_slice(&[0x21, 0xF9, 4, 0]);
        v.extend_from_slice(&delay.to_le_bytes());
        v.extend_from_slice(&[0, 0]);
        v.extend_from_slice(&[0x2C, 0, 0, 0, 0]);
        v.extend_from_slice(&width.to_le_bytes());
        v.extend_from_slice(&height.to_le_bytes());
        v.extend_from_slice(&[0, 2, 2, 0x44, 0x01, 0]);
    }
    v.push(0x3B);
    v
}

fn animated_gif() -> Vec<u8> {
    gif_frames(3, 20, 4, 4)
}

/// Embed a GIF comment extension of `pad_bytes` (split into 255-byte
/// sub-blocks) before the trailer. Produces a structurally valid GIF whose
/// byte size exceeds any fixed limit while its dimensions/frames stay tiny.
fn gif_with_comment_padding(gif: &[u8], pad_bytes: usize) -> Vec<u8> {
    assert_eq!(gif.last(), Some(&0x3B), "source GIF must end with a trailer");
    let mut out = gif[..gif.len() - 1].to_vec();
    out.push(0x21);
    out.push(0xFE);
    let mut remaining = pad_bytes;
    while remaining > 0 {
        let n = remaining.min(255);
        out.push(n as u8);
        out.extend(std::iter::repeat(b'x').take(n));
        remaining -= n;
    }
    out.push(0);
    out.push(0x3B);
    out
}

fn stored_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

const SECRET_KEY: &str = "secret-test-key-12345";

// ============================================================================
// Mock GIF provider (raw HTTP/1.1 on loopback; supports Giphy + Tenor shapes)
// ============================================================================

struct MockProvider {
    base: String,
    requests: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

async fn spawn_mock_provider(gif: Vec<u8>) -> MockProvider {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let requests: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let reqs = requests.clone();
    let task_base = base.clone();
    let task = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let reqs = reqs.clone();
                    let base = task_base.clone();
                    let gif = gif.clone();
                    tokio::spawn(async move {
                        handle_mock(stream, reqs, base, gif).await;
                    });
                }
                Err(_) => break,
            }
        }
    });
    MockProvider { base, requests, task }
}

async fn handle_mock(
    mut stream: TcpStream,
    requests: Arc<Mutex<Vec<String>>>,
    base: String,
    gif: Vec<u8>,
) {
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 1024];
    loop {
        match stream.read(&mut tmp).await {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let line = text.lines().next().unwrap_or("");
    let target = line.split_whitespace().nth(1).unwrap_or("/").to_string();
    requests.lock().unwrap().push(target.clone());
    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));

    let giphy_search = {
        let good = json!({
            "id": "good1",
            "title": "Party Time",
            "images": {
                "fixed_width": { "url": format!("{base}/media/good1.gif"), "width": "120", "height": "90" }
            }
        });
        let evil = json!({
            "id": "evil1",
            "title": "Evil",
            "images": {
                "fixed_width": { "url": "https://evil.example/x.gif", "width": "120", "height": "90" }
            }
        });
        let bad_id = json!({
            "id": "bad id!",
            "title": "Bad id",
            "images": {
                "fixed_width": { "url": format!("{base}/media/good1.gif"), "width": "120", "height": "90" }
            }
        });
        json!({ "data": [good, evil, bad_id] }).to_string()
    };
    let tenor_search = {
        let good = json!({
            "id": "t1",
            "content_description": "Tenor Party",
            "media_formats": {
                "tinygif": { "url": format!("{base}/media/good1.gif"), "dims": [120, 90] }
            }
        });
        let evil = json!({
            "id": "tevil",
            "content_description": "Evil",
            "media_formats": {
                "tinygif": { "url": "https://evil.example/x.gif", "dims": [120, 90] }
            }
        });
        json!({ "results": [good, evil] }).to_string()
    };

    let is_tenor_search = query.contains("key=") && !query.contains("api_key=");
    let mut status: u16 = 200;
    let mut ctype = "application/json";
    let body: Vec<u8> = match path {
        "/search" if query.contains("q=badjson") => b"this is not json".to_vec(),
        "/search" if query.contains("q=limited") => {
            status = 429;
            b"{}".to_vec()
        }
        "/search" if query.contains("q=servererr") => {
            status = 500;
            b"oops".to_vec()
        }
        "/search" | "/trending" | "/featured" => {
            if is_tenor_search {
                tenor_search.into_bytes()
            } else {
                giphy_search.into_bytes()
            }
        }
        "/gifs/good1" => json!({
            "data": { "id": "good1", "images": { "original": { "url": format!("{base}/media/good1.gif") } } }
        })
        .to_string()
        .into_bytes(),
        "/gifs/evil" => json!({
            "data": { "id": "evil", "images": { "original": { "url": "https://evil.example/evil.gif" } } }
        })
        .to_string()
        .into_bytes(),
        "/gifs/notgif" => json!({
            "data": { "id": "notgif", "images": { "original": { "url": format!("{base}/media/notgif.gif") } } }
        })
        .to_string()
        .into_bytes(),
        "/gifs/big" => json!({
            "data": { "id": "big", "images": { "original": { "url": format!("{base}/media/big.gif") } } }
        })
        .to_string()
        .into_bytes(),
        "/gifs/badjson" => b"not json at all".to_vec(),
        "/gifs/mismatch" => json!({
            "data": { "id": "someoneelse", "images": { "original": { "url": format!("{base}/media/good1.gif") } } }
        })
        .to_string()
        .into_bytes(),
        "/gifs/notfound" => {
            status = 404;
            b"{}".to_vec()
        }
        "/gifs/limited" => {
            status = 429;
            b"{}".to_vec()
        }
        "/posts" => {
            if query.contains("ids=tevil") {
                json!({
                    "results": [{ "id": "tevil", "media_formats": { "gif": { "url": "https://evil.example/evil.gif" } } }]
                })
                .to_string()
                .into_bytes()
            } else {
                json!({
                    "results": [{ "id": "t1", "media_formats": { "gif": { "url": format!("{base}/media/good1.gif") } } }]
                })
                .to_string()
                .into_bytes()
            }
        }
        "/media/good1.gif" => {
            ctype = "image/gif";
            gif
        }
        "/media/notgif.gif" => {
            ctype = "image/gif";
            b"this is definitely not a gif".to_vec()
        }
        "/media/big.gif" => {
            ctype = "image/gif";
            // Valid animated GIF padded with a large comment extension; the
            // serving server's general upload limit (1 MB) is far below this.
            gif_with_comment_padding(&gif, 2_000_000)
        }
        _ => {
            status = 404;
            b"{}".to_vec()
        }
    };
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&body).await;
    let _ = stream.shutdown().await;
}

fn loopback_gif_options(provider: &str, base: &str, key: &str) -> GifOptions {
    GifOptions {
        provider: Some(provider.into()),
        api_key: Some(key.into()),
        base_url: Some(base.into()),
        allow_private_network: true,
    }
}

// ============================================================================
// Test 1: Custom emoji library lifecycle, validation, permissions, WS sync
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn emoji_library_crud_validation_permissions_and_ws_sync() {
    let (handle, _dir) = start_test_server(6, 2 * 1024 * 1024, GifOptions::default()).await;
    let base = handle.info.local_url.clone();
    let files_dir = std::path::PathBuf::from(handle.info.files_dir.clone());
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();

    let (alice_token, _alice_id) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    // Alice (plain member) connects first: hello carries empty emoji library and
    // an unconfigured GIF provider status.
    let (mut alice_ws, hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(hello["emojis"], json!([]));
    assert_eq!(hello["gif"]["configured"], false);
    assert!(hello["gif"]["provider"].is_null());

    // A custom role with only `manage_emojis` grants management, nothing else.
    let (status, role) = api(
        &client,
        "POST",
        &base,
        "/api/roles",
        &owner_token,
        Some(json!({
            "name": "emoji-admin",
            "rank": 30,
            "global_permissions": ["manage_emojis"],
            "channel_permissions": ["view_channel", "send_messages", "add_reactions"]
        })),
    )
    .await;
    assert_eq!(status, 200, "create role failed: {role}");
    let role_id = role["id"].as_str().unwrap().to_string();
    assert_eq!(role["global_permissions"], json!(["manage_emojis"]));
    let (status, _) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/users/{bob_id}/role"),
        &owner_token,
        Some(json!({ "role_id": role_id })),
    )
    .await;
    assert_eq!(status, 200);

    let png1 = tiny_png(1, 1);
    let png2 = tiny_png(2, 3);
    // Animated GIF emoji larger than the old 512 KB application limit: there is
    // no byte ceiling any more, only structural validation.
    let gif = gif_with_comment_padding(&animated_gif(), 700 * 1024);
    assert!(gif.len() > 512 * 1024);

    // Members cannot upload, even with valid input.
    let (status, _) = upload_emoji(&client, &base, &alice_token, "Nope", "nope", "nope.png", &png1).await;
    assert_eq!(status, 403);

    // Validation happens before anything is persisted.
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Bad", "1bad", "a.png", &png1).await;
    assert_eq!(status, 400, "{err}");
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Bad", "a", "a.png", &png1).await;
    assert_eq!(status, 400, "{err}");
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Bad:Name", "valid", "a.png", &png1).await;
    assert_eq!(status, 400, "{err}");
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Svg", "svg_emoji", "x.svg", b"<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>").await;
    assert_eq!(status, 400, "{err}");
    assert!(err["error"].as_str().unwrap().contains("PNG, WebP and GIF"));
    let mut corrupt_png = png1.clone();
    let last = corrupt_png.len() - 5;
    corrupt_png[last] ^= 0xFF;
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Corrupt", "corrupt_png", "c.png", &corrupt_png).await;
    assert_eq!(status, 400, "{err}");
    assert!(stored_files(&files_dir).is_empty(), "rejected uploads must not leave files behind");

    // Owner uploads a PNG emoji. Shortcode is normalized (`:`, case).
    let (status, heart) = upload_emoji(&client, &base, &owner_token, "Siow Heart", ":Siow_Heart:", "heart.png", &png1).await;
    assert_eq!(status, 200, "upload failed: {heart}");
    let heart_id = heart["id"].as_str().unwrap().to_string();
    assert_eq!(heart["name"], "Siow Heart");
    assert_eq!(heart["shortcode"], "siow_heart");
    assert_eq!(heart["mime"], "image/png");
    assert_eq!(heart["url"], format!("/api/emoji-files/{heart_id}"));
    assert_eq!(heart["animated"], false);
    assert_eq!(heart["enabled"], true);
    assert_eq!(heart["width"], 1);
    assert_eq!(heart["size"], png1.len() as i64);
    assert_eq!(heart["created_by_name"], "Owner");
    assert!(heart["created_at"].as_str().unwrap().len() > 10);

    // Every connected client receives the library update.
    let evt = ws_wait_for(&mut alice_ws, "emoji.library.updated after create", |v| {
        v["type"] == "emoji.library.updated"
            && v["emojis"].as_array().map(|a| a.len()) == Some(1)
    })
    .await;
    assert_eq!(evt["emojis"][0]["id"], heart_id.as_str());

    // Administrator-like manager (bob via custom role) uploads a large animated
    // GIF (> 512 KB, the old emoji byte limit).
    let (status, party) = upload_emoji(&client, &base, &bob_token, "Party", "party_gif", "party.gif", &gif).await;
    assert_eq!(status, 200, "manager upload failed: {party}");
    let party_id = party["id"].as_str().unwrap().to_string();
    assert_eq!(party["mime"], "image/gif");
    assert_eq!(party["animated"], true);
    assert_eq!(party["size"], gif.len() as i64);
    assert!(party["size"].as_i64().unwrap() > 512 * 1024);
    // The stored file streams back byte-exact through the authenticated route.
    let res = client
        .get(format!("{base}/api/emoji-files/{party_id}?token={alice_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/gif");
    assert_eq!(res.bytes().await.unwrap().as_ref(), gif.as_slice());
    assert_eq!(party["created_by"], bob_id.as_str());
    assert_eq!(party["created_by_name"], "Bob");
    ws_wait_for(&mut alice_ws, "emoji.library.updated after manager upload", |v| {
        v["type"] == "emoji.library.updated" && v["emojis"].as_array().map(|a| a.len()) == Some(2)
    })
    .await;

    let files_after_two = stored_files(&files_dir);
    assert_eq!(files_after_two.len(), 2);

    // Duplicate name / shortcode / image are all rejected with 409 and leave no files.
    let (status, err) = upload_emoji(&client, &base, &owner_token, "siow heart", "other_code", "x.png", &png2).await;
    assert_eq!(status, 409, "{err}");
    assert_eq!(err["error"], "an emoji with this name already exists");
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Other Name", "PARTY_GIF", "x.png", &png2).await;
    assert_eq!(status, 409, "{err}");
    assert_eq!(err["error"], "this emoji shortcode is already taken");
    let (status, err) = upload_emoji(&client, &base, &owner_token, "Dup Image", "dup_image", "x.png", &png1).await;
    assert_eq!(status, 409, "{err}");
    assert_eq!(err["error"], "this emoji image has already been uploaded");
    assert_eq!(stored_files(&files_dir), files_after_two);

    // Members can list enabled emojis, but cannot manage anything.
    let (status, list) = api(&client, "GET", &base, "/api/emojis", &alice_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(list["emojis"].as_array().unwrap().len(), 2);
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/emojis/{heart_id}"), &alice_token, Some(json!({ "name": "Hacked" }))).await;
    assert_eq!(status, 403);
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/emojis/{heart_id}"), &alice_token, None).await;
    assert_eq!(status, 403);

    // Download requires auth; query token works; response headers are locked down.
    let res = client.get(format!("{base}/api/emoji-files/{heart_id}")).send().await.unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .get(format!("{base}/api/emoji-files/{heart_id}?token=not-a-real-token"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .get(format!("{base}/api/emoji-files/{heart_id}?token={alice_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(res.headers().get("x-content-type-options").unwrap(), "nosniff");
    assert!(res.headers().get("content-security-policy").unwrap().to_str().unwrap().contains("sandbox"));
    assert_eq!(res.bytes().await.unwrap().as_ref(), png1.as_slice());

    // Manager updates name/shortcode and disables the emoji.
    let (status, updated) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/emojis/{heart_id}"),
        &bob_token,
        Some(json!({ "name": "Love It", "shortcode": "love_it", "enabled": false })),
    )
    .await;
    assert_eq!(status, 200, "{updated}");
    assert_eq!(updated["id"], heart_id.as_str(), "id must stay stable across renames");
    assert_eq!(updated["name"], "Love It");
    assert_eq!(updated["shortcode"], "love_it");
    assert_eq!(updated["enabled"], false);
    let evt = ws_wait_for(&mut alice_ws, "emoji.library.updated after patch", |v| {
        v["type"] == "emoji.library.updated"
            && v["emojis"]
                .as_array()
                .map(|a| a.iter().any(|e| e["id"] == heart_id.as_str() && e["enabled"] == false && e["shortcode"] == "love_it"))
                .unwrap_or(false)
    })
    .await;
    assert_eq!(evt["emojis"].as_array().unwrap().len(), 2, "WS library includes disabled entries for history rendering");

    // Members only see enabled emojis in the API; managers see every emoji.
    let (_, list) = api(&client, "GET", &base, "/api/emojis", &alice_token, None).await;
    assert_eq!(list["emojis"].as_array().unwrap().len(), 1);
    assert_eq!(list["emojis"][0]["id"], party_id.as_str());
    let (_, list) = api(&client, "GET", &base, "/api/emojis", &bob_token, None).await;
    assert_eq!(list["emojis"].as_array().unwrap().len(), 2);
    // Disabled emoji remains downloadable so existing messages still render.
    let res = client
        .get(format!("{base}/api/emoji-files/{heart_id}?token={alice_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Invalid updates are rejected.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/emojis/{heart_id}"), &bob_token, Some(json!({}))).await;
    assert_eq!(status, 400);
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/emojis/{heart_id}"), &bob_token, Some(json!({ "shortcode": "party_gif" }))).await;
    assert_eq!(status, 409);
    let (status, _) = api(&client, "PATCH", &base, "/api/emojis/does-not-exist", &bob_token, Some(json!({ "enabled": true }))).await;
    assert_eq!(status, 404);

    // Deleting removes the row and file; repeat deletion is 404.
    let (status, del) = api(&client, "DELETE", &base, &format!("/api/emojis/{party_id}"), &bob_token, None).await;
    assert_eq!(status, 200, "{del}");
    assert_eq!(del["ok"], true);
    let res = client
        .get(format!("{base}/api/emoji-files/{party_id}?token={owner_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/emojis/{party_id}"), &bob_token, None).await;
    assert_eq!(status, 404);
    ws_wait_for(&mut alice_ws, "emoji.library.updated after delete", |v| {
        v["type"] == "emoji.library.updated" && v["emojis"].as_array().map(|a| a.len()) == Some(1)
    })
    .await;
    assert_eq!(stored_files(&files_dir).len(), 1, "deleted emoji file must be removed from disk");

    // Storage accounting: custom emoji files are known internal files (never
    // reported as orphans and never removed by orphan cleanup), while a real
    // stray file is detected and cleaned.
    std::fs::write(files_dir.join("stray-junk.bin"), b"junk").unwrap();
    let (status, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(status, 200, "{report}");
    assert_eq!(report["orphan_count"], 1, "only the stray file is an orphan: {report}");
    assert!(!report["files"].as_array().unwrap().iter().any(|f| f["mime"] == "image/png" && f["filename"] == "heart.png"));
    let (status, _) = api(&client, "DELETE", &base, "/api/storage/orphans", &owner_token, None).await;
    assert_eq!(status, 200);
    let files = stored_files(&files_dir);
    assert!(!files.iter().any(|f| f == "stray-junk.bin"));
    let res = client
        .get(format!("{base}/api/emoji-files/{heart_id}?token={owner_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "orphan cleanup must keep custom emoji files");
}

// ============================================================================
// Test 2: Stable custom emoji refs in messages, edits, replies and reactions
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn custom_emoji_messages_renames_reactions_and_deletion() {
    let (handle, _dir) = start_test_server(6, 2 * 1024 * 1024, GifOptions::default()).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, alice_id) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    let (status, heart) = upload_emoji(&client, &base, &owner_token, "Siow Heart", "siow_heart", "heart.png", &tiny_png(1, 1)).await;
    assert_eq!(status, 200, "{heart}");
    let heart_id = heart["id"].as_str().unwrap().to_string();
    let (status, party) = upload_emoji(&client, &base, &owner_token, "Party", "party", "party.gif", &animated_gif()).await;
    assert_eq!(status, 200, "{party}");
    let party_id = party["id"].as_str().unwrap().to_string();
    let heart_tok = format!("<ce:{heart_id}>");
    let party_tok = format!("<ce:{party_id}>");

    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;
    let (mut bob_ws, _) = ws_hello(&base, &bob_token).await;

    // Shortcode tokens in outgoing messages are normalized to stable IDs;
    // unknown shortcodes stay literal text.
    let (status, msg) = send_message(
        &client,
        &base,
        &alice_token,
        "general",
        &format!("hello :siow_heart: and :unknown: and :party:"),
        "ce-msg-1",
        &[],
        None,
    )
    .await;
    assert_eq!(status, 200, "{msg}");
    let msg_id = msg["id"].as_i64().unwrap();
    assert_eq!(
        msg["content"].as_str().unwrap(),
        format!("hello {heart_tok} and :unknown: and {party_tok}")
    );
    // A second client sees the normalized content in real time and in history.
    let evt = ws_wait_for(&mut bob_ws, "message.new normalized content", |v| {
        v["type"] == "message.new" && v["message"]["id"] == msg_id
    })
    .await;
    assert_eq!(evt["message"]["content"], msg["content"]);
    let hist = history(&client, &base, &bob_token).await;
    assert_eq!(hist.last().unwrap()["content"], msg["content"]);

    // Editing with shortcodes normalizes too; raw `<ce:id>` remains stable.
    let (status, edited) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/messages/{msg_id}"),
        &alice_token,
        Some(json!({ "content": "edited :siow_heart: text" })),
    )
    .await;
    assert_eq!(status, 200, "{edited}");
    assert_eq!(edited["content"], format!("edited {heart_tok} text"));
    ws_drain(&mut owner_ws, 100).await;

    // Renaming the emoji keeps the ID; the old message is untouched and new
    // messages use the new shortcode. The old shortcode no longer resolves.
    let (status, renamed) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/emojis/{heart_id}"),
        &owner_token,
        Some(json!({ "name": "Love It", "shortcode": "love_it" })),
    )
    .await;
    assert_eq!(status, 200, "{renamed}");
    assert_eq!(renamed["id"], heart_id.as_str());
    assert_eq!(renamed["usage_messages"], 1, "rename must not break usage accounting");
    let hist = history(&client, &base, &bob_token).await;
    assert_eq!(hist.last().unwrap()["content"], format!("edited {heart_tok} text"));
    let (status, m2) = send_message(
        &client,
        &base,
        &alice_token,
        "general",
        ":love_it: and :siow_heart:",
        "ce-msg-2",
        &[],
        None,
    )
    .await;
    assert_eq!(status, 200, "{m2}");
    let m2_id = m2["id"].as_i64().unwrap();
    assert_eq!(m2["content"], format!("{heart_tok} and :siow_heart:"));
    assert_eq!(hist.last().unwrap()["id"], msg_id);

    // Reactions: custom emojis use `ce:<id>` keys, hydrate `custom_emoji`,
    // reject duplicates per user, and flow through existing WS events.
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &bob_token,
        Some(json!({ "emoji": format!("ce:{party_id}") })),
    )
    .await;
    assert_eq!(status, 200, "{res}");
    let r = &res["reactions"][0];
    assert_eq!(r["emoji"], format!("ce:{party_id}"));
    assert_eq!(r["count"], 1);
    assert_eq!(r["users"][0]["id"], bob_id.as_str());
    assert_eq!(r["custom_emoji"]["id"], party_id.as_str());
    assert_eq!(r["custom_emoji"]["shortcode"], "party");
    assert_eq!(r["custom_emoji"]["mime"], "image/gif");
    let evt = ws_wait_for(&mut owner_ws, "message.reactions with custom_emoji", |v| {
        v["type"] == "message.reactions"
            && v["message_id"] == msg_id
            && v["reactions"][0]["custom_emoji"]["id"] == party_id.as_str()
    })
    .await;
    assert_eq!(evt["reactions"][0]["emoji"], format!("ce:{party_id}"));

    // Second user increments; same user toggles off (no duplicate row).
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &alice_token,
        Some(json!({ "emoji": format!("ce:{party_id}") })),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"][0]["count"], 2);
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &bob_token,
        Some(json!({ "emoji": format!("ce:{party_id}") })),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"][0]["count"], 1);
    assert_eq!(res["reactions"][0]["users"][0]["id"], alice_id.as_str());

    // Add custom + unicode reactions together; ordering is by count then key.
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &bob_token,
        Some(json!({ "emoji": format!("ce:{heart_id}") })),
    )
    .await;
    assert_eq!(status, 200, "{res}");
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &owner_token,
        Some(json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(status, 200, "{res}");
    let reactions = res["reactions"].as_array().unwrap();
    assert_eq!(reactions.len(), 3, "{res}");
    let by_key = |key: &str| reactions.iter().find(|r| r["emoji"] == key).unwrap().clone();
    assert_eq!(by_key(&format!("ce:{party_id}"))["count"], 1);
    assert_eq!(by_key(&format!("ce:{heart_id}"))["custom_emoji"]["id"], heart_id.as_str());
    assert_eq!(by_key(&format!("ce:{heart_id}"))["custom_emoji"]["mime"], "image/png");
    assert_eq!(by_key("👍")["count"], 1);
    assert!(by_key("👍").get("custom_emoji").is_none(), "Unicode reactions must not have custom_emoji");

    // Invalid reaction keys are rejected server-side.
    for (bad, want) in [
        (format!("ce:{heart_id}-nope"), 400),
        ("ce:".to_string(), 400),
        ("ce:../../x".to_string(), 400),
        (":party:".to_string(), 400),
        ("not-an-emoji".to_string(), 400),
        ("<ce:abc>".to_string(), 400),
    ] {
        let (status, err) = api(
            &client,
            "POST",
            &base,
            &format!("/api/messages/{msg_id}/reactions"),
            &bob_token,
            Some(json!({ "emoji": bad })),
        )
        .await;
        assert_eq!(status, want, "reaction {bad:?} -> {err}");
    }

    // Removing own reaction with an encoded `ce:<id>` key works; repeat is idempotent.
    let encoded = format!("%3A{party_id}");
    let (status, res) = api(
        &client,
        "DELETE",
        &base,
        &format!("/api/messages/{msg_id}/reactions/ce{encoded}"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{res}");
    assert_eq!(res["reactions"].as_array().unwrap().len(), 2);
    let (status, res) = api(
        &client,
        "DELETE",
        &base,
        &format!("/api/messages/{msg_id}/reactions/ce{encoded}"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"].as_array().unwrap().len(), 2);
    // Bob re-adds `ce:<party>` so we can test disabling/deleting behaviour below.
    let (status, _) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &bob_token,
        Some(json!({ "emoji": format!("ce:{party_id}") })),
    )
    .await;
    assert_eq!(status, 200);

    // Replies keep stable references in their preview.
    let (status, reply) = send_message(
        &client,
        &base,
        &bob_token,
        "general",
        &format!("replying about :love_it:"),
        "ce-msg-3",
        &[],
        Some(m2_id),
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    assert_eq!(reply["content"], format!("replying about {heart_tok}"));
    assert_eq!(reply["reply_preview"]["content"], format!("{heart_tok} and :siow_heart:"));

    // Disabling an emoji hides it from the picker/member list and blocks new
    // uses, but history, existing message tokens and existing reactions remain
    // (hydration omits `custom_emoji` while disabled).
    let (status, _) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/emojis/{party_id}"),
        &owner_token,
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(status, 200);
    let (_, list) = api(&client, "GET", &base, "/api/emojis", &alice_token, None).await;
    assert_eq!(list["emojis"].as_array().unwrap().len(), 1);
    let hist = history(&client, &base, &bob_token).await;
    assert_eq!(hist.last().unwrap()["content"], format!("replying about {heart_tok}"));
    let stored = hist.iter().find(|m| m["id"] == msg_id).unwrap();
    let party_r = stored["reactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["emoji"] == format!("ce:{party_id}"))
        .expect("existing reaction must remain in history")
        .clone();
    assert_eq!(party_r["count"], 1);
    assert!(party_r.get("custom_emoji").is_none(), "disabled emoji must not hydrate: {party_r}");
    let (status, err) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &owner_token,
        Some(json!({ "emoji": format!("ce:{party_id}") })),
    )
    .await;
    assert_eq!(status, 400, "{err}");
    assert_eq!(err["error"], "emoji is not available");
    let (status, m4) = send_message(&client, &base, &alice_token, "general", ":party:", "ce-msg-4", &[], None).await;
    assert_eq!(status, 200, "{m4}");
    assert_eq!(m4["content"], ":party:", "disabled shortcodes must not resolve");

    // Deleting an emoji removes it from the library and blocks new reactions,
    // while historical messages keep the stable token and existing reactions.
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/emojis/{heart_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    let hist = history(&client, &base, &bob_token).await;
    assert_eq!(hist.iter().find(|m| m["id"] == m2_id).unwrap()["content"], format!("{heart_tok} and :siow_heart:"));
    let stored = hist.iter().find(|m| m["id"] == msg_id).unwrap();
    let heart_r = stored["reactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["emoji"] == format!("ce:{heart_id}"))
        .expect("reaction row for a deleted emoji remains stable");
    assert!(heart_r.get("custom_emoji").is_none());
    let (status, err) = api(
        &client,
        "POST",
        &base,
        &format!("/api/messages/{msg_id}/reactions"),
        &owner_token,
        Some(json!({ "emoji": format!("ce:{heart_id}") })),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "emoji is not available");
    let (status, m5) = send_message(&client, &base, &alice_token, "general", ":love_it: gone", "ce-msg-5", &[], None).await;
    assert_eq!(status, 200);
    assert_eq!(m5["content"], ":love_it: gone");
    let (_, list) = api(&client, "GET", &base, "/api/emojis", &owner_token, None).await;
    assert_eq!(list["emojis"].as_array().unwrap().len(), 1);
    assert_eq!(list["emojis"][0]["id"], party_id.as_str());

    // A fresh WebSocket hello carries the current full library (including
    // disabled entries) so reconnecting clients render history correctly.
    let (_ws2, hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(hello["emojis"].as_array().unwrap().len(), 1);
    assert_eq!(hello["emojis"][0]["id"], party_id.as_str());
    assert_eq!(hello["emojis"][0]["enabled"], false);

    let _ = (party_tok, &mut owner_ws);
}

// ============================================================================
// Test 3: GIF upload validation, attachments, WS sync and storage accounting
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gif_uploads_validation_attachments_and_storage_accounting() {
    // General attachment limit is 2 MB; GIFs are exempt from this limit and
    // validated structurally instead.
    let (handle, _dir) = start_test_server(6, 2 * 1024 * 1024, GifOptions::default()).await;
    let base = handle.info.local_url.clone();
    let files_dir = std::path::PathBuf::from(handle.info.files_dir.clone());
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, _alice_id) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, _bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    let gif = animated_gif();
    let gif_named_png = animated_gif();

    // Valid animated GIF uploaded with a .gif filename.
    let (status, gif1) = upload_raw(&client, &base, &alice_token, "party.gif", Some("image/gif"), &gif).await;
    assert_eq!(status, 200, "gif upload failed: {gif1}");
    assert_eq!(gif1["mime"], "image/gif");
    assert_eq!(gif1["filename"], "party.gif");
    assert_eq!(gif1["size"], gif.len() as i64);
    let gif1_id = gif1["id"].as_str().unwrap().to_string();
    // Second copy under an innocuous name: magic bytes win over extension/MIME.
    let (status, gif2) = upload_raw(&client, &base, &alice_token, "photo.png", Some("image/png"), &gif_named_png).await;
    assert_eq!(status, 200, "{gif2}");
    assert_eq!(gif2["mime"], "image/gif", "GIF magic must be detected regardless of extension");
    // Regular non-GIF uploads keep working unchanged.
    let (status, note) = upload_raw(&client, &base, &alice_token, "note.txt", Some("text/plain"), b"hello note").await;
    assert_eq!(status, 200, "{note}");
    assert!(note["mime"].as_str().unwrap().starts_with("text/plain"), "{note}");

    let files_after_ok = stored_files(&files_dir);
    assert_eq!(files_after_ok.len(), 3, "one internal file per accepted upload");

    // Rejections: claimed GIF that is not a GIF, real PNG named .gif, corrupt /
    // truncated GIF, invalid dimensions, too many frames, too long and pixel
    // bomb. None may leave files behind.
    let mut truncated = gif.clone();
    truncated.pop();
    let mut corrupt = gif.clone();
    let last = corrupt.len() - 2;
    corrupt[last] = 0x99;
    let cases: Vec<(&str, &str, Option<&str>, Vec<u8>)> = vec![
        ("fake.gif", "not a gif", Some("image/gif"), b"not a gif at all".to_vec()),
        ("blob.bin", "blob", Some("image/gif"), b"still not a gif".to_vec()),
        ("realpng.gif", "realpng", Some("image/png"), tiny_png(2, 2)),
        ("trunc.gif", "trunc", Some("image/gif"), truncated),
        ("corrupt.gif", "corrupt", Some("image/gif"), corrupt),
        ("wide.gif", "wide", Some("image/gif"), gif_frames(1, 1, 2000, 10)),
        ("tall.gif", "tall", Some("image/gif"), gif_frames(1, 1, 10, 2000)),
        ("many.gif", "many", Some("image/gif"), gif_frames(601, 1, 1, 1)),
        ("long.gif", "long", Some("image/gif"), gif_frames(2, 4000, 1, 1)),
        ("bomb.gif", "bomb", Some("image/gif"), gif_frames(50, 1, 1000, 1000)),
    ];
    for (filename, label, ctype, data) in cases {
        let (status, err) = upload_raw(&client, &base, &alice_token, filename, ctype, &data).await;
        assert_eq!(status, 400, "case {label} must be rejected: {err}");
        assert!(
            err["error"].as_str().map(|s| !s.is_empty()).unwrap_or(false),
            "case {label} must return an error message: {err}"
        );
        assert_eq!(
            stored_files(&files_dir),
            files_after_ok,
            "case {label} must clean up the rejected file"
        );
    }

    // A one-frame GIF is accepted and reported as static (not animated).
    let (status, still) = upload_raw(&client, &base, &alice_token, "still.gif", Some("image/gif"), &tiny_gif()).await;
    assert_eq!(status, 200, "{still}");
    assert_eq!(still["mime"], "image/gif");

    // Non-GIF files keep the normal attachment size limit.
    let files_before_limit = stored_files(&files_dir);
    let too_big_note = vec![b'a'; 2 * 1024 * 1024 + 1];
    let (status, err) = upload_raw(&client, &base, &alice_token, "big-note.txt", Some("text/plain"), &too_big_note).await;
    assert_eq!(status, 413, "non-GIF over limit must stay rejected: {err}");
    assert!(err["error"].as_str().unwrap().contains("larger than the maximum allowed size"));
    assert_eq!(stored_files(&files_dir), files_before_limit, "rejected non-GIF must not leave a file");

    // A structurally valid GIF larger than the old 15 MB cap AND larger than
    // the server's general 2 MB attachment limit is accepted and streamed
    // through the full upload persistence/download lifecycle.
    let large_gif = gif_with_comment_padding(&animated_gif(), 16 * 1024 * 1024);
    assert!(large_gif.len() > 16 * 1024 * 1024);
    let (status, large) = upload_raw(&client, &base, &alice_token, "large.gif", Some("image/gif"), &large_gif).await;
    assert_eq!(status, 200, "large GIF upload failed: {large}");
    assert_eq!(large["mime"], "image/gif");
    assert_eq!(large["size"], large_gif.len() as i64);
    let large_id = large["id"].as_str().unwrap().to_string();
    let res = client
        .get(format!("{base}/api/files/{large_id}?token={bob_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/gif");
    let dl = res.bytes().await.unwrap();
    assert_eq!(dl.len(), large_gif.len());
    assert_eq!(&dl[..6], b"GIF89a");
    assert!(dl == large_gif.as_slice(), "large GIF download must be byte-exact");

    // A GIF uploaded under a misleading .png name is still served as image/gif.
    let png_named_id = gif2["id"].as_str().unwrap().to_string();
    let res = client
        .get(format!("{base}/api/files/{png_named_id}?token={bob_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/gif");

    // Permission: a member without send access in any text channel cannot
    // upload GIFs (existing upload authorization applies unchanged).
    let (_carol_token, carol_id) = add_member(&client, &base, &owner_token, "carol", "Carol").await;
    let (status, role) = api(
        &client,
        "POST",
        &base,
        "/api/roles",
        &owner_token,
        Some(json!({
            "name": "readonly",
            "rank": 10,
            "global_permissions": [],
            "channel_permissions": ["view_channel"]
        })),
    )
    .await;
    assert_eq!(status, 200, "{role}");
    let role_id = role["id"].as_str().unwrap().to_string();
    let (status, _) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/users/{carol_id}/role"),
        &owner_token,
        Some(json!({ "role_id": role_id })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = upload_raw(&client, &base, &_carol_token, "nope.gif", Some("image/gif"), &animated_gif()).await;
    assert_eq!(status, 403, "members without send permission must not upload GIFs");

    // Attachment message: bob (connected over WS) receives the GIF attachment
    // in real time; history and downloads work.
    let (mut bob_ws, _) = ws_hello(&base, &bob_token).await;
    let (status, msg) = send_message(
        &client,
        &base,
        &alice_token,
        "general",
        "party time",
        "gif-msg-1",
        &[gif1_id.clone(), large_id.clone()],
        None,
    )
    .await;
    assert_eq!(status, 200, "send gif message failed: {msg}");
    let msg_id = msg["id"].as_i64().unwrap();
    let att = &msg["attachments"][0];
    assert_eq!(att["id"], gif1_id.as_str());
    assert_eq!(att["mime"], "image/gif");
    assert_eq!(att["url"], format!("/api/files/{gif1_id}"));
    let large_att = &msg["attachments"][1];
    assert_eq!(large_att["id"], large_id.as_str());
    assert_eq!(large_att["mime"], "image/gif");
    assert_eq!(large_att["size"], large_gif.len() as i64);
    let evt = ws_wait_for(&mut bob_ws, "message.new with gif attachment", |v| {
        v["type"] == "message.new" && v["message"]["id"] == msg_id
    })
    .await;
    assert_eq!(evt["message"]["attachments"][0]["mime"], "image/gif");
    assert_eq!(evt["message"]["attachments"][0]["id"], gif1_id.as_str());
    assert_eq!(evt["message"]["attachments"][1]["id"], large_id.as_str());
    assert_eq!(evt["message"]["attachments"][1]["size"], large_gif.len() as i64);

    // Download through the query-token form used by <img>/<video> elements.
    let res = client
        .get(format!("{base}/api/files/{gif1_id}?token={bob_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/gif");
    let bytes = res.bytes().await.unwrap();
    assert_eq!(bytes.len(), gif.len());
    assert_eq!(&bytes[..6], b"GIF89a");
    assert_eq!(bytes.as_ref(), gif.as_slice());

    // Reply previews/history carry the attachment reference (never inline data).
    let (status, reply) = send_message(
        &client,
        &base,
        &bob_token,
        "general",
        "nice gif",
        "gif-msg-2",
        &[],
        Some(msg_id),
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    assert_eq!(reply["reply_preview"]["attachments"][0]["mime"], "image/gif");
    let hist = history(&client, &base, &bob_token).await;
    let stored = hist.iter().find(|m| m["id"] == msg_id).unwrap();
    assert_eq!(stored["attachments"][0]["id"], gif1_id.as_str());

    // Storage accounting includes the GIF attachment and shows no orphans;
    // deleting the message record does not break accounting.
    let (status, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(status, 200, "{report}");
    let files = report["files"].as_array().unwrap();
    let party_row = files.iter().find(|f| f["id"] == gif1_id.as_str()).expect("gif attachment in storage report");
    assert_eq!(party_row["mime"], "image/gif");
    assert_eq!(party_row["size"], gif.len() as i64);
    assert_eq!(party_row["exists_on_disk"], true);
    assert_eq!(party_row["orphan"], false);
    let large_row = files
        .iter()
        .find(|f| f["id"] == large_id.as_str())
        .expect("large gif attachment in storage report");
    assert_eq!(large_row["mime"], "image/gif");
    assert_eq!(large_row["size"], large_gif.len() as i64);
    assert_eq!(large_row["exists_on_disk"], true);
    assert!(report["attachment_bytes"].as_i64().unwrap() >= (gif.len() + large_gif.len()) as i64);
    // Unattached uploads (gif2, note, still) are reported as orphan attachments
    // (not yet linked to a message), but stray disk orphans must stay zero.
    assert_eq!(report["orphan_count"], 0, "custom/attachment files must never count as disk orphans");

    // Owner deletes the message; a member cannot delete someone else's message.
    let (status, bob_msg) = send_message(&client, &base, &bob_token, "general", "bob message", "gif-msg-3", &[], None).await;
    assert_eq!(status, 200, "{bob_msg}");
    let bob_msg_id = bob_msg["id"].as_i64().unwrap();
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/messages/{bob_msg_id}"), &alice_token, None).await;
    assert_eq!(status, 403, "members cannot delete others' messages without permission");
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    // The attachment record is retained (soft-deleted message) and still listed.
    let (_, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert!(report["files"].as_array().unwrap().iter().any(|f| f["id"] == gif1_id.as_str()));
    assert_eq!(report["orphan_count"], 0);
}

// ============================================================================
// Test 4: Online GIF provider — unconfigured, mock Giphy/Tenor, SSRF safety,
// invalid responses, rate limits, credential non-leakage and ingest flow
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gif_provider_unconfigured_and_mock_provider_flows() {
    // ------------------------------------------------ unconfigured provider
    {
        let (handle, _dir) = start_test_server(5, 2 * 1024 * 1024, GifOptions::default()).await;
        let base = handle.info.local_url.clone();
        let client = http();
        let owner_token = handle.info.bootstrap_token.clone().unwrap();
        let (alice_token, _) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
        let (_, hello) = ws_hello(&base, &alice_token).await;
        assert_eq!(hello["gif"], json!({ "configured": false, "provider": null }));

        let (status, res) = api(&client, "GET", &base, "/api/gifs/search?q=party", &alice_token, None).await;
        assert_eq!(status, 200, "{res}");
        assert_eq!(res, json!({ "configured": false, "provider": null, "results": [] }));
        let (status, res) = api(&client, "GET", &base, "/api/gifs/search", &alice_token, None).await;
        assert_eq!(status, 200);
        assert_eq!(res["configured"], false);
        let (status, err) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": "good1" }))).await;
        assert_eq!(status, 503, "{err}");
        assert!(err["error"].as_str().unwrap().contains("not configured"));

        // A provider without a key (or a key without a provider) is unconfigured.
        let half = GifOptions {
            provider: Some("giphy".into()),
            api_key: None,
            base_url: None,
            allow_private_network: false,
        };
        assert!(half.configured_provider().is_none());
        let (handle2, _dir2) = start_test_server(5, 2 * 1024 * 1024, half).await;
        let token2 = handle2.info.bootstrap_token.clone().unwrap();
        let (status, res) = api(
            &client,
            "GET",
            &handle2.info.local_url,
            "/api/gifs/search",
            &token2,
            None,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(res["configured"], false);
    }

    // ------------------------------------------------- Giphy mock (configured)
    let gif = animated_gif();
    let mock = spawn_mock_provider(gif.clone()).await;
    let giphy = loopback_gif_options("giphy", &mock.base, SECRET_KEY);
    let (handle, _dir) = start_test_server(6, 1024 * 1024, giphy).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, _) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    // Hello advertises the provider but never the credential.
    let (mut alice_ws, hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(hello["gif"], json!({ "configured": true, "provider": "giphy" }));
    let hello_text = hello.to_string();
    assert!(!hello_text.contains(SECRET_KEY), "hello must never leak the provider key");
    let _ = &mut alice_ws;

    // Search: results are filtered through the provider host allowlist and ID validation.
    let res = client
        .get(format!("{base}/api/gifs/search?q=party"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body_text = res.text().await.unwrap();
    assert_eq!(status, 200, "{body_text}");
    assert!(!body_text.contains(SECRET_KEY), "search response leaked the provider key");
    let res: Value = serde_json::from_str(&body_text).unwrap();
    assert_eq!(res["configured"], true);
    assert_eq!(res["provider"], "giphy");
    let results = res["results"].as_array().unwrap();
    assert_eq!(results.len(), 1, "evil-host and invalid-id items are dropped: {res}");
    assert_eq!(results[0]["id"], "good1");
    assert_eq!(results[0]["title"], "Party Time");
    assert_eq!(results[0]["preview_url"], format!("{}/media/good1.gif", mock.base));
    assert_eq!(results[0]["width"], 120);
    assert_eq!(results[0]["height"], 90);
    assert_eq!(results[0]["provider"], "giphy");
    assert!(results.iter().all(|r| !r["preview_url"].as_str().unwrap().contains("evil.example")));
    {
        let reqs = mock.requests.lock().unwrap();
        assert!(reqs.iter().any(|r| r.contains("/search?") && r.contains("api_key=secret-test-key-12345") && r.contains("q=party")));
    }

    // Empty query lists trending.
    let (status, res) = api(&client, "GET", &base, "/api/gifs/search", &alice_token, None).await;
    assert_eq!(status, 200, "{res}");
    assert_eq!(res["results"].as_array().unwrap().len(), 1);
    assert!(mock.requests.lock().unwrap().iter().any(|r| r.contains("/trending?")));

    // Provider failures map to clean API errors without leaking the key.
    let (status, err) = api(&client, "GET", &base, "/api/gifs/search?q=badjson", &alice_token, None).await;
    assert_eq!(status, 502, "{err}");
    assert_eq!(err["error"], "GIF provider returned an invalid response");
    let (status, err) = api(&client, "GET", &base, "/api/gifs/search?q=limited", &alice_token, None).await;
    assert_eq!(status, 429, "{err}");
    assert!(!err.to_string().contains(SECRET_KEY));
    let (status, err) = api(&client, "GET", &base, "/api/gifs/search?q=servererr", &alice_token, None).await;
    assert_eq!(status, 502, "{err}");
    assert_eq!(err["error"], "GIF provider is currently unavailable");
    assert!(!err.to_string().contains(SECRET_KEY));

    // Ingest: invalid IDs are rejected before any provider request is made.
    let before = mock.requests.lock().unwrap().len();
    for bad in ["https://evil.example/x.gif", "../secret", "a b", "id/with/slash", &"x".repeat(65)] {
        let (status, err) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": bad }))).await;
        assert_eq!(status, 400, "id {bad:?} -> {err}");
    }
    assert_eq!(mock.requests.lock().unwrap().len(), before, "invalid ids must not trigger provider requests");

    // Ingesting a selected GIF stores a validated attachment owned by the uploader.
    let (status, att) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": "good1" }))).await;
    assert_eq!(status, 200, "{att}");
    assert_eq!(att["mime"], "image/gif");
    assert_eq!(att["filename"], "good1.gif");
    assert_eq!(att["size"], gif.len() as i64);
    let att_id = att["id"].as_str().unwrap().to_string();
    let url = att["url"].as_str().unwrap().to_string();
    assert!(url.starts_with("/api/files/"), "{url}");
    let res = client.get(format!("{base}{url}?token={bob_token}")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().as_ref(), gif.as_slice());
    // Only the selected GIF was fetched, through the provider media URL.
    {
        let reqs = mock.requests.lock().unwrap();
        assert!(reqs.iter().any(|r| r.starts_with("/gifs/good1?") && r.contains("api_key=")));
        assert!(reqs.iter().any(|r| r == "/media/good1.gif"));
        assert!(!reqs.iter().any(|r| r.contains("evil")));
    }
    // Send it as a real message attachment and verify history.
    let (status, msg) = send_message(&client, &base, &alice_token, "general", "from provider", "prov-msg-1", &[att_id.clone()], None).await;
    assert_eq!(status, 200, "{msg}");
    assert_eq!(msg["attachments"][0]["mime"], "image/gif");
    assert_eq!(msg["attachments"][0]["id"], att_id.as_str());

    // Unsafe provider media URLs are rejected before fetching; broken media is
    // rejected by GIF validation; provider errors map cleanly. Key never leaks.
    let error_cases: Vec<(&str, u16, &str)> = vec![
        ("evil", 400, "GIF provider returned an unsafe media URL"),
        ("notgif", 400, "file is not a valid GIF"),
        ("badjson", 502, "GIF provider returned an invalid response"),
        ("mismatch", 502, "GIF provider returned an invalid response"),
        ("notfound", 502, "GIF provider is currently unavailable"),
        ("limited", 429, "GIF provider rate limit reached"),
    ];
    for (id, want_status, want_msg) in error_cases {
        let (status, err) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": id }))).await;
        assert_eq!(status, want_status, "ingest {id} -> {err}");
        assert!(err["error"].as_str().unwrap().contains(want_msg), "ingest {id} error text: {err}");
        assert!(!err.to_string().contains(SECRET_KEY), "ingest {id} leaked key");
    }
    assert!(
        !mock.requests.lock().unwrap().iter().any(|r| r.contains("evil.gif") || r.contains("evil.example")),
        "unsafe media URLs must never be fetched"
    );
    // No attachment was created for any rejected ingest.
    let (_, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(
        report["files"].as_array().unwrap().iter().filter(|f| f["mime"] == "image/gif").count(),
        1,
        "only the successfully ingested GIF may exist as a GIF attachment"
    );

    // A selected provider GIF larger than the server's attachment limit and
    // the old 15 MB cap is ingested in bounded memory and stored intact.
    let (status, big_att) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": "big" }))).await;
    assert_eq!(status, 200, "large provider GIF ingest failed: {big_att}");
    assert_eq!(big_att["mime"], "image/gif");
    assert_eq!(big_att["filename"], "big.gif");
    assert!(big_att["size"].as_i64().unwrap() > 2_000_000);
    let big_id = big_att["id"].as_str().unwrap().to_string();
    let big_dl = client
        .get(format!("{base}/api/files/{big_id}?token={alice_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(big_dl.status(), 200);
    assert_eq!(big_dl.headers().get("content-type").unwrap(), "image/gif");
    let big_bytes = big_dl.bytes().await.unwrap();
    assert_eq!(&big_bytes[..6], b"GIF89a");
    assert_eq!(big_bytes.len() as i64, big_att["size"].as_i64().unwrap());
    let (_, report_big) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(
        report_big["files"].as_array().unwrap().iter().filter(|f| f["mime"] == "image/gif").count(),
        2,
        "large provider GIF must be persisted like any other attachment"
    );

    // Members without send permission cannot ingest provider GIFs.
    let (carol_token, carol_id) = add_member(&client, &base, &owner_token, "carol", "Carol").await;
    let (status, role) = api(
        &client,
        "POST",
        &base,
        "/api/roles",
        &owner_token,
        Some(json!({
            "name": "readonly2",
            "rank": 10,
            "global_permissions": [],
            "channel_permissions": ["view_channel"]
        })),
    )
    .await;
    assert_eq!(status, 200, "{role}");
    let role_id = role["id"].as_str().unwrap().to_string();
    let _ = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/users/{carol_id}/role"),
        &owner_token,
        Some(json!({ "role_id": role_id })),
    )
    .await;
    let (status, err) = api(&client, "POST", &base, "/api/gifs/ingest", &carol_token, Some(json!({ "id": "good1" }))).await;
    assert_eq!(status, 403, "{err}");

    // Rate limits: 30 searches/min per user, 20 ingests/min per user. Use fresh
    // users so earlier calls in this test don't interfere with exact counts.
    let (search_token, _) = add_member(&client, &base, &owner_token, "searcher", "Searcher").await;
    for i in 0..30 {
        let (status, res) = api(&client, "GET", &base, "/api/gifs/search?q=party", &search_token, None).await;
        assert_eq!(status, 200, "search #{i} should pass: {res}");
    }
    let (status, err) = api(&client, "GET", &base, "/api/gifs/search?q=party", &search_token, None).await;
    assert_eq!(status, 429, "31st search must be rate limited: {err}");

    for i in 0..20 {
        let (status, _) = api(&client, "POST", &base, "/api/gifs/ingest", &bob_token, Some(json!({ "id": "bad id" }))).await;
        assert_eq!(status, 400, "ingest #{i} should reach id validation");
    }
    let (status, err) = api(&client, "POST", &base, "/api/gifs/ingest", &bob_token, Some(json!({ "id": "bad id" }))).await;
    assert_eq!(status, 429, "21st ingest must be rate limited: {err}");
    // Another user is unaffected by bob's ingest limit.
    let (status, _) = api(&client, "POST", &base, "/api/gifs/ingest", &alice_token, Some(json!({ "id": "bad id" }))).await;
    assert_eq!(status, 400);
    let _ = bob_id;

    // --------------------------------------------- Tenor mock (same fake API)
    let tenor_opts = loopback_gif_options("tenor", &mock.base, SECRET_KEY);
    let (handle_t, _dir_t) = start_test_server(5, 1024 * 1024, tenor_opts).await;
    let base_t = handle_t.info.local_url.clone();
    let owner_t = handle_t.info.bootstrap_token.clone().unwrap();
    let (alice_t, _) = add_member(&client, &base_t, &owner_t, "alice", "Alice").await;
    let (_, hello_t) = ws_hello(&base_t, &alice_t).await;
    assert_eq!(hello_t["gif"], json!({ "configured": true, "provider": "tenor" }));
    assert!(!hello_t.to_string().contains(SECRET_KEY));

    let (status, res) = api(&client, "GET", &base_t, "/api/gifs/search?q=party", &alice_t, None).await;
    assert_eq!(status, 200, "{res}");
    assert_eq!(res["provider"], "tenor");
    let results = res["results"].as_array().unwrap();
    assert_eq!(results.len(), 1, "unsafe Tenor media URL must be filtered: {res}");
    assert_eq!(results[0]["id"], "t1");
    assert_eq!(results[0]["title"], "Tenor Party");
    assert_eq!(results[0]["provider"], "tenor");
    assert_eq!(results[0]["preview_url"], format!("{}/media/good1.gif", mock.base));
    assert!(mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.contains("/search?") && r.contains("key=secret-test-key-12345") && r.contains("q=party")));

    let (status, res) = api(&client, "GET", &base_t, "/api/gifs/search", &alice_t, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["results"].as_array().unwrap().len(), 1, "featured/trending endpoint");
    assert!(mock.requests.lock().unwrap().iter().any(|r| r.contains("/featured?")));

    let (status, att) = api(&client, "POST", &base_t, "/api/gifs/ingest", &alice_t, Some(json!({ "id": "t1" }))).await;
    assert_eq!(status, 200, "{att}");
    assert_eq!(att["mime"], "image/gif");
    assert_eq!(att["filename"], "t1.gif");
    assert_eq!(att["size"], gif.len() as i64);
    {
        let reqs = mock.requests.lock().unwrap();
        assert!(reqs.iter().any(|r| r.contains("/posts?") && r.contains("ids=t1") && r.contains("key=")));
    }
    let (status, err) = api(&client, "POST", &base_t, "/api/gifs/ingest", &alice_t, Some(json!({ "id": "tevil" }))).await;
    assert_eq!(status, 400, "{err}");
    assert_eq!(err["error"], "GIF provider returned an unsafe media URL");
    assert!(!mock.requests.lock().unwrap().iter().any(|r| r.contains("evil.gif")));

    // Sanity: the shared request log contains no keys in URLs beyond what the
    // server itself sends to the provider (clients never see these requests).
    let unique: HashSet<String> = mock.requests.lock().unwrap().iter().cloned().collect();
    assert!(unique.iter().any(|r| r.starts_with("/media/good1.gif")));
    mock.task.abort();
}

// ============================================================================
// Emoji management rate limiting: only committed changes consume budget,
// limits are per authenticated user, failures refund, and 429 responses tell
// the client exactly when to retry.
// ============================================================================

async fn assign_manager_role(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    role_id: &str,
    user_id: &str,
) {
    let (status, res) = api(
        client,
        "PATCH",
        base,
        &format!("/api/users/{user_id}/role"),
        owner_token,
        Some(json!({ "role_id": role_id })),
    )
    .await;
    assert_eq!(status, 200, "assign role failed: {res}");
}

async fn create_emoji_manager_role(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
) -> String {
    let (status, role) = api(
        client,
        "POST",
        base,
        "/api/roles",
        owner_token,
        Some(json!({
            "name": "emoji-admin-rate",
            "rank": 30,
            "global_permissions": ["manage_emojis"],
            "channel_permissions": ["view_channel", "send_messages", "add_reactions"]
        })),
    )
    .await;
    assert_eq!(status, 200, "create role failed: {role}");
    role["id"].as_str().unwrap().to_string()
}

async fn assert_rate_limited(res: reqwest::Response, context: &str) {
    assert_eq!(res.status(), 429, "{context}: expected 429");
    let retry_after: u64 = res
        .headers()
        .get("retry-after")
        .unwrap_or_else(|| panic!("{context}: missing Retry-After header"))
        .to_str()
        .unwrap()
        .parse()
        .expect("Retry-After must be whole seconds");
    assert!(
        (1..=600).contains(&retry_after),
        "{context}: Retry-After out of range: {retry_after}"
    );
    let body = json_body(res).await;
    assert_eq!(
        body["retry_after_secs"].as_u64(),
        Some(retry_after),
        "{context}: JSON retry_after_secs must match header: {body}"
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let retry_at = body["retry_at"].as_u64().unwrap_or(0);
    assert!(
        retry_at >= now + retry_after && retry_at <= now + retry_after + 5,
        "{context}: retry_at {retry_at} should be ~now+{retry_after} (now={now})"
    );
    assert!(
        body["error"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .contains("too many"),
        "{context}: unexpected error body: {body}"
    );
}

#[tokio::test]
async fn emoji_limits_count_only_committed_changes_per_user_and_report_retry() {
    use futures_util::future::join_all;
    use siow_lib::server::emoji::{
        EMOJI_DELETE_RATE_LIMIT, EMOJI_RATE_WINDOW_SECS, EMOJI_UPDATE_RATE_LIMIT,
        EMOJI_UPLOAD_RATE_LIMIT,
    };
    assert_eq!(EMOJI_RATE_WINDOW_SECS, 600);
    // Limits must comfortably cover legitimate batches and stay finite.
    assert!(EMOJI_UPLOAD_RATE_LIMIT >= 60);
    assert!(EMOJI_UPDATE_RATE_LIMIT >= 240);
    assert!(EMOJI_DELETE_RATE_LIMIT >= 120);

    let (handle, _dir) = start_test_server(8, 2 * 1024 * 1024, GifOptions::default()).await;
    let base = handle.info.local_url.clone();
    let files_dir = std::path::PathBuf::from(handle.info.files_dir.clone());
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();

    let (alice_token, _alice_id) = add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let role_id = create_emoji_manager_role(&client, &base, &owner_token).await;
    assign_manager_role(&client, &base, &owner_token, &role_id, &bob_id).await;

    // 1) Failed validation requests are refunded: far more than the upload
    // limit may fail without consuming any budget.
    let bad_count = EMOJI_UPLOAD_RATE_LIMIT + 5;
    for i in 0..bad_count {
        let png = tiny_png(2 + (i as u32 % 30), 1);
        let (status, err) = upload_emoji(
            &client,
            &base,
            &owner_token,
            &format!("Bad {i}"),
            "1bad",
            "bad.png",
            &png,
        )
        .await;
        assert_eq!(status, 400, "invalid upload #{i} should be rejected: {err}");
    }
    assert!(stored_files(&files_dir).is_empty(), "rejected uploads must not store files");

    // Non-managers get 403 rather than consuming or being blocked by any bucket.
    let (status, _) = upload_emoji(&client, &base, &alice_token, "Nope", "nope", "a.png", &tiny_png(1, 1)).await;
    assert_eq!(status, 403);

    // 2) First committed upload.
    let (status, heart) = upload_emoji(
        &client,
        &base,
        &owner_token,
        "Siow Heart",
        "siow_heart",
        "heart.png",
        &tiny_png(1, 1),
    )
    .await;
    assert_eq!(status, 200, "first upload should succeed after failed attempts: {heart}");
    let heart_id = heart["id"].as_str().unwrap().to_string();

    // 3) Conflict/duplicate submissions are refunded too.
    let conflict_count = EMOJI_UPLOAD_RATE_LIMIT + 5;
    for i in 0..conflict_count {
        let (status, err) = upload_emoji(
            &client,
            &base,
            &owner_token,
            &format!("Dup {i}"),
            "siow_heart",
            "dup.png",
            &tiny_png(200, 1),
        )
        .await;
        assert_eq!(status, 409, "conflicting upload #{i} should be 409: {err}");
    }
    assert_eq!(
        stored_files(&files_dir).len(),
        1,
        "conflicting uploads must not leave files behind"
    );

    // 4) Owner can still commit the full upload budget (minus the one already used).
    let mut other_ids = Vec::new();
    for i in 1..EMOJI_UPLOAD_RATE_LIMIT {
        let png = tiny_png(2 + i as u32, 1);
        let (status, emoji) = upload_emoji(
            &client,
            &base,
            &owner_token,
            &format!("Emoji {i}"),
            &format!("em_{i}"),
            "e.png",
            &png,
        )
        .await;
        assert_eq!(status, 200, "upload #{i} within budget should succeed: {emoji}");
        other_ids.push(emoji["id"].as_str().unwrap().to_string());
    }
    assert_eq!(
        stored_files(&files_dir).len(),
        EMOJI_UPLOAD_RATE_LIMIT,
        "exactly the accepted uploads should be stored"
    );

    // Next upload hits the limit and returns retry metadata + Retry-After.
    let res = client
        .post(format!("{base}/api/emojis"))
        .bearer_auth(&owner_token)
        .multipart(
            reqwest::multipart::Form::new()
                .text("name", "Over Limit".to_string())
                .text("shortcode", "over_limit".to_string())
                .part(
                    "file",
                    reqwest::multipart::Part::bytes(tiny_png(250, 2)).file_name("over.png".to_string()),
                ),
        )
        .send()
        .await
        .unwrap();
    assert_rate_limited(res, "upload limit").await;
    assert_eq!(
        stored_files(&files_dir).len(),
        EMOJI_UPLOAD_RATE_LIMIT,
        "rate-limited upload must not store a file"
    );

    // 5) Per-user isolation: another manager can still upload, including
    // concurrently, while the owner remains limited.
    let uploads = (0..5).map(|i| {
        let client = &client;
        let base = &base;
        let token = &bob_token;
        async move {
            upload_emoji(
                client,
                base,
                token,
                &format!("Bob {i}"),
                &format!("bob_{i}"),
                "bob.png",
                &tiny_png(100 + i, 1),
            )
            .await
        }
    });
    let bob_results = join_all(uploads).await;
    for (i, (status, body)) in bob_results.into_iter().enumerate() {
        assert_eq!(status, 200, "bob concurrent upload #{i} should succeed: {body}");
    }

    // 6) Updates: invalid and no-op submissions don't consume budget.
    for i in 0..20 {
        let (status, _) = api(
            &client,
            "PATCH",
            &base,
            &format!("/api/emojis/{heart_id}"),
            &owner_token,
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, 200, "no-op update #{i} should succeed");
    }
    for i in 0..10 {
        let (status, err) = api(
            &client,
            "PATCH",
            &base,
            &format!("/api/emojis/{heart_id}"),
            &owner_token,
            Some(json!({ "shortcode": "9bad" })),
        )
        .await;
        assert_eq!(status, 400, "invalid update #{i}: {err}");
    }

    // Commit the full update budget with real state changes.
    let mut enabled = true;
    for i in 0..EMOJI_UPDATE_RATE_LIMIT {
        enabled = !enabled;
        let (status, body) = api(
            &client,
            "PATCH",
            &base,
            &format!("/api/emojis/{heart_id}"),
            &owner_token,
            Some(json!({ "enabled": enabled })),
        )
        .await;
        assert_eq!(status, 200, "real update #{i} within budget should succeed: {body}");
        assert_eq!(body["enabled"], json!(enabled));
    }
    let (status, body) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/emojis/{heart_id}"),
        &owner_token,
        Some(json!({ "enabled": !enabled })),
    )
    .await;
    assert_eq!(status, 429, "update limit should reject the next change: {body}");

    // Another manager is not affected for updates either.
    let (status, body) = api(
        &client,
        "PATCH",
        &base,
        &format!("/api/emojis/{heart_id}"),
        &bob_token,
        Some(json!({ "name": "Renamed By Bob" })),
    )
    .await;
    assert_eq!(status, 200, "bob update should be independent: {body}");
    assert_eq!(body["name"], "Renamed By Bob");

    // 7) Deletes: missing targets are refunded and don't consume budget.
    for i in 0..15 {
        let (status, _) = api(
            &client,
            "DELETE",
            &base,
            &format!("/api/emojis/missing-{i}"),
            &owner_token,
            None,
        )
        .await;
        assert_eq!(status, 404, "missing delete #{i}");
    }
    let (status, body) = api(
        &client,
        "DELETE",
        &base,
        &format!("/api/emojis/{}", other_ids[0]),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(status, 200, "delete should still succeed after missing deletes: {body}");

    // 8) The upload limit recovers with the window; the exact 10-minute window
    // is already covered by the in-crate short-window unit test, so here we
    // only confirm retry metadata reports the window bound.
    let (status, body) = upload_emoji(
        &client,
        &base,
        &owner_token,
        "Still Limited",
        "still_limited",
        "x.png",
        &tiny_png(251, 1),
    )
    .await;
    assert_eq!(status, 429, "owner upload should remain limited: {body}");
    let retry_after = body["retry_after_secs"].as_u64().unwrap();
    assert!(
        (590..=600).contains(&retry_after),
        "freshly exhausted bucket should report ~window wait, got {retry_after}"
    );
}

#[tokio::test]
async fn emoji_delete_limit_is_per_user_and_refunds_failures() {
    use siow_lib::server::emoji::EMOJI_DELETE_RATE_LIMIT;

    let (handle, _dir) = start_test_server(8, 2 * 1024 * 1024, GifOptions::default()).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();

    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let (carol_token, carol_id) = add_member(&client, &base, &owner_token, "carol", "Carol").await;
    let role_id = create_emoji_manager_role(&client, &base, &owner_token).await;
    assign_manager_role(&client, &base, &owner_token, &role_id, &bob_id).await;
    assign_manager_role(&client, &base, &owner_token, &role_id, &carol_id).await;

    let make = |count: usize, prefix: &'static str, token: String, offset: usize| {
        let client = &client;
        let base = &base;
        async move {
            let mut ids = Vec::new();
            for i in 0..count {
                let n = (i + offset) as u32;
                let width = 1 + (n % 100);
                let height = 1 + (n / 100);
                let (status, emoji) = upload_emoji(
                    client,
                    base,
                    &token,
                    &format!("{prefix} {i}"),
                    &format!("{prefix}_{i}"),
                    "e.png",
                    &tiny_png(width, height),
                )
                .await;
                assert_eq!(
                    status, 200,
                    "seed upload {prefix} #{i} failed: {emoji}"
                );
                ids.push(emoji["id"].as_str().unwrap().to_string());
            }
            ids
        }
    };
    // EMOJI_UPLOAD budget is per user, so spread 121+ creations across 3 managers.
    let mut owner_ids = make(60, "own", owner_token.clone(), 0).await;
    let bob_ids = make(60, "bob", bob_token.clone(), 60).await;
    let carol_ids = make(EMOJI_DELETE_RATE_LIMIT - 119, "car", carol_token.clone(), 120).await;
    let total = owner_ids.len() + bob_ids.len() + carol_ids.len();
    assert_eq!(total, EMOJI_DELETE_RATE_LIMIT + 1);

    // Bob's missing deletes are refunded.
    for i in 0..(EMOJI_DELETE_RATE_LIMIT + 10) {
        let (status, _) = api(
            &client,
            "DELETE",
            &base,
            &format!("/api/emojis/no-such-{i}"),
            &bob_token,
            None,
        )
        .await;
        assert_eq!(status, 404, "bob missing delete #{i}");
    }

    // Owner commits the full delete budget across other users' emojis and own.
    let mut deleted = 0usize;
    for id in bob_ids.iter().chain(carol_ids.iter()).chain(owner_ids.iter().take(59)) {
        let (status, body) = api(
            &client,
            "DELETE",
            &base,
            &format!("/api/emojis/{id}"),
            &owner_token,
            None,
        )
        .await;
        assert_eq!(status, 200, "owner delete #{deleted} failed: {body}");
        deleted += 1;
    }
    assert_eq!(deleted, EMOJI_DELETE_RATE_LIMIT);
    owner_ids.truncate(60);
    let last_owner_id = owner_ids.last().unwrap().clone();

    // Owner's next delete is rejected with retry metadata; the emoji survives.
    let res = client
        .delete(format!("{base}/api/emojis/{last_owner_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_rate_limited(res, "delete limit").await;

    // Bob's budget is independent and still refunded: his next real delete works.
    let (status, body) = api(
        &client,
        "DELETE",
        &base,
        &format!("/api/emojis/{last_owner_id}"),
        &bob_token,
        None,
    )
    .await;
    assert_eq!(status, 200, "bob delete should succeed independently: {body}");
    let _ = owner_ids;
}
