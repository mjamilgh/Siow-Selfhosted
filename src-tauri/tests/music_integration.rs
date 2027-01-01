//! End-to-end tests for the server-hosted music bot: real WebRTC audio
//! delivery, queue semantics, repeat modes and live radio streams.
#![cfg(feature = "host-edition")]

mod music_common;

use std::time::Duration;

use music_common::*;
use serde_json::{json, Value};
use siow_lib::server::models::MusicOptions;

const T: Duration = Duration::from_secs(10);

fn music_revisions(events: &[Value], channel_id: &str) -> Vec<u64> {
    events
        .iter()
        .filter(|e| {
            e["type"]
                .as_str()
                .map(|t| t.starts_with("music."))
                .unwrap_or(false)
                && e["channel_id"] == channel_id
                // Direct replies to an explicit state query echo the current
                // revision; they are not new broadcast events.
                && e["query"] != true
        })
        .map(|e| assert_music_event(e, channel_id, e["type"].as_str().unwrap()))
        .collect()
}

/// Returns a matching event already recorded on the socket, or waits for it.
async fn seen_or_wait_music<F: Fn(&Value) -> bool>(
    ws: &mut WsClient,
    channel_id: &str,
    kind: &str,
    what: &str,
    timeout: Duration,
    pred: F,
) -> Value {
    if let Some(found) = ws
        .seen
        .iter()
        .find(|v| v["type"] == kind && v["channel_id"] == channel_id && pred(v))
    {
        return found.clone();
    }
    ws.wait_music_where(channel_id, kind, what, timeout, pred).await
}

/// Returns a matching event already recorded on the socket, or waits for it.
async fn seen_or_wait<F: Fn(&Value) -> bool>(
    ws: &mut WsClient,
    what: &str,
    timeout: Duration,
    pred: F,
) -> Value {
    if let Some(found) = ws.seen.iter().find(|v| pred(v)) {
        return found.clone();
    }
    ws.wait_for(what, timeout, pred).await
}

fn assert_strictly_increasing(revs: &[u64]) {
    for pair in revs.windows(2) {
        assert!(
            pair[1] > pair[0],
            "music event revisions must be strictly increasing: {revs:?}"
        );
    }
}

// ============================================================== WebRTC audio

#[tokio::test]
async fn webrtc_bot_delivers_real_opus_audio_to_listener() {
    let routes = new_routes();
    let wav = make_wav(44_100, 1, 2.0, 440.0);
    add_route(&routes, "/tone.wav", FixedRoute::ok("audio/wav", wav));
    let addr = spawn_fixture(routes).await;
    let url = fixture_url(addr, "/tone.wav");

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let channel_id = create_voice_channel(&client, &server.base, &token, "Music Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    let hello = ws
        .wait_for("hello", T, |v| v["type"] == "hello")
        .await;
    assert_eq!(hello["music"]["channels"], json!({}));

    ws.send(json!({ "type": "voice.join", "channel_id": channel_id }));
    ws.wait_for("voice.room with owner", T, |v| {
        v["type"] == "voice.room"
            && v["room"]["channel_id"] == channel_id.as_str()
            && v["room"]["members"].as_array().map(|m| m.len()) == Some(1)
    })
    .await;

    let (pc, stats) = attach_listener(&mut ws).await;

    ws.send(json!({
        "type": "music.play",
        "channel_id": channel_id,
        "url": url,
    }));
    // The bot joins the voice room as a visible member named "Siow Music".
    let rv = ws
        .wait_for("bot joined voice room", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["members"]
                    .as_array()
                    .map(|m| {
                        m.iter().any(|u| {
                            u["user"]["id"] == MUSIC_BOT_ID
                                && u["user"]["display_name"] == "Siow Music"
                        })
                    })
                    .unwrap_or(false)
        })
        .await;
    assert_eq!(
        rv["room"]["members"].as_array().map(|m| m.len()),
        Some(2),
        "owner + bot must be room members"
    );

    let started = ws
        .wait_music_where(&channel_id, "music.track.started", "first track", T, |_| true)
        .await;
    let rev_started = assert_music_event(&started, &channel_id, "music.track.started");
    assert_eq!(started["state"]["active"], true);
    assert_eq!(started["state"]["status"], "loading");
    assert_eq!(started["track"]["title"], "tone");
    assert_eq!(started["track"]["requested_by"]["id"], owner["user"]["id"]);
    assert_eq!(started["track"]["is_live"], false);
    let track_id = started["track"]["id"].as_str().unwrap().to_string();
    assert!(track_id.starts_with("trk-"));

    let _offer_sdp = send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;

    let playing = ws
        .wait_music_where(&channel_id, "music.state", "playing", T, |v| {
            v["state"]["status"] == "playing"
        })
        .await;
    let rev_playing = assert_music_event(&playing, &channel_id, "music.state");
    assert!(rev_playing > rev_started);
    assert_eq!(playing["state"]["listeners"], 1);
    assert_eq!(playing["state"]["current_track"]["id"], track_id.as_str());

    // 2 second track: natural end after ~100 frames of 20 ms.
    let ended = ws
        .wait_music_where(&channel_id, "music.track.ended", "natural end", T, |v| {
            v["track_id"] == track_id.as_str() && v["reason"] == "ended"
        })
        .await;
    assert_music_event(&ended, &channel_id, "music.track.ended");
    assert_eq!(ended["state"]["current_track"], Value::Null);

    let idle = ws
        .wait_music_where(&channel_id, "music.state", "idle", T, |v| {
            v["state"]["status"] == "idle" && v["state"]["current_track"].is_null()
        })
        .await;
    assert_music_event(&idle, &channel_id, "music.state");
    assert_eq!(idle["state"]["queue"], json!([]));

    // The SDP answer is sendonly for the music audio m-line, advertises an
    // SSRC and carries the siow-music msid.
    let answer = ws.answer_sdp.clone().expect("bot must send an SDP answer");
    let audio = audio_mline(&answer);
    assert!(audio.contains("m=audio"), "answer has audio m-line: {answer}");
    assert!(
        audio.contains("a=sendonly"),
        "audio m-line must be sendonly in answer:\n{audio}"
    );
    assert!(
        audio.contains("a=ssrc:"),
        "audio m-line must advertise an SSRC:\n{audio}"
    );
    assert!(
        audio.contains("a=msid:siow-music"),
        "audio m-line must carry the music msid:\n{audio}"
    );

    // Real decoded Opus audio: non-silent frames from the 440 Hz tone.
    {
        let s = stats.lock().unwrap();
        assert!(
            s.frames >= 60,
            "expected at least 60 decoded 20 ms Opus frames, got {}",
            s.frames
        );
        assert!(
            s.loud_frames >= 50,
            "expected non-silent decoded audio frames, got {}/{} loud (max rms {})",
            s.loud_frames,
            s.frames,
            s.max_rms
        );
        assert!(s.max_rms > 0.1, "decoded tone amplitude too low: {}", s.max_rms);
    }

    // No music event may leak the source URL (voice.signal SDP legitimately
    // carries extmap URLs, so only music.* events are inspected).
    let music_only: Vec<&Value> = ws
        .seen
        .iter()
        .filter(|e| e["type"].as_str().map(|t| t.starts_with("music.")).unwrap_or(false))
        .collect();
    let serialized = serde_json::to_string(&music_only).unwrap();
    assert!(!serialized.contains("tone.wav"), "source URL leaked in events");
    assert!(!serialized.contains("http://"), "source URL leaked in events");
    assert!(!serialized.contains("127.0.0.1"), "source host leaked in events");

    // Events for this channel carry strictly increasing revisions.
    let mut music_events = ws.seen.clone();
    music_events.retain(|e| {
        e["type"].as_str().map(|t| t.starts_with("music.")).unwrap_or(false)
    });
    let kinds: Vec<&str> = music_events
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert!(kinds.contains(&"music.bot.joined"), "kinds: {kinds:?}");
    assert!(kinds.contains(&"music.track.started"), "kinds: {kinds:?}");
    assert!(kinds.contains(&"music.track.ended"), "kinds: {kinds:?}");
    let revs = music_revisions(&ws.seen, &channel_id);
    assert!(revs.len() >= 5, "expected several music events, got {revs:?}");
    assert_strictly_increasing(&revs);

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ================================================================== queue ops

#[tokio::test]
async fn queue_operations_and_auto_advance() {
    let routes = new_routes();
    add_route(&routes, "/a.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 1.2, 440.0)));
    add_route(&routes, "/b.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.6, 660.0)));
    add_route(&routes, "/c.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 2, 0.6, 880.0)));
    add_route(&routes, "/d.wav", FixedRoute::ok("audio/wav", make_wav(22_050, 1, 0.6, 550.0)));
    let addr = spawn_fixture(routes).await;
    let url = |p: &str| fixture_url(addr, p);

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let channel_id = create_voice_channel(&client, &server.base, &token, "Queue Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    ws.send(json!({ "type": "voice.join", "channel_id": channel_id }));
    ws.wait_for("joined voice", T, |v| v["type"] == "voice.room").await;
    let (pc, stats) = attach_listener(&mut ws).await;

    ws.send(json!({
        "type": "music.play",
        "channel_id": channel_id,
        "url": url("/a.wav"),
    }));
    let started = ws
        .wait_music_where(&channel_id, "music.track.started", "track a", T, |_| true)
        .await;
    assert_eq!(started["track"]["title"], "a");
    let id_a = started["track"]["id"].as_str().unwrap().to_string();

    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    ws.wait_music_where(&channel_id, "music.state", "playing a", T, |v| {
        v["state"]["status"] == "playing"
            && v["state"]["current_track"]["id"] == id_a.as_str()
    })
    .await;

    let queue_titles = |v: &Value| -> Vec<String> {
        v["state"]["queue"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["title"].as_str().unwrap().to_string())
            .collect()
    };

    // Add B then C to the end of the queue.
    ws.send(json!({ "type": "music.queue_add", "channel_id": channel_id, "url": url("/b.wav") }));
    let q1 = ws
        .wait_music_where(&channel_id, "music.queue.updated", "queue [b]", T, |v| {
            queue_titles(v) == ["b"]
        })
        .await;
    assert_eq!(assert_music_event(&q1, &channel_id, "music.queue.updated"), q1["revision"]);
    let id_b = q1["state"]["queue"][0]["id"].as_str().unwrap().to_string();

    ws.send(json!({ "type": "music.queue_add", "channel_id": channel_id, "url": url("/c.wav") }));
    let q2 = ws
        .wait_music_where(&channel_id, "music.queue.updated", "queue [b, c]", T, |v| {
            queue_titles(v) == ["b", "c"]
        })
        .await;
    let id_c = q2["state"]["queue"][1]["id"].as_str().unwrap().to_string();
    assert_ne!(id_c, id_b);

    // Play Next inserts D at the front of the queue.
    ws.send(json!({ "type": "music.next", "channel_id": channel_id, "url": url("/d.wav") }));
    let q3 = ws
        .wait_music_where(&channel_id, "music.queue.updated", "queue [d, b, c]", T, |v| {
            queue_titles(v) == ["d", "b", "c"]
        })
        .await;
    let id_d = q3["state"]["queue"][0]["id"].as_str().unwrap().to_string();

    // Remove D from the queue.
    ws.send(json!({ "type": "music.remove", "channel_id": channel_id, "track_id": id_d }));
    ws.wait_music_where(&channel_id, "music.queue.updated", "queue [b, c]", T, |v| {
        queue_titles(v) == ["b", "c"]
    })
    .await;

    // Removing an unknown track is an error, not a state change.
    let before_err = ws.seen.clone();
    ws.send(json!({ "type": "music.remove", "channel_id": channel_id, "track_id": "trk-nope" }));
    let err = ws.wait_music_error(T, "track_not_found").await;
    assert_eq!(err["type"], "error");
    assert!(err["message"].as_str().unwrap().contains("not found"));
    assert_eq!(ws.seen.len(), before_err.len() + 1, "error must not emit music events");

    // A state query returns the full snapshot with the current revision.
    ws.drain_for(50).await;
    let last_rev = music_revisions(&ws.seen, &channel_id).last().copied().unwrap();
    ws.send(json!({ "type": "music.state", "channel_id": channel_id }));
    let snap = ws
        .wait_music_where(&channel_id, "music.state", "query reply", T, |v| {
            v["state"]["revision"] == last_rev
                && v["state"]["current_track"]["id"] == id_a.as_str()
                && v["state"]["queue"].as_array().map(|q| q.len()) == Some(2)
        })
        .await;
    assert_eq!(snap["revision"], last_rev);
    assert_eq!(snap["state"]["current_track"]["title"], "a");
    assert_eq!(snap["state"]["current_track"]["requested_by"]["display_name"], "Owner");
    assert_eq!(queue_titles(&snap), ["b", "c"]);
    // B and C were queued, never started while A is current.
    assert!(!ws.seen.iter().any(|e| e["type"] == "music.track.started"
        && e["track"]["title"] != "a"));

    // A ends -> B starts -> B ends -> C starts -> C ends -> idle.
    let a_end = ws
        .wait_music_where(&channel_id, "music.track.ended", "a ended", T, |v| {
            v["track_id"] == id_a.as_str() && v["reason"] == "ended"
        })
        .await;
    assert_eq!(a_end["state"]["current_track"], Value::Null);

    let b_start = ws
        .wait_music_where(&channel_id, "music.track.started", "b started", T, |v| {
            v["track"]["title"] == "b"
        })
        .await;
    assert_eq!(b_start["track"]["id"], id_b.as_str());
    assert_eq!(b_start["state"]["queue"].as_array().map(|q| q.len()), Some(1));
    assert_eq!(b_start["state"]["queue"][0]["title"], "c");

    ws.wait_music_where(&channel_id, "music.track.ended", "b ended", T, |v| {
        v["track_id"] == id_b.as_str() && v["reason"] == "ended"
    })
    .await;
    let c_start = ws
        .wait_music_where(&channel_id, "music.track.started", "c started", T, |v| {
            v["track"]["title"] == "c"
        })
        .await;
    assert_eq!(c_start["track"]["id"], id_c.as_str());
    assert_eq!(c_start["state"]["queue"], json!([]));

    ws.wait_music_where(&channel_id, "music.track.ended", "c ended", T, |v| {
        v["track_id"] == id_c.as_str() && v["reason"] == "ended"
    })
    .await;
    let final_state = ws
        .wait_music_where(&channel_id, "music.state", "idle after c", T, |v| {
            v["state"]["status"] == "idle" && v["state"]["current_track"].is_null()
        })
        .await;
    assert_eq!(final_state["state"]["queue"], json!([]));
    assert_eq!(final_state["state"]["active"], true);

    // A(1.2s) + B(0.6s) + C(0.6s) = 2.4s of real decoded audio.
    {
        let s = stats.lock().unwrap();
        assert!(s.frames >= 90, "expected >= 90 decoded frames, got {}", s.frames);
        assert!(s.loud_frames >= 60, "expected loud decoded frames, got {}/{}", s.loud_frames, s.frames);
    }

    let revs = music_revisions(&ws.seen, &channel_id);
    assert!(revs.len() >= 12, "expected full event stream, got {revs:?}");
    assert_strictly_increasing(&revs);
    // The only music_error is the intentional unknown-track removal above.
    assert!(ws
        .seen
        .iter()
        .filter(|e| e["type"] == "error" && e["code"] == "music_error")
        .all(|e| e["reason"] == "track_not_found"));

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ================================================================ repeat mode

#[tokio::test]
async fn repeat_one_and_repeat_all_for_finite_tracks() {
    let routes = new_routes();
    add_route(&routes, "/a.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.7, 440.0)));
    add_route(&routes, "/b.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.7, 660.0)));
    let addr = spawn_fixture(routes).await;
    let url = |p: &str| fixture_url(addr, p);

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let channel_id = create_voice_channel(&client, &server.base, &token, "Repeat Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    ws.send(json!({ "type": "voice.join", "channel_id": channel_id }));
    ws.wait_for("joined voice", T, |v| v["type"] == "voice.room").await;
    let (pc, _stats) = attach_listener(&mut ws).await;

    ws.send(json!({ "type": "music.play", "channel_id": channel_id, "url": url("/a.wav") }));
    let started = ws
        .wait_music_where(&channel_id, "music.track.started", "a #1", T, |_| true)
        .await;
    let id_a1 = started["track"]["id"].as_str().unwrap().to_string();

    // Repeat current before the first track finishes, and queue B.
    ws.send(json!({ "type": "music.repeat", "channel_id": channel_id, "mode": "one" }));
    let rep1 = ws
        .wait_music_where(&channel_id, "music.state", "repeat one", T, |v| {
            v["state"]["repeat"] == "one" && v["repeat"] == "one"
        })
        .await;
    assert_eq!(assert_music_event(&rep1, &channel_id, "music.state"), rep1["revision"]);
    ws.send(json!({ "type": "music.queue_add", "channel_id": channel_id, "url": url("/b.wav") }));
    let q = ws
        .wait_music_where(&channel_id, "music.queue.updated", "b queued", T, |v| {
            v["state"]["queue"].as_array().map(|q| q.len()) == Some(1)
        })
        .await;
    assert_eq!(q["state"]["queue"][0]["title"], "b");

    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    ws.wait_music_where(&channel_id, "music.state", "playing a", T, |v| {
        v["state"]["status"] == "playing"
            && v["state"]["current_track"]["id"] == id_a1.as_str()
    })
    .await;

    // First natural end repeats A under a new track id; the queue is untouched.
    ws.wait_music_where(&channel_id, "music.track.ended", "a #1 ended", T, |v| {
        v["track_id"] == id_a1.as_str() && v["reason"] == "ended"
    })
    .await;
    let again = ws
        .wait_music_where(&channel_id, "music.track.started", "a #2", T, |v| {
            v["track"]["title"] == "a" && v["track"]["id"] != id_a1.as_str()
        })
        .await;
    let id_a2 = again["track"]["id"].as_str().unwrap().to_string();
    assert_eq!(again["state"]["queue"].as_array().map(|q| q.len()), Some(1));
    assert_eq!(again["state"]["queue"][0]["title"], "b");

    // Switch to repeat queue: A #2 ends normally -> B plays.
    ws.send(json!({ "type": "music.repeat", "channel_id": channel_id, "mode": "all" }));
    ws.wait_music_where(&channel_id, "music.state", "repeat all", T, |v| {
        v["state"]["repeat"] == "all" && v["repeat"] == "all"
    })
    .await;
    ws.wait_music_where(&channel_id, "music.track.ended", "a #2 ended", T, |v| {
        v["track_id"] == id_a2.as_str() && v["reason"] == "ended"
    })
    .await;
    let b_start = ws
        .wait_music_where(&channel_id, "music.track.started", "b started", T, |v| {
            v["track"]["title"] == "b"
        })
        .await;
    let id_b = b_start["track"]["id"].as_str().unwrap().to_string();

    // B ends -> queue is empty, repeat all refills from history (A and B).
    ws.wait_music_where(&channel_id, "music.track.ended", "b ended", T, |v| {
        v["track_id"] == id_b.as_str() && v["reason"] == "ended"
    })
    .await;
    let refilled = ws
        .wait_music_where(&channel_id, "music.track.started", "refilled a", T, |v| {
            v["track"]["title"] == "a"
        })
        .await;
    let queue_after = refilled["state"]["queue"].as_array().unwrap();
    assert_eq!(queue_after.len(), 1, "refill must re-queue the remaining history");
    assert_eq!(queue_after[0]["title"], "b");
    let refilled_id = refilled["track"]["id"].as_str().unwrap().to_string();

    // Turn repeat off and stop the session.
    ws.send(json!({ "type": "music.repeat", "channel_id": channel_id, "mode": "off" }));
    ws.wait_music_where(&channel_id, "music.state", "repeat off", T, |v| {
        v["state"]["repeat"] == "off" && v["repeat"] == "off"
    })
    .await;
    ws.send(json!({ "type": "music.stop", "channel_id": channel_id }));
    let stopped = ws.wait_music(&channel_id, "music.stopped", T).await;
    assert_eq!(stopped["state"]["active"], false);
    assert_eq!(stopped["state"]["status"], "idle");
    assert_eq!(stopped["state"]["current_track"], Value::Null);
    let left = ws.wait_music(&channel_id, "music.bot.left", T).await;
    assert_eq!(left["state"]["active"], false);
    assert_eq!(left["state"]["listeners"], 0);

    // Ordering check: track.ended(stopped) precedes music.stopped, which
    // precedes music.bot.left.
    let pos = |kind: &str, pred: &dyn Fn(&Value) -> bool| -> usize {
        ws.seen
            .iter()
            .position(|e| e["type"] == kind && e["channel_id"] == channel_id.as_str() && pred(e))
            .unwrap_or_else(|| panic!("missing {kind} in {:?}", ws.seen))
    };
    let p_ended = pos("music.track.ended", &|e| {
        e["track_id"] == refilled_id.as_str() && e["reason"] == "stopped"
    });
    let p_stopped = pos("music.stopped", &|_| true);
    let p_left = pos("music.bot.left", &|_| true);
    assert!(p_ended < p_stopped && p_stopped < p_left);

    // After stop the session is gone: query returns the inactive snapshot and
    // the channel no longer appears in hello.music.
    ws.drain_for(50).await;
    let revs = music_revisions(&ws.seen, &channel_id);
    assert_strictly_increasing(&revs);
    ws.send(json!({ "type": "music.state", "channel_id": channel_id }));
    let snap = ws
        .wait_music_where(&channel_id, "music.state", "inactive snapshot", T, |v| {
            v["state"]["active"] == false && v["state"]["current_track"].is_null()
        })
        .await;
    assert_eq!(snap["state"]["queue"], json!([]));
    assert_eq!(snap["state"]["status"], "idle");

    let mut ws2 = WsClient::connect(&server.base, &token).await;
    let hello = ws2.wait_for("hello 2", T, |v| v["type"] == "hello").await;
    assert_eq!(hello["music"]["channels"], json!({}));

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ================================================================ live radio

#[tokio::test]
async fn live_radio_stream_metadata_pause_resume_volume_and_stop() {
    let routes = new_routes();
    let audio = make_ogg_opus(30.0, 330.0);
    let stream = interleave_icy(
        &audio,
        4096,
        &[
            (20_000, "Artist One - Song One"),
            (44_000, "Artist Two - Song Two"),
        ],
    );
    let mut live = FixedRoute::ok("audio/ogg", stream).header("icy-metaint", "4096");
    live.no_content_length = true;
    live.chunk_size = 2048;
    live.chunk_delay_ms = 35;
    add_route(&routes, "/live.ogg", live);
    let addr = spawn_fixture(routes).await;
    let url = fixture_url(addr, "/live.ogg");

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let channel_id = create_voice_channel(&client, &server.base, &token, "Radio Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    ws.send(json!({ "type": "voice.join", "channel_id": channel_id }));
    ws.wait_for("joined voice", T, |v| v["type"] == "voice.room").await;
    let (pc, stats) = attach_listener(&mut ws).await;

    ws.send(json!({ "type": "music.play", "channel_id": channel_id, "url": url }));
    let started = ws
        .wait_music_where(&channel_id, "music.track.started", "radio started", T, |_| true)
        .await;
    let track_id = started["track"]["id"].as_str().unwrap().to_string();
    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;

    // Once the headers are parsed the track is marked live ("radio" source).
    let playing = ws
        .wait_music_where(&channel_id, "music.state", "live playing", T, |v| {
            v["state"]["status"] == "playing"
                && v["state"]["current_track"]["id"] == track_id.as_str()
                && v["state"]["current_track"]["is_live"] == true
        })
        .await;
    assert_eq!(playing["state"]["current_track"]["source"], "radio");
    assert_eq!(playing["state"]["current_track"]["duration_ms"], Value::Null);
    assert_eq!(playing["state"]["current_track"]["requested_by"]["display_name"], "Owner");

    // ICY StreamTitle changes surface as music.track.changed on the same track.
    // They may already have been consumed while waiting for the peer to
    // connect, so check the recorded events first and wait only if needed.
    let one = seen_or_wait_music(
        &mut ws,
        &channel_id,
        "music.track.changed",
        "first icytitle",
        T,
        |v| v["track"]["artist"] == "Artist One" && v["track"]["title"] == "Song One",
    )
    .await;
    assert_eq!(one["track_id"], track_id.as_str());
    assert_eq!(one["track"]["is_live"], true);
    assert_eq!(one["state"]["current_track"]["id"], track_id.as_str());

    let two = seen_or_wait_music(
        &mut ws,
        &channel_id,
        "music.track.changed",
        "second icytitle",
        T,
        |v| v["track"]["artist"] == "Artist Two" && v["track"]["title"] == "Song Two",
    )
    .await;
    assert_eq!(two["track_id"], track_id.as_str());
    assert_eq!(two["state"]["current_track"]["id"], track_id.as_str());
    assert!(
        !ws.seen.iter().any(|e| e["type"] == "music.track.ended"),
        "a live stream must never auto-advance or end on its own"
    );
    assert!(
        !ws.seen.iter().any(|e| e["type"] == "music.track.started" && e["track_id"] != track_id.as_str()),
        "no second track may start for a live stream"
    );

    // Audio is genuinely flowing to the listener (give the 20 ms playout a
    // moment to deliver real frames after the stream starts playing).
    let stats_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        {
            let s = stats.lock().unwrap();
            if s.frames >= 40 {
                assert!(s.loud_frames >= 30, "expected loud decoded frames, got {}/{}", s.loud_frames, s.frames);
                break;
            }
        }
        assert!(tokio::time::Instant::now() < stats_deadline, "expected decoded audio frames, got {}", stats.lock().unwrap().frames);
        tokio::time::sleep(Duration::from_millis(25)).await;
        ws.drain_for(10).await;
    }

    // Pause holds the playout position.
    ws.send(json!({ "type": "music.pause", "channel_id": channel_id }));
    let paused = ws.wait_music(&channel_id, "music.paused", T).await;
    assert_eq!(paused["track_id"], track_id.as_str());
    assert_eq!(paused["state"]["status"], "paused");
    // Consume optional in-flight frames, then query the frozen position twice.
    tokio::time::sleep(Duration::from_millis(250)).await;
    ws.drain_for(30).await;
    ws.send(json!({ "type": "music.state", "channel_id": channel_id }));
    let p1 = ws
        .wait_music_where(&channel_id, "music.state", "paused snapshot", T, |v| {
            v["state"]["status"] == "paused"
        })
        .await;
    let pos1 = p1["state"]["position_ms"].as_u64().unwrap();
    let frames_before = stats.lock().unwrap().frames;
    tokio::time::sleep(Duration::from_millis(450)).await;
    ws.drain_for(20).await;
    ws.send(json!({ "type": "music.state", "channel_id": channel_id }));
    let p2 = ws
        .wait_music_where(&channel_id, "music.state", "paused snapshot 2", T, |v| {
            v["state"]["status"] == "paused" && v["revision"] == p1["revision"]
        })
        .await;
    assert_eq!(p2["state"]["position_ms"].as_u64().unwrap(), pos1);
    assert_eq!(stats.lock().unwrap().frames, frames_before, "no audio frames while paused");
    assert!(!ws.seen.iter().any(|e| e["type"] == "music.track.ended"));

    // Resume continues playback.
    ws.send(json!({ "type": "music.resume", "channel_id": channel_id }));
    let resumed = ws.wait_music(&channel_id, "music.resumed", T).await;
    assert_eq!(resumed["state"]["status"], "playing");
    assert_eq!(resumed["track_id"], track_id.as_str());
    assert_eq!(resumed["state"]["current_track"]["id"], track_id.as_str());
    let frames_resumed = stats.lock().unwrap().frames;
    let resume_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        ws.drain_for(15).await;
        if stats.lock().unwrap().frames > frames_resumed + 5 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < resume_deadline,
            "audio frames must flow again after resume (got {})",
            stats.lock().unwrap().frames
        );
    }

    // Volume updates are broadcast and reflected in snapshots.
    ws.send(json!({ "type": "music.volume", "channel_id": channel_id, "volume": 35 }));
    let vol = ws.wait_music(&channel_id, "music.volume.updated", T).await;
    assert_eq!(vol["volume"], 35);
    assert_eq!(vol["state"]["volume"], 35);
    assert!(music_revisions(&ws.seen, &channel_id).last().copied().unwrap() >= vol["revision"].as_u64().unwrap());

    ws.send(json!({ "type": "music.volume", "channel_id": channel_id, "volume": 101 }));
    ws.wait_music_error(T, "invalid_request").await;

    // Stop tears the session down and releases the bot.
    ws.send(json!({ "type": "music.stop", "channel_id": channel_id }));
    ws.wait_music_where(&channel_id, "music.track.ended", "stopped", T, |v| {
        v["track_id"] == track_id.as_str() && v["reason"] == "stopped"
    })
    .await;
    let stopped = ws.wait_music(&channel_id, "music.stopped", T).await;
    assert_eq!(stopped["state"]["active"], false);
    assert_eq!(stopped["state"]["volume"], 35);
    let left = ws.wait_music(&channel_id, "music.bot.left", T).await;
    assert_eq!(left["state"]["active"], false);

    // Session count dropped: a fresh client sees no active music channel.
    let mut ws2 = WsClient::connect(&server.base, &token).await;
    let hello = ws2.wait_for("hello 2", T, |v| v["type"] == "hello").await;
    assert_eq!(hello["music"]["channels"], json!({}));
    // Preferences survive the session.
    let (status, snap) = music_get(&client, &server.base, &token, &channel_id).await;
    assert_eq!(status, 200);
    assert_eq!(snap["state"]["active"], false);
    assert_eq!(snap["state"]["volume"], 35);

    let revs = music_revisions(&ws.seen, &channel_id);
    assert_strictly_increasing(&revs);
    assert!(!ws.seen.iter().any(|e| {
        e["type"] == "music.track.ended"
            && e["reason"] != "stopped"
    }));

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ================================================== permissions and scoping

#[tokio::test]
async fn permissions_and_channel_scoping() {
    let routes = new_routes();
    add_route(&routes, "/long.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 20.0, 330.0)));
    add_route(&routes, "/b.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.6, 440.0)));
    add_route(&routes, "/c.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.6, 550.0)));
    add_route(&routes, "/d.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.6, 660.0)));
    add_route(&routes, "/e.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.6, 770.0)));
    let addr = spawn_fixture(routes).await;
    let url = |p: &str| fixture_url(addr, p);

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let owner_token = owner["token"].as_str().unwrap().to_string();
    let cid = create_voice_channel(&client, &server.base, &owner_token, "Perm Room").await;
    let hidden = create_voice_channel(&client, &server.base, &owner_token, "Hidden Room").await;

    let alice = register_member(&client, &server.base, &owner_token, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let bob = register_member(&client, &server.base, &owner_token, "bob", "Bob").await;
    let bob_token = bob["token"].as_str().unwrap().to_string();

    // Hide `hidden` from the built-in member role (alice and bob are members).
    let res = client
        .put(format!("{}/api/channels/{}/permissions", server.base, hidden))
        .bearer_auth(&owner_token)
        .json(&json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false }
        ] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "setting hidden channel permissions failed");

    let mut ws_owner = WsClient::connect(&server.base, &owner_token).await;
    ws_owner.wait_for("owner hello", T, |v| v["type"] == "hello").await;
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    let hello_alice = ws_alice.wait_for("alice hello", T, |v| v["type"] == "hello").await;
    let alice_channels = hello_alice["channels"].as_array().unwrap();
    let cid_dto = alice_channels
        .iter()
        .find(|c| c["id"] == cid.as_str())
        .expect("visible channel in hello");
    assert_eq!(cid_dto["permissions"]["use_music"], true);
    assert_eq!(cid_dto["permissions"]["manage_music"], false);
    assert!(
        !alice_channels.iter().any(|c| c["id"] == hidden.as_str()),
        "hidden channel must not be visible to members"
    );
    assert_eq!(hello_alice["music"]["channels"], json!({}));
    let mut ws_bob = WsClient::connect(&server.base, &bob_token).await;
    ws_bob.wait_for("bob hello", T, |v| v["type"] == "hello").await;

    // Everyone joins the voice room.
    ws_owner.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_owner
        .wait_for("owner joined", T, |v| {
            v["type"] == "voice.room" && v["room"]["members"].as_array().map(|m| m.len()) == Some(1)
        })
        .await;
    ws_alice.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_bob.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_owner
        .wait_for("all humans in voice", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"]
                    .as_array()
                    .map(|m| m.iter().filter(|x| x["user"]["id"] != MUSIC_BOT_ID).count() == 3)
                    .unwrap_or(false)
        })
        .await;

    // A member with use_music can start playback.
    ws_alice.send(json!({ "type": "music.play", "channel_id": cid, "url": url("/long.wav") }));
    let started_a = ws_alice
        .wait_music_where(&cid, "music.track.started", "alice started long", T, |_| true)
        .await;
    let long_id = started_a["track"]["id"].as_str().unwrap().to_string();
    let started_owner = ws_owner
        .wait_music_where(&cid, "music.track.started", "owner saw start", T, |v| {
            v["track"]["id"] == long_id.as_str()
        })
        .await;
    let started_bob = ws_bob
        .wait_music_where(&cid, "music.track.started", "bob saw start", T, |v| {
            v["track"]["id"] == long_id.as_str()
        })
        .await;
    // Multi-client sync: every client gets the same revision and snapshot.
    assert_eq!(started_owner["revision"], started_a["revision"]);
    assert_eq!(started_bob["revision"], started_a["revision"]);
    assert_eq!(started_owner["state"], started_a["state"]);
    assert_eq!(started_bob["state"], started_a["state"]);
    // The bot is a visible participant in the voice room.
    let bot_joined = seen_or_wait(&mut ws_alice, "bot in voice", T, |v| {
        v["type"] == "voice.room"
            && v["room"]["channel_id"] == cid.as_str()
            && v["room"]["members"].as_array().map(|m| {
                m.iter().any(|x| x["user"]["id"] == MUSIC_BOT_ID && x["user"]["display_name"] == "Siow Music")
            }).unwrap_or(false)
    })
    .await;
    assert_eq!(bot_joined["room"]["channel_id"], cid.as_str());

    // Under the command-driven model every member with `use_music` can use
    // ordinary controls — no `manage_music` permission is required. A plain
    // member can pause and resume, and all clients receive the broadcast.
    ws_alice.send(json!({ "type": "music.pause", "channel_id": cid }));
    let paused_by_alice = ws_alice
        .wait_music_where(&cid, "music.paused", "alice paused", T, |v| {
            v["state"]["status"] == "paused"
        })
        .await;
    assert_eq!(paused_by_alice["state"]["current_track"]["id"], long_id.as_str());
    ws_owner
        .wait_music_where(&cid, "music.paused", "owner saw alice pause", T, |v| {
            v["state"]["status"] == "paused"
        })
        .await;
    ws_alice.send(json!({ "type": "music.resume", "channel_id": cid }));
    ws_alice
        .wait_music_where(&cid, "music.resumed", "alice resumed", T, |v| {
            v["state"]["status"] != "paused"
        })
        .await;

    // Bob queues B; any member with `use_music` may remove it (no ownership
    // restriction for ordinary controls).
    ws_bob.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/b.wav") }));
    let q_b = ws_bob
        .wait_music_where(&cid, "music.queue.updated", "b queued", T, |v| {
            v["state"]["queue"].as_array().map(|q| q.len()) == Some(1)
        })
        .await;
    let id_b = q_b["state"]["queue"][0]["id"].as_str().unwrap().to_string();
    ws_alice.send(json!({ "type": "music.remove", "channel_id": cid, "track_id": id_b }));
    ws_alice
        .wait_music_where(&cid, "music.queue.updated", "b removed by alice", T, |v| {
            v["state"]["queue"].as_array().map(|q| q.len()) == Some(0)
        })
        .await;
    ws_bob
        .wait_music_where(&cid, "music.queue.updated", "b removed visible to bob", T, |v| {
            v["state"]["queue"].as_array().map(|q| q.len()) == Some(0)
        })
        .await;

    // Duplicate queue entries are rejected.
    ws_bob.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/c.wav") }));
    ws_bob
        .wait_music_where(&cid, "music.queue.updated", "c queued", T, |v| {
            v["state"]["queue"].as_array().map(|q| q.len()) == Some(1)
        })
        .await;
    ws_alice.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/c.wav") }));
    ws_alice.wait_music_error(T, "duplicate_track").await;
    ws_owner.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/long.wav") }));
    ws_owner.wait_music_error(T, "duplicate_track").await;
    let q_c = seen_or_wait_music(&mut ws_owner, &cid, "music.queue.updated", "c visible to owner", T, |v| {
        v["state"]["queue"]
            .as_array()
            .map(|q| q.len() == 1 && q[0]["title"] == "c")
            .unwrap_or(false)
    })
    .await;
    let rev_c = q_c["revision"].as_u64().unwrap();
    let id_c = q_c["state"]["queue"][0]["id"].as_str().unwrap().to_string();
    // A manager can remove someone else's item.
    ws_owner.send(json!({ "type": "music.remove", "channel_id": cid, "track_id": id_c }));
    ws_owner
        .wait_music_where(&cid, "music.queue.updated", "c removed by owner", T, |v| {
            v["revision"].as_u64().unwrap() > rev_c
                && v["state"]["queue"].as_array().map(|q| q.is_empty()) == Some(true)
        })
        .await;

    // REST: a member can add to the queue and remove their own item...
    let (status, body) = music_post(
        &client,
        &server.base,
        &alice_token,
        &cid,
        json!({ "action": "queue_add", "url": url("/d.wav") }),
    )
    .await;
    assert_eq!(status, 200, "member queue_add via REST failed: {body}");
    let own_id = body["state"]["queue"][0]["id"].as_str().unwrap().to_string();
    let (status, body) = music_post(
        &client,
        &server.base,
        &alice_token,
        &cid,
        json!({ "action": "remove", "track_id": own_id }),
    )
    .await;
    assert_eq!(status, 200, "member removing own item failed: {body}");
    assert_eq!(body["state"]["queue"], json!([]));
    let (status, body) = music_get(&client, &server.base, &alice_token, &cid).await;
    assert_eq!(status, 200, "member state query failed: {body}");
    assert_eq!(body["state"]["current_track"]["id"], long_id.as_str());

    // Ordinary controls are also available to plain members over the REST
    // action endpoint (only `use_music` is required; `manage_music` is not).
    for body in [
        json!({ "action": "volume", "volume": 55 }),
        json!({ "action": "shuffle", "enabled": true }),
        json!({ "action": "repeat", "mode": "all" }),
        json!({ "action": "pause" }),
        json!({ "action": "resume" }),
        json!({ "action": "repeat", "mode": "off" }),
        json!({ "action": "shuffle", "enabled": false }),
        json!({ "action": "join" }),
    ] {
        let (status, err) = music_post(&client, &server.base, &alice_token, &cid, body.clone()).await;
        assert_eq!(status, 200, "member must be allowed {body}: {err}");
    }
    let (status, body) = music_get(&client, &server.base, &alice_token, &cid).await;
    assert_eq!(status, 200, "member state query after controls failed: {body}");
    assert_eq!(body["state"]["volume"], 55);

    // REST without authentication is rejected.
    let res = client
        .get(format!("{}/api/channels/{}/music", server.base, cid))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);

    // Channel scoping: a channel the member cannot view is forbidden.
    ws_alice.send(json!({ "type": "music.state", "channel_id": hidden }));
    ws_alice.wait_music_error(T, "forbidden").await;
    let (status, _) = music_get(&client, &server.base, &alice_token, &hidden).await;
    assert_eq!(status, 403, "music state of a hidden channel must be forbidden");

    // Owner (manage_music) can pause, resume, change volume, skip and stop;
    // all connected members receive the resulting broadcast events.
    let (status, body) = music_post(&client, &server.base, &owner_token, &cid, json!({ "action": "pause" })).await;
    assert_eq!(status, 200, "owner pause failed: {body}");
    let paused = seen_or_wait_music(&mut ws_alice, &cid, "music.paused", "alice sees pause", T, |v| {
        v["state"]["status"] == "paused"
    })
    .await;
    assert_eq!(paused["state"]["current_track"]["id"], long_id.as_str());
    let (status, _) = music_post(&client, &server.base, &owner_token, &cid, json!({ "action": "resume" })).await;
    assert_eq!(status, 200);
    seen_or_wait_music(&mut ws_bob, &cid, "music.resumed", "bob sees resume", T, |v| {
        v["state"]["status"] != "paused"
    })
    .await;
    let (status, _) = music_post(&client, &server.base, &owner_token, &cid, json!({ "action": "volume", "volume": 42 })).await;
    assert_eq!(status, 200);
    let vol = seen_or_wait_music(&mut ws_alice, &cid, "music.volume.updated", "alice sees volume", T, |v| {
        v["volume"] == 42
    })
    .await;
    assert_eq!(vol["state"]["volume"], 42);

    // Owner skips the current track (queue is empty -> idle).
    let (status, _) = music_post(&client, &server.base, &owner_token, &cid, json!({ "action": "skip" })).await;
    assert_eq!(status, 200);
    seen_or_wait_music(&mut ws_alice, &cid, "music.track.ended", "long skipped", T, |v| {
        v["track_id"] == long_id.as_str() && v["reason"] == "skipped"
    })
    .await;

    // Start a fresh track, then revoke use_music from the member role: events
    // must no longer reach members, and their queries are rejected.
    ws_owner.send(json!({ "type": "music.play", "channel_id": cid, "url": url("/e.wav") }));
    let started_e = ws_owner
        .wait_music_where(&cid, "music.track.started", "e started", T, |v| {
            v["track"]["title"] == "e"
        })
        .await;
    let e_id = started_e["track"]["id"].as_str().unwrap().to_string();
    seen_or_wait_music(&mut ws_alice, &cid, "music.track.started", "alice sees e", T, |v| {
        v["track"]["id"] == e_id.as_str()
    })
    .await;

    let res = client
        .put(format!("{}/api/channels/{}/permissions", server.base, cid))
        .bearer_auth(&owner_token)
        .json(&json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "use_music", "allow": false }
        ] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Drain any in-flight events, then verify a new broadcast is owner-only.
    ws_alice.drain_for(150).await;
    ws_bob.drain_for(150).await;
    let (status, body) = music_post(&client, &server.base, &owner_token, &cid, json!({ "action": "volume", "volume": 27 })).await;
    assert_eq!(status, 200, "owner volume update failed: {body}");
    let vol27 = ws_owner
        .wait_music_where(&cid, "music.volume.updated", "owner sees volume 27", T, |v| {
            v["volume"] == 27
        })
        .await;
    assert_eq!(vol27["revision"], body["state"]["revision"]);
    let leaked_alice = ws_alice.drain_for(350).await;
    let leaked_bob = ws_bob.drain_for(350).await;
    for ev in leaked_alice.iter().chain(leaked_bob.iter()) {
        assert!(
            !ev["type"].as_str().unwrap_or("").starts_with("music."),
            "member without use_music received music event: {ev}"
        );
    }
    ws_alice.send(json!({ "type": "music.state", "channel_id": cid }));
    ws_alice.wait_music_error(T, "forbidden").await;
    let (status, _) = music_get(&client, &server.base, &alice_token, &cid).await;
    assert_eq!(status, 403);

    // Owner can force the bot to leave (manage_music).
    ws_owner.send(json!({ "type": "music.leave", "channel_id": cid }));
    let left = ws_owner.wait_music(&cid, "music.bot.left", T).await;
    assert_eq!(left["state"]["active"], false);

    server.handle.stop().await;
}

// ===================================== URL safety, limits and source errors

/// Sends `music.play` for `url` and asserts that the track fails with one of
/// `codes`, emitting `track.ended(error)` + `music.error` and an error snapshot.
async fn expect_source_error(
    ws: &mut WsClient,
    cid: &str,
    url: String,
    codes: &[&str],
) -> String {
    ws.send(json!({ "type": "music.play", "channel_id": cid, "url": url }));
    let ev = ws
        .wait_music_where(cid, "music.error", codes[0], T, |v| {
            let code = v["error"]["code"].as_str().unwrap_or("");
            codes.contains(&code)
        })
        .await;
    let code = ev["error"]["code"].as_str().unwrap().to_string();
    assert_eq!(ev["state"]["status"], "error", "snapshot: {ev}");
    assert!(ev["state"]["current_track"].is_null());
    assert_eq!(ev["state"]["error"]["code"], code.as_str());
    assert_eq!(ev["state"]["active"], true);
    let msg = ev["error"]["message"].as_str().unwrap();
    assert!(!msg.contains("http://") && !msg.contains("127.0.0.1"), "error leaked URL: {msg}");
    let ended = ws
        .seen
        .iter()
        .rev()
        .find(|e| e["type"] == "music.track.ended" && e["track_id"] == ev["track_id"])
        .unwrap_or_else(|| panic!("missing track.ended for {code}"));
    assert_eq!(ended["reason"], "error");
    code
}

async fn expect_music_reject(ws: &mut WsClient, action: Value, reason: &str) -> Value {
    ws.send(action);
    let err = ws.wait_music_error(T, reason).await;
    assert_eq!(err["code"], "music_error", "unexpected error payload: {err}");
    assert!(err["message"].is_string(), "error must carry a message: {err}");
    err
}

#[tokio::test]
async fn url_policy_rejects_unsafe_and_invalid_sources() {
    // Strict default options: HTTPS only, no test hooks, no HTTP allowlist.
    let server = TestServer::start(MusicOptions::default()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let cid = create_voice_channel(&client, &server.base, &token, "Policy Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    let hello = ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    assert_eq!(hello["music"]["channels"], json!({}));

    let long_url = format!("https://example.com/{}", "a".repeat(2100));
    let cases: Vec<(String, &str)> = vec![
        ("".into(), "invalid_request"),
        ("   ".into(), "invalid_request"),
        ("not a url".into(), "invalid_url"),
        ("https://".into(), "invalid_url"),
        ("https://exa mple.com/a.mp3".into(), "invalid_url"),
        ("https://user:sup3rsecret@example.com/a.mp3".into(), "invalid_url"),
        ("https://user@example.com/a.mp3".into(), "invalid_url"),
        ("https://example.com:0/a.mp3".into(), "invalid_url"),
        ("ftp://example.com/a.mp3".into(), "unsupported_scheme"),
        ("file:///c:/windows/win.ini".into(), "unsupported_scheme"),
        ("data:audio/wav;base64,AAAA".into(), "unsupported_scheme"),
        ("javascript:alert(1)".into(), "unsupported_scheme"),
        ("http://example.com/a.mp3".into(), "insecure_scheme"),
        ("http://1.1.1.1/a.mp3".into(), "insecure_scheme"),
        ("http://localhost/a.mp3".into(), "blocked_host"),
        ("https://localhost/a.mp3".into(), "blocked_host"),
        ("https://foo.local/a.mp3".into(), "blocked_host"),
        ("https://svc.internal/a.mp3".into(), "blocked_host"),
        ("https://printer.lan/a.mp3".into(), "blocked_host"),
        ("https://intranet/a.mp3".into(), "blocked_host"),
        ("https://example/a.mp3".into(), "blocked_host"),
        ("https://127.0.0.1/a.mp3".into(), "blocked_address"),
        ("http://127.0.0.1/a.mp3".into(), "blocked_address"),
        ("https://10.0.0.5/a.mp3".into(), "blocked_address"),
        ("https://172.16.5.5/a.mp3".into(), "blocked_address"),
        ("https://192.168.1.10/a.mp3".into(), "blocked_address"),
        ("https://169.254.169.254/latest/meta-data".into(), "blocked_address"),
        ("https://100.64.0.1/a.mp3".into(), "blocked_address"),
        ("https://0.0.0.0/a.mp3".into(), "blocked_address"),
        ("https://198.18.0.1/a.mp3".into(), "blocked_address"),
        ("https://224.0.0.1/a.mp3".into(), "blocked_address"),
        ("https://255.255.255.255/a.mp3".into(), "blocked_address"),
        ("https://[::1]/a.mp3".into(), "blocked_address"),
        ("https://[::ffff:127.0.0.1]/a.mp3".into(), "blocked_address"),
        ("https://[fe80::1]/a.mp3".into(), "blocked_address"),
        ("https://[fc00::1]/a.mp3".into(), "blocked_address"),
        ("https://[2001:db8::1]/a.mp3".into(), "blocked_address"),
        (long_url, "invalid_request"),
    ];
    for (raw, expected) in &cases {
        let err = expect_music_reject(
            &mut ws,
            json!({ "type": "music.play", "channel_id": cid, "url": raw }),
            expected,
        )
        .await;
        let msg = err["message"].as_str().unwrap();
        assert!(!msg.contains("sup3rsecret"), "credentials leaked in error: {msg}");
        assert!(!msg.contains("http://"), "URL leaked in error: {msg}");
        assert!(!msg.contains("https://"), "URL leaked in error: {msg}");
        assert!(!msg.contains("example.com"), "URL host leaked in error: {msg}");
    }
    // Rejected URLs never create a music session or join the bot.
    let (status, snap) = music_get(&client, &server.base, &token, &cid).await;
    assert_eq!(status, 200);
    assert_eq!(snap["state"]["active"], false);
    assert_eq!(snap["state"]["status"], "idle");
    let mut ws2 = WsClient::connect(&server.base, &token).await;
    let hello2 = ws2.wait_for("hello 2", T, |v| v["type"] == "hello").await;
    assert_eq!(hello2["music"]["channels"], json!({}));
    assert_eq!(hello2["voice"]["members"], json!([]));

    // REST mirrors the same validation (no URL/token echo in the error).
    let (status, body) = music_post(
        &client,
        &server.base,
        &token,
        &cid,
        json!({ "action": "play", "url": "https://user:sup3rsecret@example.com/a.mp3?token=SECRET" }),
    )
    .await;
    assert_eq!(status, 400, "unsafe REST URL must be rejected: {body}");
    let text = body.to_string();
    assert!(!text.contains("sup3rsecret"), "credentials echoed: {text}");
    assert!(!text.contains("SECRET"), "token echoed: {text}");
    let (status, _) = music_post(
        &client,
        &server.base,
        &token,
        &cid,
        json!({ "action": "play", "url": "http://127.0.0.1/a.mp3" }),
    )
    .await;
    assert_eq!(status, 400);

    server.handle.stop().await;
}

#[tokio::test]
async fn source_errors_queue_limits_redirects_and_no_url_leaks() {
    let routes = new_routes();
    let long_wav = make_wav(44_100, 1, 20.0, 330.0);
    add_route(&routes, "/ok.wav", FixedRoute::ok("audio/wav", long_wav.clone()));
    for i in 0..50 {
        add_route(
            &routes,
            &format!("/q{i}.wav"),
            FixedRoute::ok("audio/wav", make_wav(44_100, 1, 0.2, 300.0 + i as f32)),
        );
    }
    add_route(
        &routes,
        "/redir-ok",
        FixedRoute {
            status: 302,
            content_type: "text/plain".into(),
            extra_headers: vec![("Location".into(), "/ok.wav?via=redirect".into())],
            ..Default::default()
        },
    );
    add_route(
        &routes,
        "/loop-a",
        FixedRoute {
            status: 302,
            content_type: "text/plain".into(),
            extra_headers: vec![("Location".into(), "/loop-b".into())],
            ..Default::default()
        },
    );
    add_route(
        &routes,
        "/loop-b",
        FixedRoute {
            status: 302,
            content_type: "text/plain".into(),
            extra_headers: vec![("Location".into(), "/loop-a".into())],
            ..Default::default()
        },
    );
    add_route(
        &routes,
        "/redir-evil",
        FixedRoute {
            status: 302,
            content_type: "text/plain".into(),
            extra_headers: vec![("Location".into(), "http://evil.local/ok.wav".into())],
            ..Default::default()
        },
    );
    add_route(&routes, "/html", FixedRoute::ok("text/html", b"<html>not audio</html>".to_vec()));
    add_route(&routes, "/garbage", FixedRoute::ok("audio/wav", b"this is definitely not audio data".to_vec()));
    add_route(&routes, "/empty", FixedRoute::ok("audio/wav", Vec::new()));
    add_route(&routes, "/missing", FixedRoute::status(404, "text/plain", b"no"));
    add_route(&routes, "/boom", FixedRoute::status(500, "text/plain", b"no"));
    let mut huge = FixedRoute::ok("audio/wav", vec![0u8; 64]);
    huge.declared_length = Some(512 * 1024 * 1024);
    add_route(&routes, "/huge.wav", huge);
    let mut cut = FixedRoute::ok("audio/wav", make_wav(44_100, 1, 2.0, 440.0));
    let full_len = cut.body.len();
    cut.body.truncate(4096);
    cut.declared_length = Some(full_len);
    add_route(&routes, "/cut.wav", cut);
    let addr = spawn_fixture(routes).await;
    let url = |p: &str| fixture_url(addr, p);

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let cid = create_voice_channel(&client, &server.base, &token, "Errors Room").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;

    // Each broken source fails cleanly with a structured error and leaves the
    // session alive in the "error" state with no current track.
    assert_eq!(
        expect_source_error(&mut ws, &cid, url("/html"), &["unsupported_content_type"]).await,
        "unsupported_content_type"
    );
    assert_eq!(expect_source_error(&mut ws, &cid, url("/missing"), &["not_found"]).await, "not_found");
    assert_eq!(expect_source_error(&mut ws, &cid, url("/boom"), &["http_error"]).await, "http_error");
    assert_eq!(
        expect_source_error(&mut ws, &cid, url("/huge.wav"), &["source_too_large"]).await,
        "source_too_large"
    );
    assert_eq!(expect_source_error(&mut ws, &cid, url("/empty"), &["empty_source"]).await, "empty_source");
    let malformed = expect_source_error(&mut ws, &cid, url("/garbage"), &["unsupported_format", "invalid_audio"]).await;
    assert!(["unsupported_format", "invalid_audio"].contains(&malformed.as_str()));
    assert_eq!(expect_source_error(&mut ws, &cid, url("/cut.wav"), &["network_error"]).await, "network_error");
    assert_eq!(expect_source_error(&mut ws, &cid, url("/loop-a"), &["redirect_blocked"]).await, "redirect_blocked");
    assert_eq!(
        expect_source_error(&mut ws, &cid, url("/redir-evil"), &["redirect_blocked"]).await,
        "redirect_blocked"
    );

    // Redirects inside policy are followed. The URL query carries a fake secret
    // that must never appear in events, state snapshots or REST responses.
    let secret_url = format!("{}?token=SECRET123", url("/redir-ok"));
    ws.send(json!({
        "type": "music.play",
        "channel_id": cid,
        "url": secret_url,
    }));
    let started = ws
        .wait_music_where(&cid, "music.track.started", "redirected track", T, |_| true)
        .await;
    let current_id = started["track"]["id"].as_str().unwrap().to_string();
    ws.wait_music_where(&cid, "music.state", "redirected buffering", T, |v| {
        v["state"]["current_track"]["id"] == current_id.as_str()
            && (v["state"]["status"] == "buffering" || v["state"]["status"] == "playing")
    })
    .await;
    let (status, snap) = music_get(&client, &server.base, &token, &cid).await;
    assert_eq!(status, 200);
    assert_eq!(snap["state"]["current_track"]["id"], current_id.as_str());
    let leak_scan = serde_json::to_string(&ws.seen).unwrap() + &snap.to_string();
    for needle in ["SECRET123", "token=", "via=redirect", "http://", "127.0.0.1", "/redir-ok", "/ok.wav"] {
        assert!(!leak_scan.contains(needle), "source URL leaked ({needle}) in: {leak_scan}");
    }

    // Queue cap: 50 queued items + current track; duplicates and overflow are
    // rejected without changing the queue. (Queued via REST to stay within the
    // per-socket WebSocket command rate limit.)
    for i in 0..50 {
        let (status, body) = music_post(
            &client,
            &server.base,
            &token,
            &cid,
            json!({ "action": "queue_add", "url": url(&format!("/q{i}.wav")) }),
        )
        .await;
        assert_eq!(status, 200, "queue_add #{i} failed: {body}");
    }
    ws.wait_music_where(&cid, "music.queue.updated", "50 queued", T, |v| {
        v["state"]["queue"].as_array().map(|q| q.len()) == Some(50)
    })
    .await;
    ws.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/q50-extra.wav") }));
    ws.wait_music_error(T, "queue_full").await;
    ws.send(json!({ "type": "music.next", "channel_id": cid, "url": url("/q50-extra2.wav") }));
    ws.wait_music_error(T, "queue_full").await;
    ws.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": url("/q0.wav") }));
    ws.wait_music_error(T, "duplicate_track").await;
    ws.send(json!({ "type": "music.queue_add", "channel_id": cid, "url": secret_url }));
    let dup_err = ws.wait_music_error(T, "duplicate_track").await;
    assert!(
        !dup_err["message"].as_str().unwrap_or("").contains("SECRET123"),
        "duplicate error leaked the URL token: {dup_err}"
    );
    ws.send(json!({ "type": "music.play", "channel_id": cid, "url": url("/q0.wav") }));
    ws.wait_music_error(T, "duplicate_track").await;
    ws.send(json!({ "type": "music.state", "channel_id": cid }));
    let full = ws
        .wait_music_where(&cid, "music.state", "full state", T, |v| {
            v["query"] == true && v["state"]["current_track"]["id"] == current_id.as_str()
        })
        .await;
    assert_eq!(full["state"]["queue"].as_array().map(|q| q.len()), Some(50));
    assert_eq!(full["state"]["queue"][0]["title"], "q0");
    assert_eq!(full["state"]["queue"][49]["title"], "q49");
    // Queue item ids are stable and unique.
    let ids: std::collections::HashSet<&str> = full["state"]["queue"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 50);

    // Clear empties the queue; stop ends the session.
    ws.send(json!({ "type": "music.clear", "channel_id": cid }));
    ws.wait_music_where(&cid, "music.queue.updated", "queue cleared", T, |v| {
        v["state"]["queue"].as_array().map(|q| q.is_empty()) == Some(true)
    })
    .await;
    ws.send(json!({ "type": "music.stop", "channel_id": cid }));
    let stopped = ws.wait_music(&cid, "music.stopped", T).await;
    assert_eq!(stopped["state"]["active"], false);
    assert_eq!(stopped["state"]["current_track"], Value::Null);
    ws.wait_music(&cid, "music.bot.left", T).await;

    // Read timeout: a stalled body fails with code "timeout".
    let routes2 = new_routes();
    let mut stall = FixedRoute::ok("audio/wav", make_wav(44_100, 1, 5.0, 440.0));
    stall.chunk_size = 512;
    stall.chunk_delay_ms = 700;
    add_route(&routes2, "/stall.wav", stall);
    let addr2 = spawn_fixture(routes2).await;
    let mut opts = music_options();
    opts.test_hooks.read_timeout_ms = Some(350);
    let server2 = TestServer::start(opts).await;
    let owner2 = login(&client, &server2.base, OWNER_USER, OWNER_PASS).await;
    let token2 = owner2["token"].as_str().unwrap().to_string();
    let cid2 = create_voice_channel(&client, &server2.base, &token2, "Timeout Room").await;
    let mut ws_t = WsClient::connect(&server2.base, &token2).await;
    ws_t.wait_for("hello t", T, |v| v["type"] == "hello").await;
    ws_t.send(json!({
        "type": "music.play",
        "channel_id": cid2,
        "url": fixture_url(addr2, "/stall.wav"),
    }));
    let timed_out = ws_t
        .wait_music_where(&cid2, "music.error", "timeout", Duration::from_secs(8), |v| {
            v["error"]["code"] == "timeout"
        })
        .await;
    assert_eq!(timed_out["state"]["status"], "error");
    assert_eq!(timed_out["state"]["error"]["code"], "timeout");

    server2.handle.stop().await;
    server.handle.stop().await;
}

// ==================== reconnect, disconnect and channel-deletion cleanup

#[tokio::test]
async fn cleanup_on_disconnect_channel_delete_and_reconnect() {
    let routes = new_routes();
    add_route(&routes, "/long.wav", FixedRoute::ok("audio/wav", make_wav(44_100, 1, 20.0, 330.0)));
    let addr = spawn_fixture(routes).await;
    let url = fixture_url(addr, "/long.wav");

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let owner_token = owner["token"].as_str().unwrap().to_string();
    let cid = create_voice_channel(&client, &server.base, &owner_token, "Cleanup Room").await;
    let alice = register_member(&client, &server.base, &owner_token, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let alice_id = alice["user"]["id"].as_str().unwrap().to_string();

    let mut ws_owner = WsClient::connect(&server.base, &owner_token).await;
    ws_owner.wait_for("owner hello", T, |v| v["type"] == "hello").await;
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice.wait_for("alice hello", T, |v| v["type"] == "hello").await;

    ws_owner.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_owner
        .wait_for("owner joined", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"].as_array().map(|m| m.len()) == Some(1)
        })
        .await;
    ws_alice.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_owner
        .wait_for("two humans joined", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"]
                    .as_array()
                    .map(|m| m.iter().filter(|x| x["user"]["id"] != MUSIC_BOT_ID).count() == 2)
                    .unwrap_or(false)
        })
        .await;

    let (pc_owner, _stats_owner) = attach_listener(&mut ws_owner).await;
    let (pc_alice, _stats_alice) = attach_listener(&mut ws_alice).await;
    ws_owner.send(json!({ "type": "music.play", "channel_id": cid, "url": url }));
    let started = ws_owner
        .wait_music_where(&cid, "music.track.started", "long started", T, |_| true)
        .await;
    let track_id = started["track"]["id"].as_str().unwrap().to_string();
    send_listener_offer(&pc_owner, &ws_owner).await;
    send_listener_offer(&pc_alice, &ws_alice).await;
    ws_owner.wait_peer_connected(Duration::from_secs(8)).await;
    ws_alice.wait_peer_connected(Duration::from_secs(8)).await;
    ws_owner
        .wait_music_where(&cid, "music.state", "two listeners", T, |v| {
            v["state"]["listeners"] == 2
        })
        .await;

    // One listener disconnects: the bot drops only that peer, playback goes on.
    let _ = pc_alice.close().await;
    drop(ws_alice);
    ws_owner
        .wait_for("alice removed from voice", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"]
                    .as_array()
                    .map(|m| {
                        m.len() == 2
                            && m.iter().any(|x| x["user"]["id"] == MUSIC_BOT_ID)
                            && !m.iter().any(|x| x["user"]["id"] == alice_id.as_str())
                    })
                    .unwrap_or(false)
        })
        .await;
    // The bot peer may notice the closed peer connection slightly before the
    // WebSocket leave is processed, so the listeners=1 state may already be in
    // `seen` by the time the voice.room update arrives.
    let one_listener = seen_or_wait_music(&mut ws_owner, &cid, "music.state", "one listener", T, |v| {
        v["state"]["listeners"] == 1
    })
    .await;
    let rev_one_listener = one_listener["revision"].as_u64().unwrap();
    assert!(
        !ws_owner.seen.iter().any(|e| e["type"] == "music.track.ended" && e["channel_id"] == cid.as_str()),
        "playback must survive a single listener disconnecting"
    );

    // Reconnecting delivers the live snapshot in `hello`, then rejoining voice
    // negotiates a fresh bot peer that receives real audio again.
    let mut ws_alice2 = WsClient::connect(&server.base, &alice_token).await;
    let hello_a2 = ws_alice2.wait_for("alice hello 2", T, |v| v["type"] == "hello").await;
    let snap = &hello_a2["music"]["channels"][cid.as_str()];
    assert_eq!(snap["active"], true, "hello snapshot: {hello_a2}");
    assert_eq!(snap["channel_id"], cid.as_str());
    assert_eq!(snap["current_track"]["id"], track_id.as_str());
    assert_eq!(snap["listeners"], 1);
    ws_alice2.send(json!({ "type": "voice.join", "channel_id": cid }));
    ws_owner
        .wait_for("alice rejoined voice", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"]
                    .as_array()
                    .map(|m| {
                        m.len() == 3
                            && m.iter().any(|x| x["user"]["id"] == MUSIC_BOT_ID)
                            && m.iter().any(|x| x["user"]["id"] == alice_id.as_str())
                    })
                    .unwrap_or(false)
        })
        .await;
    let (pc_alice2, stats_alice2) = attach_listener(&mut ws_alice2).await;
    send_listener_offer(&pc_alice2, &ws_alice2).await;
    ws_alice2.wait_peer_connected(Duration::from_secs(8)).await;
    ws_owner
        .wait_music_where(&cid, "music.state", "two listeners again", T, |v| {
            v["revision"].as_u64().unwrap() > rev_one_listener && v["state"]["listeners"] == 2
        })
        .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        {
            let s = stats_alice2.lock().unwrap();
            if s.frames >= 20 {
                assert!(s.loud_frames >= 10, "reconnected listener got {}/{} loud frames", s.loud_frames, s.frames);
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "reconnected listener received no audio (frames={})",
            stats_alice2.lock().unwrap().frames
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
        ws_alice2.drain_for(10).await;
    }

    // Deleting the channel tears the music session down and releases its bot.
    let res = client
        .delete(format!("{}/api/channels/{}", server.base, cid))
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "delete channel failed");
    ws_owner
        .wait_for("bot removed from voice after delete", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid.as_str()
                && v["room"]["members"]
                    .as_array()
                    .map(|m| {
                        m.len() == 2
                            && !m.iter().any(|x| x["user"]["id"] == MUSIC_BOT_ID)
                            && m.iter().any(|x| x["user"]["id"] == alice_id.as_str())
                    })
                    .unwrap_or(false)
        })
        .await;
    let (status, _) = music_get(&client, &server.base, &owner_token, &cid).await;
    assert_eq!(status, 404, "state of a deleted channel must be 404");
    ws_owner.send(json!({ "type": "music.state", "channel_id": cid }));
    ws_owner.wait_music_error(T, "channel_not_found").await;

    // Both humans leave the deleted room's voice state before starting over.
    ws_owner.send(json!({ "type": "voice.leave" }));
    ws_alice2.send(json!({ "type": "voice.leave" }));
    ws_owner
        .wait_for("voice room empty after leave", T, |v| {
            v["type"] == "voice.room" && v["room"]["members"].as_array().map(|m| m.is_empty()) == Some(true)
        })
        .await;
    let _ = pc_owner.close().await;
    let _ = pc_alice2.close().await;
    drop(ws_owner);
    drop(ws_alice2);

    // A fresh channel works: the deleted session released all resources.
    let cid2 = create_voice_channel(&client, &server.base, &owner_token, "Second Room").await;
    let mut ws_o2 = WsClient::connect(&server.base, &owner_token).await;
    let hello_o2 = ws_o2.wait_for("owner hello 2", T, |v| v["type"] == "hello").await;
    assert_eq!(hello_o2["music"]["channels"], json!({}));
    assert_eq!(hello_o2["voice"]["members"], json!([]));
    ws_o2.send(json!({ "type": "voice.join", "channel_id": cid2 }));
    ws_o2
        .wait_for("joined second room", T, |v| {
            v["type"] == "voice.room"
                && v["room"]["channel_id"] == cid2.as_str()
                && v["room"]["members"].as_array().map(|m| m.len()) == Some(1)
        })
        .await;
    let (pc_o2, stats_o2) = attach_listener(&mut ws_o2).await;
    ws_o2.send(json!({ "type": "music.play", "channel_id": cid2, "url": url }));
    let started2 = ws_o2
        .wait_music_where(&cid2, "music.track.started", "long started 2", T, |_| true)
        .await;
    let track2 = started2["track"]["id"].as_str().unwrap().to_string();
    assert_ne!(track2, track_id);
    send_listener_offer(&pc_o2, &ws_o2).await;
    ws_o2.wait_peer_connected(Duration::from_secs(8)).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        {
            let s = stats_o2.lock().unwrap();
            if s.frames >= 15 {
                assert!(s.loud_frames >= 8, "new session listener got {}/{} loud frames", s.loud_frames, s.frames);
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "new session listener received no audio (frames={})",
            stats_o2.lock().unwrap().frames
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
        ws_o2.drain_for(10).await;
    }

    // Last human disconnects abruptly: the server releases the room and the
    // session automatically (no listener / bot left behind).
    let _ = pc_o2.close().await;
    drop(ws_o2);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let (status, snap) = music_get(&client, &server.base, &owner_token, &cid2).await;
        assert_eq!(status, 200);
        if snap["state"]["active"] == false {
            assert_eq!(snap["state"]["status"], "idle");
            assert_eq!(snap["state"]["current_track"], Value::Null);
            assert_eq!(snap["state"]["listeners"], 0);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "session was not released after the last human disconnected: {snap}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut ws_o3 = WsClient::connect(&server.base, &owner_token).await;
    let hello_o3 = ws_o3.wait_for("owner hello 3", T, |v| v["type"] == "hello").await;
    assert_eq!(hello_o3["music"]["channels"], json!({}));
    assert_eq!(hello_o3["voice"]["members"], json!([]));

    server.handle.stop().await;
}
