use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::auth::resolve_session;
use super::db::MessageError;
use super::models::*;
use super::permissions;
use super::{AppState, ClientHandle};

#[derive(Deserialize)]
pub struct WsQuery {
    token: String,
}

pub async fn ws_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let (user, session_id) = match resolve_session(&state, &q.token) {
        Ok(Some(v)) => v,
        Ok(None) => return (StatusCode::UNAUTHORIZED, "invalid or expired session").into_response(),
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "server error").into_response(),
    };
    ws.max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state, user, session_id))
}

struct MsgBucket {
    window_start: Instant,
    count: u32,
}

impl MsgBucket {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            count: 0,
        }
    }
    fn allow(&mut self, max: u32, window: Duration) -> bool {
        if self.window_start.elapsed() >= window {
            self.window_start = Instant::now();
            self.count = 0;
        }
        if self.count >= max {
            return false;
        }
        self.count += 1;
        true
    }
}

fn send_tx(tx: &mpsc::UnboundedSender<WsMessage>, event: &Value) {
    if let Ok(text) = serde_json::to_string(event) {
        let _ = tx.send(WsMessage::Text(text.into()));
    }
}

fn send_error(tx: &mpsc::UnboundedSender<WsMessage>, code: &str, message: &str) {
    send_tx(tx, &json!({"type": "error", "code": code, "message": message}));
}

fn send_message_error(tx: &mpsc::UnboundedSender<WsMessage>, client_id: &str, message: &str) {
    send_tx(
        tx,
        &json!({"type": "message.error", "client_id": client_id, "error": message}),
    );
}

fn send_dm_error(
    tx: &mpsc::UnboundedSender<WsMessage>,
    client_id: &str,
    conversation_id: &str,
    message: &str,
) {
    send_tx(
        tx,
        &json!({
            "type": "dm.error",
            "client_id": client_id,
            "conversation_id": conversation_id,
            "error": message,
        }),
    );
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>, user: UserRow, session_id: String) {
    let conn_id = uuid::Uuid::new_v4();
    let (tx, mut rx) = mpsc::unbounded_channel::<WsMessage>();

    {
        let mut clients = state.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.insert(
            conn_id,
            ClientHandle {
                user_id: user.id.clone(),
                username: user.username.clone(),
                session_id,
                tx: tx.clone(),
            },
        );
    }

    // Send hello with a consistent snapshot.
    let users = state.users_with_presence().unwrap_or_default();
    let me = state.user_dto_self(&user, true);
    let profile = super::profile::own_profile_dto(&state, &user).ok();
    let profile_limits = state.options.profile.limits_dto();
    let badges = super::profile::badge_admin_list(&state).unwrap_or_default();
    let channels = state.channels_for_user(&user).unwrap_or_default();
    // Users this account may mention in each visible text channel. Computed
    // server-side from `view_channel` so the autocomplete never suggests a
    // member who cannot access a private channel (and never exposes members of
    // channels the viewer cannot see).
    let mentionable: serde_json::Map<String, Value> = {
        let active_users = state.db.list_active_users().unwrap_or_default();
        let mut map = serde_json::Map::new();
        for channel in channels.iter().filter(|c| c.kind == "text") {
            let mut ids: Vec<String> = Vec::new();
            if permissions::channel_allowed(&state.db, &user, &channel.id, permissions::CH_SEND)
                .unwrap_or(false)
            {
                for candidate in &active_users {
                    if candidate.id == user.id || super::music::is_bot(&candidate.id) {
                        continue;
                    }
                    if permissions::channel_allowed(
                        &state.db,
                        candidate,
                        &channel.id,
                        permissions::CH_VIEW,
                    )
                    .unwrap_or(false)
                    {
                        ids.push(candidate.id.clone());
                    }
                }
            }
            map.insert(channel.id.clone(), json!(ids));
        }
        map
    };
    let roles: Vec<RoleDto> = state
        .db
        .list_roles()
        .unwrap_or_default()
        .iter()
        .map(|r| r.dto())
        .collect();
    // Only expose unread counters for channels this user is allowed to see.
    let unread: Vec<UnreadDto> = {
        let visible: HashSet<String> = permissions::visible_channel_ids(&state.db, &user)
            .unwrap_or_default()
            .into_iter()
            .collect();
        state
            .db
            .unread_for_user(&user.id)
            .unwrap_or_default()
            .into_iter()
            .filter(|u| visible.contains(&u.channel_id))
            .collect()
    };
    let access = permissions::access_for(&state.db, &user).ok();
    let voice = state.voice_snapshot_for_user(&user);
    let user_count = state.db.count_users().unwrap_or(0);
    let music = state.music.hello_music_for_user(&state, &user);
    let emojis: Vec<EmojiDto> = state
        .db
        .list_emojis(true)
        .unwrap_or_default()
        .iter()
        .map(EmojiRow::dto)
        .collect();
    let (gif_configured, gif_provider) = super::gif::configured_status(&state);
    let friends = super::social::friends_snapshot(&state, &user.id).unwrap_or_default();
    let dms = super::social::dm_conversations(&state, &user.id);
    let hello = json!({
        "type": "hello",
        "user": me,
        "users": users,
        "roles": roles,
        "channels": channels,
        "unread": unread,
        "mentionable": mentionable,
        "permissions": {
            "global": access.as_ref().map(|a| a.global_permissions()).unwrap_or_default(),
            "channel_defaults": access.as_ref().map(|a| a.channel_default_permissions()).unwrap_or_default(),
        },
        "voice": voice,
        "music": music,
        "emojis": emojis,
        "profile": profile,
        "profile_limits": profile_limits,
        "badges": badges,
        "friends": friends,
        "dms": dms,
        "gif": { "configured": gif_configured, "provider": gif_provider },
        "server": {
            "name": state.options.server_name,
            "version": APP_VERSION,
            "max_users": state.max_users(),
            "max_upload_bytes": state.options.max_upload_bytes,
            "user_count": user_count,
        }
    });
    send_tx(&tx, &hello);
    // Tell everyone (including this connection) about the updated presence.
    state.broadcast_presence();

    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(20));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await;
    let mut msg_bucket = MsgBucket::new();
    let mut signal_bucket = MsgBucket::new();
    let mut ping_bucket = MsgBucket::new();
    let mut music_bucket = MsgBucket::new();
    let mut typing_bucket = MsgBucket::new();

    loop {
        tokio::select! {
            _ = state.cancel.cancelled() => {
                let stopping = json!({"type": "server.stopping"});
                let _ = sink.send(WsMessage::Text(stopping.to_string().into())).await;
                let _ = sink.send(WsMessage::Close(None)).await;
                break;
            }
            out = rx.recv() => {
                match out {
                    Some(msg) => {
                        if sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(WsMessage::Text(text))) => {
                        // A kicked or banned account must stop being able to act
                        // immediately, even if a message was already in flight when
                        // the moderation action closed its sockets.
                        let active = state
                            .db
                            .user_by_id(&user.id)
                            .ok()
                            .flatten()
                            .map(|u| !u.is_kicked() && !u.is_banned())
                            .unwrap_or(false);
                        if !active {
                            break;
                        }
                        handle_client_text(
                            &state,
                            &user,
                            &tx,
                            text.as_str(),
                            &mut msg_bucket,
                            &mut signal_bucket,
                            &mut ping_bucket,
                            &mut music_bucket,
                            &mut typing_bucket,
                        );
                    }
                    Some(Ok(WsMessage::Binary(_))) => {
                        send_error(&tx, "bad_request", "binary messages are not supported");
                    }
                    Some(Ok(WsMessage::Ping(payload))) => {
                        let _ = tx.send(WsMessage::Pong(payload));
                    }
                    Some(Ok(WsMessage::Pong(_))) => {}
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Err(e)) => {
                        tracing::debug!("ws receive error: {e}");
                        break;
                    }
                }
            }
            _ = ping.tick() => {
                if tx.send(WsMessage::Ping(Default::default())).is_err() {
                    break;
                }
            }
        }
    }

    state.cleanup_connection(conn_id, &user.id);
}

/// Heartbeat request correlation ids are short opaque tokens generated by the
/// client and echoed verbatim in the `pong` response.
fn valid_ping_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn handle_client_text(
    state: &Arc<AppState>,
    user: &UserRow,
    tx: &mpsc::UnboundedSender<WsMessage>,
    text: &str,
    msg_bucket: &mut MsgBucket,
    signal_bucket: &mut MsgBucket,
    ping_bucket: &mut MsgBucket,
    music_bucket: &mut MsgBucket,
    typing_bucket: &mut MsgBucket,
) {
    let value: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => {
            send_error(tx, "bad_request", "invalid JSON");
            return;
        }
    };
    let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match kind {
        "ping" => {
            // Authenticated connection only, with a conservative heartbeat budget
            // (normal clients send one every few seconds).
            if !ping_bucket.allow(10, Duration::from_secs(10)) {
                return;
            }
            match value.get("id") {
                Some(id_value) => match id_value.as_str() {
                    Some(id) if valid_ping_id(id) => {
                        send_tx(tx, &json!({"type": "pong", "id": id}));
                    }
                    _ => {
                        send_error(tx, "bad_request", "invalid ping id");
                    }
                },
                // Backwards compatible with older clients: plain ping without id.
                None => {
                    send_tx(tx, &json!({"type": "pong"}));
                }
            }
        }
        "message.send" => {
            if !msg_bucket.allow(40, Duration::from_secs(10)) {
                let cid = value.get("client_id").and_then(|v| v.as_str()).unwrap_or("");
                send_message_error(tx, cid, "you are sending messages too quickly");
                return;
            }
            let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
            let content = value.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let client_id = value.get("client_id").and_then(|v| v.as_str()).unwrap_or("");
            let attachment_ids: Vec<String> = value
                .get("attachment_ids")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let reply_to_id = value.get("reply_to_id").and_then(|v| v.as_i64());

            let channel = state.db.channel_by_id(channel_id).ok().flatten();
            match channel {
                Some(c) if c.kind == "text" => {}
                _ => {
                    send_message_error(tx, client_id, "channel not found");
                    return;
                }
            }
            let allowed = permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_SEND)
                .unwrap_or(false);
            if !allowed {
                send_message_error(tx, client_id, "you do not have permission to send messages in this channel");
                return;
            }

            match state.db.create_message(
                channel_id,
                &user.id,
                content,
                client_id,
                &attachment_ids,
                reply_to_id,
            ) {
                Ok((msg, true)) => {
                    let evt = json!({"type": "message.new", "message": msg});
                    state.broadcast_to_channel_viewers(channel_id, &evt);
                    state.broadcast_unread_to_viewers(channel_id, Some(msg.id), Some(&msg));
                }
                Ok((msg, false)) => {
                    // Idempotent retry: echo only to this connection.
                    send_tx(tx, &json!({"type": "message.new", "message": msg}));
                }
                Err(MessageError::Invalid(m)) | Err(MessageError::Forbidden(m)) => {
                    send_message_error(tx, client_id, &m);
                }
                Err(MessageError::NotFound) => {
                    send_message_error(tx, client_id, "message not found");
                }
                Err(MessageError::Db(e)) => {
                    tracing::error!("message db error: {e}");
                    send_message_error(tx, client_id, "internal server error");
                }
            }
        }
        "dm.send" => {
            let conversation_id = value
                .get("conversation_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content = value.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let client_id = value.get("client_id").and_then(|v| v.as_str()).unwrap_or("");
            if !msg_bucket.allow(40, Duration::from_secs(10)) {
                send_dm_error(tx, client_id, conversation_id, "you are sending messages too quickly");
                return;
            }
            let attachment_ids: Vec<String> = value
                .get("attachment_ids")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            match state
                .db
                .create_dm_message(conversation_id, &user.id, content, client_id, &attachment_ids)
            {
                Ok((msg, true)) => {
                    super::social::broadcast_dm_message(state, conversation_id, &msg);
                }
                Ok((msg, false)) => {
                    // Idempotent retry: echo only to this connection.
                    let online = state.online_ids();
                    let dto = state
                        .db
                        .dm_conversation(conversation_id)
                        .ok()
                        .flatten()
                        .and_then(|c| {
                            super::social::dm_conversation_dto(state, &user.id, &c, &online)
                                .ok()
                                .flatten()
                        });
                    send_tx(
                        tx,
                        &json!({"type": "dm.message", "message": msg, "conversation": dto}),
                    );
                }
                Err(MessageError::Invalid(m)) | Err(MessageError::Forbidden(m)) => {
                    send_dm_error(tx, client_id, conversation_id, &m);
                }
                Err(MessageError::NotFound) => {
                    send_dm_error(tx, client_id, conversation_id, "conversation not found");
                }
                Err(MessageError::Db(e)) => {
                    tracing::error!("dm message db error: {e}");
                    send_dm_error(tx, client_id, conversation_id, "internal server error");
                }
            }
        }
        "dm.typing.start" | "dm.typing.stop" => {
            if !typing_bucket.allow(30, Duration::from_secs(10)) {
                return;
            }
            let conversation_id = value
                .get("conversation_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let Ok(Some(conv)) = state.db.dm_conversation(conversation_id) else {
                return;
            };
            if !conv.has_participant(&user.id) {
                return;
            }
            let Some(peer) = conv.other(&user.id) else {
                return;
            };
            let active = kind == "dm.typing.start";
            if active && !state.db.dm_pair_can_send(&user.id, peer).unwrap_or(false) {
                return;
            }
            state.send_to_user(
                peer,
                &json!({
                    "type": "dm.typing",
                    "conversation_id": conversation_id,
                    "user": user.brief(),
                    "active": active,
                }),
            );
        }
        "voice.join" => {
            let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
            // Reload the user so profile customizations made after this socket
            // connected (display name, accent, avatar) are what other members
            // see on the voice participant right away.
            let fresh = state.db.user_by_id(&user.id).ok().flatten();
            let actor = fresh.as_ref().unwrap_or(user);
            if let Err(message) = state.voice_join(actor, channel_id) {
                send_error(tx, "voice_error", &message);
            }
        }
        "voice.leave" => {
            state.voice_leave(&user.id);
        }
        "voice.state" => {
            let muted = value.get("muted").and_then(|v| v.as_bool());
            let deafened = value.get("deafened").and_then(|v| v.as_bool());
            if muted.is_some() || deafened.is_some() {
                state.voice_set_state(&user.id, muted, deafened);
            }
        }
        "voice.share" => {
            let sharing = value.get("sharing").and_then(|v| v.as_bool()).unwrap_or(false);
            if sharing {
                let (in_room, channel_id) = {
                    let voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
                    (voice.members.contains_key(&user.id), voice.channel_id.clone())
                };
                if !in_room {
                    send_error(tx, "share_error", "you are not in the voice room");
                    return;
                }
                let allowed = channel_id
                    .as_deref()
                    .map(|cid| {
                        permissions::channel_allowed(&state.db, user, cid, permissions::CH_SPEAK)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false);
                if !allowed {
                    send_error(tx, "share_error", "you do not have permission to speak in this voice channel");
                    return;
                }
            }
            if let Err(message) = state.voice_set_sharing(&user.id, sharing) {
                send_error(tx, "share_error", &message);
            }
        }
        "typing.start" => {
            // Ephemeral typing lease. The identity is always the authenticated
            // session user; any client-supplied name/id fields are ignored.
            if !typing_bucket.allow(20, Duration::from_secs(10)) {
                return;
            }
            let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
            state.typing_start(user, channel_id);
        }
        "typing.stop" => {
            if !typing_bucket.allow(20, Duration::from_secs(10)) {
                return;
            }
            state.typing_stop(&user.id);
        }
        "voice.signal" => {
            if !signal_bucket.allow(400, Duration::from_secs(10)) {
                return;
            }
            let target = value.get("target").and_then(|v| v.as_str()).unwrap_or("");
            let payload = value.get("payload").cloned().unwrap_or(Value::Null);
            if target.is_empty() || target == user.id {
                return;
            }
            if target == MUSIC_BOT_ID {
                // Signaling to the server-hosted music bot is routed to the
                // channel's music session instead of a WebSocket client.
                let channel_id = {
                    let voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
                    if voice.members.contains_key(&user.id)
                        && voice.members.contains_key(MUSIC_BOT_ID)
                    {
                        voice.channel_id.clone()
                    } else {
                        None
                    }
                };
                if let Some(channel_id) = channel_id {
                    state.music.forward_voice_signal(&channel_id, &user.id, payload);
                }
                return;
            }
            let allowed = {
                let voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
                voice.members.contains_key(&user.id) && voice.members.contains_key(target)
            };
            if allowed {
                state.send_to_user(
                    target,
                    &json!({
                        "type": "voice.signal",
                        "from": user.id,
                        "payload": payload,
                    }),
                );
            }
        }
        "music.command" => {
            if !music_bucket.allow(60, Duration::from_secs(10)) {
                send_error(tx, "rate_limited", "you are sending music commands too quickly");
                return;
            }
            let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
            let text = value.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let lang = super::music_i18n::BotLang::from_code(
                value.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
            );
            let user_key = format!("music_cmd:user:{}", user.id);
            let chan_key = format!("music_cmd:channel:{channel_id}");
            let allowed_user = state.rate.check(
                &user_key,
                super::music_commands::CMD_RATE_PER_USER,
                super::music_commands::CMD_RATE_WINDOW,
            );
            let allowed_chan = state.rate.check(
                &chan_key,
                super::music_commands::CMD_RATE_PER_CHANNEL,
                super::music_commands::CMD_RATE_WINDOW,
            );
            if !allowed_user || !allowed_chan {
                send_error(tx, "rate_limited", "you are sending music commands too quickly");
                return;
            }
            if let Err(e) = super::music_commands::handle_music_command(
                state.clone(),
                user.clone(),
                channel_id,
                lang,
                text,
            ) {
                let message = super::music_commands::action_error_text(lang, &e);
                send_tx(
                    tx,
                    &json!({
                        "type": "error",
                        "code": "music_error",
                        "reason": e.code,
                        "message": message,
                    }),
                );
            }
        }
        "music.search" => {
            if !music_bucket.allow(60, Duration::from_secs(10)) {
                send_error(tx, "rate_limited", "you are sending music commands too quickly");
                return;
            }
            let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
            let query = value.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let lang = super::music_i18n::BotLang::from_code(
                value.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
            );
            let request_id = value.get("request_id").and_then(|v| match v {
                Value::String(s)
                    if s.len() <= 64 && !s.chars().any(|c| c.is_control()) =>
                {
                    Some(s.clone())
                }
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            });
            let user_key = format!("music_search:user:{}", user.id);
            let chan_key = format!("music_search:channel:{channel_id}");
            let allowed_user = state.rate.check(
                &user_key,
                super::music_commands::SEARCH_RATE_PER_USER,
                super::music_commands::SEARCH_RATE_WINDOW,
            );
            let allowed_chan = state.rate.check(
                &chan_key,
                super::music_commands::SEARCH_RATE_PER_CHANNEL,
                super::music_commands::SEARCH_RATE_WINDOW,
            );
            if !allowed_user || !allowed_chan {
                send_error(tx, "rate_limited", "you are searching too quickly");
                return;
            }
            if let Err(e) = super::music_commands::start_music_search(
                state.clone(),
                user.clone(),
                channel_id,
                lang,
                query,
                request_id,
            ) {
                let message = super::music_commands::action_error_text(lang, &e);
                send_tx(
                    tx,
                    &json!({
                        "type": "error",
                        "code": "music_error",
                        "reason": e.code,
                        "message": message,
                    }),
                );
            }
        }
        kind if kind.starts_with("music.") => {
            if !music_bucket.allow(60, Duration::from_secs(10)) {
                send_error(tx, "rate_limited", "you are sending music commands too quickly");
                return;
            }
            if kind == "music.state" {
                let channel_id = value.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
                match super::music::query_state(state, user, channel_id) {
                    Ok(snapshot) => send_tx(
                        tx,
                        &json!({
                            "type": "music.state",
                            "channel_id": channel_id,
                            "revision": snapshot.revision,
                            "query": true,
                            "state": snapshot,
                        }),
                    ),
                    Err(e) => send_music_error(tx, &e),
                }
                return;
            }
            let params = super::music::MusicActionParams::from_value(&value);
            if let Err(e) = super::music::perform_action(state, user, kind, params) {
                send_music_error(tx, &e);
            }
        }
        _ => {
            send_error(tx, "bad_request", "unknown message type");
        }
    }
}

fn send_music_error(tx: &mpsc::UnboundedSender<WsMessage>, e: &super::music::MusicActionError) {
    send_tx(
        tx,
        &json!({
            "type": "error",
            "code": "music_error",
            "reason": e.code,
            "message": e.message,
        }),
    );
}
