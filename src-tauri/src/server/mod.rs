pub mod auth;
pub mod db;
pub mod emoji;
pub mod error;
pub mod files;
pub mod gif;
pub mod http;
pub mod media;
pub mod models;
pub mod music;
pub mod music_audio;
pub mod music_bot;
pub mod music_commands;
pub mod music_i18n;
pub mod music_providers;
pub mod music_url;
pub mod net;
pub mod permissions;
pub mod profile;
pub mod social;
pub mod tls;
pub mod typing;
pub mod util;
pub mod ws;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::Message as WsMessage;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use auth::{hash_password_sync, RateLimiter};
use models::*;
use util::*;

pub struct ClientHandle {
    pub user_id: String,
    pub username: String,
    pub session_id: String,
    pub tx: mpsc::UnboundedSender<WsMessage>,
}

#[derive(Clone)]
pub struct VoiceMemberState {
    pub user: UserBrief,
    pub muted: bool,
    pub deafened: bool,
}

/// A remote disconnect can be followed by a reconnect within this window and
/// is then reported as `reconnected` instead of a fresh `joined` event.
pub const VOICE_RECONNECT_WINDOW: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct VoiceState {
    pub channel_id: Option<String>,
    pub members: HashMap<String, VoiceMemberState>,
    pub sharer: Option<String>,
    /// Recently disconnected human members keyed by `(user_id, channel_id)`.
    pub recent_disconnects: HashMap<(String, String), Instant>,
}

pub struct AppState {
    pub db: db::Db,
    pub options: ServerOptions,
    pub data_dir: PathBuf,
    pub files_dir: PathBuf,
    pub clients: Mutex<HashMap<uuid::Uuid, ClientHandle>>,
    pub voice: Mutex<VoiceState>,
    pub voice_seq: std::sync::atomic::AtomicU64,
    pub typing: Mutex<typing::TypingState>,
    pub rate: RateLimiter,
    pub cancel: CancellationToken,
    pub started_at: Instant,
    pub tls: Option<Arc<tls::TlsManager>>,
    pub music: Arc<music::MusicManager>,
}

impl AppState {
    pub fn online_ids(&self) -> HashSet<String> {
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.values().map(|c| c.user_id.clone()).collect()
    }

    pub fn is_online(&self, user_id: &str) -> bool {
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.values().any(|c| c.user_id == user_id)
    }

    pub fn online_count(&self) -> usize {
        self.online_ids().len()
    }

    pub fn user_dto(&self, user: &UserRow, online: bool) -> UserDto {
        let role_id = if user.is_owner {
            permissions::OWNER_ROLE
        } else {
            user.role.as_str()
        };
        let role = self.db.role_by_id(role_id).ok().flatten();
        user.dto_with_role(online, role.as_ref())
    }

    /// Like `user_dto`, but for the account's own authenticated client: the
    /// actual presence preference is reported (including `invisible`) while
    /// everyone else still sees the privacy-filtered public presence.
    pub fn user_dto_self(&self, user: &UserRow, online: bool) -> UserDto {
        let mut dto = self.user_dto(user, online);
        if online {
            dto.online = true;
            dto.presence = match user.presence.as_str() {
                "idle" | "dnd" | "invisible" => user.presence.clone(),
                _ => "online".to_string(),
            };
        }
        dto
    }

    pub fn users_with_presence(&self) -> Result<Vec<UserDto>, rusqlite::Error> {
        let online = self.online_ids();
        let users = self.db.list_users()?;
        let roles = self.db.list_roles().unwrap_or_default();
        Ok(users
            .iter()
            .map(|u| {
                let role_id = if u.is_owner { permissions::OWNER_ROLE } else { u.role.as_str() };
                let role = roles.iter().find(|r| r.id == role_id).or_else(|| roles.iter().find(|r| r.id == permissions::MEMBER_ROLE));
                u.dto_with_role(online.contains(&u.id), role)
            })
            .collect())
    }

    /// Channels visible to `user`, each annotated with their resolved permissions.
    pub fn channels_for_user(&self, user: &UserRow) -> Result<Vec<ChannelDto>, rusqlite::Error> {
        let mut out = Vec::new();
        for mut channel in self.db.list_channels()? {
            let map = permissions::channel_permission_map(&self.db, user, &channel.id)?;
            if *map.get(permissions::CH_VIEW).unwrap_or(&false) {
                channel.permissions = Some(ChannelPermissionsDto::from_map(&map));
                out.push(channel);
            }
        }
        Ok(out)
    }

    /// Broadcast an event only to connected users who may view `channel_id`.
    pub fn broadcast_to_channel_viewers(&self, channel_id: &str, event: &Value) {
        self.broadcast_to_channel_users(channel_id, event, &[permissions::CH_VIEW]);
    }

    /// Broadcast a music event only to connected users who may both view the
    /// channel and use music in it.
    pub fn broadcast_music(&self, channel_id: &str, event: &Value) {
        self.broadcast_to_channel_users(
            channel_id,
            event,
            &[permissions::CH_VIEW, permissions::CH_USE_MUSIC],
        );
    }

    fn broadcast_to_channel_users(&self, channel_id: &str, event: &Value, perms: &[&str]) {
        let text = match serde_json::to_string(event) {
            Ok(t) => t,
            Err(_) => return,
        };
        let mut cache: HashMap<String, bool> = HashMap::new();
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        for c in clients.values() {
            let allowed = match cache.get(&c.user_id) {
                Some(v) => *v,
                None => {
                    let v = self
                        .db
                        .user_by_id(&c.user_id)
                        .ok()
                        .flatten()
                        .map(|u| {
                            perms.iter().all(|p| {
                                permissions::channel_allowed(&self.db, &u, channel_id, p).unwrap_or(false)
                            })
                        })
                        .unwrap_or(false);
                    cache.insert(c.user_id.clone(), v);
                    v
                }
            };
            if allowed {
                let _ = c.tx.send(WsMessage::Text(text.clone().into()));
            }
        }
    }

    /// Send `unread.update` (and `mention` when new mentions exist) to all of a user's sessions.
    pub fn send_unread_update(&self, user_id: &str, channel_id: &str) {
        let Ok(Some(unread)) = self.db.unread_for_channel_pub(user_id, channel_id) else {
            return;
        };
        self.send_to_user(
            user_id,
            &json!({ "type": "unread.update", "unread": unread }),
        );
    }

    pub fn broadcast_unread_to_viewers(&self, channel_id: &str, mention_message_id: Option<i64>, mention_message: Option<&MessageDto>) {
        let Ok(users) = self.db.list_active_users() else { return };
        for user in users {
            if !permissions::channel_allowed(&self.db, &user, channel_id, permissions::CH_VIEW).unwrap_or(false) {
                continue;
            }
            self.send_unread_update(&user.id, channel_id);
            if let (Some(mid), Some(msg)) = (mention_message_id, mention_message) {
                if msg.user.id != user.id && msg.mentioned_user_ids.iter().any(|id| id == &user.id) {
                    self.send_to_user(
                        &user.id,
                        &json!({
                            "type": "mention",
                            "channel_id": channel_id,
                            "message_id": mid,
                            "message": msg,
                        }),
                    );
                }
            }
        }
    }

    pub fn disconnect_session(&self, session_id: &str) {
        let targets: Vec<mpsc::UnboundedSender<WsMessage>> = {
            let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            clients
                .values()
                .filter(|c| c.session_id == session_id)
                .map(|c| c.tx.clone())
                .collect()
        };
        for tx in targets {
            let _ = tx.send(WsMessage::Text(json!({"type": "auth.revoked"}).to_string().into()));
            let _ = tx.send(WsMessage::Close(None));
        }
    }

    pub fn disconnect_user(&self, user_id: &str) {
        let targets: Vec<mpsc::UnboundedSender<WsMessage>> = {
            let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            clients
                .values()
                .filter(|c| c.user_id == user_id)
                .map(|c| c.tx.clone())
                .collect()
        };
        for tx in targets {
            let _ = tx.send(WsMessage::Text(json!({"type": "auth.revoked"}).to_string().into()));
            let _ = tx.send(WsMessage::Close(None));
        }
    }

    /// Push a fresh channel list to every connected user (permission-aware).
    pub fn broadcast_channels_to_all(&self) {
        let Ok(users) = self.db.list_users() else { return };
        for user in users {
            if let Ok(channels) = self.channels_for_user(&user) {
                self.send_to_user(
                    &user.id,
                    &json!({ "type": "channels.update", "channels": channels }),
                );
            }
        }
    }

    pub fn send_raw_to_user(&self, user_id: &str, text: &str) -> usize {
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        let mut sent = 0;
        for c in clients.values() {
            if c.user_id == user_id && c.tx.send(WsMessage::Text(text.to_string().into())).is_ok() {
                sent += 1;
            }
        }
        sent
    }

    pub fn send_to_user(&self, user_id: &str, event: &Value) {
        if let Ok(text) = serde_json::to_string(event) {
            self.send_raw_to_user(user_id, &text);
        }
    }

    pub fn broadcast(&self, event: &Value) {
        let text = match serde_json::to_string(event) {
            Ok(t) => t,
            Err(_) => return,
        };
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        for c in clients.values() {
            let _ = c.tx.send(WsMessage::Text(text.clone().into()));
        }
    }

    /// Push the current enabled custom emoji library to every connected user.
    /// The event is idempotent: clients replace their whole library snapshot.
    pub fn broadcast_emoji_library(&self) {
        let emojis: Vec<EmojiDto> = self
            .db
            .list_emojis(true)
            .unwrap_or_default()
            .iter()
            .map(EmojiRow::dto)
            .collect();
        self.broadcast(&json!({ "type": "emoji.library.updated", "emojis": emojis }));
    }

    pub fn broadcast_presence(&self) {
        if let Ok(users) = self.users_with_presence() {
            let user_count = self.db.count_users().unwrap_or(0);
            self.broadcast(&json!({
                "type": "presence",
                "users": users,
                "user_count": user_count,
            }));
        }
    }

    /// Current persisted membership limit (owner-configurable at runtime).
    pub fn max_users(&self) -> usize {
        self.db.member_limit(self.options.max_users)
    }

    pub fn public_info(&self) -> Result<ServerPublicInfo, rusqlite::Error> {
        Ok(ServerPublicInfo {
            name: self.options.server_name.clone(),
            version: APP_VERSION.to_string(),
            max_users: self.max_users(),
            user_count: self.db.count_users()?,
            max_upload_bytes: self.options.max_upload_bytes,
        })
    }

    /// Persist a new membership limit and notify connected clients. Lowering
    /// the limit never removes existing members; it only blocks further joins
    /// until the active member count is below the new limit.
    pub fn set_max_users(&self, limit: usize) -> Result<ServerPublicInfo, String> {
        validate_member_limit(limit)?;
        self.db
            .set_member_limit(limit)
            .map_err(|e| format!("could not save the member limit: {e}"))?;
        let info = self
            .public_info()
            .map_err(|e| format!("could not load server information: {e}"))?;
        self.broadcast(&json!({ "type": "server.updated", "server": info }));
        Ok(info)
    }

    /// Push the current public server information (member count/limit) to all
    /// connected clients.
    pub fn broadcast_server_updated(&self) {
        if let Ok(info) = self.public_info() {
            self.broadcast(&json!({ "type": "server.updated", "server": info }));
        }
    }

    /// Refresh cached voice participant briefs after a profile/avatar change so
    /// voice panels immediately show the member's new name, accent and avatar
    /// without requiring a reconnect. Broadcasts only when the user is in voice.
    pub fn refresh_voice_member_profile(&self, user: &UserRow) {
        let changed = {
            let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
            match voice.members.get_mut(&user.id) {
                Some(member) => {
                    member.user = user.brief();
                    true
                }
                None => false,
            }
        };
        if changed {
            self.broadcast_voice();
        }
    }

    pub fn voice_snapshot(&self) -> VoiceSnapshot {
        let voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
        let mut members: Vec<VoiceMemberDto> = voice
            .members
            .values()
            .map(|m| VoiceMemberDto {
                muted: m.muted,
                deafened: m.deafened,
                sharing: voice.sharer.as_deref() == Some(m.user.id.as_str()),
                user: m.user.clone(),
            })
            .collect();
        members.sort_by(|a, b| a.user.display_name.cmp(&b.user.display_name));
        VoiceSnapshot {
            channel_id: voice.channel_id.clone(),
            members,
            sharer_user_id: voice.sharer.clone(),
        }
    }

    fn empty_voice_snapshot() -> VoiceSnapshot {
        VoiceSnapshot {
            channel_id: None,
            members: Vec::new(),
            sharer_user_id: None,
        }
    }

    /// Voice snapshot for `hello`: users who cannot view the active voice
    /// channel only learn that no room is visible to them, never the private
    /// channel id, members, or sharer.
    pub fn voice_snapshot_for_user(&self, user: &UserRow) -> VoiceSnapshot {
        let snap = self.voice_snapshot();
        match snap.channel_id.as_deref() {
            Some(cid)
                if permissions::channel_allowed(&self.db, user, cid, permissions::CH_VIEW)
                    .unwrap_or(false) =>
            {
                snap
            }
            _ => Self::empty_voice_snapshot(),
        }
    }

    /// Broadcast the current voice snapshot. Clients who may not view the
    /// active room receive an empty snapshot instead of private channel data.
    pub fn broadcast_voice(&self) {
        let room = self.voice_snapshot();
        let real = match serde_json::to_string(&json!({ "type": "voice.room", "room": room })) {
            Ok(t) => t,
            Err(_) => return,
        };
        let empty = match serde_json::to_string(
            &json!({ "type": "voice.room", "room": Self::empty_voice_snapshot() }),
        ) {
            Ok(t) => t,
            Err(_) => return,
        };
        let mut cache: HashMap<String, bool> = HashMap::new();
        // Snapshot permissions before locking clients to keep lock ordering
        // consistent with the rest of AppState (never lock db under clients).
        let active_channel = room.channel_id.clone();
        let clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        for c in clients.values() {
            // Users who are currently in the active room keep receiving the real
            // snapshot even if the channel was just deleted (or they lost view
            // permission while connected); they already know the room they are
            // in. Everyone else only learns about rooms they may view.
            let in_room = room.members.iter().any(|m| m.user.id == c.user_id);
            let visible = match active_channel.as_deref() {
                None => true,
                Some(_) if in_room => true,
                Some(cid) => match cache.get(&c.user_id) {
                    Some(v) => *v,
                    None => {
                        let v = self
                            .db
                            .user_by_id(&c.user_id)
                            .ok()
                            .flatten()
                            .map(|u| {
                                permissions::channel_allowed(&self.db, &u, cid, permissions::CH_VIEW)
                                    .unwrap_or(false)
                            })
                            .unwrap_or(false);
                        cache.insert(c.user_id.clone(), v);
                        v
                    }
                },
            };
            let text = if visible { &real } else { &empty };
            let _ = c.tx.send(WsMessage::Text(text.clone().into()));
        }
    }

    /// Emit a viewer-scoped `voice.activity` delta. Bot accounts never produce
    /// activity events.
    pub fn broadcast_voice_activity(&self, channel_id: &str, user: &UserBrief, action: &str) {
        if music::is_bot(&user.id) {
            return;
        }
        let seq = self
            .voice_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let evt = json!({
            "type": "voice.activity",
            "id": uuid::Uuid::new_v4().to_string(),
            "seq": seq,
            "channel_id": channel_id,
            "action": action,
            "user": user,
            "at": at,
        });
        self.broadcast_to_channel_viewers(channel_id, &evt);
    }

    pub fn voice_join(&self, user: &UserRow, channel_id: &str) -> Result<(), String> {
        let channel = self
            .db
            .channel_by_id(channel_id)
            .map_err(|_| "database error".to_string())?;
        let channel = match channel {
            Some(c) if c.kind == "voice" => c,
            _ => return Err("voice room not found".into()),
        };
        if !permissions::channel_allowed(&self.db, user, &channel.id, permissions::CH_JOIN_VOICE)
            .unwrap_or(false)
        {
            return Err("you do not have permission to join this voice channel".into());
        }
        // The bot may be sitting alone in another voice room; leave that room
        // and stop its music session after the voice lock is released.
        let preempted = self.take_bot_only_room_for_join(&channel.id);
        let now = Instant::now();
        let mut left_activity: Option<(String, UserBrief)> = None;
        let mut share_stopped_activity: Option<(String, UserBrief)> = None;
        let mut join_action: Option<&'static str> = None;
        let mut released_old: Option<String> = None;
        {
            let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
            let in_target = voice.channel_id.as_deref() == Some(channel.id.as_str())
                && voice.members.contains_key(&user.id);
            if !in_target {
                // Validate before mutating so a failed room switch cannot remove
                // the user from their current room.
                if let Some(existing) = voice.channel_id.as_deref() {
                    if existing != channel.id.as_str() {
                        let self_is_human = voice
                            .members
                            .get(&user.id)
                            .map(|m| !music::is_bot(&m.user.id))
                            .unwrap_or(false);
                        let remaining_humans = music::human_member_count(&voice.members)
                            .saturating_sub(usize::from(self_is_human));
                        if remaining_humans > 0 {
                            return Err("another voice room is already active on this server".into());
                        }
                    }
                }
                let moving_within_same_channel =
                    voice.channel_id.as_deref() == Some(channel.id.as_str());
                let target_count = if moving_within_same_channel {
                    let self_is_human = voice
                        .members
                        .get(&user.id)
                        .map(|m| !music::is_bot(&m.user.id))
                        .unwrap_or(false);
                    music::human_member_count(&voice.members).saturating_sub(usize::from(self_is_human))
                } else {
                    music::human_member_count(&voice.members)
                };
                if target_count >= self.max_users() {
                    return Err("voice room is full".into());
                }

                // Leave the previous room (if any) and clean up a bot-only
                // leftover so a stale bot is never carried into the new room.
                if let Some(member) = voice.members.remove(&user.id) {
                    let was_sharer = voice.sharer.as_deref() == Some(user.id.as_str());
                    if was_sharer {
                        voice.sharer = None;
                        if let Some(old) = voice.channel_id.clone() {
                            share_stopped_activity = Some((old, member.user.clone()));
                        }
                    }
                    if let Some(old) = voice.channel_id.clone() {
                        left_activity = Some((old, member.user));
                    }
                    if voice.members.is_empty() {
                        voice.channel_id = None;
                        voice.sharer = None;
                    } else if music::human_member_count(&voice.members) == 0
                        && voice.members.contains_key(MUSIC_BOT_ID)
                    {
                        released_old = voice.channel_id.take();
                        voice.members.remove(MUSIC_BOT_ID);
                        voice.sharer = None;
                    }
                } else if voice.channel_id.as_deref() != Some(channel.id.as_str()) {
                    // Defensive: channel id set without this user being a member.
                    voice.channel_id = None;
                }

                // A matching reconnect consumes the recent-disconnect marker;
                // any other marker for this user is stale.
                let key = (user.id.clone(), channel.id.clone());
                let was_recent = voice
                    .recent_disconnects
                    .get(&key)
                    .map(|at| now.saturating_duration_since(*at) <= VOICE_RECONNECT_WINDOW)
                    .unwrap_or(false);
                voice.recent_disconnects.remove(&key);
                voice
                    .recent_disconnects
                    .retain(|(uid, cid), _| uid != &user.id || cid == &channel.id);
                join_action = Some(if was_recent { "reconnected" } else { "joined" });

                voice.channel_id = Some(channel.id.clone());
                voice.members.insert(
                    user.id.clone(),
                    VoiceMemberState {
                        user: user.brief(),
                        muted: false,
                        deafened: false,
                    },
                );
            }
        }
        self.broadcast_voice();
        if let Some((cid, old_user)) = share_stopped_activity {
            self.broadcast_voice_activity(&cid, &old_user, "share_stopped");
        }
        if let Some((cid, old_user)) = left_activity {
            self.broadcast_voice_activity(&cid, &old_user, "left");
        }
        if let Some(action) = join_action {
            self.broadcast_voice_activity(&channel.id, &user.brief(), action);
        }
        if let Some(old_channel) = released_old.or(preempted) {
            self.music.on_voice_room_released(&old_channel);
        }
        Ok(())
    }

    /// Explicit leave (client `voice.leave`, kick, ban). Returns true if the
    /// user was in voice.
    pub fn voice_leave(&self, user_id: &str) -> bool {
        self.voice_leave_with_reason(user_id, "left")
    }

    /// Remove a user from voice. `reason` is either `"left"` (explicit leave,
    /// kick, ban) or `"disconnected"` (their last WebSocket dropped). A remote
    /// disconnect is remembered for `VOICE_RECONNECT_WINDOW` so a matching
    /// `voice.join` is reported as `reconnected`.
    pub fn voice_leave_with_reason(&self, user_id: &str, reason: &'static str) -> bool {
        if music::is_bot(user_id) {
            return false;
        }
        let removed_info = {
            let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
            let Some(member) = voice.members.remove(user_id) else {
                if reason == "left" {
                    voice.recent_disconnects.retain(|(uid, _), _| uid != user_id);
                }
                return false;
            };
            let channel_id = voice.channel_id.clone();
            let was_sharer = voice.sharer.as_deref() == Some(user_id);
            if was_sharer {
                voice.sharer = None;
            }
            let mut released = None;
            if voice.members.is_empty() {
                voice.channel_id = None;
                voice.sharer = None;
            } else if music::human_member_count(&voice.members) == 0
                && voice.members.contains_key(MUSIC_BOT_ID)
            {
                // Last human left: the room (including the bot) is released
                // and the music session is stopped once the lock is free.
                released = voice.channel_id.take();
                voice.members.remove(MUSIC_BOT_ID);
                voice.sharer = None;
            }
            if let Some(cid) = channel_id.as_deref() {
                if !music::is_bot(&member.user.id) {
                    if reason == "disconnected" {
                        voice
                            .recent_disconnects
                            .insert((user_id.to_string(), cid.to_string()), Instant::now());
                        voice
                            .recent_disconnects
                            .retain(|_, at| at.elapsed() <= VOICE_RECONNECT_WINDOW);
                    } else {
                        voice.recent_disconnects.retain(|(uid, _), _| uid != user_id);
                    }
                }
            }
            Some((member.user, channel_id, released, was_sharer))
        };
        let Some((user_brief, channel_opt, released, was_sharer)) = removed_info else {
            return false;
        };
        self.broadcast_voice();
        if let Some(cid) = channel_opt {
            if was_sharer {
                self.broadcast_voice_activity(&cid, &user_brief, "share_stopped");
            }
            self.broadcast_voice_activity(&cid, &user_brief, reason);
        }
        if let Some(channel_id) = released {
            self.music.on_voice_room_released(&channel_id);
        } else {
            self.music.on_listener_left(user_id);
        }
        true
    }

    pub fn voice_set_state(&self, user_id: &str, muted: Option<bool>, deafened: Option<bool>) {
        let changed = {
            let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
            match voice.members.get_mut(user_id) {
                Some(m) => {
                    let mut changed = false;
                    if let Some(muted) = muted {
                        if m.muted != muted {
                            m.muted = muted;
                            changed = true;
                        }
                    }
                    if let Some(deafened) = deafened {
                        if m.deafened != deafened {
                            m.deafened = deafened;
                            changed = true;
                        }
                    }
                    changed
                }
                None => false,
            }
        };
        if changed {
            self.broadcast_voice();
        }
    }

    pub fn voice_set_sharing(&self, user_id: &str, sharing: bool) -> Result<(), String> {
        let mut activity: Option<(String, UserBrief, &'static str)> = None;
        {
            let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
            let Some(member) = voice.members.get(user_id) else {
                return Err("you are not in the voice room".into());
            };
            let user_brief = member.user.clone();
            let channel_id = voice.channel_id.clone();
            if sharing {
                if let Some(current) = &voice.sharer {
                    if current != user_id {
                        return Err("someone else is already sharing their screen".into());
                    }
                }
                if voice.sharer.as_deref() != Some(user_id) {
                    voice.sharer = Some(user_id.to_string());
                    if let Some(cid) = channel_id {
                        activity = Some((cid, user_brief, "share_started"));
                    }
                }
            } else if voice.sharer.as_deref() == Some(user_id) {
                voice.sharer = None;
                if let Some(cid) = channel_id {
                    activity = Some((cid, user_brief, "share_stopped"));
                }
            }
        }
        self.broadcast_voice();
        if let Some((cid, user_brief, action)) = activity {
            self.broadcast_voice_activity(&cid, &user_brief, action);
        }
        Ok(())
    }

    /// Remove a WebSocket connection. If it was the user's last connection,
    /// clear presence, voice membership (reported as `disconnected`) and
    /// ephemeral typing state.
    pub fn cleanup_connection(&self, conn_id: uuid::Uuid, user_id: &str) {
        let removed = {
            let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            clients.remove(&conn_id).is_some()
        };
        if !removed {
            return;
        }
        let still_online = self.is_online(user_id);
        if !still_online {
            self.voice_leave_with_reason(user_id, "disconnected");
            self.typing_stop(user_id);
        }
        self.broadcast_presence();
    }

    pub fn stats(&self) -> Value {
        let voice = self.voice_snapshot();
        let humans = voice
            .members
            .iter()
            .filter(|m| !music::is_bot(&m.user.id))
            .count();
        json!({
            "uptime_secs": self.started_at.elapsed().as_secs(),
            "online_users": self.online_count(),
            "user_count": self.db.count_users().unwrap_or(0),
            "voice_members": humans,
            "music_sessions": self.music.session_count(),
        })
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("could not bind to {addr}: {source}")]
    Bind {
        addr: String,
        #[source]
        source: std::io::Error,
    },
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("filesystem error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid configuration: {0}")]
    Config(String),
    #[error("TLS error: {0}")]
    Tls(String),
    #[error("owner account must be created on first start")]
    OwnerRequired,
}

pub struct ServerHandle {
    pub info: ServerInfo,
    pub state: Arc<AppState>,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
    cancel: CancellationToken,
}

impl ServerHandle {
    pub async fn stop(mut self) {
        self.state.music.shutdown_all(&self.state);
        self.cancel.cancel();
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(Duration::from_secs(4), &mut task).await.is_err() {
                task.abort();
                let _ = tokio::time::timeout(Duration::from_secs(1), &mut task).await;
            }
        }
    }

    pub fn uptime_secs(&self) -> u64 {
        self.state.started_at.elapsed().as_secs()
    }

    /// Hot-reload the certificate/key pair from the configured files without
    /// restarting the listener. Returns the newly active certificate metadata.
    pub async fn reload_tls(&self) -> Result<tls::CertificateInfo, String> {
        match &self.state.tls {
            Some(manager) => manager.reload_now().await,
            None => Err("HTTPS/TLS is not enabled on this server".into()),
        }
    }
}

/// Plaintext HTTP/WS is a local development/testing facility only. A listener
/// reachable from the LAN or Internet must use HTTPS/WSS.
pub fn is_loopback_bind(bind_addr: &str) -> bool {
    let trimmed = bind_addr.trim();
    let host = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

fn validate_options(options: &ServerOptions) -> Result<(), ServerError> {
    validate_member_limit(options.max_users).map_err(ServerError::Config)?;
    if options.max_upload_bytes < 1024 {
        return Err(ServerError::Config("max upload size is too small".into()));
    }
    if options.max_upload_bytes > 4 * 1024 * 1024 * 1024 {
        return Err(ServerError::Config("max upload size must be at most 4 GB".into()));
    }
    if let Some(public_endpoint) = &options.public_endpoint {
        normalize_public_endpoint(public_endpoint).map_err(ServerError::Config)?;
    }
    let name = options.server_name.trim();
    if name.is_empty() || name.chars().count() > 48 {
        return Err(ServerError::Config("server name must be 1-48 characters".into()));
    }
    if options.tls_cert.is_some() != options.tls_key.is_some() {
        return Err(ServerError::Config(
            "both TLS certificate and private key must be provided".into(),
        ));
    }
    if options.tls_cert.is_none() && !is_loopback_bind(&options.bind_addr) {
        return Err(ServerError::Config(
            "HTTPS/TLS is required unless the server binds to localhost; plaintext HTTP/WS is only allowed on 127.0.0.1/::1/localhost for development and automated tests".into(),
        ));
    }
    if options.music.max_sessions == 0 || options.music.max_sessions > 8 {
        return Err(ServerError::Config(
            "music.max_sessions must be between 1 and 8".into(),
        ));
    }
    for host in &options.music.allow_http_hosts {
        let h = host.trim();
        if h.is_empty()
            || h.len() > 253
            || h.contains('/')
            || h.contains(':')
            || h.contains('@')
            || h.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(ServerError::Config(format!(
                "invalid music.allow_http_hosts entry: {}",
                host.escape_default()
            )));
        }
    }
    Ok(())
}

pub async fn start_server(options: ServerOptions) -> Result<ServerHandle, ServerError> {
    validate_options(&options)?;
    std::fs::create_dir_all(&options.data_dir)?;
    let files_dir = options.data_dir.join("files");
    std::fs::create_dir_all(&files_dir)?;

    // Load and validate TLS material before touching the database or binding
    // the listener. Any problem is a clear startup error, never a fallback to
    // plaintext HTTP.
    let tls_manager = match (&options.tls_cert, &options.tls_key) {
        (Some(cert), Some(key)) => Some(tls::TlsManager::load(cert, key)?),
        _ => None,
    };

    let db_path = options.data_dir.join("siow.db");
    let db = db::Db::open(&db_path)?;
    db.cleanup_expired_sessions(now_secs())?;
    // Persist the startup limit as the initial member limit for a fresh
    // database; an existing persisted owner setting always wins.
    db.ensure_member_limit(options.max_users)?;

    // Remove stale un-attached uploads (older than 24h) from disk.
    if let Ok(names) = db.cleanup_orphan_attachments(chrono::Utc::now() - chrono::Duration::hours(24)) {
        for name in names {
            if let Some(safe) = std::path::Path::new(&name).file_name() {
                let _ = std::fs::remove_file(files_dir.join(safe));
            }
        }
    }

    let existing = db.list_users()?;
    let mut owner_created = false;
    if existing.is_empty() {
        let bootstrap = options.bootstrap_owner.as_ref().ok_or(ServerError::OwnerRequired)?;
        validate_username(&bootstrap.username).map_err(|e| ServerError::Config(e.into()))?;
        validate_display_name(&bootstrap.display_name).map_err(|e| ServerError::Config(e.into()))?;
        validate_password(&bootstrap.password).map_err(|e| ServerError::Config(e.into()))?;
        let hash = hash_password_sync(&bootstrap.password)
            .map_err(|e| ServerError::Config(format!("could not hash password: {e}")))?;
        if db
            .create_owner_if_empty(
                bootstrap.username.trim(),
                bootstrap.display_name.trim(),
                &hash,
            )?
            .is_some()
        {
            owner_created = true;
        }
    }

    let users = db.list_users()?;
    let owner = users.iter().find(|u| u.is_owner).cloned();
    let owner_id = owner
        .as_ref()
        .map(|o| o.id.clone())
        .ok_or(ServerError::OwnerRequired)?;
    let invite_code = db.ensure_active_invite(&owner_id)?;

    let mut bootstrap_token = None;
    if owner_created {
        let token = random_token();
        db.create_session(&owner_id, &token_hash(&token), db::session_expiry())?;
        bootstrap_token = Some(token);
    }

    let cancel = CancellationToken::new();
    let state = Arc::new(AppState {
        db,
        data_dir: options.data_dir.clone(),
        files_dir: files_dir.clone(),
        options: options.clone(),
        clients: Mutex::new(HashMap::new()),
        voice: Mutex::new(VoiceState::default()),
        voice_seq: std::sync::atomic::AtomicU64::new(0),
        typing: Mutex::new(typing::TypingState::default()),
        rate: RateLimiter::new(),
        cancel: cancel.clone(),
        started_at: Instant::now(),
        tls: tls_manager.clone(),
        music: music::MusicManager::new(options.music.clone()),
    });
    state.music.attach_state(Arc::downgrade(&state));
    typing::spawn_typing_reaper(state.clone());

    let app = http::router(state.clone());

    let bind_target = format!("{}:{}", options.bind_addr, options.port);
    let std_listener = std::net::TcpListener::bind(&bind_target).map_err(|source| {
        ServerError::Bind {
            addr: bind_target.clone(),
            source,
        }
    })?;
    std_listener.set_nonblocking(true)?;
    let actual_port = std_listener
        .local_addr()
        .map_err(|source| ServerError::Bind {
            addr: bind_target.clone(),
            source,
        })?
        .port();

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    if let Some(manager) = tls_manager {
        let tls_config = manager.axum_config();
        let task_state = state.clone();
        let tls_handle = axum_server::Handle::new();
        let shutdown_handle = tls_handle.clone();
        tokio::spawn(async move {
            let _ = shutdown_rx.await;
            shutdown_handle.graceful_shutdown(Some(Duration::from_secs(3)));
        });
        // Watch the certificate/key files for renewal. Reloads are atomic; a
        // broken file is logged and the previous certificate stays active.
        manager.spawn_watcher(cancel.clone());
        let task = tokio::spawn(async move {
            let result = axum_server::from_tcp_rustls(std_listener, tls_config)
                .handle(tls_handle)
                .serve(app.into_make_service_with_connect_info::<std::net::SocketAddr>())
                .await;
            if let Err(e) = result {
                tracing::error!("HTTPS server stopped with error: {e}");
            }
            let _ = task_state;
        });
        return finish_handle(options, actual_port, state, invite_code, owner, bootstrap_token, task, cancel, shutdown_tx, true);
    }

    let listener = tokio::net::TcpListener::from_std(std_listener)?;
    let task_state = state.clone();
    let task = tokio::spawn(async move {
        let result = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        })
        .await;
        if let Err(e) = result {
            tracing::error!("HTTP server stopped with error: {e}");
        }
        drop(task_state);
    });

    finish_handle(options, actual_port, state, invite_code, owner, bootstrap_token, task, cancel, shutdown_tx, false)
}

#[allow(clippy::too_many_arguments)]
fn finish_handle(
    options: ServerOptions,
    port: u16,
    state: Arc<AppState>,
    invite_code: String,
    owner: Option<UserRow>,
    bootstrap_token: Option<String>,
    task: JoinHandle<()>,
    cancel: CancellationToken,
    shutdown_tx: oneshot::Sender<()>,
    tls: bool,
) -> Result<ServerHandle, ServerError> {
    let scheme = if tls { "https" } else { "http" };
    let lan_urls = net::lan_addresses(port, tls, &options.bind_addr);
    let local_url = format!("{scheme}://127.0.0.1:{port}");
    let data_dir = std::fs::canonicalize(&options.data_dir).unwrap_or_else(|_| options.data_dir.clone());
    let info = ServerInfo {
        port,
        bind_addr: options.bind_addr.clone(),
        tls,
        server_name: options.server_name.trim().to_string(),
        public_endpoint: options.public_endpoint.clone(),
        local_url: local_url.clone(),
        lan_urls,
        data_dir: data_dir.to_string_lossy().to_string(),
        files_dir: state.files_dir.to_string_lossy().to_string(),
        db_path: state.db.path.to_string_lossy().to_string(),
        max_upload_bytes: options.max_upload_bytes,
        max_users: state.max_users(),
        active_invite_code: Some(invite_code),
        owner: owner.map(|o| o.dto(false)),
        bootstrap_token,
        started_at: now_iso(),
    };
    Ok(ServerHandle {
        info,
        state,
        shutdown: Some(shutdown_tx),
        task: Some(task),
        cancel,
    })
}

pub fn default_lan_address(port: u16, tls: bool) -> Option<String> {
    net::lan_addresses(port, tls, "0.0.0.0").into_iter().next().map(|a| a.url)
}
