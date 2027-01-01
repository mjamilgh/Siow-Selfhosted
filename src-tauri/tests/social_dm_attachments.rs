//! DM attachment integration tests: upload + send through REST and WebSocket,
//! idempotent retries, cross-user / cross-conversation client_id collisions,
//! participant-only downloads, and preservation after unfriending.
#![cfg(feature = "host-edition")]

mod social_support;

use serde_json::{json, Value};
use social_support::*;

async fn download(client: &reqwest::Client, url: &str, token: &str) -> (reqwest::StatusCode, Vec<u8>) {
    let res = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = res.status();
    (status, res.bytes().await.unwrap().to_vec())
}

fn dm_message_is(v: &Value, client_id: &str) -> bool {
    v["type"] == "dm.message" && v["message"]["client_id"] == client_id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dm_attachments_permissions_idempotency_and_unfriend_preservation() {
    let (handle, _dir, base, alice, bob, carol) = social_fixture().await;
    let client = http();

    make_friends(&client, &base, &alice, &bob).await;
    let conv = open_dm(&client, &base, &alice.token, &bob.id).await;
    let conv_id = conv["id"].as_str().unwrap().to_string();
    let msgs_url = format!("{base}/api/dms/{conv_id}/messages");

    // ------------------------------------------------- alice uploads + sends
    let (status, att1) = upload(&client, &base, &alice.token, "note.txt", b"hello dm").await;
    assert_eq!(status, 200, "upload failed: {att1}");
    let att1_id = att1["id"].as_str().unwrap().to_string();
    assert_eq!(att1["filename"], "note.txt");

    let (status, m1) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "", "client_id": "att-c1", "attachment_ids": [att1_id] }),
    )
    .await;
    assert_eq!(status, 200, "attachment-only DM failed: {m1}");
    let m1_id = m1["id"].as_i64().unwrap();
    assert_eq!(m1["content"], "");
    assert_eq!(m1["user"]["id"], alice.id);
    assert_eq!(m1["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(m1["attachments"][0]["id"], att1_id);
    assert_eq!(m1["attachments"][0]["filename"], "note.txt");

    // Idempotent retry with the same client_id returns the original message.
    let (status, retry) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "", "client_id": "att-c1", "attachment_ids": [att1_id] }),
    )
    .await;
    assert_eq!(status, 200, "idempotent attachment retry failed: {retry}");
    assert_eq!(retry["id"], m1_id);
    assert_eq!(retry["attachments"][0]["id"], att1_id);

    // The same attachment cannot be attached to a second message.
    let (status, body) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "reuse", "client_id": "att-c2", "attachment_ids": [att1_id] }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "attachment is invalid or already used");

    // Duplicate ids in one request are rejected and the upload stays usable.
    let (status, att2) = upload(&client, &base, &alice.token, "second.txt", b"second").await;
    assert_eq!(status, 200);
    let att2_id = att2["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "dup", "client_id": "att-c3", "attachment_ids": [att2_id, att2_id] }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "duplicate attachment");

    // Another user cannot attach Alice's upload to their own message.
    let (status, body) = post_json(
        &client,
        &msgs_url,
        &bob.token,
        json!({ "content": "steal", "client_id": "bob-steal", "attachment_ids": [att2_id] }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "attachment is invalid or already used");

    // The rollback kept att2 unclaimed for Alice.
    let (status, m2) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "second file", "client_id": "att-c4", "attachment_ids": [att2_id] }),
    )
    .await;
    assert_eq!(status, 200, "att2 should still be usable after rollback: {m2}");
    assert_eq!(m2["attachments"][0]["id"], att2_id);

    // ------------------------------------- download authorization (DM-scoped)
    let file1_url = format!("{base}/api/files/{att1_id}");
    let res = client.get(&file1_url).send().await.unwrap();
    assert_eq!(res.status(), 401, "unauthenticated download must fail");
    let (status, bytes) = download(&client, &file1_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(bytes, b"hello dm");
    let (status, bytes) = download(&client, &file1_url, &bob.token).await;
    assert_eq!(status, 200, "the other participant may download the attachment");
    assert_eq!(bytes, b"hello dm");
    let (status, _) = download(&client, &file1_url, &carol.token).await;
    assert_eq!(status, 404, "non-participants must not download DM attachments");
    // Query-token downloads (used by <img>/<video>) follow the same check.
    let res = client.get(format!("{file1_url}?token={}", carol.token)).send().await.unwrap();
    assert_eq!(res.status(), 404);
    let res = client.get(format!("{file1_url}?token={}", bob.token)).send().await.unwrap();
    assert_eq!(res.status(), 200);

    // -------------------------------------- WebSocket attachment send + retry
    let (mut bob_ws, _hello_b) = ws_hello(&base, &bob.token).await;
    let (mut alice_ws, _hello_a) = ws_hello(&base, &alice.token).await;
    let (mut carol_ws, _hello_c) = ws_hello(&base, &carol.token).await;

    let (status, bob_att) = upload(&client, &base, &bob.token, "bob.txt", b"from bob").await;
    assert_eq!(status, 200, "bob upload failed: {bob_att}");
    let bob_att_id = bob_att["id"].as_str().unwrap().to_string();

    ws_send(
        &mut bob_ws,
        json!({
            "type": "dm.send",
            "conversation_id": conv_id,
            "content": "",
            "client_id": "ws-att-1",
            "attachment_ids": [bob_att_id],
        }),
    )
    .await;
    let b_echo = ws_wait_for(&mut bob_ws, "bob ws attachment echo", |v| dm_message_is(v, "ws-att-1")).await;
    let m3_id = b_echo["message"]["id"].as_i64().unwrap();
    assert_eq!(b_echo["message"]["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(b_echo["message"]["attachments"][0]["id"], bob_att_id);
    assert_eq!(b_echo["message"]["attachments"][0]["filename"], "bob.txt");

    let a_evt = ws_wait_for(&mut alice_ws, "alice receives ws attachment", |v| dm_message_is(v, "ws-att-1")).await;
    assert_eq!(a_evt["message"]["id"], m3_id);
    assert_eq!(a_evt["message"]["attachments"][0]["id"], bob_att_id);
    assert_eq!(a_evt["conversation"]["unread"], 1);
    assert_eq!(a_evt["conversation"]["last_message"]["attachments"][0]["filename"], "bob.txt");
    ws_assert_none(&mut carol_ws, 300, "carol receives DM attachment event", |v| v["type"] == "dm.message").await;

    // Cross-transport idempotency: REST retry of the WS-sent message.
    let (status, rest_retry) = post_json(
        &client,
        &msgs_url,
        &bob.token,
        json!({ "content": "", "client_id": "ws-att-1", "attachment_ids": [bob_att_id] }),
    )
    .await;
    assert_eq!(status, 200, "REST retry of WS message should be idempotent: {rest_retry}");
    assert_eq!(rest_retry["id"], m3_id);

    let (status, history) = get_json(&client, &msgs_url, &alice.token).await;
    assert_eq!(status, 200);
    let hist = history.as_array().unwrap();
    assert_eq!(hist.len(), 3, "only three distinct messages may exist");
    assert_eq!(hist[0]["attachments"][0]["id"], att1_id);
    assert_eq!(hist[1]["attachments"][0]["id"], att2_id);
    assert_eq!(hist[2]["attachments"][0]["id"], bob_att_id);
    assert_eq!(hist[2]["user"]["id"], bob.id);

    // Downloading the WS-sent attachment: participant ok, outsider denied.
    let bob_file_url = format!("{base}/api/files/{bob_att_id}");
    let (status, bytes) = download(&client, &bob_file_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(bytes, b"from bob");
    let (status, _) = download(&client, &bob_file_url, &carol.token).await;
    assert_eq!(status, 404);

    // --------------------------- client_id collisions across users / conversations
    make_friends(&client, &base, &bob, &carol).await;
    let conv_bc = open_dm(&client, &base, &bob.token, &carol.id).await;
    let conv_bc_id = conv_bc["id"].as_str().unwrap().to_string();
    assert_ne!(conv_bc_id, conv_id);

    // Bob cannot replay his own client_id into another conversation.
    ws_send(
        &mut bob_ws,
        json!({
            "type": "dm.send",
            "conversation_id": conv_bc_id,
            "content": "replay",
            "client_id": "ws-att-1",
        }),
    )
    .await;
    let err = ws_wait_for(&mut bob_ws, "bob client_id replay error", |v| {
        v["type"] == "dm.error" && v["client_id"] == "ws-att-1"
    })
    .await;
    assert_eq!(err["error"], "client_id already used");
    assert_eq!(err["conversation_id"], conv_bc_id);

    // Another user cannot hijack a client_id already used by someone else (REST).
    let bc_msgs_url = format!("{base}/api/dms/{conv_bc_id}/messages");
    let (status, body) = post_json(
        &client,
        &bc_msgs_url,
        &carol.token,
        json!({ "content": "hijack", "client_id": "att-c1" }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "client_id already used");

    // The new conversation is still empty and usable with a fresh client_id.
    let (_, bc_history) = get_json(&client, &bc_msgs_url, &bob.token).await;
    assert_eq!(bc_history.as_array().unwrap().len(), 0);
    ws_send(
        &mut bob_ws,
        json!({
            "type": "dm.send",
            "conversation_id": conv_bc_id,
            "content": "hi carol",
            "client_id": "ws-att-2",
        }),
    )
    .await;
    let c_evt = ws_wait_for(&mut carol_ws, "carol receives first message", |v| dm_message_is(v, "ws-att-2")).await;
    assert_eq!(c_evt["message"]["content"], "hi carol");
    assert_eq!(c_evt["conversation"]["unread"], 1);
    assert_eq!(c_evt["conversation"]["peer"]["id"], bob.id);
    assert_eq!(c_evt["message"]["attachments"].as_array().unwrap().len(), 0);

    // ------------------------------- unfriend preserves attachment access/history
    let (status, _) = delete_json(&client, &format!("{base}/api/friends/{}", bob.id), &alice.token).await;
    assert_eq!(status, 200);

    // Both participants can still download the already-sent DM attachments.
    let (status, bytes) = download(&client, &file1_url, &bob.token).await;
    assert_eq!(status, 200, "history attachment stays available to participants after unfriend");
    assert_eq!(bytes, b"hello dm");
    let (status, bytes) = download(&client, &bob_file_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(bytes, b"from bob");
    let (status, _) = download(&client, &file1_url, &carol.token).await;
    assert_eq!(status, 404, "outsider stays locked out after unfriend");

    // A new attachment uploaded by Alice cannot be pushed into the old conversation.
    let (status, att3) = upload(&client, &base, &alice.token, "blocked.txt", b"blocked").await;
    assert_eq!(status, 200, "upload still allowed for channel members: {att3}");
    let att3_id = att3["id"].as_str().unwrap().to_string();
    let (status, body) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "after unfriend", "client_id": "att-after", "attachment_ids": [att3_id] }),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you can only message friends");

    // WS attempt after unfriend fails with a dm.error and does not notify Bob.
    ws_send(
        &mut alice_ws,
        json!({
            "type": "dm.send",
            "conversation_id": conv_id,
            "content": "",
            "client_id": "att-after-ws",
            "attachment_ids": [att3_id],
        }),
    )
    .await;
    let err = ws_wait_for(&mut alice_ws, "alice unfriend ws attachment error", |v| {
        v["type"] == "dm.error" && v["client_id"] == "att-after-ws"
    })
    .await;
    assert_eq!(err["error"], "you can only message friends");
    ws_assert_none(&mut bob_ws, 300, "bob notified of rejected attachment", |v| {
        v["type"] == "dm.message" && v["message"]["conversation_id"] == conv_id.as_str()
    })
    .await;

    // The rejected attachment never became attached to a private message, and
    // the earlier history is unchanged.
    let (_, history) = get_json(&client, &msgs_url, &alice.token).await;
    let hist = history.as_array().unwrap();
    assert_eq!(hist.len(), 3);
    assert_eq!(hist[0]["attachments"][0]["id"], att1_id);
    assert_eq!(hist[2]["attachments"][0]["id"], bob_att_id);

    // Unrelated DM (bob <-> carol) stays untouched and usable.
    let (status, m4) = post_json(
        &client,
        &bc_msgs_url,
        &bob.token,
        json!({ "content": "still friends", "client_id": "ws-att-3" }),
    )
    .await;
    assert_eq!(status, 200, "other friendships must be unaffected: {m4}");

    close_ws(&mut alice_ws).await;
    close_ws(&mut bob_ws).await;
    close_ws(&mut carol_ws).await;
    handle.stop().await;
}
