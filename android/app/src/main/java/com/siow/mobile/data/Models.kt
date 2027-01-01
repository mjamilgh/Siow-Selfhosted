package com.siow.mobile.data

import org.json.JSONArray
import org.json.JSONObject

// ------------------------------------------------------------------ JSON helpers

internal fun JSONObject.optStr(key: String, def: String = ""): String {
    if (!has(key) || isNull(key)) return def
    return optString(key, def)
}

internal fun JSONObject.strOrNull(key: String): String? {
    if (!has(key) || isNull(key)) return null
    val s = optString(key, "")
    return s.ifEmpty { null }
}

internal fun JSONObject.optBool(key: String, def: Boolean = false): Boolean {
    if (!has(key) || isNull(key)) return def
    return optBoolean(key, def)
}

internal fun JSONObject.optLong(key: String, def: Long = 0L): Long {
    if (!has(key) || isNull(key)) return def
    return optLong(key, def)
}

internal fun JSONObject.longOrNull(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    return optLong(key)
}

internal fun JSONObject.objOrNull(key: String): JSONObject? {
    if (!has(key) || isNull(key)) return null
    return optJSONObject(key)
}

internal fun JSONObject.arrOrNull(key: String): JSONArray? {
    if (!has(key) || isNull(key)) return null
    return optJSONArray(key)
}

internal fun JSONArray.objs(): List<JSONObject> {
    val out = ArrayList<JSONObject>(length())
    for (i in 0 until length()) {
        optJSONObject(i)?.let { out.add(it) }
    }
    return out
}

internal fun JSONArray.strings(): List<String> {
    val out = ArrayList<String>(length())
    for (i in 0 until length()) {
        if (!isNull(i)) out.add(optString(i, ""))
    }
    return out
}

internal fun parseJsonObject(raw: String): JSONObject? = try {
    JSONObject(raw)
} catch (_: Throwable) {
    null
}

// ------------------------------------------------------------------ models

data class UserBrief(
    val id: String,
    val username: String,
    val displayName: String,
    val avatarColor: String,
    val avatarUrl: String?,
    val accentColor: String?,
) {
    val accent: String get() = accentColor ?: avatarColor
    val initials: String
        get() = displayName.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.take(2)
            .joinToString("") { it.first().uppercase() }.ifEmpty { username.take(1).uppercase() }
}

data class User(
    val id: String,
    val username: String,
    val displayName: String,
    val avatarColor: String,
    val isOwner: Boolean,
    val online: Boolean,
    val createdAt: String,
    val role: String,
    val roleName: String,
    val roleColor: String,
    val rank: Long,
    val banned: Boolean,
    val kicked: Boolean,
    val banReason: String?,
    val presence: String,
    val avatarUrl: String?,
    val accentColor: String?,
) {
    val brief: UserBrief get() = UserBrief(id, username, displayName, avatarColor, avatarUrl, accentColor)
    val accent: String get() = accentColor ?: avatarColor
}

data class ChannelPerms(
    val viewChannel: Boolean,
    val sendMessages: Boolean,
    val editOwnMessages: Boolean,
    val deleteOwnMessages: Boolean,
    val deleteOthersMessages: Boolean,
    val manageMessages: Boolean,
    val pinMessages: Boolean,
    val addReactions: Boolean,
    val joinVoice: Boolean,
    val speak: Boolean,
    val manageChannel: Boolean,
    val manageChannelMembers: Boolean,
    val useMusic: Boolean,
    val manageMusic: Boolean,
)

data class Channel(
    val id: String,
    val name: String,
    val kind: String,
    val position: Long,
    val topic: String?,
    val permissions: ChannelPerms?,
) {
    val isText: Boolean get() = kind == "text"
    val isVoice: Boolean get() = kind == "voice"
}

data class Attachment(
    val id: String,
    val filename: String,
    val mime: String,
    val size: Long,
    val url: String,
) {
    val isImage: Boolean get() = mime.startsWith("image/") && !isGif
    val isGif: Boolean get() = mime.equals("image/gif", true) || (mime.startsWith("image/") && filename.endsWith(".gif", true))
    val isVideo: Boolean get() = mime.startsWith("video/")
    val isAudio: Boolean get() = mime.startsWith("audio/")
    val isSvg: Boolean get() = mime.equals("image/svg+xml", true)
}

data class CustomEmoji(
    val id: String,
    val name: String,
    val shortcode: String,
    val url: String,
    val mime: String,
    val size: Long,
    val width: Int,
    val height: Int,
    val animated: Boolean,
    val enabled: Boolean,
    val createdBy: String,
    val createdByName: String,
    val createdAt: String,
    val updatedAt: String,
)

data class Reaction(
    val emoji: String,
    val count: Long,
    val users: List<UserBrief>,
    val customEmoji: CustomEmoji?,
)

data class ReplyPreview(
    val id: Long,
    val channelId: String,
    val user: UserBrief,
    val content: String,
    val deleted: Boolean,
    val attachments: List<Attachment>,
)

enum class SendState { SENT, PENDING, FAILED }

data class Message(
    val id: Long,
    val channelId: String,
    val user: UserBrief,
    val content: String,
    val clientId: String,
    val createdAt: String,
    val attachments: List<Attachment> = emptyList(),
    val editedAt: String? = null,
    val deletedAt: String? = null,
    val deletedBy: String? = null,
    val replyToId: Long? = null,
    val replyPreview: ReplyPreview? = null,
    val pinnedAt: String? = null,
    val pinnedBy: String? = null,
    val reactions: List<Reaction> = emptyList(),
    val mentionedUserIds: List<String> = emptyList(),
    val sendState: SendState = SendState.SENT,
    val localError: String? = null,
) {
    val isDeleted: Boolean get() = deletedAt != null
    val key: String get() = if (clientId.isNotEmpty()) "c:$clientId" else "i:$id"
}

data class DmMessage(
    val id: Long,
    val conversationId: String,
    val user: UserBrief,
    val content: String,
    val clientId: String,
    val createdAt: String,
    val deletedAt: String? = null,
    val attachments: List<Attachment> = emptyList(),
    val sendState: SendState = SendState.SENT,
    val localError: String? = null,
) {
    val isDeleted: Boolean get() = deletedAt != null
    val key: String get() = if (clientId.isNotEmpty()) "c:$clientId" else "i:$id"
}

data class SocialUser(
    val id: String,
    val username: String,
    val displayName: String,
    val avatarColor: String,
    val avatarUrl: String?,
    val accentColor: String?,
    val online: Boolean,
    val presence: String,
) {
    val brief: UserBrief get() = UserBrief(id, username, displayName, avatarColor, avatarUrl, accentColor)
    val accent: String get() = accentColor ?: avatarColor
    val initials: String get() = brief.initials
}

data class FriendEntry(val user: SocialUser, val since: String, val conversationId: String?)
data class FriendRequest(val id: Long, val user: SocialUser, val direction: String, val createdAt: String)
data class BlockedUser(val user: SocialUser, val blockedAt: String)
data class FriendsSnapshot(
    val friends: List<FriendEntry> = emptyList(),
    val incoming: List<FriendRequest> = emptyList(),
    val outgoing: List<FriendRequest> = emptyList(),
    val blocked: List<BlockedUser> = emptyList(),
)

data class UserLookup(
    val user: SocialUser,
    val relationship: String,
    val requestId: Long?,
    val conversationId: String?,
)

data class DmConversation(
    val id: String,
    val peer: SocialUser,
    val createdAt: String,
    val lastMessageAt: String?,
    val lastMessage: DmMessage?,
    val unread: Long,
    val canSend: Boolean,
)

data class UnreadInfo(
    val channelId: String,
    val lastReadMessageId: Long,
    val unread: Long,
    val mentions: Long,
    val firstUnreadId: Long?,
    val latestMentionId: Long?,
)

data class Role(
    val id: String,
    val name: String,
    val color: String,
    val rank: Long,
    val system: Boolean,
    val globalPermissions: List<String>,
    val channelPermissions: List<String>,
)

data class Badge(val id: String, val name: String, val description: String, val icon: String, val color: String)

data class Privacy(val bio: Boolean, val status: Boolean, val activity: Boolean, val voice: Boolean)

data class OwnProfile(
    val id: String,
    val username: String,
    val displayName: String,
    val avatarColor: String,
    val accentColor: String,
    val bio: String,
    val customStatus: String,
    val presence: String,
    val privacy: Privacy,
    val avatarUrl: String?,
    val bannerUrl: String?,
    val role: String,
    val roleName: String,
    val roleColor: String,
    val rank: Long,
    val isOwner: Boolean,
    val badges: List<Badge>,
    val createdAt: String,
    val updatedAt: String,
)

data class PublicProfile(
    val id: String,
    val username: String,
    val displayName: String,
    val avatarColor: String,
    val accentColor: String,
    val avatarUrl: String?,
    val bannerUrl: String?,
    val bio: String?,
    val customStatus: String?,
    val presence: String,
    val online: Boolean,
    val role: String,
    val roleName: String,
    val roleColor: String,
    val rank: Long,
    val isOwner: Boolean,
    val badges: List<Badge>,
    val activityKind: String?,
    val voiceChannelId: String?,
    val voiceChannelName: String?,
    val createdAt: String,
)

data class ProfileLimits(
    val displayNameMax: Int,
    val bioMax: Int,
    val statusMax: Int,
    val avatarMaxBytes: Long,
    val bannerMaxBytes: Long,
    val avatarSize: Int,
    val bannerWidth: Int,
    val bannerHeight: Int,
    val allowedTypes: List<String>,
)

data class ServerInfo(
    val name: String,
    val version: String,
    val maxUsers: Int,
    val maxUploadBytes: Long,
    val userCount: Int,
)

data class GifResult(
    val id: String,
    val title: String,
    val previewUrl: String,
    val width: Int,
    val height: Int,
    val provider: String,
)

data class GifSearchResponse(val configured: Boolean, val provider: String?, val results: List<GifResult>)

data class HealthInfo(val ok: Boolean, val name: String, val version: String, val secure: Boolean, val users: Int, val maxUsers: Int)

// ------------------------------------------------------------------ voice & music

data class VoiceMember(
    val user: UserBrief,
    val muted: Boolean,
    val deafened: Boolean,
    val sharing: Boolean,
)

data class VoiceSnapshot(
    val channelId: String?,
    val members: List<VoiceMember>,
    val sharerUserId: String?,
) {
    companion object {
        val EMPTY = VoiceSnapshot(null, emptyList(), null)
    }
}

/** Server-provided ICE/TURN server entry (Cloudflare Realtime credentials on the cloud backend). */
data class IceServerConfig(
    val urls: List<String>,
    val username: String? = null,
    val credential: String? = null,
)

data class MusicError(val code: String, val message: String)

data class MusicTrack(
    val id: String,
    val title: String,
    val artist: String,
    val artwork: String?,
    val durationMs: Long?,
    val isLive: Boolean,
    val source: String,
    val requestedBy: UserBrief?,
    val provider: String?,
    val license: String?,
    val licenseUrl: String?,
)

data class MusicSearchResult(
    val index: Int,
    val provider: String,
    val title: String,
    val artist: String,
    val durationMs: Long?,
    val license: String,
    val licenseUrl: String?,
    val licenseVerified: Boolean,
    val playable: Boolean,
    val isRadio: Boolean,
)

data class MusicState(
    val channelId: String,
    val revision: Long,
    val active: Boolean,
    val bot: UserBrief?,
    val status: String,
    val currentTrack: MusicTrack?,
    val positionMs: Long,
    val positionUpdatedAt: Long,
    val queue: List<MusicTrack>,
    val volume: Int,
    val shuffle: Boolean,
    val repeat: String,
    val listeners: Int,
    val error: MusicError?,
    val updatedAt: Long,
)

// ------------------------------------------------------------------ session

data class Session(val serverUrl: String, val token: String, val user: UserBrief, val serverName: String)

data class LoginResponse(val token: String, val user: User, val server: ServerInfo)

class ApiException(
    val status: Int,
    message: String,
    val retryAfterSecs: Int? = null,
    val code: String? = null,
) : Exception(message)
class NetworkException(message: String) : Exception(message)

// ------------------------------------------------------------------ parsers

fun parseBrief(o: JSONObject?): UserBrief? {
    if (o == null) return null
    return UserBrief(
        id = o.optStr("id"),
        username = o.optStr("username"),
        displayName = o.optStr("display_name").ifEmpty { o.optStr("username") },
        avatarColor = o.optStr("avatar_color", "#5865F2").ifEmpty { "#5865F2" },
        avatarUrl = o.strOrNull("avatar_url"),
        accentColor = o.strOrNull("accent_color"),
    )
}

fun parseUser(o: JSONObject): User = User(
    id = o.optStr("id"),
    username = o.optStr("username"),
    displayName = o.optStr("display_name").ifEmpty { o.optStr("username") },
    avatarColor = o.optStr("avatar_color", "#5865F2").ifEmpty { "#5865F2" },
    isOwner = o.optBool("is_owner"),
    online = o.optBool("online"),
    createdAt = o.optStr("created_at"),
    role = o.optStr("role"),
    roleName = o.optStr("role_name"),
    roleColor = o.optStr("role_color"),
    rank = o.optLong("rank"),
    banned = o.optBool("banned"),
    kicked = o.optBool("kicked"),
    banReason = o.strOrNull("ban_reason"),
    presence = o.optStr("presence", "offline"),
    avatarUrl = o.strOrNull("avatar_url"),
    accentColor = o.strOrNull("accent_color"),
)

fun parseChannelPerms(o: JSONObject?): ChannelPerms? {
    if (o == null) return null
    return ChannelPerms(
        viewChannel = o.optBool("view_channel"),
        sendMessages = o.optBool("send_messages"),
        editOwnMessages = o.optBool("edit_own_messages"),
        deleteOwnMessages = o.optBool("delete_own_messages"),
        deleteOthersMessages = o.optBool("delete_others_messages"),
        manageMessages = o.optBool("manage_messages"),
        pinMessages = o.optBool("pin_messages"),
        addReactions = o.optBool("add_reactions"),
        joinVoice = o.optBool("join_voice"),
        speak = o.optBool("speak"),
        manageChannel = o.optBool("manage_channel"),
        manageChannelMembers = o.optBool("manage_channel_members"),
        useMusic = o.optBool("use_music"),
        manageMusic = o.optBool("manage_music"),
    )
}

fun parseChannel(o: JSONObject): Channel = Channel(
    id = o.optStr("id"),
    name = o.optStr("name"),
    kind = o.optStr("kind", "text"),
    position = o.optLong("position"),
    topic = o.strOrNull("topic"),
    permissions = parseChannelPerms(o.objOrNull("permissions")),
)

fun parseAttachment(o: JSONObject): Attachment = Attachment(
    id = o.optStr("id"),
    filename = o.optStr("filename", "file"),
    mime = o.optStr("mime", "application/octet-stream"),
    size = o.optLong("size"),
    url = o.optStr("url"),
)

fun parseAttachments(a: JSONArray?): List<Attachment> = a?.objs()?.map { parseAttachment(it) } ?: emptyList()

fun parseEmoji(o: JSONObject): CustomEmoji = CustomEmoji(
    id = o.optStr("id"),
    name = o.optStr("name"),
    shortcode = o.optStr("shortcode"),
    url = o.optStr("url"),
    mime = o.optStr("mime"),
    size = o.optLong("size"),
    width = o.optLong("width").toInt(),
    height = o.optLong("height").toInt(),
    animated = o.optBool("animated"),
    enabled = o.optBool("enabled"),
    createdBy = o.optStr("created_by"),
    createdByName = o.optStr("created_by_name"),
    createdAt = o.optStr("created_at"),
    updatedAt = o.optStr("updated_at"),
)

fun parseReaction(o: JSONObject): Reaction = Reaction(
    emoji = o.optStr("emoji"),
    count = o.optLong("count"),
    users = o.arrOrNull("users")?.objs()?.mapNotNull { parseBrief(it) } ?: emptyList(),
    customEmoji = o.objOrNull("custom_emoji")?.let { parseEmoji(it) },
)

fun parseReactions(a: JSONArray?): List<Reaction> = a?.objs()?.map { parseReaction(it) } ?: emptyList()

fun parseReplyPreview(o: JSONObject?): ReplyPreview? {
    if (o == null) return null
    return ReplyPreview(
        id = o.optLong("id"),
        channelId = o.optStr("channel_id"),
        user = parseBrief(o.objOrNull("user")) ?: return null,
        content = o.optStr("content"),
        deleted = o.optBool("deleted"),
        attachments = parseAttachments(o.arrOrNull("attachments")),
    )
}

fun parseMessage(o: JSONObject): Message? {
    val user = parseBrief(o.objOrNull("user")) ?: return null
    return Message(
        id = o.optLong("id"),
        channelId = o.optStr("channel_id"),
        user = user,
        content = o.optStr("content"),
        clientId = o.optStr("client_id"),
        createdAt = o.optStr("created_at"),
        attachments = parseAttachments(o.arrOrNull("attachments")),
        editedAt = o.strOrNull("edited_at"),
        deletedAt = o.strOrNull("deleted_at"),
        deletedBy = o.strOrNull("deleted_by"),
        replyToId = o.longOrNull("reply_to_id"),
        replyPreview = parseReplyPreview(o.objOrNull("reply_preview")),
        pinnedAt = o.strOrNull("pinned_at"),
        pinnedBy = o.strOrNull("pinned_by"),
        reactions = parseReactions(o.arrOrNull("reactions")),
        mentionedUserIds = o.arrOrNull("mentioned_user_ids")?.strings() ?: emptyList(),
    )
}

fun parseDmMessage(o: JSONObject): DmMessage? {
    val user = parseBrief(o.objOrNull("user")) ?: return null
    return DmMessage(
        id = o.optLong("id"),
        conversationId = o.optStr("conversation_id"),
        user = user,
        content = o.optStr("content"),
        clientId = o.optStr("client_id"),
        createdAt = o.optStr("created_at"),
        deletedAt = o.strOrNull("deleted_at"),
        attachments = parseAttachments(o.arrOrNull("attachments")),
    )
}

fun parseSocialUser(o: JSONObject): SocialUser = SocialUser(
    id = o.optStr("id"),
    username = o.optStr("username"),
    displayName = o.optStr("display_name").ifEmpty { o.optStr("username") },
    avatarColor = o.optStr("avatar_color", "#5865F2").ifEmpty { "#5865F2" },
    avatarUrl = o.strOrNull("avatar_url"),
    accentColor = o.strOrNull("accent_color"),
    online = o.optBool("online"),
    presence = o.optStr("presence", "offline"),
)

fun parseFriendEntry(o: JSONObject): FriendEntry? {
    val u = o.objOrNull("user")?.let { parseSocialUser(it) } ?: return null
    return FriendEntry(u, o.optStr("since"), o.strOrNull("conversation_id"))
}

fun parseFriendRequest(o: JSONObject): FriendRequest? {
    val u = o.objOrNull("user")?.let { parseSocialUser(it) } ?: return null
    return FriendRequest(o.optLong("id"), u, o.optStr("direction"), o.optStr("created_at"))
}

fun parseBlocked(o: JSONObject): BlockedUser? {
    val u = o.objOrNull("user")?.let { parseSocialUser(it) } ?: return null
    return BlockedUser(u, o.optStr("blocked_at"))
}

fun parseFriendsSnapshot(o: JSONObject?): FriendsSnapshot {
    if (o == null) return FriendsSnapshot()
    return FriendsSnapshot(
        friends = o.arrOrNull("friends")?.objs()?.mapNotNull { parseFriendEntry(it) } ?: emptyList(),
        incoming = o.arrOrNull("incoming")?.objs()?.mapNotNull { parseFriendRequest(it) } ?: emptyList(),
        outgoing = o.arrOrNull("outgoing")?.objs()?.mapNotNull { parseFriendRequest(it) } ?: emptyList(),
        blocked = o.arrOrNull("blocked")?.objs()?.mapNotNull { parseBlocked(it) } ?: emptyList(),
    )
}

fun parseUserLookup(o: JSONObject): UserLookup? {
    val u = o.objOrNull("user")?.let { parseSocialUser(it) } ?: return null
    return UserLookup(u, o.optStr("relationship", "none"), o.longOrNull("request_id"), o.strOrNull("conversation_id"))
}

fun parseDmConversation(o: JSONObject): DmConversation? {
    val peer = o.objOrNull("peer")?.let { parseSocialUser(it) } ?: return null
    return DmConversation(
        id = o.optStr("id"),
        peer = peer,
        createdAt = o.optStr("created_at"),
        lastMessageAt = o.strOrNull("last_message_at"),
        lastMessage = o.objOrNull("last_message")?.let { parseDmMessage(it) },
        unread = o.optLong("unread"),
        canSend = o.optBool("can_send"),
    )
}

fun parseUnread(o: JSONObject): UnreadInfo = UnreadInfo(
    channelId = o.optStr("channel_id"),
    lastReadMessageId = o.optLong("last_read_message_id"),
    unread = o.optLong("unread"),
    mentions = o.optLong("mentions"),
    firstUnreadId = o.longOrNull("first_unread_id"),
    latestMentionId = o.longOrNull("latest_mention_id"),
)

fun parseRole(o: JSONObject): Role = Role(
    id = o.optStr("id"),
    name = o.optStr("name"),
    color = o.optStr("color"),
    rank = o.optLong("rank"),
    system = o.optBool("system"),
    globalPermissions = o.arrOrNull("global_permissions")?.strings() ?: emptyList(),
    channelPermissions = o.arrOrNull("channel_permissions")?.strings() ?: emptyList(),
)

fun parseBadge(o: JSONObject): Badge = Badge(
    id = o.optStr("id"),
    name = o.optStr("name"),
    description = o.optStr("description"),
    icon = o.optStr("icon"),
    color = o.optStr("color", "#7C5CFF"),
)

fun parseBadges(a: JSONArray?): List<Badge> = a?.objs()?.map { parseBadge(it) } ?: emptyList()

fun parsePrivacy(o: JSONObject?): Privacy = Privacy(
    bio = o?.optBool("bio", true) ?: true,
    status = o?.optBool("status", true) ?: true,
    activity = o?.optBool("activity", true) ?: true,
    voice = o?.optBool("voice", true) ?: true,
)

fun parseOwnProfile(o: JSONObject): OwnProfile = OwnProfile(
    id = o.optStr("id"),
    username = o.optStr("username"),
    displayName = o.optStr("display_name"),
    avatarColor = o.optStr("avatar_color", "#5865F2"),
    accentColor = o.optStr("accent_color", "#5865F2"),
    bio = o.optStr("bio"),
    customStatus = o.optStr("custom_status"),
    presence = o.optStr("presence", "online"),
    privacy = parsePrivacy(o.objOrNull("privacy")),
    avatarUrl = o.strOrNull("avatar_url"),
    bannerUrl = o.strOrNull("banner_url"),
    role = o.optStr("role"),
    roleName = o.optStr("role_name"),
    roleColor = o.optStr("role_color"),
    rank = o.optLong("rank"),
    isOwner = o.optBool("is_owner"),
    badges = parseBadges(o.arrOrNull("badges")),
    createdAt = o.optStr("created_at"),
    updatedAt = o.optStr("updated_at"),
)

fun parsePublicProfile(o: JSONObject): PublicProfile = PublicProfile(
    id = o.optStr("id"),
    username = o.optStr("username"),
    displayName = o.optStr("display_name"),
    avatarColor = o.optStr("avatar_color", "#5865F2"),
    accentColor = o.optStr("accent_color", "#5865F2"),
    avatarUrl = o.strOrNull("avatar_url"),
    bannerUrl = o.strOrNull("banner_url"),
    bio = o.strOrNull("bio"),
    customStatus = o.strOrNull("custom_status"),
    presence = o.optStr("presence", "offline"),
    online = o.optBool("online"),
    role = o.optStr("role"),
    roleName = o.optStr("role_name"),
    roleColor = o.optStr("role_color"),
    rank = o.optLong("rank"),
    isOwner = o.optBool("is_owner"),
    badges = parseBadges(o.arrOrNull("badges")),
    activityKind = o.objOrNull("activity")?.optStr("kind")?.ifEmpty { null },
    voiceChannelId = o.objOrNull("voice_room")?.optStr("channel_id")?.ifEmpty { null },
    voiceChannelName = o.objOrNull("voice_room")?.optStr("channel_name")?.ifEmpty { null },
    createdAt = o.optStr("created_at"),
)

fun parseProfileLimits(o: JSONObject?): ProfileLimits = ProfileLimits(
    displayNameMax = o?.optLong("display_name_max", 32)?.toInt() ?: 32,
    bioMax = o?.optLong("bio_max", 190)?.toInt() ?: 190,
    statusMax = o?.optLong("status_max", 80)?.toInt() ?: 80,
    avatarMaxBytes = o?.optLong("avatar_max_bytes", 4L * 1024 * 1024) ?: 4L * 1024 * 1024,
    bannerMaxBytes = o?.optLong("banner_max_bytes", 8L * 1024 * 1024) ?: 8L * 1024 * 1024,
    avatarSize = o?.optLong("avatar_size", 512)?.toInt() ?: 512,
    bannerWidth = o?.optLong("banner_width", 1200)?.toInt() ?: 1200,
    bannerHeight = o?.optLong("banner_height", 400)?.toInt() ?: 400,
    allowedTypes = o?.arrOrNull("allowed_types")?.strings() ?: listOf("image/png", "image/jpeg", "image/webp"),
)

fun parseServerInfo(o: JSONObject?): ServerInfo = ServerInfo(
    name = o?.optStr("name", "Siow") ?: "Siow",
    version = o?.optStr("version") ?: "",
    maxUsers = o?.optLong("max_users", 0)?.toInt() ?: 0,
    maxUploadBytes = o?.optLong("max_upload_bytes", 0) ?: 0,
    userCount = o?.optLong("user_count", 0)?.toInt() ?: 0,
)

fun parseVoiceSnapshot(o: JSONObject?): VoiceSnapshot {
    if (o == null) return VoiceSnapshot.EMPTY
    val members = o.arrOrNull("members")?.objs()?.mapNotNull { m ->
        val u = parseBrief(m.objOrNull("user")) ?: return@mapNotNull null
        VoiceMember(u, m.optBool("muted"), m.optBool("deafened"), m.optBool("sharing"))
    } ?: emptyList()
    return VoiceSnapshot(o.strOrNull("channel_id"), members, o.strOrNull("sharer_user_id"))
}

private val ICE_URL_REGEX = Regex("^(stun|stuns|turn|turns):", RegexOption.IGNORE_CASE)

/** Parses `/api/voice/ice-servers` ({ iceServers: [{ urls, username, credential }] }). */
fun parseIceServers(o: JSONObject?): List<IceServerConfig> {
    val arr = o?.arrOrNull("iceServers") ?: return emptyList()
    val out = ArrayList<IceServerConfig>()
    for (i in 0 until arr.length()) {
        val entry = arr.optJSONObject(i) ?: continue
        val rawUrls = ArrayList<String>()
        when (val raw = entry.opt("urls")) {
            is String -> rawUrls.add(raw)
            is JSONArray -> for (j in 0 until raw.length()) {
                val s = raw.optString(j, "")
                if (s.isNotEmpty()) rawUrls.add(s)
            }
        }
        val urls = rawUrls
            .map { it.trim() }
            .filter { it.isNotEmpty() && ICE_URL_REGEX.containsMatchIn(it) }
            .distinct()
        if (urls.isEmpty()) continue
        out.add(IceServerConfig(urls, entry.strOrNull("username"), entry.strOrNull("credential")))
        if (out.size >= 16) break
    }
    return out
}

fun parseMusicTrack(o: JSONObject?): MusicTrack? {
    if (o == null) return null
    return MusicTrack(
        id = o.optStr("id"),
        title = o.optStr("title"),
        artist = o.optStr("artist"),
        artwork = o.strOrNull("artwork"),
        durationMs = o.longOrNull("duration_ms"),
        isLive = o.optBool("is_live"),
        source = o.optStr("source", "direct"),
        requestedBy = parseBrief(o.objOrNull("requested_by")),
        provider = o.strOrNull("provider"),
        license = o.strOrNull("license"),
        licenseUrl = o.strOrNull("license_url"),
    )
}

fun parseMusicSearchResult(o: JSONObject): MusicSearchResult = MusicSearchResult(
    index = o.optLong("index").toInt(),
    provider = o.optStr("provider"),
    title = o.optStr("title"),
    artist = o.optStr("artist"),
    durationMs = o.longOrNull("duration_ms"),
    license = o.optStr("license"),
    licenseUrl = o.strOrNull("license_url"),
    licenseVerified = o.optBool("license_verified"),
    playable = o.optBool("playable"),
    isRadio = o.optBool("is_radio"),
)

fun parseMusicState(o: JSONObject): MusicState = MusicState(
    channelId = o.optStr("channel_id"),
    revision = o.optLong("revision"),
    active = o.optBool("active"),
    bot = parseBrief(o.objOrNull("bot")),
    status = o.optStr("status", "idle"),
    currentTrack = parseMusicTrack(o.objOrNull("current_track")),
    positionMs = o.optLong("position_ms"),
    positionUpdatedAt = o.optLong("position_updated_at"),
    queue = o.arrOrNull("queue")?.objs()?.mapNotNull { parseMusicTrack(it) } ?: emptyList(),
    volume = o.optLong("volume", 80).toInt(),
    shuffle = o.optBool("shuffle"),
    repeat = o.optStr("repeat", "off"),
    listeners = o.optLong("listeners").toInt(),
    error = o.objOrNull("error")?.let { MusicError(it.optStr("code"), it.optStr("message")) },
    updatedAt = o.optLong("updated_at"),
)

fun parseGifResponse(o: JSONObject): GifSearchResponse {
    val results = o.arrOrNull("results")?.objs()?.map { r ->
        GifResult(
            id = r.optStr("id"),
            title = r.optStr("title"),
            previewUrl = r.optStr("preview_url"),
            width = r.optLong("width").toInt(),
            height = r.optLong("height").toInt(),
            provider = r.optStr("provider"),
        )
    } ?: emptyList()
    return GifSearchResponse(o.optBool("configured"), o.strOrNull("provider"), results)
}

data class SearchHit(
    val id: Long,
    val channelId: String,
    val channelName: String,
    val user: UserBrief,
    val content: String,
    val snippet: String,
    val createdAt: String,
    val editedAt: String?,
    val replyToId: Long?,
)

fun parseSearchHit(o: JSONObject): SearchHit? {
    val user = parseBrief(o.objOrNull("user")) ?: return null
    return SearchHit(
        id = o.optLong("id"),
        channelId = o.optStr("channel_id"),
        channelName = o.optStr("channel_name"),
        user = user,
        content = o.optStr("content"),
        snippet = o.optStr("snippet"),
        createdAt = o.optStr("created_at"),
        editedAt = o.strOrNull("edited_at"),
        replyToId = o.longOrNull("reply_to_id"),
    )
}

fun parseProfileResponse(o: JSONObject): Pair<OwnProfile, ProfileLimits> {
    val profile = parseOwnProfile(o.objOrNull("profile") ?: JSONObject())
    val limits = parseProfileLimits(o.objOrNull("limits"))
    return profile to limits
}

/** Converts an emoji shortcode in draft text to a stable server reference when known. */
fun normalizeEmojiTextForSend(text: String, emojis: List<CustomEmoji>): String {
    if (!text.contains(':')) return text
    val byCode = emojis.filter { it.enabled }.associateBy { it.shortcode.lowercase() }
    if (byCode.isEmpty()) return text
    val re = Regex(":([a-zA-Z][a-zA-Z0-9_]{1,31}):")
    return re.replace(text) { m ->
        val code = m.groupValues[1].lowercase()
        val e = byCode[code]
        if (e != null) "<ce:${e.id}>" else m.value
    }
}

/** Editable draft text: stable `<ce:id>` tokens become human-readable `:shortcode:`. */
fun toEditableEmojiText(content: String, emojis: List<CustomEmoji>): String {
    if (!content.contains("<ce:")) return content
    val byId = emojis.associateBy { it.id }
    val re = Regex("<ce:([a-zA-Z0-9_\\-]{1,64})>")
    return re.replace(content) { m ->
        val e = byId[m.groupValues[1]]
        if (e != null) ":${e.shortcode}:" else m.value
    }
}
