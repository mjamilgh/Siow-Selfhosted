use std::collections::HashMap;

use serde::{Deserialize, Serialize};

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Fixed default TCP port for the Siow server: HTTP API, WebSocket signaling
/// and file uploads/downloads all use this single port.
pub const DEFAULT_PORT: u16 = 8787;
/// Listen on every IPv4 interface by default so authorized remote clients can connect.
pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0";

/// Default maximum number of active member accounts (owner + joined members).
pub const DEFAULT_MAX_USERS: usize = 5;
/// Hard safety floor for the owner-configurable member limit. There is no
/// arbitrary upper bound: any positive value representable by the platform is
/// accepted, and the configured value is persisted as supplied.
pub const MIN_MAX_USERS: usize = 1;

/// Validate an owner-supplied member limit.
pub fn validate_member_limit(limit: usize) -> Result<(), String> {
    if limit < MIN_MAX_USERS {
        return Err("member limit must be a positive integer".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserBrief {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    /// Authenticated relative URL of the uploaded avatar, when one is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// Chosen profile accent colour (`#rrggbb`), when the user customized it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
}

impl UserBrief {
    pub fn from_parts(
        id: String,
        username: String,
        display_name: String,
        avatar_color: String,
    ) -> Self {
        Self {
            id,
            username,
            display_name,
            avatar_color,
            avatar_url: None,
            accent_color: None,
        }
    }
}

/// Relative authenticated URL for a user's uploaded avatar. The query value is
/// the stable profile-image row id so replacing an avatar busts caches without
/// exposing any internal file name.
pub fn profile_avatar_url(user_id: &str, avatar_image_id: Option<&str>) -> Option<String> {
    avatar_image_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("/api/profile-images/{user_id}/avatar?v={id}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoleDto {
    pub id: String,
    pub name: String,
    pub color: String,
    pub rank: i64,
    pub system: bool,
    pub global_permissions: Vec<String>,
    pub channel_permissions: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RoleRow {
    pub id: String,
    pub name: String,
    pub color: String,
    pub rank: i64,
    pub system: bool,
    pub global_permissions: Vec<String>,
    pub channel_permissions: Vec<String>,
}

impl RoleRow {
    pub fn dto(&self) -> RoleDto {
        RoleDto {
            id: self.id.clone(),
            name: self.name.clone(),
            color: self.color.clone(),
            rank: self.rank,
            system: self.system,
            global_permissions: self.global_permissions.clone(),
            channel_permissions: self.channel_permissions.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub is_owner: bool,
    pub online: bool,
    pub created_at: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub role_name: String,
    #[serde(default)]
    pub role_color: String,
    #[serde(default)]
    pub rank: i64,
    #[serde(default)]
    pub banned: bool,
    #[serde(default)]
    pub kicked: bool,
    #[serde(default)]
    pub ban_reason: Option<String>,
    /// Publicly visible presence: `online`, `idle`, `dnd` or `offline`
    /// (invisible/disconnected users appear offline to everyone).
    #[serde(default)]
    pub presence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub password_hash: String,
    pub avatar_color: String,
    pub is_owner: bool,
    pub created_at: String,
    pub role: String,
    pub banned_at: Option<String>,
    pub banned_by: Option<String>,
    pub ban_reason: Option<String>,
    pub kicked_at: Option<String>,
    pub kicked_by: Option<String>,
    pub bio: String,
    pub custom_status: String,
    /// Stored accent colour preference (`""` means use `avatar_color`).
    pub accent_color: String,
    /// Presence preference: `online`, `idle`, `dnd` or `invisible`.
    pub presence: String,
    pub privacy_bio: bool,
    pub privacy_status: bool,
    pub privacy_activity: bool,
    pub privacy_voice: bool,
    pub profile_updated_at: String,
    pub avatar_image_id: Option<String>,
    pub banner_image_id: Option<String>,
}

impl UserRow {
    /// Effective accent colour: the user's chosen colour or the generated
    /// fallback avatar colour.
    pub fn effective_accent(&self) -> String {
        if self.accent_color.is_empty() {
            self.avatar_color.clone()
        } else {
            self.accent_color.clone()
        }
    }

    /// Public presence shown to other members. Invisible and disconnected
    /// accounts are always reported as offline.
    pub fn public_presence(&self, connected: bool) -> &'static str {
        if !connected {
            return "offline";
        }
        match self.presence.as_str() {
            "idle" => "idle",
            "dnd" => "dnd",
            "invisible" => "offline",
            _ => "online",
        }
    }

    pub fn brief(&self) -> UserBrief {
        UserBrief {
            id: self.id.clone(),
            username: self.username.clone(),
            display_name: self.display_name.clone(),
            avatar_color: self.avatar_color.clone(),
            avatar_url: profile_avatar_url(&self.id, self.avatar_image_id.as_deref()),
            accent_color: if self.accent_color.is_empty() {
                None
            } else {
                Some(self.accent_color.clone())
            },
        }
    }

    pub fn dto(&self, online: bool) -> UserDto {
        self.dto_with_role(online, None)
    }

    pub fn dto_with_role(&self, online: bool, role: Option<&RoleRow>) -> UserDto {
        let (role_name, role_color, rank) = match role {
            Some(r) => (r.name.clone(), r.color.clone(), r.rank),
            None => (
                if self.is_owner {
                    "Owner".to_string()
                } else {
                    humanize_role(&self.role)
                },
                if self.is_owner { "#f1c40f".to_string() } else { "#99aab5".to_string() },
                if self.is_owner { 100 } else { 0 },
            ),
        };
        UserDto {
            id: self.id.clone(),
            username: self.username.clone(),
            display_name: self.display_name.clone(),
            avatar_color: self.avatar_color.clone(),
            is_owner: self.is_owner,
            online: online && self.presence != "invisible",
            created_at: self.created_at.clone(),
            role: if self.is_owner { "owner".to_string() } else { self.role.clone() },
            role_name,
            role_color,
            rank,
            banned: self.is_banned(),
            kicked: self.is_kicked(),
            ban_reason: self.ban_reason.clone(),
            presence: self.public_presence(online).to_string(),
            avatar_url: profile_avatar_url(&self.id, self.avatar_image_id.as_deref()),
            accent_color: if self.accent_color.is_empty() {
                None
            } else {
                Some(self.accent_color.clone())
            },
        }
    }

    pub fn is_banned(&self) -> bool {
        self.banned_at.is_some()
    }

    pub fn is_kicked(&self) -> bool {
        self.kicked_at.is_some()
    }
}

fn humanize_role(id: &str) -> String {
    let mut chars = id.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Member".to_string(),
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ChannelPermissionsDto {
    pub view_channel: bool,
    pub send_messages: bool,
    pub edit_own_messages: bool,
    pub delete_own_messages: bool,
    pub delete_others_messages: bool,
    pub manage_messages: bool,
    pub pin_messages: bool,
    pub add_reactions: bool,
    pub join_voice: bool,
    pub speak: bool,
    pub manage_channel: bool,
    pub manage_channel_members: bool,
    #[serde(default)]
    pub use_music: bool,
    #[serde(default)]
    pub manage_music: bool,
}

impl ChannelPermissionsDto {
    pub fn from_map(map: &HashMap<String, bool>) -> Self {
        let get = |k: &str| *map.get(k).unwrap_or(&false);
        Self {
            view_channel: get("view_channel"),
            send_messages: get("send_messages"),
            edit_own_messages: get("edit_own_messages"),
            delete_own_messages: get("delete_own_messages"),
            delete_others_messages: get("delete_others_messages"),
            manage_messages: get("manage_messages"),
            pin_messages: get("pin_messages"),
            add_reactions: get("add_reactions"),
            join_voice: get("join_voice"),
            speak: get("speak"),
            manage_channel: get("manage_channel"),
            manage_channel_members: get("manage_channel_members"),
            use_music: get("use_music"),
            manage_music: get("manage_music"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelDto {
    pub id: String,
    pub name: String,
    /// "text" or "voice"
    pub kind: String,
    pub position: i64,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub permissions: Option<ChannelPermissionsDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentDto {
    pub id: String,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    /// Relative API path, e.g. `/api/files/<id>`. Clients append their session token.
    pub url: String,
}

#[derive(Debug, Clone)]
pub struct AttachmentRow {
    pub id: String,
    pub message_id: Option<i64>,
    pub uploader_id: String,
    pub original_name: String,
    pub internal_name: String,
    pub mime: String,
    pub size: i64,
    pub created_at: String,
}

impl AttachmentRow {
    pub fn dto(&self) -> AttachmentDto {
        AttachmentDto {
            id: self.id.clone(),
            filename: self.original_name.clone(),
            mime: self.mime.clone(),
            size: self.size,
            url: format!("/api/files/{}", self.id),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReactionDto {
    pub emoji: String,
    pub count: i64,
    pub users: Vec<UserBrief>,
    /// Present for server custom emoji reactions (`emoji` is the stable
    /// internal `ce:<id>` key). Missing when the emoji was deleted/disabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_emoji: Option<EmojiDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmojiDto {
    pub id: String,
    pub name: String,
    pub shortcode: String,
    /// Relative authenticated API path, e.g. `/api/emoji-files/<id>`.
    pub url: String,
    pub mime: String,
    pub size: i64,
    pub width: i64,
    pub height: i64,
    pub animated: bool,
    pub enabled: bool,
    pub created_by: String,
    #[serde(default)]
    pub created_by_name: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub usage_messages: i64,
    #[serde(default)]
    pub usage_reactions: i64,
}

#[derive(Debug, Clone)]
pub struct EmojiRow {
    pub id: String,
    pub name: String,
    pub shortcode: String,
    pub internal_name: String,
    pub mime: String,
    pub size: i64,
    pub width: i64,
    pub height: i64,
    pub animated: bool,
    pub enabled: bool,
    pub created_by: String,
    pub created_by_name: String,
    pub created_at: String,
    pub updated_at: String,
    pub usage_messages: i64,
    pub usage_reactions: i64,
}

impl EmojiRow {
    pub fn dto(&self) -> EmojiDto {
        EmojiDto {
            id: self.id.clone(),
            name: self.name.clone(),
            shortcode: self.shortcode.clone(),
            url: format!("/api/emoji-files/{}", self.id),
            mime: self.mime.clone(),
            size: self.size,
            width: self.width,
            height: self.height,
            animated: self.animated,
            enabled: self.enabled,
            created_by: self.created_by.clone(),
            created_by_name: self.created_by_name.clone(),
            created_at: self.created_at.clone(),
            updated_at: self.updated_at.clone(),
            usage_messages: self.usage_messages,
            usage_reactions: self.usage_reactions,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GifResultDto {
    pub id: String,
    pub title: String,
    pub preview_url: String,
    pub width: u32,
    pub height: u32,
    pub provider: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GifSearchResponseDto {
    pub configured: bool,
    pub provider: Option<String>,
    pub results: Vec<GifResultDto>,
}

/// Optional online GIF provider configuration. Provider credentials remain
/// server-side and are never returned by member APIs or WebSocket messages.
#[derive(Debug, Clone, Default)]
pub struct GifOptions {
    /// "giphy" or "tenor". None disables the online provider.
    pub provider: Option<String>,
    pub api_key: Option<String>,
    /// Test-only provider origin override (never wired to host config/UI).
    pub base_url: Option<String>,
    /// Test-only permission to reach loopback provider endpoints.
    pub allow_private_network: bool,
}

impl GifOptions {
    pub fn configured_provider(&self) -> Option<&str> {
        let provider = self.provider.as_deref()?.trim().to_ascii_lowercase();
        let key = self.api_key.as_deref().unwrap_or("").trim();
        if key.is_empty() {
            return None;
        }
        match provider.as_str() {
            "giphy" => Some("giphy"),
            "tenor" => Some("tenor"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplyPreviewDto {
    pub id: i64,
    pub channel_id: String,
    pub user: UserBrief,
    pub content: String,
    pub deleted: bool,
    /// Attachments of the replied-to message (for example a GIF thumbnail).
    #[serde(default)]
    pub attachments: Vec<AttachmentDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageDto {
    pub id: i64,
    pub channel_id: String,
    pub user: UserBrief,
    pub content: String,
    pub client_id: String,
    pub created_at: String,
    pub attachments: Vec<AttachmentDto>,
    #[serde(default)]
    pub edited_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub deleted_by: Option<String>,
    #[serde(default)]
    pub reply_to_id: Option<i64>,
    #[serde(default)]
    pub reply_preview: Option<ReplyPreviewDto>,
    #[serde(default)]
    pub pinned_at: Option<String>,
    #[serde(default)]
    pub pinned_by: Option<String>,
    #[serde(default)]
    pub reactions: Vec<ReactionDto>,
    #[serde(default)]
    pub mentioned_user_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InviteDto {
    pub code: String,
    pub created_at: String,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub max_uses: Option<i64>,
    #[serde(default)]
    pub uses: i64,
    #[serde(default)]
    pub revoked_at: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub created_by_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDto {
    pub id: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub client_name: String,
    pub client_version: String,
    pub platform: String,
    pub created_at: i64,
    pub last_seen_at: i64,
    pub expires_at: i64,
    pub online: bool,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHitDto {
    pub id: i64,
    pub channel_id: String,
    pub channel_name: String,
    pub user: UserBrief,
    pub content: String,
    pub snippet: String,
    pub created_at: String,
    pub edited_at: Option<String>,
    pub reply_to_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnreadDto {
    pub channel_id: String,
    pub last_read_message_id: i64,
    pub unread: i64,
    pub mentions: i64,
    pub first_unread_id: Option<i64>,
    pub latest_mention_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxChannelDto {
    pub channel_id: String,
    pub channel_name: String,
    pub channel_kind: String,
    pub unread: i64,
    pub mentions: i64,
    pub first_unread_id: Option<i64>,
    pub latest_mention_id: Option<i64>,
    pub latest_mention_content: Option<String>,
    pub latest_mention_user: Option<UserBrief>,
    pub latest_mention_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPermissionEntryDto {
    pub target_type: String,
    pub target_id: String,
    pub target_name: String,
    pub permission: String,
    /// `None` means inherit (no row), `Some(true)` allow, `Some(false)` deny.
    pub allow: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPermissionMatrixDto {
    pub channel: ChannelDto,
    pub permissions: Vec<String>,
    pub entries: Vec<ChannelPermissionEntryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageFileDto {
    pub id: String,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub created_at: String,
    pub uploader: UserBrief,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    pub message_id: Option<i64>,
    pub orphan: bool,
    pub exists_on_disk: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageUserUsageDto {
    pub user: UserBrief,
    pub bytes: i64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageChannelUsageDto {
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    pub bytes: i64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageTrendDto {
    pub period: String,
    pub bytes: i64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrphanFileDto {
    pub name: String,
    pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageReportDto {
    pub total_bytes: i64,
    pub attachment_bytes: i64,
    pub file_count: i64,
    pub orphan_bytes: i64,
    pub orphan_count: i64,
    pub disk_total_bytes: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    pub files_dir: String,
    pub by_user: Vec<StorageUserUsageDto>,
    pub by_channel: Vec<StorageChannelUsageDto>,
    pub trends: Vec<StorageTrendDto>,
    pub largest: Vec<StorageFileDto>,
    pub files: Vec<StorageFileDto>,
    #[serde(default)]
    pub orphans: Vec<OrphanFileDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModerationEventDto {
    pub id: i64,
    pub action: String,
    pub actor_id: String,
    pub actor_name: String,
    pub target_id: Option<String>,
    pub target_name: Option<String>,
    pub reason: Option<String>,
    pub created_at: String,
    pub details: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceMemberDto {
    pub user: UserBrief,
    pub muted: bool,
    pub deafened: bool,
    pub sharing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceSnapshot {
    pub channel_id: Option<String>,
    pub members: Vec<VoiceMemberDto>,
    pub sharer_user_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerPublicInfo {
    pub name: String,
    pub version: String,
    pub max_users: usize,
    pub user_count: usize,
    pub max_upload_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanAddress {
    pub interface: String,
    pub ip: String,
    /// "lan", "tailscale" or "other"
    pub kind: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerInfo {
    pub port: u16,
    pub bind_addr: String,
    pub tls: bool,
    pub server_name: String,
    /// Optional owner-configured public HTTPS endpoint/domain friends should use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_endpoint: Option<String>,
    pub local_url: String,
    pub lan_urls: Vec<LanAddress>,
    pub data_dir: String,
    pub files_dir: String,
    pub db_path: String,
    pub max_upload_bytes: u64,
    pub max_users: usize,
    pub active_invite_code: Option<String>,
    pub owner: Option<UserDto>,
    pub bootstrap_token: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginResponse {
    pub token: String,
    pub user: UserDto,
    pub server: ServerPublicInfo,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub client_version: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub server_name: String,
    #[serde(default = "default_bind")]
    pub bind_addr: String,
    #[serde(default = "default_port")]
    pub port: u16,
    /// Optional public HTTPS endpoint/domain that friends should use. It is
    /// validated/normalized and stored with the Host configuration; it never
    /// changes the local listener.
    #[serde(default)]
    pub public_endpoint: Option<String>,
    pub max_upload_mb: Option<u64>,
    /// Owner-configurable maximum number of active members. Persisted in the
    /// server database once the server has started; used as the initial seed
    /// (default 5) for a brand-new database.
    #[serde(default)]
    pub max_users: Option<usize>,
    pub tls_cert: Option<String>,
    pub tls_key: Option<String>,
    /// Maximum concurrent music sessions server-wide (1-8, default 2).
    #[serde(default)]
    pub max_music_sessions: Option<usize>,
    /// Owner-controlled per-host exception list that permits plain `http://`
    /// music URLs for the listed hostnames. HTTPS stays the default and
    /// private/loopback addresses remain blocked.
    #[serde(default)]
    pub music_allow_http_hosts: Option<Vec<String>>,
    /// Optional Jamendo API client id. Jamendo is only queried when set; the
    /// value stays server-side and is never sent to clients or logs.
    #[serde(default)]
    pub jamendo_client_id: Option<String>,
    /// Optional online GIF provider ("giphy" or "tenor") and its server-side API
    /// key. Online GIF search stays disabled unless both are configured.
    #[serde(default)]
    pub gif_provider: Option<String>,
    #[serde(default)]
    pub gif_api_key: Option<String>,
    /// Present only during first-time setup.
    pub owner_username: Option<String>,
    pub owner_display_name: Option<String>,
    pub owner_password: Option<String>,
}

fn default_bind() -> String {
    DEFAULT_BIND_ADDR.into()
}
fn default_port() -> u16 {
    DEFAULT_PORT
}

fn is_loopback_endpoint_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']');
    if h.eq_ignore_ascii_case("localhost") {
        return true;
    }
    h.parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// Validate and normalize the optional public endpoint/domain that friends use.
///
/// Scheme-less values default to HTTPS; plain `http://` is accepted only for
/// loopback development/testing addresses. Paths, queries, fragments and
/// credentials are rejected. The result is `scheme://host[:port]`.
pub fn normalize_public_endpoint(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 512 {
        return Err("public endpoint must be 1-512 characters".into());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("public endpoint must not contain whitespace".into());
    }
    let lower = s.to_ascii_lowercase();
    let (scheme, rest) = if lower.starts_with("https://") {
        ("https", &s[8..])
    } else if lower.starts_with("http://") {
        ("http", &s[7..])
    } else if s.contains("://") {
        return Err("public endpoint must use https:// (or http:// on loopback only)".into());
    } else {
        ("https", s)
    };
    let authority = rest.trim_end_matches('/');
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
    {
        return Err("public endpoint must be scheme://host[:port] without path, query or credentials".into());
    }
    if !authority
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'))
    {
        return Err("public endpoint contains invalid characters".into());
    }
    let check_port = |p: &str| -> Result<(), String> {
        let n: u16 = p
            .parse()
            .map_err(|_| "public endpoint has an invalid port".to_string())?;
        if n == 0 {
            return Err("public endpoint port must not be zero".into());
        }
        Ok(())
    };
    let host: &str;
    if let Some(after_open) = authority.strip_prefix('[') {
        let close = after_open
            .find(']')
            .ok_or_else(|| "public endpoint has an invalid IPv6 host".to_string())?;
        host = &after_open[..close];
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err("public endpoint has an invalid IPv6 host".into());
        }
        let port_part = &after_open[close + 1..];
        if !port_part.is_empty() {
            let p = port_part
                .strip_prefix(':')
                .ok_or_else(|| "public endpoint has an invalid IPv6 host".to_string())?;
            check_port(p)?;
        }
    } else {
        if authority.contains('[') || authority.contains(']') {
            return Err("public endpoint has invalid characters".into());
        }
        let mut parts = authority.split(':');
        host = parts.next().unwrap_or("");
        if host.is_empty() {
            return Err("public endpoint has no host".into());
        }
        if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
            return Err("public endpoint has an invalid host".into());
        }
        if let Some(p) = parts.next() {
            check_port(p)?;
        }
        if parts.next().is_some() {
            return Err("public endpoint has too many colons".into());
        }
    }
    if scheme == "http" && !is_loopback_endpoint_host(host) {
        return Err(
            "public endpoint must use https:// for remote servers; plain http:// is only allowed for localhost development/testing"
                .into(),
        );
    }
    Ok(format!("{scheme}://{authority}"))
}

/// Synthetic voice participant used by the server-hosted music bot. It is not
/// a database user; it only appears in voice snapshots while a music session
/// is active. The id sorts after every UUID, so human participants always stay
/// the WebRTC offerers.
pub const MUSIC_BOT_ID: &str = "siow-music-bot";

pub fn music_bot_user() -> UserBrief {
    UserBrief::from_parts(
        MUSIC_BOT_ID.into(),
        "siow_music".into(),
        "Siow Music".into(),
        "#1abc9c".into(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MusicErrorDto {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicTrackDto {
    pub id: String,
    /// Empty until the source reveals metadata; the client shows a localized fallback.
    pub title: String,
    pub artist: String,
    /// Bounded embedded cover art as a `data:` URI, when the source provides one.
    pub artwork: Option<String>,
    pub duration_ms: Option<u64>,
    pub is_live: bool,
    /// "direct" or "radio".
    pub source: String,
    pub requested_by: UserBrief,
    /// Catalog the track was discovered through (e.g. "archive", "commons",
    /// "jamendo", "radio", "direct").
    #[serde(default)]
    pub provider: Option<String>,
    /// Short human-readable license label when the provider supplies one.
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub license_url: Option<String>,
}

/// One discoverable online search result. Indexes are 1-based and scoped to
/// the requesting user + channel search context.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicSearchResultDto {
    pub index: usize,
    pub provider: String,
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<u64>,
    pub license: String,
    pub license_url: Option<String>,
    /// True only when the provider returned explicit public-domain / CC0 /
    /// CC-BY / CC-BY-SA metadata. Radio stations are never marked verified.
    pub license_verified: bool,
    /// True when a supported audio URL was resolved and passed the server URL
    /// policy; actual playback still verifies the real decodable stream.
    pub playable: bool,
    pub is_radio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicStateDto {
    pub channel_id: String,
    pub revision: u64,
    pub active: bool,
    pub bot: UserBrief,
    /// "idle" | "loading" | "buffering" | "playing" | "paused" | "error"
    pub status: String,
    pub current_track: Option<MusicTrackDto>,
    pub position_ms: u64,
    pub position_updated_at: i64,
    pub queue: Vec<MusicTrackDto>,
    pub volume: u8,
    pub shuffle: bool,
    /// "off" | "one" | "all"
    pub repeat: String,
    pub listeners: usize,
    pub error: Option<MusicErrorDto>,
    pub updated_at: i64,
}

/// Test-only hooks for the music fetcher. They are intentionally not wired to
/// the host UI, host config file, or `siow-server` command line.
#[derive(Debug, Clone, Default)]
pub struct MusicTestHooks {
    pub allow_private_network: bool,
    pub resolver_overrides: Vec<(String, Vec<std::net::IpAddr>)>,
    pub read_timeout_ms: Option<u64>,
    /// Test-only provider API base overrides, keyed by provider id
    /// (`archive`, `commons`, `jamendo`, `radio`). Never wired to production
    /// entry points.
    pub provider_overrides: Vec<(String, String)>,
    /// Test-only override for the search-context TTL (default 300 s).
    pub search_ttl_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct MusicOptions {
    /// Maximum number of concurrent music sessions (one per channel, default 2).
    pub max_sessions: usize,
    /// Owner-controlled per-host exception that permits plain `http://` for the
    /// listed hostnames. HTTPS remains the default; private/loopback addresses
    /// stay blocked for these hosts.
    pub allow_http_hosts: Vec<String>,
    /// Optional Jamendo API client id. Jamendo is off unless configured.
    pub jamendo_client_id: Option<String>,
    pub test_hooks: MusicTestHooks,
}

impl Default for MusicOptions {
    fn default() -> Self {
        Self {
            max_sessions: 2,
            allow_http_hosts: Vec::new(),
            jamendo_client_id: None,
            test_hooks: MusicTestHooks::default(),
        }
    }
}

// ---------------------------------------------------------------- profiles

pub const BIO_MAX_CHARS: usize = 190;
pub const STATUS_MAX_CHARS: usize = 80;
pub const BADGE_NAME_MAX_CHARS: usize = 32;
pub const BADGE_DESC_MAX_CHARS: usize = 120;
pub const BADGE_ICON_NAMES: &[&str] = &[
    "award", "shield", "star", "heart", "crown", "zap", "flame", "sparkles", "leaf", "gem",
    "rocket", "music", "code", "camera", "book", "trophy", "medal", "check", "wrench", "palette",
];

/// Configurable profile-image limits and processed output sizes.
#[derive(Debug, Clone)]
pub struct ProfileOptions {
    pub avatar_max_bytes: u64,
    pub banner_max_bytes: u64,
    pub max_dimension: u32,
    pub max_pixels: u64,
    pub avatar_size: u32,
    pub banner_width: u32,
    pub banner_height: u32,
}

impl Default for ProfileOptions {
    fn default() -> Self {
        Self {
            avatar_max_bytes: 4 * 1024 * 1024,
            banner_max_bytes: 8 * 1024 * 1024,
            max_dimension: 4096,
            max_pixels: 16_000_000,
            avatar_size: 512,
            banner_width: 1200,
            banner_height: 400,
        }
    }
}

impl ProfileOptions {
    pub fn max_bytes(&self) -> u64 {
        self.avatar_max_bytes.max(self.banner_max_bytes)
    }

    pub fn limits_dto(&self) -> ProfileLimitsDto {
        ProfileLimitsDto {
            display_name_max: 32,
            bio_max: BIO_MAX_CHARS,
            status_max: STATUS_MAX_CHARS,
            badge_name_max: BADGE_NAME_MAX_CHARS,
            badge_description_max: BADGE_DESC_MAX_CHARS,
            avatar_max_bytes: self.avatar_max_bytes,
            banner_max_bytes: self.banner_max_bytes,
            avatar_size: self.avatar_size,
            banner_width: self.banner_width,
            banner_height: self.banner_height,
            allowed_types: vec![
                "image/png".into(),
                "image/jpeg".into(),
                "image/webp".into(),
            ],
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProfileImageRow {
    pub id: String,
    pub user_id: String,
    pub kind: String,
    pub internal_name: String,
    pub mime: String,
    pub size: i64,
    pub width: i64,
    pub height: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacyDto {
    pub bio: bool,
    pub status: bool,
    pub activity: bool,
    pub voice: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BadgeDto {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub color: String,
}

#[derive(Debug, Clone)]
pub struct BadgeRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub color: String,
}

impl BadgeRow {
    pub fn dto(&self) -> BadgeDto {
        BadgeDto {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            icon: self.icon.clone(),
            color: self.color.clone(),
        }
    }
}

/// Relative authenticated URL for a user's uploaded profile banner. As with
/// avatars, the query value is the stable profile-image row id used only for
/// cache busting; replacement deletes the old row and file.
pub fn profile_banner_url(user_id: &str, banner_image_id: Option<&str>) -> Option<String> {
    banner_image_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("/api/profile-images/{user_id}/banner?v={id}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileActivityDto {
    /// "voice", "music" or "screen_share".
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileVoiceRoomDto {
    pub channel_id: String,
    pub channel_name: String,
    pub sharing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OwnProfileDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    /// Effective accent colour (chosen colour or generated fallback).
    pub accent_color: String,
    pub bio: String,
    pub custom_status: String,
    /// Presence preference of this account: online, idle, dnd or invisible.
    pub presence: String,
    pub privacy: PrivacyDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub banner_url: Option<String>,
    pub role: String,
    pub role_name: String,
    pub role_color: String,
    pub rank: i64,
    pub is_owner: bool,
    pub badges: Vec<BadgeDto>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicProfileDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub accent_color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub banner_url: Option<String>,
    /// Privacy-filtered bio (absent when hidden or empty).
    pub bio: Option<String>,
    /// Privacy-filtered custom status (absent when hidden or empty).
    pub custom_status: Option<String>,
    /// Publicly visible presence: online, idle, dnd or offline.
    pub presence: String,
    pub online: bool,
    pub role: String,
    pub role_name: String,
    pub role_color: String,
    pub rank: i64,
    pub is_owner: bool,
    pub badges: Vec<BadgeDto>,
    /// Privacy-filtered activity derived from the active voice room.
    pub activity: Option<ProfileActivityDto>,
    /// Privacy-filtered voice room reference (only when the viewer may see it).
    pub voice_room: Option<ProfileVoiceRoomDto>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileLimitsDto {
    pub display_name_max: usize,
    pub bio_max: usize,
    pub status_max: usize,
    pub badge_name_max: usize,
    pub badge_description_max: usize,
    pub avatar_max_bytes: u64,
    pub banner_max_bytes: u64,
    pub avatar_size: u32,
    pub banner_width: u32,
    pub banner_height: u32,
    pub allowed_types: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ServerOptions {
    pub data_dir: std::path::PathBuf,
    pub bind_addr: String,
    pub port: u16,
    pub server_name: String,
    pub public_endpoint: Option<String>,
    pub max_users: usize,
    pub max_upload_bytes: u64,
    pub tls_cert: Option<std::path::PathBuf>,
    pub tls_key: Option<std::path::PathBuf>,
    pub bootstrap_owner: Option<BootstrapOwner>,
    pub music: MusicOptions,
    pub gifs: GifOptions,
    pub profile: ProfileOptions,
}

#[derive(Debug, Clone)]
pub struct BootstrapOwner {
    pub username: String,
    pub display_name: String,
    pub password: String,
}

impl Default for ServerOptions {
    fn default() -> Self {
        Self {
            data_dir: std::path::PathBuf::from("./siow-data"),
            bind_addr: DEFAULT_BIND_ADDR.into(),
            port: DEFAULT_PORT,
            server_name: "Siow".into(),
            public_endpoint: None,
            max_users: DEFAULT_MAX_USERS,
            max_upload_bytes: 100 * 1024 * 1024,
            tls_cert: None,
            tls_key: None,
            bootstrap_owner: None,
            music: MusicOptions::default(),
            gifs: GifOptions::default(),
            profile: ProfileOptions::default(),
        }
    }
}

// --------------------------------------------------------------- social (friends + DMs)

/// Public-safe user card returned by the friends and DM APIs. Never contains
/// private fields (password hash, session data, privacy preferences, etc.).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialUserDto {
    #[serde(flatten)]
    pub user: UserBrief,
    pub online: bool,
    pub presence: String,
}

impl SocialUserDto {
    pub fn from_row(user: &UserRow, connected: bool) -> Self {
        Self {
            user: user.brief(),
            online: connected && user.presence != "invisible",
            presence: user.public_presence(connected).to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FriendEntryDto {
    pub user: SocialUserDto,
    pub since: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FriendRequestDto {
    pub id: i64,
    pub user: SocialUserDto,
    /// `incoming` (the other user asked me) or `outgoing` (I asked them).
    pub direction: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockedUserDto {
    pub user: SocialUserDto,
    pub blocked_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FriendsSnapshotDto {
    pub friends: Vec<FriendEntryDto>,
    pub incoming: Vec<FriendRequestDto>,
    pub outgoing: Vec<FriendRequestDto>,
    pub blocked: Vec<BlockedUserDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserLookupDto {
    pub user: SocialUserDto,
    /// `self`, `friends`, `incoming`, `outgoing`, `blocked`, or `none`.
    pub relationship: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DmMessageDto {
    pub id: i64,
    pub conversation_id: String,
    pub user: UserBrief,
    pub content: String,
    pub client_id: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub attachments: Vec<AttachmentDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DmConversationDto {
    pub id: String,
    /// The other participant, from the viewing user's perspective.
    pub peer: SocialUserDto,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<DmMessageDto>,
    pub unread: i64,
    /// True only while the two users are friends and neither has blocked the other.
    pub can_send: bool,
}

#[cfg(test)]
mod public_endpoint_tests {
    use super::{normalize_public_endpoint, HostConfig};

    #[test]
    fn public_endpoint_defaults_to_https_and_validates_host_port() {
        assert_eq!(
            normalize_public_endpoint("chat.example.com:8787").unwrap(),
            "https://chat.example.com:8787"
        );
        assert_eq!(
            normalize_public_endpoint("  https://chat.example.com/  ").unwrap(),
            "https://chat.example.com"
        );
        assert_eq!(
            normalize_public_endpoint("http://127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            normalize_public_endpoint("http://localhost:8787").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(
            normalize_public_endpoint("http://[::1]:8787").unwrap(),
            "http://[::1]:8787"
        );
    }

    #[test]
    fn public_endpoint_rejects_remote_plaintext_and_malformed_values() {
        for bad in [
            "",
            "   ",
            "http://chat.example.com:8787",
            "http://192.168.1.20:8787",
            "http://[2001:db8::1]:8787",
            "wss://chat.example.com:8787",
            "https://user:pass@chat.example.com",
            "https://chat.example.com/path",
            "https://chat.example.com?x=1",
            "https://chat.example.com#frag",
            "https://chat.example.com:0",
            "https://chat.example.com:notaport",
            "https://",
            "https://host with space",
            ".example.com",
            "example..com",
        ] {
            assert!(
                normalize_public_endpoint(bad).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }

    #[test]
    fn host_config_accepts_camel_case_public_endpoint() {
        let cfg: HostConfig = serde_json::from_str(
            r#"{"serverName":"My Home","publicEndpoint":"chat.example.com:8787"}"#,
        )
        .unwrap();
        assert_eq!(cfg.public_endpoint.as_deref(), Some("chat.example.com:8787"));
    }
}
