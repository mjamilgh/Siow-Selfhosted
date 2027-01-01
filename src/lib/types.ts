import type { DiagnosticsSnapshot, TransportId } from "./ati";

export interface UserBrief {
  id: string;
  username: string;
  display_name: string;
  avatar_color: string;
  /** Authenticated relative URL of the uploaded avatar, when one is set. */
  avatar_url?: string | null;
  /** Chosen profile accent colour (`#rrggbb`), when customized. */
  accent_color?: string | null;
}

export interface User extends UserBrief {
  is_owner: boolean;
  online: boolean;
  created_at: string;
  role?: string;
  role_name?: string;
  role_color?: string;
  rank?: number;
  banned?: boolean;
  kicked?: boolean;
  ban_reason?: string | null;
  /** Publicly visible presence: online, idle, dnd or offline. */
  presence?: string;
}

// ------------------------------------------------------------------ profiles

export type PresencePreference = "online" | "idle" | "dnd" | "invisible";

export interface ProfilePrivacy {
  bio: boolean;
  status: boolean;
  activity: boolean;
  voice: boolean;
}

export interface Badge {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
}

export interface BadgeAdmin extends Badge {
  assignees: string[];
}

export interface ProfileLimits {
  display_name_max: number;
  bio_max: number;
  status_max: number;
  badge_name_max: number;
  badge_description_max: number;
  avatar_max_bytes: number;
  banner_max_bytes: number;
  avatar_size: number;
  banner_width: number;
  banner_height: number;
  allowed_types: string[];
}

export interface OwnProfile {
  id: string;
  username: string;
  display_name: string;
  avatar_color: string;
  accent_color: string;
  bio: string;
  custom_status: string;
  presence: PresencePreference;
  privacy: ProfilePrivacy;
  avatar_url?: string | null;
  banner_url?: string | null;
  role: string;
  role_name: string;
  role_color: string;
  rank: number;
  is_owner: boolean;
  badges: Badge[];
  created_at: string;
  updated_at: string;
}

export interface ProfileActivity {
  kind: "voice" | "music" | "screen_share" | string;
}

export interface ProfileVoiceRoom {
  channel_id: string;
  channel_name: string;
  sharing: boolean;
}

export interface PublicProfile {
  id: string;
  username: string;
  display_name: string;
  avatar_color: string;
  accent_color: string;
  avatar_url?: string | null;
  banner_url?: string | null;
  bio?: string | null;
  custom_status?: string | null;
  presence: string;
  online: boolean;
  role: string;
  role_name: string;
  role_color: string;
  rank: number;
  is_owner: boolean;
  badges: Badge[];
  activity?: ProfileActivity | null;
  voice_room?: ProfileVoiceRoom | null;
  created_at: string;
}

/** Fields accepted by `PATCH /api/profile`. `accent_color: null` resets it. */
export interface ProfilePatch {
  display_name?: string;
  bio?: string;
  custom_status?: string;
  accent_color?: string | null;
  presence?: PresencePreference;
  privacy?: Partial<ProfilePrivacy>;
}

export interface ProfileResponse {
  profile: OwnProfile;
  limits: ProfileLimits;
}

export type ProfileImageKind = "avatar" | "banner";

export interface BadgeInput {
  name?: string;
  description?: string;
  icon?: string;
  color?: string;
}

export interface ChannelPermissions {
  view_channel: boolean;
  send_messages: boolean;
  edit_own_messages: boolean;
  delete_own_messages: boolean;
  delete_others_messages: boolean;
  manage_messages: boolean;
  pin_messages: boolean;
  add_reactions: boolean;
  join_voice: boolean;
  speak: boolean;
  manage_channel: boolean;
  manage_channel_members: boolean;
  /** View playback/queue/track info, submit URLs, remove own queue items. */
  use_music: boolean;
  /** Force pause/resume/skip/stop/clear, remove any item, change volume/shuffle/repeat, summon/dismiss the bot. */
  manage_music: boolean;
}

export type ChannelPermissionKey = keyof ChannelPermissions;

export interface Channel {
  id: string;
  name: string;
  kind: "text" | "voice";
  position: number;
  topic?: string | null;
  permissions?: ChannelPermissions | null;
}

export interface Attachment {
  id: string;
  filename: string;
  mime: string;
  size: number;
  url: string;
}

export interface Reaction {
  emoji: string;
  count: number;
  users: UserBrief[];
  /** Resolved server emoji for `ce:<id>` reactions; absent when deleted/disabled. */
  custom_emoji?: CustomEmoji | null;
}

export interface CustomEmoji {
  id: string;
  name: string;
  shortcode: string;
  /** Authenticated relative API path (`/api/emoji-files/<id>`). */
  url: string;
  mime: string;
  size: number;
  width: number;
  height: number;
  animated: boolean;
  enabled: boolean;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  usage_messages: number;
  usage_reactions: number;
}

export interface GifResult {
  id: string;
  title: string;
  preview_url: string;
  width: number;
  height: number;
  provider: string;
}

export interface GifSearchResponse {
  configured: boolean;
  provider?: string | null;
  results: GifResult[];
}

export interface ReplyPreview {
  id: number;
  channel_id: string;
  user: UserBrief;
  content: string;
  deleted: boolean;
  /** Attachments of the replied-to message (kept so GIF replies can show a preview). */
  attachments?: Attachment[];
}

export interface Message {
  id: number;
  channel_id: string;
  user: UserBrief;
  content: string;
  client_id: string;
  created_at: string;
  attachments: Attachment[];
  edited_at?: string | null;
  deleted_at?: string | null;
  deleted_by?: string | null;
  reply_to_id?: number | null;
  reply_preview?: ReplyPreview | null;
  pinned_at?: string | null;
  pinned_by?: string | null;
  reactions?: Reaction[];
  mentioned_user_ids?: string[];
}

export interface UiMessage extends Message {
  status?: "pending" | "failed";
  error?: string;
}

export interface Role {
  id: string;
  name: string;
  color: string;
  rank: number;
  system: boolean;
  global_permissions: string[];
  channel_permissions: string[];
}

export interface SearchHit {
  id: number;
  channel_id: string;
  channel_name: string;
  user: UserBrief;
  content: string;
  snippet: string;
  created_at: string;
  edited_at: string | null;
  reply_to_id: number | null;
}

export interface UnreadInfo {
  channel_id: string;
  last_read_message_id: number;
  unread: number;
  mentions: number;
  first_unread_id: number | null;
  latest_mention_id: number | null;
}

export interface InboxChannel {
  channel_id: string;
  channel_name: string;
  channel_kind: string;
  unread: number;
  mentions: number;
  first_unread_id: number | null;
  latest_mention_id: number | null;
  latest_mention_content: string | null;
  latest_mention_user: UserBrief | null;
  latest_mention_at: string | null;
}

export interface ChannelPermissionEntry {
  target_type: "role" | "user";
  target_id: string;
  target_name: string;
  permission: string;
  allow: boolean | null;
}

export interface ChannelPermissionMatrix {
  channel: Channel;
  permissions: string[];
  entries: ChannelPermissionEntry[];
}

export interface SessionInfo {
  id: string;
  user_id: string;
  username: string;
  display_name: string;
  avatar_color: string;
  client_name: string;
  client_version: string;
  platform: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  online: boolean;
  current: boolean;
}

export interface StorageFile {
  id: string;
  filename: string;
  mime: string;
  size: number;
  created_at: string;
  uploader: UserBrief;
  channel_id: string | null;
  channel_name: string | null;
  message_id: number | null;
  orphan: boolean;
  exists_on_disk: boolean;
}

export interface StorageUsage {
  bytes: number;
  count: number;
}

export interface StorageReport {
  total_bytes: number;
  attachment_bytes: number;
  file_count: number;
  orphan_bytes: number;
  orphan_count: number;
  disk_total_bytes: number | null;
  disk_free_bytes: number | null;
  files_dir: string;
  by_user: { user: UserBrief; bytes: number; count: number }[];
  by_channel: { channel_id: string | null; channel_name: string | null; bytes: number; count: number }[];
  trends: { period: string; bytes: number; count: number }[];
  largest: StorageFile[];
  files: StorageFile[];
  orphans: { name: string; size: number }[];
}

export interface ModerationEvent {
  id: number;
  action: string;
  actor_id: string;
  actor_name: string;
  target_id: string | null;
  target_name: string | null;
  reason: string | null;
  created_at: string;
  details: string | null;
}

export interface DesktopShortcutConflict {
  action: string;
  accelerator: string;
  error: string;
}

export interface DesktopShortcutReport {
  registered: string[];
  conflicts: DesktopShortcutConflict[];
}

export interface DesktopState {
  dnd: boolean;
  minimize_to_tray: boolean;
  close_to_tray: boolean;
  notifications_enabled: boolean;
  notification_previews: boolean;
  autostart: boolean;
  shortcuts?: {
    registered?: string[];
    conflicts?: DesktopShortcutConflict[];
  };
}

export type AnimationIntensity = "reduced" | "normal" | "enhanced";

export interface DesktopSettings {
  notificationsEnabled: boolean;
  notificationPreviews: boolean;
  dnd: boolean;
  minimizeToTray: boolean;
  closeToTray: boolean;
  startWithWindows: boolean;
  shortcuts: {
    showFocus: string;
    toggleMic: string;
    toggleDnd: string;
  };
  mutedChannels: string[];
  /** Master switch for non-essential interface animations (focus/validation/status feedback stays visible). */
  animationsEnabled: boolean;
  /** Strength of non-essential interface animations when enabled and not capped by OS/reduced-motion. */
  animationIntensity: AnimationIntensity;
  /** Show static previews for animated GIFs and custom emojis instead of autoplaying. */
  reduceMotion: boolean;
}

export interface VoiceMember {
  user: UserBrief;
  muted: boolean;
  deafened: boolean;
  sharing: boolean;
}

export interface VoiceSnapshot {
  channel_id: string | null;
  members: VoiceMember[];
  sharer_user_id: string | null;
}

export interface ServerPublicInfo {
  name: string;
  version: string;
  max_users: number;
  user_count: number;
  max_upload_bytes: number;
}

export interface HealthInfo {
  ok: boolean;
  name: string;
  version: string;
  users: number;
  max_users: number;
  secure: boolean;
}

export interface LoginResponse {
  token: string;
  user: User;
  server: ServerPublicInfo;
}

export interface Invite {
  code: string;
  created_at: string;
  expires_at?: number | null;
  max_uses?: number | null;
  uses?: number;
  revoked_at?: string | null;
  state?: string;
  created_by_name?: string | null;
  /** Canonical Cloud invitation link; absent on self-hosted servers. */
  invite_url?: string | null;
}

export interface InviteOptions {
  expiresInSecs?: number | null;
  maxUses?: number | null;
  note?: string | null;
}

export interface LanAddress {
  interface: string;
  ip: string;
  kind: string;
  url: string;
}

export interface ServerInfo {
  port: number;
  bind_addr: string;
  tls: boolean;
  server_name: string;
  /** Optional owner-configured public HTTPS endpoint/domain. */
  public_endpoint?: string | null;
  local_url: string;
  lan_urls: LanAddress[];
  data_dir: string;
  files_dir: string;
  db_path: string;
  max_upload_bytes: number;
  max_users: number;
  active_invite_code: string | null;
  owner: User | null;
  started_at: string;
  bootstrap_token?: string | null;
}

export interface StoredSession {
  baseUrl: string;
  token: string;
  user: UserBrief;
  serverName: string;
  mode: "host" | "client";
}

export interface HostConfig {
  serverName: string;
  bindAddr: string;
  port: number;
  maxUploadMb: number;
  tlsCert: string;
  tlsKey: string;
  /** Optional public HTTPS endpoint/domain friends should use. */
  publicEndpoint?: string;
  /** Owner-configurable maximum number of active members (positive integer, default 5). */
  maxUsers?: number;
  /** Server-wide cap on concurrent music sessions (1-8, default 2). */
  maxMusicSessions?: number;
  /** Owner-approved hostnames that may use unencrypted http:// for music URLs. */
  musicAllowHttpHosts?: string[];
  /** Optional Jamendo API client id (stays host-side, never sent to members). */
  jamendoClientId?: string;
  /** Optional online GIF provider ("giphy" or "tenor"); disabled when empty. */
  gifProvider?: string;
  /** Server-side API key for the GIF provider (never sent to members). */
  gifApiKey?: string;
  ownerUsername?: string;
  ownerDisplayName?: string;
  ownerPassword?: string;
}

export interface StoredHostConfig {
  serverName: string;
  bindAddr: string;
  port: number;
  maxUploadMb: number;
  tlsCert: string;
  tlsKey: string;
  configured: boolean;
  ownerUsername?: string;
  /** Persisted optional public HTTPS endpoint/domain friends should use. */
  publicEndpoint?: string;
  /** Persisted owner-configurable maximum number of active members. */
  maxUsers?: number;
  /** Server-wide cap on concurrent music sessions (1-8, default 2). */
  maxMusicSessions?: number;
  /** Owner-approved hostnames that may use unencrypted http:// for music URLs. */
  musicAllowHttpHosts?: string[];
  /** Optional Jamendo API client id (stays host-side, never sent to members). */
  jamendoClientId?: string;
  /** Optional online GIF provider ("giphy" or "tenor"); disabled when empty. */
  gifProvider?: string;
  /** Server-side API key for the GIF provider (never sent to members). */
  gifApiKey?: string;
}

export interface SavedClientInfo {
  baseUrl: string;
  serverName: string;
  userName: string;
  displayName: string;
}

export interface AudioSettings {
  inputId: string;
  outputId: string;
}

export interface RtcSettings {
  stunUrls: string;
  turnUrl: string;
  turnUsername: string;
  turnCredential: string;
  preferRelay: boolean;
}

export type ScreenResolution = "480p" | "720p" | "1080p" | "source";
export type ScreenFps = 15 | 30 | 60;
export type ScreenPreset = "low" | "balanced" | "high" | "custom";
export type VoiceQualityProfile = "low" | "balanced" | "high";

export interface ScreenShareQuality {
  resolution: ScreenResolution;
  fps: ScreenFps;
  preset: ScreenPreset;
  /** Custom bitrate cap in kbps; only used when preset === "custom". */
  customBitrateKbps: number;
}

export interface MediaQualitySettings {
  screenShare: ScreenShareQuality;
  voice: VoiceQualityProfile;
}

/** Actual capture state shown in the overlay and settings (never just the request). */
export interface ScreenCaptureInfo {
  width: number | null;
  height: number | null;
  frameRate: number | null;
  /** Encoder bitrate cap currently applied to the outgoing video sender(s), in kbps. */
  bitrateKbps: number;
  resolution: ScreenResolution;
  fps: ScreenFps;
  preset: ScreenPreset;
}

export type SoundEventKey =
  | "voiceJoin"
  | "voiceLeave"
  | "voiceDisconnect"
  | "voiceReconnect"
  | "shareStart"
  | "shareStop"
  | "selfJoin"
  | "selfLeave"
  | "selfDisconnect"
  | "selfReconnect"
  | "message"
  | "mention";

export interface SoundSettings {
  enabled: boolean;
  /** Master output volume, clamped to 0..1. */
  volume: number;
  /** When true, Do Not Disturb suppresses every local sound effect. */
  respectDnd: boolean;
  events: Record<SoundEventKey, boolean>;
}

export type SoundSettingsPatch = Partial<Omit<SoundSettings, "events">> & {
  events?: Partial<Record<SoundEventKey, boolean>>;
};

export interface AppSettings {
  language: "fa" | "en";
  session?: StoredSession;
  host?: StoredHostConfig;
  /** Last server a client signed in to, remembered after sign-out for convenience. */
  lastClient?: SavedClientInfo;
  hostOnboarded?: boolean;
  autoStart?: boolean;
  /** Native desktop preferences (tray, notifications, DND, startup, shortcuts). */
  desktop?: Partial<DesktopSettings>;
  audio?: AudioSettings;
  rtc?: RtcSettings;
  /** Per-device voice and screen-sharing quality preferences (never sent to the server). */
  mediaQuality?: MediaQualitySettings;
  /** Local synthesized sound effect preferences (never sent to the server). */
  sounds?: Partial<SoundSettings>;
  /** Local accessibility preference: request static GIF previews and fewer animations. */
  reduceMotion?: boolean;
}

export interface HostStartResult {
  info: ServerInfo;
  stats: Record<string, number>;
  alreadyRunning: boolean;
  token: string | null;
  user: User | null;
}

export interface HostStatus {
  running: boolean;
  info?: ServerInfo;
  stats?: Record<string, number>;
  uptimeSecs?: number;
}

export interface LanCheck {
  ip: string;
  url: string;
  interface: string;
  kind: string;
  tcpReachable: boolean;
}

export interface NetworkProfile {
  Name?: string;
  InterfaceAlias?: string;
  NetworkCategory?: number | string;
}

export interface CertificateInfo {
  subject: string;
  issuer: string;
  not_before: string;
  not_after: string;
  not_before_unix: number;
  not_after_unix: number;
  seconds_remaining: number;
  days_remaining: number;
  renewal_threshold_secs: number;
  renewal_due: boolean;
  expired: boolean;
  dns_names: string[];
  ip_addresses: string[];
  /** True only when the certificate chain validates against the OS trust store. */
  publicly_trusted: boolean;
}

export interface TlsDiagnostics {
  enabled: boolean;
  cert: CertificateInfo | null;
  key_permissions_restricted: boolean;
  key_permission_warning: string | null;
  last_reload_attempt: string | null;
  last_reload_success: string | null;
  last_reload_error: string | null;
  reload_count: number;
  renewal_poll_secs: number;
  min_version: string;
  max_version: string;
}

export interface TlsProbe {
  tcp_connected: boolean;
  tls_handshake_ok: boolean;
  http_health_ok: boolean;
  publicly_trusted: boolean;
  verified_against_active_chain: boolean;
  server_name: string | null;
  http_status: number | null;
  error: string | null;
  cert: CertificateInfo | null;
}

export interface HostReloadTlsResult {
  ok: boolean;
  cert?: CertificateInfo;
  error?: string;
  diagnostics: TlsDiagnostics;
}

export interface Diagnostics {
  running: boolean;
  port?: number;
  bindAddr?: string;
  tls?: boolean;
  dataDir?: string;
  filesDir?: string;
  dbPath?: string;
  localTcpListening?: boolean;
  localHttpHealthy?: boolean;
  tlsProbe?: TlsProbe | null;
  tlsDiagnostics?: TlsDiagnostics | null;
  lanChecks?: LanCheck[];
  firewallRulePresent?: boolean | null;
  firewallRuleName?: string;
  networkProfiles?: NetworkProfile[];
  hasPublicProfile?: boolean;
  stats?: Record<string, number>;
}

export interface ConnectionState {
  status: "connecting" | "online" | "reconnecting" | "offline";
  attempt: number;
  everConnected: boolean;
  /** ATI-selected transport currently carrying messaging/presence (observable). */
  transport?: TransportId | null;
  /** True while messaging is carried by a fallback path (WSS unavailable/degraded). */
  fallbackActive?: boolean;
  fallbackReason?: string | null;
  /** Full ATI diagnostics snapshot: transport/app/media health, candidates, probe plan. */
  ati?: DiagnosticsSnapshot | null;
}

/**
 * Real WebRTC media-path diagnostics per peer, derived from ICE candidate
 * pairs and RTP stats (never from signaling success alone).
 */
export interface PeerRtpCounters {
  bytesSent: number;
  bytesReceived: number;
  packetsLost: number;
  jitterMs: number;
  /** Fraction 0..1 over the last poll window (null until two samples exist). */
  packetLoss: number | null;
  /** Measured throughput over the last poll window. */
  throughputKbps: number | null;
}

export interface PeerMediaDiagnostics {
  peerId: string;
  iceConnectionState: string;
  connectionState: string;
  selectedPair: string | null;
  transport: TransportId | null;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  candidateProtocol: string | null;
  iceGathering: "unknown" | "pending" | "complete" | "timeout" | "failed" | "udp_blocked";
  iceGatheringMs: number | null;
  iceGatherError: string | null;
  restartCount: number;
  /** True only after real RTP bytes/packets were observed on the peer transport. */
  mediaVerified: boolean;
  audio: PeerRtpCounters;
  video: PeerRtpCounters;
  lastRtpAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

/**
 * DTLS-SRTP status of the active WebRTC peer transport, read from
 * `RTCPeerConnection.getStats()` transport reports. `verified` means the
 * browser reported an active DTLS connection with a non-empty SRTP cipher
 * protecting media packets; `unverified` means stats did not confirm it yet.
 */
export type MediaEncryptionStatus = "pending" | "verified" | "unverified" | "unsupported";

export interface PeerMediaEncryption {
  status: MediaEncryptionStatus;
  dtlsState?: string;
  srtpCipher?: string;
  dtlsCipher?: string;
  tlsVersion?: string;
}

export interface VoiceUiState {
  joined: boolean;
  /** Voice channel that currently has participants (from the server snapshot), if any. */
  roomChannelId: string | null;
  members: VoiceMember[];
  sharerUserId: string | null;
  joining: boolean;
  muted: boolean;
  deafened: boolean;
  speaking: Record<string, boolean>;
  peerStates: Record<string, PeerLinkState>;
  localError: string | null;
  peerErrors: Record<string, string>;
  screenSharing: boolean;
  screenAudio: boolean;
  localScreenStream: MediaStream | null;
  remoteScreens: Record<string, MediaStream>;
  shareError: string | null;
  /** Actual capture state while sharing locally, null otherwise. */
  screenCapture: ScreenCaptureInfo | null;
  /** Brief, translatable notice shown in the share surface (for example while capture restarts). */
  screenNotice: string | null;
  /** Voice quality profile currently negotiated on the active call (null when not in voice). */
  voiceProfileLive: VoiceQualityProfile | null;
  /** Channel the user wants to be in; used for automatic rejoin after reconnecting. */
  desiredChannelId: string | null;
  /** Per-peer DTLS-SRTP media encryption verification (from WebRTC transport stats). */
  peerEncryption: Record<string, PeerMediaEncryption>;
  /** Per-peer RTP/ICE media-path diagnostics (real transmission verification). */
  peerMedia?: Record<string, PeerMediaDiagnostics>;
}

export type PeerLinkState = "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";

export type VoiceActivityAction =
  | "joined"
  | "left"
  | "disconnected"
  | "reconnected"
  | "share_started"
  | "share_stopped";

/** Viewer-scoped real-time voice activity delta from the server. */
export interface VoiceActivity {
  id: string;
  seq: number;
  channel_id: string;
  action: VoiceActivityAction;
  user: UserBrief;
  at: number;
}

/** Local, transient activity notice shown in the voice room/panel. */
export interface VoiceNotice {
  id: string;
  channel_id: string;
  action: VoiceActivityAction;
  user: UserBrief;
  at: number;
  /** True when caused by the local user (rendered more quietly). */
  self?: boolean;
}

// ------------------------------------------------------------------ music bot

/** Synthetic, non-database voice participant hosted by the server. */
export const MUSIC_BOT_ID = "siow-music-bot";

export type MusicStatus = "idle" | "loading" | "buffering" | "playing" | "paused" | "error";
export type MusicRepeatMode = "off" | "one" | "all";
export type MusicSourceKind = "direct" | "radio";

export interface MusicError {
  code: string;
  message: string;
}

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  /** Bounded embedded `data:` artwork or null. */
  artwork: string | null;
  duration_ms: number | null;
  is_live: boolean;
  source: MusicSourceKind | string;
  requested_by: UserBrief;
}

export interface MusicState {
  channel_id: string;
  revision: number;
  active: boolean;
  bot: UserBrief;
  status: MusicStatus | string;
  current_track: MusicTrack | null;
  position_ms: number;
  /** Server epoch milliseconds when `position_ms` was measured. */
  position_updated_at: number;
  queue: MusicTrack[];
  volume: number;
  shuffle: boolean;
  repeat: MusicRepeatMode | string;
  listeners: number;
  error: MusicError | null;
  updated_at: number;
}

export type MusicActionName =
  | "play"
  | "next"
  | "queue_add"
  | "pause"
  | "resume"
  | "skip"
  | "stop"
  | "clear"
  | "remove"
  | "volume"
  | "shuffle"
  | "repeat"
  | "join"
  | "leave";

export function initialVoiceState(): VoiceUiState {
  return {
    joined: false,
    roomChannelId: null,
    members: [],
    sharerUserId: null,
    joining: false,
    muted: false,
    deafened: false,
    speaking: {},
    peerStates: {},
    localError: null,
    peerErrors: {},
    screenSharing: false,
    screenAudio: false,
    localScreenStream: null,
    remoteScreens: {},
    shareError: null,
    screenCapture: null,
    screenNotice: null,
    voiceProfileLive: null,
    desiredChannelId: null,
    peerEncryption: {},
    peerMedia: {},
  };
}

// ------------------------------------------------------------ friends & DMs

export type FriendRelationship = "self" | "friends" | "incoming" | "outgoing" | "blocked" | "none";

/** Public-safe user card returned by the social APIs (never private fields). */
export interface SocialUser extends UserBrief {
  online: boolean;
  presence: string;
}

export interface FriendEntry {
  user: SocialUser;
  since: string;
  conversation_id?: string | null;
}

export interface FriendRequest {
  id: number;
  user: SocialUser;
  direction: "incoming" | "outgoing";
  created_at: string;
}

export interface BlockedUser {
  user: SocialUser;
  blocked_at: string;
}

export interface FriendsSnapshot {
  friends: FriendEntry[];
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
  blocked: BlockedUser[];
}

export interface UserLookup {
  user: SocialUser;
  relationship: FriendRelationship;
  request_id?: number | null;
  conversation_id?: string | null;
}

export interface DmMessage {
  id: number;
  conversation_id: string;
  user: UserBrief;
  content: string;
  client_id: string;
  created_at: string;
  deleted_at?: string | null;
  attachments: Attachment[];
}

export interface DmUiMessage extends DmMessage {
  status?: "pending" | "failed";
  error?: string;
}

export interface DmConversation {
  id: string;
  peer: SocialUser;
  created_at: string;
  last_message_at?: string | null;
  last_message?: DmMessage | null;
  unread: number;
  can_send: boolean;
}
