//! End-to-end integration tests for the embedded Siow server.
//!
//! Each test starts a real server on 127.0.0.1:0 in a temporary directory and talks
//! to it over real HTTP and WebSocket connections, exactly like the desktop app does.
//! The embedded server only exists in the Server Edition (`host-edition` feature).
#![cfg(feature = "host-edition")]

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, ServerOptions};
use siow_lib::server::{start_server, ServerError, ServerHandle};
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

fn options(data_dir: std::path::PathBuf, max_users: usize, max_upload_bytes: u64) -> ServerOptions {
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
        gifs: Default::default(),
        profile: Default::default(),
    }
}

async fn start_test_server(max_users: usize, max_upload_bytes: u64) -> (ServerHandle, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let handle = start_server(options(dir.path().join("data"), max_users, max_upload_bytes))
        .await
        .expect("server should start");
    (handle, dir)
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
    let v = json_body(res).await;
    v["code"].as_str().expect("invite code").to_string()
}

// ------------------------------------------------------------------- WebSocket helpers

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

/// Asserts that no matching event arrives within `ms` milliseconds.
async fn ws_assert_none<F: Fn(&Value) -> bool>(ws: &mut Ws, ms: u64, what: &str, pred: F) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        match tokio::time::timeout(remaining, ws_recv(ws)).await {
            Err(_) => return,
            Ok(None) => return,
            Ok(Some(v)) => assert!(!pred(&v), "unexpected {what} arrived: {v}"),
        }
    }
}

fn online_count(v: &Value) -> usize {
    v["users"]
        .as_array()
        .map(|a| a.iter().filter(|u| u["online"] == true).count())
        .unwrap_or(0)
}

async fn expect_voice_room<F: Fn(&Value) -> bool>(ws: &mut Ws, what: &str, pred: F) -> Value {
    let evt = ws_wait_for(ws, what, |v| v["type"] == "voice.room").await;
    assert!(pred(&evt["room"]), "unexpected voice.room for {what}: {evt}");
    evt
}

// ============================================================================
// Test 1: HTTP auth, invites, user limit, channels and persisted messages
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_auth_invites_messages_and_shutdown() {
    let (handle, _dir) = start_test_server(3, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();

    assert!(handle.info.bootstrap_token.is_some());
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let first_invite = handle.info.active_invite_code.clone().expect("bootstrap invite");

    // ---------------------------------------------------------------- health
    let res = client.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let health = json_body(res).await;
    assert_eq!(health["ok"], true);
    assert_eq!(health["name"], "Test Siow");
    assert_eq!(health["max_users"], 3);
    assert_eq!(health["users"], 1);
    assert_eq!(health["secure"], false);

    let res = client.get(format!("{base}/api/health")).send().await.unwrap();
    assert_eq!(res.headers().get("x-content-type-options").unwrap().to_str().unwrap(), "nosniff");
    assert_eq!(res.headers().get("x-frame-options").unwrap().to_str().unwrap(), "DENY");

    // -------------------------------------------------- unauthenticated access
    for (method, path) in [
        ("GET", "/api/me"),
        ("GET", "/api/channels"),
        ("GET", "/api/users"),
        ("GET", "/api/invites"),
        ("POST", "/api/invites"),
        ("GET", "/api/channels/general/messages"),
        ("POST", "/api/channels/general/messages"),
        ("POST", "/api/uploads"),
        ("GET", "/api/files/does-not-exist"),
        ("GET", "/api/server"),
    ] {
        let req = if method == "GET" {
            client.get(format!("{base}{path}"))
        } else {
            client.post(format!("{base}{path}"))
        };
        let res = req.json(&json!({})).send().await.unwrap();
        assert_eq!(res.status(), 401, "{method} {path} must require auth");
    }
    // Bad tokens are rejected too.
    let res = client
        .get(format!("{base}/api/me"))
        .bearer_auth("not-a-real-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);

    // ------------------------------------------------------- owner bootstrap
    let res = client
        .get(format!("{base}/api/me"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let me = json_body(res).await;
    assert_eq!(me["user"]["username"], "owner");
    assert_eq!(me["user"]["is_owner"], true);
    assert_eq!(me["server"]["name"], "Test Siow");
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();

    // Login with a wrong password fails, correct password returns a fresh token.
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "owner", "password": "wrong-password" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    assert_eq!(json_body(res).await["error"], "invalid username or password");

    let owner_login = login(&client, &base, OWNER_USER, OWNER_PASS).await;
    let owner_login_token = owner_login["token"].as_str().unwrap().to_string();
    assert_ne!(owner_login_token, owner_token);
    assert_eq!(owner_login["user"]["is_owner"], true);
    assert_eq!(owner_login["server"]["user_count"], 1);

    // A stored password and session tokens must never be stored in plaintext.
    // The database runs in WAL mode, so recent writes live in `siow.db-wal`.
    let mut db_bytes = std::fs::read(handle.state.db.path.clone()).unwrap();
    let mut wal_path = handle.state.db.path.clone().into_os_string();
    wal_path.push("-wal");
    if let Ok(wal) = std::fs::read(&wal_path) {
        db_bytes.extend_from_slice(&wal);
    }
    let db_text = String::from_utf8_lossy(&db_bytes);
    assert!(!db_text.contains(OWNER_PASS), "plaintext password found in database");
    assert!(!db_text.contains(&owner_token), "plaintext session token found in database");
    assert!(db_text.contains("$argon2"), "expected an Argon2 password hash in the database");

    // ------------------------------------------------------------- invites
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": "WRONGCOD",
            "username": "alice",
            "display_name": "Alice",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(json_body(res).await["error"], "invalid or already used invitation code");

    // Weak input validation.
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": first_invite,
            "username": "a",
            "display_name": "Alice",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": first_invite,
            "username": "alice",
            "display_name": "Alice",
            "password": "short",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // Register Alice using the bootstrap invite.
    let alice = register(&client, &base, &first_invite, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    assert_eq!(alice["user"]["username"], "alice");
    assert_eq!(alice["user"]["is_owner"], false);

    // The invite is single-use.
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": first_invite,
            "username": "bob",
            "display_name": "Bob",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(json_body(res).await["error"], "invalid or already used invitation code");

    // Non-owners cannot manage invites.
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(json_body(res).await["error"], "owner only");
    let res = client
        .get(format!("{base}/api/invites"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);

    // Owner lists invites: the used bootstrap invite is gone.
    let res = client
        .get(format!("{base}/api/invites"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(json_body(res).await.as_array().unwrap().len(), 0);

    // Owner creates a new invite and Bob registers with it.
    let invite2 = create_invite(&client, &base, &owner_login_token).await;
    assert_eq!(invite2.len(), 8);
    let res = client
        .get(format!("{base}/api/invites"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    let invites = json_body(res).await;
    assert_eq!(invites.as_array().unwrap().len(), 1);
    assert_eq!(invites[0]["code"], invite2);

    let bob = register(&client, &base, &invite2, "bob", "Bob").await;
    let bob_id = bob["user"]["id"].as_str().unwrap().to_string();
    assert_ne!(bob_id, owner_id);

    // Server now has 3/3 users: a valid invite cannot bypass the user limit.
    let invite3 = create_invite(&client, &base, &owner_login_token).await;
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": invite3,
            "username": "carol",
            "display_name": "Carol",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(json_body(res).await["error"], "this server is full");
    assert_eq!(json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await["users"], 3);

    // Revoking invites.
    let res = client
        .delete(format!("{base}/api/invites/{invite3}"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let res = client
        .delete(format!("{base}/api/invites/{invite3}"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let res = client
        .delete(format!("{base}/api/invites/{invite3}"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);

    // Users list shows presence (nobody is on the WebSocket yet).
    let res = client
        .get(format!("{base}/api/users"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    let users = json_body(res).await;
    let users = users.as_array().unwrap();
    assert_eq!(users.len(), 3);
    assert!(users.iter().all(|u| u["online"] == false));
    let owners: Vec<_> = users.iter().filter(|u| u["is_owner"] == true).collect();
    assert_eq!(owners.len(), 1);
    assert_eq!(owners[0]["username"], "owner");

    // ------------------------------------------------------------- channels
    let res = client
        .get(format!("{base}/api/channels"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let channels = json_body(res).await;
    let channels = channels.as_array().unwrap();
    assert_eq!(channels.len(), 3);
    assert_eq!(channels[0]["id"], "general");
    assert_eq!(channels[0]["kind"], "text");
    assert_eq!(channels[1]["id"], "media");
    assert_eq!(channels[1]["kind"], "text");
    assert_eq!(channels[2]["id"], "lounge");
    assert_eq!(channels[2]["kind"], "voice");

    // ------------------------------------------------------------- messages
    let msg_url = format!("{base}/api/channels/general/messages");
    let res = client
        .post(&msg_url)
        .bearer_auth(&owner_login_token)
        .json(&json!({ "content": "  hello world  ", "client_id": "c-1", "attachment_ids": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let m1 = json_body(res).await;
    assert_eq!(m1["content"], "hello world");
    assert_eq!(m1["user"]["username"], "owner");
    assert_eq!(m1["client_id"], "c-1");
    assert!(m1["id"].as_i64().unwrap() > 0);
    assert_eq!(m1["attachments"].as_array().unwrap().len(), 0);

    // Idempotent retry with the same client_id returns the same message.
    let res = client
        .post(&msg_url)
        .bearer_auth(&owner_login_token)
        .json(&json!({ "content": "hello world (edited retry)", "client_id": "c-1", "attachment_ids": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let m1_retry = json_body(res).await;
    assert_eq!(m1_retry["id"], m1["id"]);
    assert_eq!(m1_retry["content"], "hello world");

    // Reusing someone else's client_id is rejected.
    let res = client
        .post(&msg_url)
        .bearer_auth(&alice_token)
        .json(&json!({ "content": "spoof", "client_id": "c-1", "attachment_ids": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    assert_eq!(json_body(res).await["error"], "client_id already used");

    // Alice sends to the media channel.
    let res = client
        .post(format!("{base}/api/channels/media/messages"))
        .bearer_auth(&alice_token)
        .json(&json!({ "content": "سلام دنیا", "client_id": "c-alice-1", "attachment_ids": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let m2 = json_body(res).await;
    assert_eq!(m2["content"], "سلام دنیا");
    assert_eq!(m2["user"]["username"], "alice");

    // Validation errors.
    for (payload, expected) in [
        (json!({ "content": "   ", "client_id": "x1" }), "message is empty"),
        (json!({ "content": "ok", "client_id": "" }), "invalid client_id"),
        (
            json!({ "content": "x".repeat(4001), "client_id": "x2" }),
            "message is too long (max 4000 characters)",
        ),
    ] {
        let res = client
            .post(&msg_url)
            .bearer_auth(&alice_token)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 400, "payload should be rejected: {expected}");
        assert_eq!(json_body(res).await["error"], expected);
    }
    // Cannot post into a voice channel or an unknown channel.
    let res = client
        .post(format!("{base}/api/channels/lounge/messages"))
        .bearer_auth(&alice_token)
        .json(&json!({ "content": "hi", "client_id": "x3" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    assert_eq!(json_body(res).await["error"], "channel not found");
    let res = client
        .get(format!("{base}/api/channels/nope/messages"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);

    // History pagination.
    let res = client
        .post(&msg_url)
        .bearer_auth(&alice_token)
        .json(&json!({ "content": "second message", "client_id": "c-2", "attachment_ids": [] }))
        .send()
        .await
        .unwrap();
    let m2_general = json_body(res).await;
    let id1 = m1["id"].as_i64().unwrap();
    let id2 = m2_general["id"].as_i64().unwrap();
    assert!(id2 > id1);

    let history: Vec<Value> = client
        .get(&msg_url)
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["id"], id1);
    assert_eq!(history[1]["id"], id2);

    let before: Vec<Value> = client
        .get(format!("{msg_url}?before_id={id2}"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["id"], id1);

    let after: Vec<Value> = client
        .get(format!("{msg_url}?after_id={id1}"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0]["id"], id2);

    let res = client
        .get(format!("{msg_url}?before_id={id2}&after_id={id1}"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // --------------------------------------------------------------- logout
    // Logging out invalidates only that session; the bootstrap session survives.
    let extra_login = login(&client, &base, OWNER_USER, OWNER_PASS).await;
    let extra_token = extra_login["token"].as_str().unwrap();
    let res = client
        .post(format!("{base}/api/auth/logout"))
        .bearer_auth(extra_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    for token in [extra_token, "garbage"] {
        let res = client
            .get(format!("{base}/api/me"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 401);
    }
    let res = client
        .get(format!("{base}/api/me"))
        .bearer_auth(&owner_login_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // -------------------------------------------------------------- shutdown
    handle.stop().await;
    let after_stop = client.get(format!("{base}/api/health")).send().await;
    assert!(after_stop.is_err(), "server must stop accepting connections after stop()");
}

// ============================================================================
// Test 2: Brute-force protection on login
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn login_is_rate_limited() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();

    for i in 0..10 {
        let res = client
            .post(format!("{base}/api/auth/login"))
            .json(&json!({ "username": "nobody", "password": "whatever-123" }))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 401, "attempt {i} should be a normal auth failure");
    }
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "nobody", "password": "whatever-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 429);
    assert!(json_body(res).await["error"].as_str().unwrap().contains("too many login attempts"));

    // Even the correct password is blocked while the IP is rate limited.
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": OWNER_USER, "password": OWNER_PASS }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 429);

    handle.stop().await;
}

// ============================================================================
// Test 3: WebSocket real-time messaging, presence, voice and screen-share signaling
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ws_realtime_presence_voice_and_signaling() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let invite = handle.info.active_invite_code.clone().unwrap();

    let alice = register(&client, &base, &invite, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let alice_id = alice["user"]["id"].as_str().unwrap().to_string();
    let invite2 = create_invite(&client, &base, &owner_token).await;
    let bob = register(&client, &base, &invite2, "bob", "Bob").await;
    let bob_token = bob["token"].as_str().unwrap().to_string();
    let bob_id = bob["user"]["id"].as_str().unwrap().to_string();

    // WebSocket handshake without a valid token is rejected.
    let bad = format!("{}/ws?token=bad-token", base.replace("http://", "ws://"));
    assert!(connect_async(bad).await.is_err(), "unauthenticated WS must be rejected");

    // ------------------------------------------------------ connect owner
    let (mut owner_ws, owner_hello) = ws_hello(&base, &owner_token).await;
    let owner_id = owner_hello["user"]["id"].as_str().unwrap().to_string();
    assert_eq!(owner_hello["user"]["username"], "owner");
    assert_eq!(owner_hello["users"].as_array().unwrap().len(), 3);
    assert_eq!(online_count(&owner_hello), 1);
    assert_eq!(owner_hello["channels"].as_array().unwrap().len(), 3);
    assert!(owner_hello["voice"]["channel_id"].is_null());
    assert_eq!(owner_hello["voice"]["members"].as_array().unwrap().len(), 0);
    assert_eq!(owner_hello["server"]["name"], "Test Siow");
    assert_eq!(owner_hello["server"]["max_users"], 5);
    // Its own presence broadcast arrives right after hello.
    let presence = ws_wait_for(&mut owner_ws, "own presence", |v| v["type"] == "presence").await;
    assert_eq!(online_count(&presence), 1);

    // ------------------------------------------------------ connect Alice
    let (mut alice_ws, alice_hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(alice_hello["user"]["username"], "alice");
    assert_eq!(alice_hello["user"]["online"], true);
    assert_eq!(online_count(&alice_hello), 2);

    let p_owner = ws_wait_for(&mut owner_ws, "alice presence", |v| v["type"] == "presence").await;
    assert_eq!(online_count(&p_owner), 2);
    let p_alice = ws_wait_for(&mut alice_ws, "alice own presence", |v| v["type"] == "presence").await;
    assert_eq!(online_count(&p_alice), 2);

    // -------------------------------------------------------- connect Bob
    let (mut bob_ws, bob_hello) = ws_hello(&base, &bob_token).await;
    assert_eq!(online_count(&bob_hello), 3);
    for (name, ws) in [("owner", &mut owner_ws), ("alice", &mut alice_ws), ("bob", &mut bob_ws)] {
        let p = ws_wait_for(ws, "three online", |v| v["type"] == "presence").await;
        assert_eq!(online_count(&p), 3, "{name} should see 3 online users");
    }

    // ------------------------------------------------------------- ping
    // Legacy heartbeat without id still gets a plain pong (old clients).
    ws_send(&mut owner_ws, json!({ "type": "ping" })).await;
    let pong = ws_wait_for(&mut owner_ws, "pong", |v| v["type"] == "pong").await;
    assert_eq!(pong["type"], "pong");
    assert!(pong.get("id").is_none(), "legacy pong should not gain an id: {pong}");

    // Authenticated heartbeat with a unique correlation id echoes it verbatim.
    ws_send(&mut owner_ws, json!({ "type": "ping", "id": "hs-1_abc" })).await;
    let pong = ws_wait_for(&mut owner_ws, "pong with id", |v| {
        v["type"] == "pong" && v["id"] == "hs-1_abc"
    })
    .await;
    assert_eq!(pong["id"], "hs-1_abc");

    // Server-side validation of heartbeat ids.
    for bad in [json!(123), json!(""), json!("x".repeat(65)), json!("has space")] {
        ws_send(&mut owner_ws, json!({ "type": "ping", "id": bad })).await;
        let err = ws_wait_for(&mut owner_ws, "invalid ping error", |v| {
            v["type"] == "error" && v["code"] == "bad_request"
        })
        .await;
        assert_eq!(err["message"], "invalid ping id");
    }

    // Heartbeats are rate limited per connection (10 per 10 seconds).
    for i in 0..10 {
        ws_send(&mut bob_ws, json!({ "type": "ping", "id": format!("burst-{i}") })).await;
    }
    for i in 0..10 {
        let tag = format!("burst-{i}");
        let p = ws_wait_for(&mut bob_ws, &format!("pong {tag}"), |v| {
            v["type"] == "pong" && v["id"] == tag
        })
        .await;
        assert_eq!(p["id"], tag);
    }
    ws_send(&mut bob_ws, json!({ "type": "ping", "id": "burst-10" })).await;
    ws_assert_none(&mut bob_ws, 350, "rate-limited pong", |v| {
        v["type"] == "pong" && v["id"] == "burst-10"
    })
    .await;

    // ------------------------------------------------- real-time messaging
    ws_send(
        &mut owner_ws,
        json!({
            "type": "message.send",
            "channel_id": "general",
            "content": "سلام از طرف مالک",
            "client_id": "ws-1",
            "attachment_ids": [],
        }),
    )
    .await;

    let is_ws1 = |v: &Value| v["type"] == "message.new" && v["message"]["client_id"] == "ws-1";
    let owner_copy = ws_wait_for(&mut owner_ws, "owner message.new", is_ws1).await;
    let alice_copy = ws_wait_for(&mut alice_ws, "alice message.new", is_ws1).await;
    let bob_copy = ws_wait_for(&mut bob_ws, "bob message.new", is_ws1).await;
    for copy in [&owner_copy, &alice_copy, &bob_copy] {
        assert_eq!(copy["message"]["content"], "سلام از طرف مالک");
        assert_eq!(copy["message"]["user"]["username"], "owner");
        assert_eq!(copy["message"]["channel_id"], "general");
        assert!(copy["message"]["id"].as_i64().unwrap() > 0);
    }
    assert_eq!(owner_copy["message"]["id"], bob_copy["message"]["id"]);

    // Idempotent duplicate from the same user: echoed only to that connection, never re-broadcast.
    ws_send(
        &mut owner_ws,
        json!({
            "type": "message.send",
            "channel_id": "general",
            "content": "duplicate attempt",
            "client_id": "ws-1",
            "attachment_ids": [],
        }),
    )
    .await;
    let echo = ws_wait_for(&mut owner_ws, "duplicate echo", is_ws1).await;
    assert_eq!(echo["message"]["id"], owner_copy["message"]["id"]);
    assert_eq!(echo["message"]["content"], "سلام از طرف مالک");
    ws_assert_none(&mut alice_ws, 350, "duplicate broadcast", is_ws1).await;
    ws_assert_none(&mut bob_ws, 50, "duplicate broadcast", is_ws1).await;

    // A different user cannot reuse someone else's client_id.
    ws_send(
        &mut bob_ws,
        json!({
            "type": "message.send",
            "channel_id": "general",
            "content": "hijack",
            "client_id": "ws-1",
        }),
    )
    .await;
    let err = ws_wait_for(&mut bob_ws, "client_id rejection", |v| {
        v["type"] == "message.error" && v["client_id"] == "ws-1"
    })
    .await;
    assert_eq!(err["error"], "client_id already used");

    // Validation errors come back as message.error for that client_id only.
    ws_send(
        &mut alice_ws,
        json!({ "type": "message.send", "channel_id": "general", "content": "   ", "client_id": "ws-empty" }),
    )
    .await;
    let err = ws_wait_for(&mut alice_ws, "empty message error", |v| v["type"] == "message.error").await;
    assert_eq!(err["client_id"], "ws-empty");
    assert_eq!(err["error"], "message is empty");

    ws_send(
        &mut alice_ws,
        json!({ "type": "message.send", "channel_id": "lounge", "content": "hi", "client_id": "ws-voice-chan" }),
    )
    .await;
    let err = ws_wait_for(&mut alice_ws, "voice channel message error", |v| {
        v["type"] == "message.error" && v["client_id"] == "ws-voice-chan"
    })
    .await;
    assert_eq!(err["error"], "channel not found");

    // Protocol errors.
    ws_send(&mut alice_ws, json!({ "type": "definitely.not.a.command" })).await;
    let err = ws_wait_for(&mut alice_ws, "unknown type error", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "bad_request");
    alice_ws.send(WsMessage::Text("{not json".into())).await.unwrap();
    let err = ws_wait_for(&mut alice_ws, "invalid JSON error", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "bad_request");
    assert_eq!(err["message"], "invalid JSON");

    // ================================================================ voice
    // Owner joins the lounge: everyone sees the new room snapshot.
    ws_send(&mut owner_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "owner joined", |r| {
            r["channel_id"] == "lounge"
                && r["members"].as_array().unwrap().len() == 1
                && r["members"][0]["user"]["id"] == owner_id.as_str()
                && r["sharer_user_id"].is_null()
        })
        .await;
    }

    // Alice joins: two members.
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "alice joined", |r| {
            r["members"].as_array().unwrap().len() == 2
                && r["members"][0]["user"]["display_name"] == "Alice"
                && r["members"][1]["user"]["display_name"] == "Owner"
        })
        .await;
    }

    // Idempotent re-join (e.g. after a rapid WebSocket reconnect) re-broadcasts the snapshot.
    ws_send(&mut owner_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "owner re-join", |r| {
            r["members"].as_array().unwrap().len() == 2
        })
        .await;
    }

    // Joining a non-voice channel is refused.
    ws_send(&mut bob_ws, json!({ "type": "voice.join", "channel_id": "general" })).await;
    let err = ws_wait_for(&mut bob_ws, "voice_error", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "voice_error");
    assert_eq!(err["message"], "voice room not found");
    ws_assert_none(&mut owner_ws, 200, "voice.room after bad join", |v| v["type"] == "voice.room").await;

    // Mute state is tracked on the server and broadcast.
    ws_send(&mut alice_ws, json!({ "type": "voice.state", "muted": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "alice muted", |r| {
            let a = r["members"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["user"]["id"] == alice_id.as_str())
                .unwrap();
            a["muted"] == true && a["sharing"] == false
        })
        .await;
    }

    // Bob joins: three members, Alice still muted.
    ws_send(&mut bob_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "bob joined", |r| {
            r["members"].as_array().unwrap().len() == 3 && r["sharer_user_id"].is_null()
        })
        .await;
    }

    // Bob starts sharing his screen: flagged as sharer.
    ws_send(&mut bob_ws, json!({ "type": "voice.share", "sharing": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "bob sharing", |r| {
            r["sharer_user_id"] == bob_id.as_str()
                && r["members"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["user"]["id"] == bob_id.as_str() && m["sharing"] == true)
        })
        .await;
    }

    // Only one sharer at a time: Alice is refused and nothing is broadcast.
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": true })).await;
    let err = ws_wait_for(&mut alice_ws, "share_error", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "share_error");
    assert_eq!(err["message"], "someone else is already sharing their screen");
    ws_assert_none(&mut owner_ws, 250, "voice.room after refused share", |v| v["type"] == "voice.room").await;
    ws_assert_none(&mut bob_ws, 50, "voice.room after refused share", |v| v["type"] == "voice.room").await;

    // Bob stopping his share clears the sharer.
    ws_send(&mut bob_ws, json!({ "type": "voice.share", "sharing": false })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "bob stopped sharing", |r| {
            r["sharer_user_id"].is_null()
                && r["members"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|m| m["sharing"] == false)
        })
        .await;
    }

    // Alice can now share.
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "alice sharing", |r| r["sharer_user_id"] == alice_id.as_str()).await;
    }
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": false })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "alice stopped sharing", |r| r["sharer_user_id"].is_null()).await;
    }

    // ----------------------------------------- WebRTC signaling relay
    let offer = json!({ "kind": "offer", "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" });
    ws_send(
        &mut alice_ws,
        json!({ "type": "voice.signal", "target": owner_id, "payload": offer }),
    )
    .await;
    let sig = ws_wait_for(&mut owner_ws, "signal from alice", |v| v["type"] == "voice.signal").await;
    assert_eq!(sig["from"], alice_id.as_str());
    assert_eq!(sig["payload"], offer);
    ws_assert_none(&mut bob_ws, 200, "signal not meant for bob", |v| v["type"] == "voice.signal").await;

    // Signals from users outside the room are dropped.
    ws_send(
        &mut bob_ws,
        json!({ "type": "voice.leave" }),
    )
    .await;
    let empty_for_bob = expect_voice_room(&mut bob_ws, "bob left", |r| {
        r["members"].as_array().unwrap().len() == 2
            && r["members"]
                .as_array()
                .unwrap()
                .iter()
                .all(|m| m["user"]["id"] != bob_id.as_str())
    })
    .await;
    assert_eq!(empty_for_bob["room"]["channel_id"], "lounge");

    // Alice and owner also receive the updated room.
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "bob left (observer)", |r| {
            r["members"].as_array().unwrap().len() == 2
                && r["members"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|m| m["user"]["id"] != bob_id.as_str())
        })
        .await;
    }

    // Bob is no longer a member: his signal to Alice must not be relayed.
    ws_send(
        &mut bob_ws,
        json!({ "type": "voice.signal", "target": alice_id, "payload": { "kind": "candidate" } }),
    )
    .await;
    ws_assert_none(&mut alice_ws, 300, "signal from non-member", |v| v["type"] == "voice.signal").await;

    // Signals addressed to yourself are ignored.
    ws_send(
        &mut alice_ws,
        json!({ "type": "voice.signal", "target": alice_id, "payload": { "kind": "candidate" } }),
    )
    .await;
    ws_assert_none(&mut alice_ws, 200, "self signal", |v| v["type"] == "voice.signal").await;

    // ------------------------------------------------- disconnects
    // Bob's WebSocket closing marks him offline (he already left voice).
    let _ = bob_ws.close(None).await;
    drop(bob_ws);
    for ws in [&mut owner_ws, &mut alice_ws] {
        let p = ws_wait_for(ws, "bob offline presence", |v| {
            v["type"] == "presence"
                && v["users"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|u| u["id"] == bob_id.as_str() && u["online"] == false)
        })
        .await;
        assert_eq!(online_count(&p), 2);
    }

    // Alice's connection drops while in voice: she is removed from the room first,
    // then presence updates.
    let _ = alice_ws.close(None).await;
    drop(alice_ws);
    expect_voice_room(&mut owner_ws, "alice dropped from voice", |r| {
        r["channel_id"] == "lounge"
            && r["members"].as_array().unwrap().len() == 1
            && r["members"][0]["user"]["id"] == owner_id.as_str()
            && r["sharer_user_id"].is_null()
    })
    .await;
    let p = ws_wait_for(&mut owner_ws, "alice offline presence", |v| {
        v["type"] == "presence"
            && v["users"]
                .as_array()
                .unwrap()
                .iter()
                .any(|u| u["id"] == alice_id.as_str() && u["online"] == false)
    })
    .await;
    assert_eq!(online_count(&p), 1);

    // The last member leaving closes the voice room entirely.
    ws_send(&mut owner_ws, json!({ "type": "voice.leave" })).await;
    expect_voice_room(&mut owner_ws, "voice room closed", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;

    // `voice.share` while not in a room is refused.
    ws_send(&mut owner_ws, json!({ "type": "voice.share", "sharing": true })).await;
    let err = ws_wait_for(&mut owner_ws, "share outside room", |v| v["type"] == "error").await;
    assert_eq!(err["code"], "share_error");
    assert_eq!(err["message"], "you are not in the voice room");

    // ------------------------------------------- server stop notification
    let stop_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        handle.stop().await;
    });
    let stopping = ws_wait_for(&mut owner_ws, "server.stopping", |v| v["type"] == "server.stopping").await;
    assert_eq!(stopping["type"], "server.stopping");
    let closed = tokio::time::timeout(Duration::from_secs(5), ws_recv(&mut owner_ws)).await;
    assert!(matches!(closed, Ok(None)), "socket should be closed after server.stopping");
    stop_task.await.unwrap();
}

// ============================================================================
// Test 4: Uploads, downloads, range requests, attachment messages and persistence
// ============================================================================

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

fn stored_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn uploads_downloads_attachments_and_restart_persistence() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let handle = start_server(options(data_dir.clone(), 5, 64 * 1024)).await.unwrap();
    let base = handle.info.local_url.clone();
    let files_dir = handle.info.files_dir.clone();
    let client = http();

    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let invite = handle.info.active_invite_code.clone().unwrap();
    let alice = register(&client, &base, &invite, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();

    // ------------------------------------------- traversal attempt + html
    let html = b"<script>alert('xss')</script>".to_vec();
    let (status, att) = upload(&client, &base, &owner_token, "../../evil<script>.html", &html).await;
    assert_eq!(status, 200, "upload failed: {att}");
    assert_eq!(
        att["filename"], "evilscript.html",
        "path separators and unsafe characters must be stripped"
    );
    assert_eq!(att["mime"], "application/octet-stream");
    assert_eq!(att["size"], html.len() as i64);
    let att_id = att["id"].as_str().unwrap().to_string();
    assert_eq!(att["url"], format!("/api/files/{att_id}"));
    assert!(!att_id.contains("..") && !att_id.contains('/') && !att_id.contains('\\'));

    // On disk it is stored under the safe internal id, never under the user's name.
    let files = stored_files(Path::new(&files_dir));
    assert_eq!(files.len(), 1);
    assert!(files[0].ends_with(".html"), "safe extension should be kept: {}", files[0]);
    assert!(!files[0].contains("evil"), "internal name must be random: {}", files[0]);
    assert!(!files[0].contains(".."));
    assert_eq!(std::fs::read(Path::new(&files_dir).join(&files[0])).unwrap(), html);
    // And nothing leaked next to the data directory.
    assert!(!data_dir.join("evil.html").exists());
    assert!(!data_dir.parent().unwrap().join("evil.html").exists());

    // Download: auth required. Query token works (used by <img>/<video>), header also works.
    let file_url = format!("{base}{}", att["url"].as_str().unwrap());
    assert_eq!(client.get(&file_url).send().await.unwrap().status(), 401);
    assert_eq!(client.get(format!("{file_url}?token=bad")).send().await.unwrap().status(), 401);
    assert_eq!(
        client.get(&file_url).bearer_auth("bad").send().await.unwrap().status(),
        401
    );

    let res = client.get(format!("{file_url}?token={alice_token}")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let headers = res.headers().clone();
    assert_eq!(headers.get("content-type").unwrap(), "application/octet-stream");
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("accept-ranges").unwrap(), "bytes");
    assert_eq!(headers.get("content-length").unwrap().to_str().unwrap(), html.len().to_string());
    let disp = headers.get("content-disposition").unwrap().to_str().unwrap().to_string();
    assert!(disp.starts_with("attachment;"), "html must never be inline: {disp}");
    assert!(disp.contains("filename=\"evilscript.html\""), "{disp}");
    let csp = headers.get("content-security-policy").unwrap().to_str().unwrap();
    assert!(csp.contains("sandbox"), "stored files must be sandboxed: {csp}");
    assert_eq!(res.bytes().await.unwrap().as_ref(), html.as_slice());

    // Header auth also works.
    let res = client.get(&file_url).bearer_auth(&alice_token).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().as_ref(), html.as_slice());

    // ------------------------------------------------------ image upload
    let png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
    let (status, img) = upload(&client, &base, &owner_token, "Photo.PNG", &png).await;
    assert_eq!(status, 200);
    assert_eq!(img["filename"], "Photo.PNG");
    assert_eq!(img["mime"], "image/png");
    assert_eq!(img["size"], png.len() as i64);
    let img_url = format!("{base}{}", img["url"].as_str().unwrap());
    let res = client.get(format!("{img_url}?token={owner_token}")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-type").unwrap(), "image/png");
    assert!(res
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("inline;"));
    assert_eq!(res.bytes().await.unwrap().as_ref(), png.as_slice());

    // ------------------------------------- unicode filename + range requests
    let text = b"hello world".to_vec(); // 11 bytes
    let (status, doc) = upload(&client, &base, &alice_token, "سلام دنیا.txt", &text).await;
    assert_eq!(status, 200, "unicode upload failed: {doc}");
    assert_eq!(doc["filename"], "سلام دنیا.txt");
    assert_eq!(doc["mime"], "text/plain; charset=utf-8");
    let doc_url = format!("{base}{}?token={alice_token}", doc["url"].as_str().unwrap());

    let res = client.get(&doc_url).send().await.unwrap();
    assert_eq!(res.status(), 200);
    // Plain text is always downloaded as an attachment, never rendered inline.
    let disp = res.headers().get("content-disposition").unwrap().to_str().unwrap().to_string();
    assert!(disp.starts_with("attachment;"), "{disp}");
    assert!(disp.contains("filename*=UTF-8''"), "unicode name should be RFC 5987 encoded: {disp}");
    assert_eq!(res.headers().get("content-type").unwrap().to_str().unwrap(), "text/plain; charset=utf-8");
    assert_eq!(res.bytes().await.unwrap().as_ref(), text.as_slice());

    // bytes=0-4 -> "hello"
    let res = client.get(&doc_url).header("Range", "bytes=0-4").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers().get("content-range").unwrap(), "bytes 0-4/11");
    assert_eq!(res.headers().get("content-length").unwrap().to_str().unwrap(), "5");
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"hello");

    // Suffix range bytes=-5 -> "world"
    let res = client.get(&doc_url).header("Range", "bytes=-5").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers().get("content-range").unwrap(), "bytes 6-10/11");
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"world");

    // Open-ended range bytes=6-
    let res = client.get(&doc_url).header("Range", "bytes=6-").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers().get("content-range").unwrap(), "bytes 6-10/11");
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"world");

    // End past EOF is clamped.
    let res = client.get(&doc_url).header("Range", "bytes=6-999").send().await.unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers().get("content-range").unwrap(), "bytes 6-10/11");
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"world");

    // Unsatisfiable ranges.
    for bad in ["bytes=11-", "bytes=5-2", "bytes=0-1,3-4", "items=0-1", "bytes=-0"] {
        let res = client.get(&doc_url).header("Range", bad).send().await.unwrap();
        assert_eq!(res.status(), 416, "range {bad} should be unsatisfiable");
        assert_eq!(res.headers().get("content-range").unwrap(), "bytes */11");
    }

    // ------------------------------------------------------- empty file
    let (status, empty) = upload(&client, &base, &owner_token, "empty.bin", b"").await;
    assert_eq!(status, 200);
    assert_eq!(empty["size"], 0);
    let empty_url = format!("{base}{}?token={owner_token}", empty["url"].as_str().unwrap());
    let res = client.get(&empty_url).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers().get("content-length").unwrap().to_str().unwrap(), "0");
    assert!(res.bytes().await.unwrap().is_empty());
    let res = client.get(&empty_url).header("Range", "bytes=0-0").send().await.unwrap();
    assert_eq!(res.status(), 416);

    // --------------------------------------------- size limit + bad uploads
    let files_before = stored_files(Path::new(&files_dir));
    let big = vec![7u8; 70 * 1024]; // > 64 KB limit
    let (status, body) = upload(&client, &base, &owner_token, "big.bin", &big).await;
    assert_eq!(status, 413);
    assert!(body["error"].as_str().unwrap().contains("larger than the maximum allowed size"));
    // The partial file was cleaned up.
    assert_eq!(stored_files(Path::new(&files_dir)), files_before);
    // Exactly at the limit is accepted.
    let exact = vec![3u8; 64 * 1024];
    let (status, at_limit) = upload(&client, &base, &owner_token, "exact.bin", &exact).await;
    assert_eq!(status, 200);
    assert_eq!(at_limit["size"], 64 * 1024);

    // A multipart form without a "file" field is rejected.
    let res = client
        .post(format!("{base}/api/uploads"))
        .bearer_auth(&owner_token)
        .multipart(reqwest::multipart::Form::new().text("other", "value"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    assert!(json_body(res).await["error"].as_str().unwrap().contains("no file was provided"));

    // Unknown / malicious file ids.
    let res = client
        .get(format!("{base}/api/files/does-not-exist?token={owner_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    for bad in ["..%2F..%2Fsiow.db", "..%5Csiow.db", "%2e%2e%2fsiw.db"] {
        let res = client
            .get(format!("{base}/api/files/{bad}?token={owner_token}"))
            .send()
            .await
            .unwrap();
        assert!(res.status() == 404 || res.status() == 400, "id {bad} returned {}", res.status());
    }

    // --------------------------------- attachment messages over the WebSocket
    let owner_id = handle
        .info
        .owner
        .as_ref()
        .map(|o| o.id.clone())
        .expect("owner");
    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;
    let (mut alice_ws, _) = ws_hello(&base, &alice_token).await;
    // Drain the presence broadcasts caused by the two connections.
    ws_wait_for(&mut owner_ws, "presence", |v| v["type"] == "presence").await;
    ws_wait_for(&mut alice_ws, "presence", |v| v["type"] == "presence").await;

    let (status, note) = upload(&client, &base, &owner_token, "note.txt", b"attached!").await;
    assert_eq!(status, 200);
    let note_id = note["id"].as_str().unwrap().to_string();
    let (status, alice_file) = upload(&client, &base, &alice_token, "mine.txt", b"alice file").await;
    assert_eq!(status, 200);
    let alice_file_id = alice_file["id"].as_str().unwrap().to_string();

    ws_send(
        &mut owner_ws,
        json!({
            "type": "message.send",
            "channel_id": "media",
            "content": "see attached",
            "client_id": "att-msg-1",
            "attachment_ids": [note_id],
        }),
    )
    .await;
    let pred = |v: &Value| v["type"] == "message.new" && v["message"]["client_id"] == "att-msg-1";
    let owner_att_msg = ws_wait_for(&mut owner_ws, "attachment message", pred).await;
    let alice_att_msg = ws_wait_for(&mut alice_ws, "attachment message", pred).await;
    for m in [&owner_att_msg, &alice_att_msg] {
        let atts = m["message"]["attachments"].as_array().unwrap();
        assert_eq!(atts.len(), 1);
        assert_eq!(atts[0]["id"], note_id.as_str());
        assert_eq!(atts[0]["filename"], "note.txt");
        assert_eq!(atts[0]["mime"], "text/plain; charset=utf-8");
        assert_eq!(atts[0]["size"], 9);
    }

    // Attachments cannot be reused or stolen.
    ws_send(
        &mut owner_ws,
        json!({
            "type": "message.send",
            "channel_id": "media",
            "content": "reuse",
            "client_id": "att-msg-2",
            "attachment_ids": [note_id],
        }),
    )
    .await;
    let err = ws_wait_for(&mut owner_ws, "reuse error", |v| {
        v["type"] == "message.error" && v["client_id"] == "att-msg-2"
    })
    .await;
    assert_eq!(err["error"], "attachment is invalid or already used");

    ws_send(
        &mut owner_ws,
        json!({
            "type": "message.send",
            "channel_id": "media",
            "content": "steal",
            "client_id": "att-msg-3",
            "attachment_ids": [alice_file_id],
        }),
    )
    .await;
    let err = ws_wait_for(&mut owner_ws, "steal error", |v| {
        v["type"] == "message.error" && v["client_id"] == "att-msg-3"
    })
    .await;
    assert_eq!(err["error"], "attachment is invalid or already used");

    // An attachment-only message (empty content) is allowed.
    ws_send(
        &mut alice_ws,
        json!({
            "type": "message.send",
            "channel_id": "media",
            "content": "",
            "client_id": "att-msg-4",
            "attachment_ids": [alice_file_id],
        }),
    )
    .await;
    let pred4 = |v: &Value| v["type"] == "message.new" && v["message"]["client_id"] == "att-msg-4";
    let m4_owner = ws_wait_for(&mut owner_ws, "attachment-only message", pred4).await;
    let m4_alice = ws_wait_for(&mut alice_ws, "attachment-only message", pred4).await;
    assert_eq!(m4_owner["message"]["content"], "");
    assert_eq!(m4_owner["message"]["attachments"][0]["id"], alice_file_id.as_str());
    assert_eq!(m4_alice["message"]["id"], m4_owner["message"]["id"]);

    // Messages survive with their attachments through the REST history endpoint.
    let history: Vec<Value> = client
        .get(format!("{base}/api/channels/media/messages"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["attachments"][0]["filename"], "note.txt");
    assert_eq!(history[1]["attachments"][0]["filename"], "mine.txt");

    let _ = owner_ws.close(None).await;
    let _ = alice_ws.close(None).await;
    drop(owner_ws);
    drop(alice_ws);

    // ---------------------------------------------- restart on the same data
    handle.stop().await;

    let mut opts = options(data_dir.clone(), 5, 64 * 1024);
    opts.bootstrap_owner = None; // the owner already exists; no bootstrap needed
    let handle2 = start_server(opts).await.expect("restart should succeed");
    let base2 = handle2.info.local_url.clone();
    assert!(handle2.info.bootstrap_token.is_none(), "no new owner token on restart");
    assert_eq!(handle2.info.owner.as_ref().map(|o| o.id.as_str()), Some(owner_id.as_str()));
    // The bootstrap invite was consumed by Alice, so the server generates a fresh
    // unused invite for the owner to share. The consumed code is never resurrected.
    let fresh_invite = handle2
        .info
        .active_invite_code
        .clone()
        .expect("an active invite should exist after restart");
    assert_ne!(fresh_invite, invite);

    let health = json_body(client.get(format!("{base2}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 2);

    // The fresh invite works for a new member.
    let carol = register(&client, &base2, &fresh_invite, "carol", "Carol").await;
    assert_eq!(carol["user"]["username"], "carol");
    let health = json_body(client.get(format!("{base2}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 3);

    // The bootstrap token was a normal session and is still valid after restart.
    let res = client.get(format!("{base2}/api/me")).bearer_auth(&owner_token).send().await.unwrap();
    assert_eq!(res.status(), 200);

    // Alice logs in again after the restart and sees the persisted messages.
    let alice_login = login(&client, &base2, "alice", "password-123").await;
    let alice_token2 = alice_login["token"].as_str().unwrap().to_string();
    let history: Vec<Value> = client
        .get(format!("{base2}/api/channels/media/messages"))
        .bearer_auth(&alice_token2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["content"], "see attached");
    assert_eq!(history[0]["attachments"][0]["id"], note_id.as_str());
    assert_eq!(history[1]["attachments"][0]["id"], alice_file_id.as_str());

    // And the stored files are still downloadable with equivalent bytes.
    let res = client
        .get(format!("{base2}/api/files/{note_id}?token={alice_token2}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"attached!");
    let res = client
        .get(format!("{base2}/api/files/{alice_file_id}?token={alice_token2}"))
        .header("Range", "bytes=6-")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"file");

    // The old sessions still work on the restored server too.
    let res = client.get(format!("{base2}/api/me")).bearer_auth(&alice_token).send().await.unwrap();
    assert_eq!(res.status(), 200);

    handle2.stop().await;
}

// ============================================================================
// Test 5: Configuration validation
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn configuration_is_validated() {
    let dir = tempfile::tempdir().unwrap();

    // An empty data directory without an owner bootstrap is refused.
    let mut opts = options(dir.path().join("a"), 5, 64 * 1024);
    opts.bootstrap_owner = None;
    match start_server(opts).await {
        Err(ServerError::OwnerRequired) => {}
        other => panic!("expected OwnerRequired, got {:?}", other.map(|_| ())),
    }

    // Out-of-range options are rejected before binding.
    let bad_cases: Vec<Box<dyn Fn(&mut ServerOptions)>> = vec![
        Box::new(|o| o.max_users = 0),
        Box::new(|o| o.max_upload_bytes = 10),
        Box::new(|o| o.server_name = "   ".into()),
        Box::new(|o| o.tls_cert = Some("cert.pem".into())),
        Box::new(|o| o.bootstrap_owner.as_mut().unwrap().password = "short".into()),
    ];
    for (i, mutate) in bad_cases.iter().enumerate() {
        let mut opts = options(dir.path().join(format!("bad-{i}")), 5, 64 * 1024);
        mutate(&mut opts);
        match start_server(opts).await {
            Err(ServerError::Config(_)) => {}
            other => panic!("case {i}: expected Config error, got {:?}", other.map(|_| ())),
        }
    }

    // Member limits above the old hard-coded 5/20 caps are valid configuration.
    let big = start_server(options(dir.path().join("big"), 500, 64 * 1024))
        .await
        .expect("a 500 member server must be configurable");
    assert_eq!(big.info.max_users, 500);
    let health = json_body(http().get(format!("{}/api/health", big.info.local_url)).send().await.unwrap()).await;
    assert_eq!(health["max_users"], 500);
    big.stop().await;

    // An owner password that is too short is refused on first start.
    let mut opts = options(dir.path().join("short"), 5, 64 * 1024);
    opts.bootstrap_owner.as_mut().unwrap().password = "short".into();
    assert!(matches!(start_server(opts).await, Err(ServerError::Config(_))));
}

// ============================================================================
// Helpers for the feature tests below
// ============================================================================

/// Sends an authenticated JSON request and returns `(status, json_body)`.
async fn api(
    client: &reqwest::Client,
    method: &str,
    base: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (reqwest::StatusCode, Value) {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
    let mut req = client
        .request(method, format!("{base}{path}"))
        .bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

async fn create_invite_body(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    body: Value,
) -> (reqwest::StatusCode, Value) {
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

/// Creates an invite and registers a fresh member; returns `(token, user_id)`.
async fn add_member(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    username: &str,
    display: &str,
) -> (String, String) {
    let invite = create_invite(client, base, owner_token).await;
    let v = register(client, base, &invite, username, display).await;
    (
        v["token"].as_str().unwrap().to_string(),
        v["user"]["id"].as_str().unwrap().to_string(),
    )
}

async fn send_message(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel_id: &str,
    content: &str,
    client_id: &str,
    reply_to_id: Option<i64>,
) -> (reqwest::StatusCode, Value) {
    let mut body = json!({ "content": content, "client_id": client_id });
    if let Some(reply) = reply_to_id {
        body["reply_to_id"] = json!(reply);
    }
    let res = client
        .post(format!("{base}/api/channels/{channel_id}/messages"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

fn channel_ids(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_string())
        .collect()
}

// ============================================================================
// Test 6: Message editing, deletion, replies, reactions, pins and WS events
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn messages_edit_delete_replies_reactions_pins_and_ws_events() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();

    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;

    // ------------------------------------------------------------- sending
    let (status, msg) = send_message(&client, &base, &alice_token, "general", "hello world", "t6-a-1", None).await;
    assert_eq!(status, 200, "send failed: {msg}");
    let msg_id = msg["id"].as_i64().unwrap();
    let created_at = msg["created_at"].as_str().unwrap().to_string();
    assert_eq!(msg["user"]["id"], alice_id.as_str());
    assert!(msg["edited_at"].is_null());
    assert!(msg["deleted_at"].is_null());
    assert!(msg["reply_preview"].is_null());

    // Idempotent retry with the same client_id returns the same message.
    let (status, dup) = send_message(&client, &base, &alice_token, "general", "hello world", "t6-a-1", None).await;
    assert_eq!(status, 200);
    assert_eq!(dup["id"].as_i64().unwrap(), msg_id);
    // Empty messages are rejected.
    let (status, _) = send_message(&client, &base, &alice_token, "general", "   ", "t6-a-empty", None).await;
    assert_eq!(status, 400);

    // ---------------------------------------------------------------- edit
    let (status, edited) = api(&client, "PATCH", &base, &format!("/api/messages/{msg_id}"), &alice_token, Some(json!({ "content": "hello edited" }))).await;
    assert_eq!(status, 200, "edit failed: {edited}");
    assert_eq!(edited["content"], "hello edited");
    assert_eq!(edited["created_at"], created_at.as_str(), "created_at must not change on edit");
    assert!(edited["edited_at"].is_string());
    let edit_evt = ws_wait_for(&mut owner_ws, "message.edit", |v| {
        v["type"] == "message.edit" && v["message"]["id"] == msg_id
    })
    .await;
    assert_eq!(edit_evt["message"]["content"], "hello edited");
    assert!(edit_evt["message"]["edited_at"].is_string());

    // Only the author can edit, even the owner or a moderator.
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/messages/{msg_id}"), &bob_token, Some(json!({ "content": "hijack" }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you can only edit your own messages");
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/messages/{msg_id}"), &owner_token, Some(json!({ "content": "owner edit" }))).await;
    assert_eq!(status, 403);
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/messages/{msg_id}"), &alice_token, Some(json!({ "content": "   " }))).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "message is empty");
    let (status, _) = api(&client, "PATCH", &base, "/api/messages/999999", &alice_token, Some(json!({ "content": "x" }))).await;
    assert_eq!(status, 404);

    // --------------------------------------------------------------- reply
    let (status, reply) = send_message(&client, &base, &bob_token, "general", "replying to you", "t6-b-1", Some(msg_id)).await;
    assert_eq!(status, 200, "reply failed: {reply}");
    let reply_id = reply["id"].as_i64().unwrap();
    assert_eq!(reply["reply_to_id"].as_i64().unwrap(), msg_id);
    assert_eq!(reply["reply_preview"]["id"].as_i64().unwrap(), msg_id);
    assert_eq!(reply["reply_preview"]["content"], "hello edited");
    assert_eq!(reply["reply_preview"]["deleted"], false);
    assert_eq!(reply["reply_preview"]["user"]["id"], alice_id.as_str());

    let (status, _) = send_message(&client, &base, &bob_token, "general", "bad reply", "t6-b-bad1", Some(999999)).await;
    assert_eq!(status, 400);
    let (status, err) = send_message(&client, &base, &bob_token, "general", "bad reply", "t6-b-bad2", Some(999999)).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "the replied message was not found");

    // ----------------------------------------------------------- reactions
    let (status, res) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &bob_token, Some(json!({ "emoji": "👍" }))).await;
    assert_eq!(status, 200, "reaction failed: {res}");
    assert_eq!(res["reactions"][0]["emoji"], "👍");
    assert_eq!(res["reactions"][0]["count"], 1);
    assert_eq!(res["reactions"][0]["users"][0]["id"], bob_id.as_str());

    let (status, res) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &owner_token, Some(json!({ "emoji": "👍" }))).await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"][0]["count"], 2);

    // Same user + same emoji toggles the reaction off (uniqueness per user).
    let (status, res) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &bob_token, Some(json!({ "emoji": "👍" }))).await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"][0]["count"], 1);
    assert_eq!(res["reactions"][0]["users"][0]["id"], owner_id.as_str());

    // A second emoji is tracked separately and the WS event carries the full list.
    let (status, res) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &alice_token, Some(json!({ "emoji": "🎉" }))).await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"].as_array().unwrap().len(), 2);
    let react_evt = ws_wait_for(&mut owner_ws, "message.reactions", |v| {
        v["type"] == "message.reactions" && v["message_id"] == msg_id && v["reactions"].as_array().map(|a| a.len()) == Some(2)
    })
    .await;
    assert_eq!(react_evt["channel_id"], "general");

    // Removing a reaction is idempotent and leaves the other users untouched.
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}/reactions/{}", "%F0%9F%91%8D"), &owner_token, None).await;
    assert_eq!(status, 200, "remove reaction failed: {res}");
    assert_eq!(res["reactions"].as_array().unwrap().len(), 1);
    assert_eq!(res["reactions"][0]["emoji"], "🎉");
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}/reactions/{}", "%F0%9F%91%8D"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["reactions"].as_array().unwrap().len(), 1);

    // Invalid reactions are rejected.
    for bad in ["", "   ", "aaaaaaaaa"] {
        let (status, err) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &bob_token, Some(json!({ "emoji": bad }))).await;
        assert_eq!(status, 400, "emoji {bad:?} should be rejected: {err}");
    }

    // History reflects reactions on hydration.
    let history: Vec<Value> = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hydrated = history.iter().find(|m| m["id"] == msg_id).unwrap();
    assert_eq!(hydrated["reactions"][0]["emoji"], "🎉");

    // ---------------------------------------------------------------- pins
    let (status, err) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/pin"), &bob_token, Some(json!({ "pinned": true }))).await;
    assert_eq!(status, 403, "members cannot pin: {err}");
    assert_eq!(err["error"], "you do not have permission to pin messages in this channel");

    let (status, pinned) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/pin"), &owner_token, Some(json!({ "pinned": true }))).await;
    assert_eq!(status, 200, "pin failed: {pinned}");
    assert!(pinned["pinned_at"].is_string());
    assert_eq!(pinned["pinned_by"], owner_id.as_str());
    let pin_evt = ws_wait_for(&mut owner_ws, "message.pin", |v| {
        v["type"] == "message.pin" && v["message"]["id"] == msg_id
    })
    .await;
    assert!(pin_evt["message"]["pinned_at"].is_string());

    let pins: Vec<Value> = client
        .get(format!("{base}/api/channels/general/pins"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pins.len(), 1);
    assert_eq!(pins[0]["id"].as_i64().unwrap(), msg_id);

    // Pinning again is idempotent (still a single pin).
    let (status, _) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/pin"), &owner_token, Some(json!({ "pinned": true }))).await;
    assert_eq!(status, 200);
    let pins: Vec<Value> = client
        .get(format!("{base}/api/channels/general/pins"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pins.len(), 1);

    let (status, _) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/pin"), &alice_token, Some(json!({ "pinned": false }))).await;
    assert_eq!(status, 403, "the author who is a member cannot unpin either");

    // -------------------------------------------------------------- delete
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}"), &bob_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to delete other users' messages");

    let (status, res) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}"), &alice_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
    assert_eq!(res["deleted"], true);
    let del_evt = ws_wait_for(&mut owner_ws, "message.delete", |v| {
        v["type"] == "message.delete" && v["message_id"] == msg_id
    })
    .await;
    assert_eq!(del_evt["channel_id"], "general");
    assert_eq!(del_evt["deleted_by"], alice_id.as_str());

    // Second delete is a 404; tombstone is preserved in history with content cleared.
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/messages/{msg_id}"), &alice_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "message not found");

    let history: Vec<Value> = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tombstone = history.iter().find(|m| m["id"] == msg_id).unwrap();
    assert_eq!(tombstone["content"], "");
    assert!(tombstone["deleted_at"].is_string());
    assert_eq!(tombstone["deleted_by"], alice_id.as_str());
    // Pinned list no longer contains the deleted message.
    let pins: Vec<Value> = client
        .get(format!("{base}/api/channels/general/pins"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(pins.is_empty());
    // The reply keeps its reference as a tombstone preview.
    let updated_reply = history.iter().find(|m| m["id"] == reply_id).unwrap();
    assert_eq!(updated_reply["reply_preview"]["deleted"], true);
    assert_eq!(updated_reply["reply_preview"]["content"], "");

    // Deleted messages can no longer be edited, deleted, reacted to or pinned.
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/messages/{msg_id}"), &alice_token, Some(json!({ "content": "zombie" }))).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "message is deleted");
    let (status, _) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/reactions"), &bob_token, Some(json!({ "emoji": "👍" }))).await;
    assert_eq!(status, 404);
    let (status, _) = api(&client, "POST", &base, &format!("/api/messages/{msg_id}/pin"), &owner_token, Some(json!({ "pinned": true }))).await;
    assert_eq!(status, 404);

    // Replies to a deleted message are rejected.
    let (status, err) = send_message(&client, &base, &bob_token, "general", "too late", "t6-b-late", Some(msg_id)).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "the replied message is unavailable");

    // The owner can delete other members' messages (moderation delete) and it is audited.
    let (status, other) = send_message(&client, &base, &bob_token, "general", "spam spam", "t6-b-spam", None).await;
    assert_eq!(status, 200);
    let other_id = other["id"].as_i64().unwrap();
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/messages/{other_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["deleted"], true);
    let (status, audit) = api(&client, "GET", &base, "/api/moderation?limit=50", &owner_token, None).await;
    assert_eq!(status, 200);
    let entries = audit.as_array().unwrap();
    let del_audit = entries
        .iter()
        .find(|e| e["action"] == "message.delete" && e["target_id"] == bob_id.as_str())
        .expect("moderation delete must be recorded in the audit log");
    assert!(del_audit["details"].as_str().unwrap().contains(&format!("message={other_id}")));

    // Editing a message that mentions someone keeps reactions intact and only touches content.
    let (status, _) = api(&client, "POST", &base, &format!("/api/messages/{other_id}/pin"), &owner_token, Some(json!({ "pinned": false }))).await;
    assert_eq!(status, 404, "deleted message cannot be unpinned through the API");

    // Member cannot read the audit log.
    let (status, _) = api(&client, "GET", &base, "/api/moderation", &alice_token, None).await;
    assert_eq!(status, 403);

    drop(owner_ws);
    handle.stop().await;
}

// ============================================================================
// Test 7: Search authorization/filters, unread counters, mentions and read state
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_unread_mentions_and_read_state() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    // Create a text channel and post content in both general and the new channel.
    let (status, random) = api(&client, "POST", &base, "/api/channels", &owner_token, Some(json!({ "name": "random", "kind": "text" }))).await;
    assert_eq!(status, 200, "create channel failed: {random}");
    let random_id = random["id"].as_str().unwrap().to_string();
    assert_ne!(random_id, "random");
    let (status, _) = api(&client, "POST", &base, "/api/channels", &alice_token, Some(json!({ "name": "nope", "kind": "text" }))).await;
    assert_eq!(status, 403, "members cannot create channels");
    let (status, _) = api(&client, "POST", &base, "/api/channels", &owner_token, Some(json!({ "name": "bad name!", "kind": "text" }))).await;
    assert_eq!(status, 400);

    let (_, m1) = send_message(&client, &base, &owner_token, "general", "alpha project kickoff", "t7-o-1", None).await;
    let (_, m2) = send_message(&client, &base, &alice_token, "general", "alpha beta update", "t7-a-1", None).await;
    let (_, m3) = send_message(&client, &base, &bob_token, "general", "my own alpha note", "t7-b-1", None).await;
    let (_, m4) = send_message(&client, &base, &owner_token, &random_id, "alpha classified memo", "t7-o-2", None).await;
    let (_, m5) = send_message(&client, &base, &owner_token, &random_id, "psst @bob classified", "t7-o-3", None).await;
    let m1_id = m1["id"].as_i64().unwrap();
    let m2_id = m2["id"].as_i64().unwrap();
    let m3_id = m3["id"].as_i64().unwrap();
    let _ = (m4, m5);

    // Hide the new channel from the built-in member role.
    let (status, matrix) = api(
        &client,
        "PUT",
        &base,
        &format!("/api/channels/{random_id}/permissions"),
        &owner_token,
        Some(json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false }
        ] })),
    )
    .await;
    assert_eq!(status, 200, "set permissions failed: {matrix}");
    assert_eq!(matrix["channel"]["id"], random_id.as_str());
    // The matrix is returned from the actor's point of view: the owner bypasses overrides.
    assert_eq!(matrix["channel"]["permissions"]["view_channel"], true);
    let entry = matrix["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["target_type"] == "role" && e["target_id"] == "member" && e["permission"] == "view_channel")
        .unwrap();
    assert_eq!(entry["allow"], false);
    // An inherited entry has `allow: null` in the matrix.
    let inherited = matrix["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["target_type"] == "role" && e["target_id"] == "member" && e["permission"] == "send_messages")
        .unwrap();
    assert!(inherited["allow"].is_null());

    // Bob can no longer see the channel, its history, or find it via search.
    let (status, chans) = api(&client, "GET", &base, "/api/channels", &bob_token, None).await;
    assert_eq!(status, 200);
    assert!(!channel_ids(&chans).contains(&random_id));
    let (status, _) = api(&client, "GET", &base, &format!("/api/channels/{random_id}/messages"), &bob_token, None).await;
    assert_eq!(status, 403);
    let (status, _) = send_message(&client, &base, &bob_token, &random_id, "sneak in", "t7-b-sneak", None).await;
    assert_eq!(status, 403);
    let (status, _) = api(&client, "GET", &base, &format!("/api/search?q=alpha&channel_id={random_id}"), &bob_token, None).await;
    assert_eq!(status, 403);

    // ------------------------------------------------------------- search
    let (status, hits) = api(&client, "GET", &base, "/api/search?q=alpha", &bob_token, None).await;
    assert_eq!(status, 200, "search failed: {hits}");
    let hit_ids: Vec<i64> = hits.as_array().unwrap().iter().map(|h| h["id"].as_i64().unwrap()).collect();
    assert_eq!(hit_ids, vec![m3_id, m2_id, m1_id], "newest first, hidden channel excluded: {hits}");
    for h in hits.as_array().unwrap() {
        assert_eq!(h["channel_id"], "general");
        assert_eq!(h["channel_name"], "general");
        assert!(h["snippet"].is_string());
        assert_eq!(h["user"]["id"].is_string(), true);
    }
    // The owner still sees everything, including the hidden channel.
    let (status, owner_hits) = api(&client, "GET", &base, "/api/search?q=alpha", &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(owner_hits.as_array().unwrap().len(), 4, "owner sees general + hidden channel hits");
    assert!(owner_hits.as_array().unwrap().iter().any(|h| h["channel_id"] == random_id.as_str()));

    // Content that only exists in the hidden channel never leaks.
    let (status, hits) = api(&client, "GET", &base, "/api/search?q=classified", &bob_token, None).await;
    assert_eq!(status, 200);
    assert!(hits.as_array().unwrap().is_empty());

    // Filters: channel, sender, date range.
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=alpha&channel_id=general", &bob_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 3);
    let (_, hits) = api(&client, "GET", &base, &format!("/api/search?q=alpha&sender={alice_id}"), &bob_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(hits[0]["id"].as_i64().unwrap(), m2_id);
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=alpha&from=2099-01-01", &bob_token, None).await;
    assert!(hits.as_array().unwrap().is_empty());
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=alpha&to=2000-01-01", &bob_token, None).await;
    assert!(hits.as_array().unwrap().is_empty());
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=alpha&from=2000-01-01&to=2099-12-31", &bob_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 3);

    // Validation and odd input.
    let (status, err) = api(&client, "GET", &base, "/api/search?q=alpha&from=2026/01/01", &bob_token, None).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "from must be YYYY-MM-DD");
    let (status, err) = api(&client, "GET", &base, "/api/search?q=alpha&to=01-01-2026", &bob_token, None).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "to must be YYYY-MM-DD");
    let (status, hits) = api(&client, "GET", &base, "/api/search?q=", &bob_token, None).await;
    assert_eq!(status, 200);
    assert!(hits.as_array().unwrap().is_empty());
    let long_q = "x".repeat(201);
    let (status, err) = api(&client, "GET", &base, &format!("/api/search?q={long_q}"), &bob_token, None).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "search query is too long");
    for weird in ["%25", "%22", "alpha%22", "*", "alpha%20OR%20beta"] {
        let (status, _) = api(&client, "GET", &base, &format!("/api/search?q={weird}"), &bob_token, None).await;
        assert_eq!(status, 200, "weird query {weird} must not fail");
    }

    // Edits re-index, deletions are removed from results.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/messages/{m2_id}"), &alice_token, Some(json!({ "content": "gamma update" }))).await;
    assert_eq!(status, 200);
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=beta", &bob_token, None).await;
    assert!(hits.as_array().unwrap().is_empty(), "old content must not match after edit");
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=gamma", &bob_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert!(hits[0]["edited_at"].is_string());
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/messages/{m3_id}"), &bob_token, None).await;
    assert_eq!(status, 200);
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=alpha", &bob_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 1, "only the owner's kickoff message should remain: {hits}");

    // ------------------------------------------------- unread + mentions
    let (mut bob_ws, hello) = ws_hello(&base, &bob_token).await;
    assert_eq!(hello["roles"].as_array().unwrap().len(), 4);
    assert_eq!(hello["permissions"]["global"], json!([]));
    assert!(hello["permissions"]["channel_defaults"].as_array().unwrap().contains(&json!("view_channel")));
    let hello_unread = hello["unread"].as_array().unwrap();
    assert!(
        !hello_unread.iter().any(|u| u["channel_id"] == random_id.as_str()),
        "hello must not expose unread counters of hidden channels: {hello_unread:?}"
    );
    let general_hello = hello_unread.iter().find(|u| u["channel_id"] == "general").unwrap();
    assert_eq!(general_hello["unread"], 2, "owner + alice messages, own message excluded: {general_hello}");
    assert_eq!(general_hello["mentions"], 0);
    assert_eq!(general_hello["first_unread_id"].as_i64().unwrap(), m1_id);
    assert_eq!(general_hello["last_read_message_id"], 0);

    let (status, unread) = api(&client, "GET", &base, "/api/unread", &bob_token, None).await;
    assert_eq!(status, 200);
    let unread = unread.as_array().unwrap();
    assert!(!unread.iter().any(|u| u["channel_id"] == random_id.as_str()));
    let gu = unread.iter().find(|u| u["channel_id"] == "general").unwrap();
    assert_eq!(gu["unread"], 2);
    assert_eq!(gu["mentions"], 0);
    assert!(gu["latest_mention_id"].is_null());

    let (status, inbox) = api(&client, "GET", &base, "/api/inbox", &bob_token, None).await;
    assert_eq!(status, 200);
    let inbox = inbox.as_array().unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0]["channel_id"], "general");
    assert_eq!(inbox[0]["unread"], 2);
    assert_eq!(inbox[0]["mentions"], 0);
    assert!(inbox[0]["latest_mention_content"].is_null());

    // A message mentioning Bob (both token forms, deduplicated) triggers real-time events.
    let mention_content = format!("hey @bob please check <@{bob_id}> and @nobody <@{bob_id}>");
    let (status, m6) = send_message(&client, &base, &owner_token, "general", &mention_content, "t7-o-mention", None).await;
    assert_eq!(status, 200);
    let m6_id = m6["id"].as_i64().unwrap();
    assert_eq!(m6["mentioned_user_ids"], json!([bob_id.clone()]));
    let unread_evt = ws_wait_for(&mut bob_ws, "unread.update after mention", |v| {
        v["type"] == "unread.update" && v["unread"]["channel_id"] == "general" && v["unread"]["mentions"] == 1 && v["unread"]["unread"] == 3
    })
    .await;
    assert_eq!(unread_evt["unread"]["latest_mention_id"].as_i64().unwrap(), m6_id);
    let mention_evt = ws_wait_for(&mut bob_ws, "mention event", |v| v["type"] == "mention").await;
    assert_eq!(mention_evt["channel_id"], "general");
    assert_eq!(mention_evt["message_id"].as_i64().unwrap(), m6_id);
    assert_eq!(mention_evt["message"]["user"]["id"], owner_id.as_str());
    assert_eq!(mention_evt["message"]["mentioned_user_ids"], json!([bob_id.clone()]));

    // Self-mentions are not counted and own messages never increase unread.
    let (status, self_msg) = send_message(&client, &base, &bob_token, "general", &format!("talking to @bob <@{bob_id}>"), "t7-b-self", None).await;
    assert_eq!(status, 200);
    assert!(self_msg["mentioned_user_ids"].as_array().unwrap().is_empty());
    ws_wait_for(&mut bob_ws, "unread.update after own message", |v| {
        v["type"] == "unread.update" && v["unread"]["channel_id"] == "general" && v["unread"]["unread"] == 3 && v["unread"]["mentions"] == 1
    })
    .await;
    ws_assert_none(&mut bob_ws, 250, "self-mention event", |v| v["type"] == "mention").await;

    // Another message from Alice bumps unread but not mentions.
    let (status, m7) = send_message(&client, &base, &alice_token, "general", "plain message", "t7-a-2", None).await;
    assert_eq!(status, 200);
    let m7_id = m7["id"].as_i64().unwrap();
    ws_wait_for(&mut bob_ws, "unread.update after alice message", |v| {
        v["type"] == "unread.update" && v["unread"]["channel_id"] == "general" && v["unread"]["unread"] == 4 && v["unread"]["mentions"] == 1
    })
    .await;

    let (_, unread) = api(&client, "GET", &base, "/api/unread", &bob_token, None).await;
    let gu = unread.as_array().unwrap().iter().find(|u| u["channel_id"] == "general").cloned().unwrap();
    assert_eq!(gu["unread"], 4);
    assert_eq!(gu["mentions"], 1);
    assert_eq!(gu["first_unread_id"].as_i64().unwrap(), m1_id);
    assert_eq!(gu["latest_mention_id"].as_i64().unwrap(), m6_id);

    let (_, inbox) = api(&client, "GET", &base, "/api/inbox", &bob_token, None).await;
    let entry = inbox.as_array().unwrap().iter().find(|u| u["channel_id"] == "general").cloned().unwrap();
    assert_eq!(entry["mentions"], 1);
    assert_eq!(entry["unread"], 4);
    assert!(entry["latest_mention_content"].as_str().unwrap().contains("hey @bob"));
    assert_eq!(entry["latest_mention_user"]["id"], owner_id.as_str());
    assert!(entry["latest_mention_at"].is_string());

    // ------------------------------------------------ read state + sync
    let (status, read) = api(&client, "POST", &base, "/api/channels/general/read", &bob_token, Some(json!({ "message_id": m6_id }))).await;
    assert_eq!(status, 200, "mark read failed: {read}");
    assert_eq!(read["last_read_message_id"].as_i64().unwrap(), m6_id);
    assert_eq!(read["unread"], 1, "Alice's message after the mention is still unread");
    assert_eq!(read["mentions"], 0);
    let read_evt = ws_wait_for(&mut bob_ws, "read.state", |v| {
        v["type"] == "read.state" && v["unread"]["last_read_message_id"].as_i64() == Some(m6_id)
    })
    .await;
    assert_eq!(read_evt["unread"]["unread"], 1);

    // Marking everything read without an explicit id uses the latest message.
    let (status, read) = api(&client, "POST", &base, "/api/channels/general/read", &bob_token, Some(json!({}))).await;
    assert_eq!(status, 200);
    assert_eq!(read["unread"], 0);
    assert_eq!(read["mentions"], 0);
    assert_eq!(read["last_read_message_id"].as_i64().unwrap(), m7_id);
    ws_wait_for(&mut bob_ws, "read.state all read", |v| {
        v["type"] == "read.state" && v["unread"]["last_read_message_id"].as_i64() == Some(m7_id) && v["unread"]["unread"] == 0
    })
    .await;

    // New message after reading → unread.update; deleting it removes it from the count again.
    let (status, m8) = send_message(&client, &base, &owner_token, "general", "after read", "t7-o-4", None).await;
    assert_eq!(status, 200);
    let m8_id = m8["id"].as_i64().unwrap();
    ws_wait_for(&mut bob_ws, "unread.update 1", |v| {
        v["type"] == "unread.update" && v["unread"]["channel_id"] == "general" && v["unread"]["unread"] == 1 && v["unread"]["mentions"] == 0
    })
    .await;
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/messages/{m8_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    ws_wait_for(&mut bob_ws, "unread.update after delete", |v| {
        v["type"] == "unread.update" && v["unread"]["channel_id"] == "general" && v["unread"]["unread"] == 0
    })
    .await;

    // Read pointer never moves backwards.
    let (status, read) = api(&client, "POST", &base, "/api/channels/general/read", &bob_token, Some(json!({ "message_id": m1_id }))).await;
    assert_eq!(status, 200);
    assert_eq!(read["last_read_message_id"].as_i64().unwrap(), m7_id, "stays at the last read message");
    assert_eq!(read["unread"], 0);

    // Inbox only lists channels with something unread.
    let (_, inbox) = api(&client, "GET", &base, "/api/inbox", &bob_token, None).await;
    assert!(inbox.as_array().unwrap().is_empty());

    // Activity in a hidden channel never reaches Bob over WebSocket.
    let (status, _) = send_message(&client, &base, &owner_token, &random_id, &format!("hidden ping <@{bob_id}>"), "t7-o-hidden", None).await;
    assert_eq!(status, 200);
    ws_assert_none(&mut bob_ws, 400, "hidden channel event", |v| {
        (v["type"] == "mention" && v["channel_id"] == random_id.as_str())
            || (v["type"] == "unread.update" && v["unread"]["channel_id"] == random_id.as_str())
            || (v["type"] == "message.new" && v["message"]["channel_id"] == random_id.as_str())
    })
    .await;

    // Non-viewers cannot mark a hidden channel as read either.
    let (status, _) = api(&client, "POST", &base, &format!("/api/channels/{random_id}/read"), &bob_token, Some(json!({}))).await;
    assert_eq!(status, 403);

    // Owner (who may view the hidden channel) still gets their own unread entry for it.
    let (_, owner_unread) = api(&client, "GET", &base, "/api/unread", &owner_token, None).await;
    assert!(owner_unread.as_array().unwrap().iter().any(|u| u["channel_id"] == random_id.as_str()));

    drop(bob_ws);
    handle.stop().await;
}

// ============================================================================
// Test 8: Role CRUD, built-in protection and rank/permission delegation limits
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn roles_management_and_delegation_limits() {
    let (handle, _dir) = start_test_server(6, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let (_carol_token, carol_id) =
        add_member(&client, &base, &owner_token, "carol", "Carol").await;

    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;

    // ------------------------------------------------------- built-in roles
    let (status, roles) = api(&client, "GET", &base, "/api/roles", &alice_token, None).await;
    assert_eq!(status, 200);
    let roles = roles.as_array().unwrap();
    assert_eq!(roles.len(), 4);
    let find = |id: &str| roles.iter().find(|r| r["id"] == id).unwrap().clone();
    let owner_role = find("owner");
    let admin_role = find("administrator");
    let mod_role = find("moderator");
    let member_role = find("member");
    for r in [&owner_role, &admin_role, &mod_role, &member_role] {
        assert_eq!(r["system"], true);
    }
    assert_eq!(owner_role["rank"], 100);
    assert_eq!(admin_role["rank"], 80);
    assert_eq!(mod_role["rank"], 60);
    assert_eq!(member_role["rank"], 0);
    let admin_globals: Vec<&str> = admin_role["global_permissions"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(admin_globals.contains(&"manage_roles"));
    assert!(admin_globals.contains(&"manage_invites"));
    assert!(admin_globals.contains(&"manage_members"));
    assert!(admin_globals.contains(&"ban_members"));
    assert!(admin_globals.contains(&"manage_channels"));
    assert!(!admin_globals.contains(&"manage_server"), "administrators must not manage the server itself");
    let mut mod_globals: Vec<String> = mod_role["global_permissions"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
    mod_globals.sort();
    assert_eq!(mod_globals, vec!["manage_members", "manage_messages", "pin_messages", "view_audit"]);
    assert_eq!(member_role["global_permissions"], json!([]));
    let member_channel: Vec<&str> = member_role["channel_permissions"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for p in ["view_channel", "send_messages", "edit_own_messages", "delete_own_messages", "add_reactions", "join_voice", "speak"] {
        assert!(member_channel.contains(&p), "member defaults must include {p}");
    }
    for p in ["delete_others_messages", "manage_messages", "pin_messages", "manage_channel", "manage_channel_members"] {
        assert!(!member_channel.contains(&p), "member defaults must not include {p}");
    }
    let mod_channel: Vec<&str> = mod_role["channel_permissions"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for p in ["delete_others_messages", "manage_messages", "pin_messages"] {
        assert!(mod_channel.contains(&p));
    }

    // Members cannot manage roles.
    let (status, _) = api(&client, "POST", &base, "/api/roles", &alice_token, Some(json!({ "name": "x", "rank": 10 }))).await;
    assert_eq!(status, 403);

    // -------------------------------------------------------- validation
    let bad_role_cases = [
        (json!({ "name": "x", "rank": 10, "global_permissions": ["not_a_permission"], "channel_permissions": [] }), 400, "unknown global permission"),
        (json!({ "name": "x", "rank": 10, "global_permissions": [], "channel_permissions": ["fly"] }), 400, "unknown channel permission"),
        (json!({ "name": "x", "rank": 91, "global_permissions": [], "channel_permissions": [] }), 403, "role rank must be between 0 and 90"),
        (json!({ "name": "x", "rank": -1, "global_permissions": [], "channel_permissions": [] }), 403, "role rank must be between 0 and 90"),
        (json!({ "name": "   ", "rank": 10, "global_permissions": [], "channel_permissions": [] }), 400, "role name must be 1-32 characters"),
        (json!({ "name": "x".repeat(33), "rank": 10, "global_permissions": [], "channel_permissions": [] }), 400, "role name must be 1-32 characters"),
    ];
    for (body, want_status, want_error) in bad_role_cases {
        let (status, err) = api(&client, "POST", &base, "/api/roles", &owner_token, Some(body.clone())).await;
        assert_eq!(status, want_status, "role {body} -> {err}");
        assert_eq!(err["error"], want_error, "role {body}");
    }

    // ------------------------------------------------------- custom role
    let (status, helper) = api(&client, "POST", &base, "/api/roles", &owner_token, Some(json!({
        "name": "helper",
        "color": "#22CC88",
        "rank": 20,
        "global_permissions": [],
        "channel_permissions": ["view_channel", "send_messages", "view_channel"]
    }))).await;
    assert_eq!(status, 200, "create role failed: {helper}");
    let helper_id = helper["id"].as_str().unwrap().to_string();
    assert_eq!(helper["name"], "helper");
    assert_eq!(helper["color"], "#22cc88");
    assert_eq!(helper["rank"], 20);
    assert_eq!(helper["system"], false);
    assert_eq!(helper["global_permissions"], json!([]));
    assert_eq!(helper["channel_permissions"], json!(["send_messages", "view_channel"]), "permissions are deduplicated and sorted");
    let evt = ws_wait_for(&mut owner_ws, "roles.update after create", |v| {
        v["type"] == "roles.update" && v["roles"].as_array().unwrap().iter().any(|r| r["id"] == helper_id.as_str() && r["name"] == "helper")
    })
    .await;
    assert_eq!(evt["roles"].as_array().unwrap().len(), 5);

    // Built-in roles can never be modified or deleted, not even by the owner.
    let (status, err) = api(&client, "PATCH", &base, "/api/roles/moderator", &owner_token, Some(json!({ "name": "mod2", "rank": 60 }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "built-in roles cannot be modified");
    let (status, err) = api(&client, "DELETE", &base, "/api/roles/member", &owner_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "built-in roles cannot be deleted");
    let (status, err) = api(&client, "PATCH", &base, "/api/roles/does-not-exist", &owner_token, Some(json!({ "name": "x", "rank": 1 }))).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "role not found");
    let (status, _) = api(&client, "DELETE", &base, "/api/roles/does-not-exist", &owner_token, None).await;
    assert_eq!(status, 404);

    // Update the custom role.
    let (status, updated) = api(&client, "PATCH", &base, &format!("/api/roles/{helper_id}"), &owner_token, Some(json!({
        "name": "helper2",
        "rank": 25,
        "global_permissions": [],
        "channel_permissions": ["view_channel", "send_messages", "add_reactions"]
    }))).await;
    assert_eq!(status, 200, "update role failed: {updated}");
    assert_eq!(updated["name"], "helper2");
    assert_eq!(updated["rank"], 25);
    assert_eq!(updated["color"], "#22cc88", "color is preserved when omitted");
    ws_wait_for(&mut owner_ws, "roles.update after edit", |v| {
        v["type"] == "roles.update" && v["roles"].as_array().unwrap().iter().any(|r| r["id"] == helper_id.as_str() && r["name"] == "helper2")
    })
    .await;

    // --------------------------------------------------------- assignment
    let (status, alice) = api(&client, "PATCH", &base, &format!("/api/users/{alice_id}/role"), &owner_token, Some(json!({ "role_id": helper_id }))).await;
    assert_eq!(status, 200, "assign role failed: {alice}");
    assert_eq!(alice["role"], helper_id.as_str());
    assert_eq!(alice["role_name"], "helper2");
    assert_eq!(alice["role_color"], "#22cc88");
    assert_eq!(alice["rank"], 25);
    let (_, me) = api(&client, "GET", &base, "/api/me", &alice_token, None).await;
    assert_eq!(me["permissions"]["global"], json!([]));
    assert_eq!(me["permissions"]["channel_defaults"], json!(["add_reactions", "send_messages", "view_channel"]));

    // Alice (rank 25, no manage_roles) cannot change roles.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &alice_token, Some(json!({ "role_id": "member" }))).await;
    assert_eq!(status, 403);
    // Owner cannot be modified or demoted; the owner role cannot be granted.
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/users/{owner_id}/role"), &owner_token, Some(json!({ "role_id": "member" }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "the owner's role cannot be changed");
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "owner" }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "the owner role cannot be assigned");
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "ghost" }))).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "role not found");
    let (status, _) = api(&client, "PATCH", &base, "/api/users/ghost/role", &owner_token, Some(json!({ "role_id": "member" }))).await;
    assert_eq!(status, 404);

    // ------------------------------------------------ administrator limits
    let (status, bob) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 200);
    assert_eq!(bob["role"], "administrator");
    assert_eq!(bob["rank"], 80);

    // Administrators cannot mint roles at/above their rank or grant manage_server.
    let (status, err) = api(&client, "POST", &base, "/api/roles", &bob_token, Some(json!({ "name": "peer", "rank": 80 }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot create or grant a role at or above your own rank");
    let (status, err) = api(&client, "POST", &base, "/api/roles", &bob_token, Some(json!({ "name": "sneaky", "rank": 50, "global_permissions": ["manage_server"] }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot grant a permission you do not have");
    // ...but a valid lower role is allowed.
    let (status, sidekick) = api(&client, "POST", &base, "/api/roles", &bob_token, Some(json!({ "name": "sidekick", "rank": 30, "global_permissions": ["view_audit", "pin_messages"] }))).await;
    assert_eq!(status, 200, "admin should be able to create a lower role: {sidekick}");
    let sidekick_id = sidekick["id"].as_str().unwrap().to_string();

    // Admins cannot edit a role into something above their authority.
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/roles/{helper_id}"), &bob_token, Some(json!({ "name": "helper2", "rank": 25, "global_permissions": ["manage_server"] }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot grant a permission you do not have");
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/roles/{helper_id}"), &bob_token, Some(json!({ "name": "helper2", "rank": 80 }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot create or grant a role at or above your own rank");

    // Admins can assign roles below their rank (moderator, custom) ...
    let (status, carol) = api(&client, "PATCH", &base, &format!("/api/users/{carol_id}/role"), &bob_token, Some(json!({ "role_id": "moderator" }))).await;
    assert_eq!(status, 200, "admin should be able to assign moderator: {carol}");
    assert_eq!(carol["role"], "moderator");
    let (status, carol) = api(&client, "PATCH", &base, &format!("/api/users/{carol_id}/role"), &bob_token, Some(json!({ "role_id": sidekick_id }))).await;
    assert_eq!(status, 200, "admin should be able to assign their own lower role: {carol}");
    assert_eq!(carol["role"], sidekick_id.as_str());
    // ...but not equal/higher roles, themselves, or the owner.
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/users/{carol_id}/role"), &bob_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot assign that role (it is at or above your rank, or grants permissions you do not have)");
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &bob_token, Some(json!({ "role_id": "member" }))).await;
    assert_eq!(status, 403, "an admin cannot change their own role");
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{owner_id}/role"), &bob_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 403);
    // Built-in roles stay protected from admins too.
    let (status, err) = api(&client, "PATCH", &base, "/api/roles/moderator", &bob_token, Some(json!({ "name": "m", "rank": 10 }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "built-in roles cannot be modified");

    // ------------------------------------- deletion resets members to member
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/roles/{helper_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
    let evt = ws_wait_for(&mut owner_ws, "roles.update after delete", |v| {
        v["type"] == "roles.update" && !v["roles"].as_array().unwrap().iter().any(|r| r["id"] == helper_id.as_str())
    })
    .await;
    assert_eq!(evt["roles"].as_array().unwrap().len(), 5, "built-ins + sidekick");
    let (_, me) = api(&client, "GET", &base, "/api/me", &alice_token, None).await;
    assert_eq!(me["user"]["role"], "member", "deleting a role falls members back to member");
    assert_eq!(me["user"]["rank"], 0);

    // Audit trail of role changes.
    let (status, audit) = api(&client, "GET", &base, "/api/moderation?limit=200", &owner_token, None).await;
    assert_eq!(status, 200);
    let actions: Vec<String> = audit.as_array().unwrap().iter().map(|e| e["action"].as_str().unwrap().to_string()).collect();
    for want in ["role.create", "role.update", "role.delete", "member.role"] {
        assert!(actions.iter().any(|a| a == want), "audit log must contain {want}: {:?}", actions);
    }
    // Moderation log requires view_audit (moderator and above).
    let (_, bob_audit) = api(&client, "GET", &base, "/api/moderation", &bob_token, None).await;
    assert!(bob_audit.as_array().unwrap().len() > 0);
    let (status, _) = api(&client, "GET", &base, "/api/moderation", &alice_token, None).await;
    assert_eq!(status, 403);

    drop(owner_ws);
    handle.stop().await;
}

// ============================================================================
// Test 9: Per-channel permission overrides (role/user allow-deny-inherit)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn channel_permission_overrides_and_channel_management() {
    let (handle, _dir) = start_test_server(6, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let (carol_token, carol_id) =
        add_member(&client, &base, &owner_token, "carol", "Carol").await;
    // Bob becomes an administrator so his global manage_channels can be checked.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 200);

    // Connect before creating the channel so the broadcast is observed live.
    let (mut alice_ws, _) = ws_hello(&base, &alice_token).await;

    // ---------------------------------------------------------- channel CRUD
    let (status, staff) = api(&client, "POST", &base, "/api/channels", &owner_token, Some(json!({ "name": "staff", "kind": "text", "topic": "internal" }))).await;
    assert_eq!(status, 200, "create channel failed: {staff}");
    let staff_id = staff["id"].as_str().unwrap().to_string();
    assert_eq!(staff["name"], "staff");
    assert_eq!(staff["topic"], "internal");
    assert_ne!(staff_id, "staff", "channel ids are opaque, not the name");

    ws_wait_for(&mut alice_ws, "channels.update with staff", |v| {
        v["type"] == "channels.update" && channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;

    let (status, _) = send_message(&client, &base, &owner_token, &staff_id, "classified staff memo", "t9-o-1", None).await;
    assert_eq!(status, 200);

    // Administrators can manage channels through the global permission.
    let (status, patched) = api(&client, "PATCH", &base, &format!("/api/channels/{staff_id}"), &bob_token, Some(json!({ "topic": "admin topic" }))).await;
    assert_eq!(status, 200, "admin channel update failed: {patched}");
    assert_eq!(patched["topic"], "admin topic");

    // Plain members cannot manage channels or their permissions.
    for (method, path, body) in [
        ("POST", "/api/channels".to_string(), Some(json!({ "name": "nope", "kind": "text" }))),
        ("PATCH", format!("/api/channels/{staff_id}"), Some(json!({ "topic": "hacked" }))),
        ("DELETE", format!("/api/channels/{staff_id}"), None),
        ("GET", format!("/api/channels/{staff_id}/permissions"), None),
        ("PUT", format!("/api/channels/{staff_id}/permissions"), Some(json!({ "entries": [] }))),
    ] {
        let (status, err) = api(&client, method, &base, &path, &alice_token, body).await;
        assert_eq!(status, 403, "{method} {path} must be forbidden for members: {err}");
    }

    // -------------------------------------------------------- matrix shape
    let (status, matrix) = api(&client, "GET", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(matrix["permissions"].as_array().unwrap().len(), 14);
    let entries = matrix["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 6 * 14, "3 non-owner roles + 3 non-owner users, 14 permissions each");
    assert!(!entries.iter().any(|e| e["target_type"] == "role" && e["target_id"] == "owner"));
    assert!(!entries.iter().any(|e| e["target_type"] == "user" && e["target_id"] == owner_id.as_str()));
    assert!(entries.iter().all(|e| e["allow"].is_null()));
    let role_entry = |m: &Value, role: &str, perm: &str| -> Value {
        m["entries"].as_array().unwrap().iter()
            .find(|e| e["target_type"] == "role" && e["target_id"] == role && e["permission"] == perm)
            .cloned().unwrap()["allow"].clone()
    };

    // ------------------------------------------- deny view → channel hidden
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false }
    ] }))).await;
    assert_eq!(status, 200);
    ws_wait_for(&mut alice_ws, "channels.update without staff", |v| {
        v["type"] == "channels.update" && !channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;

    let (_, chans) = api(&client, "GET", &base, "/api/channels", &alice_token, None).await;
    assert!(!channel_ids(&chans).contains(&staff_id));
    let (status, _) = api(&client, "GET", &base, &format!("/api/channels/{staff_id}/messages"), &alice_token, None).await;
    assert_eq!(status, 403);
    let (status, _) = send_message(&client, &base, &alice_token, &staff_id, "sneak", "t9-a-sneak", None).await;
    assert_eq!(status, 403, "a hidden channel cannot be posted to even if send_messages is inherited");
    let (status, _) = api(&client, "GET", &base, &format!("/api/channels/{staff_id}/pins"), &alice_token, None).await;
    assert_eq!(status, 403);
    let (status, _) = api(&client, "POST", &base, &format!("/api/channels/{staff_id}/read"), &alice_token, Some(json!({}))).await;
    assert_eq!(status, 403);
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=classified", &alice_token, None).await;
    assert!(hits.as_array().unwrap().is_empty(), "hidden channel content must not be searchable");
    ws_send(&mut alice_ws, json!({
        "type": "message.send", "channel_id": staff_id, "content": "ws sneak", "client_id": "t9-ws-0", "attachment_ids": []
    })).await;
    let err = ws_wait_for(&mut alice_ws, "ws hidden send error", |v| v["type"] == "message.error" && v["client_id"] == "t9-ws-0").await;
    assert_eq!(err["error"], "you do not have permission to send messages in this channel");

    // ------------------------------------ user allow overrides role deny
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "user", "target_id": alice_id, "permission": "view_channel", "allow": true }
    ] }))).await;
    assert_eq!(status, 200);
    ws_wait_for(&mut alice_ws, "channels.update with staff again", |v| {
        v["type"] == "channels.update" && channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;
    let (status, _) = send_message(&client, &base, &alice_token, &staff_id, "hello staff", "t9-a-1", None).await;
    assert_eq!(status, 200, "user allow beats the role deny so Alice can view and post");
    let (_, hits) = api(&client, "GET", &base, "/api/search?q=classified", &alice_token, None).await;
    assert_eq!(hits.as_array().unwrap().len(), 1);

    // -------------------------- role allow + user deny → user deny wins
    let (status, matrix) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": true },
        { "target_type": "user", "target_id": alice_id, "permission": "view_channel", "allow": false }
    ] }))).await;
    assert_eq!(status, 200);
    assert_eq!(role_entry(&matrix, "member", "view_channel"), true);
    let alice_view = matrix["entries"].as_array().unwrap().iter()
        .find(|e| e["target_type"] == "user" && e["target_id"] == alice_id && e["permission"] == "view_channel").unwrap();
    assert_eq!(alice_view["allow"], false);
    ws_wait_for(&mut alice_ws, "channels.update without staff (user deny)", |v| {
        v["type"] == "channels.update" && !channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;

    // Removing the user override (allow: null) falls back to the role allow.
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "user", "target_id": alice_id, "permission": "view_channel", "allow": null }
    ] }))).await;
    assert_eq!(status, 200);
    ws_wait_for(&mut alice_ws, "channels.update with staff (role allow)", |v| {
        v["type"] == "channels.update" && channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;

    // Removing the role override too falls back to the role default (member can view).
    let (status, matrix) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": null }
    ] }))).await;
    assert_eq!(status, 200);
    assert!(role_entry(&matrix, "member", "view_channel").is_null(), "allow null means inherit and removes the row");
    ws_wait_for(&mut alice_ws, "channels.update inherited", |v| {
        v["type"] == "channels.update"
            && channel_ids(&v["channels"]).contains(&staff_id)
            && v["channels"].as_array().unwrap().iter().any(|c| c["id"] == staff_id.as_str() && c["permissions"]["view_channel"] == true)
    })
    .await;

    // ------------------------------------------ send_messages override
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "user", "target_id": alice_id, "permission": "send_messages", "allow": false }
    ] }))).await;
    assert_eq!(status, 200);
    ws_wait_for(&mut alice_ws, "channels.update send denied", |v| {
        v["type"] == "channels.update" && v["channels"].as_array().unwrap().iter().any(|c| {
            c["id"] == staff_id.as_str() && c["permissions"]["send_messages"] == false
        })
    })
    .await;
    let (status, err) = send_message(&client, &base, &alice_token, &staff_id, "muted here", "t9-a-muted", None).await;
    assert_eq!(status, 403);
    assert!(err["error"].as_str().unwrap().contains("send_messages"), "unexpected error: {err}");
    let (status, _) = api(&client, "GET", &base, &format!("/api/channels/{staff_id}/messages"), &alice_token, None).await;
    assert_eq!(status, 200, "denying send must not hide history");
    ws_send(&mut alice_ws, json!({
        "type": "message.send", "channel_id": staff_id, "content": "ws muted", "client_id": "t9-ws-1", "attachment_ids": []
    })).await;
    let err = ws_wait_for(&mut alice_ws, "ws send denied", |v| v["type"] == "message.error" && v["client_id"] == "t9-ws-1").await;
    assert_eq!(err["error"], "you do not have permission to send messages in this channel");

    // -------------------------------- channel-scoped manager (Carol)
    // Carol gets a custom role above `member` so she outranks the role she edits.
    let (status, coord_role) = api(&client, "POST", &base, "/api/roles", &owner_token, Some(json!({
        "name": "coordinator",
        "rank": 10,
        "global_permissions": [],
        "channel_permissions": ["view_channel", "send_messages", "add_reactions", "edit_own_messages", "delete_own_messages", "join_voice", "speak"]
    }))).await;
    assert_eq!(status, 200, "create coordinator role failed: {coord_role}");
    let coord_id = coord_role["id"].as_str().unwrap().to_string();
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{carol_id}/role"), &owner_token, Some(json!({ "role_id": coord_id }))).await;
    assert_eq!(status, 200);

    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": [
        { "target_type": "user", "target_id": alice_id, "permission": "send_messages", "allow": null },
        { "target_type": "user", "target_id": carol_id, "permission": "manage_channel", "allow": true }
    ] }))).await;
    assert_eq!(status, 200);

    let (status, patched) = api(&client, "PATCH", &base, &format!("/api/channels/{staff_id}"), &carol_token, Some(json!({ "topic": "carol topic" }))).await;
    assert_eq!(status, 200, "channel-scoped manager can edit her channel: {patched}");
    assert_eq!(patched["topic"], "carol topic");
    let (status, _) = api(&client, "PATCH", &base, "/api/channels/general", &carol_token, Some(json!({ "topic": "not hers" }))).await;
    assert_eq!(status, 403, "channel-scoped manager cannot edit other channels");

    // She may only grant/deny permissions she herself has in the channel.
    let (status, err) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &carol_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "delete_others_messages", "allow": false }
    ] }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot grant or deny a permission you do not have");
    let (status, err) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &carol_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "administrator", "permission": "view_channel", "allow": false }
    ] }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot change permissions for a role at or above your own rank");
    let (status, err) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &carol_token, Some(json!({ "entries": [
        { "target_type": "user", "target_id": bob_id, "permission": "send_messages", "allow": false }
    ] }))).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot change permissions for a user at or above your own rank");

    // ...and she can deny a permission she has (send_messages) to the member role.
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &carol_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "send_messages", "allow": false }
    ] }))).await;
    assert_eq!(status, 200);
    let (status, _) = send_message(&client, &base, &alice_token, &staff_id, "still muted", "t9-a-muted2", None).await;
    assert_eq!(status, 403);
    let (status, _) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &carol_token, Some(json!({ "entries": [
        { "target_type": "role", "target_id": "member", "permission": "send_messages", "allow": null }
    ] }))).await;
    assert_eq!(status, 200);
    let (status, _) = send_message(&client, &base, &alice_token, &staff_id, "unmuted", "t9-a-unmuted", None).await;
    assert_eq!(status, 200);

    // ---------------------------------------------- override validation
    let mut too_many = Vec::new();
    for _ in 0..501 {
        too_many.push(json!({ "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": null }));
    }
    for (entries, want_status, want_error) in [
        (json!([{ "target_type": "role", "target_id": "member", "permission": "nope", "allow": true }]), 400, "unknown channel permission: nope"),
        (json!([{ "target_type": "group", "target_id": "member", "permission": "view_channel", "allow": true }]), 400, "invalid permission target type"),
        (json!([{ "target_type": "role", "target_id": "owner", "permission": "view_channel", "allow": false }]), 403, "the owner role cannot be overridden"),
        (json!([{ "target_type": "user", "target_id": owner_id, "permission": "view_channel", "allow": false }]), 403, "the owner's permissions cannot be overridden"),
        (json!([{ "target_type": "role", "target_id": "ghost", "permission": "view_channel", "allow": true }]), 400, "role not found"),
        (json!([{ "target_type": "user", "target_id": "ghost", "permission": "view_channel", "allow": true }]), 400, "user not found"),
        (json!(too_many), 400, "too many permission entries"),
    ] {
        let (status, err) = api(&client, "PUT", &base, &format!("/api/channels/{staff_id}/permissions"), &owner_token, Some(json!({ "entries": entries }))).await;
        assert_eq!(status, want_status, "entries -> {err}");
        assert_eq!(err["error"], want_error);
    }

    // ------------------------------------------- rename, topic, position
    let (status, renamed) = api(&client, "PATCH", &base, &format!("/api/channels/{staff_id}"), &owner_token, Some(json!({ "name": "staff-room", "topic": "internal" }))).await;
    assert_eq!(status, 200, "rename failed: {renamed}");
    assert_eq!(renamed["name"], "staff-room");
    assert_eq!(renamed["topic"], "internal");
    ws_wait_for(&mut alice_ws, "channels.update rename", |v| {
        v["type"] == "channels.update" && v["channels"].as_array().unwrap().iter().any(|c| c["id"] == staff_id.as_str() && c["name"] == "staff-room")
    })
    .await;
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/channels/{staff_id}"), &owner_token, Some(json!({ "name": "Bad Name!" }))).await;
    assert_eq!(status, 400);
    let (status, err) = api(&client, "PATCH", &base, &format!("/api/channels/{staff_id}"), &owner_token, Some(json!({ "position": 10001 }))).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "invalid channel position");

    // ------------------------------------------------ delete + guard rails
    let (status, temp) = api(&client, "POST", &base, "/api/channels", &owner_token, Some(json!({ "name": "temp-del", "kind": "text" }))).await;
    assert_eq!(status, 200);
    let temp_id = temp["id"].as_str().unwrap().to_string();
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/channels/{temp_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["ok"], true);
    let (_, chans) = api(&client, "GET", &base, "/api/channels", &owner_token, None).await;
    assert!(!channel_ids(&chans).contains(&temp_id));
    let (status, err) = api(&client, "GET", &base, &format!("/api/channels/{temp_id}/messages"), &owner_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "channel not found");

    // Delete all text channels except one; the last text channel is protected.
    for id in ["media", staff_id.as_str()] {
        let (status, res) = api(&client, "DELETE", &base, &format!("/api/channels/{id}"), &owner_token, None).await;
        assert_eq!(status, 200, "delete {id} failed: {res}");
    }
    ws_wait_for(&mut alice_ws, "channels.update staff deleted", |v| {
        v["type"] == "channels.update" && !channel_ids(&v["channels"]).contains(&staff_id)
    })
    .await;
    let (status, err) = api(&client, "DELETE", &base, "/api/channels/general", &owner_token, None).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "at least one text channel must remain");
    let (_, chans) = api(&client, "GET", &base, "/api/channels", &alice_token, None).await;
    let ids = channel_ids(&chans);
    assert!(ids.contains(&"general".to_string()));
    assert!(ids.contains(&"lounge".to_string()), "voice channels are untouched");
    assert_eq!(ids.len(), 2);

    // Audit log records the channel changes.
    let (_, audit) = api(&client, "GET", &base, "/api/moderation?limit=200", &owner_token, None).await;
    let actions: Vec<String> = audit.as_array().unwrap().iter().map(|e| e["action"].as_str().unwrap().to_string()).collect();
    for want in ["channel.create", "channel.update", "channel.delete", "channel.permissions"] {
        assert!(actions.iter().any(|a| a == want), "audit log must contain {want}: {:?}", actions);
    }

    drop(alice_ws);
    handle.stop().await;
}

// ============================================================================
// Test 10: Moderation (kick/ban/unban), session metadata and audit log
// ============================================================================

/// Waits for `auth.revoked` on a socket and asserts the server closes it afterwards.
async fn expect_ws_revoked_and_closed(ws: &mut Ws) {
    let evt = ws_wait_for(ws, "auth.revoked", |v| v["type"] == "auth.revoked").await;
    assert_eq!(evt["type"], "auth.revoked");
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match ws.next().await {
                Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => return true,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await;
    assert!(closed.unwrap_or(false), "server must close the websocket after auth.revoked");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn moderation_sessions_and_audit_log() {
    let (handle, _dir) = start_test_server(6, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let (carol_token, carol_id) =
        add_member(&client, &base, &owner_token, "carol", "Carol").await;
    let (dave_token, dave_id) =
        add_member(&client, &base, &owner_token, "dave", "Dave").await;

    // Bob moderates, Carol administrates.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "moderator" }))).await;
    assert_eq!(status, 200);
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{carol_id}/role"), &owner_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 200);

    // ------------------------------------------- session metadata + listing
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({
            "username": "alice",
            "password": "password-123",
            "client": { "clientName": "Siow Web", "clientVersion": "9.9.9", "platform": "web" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let second_login = json_body(res).await;
    let alice_token2 = second_login["token"].as_str().unwrap().to_string();
    assert_ne!(alice_token2, alice_token, "each login creates a distinct session token");

    let (status, sessions) = api(&client, "GET", &base, "/api/sessions", &alice_token, None).await;
    assert_eq!(status, 200);
    let sessions = sessions.as_array().unwrap();
    assert_eq!(sessions.len(), 2, "members only see their own sessions: {sessions:?}");
    assert!(sessions.iter().all(|s| s["user_id"] == alice_id.as_str() && s["username"] == "alice"));
    assert_eq!(sessions.iter().filter(|s| s["current"] == true).count(), 1);
    assert_eq!(sessions.iter().filter(|s| s["current"] == false).count(), 1);
    let web = sessions.iter().find(|s| s["client_name"] == "Siow Web").expect("client metadata is stored");
    assert_eq!(web["client_version"], "9.9.9");
    assert_eq!(web["platform"], "web");
    let native = sessions.iter().find(|s| s["client_name"] != "Siow Web").unwrap();
    assert_eq!(native["client_name"], "Siow desktop");
    assert_eq!(native["platform"], std::env::consts::OS);
    assert!(native["created_at"].as_i64().unwrap() > 0);
    assert!(native["expires_at"].as_i64().unwrap() > native["created_at"].as_i64().unwrap());
    assert!(web["id"].as_str().unwrap().len() >= 16);
    // Session listings never leak bearer tokens or token hashes.
    let sessions_text = Value::Array(sessions.clone()).to_string();
    assert!(!sessions_text.contains(&alice_token));
    assert!(!sessions_text.contains(&alice_token2));
    let alice_current = sessions.iter().find(|s| s["current"] == true).unwrap();
    assert!(alice_current["online"].is_boolean());

    // The owner/admin (manage_sessions) sees every user's sessions.
    let (status, all_sessions) = api(&client, "GET", &base, "/api/sessions", &owner_token, None).await;
    assert_eq!(status, 200);
    let all_sessions = all_sessions.as_array().unwrap();
    assert_eq!(all_sessions.len(), 6, "owner + alice x2 + bob + carol + dave");
    for username in ["owner", "alice", "bob", "carol", "dave"] {
        assert!(all_sessions.iter().any(|s| s["username"] == username), "missing {username}");
    }
    let owner_row = all_sessions.iter().find(|s| s["username"] == "owner").unwrap();
    assert_eq!(owner_row["id"].as_str().unwrap().is_empty(), false);

    // ------------------------------------------------------- WebSocket set-up
    let (mut alice_ws1, _) = ws_hello(&base, &alice_token).await;
    let (mut alice_ws2, _) = ws_hello(&base, &alice_token2).await;
    let (mut dave_ws, _) = ws_hello(&base, &dave_token).await;

    // ------------------------------------------- authorization guard rails
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{bob_id}/kick"), &alice_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to do that (manage_members)");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{bob_id}/ban"), &alice_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to do that (ban_members)");
    // Moderators can kick but cannot ban.
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{dave_id}/ban"), &bob_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to do that (ban_members)");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{carol_id}/kick"), &bob_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot kick a member with an equal or higher role");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{owner_id}/kick"), &bob_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "the owner cannot be kicked");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{owner_id}/kick"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "the owner cannot be kicked");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{owner_id}/ban"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "the owner cannot be banned");
    // Self-moderation is refused by the equal-rank rule (the owner by the owner rule).
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{carol_id}/kick"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot kick a member with an equal or higher role");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{carol_id}/ban"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot ban a member with an equal or higher role");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{carol_id}/ban"), &bob_token, None).await;
    assert_eq!(status, 403, "moderator cannot ban even a higher-ranked member: {err}");
    // Admins cannot ban or kick each other at equal rank.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 200);
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{bob_id}/ban"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot ban a member with an equal or higher role");
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{bob_id}/kick"), &carol_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you cannot kick a member with an equal or higher role");
    // Back to moderator so the kick below exercises the moderator permission set.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{bob_id}/role"), &owner_token, Some(json!({ "role_id": "moderator" }))).await;
    assert_eq!(status, 200);
    let (status, _) = api(&client, "POST", &base, "/api/users/ghost/kick", &owner_token, None).await;
    assert_eq!(status, 404);
    let (status, err) = api(&client, "POST", &base, &format!("/api/users/{alice_id}/kick"), &owner_token, Some(json!({ "reason": "x".repeat(301) }))).await;
    assert_eq!(status, 400);
    assert_eq!(err["error"], "reason is too long (max 300 characters)");
    let (status, _) = api(&client, "GET", &base, "/api/me", &alice_token, None).await;
    assert_eq!(status, 200, "failed moderation attempts must not invalidate sessions");

    // ------------------------------------------------------------- kick flow
    let (status, res) = api(&client, "POST", &base, &format!("/api/users/{alice_id}/kick"), &bob_token, Some(json!({ "reason": "  spamming  " }))).await;
    assert_eq!(status, 200, "moderator kick failed: {res}");
    assert_eq!(res["ok"], true);

    // Every socket bound to the kicked user's sessions is revoked and closed.
    expect_ws_revoked_and_closed(&mut alice_ws1).await;
    expect_ws_revoked_and_closed(&mut alice_ws2).await;
    for token in [&alice_token, &alice_token2] {
        let (status, _) = api(&client, "GET", &base, "/api/me", token, None).await;
        assert_eq!(status, 401, "kicked user's tokens must stop working");
        let url = format!("{}/ws?token={}", base.replace("http://", "ws://"), token);
        assert!(connect_async(url).await.is_err(), "kicked user's tokens must not open a websocket");
    }
    // Login is refused with a clear, non-enumerating message.
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "alice", "password": "password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let body = json_body(res).await;
    assert_eq!(body["error"], "this account was removed from the server. Ask the owner for an invitation to rejoin.");
    // Kicked users are flagged as removed in the member list.
    let (_, users) = api(&client, "GET", &base, "/api/users", &owner_token, None).await;
    let kicked_row = users.as_array().unwrap().iter().find(|u| u["id"] == alice_id.as_str()).expect("row kept for audit");
    assert_eq!(kicked_row["kicked"], true);
    assert_eq!(kicked_row["banned"], false);
    assert_eq!(kicked_row["online"], false);

    // Rejoining with a fresh invite restores the same account with a member role.
    let invite = create_invite(&client, &base, &owner_token).await;
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": invite,
            "username": "alice",
            "display_name": "Alice Reborn",
            "password": "new-password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let rejoined = json_body(res).await;
    assert_eq!(rejoined["user"]["id"], alice_id.as_str(), "the account is restored, not duplicated");
    assert_eq!(rejoined["user"]["display_name"], "Alice Reborn");
    assert_eq!(rejoined["user"]["kicked"], false);
    assert_eq!(rejoined["user"]["role"], "member");
    assert_eq!(rejoined["user"]["rank"], 0);
    let alice_token3 = rejoined["token"].as_str().unwrap().to_string();
    for token in [&alice_token, &alice_token2] {
        let (status, _) = api(&client, "GET", &base, "/api/me", token, None).await;
        assert_eq!(status, 401, "old tokens stay revoked after rejoining");
    }
    let (status, me) = api(&client, "GET", &base, "/api/me", &alice_token3, None).await;
    assert_eq!(status, 200);
    assert_eq!(me["user"]["username"], "alice");

    // -------------------------------------------------------------- ban flow
    let (status, res) = api(&client, "POST", &base, &format!("/api/users/{dave_id}/ban"), &carol_token, Some(json!({ "reason": "abuse" }))).await;
    assert_eq!(status, 200, "admin ban failed: {res}");
    assert_eq!(res["ok"], true);
    expect_ws_revoked_and_closed(&mut dave_ws).await;
    let (status, _) = api(&client, "GET", &base, "/api/me", &dave_token, None).await;
    assert_eq!(status, 401);
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "dave", "password": "password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let body = json_body(res).await;
    assert_eq!(body["error"], "this account has been banned from the server (reason: abuse)");
    // A banned account cannot re-register even with a valid invite.
    let fresh_invite = create_invite(&client, &base, &owner_token).await;
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": fresh_invite,
            "username": "dave",
            "display_name": "Dave Again",
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let body = json_body(res).await;
    assert_eq!(body["error"], "this account is banned from the server");
    // The invite was not consumed by the rejected registration.
    let (_, invites) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    let inv = invites.as_array().unwrap().iter().find(|i| i["code"] == fresh_invite.as_str()).expect("invite still active");
    assert_eq!(inv["uses"], 0);
    // Banned member's sessions are gone and the account is flagged as banned.
    let (_, all_sessions) = api(&client, "GET", &base, "/api/sessions", &owner_token, None).await;
    assert!(!all_sessions.as_array().unwrap().iter().any(|s| s["user_id"] == dave_id.as_str()));
    let (_, users) = api(&client, "GET", &base, "/api/users", &owner_token, None).await;
    let banned_row = users.as_array().unwrap().iter().find(|u| u["id"] == dave_id.as_str()).unwrap();
    assert_eq!(banned_row["banned"], true);
    assert_eq!(banned_row["online"], false);

    // Only users with ban_members can unban.
    let (status, _) = api(&client, "POST", &base, &format!("/api/users/{dave_id}/unban"), &alice_token3, None).await;
    assert_eq!(status, 403);
    let (status, res) = api(&client, "POST", &base, &format!("/api/users/{dave_id}/unban"), &owner_token, None).await;
    assert_eq!(status, 200, "unban failed: {res}");
    assert_eq!(res["ok"], true);
    let (status, _) = api(&client, "POST", &base, &format!("/api/users/{dave_id}/unban"), &owner_token, None).await;
    assert_eq!(status, 200, "unbanning an already active user is idempotent");
    let (status, _) = api(&client, "POST", &base, "/api/users/ghost/unban", &owner_token, None).await;
    assert_eq!(status, 404, "unknown users cannot be unbanned");
    // Dave can log in again after being unbanned.
    let dave_again = login(&client, &base, "dave", "password-123").await;
    assert_eq!(dave_again["user"]["id"], dave_id.as_str());
    assert_eq!(dave_again["user"]["banned"], false);
    let dave_token2 = dave_again["token"].as_str().unwrap().to_string();
    let (status, _) = api(&client, "GET", &base, "/api/me", &dave_token2, None).await;
    assert_eq!(status, 200);
    let (_, users) = api(&client, "GET", &base, "/api/users", &owner_token, None).await;
    let unbanned_row = users.as_array().unwrap().iter().find(|u| u["id"] == dave_id.as_str()).unwrap();
    assert_eq!(unbanned_row["banned"], false);
    assert_eq!(unbanned_row["kicked"], false);

    // ------------------------------------------------------------- audit log
    let (status, audit) = api(&client, "GET", &base, "/api/moderation?limit=200", &bob_token, None).await;
    assert_eq!(status, 200, "moderator can read the audit log: {audit}");
    let entries = audit.as_array().unwrap();
    let kick = entries
        .iter()
        .find(|e| e["action"] == "member.kick" && e["target_id"] == alice_id.as_str())
        .expect("kick is audited");
    assert_eq!(kick["actor_id"], bob_id.as_str());
    assert_eq!(kick["actor_name"], "Bob");
    assert_eq!(kick["target_name"], "Alice");
    assert_eq!(kick["reason"], "spamming", "reasons are trimmed");
    assert!(kick["created_at"].is_string());
    let ban = entries
        .iter()
        .find(|e| e["action"] == "member.ban" && e["target_id"] == dave_id.as_str())
        .expect("ban is audited");
    assert_eq!(ban["actor_id"], carol_id.as_str());
    assert_eq!(ban["reason"], "abuse");
    let unban = entries
        .iter()
        .find(|e| e["action"] == "member.unban" && e["target_id"] == dave_id.as_str())
        .expect("unban is audited");
    assert_eq!(unban["actor_id"], owner_id.as_str());
    assert!(entries.iter().filter(|e| e["action"] == "member.role").count() >= 4);
    // Newest first.
    let ids: Vec<i64> = entries.iter().map(|e| e["id"].as_i64().unwrap()).collect();
    let mut sorted = ids.clone();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    assert_eq!(ids, sorted, "audit entries are newest first");
    // Plain members never see the audit log.
    let (status, err) = api(&client, "GET", &base, "/api/moderation", &alice_token3, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to do that (view_audit)");

    handle.stop().await;
}

// ============================================================================
// Test 11: Invite lifecycle (single-use, multi-use, unlimited, revoke) and
//          session revocation with real-time `auth.revoked`
// ============================================================================

async fn register_status(
    client: &reqwest::Client,
    base: &str,
    invite: &str,
    username: &str,
) -> (reqwest::StatusCode, Value) {
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": invite,
            "username": username,
            "display_name": username.to_uppercase(),
            "password": "password-123",
        }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invites_lifecycle_and_session_revocation() {
    let (handle, _dir) = start_test_server(10, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();

    // ---------------------------------------------------- creation validation
    for (body, want_error) in [
        (json!({ "expires_in_secs": 59 }), "expiry must be between 1 minute and 90 days"),
        (json!({ "expires_in_secs": 90 * 24 * 3600 + 1 }), "expiry must be between 1 minute and 90 days"),
        (json!({ "max_uses": 10001 }), "max_uses must be between 0 (unlimited) and 10000"),
        (json!({ "max_uses": -1 }), "max_uses must be between 0 (unlimited) and 10000"),
        (json!({ "note": "n".repeat(81) }), "note is too long (max 80 characters)"),
    ] {
        let (status, err) = create_invite_body(&client, &base, &owner_token, body.clone()).await;
        assert_eq!(status, 400, "invite {body} -> {err}");
        assert_eq!(err["error"], want_error, "invite {body}");
    }

    // Default body-less creation → single-use, no expiry.
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let invite_a = json_body(res).await;
    let code_a = invite_a["code"].as_str().unwrap().to_string();
    assert_eq!(code_a.len(), 8);
    assert!(code_a.chars().all(|c| c.is_ascii_alphanumeric()), "unexpected invite code {code_a}");
    assert_eq!(invite_a["max_uses"], 1, "invites default to single use");
    assert_eq!(invite_a["uses"], 0);
    assert!(invite_a["expires_at"].is_null());
    assert!(invite_a["revoked_at"].is_null());
    assert_eq!(invite_a["state"], "active");
    assert_eq!(invite_a["created_by_name"], "Owner");

    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let (status, invite_b) = create_invite_body(&client, &base, &owner_token, json!({
        "expires_in_secs": 3600, "max_uses": 2, "note": "  team wave  "
    })).await;
    assert_eq!(status, 200, "create multi-use invite failed: {invite_b}");
    let code_b = invite_b["code"].as_str().unwrap().to_string();
    assert_eq!(invite_b["max_uses"], 2);
    assert_eq!(invite_b["uses"], 0);
    assert_eq!(invite_b["state"], "active");
    let expires_at = invite_b["expires_at"].as_i64().unwrap();
    assert!((expires_at - now - 3600).abs() <= 15, "expires_at should be ~1h from now: {expires_at} vs {now}");

    let (status, invite_c) = create_invite_body(&client, &base, &owner_token, json!({ "max_uses": 0 })).await;
    assert_eq!(status, 200, "create unlimited invite failed: {invite_c}");
    let code_c = invite_c["code"].as_str().unwrap().to_string();
    assert!(invite_c["max_uses"].is_null(), "max_uses 0 means unlimited");
    assert_eq!(invite_c["state"], "active");

    let (status, invite_d) = create_invite_body(&client, &base, &owner_token, json!({ "note": "revoke me" })).await;
    assert_eq!(status, 200);
    let code_d = invite_d["code"].as_str().unwrap().to_string();

    // ---------------------------------------------------- single-use invite
    let u1 = register(&client, &base, &code_a, "user1", "User One").await;
    let u1_token = u1["token"].as_str().unwrap().to_string();
    let u1_id = u1["user"]["id"].as_str().unwrap().to_string();
    let (status, err) = register_status(&client, &base, &code_a, "user2").await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "invalid or already used invitation code");

    // ------------------------------------------------------ two-use invite
    let u2 = register(&client, &base, &code_b, "user2", "User Two").await;
    let u2_token = u2["token"].as_str().unwrap().to_string();
    let _u2_id = u2["user"]["id"].as_str().unwrap().to_string();
    let (_, listing) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    let b_active = listing.as_array().unwrap().iter().find(|i| i["code"] == code_b.as_str()).expect("still active after 1 use");
    assert_eq!(b_active["uses"], 1);
    assert_eq!(b_active["state"], "active");
    let _ = &u2_token;

    let u3 = register(&client, &base, &code_b, "user3", "User Three").await;
    let u3_token = u3["token"].as_str().unwrap().to_string();
    let u3_id = u3["user"]["id"].as_str().unwrap().to_string();

    // ------------------------------------------------------- unlimited invite
    let u4 = register(&client, &base, &code_c, "user4", "User Four").await;
    let u4_token = u4["token"].as_str().unwrap().to_string();
    let u4_id = u4["user"]["id"].as_str().unwrap().to_string();
    let u5 = register(&client, &base, &code_c, "user5", "User Five").await;
    let _u5_token = u5["token"].as_str().unwrap().to_string();

    // --------------------------------------------------------- revoke invite
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/invites/{}", code_d.to_lowercase()), &owner_token, None).await;
    assert_eq!(status, 200, "revoke failed: {res}");
    assert_eq!(res["ok"], true);
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/invites/{code_d}"), &owner_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "invite not found or already revoked");
    let (status, err) = register_status(&client, &base, &code_d, "user6").await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "invalid or already used invitation code");

    // ----------------------------------------------------------- listing
    let (status, active) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    assert_eq!(status, 200);
    let active_codes: Vec<&str> = active.as_array().unwrap().iter().map(|i| i["code"].as_str().unwrap()).collect();
    assert!(!active_codes.contains(&code_a.as_str()), "exhausted invites leave the active list");
    assert!(!active_codes.contains(&code_b.as_str()));
    assert!(!active_codes.contains(&code_d.as_str()), "revoked invites leave the active list");
    assert!(active_codes.contains(&code_c.as_str()));
    assert!(active.as_array().unwrap().iter().all(|i| i["state"] == "active"));

    let (status, all) = api(&client, "GET", &base, "/api/invites?all=true", &owner_token, None).await;
    assert_eq!(status, 200);
    let find = |code: &str| all.as_array().unwrap().iter().find(|i| i["code"] == code).unwrap().clone();
    assert_eq!(find(&code_a)["state"], "exhausted");
    assert_eq!(find(&code_a)["uses"], 1);
    assert_eq!(find(&code_b)["state"], "exhausted");
    assert_eq!(find(&code_b)["uses"], 2);
    assert_eq!(find(&code_c)["state"], "active");
    assert_eq!(find(&code_c)["uses"], 2);
    let revoked = find(&code_d);
    assert_eq!(revoked["state"], "revoked");
    assert!(revoked["revoked_at"].is_string());
    assert_eq!(revoked["uses"], 0);

    // Members cannot list or create invitations.
    let (status, err) = api(&client, "GET", &base, "/api/invites", &u1_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "owner only");
    let (status, _) = create_invite_body(&client, &base, &u1_token, json!({})).await;
    assert_eq!(status, 403);

    // ------------------------------------------------- session revocation
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({
            "username": "user1",
            "password": "password-123",
            "client": { "clientName": "Siow Mobile", "clientVersion": "1.0", "platform": "android" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let login2 = json_body(res).await;
    let u1_token2 = login2["token"].as_str().unwrap().to_string();
    let (mut u1_ws2, _) = ws_hello(&base, &u1_token2).await;

    let (status, sessions) = api(&client, "GET", &base, "/api/sessions", &u1_token, None).await;
    assert_eq!(status, 200);
    let sessions = sessions.as_array().unwrap();
    assert_eq!(sessions.len(), 2);
    assert!(sessions.iter().all(|s| s["user_id"] == u1_id.as_str()));
    let mobile = sessions.iter().find(|s| s["client_name"] == "Siow Mobile").expect("mobile session listed").clone();
    let mobile_id = mobile["id"].as_str().unwrap().to_string();
    let desktop = sessions.iter().find(|s| s["client_name"] != "Siow Mobile").unwrap().clone();
    let desktop_id = desktop["id"].as_str().unwrap().to_string();
    assert_eq!(desktop["current"], true, "the session used for the request is marked current");
    assert_eq!(mobile["current"], false);
    assert_ne!(mobile_id, desktop_id);

    // Members cannot revoke somebody else's sessions, not even the owner's.
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/sessions/{mobile_id}"), &u2_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "you do not have permission to revoke other users' sessions");
    let (status, _) = api(&client, "DELETE", &base, &format!("/api/sessions/{desktop_id}"), &u2_token, None).await;
    assert_eq!(status, 403);

    // u1 revokes their own mobile session: sockets are told and closed immediately.
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/sessions/{mobile_id}"), &u1_token, None).await;
    assert_eq!(status, 200, "self revoke failed: {res}");
    assert_eq!(res["ok"], true);
    expect_ws_revoked_and_closed(&mut u1_ws2).await;
    let (status, _) = api(&client, "GET", &base, "/api/me", &u1_token2, None).await;
    assert_eq!(status, 401, "revoked session token stops working");
    let (status, _) = api(&client, "GET", &base, "/api/me", &u1_token, None).await;
    assert_eq!(status, 200, "other sessions of the same user stay valid");
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/sessions/{mobile_id}"), &u1_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "session not found");

    // Promote u3 to administrator (manage_sessions) to check delegation rules.
    let (status, _) = api(&client, "PATCH", &base, &format!("/api/users/{u3_id}/role"), &owner_token, Some(json!({ "role_id": "administrator" }))).await;
    assert_eq!(status, 200);
    let (status, all_sessions) = api(&client, "GET", &base, "/api/sessions", &u3_token, None).await;
    assert_eq!(status, 200);
    let all_sessions = all_sessions.as_array().unwrap();
    assert!(all_sessions.iter().any(|s| s["username"] == "owner"));
    assert!(all_sessions.iter().any(|s| s["user_id"] == u4_id.as_str()));
    let owner_session_id = all_sessions.iter().find(|s| s["user_id"] == owner_id.as_str()).unwrap()["id"].as_str().unwrap().to_string();
    let u4_session_id = all_sessions.iter().find(|s| s["user_id"] == u4_id.as_str()).unwrap()["id"].as_str().unwrap().to_string();

    // Administrators cannot touch the owner's sessions, but can revoke lower-ranked members'.
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/sessions/{owner_session_id}"), &u3_token, None).await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "only the owner can revoke the owner's sessions");
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/sessions/{u4_session_id}"), &u3_token, None).await;
    assert_eq!(status, 200, "admin revoke failed: {res}");
    let (status, _) = api(&client, "GET", &base, "/api/me", &u4_token, None).await;
    assert_eq!(status, 401);
    let (status, _) = api(&client, "DELETE", &base, "/api/sessions/does-not-exist", &owner_token, None).await;
    assert_eq!(status, 404);

    // Owner revokes u1's remaining desktop session; it is audited.
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/sessions/{desktop_id}"), &owner_token, None).await;
    assert_eq!(status, 200, "owner revoke failed: {res}");
    let (status, _) = api(&client, "GET", &base, "/api/me", &u1_token, None).await;
    assert_eq!(status, 401);
    let (status, audit) = api(&client, "GET", &base, "/api/moderation?limit=200", &owner_token, None).await;
    assert_eq!(status, 200);
    let entries = audit.as_array().unwrap();
    let revoke_entries: Vec<&Value> = entries.iter().filter(|e| e["action"] == "session.revoke").collect();
    assert!(revoke_entries.len() >= 2, "admin + owner revocations are audited: {revoke_entries:?}");
    assert!(revoke_entries.iter().any(|e| e["target_id"] == u4_id.as_str() && e["actor_id"] == u3_id.as_str()));
    let own_revoke = revoke_entries.iter().find(|e| e["target_id"] == u1_id.as_str() && e["actor_id"] == owner_id.as_str()).expect("owner revocation audited");
    assert!(own_revoke["details"].as_str().unwrap().contains(&format!("session={desktop_id}")));
    assert!(own_revoke["details"].as_str().unwrap().contains("client=Siow desktop"));
    // Self-revocation is not an administrative action and is not logged.
    assert!(!revoke_entries.iter().any(|e| e["target_id"] == u1_id.as_str() && e["actor_id"] == u1_id.as_str()));
    // Invite lifecycle is audited too.
    let actions: Vec<&str> = entries.iter().map(|e| e["action"].as_str().unwrap()).collect();
    assert!(actions.contains(&"invite.create"));
    assert!(actions.contains(&"invite.revoke"));

    handle.stop().await;
}

// ============================================================================
// Test 12: Storage report, explicit file deletion, orphan cleanup and safety
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn storage_report_safe_delete_and_orphan_cleanup() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let files_dir = std::path::PathBuf::from(&handle.info.files_dir);
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;

    // -------------------------------------------------------------- fixtures
    let report_bytes = vec![b'a'; 100];
    let (status, f1) = upload(&client, &base, &alice_token, "report.txt", &report_bytes).await;
    assert_eq!(status, 200, "upload f1 failed: {f1}");
    let f1_id = f1["id"].as_str().unwrap().to_string();

    let orphan_bytes = vec![b'b'; 2048];
    let (status, f2) = upload(&client, &base, &owner_token, "orphan-note.bin", &orphan_bytes).await;
    assert_eq!(status, 200, "upload f2 failed: {f2}");
    let f2_id = f2["id"].as_str().unwrap().to_string();

    let png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4];
    let (status, f3) = upload(&client, &base, &owner_token, "keep.png", &png).await;
    assert_eq!(status, 200, "upload f3 failed: {f3}");
    let f3_id = f3["id"].as_str().unwrap().to_string();

    // Attach f1 to an Alice message and f3 to an owner message in `general`.
    let res = client
        .post(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .json(&json!({ "content": "see attached", "client_id": "t12-a-1", "attachment_ids": [f1_id] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let m1 = json_body(res).await;
    assert_eq!(m1["attachments"][0]["id"], f1_id.as_str());
    let m1_id = m1["id"].as_i64().unwrap();

    let res = client
        .post(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&owner_token)
        .json(&json!({ "content": "keeper image", "client_id": "t12-o-1", "attachment_ids": [f3_id] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Untracked files on disk: two stray files plus a nested directory that must be ignored.
    let stray_a = vec![b'x'; 50];
    let stray_b = "یادداشت.txt".as_bytes(); // non-ASCII UTF-8 name
    assert_eq!(stray_a.len(), 50);
    assert_eq!(stray_b.len(), 18);
    std::fs::write(files_dir.join("loose.dat"), &stray_a).unwrap();
    std::fs::write(files_dir.join("یادداشت.txt"), stray_b).unwrap();
    std::fs::create_dir_all(files_dir.join("nested")).unwrap();
    std::fs::write(files_dir.join("nested").join("inner.bin"), b"nested files are not orphans").unwrap();

    // ------------------------------------------------------------ permissions
    for (method, path) in [
        ("GET", "/api/storage".to_string()),
        ("DELETE", format!("/api/storage/files/{f3_id}")),
        ("DELETE", "/api/storage/orphans".to_string()),
    ] {
        let (status, err) = api(&client, method, &base, &path, &alice_token, None).await;
        assert_eq!(status, 403, "{method} {path} must be forbidden for members: {err}");
        assert_eq!(err["error"], "you do not have permission to do that (manage_storage)");
    }
    assert!(files_dir.join("nested").join("inner.bin").exists());

    // ------------------------------------------------------------- full report
    let (status, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(status, 200, "storage report failed: {report}");
    let expected_total = (report_bytes.len() + orphan_bytes.len() + png.len()) as i64;
    assert_eq!(report["total_bytes"], expected_total);
    assert_eq!(report["attachment_bytes"], expected_total);
    assert_eq!(report["file_count"], 3);
    assert!(report["disk_total_bytes"].is_null());
    assert!(report["disk_free_bytes"].is_null());
    assert_eq!(report["files_dir"], handle.info.files_dir.as_str());
    assert_eq!(report["orphan_count"], 2);
    assert_eq!(report["orphan_bytes"], (stray_a.len() + stray_b.len()) as i64);

    let files = report["files"].as_array().unwrap();
    let file_ids: Vec<&str> = files.iter().map(|f| f["id"].as_str().unwrap()).collect();
    assert_eq!(file_ids, vec![f2_id.as_str(), f1_id.as_str(), f3_id.as_str()], "sorted by size descending");
    let largest: Vec<&str> = report["largest"].as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap()).collect();
    assert_eq!(largest, file_ids);

    let file2 = &files[0];
    assert_eq!(file2["filename"], "orphan-note.bin");
    assert_eq!(file2["size"], 2048);
    assert_eq!(file2["orphan"], true);
    assert!(file2["message_id"].is_null());
    assert!(file2["channel_id"].is_null());
    assert!(file2["channel_name"].is_null());
    assert_eq!(file2["exists_on_disk"], true);
    assert_eq!(file2["uploader"]["id"], owner_id.as_str());
    assert_eq!(file2["mime"], "application/octet-stream");

    let file1 = &files[1];
    assert_eq!(file1["filename"], "report.txt");
    assert_eq!(file1["size"], 100);
    assert_eq!(file1["orphan"], false);
    assert_eq!(file1["message_id"].as_i64().unwrap(), m1_id);
    assert_eq!(file1["channel_id"], "general");
    assert_eq!(file1["channel_name"], "general");
    assert_eq!(file1["exists_on_disk"], true);
    assert_eq!(file1["uploader"]["id"], alice_id.as_str());

    let file3 = &files[2];
    assert_eq!(file3["filename"], "keep.png");
    assert_eq!(file3["mime"], "image/png");
    assert_eq!(file3["orphan"], false);
    assert_eq!(file3["exists_on_disk"], true);

    let by_user = report["by_user"].as_array().unwrap();
    assert_eq!(by_user.len(), 2);
    assert_eq!(by_user[0]["user"]["id"], owner_id.as_str(), "sorted by bytes descending");
    assert_eq!(by_user[0]["bytes"], 2048 + png.len() as i64);
    assert_eq!(by_user[0]["count"], 2);
    assert_eq!(by_user[1]["user"]["id"], alice_id.as_str());
    assert_eq!(by_user[1]["bytes"], 100);
    assert_eq!(by_user[1]["count"], 1);

    let by_channel = report["by_channel"].as_array().unwrap();
    assert_eq!(by_channel.len(), 2);
    let unattached = by_channel.iter().find(|c| c["channel_id"].is_null()).expect("unattached bucket");
    assert_eq!(unattached["bytes"], 2048);
    assert_eq!(unattached["count"], 1);
    assert!(unattached["channel_name"].is_null());
    let general_bucket = by_channel.iter().find(|c| c["channel_id"] == "general").expect("general bucket");
    assert_eq!(general_bucket["channel_name"], "general");
    assert_eq!(general_bucket["bytes"], 100 + png.len() as i64);
    assert_eq!(general_bucket["count"], 2);

    let trends = report["trends"].as_array().unwrap();
    assert_eq!(trends.len(), 1);
    assert_eq!(trends[0]["bytes"], expected_total);
    assert_eq!(trends[0]["count"], 3);
    let period = trends[0]["period"].as_str().unwrap();
    assert_eq!(period.len(), 7, "period is YYYY-MM: {period}");
    assert_eq!(&period[4..5], "-");

    let orphans = report["orphans"].as_array().unwrap();
    let mut orphan_names: Vec<&str> = orphans.iter().map(|o| o["name"].as_str().unwrap()).collect();
    orphan_names.sort();
    let mut expected_names = vec!["loose.dat", "یادداشت.txt"];
    expected_names.sort();
    assert_eq!(orphan_names, expected_names, "only top-level untracked files are reported: {orphans:?}");
    let loose = orphans.iter().find(|o| o["name"] == "loose.dat").unwrap();
    assert_eq!(loose["size"], 50);
    let note = orphans.iter().find(|o| o["name"] == "یادداشت.txt").unwrap();
    assert_eq!(note["size"], stray_b.len() as i64);

    // ----------------------------------------------- explicit file deletion
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/storage/files/{f1_id}"), &owner_token, None).await;
    assert_eq!(status, 200, "delete file failed: {res}");
    assert_eq!(res["ok"], true);
    assert_eq!(res["freed_bytes"], 100);
    // Record and file are both gone; the message keeps existing without the attachment.
    let res = client.get(format!("{base}/api/files/{f1_id}?token={alice_token}")).send().await.unwrap();
    assert_eq!(res.status(), 404, "deleted attachment must no longer be downloadable");
    let (status, err) = api(&client, "DELETE", &base, &format!("/api/storage/files/{f1_id}"), &owner_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "file not found");
    let (status, err) = api(&client, "DELETE", &base, "/api/storage/files/ghost", &owner_token, None).await;
    assert_eq!(status, 404);
    assert_eq!(err["error"], "file not found");
    let history: Vec<Value> = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let m1_after = history.iter().find(|m| m["id"] == m1_id).unwrap();
    assert!(m1_after["attachments"].as_array().unwrap().is_empty(), "attachment reference is cleaned up");
    assert_eq!(m1_after["content"], "see attached");

    let (_, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(report["file_count"], 2);
    assert_eq!(report["total_bytes"], (2048 + png.len()) as i64);
    assert_eq!(report["orphan_count"], 2, "disk orphans are untouched by attachment deletion");

    // Deleting the unattached (orphan) upload frees its space and record too.
    let (status, res) = api(&client, "DELETE", &base, &format!("/api/storage/files/{f2_id}"), &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["freed_bytes"], 2048);
    let (_, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(report["file_count"], 1);
    assert_eq!(report["total_bytes"], png.len() as i64);

    // ---------------------------------------------------- orphan disk cleanup
    let (status, res) = api(&client, "DELETE", &base, "/api/storage/orphans", &owner_token, None).await;
    assert_eq!(status, 200, "orphan cleanup failed: {res}");
    assert_eq!(res["ok"], true);
    assert_eq!(res["removed"], 2);
    assert_eq!(res["freed_bytes"], (stray_a.len() + stray_b.len()) as i64);
    assert!(!files_dir.join("loose.dat").exists());
    assert!(!files_dir.join("یادداشت.txt").exists());
    assert!(files_dir.join("nested").join("inner.bin").exists(), "directories are never touched by cleanup");
    let (status, res) = api(&client, "DELETE", &base, "/api/storage/orphans", &owner_token, None).await;
    assert_eq!(status, 200);
    assert_eq!(res["removed"], 0);
    assert_eq!(res["freed_bytes"], 0);

    // Final state: only the attached, tracked file remains and stays downloadable.
    let (_, report) = api(&client, "GET", &base, "/api/storage", &owner_token, None).await;
    assert_eq!(report["file_count"], 1);
    assert_eq!(report["total_bytes"], png.len() as i64);
    assert_eq!(report["orphan_count"], 0);
    assert_eq!(report["orphan_bytes"], 0);
    assert_eq!(report["files"][0]["id"], f3_id.as_str());
    assert_eq!(report["files"][0]["exists_on_disk"], true);
    let res = client
        .get(format!("{base}/api/files/{f3_id}?token={owner_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "untouched attachment must still download");
    assert_eq!(res.bytes().await.unwrap().as_ref(), png.as_slice());

    // ------------------------------------------------------------- audit trail
    let (status, audit) = api(&client, "GET", &base, "/api/moderation?limit=100", &owner_token, None).await;
    assert_eq!(status, 200);
    let entries = audit.as_array().unwrap();
    let deletes: Vec<&Value> = entries.iter().filter(|e| e["action"] == "storage.delete").collect();
    assert_eq!(deletes.len(), 2);
    assert!(deletes.iter().any(|e| e["target_id"] == alice_id.as_str() && e["details"].as_str().unwrap().contains(&format!("attachment={f1_id}"))));
    assert!(deletes.iter().any(|e| e["details"].as_str().unwrap().contains(&format!("attachment={f2_id}"))));
    let cleanup = entries
        .iter()
        .find(|e| e["action"] == "storage.cleanup" && e["details"].as_str().unwrap_or("").contains("removed=2"))
        .expect("the cleanup that removed two files is audited");
    assert!(cleanup["details"].as_str().unwrap().contains("bytes=68"));
    let cleanup_count = entries.iter().filter(|e| e["action"] == "storage.cleanup").count();
    assert_eq!(cleanup_count, 2, "each cleanup call is audited");

    handle.stop().await;
}

// ============================================================================
// Test 12: Voice activity events (viewer scoping, reconnect, bot suppression)
// ============================================================================

async fn ws_wait_for_within<F: Fn(&Value) -> bool>(
    ws: &mut Ws,
    wait: Duration,
    what: &str,
    pred: F,
) -> Value {
    let deadline = tokio::time::Instant::now() + wait;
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

fn check_voice_activity(
    evt: &Value,
    action: &str,
    user_id: &str,
    username: &str,
    display_name: &str,
    channel_id: &str,
    track: &mut (u64, HashSet<String>),
) {
    assert_eq!(evt["type"], "voice.activity", "not a voice.activity event: {evt}");
    assert_eq!(evt["action"], action, "unexpected voice action: {evt}");
    assert_eq!(evt["channel_id"], channel_id, "unexpected voice channel: {evt}");
    assert_eq!(evt["user"]["id"], user_id, "unexpected voice user: {evt}");
    assert_eq!(evt["user"]["username"], username, "unexpected voice username: {evt}");
    assert_eq!(evt["user"]["display_name"], display_name, "unexpected voice display name: {evt}");
    let id = evt["id"].as_str().expect("voice.activity id");
    assert_eq!(id.len(), 36, "voice.activity id must be a UUID: {id}");
    assert!(track.1.insert(id.to_string()), "duplicate voice.activity id: {id}");
    let seq = evt["seq"].as_u64().expect("voice.activity seq");
    assert!(
        seq > track.0,
        "voice.activity seq must be strictly monotonic: {seq} after {}",
        track.0
    );
    track.0 = seq;
    let at = evt["at"].as_u64().expect("voice.activity at");
    assert!(at > 1_600_000_000_000, "voice.activity at must be epoch ms: {at}");
}

#[allow(clippy::too_many_arguments)]
async fn expect_voice_activity(
    ws: &mut Ws,
    what: &str,
    action: &str,
    user_id: &str,
    username: &str,
    display_name: &str,
    channel_id: &str,
    track: &mut (u64, HashSet<String>),
) -> Value {
    let evt = ws_wait_for(ws, what, |v| v["type"] == "voice.activity").await;
    check_voice_activity(&evt, action, user_id, username, display_name, channel_id, track);
    evt
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn voice_activity_events_scoping_reconnect_and_disconnect() {
    let (handle, _dir) = start_test_server(5, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, _bob_id) =
        add_member(&client, &base, &owner_token, "bob", "Bob").await;

    // A private voice room: hidden from the member role, explicitly allowed for Alice.
    let (status, secret) = api(
        &client,
        "POST",
        &base,
        "/api/channels",
        &owner_token,
        Some(json!({ "name": "secret-voice", "kind": "voice" })),
    )
    .await;
    assert_eq!(status, 200, "create voice channel failed: {secret}");
    let secret_id = secret["id"].as_str().unwrap().to_string();
    let (status, res) = api(
        &client,
        "PUT",
        &base,
        &format!("/api/channels/{secret_id}/permissions"),
        &owner_token,
        Some(json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false },
            { "target_type": "role", "target_id": "member", "permission": "join_voice", "allow": false },
            { "target_type": "user", "target_id": alice_id, "permission": "view_channel", "allow": true },
            { "target_type": "user", "target_id": alice_id, "permission": "join_voice", "allow": true }
        ] })),
    )
    .await;
    assert_eq!(status, 200, "set voice channel permissions failed: {res}");

    let (mut owner_ws, owner_hello) = ws_hello(&base, &owner_token).await;
    let (mut alice_ws, alice_hello) = ws_hello(&base, &alice_token).await;
    let (mut bob_ws, bob_hello) = ws_hello(&base, &bob_token).await;
    assert!(channel_ids(&owner_hello["channels"]).contains(&secret_id));
    assert!(channel_ids(&alice_hello["channels"]).contains(&secret_id));
    assert!(!channel_ids(&bob_hello["channels"]).contains(&secret_id));
    assert!(bob_hello["voice"]["channel_id"].is_null());

    let mut owner_track = (0u64, HashSet::new());
    let mut alice_track = (0u64, HashSet::new());

    // ------------------------------------------- owner joins the private room
    ws_send(&mut owner_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    expect_voice_room(&mut owner_ws, "owner room (owner)", |r| {
        r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 1
    })
    .await;
    expect_voice_room(&mut alice_ws, "owner room (alice)", |r| {
        r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 1
    })
    .await;
    // Bob cannot view the private channel, so he only receives an empty snapshot.
    let bob_room = expect_voice_room(&mut bob_ws, "owner room (bob redacted)", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    assert!(
        !bob_room.to_string().contains(&secret_id),
        "private channel id leaked to Bob: {bob_room}"
    );

    expect_voice_activity(
        &mut owner_ws, "owner joined activity (owner)", "joined", &owner_id, "owner", "Owner",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner joined activity (alice)", "joined", &owner_id, "owner", "Owner",
        &secret_id, &mut alice_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 350, "private join leaked to Bob", |v| v["type"] == "voice.activity")
        .await;

    // -------------------------------------------- Alice joins the same room
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice joined room", |r| {
            r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 2
        })
        .await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after alice joins", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut owner_ws, "alice joined activity (owner)", "joined", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "alice joined activity (alice)", "joined", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 300, "private join leaked to Bob (alice)", |v| v["type"] == "voice.activity")
        .await;

    // ------------------------------------------------------- screen sharing
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice sharing room", |r| r["sharer_user_id"] == alice_id.as_str()).await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after share", |r| r["sharer_user_id"].is_null()).await;
    expect_voice_activity(
        &mut owner_ws, "share_started activity (owner)", "share_started", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "share_started activity (alice)", "share_started", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 300, "private share leaked to Bob", |v| v["type"] == "voice.activity").await;

    // Re-asserting the same sharing state re-broadcasts voice.room but does NOT emit another activity event.
    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice sharing again room", |r| r["sharer_user_id"] == alice_id.as_str()).await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after duplicate share", |r| {
        r["channel_id"].is_null() && r["sharer_user_id"].is_null()
    })
    .await;
    ws_assert_none(&mut owner_ws, 300, "duplicate share_started activity", |v| v["type"] == "voice.activity").await;
    ws_assert_none(&mut alice_ws, 100, "duplicate share_started activity (alice)", |v| v["type"] == "voice.activity").await;

    ws_send(&mut alice_ws, json!({ "type": "voice.share", "sharing": false })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice stopped sharing room", |r| r["sharer_user_id"].is_null()).await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after stop share", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut owner_ws, "share_stopped activity (owner)", "share_stopped", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "share_stopped activity (alice)", "share_stopped", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;

    // Idempotent join re-broadcasts the snapshot without emitting a second join event.
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice idempotent join room", |r| r["members"].as_array().unwrap().len() == 2).await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after idempotent join", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    ws_assert_none(&mut owner_ws, 300, "idempotent join activity", |v| v["type"] == "voice.activity").await;
    ws_assert_none(&mut alice_ws, 100, "idempotent join activity (alice)", |v| v["type"] == "voice.activity").await;

    // -------------------------- explicit leave while sharing: share_stopped then left
    ws_send(&mut owner_ws, json!({ "type": "voice.share", "sharing": true })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "owner sharing room", |r| r["sharer_user_id"] == owner_id.as_str()).await;
    }
    expect_voice_room(&mut bob_ws, "bob redacted room after owner share", |r| {
        r["channel_id"].is_null() && r["sharer_user_id"].is_null()
    })
    .await;
    expect_voice_activity(
        &mut owner_ws, "owner share_started activity (owner)", "share_started", &owner_id, "owner", "Owner",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner share_started activity (alice)", "share_started", &owner_id, "owner", "Owner",
        &secret_id, &mut alice_track,
    )
    .await;

    ws_send(&mut owner_ws, json!({ "type": "voice.leave" })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "owner left room", |r| {
            r["channel_id"] == secret_id.as_str()
                && r["members"].as_array().unwrap().len() == 1
                && r["members"][0]["user"]["id"] == alice_id.as_str()
                && r["sharer_user_id"].is_null()
        })
        .await;
    }
    expect_voice_activity(
        &mut owner_ws, "owner share_stopped before left (owner)", "share_stopped", &owner_id, "owner", "Owner",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner share_stopped before left (alice)", "share_stopped", &owner_id, "owner", "Owner",
        &secret_id, &mut alice_track,
    )
    .await;
    expect_voice_activity(
        &mut owner_ws, "owner left activity (owner)", "left", &owner_id, "owner", "Owner",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner left activity (alice)", "left", &owner_id, "owner", "Owner",
        &secret_id, &mut alice_track,
    )
    .await;
    expect_voice_room(&mut bob_ws, "bob redacted room after owner leaves", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    ws_assert_none(&mut bob_ws, 300, "private leave leaked to Bob", |v| v["type"] == "voice.activity").await;

    // ------------------------------- unexpected disconnect and reconnect
    alice_ws.close(None).await.unwrap();
    drop(alice_ws);
    expect_voice_room(&mut owner_ws, "room empty after alice disconnect", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut owner_ws, "alice disconnected activity", "disconnected", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_room(&mut bob_ws, "bob redacted room after disconnect", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    ws_assert_none(&mut bob_ws, 300, "private disconnect leaked to Bob", |v| v["type"] == "voice.activity").await;

    let (mut alice_ws, alice_hello2) = ws_hello(&base, &alice_token).await;
    assert!(alice_hello2["voice"]["channel_id"].is_null(), "disconnected user is no longer in voice");
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    expect_voice_room(&mut owner_ws, "alice reconnect room (owner)", |r| {
        r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 1
    })
    .await;
    expect_voice_room(&mut alice_ws, "alice reconnect room (alice)", |r| {
        r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 1
    })
    .await;
    expect_voice_room(&mut bob_ws, "bob redacted room after reconnect", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut owner_ws, "alice reconnected activity (owner)", "reconnected", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "alice reconnected activity (alice)", "reconnected", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 300, "private reconnect leaked to Bob", |v| v["type"] == "voice.activity").await;

    // Idempotent join after reconnect does not emit a second activity event.
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    expect_voice_room(&mut alice_ws, "second idempotent join room", |r| {
        r["members"].as_array().unwrap().len() == 1
    })
    .await;
    expect_voice_room(&mut owner_ws, "second idempotent join room (owner)", |r| {
        r["channel_id"] == secret_id.as_str() && r["members"].as_array().unwrap().len() == 1
    })
    .await;
    expect_voice_room(&mut bob_ws, "bob redacted room after second idempotent join", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    ws_assert_none(&mut alice_ws, 200, "idempotent join after reconnect activity", |v| {
        v["type"] == "voice.activity"
    })
    .await;

    // The reconnect marker was consumed: an explicit leave followed by a join is a normal join.
    ws_send(&mut alice_ws, json!({ "type": "voice.leave" })).await;
    expect_voice_room(&mut alice_ws, "alice explicit leave room", |r| r["channel_id"].is_null()).await;
    expect_voice_room(&mut owner_ws, "alice explicit leave room (owner)", |r| r["channel_id"].is_null()).await;
    expect_voice_room(&mut bob_ws, "bob redacted room after explicit leave", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut alice_ws, "alice explicit left activity (alice)", "left", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;
    expect_voice_activity(
        &mut owner_ws, "alice explicit left activity (owner)", "left", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 200, "private explicit leave leaked to Bob", |v| v["type"] == "voice.activity").await;

    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": secret_id })).await;
    expect_voice_room(&mut alice_ws, "alice post-leave join room", |r| {
        r["channel_id"] == secret_id.as_str()
    })
    .await;
    expect_voice_room(&mut owner_ws, "alice post-leave join room (owner)", |r| {
        r["channel_id"] == secret_id.as_str()
    })
    .await;
    expect_voice_room(&mut bob_ws, "bob redacted room after post-leave join", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    expect_voice_activity(
        &mut alice_ws, "alice post-leave joined activity (alice)", "joined", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;
    expect_voice_activity(
        &mut owner_ws, "alice post-leave joined activity (owner)", "joined", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    ws_assert_none(&mut bob_ws, 300, "private activity leaked to Bob (final)", |v| v["type"] == "voice.activity").await;

    // ------------------------------------ Music Bot join/leave stays silent
    ws_send(&mut alice_ws, json!({ "type": "voice.leave" })).await;
    expect_voice_room(&mut owner_ws, "room empty before bot test (owner)", |r| r["channel_id"].is_null()).await;
    expect_voice_room(&mut alice_ws, "room empty before bot test (alice)", |r| r["channel_id"].is_null()).await;
    expect_voice_room(&mut bob_ws, "room empty before bot test (bob)", |r| r["channel_id"].is_null()).await;
    expect_voice_activity(
        &mut owner_ws, "alice left before bot test (owner)", "left", &alice_id, "alice", "Alice",
        &secret_id, &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "alice left before bot test (alice)", "left", &alice_id, "alice", "Alice",
        &secret_id, &mut alice_track,
    )
    .await;

    ws_send(&mut owner_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "owner joined lounge", |r| {
            r["channel_id"] == "lounge" && r["members"].as_array().unwrap().len() == 1
        })
        .await;
    }
    expect_voice_activity(
        &mut owner_ws, "owner joined lounge (owner)", "joined", &owner_id, "owner", "Owner",
        "lounge", &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner joined lounge (alice)", "joined", &owner_id, "owner", "Owner",
        "lounge", &mut alice_track,
    )
    .await;
    let bob_evt = ws_wait_for(&mut bob_ws, "owner joined lounge (bob)", |v| v["type"] == "voice.activity").await;
    assert_eq!(bob_evt["action"], "joined");
    assert_eq!(bob_evt["channel_id"], "lounge");
    assert_eq!(bob_evt["user"]["id"], owner_id.as_str());

    // The server-hosted Music Bot is a synthetic voice participant: it joins by
    // inserting into the voice state and broadcasting a snapshot, never through
    // the human activity path.
    let bot = siow_lib::server::models::music_bot_user();
    {
        let mut voice = handle.state.voice.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(voice.channel_id.as_deref(), Some("lounge"));
        voice.members.insert(
            bot.id.clone(),
            siow_lib::server::VoiceMemberState { user: bot.clone(), muted: false, deafened: false },
        );
    }
    handle.state.broadcast_voice();
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "bot joined lounge room", |r| {
            r["channel_id"] == "lounge" && r["members"].as_array().unwrap().len() == 2
        })
        .await;
        ws_assert_none(ws, 350, "bot join activity", |v| {
            v["type"] == "voice.activity" && v["user"]["id"] == "siow-music-bot"
        })
        .await;
    }
    assert!(!handle.state.voice_leave(&bot.id), "the bot cannot leave through the human leave path");
    ws_assert_none(&mut owner_ws, 200, "bot leave activity", |v| v["type"] == "voice.activity").await;

    // The last human leaving also removes the bot without a bot activity event.
    ws_send(&mut owner_ws, json!({ "type": "voice.leave" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        expect_voice_room(ws, "lounge empty after owner leaves", |r| {
            r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
        })
        .await;
    }
    expect_voice_activity(
        &mut owner_ws, "owner left lounge (owner)", "left", &owner_id, "owner", "Owner",
        "lounge", &mut owner_track,
    )
    .await;
    expect_voice_activity(
        &mut alice_ws, "owner left lounge (alice)", "left", &owner_id, "owner", "Owner",
        "lounge", &mut alice_track,
    )
    .await;
    ws_assert_none(&mut owner_ws, 250, "bot should not emit activity on room release", |v| {
        v["type"] == "voice.activity"
    })
    .await;
    ws_assert_none(&mut alice_ws, 100, "bot should not emit activity on room release (alice)", |v| {
        v["type"] == "voice.activity"
    })
    .await;

    let _ = (alice_ws, owner_ws, bob_ws);
    handle.stop().await;
}

// ============================================================================
// Test 13: Typing indicators (auth, scoping, expiry, disconnect, rate limit)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn typing_indicators_permissions_expiry_and_rate_limit() {
    let (handle, _dir) = start_test_server(6, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let owner_id = handle.info.owner.as_ref().unwrap().id.clone();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, bob_id) =
        add_member(&client, &base, &owner_token, "bob", "Bob").await;
    let (carol_token, carol_id) =
        add_member(&client, &base, &owner_token, "carol", "Carol").await;

    // Private text channel: hidden from the member role, explicitly allowed for Alice.
    let (status, private) = api(
        &client,
        "POST",
        &base,
        "/api/channels",
        &owner_token,
        Some(json!({ "name": "staff", "kind": "text" })),
    )
    .await;
    assert_eq!(status, 200, "create channel failed: {private}");
    let private_id = private["id"].as_str().unwrap().to_string();
    let (status, res) = api(
        &client,
        "PUT",
        &base,
        &format!("/api/channels/{private_id}/permissions"),
        &owner_token,
        Some(json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false },
            { "target_type": "role", "target_id": "member", "permission": "send_messages", "allow": false },
            { "target_type": "user", "target_id": alice_id, "permission": "view_channel", "allow": true },
            { "target_type": "user", "target_id": alice_id, "permission": "send_messages", "allow": true }
        ] })),
    )
    .await;
    assert_eq!(status, 200, "set private channel permissions failed: {res}");

    // Read-only channel: visible to everyone, but plain members cannot send.
    let (status, ro) = api(
        &client,
        "POST",
        &base,
        "/api/channels",
        &owner_token,
        Some(json!({ "name": "announcements", "kind": "text" })),
    )
    .await;
    assert_eq!(status, 200, "create ro channel failed: {ro}");
    let ro_id = ro["id"].as_str().unwrap().to_string();
    let (status, res) = api(
        &client,
        "PUT",
        &base,
        &format!("/api/channels/{ro_id}/permissions"),
        &owner_token,
        Some(json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "send_messages", "allow": false }
        ] })),
    )
    .await;
    assert_eq!(status, 200, "set ro channel permissions failed: {res}");

    let (mut owner_ws, owner_hello) = ws_hello(&base, &owner_token).await;
    let (mut alice_ws, alice_hello) = ws_hello(&base, &alice_token).await;
    let (mut bob_ws, bob_hello) = ws_hello(&base, &bob_token).await;

    // ---------------------------------------- hello.mentionable authorization
    let str_ids = |v: &Value| -> Vec<String> {
        v.as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default()
    };
    let owner_general = str_ids(&owner_hello["mentionable"]["general"]);
    assert!(
        owner_general.contains(&alice_id)
            && owner_general.contains(&bob_id)
            && owner_general.contains(&carol_id)
    );
    assert!(!owner_general.contains(&owner_id), "self is never a mention candidate");
    assert!(
        !owner_general.iter().any(|id| id == "siow-music-bot"),
        "the music bot is never mentionable"
    );
    let owner_private = str_ids(&owner_hello["mentionable"][&private_id]);
    assert_eq!(
        owner_private,
        vec![alice_id.clone()],
        "only users who can view the private channel are mentionable"
    );
    let owner_ro = str_ids(&owner_hello["mentionable"][&ro_id]);
    assert_eq!(owner_ro.len(), 3, "read-only viewers can still be mentioned by someone allowed to send");

    let alice_general = str_ids(&alice_hello["mentionable"]["general"]);
    assert!(
        alice_general.contains(&owner_id)
            && alice_general.contains(&bob_id)
            && alice_general.contains(&carol_id)
    );
    assert!(!alice_general.contains(&alice_id), "self is excluded from Alice's own mentionable list");
    let alice_private = str_ids(&alice_hello["mentionable"][&private_id]);
    assert_eq!(alice_private, vec![owner_id.clone()]);
    assert!(channel_ids(&alice_hello["channels"]).contains(&private_id));

    assert!(!channel_ids(&bob_hello["channels"]).contains(&private_id));
    assert!(
        bob_hello["mentionable"].get(&private_id).is_none(),
        "hidden channels are not listed for Bob"
    );
    let bob_general = str_ids(&bob_hello["mentionable"]["general"]);
    assert!(bob_general.contains(&owner_id) && bob_general.contains(&alice_id));
    assert!(!bob_general.contains(&bob_id));

    // Predicate for an exact ordered typing user list in one channel.
    let typing_evt = |v: &Value, cid: &str, users: &[&str]| -> bool {
        if v["type"] != "typing.update" || v["channel_id"] != cid {
            return false;
        }
        let got: Vec<&str> = v["users"]
            .as_array()
            .map(|a| a.iter().map(|u| u["id"].as_str().unwrap_or("")).collect())
            .unwrap_or_default();
        got == users
    };

    // ------------------- identity is session-derived and spoofing fields are ignored
    ws_send(
        &mut owner_ws,
        json!({
            "type": "typing.start",
            "channel_id": "general",
            "user_id": alice_id,
            "id": alice_id,
            "username": "alice",
            "display_name": "Fake Alice",
            "user": { "id": alice_id, "username": "alice", "display_name": "Fake Alice", "avatar_color": "#000000" }
        }),
    )
    .await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        let evt = ws_wait_for(ws, "owner typing in general", |v| {
            typing_evt(v, "general", &[owner_id.as_str()])
        })
        .await;
        assert_eq!(evt["users"][0]["username"], "owner");
        assert_eq!(evt["users"][0]["display_name"], "Owner");
        assert_ne!(evt["users"][0]["id"], alice_id);
    }

    // Repeating typing.start inside the refresh window does not re-broadcast.
    ws_send(&mut owner_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
    ws_assert_none(&mut owner_ws, 300, "typing refresh throttle", |v| {
        v["type"] == "typing.update" && v["channel_id"] == "general"
    })
    .await;
    ws_assert_none(&mut alice_ws, 100, "typing refresh throttle (alice)", |v| {
        v["type"] == "typing.update" && v["channel_id"] == "general"
    })
    .await;

    // A second user starts typing: both are listed, ordered by display name.
    ws_send(&mut alice_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        let evt = ws_wait_for(ws, "alice and owner typing", |v| {
            typing_evt(v, "general", &[alice_id.as_str(), owner_id.as_str()])
        })
        .await;
        assert_eq!(evt["users"][0]["display_name"], "Alice");
        assert_eq!(evt["users"][1]["display_name"], "Owner");
    }

    // Alice stops typing immediately: only Owner remains in the list.
    ws_send(&mut alice_ws, json!({ "type": "typing.stop" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for(ws, "alice stopped typing", |v| {
            typing_evt(v, "general", &[owner_id.as_str()])
        })
        .await;
    }

    // ------------------------------------------- unauthorized starts are ignored
    // Bob cannot view the private channel, cannot send in the read-only channel,
    // and cannot type in voice channels or unknown channels.
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": private_id })).await;
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": ro_id })).await;
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": "lounge" })).await;
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": "does-not-exist" })).await;
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": "" })).await;
    ws_assert_none(&mut bob_ws, 350, "unauthorized typing error/leak (bob)", |v| {
        v["type"] == "typing.update" || v["type"] == "error"
    })
    .await;
    ws_assert_none(&mut owner_ws, 50, "unauthorized typing leak (owner)", |v| v["type"] == "typing.update").await;
    ws_assert_none(&mut alice_ws, 50, "unauthorized typing leak (alice)", |v| v["type"] == "typing.update").await;

    // Missing/non-string channel_id is also ignored silently.
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": 123 })).await;
    ws_assert_none(&mut owner_ws, 250, "malformed typing leak", |v| v["type"] == "typing.update").await;

    // ------------------- switching channels clears the previous channel lease
    // Owner can type in the read-only channel (owner bypasses overrides). Moving
    // from "general" to the opaque ro id broadcasts the new list and the empty
    // old list. Channel ids are sorted, and every UUID sorts before "general",
    // so viewer-scoped updates arrive in the order ro then general.
    ws_send(&mut owner_ws, json!({ "type": "typing.start", "channel_id": ro_id })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = ws_wait_for(ws, "owner typing moved to ro", |v| {
            typing_evt(v, &ro_id, &[owner_id.as_str()])
        })
        .await;
        assert_eq!(evt["users"][0]["id"], owner_id.as_str());
    }
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for(ws, "owner removed from general after switch", |v| {
            typing_evt(v, "general", &[])
        })
        .await;
    }
    // Bob cannot start typing in ro even though the ro broadcasts reach him.
    ws_send(&mut bob_ws, json!({ "type": "typing.start", "channel_id": ro_id })).await;
    ws_assert_none(&mut owner_ws, 300, "muted member typing in ro", |v| {
        v["type"] == "typing.update" && v["channel_id"] == ro_id && v["users"].as_array().unwrap().len() != 1
    })
    .await;

    ws_send(&mut owner_ws, json!({ "type": "typing.stop", "channel_id": "general" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for(ws, "owner stopped typing in ro", |v| typing_evt(v, &ro_id, &[])).await;
    }

    // -------------------------- private-channel typing is viewer-scoped
    ws_send(&mut owner_ws, json!({ "type": "typing.start", "channel_id": private_id })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = ws_wait_for(ws, "owner typing in private", |v| {
            typing_evt(v, &private_id, &[owner_id.as_str()])
        })
        .await;
        assert_eq!(evt["users"][0]["id"], owner_id.as_str());
    }
    ws_assert_none(&mut bob_ws, 350, "private typing leaked to Bob", |v| {
        v["type"] == "typing.update" && v["channel_id"] == private_id
    })
    .await;

    // typing.stop clears the owner's entries; the private stop never leaks to Bob.
    ws_send(&mut owner_ws, json!({ "type": "typing.stop", "channel_id": "general" })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        ws_wait_for(ws, "private typing cleared", |v| typing_evt(v, &private_id, &[])).await;
    }
    ws_assert_none(&mut bob_ws, 300, "private stop leaked to Bob", |v| v["type"] == "typing.update").await;

    // ------------------------------------------ lease expiry (~5 seconds)
    let started = tokio::time::Instant::now();
    ws_send(&mut alice_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for(ws, "alice typing before expiry", |v| {
            typing_evt(v, "general", &[alice_id.as_str()])
        })
        .await;
    }
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for_within(
            ws,
            Duration::from_secs(9),
            "typing lease expiry broadcast",
            |v| typing_evt(v, "general", &[]),
        )
        .await;
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(4500),
        "typing lease expired too early: {elapsed:?}"
    );
    assert!(
        elapsed <= Duration::from_secs(9),
        "typing lease took too long to expire: {elapsed:?}"
    );

    // ------------------------------- last-connection disconnect clears typing
    ws_send(&mut alice_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
    for ws in [&mut owner_ws, &mut alice_ws, &mut bob_ws] {
        ws_wait_for(ws, "alice typing before disconnect", |v| {
            typing_evt(v, "general", &[alice_id.as_str()])
        })
        .await;
    }
    alice_ws.close(None).await.unwrap();
    drop(alice_ws);
    for ws in [&mut owner_ws, &mut bob_ws] {
        ws_wait_for(ws, "alice typing cleared on disconnect", |v| {
            typing_evt(v, "general", &[])
        })
        .await;
    }

    // --------------------------------------------------------- rate limiting
    // A fresh connection has a fresh 20-messages-per-10s bucket. Each
    // start/stop pair broadcasts twice; the 21st typing message is dropped.
    let (mut carol_ws, _) = ws_hello(&base, &carol_token).await;
    for cycle in 0..10 {
        ws_send(&mut carol_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
        ws_wait_for(&mut owner_ws, &format!("rate-limit cycle {cycle} start"), |v| {
            typing_evt(v, "general", &[carol_id.as_str()])
        })
        .await;
        ws_send(&mut carol_ws, json!({ "type": "typing.stop" })).await;
        ws_wait_for(&mut owner_ws, &format!("rate-limit cycle {cycle} stop"), |v| {
            typing_evt(v, "general", &[])
        })
        .await;
    }
    ws_send(&mut carol_ws, json!({ "type": "typing.start", "channel_id": "general" })).await;
    ws_assert_none(&mut owner_ws, 450, "rate-limited 21st typing message", |v| {
        v["type"] == "typing.update" && v["channel_id"] == "general"
    })
    .await;

    let _ = (owner_ws, bob_ws, carol_ws);
    handle.stop().await;
}

// ============================================================================
// Test 12: Owner-configurable member limit, persistence, enforcement and
//          concurrent joins never exceeding capacity
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn member_limit_is_configurable_persisted_and_enforced_concurrently() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let handle = start_server(options(data_dir.clone(), 3, 64 * 1024))
        .await
        .expect("server should start");
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, _alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;
    let (bob_token, _bob_id) = add_member(&client, &base, &owner_token, "bob", "Bob").await;

    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 3);
    assert_eq!(health["max_users"], 3);

    // At capacity: a valid invite cannot add a fourth member and is not consumed.
    let carol_invite = create_invite(&client, &base, &owner_token).await;
    let (status, err) = api(
        &client,
        "POST",
        &base,
        "/api/auth/register",
        "",
        Some(json!({
            "invite_code": carol_invite,
            "username": "carol",
            "display_name": "Carol",
            "password": "password-123",
        })),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "this server is full");
    let (_, invites) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    let pending = invites
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["code"] == carol_invite.as_str())
        .expect("rejected registration must not consume the invite");
    assert_eq!(pending["uses"], 0);

    // Only the owner may change the member limit.
    let (status, err) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &alice_token,
        Some(json!({ "max_users": 50 })),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "owner only");

    // Non-positive limits are rejected without changing the stored value.
    for bad in [0usize] {
        let (status, _) = api(
            &client,
            "PATCH",
            &base,
            "/api/server/member-limit",
            &owner_token,
            Some(json!({ "max_users": bad })),
        )
        .await;
        assert_eq!(status, 400, "limit {bad} must be rejected");
    }
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["max_users"], 3);

    // There is no arbitrary product ceiling: values far above the historical
    // 100,000 cap are accepted, applied, persisted and can be lowered again.
    let huge_limit = 250_000_000usize;
    let (status, info) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &owner_token,
        Some(json!({ "max_users": huge_limit })),
    )
    .await;
    assert_eq!(status, 200, "a very large positive member limit must be accepted: {info}");
    assert_eq!(info["max_users"], huge_limit as u64);
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["max_users"], huge_limit as u64);
    let (status, info) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &owner_token,
        Some(json!({ "max_users": 3 })),
    )
    .await;
    assert_eq!(status, 200, "restoring the limit failed: {info}");
    assert_eq!(info["max_users"], 3);

    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;
    let (mut alice_ws, _) = ws_hello(&base, &alice_token).await;

    // Raising the limit applies live, persists, and is pushed to connected clients.
    let (status, info) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &owner_token,
        Some(json!({ "max_users": 5 })),
    )
    .await;
    assert_eq!(status, 200, "raise limit failed: {info}");
    assert_eq!(info["max_users"], 5);
    assert_eq!(info["user_count"], 3);
    for ws in [&mut owner_ws, &mut alice_ws] {
        let evt = ws_wait_for(ws, "server.updated with limit 5", |v| {
            v["type"] == "server.updated" && v["server"]["max_users"] == 5
        })
        .await;
        assert_eq!(evt["server"]["user_count"], 3);
    }
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["max_users"], 5);
    assert_eq!(health["users"], 3);

    // The previously rejected invite still works once capacity opens up.
    let carol = register(&client, &base, &carol_invite, "carol", "Carol").await;
    let carol_token = carol["token"].as_str().unwrap().to_string();
    let evt = ws_wait_for(&mut owner_ws, "server.updated with 4 members", |v| {
        v["type"] == "server.updated" && v["server"]["user_count"] == 4
    })
    .await;
    assert_eq!(evt["server"]["max_users"], 5);

    // Lowering the limit below the current member count never removes anyone.
    let (status, info) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &owner_token,
        Some(json!({ "max_users": 2 })),
    )
    .await;
    assert_eq!(status, 200, "lower limit failed: {info}");
    assert_eq!(info["max_users"], 2);
    assert_eq!(info["user_count"], 4);
    let (_, users) = api(&client, "GET", &base, "/api/users", &owner_token, None).await;
    let active_rows = users
        .as_array()
        .unwrap()
        .iter()
        .filter(|u| u["kicked"] != true && u["banned"] != true)
        .count();
    assert_eq!(active_rows, 4, "lowering the limit must not remove existing members");
    for token in [&owner_token, &alice_token, &bob_token, &carol_token] {
        let (status, _) = api(&client, "GET", &base, "/api/me", token, None).await;
        assert_eq!(status, 200, "existing members keep access after lowering the limit");
    }
    let (status, _) = api(
        &client,
        "POST",
        &base,
        "/api/auth/login",
        "",
        Some(json!({ "username": "alice", "password": "password-123" })),
    )
    .await;
    assert_eq!(status, 200, "existing members can still log in while over the lowered limit");

    // New joins are refused while the server is over the lowered limit.
    let dave_invite = create_invite(&client, &base, &owner_token).await;
    let (status, err) = api(
        &client,
        "POST",
        &base,
        "/api/auth/register",
        "",
        Some(json!({
            "invite_code": dave_invite,
            "username": "dave",
            "display_name": "Dave",
            "password": "password-123",
        })),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "this server is full");

    // Restart: the persisted owner setting wins over the startup option.
    handle.stop().await;
    let handle = start_server(options(data_dir.clone(), 9, 64 * 1024))
        .await
        .expect("server should restart");
    let base = handle.info.local_url.clone();
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["max_users"], 2, "persisted member limit survives restart");
    assert_eq!(health["users"], 4);
    let owner_login = login(&client, &base, OWNER_USER, OWNER_PASS).await;
    let owner_token = owner_login["token"].as_str().unwrap().to_string();
    let (mut owner_ws, hello) = ws_hello(&base, &owner_token).await;
    assert_eq!(hello["server"]["max_users"], 2);
    assert_eq!(hello["server"]["user_count"], 4);

    // Raise to 5 (four active members -> exactly one free slot), then race for
    // the last slot: a concurrent burst must never exceed capacity.
    let (status, _) = api(
        &client,
        "PATCH",
        &base,
        "/api/server/member-limit",
        &owner_token,
        Some(json!({ "max_users": 5 })),
    )
    .await;
    assert_eq!(status, 200);
    ws_wait_for(&mut owner_ws, "server.updated with limit 5 after restart", |v| {
        v["type"] == "server.updated" && v["server"]["max_users"] == 5
    })
    .await;

    let mut invites = Vec::new();
    for _ in 0..4 {
        invites.push(create_invite(&client, &base, &owner_token).await);
    }
    let attempts = invites.iter().cloned().enumerate().map(|(i, invite)| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let res = client
                .post(format!("{base}/api/auth/register"))
                .json(&json!({
                    "invite_code": invite,
                    "username": format!("racer{i}"),
                    "display_name": format!("Racer {i}"),
                    "password": "password-123",
                }))
                .send()
                .await
                .unwrap();
            let status = res.status();
            (status, json_body(res).await)
        }
    });
    let results = futures_util::future::join_all(attempts).await;
    let winners = results.iter().filter(|(s, _)| *s == 200).count();
    let full = results
        .iter()
        .filter(|(s, b)| *s == 403 && b["error"] == "this server is full")
        .count();
    assert_eq!(winners, 1, "exactly one concurrent join may take the last slot: {results:?}");
    assert_eq!(full, 3, "every other concurrent join must see a full server: {results:?}");

    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 5);
    assert_eq!(health["max_users"], 5);
    let (_, users) = api(&client, "GET", &base, "/api/users", &owner_token, None).await;
    assert_eq!(
        users
            .as_array()
            .unwrap()
            .iter()
            .filter(|u| u["kicked"] != true && u["banned"] != true)
            .count(),
        5
    );
    let evt = ws_wait_for(&mut owner_ws, "server.updated after last slot taken", |v| {
        v["type"] == "server.updated" && v["server"]["user_count"] == 5
    })
    .await;
    assert_eq!(evt["server"]["max_users"], 5);
    // Invites of the losing attempts were not consumed.
    let (_, active_invites) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    let active: Vec<&str> = active_invites
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["code"].as_str().unwrap())
        .collect();
    let winners_invites = results
        .iter()
        .zip(invites.iter())
        .filter(|((s, _), _)| *s == 200)
        .map(|(_, inv)| inv.as_str())
        .collect::<Vec<_>>();
    for inv in &invites {
        if winners_invites.contains(&inv.as_str()) {
            assert!(!active.contains(&inv.as_str()), "winning single-use invite must be consumed");
        } else {
            assert!(active.contains(&inv.as_str()), "losing invite must stay active");
        }
    }

    handle.stop().await;
}

// ============================================================================
// Test 13: Kicking frees exactly one slot, revokes all access (HTTP, WS and
//          voice) and rejoining requires a fresh invitation
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kick_frees_capacity_and_requires_invite_to_rejoin() {
    let (handle, _dir) = start_test_server(2, 64 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let (alice_token, alice_id) =
        add_member(&client, &base, &owner_token, "alice", "Alice").await;

    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 2);
    assert_eq!(health["max_users"], 2);

    // Full again: Bob cannot join until a slot is freed.
    let bob_invite = create_invite(&client, &base, &owner_token).await;
    let (status, err) = api(
        &client,
        "POST",
        &base,
        "/api/auth/register",
        "",
        Some(json!({
            "invite_code": bob_invite,
            "username": "bob",
            "display_name": "Bob",
            "password": "password-123",
        })),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "this server is full");
    let (_, invites) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    assert_eq!(
        invites
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["code"] == bob_invite.as_str())
            .expect("unused invite stays active")["uses"],
        0
    );

    // Alice leaves a message and is active on both WebSocket and voice.
    let (status, msg) = send_message(&client, &base, &alice_token, "general", "keep me", "kick-msg-1", None).await;
    assert_eq!(status, 200, "alice message failed: {msg}");
    let msg_id = msg["id"].as_i64().unwrap();
    let (mut owner_ws, _) = ws_hello(&base, &owner_token).await;
    let (mut alice_ws, alice_hello) = ws_hello(&base, &alice_token).await;
    assert_eq!(alice_hello["server"]["max_users"], 2);
    ws_send(&mut alice_ws, json!({ "type": "voice.join", "channel_id": "lounge" })).await;
    for ws in [&mut owner_ws, &mut alice_ws] {
        expect_voice_room(ws, "alice in voice", |r| {
            r["channel_id"] == "lounge"
                && r["members"].as_array().unwrap().len() == 1
                && r["members"][0]["user"]["id"] == alice_id.as_str()
        })
        .await;
    }

    // Kick Alice: her WebSocket, voice seat and sessions are revoked at once.
    let (status, res) = api(
        &client,
        "POST",
        &base,
        &format!("/api/users/{alice_id}/kick"),
        &owner_token,
        Some(json!({ "reason": "capacity test" })),
    )
    .await;
    assert_eq!(status, 200, "kick failed: {res}");
    expect_ws_revoked_and_closed(&mut alice_ws).await;
    expect_voice_room(&mut owner_ws, "kicked member removed from voice", |r| {
        r["channel_id"].is_null() && r["members"].as_array().unwrap().is_empty()
    })
    .await;
    let presence = ws_wait_for(&mut owner_ws, "presence after kick", |v| {
        v["type"] == "presence"
            && v["users"]
                .as_array()
                .unwrap()
                .iter()
                .any(|u| u["id"] == alice_id.as_str() && u["online"] == false && u["kicked"] == true)
    })
    .await;
    assert_eq!(online_count(&presence), 1);
    let evt = ws_wait_for(&mut owner_ws, "server.updated after kick", |v| {
        v["type"] == "server.updated" && v["server"]["user_count"] == 1
    })
    .await;
    assert_eq!(evt["server"]["max_users"], 2);

    // Exactly one slot was freed.
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 1);
    assert_eq!(health["max_users"], 2);

    // No silent rejoin: old token is dead, login is refused, unban does not restore.
    let (status, _) = api(&client, "GET", &base, "/api/me", &alice_token, None).await;
    assert_eq!(status, 401, "kicked token must be revoked");
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "alice", "password": "password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(
        json_body(res).await["error"],
        "this account was removed from the server. Ask the owner for an invitation to rejoin."
    );
    let (status, err) = api(
        &client,
        "POST",
        &base,
        &format!("/api/users/{alice_id}/unban"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(status, 403, "kicked accounts need an invitation, not an unban: {err}");
    assert_eq!(err["error"], "this member was kicked and must rejoin with an invitation");
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": "alice", "password": "password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403, "a kicked account must not be silently restored");

    // The freed slot is usable by a new member with the unconsumed invite.
    let bob = register(&client, &base, &bob_invite, "bob", "Bob").await;
    let _bob_token = bob["token"].as_str().unwrap().to_string();
    let bob_id = bob["user"]["id"].as_str().unwrap().to_string();
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 2, "kicking one member frees exactly one slot");

    // Full again: Alice's return through an invite is refused until a slot frees.
    let alice_rejoin_invite = create_invite(&client, &base, &owner_token).await;
    let (status, err) = api(
        &client,
        "POST",
        &base,
        "/api/auth/register",
        "",
        Some(json!({
            "invite_code": alice_rejoin_invite,
            "username": "alice",
            "display_name": "Alice Again",
            "password": "new-password-123",
        })),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(err["error"], "this server is full");
    let (_, invites) = api(&client, "GET", &base, "/api/invites", &owner_token, None).await;
    let pending = invites
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["code"] == alice_rejoin_invite.as_str())
        .expect("invite must not be consumed by a rejected rejoin");
    assert_eq!(pending["uses"], 0);

    // Kick Bob -> slot free -> Alice's invite now works and restores the same account.
    let (status, _) = api(
        &client,
        "POST",
        &base,
        &format!("/api/users/{bob_id}/kick"),
        &owner_token,
        Some(json!({ "reason": "making room" })),
    )
    .await;
    assert_eq!(status, 200);
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 1);

    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": alice_rejoin_invite,
            "username": "alice",
            "display_name": "Alice Again",
            "password": "new-password-123",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let rejoined = json_body(res).await;
    assert_eq!(rejoined["user"]["id"], alice_id.as_str(), "same account is restored");
    assert_eq!(rejoined["user"]["kicked"], false);
    assert_eq!(rejoined["user"]["role"], "member");
    let alice_token2 = rejoined["token"].as_str().unwrap().to_string();
    let health = json_body(client.get(format!("{base}/api/health")).send().await.unwrap()).await;
    assert_eq!(health["users"], 2);

    // Old tokens stay dead; the new session can read the preserved message history.
    let (status, _) = api(&client, "GET", &base, "/api/me", &alice_token, None).await;
    assert_eq!(status, 401, "pre-kick tokens remain revoked after rejoining");
    let (status, me) = api(&client, "GET", &base, "/api/me", &alice_token2, None).await;
    assert_eq!(status, 200);
    assert_eq!(me["user"]["id"], alice_id.as_str());
    let history: Vec<Value> = client
        .get(format!("{base}/api/channels/general/messages"))
        .bearer_auth(&alice_token2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let kept = history
        .iter()
        .find(|m| m["id"] == msg_id)
        .expect("member messages survive kick + invite rejoin");
    assert_eq!(kept["content"], "keep me");
    assert_eq!(kept["user"]["id"], alice_id.as_str());

    handle.stop().await;
}
