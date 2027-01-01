//! Centralized authorization: global role permissions and per-channel
//! allow/deny/inherit overrides. Every protected HTTP and WebSocket operation
//! must go through these helpers; the UI is never trusted.

use std::collections::{HashMap, HashSet};

use super::db::Db;
use super::models::{RoleRow, UserRow};

pub const OWNER_ROLE: &str = "owner";
pub const ADMIN_ROLE: &str = "administrator";
pub const MODERATOR_ROLE: &str = "moderator";
pub const MEMBER_ROLE: &str = "member";

pub const GLOBAL_MANAGE_SERVER: &str = "manage_server";
pub const GLOBAL_MANAGE_ROLES: &str = "manage_roles";
pub const GLOBAL_MANAGE_CHANNELS: &str = "manage_channels";
pub const GLOBAL_MANAGE_INVITES: &str = "manage_invites";
pub const GLOBAL_MANAGE_MEMBERS: &str = "manage_members";
pub const GLOBAL_BAN_MEMBERS: &str = "ban_members";
pub const GLOBAL_MANAGE_SESSIONS: &str = "manage_sessions";
pub const GLOBAL_MANAGE_STORAGE: &str = "manage_storage";
pub const GLOBAL_VIEW_AUDIT: &str = "view_audit";
pub const GLOBAL_MANAGE_MESSAGES: &str = "manage_messages";
pub const GLOBAL_PIN_MESSAGES: &str = "pin_messages";
pub const GLOBAL_MANAGE_EMOJIS: &str = "manage_emojis";

pub const ALL_GLOBAL_PERMISSIONS: &[&str] = &[
    GLOBAL_MANAGE_SERVER,
    GLOBAL_MANAGE_ROLES,
    GLOBAL_MANAGE_CHANNELS,
    GLOBAL_MANAGE_INVITES,
    GLOBAL_MANAGE_MEMBERS,
    GLOBAL_BAN_MEMBERS,
    GLOBAL_MANAGE_SESSIONS,
    GLOBAL_MANAGE_STORAGE,
    GLOBAL_VIEW_AUDIT,
    GLOBAL_MANAGE_MESSAGES,
    GLOBAL_PIN_MESSAGES,
    GLOBAL_MANAGE_EMOJIS,
];

pub const CH_VIEW: &str = "view_channel";
pub const CH_SEND: &str = "send_messages";
pub const CH_EDIT_OWN: &str = "edit_own_messages";
pub const CH_DELETE_OWN: &str = "delete_own_messages";
pub const CH_DELETE_OTHERS: &str = "delete_others_messages";
pub const CH_MANAGE_MESSAGES: &str = "manage_messages";
pub const CH_PIN: &str = "pin_messages";
pub const CH_REACT: &str = "add_reactions";
pub const CH_JOIN_VOICE: &str = "join_voice";
pub const CH_SPEAK: &str = "speak";
pub const CH_MANAGE: &str = "manage_channel";
pub const CH_MANAGE_MEMBERS: &str = "manage_channel_members";
pub const CH_USE_MUSIC: &str = "use_music";
pub const CH_MANAGE_MUSIC: &str = "manage_music";

pub const ALL_CHANNEL_PERMISSIONS: &[&str] = &[
    CH_VIEW,
    CH_SEND,
    CH_EDIT_OWN,
    CH_DELETE_OWN,
    CH_DELETE_OTHERS,
    CH_MANAGE_MESSAGES,
    CH_PIN,
    CH_REACT,
    CH_JOIN_VOICE,
    CH_SPEAK,
    CH_MANAGE,
    CH_MANAGE_MEMBERS,
    CH_USE_MUSIC,
    CH_MANAGE_MUSIC,
];

pub const MEMBER_CHANNEL_PERMISSIONS: &[&str] = &[
    CH_VIEW,
    CH_SEND,
    CH_EDIT_OWN,
    CH_DELETE_OWN,
    CH_REACT,
    CH_JOIN_VOICE,
    CH_SPEAK,
    CH_USE_MUSIC,
];

pub const MODERATOR_CHANNEL_PERMISSIONS: &[&str] = &[
    CH_VIEW,
    CH_SEND,
    CH_EDIT_OWN,
    CH_DELETE_OWN,
    CH_DELETE_OTHERS,
    CH_MANAGE_MESSAGES,
    CH_PIN,
    CH_REACT,
    CH_JOIN_VOICE,
    CH_SPEAK,
    CH_USE_MUSIC,
    CH_MANAGE_MUSIC,
];

pub const ADMIN_GLOBAL_PERMISSIONS: &[&str] = &[
    GLOBAL_MANAGE_ROLES,
    GLOBAL_MANAGE_CHANNELS,
    GLOBAL_MANAGE_INVITES,
    GLOBAL_MANAGE_MEMBERS,
    GLOBAL_BAN_MEMBERS,
    GLOBAL_MANAGE_SESSIONS,
    GLOBAL_MANAGE_STORAGE,
    GLOBAL_VIEW_AUDIT,
    GLOBAL_MANAGE_MESSAGES,
    GLOBAL_PIN_MESSAGES,
    GLOBAL_MANAGE_EMOJIS,
];

pub const MODERATOR_GLOBAL_PERMISSIONS: &[&str] =
    &[GLOBAL_MANAGE_MEMBERS, GLOBAL_VIEW_AUDIT, GLOBAL_MANAGE_MESSAGES, GLOBAL_PIN_MESSAGES];

/// The effective access of a user: their role plus the owner bypass.
#[derive(Debug, Clone)]
pub struct Access {
    pub role: RoleRow,
    pub is_owner: bool,
    global: HashSet<String>,
    channel_defaults: HashSet<String>,
}

impl Access {
    pub fn rank(&self) -> i64 {
        if self.is_owner {
            100
        } else {
            self.role.rank
        }
    }

    pub fn has_global(&self, permission: &str) -> bool {
        self.is_owner || self.global.contains(permission)
    }

    pub fn has_channel_default(&self, permission: &str) -> bool {
        self.is_owner || self.channel_defaults.contains(permission)
    }

    pub fn global_permissions(&self) -> Vec<String> {
        if self.is_owner {
            ALL_GLOBAL_PERMISSIONS.iter().map(|p| p.to_string()).collect()
        } else {
            let mut v: Vec<String> = self.global.iter().cloned().collect();
            v.sort();
            v
        }
    }

    pub fn channel_default_permissions(&self) -> Vec<String> {
        if self.is_owner {
            ALL_CHANNEL_PERMISSIONS.iter().map(|p| p.to_string()).collect()
        } else {
            let mut v: Vec<String> = self.channel_defaults.iter().cloned().collect();
            v.sort();
            v
        }
    }

    /// Can this user assign/remove `target`'s current role and grant `new_role`?
    pub fn can_manage_role(&self, target: &UserRow, target_role: &RoleRow, new_role: Option<&RoleRow>) -> bool {
        if target.is_owner {
            return false;
        }
        if self.is_owner {
            // The unique owner role is never granted through the member UI.
            return new_role.map(|r| r.id != OWNER_ROLE).unwrap_or(true);
        }
        if !self.has_global(GLOBAL_MANAGE_ROLES) {
            return false;
        }
        if target.id == self.role.id {
            // A role row id is not a user id; this branch is only for clarity.
        }
        if target_role.rank >= self.rank() {
            return false;
        }
        match new_role {
            None => true,
            Some(r) => {
                if r.id == OWNER_ROLE || r.rank >= self.rank() {
                    return false;
                }
                let actor_global: HashSet<&str> = self.global.iter().map(|s| s.as_str()).collect();
                let actor_channel: HashSet<&str> =
                    self.channel_defaults.iter().map(|s| s.as_str()).collect();
                r.global_permissions.iter().all(|p| actor_global.contains(p.as_str()))
                    && r.channel_permissions.iter().all(|p| actor_channel.contains(p.as_str()))
            }
        }
    }
}

fn decode_list(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

pub fn role_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RoleRow> {
    let global_raw: String = row.get(5)?;
    let channel_raw: String = row.get(6)?;
    Ok(RoleRow {
        id: row.get(0)?,
        name: row.get(1)?,
        color: row.get(2)?,
        rank: row.get(3)?,
        system: row.get::<_, i64>(4)? != 0,
        global_permissions: decode_list(&global_raw),
        channel_permissions: decode_list(&channel_raw),
    })
}

pub fn access_for(db: &Db, user: &UserRow) -> Result<Access, rusqlite::Error> {
    let role_id = if user.is_owner { OWNER_ROLE } else { user.role.as_str() };
    let role = db
        .role_by_id(role_id)?
        .or_else(|| db.role_by_id(MEMBER_ROLE).ok().flatten())
        .unwrap_or_else(|| RoleRow {
            id: MEMBER_ROLE.into(),
            name: "Member".into(),
            color: "#99aab5".into(),
            rank: 0,
            system: true,
            global_permissions: vec![],
            channel_permissions: MEMBER_CHANNEL_PERMISSIONS.iter().map(|p| p.to_string()).collect(),
        });
    let global = role.global_permissions.iter().cloned().collect();
    let channel_defaults = role.channel_permissions.iter().cloned().collect();
    Ok(Access {
        role,
        is_owner: user.is_owner,
        global,
        channel_defaults,
    })
}

/// Resolve one channel permission for a user, including role/user overrides.
pub fn channel_allowed(
    db: &Db,
    user: &UserRow,
    channel_id: &str,
    permission: &str,
) -> Result<bool, rusqlite::Error> {
    if user.is_owner {
        return Ok(db.channel_by_id(channel_id)?.is_some());
    }
    if db.channel_by_id(channel_id)?.is_none() {
        return Ok(false);
    }
    // Visibility gates every other channel permission: a user who may not view
    // a channel cannot send, react, edit, join voice or manage anything in it,
    // even when an unrelated permission was explicitly allowed.
    if permission != CH_VIEW && !channel_allowed(db, user, channel_id, CH_VIEW)? {
        return Ok(false);
    }
    let access = access_for(db, user)?;
    let overrides = db.channel_permission_overrides(channel_id)?;
    let mut allowed = access.has_channel_default(permission);
    if let Some(v) = overrides
        .iter()
        .find(|e| e.target_type == "role" && e.target_id == access.role.id && e.permission == permission)
        .and_then(|e| e.allow)
    {
        allowed = v;
    }
    if let Some(v) = overrides
        .iter()
        .find(|e| e.target_type == "user" && e.target_id == user.id && e.permission == permission)
        .and_then(|e| e.allow)
    {
        allowed = v;
    }
    Ok(allowed)
}

pub fn channel_permission_map(
    db: &Db,
    user: &UserRow,
    channel_id: &str,
) -> Result<HashMap<String, bool>, rusqlite::Error> {
    let mut map = HashMap::new();
    for permission in ALL_CHANNEL_PERMISSIONS {
        map.insert(permission.to_string(), channel_allowed(db, user, channel_id, permission)?);
    }
    Ok(map)
}

pub fn visible_channel_ids(db: &Db, user: &UserRow) -> Result<Vec<String>, rusqlite::Error> {
    let channels = db.list_channels()?;
    let mut out = Vec::new();
    for c in channels {
        if channel_allowed(db, user, &c.id, CH_VIEW)? {
            out.push(c.id);
        }
    }
    Ok(out)
}

pub fn can_manage_channel(db: &Db, user: &UserRow, channel_id: &str) -> Result<bool, rusqlite::Error> {
    if user.is_owner {
        return Ok(db.channel_by_id(channel_id)?.is_some());
    }
    let access = access_for(db, user)?;
    if access.has_global(GLOBAL_MANAGE_CHANNELS) {
        return Ok(true);
    }
    channel_allowed(db, user, channel_id, CH_MANAGE)
}

pub fn can_manage_channel_members(
    db: &Db,
    user: &UserRow,
    channel_id: &str,
) -> Result<bool, rusqlite::Error> {
    if user.is_owner {
        return Ok(db.channel_by_id(channel_id)?.is_some());
    }
    let access = access_for(db, user)?;
    if access.has_global(GLOBAL_MANAGE_CHANNELS) {
        return Ok(true);
    }
    channel_allowed(db, user, channel_id, CH_MANAGE_MEMBERS)
}

/// Validate that a role definition does not exceed the actor's authority.
pub fn validate_role_definition(
    actor: &Access,
    rank: i64,
    global: &[String],
    channel: &[String],
) -> Result<(), String> {
    if rank < 0 || rank > 90 {
        return Err("role rank must be between 0 and 90".into());
    }
    if !global.iter().all(|p| ALL_GLOBAL_PERMISSIONS.contains(&p.as_str())) {
        return Err("role contains an unknown global permission".into());
    }
    if !channel.iter().all(|p| ALL_CHANNEL_PERMISSIONS.contains(&p.as_str())) {
        return Err("role contains an unknown channel permission".into());
    }
    if actor.is_owner {
        return Ok(());
    }
    if !actor.has_global(GLOBAL_MANAGE_ROLES) {
        return Err("you do not have permission to manage roles".into());
    }
    if rank >= actor.rank() {
        return Err("you cannot create or grant a role at or above your own rank".into());
    }
    for p in global {
        if !actor.has_global(p) {
            return Err("you cannot grant a permission you do not have".into());
        }
    }
    for p in channel {
        if !actor.has_channel_default(p) {
            return Err("you cannot grant a channel permission you do not have".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_lists_are_consistent() {
        for p in MEMBER_CHANNEL_PERMISSIONS {
            assert!(ALL_CHANNEL_PERMISSIONS.contains(p));
        }
        for p in MODERATOR_CHANNEL_PERMISSIONS {
            assert!(ALL_CHANNEL_PERMISSIONS.contains(p));
        }
        for p in ADMIN_GLOBAL_PERMISSIONS {
            assert!(ALL_GLOBAL_PERMISSIONS.contains(p));
        }
        for p in MODERATOR_GLOBAL_PERMISSIONS {
            assert!(ALL_GLOBAL_PERMISSIONS.contains(p));
        }
    }
}
