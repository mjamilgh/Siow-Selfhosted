use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use tower_http::cors::{Any, CorsLayer};

use super::auth::{hash_password, verify_password, AuthUser, ClientIp};
use super::db::{session_expiry, MessageError, RegisterError, UnbanOutcome};
use super::error::ApiError;
use super::files;
use super::models::*;
use super::permissions::{self, Access};
use super::util::*;
use super::ws;
use super::AppState;

pub fn router(state: Arc<AppState>) -> Router {
    let profile_image_limit = (state.options.profile.max_bytes() as usize).saturating_add(64 * 1024);
    Router::new()
        .route("/api/health", get(health))
        .route("/api/auth/login", post(login))
        .route("/api/auth/register", post(register))
        .route("/api/auth/logout", post(logout))
        .route("/api/me", get(me))
        .route("/api/server", get(server_info))
        .route("/api/server/member-limit", patch(set_member_limit))
        .route("/api/channels", get(channels).post(create_channel))
        .route(
            "/api/channels/{id}",
            patch(update_channel).delete(delete_channel),
        )
        .route(
            "/api/channels/{id}/messages",
            get(messages).post(send_message),
        )
        .route(
            "/api/channels/{id}/music",
            get(get_channel_music).post(post_channel_music),
        )
        .route("/api/channels/{id}/pins", get(pinned_messages))
        .route("/api/channels/{id}/read", post(mark_read))
        .route(
            "/api/channels/{id}/permissions",
            get(channel_permissions_matrix).put(set_channel_permissions),
        )
        .route("/api/messages/{id}", patch(edit_message).delete(delete_message))
        .route(
            "/api/messages/{id}/reactions",
            post(toggle_reaction),
        )
        .route(
            "/api/messages/{id}/reactions/{emoji}",
            delete(remove_reaction),
        )
        .route("/api/messages/{id}/pin", post(set_pin))
        .route("/api/search", get(search))
        .route("/api/unread", get(unread))
        .route("/api/inbox", get(inbox))
        .route(
            "/api/uploads",
            post(files::upload).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/files/{id}", get(files::download))
        .route(
            "/api/emojis",
            get(super::emoji::list_emojis)
                .post(super::emoji::upload_emoji)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/emojis/{id}",
            patch(super::emoji::update_emoji).delete(super::emoji::delete_emoji),
        )
        .route("/api/emoji-files/{id}", get(super::emoji::download_emoji))
        .route("/api/gifs/search", get(super::gif::search_gifs))
        .route("/api/gifs/ingest", post(super::gif::ingest_gif))
        .route("/api/users", get(users))
        .route(
            "/api/users/{id}/profile",
            get(super::profile::get_public_profile),
        )
        .route(
            "/api/profile",
            get(super::profile::get_own_profile).patch(super::profile::update_own_profile),
        )
        .route(
            "/api/profile/avatar",
            post(super::profile::upload_avatar)
                .delete(super::profile::delete_avatar)
                .layer(DefaultBodyLimit::max(profile_image_limit)),
        )
        .route(
            "/api/profile/banner",
            post(super::profile::upload_banner)
                .delete(super::profile::delete_banner)
                .layer(DefaultBodyLimit::max(profile_image_limit)),
        )
        .route(
            "/api/profile-images/{user_id}/{kind}",
            get(super::profile::download_profile_image),
        )
        .route(
            "/api/badges",
            get(super::profile::list_badges).post(super::profile::create_badge),
        )
        .route(
            "/api/badges/{id}",
            patch(super::profile::update_badge).delete(super::profile::delete_badge),
        )
        .route(
            "/api/users/{id}/badges/{badge_id}",
            put(super::profile::assign_badge).delete(super::profile::unassign_badge),
        )
        .route("/api/users/{id}/role", patch(set_user_role))
        .route("/api/users/{id}/kick", post(kick_user))
        .route("/api/users/{id}/ban", post(ban_user))
        .route("/api/users/{id}/unban", post(unban_user))
        .route("/api/roles", get(list_roles).post(create_role))
        .route("/api/roles/{id}", patch(update_role).delete(delete_role))
        .route("/api/moderation", get(list_moderation))
        .route("/api/sessions", get(list_sessions))
        .route("/api/sessions/{id}", delete(revoke_session))
        .route("/api/storage", get(storage_report))
        .route("/api/storage/files/{id}", delete(delete_storage_file))
        .route("/api/storage/orphans", delete(cleanup_orphans))
        .route("/api/invites", get(list_invites).post(create_invite))
        .route("/api/invites/{code}", delete(revoke_invite))
        // Friends, blocking and private conversations.
        .route("/api/friends", get(super::social::get_friends))
        .route("/api/friends/requests", post(super::social::send_request))
        .route(
            "/api/friends/requests/{id}/accept",
            post(super::social::accept_request),
        )
        .route(
            "/api/friends/requests/{id}/decline",
            post(super::social::decline_request),
        )
        .route(
            "/api/friends/requests/{id}",
            delete(super::social::cancel_request),
        )
        .route("/api/friends/{id}", delete(super::social::remove_friend))
        .route("/api/blocks", post(super::social::block_user))
        .route("/api/blocks/{id}", delete(super::social::unblock_user))
        .route("/api/users/lookup", get(super::social::lookup_user))
        .route(
            "/api/dms",
            get(super::social::list_dms).post(super::social::open_dm),
        )
        .route(
            "/api/dms/{id}/messages",
            get(super::social::dm_messages).post(super::social::send_dm_message),
        )
        .route("/api/dms/{id}/read", post(super::social::mark_dm_read))
        .route("/ws", get(ws::ws_handler))
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(state.clone(), security_headers))
        .layer(
            // Authentication is Bearer-token based (never cookies), so a
            // wildcard origin is safe for the desktop webview/dev browser and
            // no ambient credentials are ever sent. Methods/headers stay
            // restricted to what the real client uses.
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                    Method::OPTIONS,
                ])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::ACCEPT,
                    header::RANGE,
                ])
                .expose_headers([
                    header::CONTENT_DISPOSITION,
                    header::CONTENT_LENGTH,
                    header::CONTENT_RANGE,
                    header::ACCEPT_RANGES,
                    header::RETRY_AFTER,
                ]),
        )
        .with_state(state)
}

async fn security_headers(
    State(state): State<Arc<AppState>>,
    req: axum::extract::Request,
    next: Next,
) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(self), geolocation=(), payment=(), usb=()"),
    );
    // Handlers serving user-uploaded files set a stricter sandboxed CSP; keep
    // that one and apply the API default everywhere else.
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        ));
    headers.insert(
        header::HeaderName::from_static("x-permitted-cross-domain-policies"),
        HeaderValue::from_static("none"),
    );
    // API responses contain sessions, messages and private attachments. Never
    // let browsers/proxies cache them.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::HeaderName::from_static("pragma"),
        HeaderValue::from_static("no-cache"),
    );
    if state.options.tls_cert.is_some() {
        headers.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000"),
        );
    }
    res
}

// ----------------------------------------------------------------- helpers

fn access_of(state: &AppState, user: &UserRow) -> Result<Access, ApiError> {
    permissions::access_for(&state.db, user).map_err(ApiError::from)
}

fn require_global(state: &AppState, user: &UserRow, permission: &str) -> Result<(), ApiError> {
    let access = access_of(state, user)?;
    if access.has_global(permission) {
        Ok(())
    } else {
        Err(ApiError::forbidden(format!(
            "you do not have permission to do that ({permission})"
        )))
    }
}

fn require_channel(
    state: &AppState,
    user: &UserRow,
    channel_id: &str,
    permission: &str,
) -> Result<(), ApiError> {
    let channel = state.db.channel_by_id(channel_id)?;
    if channel.is_none() {
        return Err(ApiError::not_found("channel not found"));
    }
    if permissions::channel_allowed(&state.db, user, channel_id, permission)? {
        Ok(())
    } else {
        Err(ApiError::forbidden(format!(
            "you do not have permission to do that in this channel ({permission})"
        )))
    }
}

fn user_rank(state: &AppState, user: &UserRow) -> Result<i64, ApiError> {
    Ok(access_of(state, user)?.rank())
}

fn map_message_error(e: MessageError) -> ApiError {
    match e {
        MessageError::Invalid(m) => ApiError::bad_request(m),
        MessageError::Forbidden(m) => ApiError::forbidden(m),
        MessageError::NotFound => ApiError::not_found("message not found"),
        MessageError::Db(e) => ApiError::from(e),
    }
}

fn valid_color(color: &str) -> bool {
    let c = color.trim();
    (c.len() == 7 || c.len() == 4)
        && c.starts_with('#')
        && c[1..].chars().all(|ch| ch.is_ascii_hexdigit())
}

fn clean_color(color: Option<&str>, fallback: &str) -> String {
    match color {
        Some(c) if valid_color(c) => c.trim().to_ascii_lowercase(),
        _ => fallback.to_string(),
    }
}

fn public_info(state: &AppState) -> Result<ServerPublicInfo, ApiError> {
    state.public_info().map_err(ApiError::from)
}

// ------------------------------------------------------------------- auth

async fn health(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let user_count = state.db.count_users().unwrap_or(0);
    Json(json!({
        "ok": true,
        "name": state.options.server_name,
        "version": APP_VERSION,
        "users": user_count,
        "max_users": state.max_users(),
        "secure": state.options.tls_cert.is_some(),
    }))
}

#[derive(Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
    #[serde(default)]
    client: Option<ClientInfo>,
}

async fn login(
    State(state): State<Arc<AppState>>,
    ClientIp(ip): ClientIp,
    Json(req): Json<LoginRequest>,
) -> Result<Json<LoginResponse>, ApiError> {
    if !state
        .rate
        .check(&format!("login:{ip}"), 10, Duration::from_secs(60))
    {
        return Err(ApiError::too_many(
            "too many login attempts. Please wait a minute and try again.",
        ));
    }
    let username = req.username.trim();
    if username.is_empty() || req.password.is_empty() {
        return Err(ApiError::bad_request("username and password are required"));
    }
    let user = state
        .db
        .user_by_username(username)?
        .ok_or_else(|| ApiError::unauthorized("invalid username or password"))?;
    if !verify_password(user.password_hash.clone(), req.password).await {
        return Err(ApiError::unauthorized("invalid username or password"));
    }
    if user.is_banned() {
        let reason = user
            .ban_reason
            .as_deref()
            .filter(|r| !r.trim().is_empty())
            .map(|r| format!(" (reason: {r})"))
            .unwrap_or_default();
        return Err(ApiError::forbidden(format!(
            "this account has been banned from the server{reason}"
        )));
    }
    if user.is_kicked() {
        return Err(ApiError::forbidden(
            "this account was removed from the server. Ask the owner for an invitation to rejoin.",
        ));
    }
    let token = random_token();
    state.db.create_session_with_meta(
        &user.id,
        &token_hash(&token),
        session_expiry(),
        req.client.as_ref(),
    )?;
    Ok(Json(LoginResponse {
        token,
        user: state.user_dto_self(&user, state.is_online(&user.id)),
        server: public_info(&state)?,
    }))
}

#[derive(Deserialize)]
struct RegisterRequest {
    invite_code: String,
    username: String,
    display_name: String,
    password: String,
    #[serde(default)]
    client: Option<ClientInfo>,
}

async fn register(
    State(state): State<Arc<AppState>>,
    ClientIp(ip): ClientIp,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<LoginResponse>, ApiError> {
    if !state
        .rate
        .check(&format!("register:{ip}"), 8, Duration::from_secs(60))
    {
        return Err(ApiError::too_many(
            "too many registration attempts. Please wait a minute and try again.",
        ));
    }
    let username = req.username.trim().to_string();
    let display_name = req.display_name.trim().to_string();
    validate_username(&username).map_err(ApiError::bad_request)?;
    validate_display_name(&display_name).map_err(ApiError::bad_request)?;
    validate_password(&req.password).map_err(ApiError::bad_request)?;
    if req.invite_code.trim().is_empty() {
        return Err(ApiError::bad_request("invitation code is required"));
    }
    let hash = hash_password(req.password)
        .await
        .map_err(|_| ApiError::internal("could not secure password"))?;
    let user = state
        .db
        .register_with_invite(
            &req.invite_code,
            &username,
            &display_name,
            &hash,
            state.max_users(),
        )
        .map_err(|e| match e {
            RegisterError::InvalidInvite => {
                ApiError::forbidden("invalid or already used invitation code")
            }
            RegisterError::Full => ApiError::forbidden("this server is full"),
            RegisterError::UsernameTaken => ApiError::bad_request("username is already taken"),
            RegisterError::Banned => ApiError::forbidden("this account is banned from the server"),
            RegisterError::Db(e) => ApiError::from(e),
        })?;
    let token = random_token();
    state.db.create_session_with_meta(
        &user.id,
        &token_hash(&token),
        session_expiry(),
        req.client.as_ref(),
    )?;
    // Let already-connected clients see the new member (and the updated member count) right away.
    let _ = state.db.log_moderation(
        "member.join",
        &user.id,
        Some(&user.id),
        Some(&user.display_name),
        None,
        None,
    );
    state.broadcast_presence();
    state.broadcast_channels_to_all();
    state.broadcast_server_updated();
    Ok(Json(LoginResponse {
        token,
        user: state.user_dto(&user, false),
        server: public_info(&state)?,
    }))
}

async fn logout(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    state.db.delete_session(&token_hash(&auth.token))?;
    Ok(Json(json!({ "ok": true })))
}

async fn me(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = access_of(&state, &auth.user)?;
    let me = state.user_dto_self(&auth.user, state.is_online(&auth.user.id));
    Ok(Json(json!({
        "user": me,
        "server": public_info(&state)?,
        "permissions": {
            "global": access.global_permissions(),
            "channel_defaults": access.channel_default_permissions(),
        },
    })))
}

async fn server_info(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<Json<ServerPublicInfo>, ApiError> {
    Ok(Json(public_info(&state)?))
}

#[derive(Deserialize)]
struct MemberLimitRequest {
    max_users: usize,
}

/// Owner-only: update the persisted membership limit. Existing members are
/// never removed when the limit is lowered.
async fn set_member_limit(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<MemberLimitRequest>,
) -> Result<Json<ServerPublicInfo>, ApiError> {
    if !auth.user.is_owner {
        return Err(ApiError::forbidden("owner only"));
    }
    let info = state
        .set_max_users(req.max_users)
        .map_err(ApiError::bad_request)?;
    let _ = state.db.log_moderation(
        "server.member_limit",
        &auth.user.id,
        None,
        None,
        None,
        Some(&format!("max_users={}", req.max_users)),
    );
    Ok(Json(info))
}

// --------------------------------------------------------------- channels

async fn channels(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<ChannelDto>>, ApiError> {
    Ok(Json(state.channels_for_user(&auth.user)?))
}

#[derive(Deserialize)]
struct CreateChannelRequest {
    name: String,
    kind: String,
    #[serde(default)]
    topic: Option<String>,
}

fn normalize_channel_name(raw: &str) -> Result<String, ApiError> {
    let slug: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_whitespace() { '-' } else { c })
        .collect();
    if slug.is_empty() || slug.chars().count() > 40 {
        return Err(ApiError::bad_request("channel name must be 1-40 characters"));
    }
    if !slug
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ApiError::bad_request(
            "channel name may only contain letters, digits, dash and underscore",
        ));
    }
    Ok(slug)
}

fn clean_topic(topic: Option<&str>) -> Result<Option<String>, ApiError> {
    match topic {
        None => Ok(None),
        Some(t) => {
            let t = t.trim();
            if t.chars().count() > 240 {
                return Err(ApiError::bad_request("channel topic is too long (max 240 characters)"));
            }
            if t.is_empty() {
                Ok(None)
            } else {
                Ok(Some(t.to_string()))
            }
        }
    }
}

async fn create_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<CreateChannelRequest>,
) -> Result<Json<ChannelDto>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_CHANNELS)?;
    let name = normalize_channel_name(&req.name)?;
    let kind = req.kind.trim();
    if kind != "text" && kind != "voice" {
        return Err(ApiError::bad_request("channel kind must be 'text' or 'voice'"));
    }
    let topic = clean_topic(req.topic.as_deref())?;
    let mut channel = state.db.create_channel(&name, kind, topic.as_deref())?;
    let _ = state.db.log_moderation(
        "channel.create",
        &auth.user.id,
        None,
        Some(&channel.name),
        None,
        Some(&format!("kind={kind} id={}", channel.id)),
    );
    state.broadcast_channels_to_all();
    let map = permissions::channel_permission_map(&state.db, &auth.user, &channel.id)?;
    channel.permissions = Some(ChannelPermissionsDto::from_map(&map));
    Ok(Json(channel))
}

#[derive(Deserialize)]
struct UpdateChannelRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    topic: Option<String>,
    #[serde(default)]
    position: Option<i64>,
}

async fn update_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateChannelRequest>,
) -> Result<Json<ChannelDto>, ApiError> {
    if !permissions::can_manage_channel(&state.db, &auth.user, &id)? {
        return Err(ApiError::forbidden(
            "you do not have permission to manage this channel",
        ));
    }
    let name = match req.name.as_deref() {
        Some(n) => Some(normalize_channel_name(n)?),
        None => None,
    };
    let topic = clean_topic(req.topic.as_deref())?;
    let topic_arg = if req.topic.is_some() {
        Some(topic.as_deref())
    } else {
        None
    };
    if req.position.is_some() {
        if let Some(pos) = req.position {
            if !(0..=10_000).contains(&pos) {
                return Err(ApiError::bad_request("invalid channel position"));
            }
        }
    }
    let changed = state
        .db
        .update_channel(&id, name.as_deref(), topic_arg, req.position)?;
    if !changed {
        return Err(ApiError::not_found("channel not found"));
    }
    let mut channel = state
        .db
        .channel_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("channel not found"))?;
    let _ = state.db.log_moderation(
        "channel.update",
        &auth.user.id,
        None,
        Some(&channel.name),
        None,
        Some(&format!("id={id}")),
    );
    state.broadcast_channels_to_all();
    let map = permissions::channel_permission_map(&state.db, &auth.user, &id)?;
    channel.permissions = Some(ChannelPermissionsDto::from_map(&map));
    Ok(Json(channel))
}

async fn delete_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !permissions::can_manage_channel(&state.db, &auth.user, &id)? {
        return Err(ApiError::forbidden(
            "you do not have permission to manage this channel",
        ));
    }
    let channel = state
        .db
        .channel_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("channel not found"))?;
    if channel.kind == "text" {
        let remaining = state
            .db
            .list_channels()?
            .into_iter()
            .filter(|c| c.kind == "text" && c.id != id)
            .count();
        if remaining == 0 {
            return Err(ApiError::bad_request("at least one text channel must remain"));
        }
    }
    if !state.db.soft_delete_channel(&id)? {
        return Err(ApiError::not_found("channel not found"));
    }
    let _ = state.db.log_moderation(
        "channel.delete",
        &auth.user.id,
        None,
        Some(&channel.name),
        None,
        Some(&format!("id={id}")),
    );
    state.music.on_channel_deleted(&id);
    state.broadcast_channels_to_all();
    state.broadcast_to_channel_viewers(
        &id,
        &json!({ "type": "channel.deleted", "channel_id": id }),
    );
    Ok(Json(json!({ "ok": true })))
}

// ------------------------------------------------------------------- music
// REST mirror of the WebSocket `music.*` actions. All validation happens in
// the shared server-side dispatcher.

fn map_music_error(e: super::music::MusicActionError) -> ApiError {
    match e.kind {
        "forbidden" => ApiError::forbidden(e.message),
        "not_found" => ApiError::not_found(e.message),
        "invalid" => ApiError::bad_request(e.message),
        "conflict" | "limit" => ApiError::new(StatusCode::CONFLICT, e.message),
        _ => ApiError::internal(e.message),
    }
}

async fn get_channel_music(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let snapshot = super::music::query_state(&state, &auth.user, &channel_id)
        .map_err(map_music_error)?;
    Ok(Json(json!({ "state": snapshot })))
}

async fn post_channel_music(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let normalized = match action {
        "play" | "next" | "queue_add" | "pause" | "resume" | "skip" | "stop" | "clear"
        | "remove" | "volume" | "shuffle" | "repeat" | "join" | "leave" => {
            format!("music.{action}")
        }
        _ => return Err(ApiError::bad_request("unknown music action")),
    };
    let mut params = super::music::MusicActionParams::from_value(&body);
    params.channel_id = channel_id.clone();
    super::music::perform_action(&state, &auth.user, &normalized, params)
        .map_err(map_music_error)?;
    let snapshot = state.music.current_state(&channel_id);
    Ok(Json(json!({ "state": snapshot })))
}

async fn channel_permissions_matrix(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ChannelPermissionMatrixDto>, ApiError> {
    if !permissions::can_manage_channel(&state.db, &auth.user, &id)? {
        return Err(ApiError::forbidden(
            "you do not have permission to manage this channel",
        ));
    }
    Ok(Json(build_permission_matrix(&state, &auth.user, &id)?))
}

fn build_permission_matrix(
    state: &AppState,
    actor: &UserRow,
    channel_id: &str,
) -> Result<ChannelPermissionMatrixDto, ApiError> {
    let mut channel = state
        .db
        .channel_by_id(channel_id)?
        .ok_or_else(|| ApiError::not_found("channel not found"))?;
    let map = permissions::channel_permission_map(&state.db, actor, channel_id)?;
    channel.permissions = Some(ChannelPermissionsDto::from_map(&map));
    let overrides = state.db.channel_permission_overrides(channel_id)?;
    let override_map: HashMap<(String, String, String), Option<bool>> = overrides
        .into_iter()
        .map(|o| ((o.target_type, o.target_id, o.permission), o.allow))
        .collect();
    let mut entries = Vec::new();
    for role in state.db.list_roles()? {
        if role.id == permissions::OWNER_ROLE {
            continue;
        }
        for permission in permissions::ALL_CHANNEL_PERMISSIONS {
            let allow = override_map
                .get(&(
                    "role".to_string(),
                    role.id.clone(),
                    permission.to_string(),
                ))
                .copied()
                .flatten();
            entries.push(ChannelPermissionEntryDto {
                target_type: "role".into(),
                target_id: role.id.clone(),
                target_name: role.name.clone(),
                permission: permission.to_string(),
                allow,
            });
        }
    }
    for user in state.db.list_active_users()? {
        if user.is_owner {
            continue;
        }
        for permission in permissions::ALL_CHANNEL_PERMISSIONS {
            let allow = override_map
                .get(&(
                    "user".to_string(),
                    user.id.clone(),
                    permission.to_string(),
                ))
                .copied()
                .flatten();
            entries.push(ChannelPermissionEntryDto {
                target_type: "user".into(),
                target_id: user.id.clone(),
                target_name: user.display_name.clone(),
                permission: permission.to_string(),
                allow,
            });
        }
    }
    Ok(ChannelPermissionMatrixDto {
        channel,
        permissions: permissions::ALL_CHANNEL_PERMISSIONS
            .iter()
            .map(|p| p.to_string())
            .collect(),
        entries,
    })
}

#[derive(Deserialize)]
struct ChannelPermissionEntryInput {
    target_type: String,
    target_id: String,
    permission: String,
    allow: Option<bool>,
}

#[derive(Deserialize)]
struct SetChannelPermissionsRequest {
    entries: Vec<ChannelPermissionEntryInput>,
}

async fn set_channel_permissions(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<SetChannelPermissionsRequest>,
) -> Result<Json<ChannelPermissionMatrixDto>, ApiError> {
    if !permissions::can_manage_channel(&state.db, &auth.user, &id)? {
        return Err(ApiError::forbidden(
            "you do not have permission to manage this channel",
        ));
    }
    let actor_access = access_of(&state, &auth.user)?;
    let actor_rank = actor_access.rank();
    if req.entries.len() > 500 {
        return Err(ApiError::bad_request("too many permission entries"));
    }
    let mut entries: Vec<(String, String, String, Option<bool>)> = Vec::new();
    for e in &req.entries {
        if e.target_type != "role" && e.target_type != "user" {
            return Err(ApiError::bad_request("invalid permission target type"));
        }
        if !permissions::ALL_CHANNEL_PERMISSIONS.contains(&e.permission.as_str()) {
            return Err(ApiError::bad_request(format!(
                "unknown channel permission: {}",
                e.permission
            )));
        }
        if e.target_type == "role" {
            if e.target_id == permissions::OWNER_ROLE {
                return Err(ApiError::forbidden("the owner role cannot be overridden"));
            }
            let role = state
                .db
                .role_by_id(&e.target_id)?
                .ok_or_else(|| ApiError::bad_request("role not found"))?;
            if !actor_access.is_owner && role.rank >= actor_rank {
                return Err(ApiError::forbidden(
                    "you cannot change permissions for a role at or above your own rank",
                ));
            }
        } else {
            let target = state
                .db
                .user_by_id(&e.target_id)?
                .ok_or_else(|| ApiError::bad_request("user not found"))?;
            if target.is_owner {
                return Err(ApiError::forbidden("the owner's permissions cannot be overridden"));
            }
            if !actor_access.is_owner && user_rank(&state, &target)? >= actor_rank {
                return Err(ApiError::forbidden(
                    "you cannot change permissions for a user at or above your own rank",
                ));
            }
        }
        if !actor_access.is_owner
            && !actor_access.has_global(permissions::GLOBAL_MANAGE_CHANNELS)
            && !permissions::channel_allowed(&state.db, &auth.user, &id, &e.permission)?
        {
            return Err(ApiError::forbidden(
                "you cannot grant or deny a permission you do not have",
            ));
        }
        entries.push((e.target_type.clone(), e.target_id.clone(), e.permission.clone(), e.allow));
    }
    state.db.set_channel_permissions(&id, &entries)?;
    let _ = state.db.log_moderation(
        "channel.permissions",
        &auth.user.id,
        None,
        None,
        None,
        Some(&format!("channel={id} entries={}", entries.len())),
    );
    state.broadcast_channels_to_all();
    Ok(Json(build_permission_matrix(&state, &auth.user, &id)?))
}

// --------------------------------------------------------------- messages

#[derive(Deserialize)]
struct MessageQuery {
    before_id: Option<i64>,
    after_id: Option<i64>,
    around_id: Option<i64>,
    limit: Option<usize>,
}

async fn messages(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Query(q): Query<MessageQuery>,
) -> Result<Json<Vec<MessageDto>>, ApiError> {
    if [q.before_id.is_some(), q.after_id.is_some(), q.around_id.is_some()]
        .iter()
        .filter(|b| **b)
        .count()
        > 1
    {
        return Err(ApiError::bad_request(
            "before_id, after_id and around_id cannot be combined",
        ));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_VIEW)?;
    let limit = q.limit.unwrap_or(50);
    let list = if let Some(around) = q.around_id {
        state.db.list_messages_around(&channel_id, around, limit)?
    } else {
        state.db.list_messages(&channel_id, q.before_id, q.after_id, limit)?
    };
    Ok(Json(list))
}

#[derive(Deserialize)]
struct SendMessageRequest {
    content: String,
    client_id: String,
    #[serde(default)]
    attachment_ids: Vec<String>,
    #[serde(default)]
    reply_to_id: Option<i64>,
}

async fn send_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(req): Json<SendMessageRequest>,
) -> Result<Json<MessageDto>, ApiError> {
    let channel = state.db.channel_by_id(&channel_id)?;
    match channel {
        Some(c) if c.kind == "text" => {}
        _ => return Err(ApiError::bad_request("channel not found")),
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_SEND)?;
    if !state
        .rate
        .check(&format!("message:{}", auth.user.id), 30, Duration::from_secs(10))
    {
        return Err(ApiError::too_many("you are sending messages too quickly"));
    }
    match state.db.create_message(
        &channel_id,
        &auth.user.id,
        &req.content,
        &req.client_id,
        &req.attachment_ids,
        req.reply_to_id,
    ) {
        Ok((msg, created)) => {
            if created {
                let evt = json!({ "type": "message.new", "message": msg });
                state.broadcast_to_channel_viewers(&channel_id, &evt);
                state.broadcast_unread_to_viewers(&channel_id, Some(msg.id), Some(&msg));
            }
            Ok(Json(msg))
        }
        Err(e) => Err(map_message_error(e)),
    }
}

#[derive(Deserialize)]
struct EditMessageRequest {
    content: String,
}

async fn edit_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<EditMessageRequest>,
) -> Result<Json<MessageDto>, ApiError> {
    let (channel_id, author_id, deleted) = state
        .db
        .message_meta(id)?
        .ok_or_else(|| ApiError::not_found("message not found"))?;
    if deleted {
        return Err(ApiError::bad_request("message is deleted"));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_EDIT_OWN)?;
    if author_id != auth.user.id {
        return Err(ApiError::forbidden("you can only edit your own messages"));
    }
    let msg = state
        .db
        .edit_message(id, &auth.user.id, &req.content)
        .map_err(map_message_error)?;
    state.broadcast_to_channel_viewers(
        &channel_id,
        &json!({ "type": "message.edit", "message": msg }),
    );
    state.broadcast_unread_to_viewers(&channel_id, None, None);
    Ok(Json(msg))
}

async fn delete_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (channel_id, author_id, deleted) = state
        .db
        .message_meta(id)?
        .ok_or_else(|| ApiError::not_found("message not found"))?;
    if deleted {
        return Err(ApiError::not_found("message not found"));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_VIEW)?;
    let access = access_of(&state, &auth.user)?;
    let is_own = author_id == auth.user.id;
    let allow_own = is_own
        && (access.is_owner
            || access.has_global(permissions::GLOBAL_MANAGE_MESSAGES)
            || permissions::channel_allowed(&state.db, &auth.user, &channel_id, permissions::CH_DELETE_OWN)?);
    let allow_others = !is_own
        && (access.is_owner
            || access.has_global(permissions::GLOBAL_MANAGE_MESSAGES)
            || permissions::channel_allowed(&state.db, &auth.user, &channel_id, permissions::CH_DELETE_OTHERS)?
            || permissions::channel_allowed(&state.db, &auth.user, &channel_id, permissions::CH_MANAGE_MESSAGES)?);
    if is_own && !allow_own {
        return Err(ApiError::forbidden(
            "you do not have permission to delete your messages in this channel",
        ));
    }
    if !is_own && !allow_others {
        return Err(ApiError::forbidden(
            "you do not have permission to delete other users' messages",
        ));
    }
    let (channel_id, changed) = state
        .db
        .delete_message(id, &auth.user.id, allow_own, allow_others)
        .map_err(map_message_error)?;
    if changed {
        let _ = state.db.log_moderation(
            "message.delete",
            &auth.user.id,
            Some(&author_id),
            None,
            None,
            Some(&format!("message={id} channel={channel_id}")),
        );
        state.broadcast_to_channel_viewers(
            &channel_id,
            &json!({
                "type": "message.delete",
                "message_id": id,
                "channel_id": channel_id,
                "deleted_by": auth.user.id,
            }),
        );
        state.broadcast_unread_to_viewers(&channel_id, None, None);
    }
    Ok(Json(json!({ "ok": true, "deleted": changed })))
}

#[derive(Deserialize)]
struct ReactionRequest {
    emoji: String,
}

async fn toggle_reaction(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<ReactionRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (channel_id, _author, deleted) = state
        .db
        .message_meta(id)?
        .ok_or_else(|| ApiError::not_found("message not found"))?;
    if deleted {
        return Err(ApiError::not_found("message not found"));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_REACT)?;
    let (channel_id, reactions) = state
        .db
        .toggle_reaction(id, &auth.user.id, &req.emoji)
        .map_err(map_message_error)?;
    state.broadcast_to_channel_viewers(
        &channel_id,
        &json!({
            "type": "message.reactions",
            "message_id": id,
            "channel_id": channel_id,
            "reactions": reactions,
        }),
    );
    Ok(Json(json!({ "reactions": reactions })))
}

async fn remove_reaction(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((id, emoji)): Path<(i64, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (channel_id, _author, deleted) = state
        .db
        .message_meta(id)?
        .ok_or_else(|| ApiError::not_found("message not found"))?;
    if deleted {
        return Err(ApiError::not_found("message not found"));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_REACT)?;
    let (channel_id, reactions) = state
        .db
        .remove_reaction(id, &auth.user.id, &emoji)
        .map_err(map_message_error)?;
    state.broadcast_to_channel_viewers(
        &channel_id,
        &json!({
            "type": "message.reactions",
            "message_id": id,
            "channel_id": channel_id,
            "reactions": reactions,
        }),
    );
    Ok(Json(json!({ "reactions": reactions })))
}

#[derive(Deserialize)]
struct PinRequest {
    pinned: bool,
}

async fn set_pin(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<PinRequest>,
) -> Result<Json<MessageDto>, ApiError> {
    let (channel_id, _author, deleted) = state
        .db
        .message_meta(id)?
        .ok_or_else(|| ApiError::not_found("message not found"))?;
    if deleted {
        return Err(ApiError::not_found("message not found"));
    }
    require_channel(&state, &auth.user, &channel_id, permissions::CH_VIEW)?;
    let access = access_of(&state, &auth.user)?;
    let can_pin = access.is_owner
        || access.has_global(permissions::GLOBAL_PIN_MESSAGES)
        || permissions::channel_allowed(&state.db, &auth.user, &channel_id, permissions::CH_PIN)?;
    if !can_pin {
        return Err(ApiError::forbidden(
            "you do not have permission to pin messages in this channel",
        ));
    }
    let msg = state
        .db
        .set_pin(id, &auth.user.id, req.pinned)
        .map_err(map_message_error)?;
    state.broadcast_to_channel_viewers(
        &channel_id,
        &json!({ "type": "message.pin", "message": msg }),
    );
    Ok(Json(msg))
}

async fn pinned_messages(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<Vec<MessageDto>>, ApiError> {
    require_channel(&state, &auth.user, &channel_id, permissions::CH_VIEW)?;
    Ok(Json(state.db.pinned_messages(&channel_id)?))
}

// ------------------------------------------------------- search & unread

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    channel_id: Option<String>,
    sender: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<usize>,
}

fn valid_date(s: &str) -> bool {
    s.len() == 10
        && s.chars().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == '-'
            } else {
                c.is_ascii_digit()
            }
        })
}

async fn search(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Vec<SearchHitDto>>, ApiError> {
    let query = q.q.trim();
    if query.is_empty() {
        return Ok(Json(Vec::new()));
    }
    if query.chars().count() > 200 {
        return Err(ApiError::bad_request("search query is too long"));
    }
    if let Some(channel_id) = q.channel_id.as_deref().filter(|c| !c.is_empty()) {
        require_channel(&state, &auth.user, channel_id, permissions::CH_VIEW)?;
    }
    if let Some(from) = &q.from {
        if !from.is_empty() && !valid_date(from) {
            return Err(ApiError::bad_request("from must be YYYY-MM-DD"));
        }
    }
    if let Some(to) = &q.to {
        if !to.is_empty() && !valid_date(to) {
            return Err(ApiError::bad_request("to must be YYYY-MM-DD"));
        }
    }
    let visible = permissions::visible_channel_ids(&state.db, &auth.user)?;
    let hits = state.db.search_messages(
        &visible,
        query,
        q.channel_id.as_deref().filter(|c| !c.is_empty()),
        q.sender.as_deref().filter(|s| !s.is_empty()),
        q.from.as_deref().filter(|s| !s.is_empty()),
        q.to.as_deref().filter(|s| !s.is_empty()),
        q.limit.unwrap_or(50),
    )?;
    Ok(Json(hits))
}

async fn unread(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<UnreadDto>>, ApiError> {
    let visible: HashSet<String> = permissions::visible_channel_ids(&state.db, &auth.user)?
        .into_iter()
        .collect();
    let list: Vec<UnreadDto> = state
        .db
        .unread_for_user(&auth.user.id)?
        .into_iter()
        .filter(|u| visible.contains(&u.channel_id))
        .collect();
    Ok(Json(list))
}

async fn inbox(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<InboxChannelDto>>, ApiError> {
    let visible: HashSet<String> = permissions::visible_channel_ids(&state.db, &auth.user)?
        .into_iter()
        .collect();
    let list: Vec<InboxChannelDto> = state
        .db
        .inbox(&auth.user.id)?
        .into_iter()
        .filter(|u| visible.contains(&u.channel_id))
        .collect();
    Ok(Json(list))
}

#[derive(Deserialize)]
struct MarkReadRequest {
    #[serde(default)]
    message_id: Option<i64>,
}

async fn mark_read(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(req): Json<MarkReadRequest>,
) -> Result<Json<UnreadDto>, ApiError> {
    require_channel(&state, &auth.user, &channel_id, permissions::CH_VIEW)?;
    let target = req
        .message_id
        .unwrap_or_else(|| state.db.latest_message_id(&channel_id).unwrap_or(0));
    let unread = state.db.mark_read(&auth.user.id, &channel_id, target)?;
    state.send_to_user(
        &auth.user.id,
        &json!({ "type": "read.state", "unread": unread }),
    );
    Ok(Json(unread))
}

// --------------------------------------------------------------- users

async fn users(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<Json<Vec<UserDto>>, ApiError> {
    Ok(Json(state.users_with_presence()?))
}

// --------------------------------------------------------------- roles

async fn list_roles(
    State(state): State<Arc<AppState>>,
    _auth: AuthUser,
) -> Result<Json<Vec<RoleDto>>, ApiError> {
    let roles = state.db.list_roles()?;
    Ok(Json(roles.iter().map(|r| r.dto()).collect()))
}

#[derive(Deserialize)]
struct RoleRequest {
    name: String,
    #[serde(default)]
    color: Option<String>,
    rank: i64,
    #[serde(default)]
    global_permissions: Vec<String>,
    #[serde(default)]
    channel_permissions: Vec<String>,
}

fn clean_permission_list(list: &[String], allowed: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = list
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| allowed.contains(&s.as_str()))
        .collect();
    out.sort();
    out.dedup();
    out
}

fn validate_role_name(name: &str) -> Result<String, ApiError> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 32 {
        return Err(ApiError::bad_request("role name must be 1-32 characters"));
    }
    if n.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request("role name contains invalid characters"));
    }
    Ok(n.to_string())
}

fn check_role_definition(
    access: &Access,
    req: &RoleRequest,
    global: &[String],
    channel: &[String],
) -> Result<(), ApiError> {
    // Unknown permissions are rejected rather than silently filtered, so a
    // caller never believes a permission was granted when it was not.
    if req.global_permissions.iter().any(|p| !permissions::ALL_GLOBAL_PERMISSIONS.contains(&p.as_str())) {
        return Err(ApiError::bad_request("unknown global permission"));
    }
    if req.channel_permissions.iter().any(|p| !permissions::ALL_CHANNEL_PERMISSIONS.contains(&p.as_str())) {
        return Err(ApiError::bad_request("unknown channel permission"));
    }
    let _ = global;
    let _ = channel;
    permissions::validate_role_definition(access, req.rank, &req.global_permissions, &req.channel_permissions)
        .map_err(|m| ApiError::forbidden(m))
}

async fn create_role(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<RoleRequest>,
) -> Result<Json<RoleDto>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_ROLES)?;
    let access = access_of(&state, &auth.user)?;
    let name = validate_role_name(&req.name)?;
    let global = clean_permission_list(&req.global_permissions, permissions::ALL_GLOBAL_PERMISSIONS);
    let channel = clean_permission_list(&req.channel_permissions, permissions::ALL_CHANNEL_PERMISSIONS);
    check_role_definition(&access, &req, &global, &channel)?;
    let color = clean_color(req.color.as_deref(), "#99aab5");
    let role = state.db.create_role(&name, &color, req.rank, &global, &channel)?;
    let _ = state.db.log_moderation(
        "role.create",
        &auth.user.id,
        None,
        Some(&role.name),
        None,
        Some(&format!("role={} rank={}", role.id, role.rank)),
    );
    let _ = state.db.meta_set("roles_version", &now_iso());
    state.broadcast_presence();
    super::profile::broadcast_profile_updated(&state, None);
    state.broadcast(
        &json!({ "type": "roles.update", "roles": state.db.list_roles()?.iter().map(|r| r.dto()).collect::<Vec<_>>() }),
    );
    Ok(Json(role.dto()))
}

async fn update_role(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<RoleRequest>,
) -> Result<Json<RoleDto>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_ROLES)?;
    let access = access_of(&state, &auth.user)?;
    let existing = state
        .db
        .role_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("role not found"))?;
    if existing.system {
        return Err(ApiError::forbidden("built-in roles cannot be modified"));
    }
    if !access.is_owner && existing.rank >= access.rank() {
        return Err(ApiError::forbidden("you cannot modify a role at or above your own rank"));
    }
    let name = validate_role_name(&req.name)?;
    let global = clean_permission_list(&req.global_permissions, permissions::ALL_GLOBAL_PERMISSIONS);
    let channel = clean_permission_list(&req.channel_permissions, permissions::ALL_CHANNEL_PERMISSIONS);
    check_role_definition(&access, &req, &global, &channel)?;
    let color = clean_color(req.color.as_deref(), &existing.color);
    if !state.db.update_role(&id, &name, &color, req.rank, &global, &channel)? {
        return Err(ApiError::not_found("role not found"));
    }
    let _ = state.db.log_moderation(
        "role.update",
        &auth.user.id,
        None,
        Some(&name),
        None,
        Some(&format!("role={id} rank={}", req.rank)),
    );
    state.broadcast_presence();
    super::profile::broadcast_profile_updated(&state, None);
    state.broadcast(
        &json!({ "type": "roles.update", "roles": state.db.list_roles()?.iter().map(|r| r.dto()).collect::<Vec<_>>() }),
    );
    state.broadcast_channels_to_all();
    let role = state
        .db
        .role_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("role not found"))?;
    Ok(Json(role.dto()))
}

async fn delete_role(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_ROLES)?;
    let access = access_of(&state, &auth.user)?;
    let existing = state
        .db
        .role_by_id(&id)?
        .ok_or_else(|| ApiError::not_found("role not found"))?;
    if existing.system {
        return Err(ApiError::forbidden("built-in roles cannot be deleted"));
    }
    if !access.is_owner && existing.rank >= access.rank() {
        return Err(ApiError::forbidden("you cannot delete a role at or above your own rank"));
    }
    if !state.db.delete_role(&id)? {
        return Err(ApiError::not_found("role not found"));
    }
    let _ = state.db.log_moderation(
        "role.delete",
        &auth.user.id,
        None,
        Some(&existing.name),
        None,
        Some(&format!("role={id}")),
    );
    state.broadcast_presence();
    super::profile::broadcast_profile_updated(&state, None);
    state.broadcast(
        &json!({ "type": "roles.update", "roles": state.db.list_roles()?.iter().map(|r| r.dto()).collect::<Vec<_>>() }),
    );
    state.broadcast_channels_to_all();
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct SetRoleRequest {
    role_id: String,
}

async fn set_user_role(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
    Json(req): Json<SetRoleRequest>,
) -> Result<Json<UserDto>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_ROLES)?;
    let target = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_owner {
        return Err(ApiError::forbidden("the owner's role cannot be changed"));
    }
    let new_role = state
        .db
        .role_by_id(&req.role_id)?
        .ok_or_else(|| ApiError::bad_request("role not found"))?;
    if new_role.id == permissions::OWNER_ROLE {
        return Err(ApiError::forbidden("the owner role cannot be assigned"));
    }
    let access = access_of(&state, &auth.user)?;
    let target_role = state
        .db
        .role_by_id(&target.role)?
        .unwrap_or_else(|| RoleRow {
            id: target.role.clone(),
            name: target.role.clone(),
            color: "#99aab5".into(),
            rank: 0,
            system: true,
            global_permissions: vec![],
            channel_permissions: vec![],
        });
    if !access.can_manage_role(&target, &target_role, Some(&new_role)) {
        return Err(ApiError::forbidden(
            "you cannot assign that role (it is at or above your rank, or grants permissions you do not have)",
        ));
    }
    if !state.db.set_user_role(&user_id, &new_role.id)? {
        return Err(ApiError::not_found("user not found"));
    }
    let _ = state.db.log_moderation(
        "member.role",
        &auth.user.id,
        Some(&target.id),
        Some(&target.display_name),
        None,
        Some(&format!("role={}", new_role.id)),
    );
    state.broadcast_presence();
    state.broadcast_channels_to_all();
    super::profile::broadcast_profile_updated(&state, None);
    let updated = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    Ok(Json(state.user_dto(&updated, state.is_online(&updated.id))))
}

// ---------------------------------------------------------- moderation

#[derive(Deserialize, Default)]
struct ReasonRequest {
    #[serde(default)]
    reason: Option<String>,
}

fn clean_reason(reason: Option<&str>) -> Result<Option<String>, ApiError> {
    match reason {
        None => Ok(None),
        Some(r) => {
            let r = r.trim();
            if r.chars().count() > 300 {
                return Err(ApiError::bad_request("reason is too long (max 300 characters)"));
            }
            Ok(if r.is_empty() { None } else { Some(r.to_string()) })
        }
    }
}

async fn kick_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
    req: Option<Json<ReasonRequest>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let req = req.map(|Json(r)| r).unwrap_or_default();
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_MEMBERS)?;
    let target = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_owner {
        return Err(ApiError::forbidden("the owner cannot be kicked"));
    }
    let actor_access = access_of(&state, &auth.user)?;
    if !actor_access.is_owner && user_rank(&state, &target)? >= actor_access.rank() {
        return Err(ApiError::forbidden(
            "you cannot kick a member with an equal or higher role",
        ));
    }
    if target.id == auth.user.id {
        return Err(ApiError::bad_request("you cannot kick yourself"));
    }
    let reason = clean_reason(req.reason.as_deref())?;
    if !state.db.kick_user(&user_id, &auth.user.id)? {
        return Err(ApiError::forbidden("this user cannot be kicked"));
    }
    let _ = state.db.delete_sessions_for_user(&user_id);
    state.disconnect_user(&user_id);
    state.voice_leave(&user_id);
    state.typing_stop(&user_id);
    let _ = state.db.log_moderation(
        "member.kick",
        &auth.user.id,
        Some(&target.id),
        Some(&target.display_name),
        reason.as_deref(),
        None,
    );
    state.broadcast_presence();
    state.broadcast_channels_to_all();
    state.broadcast_server_updated();
    Ok(Json(json!({ "ok": true })))
}

async fn ban_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
    req: Option<Json<ReasonRequest>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let req = req.map(|Json(r)| r).unwrap_or_default();
    require_global(&state, &auth.user, permissions::GLOBAL_BAN_MEMBERS)?;
    let target = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    if target.is_owner {
        return Err(ApiError::forbidden("the owner cannot be banned"));
    }
    let actor_access = access_of(&state, &auth.user)?;
    if !actor_access.is_owner && user_rank(&state, &target)? >= actor_access.rank() {
        return Err(ApiError::forbidden(
            "you cannot ban a member with an equal or higher role",
        ));
    }
    if target.id == auth.user.id {
        return Err(ApiError::bad_request("you cannot ban yourself"));
    }
    let reason = clean_reason(req.reason.as_deref())?;
    if !state.db.ban_user(&user_id, &auth.user.id, reason.as_deref())? {
        return Err(ApiError::forbidden("this user cannot be banned"));
    }
    let _ = state.db.delete_sessions_for_user(&user_id);
    state.disconnect_user(&user_id);
    state.voice_leave(&user_id);
    state.typing_stop(&user_id);
    let _ = state.db.log_moderation(
        "member.ban",
        &auth.user.id,
        Some(&target.id),
        Some(&target.display_name),
        reason.as_deref(),
        None,
    );
    state.broadcast_presence();
    state.broadcast_channels_to_all();
    state.broadcast_server_updated();
    Ok(Json(json!({ "ok": true })))
}

async fn unban_user(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(user_id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_BAN_MEMBERS)?;
    let target = state
        .db
        .user_by_id(&user_id)?
        .ok_or_else(|| ApiError::not_found("user not found"))?;
    match state.db.unban_user_checked(&user_id, state.max_users())? {
        UnbanOutcome::Unbanned => {
            let _ = state.db.log_moderation(
                "member.unban",
                &auth.user.id,
                Some(&target.id),
                Some(&target.display_name),
                None,
                None,
            );
        }
        UnbanOutcome::AlreadyActive => {}
        UnbanOutcome::KickedOnly => {
            return Err(ApiError::forbidden(
                "this member was kicked and must rejoin with an invitation",
            ));
        }
        UnbanOutcome::NotFound => return Err(ApiError::not_found("user not found")),
        UnbanOutcome::Full => return Err(ApiError::forbidden("this server is full")),
    }
    state.broadcast_presence();
    state.broadcast_channels_to_all();
    state.broadcast_server_updated();
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct LimitQuery {
    limit: Option<usize>,
}

async fn list_moderation(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Query(q): Query<LimitQuery>,
) -> Result<Json<Vec<ModerationEventDto>>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_VIEW_AUDIT)?;
    Ok(Json(state.db.list_moderation(q.limit.unwrap_or(100))?))
}

// --------------------------------------------------------------- sessions

async fn list_sessions(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<SessionDto>>, ApiError> {
    let access = access_of(&state, &auth.user)?;
    let mut sessions = if access.has_global(permissions::GLOBAL_MANAGE_SESSIONS) {
        state.db.list_sessions(None)?
    } else {
        state.db.list_sessions(Some(&auth.user.id))?
    };
    for s in sessions.iter_mut() {
        s.online = state.is_online(&s.user_id);
        s.current = s.id == auth.session_id;
    }
    Ok(Json(sessions))
}

async fn revoke_session(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let sessions = state.db.list_sessions(None)?;
    let target = sessions
        .iter()
        .find(|s| s.id == id)
        .cloned()
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    let access = access_of(&state, &auth.user)?;
    let is_own = target.user_id == auth.user.id;
    if !is_own {
        if !access.has_global(permissions::GLOBAL_MANAGE_SESSIONS) {
            return Err(ApiError::forbidden(
                "you do not have permission to revoke other users' sessions",
            ));
        }
        let owner = state
            .db
            .user_by_id(&target.user_id)?
            .ok_or_else(|| ApiError::not_found("user not found"))?;
        if owner.is_owner && !access.is_owner {
            return Err(ApiError::forbidden("only the owner can revoke the owner's sessions"));
        }
        if !access.is_owner && user_rank(&state, &owner)? >= access.rank() {
            return Err(ApiError::forbidden(
                "you cannot revoke sessions of a user with an equal or higher role",
            ));
        }
    }
    state.db.revoke_session_by_id(&id)?;
    state.disconnect_session(&id);
    if !is_own {
        let _ = state.db.log_moderation(
            "session.revoke",
            &auth.user.id,
            Some(&target.user_id),
            Some(&target.display_name),
            None,
            Some(&format!("session={} client={}", target.id, target.client_name)),
        );
    }
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------- storage

fn is_safe_internal_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && !name.contains(['/', '\\'])
        && std::path::Path::new(name)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s == name)
            .unwrap_or(false)
}

async fn storage_report(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<StorageReportDto>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_STORAGE)?;
    let rows = state.db.storage_files()?;
    let mut files: Vec<StorageFileDto> = Vec::with_capacity(rows.len());
    let mut attachment_bytes: i64 = 0;
    for row in rows {
        let a = row.attachment;
        let disk_path = state.files_dir.join(&a.internal_name);
        let exists = is_safe_internal_name(&a.internal_name) && disk_path.is_file();
        attachment_bytes += a.size.max(0);
        files.push(StorageFileDto {
            id: a.id.clone(),
            filename: a.original_name.clone(),
            mime: a.mime.clone(),
            size: a.size,
            created_at: a.created_at.clone(),
            uploader: row.uploader,
            channel_id: row.channel_id,
            channel_name: row.channel_name,
            message_id: a.message_id,
            orphan: a.message_id.is_none(),
            exists_on_disk: exists,
        });
    }
    files.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.filename.cmp(&b.filename)));
    let file_count = files.len() as i64;
    let largest: Vec<StorageFileDto> = files.iter().take(20).cloned().collect();

    // Orphaned files on disk: present in the files directory but not tracked
    // by any attachment row. Only plain file names inside files_dir are ever
    // inspected; directories, symlinks and traversal names are skipped.
    let known = state.db.internal_names()?;
    let mut orphans: Vec<OrphanFileDto> = Vec::new();
    let mut orphan_bytes: i64 = 0;
    if let Ok(read_dir) = std::fs::read_dir(&state.files_dir) {
        for entry in read_dir.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_safe_internal_name(&name) || known.contains(&name) {
                continue;
            }
            let size = entry.metadata().map(|m| m.len() as i64).unwrap_or(0);
            orphan_bytes += size;
            orphans.push(OrphanFileDto { name, size });
        }
    }
    orphans.sort_by(|a, b| b.size.cmp(&a.size));

    Ok(Json(StorageReportDto {
        total_bytes: attachment_bytes,
        attachment_bytes,
        file_count,
        orphan_bytes,
        orphan_count: orphans.len() as i64,
        disk_total_bytes: None,
        disk_free_bytes: None,
        files_dir: state.files_dir.to_string_lossy().to_string(),
        by_user: state.db.storage_by_user()?,
        by_channel: state.db.storage_by_channel()?,
        trends: state.db.storage_trends()?,
        largest,
        files,
        orphans,
    }))
}

async fn delete_storage_file(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_STORAGE)?;
    let att = state
        .db
        .get_attachment(&id)?
        .ok_or_else(|| ApiError::not_found("file not found"))?;
    let mut freed = 0i64;
    if is_safe_internal_name(&att.internal_name) {
        let path = state.files_dir.join(&att.internal_name);
        if let Ok(meta) = std::fs::metadata(&path) {
            if meta.is_file() {
                freed = meta.len() as i64;
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    state.db.delete_attachment_record(&id)?;
    let _ = state.db.log_moderation(
        "storage.delete",
        &auth.user.id,
        Some(&att.uploader_id),
        Some(&att.original_name),
        None,
        Some(&format!("attachment={id} bytes={}", att.size)),
    );
    Ok(Json(json!({ "ok": true, "freed_bytes": freed })))
}

async fn cleanup_orphans(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_global(&state, &auth.user, permissions::GLOBAL_MANAGE_STORAGE)?;
    let known = state.db.internal_names()?;
    let mut removed = 0i64;
    let mut freed = 0i64;
    if let Ok(read_dir) = std::fs::read_dir(&state.files_dir) {
        for entry in read_dir.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_safe_internal_name(&name) || known.contains(&name) {
                continue;
            }
            let size = entry.metadata().map(|m| m.len() as i64).unwrap_or(0);
            if std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
                freed += size;
            }
        }
    }
    let _ = state.db.log_moderation(
        "storage.cleanup",
        &auth.user.id,
        None,
        None,
        None,
        Some(&format!("removed={removed} bytes={freed}")),
    );
    Ok(Json(json!({ "ok": true, "removed": removed, "freed_bytes": freed })))
}

// ---------------------------------------------------------------- invites

#[derive(Deserialize)]
struct InviteListQuery {
    all: Option<bool>,
}

async fn list_invites(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Query(q): Query<InviteListQuery>,
) -> Result<Json<Vec<InviteDto>>, ApiError> {
    if !access_of(&state, &auth.user)?.has_global(permissions::GLOBAL_MANAGE_INVITES) {
        return Err(ApiError::forbidden("owner only"));
    }
    let all = q.all.unwrap_or(false);
    Ok(Json(state.db.list_invites(!all)?))
}

#[derive(Deserialize)]
struct CreateInviteRequest {
    #[serde(default)]
    expires_in_secs: Option<i64>,
    /// `None` defaults to single-use (existing behaviour); `Some(0)` means unlimited.
    #[serde(default)]
    max_uses: Option<i64>,
    #[serde(default)]
    note: Option<String>,
}

async fn create_invite(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    req: Option<Json<CreateInviteRequest>>,
) -> Result<Json<InviteDto>, ApiError> {
    if !access_of(&state, &auth.user)?.has_global(permissions::GLOBAL_MANAGE_INVITES) {
        return Err(ApiError::forbidden("owner only"));
    }
    let req = req.map(|Json(r)| r).unwrap_or(CreateInviteRequest {
        expires_in_secs: None,
        max_uses: None,
        note: None,
    });
    let expires_at = match req.expires_in_secs {
        None => None,
        Some(secs) => {
            if !(60..=90 * 24 * 3600).contains(&secs) {
                return Err(ApiError::bad_request(
                    "expiry must be between 1 minute and 90 days",
                ));
            }
            Some(now_secs() + secs)
        }
    };
    let max_uses = match req.max_uses.unwrap_or(1) {
        0 => None,
        n if (1..=10_000).contains(&n) => Some(n),
        _ => return Err(ApiError::bad_request("max_uses must be between 0 (unlimited) and 10000")),
    };
    let note = match req.note.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(n) if n.chars().count() > 80 => {
            return Err(ApiError::bad_request("note is too long (max 80 characters)"))
        }
        other => other.map(|s| s.to_string()),
    };
    let code = state
        .db
        .create_invite_with(&auth.user.id, expires_at, max_uses, note.as_deref())?;
    let _ = state.db.log_moderation(
        "invite.create",
        &auth.user.id,
        None,
        None,
        None,
        Some(&format!("max_uses={max_uses:?} expires_at={expires_at:?}")),
    );
    let invites = state.db.list_invites(false)?;
    let dto = invites
        .into_iter()
        .find(|i| i.code == code)
        .ok_or_else(|| ApiError::internal("could not load the created invitation"))?;
    Ok(Json(dto))
}

async fn revoke_invite(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !access_of(&state, &auth.user)?.has_global(permissions::GLOBAL_MANAGE_INVITES) {
        return Err(ApiError::forbidden("owner only"));
    }
    let removed = state.db.revoke_invite(&code)?;
    if !removed {
        return Err(ApiError::not_found("invite not found or already revoked"));
    }
    let _ = state.db.log_moderation(
        "invite.revoke",
        &auth.user.id,
        None,
        None,
        None,
        Some(&format!("code={}", code.trim().to_ascii_uppercase())),
    );
    Ok(Json(json!({ "ok": true })))
}

/// Kept for compatibility with older internal callers/tests.
pub fn ensure_owner(user: &UserRow) -> Result<(), (StatusCode, String)> {
    if user.is_owner {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "owner only".into()))
    }
}

// Keep the IntoResponse import used in this module for future handlers.
#[allow(dead_code)]
fn _into_response_used<T: IntoResponse>(_t: T) {}
