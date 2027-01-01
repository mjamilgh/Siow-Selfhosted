//! Direct-message integration tests: opening conversations, realtime message
//! exchange in both directions, typing indicators, read/unread consistency,
//! validation, IDOR/unauthorized access, duplicate-send idempotency, and
//! privacy across unfriend / block / unblock transitions.
#![cfg(feature = "host-edition")]

mod social_support;

use serde_json::{json, Value};
use social_support::*;

fn dm_message_is<'a>(v: &'a Value, client_id: &str) -> Option<&'a Value> {
    if v["type"] == "dm.message" && v["message"]["client_id"] == client_id {
        Some(v)
    } else {
        None
    }
}

fn dms_can_send(v: &Value, conv_id: &str, expected: bool) -> bool {
    v["type"] == "dms.update"
        && conversation(v, conv_id).map(|c| c["can_send"] == expected).unwrap_or(false)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dm_open_realtime_read_state_validation_and_block_privacy() {
    let (handle, _dir, base, alice, bob, carol) = social_fixture().await;
    let client = http();

    // ------------------------------------------------- opening requires friendship
    let dms_url = format!("{base}/api/dms");
    let (status, body) = post_json(&client, &dms_url, &alice.token, json!({ "user_id": bob.id })).await;
    assert_eq!(status, 403, "non-friends must not open a DM: {body}");
    assert_eq!(body["error"], "you must be friends to start a direct message");
    let (status, body) = post_json(&client, &dms_url, &alice.token, json!({ "user_id": alice.id })).await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "you cannot message yourself");
    let (status, body) = post_json(&client, &dms_url, &alice.token, json!({ "user_id": "no-such-user" })).await;
    assert_eq!(status, 404);
    assert_eq!(body["error"], "user not found");
    let (status, dms) = get_json(&client, &dms_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(dms.as_array().unwrap().len(), 0);

    make_friends(&client, &base, &alice, &bob).await;

    let conv = open_dm(&client, &base, &alice.token, &bob.id).await;
    let conv_id = conv["id"].as_str().expect("conversation id").to_string();
    assert!(!conv_id.is_empty());
    assert_eq!(conv["peer"]["id"], bob.id);
    assert_eq!(conv["peer"]["username"], "bob");
    assert_eq!(conv["can_send"], true);
    assert_eq!(conv["unread"], 0);
    assert!(conv["last_message"].is_null());

    // Idempotent from both sides: one canonical conversation per pair.
    let conv_again = open_dm(&client, &base, &bob.token, &alice.id).await;
    assert_eq!(conv_again["id"], conv_id);
    assert_eq!(conv_again["peer"]["id"], alice.id);
    assert_eq!(conv_again["peer"]["username"], "alice");
    let conv_third = open_dm(&client, &base, &alice.token, &bob.id).await;
    assert_eq!(conv_third["id"], conv_id);
    let (_, bob_dms) = get_json(&client, &dms_url, &bob.token).await;
    assert_eq!(bob_dms.as_array().unwrap().len(), 1);

    // Carol is not a participant and has no conversation.
    let (status, body) = post_json(&client, &dms_url, &carol.token, json!({ "user_id": bob.id })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you must be friends to start a direct message");

    // ---------------------------------------------------- WS sessions + hello
    let (mut alice_ws, hello_a) = ws_hello(&base, &alice.token).await;
    let (mut bob_ws, hello_b) = ws_hello(&base, &bob.token).await;
    let (mut carol_ws, hello_c) = ws_hello(&base, &carol.token).await;
    assert!(has_user(&hello_a["friends"]["friends"], &bob.id));
    assert!(has_user(&hello_b["friends"]["friends"], &alice.id));
    let hb_conv = conversation(&json!({ "dms": hello_b["dms"] }), &conv_id).expect("bob hello dm").clone();
    assert_eq!(hb_conv["peer"]["id"], alice.id);
    assert_eq!(hb_conv["can_send"], true);
    assert_eq!(hb_conv["unread"], 0);
    assert_eq!(hello_c["dms"].as_array().unwrap().len(), 0);

    // ------------------------------------------ alice -> bob (WS) & typing
    ws_send(
        &mut alice_ws,
        json!({ "type": "dm.send", "conversation_id": conv_id, "content": "hi bob", "client_id": "c1" }),
    )
    .await;
    let a_evt = ws_wait_for(&mut alice_ws, "alice c1 echo", |v| dm_message_is(v, "c1").is_some()).await;
    let m1_id = a_evt["message"]["id"].as_i64().expect("message id");
    assert_eq!(a_evt["message"]["conversation_id"], conv_id);
    assert_eq!(a_evt["message"]["user"]["id"], alice.id);
    assert_eq!(a_evt["message"]["content"], "hi bob");
    assert_eq!(a_evt["conversation"]["id"], conv_id);
    assert_eq!(a_evt["conversation"]["peer"]["id"], bob.id);
    assert_eq!(a_evt["conversation"]["unread"], 0);
    assert_eq!(a_evt["conversation"]["can_send"], true);
    assert_eq!(a_evt["conversation"]["last_message"]["content"], "hi bob");

    let b_evt = ws_wait_for(&mut bob_ws, "bob c1 receive", |v| dm_message_is(v, "c1").is_some()).await;
    assert_eq!(b_evt["message"]["id"], m1_id);
    assert_eq!(b_evt["message"]["user"]["id"], alice.id);
    assert_eq!(b_evt["conversation"]["peer"]["id"], alice.id, "peer must be alice from bob's perspective");
    assert_eq!(b_evt["conversation"]["unread"], 1);
    assert_eq!(b_evt["conversation"]["last_message"]["content"], "hi bob");
    // The third party never sees the private message or conversation list.
    ws_assert_none(&mut carol_ws, 350, "carol private dm.message/dms.update", |v| {
        v["type"] == "dm.message" || v["type"] == "dms.update"
    })
    .await;

    // Typing indicators are relayed only to the peer.
    ws_send(&mut alice_ws, json!({ "type": "dm.typing.start", "conversation_id": conv_id })).await;
    let typing = ws_wait_for(&mut bob_ws, "bob typing start", |v| {
        v["type"] == "dm.typing" && v["conversation_id"] == conv_id && v["active"] == true
    })
    .await;
    assert_eq!(typing["user"]["id"], alice.id);
    ws_send(&mut alice_ws, json!({ "type": "dm.typing.stop", "conversation_id": conv_id })).await;
    let typing = ws_wait_for(&mut bob_ws, "bob typing stop", |v| {
        v["type"] == "dm.typing" && v["conversation_id"] == conv_id && v["active"] == false
    })
    .await;
    assert_eq!(typing["user"]["id"], alice.id);
    ws_assert_none(&mut alice_ws, 250, "sender receiving own typing event", |v| v["type"] == "dm.typing").await;
    ws_assert_none(&mut carol_ws, 250, "carol receiving typing event", |v| v["type"] == "dm.typing").await;

    // ------------------------------------------ bob -> alice (WS) + anti-spoof
    ws_send(
        &mut bob_ws,
        json!({
            "type": "dm.send",
            "conversation_id": conv_id,
            "content": "hi alice",
            "client_id": "c2",
            // Spoofing attempts are ignored; the server uses the socket identity.
            "user": { "id": alice.id, "username": "alice", "display_name": "Alice" },
            "sender_id": alice.id,
        }),
    )
    .await;
    let b_echo = ws_wait_for(&mut bob_ws, "bob c2 echo", |v| dm_message_is(v, "c2").is_some()).await;
    let m2_id = b_echo["message"]["id"].as_i64().unwrap();
    assert_eq!(b_echo["message"]["user"]["id"], bob.id, "sender must never be spoofable");
    assert_eq!(b_echo["conversation"]["peer"]["id"], alice.id);
    assert_eq!(b_echo["conversation"]["unread"], 1, "c1 is still unread for bob");

    let a_evt = ws_wait_for(&mut alice_ws, "alice c2 receive", |v| dm_message_is(v, "c2").is_some()).await;
    assert_eq!(a_evt["message"]["id"], m2_id);
    assert_eq!(a_evt["message"]["user"]["id"], bob.id);
    assert_eq!(a_evt["message"]["content"], "hi alice");
    assert_eq!(a_evt["conversation"]["peer"]["id"], bob.id);
    assert_eq!(a_evt["conversation"]["unread"], 1, "alice has one unread message from bob");
    assert_eq!(a_evt["conversation"]["last_message"]["content"], "hi alice");

    // Conversation lists agree on unread counts and last message preview.
    let (_, alice_dms) = get_json(&client, &dms_url, &alice.token).await;
    let ac = conversation(&alice_dms, &conv_id).expect("alice dm list");
    assert_eq!(ac["unread"], 1);
    assert_eq!(ac["last_message"]["content"], "hi alice");
    assert_eq!(ac["last_message"]["user"]["id"], bob.id);
    let (_, bob_dms) = get_json(&client, &dms_url, &bob.token).await;
    let bc = conversation(&bob_dms, &conv_id).expect("bob dm list");
    assert_eq!(bc["unread"], 1, "bob still has alice's first message unread");
    assert_eq!(bc["last_message"]["content"], "hi alice");
    assert_eq!(bc["last_message"]["user"]["id"], bob.id);

    // --------------------------------------------------------- read / unread
    let read_url = format!("{base}/api/dms/{conv_id}/read");
    let (status, dto) = post_json(&client, &read_url, &bob.token, json!({ "message_id": m1_id })).await;
    assert_eq!(status, 200, "bob mark read failed: {dto}");
    assert_eq!(dto["unread"], 0);
    assert_eq!(dto["peer"]["id"], alice.id);
    let read_evt = ws_wait_for(&mut bob_ws, "bob dm.conversation read", |v| {
        v["type"] == "dm.conversation" && v["conversation"]["id"] == conv_id && v["conversation"]["unread"] == 0
    })
    .await;
    assert_eq!(read_evt["conversation"]["unread"], 0);

    // Alice marks everything read (cursor clamps to the latest message).
    let (status, dto) = post_json(&client, &read_url, &alice.token, json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 0);
    ws_wait_for(&mut alice_ws, "alice dm.conversation read", |v| {
        v["type"] == "dm.conversation" && v["conversation"]["id"] == conv_id && v["conversation"]["unread"] == 0
    })
    .await;

    // ----------------------------------------- idempotent duplicate WS retry
    ws_send(
        &mut alice_ws,
        json!({ "type": "dm.send", "conversation_id": conv_id, "content": "hi bob", "client_id": "c1" }),
    )
    .await;
    let echo = ws_wait_for(&mut alice_ws, "idempotent c1 retry echo", |v| dm_message_is(v, "c1").is_some()).await;
    assert_eq!(echo["message"]["id"], m1_id, "retry must return the original message");
    ws_assert_none(&mut bob_ws, 350, "peer notified again for duplicate retry", |v| {
        v["type"] == "dm.message"
    })
    .await;

    // -------------------------------------------------- REST fallback send c3
    let msgs_url = format!("{base}/api/dms/{conv_id}/messages");
    let (status, m3) = post_json(
        &client,
        &msgs_url,
        &alice.token,
        json!({ "content": "rest msg", "client_id": "c3" }),
    )
    .await;
    assert_eq!(status, 200, "REST dm send failed: {m3}");
    let m3_id = m3["id"].as_i64().unwrap();
    assert_eq!(m3["user"]["id"], alice.id);
    let b3 = ws_wait_for(&mut bob_ws, "bob receive c3", |v| dm_message_is(v, "c3").is_some()).await;
    assert_eq!(b3["message"]["id"], m3_id);
    assert_eq!(b3["conversation"]["unread"], 1);
    assert_eq!(b3["conversation"]["last_message"]["content"], "rest msg");

    // Stale read cursor never moves backwards and keeps the unread message.
    let (status, dto) = post_json(&client, &read_url, &bob.token, json!({ "message_id": m1_id })).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 1, "stale read cursor must not mark newer messages read");
    // Out-of-range cursors clamp to the newest message in the conversation.
    let (status, dto) = post_json(&client, &read_url, &bob.token, json!({ "message_id": m3_id + 100_000 })).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 0);
    // And the cursor stays monotonic afterwards.
    let (status, dto) = post_json(&client, &read_url, &bob.token, json!({ "message_id": m1_id })).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 0);
    let (_, bob_dms) = get_json(&client, &dms_url, &bob.token).await;
    assert_eq!(conversation(&bob_dms, &conv_id).unwrap()["unread"], 0);

    // ---------------------------------------------------- history + pagination
    let (status, history) = get_json(&client, &msgs_url, &alice.token).await;
    assert_eq!(status, 200);
    let hist = history.as_array().unwrap();
    assert_eq!(hist.len(), 3);
    assert_eq!(
        hist.iter().map(|m| m["content"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["hi bob", "hi alice", "rest msg"]
    );
    let ids: Vec<i64> = hist.iter().map(|m| m["id"].as_i64().unwrap()).collect();
    assert!(ids.windows(2).all(|w| w[0] < w[1]), "history must be ascending: {ids:?}");

    let (_, page) = get_json(&client, &format!("{msgs_url}?limit=2"), &alice.token).await;
    let page = page.as_array().unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0]["content"], "hi alice");
    assert_eq!(page[1]["content"], "rest msg");
    let (_, older) = get_json(&client, &format!("{msgs_url}?before_id={}&limit=2", ids[1]), &alice.token).await;
    let older = older.as_array().unwrap();
    assert_eq!(older.len(), 1);
    assert_eq!(older[0]["content"], "hi bob");
    let (_, none) = get_json(&client, &format!("{msgs_url}?before_id={}", ids[0]), &alice.token).await;
    assert_eq!(none.as_array().unwrap().len(), 0);

    // ------------------------------------------------------------ validation
    let too_long = "x".repeat(4001);
    for (body, expected) in [
        (json!({ "content": "", "client_id": "v1" }), "message is empty"),
        (json!({ "content": "   ", "client_id": "v2" }), "message is empty"),
        (json!({ "content": too_long, "client_id": "v3" }), "message is too long (max 4000 characters)"),
        (json!({ "content": "ok", "client_id": "" }), "invalid client_id"),
        (
            json!({ "content": "ok", "client_id": "v5", "attachment_ids": (0..11).map(|i| format!("a{i}")).collect::<Vec<_>>() }),
            "too many attachments (max 10)",
        ),
    ] {
        let (status, body) = post_json(&client, &msgs_url, &alice.token, body).await;
        assert_eq!(status, 400, "expected 400 for {expected}: {body}");
        assert_eq!(body["error"], expected);
    }
    let (status, body) = post_json(
        &client,
        &format!("{base}/api/dms/missing-conv/messages"),
        &alice.token,
        json!({ "content": "x", "client_id": "missing1" }),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"], "conversation not found");
    // Rejected sends never notify the peer or create history rows.
    ws_assert_none(&mut bob_ws, 300, "peer event for rejected sends", |v| v["type"] == "dm.message").await;
    let (_, history) = get_json(&client, &msgs_url, &alice.token).await;
    assert_eq!(history.as_array().unwrap().len(), 3);

    // ------------------------------------- unauthorized / IDOR attempts (carol)
    let (status, body) = get_json(&client, &msgs_url, &carol.token).await;
    assert_eq!(status, 404, "non-participant must not read history: {body}");
    assert_eq!(body["error"], "conversation not found");
    let (status, body) = post_json(&client, &msgs_url, &carol.token, json!({ "content": "intrude", "client_id": "c1" })).await;
    assert_eq!(status, 404, "non-participant must not post: {body}");
    assert_eq!(body["error"], "conversation not found");
    let (status, body) = post_json(&client, &read_url, &carol.token, json!({})).await;
    assert_eq!(status, 404, "non-participant must not touch read state: {body}");
    assert_eq!(body["error"], "conversation not found");
    let (_, carol_dms) = get_json(&client, &dms_url, &carol.token).await;
    assert_eq!(carol_dms.as_array().unwrap().len(), 0);

    ws_send(
        &mut carol_ws,
        json!({ "type": "dm.send", "conversation_id": conv_id, "content": "intrude", "client_id": "carol1" }),
    )
    .await;
    let err = ws_wait_for(&mut carol_ws, "carol dm.error", |v| {
        v["type"] == "dm.error" && v["client_id"] == "carol1"
    })
    .await;
    assert_eq!(err["error"], "conversation not found");
    assert_eq!(err["conversation_id"], conv_id);
    ws_send(&mut carol_ws, json!({ "type": "dm.typing.start", "conversation_id": conv_id })).await;
    ws_assert_none(&mut bob_ws, 300, "non-participant typing relayed", |v| {
        v["type"] == "dm.typing" && v["conversation_id"] == conv_id
    })
    .await;

    // -------------------------------------------------- unfriend keeps history
    let (status, snap) = delete_json(&client, &format!("{base}/api/friends/{}", bob.id), &alice.token).await;
    assert_eq!(status, 200, "unfriend failed: {snap}");
    assert_eq!(snap["friends"].as_array().unwrap().len(), 0);

    ws_wait_for(&mut bob_ws, "bob unfriend friends.update", |v| {
        v["type"] == "friends.update" && v["friends"]["friends"].as_array().unwrap().is_empty()
    })
    .await;
    let b_unfriend = ws_wait_for(&mut bob_ws, "bob unfriend dms.update", |v| dms_can_send(v, &conv_id, false)).await;
    let uc = conversation(&b_unfriend, &conv_id).unwrap();
    assert_eq!(uc["last_message"]["content"], "rest msg", "history summary preserved after unfriend");
    ws_wait_for(&mut alice_ws, "alice unfriend friends.update", |v| {
        v["type"] == "friends.update" && v["friends"]["friends"].as_array().unwrap().is_empty()
    })
    .await;
    ws_wait_for(&mut alice_ws, "alice unfriend dms.update", |v| dms_can_send(v, &conv_id, false)).await;

    let (_, alice_dms) = get_json(&client, &dms_url, &alice.token).await;
    let ac = conversation(&alice_dms, &conv_id).expect("conversation kept after unfriend");
    assert_eq!(ac["can_send"], false);
    assert_eq!(ac["last_message"]["content"], "rest msg");
    assert_eq!(alice_dms.as_array().unwrap().len(), 1, "conversation must not be deleted on unfriend");
    let (status, history) = get_json(&client, &msgs_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(history.as_array().unwrap().len(), 3, "DM history must survive unfriending");
    let (status, history) = get_json(&client, &msgs_url, &bob.token).await;
    assert_eq!(status, 200);
    assert_eq!(history.as_array().unwrap().len(), 3);
    // Unfriending twice is idempotent.
    let (status, _) = delete_json(&client, &format!("{base}/api/friends/{}", bob.id), &alice.token).await;
    assert_eq!(status, 200);

    // Sending is now rejected in both directions (REST + WS).
    let (status, body) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "nope", "client_id": "u1" })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you can only message friends");
    ws_send(&mut bob_ws, json!({ "type": "dm.send", "conversation_id": conv_id, "content": "nope", "client_id": "u2" })).await;
    let err = ws_wait_for(&mut bob_ws, "bob unfriend send error", |v| {
        v["type"] == "dm.error" && v["client_id"] == "u2"
    })
    .await;
    assert_eq!(err["error"], "you can only message friends");
    ws_assert_none(&mut alice_ws, 300, "alice receives message after unfriend", |v| v["type"] == "dm.message").await;
    let (status, body) = post_json(&client, &dms_url, &alice.token, json!({ "user_id": bob.id })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you must be friends to start a direct message");
    ws_send(&mut alice_ws, json!({ "type": "dm.typing.start", "conversation_id": conv_id })).await;
    ws_assert_none(&mut bob_ws, 300, "typing after unfriend", |v| v["type"] == "dm.typing").await;

    let lookup = |name: &str| format!("{base}/api/users/lookup?username={name}");
    let (_, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(v["relationship"], "none");
    let (_, v) = get_json(&client, &lookup("alice"), &bob.token).await;
    assert_eq!(v["relationship"], "none");

    // ------------------------------------------- re-friend, then block privacy
    make_friends(&client, &base, &alice, &bob).await;
    let (_, alice_dms) = get_json(&client, &dms_url, &alice.token).await;
    let ac = conversation(&alice_dms, &conv_id).expect("same conversation after re-friend");
    assert_eq!(ac["can_send"], true);
    assert_eq!(alice_dms.as_array().unwrap().len(), 1);

    let (status, snap) = post_json(&client, &format!("{base}/api/blocks"), &alice.token, json!({ "user_id": bob.id })).await;
    assert_eq!(status, 200, "block failed: {snap}");
    assert!(has_user(&snap["blocked"], &bob.id));
    assert_eq!(snap["friends"].as_array().unwrap().len(), 0);

    ws_wait_for(&mut bob_ws, "bob block friends.update", |v| {
        v["type"] == "friends.update" && v["friends"]["friends"].as_array().unwrap().is_empty()
    })
    .await;
    ws_wait_for(&mut bob_ws, "bob block dms.update", |v| dms_can_send(v, &conv_id, false)).await;
    ws_wait_for(&mut alice_ws, "alice block friends.update", |v| {
        v["type"] == "friends.update" && v["friends"]["friends"].as_array().unwrap().is_empty()
    })
    .await;
    ws_wait_for(&mut alice_ws, "alice block dms.update", |v| dms_can_send(v, &conv_id, false)).await;

    // The blocked user learns nothing about the relationship state via lookup.
    let (_, v) = get_json(&client, &lookup("alice"), &bob.token).await;
    assert_eq!(v["relationship"], "none");
    assert!(v["request_id"].is_null());
    assert!(v["conversation_id"].is_null());
    let (_, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(v["relationship"], "blocked");

    // Block is enforced against existing conversation ids in both directions.
    let (status, body) = post_json(&client, &msgs_url, &bob.token, json!({ "content": "bypass", "client_id": "b1" })).await;
    assert_eq!(status, 403, "blocked user must not send via old conversation: {body}");
    assert_eq!(body["error"], "you cannot send messages in this conversation");
    let (status, body) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "bypass", "client_id": "b2" })).await;
    assert_eq!(status, 403, "blocker also cannot send while blocking: {body}");
    assert_eq!(body["error"], "you cannot send messages in this conversation");

    ws_send(&mut bob_ws, json!({ "type": "dm.send", "conversation_id": conv_id, "content": "bypass", "client_id": "b3" })).await;
    let err = ws_wait_for(&mut bob_ws, "bob blocked ws send error", |v| {
        v["type"] == "dm.error" && v["client_id"] == "b3"
    })
    .await;
    assert_eq!(err["error"], "you cannot send messages in this conversation");
    ws_assert_none(&mut alice_ws, 300, "alice receives blocked message", |v| v["type"] == "dm.message").await;

    let (status, body) = post_json(&client, &dms_url, &bob.token, json!({ "user_id": alice.id })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you cannot start a conversation with this user");
    let (status, body) = post_json(&client, &dms_url, &alice.token, json!({ "user_id": bob.id })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you cannot start a conversation with this user");
    let (status, body) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &bob.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you cannot send a friend request to this user");

    // History stays readable for the two participants only.
    let (status, history) = get_json(&client, &msgs_url, &bob.token).await;
    assert_eq!(status, 200, "blocked user keeps their own history view");
    assert_eq!(history.as_array().unwrap().len(), 3);
    let (status, history) = get_json(&client, &msgs_url, &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(history.as_array().unwrap().len(), 3);
    let (status, _) = get_json(&client, &msgs_url, &carol.token).await;
    assert_eq!(status, 404);
    let (_, bob_friends) = get_json(&client, &format!("{base}/api/friends"), &bob.token).await;
    assert_eq!(bob_friends["friends"].as_array().unwrap().len(), 0);
    assert_eq!(bob_friends["blocked"].as_array().unwrap().len(), 0);
    let (_, alice_friends) = get_json(&client, &format!("{base}/api/friends"), &alice.token).await;
    assert!(has_user(&alice_friends["blocked"], &bob.id));

    // Unblock: messaging still requires a fresh friendship.
    let (status, snap) = delete_json(&client, &format!("{base}/api/blocks/{}", bob.id), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(snap["blocked"].as_array().unwrap().len(), 0);
    let (_, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(v["relationship"], "none");
    let (_, v) = get_json(&client, &lookup("alice"), &bob.token).await;
    assert_eq!(v["relationship"], "none");
    let (status, body) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "still?", "client_id": "b4" })).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you can only message friends");

    // Bob can now send a new friend request; once accepted, the conversation works again.
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &bob.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 200, "request after unblock failed: {snap}");
    let req_id = snap["outgoing"][0]["id"].as_i64().unwrap();
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &alice.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    assert!(has_user(&snap["friends"], &bob.id));
    ws_wait_for(&mut bob_ws, "bob refriend dms.update can_send", |v| dms_can_send(v, &conv_id, true)).await;
    ws_wait_for(&mut alice_ws, "alice refriend dms.update can_send", |v| dms_can_send(v, &conv_id, true)).await;

    let (status, m4) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "back again", "client_id": "back1" })).await;
    assert_eq!(status, 200, "send after re-friend failed: {m4}");
    let b4 = ws_wait_for(&mut bob_ws, "bob receive back1", |v| dm_message_is(v, "back1").is_some()).await;
    assert_eq!(b4["message"]["content"], "back again");
    assert_eq!(b4["conversation"]["can_send"], true);
    assert_eq!(b4["conversation"]["unread"], 1);
    assert_eq!(b4["conversation"]["last_message"]["content"], "back again");

    // ------------------------------------- block cancels pending requests both ways
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &carol.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 200);
    let carol_req = snap["outgoing"][0]["id"].as_i64().unwrap();
    let (status, snap) = post_json(&client, &format!("{base}/api/blocks"), &alice.token, json!({ "user_id": carol.id })).await;
    assert_eq!(status, 200);
    assert!(has_user(&snap["blocked"], &carol.id));
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0, "block must cancel pending requests");

    let (_, carol_snap) = get_json(&client, &format!("{base}/api/friends"), &carol.token).await;
    assert_eq!(carol_snap["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(carol_snap["outgoing"].as_array().unwrap().len(), 0, "blocked user's outgoing request is cancelled");
    // Carol cannot accept the cancelled request or send a new one.
    let (status, _) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{carol_req}/accept"),
        &carol.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 404);
    let (status, body) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &carol.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "you cannot send a friend request to this user");
    // Unblocking does not resurrect the cancelled request.
    let (status, snap) = delete_json(&client, &format!("{base}/api/blocks/{}", carol.id), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(snap["blocked"].as_array().unwrap().len(), 0);
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);
    let (_, carol_snap) = get_json(&client, &format!("{base}/api/friends"), &carol.token).await;
    assert_eq!(carol_snap["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(carol_snap["outgoing"].as_array().unwrap().len(), 0);

    close_ws(&mut alice_ws).await;
    close_ws(&mut bob_ws).await;
    close_ws(&mut carol_ws).await;
    handle.stop().await;
}
