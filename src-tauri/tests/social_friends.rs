//! Friends & discovery integration tests: exact-username lookup, friend
//! requests (send / auto-accept / accept / decline / cancel), duplicate and
//! self rejection, blocking cancellations, and live WebSocket fan-out.
#![cfg(feature = "host-edition")]

mod social_support;

use serde_json::{json, Value};
use social_support::*;

async fn friend_update_with<F: Fn(&Value) -> bool>(ws: &mut Ws, what: &str, pred: F) -> Value {
    let evt = ws_wait_for(ws, what, |v| {
        v["type"] == "friends.update" && v["friends"].is_object() && pred(&v["friends"])
    })
    .await;
    evt["friends"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn friends_discovery_requests_live_sync_and_auto_accept() {
    let (handle, _dir, base, alice, bob, carol) = social_fixture().await;
    let client = http();

    // ------------------------------------------------ auth required everywhere
    for (method, path, body) in [
        ("GET", "/api/friends".to_string(), None),
        ("POST", "/api/friends/requests".to_string(), Some(json!({"username": "bob"}))),
        ("POST", "/api/friends/requests/1/accept".to_string(), Some(json!({}))),
        ("POST", "/api/friends/requests/1/decline".to_string(), Some(json!({}))),
        ("DELETE", "/api/friends/requests/1".to_string(), None),
        ("DELETE", format!("/api/friends/{}", bob.id), None),
        ("POST", "/api/blocks".to_string(), Some(json!({"user_id": bob.id}))),
        ("DELETE", format!("/api/blocks/{}", bob.id), None),
        ("GET", "/api/users/lookup?username=bob".to_string(), None),
        ("GET", "/api/dms".to_string(), None),
        ("POST", "/api/dms".to_string(), Some(json!({"user_id": bob.id}))),
        ("GET", "/api/dms/conv-x/messages".to_string(), None),
        ("POST", "/api/dms/conv-x/messages".to_string(), Some(json!({"content": "x", "client_id": "x"}))),
        ("POST", "/api/dms/conv-x/read".to_string(), Some(json!({}))),
    ] {
        let url = format!("{base}{path}");
        let req = match method {
            "GET" => client.get(&url),
            "POST" => client.post(&url).json(&body.unwrap_or(json!({}))),
            "DELETE" => client.delete(&url),
            other => panic!("unsupported method {other}"),
        };
        let res = req.send().await.unwrap();
        assert_eq!(res.status(), 401, "{method} {path} must require authentication");
    }

    // ------------------------------------------------ exact-username lookup only
    let lookup = |name: &str| format!("{base}/api/users/lookup?username={name}");

    let (status, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(v["user"]["id"], bob.id);
    assert_eq!(v["user"]["username"], "bob");
    assert_eq!(v["relationship"], "none");
    assert!(v["request_id"].is_null());
    assert!(v["conversation_id"].is_null());
    // Username lookup is exact (case-insensitive) — never fuzzy.
    let (status, v) = get_json(&client, &lookup("BOB"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(v["user"]["id"], bob.id);
    let (status, v) = get_json(&client, &lookup("bo"), &alice.token).await;
    assert_eq!(status, 404, "partial usernames must not resolve: {v}");
    assert_eq!(v["error"], "user not found");
    let (status, _) = get_json(&client, &lookup(""), &alice.token).await;
    assert_eq!(status, 400);
    let (status, _) = get_json(&client, &lookup("nobody"), &alice.token).await;
    assert_eq!(status, 404);
    let (status, v) = get_json(&client, &lookup("alice"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(v["relationship"], "self");
    // A raw username with an @ prefix or whitespace is cleaned, not treated as a search.
    let (status, v) = get_json(&client, &lookup("%40bob"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(v["user"]["id"], bob.id);

    // Empty initial snapshot.
    let (status, snap) = get_json(&client, &format!("{base}/api/friends"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(snap["friends"].as_array().unwrap().len(), 0);
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(snap["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(snap["blocked"].as_array().unwrap().len(), 0);

    // ------------------------------------------------------- websocket sessions
    let (mut alice_ws, hello_a) = ws_hello(&base, &alice.token).await;
    let (mut bob_ws, hello_b) = ws_hello(&base, &bob.token).await;
    let (mut carol_ws, hello_c) = ws_hello(&base, &carol.token).await;
    for hello in [&hello_a, &hello_b, &hello_c] {
        assert_eq!(hello["friends"]["friends"].as_array().unwrap().len(), 0);
        assert_eq!(hello["dms"].as_array().unwrap().len(), 0);
    }

    // ---------------------------------------------- alice sends bob a request
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "bob" }),
    )
    .await;
    assert_eq!(status, 200, "send request failed: {snap}");
    let outgoing = snap["outgoing"].as_array().unwrap();
    assert_eq!(outgoing.len(), 1);
    assert_eq!(outgoing[0]["user"]["id"], bob.id);
    assert_eq!(outgoing[0]["user"]["username"], "bob");
    assert_eq!(outgoing[0]["direction"], "outgoing");
    assert_eq!(snap["friends"].as_array().unwrap().len(), 0);
    let req_id = outgoing[0]["id"].as_i64().unwrap();

    let a_snap = friend_update_with(&mut alice_ws, "alice outgoing update", |f| {
        f["outgoing"].as_array().map(|a| a.iter().any(|r| r["id"] == req_id)).unwrap_or(false)
    })
    .await;
    assert_eq!(a_snap["friends"].as_array().unwrap().len(), 0);
    assert_eq!(a_snap["incoming"].as_array().unwrap().len(), 0);

    let b_snap = friend_update_with(&mut bob_ws, "bob incoming update", |f| {
        f["incoming"].as_array().map(|a| a.iter().any(|r| r["id"] == req_id)).unwrap_or(false)
    })
    .await;
    assert_eq!(b_snap["incoming"][0]["user"]["id"], alice.id);
    assert_eq!(b_snap["incoming"][0]["direction"], "incoming");
    assert_eq!(b_snap["friends"].as_array().unwrap().len(), 0);

    // Lookup reflects the pending direction for both sides.
    let (_, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(v["relationship"], "outgoing");
    assert_eq!(v["request_id"], req_id);
    let (_, v) = get_json(&client, &lookup("alice"), &bob.token).await;
    assert_eq!(v["relationship"], "incoming");
    assert_eq!(v["request_id"], req_id);

    // Duplicate send is idempotent: same request id, no second row, recipient not re-notified.
    let (status, dup) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "bob" }),
    )
    .await;
    assert_eq!(status, 200, "duplicate request should be idempotent: {dup}");
    assert_eq!(dup["outgoing"].as_array().unwrap().len(), 1);
    assert_eq!(dup["outgoing"][0]["id"], req_id);
    friend_update_with(&mut alice_ws, "alice duplicate echo", |f| {
        f["outgoing"].as_array().map(|a| a.len() == 1 && a[0]["id"] == req_id).unwrap_or(false)
    })
    .await;
    ws_assert_none(&mut bob_ws, 350, "second incoming update on duplicate", |v| {
        v["type"] == "friends.update"
    })
    .await;

    // Requests cannot be answered by anyone except the recipient.
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &carol.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 404, "third party must not accept: {v}");
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &alice.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 404, "sender must not accept own request: {v}");
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/decline"),
        &carol.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 404, "third party must not decline: {v}");

    // ----------------------------------------------------------- bob accepts
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "accept failed: {snap}");
    assert!(has_user(&snap["friends"], &alice.id));
    assert_eq!(snap["friends"].as_array().unwrap().len(), 1);
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);

    friend_update_with(&mut bob_ws, "bob friend update", |f| has_user(&f["friends"], &alice.id)).await;
    friend_update_with(&mut alice_ws, "alice friend update", |f| has_user(&f["friends"], &bob.id)).await;

    // Re-accepting while still friends is idempotent.
    let (status, again) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{req_id}/accept"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "idempotent re-accept failed: {again}");
    assert_eq!(again["friends"].as_array().unwrap().len(), 1);

    let (_, v) = get_json(&client, &lookup("bob"), &alice.token).await;
    assert_eq!(v["relationship"], "friends");
    let (_, v) = get_json(&client, &lookup("alice"), &bob.token).await;
    assert_eq!(v["relationship"], "friends");

    // Duplicate friendship / self / unknown rejections.
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "bob" }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(v["error"], "you are already friends");
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(v["error"], "you cannot add yourself as a friend");
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "ghost_user" }),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(v["error"], "user not found");
    let (status, v) = post_json(
        &client,
        &format!("{base}/api/blocks"),
        &alice.token,
        json!({ "user_id": alice.id }),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(v["error"], "you cannot block yourself");

    // -------------------------------------------- auto-accept on reverse request
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &carol.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 200, "carol request failed: {snap}");
    let carol_req_id = snap["outgoing"][0]["id"].as_i64().unwrap();
    // Alice sees the incoming request live.
    friend_update_with(&mut alice_ws, "alice incoming carol", |f| {
        f["incoming"].as_array().map(|a| a.iter().any(|r| r["id"] == carol_req_id)).unwrap_or(false)
    })
    .await;
    // When Alice asks Carol back, the pending reverse request auto-accepts.
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &alice.token,
        json!({ "username": "carol" }),
    )
    .await;
    assert_eq!(status, 200, "auto-accept failed: {snap}");
    assert!(has_user(&snap["friends"], &bob.id));
    assert!(has_user(&snap["friends"], &carol.id));
    assert_eq!(snap["friends"].as_array().unwrap().len(), 2);
    assert_eq!(snap["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);

    let a_snap = friend_update_with(&mut alice_ws, "alice auto-accept update", |f| {
        has_user(&f["friends"], &carol.id)
    })
    .await;
    assert_eq!(a_snap["incoming"].as_array().unwrap().len(), 0);
    let c_snap = friend_update_with(&mut carol_ws, "carol auto-accept update", |f| {
        has_user(&f["friends"], &alice.id)
    })
    .await;
    assert_eq!(c_snap["friends"].as_array().unwrap().len(), 1);
    assert_eq!(c_snap["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(c_snap["incoming"].as_array().unwrap().len(), 0);

    // ---------------------------------------------------------- decline flow
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &carol.token,
        json!({ "username": "bob" }),
    )
    .await;
    assert_eq!(status, 200);
    let bc_req = snap["outgoing"][0]["id"].as_i64().unwrap();
    friend_update_with(&mut bob_ws, "bob incoming carol", |f| {
        f["incoming"].as_array().map(|a| a.iter().any(|r| r["id"] == bc_req)).unwrap_or(false)
    })
    .await;

    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{bc_req}/decline"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "decline failed: {snap}");
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);
    assert!(!has_user(&snap["friends"], &carol.id));
    friend_update_with(&mut bob_ws, "bob declined update", |f| f["incoming"].as_array().unwrap().is_empty()).await;
    let c_snap = friend_update_with(&mut carol_ws, "carol declined update", |f| {
        f["outgoing"].as_array().unwrap().is_empty()
    })
    .await;
    assert!(has_user(&c_snap["friends"], &alice.id));
    assert!(!has_user(&c_snap["friends"], &bob.id));
    // Declining again is idempotent.
    let (status, _) = post_json(
        &client,
        &format!("{base}/api/friends/requests/{bc_req}/decline"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200);

    // ----------------------------------------------------------- cancel flow
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &bob.token,
        json!({ "username": "carol" }),
    )
    .await;
    assert_eq!(status, 200);
    let cb_req = snap["outgoing"][0]["id"].as_i64().unwrap();
    friend_update_with(&mut carol_ws, "carol incoming bob", |f| {
        f["incoming"].as_array().map(|a| a.iter().any(|r| r["id"] == cb_req)).unwrap_or(false)
    })
    .await;

    // Only the sender may cancel.
    let (status, v) = delete_json(
        &client,
        &format!("{base}/api/friends/requests/{cb_req}"),
        &carol.token,
    )
    .await;
    assert_eq!(status, 404, "recipient must not cancel: {v}");

    let (status, snap) = delete_json(
        &client,
        &format!("{base}/api/friends/requests/{cb_req}"),
        &bob.token,
    )
    .await;
    assert_eq!(status, 200, "cancel failed: {snap}");
    assert_eq!(snap["outgoing"].as_array().unwrap().len(), 0);
    friend_update_with(&mut carol_ws, "carol cancelled update", |f| {
        f["incoming"].as_array().unwrap().is_empty()
    })
    .await;

    // Pending requests never create a friendship or a conversation.
    let (_, snap) = get_json(&client, &format!("{base}/api/friends"), &bob.token).await;
    assert_eq!(snap["friends"].as_array().unwrap().len(), 1);
    assert_eq!(snap["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);
    let (_, dms) = get_json(&client, &format!("{base}/api/dms"), &bob.token).await;
    assert_eq!(dms.as_array().unwrap().len(), 0);

    close_ws(&mut alice_ws).await;
    close_ws(&mut bob_ws).await;
    close_ws(&mut carol_ws).await;
    handle.stop().await;
}
