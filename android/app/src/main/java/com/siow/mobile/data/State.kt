package com.siow.mobile.data

enum class Phase { BOOT, LOGIN, MAIN }

enum class ConnStatus { CONNECTING, ONLINE, RECONNECTING, STOPPED }

enum class ToastKind { INFO, OK, ERROR }

data class ConnectionState(
    val status: ConnStatus = ConnStatus.CONNECTING,
    val attempt: Int = 0,
    val everConnected: Boolean = false,
    val reason: String? = null,
    val retryAtMs: Long = 0L,
    val latencyMs: Long = 0L,
)

data class Toast(val id: Long, val kind: ToastKind, val text: String)

data class ChannelMessages(
    val list: List<Message> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val loadingOlder: Boolean = false,
    val hasMore: Boolean = false,
    val error: String? = null,
)

data class DmMessages(
    val list: List<DmMessage> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val loadingOlder: Boolean = false,
    val hasMore: Boolean = false,
    val error: String? = null,
)

data class MusicSearchUi(
    val query: String = "",
    val requestId: String = "",
    val loading: Boolean = false,
    val results: List<MusicSearchResult> = emptyList(),
    val error: String? = null,
)

data class AppState(
    val phase: Phase = Phase.BOOT,
    val language: String = "fa",
    val serverUrl: String = "",
    val connection: ConnectionState = ConnectionState(),
    val session: Session? = null,
    val me: User? = null,
    val server: ServerInfo? = null,
    val users: List<User> = emptyList(),
    val channels: List<Channel> = emptyList(),
    val roles: List<Role> = emptyList(),
    val activeChannelId: String? = null,
    val viewingChannelId: String? = null,
    val activeDmId: String? = null,
    val viewingDmId: String? = null,
    val unread: Map<String, Long> = emptyMap(),
    val unreadInfo: Map<String, UnreadInfo> = emptyMap(),
    val mentionable: Map<String, List<String>> = emptyMap(),
    val emojis: List<CustomEmoji> = emptyList(),
    val typing: Map<String, List<UserBrief>> = emptyMap(),
    val dmTyping: Map<String, UserBrief> = emptyMap(),
    val friends: FriendsSnapshot = FriendsSnapshot(),
    val dms: List<DmConversation> = emptyList(),
    val myProfile: OwnProfile? = null,
    val profileLimits: ProfileLimits = parseProfileLimits(null),
    val badges: List<Badge> = emptyList(),
    val profileRevision: Int = 0,
    val gifConfigured: Boolean = false,
    val gifProvider: String? = null,
    val music: Map<String, MusicState> = emptyMap(),
    val musicErrors: Map<String, MusicError> = emptyMap(),
    val musicSearch: Map<String, MusicSearchUi> = emptyMap(),
    val voiceRoom: VoiceSnapshot = VoiceSnapshot.EMPTY,
    val pins: Map<String, List<Message>> = emptyMap(),
    val toasts: List<Toast> = emptyList(),
    val globalPerms: List<String> = emptyList(),
    val channelDefaults: List<String> = emptyList(),
    val loginBusy: Boolean = false,
    val loginError: String? = null,
    val probeBusy: Boolean = false,
    val probe: HealthInfo? = null,
    val probeError: String? = null,
    val probeUrl: String = "",
    val lastUsername: String = "",
    val keepAlive: Boolean = true,
    val notificationsEnabled: Boolean = true,
    val voiceQuality: String = "balanced",
    val highlightMessageId: Long? = null,
    val foreground: Boolean = false,
    val booted: Boolean = false,
    /** Latest adaptive transport intelligence diagnostics snapshot (privacy-safe). */
    val ati: DiagnosticsSnapshot? = null,
)

const val TEMP_ID_BASE = 1_000_000_000_000_000L

fun isServerId(id: Long): Boolean = id in 1 until TEMP_ID_BASE
