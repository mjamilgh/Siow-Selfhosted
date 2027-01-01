//! Shared harness for the Friends & Direct Messages integration tests.
//!
//! Mirrors `tests/server_integration.rs`: real server on an ephemeral port with
//! its own temp data directory, talking over real HTTP and WebSocket connections.
#![allow(dead_code)]

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, ServerOptions};
use siow_lib::server::{start_server, ServerHandle};
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

pub const OWNER_USER: &str = "owner";
pub const OWNER_PASS: &str = "owner-password-123";

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Member {
    pub token: String,
    pub id: String,
    pub username: &'static str,
}

pub fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

pub fn options(data_dir: std::path::PathBuf, max_users: usize, max_upload_bytes: u64) -> ServerOptions {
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

pub async fn start_test_server(max_users: usize, max_upload_bytes: u64) -> (ServerHandle, TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let handle = start_server(options(dir.path().join("data"), max_users, max_upload_bytes))
        .await
        .expect("server should start");
    (handle, dir)
}

pub async fn json_body(res: reqwest::Response) -> Value {
    res.json::<Value>().await.unwrap_or(Value::Null)
}

pub async fn register(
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

pub async fn create_invite(client: &reqwest::Client, base: &str, owner_token: &str) -> String {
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

/// Registers a new member using a freshly created invite.
pub async fn add_member(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    invite: Option<&str>,
    username: &'static str,
    display: &str,
) -> Member {
    let code = match invite {
        Some(c) => c.to_string(),
        None => create_invite(client, base, owner_token).await,
    };
    let v = register(client, base, &code, username, display).await;
    Member {
        token: v["token"].as_str().expect("register token").to_string(),
        id: v["user"]["id"].as_str().expect("register user id").to_string(),
        username,
    }
}

/// Boots a server and registers alice, bob and carol. Returns the server
/// handle, temp dir, base URL, and the three members.
pub async fn social_fixture() -> (ServerHandle, TempDir, String, Member, Member, Member) {
    let (handle, dir) = start_test_server(10, 1024 * 1024).await;
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().expect("bootstrap token");
    let first_invite = handle.info.active_invite_code.clone().expect("bootstrap invite");

    let alice = add_member(&client, &base, &owner_token, Some(&first_invite), "alice", "Alice").await;
    let bob = add_member(&client, &base, &owner_token, None, "bob", "Bob").await;
    let carol = add_member(&client, &base, &owner_token, None, "carol", "Carol").await;
    (handle, dir, base, alice, bob, carol)
}

// ------------------------------------------------------------------ HTTP helpers

pub async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (StatusCode, Value) {
    let res = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

pub async fn post_json(client: &reqwest::Client, url: &str, token: &str, body: Value) -> (StatusCode, Value) {
    let res = client
        .post(url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

pub async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (StatusCode, Value) {
    let res = client.delete(url).bearer_auth(token).send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

pub async fn upload(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    filename: &str,
    data: &[u8],
) -> (StatusCode, Value) {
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

/// Creates a pending friend request from `a` to `b` and accepts it as `b`.
/// Returns the request id. Only call when the two are not already friends.
pub async fn make_friends(client: &reqwest::Client, base: &str, a: &Member, b: &Member) -> i64 {
    let (status, snap) = post_json(
        client,
        &format!("{base}/api/friends/requests"),
        &a.token,
        json!({ "username": b.username }),
    )
    .await;
    assert_eq!(status, 200, "friend request from {} to {} failed: {snap}", a.username, b.username);
    let req = snap["outgoing"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["user"]["id"] == b.id.as_str())
        .unwrap_or_else(|| panic!("outgoing request to {} missing: {snap}", b.username))
        .clone();
    let req_id = req["id"].as_i64().expect("request id");
    let (status, snap) = post_json(
        client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &b.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "accept by {} failed: {snap}", b.username);
    assert!(
        has_user(&snap["friends"], &a.id),
        "accepted snapshot should list {}: {snap}",
        a.username
    );
    req_id
}

pub fn has_user(list: &Value, user_id: &str) -> bool {
    list.as_array()
        .map(|a| a.iter().any(|x| x["user"]["id"] == user_id))
        .unwrap_or(false)
}

/// Finds a conversation entry for `conversation_id` in a `dms.update` / `GET /api/dms` payload.
pub fn conversation<'a>(v: &'a Value, conversation_id: &str) -> Option<&'a Value> {
    let list = if let Some(arr) = v.get("dms").and_then(|d| d.as_array()) {
        arr
    } else {
        v.as_array()?
    };
    list.iter().find(|c| c["id"] == conversation_id)
}

pub async fn open_dm(client: &reqwest::Client, base: &str, token: &str, peer_id: &str) -> Value {
    let (status, conv) = post_json(client, &format!("{base}/api/dms"), token, json!({ "user_id": peer_id })).await;
    assert_eq!(status, 200, "open dm failed: {conv}");
    conv
}

// ------------------------------------------------------------------ WebSocket helpers

pub async fn ws_connect(base: &str, token: &str) -> Ws {
    let url = format!("{}/ws?token={}", base.replace("http://", "ws://"), token);
    let (ws, _) = connect_async(url).await.expect("ws connect");
    ws
}

pub async fn ws_hello(base: &str, token: &str) -> (Ws, Value) {
    let mut ws = ws_connect(base, token).await;
    let hello = ws_wait_for(&mut ws, "hello", |v| v["type"] == "hello").await;
    (ws, hello)
}

pub async fn ws_send(ws: &mut Ws, v: Value) {
    ws.send(WsMessage::Text(v.to_string().into())).await.unwrap();
}

pub async fn ws_recv(ws: &mut Ws) -> Option<Value> {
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

pub async fn ws_wait_for<F: Fn(&Value) -> bool>(ws: &mut Ws, what: &str, pred: F) -> Value {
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
pub async fn ws_assert_none<F: Fn(&Value) -> bool>(ws: &mut Ws, ms: u64, what: &str, pred: F) {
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

pub async fn close_ws(ws: &mut Ws) {
    let _ = ws.close(None).await;
}
