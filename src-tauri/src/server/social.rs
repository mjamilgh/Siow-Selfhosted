//! Friends, blocking and private (DM) HTTP endpoints plus real-time fan-out
//! helpers shared with the WebSocket layer.
//!
//! Every handler requires authentication. Authorization is enforced here and
//! in the database layer (friendship / block / participant checks), never in
//! the client. Responses only ever contain public-safe user cards.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use super::auth::AuthUser;
use super::db::{DmConversationRow, MessageError, SocialError};
use super::error::ApiError;
use super::models::*;
use super::AppState;

// ------------------------------------------------------------------- helpers

fn social_user(user: &UserRow, online: &HashSet<String>) -> SocialUserDto {
    SocialUserDto::from_row(user, online.contains(&user.id))
}

pub fn friends_snapshot(state: &AppState, user_id: &str) -> rusqlite::Result<FriendsSnapshotDto> {
    let raw = state.db.friends_raw(user_id)?;
    let online = state.online_ids();
    Ok(FriendsSnapshotDto {
        friends: raw
            .friends
            .into_iter()
            .map(|f| FriendEntryDto {
                user: social_user(&f.user, &online),
                since: f.since,
                conversation_id: f.conversation_id,
            })
            .collect(),
        incoming: raw
            .incoming
            .into_iter()
            .map(|r| FriendRequestDto {
                id: r.id,
                user: social_user(&r.user, &online),
                direction: r.direction,
                created_at: r.created_at,
            })
            .collect(),
        outgoing: raw
            .outgoing
            .into_iter()
            .map(|r| FriendRequestDto {
                id: r.id,
                user: social_user(&r.user, &online),
                direction: r.direction,
                created_at: r.created_at,
            })
            .collect(),
        blocked: raw
            .blocked
            .into_iter()
            .map(|b| BlockedUserDto {
                user: social_user(&b.user, &online),
                blocked_at: b.blocked_at,
            })
            .collect(),
    })
}

pub fn dm_conversation_dto(
    state: &AppState,
    viewer_id: &str,
    conv: &DmConversationRow,
    online: &HashSet<String>,
) -> rusqlite::Result<Option<DmConversationDto>> {
    let Some(peer_id) = conv.other(viewer_id) else {
        return Ok(None);
    };
    let Some(peer) = state.db.user_by_id(peer_id)? else {
        return Ok(None);
    };
    let last_message = state.db.dm_last_message(&conv.id)?;
    let unread = state.db.dm_unread(viewer_id, &conv.id)?;
    let can_send = state.db.dm_pair_can_send(viewer_id, peer_id)?;
    let last_message_at = last_message
        .as_ref()
        .map(|m| m.created_at.clone())
        .or_else(|| conv.last_message_at.clone());
    Ok(Some(DmConversationDto {
        id: conv.id.clone(),
        peer: social_user(&peer, online),
        created_at: conv.created_at.clone(),
        last_message_at,
        last_message,
        unread,
        can_send,
    }))
}

pub fn dm_conversations(state: &AppState, user_id: &str) -> Vec<DmConversationDto> {
    let online = state.online_ids();
    state
        .db
        .list_dm_conversations(user_id)
        .unwrap_or_default()
        .iter()
        .filter_map(|c| dm_conversation_dto(state, user_id, c, &online).ok().flatten())
        .collect()
}

/// Push the authoritative friends snapshot to every session of `user_id`.
pub fn push_friends(state: &AppState, user_id: &str) {
    if let Ok(friends) = friends_snapshot(state, user_id) {
        state.send_to_user(user_id, &json!({ "type": "friends.update", "friends": friends }));
    }
}

/// Push the authoritative DM conversation list to every session of `user_id`.
pub fn push_dms(state: &AppState, user_id: &str) {
    let dms = dm_conversations(state, user_id);
    state.send_to_user(user_id, &json!({ "type": "dms.update", "dms": dms }));
}

/// Refresh friends + DM lists for each affected account (deduplicated).
pub fn push_social(state: &AppState, user_ids: &[&str]) {
    let mut seen: HashSet<&str> = HashSet::new();
    for uid in user_ids {
        if uid.is_empty() || !seen.insert(*uid) {
            continue;
        }
        push_friends(state, uid);
        push_dms(state, uid);
    }
}

/// Deliver a new private message to both participants. Each participant gets
/// their own conversation view (peer perspective, unread count, can_send).
pub fn broadcast_dm_message(state: &AppState, conversation_id: &str, msg: &DmMessageDto) {
    let Ok(Some(conv)) = state.db.dm_conversation(conversation_id) else {
        return;
    };
    let online = state.online_ids();
    for uid in [conv.user_low.as_str(), conv.user_high.as_str()] {
        if let Ok(Some(dto)) = dm_conversation_dto(state, uid, &conv, &online) {
            state.send_to_user(
                uid,
                &json!({
                    "type": "dm.message",
                    "message": msg,
                    "conversation": dto,
                }),
            );
        }
    }
}

fn map_social_error(e: SocialError) -> ApiError {
    match e {
        SocialError::Invalid(m) => ApiError::bad_request(m),
        SocialError::Forbidden(m) => ApiError::forbidden(m),
        SocialError::NotFound(m) => ApiError::not_found(m),
        SocialError::Db(e) => {
            tracing::error!("social db error: {e}");
            ApiError::internal("internal server error")
        }
    }
}

fn map_message_error(e: MessageError) -> ApiError {
    match e {
        MessageError::Invalid(m) => ApiError::bad_request(m),
        MessageError::Forbidden(m) => ApiError::forbidden(m),
        MessageError::NotFound => ApiError::not_found("conversation not found"),
        MessageError::Db(e) => {
            tracing::error!("dm message db error: {e}");
            ApiError::internal("internal server error")
        }
    }
}

fn clean_username(raw: &str) -> Option<String> {
    let name = raw.trim().trim_start_matches('@').trim();
    if name.is_empty() || name.chars().count() > 64 {
        return None;
    }
    if name.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    Some(name.to_string())
}

// ------------------------------------------------------------------- friends

pub async fn get_friends(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

#[derive(Deserialize)]
pub struct LookupQuery {
    #[serde(default)]
    username: String,
}

/// Exact-username lookup only: there is deliberately no listing or fuzzy
/// search endpoint for accounts.
pub async fn lookup_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Query(q): Query<LookupQuery>,
) -> Result<Json<UserLookupDto>, ApiError> {
    let username = clean_username(&q.username).ok_or_else(|| ApiError::bad_request("enter a valid username"))?;
    if !state
        .rate
        .check(&format!("lookup:{}", auth.user.id), 40, Duration::from_secs(10))
    {
        return Err(ApiError::too_many("too many lookups, slow down"));
    }
    let target = state
        .db
        .user_by_username(&username)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_banned() || target.is_kicked() {
        return Err(ApiError::not_found("user not found"));
    }
    let online = state.online_ids();
    if target.id == auth.user.id {
        return Ok(Json(UserLookupDto {
            user: social_user(&target, &online),
            relationship: "self".into(),
            request_id: None,
            conversation_id: None,
        }));
    }
    let mut relationship = "none".to_string();
    let mut request_id: Option<i64> = None;
    let mut conversation_id: Option<String> = None;
    if state.db.blocked_by(&auth.user.id, &target.id)? {
        relationship = "blocked".into();
    } else if state.db.blocked_by(&target.id, &auth.user.id)? {
        // Someone who blocked me learns nothing about the relationship state.
        relationship = "none".into();
    } else if state.db.friendship_exists(&auth.user.id, &target.id)? {
        relationship = "friends".into();
        conversation_id = state
            .db
            .dm_conversation_for_pair(&auth.user.id, &target.id)?
            .map(|c| c.id);
    } else if let Some(id) = state.db.pending_request_id(&target.id, &auth.user.id)? {
        relationship = "incoming".into();
        request_id = Some(id);
    } else if let Some(id) = state.db.pending_request_id(&auth.user.id, &target.id)? {
        relationship = "outgoing".into();
        request_id = Some(id);
    }
    Ok(Json(UserLookupDto {
        user: social_user(&target, &online),
        relationship,
        request_id,
        conversation_id,
    }))
}

#[derive(Deserialize)]
pub struct SendRequest {
    #[serde(default)]
    username: String,
}

pub async fn send_request(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<SendRequest>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    let username = clean_username(&req.username).ok_or_else(|| ApiError::bad_request("enter a valid username"))?;
    if !state
        .rate
        .check(&format!("friend_req:{}", auth.user.id), 20, Duration::from_secs(60))
    {
        return Err(ApiError::too_many("too many friend requests, slow down"));
    }
    let target = state
        .db
        .user_by_username(&username)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_banned() || target.is_kicked() {
        return Err(ApiError::not_found("user not found"));
    }
    let outcome = state
        .db
        .send_friend_request(&auth.user.id, &target.id)
        .map_err(map_social_error)?;
    match outcome {
        crate::server::db::SendRequestOutcome::Created(row) => {
            // `Created` carries the recipient as seen by the sender.
            if row.user.id == target.id {
                push_social(&state, &[&auth.user.id, &target.id]);
            }
        }
        crate::server::db::SendRequestOutcome::Existing(_) => {
            push_friends(&state, &auth.user.id);
        }
        crate::server::db::SendRequestOutcome::AutoAccepted { .. } => {
            push_social(&state, &[&auth.user.id, &target.id]);
        }
    }
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

pub async fn accept_request(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    let peer = state
        .db
        .accept_friend_request(id, &auth.user.id)
        .map_err(map_social_error)?;
    push_social(&state, &[&auth.user.id, &peer]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

pub async fn decline_request(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    let peer = state
        .db
        .decline_friend_request(id, &auth.user.id)
        .map_err(map_social_error)?;
    push_social(&state, &[&auth.user.id, &peer]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

pub async fn cancel_request(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    let peer = state
        .db
        .cancel_friend_request(id, &auth.user.id)
        .map_err(map_social_error)?;
    push_social(&state, &[&auth.user.id, &peer]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

pub async fn remove_friend(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    if user_id == auth.user.id {
        return Err(ApiError::bad_request("invalid user"));
    }
    state.db.remove_friendship(&auth.user.id, &user_id)?;
    push_social(&state, &[&auth.user.id, &user_id]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

#[derive(Deserialize)]
pub struct BlockRequest {
    user_id: String,
}

pub async fn block_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<BlockRequest>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    state
        .db
        .block_user(&auth.user.id, &req.user_id)
        .map_err(map_social_error)?;
    push_social(&state, &[&auth.user.id, &req.user_id]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

pub async fn unblock_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
) -> Result<Json<FriendsSnapshotDto>, ApiError> {
    state.db.unblock_user(&auth.user.id, &user_id)?;
    push_social(&state, &[&auth.user.id, &user_id]);
    Ok(Json(friends_snapshot(&state, &auth.user.id)?))
}

// ----------------------------------------------------------------------- DMs

pub async fn list_dms(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<DmConversationDto>>, ApiError> {
    Ok(Json(dm_conversations(&state, &auth.user.id)))
}

#[derive(Deserialize)]
pub struct OpenDmRequest {
    user_id: String,
}

pub async fn open_dm(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<OpenDmRequest>,
) -> Result<Json<DmConversationDto>, ApiError> {
    let conv = state
        .db
        .create_or_get_dm(&auth.user.id, &req.user_id)
        .map_err(map_social_error)?;
    let online = state.online_ids();
    let dto = dm_conversation_dto(&state, &auth.user.id, &conv, &online)?
        .ok_or_else(|| ApiError::internal("conversation unavailable"))?;
    push_dms(&state, &auth.user.id);
    push_dms(&state, &req.user_id);
    Ok(Json(dto))
}

#[derive(Deserialize)]
pub struct DmMessagesQuery {
    #[serde(default)]
    before_id: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

pub async fn dm_messages(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<DmMessagesQuery>,
) -> Result<Json<Vec<DmMessageDto>>, ApiError> {
    let Some(conv) = state.db.dm_conversation(&id)? else {
        return Err(ApiError::not_found("conversation not found"));
    };
    if !conv.has_participant(&auth.user.id) {
        return Err(ApiError::not_found("conversation not found"));
    }
    let limit = q.limit.unwrap_or(50).clamp(1, 100);
    Ok(Json(state.db.list_dm_messages(&id, q.before_id, limit)?))
}

#[derive(Deserialize)]
pub struct SendDmRequest {
    content: String,
    client_id: String,
    #[serde(default)]
    attachment_ids: Vec<String>,
}

pub async fn send_dm_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<SendDmRequest>,
) -> Result<Json<DmMessageDto>, ApiError> {
    if !state
        .rate
        .check(&format!("dm:{}", auth.user.id), 30, Duration::from_secs(10))
    {
        return Err(ApiError::too_many("you are sending messages too quickly"));
    }
    let (msg, created) = state
        .db
        .create_dm_message(&id, &auth.user.id, &req.content, &req.client_id, &req.attachment_ids)
        .map_err(map_message_error)?;
    if created {
        broadcast_dm_message(&state, &id, &msg);
    }
    Ok(Json(msg))
}

#[derive(Deserialize)]
pub struct DmReadRequest {
    #[serde(default)]
    message_id: Option<i64>,
}

pub async fn mark_dm_read(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<DmReadRequest>,
) -> Result<Json<DmConversationDto>, ApiError> {
    state
        .db
        .mark_dm_read(&auth.user.id, &id, req.message_id)
        .map_err(map_social_error)?;
    let conv = state
        .db
        .dm_conversation(&id)?
        .ok_or_else(|| ApiError::not_found("conversation not found"))?;
    let online = state.online_ids();
    let dto = dm_conversation_dto(&state, &auth.user.id, &conv, &online)?
        .ok_or_else(|| ApiError::not_found("conversation not found"))?;
    state.send_to_user(
        &auth.user.id,
        &json!({ "type": "dm.conversation", "conversation": dto }),
    );
    Ok(Json(dto))
}
