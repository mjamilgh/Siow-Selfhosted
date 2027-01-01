use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, TransactionBehavior, Row};

use super::models::*;
use super::permissions;
use super::util::*;

pub struct Db {
    conn: Mutex<Connection>,
    pub path: PathBuf,
    fts_enabled: AtomicBool,
}

#[derive(Debug)]
pub enum RegisterError {
    InvalidInvite,
    Full,
    UsernameTaken,
    Banned,
    Db(rusqlite::Error),
}

/// Result of explicitly lifting a ban through the moderation API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnbanOutcome {
    Unbanned,
    AlreadyActive,
    KickedOnly,
    NotFound,
    Full,
}

impl From<rusqlite::Error> for RegisterError {
    fn from(e: rusqlite::Error) -> Self {
        RegisterError::Db(e)
    }
}

#[derive(Debug)]
pub enum MessageError {
    Invalid(String),
    Forbidden(String),
    NotFound,
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for MessageError {
    fn from(e: rusqlite::Error) -> Self {
        MessageError::Db(e)
    }
}

#[derive(Debug)]
pub enum EmojiWriteError {
    NameTaken,
    ShortcodeTaken,
    DuplicateImage,
    NotFound,
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for EmojiWriteError {
    fn from(e: rusqlite::Error) -> Self {
        EmojiWriteError::Db(e)
    }
}

#[derive(Debug, Clone)]
pub struct ChannelOverrideRow {
    pub target_type: String,
    pub target_id: String,
    pub permission: String,
    pub allow: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct StorageFileRow {
    pub attachment: AttachmentRow,
    pub uploader: UserBrief,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
}

// ------------------------------------------------------------ social (friends/DMs)

#[derive(Debug)]
pub enum SocialError {
    Invalid(String),
    Forbidden(String),
    NotFound(String),
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for SocialError {
    fn from(e: rusqlite::Error) -> Self {
        SocialError::Db(e)
    }
}

#[derive(Debug, Clone)]
pub struct FriendRow {
    pub user: UserRow,
    pub since: String,
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FriendRequestRow {
    pub id: i64,
    pub user: UserRow,
    pub direction: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct BlockedRow {
    pub user: UserRow,
    pub blocked_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct FriendsRaw {
    pub friends: Vec<FriendRow>,
    pub incoming: Vec<FriendRequestRow>,
    pub outgoing: Vec<FriendRequestRow>,
    pub blocked: Vec<BlockedRow>,
}

#[derive(Debug, Clone)]
pub struct DmConversationRow {
    pub id: String,
    pub user_low: String,
    pub user_high: String,
    pub created_at: String,
    pub last_message_at: Option<String>,
}

impl DmConversationRow {
    pub fn has_participant(&self, user_id: &str) -> bool {
        self.user_low == user_id || self.user_high == user_id
    }
    pub fn other(&self, user_id: &str) -> Option<&str> {
        if self.user_low == user_id {
            Some(self.user_high.as_str())
        } else if self.user_high == user_id {
            Some(self.user_low.as_str())
        } else {
            None
        }
    }
}

pub enum SendRequestOutcome {
    Created(FriendRequestRow),
    Existing(FriendRequestRow),
    AutoAccepted { peer_id: String },
}

fn ordered_pair(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

fn friendship_exists_conn(conn: &Connection, a: &str, b: &str) -> rusqlite::Result<bool> {
    let (low, high) = ordered_pair(a, b);
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM friendships WHERE user_low = ?1 AND user_high = ?2",
            params![low, high],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

fn blocked_either_conn(conn: &Connection, a: &str, b: &str) -> rusqlite::Result<bool> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM user_blocks
             WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)
             LIMIT 1",
            params![a, b],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

fn map_dm_conversation(row: &Row<'_>) -> rusqlite::Result<DmConversationRow> {
    Ok(DmConversationRow {
        id: row.get(0)?,
        user_low: row.get(1)?,
        user_high: row.get(2)?,
        created_at: row.get(3)?,
        last_message_at: row.get(4)?,
    })
}

const DM_CONVERSATION_COLS: &str = "id, user_low, user_high, created_at, last_message_at";
const DM_MESSAGE_SELECT: &str = "SELECT m.id, m.conversation_id, m.content, m.client_id, m.created_at, m.deleted_at, u.id, u.username, u.display_name, u.avatar_color, u.avatar_image_id, u.accent_color FROM dm_messages m JOIN users u ON u.id = m.sender_id";

fn map_dm_message(row: &Row<'_>) -> rusqlite::Result<DmMessageDto> {
    let deleted_at: Option<String> = row.get(5)?;
    let content: String = row.get(2)?;
    Ok(DmMessageDto {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        content: if deleted_at.is_some() { String::new() } else { content },
        client_id: row.get(3)?,
        created_at: row.get(4)?,
        deleted_at,
        user: make_brief(
            row.get(6)?,
            row.get(7)?,
            row.get(8)?,
            row.get(9)?,
            row.get(10)?,
            row.get(11)?,
        ),
        attachments: Vec::new(),
    })
}

/// Validated, normalised own-profile values applied by `Db::update_profile`.
#[derive(Debug, Clone)]
pub struct ProfileFields {
    pub display_name: String,
    pub bio: String,
    pub custom_status: String,
    /// Empty string means "use the generated avatar colour".
    pub accent_color: String,
    /// Presence preference: `online`, `idle`, `dnd` or `invisible`.
    pub presence: String,
    pub privacy_bio: bool,
    pub privacy_status: bool,
    pub privacy_activity: bool,
    pub privacy_voice: bool,
}

#[derive(Debug)]
pub enum BadgeWriteError {
    NameTaken,
    NotFound,
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for BadgeWriteError {
    fn from(e: rusqlite::Error) -> Self {
        BadgeWriteError::Db(e)
    }
}

fn map_user(row: &Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: row.get(0)?,
        username: row.get(1)?,
        display_name: row.get(2)?,
        password_hash: row.get(3)?,
        avatar_color: row.get(4)?,
        is_owner: row.get::<_, i64>(5)? != 0,
        created_at: row.get(6)?,
        role: row.get(7)?,
        banned_at: row.get(8)?,
        banned_by: row.get(9)?,
        ban_reason: row.get(10)?,
        kicked_at: row.get(11)?,
        kicked_by: row.get(12)?,
        bio: row.get(13)?,
        custom_status: row.get(14)?,
        accent_color: row.get(15)?,
        presence: row.get(16)?,
        privacy_bio: row.get::<_, i64>(17)? != 0,
        privacy_status: row.get::<_, i64>(18)? != 0,
        privacy_activity: row.get::<_, i64>(19)? != 0,
        privacy_voice: row.get::<_, i64>(20)? != 0,
        profile_updated_at: row.get(21)?,
        avatar_image_id: row.get(22)?,
        banner_image_id: row.get(23)?,
    })
}

fn map_attachment(row: &Row<'_>) -> rusqlite::Result<AttachmentRow> {
    Ok(AttachmentRow {
        id: row.get(0)?,
        message_id: row.get(1)?,
        uploader_id: row.get(2)?,
        original_name: row.get(3)?,
        internal_name: row.get(4)?,
        mime: row.get(5)?,
        size: row.get(6)?,
        created_at: row.get(7)?,
    })
}

const USER_COLS: &str = "id, username, display_name, password_hash, avatar_color, is_owner, created_at, role, banned_at, banned_by, ban_reason, kicked_at, kicked_by, bio, custom_status, accent_color, presence, privacy_bio, privacy_status, privacy_activity, privacy_voice, profile_updated_at, avatar_image_id, banner_image_id";
const USER_COLS_U: &str = "u.id, u.username, u.display_name, u.password_hash, u.avatar_color, u.is_owner, u.created_at, u.role, u.banned_at, u.banned_by, u.ban_reason, u.kicked_at, u.kicked_by, u.bio, u.custom_status, u.accent_color, u.presence, u.privacy_bio, u.privacy_status, u.privacy_activity, u.privacy_voice, u.profile_updated_at, u.avatar_image_id, u.banner_image_id";
const ATTACHMENT_COLS: &str =
    "id, message_id, uploader_id, original_name, internal_name, mime, size, created_at";
const PROFILE_IMAGE_COLS: &str = "id, user_id, kind, internal_name, mime, size, width, height, created_at, updated_at";
const MESSAGE_SELECT: &str = "SELECT m.id, m.channel_id, m.content, m.client_id, m.created_at, m.edited_at, m.deleted_at, m.deleted_by, m.reply_to_id, m.pinned_at, m.pinned_by, u.id, u.username, u.display_name, u.avatar_color, u.avatar_image_id, u.accent_color FROM messages m JOIN users u ON u.id = m.user_id";

fn make_brief(
    id: String,
    username: String,
    display_name: String,
    avatar_color: String,
    avatar_image_id: Option<String>,
    accent_color: String,
) -> UserBrief {
    let avatar_url = profile_avatar_url(&id, avatar_image_id.as_deref());
    let accent_color = if accent_color.is_empty() {
        None
    } else {
        Some(accent_color)
    };
    UserBrief {
        id,
        username,
        display_name,
        avatar_color,
        avatar_url,
        accent_color,
    }
}

fn map_message(row: &Row<'_>) -> rusqlite::Result<MessageDto> {
    let deleted_at: Option<String> = row.get(6)?;
    let content: String = row.get(2)?;
    Ok(MessageDto {
        id: row.get(0)?,
        channel_id: row.get(1)?,
        content: if deleted_at.is_some() { String::new() } else { content },
        client_id: row.get(3)?,
        created_at: row.get(4)?,
        edited_at: row.get(5)?,
        deleted_at,
        deleted_by: row.get(7)?,
        reply_to_id: row.get(8)?,
        reply_preview: None,
        pinned_at: row.get(9)?,
        pinned_by: row.get(10)?,
        user: make_brief(
            row.get(11)?,
            row.get(12)?,
            row.get(13)?,
            row.get(14)?,
            row.get(15)?,
            row.get(16)?,
        ),
        attachments: Vec::new(),
        reactions: Vec::new(),
        mentioned_user_ids: Vec::new(),
    })
}

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn add_column(conn: &Connection, table: &str, column: &str, definition: &str) -> rusqlite::Result<()> {
    if !has_column(conn, table, column)? {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition};"))?;
    }
    Ok(())
}

fn invite_state(uses: i64, max_uses: Option<i64>, expires_at: Option<i64>, revoked: bool) -> String {
    if revoked {
        return "revoked".into();
    }
    if let Some(exp) = expires_at {
        if exp <= now_secs() {
            return "expired".into();
        }
    }
    if let Some(max) = max_uses {
        if uses >= max {
            return "exhausted".into();
        }
    }
    "active".into()
}

fn fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .filter(|t| t.chars().any(|c| c.is_alphanumeric()))
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn like_pattern(raw: &str) -> String {
    let escaped = raw
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

fn message_mentions(content: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = content;
    // Structured mentions: <@user-id>. This is the format the composer inserts.
    while let Some(start) = rest.find("<@") {
        let after = &rest[start + 2..];
        let Some(end) = after.find('>') else { break };
        let id = after[..end].trim();
        if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
            out.push(id.to_string());
        }
        rest = &after[end + 1..];
    }
    // Exact @username tokens are also accepted, but only when the token matches
    // a real account name exactly (never substring matching).
    for token in content.split_whitespace() {
        let Some(name) = token.strip_prefix('@') else { continue };
        if name.starts_with('<') {
            continue;
        }
        let name = name.trim_matches(|c: char| {
            matches!(c, ',' | '.' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '"' | '\'')
        });
        if name.len() >= 3
            && name.len() <= 24
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
        {
            out.push(format!("@{name}"));
        }
    }
    out.sort();
    out.dedup();
    out
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;",
        )?;
        let db = Self {
            conn: Mutex::new(conn),
            path: path.to_path_buf(),
            fts_enabled: AtomicBool::new(false),
        };
        db.migrate()?;
        Ok(db)
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn migrate(&self) -> Result<(), rusqlite::Error> {
        let mut conn = self.conn();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                avatar_color TEXT NOT NULL,
                is_owner INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
            CREATE TABLE IF NOT EXISTS channels (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                position INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_id TEXT NOT NULL REFERENCES channels(id),
                user_id TEXT NOT NULL REFERENCES users(id),
                content TEXT NOT NULL DEFAULT '',
                client_id TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
            CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
                uploader_id TEXT NOT NULL REFERENCES users(id),
                original_name TEXT NOT NULL,
                internal_name TEXT NOT NULL,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
            CREATE TABLE IF NOT EXISTS invites (
                code TEXT PRIMARY KEY,
                created_by TEXT NOT NULL REFERENCES users(id),
                created_at TEXT NOT NULL,
                used_by TEXT REFERENCES users(id),
                used_at TEXT
            );
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );",
        )?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        // ---------------------------------------------------------- additive v2
        add_column(&tx, "users", "role", "TEXT NOT NULL DEFAULT 'member'")?;
        add_column(&tx, "users", "banned_at", "TEXT")?;
        add_column(&tx, "users", "banned_by", "TEXT")?;
        add_column(&tx, "users", "ban_reason", "TEXT")?;
        add_column(&tx, "users", "kicked_at", "TEXT")?;
        add_column(&tx, "users", "kicked_by", "TEXT")?;

        add_column(&tx, "channels", "topic", "TEXT")?;
        add_column(&tx, "channels", "deleted_at", "TEXT")?;
        add_column(&tx, "channels", "created_at", "TEXT")?;

        add_column(&tx, "messages", "edited_at", "TEXT")?;
        add_column(&tx, "messages", "deleted_at", "TEXT")?;
        add_column(&tx, "messages", "deleted_by", "TEXT")?;
        add_column(&tx, "messages", "reply_to_id", "INTEGER")?;
        add_column(&tx, "messages", "pinned_at", "TEXT")?;
        add_column(&tx, "messages", "pinned_by", "TEXT")?;

        let had_invite_limits = has_column(&tx, "invites", "max_uses")?;
        add_column(&tx, "invites", "expires_at", "INTEGER")?;
        add_column(&tx, "invites", "max_uses", "INTEGER")?;
        add_column(&tx, "invites", "uses", "INTEGER NOT NULL DEFAULT 0")?;
        add_column(&tx, "invites", "revoked_at", "TEXT")?;
        add_column(&tx, "invites", "note", "TEXT")?;

        add_column(&tx, "sessions", "id", "TEXT")?;
        add_column(&tx, "sessions", "client_name", "TEXT")?;
        add_column(&tx, "sessions", "client_version", "TEXT")?;
        add_column(&tx, "sessions", "platform", "TEXT")?;
        add_column(&tx, "sessions", "last_seen_at", "INTEGER")?;

        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS roles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                rank INTEGER NOT NULL,
                global_permissions TEXT NOT NULL DEFAULT '[]',
                channel_permissions TEXT NOT NULL DEFAULT '[]',
                system INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS message_reactions (
                message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                emoji TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY(message_id, user_id, emoji)
            );
            CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id);
            CREATE TABLE IF NOT EXISTS message_mentions (
                message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                PRIMARY KEY(message_id, user_id)
            );
            CREATE INDEX IF NOT EXISTS idx_mentions_user ON message_mentions(user_id, message_id);
            CREATE TABLE IF NOT EXISTS read_state (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                last_read_message_id INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(user_id, channel_id)
            );
            CREATE TABLE IF NOT EXISTS channel_permissions (
                channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                target_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                permission TEXT NOT NULL,
                allow INTEGER NOT NULL,
                PRIMARY KEY(channel_id, target_type, target_id, permission)
            );
            CREATE INDEX IF NOT EXISTS idx_channel_perms_target
                ON channel_permissions(target_type, target_id);
            CREATE TABLE IF NOT EXISTS moderation_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action TEXT NOT NULL,
                actor_id TEXT NOT NULL,
                target_id TEXT,
                target_name TEXT,
                reason TEXT,
                created_at TEXT NOT NULL,
                details TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_moderation_created ON moderation_events(created_at);
            CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to_id);
            CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages(channel_id, pinned_at);
            CREATE INDEX IF NOT EXISTS idx_messages_channel_deleted ON messages(channel_id, deleted_at, id);
            CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, id);",
        )?;

        let now = now_iso();
        let owner_global = serde_json::to_string(permissions::ALL_GLOBAL_PERMISSIONS).unwrap();
        let owner_channel = serde_json::to_string(permissions::ALL_CHANNEL_PERMISSIONS).unwrap();
        let admin_global = serde_json::to_string(permissions::ADMIN_GLOBAL_PERMISSIONS).unwrap();
        let admin_channel = serde_json::to_string(permissions::ALL_CHANNEL_PERMISSIONS).unwrap();
        let mod_global = serde_json::to_string(permissions::MODERATOR_GLOBAL_PERMISSIONS).unwrap();
        let mod_channel = serde_json::to_string(permissions::MODERATOR_CHANNEL_PERMISSIONS).unwrap();
        let member_global = "[]".to_string();
        let member_channel = serde_json::to_string(permissions::MEMBER_CHANNEL_PERMISSIONS).unwrap();

        for (id, name, color, rank, global, channel) in [
            (permissions::OWNER_ROLE, "Owner", "#f1c40f", 100i64, owner_global.as_str(), owner_channel.as_str()),
            (permissions::ADMIN_ROLE, "Administrator", "#e74c3c", 80i64, admin_global.as_str(), admin_channel.as_str()),
            (permissions::MODERATOR_ROLE, "Moderator", "#3498db", 60i64, mod_global.as_str(), mod_channel.as_str()),
            (permissions::MEMBER_ROLE, "Member", "#99aab5", 0i64, member_global.as_str(), member_channel.as_str()),
        ] {
            tx.execute(
                "INSERT INTO roles(id, name, color, rank, global_permissions, channel_permissions, system, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    color = excluded.color,
                    rank = excluded.rank,
                    global_permissions = excluded.global_permissions,
                    channel_permissions = excluded.channel_permissions,
                    system = 1",
                params![id, name, color, rank, global, channel, now],
            )?;
        }

        tx.execute_batch(
            "INSERT OR IGNORE INTO channels(id, name, kind, position) VALUES
                ('general', 'general', 'text', 0),
                ('media', 'media', 'text', 1),
                ('lounge', 'lounge', 'voice', 2);",
        )?;
        tx.execute(
            "UPDATE users SET role = 'owner' WHERE is_owner = 1",
            [],
        )?;
        tx.execute(
            "UPDATE channels SET created_at = ?1 WHERE created_at IS NULL",
            params![now],
        )?;

        if !had_invite_limits {
            // Existing invitations were single-use. Preserve that exact rule.
            tx.execute(
                "UPDATE invites SET max_uses = 1, uses = CASE WHEN used_by IS NULL THEN 0 ELSE 1 END",
                [],
            )?;
        }

        // Backfill session ids for existing rows without exposing token hashes.
        tx.execute(
            "UPDATE sessions SET id = lower(hex(randomblob(16))) WHERE id IS NULL OR id = ''",
            [],
        )?;
        tx.execute(
            "UPDATE sessions SET last_seen_at = created_at WHERE last_seen_at IS NULL",
            [],
        )?;
        tx.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id ON sessions(id);
             CREATE INDEX IF NOT EXISTS idx_invites_active ON invites(revoked_at, expires_at, max_uses, uses);",
        )?;

        // ---------------------------------------------------------- additive v3
        // Music permissions for built-in system roles only. Custom roles and
        // channel permission overrides are left untouched. The merge is additive
        // and idempotent, so repeated starts and legacy databases converge to
        // the same state.
        let builtin_music_perms: [(&str, &[&str]); 4] = [
            (permissions::OWNER_ROLE, &[permissions::CH_USE_MUSIC, permissions::CH_MANAGE_MUSIC]),
            (permissions::ADMIN_ROLE, &[permissions::CH_USE_MUSIC, permissions::CH_MANAGE_MUSIC]),
            (permissions::MODERATOR_ROLE, &[permissions::CH_USE_MUSIC, permissions::CH_MANAGE_MUSIC]),
            (permissions::MEMBER_ROLE, &[permissions::CH_USE_MUSIC]),
        ];
        for (role_id, extra) in builtin_music_perms {
            let existing: Option<(String, i64)> = tx
                .query_row(
                    "SELECT channel_permissions, system FROM roles WHERE id = ?1",
                    params![role_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if let Some((raw, system)) = existing {
                if system != 0 {
                    let mut list: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
                    let mut changed = false;
                    for perm in extra {
                        if !list.iter().any(|p| p == perm) {
                            list.push((*perm).to_string());
                            changed = true;
                        }
                    }
                    if changed {
                        let encoded = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
                        tx.execute(
                            "UPDATE roles SET channel_permissions = ?1 WHERE id = ?2",
                            params![encoded, role_id],
                        )?;
                    }
                }
            }
        }

        // ---------------------------------------------------------- additive v4
        // Dedicated author row for server-hosted music bot chat replies. It is
        // hidden from every user-facing list, count and auth query, and never
        // receives sessions. Insertion is additive and idempotent; existing
        // users, messages, roles and overrides are untouched.
        tx.execute(
            "INSERT OR IGNORE INTO users(id, username, display_name, password_hash, avatar_color, is_owner, created_at, role)
             VALUES (?1, 'siow_music', 'Siow Music', '!bot-account-disabled', '#1abc9c', 0, ?2, 'member')",
            params![super::models::MUSIC_BOT_ID, now],
        )?;

        // ---------------------------------------------------------- additive v5
        // Server-wide custom emoji library. Files live in the existing
        // files_dir; only metadata and the generated internal filename are
        // stored here. Historical messages reference the stable `id` (inside
        // `<ce:ID>` tokens) so renames keep working; deletions degrade to a
        // textual fallback on the client.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS custom_emojis (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                shortcode TEXT NOT NULL COLLATE NOCASE UNIQUE,
                internal_name TEXT NOT NULL UNIQUE,
                sha256 TEXT NOT NULL,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                animated INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_by TEXT NOT NULL REFERENCES users(id),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_custom_emojis_enabled ON custom_emojis(enabled, name);",
        )?;

        // ---------------------------------------------------------- additive v6
        // User profiles, personalization, privacy and server-assigned badges.
        // Every new `users` column has a default matching the historical
        // behaviour for existing accounts (empty bio/status, generated avatar
        // colour, online presence, public bio/status/activity/voice). Image
        // binaries live in files_dir; profile_images stores only metadata and
        // the generated internal file name, which `internal_names()` reports.
        add_column(&tx, "users", "bio", "TEXT NOT NULL DEFAULT ''")?;
        add_column(&tx, "users", "custom_status", "TEXT NOT NULL DEFAULT ''")?;
        add_column(&tx, "users", "accent_color", "TEXT NOT NULL DEFAULT ''")?;
        add_column(&tx, "users", "presence", "TEXT NOT NULL DEFAULT 'online'")?;
        add_column(&tx, "users", "privacy_bio", "INTEGER NOT NULL DEFAULT 1")?;
        add_column(&tx, "users", "privacy_status", "INTEGER NOT NULL DEFAULT 1")?;
        add_column(&tx, "users", "privacy_activity", "INTEGER NOT NULL DEFAULT 1")?;
        add_column(&tx, "users", "privacy_voice", "INTEGER NOT NULL DEFAULT 1")?;
        add_column(&tx, "users", "profile_updated_at", "TEXT NOT NULL DEFAULT ''")?;
        add_column(&tx, "users", "avatar_image_id", "TEXT")?;
        add_column(&tx, "users", "banner_image_id", "TEXT")?;
        tx.execute(
            "UPDATE users SET profile_updated_at = created_at WHERE profile_updated_at IS NULL OR profile_updated_at = ''",
            [],
        )?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS profile_images (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                kind TEXT NOT NULL,
                internal_name TEXT NOT NULL UNIQUE,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_images_user_kind
                ON profile_images(user_id, kind);
            CREATE TABLE IF NOT EXISTS custom_badges (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                description TEXT NOT NULL DEFAULT '',
                icon TEXT NOT NULL,
                color TEXT NOT NULL,
                created_by TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS user_badges (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                badge_id TEXT NOT NULL REFERENCES custom_badges(id) ON DELETE CASCADE,
                assigned_by TEXT,
                assigned_at TEXT NOT NULL,
                PRIMARY KEY(user_id, badge_id)
            );
            CREATE INDEX IF NOT EXISTS idx_user_badges_badge ON user_badges(badge_id);",
        )?;

        // v7: Friends, blocking and private (DM) conversations. Strictly
        // additive: existing accounts, messages and permissions are untouched.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS friend_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                responded_at TEXT,
                CHECK (from_user_id <> to_user_id)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_requests_pending_pair
                ON friend_requests(from_user_id, to_user_id) WHERE status = 'pending';
            CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_user_id, status);
            CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_user_id, status);
            CREATE TABLE IF NOT EXISTS friendships (
                user_low TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                user_high TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_low, user_high),
                CHECK (user_low < user_high)
            );
            CREATE INDEX IF NOT EXISTS idx_friendships_high ON friendships(user_high);
            CREATE TABLE IF NOT EXISTS user_blocks (
                blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (blocker_id, blocked_id),
                CHECK (blocker_id <> blocked_id)
            );
            CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);
            CREATE TABLE IF NOT EXISTS dm_conversations (
                id TEXT PRIMARY KEY,
                user_low TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                user_high TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                last_message_at TEXT,
                UNIQUE (user_low, user_high),
                CHECK (user_low < user_high)
            );
            CREATE INDEX IF NOT EXISTS idx_dm_conversations_high ON dm_conversations(user_high);
            CREATE TABLE IF NOT EXISTS dm_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
                sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                content TEXT NOT NULL DEFAULT '',
                client_id TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                deleted_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_dm_messages_conversation ON dm_messages(conversation_id, id);
            CREATE TABLE IF NOT EXISTS dm_read_state (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
                last_read_message_id INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (user_id, conversation_id)
            );
            CREATE TABLE IF NOT EXISTS dm_attachments (
                attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
                dm_message_id INTEGER NOT NULL REFERENCES dm_messages(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_dm_attachments_message ON dm_attachments(dm_message_id);",
        )?;

        tx.execute(
            "INSERT INTO meta(key, value) VALUES ('schema_version', '7')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )?;

        tx.commit()?;
        drop(conn);

        self.migrate_fts()?;
        Ok(())
    }

    fn migrate_fts(&self) -> Result<(), rusqlite::Error> {
        let conn = self.conn();
        let result = conn.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                message_id UNINDEXED,
                channel_id UNINDEXED,
                user_id UNINDEXED,
                content,
                tokenize = 'unicode61'
            );
            CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
                INSERT INTO messages_fts(message_id, channel_id, user_id, content)
                VALUES (new.id, new.channel_id, new.user_id, new.content);
            END;
            CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
                DELETE FROM messages_fts WHERE CAST(message_id AS INTEGER) = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content, deleted_at ON messages BEGIN
                DELETE FROM messages_fts WHERE CAST(message_id AS INTEGER) = old.id;
                INSERT INTO messages_fts(message_id, channel_id, user_id, content)
                SELECT new.id, new.channel_id, new.user_id, new.content WHERE new.deleted_at IS NULL;
            END;",
        );
        match result {
            Ok(()) => {
                let backfill = conn.execute(
                    "INSERT INTO messages_fts(message_id, channel_id, user_id, content)
                     SELECT m.id, m.channel_id, m.user_id, m.content FROM messages m
                     WHERE m.deleted_at IS NULL
                       AND NOT EXISTS (
                         SELECT 1 FROM messages_fts f WHERE CAST(f.message_id AS INTEGER) = m.id
                       )",
                    [],
                );
                if let Err(e) = backfill {
                    tracing::warn!("search index backfill failed: {e}");
                }
                self.fts_enabled.store(true, Ordering::Relaxed);
                let _ = conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('search_fts', '1')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    [],
                );
            }
            Err(e) => {
                tracing::warn!("SQLite FTS5 is unavailable; message search will use LIKE fallback: {e}");
                self.fts_enabled.store(false, Ordering::Relaxed);
                let _ = conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('search_fts', '0')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    [],
                );
            }
        }
        Ok(())
    }

    // ----------------------------------------------------------------- users

    /// Number of current, active members (owner + joined members). Kicked and
    /// banned accounts are retained for audit/history (and their DMs) but do
    /// not occupy a membership slot.
    pub fn count_users(&self) -> rusqlite::Result<usize> {
        let conn = self.conn();
        conn.query_row(
            "SELECT COUNT(*) FROM users
             WHERE id != ?1 AND banned_at IS NULL AND kicked_at IS NULL",
            params![super::models::MUSIC_BOT_ID],
            |r| r.get::<_, i64>(0),
        )
        .map(|v| v as usize)
    }

    fn member_limit_tx(
        tx: &rusqlite::Transaction<'_>,
        fallback: usize,
    ) -> rusqlite::Result<usize> {
        let raw: Option<String> = tx
            .query_row(
                "SELECT value FROM meta WHERE key = 'max_users'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|n| *n >= MIN_MAX_USERS)
            .unwrap_or_else(|| fallback.max(MIN_MAX_USERS)))
    }

    /// Persisted owner-configurable membership limit. Falls back to `fallback`
    /// (the startup option) when no limit has been stored yet.
    pub fn member_limit(&self, fallback: usize) -> usize {
        match self.meta_get("max_users") {
            Ok(Some(raw)) => raw
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| *n >= MIN_MAX_USERS)
                .unwrap_or_else(|| fallback.max(MIN_MAX_USERS)),
            _ => fallback.max(MIN_MAX_USERS),
        }
    }

    /// Seed the persisted membership limit on first start without overwriting
    /// a previously saved value.
    pub fn ensure_member_limit(&self, fallback: usize) -> rusqlite::Result<()> {
        let value = fallback.max(MIN_MAX_USERS).to_string();
        let conn = self.conn();
        conn.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('max_users', ?1)",
            params![value],
        )?;
        Ok(())
    }

    pub fn set_member_limit(&self, limit: usize) -> rusqlite::Result<()> {
        self.meta_set("max_users", &limit.to_string())
    }

    pub fn user_by_username(&self, username: &str) -> rusqlite::Result<Option<UserRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!(
                "SELECT {} FROM users WHERE username = ?1 COLLATE NOCASE AND id != ?2",
                USER_COLS
            ),
            params![username, super::models::MUSIC_BOT_ID],
            map_user,
        )
        .optional()
    }

    pub fn user_by_id(&self, id: &str) -> rusqlite::Result<Option<UserRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!("SELECT {} FROM users WHERE id = ?1 AND id != ?2", USER_COLS),
            params![id, super::models::MUSIC_BOT_ID],
            map_user,
        )
        .optional()
    }

    pub fn list_users(&self) -> rusqlite::Result<Vec<UserRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM users WHERE id != ?1 ORDER BY is_owner DESC, created_at ASC",
            USER_COLS
        ))?;
        let rows = stmt.query_map(params![super::models::MUSIC_BOT_ID], map_user)?;
        rows.collect()
    }

    pub fn list_active_users(&self) -> rusqlite::Result<Vec<UserRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM users WHERE banned_at IS NULL AND kicked_at IS NULL AND id != ?1 ORDER BY is_owner DESC, created_at ASC",
            USER_COLS
        ))?;
        let rows = stmt.query_map(params![super::models::MUSIC_BOT_ID], map_user)?;
        rows.collect()
    }

    fn insert_user(
        conn: &Connection,
        username: &str,
        display_name: &str,
        password_hash: &str,
        is_owner: bool,
    ) -> rusqlite::Result<UserRow> {
        let id = new_id();
        let color = avatar_color(&id);
        let created_at = now_iso();
        let role = if is_owner { permissions::OWNER_ROLE } else { permissions::MEMBER_ROLE };
        conn.execute(
            "INSERT INTO users(id, username, display_name, password_hash, avatar_color, is_owner, created_at, role)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, username, display_name, password_hash, color, is_owner as i64, created_at, role],
        )?;
        Ok(UserRow {
            id,
            username: username.to_string(),
            display_name: display_name.to_string(),
            password_hash: password_hash.to_string(),
            avatar_color: color,
            is_owner,
            profile_updated_at: created_at.clone(),
            created_at,
            role: role.to_string(),
            banned_at: None,
            banned_by: None,
            ban_reason: None,
            kicked_at: None,
            kicked_by: None,
            bio: String::new(),
            custom_status: String::new(),
            accent_color: String::new(),
            presence: "online".to_string(),
            privacy_bio: true,
            privacy_status: true,
            privacy_activity: true,
            privacy_voice: true,
            avatar_image_id: None,
            banner_image_id: None,
        })
    }

    pub fn create_owner_if_empty(
        &self,
        username: &str,
        display_name: &str,
        password_hash: &str,
    ) -> rusqlite::Result<Option<UserRow>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM users WHERE id != ?1",
            params![super::models::MUSIC_BOT_ID],
            |r| r.get(0),
        )?;
        if count > 0 {
            return Ok(None);
        }
        let user = Self::insert_user(&tx, username, display_name, password_hash, true)?;
        tx.commit()?;
        Ok(Some(user))
    }

    pub fn register_with_invite(
        &self,
        invite_code: &str,
        username: &str,
        display_name: &str,
        password_hash: &str,
        max_users: usize,
    ) -> Result<UserRow, RegisterError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let code = invite_code.trim().to_ascii_uppercase();
        let invite: Option<(Option<i64>, i64, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT max_uses, uses, expires_at, revoked_at FROM invites WHERE code = ?1",
                params![code],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((max_uses, uses, expires_at, revoked_at)) = invite else {
            return Err(RegisterError::InvalidInvite);
        };
        if revoked_at.is_some()
            || expires_at.map(|e| e <= now_secs()).unwrap_or(false)
            || max_uses.map(|m| uses >= m).unwrap_or(false)
        {
            return Err(RegisterError::InvalidInvite);
        }

        let limit = Self::member_limit_tx(&tx, max_users)?;
        let active_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM users
             WHERE id != ?1 AND banned_at IS NULL AND kicked_at IS NULL",
            params![super::models::MUSIC_BOT_ID],
            |r| r.get(0),
        )?;

        let existing: Option<UserRow> = tx
            .query_row(
                &format!("SELECT {} FROM users WHERE username = ?1 COLLATE NOCASE", USER_COLS),
                params![username],
                map_user,
            )
            .optional()?;
        // Determine whether this registration consumes a membership slot before
        // mutating anything. Kicked accounts rejoin as the same active member,
        // so they also need a free slot; banned accounts are refused outright.
        let needs_slot = match &existing {
            Some(u) if u.is_banned() => return Err(RegisterError::Banned),
            Some(u) if u.is_kicked() => true,
            Some(_) => return Err(RegisterError::UsernameTaken),
            None => true,
        };
        if needs_slot && active_count as usize >= limit {
            return Err(RegisterError::Full);
        }
        let user = match existing {
            Some(u) if u.is_kicked() => {
                // Rejoining through a valid invitation restores the same account
                // (and therefore all existing messages and DM history) with a
                // fresh member role.
                tx.execute(
                    "UPDATE users SET display_name = ?1, password_hash = ?2, kicked_at = NULL,
                        kicked_by = NULL, banned_at = NULL, banned_by = NULL, ban_reason = NULL,
                        role = 'member'
                     WHERE id = ?3",
                    params![display_name, password_hash, u.id],
                )?;
                tx.query_row(
                    &format!("SELECT {} FROM users WHERE id = ?1", USER_COLS),
                    params![u.id],
                    map_user,
                )?
            }
            None => Self::insert_user(&tx, username, display_name, password_hash, false)?,
            Some(_) => unreachable!("existing member/banned accounts returned above"),
        };

        let new_uses = uses + 1;
        tx.execute(
            "UPDATE invites SET uses = ?1, used_by = ?2, used_at = ?3 WHERE code = ?4",
            params![new_uses, user.id, now_iso(), code],
        )?;
        tx.commit()?;
        Ok(user)
    }

    pub fn set_user_role(&self, user_id: &str, role_id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE users SET role = ?1 WHERE id = ?2 AND is_owner = 0",
            params![role_id, user_id],
        )?;
        Ok(n == 1)
    }

    // ---------------------------------------------------------------- roles

    pub fn role_by_id(&self, id: &str) -> rusqlite::Result<Option<RoleRow>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id, name, color, rank, system, global_permissions, channel_permissions FROM roles WHERE id = ?1",
            params![id],
            permissions::role_from_row,
        )
        .optional()
    }

    pub fn list_roles(&self) -> rusqlite::Result<Vec<RoleRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, color, rank, system, global_permissions, channel_permissions
             FROM roles ORDER BY rank DESC, name ASC",
        )?;
        let rows = stmt.query_map([], permissions::role_from_row)?;
        rows.collect()
    }

    pub fn count_users_with_role(&self, role_id: &str) -> rusqlite::Result<i64> {
        let conn = self.conn();
        conn.query_row(
            "SELECT COUNT(*) FROM users WHERE role = ?1 AND is_owner = 0 AND id != ?2",
            params![role_id, super::models::MUSIC_BOT_ID],
            |r| r.get(0),
        )
    }

    pub fn create_role(
        &self,
        name: &str,
        color: &str,
        rank: i64,
        global: &[String],
        channel: &[String],
    ) -> rusqlite::Result<RoleRow> {
        let id = new_id();
        let global_json = serde_json::to_string(global).unwrap_or_else(|_| "[]".into());
        let channel_json = serde_json::to_string(channel).unwrap_or_else(|_| "[]".into());
        let conn = self.conn();
        conn.execute(
            "INSERT INTO roles(id, name, color, rank, global_permissions, channel_permissions, system, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
            params![id, name, color, rank, global_json, channel_json, now_iso()],
        )?;
        Ok(RoleRow {
            id,
            name: name.to_string(),
            color: color.to_string(),
            rank,
            system: false,
            global_permissions: global.to_vec(),
            channel_permissions: channel.to_vec(),
        })
    }

    pub fn update_role(
        &self,
        id: &str,
        name: &str,
        color: &str,
        rank: i64,
        global: &[String],
        channel: &[String],
    ) -> rusqlite::Result<bool> {
        let global_json = serde_json::to_string(global).unwrap_or_else(|_| "[]".into());
        let channel_json = serde_json::to_string(channel).unwrap_or_else(|_| "[]".into());
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE roles SET name = ?1, color = ?2, rank = ?3, global_permissions = ?4,
                channel_permissions = ?5 WHERE id = ?6 AND system = 0",
            params![name, color, rank, global_json, channel_json, id],
        )?;
        Ok(n == 1)
    }

    pub fn delete_role(&self, id: &str) -> rusqlite::Result<bool> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let system: Option<i64> = tx
            .query_row("SELECT system FROM roles WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?;
        let Some(system) = system else { return Ok(false) };
        if system != 0 {
            return Ok(false);
        }
        tx.execute("UPDATE users SET role = 'member' WHERE role = ?1", params![id])?;
        tx.execute(
            "DELETE FROM channel_permissions WHERE target_type = 'role' AND target_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM roles WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(true)
    }

    // -------------------------------------------------------------- sessions

    pub fn create_session(
        &self,
        user_id: &str,
        token_hash: &str,
        expires_at: i64,
    ) -> rusqlite::Result<()> {
        self.create_session_with_meta(user_id, token_hash, expires_at, None)
    }

    pub fn create_session_with_meta(
        &self,
        user_id: &str,
        token_hash: &str,
        expires_at: i64,
        client: Option<&ClientInfo>,
    ) -> rusqlite::Result<()> {
        let conn = self.conn();
        let now = now_secs();
        let client_name = client
            .and_then(|c| c.client_name.clone())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.chars().take(64).collect::<String>())
            .unwrap_or_else(|| "Siow desktop".into());
        let client_version = client
            .and_then(|c| c.client_version.clone())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.chars().take(32).collect::<String>())
            .unwrap_or_else(|| APP_VERSION.to_string());
        let platform = client
            .and_then(|c| c.platform.clone())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.chars().take(32).collect::<String>())
            .unwrap_or_else(|| std::env::consts::OS.to_string());
        conn.execute(
            "INSERT INTO sessions(id, token_hash, user_id, created_at, expires_at, client_name,
                client_version, platform, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?4)",
            params![new_id(), token_hash, user_id, now, expires_at, client_name, client_version, platform],
        )?;
        Ok(())
    }

    pub fn user_by_session(&self, token_hash: &str, now: i64) -> rusqlite::Result<Option<UserRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!(
                "SELECT {} FROM sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.token_hash = ?1 AND s.expires_at > ?2",
                USER_COLS
                    .split(", ")
                    .map(|c| format!("u.{}", c))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            params![token_hash, now],
            map_user,
        )
        .optional()
    }

    pub fn touch_session(&self, token_hash: &str, now: i64) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute(
            "UPDATE sessions SET last_seen_at = ?1
             WHERE token_hash = ?2 AND (last_seen_at IS NULL OR last_seen_at < ?1 - 300)",
            params![now, token_hash],
        )?;
        Ok(())
    }

    pub fn session_id_for_token(&self, token_hash: &str, now: i64) -> rusqlite::Result<Option<String>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id FROM sessions WHERE token_hash = ?1 AND expires_at > ?2",
            params![token_hash, now],
            |r| r.get(0),
        )
        .optional()
    }

    pub fn delete_session(&self, token_hash: &str) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM sessions WHERE token_hash = ?1", params![token_hash])?;
        Ok(())
    }

    pub fn delete_sessions_for_user(&self, user_id: &str) -> rusqlite::Result<Vec<String>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let tokens: Vec<String> = {
            let mut stmt = tx.prepare("SELECT token_hash FROM sessions WHERE user_id = ?1")?;
            let rows = stmt.query_map(params![user_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.execute("DELETE FROM sessions WHERE user_id = ?1", params![user_id])?;
        tx.commit()?;
        Ok(tokens)
    }

    pub fn revoke_session_by_id(&self, id: &str) -> rusqlite::Result<Option<(String, String)>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String)> = tx
            .query_row(
                "SELECT user_id, token_hash FROM sessions WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if row.is_some() {
            tx.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(row)
    }

    pub fn list_sessions(&self, only_user: Option<&str>) -> rusqlite::Result<Vec<SessionDto>> {
        let conn = self.conn();
        let sql = "SELECT s.id, s.user_id, u.username, u.display_name, u.avatar_color,
                          COALESCE(s.client_name, 'Siow desktop'),
                          COALESCE(s.client_version, ''), COALESCE(s.platform, ''),
                          s.created_at, COALESCE(s.last_seen_at, s.created_at), s.expires_at
                   FROM sessions s JOIN users u ON u.id = s.user_id
                   WHERE (?1 IS NULL OR s.user_id = ?1)
                   ORDER BY COALESCE(s.last_seen_at, s.created_at) DESC LIMIT 500";
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![only_user], |r| {
            Ok(SessionDto {
                id: r.get(0)?,
                user_id: r.get(1)?,
                username: r.get(2)?,
                display_name: r.get(3)?,
                avatar_color: r.get(4)?,
                client_name: r.get(5)?,
                client_version: r.get(6)?,
                platform: r.get(7)?,
                created_at: r.get(8)?,
                last_seen_at: r.get(9)?,
                expires_at: r.get(10)?,
                online: false,
                current: false,
            })
        })?;
        rows.collect()
    }

    pub fn cleanup_expired_sessions(&self, now: i64) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM sessions WHERE expires_at <= ?1", params![now])?;
        Ok(())
    }

    // -------------------------------------------------------------- channels

    pub fn list_channels(&self) -> rusqlite::Result<Vec<ChannelDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, kind, position, topic FROM channels
             WHERE deleted_at IS NULL ORDER BY position ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ChannelDto {
                id: r.get(0)?,
                name: r.get(1)?,
                kind: r.get(2)?,
                position: r.get(3)?,
                topic: r.get(4)?,
                permissions: None,
            })
        })?;
        rows.collect()
    }

    pub fn channel_by_id(&self, id: &str) -> rusqlite::Result<Option<ChannelDto>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id, name, kind, position, topic FROM channels
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| {
                Ok(ChannelDto {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    position: r.get(3)?,
                    topic: r.get(4)?,
                    permissions: None,
                })
            },
        )
        .optional()
    }

    pub fn create_channel(
        &self,
        name: &str,
        kind: &str,
        topic: Option<&str>,
    ) -> rusqlite::Result<ChannelDto> {
        let conn = self.conn();
        let id = new_id();
        let position: i64 = conn.query_row(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM channels",
            [],
            |r| r.get(0),
        )?;
        conn.execute(
            "INSERT INTO channels(id, name, kind, position, topic, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, name, kind, position, topic, now_iso()],
        )?;
        Ok(ChannelDto {
            id,
            name: name.to_string(),
            kind: kind.to_string(),
            position,
            topic: topic.map(|s| s.to_string()),
            permissions: None,
        })
    }

    pub fn update_channel(
        &self,
        id: &str,
        name: Option<&str>,
        topic: Option<Option<&str>>,
        position: Option<i64>,
    ) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let mut sets: Vec<&str> = Vec::new();
        let mut values: Vec<Value> = Vec::new();
        if let Some(name) = name {
            sets.push("name = ?");
            values.push(Value::Text(name.to_string()));
        }
        if let Some(topic) = topic {
            sets.push("topic = ?");
            values.push(match topic {
                Some(t) => Value::Text(t.to_string()),
                None => Value::Null,
            });
        }
        if let Some(position) = position {
            sets.push("position = ?");
            values.push(Value::Integer(position));
        }
        if sets.is_empty() {
            return Ok(false);
        }
        values.push(Value::Text(id.to_string()));
        let sql = format!(
            "UPDATE channels SET {} WHERE id = ? AND deleted_at IS NULL",
            sets.join(", ")
        );
        let n = conn.execute(&sql, params_from_iter(values.iter()))?;
        Ok(n == 1)
    }

    pub fn soft_delete_channel(&self, id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE channels SET deleted_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
            params![now_iso(), id],
        )?;
        Ok(n == 1)
    }

    pub fn channel_permission_overrides(
        &self,
        channel_id: &str,
    ) -> rusqlite::Result<Vec<ChannelOverrideRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT target_type, target_id, permission, allow FROM channel_permissions
             WHERE channel_id = ?1",
        )?;
        let rows = stmt.query_map(params![channel_id], |r| {
            Ok(ChannelOverrideRow {
                target_type: r.get(0)?,
                target_id: r.get(1)?,
                permission: r.get(2)?,
                allow: Some(r.get::<_, i64>(3)? != 0),
            })
        })?;
        rows.collect()
    }

    pub fn set_channel_permissions(
        &self,
        channel_id: &str,
        entries: &[(String, String, String, Option<bool>)],
    ) -> rusqlite::Result<()> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (target_type, target_id, permission, allow) in entries {
            match allow {
                Some(value) => {
                    tx.execute(
                        "INSERT INTO channel_permissions(channel_id, target_type, target_id, permission, allow)
                         VALUES (?1, ?2, ?3, ?4, ?5)
                         ON CONFLICT(channel_id, target_type, target_id, permission)
                         DO UPDATE SET allow = excluded.allow",
                        params![channel_id, target_type, target_id, permission, *value as i64],
                    )?;
                }
                None => {
                    tx.execute(
                        "DELETE FROM channel_permissions
                         WHERE channel_id = ?1 AND target_type = ?2 AND target_id = ?3 AND permission = ?4",
                        params![channel_id, target_type, target_id, permission],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    // -------------------------------------------------------------- messages

    pub fn list_messages(
        &self,
        channel_id: &str,
        before_id: Option<i64>,
        after_id: Option<i64>,
        limit: usize,
    ) -> rusqlite::Result<Vec<MessageDto>> {
        let conn = self.conn();
        let limit = limit.clamp(1, 200) as i64;
        let ascending = after_id.is_some();
        let mut sql = format!("{MESSAGE_SELECT} WHERE m.channel_id = ?1");
        if before_id.is_some() {
            sql.push_str(" AND m.id < ?2");
        }
        if after_id.is_some() {
            sql.push_str(" AND m.id > ?3");
        }
        if ascending {
            sql.push_str(" ORDER BY m.id ASC LIMIT ?4");
        } else {
            sql.push_str(" ORDER BY m.id DESC LIMIT ?4");
        }
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![channel_id, before_id, after_id, limit], map_message)?;
        let mut messages: Vec<MessageDto> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        if !ascending {
            messages.reverse();
        }
        self.hydrate_messages(&conn, &mut messages)?;
        Ok(messages)
    }

    pub fn list_messages_around(
        &self,
        channel_id: &str,
        message_id: i64,
        limit: usize,
    ) -> rusqlite::Result<Vec<MessageDto>> {
        let cap = limit.clamp(4, 200);
        let half = cap / 2;
        let mut before = self.list_messages(channel_id, Some(message_id + 1), None, half + 1)?;
        let after = self.list_messages(channel_id, None, Some(message_id), cap - half - 1)?;
        let mut seen: HashSet<i64> = before.iter().map(|m| m.id).collect();
        for m in after {
            if seen.insert(m.id) {
                before.push(m);
            }
        }
        before.sort_by_key(|m| m.id);
        Ok(before)
    }

    fn attachments_for_messages(
        &self,
        conn: &Connection,
        ids: &[i64],
    ) -> rusqlite::Result<HashMap<i64, Vec<AttachmentRow>>> {
        let mut map: HashMap<i64, Vec<AttachmentRow>> = HashMap::new();
        if ids.is_empty() {
            return Ok(map);
        }
        let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM attachments WHERE message_id IN ({}) ORDER BY created_at ASC",
            ATTACHMENT_COLS, placeholders
        ))?;
        let rows = stmt.query_map(params_from_iter(ids.iter()), map_attachment)?;
        for row in rows {
            let a = row?;
            if let Some(mid) = a.message_id {
                map.entry(mid).or_default().push(a);
            }
        }
        Ok(map)
    }

    fn hydrate_messages(&self, conn: &Connection, messages: &mut [MessageDto]) -> rusqlite::Result<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let ids: Vec<i64> = messages.iter().map(|m| m.id).collect();
        let deleted: HashSet<i64> = messages
            .iter()
            .filter(|m| m.deleted_at.is_some())
            .map(|m| m.id)
            .collect();
        let live_ids: Vec<i64> = ids.iter().copied().filter(|id| !deleted.contains(id)).collect();

        let mut attachments = self.attachments_for_messages(conn, &live_ids)?;
        for m in messages.iter_mut() {
            if let Some(list) = attachments.remove(&m.id) {
                m.attachments = list.into_iter().map(|a| a.dto()).collect();
            }
        }

        // Reactions (only for live messages), aggregated with participating users.
        let mut reaction_map: HashMap<i64, HashMap<String, Vec<UserBrief>>> = HashMap::new();
        if !live_ids.is_empty() {
            let placeholders = live_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let mut stmt = conn.prepare(&format!(
                "SELECT r.message_id, r.emoji, u.id, u.username, u.display_name, u.avatar_color,
                        u.avatar_image_id, u.accent_color
                 FROM message_reactions r JOIN users u ON u.id = r.user_id
                 WHERE r.message_id IN ({}) ORDER BY r.created_at ASC",
                placeholders
            ))?;
            let rows = stmt.query_map(params_from_iter(live_ids.iter()), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    make_brief(r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?),
                ))
            })?;
            for row in rows {
                let (mid, emoji, user) = row?;
                reaction_map
                    .entry(mid)
                    .or_default()
                    .entry(emoji)
                    .or_default()
                    .push(user);
            }
        }
        for m in messages.iter_mut() {
            if let Some(map) = reaction_map.remove(&m.id) {
                let mut reactions: Vec<ReactionDto> = Vec::with_capacity(map.len());
                for (emoji, users) in map {
                    let custom_emoji = match emoji.strip_prefix("ce:") {
                        Some(id) => Self::emoji_by_id_conn(conn, id)?
                            .filter(|e| e.enabled)
                            .map(|e| e.dto()),
                        None => None,
                    };
                    reactions.push(ReactionDto {
                        emoji,
                        count: users.len() as i64,
                        users,
                        custom_emoji,
                    });
                }
                reactions.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.emoji.cmp(&b.emoji)));
                m.reactions = reactions;
            }
        }

        // Reply previews (including deleted originals as tombstones).
        let reply_ids: Vec<i64> = messages
            .iter()
            .filter_map(|m| m.reply_to_id)
            .filter(|id| !ids.contains(id))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let mut previews: HashMap<i64, ReplyPreviewDto> = HashMap::new();
        for m in messages.iter() {
            let deleted = m.deleted_at.is_some();
            previews.insert(
                m.id,
                ReplyPreviewDto {
                    id: m.id,
                    channel_id: m.channel_id.clone(),
                    user: m.user.clone(),
                    content: if deleted { String::new() } else { m.content.clone() },
                    deleted,
                    attachments: if deleted { Vec::new() } else { m.attachments.clone() },
                },
            );
        }
        if !reply_ids.is_empty() {
            let placeholders = reply_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let mut stmt = conn.prepare(&format!(
                "SELECT m.id, m.channel_id, m.content, m.deleted_at, u.id, u.username,
                        u.display_name, u.avatar_color, u.avatar_image_id, u.accent_color
                 FROM messages m JOIN users u ON u.id = m.user_id
                 WHERE m.id IN ({})",
                placeholders
            ))?;
            let rows = stmt.query_map(params_from_iter(reply_ids.iter()), |r| {
                let deleted_at: Option<String> = r.get(3)?;
                let content: String = r.get(2)?;
                Ok(ReplyPreviewDto {
                    id: r.get(0)?,
                    channel_id: r.get(1)?,
                    content: if deleted_at.is_some() { String::new() } else { content },
                    deleted: deleted_at.is_some(),
                    attachments: Vec::new(),
                    user: make_brief(r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?),
                })
            })?;
            for row in rows {
                let p = row?;
                previews.insert(p.id, p);
            }
            // Attach metadata for replied-to messages (used by GIF previews).
            let reply_attachments = self.attachments_for_messages(conn, &reply_ids)?;
            for (rid, list) in reply_attachments {
                if let Some(p) = previews.get_mut(&rid) {
                    if !p.deleted {
                        p.attachments = list.into_iter().map(|a| a.dto()).collect();
                    }
                }
            }
        }
        for m in messages.iter_mut() {
            if let Some(rid) = m.reply_to_id {
                m.reply_preview = previews.get(&rid).cloned();
            }
        }

        // Structured mentions.
        let mut mentions: HashMap<i64, Vec<String>> = HashMap::new();
        if !live_ids.is_empty() {
            let placeholders = live_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let mut stmt = conn.prepare(&format!(
                "SELECT message_id, user_id FROM message_mentions WHERE message_id IN ({})
                 ORDER BY user_id ASC",
                placeholders
            ))?;
            let rows = stmt.query_map(params_from_iter(live_ids.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (mid, uid) = row?;
                mentions.entry(mid).or_default().push(uid);
            }
        }
        for m in messages.iter_mut() {
            if let Some(list) = mentions.remove(&m.id) {
                m.mentioned_user_ids = list;
            }
        }
        Ok(())
    }

    fn fetch_message(conn: &Connection, id: i64) -> rusqlite::Result<MessageDto> {
        let mut msg = conn.query_row(
            &format!("{MESSAGE_SELECT} WHERE m.id = ?1"),
            params![id],
            map_message,
        )?;
        // Hydration needs &Db; this helper is only used from methods that then
        // call `hydrate_messages` themselves. Return the bare row here.
        let _ = &mut msg;
        Ok(msg)
    }

    /// Replace enabled `:shortcode:` tokens in outgoing message content with
    /// stable `<ce:id>` references. Unknown shortcodes stay as literal text.
    fn normalize_emoji_tokens(conn: &Connection, content: &str) -> rusqlite::Result<String> {
        let bytes = content.as_bytes();
        let mut out = String::with_capacity(content.len());
        let mut cache: HashMap<String, Option<String>> = HashMap::new();
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b':' {
                let mut j = i + 1;
                while j < bytes.len() && j < i + 34 {
                    let b = bytes[j];
                    if b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' {
                        j += 1;
                    } else {
                        break;
                    }
                }
                if j > i + 2 && j < bytes.len() && bytes[j] == b':' && bytes[i + 1].is_ascii_lowercase() {
                    let code = &content[i + 1..j];
                    let id = match cache.get(code) {
                        Some(v) => v.clone(),
                        None => {
                            let found: Option<String> = conn
                                .query_row(
                                    "SELECT id FROM custom_emojis WHERE shortcode = ?1 COLLATE NOCASE AND enabled = 1",
                                    params![code],
                                    |r| r.get(0),
                                )
                                .optional()?;
                            cache.insert(code.to_string(), found.clone());
                            found
                        }
                    };
                    if let Some(id) = id {
                        out.push_str("<ce:");
                        out.push_str(&id);
                        out.push('>');
                        i = j + 1;
                        continue;
                    }
                }
            }
            let ch = content[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        Ok(out)
    }

    fn sync_mentions(
        conn: &Connection,
        message_id: i64,
        content: &str,
        author_id: &str,
    ) -> rusqlite::Result<Vec<String>> {
        conn.execute("DELETE FROM message_mentions WHERE message_id = ?1", params![message_id])?;
        let mut inserted: Vec<String> = Vec::new();
        for token in message_mentions(content) {
            let user_id: Option<String> = if let Some(name) = token.strip_prefix('@') {
                conn.query_row(
                    "SELECT id FROM users WHERE username = ?1 COLLATE NOCASE AND banned_at IS NULL AND kicked_at IS NULL AND id != ?2",
                    params![name, super::models::MUSIC_BOT_ID],
                    |r| r.get(0),
                )
                .optional()?
            } else {
                conn.query_row(
                    "SELECT id FROM users WHERE id = ?1 AND banned_at IS NULL AND kicked_at IS NULL AND id != ?2",
                    params![token, super::models::MUSIC_BOT_ID],
                    |r| r.get(0),
                )
                .optional()?
            };
            if let Some(uid) = user_id {
                if uid != author_id && !inserted.contains(&uid) {
                    conn.execute(
                        "INSERT OR IGNORE INTO message_mentions(message_id, user_id) VALUES (?1, ?2)",
                        params![message_id, uid],
                    )?;
                    inserted.push(uid);
                }
            }
        }
        Ok(inserted)
    }

    /// Creates a message. Returns `(message, created)` where `created == false`
    /// means an idempotent duplicate (same client_id) was found.
    pub fn create_message(
        &self,
        channel_id: &str,
        user_id: &str,
        content: &str,
        client_id: &str,
        attachment_ids: &[String],
        reply_to_id: Option<i64>,
    ) -> Result<(MessageDto, bool), MessageError> {
        let content = content.trim();
        if content.chars().count() > 4000 {
            return Err(MessageError::Invalid("message is too long (max 4000 characters)".into()));
        }
        if client_id.trim().is_empty() || client_id.len() > 100 {
            return Err(MessageError::Invalid("invalid client_id".into()));
        }
        if attachment_ids.len() > 10 {
            return Err(MessageError::Invalid("too many attachments (max 10)".into()));
        }
        if content.is_empty() && attachment_ids.is_empty() {
            return Err(MessageError::Invalid("message is empty".into()));
        }

        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let channel: Option<String> = tx
            .query_row(
                "SELECT kind FROM channels WHERE id = ?1 AND deleted_at IS NULL",
                params![channel_id],
                |r| r.get(0),
            )
            .optional()?;
        match channel.as_deref() {
            Some("text") => {}
            _ => return Err(MessageError::Invalid("channel not found".into())),
        }

        // Idempotency: a repeated client_id returns the original message,
        // but only for the same author in the same channel.
        let existing: Option<(i64, String, String)> = tx
            .query_row(
                "SELECT id, user_id, channel_id FROM messages WHERE client_id = ?1",
                params![client_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((id, owner, existing_channel)) = existing {
            if owner != user_id || existing_channel != channel_id {
                return Err(MessageError::Invalid("client_id already used".into()));
            }
            let mut msg = Self::fetch_message(&tx, id)?;
            self.hydrate_messages(&tx, std::slice::from_mut(&mut msg))?;
            return Ok((msg, false));
        }

        if let Some(reply_id) = reply_to_id {
            let target: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT channel_id, deleted_at FROM messages WHERE id = ?1",
                    params![reply_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match target {
                Some((cid, None)) if cid == channel_id => {}
                Some(_) => return Err(MessageError::Invalid("the replied message is unavailable".into())),
                None => return Err(MessageError::Invalid("the replied message was not found".into())),
            }
        }

        let mut seen = HashSet::new();
        for aid in attachment_ids {
            if !seen.insert(aid) {
                return Err(MessageError::Invalid("duplicate attachment".into()));
            }
            let ok: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM attachments a
                     WHERE a.id = ?1 AND a.uploader_id = ?2 AND a.message_id IS NULL
                       AND NOT EXISTS (SELECT 1 FROM dm_attachments d WHERE d.attachment_id = a.id)",
                    params![aid, user_id],
                    |r| r.get(0),
                )
                .optional()?;
            if ok.is_none() {
                return Err(MessageError::Invalid("attachment is invalid or already used".into()));
            }
        }

        let created_at = now_iso();
        let normalized = Self::normalize_emoji_tokens(&tx, content)?;
        let content = normalized.as_str();
        tx.execute(
            "INSERT INTO messages(channel_id, user_id, content, client_id, created_at, reply_to_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![channel_id, user_id, content, client_id, created_at, reply_to_id],
        )?;
        let msg_id = tx.last_insert_rowid();
        for aid in attachment_ids {
            let changed = tx.execute(
                "UPDATE attachments SET message_id = ?1
                 WHERE id = ?2 AND uploader_id = ?3 AND message_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM dm_attachments d WHERE d.attachment_id = attachments.id)",
                params![msg_id, aid, user_id],
            )?;
            if changed != 1 {
                return Err(MessageError::Invalid("attachment is invalid or already used".into()));
            }
        }
        Self::sync_mentions(&tx, msg_id, content, user_id)?;
        let mut msg = Self::fetch_message(&tx, msg_id)?;
        self.hydrate_messages(&tx, std::slice::from_mut(&mut msg))?;
        tx.commit()?;
        Ok((msg, true))
    }

    /// Inserts a server-authored music bot reply. Bot replies are allowed in
    /// both text and voice channels (voice channels have no member messages),
    /// never create mentions and are attributed to the hidden bot user row
    /// installed by the v4 migration.
    pub fn create_bot_message(
        &self,
        channel_id: &str,
        content: &str,
    ) -> Result<MessageDto, MessageError> {
        let mut clean: String = content
            .chars()
            .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
            .take(3900)
            .collect();
        clean = clean.trim().to_string();
        if clean.is_empty() {
            clean = "…".to_string();
        }
        let client_id = format!("bot-{}", uuid::Uuid::new_v4().simple());
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let channel: Option<String> = tx
            .query_row(
                "SELECT kind FROM channels WHERE id = ?1 AND deleted_at IS NULL",
                params![channel_id],
                |r| r.get(0),
            )
            .optional()?;
        match channel.as_deref() {
            Some("text") | Some("voice") => {}
            _ => return Err(MessageError::Invalid("channel not found".into())),
        }
        let created_at = now_iso();
        tx.execute(
            "INSERT INTO messages(channel_id, user_id, content, client_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                channel_id,
                super::models::MUSIC_BOT_ID,
                clean,
                client_id,
                created_at
            ],
        )?;
        let msg_id = tx.last_insert_rowid();
        let mut msg = Self::fetch_message(&tx, msg_id)?;
        self.hydrate_messages(&tx, std::slice::from_mut(&mut msg))?;
        tx.commit()?;
        Ok(msg)
    }

    pub fn edit_message(
        &self,
        message_id: i64,
        user_id: &str,
        content: &str,
    ) -> Result<MessageDto, MessageError> {
        let content = content.trim();
        if content.is_empty() {
            return Err(MessageError::Invalid("message is empty".into()));
        }
        if content.chars().count() > 4000 {
            return Err(MessageError::Invalid("message is too long (max 4000 characters)".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT user_id, deleted_at FROM messages WHERE id = ?1",
                params![message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((owner, deleted_at)) = row else { return Err(MessageError::NotFound) };
        if deleted_at.is_some() {
            return Err(MessageError::Invalid("message is deleted".into()));
        }
        if owner != user_id {
            return Err(MessageError::Forbidden("you can only edit your own messages".into()));
        }
        let normalized = Self::normalize_emoji_tokens(&tx, content)?;
        let content = normalized.as_str();
        tx.execute(
            "UPDATE messages SET content = ?1, edited_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
            params![content, now_iso(), message_id],
        )?;
        Self::sync_mentions(&tx, message_id, content, user_id)?;
        let mut msg = Self::fetch_message(&tx, message_id)?;
        self.hydrate_messages(&tx, std::slice::from_mut(&mut msg))?;
        tx.commit()?;
        Ok(msg)
    }

    pub fn delete_message(
        &self,
        message_id: i64,
        actor_id: &str,
        allow_own: bool,
        allow_others: bool,
    ) -> Result<(String, bool), MessageError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String, Option<String>)> = tx
            .query_row(
                "SELECT channel_id, user_id, deleted_at FROM messages WHERE id = ?1",
                params![message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((channel_id, owner, deleted_at)) = row else { return Err(MessageError::NotFound) };
        if deleted_at.is_some() {
            return Ok((channel_id, false));
        }
        if owner == actor_id {
            if !allow_own {
                return Err(MessageError::Forbidden("you cannot delete your messages in this channel".into()));
            }
        } else if !allow_others {
            return Err(MessageError::Forbidden("you cannot delete other users' messages".into()));
        }
        tx.execute(
            "UPDATE messages SET content = '', deleted_at = ?1, deleted_by = ?2 WHERE id = ?3",
            params![now_iso(), actor_id, message_id],
        )?;
        tx.execute("DELETE FROM message_reactions WHERE message_id = ?1", params![message_id])?;
        tx.execute("DELETE FROM message_mentions WHERE message_id = ?1", params![message_id])?;
        tx.commit()?;
        Ok((channel_id, true))
    }

    pub fn message_channel(&self, message_id: i64) -> rusqlite::Result<Option<String>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT channel_id FROM messages WHERE id = ?1",
            params![message_id],
            |r| r.get(0),
        )
        .optional()
    }

    /// Returns `(channel_id, author_id, deleted)` for a message.
    pub fn message_meta(&self, message_id: i64) -> rusqlite::Result<Option<(String, String, bool)>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT channel_id, user_id, deleted_at FROM messages WHERE id = ?1",
            params![message_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, Option<String>>(2)?.is_some())),
        )
        .optional()
    }

    pub fn unread_for_channel_pub(
        &self,
        user_id: &str,
        channel_id: &str,
    ) -> rusqlite::Result<Option<UnreadDto>> {
        let conn = self.conn();
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM channels WHERE id = ?1 AND deleted_at IS NULL",
                params![channel_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(None);
        }
        Self::unread_for_channel(&conn, user_id, channel_id).map(Some)
    }

    pub fn toggle_reaction(
        &self,
        message_id: i64,
        user_id: &str,
        emoji: &str,
    ) -> Result<(String, Vec<ReactionDto>), MessageError> {
        let emoji = emoji.trim();
        if let Some(cid) = emoji.strip_prefix("ce:") {
            if cid.is_empty()
                || cid.len() > 64
                || !cid
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-')
            {
                return Err(MessageError::Invalid("invalid reaction".into()));
            }
        } else if emoji.starts_with(':')
            && emoji.ends_with(':')
            && emoji.len() >= 4
            && emoji[1..emoji.len() - 1]
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        {
            // Shortcode syntax is never accepted as a reaction key: custom emoji
            // reactions must reference the stable `ce:<id>` identifier so
            // renames cannot break existing reactions.
            return Err(MessageError::Invalid("invalid reaction".into()));
        } else if emoji.is_empty()
            || emoji.chars().count() > 8
            || emoji.len() > 32
            || emoji.chars().any(|c| c.is_control())
            || emoji.starts_with("<ce:")
        {
            return Err(MessageError::Invalid("invalid reaction".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT channel_id, deleted_at FROM messages WHERE id = ?1",
                params![message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((channel_id, deleted_at)) = row else { return Err(MessageError::NotFound) };
        if deleted_at.is_some() {
            return Err(MessageError::Invalid("message is deleted".into()));
        }
        if let Some(cid) = emoji.strip_prefix("ce:") {
            let available: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM custom_emojis WHERE id = ?1 AND enabled = 1",
                    params![cid],
                    |r| r.get(0),
                )
                .optional()?;
            if available.is_none() {
                return Err(MessageError::Invalid("emoji is not available".into()));
            }
        }
        let existing: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM message_reactions WHERE message_id = ?1 AND user_id = ?2 AND emoji = ?3",
                params![message_id, user_id, emoji],
                |r| r.get(0),
            )
            .optional()?;
        if existing.is_some() {
            tx.execute(
                "DELETE FROM message_reactions WHERE message_id = ?1 AND user_id = ?2 AND emoji = ?3",
                params![message_id, user_id, emoji],
            )?;
        } else {
            tx.execute(
                "INSERT INTO message_reactions(message_id, user_id, emoji, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![message_id, user_id, emoji, now_iso()],
            )?;
        }
        let reactions = Self::reactions_for(&tx, message_id)?;
        tx.commit()?;
        Ok((channel_id, reactions))
    }

    pub fn remove_reaction(
        &self,
        message_id: i64,
        user_id: &str,
        emoji: &str,
    ) -> Result<(String, Vec<ReactionDto>), MessageError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let channel_id: Option<String> = tx
            .query_row(
                "SELECT channel_id FROM messages WHERE id = ?1 AND deleted_at IS NULL",
                params![message_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(channel_id) = channel_id else { return Err(MessageError::NotFound) };
        tx.execute(
            "DELETE FROM message_reactions WHERE message_id = ?1 AND user_id = ?2 AND emoji = ?3",
            params![message_id, user_id, emoji.trim()],
        )?;
        let reactions = Self::reactions_for(&tx, message_id)?;
        tx.commit()?;
        Ok((channel_id, reactions))
    }

    pub fn latest_message_id(&self, channel_id: &str) -> rusqlite::Result<i64> {
        let conn = self.conn();
        conn.query_row(
            "SELECT COALESCE(MAX(id), 0) FROM messages WHERE channel_id = ?1",
            params![channel_id],
            |r| r.get(0),
        )
    }

    pub fn reactions_for(
        conn: &Connection,
        message_id: i64,
    ) -> rusqlite::Result<Vec<ReactionDto>> {
        let mut stmt = conn.prepare(
            "SELECT r.emoji, u.id, u.username, u.display_name, u.avatar_color,
                    u.avatar_image_id, u.accent_color
             FROM message_reactions r JOIN users u ON u.id = r.user_id
             WHERE r.message_id = ?1 ORDER BY r.created_at ASC",
        )?;
        let rows = stmt.query_map(params![message_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                make_brief(r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?),
            ))
        })?;
        let mut map: HashMap<String, Vec<UserBrief>> = HashMap::new();
        for row in rows {
            let (emoji, user) = row?;
            map.entry(emoji).or_default().push(user);
        }
        let mut reactions: Vec<ReactionDto> = Vec::with_capacity(map.len());
        for (emoji, users) in map {
            let custom_emoji = match emoji.strip_prefix("ce:") {
                Some(id) => Self::emoji_by_id_conn(conn, id)?
                    .filter(|e| e.enabled)
                    .map(|e| e.dto()),
                None => None,
            };
            reactions.push(ReactionDto {
                emoji,
                count: users.len() as i64,
                users,
                custom_emoji,
            });
        }
        reactions.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.emoji.cmp(&b.emoji)));
        Ok(reactions)
    }

    pub fn set_pin(&self, message_id: i64, actor_id: &str, pinned: bool) -> Result<MessageDto, MessageError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT channel_id, deleted_at FROM messages WHERE id = ?1",
                params![message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((_channel, deleted_at)) = row else { return Err(MessageError::NotFound) };
        if deleted_at.is_some() && pinned {
            return Err(MessageError::Invalid("deleted messages cannot be pinned".into()));
        }
        if pinned {
            tx.execute(
                "UPDATE messages SET pinned_at = ?1, pinned_by = ?2 WHERE id = ?3",
                params![now_iso(), actor_id, message_id],
            )?;
        } else {
            tx.execute(
                "UPDATE messages SET pinned_at = NULL, pinned_by = NULL WHERE id = ?1",
                params![message_id],
            )?;
        }
        let mut msg = Self::fetch_message(&tx, message_id)?;
        self.hydrate_messages(&tx, std::slice::from_mut(&mut msg))?;
        tx.commit()?;
        Ok(msg)
    }

    pub fn pinned_messages(&self, channel_id: &str) -> rusqlite::Result<Vec<MessageDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "{MESSAGE_SELECT} WHERE m.channel_id = ?1 AND m.pinned_at IS NOT NULL
             AND m.deleted_at IS NULL ORDER BY m.pinned_at DESC LIMIT 100"
        ))?;
        let rows = stmt.query_map(params![channel_id], map_message)?;
        let mut messages: Vec<MessageDto> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        self.hydrate_messages(&conn, &mut messages)?;
        Ok(messages)
    }

    // ----------------------------------------------------------- read state

    fn unread_for_channel(
        conn: &Connection,
        user_id: &str,
        channel_id: &str,
    ) -> rusqlite::Result<UnreadDto> {
        conn.query_row(
            "SELECT c.id, COALESCE(r.last_read_message_id, 0),
                (SELECT COUNT(*) FROM messages m
                  WHERE m.channel_id = c.id AND m.id > COALESCE(r.last_read_message_id, 0)
                    AND m.deleted_at IS NULL AND m.user_id != ?1),
                (SELECT COUNT(*) FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
                  WHERE mm.user_id = ?1 AND m.channel_id = c.id
                    AND m.id > COALESCE(r.last_read_message_id, 0) AND m.deleted_at IS NULL),
                (SELECT MIN(m.id) FROM messages m
                  WHERE m.channel_id = c.id AND m.id > COALESCE(r.last_read_message_id, 0)
                    AND m.deleted_at IS NULL AND m.user_id != ?1),
                (SELECT MAX(mm.message_id) FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
                  WHERE mm.user_id = ?1 AND m.channel_id = c.id AND m.deleted_at IS NULL)
             FROM channels c LEFT JOIN read_state r ON r.channel_id = c.id AND r.user_id = ?1
             WHERE c.id = ?2 AND c.deleted_at IS NULL",
            params![user_id, channel_id],
            |r| {
                Ok(UnreadDto {
                    channel_id: r.get(0)?,
                    last_read_message_id: r.get(1)?,
                    unread: r.get(2)?,
                    mentions: r.get(3)?,
                    first_unread_id: r.get(4)?,
                    latest_mention_id: r.get(5)?,
                })
            },
        )
    }

    pub fn unread_for_user(&self, user_id: &str) -> rusqlite::Result<Vec<UnreadDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT c.id, COALESCE(r.last_read_message_id, 0),
                (SELECT COUNT(*) FROM messages m
                  WHERE m.channel_id = c.id AND m.id > COALESCE(r.last_read_message_id, 0)
                    AND m.deleted_at IS NULL AND m.user_id != ?1),
                (SELECT COUNT(*) FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
                  WHERE mm.user_id = ?1 AND m.channel_id = c.id
                    AND m.id > COALESCE(r.last_read_message_id, 0) AND m.deleted_at IS NULL),
                (SELECT MIN(m.id) FROM messages m
                  WHERE m.channel_id = c.id AND m.id > COALESCE(r.last_read_message_id, 0)
                    AND m.deleted_at IS NULL AND m.user_id != ?1),
                (SELECT MAX(mm.message_id) FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
                  WHERE mm.user_id = ?1 AND m.channel_id = c.id AND m.deleted_at IS NULL)
             FROM channels c LEFT JOIN read_state r ON r.channel_id = c.id AND r.user_id = ?1
             WHERE c.deleted_at IS NULL AND c.kind = 'text'
             ORDER BY c.position ASC, c.id ASC",
        )?;
        let rows = stmt.query_map(params![user_id], |r| {
            Ok(UnreadDto {
                channel_id: r.get(0)?,
                last_read_message_id: r.get(1)?,
                unread: r.get(2)?,
                mentions: r.get(3)?,
                first_unread_id: r.get(4)?,
                latest_mention_id: r.get(5)?,
            })
        })?;
        rows.collect()
    }

    pub fn mark_read(
        &self,
        user_id: &str,
        channel_id: &str,
        message_id: i64,
    ) -> rusqlite::Result<UnreadDto> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let max_id: i64 = tx.query_row(
            "SELECT COALESCE(MAX(id), 0) FROM messages WHERE channel_id = ?1",
            params![channel_id],
            |r| r.get(0),
        )?;
        let target = message_id.max(0).min(max_id);
        tx.execute(
            "INSERT INTO read_state(user_id, channel_id, last_read_message_id, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id, channel_id) DO UPDATE SET
                last_read_message_id = MAX(read_state.last_read_message_id, excluded.last_read_message_id),
                updated_at = excluded.updated_at",
            params![user_id, channel_id, target, now_iso()],
        )?;
        let row = Self::unread_for_channel(&tx, user_id, channel_id)?;
        tx.commit()?;
        Ok(row)
    }

    pub fn inbox(&self, user_id: &str) -> rusqlite::Result<Vec<InboxChannelDto>> {
        let unread = self.unread_for_user(user_id)?;
        let conn = self.conn();
        let mut out = Vec::new();
        for u in unread {
            if u.unread == 0 && u.mentions == 0 {
                continue;
            }
            let channel: Option<(String, String)> = conn
                .query_row(
                    "SELECT name, kind FROM channels WHERE id = ?1 AND deleted_at IS NULL",
                    params![u.channel_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((name, kind)) = channel else { continue };
            let mut content: Option<String> = None;
            let mut user: Option<UserBrief> = None;
            let mut at: Option<String> = None;
            if let Some(mid) = u.latest_mention_id {
                let row: Option<(String, Option<String>, String, String, String, String, String, Option<String>, String)> = conn
                    .query_row(
                        "SELECT m.content, m.deleted_at, m.created_at, u.id, u.username, u.display_name, u.avatar_color,
                                u.avatar_image_id, u.accent_color
                         FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?1",
                        params![mid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)),
                    )
                    .optional()?;
                if let Some((c, deleted, created, uid, uname, dname, color, avatar_id, accent)) = row {
                    if deleted.is_none() {
                        content = Some(c.chars().take(180).collect());
                        at = Some(created);
                        user = Some(make_brief(uid, uname, dname, color, avatar_id, accent));
                    }
                }
            }
            out.push(InboxChannelDto {
                channel_id: u.channel_id,
                channel_name: name,
                channel_kind: kind,
                unread: u.unread,
                mentions: u.mentions,
                first_unread_id: u.first_unread_id,
                latest_mention_id: u.latest_mention_id,
                latest_mention_content: content,
                latest_mention_user: user,
                latest_mention_at: at,
            });
        }
        out.sort_by(|a, b| b.mentions.cmp(&a.mentions).then_with(|| b.unread.cmp(&a.unread)));
        Ok(out)
    }

    // --------------------------------------------------------------- search

    pub fn search_messages(
        &self,
        allowed_channels: &[String],
        query: &str,
        channel_filter: Option<&str>,
        sender: Option<&str>,
        from_date: Option<&str>,
        to_date: Option<&str>,
        limit: usize,
    ) -> rusqlite::Result<Vec<SearchHitDto>> {
        if allowed_channels.is_empty() {
            return Ok(Vec::new());
        }
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        if fts_query(query).is_empty() {
            return Ok(Vec::new());
        }
        let mut channels: Vec<String> = allowed_channels.to_vec();
        if let Some(filter) = channel_filter {
            if !channels.iter().any(|c| c == filter) {
                return Ok(Vec::new());
            }
            channels = vec![filter.to_string()];
        }
        let limit = limit.clamp(1, 100) as i64;
        let in_clause = channels.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let conn = self.conn();

        let build = |fts: bool| -> String {
            let mut sql = if fts {
                format!(
                    "SELECT m.id, m.channel_id, c.name, m.content, m.created_at, m.edited_at,
                            m.reply_to_id, u.id, u.username, u.display_name, u.avatar_color,
                            u.avatar_image_id, u.accent_color,
                            snippet(messages_fts, 3, '', '', '…', 18)
                     FROM messages_fts JOIN messages m ON m.id = CAST(messages_fts.message_id AS INTEGER)
                     JOIN users u ON u.id = m.user_id JOIN channels c ON c.id = m.channel_id
                     WHERE messages_fts MATCH ? AND m.deleted_at IS NULL AND c.deleted_at IS NULL
                       AND m.channel_id IN ({in_clause})"
                )
            } else {
                format!(
                    "SELECT m.id, m.channel_id, c.name, m.content, m.created_at, m.edited_at,
                            m.reply_to_id, u.id, u.username, u.display_name, u.avatar_color,
                            u.avatar_image_id, u.accent_color, m.content
                     FROM messages m JOIN users u ON u.id = m.user_id
                     JOIN channels c ON c.id = m.channel_id
                     WHERE m.content LIKE ? ESCAPE '\\' AND m.deleted_at IS NULL AND c.deleted_at IS NULL
                       AND m.channel_id IN ({in_clause})"
                )
            };
            if sender.is_some() {
                sql.push_str(" AND m.user_id = ?");
            }
            if from_date.is_some() {
                sql.push_str(" AND substr(m.created_at, 1, 10) >= ?");
            }
            if to_date.is_some() {
                sql.push_str(" AND substr(m.created_at, 1, 10) <= ?");
            }
            sql.push_str(" ORDER BY m.id DESC LIMIT ?");
            sql
        };

        let run = |fts: bool| -> rusqlite::Result<Vec<SearchHitDto>> {
            let sql = build(fts);
            let mut params_vec: Vec<Value> = Vec::new();
            params_vec.push(Value::Text(if fts { fts_query(query) } else { like_pattern(query) }));
            for c in &channels {
                params_vec.push(Value::Text(c.clone()));
            }
            if let Some(sender) = sender {
                params_vec.push(Value::Text(sender.to_string()));
            }
            if let Some(from) = from_date {
                params_vec.push(Value::Text(from.to_string()));
            }
            if let Some(to) = to_date {
                params_vec.push(Value::Text(to.to_string()));
            }
            params_vec.push(Value::Integer(limit));
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(params_vec.iter()), |r| {
                Ok(SearchHitDto {
                    id: r.get(0)?,
                    channel_id: r.get(1)?,
                    channel_name: r.get(2)?,
                    content: r.get(3)?,
                    created_at: r.get(4)?,
                    edited_at: r.get(5)?,
                    reply_to_id: r.get(6)?,
                    user: make_brief(r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?),
                    snippet: r.get(13)?,
                })
            })?;
            rows.collect()
        };

        if self.fts_enabled.load(Ordering::Relaxed) {
            match run(true) {
                Ok(v) => Ok(v),
                Err(e) => {
                    tracing::warn!("FTS search failed, using LIKE fallback: {e}");
                    run(false)
                }
            }
        } else {
            run(false)
        }
    }

    // -------------------------------------------------------------- invites

    pub fn create_invite(&self, created_by: &str) -> rusqlite::Result<String> {
        self.create_invite_with(created_by, None, Some(1), None)
    }

    pub fn create_invite_with(
        &self,
        created_by: &str,
        expires_at: Option<i64>,
        max_uses: Option<i64>,
        note: Option<&str>,
    ) -> rusqlite::Result<String> {
        let conn = self.conn();
        for _ in 0..20 {
            let code = new_invite_code();
            let res = conn.execute(
                "INSERT OR IGNORE INTO invites(code, created_by, created_at, expires_at, max_uses, uses, note)
                 VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
                params![code, created_by, now_iso(), expires_at, max_uses, note],
            )?;
            if res == 1 {
                return Ok(code);
            }
        }
        Err(rusqlite::Error::ExecuteReturnedResults)
    }

    pub fn ensure_active_invite(&self, created_by: &str) -> rusqlite::Result<String> {
        let conn = self.conn();
        let existing: Option<String> = conn
            .query_row(
                "SELECT code FROM invites
                 WHERE revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ?1)
                   AND (max_uses IS NULL OR uses < max_uses)
                 ORDER BY created_at DESC LIMIT 1",
                params![now_secs()],
                |r| r.get(0),
            )
            .optional()?;
        drop(conn);
        match existing {
            Some(c) => Ok(c),
            None => self.create_invite(created_by),
        }
    }

    pub fn list_active_invites(&self) -> rusqlite::Result<Vec<InviteDto>> {
        self.list_invites(true)
    }

    pub fn list_invites(&self, active_only: bool) -> rusqlite::Result<Vec<InviteDto>> {
        let conn = self.conn();
        let sql = format!(
            "SELECT i.code, i.created_at, i.expires_at, i.max_uses, i.uses, i.revoked_at,
                    COALESCE(u.display_name, '')
             FROM invites i LEFT JOIN users u ON u.id = i.created_by
             {}
             ORDER BY i.created_at DESC LIMIT 200",
            if active_only {
                "WHERE i.revoked_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > strftime('%s','now')) AND (i.max_uses IS NULL OR i.uses < i.max_uses)"
            } else {
                ""
            }
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |r| {
            let uses: i64 = r.get(4)?;
            let max_uses: Option<i64> = r.get(3)?;
            let expires_at: Option<i64> = r.get(2)?;
            let revoked_at: Option<String> = r.get(5)?;
            Ok(InviteDto {
                code: r.get(0)?,
                created_at: r.get(1)?,
                expires_at,
                max_uses,
                uses,
                revoked_at: revoked_at.clone(),
                state: invite_state(uses, max_uses, expires_at, revoked_at.is_some()),
                created_by_name: Some(r.get(6)?),
            })
        })?;
        rows.collect()
    }

    pub fn revoke_invite(&self, code: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE invites SET revoked_at = ?1 WHERE code = ?2 AND revoked_at IS NULL",
            params![now_iso(), code.trim().to_ascii_uppercase()],
        )?;
        Ok(n > 0)
    }

    // ------------------------------------------------------------- moderation

    pub fn log_moderation(
        &self,
        action: &str,
        actor_id: &str,
        target_id: Option<&str>,
        target_name: Option<&str>,
        reason: Option<&str>,
        details: Option<&str>,
    ) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO moderation_events(action, actor_id, target_id, target_name, reason, created_at, details)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![action, actor_id, target_id, target_name, reason, now_iso(), details],
        )?;
        Ok(())
    }

    pub fn list_moderation(&self, limit: usize) -> rusqlite::Result<Vec<ModerationEventDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT e.id, e.action, e.actor_id, COALESCE(a.display_name, ''),
                    e.target_id, e.target_name, e.reason, e.created_at, e.details
             FROM moderation_events e LEFT JOIN users a ON a.id = e.actor_id
             ORDER BY e.id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 500) as i64], |r| {
            Ok(ModerationEventDto {
                id: r.get(0)?,
                action: r.get(1)?,
                actor_id: r.get(2)?,
                actor_name: r.get(3)?,
                target_id: r.get(4)?,
                target_name: r.get(5)?,
                reason: r.get(6)?,
                created_at: r.get(7)?,
                details: r.get(8)?,
            })
        })?;
        rows.collect()
    }

    pub fn kick_user(&self, user_id: &str, actor_id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE users SET kicked_at = ?1, kicked_by = ?2 WHERE id = ?3 AND is_owner = 0",
            params![now_iso(), actor_id, user_id],
        )?;
        Ok(n == 1)
    }

    pub fn ban_user(
        &self,
        user_id: &str,
        actor_id: &str,
        reason: Option<&str>,
    ) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE users SET banned_at = ?1, banned_by = ?2, ban_reason = ?3,
                kicked_at = ?1, kicked_by = ?2
             WHERE id = ?4 AND is_owner = 0",
            params![now_iso(), actor_id, reason, user_id],
        )?;
        Ok(n == 1)
    }

    pub fn unban_user(&self, user_id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let n = conn.execute(
            "UPDATE users SET banned_at = NULL, banned_by = NULL, ban_reason = NULL,
                kicked_at = NULL, kicked_by = NULL
             WHERE id = ?1",
            params![user_id],
        )?;
        Ok(n == 1)
    }

    /// Atomically lift a ban while respecting the membership limit. Kicked-only
    /// accounts are never silently restored here: rejoining requires an
    /// invitation (which also checks capacity inside `register_with_invite`).
    pub fn unban_user_checked(
        &self,
        user_id: &str,
        fallback_limit: usize,
    ) -> rusqlite::Result<UnbanOutcome> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT banned_at, kicked_at FROM users WHERE id = ?1 AND id != ?2",
                params![user_id, super::models::MUSIC_BOT_ID],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((banned_at, kicked_at)) = row else {
            return Ok(UnbanOutcome::NotFound);
        };
        if banned_at.is_some() {
            let limit = Self::member_limit_tx(&tx, fallback_limit)?;
            let active: i64 = tx.query_row(
                "SELECT COUNT(*) FROM users
                 WHERE id != ?1 AND banned_at IS NULL AND kicked_at IS NULL",
                params![super::models::MUSIC_BOT_ID],
                |r| r.get(0),
            )?;
            if active as usize >= limit {
                return Ok(UnbanOutcome::Full);
            }
            tx.execute(
                "UPDATE users SET banned_at = NULL, banned_by = NULL, ban_reason = NULL,
                    kicked_at = NULL, kicked_by = NULL
                 WHERE id = ?1",
                params![user_id],
            )?;
            tx.commit()?;
            return Ok(UnbanOutcome::Unbanned);
        }
        if kicked_at.is_some() {
            return Ok(UnbanOutcome::KickedOnly);
        }
        Ok(UnbanOutcome::AlreadyActive)
    }

    // --------------------------------------------------------------- storage

    pub fn storage_files(&self) -> rusqlite::Result<Vec<StorageFileRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT a.id, a.message_id, a.uploader_id, a.original_name, a.internal_name,
                    a.mime, a.size, a.created_at,
                    u.id, u.username, u.display_name, u.avatar_color, u.avatar_image_id, u.accent_color,
                    m.channel_id, c.name
             FROM attachments a JOIN users u ON u.id = a.uploader_id
             LEFT JOIN messages m ON m.id = a.message_id
             LEFT JOIN channels c ON c.id = m.channel_id
             ORDER BY a.size DESC, a.created_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(StorageFileRow {
                attachment: AttachmentRow {
                    id: r.get(0)?,
                    message_id: r.get(1)?,
                    uploader_id: r.get(2)?,
                    original_name: r.get(3)?,
                    internal_name: r.get(4)?,
                    mime: r.get(5)?,
                    size: r.get(6)?,
                    created_at: r.get(7)?,
                },
                uploader: make_brief(r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?, r.get(13)?),
                channel_id: r.get(14)?,
                channel_name: r.get(15)?,
            })
        })?;
        rows.collect()
    }

    pub fn storage_by_user(&self) -> rusqlite::Result<Vec<StorageUserUsageDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_image_id, u.accent_color,
                    COALESCE(SUM(a.size), 0), COUNT(a.id)
             FROM attachments a JOIN users u ON u.id = a.uploader_id
             GROUP BY u.id ORDER BY SUM(a.size) DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(StorageUserUsageDto {
                user: make_brief(r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?),
                bytes: r.get(6)?,
                count: r.get(7)?,
            })
        })?;
        rows.collect()
    }

    pub fn storage_by_channel(&self) -> rusqlite::Result<Vec<StorageChannelUsageDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT m.channel_id, c.name, COALESCE(SUM(a.size), 0), COUNT(a.id)
             FROM attachments a LEFT JOIN messages m ON m.id = a.message_id
             LEFT JOIN channels c ON c.id = m.channel_id
             GROUP BY m.channel_id ORDER BY SUM(a.size) DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(StorageChannelUsageDto {
                channel_id: r.get(0)?,
                channel_name: r.get(1)?,
                bytes: r.get(2)?,
                count: r.get(3)?,
            })
        })?;
        rows.collect()
    }

    pub fn storage_trends(&self) -> rusqlite::Result<Vec<StorageTrendDto>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT strftime('%Y-%m', created_at) AS period, COALESCE(SUM(size), 0), COUNT(*)
             FROM attachments GROUP BY period ORDER BY period DESC LIMIT 12",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(StorageTrendDto {
                period: r.get(0)?,
                bytes: r.get(1)?,
                count: r.get(2)?,
            })
        })?;
        let mut v: Vec<StorageTrendDto> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        v.reverse();
        Ok(v)
    }

    pub fn delete_attachment_record(&self, id: &str) -> rusqlite::Result<Option<AttachmentRow>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<AttachmentRow> = tx
            .query_row(
                &format!("SELECT {} FROM attachments WHERE id = ?1", ATTACHMENT_COLS),
                params![id],
                map_attachment,
            )
            .optional()?;
        if row.is_some() {
            tx.execute("DELETE FROM attachments WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(row)
    }

    pub fn internal_names(&self) -> rusqlite::Result<HashSet<String>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT internal_name FROM attachments
             UNION ALL
             SELECT internal_name FROM custom_emojis
             UNION ALL
             SELECT internal_name FROM profile_images",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<HashSet<_>>>()?)
    }

    // ----------------------------------------------------------- attachments

    pub fn create_attachment(
        &self,
        uploader_id: &str,
        original_name: &str,
        internal_name: &str,
        mime: &str,
        size: i64,
    ) -> rusqlite::Result<AttachmentRow> {
        let id = new_id();
        let created_at = now_iso();
        let conn = self.conn();
        conn.execute(
            "INSERT INTO attachments(id, message_id, uploader_id, original_name, internal_name, mime, size, created_at)
             VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, uploader_id, original_name, internal_name, mime, size, created_at],
        )?;
        Ok(AttachmentRow {
            id,
            message_id: None,
            uploader_id: uploader_id.to_string(),
            original_name: original_name.to_string(),
            internal_name: internal_name.to_string(),
            mime: mime.to_string(),
            size,
            created_at,
        })
    }

    pub fn get_attachment(&self, id: &str) -> rusqlite::Result<Option<AttachmentRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!("SELECT {} FROM attachments WHERE id = ?1", ATTACHMENT_COLS),
            params![id],
            map_attachment,
        )
        .optional()
    }

    /// Delete attachments that were uploaded but never attached to a message
    /// (for example if the app crashed mid-upload long ago). Returns internal
    /// file names that should be removed from disk.
    pub fn cleanup_orphan_attachments(
        &self,
        older_than: chrono::DateTime<chrono::Utc>,
    ) -> rusqlite::Result<Vec<String>> {
        let cutoff = older_than.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut guard = self.conn();
        let tx = guard.transaction()?;
        let names: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT internal_name FROM attachments
                 WHERE message_id IS NULL AND created_at < ?1
                   AND id NOT IN (SELECT attachment_id FROM dm_attachments)",
            )?;
            let rows = stmt.query_map(params![cutoff], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<String>>>()?
        };
        if !names.is_empty() {
            tx.execute(
                "DELETE FROM attachments
                 WHERE message_id IS NULL AND created_at < ?1
                   AND id NOT IN (SELECT attachment_id FROM dm_attachments)",
                params![cutoff],
            )?;
        }
        tx.commit()?;
        Ok(names)
    }

    // --------------------------------------------------------- custom emojis

    fn map_emoji(row: &Row<'_>) -> rusqlite::Result<EmojiRow> {
        Ok(EmojiRow {
            id: row.get(0)?,
            name: row.get(1)?,
            shortcode: row.get(2)?,
            internal_name: row.get(3)?,
            mime: row.get(4)?,
            size: row.get(5)?,
            width: row.get(6)?,
            height: row.get(7)?,
            animated: row.get::<_, i64>(8)? != 0,
            enabled: row.get::<_, i64>(9)? != 0,
            created_by: row.get(10)?,
            created_by_name: row.get(11)?,
            created_at: row.get(12)?,
            updated_at: row.get(13)?,
            usage_messages: row.get(14)?,
            usage_reactions: row.get(15)?,
        })
    }

    fn emoji_select() -> String {
        "SELECT e.id, e.name, e.shortcode, e.internal_name, e.mime, e.size,
                e.width, e.height, e.animated, e.enabled, e.created_by,
                COALESCE(u.display_name, ''), e.created_at, e.updated_at,
                (SELECT COUNT(*) FROM messages m
                  WHERE m.deleted_at IS NULL
                    AND instr(m.content, '<ce:' || e.id || '>') > 0),
                (SELECT COUNT(*) FROM message_reactions r
                  WHERE r.emoji = 'ce:' || e.id)
         FROM custom_emojis e LEFT JOIN users u ON u.id = e.created_by"
            .to_string()
    }

    fn emoji_by_id_conn(conn: &Connection, id: &str) -> rusqlite::Result<Option<EmojiRow>> {
        conn.query_row(
            &format!("{} WHERE e.id = ?1", Self::emoji_select()),
            params![id],
            Self::map_emoji,
        )
        .optional()
    }

    pub fn emoji_by_id(&self, id: &str) -> rusqlite::Result<Option<EmojiRow>> {
        let conn = self.conn();
        Self::emoji_by_id_conn(&conn, id)
    }

    pub fn emoji_by_shortcode(&self, shortcode: &str) -> rusqlite::Result<Option<EmojiRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!("{} WHERE e.shortcode = ?1 COLLATE NOCASE", Self::emoji_select()),
            params![shortcode],
            Self::map_emoji,
        )
        .optional()
    }

    pub fn list_emojis(&self, include_disabled: bool) -> rusqlite::Result<Vec<EmojiRow>> {
        let conn = self.conn();
        let sql = if include_disabled {
            format!("{} ORDER BY e.created_at ASC, e.id ASC", Self::emoji_select())
        } else {
            format!(
                "{} WHERE e.enabled = 1 ORDER BY e.name COLLATE NOCASE ASC, e.id ASC",
                Self::emoji_select()
            )
        };
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], Self::map_emoji)?;
        rows.collect()
    }

    pub fn create_emoji(
        &self,
        name: &str,
        shortcode: &str,
        internal_name: &str,
        sha256: &str,
        mime: &str,
        size: i64,
        width: i64,
        height: i64,
        animated: bool,
        created_by: &str,
    ) -> Result<EmojiRow, EmojiWriteError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let name_taken: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_emojis WHERE name = ?1 COLLATE NOCASE",
                params![name],
                |r| r.get(0),
            )
            .optional()?;
        if name_taken.is_some() {
            return Err(EmojiWriteError::NameTaken);
        }
        let shortcode_taken: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_emojis WHERE shortcode = ?1 COLLATE NOCASE",
                params![shortcode],
                |r| r.get(0),
            )
            .optional()?;
        if shortcode_taken.is_some() {
            return Err(EmojiWriteError::ShortcodeTaken);
        }
        let duplicate_image: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_emojis WHERE sha256 = ?1",
                params![sha256],
                |r| r.get(0),
            )
            .optional()?;
        if duplicate_image.is_some() {
            return Err(EmojiWriteError::DuplicateImage);
        }
        let id = new_id();
        let now = now_iso();
        tx.execute(
            "INSERT INTO custom_emojis(id, name, shortcode, internal_name, sha256, mime, size, width, height,
                                       animated, enabled, created_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?12, ?12)",
            params![
                id,
                name,
                shortcode,
                internal_name,
                sha256,
                mime,
                size,
                width,
                height,
                if animated { 1i64 } else { 0i64 },
                created_by,
                now
            ],
        )?;
        tx.commit()?;
        drop(guard);
        self.emoji_by_id(&id)?
            .ok_or(EmojiWriteError::Db(rusqlite::Error::QueryReturnedNoRows))
    }

    pub fn update_emoji(
        &self,
        id: &str,
        name: Option<&str>,
        shortcode: Option<&str>,
        enabled: Option<bool>,
    ) -> Result<EmojiRow, EmojiWriteError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = Self::emoji_by_id_conn(&tx, id)?.ok_or(EmojiWriteError::NotFound)?;
        let next_name = name.unwrap_or(&existing.name);
        let next_shortcode = shortcode.unwrap_or(&existing.shortcode);
        let next_enabled = enabled.unwrap_or(existing.enabled);
        if next_name != existing.name.as_str() {
            let taken: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM custom_emojis WHERE name = ?1 COLLATE NOCASE AND id != ?2",
                    params![next_name, id],
                    |r| r.get(0),
                )
                .optional()?;
            if taken.is_some() {
                return Err(EmojiWriteError::NameTaken);
            }
        }
        if !next_shortcode.eq_ignore_ascii_case(&existing.shortcode) {
            let taken: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM custom_emojis WHERE shortcode = ?1 COLLATE NOCASE AND id != ?2",
                    params![next_shortcode, id],
                    |r| r.get(0),
                )
                .optional()?;
            if taken.is_some() {
                return Err(EmojiWriteError::ShortcodeTaken);
            }
        }
        tx.execute(
            "UPDATE custom_emojis
             SET name = ?1, shortcode = ?2, enabled = ?3, updated_at = ?4
             WHERE id = ?5",
            params![
                next_name,
                next_shortcode,
                if next_enabled { 1i64 } else { 0i64 },
                now_iso(),
                id
            ],
        )?;
        tx.commit()?;
        drop(guard);
        self.emoji_by_id(id)?
            .ok_or(EmojiWriteError::Db(rusqlite::Error::QueryReturnedNoRows))
    }

    pub fn delete_emoji(&self, id: &str) -> rusqlite::Result<Option<EmojiRow>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = Self::emoji_by_id_conn(&tx, id)?;
        if existing.is_some() {
            tx.execute("DELETE FROM custom_emojis WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(existing)
    }

    // --------------------------------------------------------------- profiles

    /// Apply validated own-profile edits. Returns `None` when the account no
    /// longer exists (or is not a human account).
    pub fn update_profile(
        &self,
        user_id: &str,
        fields: &ProfileFields,
    ) -> rusqlite::Result<Option<UserRow>> {
        let conn = self.conn();
        let now = now_iso();
        let changed = conn.execute(
            "UPDATE users SET
                display_name = ?1, bio = ?2, custom_status = ?3, accent_color = ?4,
                presence = ?5, privacy_bio = ?6, privacy_status = ?7,
                privacy_activity = ?8, privacy_voice = ?9, profile_updated_at = ?10
             WHERE id = ?11 AND id != ?12",
            params![
                fields.display_name,
                fields.bio,
                fields.custom_status,
                fields.accent_color,
                fields.presence,
                fields.privacy_bio as i64,
                fields.privacy_status as i64,
                fields.privacy_activity as i64,
                fields.privacy_voice as i64,
                now,
                user_id,
                super::models::MUSIC_BOT_ID,
            ],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        conn.query_row(
            &format!("SELECT {} FROM users WHERE id = ?1", USER_COLS),
            params![user_id],
            map_user,
        )
        .optional()
    }

    fn map_profile_image(row: &Row<'_>) -> rusqlite::Result<ProfileImageRow> {
        Ok(ProfileImageRow {
            id: row.get(0)?,
            user_id: row.get(1)?,
            kind: row.get(2)?,
            internal_name: row.get(3)?,
            mime: row.get(4)?,
            size: row.get(5)?,
            width: row.get(6)?,
            height: row.get(7)?,
            created_at: row.get(8)?,
            updated_at: row.get(9)?,
        })
    }

    pub fn profile_image_by_id(&self, id: &str) -> rusqlite::Result<Option<ProfileImageRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!("SELECT {} FROM profile_images WHERE id = ?1", PROFILE_IMAGE_COLS),
            params![id],
            Self::map_profile_image,
        )
        .optional()
    }

    pub fn profile_image_for_kind(
        &self,
        user_id: &str,
        kind: &str,
    ) -> rusqlite::Result<Option<ProfileImageRow>> {
        let conn = self.conn();
        conn.query_row(
            &format!(
                "SELECT {} FROM profile_images WHERE user_id = ?1 AND kind = ?2",
                PROFILE_IMAGE_COLS
            ),
            params![user_id, kind],
            Self::map_profile_image,
        )
        .optional()
    }

    /// Store a newly processed profile image, replacing any previous image of
    /// the same kind for the user atomically. Returns `(new_row, old_row)`; the
    /// caller removes the old internal file from disk after this commits.
    pub fn replace_profile_image(
        &self,
        user_id: &str,
        kind: &str,
        internal_name: &str,
        mime: &str,
        size: i64,
        width: i64,
        height: i64,
    ) -> rusqlite::Result<(ProfileImageRow, Option<ProfileImageRow>)> {
        if kind != "avatar" && kind != "banner" {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let column = if kind == "banner" { "banner_image_id" } else { "avatar_image_id" };
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = tx
            .query_row(
                &format!(
                    "SELECT {} FROM profile_images WHERE user_id = ?1 AND kind = ?2",
                    PROFILE_IMAGE_COLS
                ),
                params![user_id, kind],
                Self::map_profile_image,
            )
            .optional()?;
        if old.is_some() {
            tx.execute(
                "DELETE FROM profile_images WHERE user_id = ?1 AND kind = ?2",
                params![user_id, kind],
            )?;
        }
        let id = new_id();
        let now = now_iso();
        tx.execute(
            "INSERT INTO profile_images(id, user_id, kind, internal_name, mime, size, width, height, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![id, user_id, kind, internal_name, mime, size, width, height, now, now],
        )?;
        let changed = tx.execute(
            &format!("UPDATE users SET {column} = ?1, profile_updated_at = ?2 WHERE id = ?3"),
            params![id, now, user_id],
        )?;
        if changed == 0 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        let row = tx.query_row(
            &format!("SELECT {} FROM profile_images WHERE id = ?1", PROFILE_IMAGE_COLS),
            params![id],
            Self::map_profile_image,
        )?;
        tx.commit()?;
        Ok((row, old))
    }

    /// Remove a user's profile image. Returns the removed row so the caller
    /// can delete its internal file from disk.
    pub fn remove_profile_image(
        &self,
        user_id: &str,
        kind: &str,
    ) -> rusqlite::Result<Option<ProfileImageRow>> {
        if kind != "avatar" && kind != "banner" {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let column = if kind == "banner" { "banner_image_id" } else { "avatar_image_id" };
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old = tx
            .query_row(
                &format!(
                    "SELECT {} FROM profile_images WHERE user_id = ?1 AND kind = ?2",
                    PROFILE_IMAGE_COLS
                ),
                params![user_id, kind],
                Self::map_profile_image,
            )
            .optional()?;
        tx.execute(
            "DELETE FROM profile_images WHERE user_id = ?1 AND kind = ?2",
            params![user_id, kind],
        )?;
        tx.execute(
            &format!("UPDATE users SET {column} = NULL, profile_updated_at = ?1 WHERE id = ?2"),
            params![now_iso(), user_id],
        )?;
        tx.commit()?;
        Ok(old)
    }

    // ---------------------------------------------------------- custom badges

    fn map_badge(row: &Row<'_>) -> rusqlite::Result<BadgeRow> {
        Ok(BadgeRow {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            icon: row.get(3)?,
            color: row.get(4)?,
        })
    }

    pub fn list_badges(&self) -> rusqlite::Result<Vec<BadgeRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, icon, color FROM custom_badges
             ORDER BY name COLLATE NOCASE ASC, id ASC",
        )?;
        let rows = stmt.query_map([], Self::map_badge)?;
        rows.collect()
    }

    pub fn badge_by_id(&self, id: &str) -> rusqlite::Result<Option<BadgeRow>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id, name, description, icon, color FROM custom_badges WHERE id = ?1",
            params![id],
            Self::map_badge,
        )
        .optional()
    }

    pub fn badges_for_user(&self, user_id: &str) -> rusqlite::Result<Vec<BadgeRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT b.id, b.name, b.description, b.icon, b.color
             FROM custom_badges b JOIN user_badges ub ON ub.badge_id = b.id
             WHERE ub.user_id = ?1
             ORDER BY b.name COLLATE NOCASE ASC, b.id ASC",
        )?;
        let rows = stmt.query_map(params![user_id], Self::map_badge)?;
        rows.collect()
    }

    /// User ids currently holding a badge (for the admin badge manager).
    pub fn badge_assignees(&self, badge_id: &str) -> rusqlite::Result<Vec<String>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT user_id FROM user_badges WHERE badge_id = ?1 ORDER BY assigned_at ASC, user_id ASC",
        )?;
        let rows = stmt.query_map(params![badge_id], |r| r.get::<_, String>(0))?;
        rows.collect()
    }

    pub fn create_badge(
        &self,
        name: &str,
        description: &str,
        icon: &str,
        color: &str,
        created_by: &str,
    ) -> Result<BadgeRow, BadgeWriteError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let taken: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_badges WHERE name = ?1 COLLATE NOCASE",
                params![name],
                |r| r.get(0),
            )
            .optional()?;
        if taken.is_some() {
            return Err(BadgeWriteError::NameTaken);
        }
        let id = new_id();
        let now = now_iso();
        tx.execute(
            "INSERT INTO custom_badges(id, name, description, icon, color, created_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, name, description, icon, color, created_by, now, now],
        )?;
        tx.commit()?;
        Ok(BadgeRow {
            id,
            name: name.to_string(),
            description: description.to_string(),
            icon: icon.to_string(),
            color: color.to_string(),
        })
    }

    pub fn update_badge(
        &self,
        id: &str,
        name: &str,
        description: &str,
        icon: &str,
        color: &str,
    ) -> Result<BadgeRow, BadgeWriteError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<i64> = tx
            .query_row("SELECT 1 FROM custom_badges WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?;
        if existing.is_none() {
            return Err(BadgeWriteError::NotFound);
        }
        let taken: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_badges WHERE name = ?1 COLLATE NOCASE AND id != ?2",
                params![name, id],
                |r| r.get(0),
            )
            .optional()?;
        if taken.is_some() {
            return Err(BadgeWriteError::NameTaken);
        }
        tx.execute(
            "UPDATE custom_badges SET name = ?1, description = ?2, icon = ?3, color = ?4, updated_at = ?5 WHERE id = ?6",
            params![name, description, icon, color, now_iso(), id],
        )?;
        tx.commit()?;
        Ok(BadgeRow {
            id: id.to_string(),
            name: name.to_string(),
            description: description.to_string(),
            icon: icon.to_string(),
            color: color.to_string(),
        })
    }

    pub fn delete_badge(&self, id: &str) -> rusqlite::Result<Option<BadgeRow>> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "SELECT id, name, description, icon, color FROM custom_badges WHERE id = ?1",
                params![id],
                Self::map_badge,
            )
            .optional()?;
        if existing.is_some() {
            tx.execute("DELETE FROM user_badges WHERE badge_id = ?1", params![id])?;
            tx.execute("DELETE FROM custom_badges WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(existing)
    }

    /// Assign a badge to a member. Returns `Ok(true)` when newly assigned and
    /// `Ok(false)` when the member already held it. Errors with `NotFound` for
    /// unknown users/badges (including the hidden music bot account).
    pub fn assign_badge(
        &self,
        user_id: &str,
        badge_id: &str,
        assigned_by: Option<&str>,
    ) -> Result<bool, BadgeWriteError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM users WHERE id = ?1 AND id != ?2",
                params![user_id, super::models::MUSIC_BOT_ID],
                |r| r.get(0),
            )
            .optional()?;
        if user_exists.is_none() {
            return Err(BadgeWriteError::NotFound);
        }
        let badge_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM custom_badges WHERE id = ?1",
                params![badge_id],
                |r| r.get(0),
            )
            .optional()?;
        if badge_exists.is_none() {
            return Err(BadgeWriteError::NotFound);
        }
        let changed = tx.execute(
            "INSERT OR IGNORE INTO user_badges(user_id, badge_id, assigned_by, assigned_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![user_id, badge_id, assigned_by, now_iso()],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn unassign_badge(&self, user_id: &str, badge_id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let changed = conn.execute(
            "DELETE FROM user_badges WHERE user_id = ?1 AND badge_id = ?2",
            params![user_id, badge_id],
        )?;
        Ok(changed > 0)
    }

    // --------------------------------------------------- friends, blocks & DMs

    fn user_row_on(conn: &Connection, id: &str) -> rusqlite::Result<Option<UserRow>> {
        conn.query_row(
            &format!("SELECT {} FROM users WHERE id = ?1 AND id != ?2", USER_COLS),
            params![id, MUSIC_BOT_ID],
            map_user,
        )
        .optional()
    }

    /// All friends, pending requests and blocked users for `user_id`.
    pub fn friends_raw(&self, user_id: &str) -> rusqlite::Result<FriendsRaw> {
        let conn = self.conn();
        let mut out = FriendsRaw::default();
        {
            let mut stmt = conn.prepare(&format!(
                "SELECT {}, f.created_at,
                        (SELECT c.id FROM dm_conversations c
                          WHERE c.user_low = f.user_low AND c.user_high = f.user_high)
                 FROM friendships f
                 JOIN users u ON u.id = CASE WHEN f.user_low = ?1 THEN f.user_high ELSE f.user_low END
                 WHERE f.user_low = ?1 OR f.user_high = ?1
                 ORDER BY f.created_at DESC",
                USER_COLS_U
            ))?;
            let rows = stmt.query_map(params![user_id], |r| {
                Ok(FriendRow {
                    user: map_user(r)?,
                    since: r.get(24)?,
                    conversation_id: r.get(25)?,
                })
            })?;
            out.friends = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        }
        {
            let mut stmt = conn.prepare(&format!(
                "SELECT {}, r.id, r.created_at
                 FROM friend_requests r JOIN users u ON u.id = r.from_user_id
                 WHERE r.to_user_id = ?1 AND r.status = 'pending'
                 ORDER BY r.created_at DESC",
                USER_COLS_U
            ))?;
            let rows = stmt.query_map(params![user_id], |r| {
                Ok(FriendRequestRow {
                    user: map_user(r)?,
                    id: r.get(24)?,
                    created_at: r.get(25)?,
                    direction: "incoming".to_string(),
                })
            })?;
            out.incoming = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        }
        {
            let mut stmt = conn.prepare(&format!(
                "SELECT {}, r.id, r.created_at
                 FROM friend_requests r JOIN users u ON u.id = r.to_user_id
                 WHERE r.from_user_id = ?1 AND r.status = 'pending'
                 ORDER BY r.created_at DESC",
                USER_COLS_U
            ))?;
            let rows = stmt.query_map(params![user_id], |r| {
                Ok(FriendRequestRow {
                    user: map_user(r)?,
                    id: r.get(24)?,
                    created_at: r.get(25)?,
                    direction: "outgoing".to_string(),
                })
            })?;
            out.outgoing = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        }
        {
            let mut stmt = conn.prepare(&format!(
                "SELECT {}, b.created_at
                 FROM user_blocks b JOIN users u ON u.id = b.blocked_id
                 WHERE b.blocker_id = ?1
                 ORDER BY b.created_at DESC",
                USER_COLS_U
            ))?;
            let rows = stmt.query_map(params![user_id], |r| {
                Ok(BlockedRow {
                    user: map_user(r)?,
                    blocked_at: r.get(24)?,
                })
            })?;
            out.blocked = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        }
        Ok(out)
    }

    pub fn friendship_exists(&self, a: &str, b: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        friendship_exists_conn(&conn, a, b)
    }

    pub fn blocked_either(&self, a: &str, b: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        blocked_either_conn(&conn, a, b)
    }

    pub fn blocked_by(&self, blocker: &str, blocked: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let hit: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM user_blocks WHERE blocker_id = ?1 AND blocked_id = ?2",
                params![blocker, blocked],
                |r| r.get(0),
            )
            .optional()?;
        Ok(hit.is_some())
    }

    pub fn pending_request_id(&self, from: &str, to: &str) -> rusqlite::Result<Option<i64>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id FROM friend_requests WHERE from_user_id = ?1 AND to_user_id = ?2 AND status = 'pending'",
            params![from, to],
            |r| r.get(0),
        )
        .optional()
    }

    /// True while both accounts are friends and neither has blocked the other.
    pub fn dm_pair_can_send(&self, a: &str, b: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        Ok(!blocked_either_conn(&conn, a, b)? && friendship_exists_conn(&conn, a, b)?)
    }

    /// Send a friend request. Handles duplicate sends idempotently and
    /// auto-accepts when the other account already has a pending request to
    /// the sender. Runs in a single immediate transaction.
    pub fn send_friend_request(&self, from: &str, to: &str) -> Result<SendRequestOutcome, SocialError> {
        if from == to {
            return Err(SocialError::Invalid("you cannot add yourself as a friend".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = Self::user_row_on(&tx, to)?.ok_or_else(|| SocialError::NotFound("user not found".into()))?;
        if target.is_banned() || target.is_kicked() {
            return Err(SocialError::NotFound("user not found".into()));
        }
        if blocked_either_conn(&tx, from, to)? {
            return Err(SocialError::Forbidden(
                "you cannot send a friend request to this user".into(),
            ));
        }
        if friendship_exists_conn(&tx, from, to)? {
            return Err(SocialError::Invalid("you are already friends".into()));
        }
        let reverse: Option<i64> = tx
            .query_row(
                "SELECT id FROM friend_requests WHERE from_user_id = ?1 AND to_user_id = ?2 AND status = 'pending'",
                params![to, from],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(rid) = reverse {
            let ts = now_iso();
            tx.execute(
                "UPDATE friend_requests SET status = 'accepted', responded_at = ?1 WHERE id = ?2",
                params![ts, rid],
            )?;
            tx.execute(
                "UPDATE friend_requests SET status = 'cancelled', responded_at = ?1
                 WHERE status = 'pending'
                   AND ((from_user_id = ?2 AND to_user_id = ?3) OR (from_user_id = ?3 AND to_user_id = ?2))",
                params![ts, from, to],
            )?;
            let (low, high) = ordered_pair(from, to);
            tx.execute(
                "INSERT OR IGNORE INTO friendships(user_low, user_high, created_at) VALUES (?1, ?2, ?3)",
                params![low, high, ts],
            )?;
            tx.commit()?;
            return Ok(SendRequestOutcome::AutoAccepted { peer_id: to.to_string() });
        }
        let existing: Option<(i64, String)> = tx
            .query_row(
                "SELECT id, created_at FROM friend_requests
                 WHERE from_user_id = ?1 AND to_user_id = ?2 AND status = 'pending'",
                params![from, to],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((id, created_at)) = existing {
            tx.commit()?;
            return Ok(SendRequestOutcome::Existing(FriendRequestRow {
                id,
                user: target,
                direction: "outgoing".to_string(),
                created_at,
            }));
        }
        let created_at = now_iso();
        tx.execute(
            "INSERT INTO friend_requests(from_user_id, to_user_id, status, created_at) VALUES (?1, ?2, 'pending', ?3)",
            params![from, to, created_at],
        )?;
        let id = tx.last_insert_rowid();
        tx.commit()?;
        Ok(SendRequestOutcome::Created(FriendRequestRow {
            id,
            user: target,
            direction: "outgoing".to_string(),
            created_at,
        }))
    }

    /// Accept a pending incoming request. Returns the other user's id. A
    /// repeated accept while still friends is idempotent; other transitions
    /// are rejected. Requests addressed to another user are reported as
    /// not-found (never revealing their existence).
    pub fn accept_friend_request(&self, req_id: i64, actor_id: &str) -> Result<String, SocialError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String, String)> = tx
            .query_row(
                "SELECT from_user_id, to_user_id, status FROM friend_requests WHERE id = ?1",
                params![req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((from, to, status)) = row else {
            return Err(SocialError::NotFound("friend request not found".into()));
        };
        if to != actor_id {
            return Err(SocialError::NotFound("friend request not found".into()));
        }
        if status == "accepted" {
            if friendship_exists_conn(&tx, &from, &to)? {
                tx.commit()?;
                return Ok(from);
            }
            return Err(SocialError::Invalid("friend request is no longer pending".into()));
        }
        if status != "pending" {
            return Err(SocialError::Invalid("friend request is no longer pending".into()));
        }
        if blocked_either_conn(&tx, &from, &to)? {
            return Err(SocialError::Forbidden(
                "you cannot accept this friend request".into(),
            ));
        }
        let ts = now_iso();
        tx.execute(
            "UPDATE friend_requests SET status = 'accepted', responded_at = ?1 WHERE id = ?2",
            params![ts, req_id],
        )?;
        let (low, high) = ordered_pair(&from, &to);
        tx.execute(
            "INSERT OR IGNORE INTO friendships(user_low, user_high, created_at) VALUES (?1, ?2, ?3)",
            params![low, high, ts],
        )?;
        tx.commit()?;
        Ok(from)
    }

    /// Decline an incoming pending request. Returns the requester id.
    pub fn decline_friend_request(&self, req_id: i64, actor_id: &str) -> Result<String, SocialError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String, String)> = tx
            .query_row(
                "SELECT from_user_id, to_user_id, status FROM friend_requests WHERE id = ?1",
                params![req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((from, to, status)) = row else {
            return Err(SocialError::NotFound("friend request not found".into()));
        };
        if to != actor_id {
            return Err(SocialError::NotFound("friend request not found".into()));
        }
        if status == "pending" {
            tx.execute(
                "UPDATE friend_requests SET status = 'declined', responded_at = ?1 WHERE id = ?2",
                params![now_iso(), req_id],
            )?;
        } else if status != "declined" {
            return Err(SocialError::Invalid("friend request is no longer pending".into()));
        }
        tx.commit()?;
        Ok(from)
    }

    /// Cancel an outgoing pending request. Returns the recipient id.
    pub fn cancel_friend_request(&self, req_id: i64, actor_id: &str) -> Result<String, SocialError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String, String)> = tx
            .query_row(
                "SELECT from_user_id, to_user_id, status FROM friend_requests WHERE id = ?1",
                params![req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((from, to, status)) = row else {
            return Err(SocialError::NotFound("friend request not found".into()));
        };
        if from != actor_id {
            return Err(SocialError::NotFound("friend request not found".into()));
        }
        if status == "pending" {
            tx.execute(
                "UPDATE friend_requests SET status = 'cancelled', responded_at = ?1 WHERE id = ?2",
                params![now_iso(), req_id],
            )?;
        } else if status != "cancelled" {
            return Err(SocialError::Invalid("friend request is no longer pending".into()));
        }
        tx.commit()?;
        Ok(to)
    }

    /// Remove a friendship. Idempotent. DM history is intentionally preserved.
    pub fn remove_friendship(&self, a: &str, b: &str) -> rusqlite::Result<bool> {
        let (low, high) = ordered_pair(a, b);
        let conn = self.conn();
        let changed = conn.execute(
            "DELETE FROM friendships WHERE user_low = ?1 AND user_high = ?2",
            params![low, high],
        )?;
        Ok(changed > 0)
    }

    /// Block another account. Removes any friendship and cancels pending
    /// requests in both directions inside one transaction. DM history stays.
    pub fn block_user(&self, blocker_id: &str, blocked_id: &str) -> Result<bool, SocialError> {
        if blocker_id == blocked_id {
            return Err(SocialError::Invalid("you cannot block yourself".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = Self::user_row_on(&tx, blocked_id)?
            .ok_or_else(|| SocialError::NotFound("user not found".into()))?;
        if target.is_banned() || target.is_kicked() {
            return Err(SocialError::NotFound("user not found".into()));
        }
        let created_at = now_iso();
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO user_blocks(blocker_id, blocked_id, created_at) VALUES (?1, ?2, ?3)",
            params![blocker_id, blocked_id, created_at],
        )?;
        let (low, high) = ordered_pair(blocker_id, blocked_id);
        tx.execute(
            "DELETE FROM friendships WHERE user_low = ?1 AND user_high = ?2",
            params![low, high],
        )?;
        tx.execute(
            "UPDATE friend_requests SET status = 'cancelled', responded_at = ?1
             WHERE status = 'pending'
               AND ((from_user_id = ?2 AND to_user_id = ?3) OR (from_user_id = ?3 AND to_user_id = ?2))",
            params![created_at, blocker_id, blocked_id],
        )?;
        tx.commit()?;
        Ok(inserted > 0)
    }

    pub fn unblock_user(&self, blocker_id: &str, blocked_id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn();
        let changed = conn.execute(
            "DELETE FROM user_blocks WHERE blocker_id = ?1 AND blocked_id = ?2",
            params![blocker_id, blocked_id],
        )?;
        Ok(changed > 0)
    }

    fn dm_conversation_on(conn: &Connection, id: &str) -> rusqlite::Result<Option<DmConversationRow>> {
        conn.query_row(
            &format!("SELECT {} FROM dm_conversations WHERE id = ?1", DM_CONVERSATION_COLS),
            params![id],
            map_dm_conversation,
        )
        .optional()
    }

    pub fn dm_conversation(&self, id: &str) -> rusqlite::Result<Option<DmConversationRow>> {
        let conn = self.conn();
        Self::dm_conversation_on(&conn, id)
    }

    pub fn dm_conversation_for_pair(&self, a: &str, b: &str) -> rusqlite::Result<Option<DmConversationRow>> {
        let (low, high) = ordered_pair(a, b);
        let conn = self.conn();
        conn.query_row(
            &format!(
                "SELECT {} FROM dm_conversations WHERE user_low = ?1 AND user_high = ?2",
                DM_CONVERSATION_COLS
            ),
            params![low, high],
            map_dm_conversation,
        )
        .optional()
    }

    /// Open (or idempotently re-open) the 1:1 conversation with another user.
    /// Requires an existing friendship and no block in either direction.
    pub fn create_or_get_dm(&self, a: &str, b: &str) -> Result<DmConversationRow, SocialError> {
        if a == b {
            return Err(SocialError::Invalid("you cannot message yourself".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = Self::user_row_on(&tx, b)?
            .ok_or_else(|| SocialError::NotFound("user not found".into()))?;
        if target.is_banned() || target.is_kicked() {
            return Err(SocialError::NotFound("user not found".into()));
        }
        if blocked_either_conn(&tx, a, b)? {
            return Err(SocialError::Forbidden(
                "you cannot start a conversation with this user".into(),
            ));
        }
        if !friendship_exists_conn(&tx, a, b)? {
            return Err(SocialError::Forbidden(
                "you must be friends to start a direct message".into(),
            ));
        }
        let (low, high) = ordered_pair(a, b);
        let existing = tx
            .query_row(
                &format!(
                    "SELECT {} FROM dm_conversations WHERE user_low = ?1 AND user_high = ?2",
                    DM_CONVERSATION_COLS
                ),
                params![low, high],
                map_dm_conversation,
            )
            .optional()?;
        if let Some(row) = existing {
            tx.commit()?;
            return Ok(row);
        }
        let id = new_id();
        let created_at = now_iso();
        tx.execute(
            "INSERT INTO dm_conversations(id, user_low, user_high, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, low, high, created_at],
        )?;
        tx.commit()?;
        Ok(DmConversationRow {
            id,
            user_low: low,
            user_high: high,
            created_at,
            last_message_at: None,
        })
    }

    /// Conversations visible to a participant, most recent first.
    pub fn list_dm_conversations(&self, user_id: &str) -> rusqlite::Result<Vec<DmConversationRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM dm_conversations
             WHERE user_low = ?1 OR user_high = ?1
             ORDER BY COALESCE(last_message_at, created_at) DESC, created_at DESC",
            DM_CONVERSATION_COLS
        ))?;
        let rows = stmt.query_map(params![user_id], map_dm_conversation)?;
        rows.collect()
    }

    fn hydrate_dm_messages(conn: &Connection, messages: &mut [DmMessageDto]) -> rusqlite::Result<()> {
        for msg in messages.iter_mut() {
            let mut stmt = conn.prepare(
                "SELECT a.id, a.original_name, a.mime, a.size
                 FROM dm_attachments d JOIN attachments a ON a.id = d.attachment_id
                 WHERE d.dm_message_id = ?1
                 ORDER BY a.created_at ASC, a.id ASC",
            )?;
            let rows = stmt.query_map(params![msg.id], |r| {
                let id: String = r.get(0)?;
                Ok(AttachmentDto {
                    filename: r.get(1)?,
                    mime: r.get(2)?,
                    size: r.get(3)?,
                    url: format!("/api/files/{id}"),
                    id,
                })
            })?;
            msg.attachments = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        }
        Ok(())
    }

    fn fetch_dm_message(conn: &Connection, id: i64) -> rusqlite::Result<DmMessageDto> {
        conn.query_row(
            &format!("{} WHERE m.id = ?1", DM_MESSAGE_SELECT),
            params![id],
            map_dm_message,
        )
    }

    pub fn list_dm_messages(
        &self,
        conversation_id: &str,
        before_id: Option<i64>,
        limit: usize,
    ) -> rusqlite::Result<Vec<DmMessageDto>> {
        let limit = limit.clamp(1, 100) as i64;
        let before = before_id.unwrap_or(i64::MAX);
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "{} WHERE m.conversation_id = ?1 AND m.id < ?2 ORDER BY m.id DESC LIMIT ?3",
            DM_MESSAGE_SELECT
        ))?;
        let rows = stmt.query_map(params![conversation_id, before, limit], map_dm_message)?;
        let mut list = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        list.reverse();
        drop(stmt);
        Self::hydrate_dm_messages(&conn, &mut list)?;
        Ok(list)
    }

    pub fn dm_last_message(&self, conversation_id: &str) -> rusqlite::Result<Option<DmMessageDto>> {
        let conn = self.conn();
        let mut msg: Option<DmMessageDto> = conn
            .query_row(
                &format!(
                    "{} WHERE m.conversation_id = ?1 ORDER BY m.id DESC LIMIT 1",
                    DM_MESSAGE_SELECT
                ),
                params![conversation_id],
                map_dm_message,
            )
            .optional()?;
        if let Some(m) = msg.as_mut() {
            Self::hydrate_dm_messages(&conn, std::slice::from_mut(m))?;
        }
        Ok(msg)
    }

    /// Create a private message. `sender_id` must be an authenticated
    /// participant; non-participants get `NotFound` so conversation ids cannot
    /// be probed. Duplicate `client_id` retries are idempotent.
    pub fn create_dm_message(
        &self,
        conversation_id: &str,
        sender_id: &str,
        content: &str,
        client_id: &str,
        attachment_ids: &[String],
    ) -> Result<(DmMessageDto, bool), MessageError> {
        let content = content.trim();
        if content.chars().count() > 4000 {
            return Err(MessageError::Invalid("message is too long (max 4000 characters)".into()));
        }
        if content.is_empty() && attachment_ids.is_empty() {
            return Err(MessageError::Invalid("message is empty".into()));
        }
        if client_id.trim().is_empty() || client_id.len() > 100 {
            return Err(MessageError::Invalid("invalid client_id".into()));
        }
        if attachment_ids.len() > 10 {
            return Err(MessageError::Invalid("too many attachments (max 10)".into()));
        }
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let conv = Self::dm_conversation_on(&tx, conversation_id)?;
        let Some(conv) = conv else {
            return Err(MessageError::NotFound);
        };
        if !conv.has_participant(sender_id) {
            return Err(MessageError::NotFound);
        }
        if blocked_either_conn(&tx, &conv.user_low, &conv.user_high)? {
            return Err(MessageError::Forbidden(
                "you cannot send messages in this conversation".into(),
            ));
        }
        if !friendship_exists_conn(&tx, &conv.user_low, &conv.user_high)? {
            return Err(MessageError::Forbidden(
                "you can only message friends".into(),
            ));
        }
        let existing: Option<(i64, String, String)> = tx
            .query_row(
                "SELECT id, sender_id, conversation_id FROM dm_messages WHERE client_id = ?1",
                params![client_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((id, owner, cid)) = existing {
            if owner != sender_id || cid != conversation_id {
                return Err(MessageError::Invalid("client_id already used".into()));
            }
            let mut msg = Self::fetch_dm_message(&tx, id)?;
            Self::hydrate_dm_messages(&tx, std::slice::from_mut(&mut msg))?;
            tx.commit()?;
            return Ok((msg, false));
        }
        let mut seen = HashSet::new();
        for aid in attachment_ids {
            if !seen.insert(aid) {
                return Err(MessageError::Invalid("duplicate attachment".into()));
            }
            let ok: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM attachments a
                     WHERE a.id = ?1 AND a.uploader_id = ?2 AND a.message_id IS NULL
                       AND NOT EXISTS (SELECT 1 FROM dm_attachments d WHERE d.attachment_id = a.id)",
                    params![aid, sender_id],
                    |r| r.get(0),
                )
                .optional()?;
            if ok.is_none() {
                return Err(MessageError::Invalid("attachment is invalid or already used".into()));
            }
        }
        let created_at = now_iso();
        let normalized = Self::normalize_emoji_tokens(&tx, content)?;
        tx.execute(
            "INSERT INTO dm_messages(conversation_id, sender_id, content, client_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![conversation_id, sender_id, normalized, client_id, created_at],
        )?;
        let mid = tx.last_insert_rowid();
        for aid in attachment_ids {
            tx.execute(
                "INSERT INTO dm_attachments(attachment_id, dm_message_id) VALUES (?1, ?2)",
                params![aid, mid],
            )?;
        }
        tx.execute(
            "UPDATE dm_conversations
             SET last_message_at = CASE
                 WHEN last_message_at IS NULL OR last_message_at < ?1 THEN ?1
                 ELSE last_message_at END
             WHERE id = ?2",
            params![created_at, conversation_id],
        )?;
        let mut msg = Self::fetch_dm_message(&tx, mid)?;
        Self::hydrate_dm_messages(&tx, std::slice::from_mut(&mut msg))?;
        tx.commit()?;
        Ok((msg, true))
    }

    pub fn dm_unread(&self, user_id: &str, conversation_id: &str) -> rusqlite::Result<i64> {
        let conn = self.conn();
        conn.query_row(
            "SELECT COUNT(*) FROM dm_messages m
             WHERE m.conversation_id = ?1 AND m.sender_id != ?2 AND m.deleted_at IS NULL
               AND m.id > COALESCE(
                   (SELECT last_read_message_id FROM dm_read_state WHERE user_id = ?2 AND conversation_id = ?1),
                   0)",
            params![conversation_id, user_id],
            |r| r.get(0),
        )
    }

    /// Advance the read cursor for a conversation. Never moves backwards and
    /// never past the newest message in the conversation. Returns the stored
    /// cursor. Non-participants get `NotFound`.
    pub fn mark_dm_read(
        &self,
        user_id: &str,
        conversation_id: &str,
        message_id: Option<i64>,
    ) -> Result<i64, SocialError> {
        let mut guard = self.conn();
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let conv = Self::dm_conversation_on(&tx, conversation_id)?
            .ok_or_else(|| SocialError::NotFound("conversation not found".into()))?;
        if !conv.has_participant(user_id) {
            return Err(SocialError::NotFound("conversation not found".into()));
        }
        let latest: i64 = tx.query_row(
            "SELECT COALESCE(MAX(id), 0) FROM dm_messages WHERE conversation_id = ?1",
            params![conversation_id],
            |r| r.get(0),
        )?;
        let target = match message_id {
            Some(m) => m.clamp(0, latest),
            None => latest,
        };
        let existing: Option<i64> = tx
            .query_row(
                "SELECT last_read_message_id FROM dm_read_state WHERE user_id = ?1 AND conversation_id = ?2",
                params![user_id, conversation_id],
                |r| r.get(0),
            )
            .optional()?;
        let current = existing.unwrap_or(0);
        let next = current.max(target);
        tx.execute(
            "INSERT INTO dm_read_state(user_id, conversation_id, last_read_message_id, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id, conversation_id) DO UPDATE SET
                 last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id),
                 updated_at = excluded.updated_at",
            params![user_id, conversation_id, next, now_iso()],
        )?;
        tx.commit()?;
        Ok(next)
    }

    /// If an attachment belongs to a private message, return its conversation
    /// id so downloads can be authorized against conversation membership.
    pub fn dm_attachment_conversation(&self, attachment_id: &str) -> rusqlite::Result<Option<String>> {
        let conn = self.conn();
        conn.query_row(
            "SELECT m.conversation_id FROM dm_attachments d
             JOIN dm_messages m ON m.id = d.dm_message_id
             WHERE d.attachment_id = ?1",
            params![attachment_id],
            |r| r.get(0),
        )
        .optional()
    }

    pub fn meta_get(&self, key: &str) -> rusqlite::Result<Option<String>> {
        let conn = self.conn();
        conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0))
            .optional()
    }

    pub fn meta_set(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

/// Parse a date produced by `chrono::DateTime::parse_from_rfc3339`.
pub fn parse_iso(s: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&chrono::Utc))
}

/// Default session lifetime.
pub const SESSION_TTL_SECS: i64 = 30 * 24 * 60 * 60;
pub const SESSION_REFRESH_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;

pub fn session_expiry() -> i64 {
    now_secs() + SESSION_TTL_SECS
}

#[allow(dead_code)]
fn _unused(_: Duration) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invites_are_single_use_and_revocable() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("t.db")).unwrap();
        let owner = db
            .create_owner_if_empty("owner", "Owner", "hash")
            .unwrap()
            .unwrap();
        assert_eq!(owner.role, "owner");
        let code = db.ensure_active_invite(&owner.id).unwrap();
        assert_eq!(db.list_active_invites().unwrap().len(), 1);
        let alice = db
            .register_with_invite(&code, "alice", "Alice", "hash", 5)
            .unwrap();
        assert_eq!(alice.role, "member");
        let active = db.list_active_invites().unwrap();
        assert!(
            active.is_empty(),
            "used single-use invite must not be active: {:?}",
            active
                .iter()
                .map(|i| (i.code.clone(), i.uses, i.max_uses, i.state.clone()))
                .collect::<Vec<_>>()
        );
        let code2 = db
            .create_invite_with(&owner.id, None, Some(3), Some("multi"))
            .unwrap();
        let _ = db
            .register_with_invite(&code2, "bob", "Bob", "hash", 5)
            .unwrap();
        let _ = db
            .register_with_invite(&code2, "carol", "Carol", "hash", 5)
            .unwrap();
        assert_eq!(db.list_active_invites().unwrap().len(), 1);
        let _ = db
            .register_with_invite(&code2, "dave", "Dave", "hash", 10)
            .unwrap();
        assert!(db.register_with_invite(&code2, "erin", "Erin", "hash", 10).is_err());
        let code3 = db
            .create_invite_with(&owner.id, Some(now_secs() - 5), Some(2), None)
            .unwrap();
        assert!(db.register_with_invite(&code3, "frank", "Frank", "hash", 10).is_err());
        let code4 = db
            .create_invite_with(&owner.id, None, Some(2), None)
            .unwrap();
        assert!(db.revoke_invite(&code4).unwrap());
        assert!(db.register_with_invite(&code4, "grace", "Grace", "hash", 10).is_err());
        let all = db.list_invites(false).unwrap();
        let states: Vec<(String, String)> = all
            .iter()
            .map(|i| (i.code.clone(), i.state.clone()))
            .collect();
        assert!(states.iter().any(|(c, s)| c == &code && s == "exhausted"));
        assert!(states.iter().any(|(c, s)| c == &code3 && s == "expired"));
        assert!(states.iter().any(|(c, s)| c == &code4 && s == "revoked"));
    }

    #[test]
    fn migration_upgrades_legacy_database_additively() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    display_name TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_color TEXT NOT NULL,
                    is_owner INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
                 CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
                    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
                 CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL);
                 CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL,
                    user_id TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', client_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
                 CREATE TABLE attachments (id TEXT PRIMARY KEY, message_id INTEGER, uploader_id TEXT NOT NULL,
                    original_name TEXT NOT NULL, internal_name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE invites (code TEXT PRIMARY KEY, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
                    used_by TEXT, used_at TEXT);
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO users VALUES ('u1','owner','Owner','h','#fff',1,'2025-01-01T00:00:00.000Z');
                 INSERT INTO users VALUES ('u2','alice','Alice','h','#fff',0,'2025-01-01T00:00:00.000Z');
                 INSERT INTO channels VALUES ('general','general','text',0);
                 INSERT INTO messages(channel_id,user_id,content,client_id,created_at) VALUES ('general','u2','legacy hello','c1','2025-01-01T00:00:00.000Z');
                 INSERT INTO invites(code,created_by,created_at,used_by,used_at) VALUES ('USED1234','u1','2025-01-01T00:00:00.000Z','u2','2025-01-02T00:00:00.000Z');
                 INSERT INTO invites(code,created_by,created_at) VALUES ('OPEN1234','u1','2025-01-01T00:00:00.000Z');
                 INSERT INTO sessions VALUES ('hash1','u1',100,9999999999);",
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        let owner = db.user_by_id("u1").unwrap().unwrap();
        assert_eq!(owner.role, "owner");
        let alice = db.user_by_id("u2").unwrap().unwrap();
        assert_eq!(alice.role, "member");
        assert_eq!(db.list_roles().unwrap().len(), 4);
        let msgs = db.list_messages("general", None, None, 50).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "legacy hello");
        let hits = db.search_messages(&["general".into()], "legacy", None, None, None, None, 20).unwrap();
        assert_eq!(hits.len(), 1, "legacy messages must be searchable after migration");
        let sessions = db.list_sessions(None).unwrap();
        assert_eq!(sessions.len(), 1);
        assert!(!sessions[0].id.is_empty());
        let invites = db.list_invites(false).unwrap();
        let used = invites.iter().find(|i| i.code == "USED1234").unwrap();
        assert_eq!(used.max_uses, Some(1));
        assert_eq!(used.uses, 1);
        let open = invites.iter().find(|i| i.code == "OPEN1234").unwrap();
        assert_eq!(open.max_uses, Some(1));
        assert_eq!(open.uses, 0);
        // Opening again is idempotent and preserves data.
        drop(db);
        let db = Db::open(&path).unwrap();
        assert_eq!(db.list_messages("general", None, None, 50).unwrap().len(), 1);
        assert!(db.role_by_id("moderator").unwrap().is_some());
        let _ = db.cleanup_orphan_attachments(chrono::Utc::now());

        // Schema v7: friends, blocks and direct messages are additive; the
        // legacy owner account and earlier migrations remain intact.
        let conn = Connection::open(&path).unwrap();
        let version: String = conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, "7");
        for table in [
            "friend_requests",
            "friendships",
            "user_blocks",
            "dm_conversations",
            "dm_messages",
            "dm_read_state",
            "dm_attachments",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing table {table}");
        }
        let (bio, accent, presence, privacy_bio, privacy_activity, image_id): (
            String,
            String,
            String,
            i64,
            i64,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT bio, accent_color, presence, privacy_bio, privacy_activity, avatar_image_id FROM users WHERE username = 'owner'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(bio, "");
        assert_eq!(accent, "");
        assert_eq!(presence, "online");
        assert_eq!(privacy_bio, 1);
        assert_eq!(privacy_activity, 1);
        assert_eq!(image_id, None);
        for table in ["profile_images", "custom_badges", "user_badges"] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing table {table}");
        }
        let emoji_table: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'custom_emojis'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(emoji_table, 1);
        let legacy_content: String = conn
            .query_row("SELECT content FROM messages WHERE client_id = 'c1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(legacy_content, "legacy hello");
        drop(conn);
        let owner_role = db.role_by_id("owner").unwrap().unwrap();
        assert!(owner_role.global_permissions.iter().any(|p| p == "manage_emojis"));
        let admin_role = db.role_by_id("administrator").unwrap().unwrap();
        assert!(admin_role.global_permissions.iter().any(|p| p == "manage_emojis"));
        let member_role = db.role_by_id("member").unwrap().unwrap();
        assert!(!member_role.global_permissions.iter().any(|p| p == "manage_emojis"));
        assert!(db.list_emojis(true).unwrap().is_empty());
    }
}
