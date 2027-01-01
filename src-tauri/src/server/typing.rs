//! Ephemeral typing indicator state. Nothing in this module is persisted to
//! SQLite, the audit log, or message history. Entries expire automatically and
//! broadcasts are restricted to users who may view the channel.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;

use super::models::*;
use super::{permissions, AppState};

/// A typing lease lasts five seconds unless refreshed by `typing.start`.
pub const TYPING_TTL: Duration = Duration::from_secs(5);
/// Refreshing an existing lease re-broadcasts at most this often.
const TYPING_REFRESH: Duration = Duration::from_millis(1800);
const REAPER_INTERVAL: Duration = Duration::from_millis(1000);

pub struct TypingEntry {
    pub user: UserBrief,
    pub last_seen: Instant,
    pub last_broadcast: Instant,
}

#[derive(Default)]
pub struct TypingState {
    pub channels: HashMap<String, HashMap<String, TypingEntry>>,
}

impl TypingState {
    fn users_for(&self, channel_id: &str) -> Vec<UserBrief> {
        let mut users: Vec<UserBrief> = self
            .channels
            .get(channel_id)
            .map(|members| members.values().map(|e| e.user.clone()).collect())
            .unwrap_or_default();
        users.sort_by(|a, b| {
            a.display_name
                .to_lowercase()
                .cmp(&b.display_name.to_lowercase())
                .then_with(|| a.id.cmp(&b.id))
        });
        users
    }

    /// Remove `user_id` from every channel except `keep` (when provided).
    /// Returns the channels whose member list changed.
    fn remove_user(&mut self, user_id: &str, keep: Option<&str>) -> Vec<String> {
        let mut changed = Vec::new();
        for (cid, members) in self.channels.iter_mut() {
            if Some(cid.as_str()) == keep {
                continue;
            }
            if members.remove(user_id).is_some() {
                changed.push(cid.clone());
            }
        }
        self.channels.retain(|_, members| !members.is_empty());
        changed
    }
}

impl AppState {
    fn broadcast_typing(&self, channel_id: &str, users: Vec<UserBrief>) {
        let evt = json!({
            "type": "typing.update",
            "channel_id": channel_id,
            "users": users,
        });
        self.broadcast_to_channel_viewers(channel_id, &evt);
    }

    fn flush_typing(&self, updates: Vec<(String, Vec<UserBrief>)>) {
        for (channel_id, users) in updates {
            self.broadcast_typing(&channel_id, users);
        }
    }

    /// Handle `typing.start`. The caller is already authenticated and the
    /// identity is always the session user; any client-supplied identity fields
    /// are ignored. Unauthorized or invalid requests are silently dropped.
    pub fn typing_start(&self, user: &UserRow, channel_id: &str) {
        if channel_id.is_empty() || channel_id.len() > 128 {
            return;
        }
        let Ok(Some(channel)) = self.db.channel_by_id(channel_id) else {
            return;
        };
        if channel.kind != "text" {
            return;
        }
        let can_view = permissions::channel_allowed(&self.db, user, channel_id, permissions::CH_VIEW)
            .unwrap_or(false);
        let can_send = permissions::channel_allowed(&self.db, user, channel_id, permissions::CH_SEND)
            .unwrap_or(false);
        if !can_view || !can_send {
            return;
        }

        let now = Instant::now();
        let updates = {
            let mut typing = self.typing.lock().unwrap_or_else(|e| e.into_inner());
            let mut changed = typing.remove_user(&user.id, Some(channel_id));
            let mut should_broadcast = false;
            {
                let members = typing.channels.entry(channel_id.to_string()).or_default();
                if let Some(entry) = members.get_mut(&user.id) {
                    entry.user = user.brief();
                    entry.last_seen = now;
                    if now.saturating_duration_since(entry.last_broadcast) >= TYPING_REFRESH {
                        entry.last_broadcast = now;
                        should_broadcast = true;
                    }
                } else {
                    members.insert(
                        user.id.clone(),
                        TypingEntry {
                            user: user.brief(),
                            last_seen: now,
                            last_broadcast: now,
                        },
                    );
                    should_broadcast = true;
                }
            }
            if should_broadcast {
                changed.push(channel_id.to_string());
            }
            changed.sort();
            changed.dedup();
            changed
                .into_iter()
                .map(|cid| {
                    let users = typing.users_for(&cid);
                    (cid, users)
                })
                .collect::<Vec<_>>()
        };
        self.flush_typing(updates);
    }

    /// Handle `typing.stop` and last-connection disconnects: remove every
    /// typing entry for the user and broadcast the updated lists.
    pub fn typing_stop(&self, user_id: &str) {
        let updates = {
            let mut typing = self.typing.lock().unwrap_or_else(|e| e.into_inner());
            let changed = typing.remove_user(user_id, None);
            changed
                .into_iter()
                .map(|cid| {
                    let users = typing.users_for(&cid);
                    (cid, users)
                })
                .collect::<Vec<_>>()
        };
        self.flush_typing(updates);
    }

    /// Expire stale leases and broadcast updated (possibly empty) lists.
    pub fn typing_reap_expired(&self) {
        let updates = {
            let mut typing = self.typing.lock().unwrap_or_else(|e| e.into_inner());
            let mut touched = Vec::new();
            for (cid, members) in typing.channels.iter_mut() {
                let before = members.len();
                members.retain(|_, entry| entry.last_seen.elapsed() < TYPING_TTL);
                if members.len() != before {
                    touched.push(cid.clone());
                }
            }
            typing.channels.retain(|_, members| !members.is_empty());
            touched
                .into_iter()
                .map(|cid| {
                    let users = typing.users_for(&cid);
                    (cid, users)
                })
                .collect::<Vec<_>>()
        };
        self.flush_typing(updates);
    }
}

/// Background task that clears expired typing leases. Starts with the server
/// and exits when the server cancellation token fires.
pub fn spawn_typing_reaper(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(REAPER_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = state.cancel.cancelled() => break,
                _ = ticker.tick() => state.typing_reap_expired(),
            }
        }
    });
}
