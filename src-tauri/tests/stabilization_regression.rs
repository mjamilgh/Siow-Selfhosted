//! Regression tests for stabilization fixes.
#![cfg(feature = "host-edition")]

mod social_support;

use std::time::Duration;

use serde_json::{json, Value};
use siow_lib::server::models::{BootstrapOwner, ServerOptions};
use siow_lib::server::{start_server, ServerHandle};
use social_support::{make_friends, open_dm, post_json, social_fixture, upload};
use tempfile::TempDir;

const OWNER_USER: &str = "owner";
const OWNER_PASS: &str = "owner-password-123";

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

async fn start_test_server() -> (ServerHandle, TempDir, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let options = ServerOptions {
        data_dir: dir.path().join("data"),
        bind_addr: "127.0.0.1".into(),
        port: 0,
        server_name: "Test Siow".into(),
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
    };
    let handle = start_server(options).await.expect("server should start");
    let base = handle.info.local_url.clone();
    let token = handle
        .info
        .bootstrap_token
        .clone()
        .expect("bootstrap token");
    (handle, dir, base, token)
}

async fn json_body(res: reqwest::Response) -> Value {
    res.json::<Value>().await.unwrap_or(Value::Null)
}

async fn send_message(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel: &str,
    content: &str,
    client_id: &str,
) -> (u16, Value) {
    let res = client
        .post(format!("{base}/api/channels/{channel}/messages"))
        .bearer_auth(token)
        .json(&json!({
            "content": content,
            "client_id": client_id,
            "attachment_ids": [],
            "reply_to_id": null
        }))
        .send()
        .await
        .unwrap();
    let status = res.status().as_u16();
    (status, json_body(res).await)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn around_id_returns_requested_limit_centered() {
    let (handle, _dir, base, token) = start_test_server().await;
    let client = http();

    let mut ids = Vec::new();
    for i in 0..9 {
        let (status, body) = send_message(
            &client,
            &base,
            &token,
            "general",
            &format!("around message {i}"),
            &format!("around-cid-{i}"),
        )
        .await;
        assert_eq!(status, 200, "seed message {i} failed: {body}");
        ids.push(body["id"].as_i64().unwrap());
    }
    let anchor = ids[4];

    // Odd limit must return all 5 requested messages: 2 before, anchor, 2 after.
    let res = client
        .get(format!(
            "{base}/api/channels/general/messages?around_id={anchor}&limit=5"
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let around: Vec<Value> = res.json().await.unwrap();
    let got: Vec<i64> = around.iter().map(|m| m["id"].as_i64().unwrap()).collect();
    assert_eq!(
        got,
        ids[2..=6].to_vec(),
        "limit=5 should return 2 before, anchor and 2 after"
    );

    // Even limit keeps the previous centred window (2 before, anchor, 1 after).
    let res = client
        .get(format!(
            "{base}/api/channels/general/messages?around_id={anchor}&limit=4"
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let around: Vec<Value> = res.json().await.unwrap();
    let got: Vec<i64> = around.iter().map(|m| m["id"].as_i64().unwrap()).collect();
    assert_eq!(got, ids[2..=5].to_vec());

    handle.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_id_cannot_be_reused_in_another_channel() {
    let (handle, _dir, base, token) = start_test_server().await;
    let client = http();

    let res = client
        .post(format!("{base}/api/channels"))
        .bearer_auth(&token)
        .json(&json!({ "name": "other", "kind": "text" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let other_id = json_body(res).await["id"].as_str().unwrap().to_string();

    let (status, first) = send_message(
        &client,
        &base,
        &token,
        "general",
        "secret in general",
        "reuse-1",
    )
    .await;
    assert_eq!(status, 200, "initial message failed: {first}");
    let first_id = first["id"].as_i64().unwrap();

    // Reusing the client_id in a different channel must not return the
    // original message from the other channel.
    let (status, body) = send_message(
        &client,
        &base,
        &token,
        &other_id,
        "second message",
        "reuse-1",
    )
    .await;
    assert_eq!(status, 400, "cross-channel reuse should be rejected: {body}");
    assert_eq!(body["error"], "client_id already used");

    let res = client
        .get(format!("{base}/api/channels/{other_id}/messages"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    let other_msgs: Vec<Value> = res.json().await.unwrap();
    assert!(other_msgs.is_empty(), "no message should be created in other channel");

    // Same-channel retry remains idempotent.
    let (status, retry) = send_message(
        &client,
        &base,
        &token,
        "general",
        "edited retry body",
        "reuse-1",
    )
    .await;
    assert_eq!(status, 200, "same-channel retry failed: {retry}");
    assert_eq!(retry["id"].as_i64().unwrap(), first_id);
    assert_eq!(retry["content"], "secret in general");

    handle.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dm_attachment_cannot_be_reused_in_channel_message() {
    let (handle, _dir, base, alice, bob, _carol) = social_fixture().await;
    let client = http();

    make_friends(&client, &base, &alice, &bob).await;
    let conv = open_dm(&client, &base, &alice.token, &bob.id).await;
    let conv_id = conv["id"].as_str().unwrap().to_string();

    let (status, att) = upload(&client, &base, &alice.token, "dm-secret.txt", b"private dm file").await;
    assert_eq!(status, 200, "upload failed: {att}");
    let att_id = att["id"].as_str().unwrap().to_string();

    let (status, dm_msg) = post_json(
        &client,
        &format!("{base}/api/dms/{conv_id}/messages"),
        &alice.token,
        json!({
            "content": "",
            "client_id": "dm-att-reuse-1",
            "attachment_ids": [att_id]
        }),
    )
    .await;
    assert_eq!(status, 200, "DM send failed: {dm_msg}");

    // The same attachment is already owned by the DM message; reusing it in a
    // channel message must be rejected so the single-use invariant holds and
    // DM attachment authorization cannot be sidestepped by a channel link.
    let (status, body) = post_json(
        &client,
        &format!("{base}/api/channels/general/messages"),
        &alice.token,
        json!({
            "content": "channel reuse",
            "client_id": "chan-att-reuse-1",
            "attachment_ids": [att_id]
        }),
    )
    .await;
    assert_eq!(
        status, 400,
        "DM attachment must not be reusable in a channel message: {body}"
    );
    assert_eq!(body["error"], "attachment is invalid or already used");

    handle.stop().await;
}
