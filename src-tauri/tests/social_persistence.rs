//! Restart persistence and WebSocket reconnect state restoration for the
//! Friends & Direct Messages system.
#![cfg(feature = "host-edition")]

mod social_support;

use serde_json::json;
use siow_lib::server::start_server;
use social_support::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn social_state_and_dm_history_survive_restart_and_ws_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let handle = start_server(options(data_dir.clone(), 10, 1024 * 1024)).await.unwrap();
    let base = handle.info.local_url.clone();
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().unwrap();
    let first_invite = handle.info.active_invite_code.clone().unwrap();

    let alice = add_member(&client, &base, &owner_token, Some(&first_invite), "alice", "Alice").await;
    let bob = add_member(&client, &base, &owner_token, None, "bob", "Bob").await;
    let carol = add_member(&client, &base, &owner_token, None, "carol", "Carol").await;

    // Friendship + conversation + history before restart.
    make_friends(&client, &base, &alice, &bob).await;
    let conv = open_dm(&client, &base, &alice.token, &bob.id).await;
    let conv_id = conv["id"].as_str().unwrap().to_string();
    let msgs_url = format!("{base}/api/dms/{conv_id}/messages");

    let (status, m1) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "before restart 1", "client_id": "p1" })).await;
    assert_eq!(status, 200);
    let (status, m2) = post_json(&client, &msgs_url, &bob.token, json!({ "content": "before restart 2", "client_id": "p2" })).await;
    assert_eq!(status, 200);
    let (status, m3) = post_json(&client, &msgs_url, &alice.token, json!({ "content": "before restart 3", "client_id": "p3" })).await;
    assert_eq!(status, 200);
    let ids = [m1["id"].as_i64().unwrap(), m2["id"].as_i64().unwrap(), m3["id"].as_i64().unwrap()];

    // Bob has read only the first message; Alice has read everything.
    let read_url = format!("{base}/api/dms/{conv_id}/read");
    let (status, dto) = post_json(&client, &read_url, &bob.token, json!({ "message_id": ids[0] })).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 1, "bob should have exactly one unread message before restart");
    let (status, dto) = post_json(&client, &read_url, &alice.token, json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 0);

    // A pending friend request also has to survive the restart.
    let (status, snap) = post_json(
        &client,
        &format!("{base}/api/friends/requests"),
        &carol.token,
        json!({ "username": "alice" }),
    )
    .await;
    assert_eq!(status, 200);
    let carol_req = snap["outgoing"][0]["id"].as_i64().unwrap();

    // ------------------------------------------------------------ full restart
    handle.stop().await;
    let mut opts = options(data_dir.clone(), 10, 1024 * 1024);
    opts.bootstrap_owner = None; // owner already exists in the persisted DB
    let handle2 = start_server(opts).await.expect("restart should succeed");
    let base2 = handle2.info.local_url.clone();
    assert!(handle2.info.bootstrap_token.is_none());
    assert_eq!(
        handle2.state.db.meta_get("schema_version").unwrap().as_deref(),
        Some("7"),
        "schema version must stay at v7 after restart"
    );

    // Existing session tokens are still valid after restart...
    let (status, me) = get_json(&client, &format!("{base2}/api/me"), &alice.token).await;
    assert_eq!(status, 200);
    assert_eq!(me["user"]["id"], alice.id);
    // ...and logging in again yields a working second token.
    let res = client
        .post(format!("{base2}/api/auth/login"))
        .json(&json!({ "username": "bob", "password": "password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let login = json_body(res).await;
    let bob_token2 = login["token"].as_str().expect("login token").to_string();
    assert_eq!(login["user"]["id"], bob.id);

    // -------------------------------------------------- persisted REST snapshots
    let (status, alice_friends) = get_json(&client, &format!("{base2}/api/friends"), &alice.token).await;
    assert_eq!(status, 200);
    let af = alice_friends["friends"].as_array().unwrap();
    assert_eq!(af.len(), 1);
    assert_eq!(af[0]["user"]["id"], bob.id);
    assert_eq!(af[0]["conversation_id"], conv_id.as_str());
    let ai = alice_friends["incoming"].as_array().unwrap();
    assert_eq!(ai.len(), 1, "pending request must survive restart");
    assert_eq!(ai[0]["id"], carol_req);
    assert_eq!(ai[0]["user"]["id"], carol.id);
    assert_eq!(alice_friends["outgoing"].as_array().unwrap().len(), 0);

    let (_, bob_friends) = get_json(&client, &format!("{base2}/api/friends"), &bob_token2).await;
    let bf = bob_friends["friends"].as_array().unwrap();
    assert_eq!(bf.len(), 1);
    assert_eq!(bf[0]["user"]["id"], alice.id);
    assert_eq!(bf[0]["conversation_id"], conv_id.as_str());

    let (_, carol_friends) = get_json(&client, &format!("{base2}/api/friends"), &carol.token).await;
    let co = carol_friends["outgoing"].as_array().unwrap();
    assert_eq!(co.len(), 1);
    assert_eq!(co[0]["id"], carol_req);
    assert_eq!(co[0]["user"]["id"], alice.id);

    // Conversation list: same id, peer, last message and persisted unread count.
    let (status, bob_dms) = get_json(&client, &format!("{base2}/api/dms"), &bob_token2).await;
    assert_eq!(status, 200);
    assert_eq!(bob_dms.as_array().unwrap().len(), 1);
    let bc = conversation(&bob_dms, &conv_id).expect("bob conversation after restart");
    assert_eq!(bc["peer"]["id"], alice.id);
    assert_eq!(bc["can_send"], true);
    assert_eq!(bc["unread"], 1);
    assert_eq!(bc["last_message"]["id"], ids[2]);
    assert_eq!(bc["last_message"]["content"], "before restart 3");
    assert_eq!(bc["last_message"]["user"]["id"], alice.id);

    let (_, alice_dms) = get_json(&client, &format!("{base2}/api/dms"), &alice.token).await;
    let ac = conversation(&alice_dms, &conv_id).expect("alice conversation after restart");
    assert_eq!(ac["peer"]["id"], bob.id);
    assert_eq!(ac["unread"], 0);
    assert_eq!(ac["last_message"]["content"], "before restart 3");

    // Full history survives in order.
    let (status, history) = get_json(&client, &format!("{base2}/api/dms/{conv_id}/messages"), &alice.token).await;
    assert_eq!(status, 200);
    let hist = history.as_array().unwrap();
    assert_eq!(hist.len(), 3);
    assert_eq!(
        hist.iter().map(|m| m["content"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["before restart 1", "before restart 2", "before restart 3"]
    );
    assert_eq!(hist[0]["id"], ids[0]);
    assert_eq!(hist[2]["id"], ids[2]);

    // ------------------------------- WebSocket reconnect restores full state
    let (mut bob_ws, hello_b) = ws_hello(&base2, &bob_token2).await;
    let hb_friends = hello_b["friends"]["friends"].as_array().unwrap();
    assert_eq!(hb_friends.len(), 1);
    assert_eq!(hb_friends[0]["user"]["id"], alice.id);
    assert_eq!(hb_friends[0]["conversation_id"], conv_id.as_str());
    assert!(hello_b["friends"]["incoming"].as_array().unwrap().is_empty());
    assert!(hello_b["friends"]["outgoing"].as_array().unwrap().is_empty());
    let hb_dms = hello_b["dms"].as_array().unwrap();
    assert_eq!(hb_dms.len(), 1);
    assert_eq!(hb_dms[0]["id"], conv_id.as_str());
    assert_eq!(hb_dms[0]["peer"]["id"], alice.id);
    assert_eq!(hb_dms[0]["unread"], 1);
    assert_eq!(hb_dms[0]["can_send"], true);
    assert_eq!(hb_dms[0]["last_message"]["content"], "before restart 3");

    let (mut alice_ws, hello_a) = ws_hello(&base2, &alice.token).await;
    let ha_friends = hello_a["friends"]["friends"].as_array().unwrap();
    assert_eq!(ha_friends.len(), 1);
    assert_eq!(ha_friends[0]["user"]["id"], bob.id);
    let ha_incoming = hello_a["friends"]["incoming"].as_array().unwrap();
    assert_eq!(ha_incoming.len(), 1);
    assert_eq!(ha_incoming[0]["id"], carol_req);
    let ha_dms = hello_a["dms"].as_array().unwrap();
    assert_eq!(ha_dms.len(), 1);
    assert_eq!(ha_dms[0]["id"], conv_id.as_str());
    assert_eq!(ha_dms[0]["peer"]["id"], bob.id);
    assert_eq!(ha_dms[0]["unread"], 0);

    // Live presence is reflected in social snapshots while sockets are connected.
    let (_, bob_friends_live) = get_json(&client, &format!("{base2}/api/friends"), &bob_token2).await;
    assert_eq!(bob_friends_live["friends"][0]["user"]["online"], true);
    assert_eq!(bob_friends_live["friends"][0]["user"]["presence"], "online");

    // Realtime messaging works again after reconnect and updates persisted state.
    ws_send(
        &mut bob_ws,
        json!({ "type": "dm.send", "conversation_id": conv_id, "content": "after restart", "client_id": "p4" }),
    )
    .await;
    let a_evt = ws_wait_for(&mut alice_ws, "alice receives post-restart message", |v| {
        v["type"] == "dm.message" && v["message"]["client_id"] == "p4"
    })
    .await;
    assert_eq!(a_evt["message"]["content"], "after restart");
    assert_eq!(a_evt["message"]["user"]["id"], bob.id);
    assert_eq!(a_evt["conversation"]["unread"], 1);
    assert_eq!(a_evt["conversation"]["last_message"]["content"], "after restart");
    let b_echo = ws_wait_for(&mut bob_ws, "bob echo post-restart message", |v| {
        v["type"] == "dm.message" && v["message"]["client_id"] == "p4"
    })
    .await;
    assert_eq!(b_echo["conversation"]["unread"], 1, "bob still has the unread pre-restart message");

    // Reading clears the persisted unread count.
    let (status, dto) = post_json(&client, &format!("{base2}/api/dms/{conv_id}/read"), &alice.token, json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(dto["unread"], 0);
    let (_, alice_dms2) = get_json(&client, &format!("{base2}/api/dms"), &alice.token).await;
    assert_eq!(conversation(&alice_dms2, &conv_id).unwrap()["unread"], 0);

    // The pending request received before the restart can still be accepted.
    let (status, snap) = post_json(
        &client,
        &format!("{base2}/api/friends/requests/{carol_req}/accept"),
        &alice.token,
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "accepting a pre-restart request failed: {snap}");
    assert!(has_user(&snap["friends"], &bob.id));
    assert!(has_user(&snap["friends"], &carol.id));
    assert_eq!(snap["incoming"].as_array().unwrap().len(), 0);
    let (_, carol_friends2) = get_json(&client, &format!("{base2}/api/friends"), &carol.token).await;
    assert!(has_user(&carol_friends2["friends"], &alice.id));

    close_ws(&mut bob_ws).await;
    close_ws(&mut alice_ws).await;
    handle2.stop().await;
}
