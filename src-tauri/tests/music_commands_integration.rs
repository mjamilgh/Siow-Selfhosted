//! Command-driven music tests: chat slash commands handled over WebSocket,
//! online discovery through local provider fixtures, scoped/expiring search
//! results, queue controls, radio, permissions/localization, provider
//! security and rate limiting. Real WebRTC Opus delivery is verified through
//! the shared test listener.
#![cfg(feature = "host-edition")]

mod music_common;

use std::time::Duration;

use music_common::*;
use serde_json::{json, Value};
use siow_lib::server::models::MusicOptions;

const T: Duration = Duration::from_secs(12);

// ------------------------------------------------------------------- helpers

fn json_route(value: &Value) -> FixedRoute {
    FixedRoute::ok("application/json", serde_json::to_vec(value).unwrap())
}

fn provider_options(port: u16, providers: &[&str]) -> MusicOptions {
    let mut opts = music_options();
    opts.test_hooks.provider_overrides = providers
        .iter()
        .map(|p| {
            let prefix = match *p {
                "archive" => "ia",
                "commons" => "wm",
                "radio" => "rb",
                "jamendo" => "jam",
                other => other,
            };
            ((*p).to_string(), format!("http://{FIXTURE_HOST}:{port}/{prefix}"))
        })
        .collect();
    opts
}

/// A continuous live-style radio stream (ICY metadata, no Content-Length) so
/// the server marks the track as live while it plays.
fn live_radio_route(freq: f32, title: &str) -> FixedRoute {
    let audio = make_ogg_opus(30.0, freq);
    let stream = interleave_icy(&audio, 4096, &[(20_000, title)]);
    let mut live = FixedRoute::ok("audio/ogg", stream).header("icy-metaint", "4096");
    live.no_content_length = true;
    live.chunk_size = 2048;
    live.chunk_delay_ms = 35;
    live
}

/// Registers one Internet Archive document and its metadata route. Returns the
/// search document to place in the provider's search response.
fn add_archive_item(
    routes: &Routes,
    id: &str,
    title: &str,
    artist: &str,
    license: Option<&str>,
    file: Option<&str>,
    duration_secs: &str,
) -> Value {
    let mut meta = json!({
        "title": title,
        "creator": artist,
        "length": duration_secs,
    });
    if let Some(lic) = license {
        meta["licenseurl"] = json!(lic);
    }
    let files = match file {
        Some(name) => json!([{ "name": name, "size": 400_000, "length": duration_secs }]),
        None => json!([]),
    };
    add_route(
        routes,
        &format!("/ia/metadata/{id}"),
        json_route(&json!({ "metadata": meta, "files": files })),
    );
    let mut doc = json!({ "identifier": id, "title": title, "creator": artist });
    if let Some(lic) = license {
        doc["licenseurl"] = json!(lic);
    }
    doc
}

fn add_archive_search(routes: &Routes, docs: &[Value]) {
    add_route(
        routes,
        "/ia/advancedsearch.php",
        json_route(&json!({ "response": { "docs": docs } })),
    );
}

fn commons_page(
    title: &str,
    mime: &str,
    url: &str,
    license_short: Option<&str>,
    artist: &str,
) -> Value {
    let mut ext = serde_json::Map::new();
    if let Some(lic) = license_short {
        ext.insert("LicenseShortName".into(), json!({ "value": lic }));
    }
    if !artist.is_empty() {
        ext.insert("Artist".into(), json!({ "value": artist }));
    }
    json!({
        "title": format!("File:{title}"),
        "imageinfo": [{
            "mime": mime,
            "url": url,
            "duration": 30.0,
            "size": 120_000,
            "extmetadata": Value::Object(ext),
        }]
    })
}

fn add_commons_pages(routes: &Routes, pages: &[Value]) {
    add_route(
        routes,
        "/wm/w/api.php",
        json_route(&json!({ "query": { "pages": pages } })),
    );
}

fn empty_commons(routes: &Routes) {
    add_route(
        routes,
        "/wm/w/api.php",
        json_route(&json!({ "batchcomplete": true })),
    );
}

fn radio_station(name: &str, url: &str, codec: &str, ok: bool, hls: bool, tags: &str) -> Value {
    json!({
        "name": name,
        "url_resolved": url,
        "codec": codec,
        "lastcheckok": ok,
        "hls": hls,
        "tags": tags,
        "country": "Testland",
    })
}

fn add_radio_stations(routes: &Routes, stations: &[Value]) {
    add_route(routes, "/rb/json/stations/search", json_route(&json!(stations)));
}

async fn create_text_channel(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    name: &str,
) -> String {
    let res = client
        .post(format!("{base}/api/channels"))
        .bearer_auth(token)
        .json(&json!({ "name": name, "kind": "text" }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "create text channel failed: {body}");
    body["id"].as_str().unwrap().to_string()
}

async fn get_messages(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel_id: &str,
) -> Vec<Value> {
    let res = client
        .get(format!("{base}/api/channels/{channel_id}/messages"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "list messages failed: {body}");
    body.as_array().cloned().unwrap_or_default()
}

async fn join_voice(ws: &mut WsClient, channel_id: &str, min_members: usize) {
    ws.send(json!({ "type": "voice.join", "channel_id": channel_id }));
    let cid = channel_id.to_string();
    ws.wait_for("voice.room join", T, move |v| {
        v["type"] == "voice.room"
            && v["room"]["channel_id"] == cid.as_str()
            && v["room"]["members"]
                .as_array()
                .map(|m| m.len() >= min_members)
                .unwrap_or(false)
    })
    .await;
}

fn is_bot_in_voice(v: &Value, channel_id: &str) -> bool {
    v["type"] == "voice.room"
        && v["room"]["channel_id"] == channel_id
        && v["room"]["members"]
            .as_array()
            .map(|m| {
                m.iter().any(|u| {
                    u["user"]["id"] == MUSIC_BOT_ID && u["user"]["display_name"] == "Siow Music"
                })
            })
            .unwrap_or(false)
}

/// Waits for the bot to be visible in the voice room, checking events already
/// observed on this connection (they may have arrived before a chat reply).
async fn wait_bot_in_voice_since(ws: &mut WsClient, since: usize, channel_id: &str) -> Value {
    if let Some(v) = ws
        .seen
        .iter()
        .skip(since)
        .rev()
        .find(|v| is_bot_in_voice(v, channel_id))
    {
        return v.clone();
    }
    let cid = channel_id.to_string();
    ws.wait_for("bot joined voice room", T, move |v| {
        is_bot_in_voice(v, &cid)
    })
    .await
}

/// Sends `/command` via `music.command` and waits for the next bot chat reply
/// in the same channel that matches `pred`. Returns the bot reply text.
async fn command_reply<F: Fn(&str) -> bool>(
    ws: &mut WsClient,
    channel_id: &str,
    text: &str,
    lang: &str,
    what: &str,
    pred: F,
) -> String {
    ws.send(json!({
        "type": "music.command",
        "channel_id": channel_id,
        "text": text,
        "lang": lang,
    }));
    let cid = channel_id.to_string();
    let ev = ws
        .wait_for(&format!("bot reply ({what})"), T, move |v| {
            v["type"] == "message.new"
                && v["message"]["channel_id"] == cid
                && v["message"]["user"]["id"] == MUSIC_BOT_ID
                && v["message"]["content"]
                    .as_str()
                    .map(&pred)
                    .unwrap_or(false)
        })
        .await;
    ev["message"]["content"].as_str().unwrap().to_string()
}

/// Sends `/command` via `music.command` at a human pace (one command per
/// ~0.55 s) so long end-to-end tests stay below the production per-user
/// command bucket (20 commands per 10 s). Rate-limit tests use raw sends.
async fn paced_command_reply<F: Fn(&str) -> bool>(
    ws: &mut WsClient,
    channel_id: &str,
    text: &str,
    lang: &str,
    what: &str,
    pred: F,
) -> String {
    tokio::time::sleep(Duration::from_millis(550)).await;
    command_reply(ws, channel_id, text, lang, what, pred).await
}

/// Waits for a bot chat reply without sending a new command.
async fn wait_bot_reply<F: Fn(&str) -> bool>(
    ws: &mut WsClient,
    channel_id: &str,
    what: &str,
    pred: F,
) -> String {
    let cid = channel_id.to_string();
    let ev = ws
        .wait_for(&format!("bot reply ({what})"), T, move |v| {
            v["type"] == "message.new"
                && v["message"]["channel_id"] == cid
                && v["message"]["user"]["id"] == MUSIC_BOT_ID
                && v["message"]["content"]
                    .as_str()
                    .map(&pred)
                    .unwrap_or(false)
        })
        .await;
    ev["message"]["content"].as_str().unwrap().to_string()
}

/// Finds a music event in the events already observed since `since` (a music
/// event emitted synchronously with a command precedes its chat reply) or
/// waits for it to arrive.
async fn music_event_since<F: Fn(&Value) -> bool>(
    ws: &mut WsClient,
    since: usize,
    channel_id: &str,
    kind: &str,
    what: &str,
    pred: F,
) -> Value {
    if let Some(v) = ws
        .seen
        .iter()
        .skip(since)
        .rev()
        .find(|v| v["type"] == kind && v["channel_id"] == channel_id && pred(v))
    {
        return v.clone();
    }
    ws.wait_music_where(channel_id, kind, what, T, pred).await
}

fn has_persian(text: &str) -> bool {
    text.chars()
        .any(|c| ('\u{0600}'..='\u{06FF}').contains(&c))
}

/// Waits until the listener peer has decoded enough real non-silent Opus RTP
/// frames from the music bot.
async fn wait_real_audio(stats: &std::sync::Arc<std::sync::Mutex<ListenerStats>>, label: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let (frames, loud, max_rms) = {
            let s = stats.lock().unwrap();
            (s.frames, s.loud_frames, s.max_rms)
        };
        if frames >= 15 && loud >= 8 && max_rms > 0.05 {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{label}: no real audio decoded: frames={frames} loud={loud} max_rms={max_rms}"
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
}

// ================================================ help / parsing / locale

#[tokio::test]
async fn help_parse_errors_and_localized_bot_replies() {
    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let general = "general";

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;

    let help = command_reply(&mut ws, general, "/help", "en", "help en", |c| {
        c.starts_with("Siow Music commands")
    })
    .await;
    for needle in [
        "/play <song, artist or URL>",
        "/search <text>",
        "/play <number>",
        "/radio <station or query>",
        "/queue",
        "/nowplaying",
        "/pause",
        "/resume",
        "/skip",
        "/stop",
        "/clear",
        "/remove <number>",
        "/volume <0-100>",
        "/shuffle",
        "/repeat off|one|all",
        "/join",
        "/leave",
        "/help",
        "CC BY",
    ] {
        assert!(help.contains(needle), "help missing {needle:?}: {help}");
    }

    let help_fa = command_reply(&mut ws, general, "/h", "fa", "help fa", |c| {
        has_persian(c) && c.contains("/play") && c.contains("/radio")
    })
    .await;
    assert_ne!(help_fa, help);
    assert!(help_fa.contains("/help"));
    assert!(help_fa.contains("Siow Music"));

    // Aliases behave like their full commands.
    command_reply(&mut ws, general, "/np", "en", "np alias", |c| {
        c.contains("Nothing is playing")
    })
    .await;
    command_reply(&mut ws, general, "/q", "en", "q alias", |c| {
        c.contains("The queue is empty")
    })
    .await;

    // Invalid and missing arguments produce localized bot chat replies.
    let vol = command_reply(&mut ws, general, "/volume 101", "en", "vol range", |c| {
        c.contains("Volume must be")
    })
    .await;
    assert_eq!(vol, "Volume must be a whole number between 0 and 100.");
    let vol_fa = command_reply(&mut ws, general, "/volume 101", "fa", "vol range fa", |c| {
        has_persian(c) && c.contains("۱۰۰")
    })
    .await;
    assert!(has_persian(&vol_fa), "farsi reply expected: {vol_fa}");
    assert_ne!(vol_fa, vol);

    let unknown = command_reply(&mut ws, general, "/bogus", "en", "unknown", |c| {
        c.starts_with("Unknown command: /bogus")
    })
    .await;
    assert!(unknown.contains("/help"));

    let missing_remove = command_reply(&mut ws, general, "/remove", "en", "remove arg", |c| {
        c.starts_with("Usage: /remove <number>")
    })
    .await;
    assert!(missing_remove.contains("/remove"));
    command_reply(&mut ws, general, "/play", "en", "play arg", |c| {
        c.starts_with("Usage: /play")
    })
    .await;
    command_reply(&mut ws, general, "/repeat sometimes", "en", "repeat arg", |c| {
        c.contains("Repeat mode must be off, one or all.")
    })
    .await;
    command_reply(&mut ws, general, "/shuffle maybe", "en", "shuffle arg", |c| {
        c.contains("Usage: /shuffle [on|off]")
    })
    .await;
    command_reply(&mut ws, general, "hello bot", "en", "non slash", |c| {
        c.contains("Type /help")
    })
    .await;

    // Missing voice guidance (localized).
    let no_voice = command_reply(
        &mut ws,
        general,
        "/play https://example.com/song.ogg",
        "en",
        "no voice",
        |c| c.contains("Join a voice channel first"),
    )
    .await;
    assert_eq!(
        no_voice,
        "Join a voice channel first, or run this command from a voice channel."
    );
    let no_voice_fa = command_reply(
        &mut ws,
        general,
        "/play https://example.com/song.ogg",
        "fa",
        "no voice fa",
        |c| has_persian(c) && !c.contains("Join a voice"),
    )
    .await;
    assert_ne!(no_voice_fa, no_voice);

    // Bot replies are persisted as bot-authored chat messages; commands are
    // never published or persisted as user chat messages.
    let stored = get_messages(&client, &server.base, &token, general).await;
    assert!(!stored.is_empty());
    assert!(
        stored.iter().all(|m| m["user"]["id"] == MUSIC_BOT_ID),
        "only bot messages may exist in the channel: {stored:?}"
    );
    assert!(
        stored
            .iter()
            .all(|m| !m["content"].as_str().unwrap_or("").starts_with('/')),
        "command text must never be stored as chat: {stored:?}"
    );
    let first = &stored[0];
    assert_eq!(first["user"]["display_name"], "Siow Music");
    assert_eq!(first["content"], help.as_str());
    assert!(
        stored.iter().any(|m| m["content"] == help_fa.as_str()),
        "Persian reply must persist verbatim"
    );

    server.handle.stop().await;
}

// =================================================== search scope + real audio

#[tokio::test]
async fn search_selection_is_scoped_and_plays_real_opus_audio() {
    let routes = new_routes();
    let doc_a = add_archive_item(
        &routes,
        "alpha",
        "Alpha Song",
        "Artist A",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("alpha.ogg"),
        "185",
    );
    let doc_b = add_archive_item(
        &routes,
        "beta",
        "Beta Song",
        "Artist B",
        Some("https://creativecommons.org/publicdomain/zero/1.0/"),
        Some("beta.ogg"),
        "120",
    );
    add_archive_search(&routes, &[doc_a, doc_b]);
    empty_commons(&routes);
    add_route(
        &routes,
        "/ia/download/alpha/alpha.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/ia/download/beta/beta.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 660.0)),
    );
    let addr = spawn_fixture(routes.clone()).await;

    let mut opts = provider_options(addr.port(), &["archive", "commons"]);
    opts.test_hooks.search_ttl_ms = Some(300_000);
    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let owner_id = owner["user"]["id"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "living-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "music-chat").await;
    let other = create_text_channel(&client, &server.base, &token, "other-chat").await;

    let alice = register_member(&client, &server.base, &token, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("owner hello", T, |v| v["type"] == "hello").await;
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello", T, |v| v["type"] == "hello")
        .await;

    join_voice(&mut ws, &voice, 1).await;
    join_voice(&mut ws_alice, &voice, 2).await;
    let (pc, stats) = attach_listener(&mut ws).await;

    // `/search` lists results without starting playback, with every required
    // field: title, artist, duration, provider, license, playability.
    let listing = command_reply(&mut ws, &chat, "/search moonlight", "en", "search", |c| {
        c.contains("Search results for \"moonlight\"")
    })
    .await;
    assert!(listing.contains("2 playable match(es)"), "{listing}");
    assert!(listing.contains("Use /play <number>"), "{listing}");
    assert!(listing.contains("1. Alpha Song — Artist A · 3:05"), "{listing}");
    assert!(
        listing.contains("Provider: Internet Archive · License: CC BY 4.0 (verified)"),
        "{listing}"
    );
    assert!(
        listing.contains("https://creativecommons.org/licenses/by/"),
        "{listing}"
    );
    assert!(listing.contains("Playable: yes"), "{listing}");
    assert!(listing.contains("2. Beta Song — Artist B · 2:00"), "{listing}");
    assert!(listing.contains("License: CC0 1.0 (verified)"), "{listing}");

    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["active"], false, "search must not auto-play: {snap}");

    // Another user in the same channel cannot select the owner's results.
    let alice_err = command_reply(
        &mut ws_alice,
        &chat,
        "/play 1",
        "en",
        "alice no search",
        |c| c.contains("no active search results"),
    )
    .await;
    assert!(alice_err.contains("Run /search <text> first"), "{alice_err}");

    // Out-of-range selection is rejected with the localized range.
    let bad = command_reply(&mut ws, &chat, "/play 3", "en", "bad index", |c| {
        c.contains("Choose a result number")
    })
    .await;
    assert!(bad.contains("between 1 and 2"), "{bad}");

    // Search contexts are scoped per channel as well as per user.
    let wrong_chan = command_reply(&mut ws, &other, "/play 1", "en", "other channel", |c| {
        c.contains("no active search results")
    })
    .await;
    assert!(wrong_chan.contains("Run /search <text> first"), "{wrong_chan}");
    let (_, snap_other) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap_other["state"]["active"], false, "failed selections must not play");

    // `/play 1` selects the first stored result and starts real playback.
    let mark = ws.seen.len();
    let loading = command_reply(&mut ws, &chat, "/play 1", "en", "play 1", |c| {
        c.contains("Loading: Alpha Song")
    })
    .await;
    assert!(loading.contains("Artist A"), "{loading}");
    assert!(loading.contains("Internet Archive"), "{loading}");
    assert!(loading.contains("CC BY 4.0"), "{loading}");
    let started = music_event_since(&mut ws, mark, &voice, "music.track.started", "alpha", |v| {
        v["track"]["title"] == "Alpha Song"
    })
    .await;
    let _ = assert_music_event(&started, &voice, "music.track.started");
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;

    let now_playing = wait_bot_reply(&mut ws, &chat, "now playing", |c| {
        c.starts_with("Now playing: Alpha Song")
    })
    .await;
    assert!(now_playing.contains("Artist A"), "{now_playing}");
    assert!(now_playing.contains("Internet Archive"), "{now_playing}");
    assert!(now_playing.contains("CC BY 4.0"), "{now_playing}");

    // A second client receives the playback event and bot confirmation.
    ws_alice
        .wait_music_where(&voice, "music.track.started", "alpha for alice", T, |v| {
            v["track"]["title"] == "Alpha Song"
        })
        .await;
    wait_bot_reply(&mut ws_alice, &chat, "now playing for alice", |c| {
        c.starts_with("Now playing: Alpha Song")
    })
    .await;

    // Real decoded Opus RTP frames (non-silent 440 Hz tone).
    wait_real_audio(&stats, "alpha").await;

    // `/np` shows the live server-authoritative state.
    let np = command_reply(&mut ws, &chat, "/np", "en", "np playing", |c| {
        c.starts_with("Now playing: Alpha Song")
    })
    .await;
    assert!(np.contains("Status: playing"), "{np}");
    assert!(np.contains("Volume: 80%"), "{np}");
    assert!(np.contains("Queue: 0"), "{np}");

    // Queueing a second search result, viewing, removing and replaying it.
    let queued = command_reply(&mut ws, &chat, "/play 2", "en", "play 2", |c| {
        c.contains("Added to queue (#1): Beta Song")
    })
    .await;
    assert!(queued.contains("Artist B"), "{queued}");
    assert!(queued.contains("CC0 1.0"), "{queued}");

    let queue = command_reply(&mut ws, &chat, "/queue", "en", "queue", |c| {
        c.contains("Queue (1 waiting)")
    })
    .await;
    assert!(queue.contains("Current: Alpha Song"), "{queue}");
    assert!(queue.contains("1. Beta Song"), "{queue}");

    let removed = command_reply(&mut ws, &chat, "/remove 1", "en", "remove 1", |c| {
        c.starts_with("Removed from queue: Beta Song")
    })
    .await;
    assert!(removed.contains("Beta Song"), "{removed}");

    command_reply(&mut ws, &chat, "/play 2", "en", "play 2 again", |c| {
        c.contains("Added to queue (#1): Beta Song")
    })
    .await;
    let mark = ws.seen.len();
    let skipped = command_reply(&mut ws, &chat, "/skip", "en", "skip to beta", |c| {
        c.starts_with("Skipped: Alpha Song")
    })
    .await;
    assert!(skipped.contains("Alpha Song"), "{skipped}");
    music_event_since(&mut ws, mark, &voice, "music.track.started", "beta", |v| {
        v["track"]["title"] == "Beta Song"
    })
    .await;
    wait_bot_reply(&mut ws, &chat, "beta now playing", |c| {
        c.starts_with("Now playing: Beta Song")
    })
    .await;

    // `/stop` ends playback, and `/leave` reports that no session remains.
    let mark = ws.seen.len();
    let stopped = command_reply(&mut ws, &chat, "/stop", "en", "stop", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    assert!(stopped.contains("left the voice channel"), "{stopped}");
    music_event_since(&mut ws, mark, &voice, "music.stopped", "stopped", |_| true).await;
    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["active"], false, "stop must end session: {snap}");
    command_reply(&mut ws, &chat, "/leave", "en", "leave without session", |c| {
        c.contains("There is no active music session")
    })
    .await;

    // Persisted history: bot-authored replies only, no user command messages.
    let stored = get_messages(&client, &server.base, &token, &chat).await;
    assert!(
        stored.iter().all(|m| m["user"]["id"] == MUSIC_BOT_ID),
        "commands must never be stored as user messages: {stored:?}"
    );
    assert!(
        stored
            .iter()
            .all(|m| !m["content"].as_str().unwrap_or("").starts_with('/')),
        "commands must never be stored as chat messages"
    );
    assert!(stored
        .iter()
        .any(|m| m["content"].as_str().unwrap_or("").starts_with("Now playing: Alpha Song")));
    assert!(stored
        .iter()
        .any(|m| m["content"].as_str().unwrap_or("").contains("Search results for \"moonlight\"")));
    assert!(!stored.iter().any(|m| m["user"]["id"] == owner_id.as_str()));
    let stored_other = get_messages(&client, &server.base, &token, &other).await;
    assert_eq!(stored_other.len(), 1, "only the scoped error reply in other channel");
    assert!(stored_other[0]["content"]
        .as_str()
        .unwrap()
        .contains("no active search results"));

    let _ = pc.close().await;
    server.handle.stop().await;
}

#[tokio::test]
async fn expired_search_results_are_rejected() {
    let routes = new_routes();
    let doc_a = add_archive_item(
        &routes,
        "alpha",
        "Alpha Song",
        "Artist A",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("alpha.ogg"),
        "60",
    );
    let doc_b = add_archive_item(
        &routes,
        "beta",
        "Beta Song",
        "Artist B",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("beta.ogg"),
        "60",
    );
    add_archive_search(&routes, &[doc_a, doc_b]);
    empty_commons(&routes);
    add_route(
        &routes,
        "/ia/download/alpha/alpha.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/ia/download/beta/beta.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    let addr = spawn_fixture(routes.clone()).await;

    let mut opts = provider_options(addr.port(), &["archive", "commons"]);
    opts.test_hooks.search_ttl_ms = Some(350);
    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "expiry-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "expiry-chat").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    join_voice(&mut ws, &voice, 1).await;

    let listing = command_reply(&mut ws, &chat, "/search oldies", "en", "search", |c| {
        c.contains("Search results for \"oldies\"")
    })
    .await;
    assert!(listing.contains("expire in 1 minute(s)"), "{listing}");

    tokio::time::sleep(Duration::from_millis(700)).await;
    let expired = command_reply(&mut ws, &chat, "/play 1", "en", "expired", |c| {
        c.contains("expired")
    })
    .await;
    assert_eq!(expired, "Those search results have expired. Run /search again.");
    let again = command_reply(&mut ws, &chat, "/play 1", "en", "gone", |c| {
        c.contains("no active search results")
    })
    .await;
    assert!(again.contains("Run /search <text> first"), "{again}");

    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["active"], false);

    server.handle.stop().await;
}

// ============================================ /play queries + direct URLs

#[tokio::test]
async fn play_query_single_autoplay_multi_list_direct_url_and_errors() {
    let routes = new_routes();
    let doc_solo = add_archive_item(
        &routes,
        "solo",
        "Solo Tone",
        "Solo Artist",
        Some("https://creativecommons.org/licenses/by-sa/4.0/"),
        Some("solo.ogg"),
        "95",
    );
    add_archive_search(&routes, &[doc_solo]);
    empty_commons(&routes);
    add_route(
        &routes,
        "/ia/download/solo/solo.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    let doc_alpha = add_archive_item(
        &routes,
        "alpha",
        "Alpha Song",
        "Artist A",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("alpha.ogg"),
        "185",
    );
    let doc_beta = add_archive_item(
        &routes,
        "beta",
        "Beta Song",
        "Artist B",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("beta.ogg"),
        "120",
    );
    add_route(
        &routes,
        "/ia/download/alpha/alpha.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/ia/download/beta/beta.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 660.0)),
    );
    add_route(
        &routes,
        "/DirectTone.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 550.0)),
    );
    let addr = spawn_fixture(routes.clone()).await;
    let direct = fixture_url(addr, "/DirectTone.ogg");
    let missing = fixture_url(addr, "/missing.ogg");

    let mut opts = provider_options(addr.port(), &["archive", "commons"]);
    opts.test_hooks.search_ttl_ms = Some(300_000);
    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "query-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "query-chat").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    join_voice(&mut ws, &voice, 1).await;
    let (pc, stats) = attach_listener(&mut ws).await;

    // Single suitable match: `/play <query>` resolves and starts automatically.
    let mark = ws.seen.len();
    let loading = command_reply(&mut ws, &chat, "/play solo tone", "en", "auto play", |c| {
        c.contains("Loading: Solo Tone")
    })
    .await;
    assert!(loading.contains("Solo Artist"), "{loading}");
    assert!(loading.contains("CC BY-SA 4.0"), "{loading}");
    music_event_since(&mut ws, mark, &voice, "music.track.started", "solo", |v| {
        v["track"]["title"] == "Solo Tone"
    })
    .await;
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws, &chat, "solo now playing", |c| {
        c.starts_with("Now playing: Solo Tone")
    })
    .await;
    wait_real_audio(&stats, "solo").await;

    // Multiple suitable matches: numbered list, no automatic playback change.
    add_archive_search(&routes, &[doc_alpha, doc_beta]);
    let listing = command_reply(&mut ws, &chat, "/play alpha beta", "en", "multi list", |c| {
        c.contains("Search results for \"alpha beta\"")
    })
    .await;
    assert!(listing.contains("2 playable match(es)"), "{listing}");
    assert!(listing.contains("1. Alpha Song"), "{listing}");
    assert!(listing.contains("2. Beta Song"), "{listing}");
    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["current_track"]["title"], "Solo Tone");
    assert_eq!(snap["state"]["queue"], json!([]), "multi-match /play must not enqueue");

    // `/play <number>` picks from the just-stored list.
    let queued = command_reply(&mut ws, &chat, "/play 2", "en", "pick 2", |c| {
        c.contains("Added to queue (#1): Beta Song")
    })
    .await;
    assert!(queued.contains("Artist B"), "{queued}");

    // Direct URL playback through `/play <URL>` still works.
    let direct_reply = command_reply(
        &mut ws,
        &chat,
        &format!("/play {direct}"),
        "en",
        "direct url",
        |c| c.starts_with("Added to queue (#2)"),
    )
    .await;
    assert!(direct_reply.contains("DirectTone"), "{direct_reply}");
    assert!(direct_reply.contains("Direct URL"), "{direct_reply}");
    assert!(direct_reply.contains("not verified"), "{direct_reply}");

    let queue = command_reply(&mut ws, &chat, "/queue", "en", "queue direct", |c| {
        c.contains("Queue (2 waiting)")
    })
    .await;
    assert!(queue.contains("Beta Song"), "{queue}");
    assert!(queue.contains("DirectTone"), "{queue}");

    // Unsafe URL schemes, credentials and hosts are rejected with localized
    // chat errors that never echo credentials or internal addresses.
    let ftp = command_reply(
        &mut ws,
        &chat,
        "/play ftp://example.com/song.mp3",
        "en",
        "ftp url",
        |c| c.contains("URL scheme is not supported"),
    )
    .await;
    assert!(ftp.contains("https://"), "{ftp}");
    let creds = command_reply(
        &mut ws,
        &chat,
        "/play http://user:sup3rsecret@127.0.0.1:9/x.mp3",
        "en",
        "credential url",
        |c| c.contains("URL is not valid"),
    )
    .await;
    assert!(!creds.contains("sup3rsecret"), "credentials leaked: {creds}");
    assert!(!creds.contains("127.0.0.1"), "internal url leaked: {creds}");
    let local = command_reply(
        &mut ws,
        &chat,
        "/play https://service.internal/song.ogg",
        "en",
        "internal host url",
        |c| c.contains("local, internal or otherwise not allowed"),
    )
    .await;
    assert!(local.contains("public audio hosts"), "{local}");

    // Failing direct source: bot reports the playback failure in chat.
    let mark = ws.seen.len();
    command_reply(&mut ws, &chat, "/stop", "en", "stop", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws, mark, &voice, "music.stopped", "stopped", |_| true).await;
    let failing = command_reply(
        &mut ws,
        &chat,
        &format!("/play {missing}"),
        "en",
        "missing loading",
        |c| c.contains("Loading: missing"),
    )
    .await;
    assert!(failing.contains("Direct URL"), "{failing}");
    let failed = wait_bot_reply(&mut ws, &chat, "missing failure", |c| {
        c.contains("Could not play missing")
    })
    .await;
    assert!(failed.contains("was not found (404)"), "{failed}");

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ============================================ ordinary member commands

#[tokio::test]
async fn ordinary_member_can_run_every_control_command_with_sync() {
    let routes = new_routes();
    add_route(
        &routes,
        "/TrackOne.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 330.0)),
    );
    add_route(
        &routes,
        "/TrackTwo.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/TrackThree.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 550.0)),
    );
    let addr = spawn_fixture(routes).await;
    let url = |p: &str| fixture_url(addr, p);

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let owner_token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &owner_token, "control-room").await;
    let chat = create_text_channel(&client, &server.base, &owner_token, "control-chat").await;

    let alice = register_member(&client, &server.base, &owner_token, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let bob = register_member(&client, &server.base, &owner_token, "bob", "Bob").await;
    let bob_token = bob["token"].as_str().unwrap().to_string();

    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello", T, |v| v["type"] == "hello")
        .await;
    let mut ws_bob = WsClient::connect(&server.base, &bob_token).await;
    ws_bob
        .wait_for("bob hello", T, |v| v["type"] == "hello")
        .await;

    join_voice(&mut ws_alice, &voice, 1).await;
    join_voice(&mut ws_bob, &voice, 2).await;

    // `/join` brings the bot into Alice's voice room as an idle participant.
    let mark = ws_alice.seen.len();
    let joined = paced_command_reply(&mut ws_alice, &chat, "/join", "en", "join", |c| {
        c.starts_with("Joined voice channel")
    })
    .await;
    assert!(joined.contains("control-room"), "{joined}");
    wait_bot_in_voice_since(&mut ws_alice, mark, &voice).await;
    ws_bob.wait_music(&voice, "music.bot.joined", T).await;

    paced_command_reply(&mut ws_alice, &chat, "/np", "en", "np idle", |c| {
        c.contains("Nothing is playing in this voice channel")
    })
    .await;
    paced_command_reply(&mut ws_alice, &chat, "/pause", "en", "pause idle", |c| {
        c.contains("Nothing is playing right now")
    })
    .await;

    // Member plays a track and queues two more via direct URLs. A listener
    // peer is attached so real playout begins and the bot confirms "Now playing".
    let (pc_alice, _stats_alice) = attach_listener(&mut ws_alice).await;
    let mark = ws_alice.seen.len();
    paced_command_reply(
        &mut ws_alice,
        &chat,
        &format!("/play {}", url("/TrackOne.ogg")),
        "en",
        "play one",
        |c| c.starts_with("Loading: TrackOne"),
    )
    .await;
    let started = music_event_since(
        &mut ws_alice,
        mark,
        &voice,
        "music.track.started",
        "one started",
        |v| v["track"]["title"] == "TrackOne",
    )
    .await;
    let _ = assert_music_event(&started, &voice, "music.track.started");
    send_listener_offer(&pc_alice, &ws_alice).await;
    ws_alice.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws_alice, &chat, "one now playing", |c| {
        c.starts_with("Now playing: TrackOne")
    })
    .await;
    ws_bob
        .wait_music_where(&voice, "music.track.started", "one started", T, |v| {
            v["track"]["title"] == "TrackOne"
        })
        .await;

    let q2 = paced_command_reply(
        &mut ws_alice,
        &chat,
        &format!("/play {}", url("/TrackTwo.ogg")),
        "en",
        "play two",
        |c| c.contains("Added to queue (#1): TrackTwo"),
    )
    .await;
    assert!(q2.contains("Direct URL"), "{q2}");
    paced_command_reply(
        &mut ws_alice,
        &chat,
        &format!("/play {}", url("/TrackThree.ogg")),
        "en",
        "play three",
        |c| c.contains("Added to queue (#2): TrackThree"),
    )
    .await;
    // Bob observes the queue update broadcast.
    ws_bob.wait_music(&voice, "music.queue.updated", T).await;

    // `/queue` from Bob (also an ordinary member) displays the shared queue.
    let queue = paced_command_reply(&mut ws_bob, &chat, "/queue", "en", "queue bob", |c| {
        c.contains("Queue (2 waiting)")
    })
    .await;
    assert!(queue.contains("volume 80%"), "{queue}");
    assert!(queue.contains("shuffle off"), "{queue}");
    assert!(queue.contains("repeat off"), "{queue}");
    assert!(queue.contains("Current: TrackOne"), "{queue}");
    assert!(queue.contains("1. TrackTwo"), "{queue}");
    assert!(queue.contains("2. TrackThree"), "{queue}");

    // Pause / resume by different members, synced to both clients.
    let mark = ws_alice.seen.len();
    let paused = paced_command_reply(&mut ws_alice, &chat, "/pause", "en", "pause", |c| {
        c.starts_with("Paused: TrackOne")
    })
    .await;
    assert!(paused.contains("/resume"), "{paused}");
    music_event_since(&mut ws_alice, mark, &voice, "music.paused", "alice paused", |_| true).await;
    let mark_bob = ws_bob.seen.len();
    ws_bob
        .wait_music_where(&voice, "music.paused", "bob paused", T, |_| true)
        .await;
    let _ = mark_bob;
    let np_paused = paced_command_reply(&mut ws_alice, &chat, "/np", "en", "np paused", |c| {
        c.contains("Status: paused")
    })
    .await;
    assert!(np_paused.contains("TrackOne"), "{np_paused}");

    let mark = ws_bob.seen.len();
    paced_command_reply(&mut ws_bob, &chat, "/resume", "en", "resume", |c| {
        c.starts_with("Resumed: TrackOne")
    })
    .await;
    music_event_since(&mut ws_bob, mark, &voice, "music.resumed", "bob resumed", |_| true).await;
    ws_alice
        .wait_music_where(&voice, "music.resumed", "alice resumed", T, |_| true)
        .await;

    // Volume / shuffle / repeat.
    let mark = ws_alice.seen.len();
    paced_command_reply(&mut ws_alice, &chat, "/volume 35", "en", "volume", |c| {
        c.contains("Volume set to 35%")
    })
    .await;
    ws_bob
        .wait_music_where(&voice, "music.volume.updated", "bob volume", T, |v| v["volume"] == 35)
        .await;
    let _ = mark;
    let (_, snap_bob) = music_get(&client, &server.base, &bob_token, &voice).await;
    assert_eq!(snap_bob["state"]["volume"], 35);

    paced_command_reply(&mut ws_alice, &chat, "/shuffle", "en", "shuffle on", |c| {
        c.contains("Shuffle is now on")
    })
    .await;
    let (_, snap) = music_get(&client, &server.base, &alice_token, &voice).await;
    assert_eq!(snap["state"]["shuffle"], true);
    paced_command_reply(&mut ws_alice, &chat, "/shuffle off", "en", "shuffle off", |c| {
        c.contains("Shuffle is now off")
    })
    .await;
    let (_, snap) = music_get(&client, &server.base, &alice_token, &voice).await;
    assert_eq!(snap["state"]["shuffle"], false);

    paced_command_reply(&mut ws_alice, &chat, "/repeat one", "en", "repeat one", |c| {
        c.contains("Repeat mode set to one")
    })
    .await;
    let (_, snap) = music_get(&client, &server.base, &alice_token, &voice).await;
    assert_eq!(snap["state"]["repeat"], "one");
    paced_command_reply(&mut ws_alice, &chat, "/repeat all", "en", "repeat all", |c| {
        c.contains("Repeat mode set to all")
    })
    .await;
    paced_command_reply(&mut ws_alice, &chat, "/repeat off", "en", "repeat off", |c| {
        c.contains("Repeat mode set to off")
    })
    .await;
    let (_, snap) = music_get(&client, &server.base, &alice_token, &voice).await;
    assert_eq!(snap["state"]["repeat"], "off");

    // Remove one queue entry; out-of-range is rejected. (Enabling shuffle
    // reorders the queue, so either remaining track may be first here.)
    let removed = paced_command_reply(&mut ws_alice, &chat, "/remove 1", "en", "remove first", |c| {
        c.starts_with("Removed from queue: Track")
    })
    .await;
    assert!(
        removed.contains("TrackTwo") || removed.contains("TrackThree"),
        "{removed}"
    );
    let bad = paced_command_reply(&mut ws_alice, &chat, "/remove 9", "en", "remove range", |c| {
        c.contains("Choose a queue item number")
    })
    .await;
    assert!(bad.contains("between 1 and 1"), "{bad}");

    // Clear the queue, then clear again when empty.
    let cleared = paced_command_reply(&mut ws_alice, &chat, "/clear", "en", "clear", |c| {
        c.starts_with("Cleared 1 queued track")
    })
    .await;
    assert!(cleared.contains("1 queued track"), "{cleared}");
    paced_command_reply(&mut ws_alice, &chat, "/clear", "en", "clear empty", |c| {
        c.contains("The queue is empty")
    })
    .await;

    // Skip with nothing queued leaves the session idle; `/stop` then ends it.
    let mark = ws_alice.seen.len();
    paced_command_reply(&mut ws_alice, &chat, "/skip", "en", "skip", |c| {
        c.starts_with("Skipped: TrackOne")
    })
    .await;
    music_event_since(&mut ws_alice, mark, &voice, "music.track.ended", "skipped", |v| {
        v["reason"] == "skipped"
    })
    .await;
    paced_command_reply(&mut ws_alice, &chat, "/skip", "en", "skip idle", |c| {
        c.contains("Skipped. Nothing is queued")
    })
    .await;
    paced_command_reply(&mut ws_bob, &chat, "/np", "en", "np idle after skip", |c| {
        c.contains("Nothing is playing in this voice channel")
    })
    .await;

    let mark = ws_alice.seen.len();
    paced_command_reply(&mut ws_alice, &chat, "/stop", "en", "stop", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws_alice, mark, &voice, "music.stopped", "stopped", |_| true).await;
    ws_bob
        .wait_music_where(&voice, "music.stopped", "bob stopped", T, |_| true)
        .await;
    let (_, snap) = music_get(&client, &server.base, &owner_token, &voice).await;
    assert_eq!(snap["state"]["active"], false);

    // `/join` then `/leave` ends an idle bot session.
    let mark = ws_alice.seen.len();
    paced_command_reply(&mut ws_alice, &chat, "/join", "en", "join again", |c| {
        c.starts_with("Joined voice channel")
    })
    .await;
    wait_bot_in_voice_since(&mut ws_alice, mark, &voice).await;
    let mark = ws_alice.seen.len();
    paced_command_reply(&mut ws_alice, &chat, "/leave", "en", "leave", |c| {
        c.starts_with("Left the voice channel")
    })
    .await;
    music_event_since(&mut ws_alice, mark, &voice, "music.bot.left", "bot left", |_| true).await;
    ws_bob
        .wait_music_where(&voice, "music.bot.left", "bob bot left", T, |_| true)
        .await;

    // Bot replies persisted once even though two clients observed them.
    let stored = get_messages(&client, &server.base, &owner_token, &chat).await;
    assert!(stored.iter().all(|m| m["user"]["id"] == MUSIC_BOT_ID));
    let paused_count = stored
        .iter()
        .filter(|m| {
            m["content"]
                .as_str()
                .unwrap_or("")
                .starts_with("Paused: TrackOne")
        })
        .count();
    assert_eq!(paused_count, 1, "bot reply stored once even with two clients");
    assert!(stored
        .iter()
        .all(|m| !m["content"].as_str().unwrap_or("").starts_with('/')));

    server.handle.stop().await;
}

// ================================================================== radio

#[tokio::test]
async fn radio_discovery_selection_and_playback() {
    let routes = new_routes();
    add_route(&routes, "/radio-a.ogg", live_radio_route(330.0, "Live A"));
    add_route(&routes, "/radio-b.ogg", live_radio_route(440.0, "Live B"));
    let addr = spawn_fixture(routes.clone()).await;
    let port = addr.port();
    let stations = vec![
        radio_station(
            "Jazz FM One",
            &fixture_url(addr, "/radio-a.ogg"),
            "OGG",
            true,
            false,
            "jazz, smooth",
        ),
        radio_station(
            "Jazz FM Two",
            &fixture_url(addr, "/radio-b.ogg"),
            "MP3",
            true,
            false,
            "jazz, soul",
        ),
    ];
    add_radio_stations(&routes, &stations);

    let mut opts = provider_options(port, &["radio"]);
    opts.test_hooks.search_ttl_ms = Some(300_000);
    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "radio-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "radio-chat").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    join_voice(&mut ws, &voice, 1).await;
    let (pc, stats) = attach_listener(&mut ws).await;

    // Multiple stations: numbered list with provider, tags, unverified license.
    let listing = command_reply(&mut ws, &chat, "/radio jazz", "en", "radio list", |c| {
        c.contains("Radio stations for \"jazz\"")
    })
    .await;
    assert!(listing.contains("2 stream(s)"), "{listing}");
    assert!(listing.contains("1. Jazz FM One — jazz, smooth"), "{listing}");
    assert!(listing.contains("Provider: Radio Browser"), "{listing}");
    assert!(
        listing.contains("Public internet radio stream — license not verified by Siow"),
        "{listing}"
    );
    assert!(listing.contains("(not verified)"), "{listing}");
    assert!(listing.contains("Playable: yes"), "{listing}");
    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["active"], false, "radio list must not autoplay: {snap}");

    // `/play 2` selects the second station and starts the live stream.
    let mark = ws.seen.len();
    let loading = command_reply(&mut ws, &chat, "/play 2", "en", "play radio 2", |c| {
        c.contains("Loading: Jazz FM Two")
    })
    .await;
    assert!(loading.contains("Radio Browser"), "{loading}");
    let started = music_event_since(
        &mut ws,
        mark,
        &voice,
        "music.track.started",
        "radio started",
        |v| v["track"]["title"] == "Jazz FM Two",
    )
    .await;
    let _ = assert_music_event(&started, &voice, "music.track.started");
    assert_eq!(started["track"]["source"], "radio", "{started}");
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws, &chat, "radio now playing", |c| {
        // The continuous stream sends ICY StreamTitle metadata ("Live B")
        // which replaces the station display name once real audio is decoded.
        c.starts_with("Now playing:") && (c.contains("Live B") || c.contains("Jazz FM Two"))
    })
    .await;

    let np = command_reply(&mut ws, &chat, "/np", "en", "np radio", |c| {
        c.starts_with("Now playing:") && (c.contains("Live B") || c.contains("Jazz FM Two"))
    })
    .await;
    assert!(np.contains("Radio Browser"), "{np}");
    assert!(np.contains("Public internet radio stream"), "{np}");

    wait_real_audio(&stats, "radio").await;
    let (_, snap) = music_get(&client, &server.base, &token, &voice).await;
    assert_eq!(snap["state"]["current_track"]["is_live"], true, "{snap}");
    assert_eq!(snap["state"]["current_track"]["source"], "radio", "{snap}");
    assert!(
        snap["state"]["current_track"]["license"].is_null(),
        "radio must never be presented as licensed: {snap}"
    );

    let mark = ws.seen.len();
    command_reply(&mut ws, &chat, "/stop", "en", "stop radio", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws, mark, &voice, "music.stopped", "radio stopped", |_| true).await;

    let _ = pc.close().await;

    // Single station: `/radio <query>` searches and plays it directly.
    let single = vec![radio_station(
        "Lofi Station",
        &fixture_url(addr, "/radio-a.ogg"),
        "OGG",
        true,
        false,
        "lofi",
    )];
    add_radio_stations(&routes, &single);
    let (pc2, stats2) = attach_listener(&mut ws).await;
    let mark = ws.seen.len();
    let loading = command_reply(&mut ws, &chat, "/radio lofi", "en", "radio single", |c| {
        c.contains("Loading: Lofi Station")
    })
    .await;
    assert!(loading.contains("Radio Browser"), "{loading}");
    music_event_since(&mut ws, mark, &voice, "music.track.started", "lofi started", |v| {
        v["track"]["title"] == "Lofi Station"
    })
    .await;
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc2, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws, &chat, "lofi now playing", |c| {
        c.starts_with("Now playing:") && (c.contains("Lofi Station") || c.contains("Live A"))
    })
    .await;
    wait_real_audio(&stats2, "lofi").await;

    // Provider failure yields a localized, actionable chat error.
    add_route(
        &routes,
        "/rb/json/stations/search",
        FixedRoute::status(500, "application/json", b"{}"),
    );
    let down = command_reply(&mut ws, &chat, "/radio anything", "en", "radio down", |c| {
        c.contains("Radio station discovery is unavailable")
    })
    .await;
    assert!(down.contains("/play <direct audio URL>"), "{down}");

    // Radio provider filters broken/HLS/unsupported/unsafe entries.
    let filtered = vec![
        radio_station(
            "Broken",
            &fixture_url(addr, "/radio-a.ogg"),
            "OGG",
            false,
            false,
            "jazz",
        ),
        radio_station(
            "Hls",
            &fixture_url(addr, "/radio-a.ogg"),
            "OGG",
            true,
            true,
            "jazz",
        ),
        radio_station(
            "Video",
            &fixture_url(addr, "/radio-a.ogg"),
            "WEBM",
            true,
            false,
            "jazz",
        ),
        radio_station("BadUrl", "http://127.0.0.1:9/x", "OGG", true, false, "jazz"),
    ];
    add_radio_stations(&routes, &filtered);
    let none = command_reply(&mut ws, &chat, "/radio jazz", "en", "radio filtered", |c| {
        c.contains("No playable public radio stations")
    })
    .await;
    assert!(none.contains("\"jazz\""), "{none}");

    let _ = pc.close().await;
    server.handle.stop().await;
}

// ================================= permissions + channel scoping

#[tokio::test]
async fn roles_permissions_custom_roles_and_channel_scoping() {
    let routes = new_routes();
    add_route(
        &routes,
        "/Tone.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/ToneB.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 550.0)),
    );
    let addr = spawn_fixture(routes).await;
    let tone = fixture_url(addr, "/Tone.ogg");
    let tone_b = fixture_url(addr, "/ToneB.ogg");

    let server = TestServer::start(music_options()).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let owner_token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &owner_token, "voice-a").await;
    let hidden_voice =
        create_voice_channel(&client, &server.base, &owner_token, "hidden-voice").await;
    let chat = create_text_channel(&client, &server.base, &owner_token, "perm-chat").await;
    let hidden_chat = create_text_channel(&client, &server.base, &owner_token, "hidden-chat").await;

    // Hide `hidden_chat` and `hidden_voice` from the built-in member role.
    for hidden in [&hidden_chat, &hidden_voice] {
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
    }

    let alice = register_member(&client, &server.base, &owner_token, "alice", "Alice").await;
    let alice_id = alice["user"]["id"].as_str().unwrap().to_string();
    let alice_token = alice["token"].as_str().unwrap().to_string();
    let bob = register_member(&client, &server.base, &owner_token, "bob", "Bob").await;
    let bob_id = bob["user"]["id"].as_str().unwrap().to_string();
    let bob_token = bob["token"].as_str().unwrap().to_string();
    let carol = register_member(&client, &server.base, &owner_token, "carol", "Carol").await;
    let carol_id = carol["user"]["id"].as_str().unwrap().to_string();
    let carol_token = carol["token"].as_str().unwrap().to_string();

    // Promote Bob to moderator and Carol to administrator.
    let res = client
        .patch(format!("{}/api/users/{}/role", server.base, bob_id))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": "moderator" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "promote moderator failed");
    let res = client
        .patch(format!("{}/api/users/{}/role", server.base, carol_id))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": "administrator" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "promote admin failed");

    // Member, moderator and admin can all run ordinary music commands.
    for (name, token) in [
        ("member", alice_token.as_str()),
        ("moderator", bob_token.as_str()),
        ("admin", carol_token.as_str()),
    ] {
        let mut ws = WsClient::connect(&server.base, token).await;
        ws.wait_for("hello", T, |v| v["type"] == "hello").await;
        command_reply(&mut ws, &chat, "/help", "en", "help", |c| {
            c.starts_with("Siow Music commands")
        })
        .await;
        join_voice(&mut ws, &voice, 1).await;
        let (pc, _stats) = attach_listener(&mut ws).await;
        let mark = ws.seen.len();
        command_reply(&mut ws, &chat, &format!("/play {tone}"), "en", "play", |c| {
            c.contains("Loading: Tone")
        })
        .await;
        music_event_since(&mut ws, mark, &voice, "music.track.started", "tone", |v| {
            v["track"]["title"] == "Tone"
        })
        .await;
        wait_bot_in_voice_since(&mut ws, mark, &voice).await;
        send_listener_offer(&pc, &ws).await;
        ws.wait_peer_connected(Duration::from_secs(8)).await;
        wait_bot_reply(&mut ws, &chat, "now playing", |c| {
            c.starts_with("Now playing: Tone")
        })
        .await;
        let vol = command_reply(&mut ws, &chat, "/volume 42", "en", "volume", |c| {
            c.contains("Volume set to 42%")
        })
        .await;
        assert!(vol.contains("42"), "{name} volume reply: {vol}");
        command_reply(&mut ws, &chat, "/stop", "en", "stop", |c| {
            c.starts_with("Stopped playback")
        })
        .await;
        let _ = pc.close().await;
        ws.send(json!({ "type": "voice.leave" }));
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    // A custom role without `use_music` cannot use music commands; the role
    // can be updated to grant `use_music` through the roles API.
    let created = client
        .post(format!("{}/api/roles", server.base))
        .bearer_auth(&owner_token)
        .json(&json!({
            "name": "Guest Voice",
            "color": "#336699",
            "rank": 5,
            "global_permissions": [],
            "channel_permissions": ["view_channel", "send_messages"],
        }))
        .send()
        .await
        .unwrap();
    let status = created.status();
    let role: Value = created.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "create custom role failed: {role}");
    let role_id = role["id"].as_str().unwrap().to_string();
    assert!(!role["channel_permissions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p == "use_music"));

    let res = client
        .patch(format!("{}/api/users/{}/role", server.base, alice_id))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": role_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "assign custom role failed");

    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello custom", T, |v| v["type"] == "hello")
        .await;
    ws_alice.send(json!({
        "type": "music.command",
        "channel_id": chat,
        "text": "/help",
        "lang": "en",
    }));
    let err = ws_alice.wait_music_error(T, "forbidden").await;
    assert_eq!(err["code"], "music_error");
    assert!(err["message"].as_str().unwrap().contains("do not have access"));
    let seen_after = ws_alice.drain_for(250).await;
    assert!(
        !seen_after.iter().any(|v| v["type"] == "message.new"),
        "forbidden command must not post a bot reply: {seen_after:?}"
    );

    // Roles API grants `use_music`; after reconnecting Alice can use commands.
    let updated = client
        .patch(format!("{}/api/roles/{role_id}", server.base))
        .bearer_auth(&owner_token)
        .json(&json!({
            "name": "Guest Voice",
            "color": "#336699",
            "rank": 5,
            "global_permissions": [],
            "channel_permissions": ["view_channel", "send_messages", "use_music"],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(updated.status(), 200, "update custom role failed");
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello updated", T, |v| v["type"] == "hello")
        .await;
    command_reply(&mut ws_alice, &chat, "/help", "en", "help allowed", |c| {
        c.starts_with("Siow Music commands")
    })
    .await;
    drop(ws_alice);

    // Back to the built-in member role for hidden-channel checks.
    let res = client
        .patch(format!("{}/api/users/{}/role", server.base, alice_id))
        .bearer_auth(&owner_token)
        .json(&json!({ "role_id": "member" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello member", T, |v| v["type"] == "hello")
        .await;

    // Commands in channels the member cannot access are rejected with no bot
    // message and no effect.
    ws_alice.send(json!({
        "type": "music.command",
        "channel_id": hidden_chat,
        "text": "/play anything",
        "lang": "en",
    }));
    ws_alice.wait_music_error(T, "forbidden").await;
    ws_alice.send(json!({
        "type": "music.search",
        "channel_id": hidden_chat,
        "query": "jazz",
        "lang": "en",
        "request_id": "hidden-1",
    }));
    ws_alice.wait_music_error(T, "forbidden").await;
    let hidden_msgs = get_messages(&client, &server.base, &owner_token, &hidden_chat).await;
    assert!(hidden_msgs.is_empty(), "no reply may leak into hidden channel");
    // REST state/action on the hidden voice channel is forbidden too.
    let (status, _) = music_get(&client, &server.base, &alice_token, &hidden_voice).await;
    assert_eq!(status, 403);
    let (status, _) = music_post(
        &client,
        &server.base,
        &alice_token,
        &hidden_voice,
        json!({ "action": "stop" }),
    )
    .await;
    assert_eq!(status, 403);

    // Owner plays in the hidden voice room; Alice cannot control it even
    // through target resolution (she has no voice and cannot access the room).
    let mut ws_owner = WsClient::connect(&server.base, &owner_token).await;
    ws_owner
        .wait_for("owner hello", T, |v| v["type"] == "hello")
        .await;
    join_voice(&mut ws_owner, &hidden_voice, 1).await;
    let mark = ws_owner.seen.len();
    command_reply(
        &mut ws_owner,
        &chat,
        &format!("/play {tone_b}"),
        "en",
        "owner hidden play",
        |c| c.starts_with("Loading: ToneB"),
    )
    .await;
    music_event_since(&mut ws_owner, mark, &hidden_voice, "music.track.started", "tone b", |v| {
        v["track"]["title"] == "ToneB"
    })
    .await;
    command_reply(&mut ws_alice, &chat, "/stop", "en", "alice no voice", |c| {
        c.contains("Join a voice channel first")
    })
    .await;
    // Legacy WS action on the hidden channel is forbidden as well.
    ws_alice.send(json!({
        "type": "music.stop",
        "channel_id": hidden_voice,
    }));
    ws_alice.wait_music_error(T, "forbidden").await;
    let (_, snap) = music_get(&client, &server.base, &owner_token, &hidden_voice).await;
    assert_eq!(snap["state"]["active"], true, "owner session must remain active");
    command_reply(&mut ws_owner, &chat, "/stop", "en", "owner stop", |c| {
        c.starts_with("Stopped playback")
    })
    .await;

    server.handle.stop().await;
}

// =================================== provider licensing / security / failures

#[tokio::test]
async fn provider_filtering_security_failures_and_jamendo_opt_in() {
    let routes = new_routes();
    let good_audio = make_ogg_opus(30.0, 440.0);
    add_route(
        &routes,
        "/Media/GoodTone.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );
    add_route(
        &routes,
        "/Media/CommonsTone.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );
    add_route(
        &routes,
        "/Media/JamendoTone.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );
    add_route(
        &routes,
        "/Direct.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );

    // Archive: one valid item plus NC, missing-license and no-audio items.
    let doc_good = add_archive_item(
        &routes,
        "good",
        "Good Tone",
        "Good Artist",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("good.ogg"),
        "180",
    );
    let doc_nc = add_archive_item(
        &routes,
        "nc",
        "NC Tone",
        "NC Artist",
        Some("https://creativecommons.org/licenses/by-nc/4.0/"),
        Some("nc.ogg"),
        "100",
    );
    let doc_nolic = add_archive_item(
        &routes,
        "nolic",
        "NoLicense Tone",
        "Unknown",
        None,
        Some("nolic.ogg"),
        "100",
    );
    let doc_nofiles = add_archive_item(
        &routes,
        "nofiles",
        "NoFiles Tone",
        "Nobody",
        Some("https://creativecommons.org/publicdomain/mark/1.0/"),
        None,
        "100",
    );
    add_archive_search(&routes, &[doc_good, doc_nc, doc_nolic, doc_nofiles]);
    add_route(
        &routes,
        "/ia/download/good/good.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );
    add_route(
        &routes,
        "/ia/download/nc/nc.ogg",
        FixedRoute::ok("audio/ogg", good_audio.clone()),
    );
    let addr = spawn_fixture(routes.clone()).await;
    let port = addr.port();

    // Commons: valid CC BY-SA item plus private-IP URL, unknown license,
    // image-only and plain-HTTP entries.
    let commons_url = |p: &str| format!("http://{FIXTURE_HOST}:{port}{p}");
    let pages = vec![
        commons_page(
            "CommonsTone.ogg",
            "audio/ogg",
            &commons_url("/Media/CommonsTone.ogg"),
            Some("CC BY-SA 4.0"),
            "Commons Artist",
        ),
        commons_page(
            "PrivateTone.ogg",
            "audio/ogg",
            "http://127.0.0.1:9/Media/PrivateTone.ogg",
            Some("CC BY 4.0"),
            "Evil",
        ),
        commons_page(
            "AllRights.ogg",
            "audio/ogg",
            &commons_url("/Media/CommonsTone.ogg"),
            Some("All rights reserved"),
            "Unknown",
        ),
        commons_page(
            "ImageOnly.ogg",
            "image/png",
            &commons_url("/Media/CommonsTone.ogg"),
            Some("CC BY 4.0"),
            "Painter",
        ),
        commons_page(
            "InsecureTone.ogg",
            "audio/ogg",
            "http://example.com/Insecure.ogg",
            Some("CC0"),
            "Insecure",
        ),
    ];
    add_commons_pages(&routes, &pages);

    // Jamendo stays disabled unless the owner supplies a client id.
    let jamendo = json!({
        "results": [
            {
                "name": "Jamendo Tone",
                "artist_name": "Jamendo Artist",
                "duration": 90,
                "license_ccurl": "https://creativecommons.org/licenses/by/3.0/",
                "audio": commons_url("/Media/JamendoTone.ogg"),
            },
            {
                "name": "Bad License",
                "artist_name": "Nobody",
                "duration": 60,
                "license_ccurl": "https://example.com/license",
                "audio": commons_url("/Media/JamendoTone.ogg"),
            },
        ]
    });
    add_route(&routes, "/jam/tracks/", json_route(&jamendo));

    let mut opts = provider_options(port, &["archive", "commons", "jamendo"]);
    opts.test_hooks.search_ttl_ms = Some(300_000);
    opts.jamendo_client_id = Some("owner-jamendo-secret".into());

    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "provider-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "provider-chat").await;

    let mut ws = WsClient::connect(&server.base, &token).await;
    ws.wait_for("hello", T, |v| v["type"] == "hello").await;
    join_voice(&mut ws, &voice, 1).await;
    let (pc, _stats) = attach_listener(&mut ws).await;

    // Only properly licensed, playable, URL-validated results are listed.
    let listing = command_reply(&mut ws, &chat, "/search mix", "en", "filtered search", |c| {
        c.contains("Search results for \"mix\"")
    })
    .await;
    assert!(listing.contains("3 playable match(es)"), "{listing}");
    for wanted in [
        "Good Tone",
        "Provider: Internet Archive",
        "CommonsTone",
        "CC BY-SA 4.0 (verified)",
        "Jamendo Tone",
        "Provider: Jamendo",
        "CC BY 3.0 (verified)",
    ] {
        assert!(listing.contains(wanted), "missing {wanted:?} in {listing}");
    }
    for rejected in [
        "NC Tone",
        "NoLicense Tone",
        "NoFiles Tone",
        "PrivateTone",
        "AllRights",
        "ImageOnly",
        "InsecureTone",
        "Bad License",
    ] {
        assert!(!listing.contains(rejected), "unexpected result {rejected:?} in {listing}");
    }
    assert!(
        !listing.contains("owner-jamendo-secret"),
        "owner provider secret leaked into chat: {listing}"
    );
    // Selection indexes are dense after filtering: #3 is Jamendo Tone (archive
    // is #1, Commons is #2).
    let mark = ws.seen.len();
    let loading = command_reply(&mut ws, &chat, "/play 3", "en", "play jamendo", |c| {
        c.contains("Loading: Jamendo Tone")
    })
    .await;
    assert!(loading.contains("Jamendo"), "{loading}");
    music_event_since(&mut ws, mark, &voice, "music.track.started", "jamendo started", |v| {
        v["track"]["title"] == "Jamendo Tone"
    })
    .await;
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws, &chat, "jamendo now playing", |c| {
        c.starts_with("Now playing: Jamendo Tone")
    })
    .await;
    let mark_stop = ws.seen.len();
    command_reply(&mut ws, &chat, "/stop", "en", "stop jamendo", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws, mark_stop, &voice, "music.stopped", "stop 1", |_| true).await;
    let _ = pc.close().await;

    // Partial provider failure: archive and Jamendo return malformed JSON while
    // Commons still answers, so the valid Commons result remains available.
    add_route(
        &routes,
        "/ia/advancedsearch.php",
        FixedRoute::ok("application/json", b"{ this is not json".to_vec()),
    );
    add_route(
        &routes,
        "/jam/tracks/",
        FixedRoute::ok("application/json", b"{ broken".to_vec()),
    );
    let single = command_reply(&mut ws, &chat, "/search mix", "en", "partial", |c| {
        c.starts_with("Found one playable match for \"mix\"")
    })
    .await;
    assert!(single.contains("CommonsTone"), "{single}");
    assert!(single.contains("Provider: Wikimedia Commons"), "{single}");
    assert!(single.contains("use /play 1"), "{single}");

    // Provider timeout: every enabled provider stalls beyond the read timeout.
    let slow_body = b"{\"response\":{\"docs\":[]},\"query\":{\"pages\":[]}}".to_vec();
    let slow_route = FixedRoute {
        status: 200,
        content_type: "application/json".into(),
        body: slow_body,
        chunk_size: 8,
        chunk_delay_ms: 900,
        ..Default::default()
    };
    add_route(&routes, "/ia/advancedsearch.php", slow_route.clone());
    add_route(&routes, "/wm/w/api.php", slow_route.clone());
    add_route(&routes, "/jam/tracks/", slow_route);
    let down = command_reply(&mut ws, &chat, "/search stalled", "en", "timeout", |c| {
        c.contains("Online music discovery is unavailable right now")
    })
    .await;
    assert!(down.contains("/play <direct audio URL>"), "{down}");

    // Direct URL playback still works while discovery is unavailable.
    let direct = fixture_url(addr, "/Direct.ogg");
    let (pc_direct, _stats_direct) = attach_listener(&mut ws).await;
    let mark = ws.seen.len();
    command_reply(
        &mut ws,
        &chat,
        &format!("/play {direct}"),
        "en",
        "direct fallback",
        |c| c.contains("Loading: Direct"),
    )
    .await;
    music_event_since(&mut ws, mark, &voice, "music.track.started", "direct started", |v| {
        v["track"]["title"] == "Direct"
    })
    .await;
    wait_bot_in_voice_since(&mut ws, mark, &voice).await;
    send_listener_offer(&pc_direct, &ws).await;
    ws.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws, &chat, "direct now playing", |c| {
        c.starts_with("Now playing: Direct")
    })
    .await;
    let mark_stop = ws.seen.len();
    command_reply(&mut ws, &chat, "/stop", "en", "stop direct", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws, mark_stop, &voice, "music.stopped", "stop direct", |_| true).await;
    let _ = pc_direct.close().await;

    // Structured search reports the unavailable state to the requester only.
    ws.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": "stalled",
        "lang": "en",
        "request_id": "down-1",
    }));
    let down_ev = ws
        .wait_for("search error down", Duration::from_secs(15), |v| {
            v["type"] == "music.search.error" && v["request_id"] == "down-1"
        })
        .await;
    assert_eq!(down_ev["reason"], "providers_unavailable");
    assert_eq!(down_ev["channel_id"], chat.as_str());
    assert!(down_ev["message"]
        .as_str()
        .unwrap()
        .contains("Online music discovery is unavailable right now"));

    server.handle.stop().await;
}

// ============================ structured search + rate limits

#[tokio::test]
async fn structured_search_events_rate_limits_and_validation() {
    let routes = new_routes();
    let doc_a = add_archive_item(
        &routes,
        "alpha",
        "Alpha Song",
        "Artist A",
        Some("https://creativecommons.org/licenses/by/4.0/"),
        Some("alpha.ogg"),
        "185",
    );
    let doc_b = add_archive_item(
        &routes,
        "beta",
        "Beta Song",
        "Artist B",
        Some("https://creativecommons.org/publicdomain/zero/1.0/"),
        Some("beta.ogg"),
        "120",
    );
    add_archive_search(&routes, &[doc_a, doc_b]);
    empty_commons(&routes);
    add_route(
        &routes,
        "/ia/download/alpha/alpha.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 440.0)),
    );
    add_route(
        &routes,
        "/ia/download/beta/beta.ogg",
        FixedRoute::ok("audio/ogg", make_ogg_opus(30.0, 660.0)),
    );
    let addr = spawn_fixture(routes.clone()).await;

    let mut opts = provider_options(addr.port(), &["archive", "commons"]);
    opts.test_hooks.search_ttl_ms = Some(300_000);
    let server = TestServer::start(opts).await;
    let client = http();
    let owner = login(&client, &server.base, OWNER_USER, OWNER_PASS).await;
    let token = owner["token"].as_str().unwrap().to_string();
    let voice = create_voice_channel(&client, &server.base, &token, "structured-room").await;
    let chat = create_text_channel(&client, &server.base, &token, "structured-chat").await;

    let alice = register_member(&client, &server.base, &token, "alice", "Alice").await;
    let alice_token = alice["token"].as_str().unwrap().to_string();

    let mut ws_owner = WsClient::connect(&server.base, &token).await;
    ws_owner
        .wait_for("owner hello", T, |v| v["type"] == "hello")
        .await;
    let mut ws_alice = WsClient::connect(&server.base, &alice_token).await;
    ws_alice
        .wait_for("alice hello", T, |v| v["type"] == "hello")
        .await;
    join_voice(&mut ws_owner, &voice, 1).await;

    // Structured `music.search` replies to the requester with indexed DTOs.
    ws_owner.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": "moonlight",
        "lang": "en",
        "request_id": "req-1",
    }));
    let res = ws_owner
        .wait_for("music.search.results", T, |v| {
            v["type"] == "music.search.results" && v["request_id"] == "req-1"
        })
        .await;
    assert_eq!(res["channel_id"], chat.as_str());
    assert_eq!(res["query"], "moonlight");
    let results = res["results"].as_array().expect("results array");
    assert_eq!(results.len(), 2, "{res}");
    assert_eq!(results[0]["index"], 1);
    assert_eq!(results[0]["provider"], "Internet Archive");
    assert_eq!(results[0]["title"], "Alpha Song");
    assert_eq!(results[0]["artist"], "Artist A");
    assert_eq!(results[0]["duration_ms"], 185_000);
    assert_eq!(results[0]["license"], "CC BY 4.0");
    assert_eq!(results[0]["license_verified"], true);
    assert_eq!(results[0]["playable"], true);
    assert_eq!(results[0]["is_radio"], false);
    assert!(results[0]["license_url"]
        .as_str()
        .unwrap()
        .starts_with("https://creativecommons.org/"));
    assert_eq!(results[1]["index"], 2);
    assert_eq!(results[1]["title"], "Beta Song");

    // Structured search is requester-scoped: Alice receives nothing.
    let alice_events = ws_alice.drain_for(250).await;
    assert!(
        !alice_events
            .iter()
            .any(|v| v["type"] == "music.search.results" || v["type"] == "music.search.error"),
        "search events leaked to another user: {alice_events:?}"
    );
    // And no chat messages are posted by structured search.
    let stored = get_messages(&client, &server.base, &token, &chat).await;
    assert!(stored.is_empty(), "music.search must not post chat messages: {stored:?}");

    // Successful structured results populate the requester's selection context.
    let (pc, _stats) = attach_listener(&mut ws_owner).await;
    let mark = ws_owner.seen.len();
    let loading = command_reply(
        &mut ws_owner,
        &chat,
        "/play 2",
        "en",
        "select from structured",
        |c| c.starts_with("Loading: Beta Song"),
    )
    .await;
    assert!(loading.contains("Beta Song"), "{loading}");
    music_event_since(&mut ws_owner, mark, &voice, "music.track.started", "beta started", |v| {
        v["track"]["title"] == "Beta Song"
    })
    .await;
    wait_bot_in_voice_since(&mut ws_owner, mark, &voice).await;
    send_listener_offer(&pc, &ws_owner).await;
    ws_owner.wait_peer_connected(Duration::from_secs(8)).await;
    wait_bot_reply(&mut ws_owner, &chat, "beta now playing", |c| {
        c.starts_with("Now playing: Beta Song")
    })
    .await;
    let mark_stop = ws_owner.seen.len();
    command_reply(&mut ws_owner, &chat, "/stop", "en", "stop", |c| {
        c.starts_with("Stopped playback")
    })
    .await;
    music_event_since(&mut ws_owner, mark_stop, &voice, "music.stopped", "stop structured", |_| true)
        .await;
    let _ = pc.close().await;

    // Validation errors go only to the requester.
    ws_owner.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": "   ",
        "lang": "en",
        "request_id": "bad-empty",
    }));
    let empty_err = ws_owner
        .wait_for("empty query error", T, |v| {
            v["type"] == "music.search.error" && v["request_id"] == "bad-empty"
        })
        .await;
    assert_eq!(empty_err["reason"], "query_required");
    assert!(empty_err["message"]
        .as_str()
        .unwrap()
        .starts_with("Usage: /search <text>"));

    let long_query = "a".repeat(201);
    ws_owner.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": long_query,
        "lang": "fa",
        "request_id": "bad-long",
    }));
    let long_err = ws_owner
        .wait_for("long query error", T, |v| {
            v["type"] == "music.search.error" && v["request_id"] == "bad-long"
        })
        .await;
    assert_eq!(long_err["reason"], "query_too_long");
    assert!(has_persian(long_err["message"].as_str().unwrap()));
    assert!(long_err["message"].as_str().unwrap().contains("200"));
    assert!(ws_alice
        .drain_for(150)
        .await
        .iter()
        .all(|v| v["type"] != "music.search.error"));

    // No results vs providers unavailable use distinct structured reasons.
    add_archive_search(&routes, &[]);
    ws_owner.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": "nothing",
        "lang": "en",
        "request_id": "none-1",
    }));
    let none_err = ws_owner
        .wait_for("no results error", T, |v| {
            v["type"] == "music.search.error" && v["request_id"] == "none-1"
        })
        .await;
    assert_eq!(none_err["reason"], "no_results");
    assert!(none_err["message"]
        .as_str()
        .unwrap()
        .contains("No playable, properly licensed audio"));

    add_route(
        &routes,
        "/ia/advancedsearch.php",
        FixedRoute::status(503, "application/json", b"{}"),
    );
    add_route(
        &routes,
        "/wm/w/api.php",
        FixedRoute::status(500, "text/plain", b"oops"),
    );
    ws_owner.send(json!({
        "type": "music.search",
        "channel_id": chat,
        "query": "down",
        "lang": "en",
        "request_id": "down-2",
    }));
    let down_err = ws_owner
        .wait_for("down error", T, |v| {
            v["type"] == "music.search.error" && v["request_id"] == "down-2"
        })
        .await;
    assert_eq!(down_err["reason"], "providers_unavailable");

    // `/search` command search rate limit: per-user bucket of 8 per 30 s.
    // Bob (fresh user) runs `/search` eight times and the ninth is rejected.
    let bob = register_member(&client, &server.base, &token, "bob", "Bob").await;
    let bob_token = bob["token"].as_str().unwrap().to_string();
    let mut ws_bob = WsClient::connect(&server.base, &bob_token).await;
    ws_bob
        .wait_for("bob hello", T, |v| v["type"] == "hello")
        .await;
    for i in 1..=8 {
        ws_bob.send(json!({
            "type": "music.command",
            "channel_id": chat,
            "text": format!("/search bob query {i}"),
            "lang": "en",
        }));
        // Each `/search` ends in a bot chat message (unavailable right now).
        ws_bob
            .wait_for("search reply", T, |v| {
                v["type"] == "message.new"
                    && v["message"]["channel_id"] == chat
                    && v["message"]["user"]["id"] == MUSIC_BOT_ID
            })
            .await;
    }
    ws_bob.send(json!({
        "type": "music.command",
        "channel_id": chat,
        "text": "/search bob query 9",
        "lang": "en",
    }));
    let limited = ws_bob
        .wait_for("search rate limited", T, |v| {
            v["type"] == "error"
                && (v["reason"] == "rate_limited" || v["code"] == "rate_limited")
        })
        .await;
    assert!(limited["message"]
        .as_str()
        .unwrap()
        .contains("too quickly"));

    // Command flood protection: Alice (fresh user) sends 21 commands and hits
    // the per-user command bucket (20 per 10 s).
    for i in 0..21 {
        ws_alice.send(json!({
            "type": "music.command",
            "channel_id": chat,
            "text": format!("/help {i}"),
            "lang": "en",
        }));
    }
    let mut limited_seen = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while tokio::time::Instant::now() < deadline && !limited_seen {
        let events = ws_alice.drain_for(250).await;
        limited_seen = events.iter().any(|v| {
            v["type"] == "error" && v["code"] == "rate_limited"
        });
    }
    assert!(limited_seen, "command rate limit error was not observed");

    // Overlong command text is rejected before any search or provider call.
    ws_owner.send(json!({
        "type": "music.command",
        "channel_id": chat,
        "text": format!("/play {}", "z".repeat(2300)),
        "lang": "en",
    }));
    let too_long = ws_owner
        .wait_for("too long reply", T, |v| {
            v["type"] == "message.new"
                && v["message"]["channel_id"] == chat
                && v["message"]["content"] == "That command is too long."
        })
        .await;
    assert_eq!(too_long["message"]["user"]["id"], MUSIC_BOT_ID);

    server.handle.stop().await;
}
