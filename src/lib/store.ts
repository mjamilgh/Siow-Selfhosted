import { create } from "zustand";
import {
  ApiClient,
  ApiError,
  NetworkError,
  isHttpsUrl,
  isLoopbackHostname,
  normalizeServerUrl,
  upgradeLegacyStoredEndpoint,
} from "./api";
import { normalizeStoredClientEndpoint, selectClientStartupEndpoint } from "./clientEndpointPolicy";
import { WsClient, type ConnectionStatus } from "./ws";
import {
  configureTransportForEndpoint,
  markTransportProbe,
  noteTransportNetworkEvent,
  recordWsObservation,
  resetTransportRuntime,
  subscribeTransportDiagnostics,
  subscribeTransportSelection,
  tickTransport,
  transportSnapshot,
} from "./transport";
import {
  channelHttpRetryDelay,
  MessageOutbox,
  type DiagnosticsSnapshot,
  type FailureKind,
  type ProbeRequest,
  type SelectionDecision,
} from "./ati";
import { tauri } from "./tauri";
import { createHostActions } from "./hostActions";
import { uid } from "./format";
import { buildIceServers, sanitizeIceServers, voiceEngine } from "./voice";
import { probeLocalMediaPaths, type ConnectionPathTestResult } from "./connection-intel";
import { recordConnectionEvent } from "./telemetry";
import { canViewChannel, channelCan } from "./permissions";
import { defaultMediaQuality, sanitizeMediaQuality } from "./mediaQuality";
import {
  mergeSoundSettings,
  soundManager,
  soundSettings as normalizeSoundSettings,
  voiceActivitySoundKey,
} from "./sound";
import { TypingController, visibleTypingUsers } from "./typing";
import { translate } from "../i18n";
import { AUTO_CONNECT_BASE_DELAY_MS, AUTO_CONNECT_MAX_DELAY_MS, DEFAULT_BIND_ADDR, DEFAULT_PORT, LEGACY_DEFAULT_PORT } from "./constants";
import { logClientDiagnostic, resolveClientEndpoint } from "./clientEndpoint";
import { InviteInputError, parseInviteInput } from "./invite";
import { normalizeEmojiTextForSend } from "./emojiText";
import { socialErrorKey } from "./socialError";
import { syncMotionPreference } from "./motion";
import { initialPingState, type PingSample, type PingState } from "./ping";
import {
  createDownloader,
  type DownloadOptions,
  type DownloadResult,
  type NativeDownloadBridge,
} from "./download";
import {
  initialVoiceState,
  type AppSettings,
  type Attachment,
  type BadgeAdmin,
  type BadgeInput,
  type Channel,
  type ChannelPermissionEntry,
  type ChannelPermissionMatrix,
  type ConnectionState,
  type CustomEmoji,
  type DesktopSettings,
  type DesktopShortcutConflict,
  type DesktopShortcutReport,
  type DmConversation,
  type DmMessage,
  type DmUiMessage,
  type FriendEntry,
  type FriendRequest,
  type FriendsSnapshot,
  type HealthInfo,
  type HostConfig,
  type GifSearchResponse,
  type InboxChannel,
  type Invite,
  type InviteOptions,
  type Message,
  type ModerationEvent,
  type MusicActionName,
  type MusicError,
  type MusicState,
  type OwnProfile,
  type PresencePreference,
  type ProfileImageKind,
  type ProfileLimits,
  type ProfilePatch,
  type ProfileResponse,
  type PublicProfile,
  type Reaction,
  type Role,
  type SearchHit,
  type ServerInfo,
  type ServerPublicInfo,
  type SessionInfo,
  type SoundEventKey,
  type SoundSettingsPatch,
  type SocialUser,
  type StorageReport,
  type StoredHostConfig,
  type StoredSession,
  type UiMessage,
  type UnreadInfo,
  type User,
  type UserBrief,
  type UserLookup,
  type VoiceActivity,
  type VoiceActivityAction,
  type VoiceNotice,
  type VoiceUiState,
} from "./types";

export type Phase = "boot" | "welcome" | "hostSetup" | "connect" | "main";

export interface Toast {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

export interface UploadTask {
  id: string;
  name: string;
  size: number;
  loaded: number;
  status: "uploading" | "done" | "error";
  error?: string;
}

export interface ClientConnectState {
  status: "connecting" | "ready" | "unreachable" | "onboarding";
  attempt: number;
  /** Health snapshot of the last successful probe for the active endpoint. */
  health: HealthInfo | null;
  /** Endpoint currently being contacted / signed in to, if any. */
  endpoint: string | null;
  /** Optional build/runtime suggestion shown only in the onboarding address field. */
  prefill: string | null;
}

export const TEMP_ID_BASE = 1_000_000_000_000_000;
const PAGE_SIZE = 50;
const MESSAGE_ACK_TIMEOUT_MS = 12000;

export const DEFAULT_RTC = {
  stunUrls: "stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302",
  turnUrl: "",
  turnUsername: "",
  turnCredential: "",
  preferRelay: false,
};

export const DEFAULT_SHORTCUTS: DesktopSettings["shortcuts"] = {
  showFocus: "CommandOrControl+Shift+S",
  toggleMic: "CommandOrControl+Shift+M",
  toggleDnd: "CommandOrControl+Shift+D",
};

export const DEFAULT_DESKTOP: DesktopSettings = {
  notificationsEnabled: true,
  // Privacy-conscious default: notification text never includes message content
  // until the user explicitly opts in to previews.
  notificationPreviews: false,
  dnd: false,
  minimizeToTray: true,
  closeToTray: true,
  startWithWindows: false,
  shortcuts: { ...DEFAULT_SHORTCUTS },
  mutedChannels: [],
  animationsEnabled: true,
  animationIntensity: "normal",
  reduceMotion: false,
};

/** Merge stored (possibly partial/legacy) desktop preferences with defaults. */
export function desktopSettings(settings: AppSettings): DesktopSettings {
  const d = settings.desktop ?? {};
  const muted = Array.isArray(d.mutedChannels) ? d.mutedChannels.filter((v): v is string => typeof v === "string") : [];
  return {
    notificationsEnabled: d.notificationsEnabled ?? DEFAULT_DESKTOP.notificationsEnabled,
    notificationPreviews: d.notificationPreviews ?? DEFAULT_DESKTOP.notificationPreviews,
    dnd: d.dnd ?? DEFAULT_DESKTOP.dnd,
    minimizeToTray: d.minimizeToTray ?? DEFAULT_DESKTOP.minimizeToTray,
    closeToTray: d.closeToTray ?? DEFAULT_DESKTOP.closeToTray,
    startWithWindows: d.startWithWindows ?? DEFAULT_DESKTOP.startWithWindows,
    shortcuts: {
      showFocus: d.shortcuts?.showFocus ?? DEFAULT_SHORTCUTS.showFocus,
      toggleMic: d.shortcuts?.toggleMic ?? DEFAULT_SHORTCUTS.toggleMic,
      toggleDnd: d.shortcuts?.toggleDnd ?? DEFAULT_SHORTCUTS.toggleDnd,
    },
    mutedChannels: muted,
    animationsEnabled: d.animationsEnabled ?? DEFAULT_DESKTOP.animationsEnabled,
    animationIntensity:
      d.animationIntensity === "reduced" || d.animationIntensity === "enhanced" || d.animationIntensity === "normal"
        ? d.animationIntensity
        : DEFAULT_DESKTOP.animationIntensity,
    reduceMotion: d.reduceMotion ?? DEFAULT_DESKTOP.reduceMotion,
  };
}

interface StoreState {
  phase: Phase;
  bootError: string | null;
  appInfo: { version: string; dataDir: string; serverDir: string; settingsPath: string } | null;
  isDesktop: boolean;
  settings: AppSettings;

  // Host mode backend state
  hostRunning: boolean;
  hostInfo: ServerInfo | null;
  hostBusy: "starting" | "stopping" | null;

  // Active session
  session: StoredSession | null;
  me: User | null;
  server: ServerPublicInfo | null;
  users: User[];
  channels: Channel[];
  activeChannelId: string | null;
  /** Top-level content area: server channels, Friends home or a private conversation. */
  view: "server" | "friends" | "dm";
  activeDmId: string | null;

  friends: FriendsSnapshot;
  friendsLoading: boolean;
  friendsError: string | null;
  addFriendOpen: boolean;
  dmConversations: DmConversation[];
  dmMessages: Record<string, DmUiMessage[]>;
  dmHasMore: Record<string, boolean>;
  dmLoaded: Record<string, boolean>;
  dmLoading: Record<string, boolean>;
  dmLoadingOlder: boolean;
  /** Ephemeral "peer is typing" state per conversation id. */
  dmTyping: Record<string, UserBrief[]>;

  messages: Record<string, UiMessage[]>;
  hasMore: Record<string, boolean>;
  loadedChannels: Record<string, boolean>;
  loadingChannels: Record<string, boolean>;
  loadingOlder: boolean;
  unread: Record<string, number>;
  unreadInfo: Record<string, UnreadInfo>;
  pins: Record<string, Message[]>;
  inbox: InboxChannel[];
  /** Pending "jump to message" request handled by ChatView (search/pins/replies). */
  jumpTarget: { channelId: string; messageId: number; nonce: number } | null;

  roles: Role[];
  globalPerms: string[];
  channelDefaults: string[];
  /** Own profile (bio, privacy, presence preference, badges) from `/api/profile` or `hello`. */
  myProfile: OwnProfile | null;
  profileLimits: ProfileLimits | null;
  /** Server-wide custom badge library (metadata + assignee ids). */
  badges: BadgeAdmin[];
  /** Currently open profile card target and its anchor rect in viewport coordinates. */
  profileCard: {
    userId: string;
    anchor: { top: number; left: number; right: number; bottom: number; width: number; height: number };
  } | null;
  /** Bumped by profile/presence/badge/role events so open cards refetch promptly. */
  profileRevision: number;
  profileEditorOpen: boolean;
  /** One-shot request for the chat composer to insert text (profile card "Message"). */
  composerInsert: { channelId: string; text: string; nonce: number } | null;
  /** Server-wide custom emoji library (includes disabled entries for history rendering). */
  emojis: CustomEmoji[];
  /** True once the live emoji library has been received (hello/WS refresh/API). */
  emojisReady: boolean;
  /** Whether an online GIF provider is configured server-side. */
  gifConfigured: boolean;
  gifProvider: string | null;
  /** Per-channel authorized mention target ids from `hello.mentionable`. */
  mentionable: Record<string, string[]>;
  /** Ephemeral typing users per text channel (never persisted). */
  typing: Record<string, UserBrief[]>;
  /** Transient localized-safe voice activity notices per voice channel. */
  voiceNotices: Record<string, VoiceNotice[]>;
  shortcutConflicts: DesktopShortcutConflict[];

  pendingAttachments: Record<string, Attachment[]>;
  uploads: Record<string, UploadTask[]>;

  connection: ConnectionState;
  voice: VoiceUiState;
  /** Latest music snapshot per channel id (hydrated from `hello.music.channels`). */
  music: Record<string, MusicState>;
  /** Last rejected music action per channel id (server `music_error` reply). */
  musicErrors: Record<string, MusicError | null>;

  /** Client Edition automatic launch connection state (unused in host UI). */
  clientConnect: ClientConnectState;
  /** Latest real server WebSocket heartbeat RTT sample. */
  ping: PingState;

  toasts: Toast[];
  hostModalOpen: boolean;
  settingsModalOpen: boolean;
  adminModalOpen: boolean;
  settingsTab: "general" | "connection" | "voice" | "desktop" | "sounds" | "about";
  showStream: boolean;
  streamExpanded: boolean;
}

interface StoreActions {
  init(): Promise<void>;
  pushToast(kind: Toast["kind"], text: string): void;
  dismissToast(id: number): void;

  setLanguage(lang: "fa" | "en"): void;
  updateSettings(patch: Partial<AppSettings>): void;

  goWelcome(): void;
  goHostSetup(): void;
  goConnect(): void;

  hostCreate(config: HostConfig & { ownerUsername: string; ownerDisplayName: string; ownerPassword: string }): Promise<void>;
  hostStartExisting(): Promise<{ signedIn: boolean }>;
  hostOwnerSignIn(username: string, password: string): Promise<void>;
  hostStopAndLeave(): Promise<void>;
  hostUpdateConfig(patch: Partial<StoredHostConfig>): void;
  hostSetMaxUsers(maxUsers: number): Promise<void>;
  hostRefreshStatus(): Promise<void>;

  testServer(address: string): Promise<{ baseUrl: string; health: HealthInfo }>;
  clientLogin(address: string, username: string, password: string): Promise<void>;
  clientRegister(address: string, invite: string, username: string, displayName: string, password: string): Promise<void>;
  /** Client Edition: check a user-entered server address and make it active for sign-in. */
  clientUseServer(address: string): Promise<{ baseUrl: string; health: HealthInfo }>;
  /** Client Edition: disconnect from the current server and return to the onboarding form. */
  clientChangeServer(): Promise<void>;
  retryClientConnect(): void;
  signOut(): Promise<void>;

  selectChannel(channelId: string): void;
  reconnectNow(): void;
  /** Current adaptive transport diagnostics snapshot (real observations only). */
  getAtiDiagnostics(): DiagnosticsSnapshot;
  /**
   * User-initiated, non-destructive path test: one real HTTPS request, one
   * authenticated WSS ping on the existing socket, and a throwaway local ICE
   * gathering check. Never reconnects, never touches active voice/media, and
   * ICE gathering alone is never recorded as media health.
   */
  runConnectionPathTests(): Promise<ConnectionPathTestResult>;
  loadMessages(channelId: string): Promise<void>;
  loadOlder(channelId: string): Promise<void>;
  loadAround(channelId: string, messageId: number): Promise<void>;
  jumpToMessage(channelId: string, messageId: number): Promise<void>;
  clearJumpTarget(): void;
  sendMessage(channelId: string, content: string, attachments: Attachment[], replyToId?: number | null): void;
  retryMessage(clientId: string): void;
  editMessage(id: number, content: string): Promise<boolean>;
  deleteMessage(id: number): Promise<boolean>;
  toggleReaction(id: number, emoji: string): Promise<void>;
  setPinned(id: number, pinned: boolean): Promise<boolean>;
  loadPins(channelId: string): Promise<void>;
  markChannelRead(channelId: string, messageId?: number | null): Promise<void>;
  refreshUnread(): Promise<void>;
  refreshInbox(): Promise<void>;

  // Friends & direct messages
  openFriends(): void;
  openAddFriend(): void;
  closeAddFriend(): void;
  refreshFriends(): Promise<void>;
  lookupUser(username: string): Promise<UserLookup>;
  sendFriendRequest(username: string): Promise<void>;
  acceptFriendRequest(id: number): Promise<void>;
  declineFriendRequest(id: number): Promise<void>;
  cancelFriendRequest(id: number): Promise<void>;
  removeFriend(userId: string): Promise<void>;
  blockUser(userId: string): Promise<void>;
  unblockUser(userId: string): Promise<void>;
  openDmWithUser(userId: string): Promise<string | null>;
  selectDm(conversationId: string): void;
  loadDmMessages(conversationId: string): Promise<void>;
  loadOlderDm(conversationId: string): Promise<void>;
  sendDmMessage(conversationId: string, content: string, attachments: Attachment[]): void;
  retryDmMessage(clientId: string): void;
  markDmRead(conversationId: string, messageId?: number | null): Promise<void>;
  sendDmTyping(conversationId: string): void;
  stopDmTyping(conversationId?: string): void;

  searchMessages(params: {
    q: string;
    channelId?: string;
    sender?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<SearchHit[]>;

  // Sound effects & social ephemeral state
  updateSoundSettings(patch: SoundSettingsPatch): void;
  testSound(key: SoundEventKey): void;
  /** Tell the server this client is typing in `channelId` (throttled). */
  sendTyping(channelId: string): void;
  /** Stop typing immediately (send, blur, channel switch, unmount). */
  stopTyping(channelId?: string): void;

  // Desktop preferences
  updateDesktopSettings(patch: Partial<DesktopSettings>): void;
  setDnd(dnd: boolean): void;
  toggleDnd(): void;
  toggleChannelMute(channelId: string): void;
  setStartWithWindows(enabled: boolean): Promise<void>;
  saveShortcuts(shortcuts: DesktopSettings["shortcuts"]): Promise<DesktopShortcutReport>;
  desktopRefreshState(): Promise<void>;

  // Server administration
  refreshUsers(): Promise<void>;
  createRole(input: {
    name: string;
    color?: string;
    rank: number;
    global_permissions: string[];
    channel_permissions: string[];
  }): Promise<Role>;
  updateRole(
    id: string,
    input: { name: string; color?: string; rank: number; global_permissions: string[]; channel_permissions: string[] }
  ): Promise<Role>;
  deleteRole(id: string): Promise<void>;
  setUserRole(userId: string, roleId: string): Promise<User>;
  kickUser(userId: string, reason?: string): Promise<void>;
  banUser(userId: string, reason?: string): Promise<void>;
  unbanUser(userId: string): Promise<void>;
  loadModeration(limit?: number): Promise<ModerationEvent[]>;
  loadSessions(): Promise<SessionInfo[]>;
  revokeSession(id: string): Promise<void>;
  loadStorage(): Promise<StorageReport>;
  deleteStorageFile(id: string): Promise<{ freed_bytes: number }>;
  cleanupOrphans(): Promise<{ removed: number; freed_bytes: number }>;
  loadInvites(all?: boolean): Promise<Invite[]>;
  createInvite(opts?: InviteOptions): Promise<Invite>;
  revokeInvite(code: string): Promise<void>;
  createChannel(name: string, kind: "text" | "voice", topic?: string): Promise<Channel>;
  updateChannel(id: string, patch: { name?: string; topic?: string; position?: number }): Promise<Channel>;
  deleteChannel(id: string): Promise<void>;
  loadChannelPermissions(channelId: string): Promise<ChannelPermissionMatrix>;
  setChannelPermissions(
    channelId: string,
    entries: Pick<ChannelPermissionEntry, "target_type" | "target_id" | "permission" | "allow">[]
  ): Promise<ChannelPermissionMatrix>;

  startUploads(channelId: string, files: File[]): void;
  removePendingAttachment(channelId: string, attachmentId: string): void;
  clearPendingAttachments(channelId: string): void;
  dismissUpload(channelId: string, uploadId: string): void;

  // Custom emoji library & GIF Center
  refreshEmojis(): Promise<void>;
  uploadEmoji(file: File, name: string, shortcode: string): Promise<CustomEmoji>;
  updateEmoji(id: string, patch: { name?: string; shortcode?: string; enabled?: boolean }): Promise<CustomEmoji>;
  deleteEmoji(id: string): Promise<void>;
  /** Search or list trending GIFs via the server-side provider (never contacts the provider directly). */
  searchGifs(query: string, signal?: AbortSignal): Promise<GifSearchResponse>;
  /** Ask the server to ingest one selected online GIF as a real attachment. */
  ingestGifAttachment(id: string): Promise<Attachment>;
  /** Upload a local GIF file to the existing attachment store (not yet attached to a message). */
  uploadGifAttachment(file: File, onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<Attachment>;

  openHostModal(open: boolean): void;
  openAdminModal(open: boolean): void;
  openSettings(tab?: "general" | "connection" | "voice" | "desktop" | "sounds" | "about"): void;
  closeSettings(): void;

  // Profiles, personalization & badges
  loadMyProfile(): Promise<void>;
  saveMyProfile(patch: ProfilePatch): Promise<void>;
  applyOwnProfile(res: ProfileResponse): void;
  uploadMyProfileImage(kind: ProfileImageKind, file: File): Promise<void>;
  removeMyProfileImage(kind: ProfileImageKind): Promise<void>;
  fetchPublicProfile(userId: string): Promise<PublicProfile>;
  openProfile(userId: string, anchor: Element | DOMRect): void;
  closeProfile(): void;
  openProfileEditor(): void;
  closeProfileEditor(): void;
  insertComposerText(channelId: string, text: string): void;
  clearComposerInsert(): void;
  loadBadges(): Promise<void>;
  createBadge(input: BadgeInput): Promise<void>;
  updateBadge(id: string, input: BadgeInput): Promise<void>;
  deleteBadge(id: string): Promise<void>;
  assignBadge(userId: string, badgeId: string): Promise<void>;
  unassignBadge(userId: string, badgeId: string): Promise<void>;
  setShowStream(show: boolean): void;
  toggleStreamExpanded(): void;
  /** Send a music command over the WebSocket. Returns false when offline. */
  musicAction(
    channelId: string,
    action: MusicActionName,
    payload?: { url?: string; track_id?: string; volume?: number; enabled?: boolean; mode?: "off" | "one" | "all" }
  ): boolean;
  /** Request the current music snapshot for a channel (`music.state` query). */
  musicQuery(channelId: string): void;
  clearMusicError(channelId: string): void;
  /**
   * Send a slash command typed into the chat composer (`music.command`). The
   * command is handled server-side and never published as a chat message.
   * Returns false when the socket is offline or the text is not a command.
   */
  sendMusicCommand(channelId: string, text: string): boolean;
}

export type Store = StoreState & StoreActions;

/** Host-only actions implemented in `hostActions.ts` (Siow Host only). */
export type HostActions = Pick<
  Store,
  | "hostCreate"
  | "hostStartExisting"
  | "hostOwnerSignIn"
  | "hostStopAndLeave"
  | "hostUpdateConfig"
  | "hostSetMaxUsers"
  | "hostRefreshStatus"
>;

// ----------------------------------------------------------------- module state

let client: ApiClient | null = null;
let ws: WsClient | null = null;
let hasConnectedOnce = false;
let tempCounter = 0;
let toastSeq = 0;
let composerInsertSeq = 0;
let stoppedRetryTimer: number | null = null;
let uploadEpoch = 0;
let clientConnectTimer: number | null = null;
let clientConnectGeneration = 0;
let clientEndpoint: string | null = null;
let sessionRevalidating = false;
let accessRefreshInFlight = false;
let accessRefreshQueued = false;
const sentPending = new Set<string>();
const messageAckTimers = new Map<string, number>();
let desktopListenersReady = false;
let desktopUnlisteners: Array<() => void> = [];
// --------------------------------------------------------------- ATI runtime
let atiEndpointUrl: string | null = null;
let atiTicker: number | null = null;
let atiDiagUnsub: (() => void) | null = null;
let atiSelectionUnsub: (() => void) | null = null;
let atiPublishTimer: number | null = null;
let atiLastPublishAt = 0;
let atiLatestSnapshot: DiagnosticsSnapshot | null = null;
let httpsProbeInFlight: Promise<void> | null = null;
let lastHiddenAt = 0;
let netListenersReady = false;
let netUnlisteners: Array<() => void> = [];
let channelOutbox = new MessageOutbox();
/** channelId -> client_id of the message currently being sent over HTTPS. */
const channelHttpInFlight = new Map<string, string>();
const channelHttpAttempts = new Map<string, number>();
const channelHttpRetryTimers = new Map<string, number>();
let syncAtiCapabilities: (() => void) | null = null;
let lastVoiceMembers = new Set<string>();
let lastVoiceChannel: string | null = null;
let lastVoiceSeq = 0;
/** Short-lived ICE/TURN credentials fetched from the server for voice calls. */
let cloudIceServers: RTCIceServer[] = [];
let cloudIceServersFetchedAt = 0;
let cloudIceRefreshInFlight: Promise<void> | null = null;
const CLOUD_ICE_TTL_MS = 4 * 60 * 1000;
const voiceSeenIds = new Set<string>();
let lastReadSentKey = "";
/** Channel of the most recent music command, used to attribute `music_error` replies (they carry no channel id). */
let lastMusicChannelId: string | null = null;
/** Client-side typing lease throttle. Sends over the active WebSocket when open. */
const typingController = new TypingController((evt) => sendWs(evt));
const typingExpiryTimers = new Map<string, number>();
const dmSentPending = new Set<string>();
const dmAckTimers = new Map<string, number>();
const dmTypingExpiryTimers = new Map<string, number>();
const dmTypingSent = new Set<string>();
const dmTypingLastSent = new Map<string, number>();
const DM_TYPING_REFRESH_MS = 2800;
const DM_TYPING_TTL_MS = 5600;
const VOICE_NOTICE_TTL_MS = 6500;
const VOICE_NOTICE_MAX_PER_CHANNEL = 4;
const VOICE_ACTIONS: VoiceActivityAction[] = [
  "joined",
  "left",
  "disconnected",
  "reconnected",
  "share_started",
  "share_stopped",
];
/** In-flight de-duplication for emoji mutations (keyed by operation + payload). */
const inFlightEmojiUploads = new Map<string, Promise<CustomEmoji>>();
const inFlightEmojiUpdates = new Map<string, Promise<CustomEmoji>>();
const inFlightEmojiDeletes = new Map<string, Promise<void>>();

function dedupeInFlight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const task = run();
  map.set(key, task);
  const cleanup = () => {
    if (map.get(key) === task) map.delete(key);
  };
  task.then(cleanup, cleanup);
  return task;
}

function clearTypingExpiryTimers() {
  for (const timer of typingExpiryTimers.values()) window.clearTimeout(timer);
  typingExpiryTimers.clear();
}

function clearDmTypingTimers() {
  for (const timer of dmTypingExpiryTimers.values()) window.clearTimeout(timer);
  dmTypingExpiryTimers.clear();
}

function clearMessageAckTimer(clientId: string) {
  const timer = messageAckTimers.get(clientId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    messageAckTimers.delete(clientId);
  }
}

function clearAllMessageAckTimers() {
  for (const timer of messageAckTimers.values()) window.clearTimeout(timer);
  messageAckTimers.clear();
}

function clearDmAckTimer(clientId: string) {
  const timer = dmAckTimers.get(clientId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    dmAckTimers.delete(clientId);
  }
}

function clearAllDmAckTimers() {
  for (const timer of dmAckTimers.values()) window.clearTimeout(timer);
  dmAckTimers.clear();
}

/** Drop in-flight WS ack tracking so pending rows are resent after reconnect. */
function clearWsPendingDeliveries() {
  sentPending.clear();
  dmSentPending.clear();
  clearAllMessageAckTimers();
  clearAllDmAckTimers();
}

function clearOwnDmTyping() {
  dmTypingSent.clear();
  dmTypingLastSent.clear();
}

function emptyFriends(): FriendsSnapshot {
  return { friends: [], incoming: [], outgoing: [], blocked: [] };
}

function sortDm(list: DmUiMessage[]): DmUiMessage[] {
  return list.slice().sort((a, b) => a.id - b.id);
}

function sortDmConversations(list: DmConversation[]): DmConversation[] {
  const stamp = (c: DmConversation) => c.last_message_at ?? c.created_at;
  return list.slice().sort((a, b) => stamp(b).localeCompare(stamp(a)));
}

/** Latest fetched page merged with older loaded history, live arrivals and local pending rows. */
function mergeDmFetched(existing: DmUiMessage[], fetched: DmMessage[]): DmUiMessage[] {
  const fetchedIds = new Set(fetched.map((m) => m.id));
  const fetchedClientIds = new Set(fetched.map((m) => m.client_id));
  const minFetched = fetched.length ? fetched[0].id : Infinity;
  const maxFetched = fetched.length ? fetched[fetched.length - 1].id : -Infinity;
  const older = existing.filter((m) => isServerId(m.id) && m.id < minFetched && !fetchedIds.has(m.id));
  const newer = existing.filter((m) => isServerId(m.id) && m.id > maxFetched && !fetchedIds.has(m.id));
  const localPending = existing.filter(
    (m) => !isServerId(m.id) && !fetchedClientIds.has(m.client_id)
  );
  const middle: DmUiMessage[] = fetched.map((m) => ({ ...m }));
  return sortDm([...older, ...middle, ...newer, ...localPending]);
}

function socialUserLive(u: SocialUser, byId: Map<string, User>): SocialUser {
  const live = byId.get(u.id);
  if (!live) return u;
  return {
    ...u,
    display_name: live.display_name ?? u.display_name,
    avatar_color: live.avatar_color ?? u.avatar_color,
    avatar_url: live.avatar_url ?? u.avatar_url,
    accent_color: live.accent_color ?? u.accent_color,
    online: Boolean(live.online),
    presence: live.presence ?? (live.online ? "online" : "offline"),
  };
}

function resetVoiceActivityBaseline() {
  lastVoiceSeq = 0;
  voiceSeenIds.clear();
}

function clearStoppedRetry() {
  if (stoppedRetryTimer !== null) {
    window.clearTimeout(stoppedRetryTimer);
    stoppedRetryTimer = null;
  }
}

function clearClientConnectTimer() {
  if (clientConnectTimer !== null) {
    window.clearTimeout(clientConnectTimer);
    clientConnectTimer = null;
  }
}

function stopClientConnectLoop() {
  clientConnectGeneration++;
  clearClientConnectTimer();
}

function brief(u: User | UserBrief): UserBrief {
  const out: UserBrief = { id: u.id, username: u.username, display_name: u.display_name, avatar_color: u.avatar_color };
  if (u.avatar_url) out.avatar_url = u.avatar_url;
  if (u.accent_color) out.accent_color = u.accent_color;
  return out;
}

/** Keep the self `User` row aligned with a freshly loaded/saved own profile. */
function mergeSelfProfile(me: User | null, profile: OwnProfile): User | null {
  if (!me || me.id !== profile.id) return me;
  return {
    ...me,
    display_name: profile.display_name,
    avatar_color: profile.avatar_color,
    avatar_url: profile.avatar_url ?? null,
    accent_color: profile.accent_color,
    presence: profile.presence,
    online: true,
    is_owner: profile.is_owner,
    role: profile.role,
    role_name: profile.role_name,
    role_color: profile.role_color,
    rank: profile.rank,
  };
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function initialDataState() {
  return {
    session: null as StoredSession | null,
    me: null as User | null,
    server: null as ServerPublicInfo | null,
    users: [] as User[],
    channels: [] as Channel[],
    activeChannelId: null as string | null,
    view: "server" as "server" | "friends" | "dm",
    activeDmId: null as string | null,
    friends: emptyFriends(),
    friendsLoading: false,
    friendsError: null as string | null,
    addFriendOpen: false,
    dmConversations: [] as DmConversation[],
    dmMessages: {} as Record<string, DmUiMessage[]>,
    dmHasMore: {} as Record<string, boolean>,
    dmLoaded: {} as Record<string, boolean>,
    dmLoading: {} as Record<string, boolean>,
    dmLoadingOlder: false,
    dmTyping: {} as Record<string, UserBrief[]>,
    messages: {} as Record<string, UiMessage[]>,
    hasMore: {} as Record<string, boolean>,
    loadedChannels: {} as Record<string, boolean>,
    loadingChannels: {} as Record<string, boolean>,
    loadingOlder: false,
    unread: {} as Record<string, number>,
    unreadInfo: {} as Record<string, UnreadInfo>,
    pins: {} as Record<string, Message[]>,
    inbox: [] as InboxChannel[],
    jumpTarget: null as { channelId: string; messageId: number; nonce: number } | null,
    myProfile: null as OwnProfile | null,
    profileLimits: null as ProfileLimits | null,
    badges: [] as BadgeAdmin[],
    profileCard: null as {
      userId: string;
      anchor: { top: number; left: number; right: number; bottom: number; width: number; height: number };
    } | null,
    profileRevision: 0,
    profileEditorOpen: false,
    composerInsert: null as { channelId: string; text: string; nonce: number } | null,
    roles: [] as Role[],
    globalPerms: [] as string[],
    channelDefaults: [] as string[],
    emojis: [] as CustomEmoji[],
    emojisReady: false,
    gifConfigured: false,
    gifProvider: null as string | null,
    mentionable: {} as Record<string, string[]>,
    typing: {} as Record<string, UserBrief[]>,
    voiceNotices: {} as Record<string, VoiceNotice[]>,
    pendingAttachments: {} as Record<string, Attachment[]>,
    uploads: {} as Record<string, UploadTask[]>,
    connection: {
      status: "offline",
      attempt: 0,
      everConnected: false,
      transport: null,
      fallbackActive: false,
      fallbackReason: null,
      ati: null,
    } as ConnectionState,
    voice: initialVoiceState(),
    music: {} as Record<string, MusicState>,
    musicErrors: {} as Record<string, MusicError | null>,
    ping: initialPingState(),
    hostModalOpen: false,
    settingsModalOpen: false,
    adminModalOpen: false,
    showStream: true,
    streamExpanded: false,
  };
}

function persistSettings(settings: AppSettings) {
  void tauri.saveSettings(settings).catch((e) => console.warn("[siow] could not save settings:", e));
}

function sendWs(event: unknown): boolean {
  return ws?.send(event) ?? false;
}

function isServerId(id: number): boolean {
  return id > 0 && id < TEMP_ID_BASE;
}

function sortMessages(list: UiMessage[]): UiMessage[] {
  return list.slice().sort((a, b) => a.id - b.id);
}

/** Latest fetched server page merged with locally loaded older history and unsent messages. */
function mergeFetched(existing: UiMessage[], fetched: Message[]): UiMessage[] {
  const fetchedIds = new Set(fetched.map((m) => m.id));
  const fetchedClientIds = new Set(fetched.map((m) => m.client_id));
  const minFetched = fetched.length ? fetched[0].id : Infinity;
  const older = existing.filter((m) => isServerId(m.id) && m.id < minFetched && !fetchedIds.has(m.id));
  const localPending = existing.filter(
    (m) => (m.status === "pending" || m.status === "failed") && !fetchedClientIds.has(m.client_id) && !isServerId(m.id)
  );
  const middle: UiMessage[] = fetched.map((m) => ({ ...m }));
  return sortMessages([...older, ...middle, ...localPending]);
}

// --------------------------------------------------------------------- store

function clearIceServers() {
  cloudIceServers = [];
  cloudIceServersFetchedAt = 0;
  cloudIceRefreshInFlight = null;
}

/**
 * Fetch short-lived Cloudflare Realtime TURN credentials for voice. Older
 * self-hosted servers without `/api/voice/ice-servers` (404) or transient
 * failures keep the locally configured STUN/TURN list as fallback.
 */
function refreshIceServers(force = false): Promise<void> {
  const api = client;
  if (!api) return Promise.resolve();
  if (
    !force &&
    cloudIceServers.length > 0 &&
    Date.now() - cloudIceServersFetchedAt < CLOUD_ICE_TTL_MS
  ) {
    return Promise.resolve();
  }
  if (cloudIceRefreshInFlight) return cloudIceRefreshInFlight;
  const p = api
    .iceServers()
    .then((res) => {
      if (client !== api) return;
      const servers = sanitizeIceServers(res);
      if (servers.length > 0) {
        cloudIceServers = servers;
        cloudIceServersFetchedAt = Date.now();
        // TURN entries from the server-provided ICE list (if any) become part
        // of the ATI relay capability only when actually configured/authorized.
        syncAtiCapabilities?.();
      }
    })
    .catch(() => {
      // Keep any cached credentials (or fallback) on failure.
    });
  cloudIceRefreshInFlight = p;
  const clear = () => {
    if (cloudIceRefreshInFlight === p) cloudIceRefreshInFlight = null;
  };
  void p.then(clear, clear);
  return p;
}

export const useStore = create<Store>((set, get) => {
  // ------------------------------------------------------- desktop + notify helpers

  function syncSoundPrefs(settings: AppSettings) {
    soundManager.configure(normalizeSoundSettings(settings), desktopSettings(settings).dnd);
  }

  function syncDesktopPrefs(settings: AppSettings) {
    if (!tauri.isTauri()) return;
    const d = desktopSettings(settings);
    void tauri
      .desktopUpdatePrefs({
        dnd: d.dnd,
        minimizeToTray: d.minimizeToTray,
        closeToTray: d.closeToTray,
        notificationsEnabled: d.notificationsEnabled,
        notificationPreviews: d.notificationPreviews,
      })
      .catch(() => {});
  }

  async function syncDesktopShortcuts(shortcuts: DesktopSettings["shortcuts"]): Promise<DesktopShortcutReport> {
    if (!tauri.isTauri()) return { registered: [], conflicts: [] };
    try {
      const report = await tauri.desktopSetShortcuts({
        show_focus: shortcuts.showFocus.trim(),
        toggle_mic: shortcuts.toggleMic.trim(),
        toggle_dnd: shortcuts.toggleDnd.trim(),
      });
      set({ shortcutConflicts: report.conflicts ?? [] });
      return report;
    } catch (e) {
      return { registered: [], conflicts: [{ action: "all", accelerator: "", error: errText(e) }] };
    }
  }

  function registerDesktopListeners() {
    if (!tauri.isTauri() || desktopListenersReady) return;
    desktopListenersReady = true;
    void tauri
      .listenDesktop("desktop://toggle-mic", () => {
        if (get().voice.joined) voiceEngine.toggleMute();
      })
      .then((un) => desktopUnlisteners.push(un));
    void tauri
      .listenDesktop("desktop://dnd-changed", (payload) => {
        const value = payload && typeof payload === "object" ? (payload as { dnd?: unknown }).dnd : payload;
        if (typeof value !== "boolean") return;
        const cur = get();
        const d = desktopSettings(cur.settings);
        if (d.dnd === value) return;
        const next: AppSettings = { ...cur.settings, desktop: { ...d, dnd: value } };
        set({ settings: next });
        persistSettings(next);
        syncSoundPrefs(next);
        get().pushToast("info", translate(next.language, value ? "notify.dndOn" : "notify.dndOff"));
      })
      .then((un) => desktopUnlisteners.push(un));
  }

  function focusedOnChannel(channelId: string): boolean {
    const st = get();
    if (st.activeChannelId !== channelId) return false;
    if (typeof document === "undefined") return false;
    return document.visibilityState === "visible" && document.hasFocus();
  }

  function maybeNotifyMessage(msg: Message) {
    const st = get();
    if (!st.me || !msg || msg.user.id === st.me.id) return;
    if (!st.isDesktop) return;
    const d = desktopSettings(st.settings);
    if (d.dnd || !d.notificationsEnabled) return;
    if (d.mutedChannels.includes(msg.channel_id)) return;
    if (focusedOnChannel(msg.channel_id)) return;
    const lang = st.settings.language;
    const ch = st.channels.find((c) => c.id === msg.channel_id);
    const channelName = ch ? (ch.kind === "text" ? `#${ch.name}` : ch.name) : "";
    const mention = (msg.mentioned_user_ids ?? []).includes(st.me.id);
    const title = translate(lang, mention ? "notify.mentionTitle" : "notify.messageTitle", {
      user: msg.user.display_name,
      channel: channelName,
    });
    let body: string;
    if (!d.notificationPreviews) {
      body = translate(lang, "notify.hiddenPreview");
    } else {
      const text = (msg.content ?? "").trim();
      const trimmed = text.length > 160 ? `${text.slice(0, 157)}…` : text;
      body = trimmed || translate(lang, "notify.attachmentOnly", { count: (msg.attachments ?? []).length });
    }
    void tauri.desktopNotify(title, body, `message:${msg.id}`).catch(() => {});
  }

  function maybeNotifyVoiceJoin(user: UserBrief, channelId: string) {
    const st = get();
    if (!st.me || user.id === st.me.id) return;
    if (user.id === "siow-music-bot") return;
    if (!st.isDesktop) return;
    const d = desktopSettings(st.settings);
    if (d.dnd || !d.notificationsEnabled) return;
    if (d.mutedChannels.includes(channelId)) return;
    if (focusedOnChannel(channelId)) return;
    if (st.voice.joined && st.voice.roomChannelId === channelId) return;
    const lang = st.settings.language;
    const ch = st.channels.find((c) => c.id === channelId);
    const channelName = ch?.name ?? channelId;
    const title = translate(lang, "notify.voiceTitle", { user: user.display_name, channel: channelName });
    const body = translate(lang, "notify.voiceBody", { channel: channelName });
    void tauri.desktopNotify(title, body, `voice:${channelId}:${user.id}`).catch(() => {});
  }

  /** Optional message/mention chime: only for incoming messages in channels the
   * user is not actively viewing; mentions use a distinct tone instead of both. */
  function maybePlayMessageSound(msg: Message) {
    const st = get();
    if (!st.me || !msg || msg.user.id === st.me.id) return;
    if (!msg.channel_id || msg.created_at === undefined) return;
    if (msg.user.id === "siow-music-bot") return;
    const d = desktopSettings(st.settings);
    if (d.mutedChannels.includes(msg.channel_id)) return;
    if (focusedOnChannel(msg.channel_id)) return;
    const mentioned = (msg.mentioned_user_ids ?? []).includes(st.me.id);
    const key: SoundEventKey = mentioned ? "mention" : "message";
    soundManager.play(key, {
      dedupeKey: `message:${msg.id}`,
      dedupeWindowMs: 10_000,
      groupKey: mentioned ? undefined : `messages:${msg.channel_id}`,
      groupWindowMs: 600,
    });
  }

  /** Handle a viewer-scoped `voice.activity` delta: dedupe, show a localized
   * notice, and play a local sound only when the user is in that voice room. */
  function handleVoiceActivity(raw: any) {
    if (!raw || typeof raw !== "object") return;
    const id = typeof raw.id === "string" ? raw.id : "";
    const seq = typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0;
    const channelId = typeof raw.channel_id === "string" ? raw.channel_id : "";
    const action = raw.action as VoiceActivityAction;
    const user = raw.user as UserBrief | undefined;
    const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : Date.now();
    if (!id || !channelId || !user || typeof user.id !== "string" || !user.id) return;
    if (user.id === "siow-music-bot" || !VOICE_ACTIONS.includes(action)) return;
    if (voiceSeenIds.has(id) || (seq > 0 && seq <= lastVoiceSeq)) return;
    voiceSeenIds.add(id);
    if (voiceSeenIds.size > 400) {
      const oldest = voiceSeenIds.values().next().value;
      if (oldest) voiceSeenIds.delete(oldest);
    }
    if (seq > lastVoiceSeq) lastVoiceSeq = seq;

    const st = get();
    const channel = st.channels.find((c) => c.id === channelId);
    if (!channel || channel.kind !== "voice") return;
    const meId = st.me?.id ?? "";
    const self = Boolean(meId) && user.id === meId;
    const activity: VoiceActivity = { id, seq, channel_id: channelId, action, user, at };

    const notice: VoiceNotice = {
      id: activity.id,
      channel_id: channelId,
      action,
      user: { ...user },
      at: Date.now(),
      self,
    };
    set((s) => ({
      voiceNotices: {
        ...s.voiceNotices,
        [channelId]: [...(s.voiceNotices[channelId] ?? []), notice].slice(-VOICE_NOTICE_MAX_PER_CHANNEL),
      },
    }));
    window.setTimeout(() => {
      set((s) => {
        const list = s.voiceNotices[channelId];
        if (!list || !list.some((n) => n.id === notice.id)) return {};
        const next = list.filter((n) => n.id !== notice.id);
        const notices = { ...s.voiceNotices };
        if (next.length > 0) notices[channelId] = next;
        else delete notices[channelId];
        return { voiceNotices: notices };
      });
    }, VOICE_NOTICE_TTL_MS);

    // Sound effects only for the voice room the local user is currently in
    // (self cues are allowed after local leave/disconnect transitions).
    const joinedThisRoom = st.voice.joined && st.voice.roomChannelId === channelId;
    if (!joinedThisRoom && !self) return;
    const soundKey = voiceActivitySoundKey(action, self);
    const family =
      action === "joined" || action === "reconnected"
        ? "join"
        : action === "left" || action === "disconnected"
          ? "leave"
          : action;
    const groupWindowMs = family === "leave" ? 900 : family === "join" ? 400 : 500;
    soundManager.play(soundKey, {
      dedupeKey: `voice-activity:${id}`,
      groupKey: self ? undefined : `voice-${family}:${channelId}`,
      groupWindowMs,
    });
  }

  /** Store the latest heartbeat sample and bump the observable sequence counter. */
  function applyPingSample(sample: PingSample) {
    const prev = get().ping;
    set({
      ping: {
        status: sample.status,
        rttMs: sample.rttMs,
        seq: prev.seq + 1,
        updatedAt: Date.now(),
      },
    });
  }

  // ------------------------------------------------------- adaptive transports

  function configuredTurnUrls(): string[] {
    const rtc = get().settings.rtc;
    const urls: string[] = [];
    if (rtc?.turnUrl) urls.push(...rtc.turnUrl.split(/[\s,]+/));
    for (const server of cloudIceServers) {
      const list = Array.isArray(server.urls) ? server.urls : [server.urls];
      for (const u of list) {
        if (typeof u === "string") urls.push(u.trim());
      }
    }
    return urls.filter((u) => /^turns?:/i.test(u));
  }

  function syncAtiCapabilitiesImpl() {
    const st = get();
    const baseUrl = st.session?.baseUrl ?? client?.baseUrl ?? atiEndpointUrl ?? undefined;
    if (!baseUrl) return;
    atiEndpointUrl = baseUrl;
    const turnUrls = configuredTurnUrls();
    configureTransportForEndpoint({
      baseUrl,
      turnUrls,
      // TURN is only eligible when explicitly configured (local settings or
      // server-provided ICE response); default self-hosted installs have none.
      relayAuthorized: turnUrls.length > 0,
      webrtc: typeof RTCPeerConnection !== "undefined",
    });
  }
  syncAtiCapabilities = syncAtiCapabilitiesImpl;

  function atiMessagingDecision() {
    return transportSnapshot().services.messaging;
  }

  function scheduleAtiPublish(force = false) {
    if (!atiEndpointUrl) return;
    const run = () => {
      atiPublishTimer = null;
      atiLastPublishAt = Date.now();
      const snap = transportSnapshot();
      atiLatestSnapshot = snap;
      const cur = get();
      if (cur.phase !== "main") return;
      const msg = snap.services.messaging;
      set({
        connection: {
          ...cur.connection,
          transport: msg.transport,
          fallbackActive: Boolean(msg.fallbackActive),
          fallbackReason: msg.fallbackReason ?? null,
          ati: snap,
        },
      });
    };
    if (force) {
      if (atiPublishTimer !== null) {
        window.clearTimeout(atiPublishTimer);
        atiPublishTimer = null;
      }
      run();
      return;
    }
    const elapsed = Date.now() - atiLastPublishAt;
    if (elapsed >= 200) {
      run();
    } else if (atiPublishTimer === null) {
      atiPublishTimer = window.setTimeout(run, Math.max(30, 200 - elapsed));
    }
  }

  function probeHttpsNow(): Promise<void> {
    const api = client;
    if (!api) return Promise.resolve();
    if (httpsProbeInFlight) return httpsProbeInFlight;
    const p = api
      .transportProbe()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (httpsProbeInFlight === p) httpsProbeInFlight = null;
      });
    httpsProbeInFlight = p;
    return p;
  }

  async function armHttpsFallback(): Promise<void> {
    await probeHttpsNow();
    const cur = get();
    if (cur.phase !== "main") return;
    if (transportSnapshot().services.messaging.transport === "https") {
      flushPendingChannelsOverHttp();
    }
    scheduleAtiPublish();
  }

  function onAtiTick() {
    if (get().phase !== "main") return;
    const { probes } = tickTransport();
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (!hidden && !offline) {
      for (const req of probes as ProbeRequest[]) {
        if (req.transport === "https") {
          if (!client || httpsProbeInFlight) continue;
          markTransportProbe(req);
          void probeHttpsNow().then(() => scheduleAtiPublish());
          // Bound work to one active HTTPS probe per tick.
          break;
        }
        if (req.transport === "wss") {
          markTransportProbe(req);
          // Actual WSS recovery attempts only when the socket is down; when
          // online, authenticated heartbeats already supply real observations.
          if (req.kind === "preferred_recovery" && !ws?.isOpen()) {
            ws?.reconnectNow();
          }
        }
      }
    }
    scheduleAtiPublish();
  }

  function ensureAtiSubscriptions() {
    if (!atiDiagUnsub) {
      atiDiagUnsub = subscribeTransportDiagnostics(() => scheduleAtiPublish());
    }
    if (!atiSelectionUnsub) {
      atiSelectionUnsub = subscribeTransportSelection((decision: SelectionDecision) => {
        if (decision?.service === "messaging" && get().phase === "main") {
          if (decision.transport === "https") {
            // WSS failed/degraded: migrate queued channel messages to HTTPS in
            // per-channel FIFO order (stable client_id, outbox dedupe) and let
            // pending DMs use the existing HTTP fallback.
            flushPendingChannelsOverHttp();
            resendPendingDms();
          } else if (decision.transport === "wss" && ws?.isOpen()) {
            resendPending();
          }
        }
        scheduleAtiPublish();
      });
    }
  }

  function clearChannelRetryTimer(channelId: string) {
    const timer = channelHttpRetryTimers.get(channelId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      channelHttpRetryTimers.delete(channelId);
    }
  }

  function clearChannelSendState(channelId: string, clientId: string) {
    if (channelHttpInFlight.get(channelId) === clientId) {
      clearChannelRetryTimer(channelId);
      channelHttpInFlight.delete(channelId);
    }
    channelHttpAttempts.delete(clientId);
  }

  function stopAtiRuntime() {
    if (atiTicker !== null) {
      window.clearInterval(atiTicker);
      atiTicker = null;
    }
    if (atiPublishTimer !== null) {
      window.clearTimeout(atiPublishTimer);
      atiPublishTimer = null;
    }
    for (const timer of channelHttpRetryTimers.values()) window.clearTimeout(timer);
    channelHttpRetryTimers.clear();
    channelHttpInFlight.clear();
    channelHttpAttempts.clear();
    channelOutbox = new MessageOutbox();
    sentPending.clear();
    clearAllMessageAckTimers();
    atiLatestSnapshot = null;
  }

  function startAtiRuntime(baseUrl: string) {
    stopAtiRuntime();
    atiEndpointUrl = baseUrl;
    ensureAtiSubscriptions();
    resetTransportRuntime();
    syncAtiCapabilitiesImpl();
    scheduleAtiPublish(true);
    atiTicker = window.setInterval(() => onAtiTick(), 1000);
  }

  function registerAtiNetworkListeners() {
    if (netListenersReady) return;
    netListenersReady = true;
    const onOnline = () => {
      const conn = (navigator as any)?.connection;
      const type = String(conn?.type ?? "").toLowerCase();
      const event = type.includes("wifi") ? "wifi" : type.includes("cellular") ? "cellular" : "online";
      noteTransportNetworkEvent(event);
      if (get().phase === "main") {
        if (!ws?.isOpen()) ws?.reconnectNow();
        void probeHttpsNow().then(() => scheduleAtiPublish());
      }
      scheduleAtiPublish();
    };
    const onOffline = () => {
      noteTransportNetworkEvent("offline");
      scheduleAtiPublish();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAt = Date.now();
        return;
      }
      const hiddenFor = lastHiddenAt ? Date.now() - lastHiddenAt : 0;
      lastHiddenAt = 0;
      if (get().phase !== "main") return;
      if (hiddenFor >= 15_000) {
        noteTransportNetworkEvent("resume");
        if (!ws?.isOpen()) ws?.reconnectNow();
        void probeHttpsNow().then(() => scheduleAtiPublish());
      }
      scheduleAtiPublish();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", (ev) => {
      if ((ev as PageTransitionEvent).persisted && get().phase === "main") {
        noteTransportNetworkEvent("resume");
        if (!ws?.isOpen()) ws?.reconnectNow();
      }
      scheduleAtiPublish();
    });
    const conn = (navigator as any)?.connection;
    if (conn && typeof conn.addEventListener === "function") {
      conn.addEventListener("change", () => {
        if (typeof navigator !== "undefined" && navigator.onLine !== false) onOnline();
      });
    }
    netUnlisteners.push(() => window.removeEventListener("online", onOnline));
    netUnlisteners.push(() => window.removeEventListener("offline", onOffline));
    netUnlisteners.push(() => document.removeEventListener("visibilitychange", onVisibility));
  }

  /** Handle a WSS delivery failure: observe it, arm HTTPS reachability, migrate. */
  function onWsDeliveryFailure(msg: UiMessage, failure: FailureKind, detail: string, timeout = false) {
    sentPending.delete(msg.client_id);
    clearMessageAckTimer(msg.client_id);
    recordWsObservation({ ok: false, failure, timeout, detail });
    if (!client) return;
    void armHttpsFallback();
  }

  /**
   * Client Edition: schedule the next automatic launch connection attempt using
   * exponential backoff with jitter (1 s .. 15 s). Only one timer can exist at a
   * time; the generation counter invalidates stale attempts.
   */
  function scheduleClientAutoConnectRetry() {
    if (__SIOW_EDITION__ !== "client") return;
    clearClientConnectTimer();
    const st = get();
    if (st.phase !== "connect") return;
    const attempt = Math.max(1, st.clientConnect.attempt);
    const base = Math.min(
      AUTO_CONNECT_MAX_DELAY_MS,
      AUTO_CONNECT_BASE_DELAY_MS * Math.pow(2, Math.min(attempt - 1, 5))
    );
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    const gen = clientConnectGeneration;
    clientConnectTimer = window.setTimeout(() => {
      clientConnectTimer = null;
      if (gen !== clientConnectGeneration) return;
      const now = get();
      if (now.phase !== "connect") return;
      // Keep the error card stable while retrying quietly in the background;
      // the first attempt and manual Retry use the dedicated Connecting card.
      void runClientAutoConnect(gen);
    }, delay);
  }

  /** Build a Client connect state while preserving the optional onboarding prefill. */
  function clientConnectState(patch: Partial<ClientConnectState>): ClientConnectState {
    const cur = get().clientConnect;
    return {
      status: patch.status ?? cur.status,
      attempt: patch.attempt ?? 0,
      health: patch.health ?? null,
      endpoint: patch.endpoint !== undefined ? patch.endpoint : cur.endpoint,
      prefill: patch.prefill !== undefined ? patch.prefill : cur.prefill,
    };
  }

  /** Client Edition: probe the active saved endpoint, then restore its session or show auth. */
  async function runClientAutoConnect(gen: number) {
    if (__SIOW_EDITION__ !== "client") return;
    if (gen !== clientConnectGeneration) return;
    const st = get();
    if (st.phase !== "connect") return;

    if (!clientEndpoint) {
      set({
        clientConnect: clientConnectState({
          status: "onboarding",
          health: null,
          endpoint: null,
        }),
      });
      return;
    }

    const target = clientEndpoint;
    const endpointOrigin = (() => {
      try {
        return new URL(target).origin;
      } catch {
        return "invalid endpoint";
      }
    })();

    try {
      const health = await ApiClient.health(target, 5000);
      if (gen !== clientConnectGeneration || clientEndpoint !== target) return;
      const cur = get();
      if (cur.phase !== "connect") return;
      logClientDiagnostic(
        `auto-connect: server reachable (${health.name}, ${health.users}/${health.max_users}) at ${endpointOrigin}`
      );

      const sess = cur.settings.session;
      if (sess?.mode === "client" && normalizeStoredClientEndpoint(sess.baseUrl) === target) {
        const restored = await resumeSession(sess, false);
        if (gen !== clientConnectGeneration || clientEndpoint !== target) return;
        if (restored) return;
        // Invalid/expired session: resumeSession already cleared it; show the auth form.
        if (get().phase === "connect") {
          set({ clientConnect: clientConnectState({ status: "ready", health, endpoint: target }) });
        }
      } else {
        set({ clientConnect: clientConnectState({ status: "ready", health, endpoint: target }) });
      }
    } catch (e) {
      if (gen !== clientConnectGeneration || clientEndpoint !== target) return;
      const cur = get();
      if (cur.phase !== "connect") return;
      const detail = e instanceof NetworkError ? e.message : errText(e);
      logClientDiagnostic(
        `auto-connect: attempt ${cur.clientConnect.attempt + 1} failed (${detail}) for ${endpointOrigin}`
      );
      set({
        clientConnect: clientConnectState({
          status: "unreachable",
          attempt: cur.clientConnect.attempt + 1,
          health: null,
          endpoint: target,
        }),
      });
      scheduleClientAutoConnectRetry();
    }
  }

  /** Client Edition: start (or restart) the automatic connection loop for the active endpoint. */
  function beginClientAutoConnect(prefill?: string | null) {
    if (__SIOW_EDITION__ !== "client") return;
    stopClientConnectLoop();
    const gen = clientConnectGeneration;
    const nextPrefill = prefill !== undefined ? prefill : get().clientConnect.prefill;
    set({
      phase: "connect",
      clientConnect: {
        status: "connecting",
        attempt: 0,
        health: null,
        endpoint: clientEndpoint,
        prefill: nextPrefill,
      },
    });
    void runClientAutoConnect(gen);
  }

  function failSession() {
    const st = get();
    const lang = st.settings.language;
    clearStoppedRetry();
    ws?.stop();
    ws = null;
    client = null;
    clearWsPendingDeliveries();
    hasConnectedOnce = false;
    lastMusicChannelId = null;
    typingController.reset();
    clearTypingExpiryTimers();
    resetVoiceActivityBaseline();
    clearIceServers();
    stopAtiRuntime();
    atiEndpointUrl = null;
    soundManager.teardown();
    voiceEngine.reset();
    const nextSettings: AppSettings = { ...st.settings, session: undefined };
    set({ settings: nextSettings });
    persistSettings(nextSettings);
    if (__SIOW_EDITION__ !== "host") {
      stopClientConnectLoop();
      const savedEndpoint =
        normalizeStoredClientEndpoint(clientEndpoint) ??
        normalizeStoredClientEndpoint(nextSettings.lastClient?.baseUrl);
      clientEndpoint = savedEndpoint;
      set({
        ...initialDataState(),
        hostBusy: null,
        hostModalOpen: false,
        settingsModalOpen: false,
        phase: "connect",
        clientConnect: clientConnectState(
          savedEndpoint
            ? { status: "ready", health: st.clientConnect.health ?? null, endpoint: savedEndpoint }
            : { status: "onboarding", health: null, endpoint: null }
        ),
      });
    } else {
      set({
        ...initialDataState(),
        hostBusy: null,
        hostModalOpen: false,
        settingsModalOpen: false,
        phase: st.session?.mode === "host" ? "welcome" : "connect",
      });
    }
    get().pushToast("error", translate(lang, "toast.sessionExpired"));
  }

  function handleAuthApiError(e: unknown): boolean {
    if (e instanceof ApiError && e.status === 401) {
      failSession();
      return true;
    }
    return false;
  }

  function upsertMessage(msg: Message) {
    const st = get();
    const list = st.messages[msg.channel_id] ?? [];
    if (list.some((m) => isServerId(m.id) && m.id === msg.id)) {
      // Duplicate delivery (WSS broadcast + HTTP response or server replay):
      // still acknowledge/dedupe the outbox entry and release the send state.
      channelOutbox.ack({ clientId: msg.client_id, messageId: msg.id, channelId: msg.channel_id });
      clearChannelSendState(msg.channel_id, msg.client_id);
      sentPending.delete(msg.client_id);
      clearMessageAckTimer(msg.client_id);
      return;
    }
    const pendingIdx = list.findIndex((m) => m.client_id === msg.client_id);
    let next: UiMessage[];
    if (pendingIdx >= 0) {
      next = list.slice();
      next[pendingIdx] = { ...msg };
      next = sortMessages(next);
    } else {
      next = sortMessages([...list, { ...msg }]);
      if (msg.user.id !== st.me?.id && st.activeChannelId !== msg.channel_id) {
        set({ unread: { ...st.unread, [msg.channel_id]: (st.unread[msg.channel_id] ?? 0) + 1 } });
      }
    }
    channelOutbox.ack({ clientId: msg.client_id, messageId: msg.id, channelId: msg.channel_id });
    clearChannelSendState(msg.channel_id, msg.client_id);
    sentPending.delete(msg.client_id);
    clearMessageAckTimer(msg.client_id);
    set({ messages: { ...get().messages, [msg.channel_id]: next } });
    // Continue ordered delivery if more pending rows remain on the HTTPS fallback.
    if (client && transportSnapshot().services.messaging.transport === "https") {
      const api = client;
      window.setTimeout(() => {
        if (client === api && transportSnapshot().services.messaging.transport === "https") {
          flushChannelHttp(msg.channel_id);
        }
      }, 0);
    }
  }

  function findMessage(clientId: string): { msg: UiMessage; channelId: string } | null {
    const all = get().messages;
    for (const [channelId, list] of Object.entries(all)) {
      const msg = list.find((m) => m.client_id === clientId);
      if (msg) return { msg, channelId };
    }
    return null;
  }

  function updateMessage(clientId: string, patch: Partial<UiMessage>) {
    const found = findMessage(clientId);
    if (!found) return;
    const list = get().messages[found.channelId] ?? [];
    const next = list.map((m) => (m.client_id === clientId ? { ...m, ...patch } : m));
    set({ messages: { ...get().messages, [found.channelId]: next } });
  }

  function markMessageError(clientId: string, error: string) {
    sentPending.delete(clientId);
    clearMessageAckTimer(clientId);
    const found = findMessage(clientId);
    if (!found) {
      channelOutbox.remove(clientId);
      return;
    }
    if (isServerId(found.msg.id)) return; // already committed; late error is irrelevant
    const ch = found.channelId;
    if (channelHttpInFlight.get(ch) === clientId) {
      clearChannelRetryTimer(ch);
      channelHttpInFlight.delete(ch);
    }
    channelHttpAttempts.delete(clientId);
    channelOutbox.remove(clientId);
    updateMessage(clientId, { status: "failed", error });
  }

  function scheduleAckTimeout(clientId: string) {
    clearMessageAckTimer(clientId);
    const timer = window.setTimeout(() => {
      messageAckTimers.delete(clientId);
      const found = findMessage(clientId);
      if (!found) {
        sentPending.delete(clientId);
        return;
      }
      if (found.msg.status !== "pending") {
        sentPending.delete(clientId);
        return;
      }
      if (!sentPending.has(clientId)) return;
      sentPending.delete(clientId);
      if (!ws?.isOpen()) return; // still offline: queued for resend on reconnect
      if (channelHttpInFlight.get(found.channelId) === clientId) return;
      // No WS acknowledgement in time: count it as a real WSS delivery failure
      // and attempt the HTTPS failover path (stable client_id, idempotent).
      onWsDeliveryFailure(found.msg, "timeout", "message ack timeout", true);
    }, MESSAGE_ACK_TIMEOUT_MS);
    messageAckTimers.set(clientId, timer);
  }

  function sendPendingOverWs(msg: UiMessage) {
    if (!msg.client_id || isServerId(msg.id)) return;
    channelOutbox.enqueue(msg.client_id, msg.channel_id, Date.now());
    if (channelHttpInFlight.has(msg.channel_id)) return; // preserve FIFO while HTTP fallback owns channel
    if (sentPending.has(msg.client_id)) return;
    sentPending.add(msg.client_id);
    const ok = sendWs({
      type: "message.send",
      channel_id: msg.channel_id,
      content: msg.content,
      client_id: msg.client_id,
      attachment_ids: msg.attachments.map((a) => a.id),
      reply_to_id: msg.reply_to_id ?? null,
    });
    if (ok) scheduleAckTimeout(msg.client_id);
    else {
      sentPending.delete(msg.client_id);
      onWsDeliveryFailure(msg, "ws", "ws send failed");
    }
  }

  function flushChannelHttp(channelId: string): void {
    const api = client;
    if (!api) return;
    if (channelHttpInFlight.has(channelId)) return;
    if (channelHttpRetryTimers.has(channelId)) return;
    const decision = atiMessagingDecision();
    // HTTP fallback is used when ATI selected HTTPS (WSS unavailable/degraded)
    // or when the socket is simply not open while HTTPS is selected/available.
    if (ws?.isOpen() && decision.transport !== "https") return;
    if (decision.transport !== "https") return;
    const list = get().messages[channelId] ?? [];
    const pending = list.filter((m) => m.status === "pending" && !isServerId(m.id));
    if (pending.length === 0) return;
    // Strict FIFO: always act on the oldest pending message of this channel.
    let target = pending[0];
    const ordered = channelOutbox.pending(channelId, 100);
    if (ordered.length > 0) {
      const first = pending.find((m) => m.client_id === ordered[0].clientId);
      if (first) target = first;
      else {
        // The outbox head is no longer pending (acked/failed elsewhere).
        for (const item of ordered) {
          if (!pending.some((m) => m.client_id === item.clientId)) channelOutbox.remove(item.clientId);
        }
        target = pending[0];
      }
    }
    channelOutbox.enqueue(target.client_id, channelId, Date.now());
    channelHttpInFlight.set(channelId, target.client_id);
    channelOutbox.markAttempt(target.client_id, Date.now());
    const clientId = target.client_id;
    const msg = target;
    api
      .sendMessageHttp(
        msg.channel_id,
        msg.content,
        msg.client_id,
        msg.attachments.map((a) => a.id),
        msg.reply_to_id ?? null
      )
      .then((saved) => {
        if (client !== api) return;
        // upsertMessage acknowledges the outbox, replaces the pending row and
        // clears the in-flight reservation; also clear defensively for the
        // duplicate-response case where the row already exists.
        upsertMessage(saved);
        clearChannelSendState(channelId, clientId);
        sentPending.delete(clientId);
        if (transportSnapshot().services.messaging.transport === "https") {
          window.setTimeout(() => {
            if (client === api && transportSnapshot().services.messaging.transport === "https") {
              flushChannelHttp(channelId);
            }
          }, 0);
        }
      })
      .catch((e) => {
        if (client !== api) return;
        if (e instanceof ApiError && e.status === 401) {
          handleAuthApiError(e);
          return;
        }
        const retryable =
          e instanceof NetworkError ||
          (e instanceof ApiError && (e.status >= 500 || e.status === 429 || e.status === 408));
        const attempts = (channelHttpAttempts.get(clientId) ?? 0) + 1;
        channelHttpAttempts.set(clientId, attempts);
        const delay = retryable ? channelHttpRetryDelay(attempts, Math.random()) : null;
        if (delay !== null) {
          clearChannelRetryTimer(channelId);
          // Keep the in-flight reservation while waiting so later messages in
          // this channel cannot overtake the failed one.
          const timer = window.setTimeout(() => {
            channelHttpRetryTimers.delete(channelId);
            if (channelHttpInFlight.get(channelId) === clientId) channelHttpInFlight.delete(channelId);
            if (client !== api) return;
            const found = findMessage(clientId);
            if (!found || found.msg.status !== "pending" || isServerId(found.msg.id)) return;
            if (ws?.isOpen() && transportSnapshot().services.messaging.transport !== "https") {
              sendPendingOverWs(found.msg);
            } else {
              flushChannelHttp(channelId);
            }
          }, delay);
          channelHttpRetryTimers.set(channelId, timer);
          scheduleAtiPublish();
          return;
        }
        clearChannelSendState(channelId, clientId);
        channelOutbox.remove(clientId);
        markMessageError(clientId, errText(e));
        // The head failed permanently; release the channel so newer pending
        // messages can still use the HTTPS fallback instead of stalling.
        if (client === api && atiMessagingDecision().transport === "https") {
          flushChannelHttp(channelId);
        }
        scheduleAtiPublish();
      });
  }

  function flushPendingChannelsOverHttp(): void {
    const lists = get().messages;
    for (const [channelId, list] of Object.entries(lists)) {
      if (list.some((m) => m.status === "pending" && !isServerId(m.id))) {
        flushChannelHttp(channelId);
      }
    }
  }

  /** New/retried channel message: route by ATI selection (WSS primary, HTTPS fallback). */
  function dispatchChannelMessage(msg: UiMessage) {
    if (!msg.client_id || isServerId(msg.id)) return;
    channelOutbox.enqueue(msg.client_id, msg.channel_id, Date.now());
    if (channelHttpInFlight.has(msg.channel_id) || channelHttpRetryTimers.has(msg.channel_id)) return;
    const decision = atiMessagingDecision();
    if (decision.transport === "https" && (!ws?.isOpen() || decision.fallbackActive)) {
      flushChannelHttp(msg.channel_id);
      return;
    }
    if (ws?.isOpen()) {
      sendPendingOverWs(msg);
      return;
    }
    if (client && decision.transport === "https") {
      flushChannelHttp(msg.channel_id);
      return;
    }
    // Offline / reconnecting with WSS selected: keep pending for hello resend.
  }

  function resendPending() {
    for (const [channelId, list] of Object.entries(get().messages)) {
      if (channelHttpInFlight.has(channelId) || channelHttpRetryTimers.has(channelId)) continue;
      for (const m of list) {
        if (m.status !== "pending" || isServerId(m.id)) continue;
        channelOutbox.enqueue(m.client_id, channelId, Date.now());
        if (ws?.isOpen()) sendPendingOverWs(m);
        else if (client && atiMessagingDecision().transport === "https") flushChannelHttp(channelId);
      }
    }
  }

  function patchMessageById(channelId: string, id: number, patch: Partial<UiMessage>) {
    const lists = get().messages;
    const list = lists[channelId];
    if (!list) return null;
    let updated: UiMessage | null = null;
    const next = list.map((m) => {
      if (isServerId(m.id) && m.id === id) {
        updated = { ...m, ...patch };
        return updated;
      }
      return m;
    });
    if (updated) set({ messages: { ...get().messages, [channelId]: next } });
    return updated;
  }

  function mergeUnreadUpdate(u: UnreadInfo | undefined) {
    if (!u || !u.channel_id) return;
    set((s) => ({
      unreadInfo: { ...s.unreadInfo, [u.channel_id]: u },
      unread: { ...s.unread, [u.channel_id]: u.unread },
    }));
  }

  function replaceMessage(msg: Message) {
    const lists = get().messages;
    const list = lists[msg.channel_id] ?? [];
    const exists = list.some((m) => isServerId(m.id) && m.id === msg.id);
    if (exists) {
      set({
        messages: {
          ...lists,
          [msg.channel_id]: list.map((m) => (isServerId(m.id) && m.id === msg.id ? { ...m, ...msg } : m)),
        },
      });
    } else {
      upsertMessage(msg);
    }
  }

  // ------------------------------------------------------- friends & DM helpers

  function dmConversationById(id: string): DmConversation | undefined {
    return get().dmConversations.find((c) => c.id === id);
  }

  function mergeDmConversation(local: DmConversation | undefined, incoming: DmConversation): DmConversation {
    if (!local) return incoming;
    const localLast = local.last_message?.id ?? 0;
    const incomingLast = incoming.last_message?.id ?? 0;
    if (localLast > incomingLast) {
      // A newer message arrived after this snapshot was computed.
      return {
        ...incoming,
        last_message: local.last_message,
        last_message_at: local.last_message_at ?? incoming.last_message_at,
        unread: local.unread,
      };
    }
    return incoming;
  }

  function updateDmConversation(incoming: DmConversation, authoritative = false) {
    const cur = get().dmConversations;
    const idx = cur.findIndex((c) => c.id === incoming.id);
    let next: DmConversation[];
    if (idx < 0) {
      next = sortDmConversations([...cur, incoming]);
    } else {
      const list = cur.slice();
      list[idx] = authoritative ? incoming : mergeDmConversation(cur[idx], incoming);
      next = sortDmConversations(list);
    }
    set({ dmConversations: next });
  }

  function isDmFocused(conversationId: string): boolean {
    const st = get();
    if (st.view !== "dm" || st.activeDmId !== conversationId) return false;
    if (typeof document === "undefined") return false;
    return document.visibilityState === "visible" && document.hasFocus();
  }

  function upsertDmMessage(msg: DmMessage) {
    const cur = get();
    const list = cur.dmMessages[msg.conversation_id] ?? [];
    let next: DmUiMessage[];
    const byId = list.findIndex((m) => isServerId(m.id) && m.id === msg.id);
    if (byId >= 0) {
      next = list.slice();
      next[byId] = { ...next[byId], ...msg, status: undefined, error: undefined };
      next = sortDm(next);
    } else {
      const pendingIdx = list.findIndex((m) => m.client_id === msg.client_id);
      if (pendingIdx >= 0) {
        next = list.slice();
        next[pendingIdx] = { ...msg };
        next = sortDm(next);
      } else {
        next = sortDm([...list, { ...msg }]);
      }
    }
    dmSentPending.delete(msg.client_id);
    clearDmAckTimer(msg.client_id);
    const dmTyping = { ...cur.dmTyping };
    const typingList = dmTyping[msg.conversation_id];
    if (typingList) {
      const filtered = typingList.filter((u) => u.id !== msg.user.id);
      if (filtered.length > 0) dmTyping[msg.conversation_id] = filtered;
      else delete dmTyping[msg.conversation_id];
    }
    set({ dmMessages: { ...cur.dmMessages, [msg.conversation_id]: next }, dmTyping });
  }

  function findDmMessage(clientId: string): { msg: DmUiMessage; conversationId: string } | null {
    for (const [conversationId, list] of Object.entries(get().dmMessages)) {
      const msg = list.find((m) => m.client_id === clientId);
      if (msg) return { msg, conversationId };
    }
    return null;
  }

  function patchDmMessage(clientId: string, patch: Partial<DmUiMessage>) {
    const found = findDmMessage(clientId);
    if (!found) return;
    const list = get().dmMessages[found.conversationId] ?? [];
    set({
      dmMessages: {
        ...get().dmMessages,
        [found.conversationId]: list.map((m) => (m.client_id === clientId ? { ...m, ...patch } : m)),
      },
    });
  }

  function markDmMessageError(clientId: string, error: string) {
    dmSentPending.delete(clientId);
    clearDmAckTimer(clientId);
    const found = findDmMessage(clientId);
    if (!found) return;
    if (isServerId(found.msg.id)) return;
    patchDmMessage(clientId, { status: "failed", error });
  }

  function scheduleDmAckTimeout(clientId: string) {
    clearDmAckTimer(clientId);
    const timer = window.setTimeout(() => {
      dmAckTimers.delete(clientId);
      const found = findDmMessage(clientId);
      if (!found) {
        dmSentPending.delete(clientId);
        return;
      }
      if (found.msg.status !== "pending") {
        dmSentPending.delete(clientId);
        return;
      }
      if (!dmSentPending.has(clientId)) return;
      dmSentPending.delete(clientId);
      if (!ws?.isOpen()) return; // still offline: queued for resend on reconnect
      patchDmMessage(clientId, { status: "failed", error: "timeout" });
    }, MESSAGE_ACK_TIMEOUT_MS);
    dmAckTimers.set(clientId, timer);
  }

  function sendPendingDmOverWs(msg: DmUiMessage): boolean {
    dmSentPending.add(msg.client_id);
    const ok = sendWs({
      type: "dm.send",
      conversation_id: msg.conversation_id,
      content: msg.content,
      client_id: msg.client_id,
      attachment_ids: msg.attachments.map((a) => a.id),
    });
    if (ok) scheduleDmAckTimeout(msg.client_id);
    else {
      dmSentPending.delete(msg.client_id);
      clearDmAckTimer(msg.client_id);
    }
    return ok;
  }

  function dispatchDmMessage(msg: DmUiMessage) {
    if (!ws?.isOpen() && get().connection.status !== "online" && atiMessagingDecision().transport !== "https") {
      // Offline / reconnecting: keep the message queued; `hello` resends pending rows.
      if (client) dmSentPending.delete(msg.client_id);
      return;
    }
    if (sendPendingDmOverWs(msg)) return;
    const api = client;
    if (!api) {
      markDmMessageError(msg.client_id, "offline");
      return;
    }
    void api
      .sendDm(msg.conversation_id, {
        content: msg.content,
        client_id: msg.client_id,
        attachment_ids: msg.attachments.map((a) => a.id),
      })
      .then((saved) => {
        upsertDmMessage(saved);
        const conv = dmConversationById(saved.conversation_id);
        if (conv) {
          updateDmConversation(
            { ...conv, last_message: saved, last_message_at: saved.created_at },
            true
          );
        }
      })
      .catch((e) => {
        markDmMessageError(msg.client_id, errText(e));
        handleAuthApiError(e);
      });
  }

  function resendPendingDms() {
    for (const list of Object.values(get().dmMessages)) {
      for (const m of list) {
        if (m.status === "pending" && !dmSentPending.has(m.client_id)) dispatchDmMessage(m);
      }
    }
  }

  function handleDmMessageEvent(msg: DmMessage, conversation?: DmConversation) {
    upsertDmMessage(msg);
    const me = get().me;
    const focused = isDmFocused(msg.conversation_id);
    if (conversation) {
      const adjusted =
        focused && msg.user.id !== me?.id ? { ...conversation, unread: 0 } : conversation;
      updateDmConversation(adjusted);
      if (focused && msg.user.id !== me?.id) void get().markDmRead(msg.conversation_id);
    } else if (msg.conversation_id) {
      const conv = dmConversationById(msg.conversation_id);
      if (conv) {
        updateDmConversation(
          { ...conv, last_message: msg, last_message_at: msg.created_at },
          true
        );
      }
    }
    maybeNotifyDm(msg, dmConversationById(msg.conversation_id));
  }

  function handleDmTypingEvent(evt: any) {
    const cid = typeof evt.conversation_id === "string" ? evt.conversation_id : "";
    if (!cid) return;
    const user = evt.user as UserBrief | undefined;
    if (!user || !user.id || user.id === get().me?.id) return;
    const existingTimer = dmTypingExpiryTimers.get(cid);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      dmTypingExpiryTimers.delete(cid);
    }
    const active = Boolean(evt.active);
    set((s) => {
      const dmTyping = { ...s.dmTyping };
      if (active) dmTyping[cid] = [user];
      else delete dmTyping[cid];
      return { dmTyping };
    });
    if (active) {
      // Reliability net if a stop frame is lost.
      const timer = window.setTimeout(() => {
        dmTypingExpiryTimers.delete(cid);
        set((s) => {
          if (!s.dmTyping[cid]) return {};
          const dmTyping = { ...s.dmTyping };
          delete dmTyping[cid];
          return { dmTyping };
        });
      }, DM_TYPING_TTL_MS);
      dmTypingExpiryTimers.set(cid, timer);
    }
  }

  function applyLivePresence(list: User[]) {
    const byId = new Map(list.map((u) => [u.id, u]));
    const live = (u: SocialUser) => socialUserLive(u, byId);
    set((s) => ({
      friends: {
        friends: s.friends.friends.map((f) => ({ ...f, user: live(f.user) })),
        incoming: s.friends.incoming.map((r) => ({ ...r, user: live(r.user) })),
        outgoing: s.friends.outgoing.map((r) => ({ ...r, user: live(r.user) })),
        blocked: s.friends.blocked.map((b) => ({ ...b, user: live(b.user) })),
      },
      dmConversations: s.dmConversations.map((c) => ({ ...c, peer: live(c.peer) })),
    }));
  }

  function maybeNotifyDm(msg: DmMessage, conversation?: DmConversation) {
    const st = get();
    if (!st.me || msg.user.id === st.me.id || !st.isDesktop) return;
    const d = desktopSettings(st.settings);
    if (d.dnd || !d.notificationsEnabled) return;
    if (isDmFocused(msg.conversation_id)) return;
    const lang = st.settings.language;
    const peer = conversation?.peer ?? st.dmConversations.find((c) => c.id === msg.conversation_id)?.peer;
    const title = peer?.display_name ?? msg.user.display_name;
    let body: string;
    if (!d.notificationPreviews) {
      body = translate(lang, "notify.hiddenPreview");
    } else {
      const text = (msg.content ?? "").trim();
      body = text.length > 160 ? `${text.slice(0, 157)}…` : text || translate(lang, "notify.attachmentOnly", { count: (msg.attachments ?? []).length });
    }
    void tauri.desktopNotify(title, body, `dm:${msg.id}`).catch(() => {});
  }

  function stopDmTypingInternal(conversationId?: string) {
    if (conversationId) {
      if (dmTypingSent.has(conversationId)) {
        sendWs({ type: "dm.typing.stop", conversation_id: conversationId });
        dmTypingSent.delete(conversationId);
        dmTypingLastSent.delete(conversationId);
      }
      return;
    }
    for (const id of dmTypingSent) sendWs({ type: "dm.typing.stop", conversation_id: id });
    clearOwnDmTyping();
  }

  function toastSocialError(e: unknown) {
    if (handleAuthApiError(e)) return;
    const lang = get().settings.language;
    get().pushToast("error", translate(lang, socialErrorKey(errText(e))));
  }

  /**
   * Applies a music snapshot from a broadcast event or a `music.state` query
   * reply. Broadcast snapshots are monotonically revisioned; stale/duplicate
   * deliveries (or an older query reply racing a newer broadcast) are ignored.
   */
  function applyMusicState(channelId: string, state: MusicState, isQuery: boolean) {
    if (!channelId || !state || typeof state !== "object") return;
    if (state.channel_id !== channelId) return;
    const cur = get();
    const prev = cur.music[channelId];
    if (prev && Number(state.revision) < Number(prev.revision)) return;
    const nextMusic: Record<string, MusicState> = { ...cur.music, [channelId]: state };
    if (isQuery) {
      set({ music: nextMusic });
      return;
    }
    // Any fresh broadcast supersedes a previously rejected local action.
    const nextErrors: Record<string, MusicError | null> = cur.musicErrors[channelId]
      ? { ...cur.musicErrors, [channelId]: null }
      : cur.musicErrors;
    set({ music: nextMusic, musicErrors: nextErrors });
  }

  // Presence and role broadcasts do not carry the signed-in user's effective
  // global permissions. Refresh them from /api/me whenever our own role (or
  // that role's permissions) changes so promotions/demotions apply live.
  function refreshOwnAccess() {
    const api = client;
    const st = get();
    if (!api || st.phase !== "main" || !st.me) return;
    if (accessRefreshInFlight) {
      accessRefreshQueued = true;
      return;
    }
    accessRefreshInFlight = true;
    void api
      .me()
      .then((res) => {
        if (client !== api) return;
        const cur = get();
        if (cur.phase !== "main") return;
        const s = cur.settings;
        let nextSettings: AppSettings | null = null;
        let updatedSession: StoredSession | null = null;
        if (s.session) {
          updatedSession = {
            ...s.session,
            user: brief(res.user),
            serverName: res.server?.name ?? s.session.serverName,
          };
          nextSettings = {
            ...s,
            session: updatedSession,
            lastClient:
              s.session.mode === "client"
                ? {
                    baseUrl: s.session.baseUrl,
                    serverName: res.server?.name ?? s.session.serverName,
                    userName: res.user.username,
                    displayName: res.user.display_name,
                  }
                : s.lastClient,
          };
        }
        set({
          me: res.user,
          server: res.server ?? cur.server,
          globalPerms: res.permissions?.global ?? [],
          channelDefaults: res.permissions?.channel_defaults ?? [],
          ...(nextSettings && updatedSession
            ? { settings: nextSettings, session: updatedSession }
            : {}),
        });
        if (nextSettings) persistSettings(nextSettings);
      })
      .catch((e) => {
        if (client === api) handleAuthApiError(e);
      })
      .finally(() => {
        accessRefreshInFlight = false;
        if (accessRefreshQueued) {
          accessRefreshQueued = false;
          refreshOwnAccess();
        }
      });
  }

  function handleWsEvent(evt: any) {
    if (!evt || typeof evt !== "object") return;
    switch (evt.type) {
      case "hello": {
        const user = evt.user as User;
        const users = evt.users as User[];
        const channels = evt.channels as Channel[];
        const roles = (evt.roles as Role[] | undefined) ?? [];
        const unreadList = (evt.unread as UnreadInfo[] | undefined) ?? [];
        const perms = evt.permissions as { global?: string[]; channel_defaults?: string[] } | undefined;
        const server = evt.server as ServerPublicInfo;
        const voice = evt.voice;
        const mentionableRaw = evt.mentionable as Record<string, unknown> | undefined;
        const mentionable: Record<string, string[]> = {};
        if (mentionableRaw && typeof mentionableRaw === "object" && !Array.isArray(mentionableRaw)) {
          for (const [cid, ids] of Object.entries(mentionableRaw)) {
            if (Array.isArray(ids)) mentionable[cid] = ids.filter((v): v is string => typeof v === "string");
          }
        }
        const helloMusic = evt.music as { channels?: Record<string, MusicState> } | undefined;
        const musicMap: Record<string, MusicState> = {};
        if (helloMusic && helloMusic.channels && typeof helloMusic.channels === "object") {
          for (const [cid, snap] of Object.entries(helloMusic.channels)) {
            if (snap && typeof snap === "object") musicMap[cid] = snap as MusicState;
          }
        }
        const emojis = Array.isArray(evt.emojis) ? (evt.emojis as CustomEmoji[]) : [];
        const gifInfo = (evt.gif ?? null) as { configured?: unknown; provider?: unknown } | null;
        const gifConfigured = Boolean(gifInfo?.configured);
        const gifProvider = typeof gifInfo?.provider === "string" && gifInfo.provider ? gifInfo.provider : null;
        const profile = (evt.profile as OwnProfile | null | undefined) ?? null;
        const profileLimits = (evt.profile_limits as ProfileLimits | null | undefined) ?? null;
        const badges: BadgeAdmin[] = Array.isArray(evt.badges)
          ? (evt.badges as BadgeAdmin[]).filter((b) => b && typeof b.id === "string")
          : [];
        const friendsRaw = evt.friends as Partial<FriendsSnapshot> | undefined;
        const friends: FriendsSnapshot = {
          friends: Array.isArray(friendsRaw?.friends) ? friendsRaw!.friends : [],
          incoming: Array.isArray(friendsRaw?.incoming) ? friendsRaw!.incoming : [],
          outgoing: Array.isArray(friendsRaw?.outgoing) ? friendsRaw!.outgoing : [],
          blocked: Array.isArray(friendsRaw?.blocked) ? friendsRaw!.blocked : [],
        };
        const dmConversations = Array.isArray(evt.dms) ? (evt.dms as DmConversation[]) : [];
        lastMusicChannelId = null;
        typingController.reset();
        clearTypingExpiryTimers();
        clearDmTypingTimers();
        clearOwnDmTyping();
        clearWsPendingDeliveries();
        resetVoiceActivityBaseline();
        const st = get();
        clearStoppedRetry();
        hasConnectedOnce = true;
        let active = st.activeChannelId;
        if (!active || !channels.some((c) => c.id === active)) {
          active = channels.find((c) => c.kind === "text")?.id ?? channels[0]?.id ?? null;
        }
        const unreadInfo: Record<string, UnreadInfo> = {};
        const unread: Record<string, number> = {};
        for (const u of unreadList) {
          unreadInfo[u.channel_id] = u;
          unread[u.channel_id] = u.unread;
        }
        // Reconnect snapshot is authoritative for profile data and any open card.
        const selfUser = profile ? mergeSelfProfile(user, profile) ?? user : user;
        const nextRevision = get().profileRevision + 1;
        let nextView = st.view;
        let nextActiveDm = st.activeDmId;
        if (nextView === "dm") {
          if (!nextActiveDm || !dmConversations.some((c) => c.id === nextActiveDm)) {
            nextActiveDm = null;
            nextView = "friends";
          }
        }
        const prevConn = get().connection;
        set({
          me: selfUser,
          users,
          channels,
          roles,
          view: nextView,
          activeDmId: nextActiveDm,
          friends,
          friendsError: null,
          dmConversations,
          dmTyping: {},
          myProfile: profile ? { ...profile } : get().myProfile,
          profileLimits,
          badges,
          profileRevision: nextRevision,
          globalPerms: perms?.global ?? [],
          channelDefaults: perms?.channel_defaults ?? [],
          unreadInfo,
          unread,
          server,
          activeChannelId: active,
          connection: { ...prevConn, status: "online", attempt: 0, everConnected: true },
          hostRunning: st.session?.mode === "host" ? true : st.hostRunning,
          music: musicMap,
          musicErrors: {},
          mentionable,
          emojis,
          emojisReady: Array.isArray(evt.emojis),
          gifConfigured,
          gifProvider,
          typing: {},
          voiceNotices: {},
        });
        // `hello.user` is the self view (real presence, even while invisible).
        if (!profile) void get().loadMyProfile().catch(() => {});
        syncSoundPrefs(get().settings);
        // Persist refreshed profile info in the stored session.
        if (st.session) {
          const s = get().settings;
          if (s.session) {
            const updated: StoredSession = {
              ...s.session,
              user: brief(user),
              serverName: server?.name ?? s.session.serverName,
            };
            const nextSettings: AppSettings = {
              ...s,
              session: updated,
              lastClient:
                s.session.mode === "client"
                  ? { baseUrl: s.session.baseUrl, serverName: server?.name ?? s.session.serverName, userName: user.username, displayName: user.display_name }
                  : s.lastClient,
            };
            set({ settings: nextSettings, session: updated });
            persistSettings(nextSettings);
          }
        }
        voiceEngine.handleWsEvent({ type: "voice.room", room: voice });
        lastVoiceMembers = new Set<string>((voice?.members ?? []).map((m: any) => m?.user?.id).filter(Boolean));
        lastVoiceChannel = voice?.channel_id ?? null;
        const activeChannel = active ? get().channels.find((c) => c.id === active) : null;
        if (active && activeChannel?.kind === "text") void get().loadMessages(active);
        if (nextView === "dm" && nextActiveDm) {
          if (!get().dmLoaded[nextActiveDm] && !get().dmLoading[nextActiveDm]) {
            void get().loadDmMessages(nextActiveDm);
          } else {
            void get().markDmRead(nextActiveDm);
          }
        }
        // A complete authenticated hello frame proves the server recovered;
        // reset ATI cooldowns/backoff so clients can return to WSS promptly.
        noteTransportNetworkEvent("server_recovery");
        recordWsObservation({ ok: true, detail: "hello" });
        resendPending();
        resendPendingDms();
        void refreshIceServers();
        void voiceEngine.handleWsOnline();
        scheduleAtiPublish(true);
        break;
      }
      case "presence": {
        const list = (evt.users as User[]) ?? [];
        const own = get().me;
        const fresh = own ? list.find((u) => u.id === own.id) : undefined;
        // Keep the server member count in the sidebar in sync as people join.
        // Public presence hides invisible members (`online: false`, `presence:
        // offline`), so the self row keeps its real presence preference.
        set((s) => ({
          users: list,
          me:
            fresh && own
              ? {
                  ...own,
                  display_name: fresh.display_name,
                  avatar_color: fresh.avatar_color,
                  avatar_url: fresh.avatar_url ?? null,
                  accent_color: fresh.accent_color ?? null,
                  is_owner: fresh.is_owner,
                  role: fresh.role,
                  role_name: fresh.role_name,
                  role_color: fresh.role_color,
                  rank: fresh.rank,
                }
              : own,
          server: s.server
            ? {
                ...s.server,
                user_count: typeof evt.user_count === "number" ? evt.user_count : list.length,
                ...(typeof evt.max_users === "number" ? { max_users: evt.max_users } : {}),
              }
            : s.server,
          profileRevision: s.profileRevision + 1,
        }));
        applyLivePresence(list);
        if (
          fresh &&
          own &&
          (fresh.role !== own.role ||
            fresh.is_owner !== own.is_owner ||
            fresh.display_name !== own.display_name ||
            fresh.username !== own.username ||
            fresh.avatar_color !== own.avatar_color)
        ) {
          refreshOwnAccess();
        }
        break;
      }
      case "server.updated": {
        const nextServer = evt.server as ServerPublicInfo | undefined;
        if (!nextServer || typeof nextServer.max_users !== "number") break;
        const cur = get();
        const host = cur.settings.host;
        if (host && host.maxUsers !== nextServer.max_users) {
          const settings: AppSettings = {
            ...cur.settings,
            host: { ...host, maxUsers: nextServer.max_users },
          };
          set({
            server: nextServer,
            hostInfo: cur.hostInfo ? { ...cur.hostInfo, max_users: nextServer.max_users } : cur.hostInfo,
            settings,
          });
          persistSettings(settings);
        } else {
          set((s) => ({
            server: nextServer,
            hostInfo: s.hostInfo ? { ...s.hostInfo, max_users: nextServer.max_users } : s.hostInfo,
          }));
        }
        break;
      }
      case "profile.updated": {
        const userId = typeof evt.user_id === "string" ? evt.user_id : null;
        set((s) => ({ profileRevision: s.profileRevision + 1 }));
        // Any profile change can alter how an open card renders; open cards
        // refetch through their own effect keyed on `profileRevision`.
        const me = get().me;
        if (!userId || (me && userId === me.id)) {
          // Targeted self change or global change (role/badge definitions):
          // refresh the own-profile snapshot (and through it `me`).
          void get().loadMyProfile().catch(() => {});
        }
        break;
      }
      case "badges.update": {
        if (Array.isArray(evt.badges)) {
          const badges = (evt.badges as BadgeAdmin[]).filter((b) => b && typeof b.id === "string");
          set((s) => ({ badges, profileRevision: s.profileRevision + 1 }));
          // A global profile invalidation also accompanies badge definition
          // edits; own badges may have changed assignee metadata.
          void get().loadMyProfile().catch(() => {});
        }
        break;
      }
      case "roles.update": {
        if (Array.isArray(evt.roles)) {
          const nextRoles = evt.roles as Role[];
          const cur = get();
          const ownRoleId = cur.me?.role;
          const before = ownRoleId ? cur.roles.find((r) => r.id === ownRoleId) : undefined;
          const after = ownRoleId ? nextRoles.find((r) => r.id === ownRoleId) : undefined;
          set({ roles: nextRoles, profileRevision: cur.profileRevision + 1 });
          if (
            ownRoleId &&
            JSON.stringify([before?.global_permissions, before?.channel_permissions]) !==
              JSON.stringify([after?.global_permissions, after?.channel_permissions])
          ) {
            refreshOwnAccess();
          }
        }
        break;
      }
      case "channels.update": {
        const channels = (evt.channels as Channel[] | undefined) ?? [];
        const st = get();
        let active = st.activeChannelId;
        if (!active || !channels.some((c) => c.id === active)) {
          active = channels.find((c) => c.kind === "text")?.id ?? channels[0]?.id ?? null;
        }
        set({ channels, activeChannelId: active });
        const ch = active ? channels.find((c) => c.id === active) : null;
        if (active && ch?.kind === "text" && !get().loadedChannels[active] && !get().loadingChannels[active]) {
          void get().loadMessages(active);
        }
        break;
      }
      case "channel.deleted": {
        const channelId = String(evt.channel_id ?? "");
        const st = get();
        const channels = st.channels.filter((c) => c.id !== channelId);
        let active = st.activeChannelId === channelId ? null : st.activeChannelId;
        if (!active || !channels.some((c) => c.id === active)) {
          active = channels.find((c) => c.kind === "text")?.id ?? channels[0]?.id ?? null;
        }
        const music = { ...st.music };
        delete music[channelId];
        const musicErrors = { ...st.musicErrors };
        delete musicErrors[channelId];
        set({ channels, activeChannelId: active, music, musicErrors });
        if (active && active !== channelId) {
          const ch = channels.find((c) => c.id === active);
          if (ch?.kind === "text") void get().loadMessages(active);
        }
        break;
      }
      case "friends.update": {
        const raw = evt.friends as Partial<FriendsSnapshot> | undefined;
        if (raw && typeof raw === "object") {
          set({
            friends: {
              friends: Array.isArray(raw.friends) ? raw.friends : [],
              incoming: Array.isArray(raw.incoming) ? raw.incoming : [],
              outgoing: Array.isArray(raw.outgoing) ? raw.outgoing : [],
              blocked: Array.isArray(raw.blocked) ? raw.blocked : [],
            },
            friendsError: null,
          });
        }
        break;
      }
      case "dms.update": {
        if (Array.isArray(evt.dms)) {
          const dms = sortDmConversations(evt.dms as DmConversation[]);
          set((s) => {
            let view = s.view;
            let activeDmId = s.activeDmId;
            if (view === "dm" && activeDmId && !dms.some((c) => c.id === activeDmId)) {
              activeDmId = null;
              view = "friends";
            }
            return { dmConversations: dms, view, activeDmId };
          });
        }
        break;
      }
      case "dm.message": {
        const msg = evt.message as DmMessage | undefined;
        if (msg && msg.conversation_id) {
          handleDmMessageEvent(msg, evt.conversation as DmConversation | undefined);
        }
        break;
      }
      case "dm.conversation": {
        const conv = evt.conversation as DmConversation | undefined;
        if (conv && conv.id) updateDmConversation(conv);
        break;
      }
      case "dm.typing": {
        handleDmTypingEvent(evt);
        break;
      }
      case "dm.error": {
        markDmMessageError(String(evt.client_id ?? ""), String(evt.error ?? "error"));
        break;
      }
      case "message.new": {
        if (evt.message) {
          const msg = evt.message as Message;
          upsertMessage(msg);
          maybeNotifyMessage(msg);
          maybePlayMessageSound(msg);
        }
        break;
      }
      case "message.edit": {
        if (evt.message) replaceMessage(evt.message as Message);
        break;
      }
      case "message.delete": {
        const channelId = String(evt.channel_id ?? "");
        const id = Number(evt.message_id ?? 0);
        if (channelId && id > 0) {
          patchMessageById(channelId, id, {
            content: "",
            attachments: [],
            reactions: [],
            deleted_at: new Date().toISOString(),
            deleted_by: evt.deleted_by ?? null,
          });
          const pins = get().pins[channelId];
          if (pins) set({ pins: { ...get().pins, [channelId]: pins.filter((p) => p.id !== id) } });
        }
        break;
      }
      case "message.reactions": {
        const channelId = String(evt.channel_id ?? "");
        const id = Number(evt.message_id ?? 0);
        if (channelId && id > 0 && Array.isArray(evt.reactions)) {
          patchMessageById(channelId, id, { reactions: evt.reactions as Reaction[] });
        }
        break;
      }
      case "emoji.library.updated": {
        if (Array.isArray(evt.emojis)) {
          set({ emojis: evt.emojis as CustomEmoji[], emojisReady: true });
        }
        break;
      }
      case "message.pin": {
        const msg = evt.message as Message | undefined;
        if (msg) {
          replaceMessage(msg);
          const pins = get().pins[msg.channel_id];
          if (pins) {
            if (msg.pinned_at) {
              const without = pins.filter((p) => p.id !== msg.id);
              set({ pins: { ...get().pins, [msg.channel_id]: [msg, ...without] } });
            } else {
              set({ pins: { ...get().pins, [msg.channel_id]: pins.filter((p) => p.id !== msg.id) } });
            }
          }
        }
        break;
      }
      case "unread.update":
      case "read.state": {
        mergeUnreadUpdate(evt.unread as UnreadInfo | undefined);
        break;
      }
      case "mention": {
        // Native notification and the distinct mention chime are triggered by
        // the corresponding message.new (deduped there); unread.update carries
        // the mention count.
        break;
      }
      case "typing.update": {
        const channelId = typeof evt.channel_id === "string" ? evt.channel_id : "";
        if (!channelId) break;
        const st = get();
        if (!st.channels.some((c) => c.id === channelId && c.kind === "text")) break;
        const users = visibleTypingUsers(evt.users as UserBrief[] | undefined, st.me?.id);
        const existingTimer = typingExpiryTimers.get(channelId);
        if (existingTimer !== undefined) {
          window.clearTimeout(existingTimer);
          typingExpiryTimers.delete(channelId);
        }
        set((s) => {
          const typing = { ...s.typing };
          if (users.length > 0) typing[channelId] = users;
          else delete typing[channelId];
          return { typing };
        });
        if (users.length > 0) {
          // Reliability net if a server expiry frame is missed: hide locally
          // after the server lease would have expired.
          const timer = window.setTimeout(() => {
            typingExpiryTimers.delete(channelId);
            set((s) => {
              if (!s.typing[channelId]) return {};
              const typing = { ...s.typing };
              delete typing[channelId];
              return { typing };
            });
          }, 5600);
          typingExpiryTimers.set(channelId, timer);
        }
        break;
      }
      case "voice.activity": {
        handleVoiceActivity(evt);
        break;
      }
      case "auth.revoked": {
        failSession();
        break;
      }
      case "message.error": {
        markMessageError(String(evt.client_id ?? ""), String(evt.error ?? "error"));
        break;
      }
      case "voice.room": {
        const room = evt.room as { channel_id?: string | null; members?: { user: UserBrief }[] } | undefined;
        const meId = get().me?.id ?? "";
        let roomChanged = false;
        if (room) {
          const channelId = room.channel_id ?? "";
          const members = room.members ?? [];
          const prevChannel = lastVoiceChannel ?? "";
          const prev = lastVoiceChannel === channelId ? lastVoiceMembers : new Set<string>();
          const next = new Set<string>();
          for (const m of members) {
            const u = m?.user;
            if (!u?.id) continue;
            next.add(u.id);
            if (channelId && !prev.has(u.id) && u.id !== "siow-music-bot") {
              // Suppress join notifications when I am part of the same room.
              if (!members.some((x) => x?.user?.id === meId)) maybeNotifyVoiceJoin(u, channelId);
            }
          }
          if (channelId !== prevChannel || next.size !== prev.size || [...next].some((id) => !prev.has(id))) {
            roomChanged = true;
          }
          lastVoiceMembers = next;
          lastVoiceChannel = channelId || null;
        }
        // Voice membership is part of public profiles (activity / voice room);
        // nudge any open profile card to refetch when the room changes.
        if (roomChanged) set((s) => ({ profileRevision: s.profileRevision + 1 }));
        voiceEngine.handleWsEvent(evt);
        break;
      }
      case "music.state":
      case "music.track.started":
      case "music.track.changed":
      case "music.track.ended":
      case "music.queue.updated":
      case "music.paused":
      case "music.resumed":
      case "music.stopped":
      case "music.volume.updated":
      case "music.bot.joined":
      case "music.bot.left":
      case "music.error": {
        const state = evt.state as MusicState | undefined;
        const channelId = String(evt.channel_id ?? state?.channel_id ?? "");
        if (state && channelId) applyMusicState(channelId, state, evt.query === true);
        break;
      }
      case "voice.signal":
      case "error": {
        if (evt.type === "error") {
          // `music_error` replies carry no channel id; attribute them to the
          // channel of the most recent music command from this client. With
          // the panel gone, rejected commands surface as a toast instead.
          if (evt.code === "music_error" || evt.code === "rate_limited") {
            const cid = lastMusicChannelId;
            if (cid) {
              const err: MusicError =
                evt.code === "music_error"
                  ? { code: String(evt.reason ?? "internal"), message: String(evt.message ?? "") }
                  : { code: "rate_limited", message: String(evt.message ?? "") };
              set((s) => ({ musicErrors: { ...s.musicErrors, [cid]: err } }));
              const lang = get().settings.language;
              const text =
                evt.code === "rate_limited"
                  ? translate(lang, "music.err.rate_limited")
                  : String(evt.message ?? "").trim() || translate(lang, "music.err.generic");
              get().pushToast("error", text);
            }
          }
        }
        voiceEngine.handleWsEvent(evt);
        break;
      }
      default:
        break;
    }
  }

  function handleServerStopped() {
    const st = get();
    const lang = st.settings.language;
    voiceEngine.handleWsDown();
    typingController.reset();
    clearTypingExpiryTimers();
    clearDmTypingTimers();
    clearOwnDmTyping();
    recordConnectionEvent({
      severity: "warn",
      category: "app",
      code: "server.stopping",
      message: "Server announced shutdown; automatic reconnect paused",
      transport: "wss",
    });
    recordWsObservation({ ok: false, failure: "ws", detail: "server stopping" });
    for (const timer of channelHttpRetryTimers.values()) window.clearTimeout(timer);
    channelHttpRetryTimers.clear();
    channelHttpInFlight.clear();
    clearWsPendingDeliveries();
    set({
      connection: { ...st.connection, status: "offline", attempt: 0, everConnected: st.connection.everConnected },
      typing: {},
      dmTyping: {},
    });
    scheduleAtiPublish(true);
    get().pushToast("info", translate(lang, "main.serverStopped"));
    if (st.session?.mode === "host") {
      // Our own server stopped (for example the host pressed "Stop server"):
      // return to the welcome screen. Data, accounts and the host config stay.
      const cur = get().settings;
      const next: AppSettings = { ...cur, session: undefined };
      set({ settings: next });
      persistSettings(next);
      teardown();
      set({ phase: "welcome", hostRunning: false, hostInfo: null, hostBusy: null });
      return;
    }
    if (st.session?.mode === "client") {
      // The host may restart the server; try again quietly after a short pause.
      clearStoppedRetry();
      stoppedRetryTimer = window.setTimeout(() => {
        stoppedRetryTimer = null;
        const cur = get();
        if (cur.phase !== "main" || cur.session?.mode !== "client" || cur.connection.status !== "offline") return;
        ws?.reconnectNow();
      }, 7000);
    }
  }

  function startWs(sess: StoredSession) {
    ws?.stop();
    ws = new WsClient(sess.baseUrl, sess.token, {
      onEvent: handleWsEvent,
      onStatus: (status: ConnectionStatus, attempt: number) => {
        const prev = get().connection;
        if (prev.status === status && prev.attempt === attempt) return;
        if (prev.status === "online" && status !== "online") {
          voiceEngine.handleWsDown();
          typingController.reset();
          clearTypingExpiryTimers();
          clearDmTypingTimers();
          clearOwnDmTyping();
          clearWsPendingDeliveries();
          set({ typing: {}, dmTyping: {} });
        }
        set({
          connection: {
            ...prev,
            status: status === "offline" ? "offline" : status,
            attempt,
            everConnected: prev.everConnected,
          },
        });
        if (prev.status !== status) {
          recordConnectionEvent({
            severity: status === "online" ? "success" : status === "connecting" ? "info" : "warn",
            category: "websocket",
            code: "ws.status",
            message: `Connection ${prev.status} -> ${status}${attempt > 0 ? ` (attempt ${attempt})` : ""}`,
            transport: "wss",
          });
        }
        // A rejected WebSocket upgrade closes without a status code. If repeated
        // reconnects still fail, check the saved session over HTTP so an expired
        // or revoked token leads back to sign-in instead of reconnecting forever.
        if (status === "reconnecting" && attempt >= 2 && (attempt === 2 || attempt % 4 === 0) && !sessionRevalidating) {
          const api = client;
          if (api) {
            sessionRevalidating = true;
            void api
              .me()
              .catch((e) => {
                if (client === api) handleAuthApiError(e);
              })
              .finally(() => {
                sessionRevalidating = false;
              });
          }
        }
        scheduleAtiPublish();
      },
      onOpen: () => {
        // WebSocket connection established: one real transport observation;
        // authenticated heartbeat pongs keep it fresh with measured RTT.
        recordConnectionEvent({
          severity: "success",
          category: "websocket",
          code: "ws.open",
          message: "WebSocket connection opened",
          transport: "wss",
        });
        recordWsObservation({ ok: true, detail: "ws open" });
      },
      onStoppedByServer: handleServerStopped,
      onPing: (sample) => {
        applyPingSample(sample);
        if (sample.status === "ready" && sample.rttMs !== null && Number.isFinite(sample.rttMs)) {
          recordWsObservation({ ok: true, rttMs: sample.rttMs, detail: "heartbeat pong" });
        }
      },
      onFailure: (kind, detail) => {
        recordWsObservation({
          ok: false,
          failure: kind,
          timeout: kind === "timeout",
          detail: detail ?? "ws failure",
        });
        if (get().phase === "main" && client) void armHttpsFallback();
      },
    });
    ws.start();
  }

  function enterMain(sess: StoredSession, user: User, server: ServerPublicInfo | null, extra: Partial<StoreState> = {}) {
    stopClientConnectLoop();
    client = new ApiClient(sess.baseUrl, sess.token);
    clearStoppedRetry();
    typingController.reset();
    clearTypingExpiryTimers();
    stopDmTypingInternal();
    clearDmTypingTimers();
    clearWsPendingDeliveries();
    resetVoiceActivityBaseline();
    lastVoiceMembers = new Set<string>();
    lastVoiceChannel = null;
    clearIceServers();
    soundManager.teardown();
    voiceEngine.reset();
    hasConnectedOnce = false;
    lastMusicChannelId = null;
    uploadEpoch++;
    set({
      ...initialDataState(),
      phase: "main",
      session: sess,
      me: user,
      server,
      users: [user],
      hostBusy: null,
      hostModalOpen: false,
      settingsModalOpen: false,
      showStream: true,
      streamExpanded: false,
      connection: {
        status: "connecting",
        attempt: 0,
        everConnected: false,
        transport: null,
        fallbackActive: false,
        fallbackReason: null,
        ati: null,
      },
      ...extra,
    });
    soundManager.arm();
    syncSoundPrefs(get().settings);
    registerAtiNetworkListeners();
    // Fresh session: reset ATI health/outbox, configure endpoint capabilities
    // (including optional TURN), then start observing the new connection.
    startAtiRuntime(sess.baseUrl);
    startWs(sess);
    // Prefetch voice TURN credentials so the first join usually finds them cached.
    void refreshIceServers(true);
    // Populate own profile (bio, badges, privacy) right away; `hello` carries a
    // fresh copy as well, this avoids waiting for the WebSocket handshake.
    void get().loadMyProfile().catch(() => {});
  }

  /** Verifies a saved session token. Returns true when the main view was entered. */
  async function resumeSession(sess: StoredSession, isHost: boolean): Promise<boolean> {
    let activeSess = sess;
    let api: ApiClient;
    try {
      // Stored sessions from older builds may carry a remote http:// URL:
      // upgrade the scheme on the same host (never send the saved token in
      // plaintext, and never redirect to a different server).
      const upgraded = upgradeLegacyStoredEndpoint(sess.baseUrl);
      const baseUrl = normalizeServerUrl(upgraded);
      api = new ApiClient(baseUrl, sess.token);
      if (baseUrl !== sess.baseUrl) {
        activeSess = { ...sess, baseUrl };
        const cur = get().settings;
        const next: AppSettings = {
          ...cur,
          session: activeSess,
          lastClient: cur.lastClient ? { ...cur.lastClient, baseUrl } : cur.lastClient,
        };
        set({ settings: next, session: activeSess });
        persistSettings(next);
      }
    } catch {
      // Malformed or insecure stored endpoint: never contact it or replay the
      // saved token; clear the session and return to sign-in.
      const cur = get().settings;
      const next: AppSettings = { ...cur, session: undefined };
      set({ settings: next });
      persistSettings(next);
      return false;
    }
    try {
      const res = await api.me();
      enterMain(activeSess, res.user, res.server);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        const s = get().settings;
        const next = { ...s, session: undefined };
        set({ settings: next });
        persistSettings(next);
        get().pushToast("error", translate(next.language, "toast.sessionExpired"));
        return false;
      }
      if (!isHost && e instanceof NetworkError) {
        // Server temporarily unreachable: enter the app and let the WebSocket reconnect.
        const stub: User = {
          id: activeSess.user.id,
          username: activeSess.user.username,
          display_name: activeSess.user.display_name,
          avatar_color: activeSess.user.avatar_color,
          is_owner: false,
          online: true,
          created_at: new Date().toISOString(),
        };
        enterMain(activeSess, stub, null);
        return true;
      }
      return false;
    }
  }

  function teardown() {
    stopClientConnectLoop();
    clearStoppedRetry();
    ws?.stop();
    ws = null;
    client = null;
    clearWsPendingDeliveries();
    hasConnectedOnce = false;
    lastMusicChannelId = null;
    uploadEpoch++;
    typingController.reset();
    clearTypingExpiryTimers();
    clearOwnDmTyping();
    clearDmTypingTimers();
    resetVoiceActivityBaseline();
    lastVoiceMembers = new Set<string>();
    lastVoiceChannel = null;
    clearIceServers();
    stopAtiRuntime();
    atiEndpointUrl = null;
    soundManager.teardown();
    voiceEngine.reset();
    set({ ...initialDataState() });
  }

  const core: Omit<Store, keyof HostActions> = {
    phase: "boot",
    bootError: null,
    appInfo: null,
    isDesktop: false,
    settings: {
      language: "fa",
      audio: { inputId: "", outputId: "" },
      rtc: { ...DEFAULT_RTC },
      mediaQuality: defaultMediaQuality(),
    },
    hostRunning: false,
    hostInfo: null,
    hostBusy: null,
    clientConnect: { status: "connecting", attempt: 0, health: null, endpoint: null, prefill: null },
    toasts: [],
    settingsTab: "general" as const,
    shortcutConflicts: [] as DesktopShortcutConflict[],
    ...initialDataState(),

    // ---------------------------------------------------------------- lifecycle

    async init() {
      set({ phase: "boot", bootError: null });
      try {
        const desktop = tauri.isTauri();
        const appInfo = desktop ? await tauri.getAppInfo() : null;
        const loaded = await tauri.loadSettings();
        const language = loaded.language === "en" ? "en" : "fa";
        let settings: AppSettings = {
          ...loaded,
          language,
          audio: { inputId: "", outputId: "", ...(loaded.audio ?? {}) },
          rtc: { ...DEFAULT_RTC, ...(loaded.rtc ?? {}) },
          mediaQuality: sanitizeMediaQuality(loaded.mediaQuality),
        };
        // Resolve the optional Client Edition prefill (never a hidden default,
        // never auto-contacted). Only used when no saved server exists yet.
        let configuredPrefill: string | null = null;
        if (__SIOW_EDITION__ === "client") {
          stopClientConnectLoop();
          clientEndpoint = null;
          try {
            configuredPrefill = await resolveClientEndpoint();
            logClientDiagnostic(
              configuredPrefill
                ? "launch: optional prefill configured"
                : "launch: no prefill configured; showing onboarding"
            );
          } catch (e) {
            configuredPrefill = null;
            logClientDiagnostic(`launch: prefill resolution failed: ${errText(e)}`);
          }
        }
        // Move pre-release host configurations from the old default port to 8787.
        if (settings.host) {
          const legacyPort = !settings.host.port || settings.host.port === LEGACY_DEFAULT_PORT;
          settings.host = {
            ...settings.host,
            port: legacyPort ? DEFAULT_PORT : settings.host.port,
            bindAddr: settings.host.bindAddr || DEFAULT_BIND_ADDR,
          };
        }
        // Saved endpoints from older builds may still say http:// for a remote
        // server. Upgrade only the scheme on the same host/port (never contact
        // remote plaintext; loopback dev URLs are left untouched). Saved user
        // choices are otherwise preserved exactly, with no redirect to any
        // other server.
        let settingsMigrated = false;
        if (settings.lastClient?.baseUrl) {
          const upgraded = upgradeLegacyStoredEndpoint(settings.lastClient.baseUrl);
          if (upgraded !== settings.lastClient.baseUrl) {
            settings.lastClient = { ...settings.lastClient, baseUrl: upgraded };
            settingsMigrated = true;
          }
        }
        if (settings.session?.baseUrl) {
          const upgraded = upgradeLegacyStoredEndpoint(settings.session.baseUrl);
          if (upgraded !== settings.session.baseUrl) {
            settings.session = { ...settings.session, baseUrl: upgraded };
            settingsMigrated = true;
          }
        }
        // Older builds allowed a remote-facing plaintext host (0.0.0.0 without
        // TLS). The server now enforces HTTPS for non-loopback binds, so keep
        // such existing configurations starting locally (127.0.0.1) until the
        // owner configures certificates; never expose them in plaintext.
        if (
          settings.host?.configured &&
          !settings.host.tlsCert &&
          !settings.host.tlsKey &&
          settings.host.bindAddr &&
          !isLoopbackHostname(settings.host.bindAddr)
        ) {
          settings.host = { ...settings.host, bindAddr: "127.0.0.1" };
          settingsMigrated = true;
        }
        set({ appInfo, isDesktop: desktop, settings });
        registerDesktopListeners();
        registerAtiNetworkListeners();
        syncAtiCapabilitiesImpl();
        syncMotionPreference(settings);
        syncDesktopPrefs(settings);
        syncSoundPrefs(settings);
        void syncDesktopShortcuts(desktopSettings(settings).shortcuts);
        if (desktop) {
          void tauri.desktopSetAutostart(desktopSettings(settings).startWithWindows).catch(() => {});
        }
        if (settingsMigrated) persistSettings(settings);
        document.documentElement.lang = language;
        document.documentElement.dir = language === "fa" ? "rtl" : "ltr";
        voiceEngine.applyAudioSettings().catch(() => {});

        // Client Edition startup precedence:
        //   1. saved user session endpoint (restore sign-in after health probe)
        //   2. last server the user chose (probe + show sign-in for it)
        //   3. optional build/runtime prefill (form prefill only, never contacted)
        //   4. empty onboarding form where the user enters their own server
        // A saved user choice is never rewritten or discarded because of a
        // build-time or runtime prefill.
        if (__SIOW_EDITION__ !== "host") {
          const startup = selectClientStartupEndpoint({
            sessionBaseUrl: settings.session?.mode === "client" ? settings.session.baseUrl : null,
            lastClientBaseUrl: settings.lastClient?.baseUrl,
            configuredEndpoint: configuredPrefill,
          });
          if (startup.kind === "session" || startup.kind === "saved") {
            clientEndpoint = startup.endpoint;
            logClientDiagnostic(
              startup.kind === "session"
                ? "launch: probing saved session endpoint"
                : "launch: probing saved server endpoint"
            );
            beginClientAutoConnect(configuredPrefill);
          } else if (startup.kind === "configured") {
            clientEndpoint = null;
            set({
              phase: "connect",
              clientConnect: {
                status: "onboarding",
                attempt: 0,
                health: null,
                endpoint: null,
                prefill: startup.endpoint,
              },
            });
          } else {
            clientEndpoint = null;
            set({
              phase: "connect",
              clientConnect: {
                status: "onboarding",
                attempt: 0,
                health: null,
                endpoint: null,
                prefill: null,
              },
            });
          }
          return;
        }

        const sess = settings.session;
        // Host sessions are only resumed in Siow Host (`host-edition`).
        if (sess?.mode === "host" && desktop) {
          let st = await tauri.hostStatus().catch(() => null);
          if (st?.running && st.info) {
            set({ hostRunning: true, hostInfo: st.info });
            if (await resumeSession(sess, true)) return;
          } else if (settings.autoStart && settings.host?.configured) {
            try {
              const res = await get().hostStartExisting();
              if (res.signedIn) return;
            } catch {
              // fall through to welcome
            }
          }
          set({ phase: "welcome" });
          return;
        }
        if (sess?.mode === "client") {
          if (await resumeSession(sess, false)) return;
          set({ phase: "connect" });
          return;
        }
        set({ phase: "welcome" });
      } catch (e) {
        if (__SIOW_EDITION__ !== "host") {
          set({
            bootError: errText(e),
            phase: "connect",
            clientConnect: clientConnectState({ status: "onboarding", health: null, endpoint: null }),
          });
          logClientDiagnostic(`launch: init failed: ${errText(e)}`);
        } else {
          set({ bootError: errText(e), phase: "welcome" });
        }
      }
    },

    pushToast(kind, text) {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, text }] }));
      window.setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      }, 5200);
    },

    dismissToast(id) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },

    setLanguage(lang) {
      document.documentElement.lang = lang;
      document.documentElement.dir = lang === "fa" ? "rtl" : "ltr";
      get().updateSettings({ language: lang });
    },

    updateSettings(patch) {
      const next: AppSettings = { ...get().settings, ...patch };
      if (patch.mediaQuality) {
        next.mediaQuality = sanitizeMediaQuality(patch.mediaQuality);
      }
      if (patch.desktop) {
        next.desktop = { ...desktopSettings(get().settings), ...patch.desktop };
      }
      if (patch.sounds) {
        next.sounds = mergeSoundSettings(normalizeSoundSettings(get().settings), patch.sounds);
      }
      set({ settings: next });
      persistSettings(next);
      if (patch.desktop) {
        syncMotionPreference(next);
        syncDesktopPrefs(next);
      }
      if (patch.desktop || patch.sounds) syncSoundPrefs(next);
      if (patch.mediaQuality) {
        void voiceEngine.applyMediaQuality().catch(() => {});
      }
      if (patch.rtc && get().phase === "main") {
        syncAtiCapabilitiesImpl();
        scheduleAtiPublish(true);
      }
    },

    updateSoundSettings(patch) {
      const cur = normalizeSoundSettings(get().settings);
      const next: AppSettings = { ...get().settings, sounds: mergeSoundSettings(cur, patch) };
      set({ settings: next });
      persistSettings(next);
      syncSoundPrefs(next);
    },

    testSound(key) {
      soundManager.preview(key);
    },

    sendTyping(channelId) {
      if (!channelId) return;
      if (get().connection.status !== "online") return;
      typingController.start(channelId);
    },

    stopTyping(channelId) {
      typingController.stop(channelId);
    },

    updateDesktopSettings(patch) {
      const cur = desktopSettings(get().settings);
      const next: AppSettings = { ...get().settings, desktop: { ...cur, ...patch } };
      set({ settings: next });
      persistSettings(next);
      syncMotionPreference(next);
      syncDesktopPrefs(next);
      syncSoundPrefs(next);
    },

    setDnd(dnd) {
      get().updateDesktopSettings({ dnd });
      if (tauri.isTauri()) void tauri.desktopSetDnd(dnd).catch(() => {});
    },

    toggleDnd() {
      get().setDnd(!desktopSettings(get().settings).dnd);
    },

    toggleChannelMute(channelId) {
      const cur = desktopSettings(get().settings);
      const muted = cur.mutedChannels.includes(channelId)
        ? cur.mutedChannels.filter((id) => id !== channelId)
        : [...cur.mutedChannels, channelId];
      get().updateDesktopSettings({ mutedChannels: muted });
    },

    async setStartWithWindows(enabled) {
      if (!tauri.isTauri()) {
        throw new Error("DESKTOP_ONLY");
      }
      const res = await tauri.desktopSetAutostart(enabled);
      get().updateDesktopSettings({ startWithWindows: Boolean(res?.enabled) });
    },

    async saveShortcuts(shortcuts) {
      const report = await syncDesktopShortcuts(shortcuts);
      if (report.conflicts.length === 0) {
        get().updateDesktopSettings({ shortcuts });
      }
      return report;
    },

    async desktopRefreshState() {
      if (!tauri.isTauri()) return;
      try {
        const st = await tauri.desktopGetState();
        if (!st) return;
        const cur = desktopSettings(get().settings);
        const next: AppSettings = {
          ...get().settings,
          desktop: {
            ...cur,
            dnd: st.dnd,
            minimizeToTray: st.minimize_to_tray,
            closeToTray: st.close_to_tray,
            notificationsEnabled: st.notifications_enabled,
            notificationPreviews: st.notification_previews,
            startWithWindows: st.autostart,
          },
        };
        set({ settings: next, shortcutConflicts: st.shortcuts?.conflicts ?? get().shortcutConflicts });
        persistSettings(next);
        syncSoundPrefs(next);
      } catch {
        // best-effort
      }
    },

    goWelcome() {
      set({ phase: "welcome" });
    },
    goHostSetup() {
      set({ phase: "hostSetup" });
    },
    goConnect() {
      set({ phase: "connect" });
    },

    // -------------------------------------------------------------- client mode

    async testServer(address) {
      const baseUrl = normalizeServerUrl(address);
      const health = await ApiClient.health(baseUrl);
      return { baseUrl, health };
    },

    async clientLogin(address, username, password) {
      const baseUrl = normalizeServerUrl(address);
      const api = new ApiClient(baseUrl, null);
      const res = await api.login(username.trim(), password);
      const sess: StoredSession = {
        baseUrl,
        token: res.token,
        user: brief(res.user),
        serverName: res.server.name,
        mode: "client",
      };
      const prevSettings = get().settings;
      const next: AppSettings = {
        ...prevSettings,
        session: sess,
        lastClient: {
          baseUrl,
          serverName: res.server.name,
          userName: res.user.username,
          displayName: res.user.display_name,
        },
        hostOnboarded: prevSettings.host ? prevSettings.hostOnboarded : false,
      };
      clientEndpoint = baseUrl;
      // If this desktop previously hosted on the same address, don't mix modes.
      set({ settings: next });
      persistSettings(next);
      enterMain(sess, res.user, res.server);
    },

    async clientRegister(address, invite, username, displayName, password) {
      const baseUrl = normalizeServerUrl(address);
      const parsedInvite = parseInviteInput(invite, baseUrl);
      if (!parsedInvite.ok) throw new InviteInputError(parsedInvite.reason);
      const api = new ApiClient(baseUrl, null);
      const res = await api.register(parsedInvite.code, username.trim(), displayName.trim(), password);
      const sess: StoredSession = {
        baseUrl,
        token: res.token,
        user: brief(res.user),
        serverName: res.server.name,
        mode: "client",
      };
      const next: AppSettings = {
        ...get().settings,
        session: sess,
        lastClient: {
          baseUrl,
          serverName: res.server.name,
          userName: res.user.username,
          displayName: res.user.display_name,
        },
      };
      clientEndpoint = baseUrl;
      set({ settings: next });
      persistSettings(next);
      enterMain(sess, res.user, res.server);
    },

    /** Client Edition: probe a user-entered server, persist it and prepare sign-in. */
    async clientUseServer(address) {
      if (__SIOW_EDITION__ === "host") throw new Error("CLIENT_ONLY");
      const baseUrl = normalizeServerUrl(address);
      const health = await ApiClient.health(baseUrl);
      const cur = get().settings;
      const sameSaved =
        normalizeStoredClientEndpoint(cur.lastClient?.baseUrl) === baseUrl ? cur.lastClient : undefined;
      const sessionMatches =
        cur.session?.mode !== "client" || normalizeStoredClientEndpoint(cur.session.baseUrl) === baseUrl;
      const next: AppSettings = {
        ...cur,
        ...(sessionMatches ? {} : { session: undefined }),
        lastClient: {
          baseUrl,
          serverName: health.name,
          userName: sameSaved?.userName ?? "",
          displayName: sameSaved?.displayName ?? "",
        },
      };
      stopClientConnectLoop();
      clientEndpoint = baseUrl;
      set({
        settings: next,
        clientConnect: clientConnectState({ status: "ready", health, endpoint: baseUrl }),
      });
      persistSettings(next);
      return { baseUrl, health };
    },

    /** Client Edition: clear the current server choice and return to onboarding. */
    async clientChangeServer() {
      if (__SIOW_EDITION__ !== "client") return;
      const cur = get().settings;
      const previous =
        normalizeStoredClientEndpoint(cur.session?.baseUrl) ??
        normalizeStoredClientEndpoint(cur.lastClient?.baseUrl) ??
        normalizeStoredClientEndpoint(clientEndpoint) ??
        get().clientConnect.prefill;
      if (get().phase === "main") {
        const api = client;
        if (api && api.token) {
          try {
            await api.logout();
          } catch {
            // best-effort; local state is cleared regardless
          }
        }
        teardown();
      }
      stopClientConnectLoop();
      const latest = get().settings;
      const next: AppSettings = { ...latest, session: undefined, lastClient: undefined };
      clientEndpoint = null;
      set({
        settings: next,
        phase: "connect",
        settingsModalOpen: false,
        hostModalOpen: false,
        clientConnect: {
          status: "onboarding",
          attempt: 0,
          health: null,
          endpoint: null,
          prefill: previous ?? null,
        },
      });
      persistSettings(next);
    },

    /** Client Edition: manual "Retry" from the connection error state. */
    retryClientConnect() {
      if (__SIOW_EDITION__ !== "client") return;
      if (get().phase !== "connect") return;
      if (!clientEndpoint) {
        set({ clientConnect: clientConnectState({ status: "onboarding", health: null, endpoint: null }) });
        return;
      }
      beginClientAutoConnect();
    },

    async signOut() {
      const st = get();
      // (host mode is handled below, Siow Host only)
      if (__SIOW_EDITION__ === "host" && st.session?.mode === "host") {
        await get().hostStopAndLeave();
        return;
      }
      const api = client;
      if (api && api.token) {
        try {
          await api.logout();
        } catch {
          // best-effort; local session is cleared regardless
        }
      }
      const cur = st.settings;
      const next: AppSettings = { ...cur, session: undefined };
      const health = get().clientConnect.health;
      teardown();
      if (__SIOW_EDITION__ !== "host") {
        stopClientConnectLoop();
        const savedEndpoint =
          normalizeStoredClientEndpoint(next.lastClient?.baseUrl) ??
          normalizeStoredClientEndpoint(clientEndpoint);
        clientEndpoint = savedEndpoint;
        if (savedEndpoint) {
          set({
            settings: next,
            phase: "connect",
            clientConnect: clientConnectState({
              status: "ready",
              health: st.clientConnect.endpoint === savedEndpoint ? health : null,
              endpoint: savedEndpoint,
            }),
          });
        } else {
          set({
            settings: next,
            phase: "connect",
            clientConnect: clientConnectState({ status: "onboarding", health: null, endpoint: null }),
          });
        }
        persistSettings(next);
      } else {
        set({ settings: next, phase: "connect" });
        persistSettings(next);
      }
    },

    // ------------------------------------------------------------------ messages

    selectChannel(channelId) {
      const st = get();
      // Switching channels clears our own typing lease immediately and drops
      // any stale ephemeral indicator for the channel we are leaving.
      if (st.view === "dm" && st.activeDmId) void get().markDmRead(st.activeDmId);
      if (st.view === "dm") stopDmTypingInternal();
      typingController.stop();
      const typing = { ...st.typing };
      const leavingId = st.activeChannelId && st.activeChannelId !== channelId ? st.activeChannelId : null;
      if (leavingId) {
        delete typing[leavingId];
        const timer = typingExpiryTimers.get(leavingId);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          typingExpiryTimers.delete(leavingId);
        }
      }
      set({
        view: "server",
        activeDmId: null,
        addFriendOpen: false,
        activeChannelId: channelId,
        unread: { ...st.unread, [channelId]: 0 },
        typing,
      });
      // Flush the read marker for a channel we were viewing before the chat
      // view's debounce fired, so leaving quickly never leaves stale unread.
      const leaving = leavingId ? st.channels.find((c) => c.id === leavingId) : null;
      if (leaving?.kind === "text") {
        void get().markChannelRead(leaving.id);
      }
      const ch = st.channels.find((c) => c.id === channelId);
      if (ch?.kind === "text") {
        if (!st.loadedChannels[channelId] && !st.loadingChannels[channelId]) {
          void get().loadMessages(channelId);
        }
        void get().markChannelRead(channelId);
      } else if (ch?.kind === "voice") {
        // Selecting a voice channel joins it immediately (Discord-like): no
        // intermediate confirmation screen or extra Join button. Permission and
        // online state are checked first, and the engine performs the actual
        // microphone consent prompt only when the user is allowed to connect.
        const canJoin = canViewChannel(st.me, ch) && channelCan(st.me, ch, "join_voice");
        if (canJoin && get().connection.status === "online") {
          void voiceEngine.join(ch.id);
        }
      }
    },

    reconnectNow() {
      ws?.reconnectNow();
    },

    getAtiDiagnostics() {
      const snap = transportSnapshot();
      atiLatestSnapshot = snap;
      return snap;
    },

    async runConnectionPathTests(): Promise<ConnectionPathTestResult> {
      const st = get();
      const api = client;
      const result: ConnectionPathTestResult = {
        at: Date.now(),
        https: { attempted: false, ok: false, latencyMs: null, detail: null },
        wss: { attempted: false, ok: false, rttMs: null, detail: null },
        ice: {
          status: "unsupported",
          elapsedMs: 0,
          udp: { host: 0, srflx: 0, prflx: 0, relay: 0 },
          tcp: { host: 0, srflx: 0, prflx: 0, relay: 0 },
          error: null,
        },
      };
      if (api && st.phase === "main") {
        result.https.attempted = true;
        try {
          const res = await api.transportProbe();
          result.https.ok = true;
          result.https.latencyMs = res.latencyMs;
        } catch (e) {
          result.https.ok = false;
          result.https.detail = e instanceof Error ? e.message : "request failed";
        }
      } else {
        result.https.detail = "not connected";
      }
      if (ws?.isOpen()) {
        result.wss.attempted = true;
        try {
          const rtt = await ws.probeNow(4000);
          if (rtt === null) {
            result.wss.ok = false;
            result.wss.detail = "no pong";
          } else {
            result.wss.ok = true;
            result.wss.rttMs = rtt;
            recordWsObservation({ ok: true, rttMs: rtt, detail: "diagnostic ping" });
          }
        } catch (e) {
          result.wss.ok = false;
          result.wss.detail = e instanceof Error ? e.message : "probe failed";
        }
      } else {
        result.wss.detail = "socket not open";
      }
      const configured = buildIceServers(st.settings).iceServers;
      const iceServers = cloudIceServers.length > 0 ? [...cloudIceServers, ...configured] : configured;
      try {
        result.ice = await probeLocalMediaPaths(iceServers, 4000);
      } catch (e) {
        result.ice.error = e instanceof Error ? e.message : "probe failed";
        result.ice.status = "failed";
      }
      result.at = Date.now();
      const iceSummary =
        result.ice.status === "unsupported"
          ? "unsupported"
          : `udp host=${result.ice.udp.host} srflx=${result.ice.udp.srflx} relay=${result.ice.udp.relay}; tcp host=${result.ice.tcp.host} srflx=${result.ice.tcp.srflx} relay=${result.ice.tcp.relay}`;
      const parts = [
        `HTTPS ${result.https.ok ? `ok ${result.https.latencyMs}ms` : result.https.attempted ? "failed" : "not attempted"}`,
        `WSS ${result.wss.ok ? `ok ${result.wss.rttMs}ms` : result.wss.attempted ? "failed" : "not attempted"}`,
        `ICE ${result.ice.status} (${result.ice.elapsedMs}ms) ${iceSummary}`,
      ];
      recordConnectionEvent({
        severity:
          result.https.ok || result.wss.ok || result.ice.status === "complete" ? "success" : "warn",
        category: "diagnostic",
        code: "diag.paths",
        message: parts.join(" · "),
        detail: result.ice.error ?? undefined,
      });
      scheduleAtiPublish();
      return result;
    },

    // ------------------------------------------------------------ friends & DMs

    openFriends() {
      const st = get();
      if (st.view === "dm" && st.activeDmId) void get().markDmRead(st.activeDmId);
      if (st.view === "dm") stopDmTypingInternal();
      set({ view: "friends", activeDmId: null, friendsError: null, addFriendOpen: false });
      void get().refreshFriends().catch(() => {});
    },

    openAddFriend() {
      const st = get();
      if (st.view === "dm" && st.activeDmId) void get().markDmRead(st.activeDmId);
      if (st.view === "dm") stopDmTypingInternal();
      set({ view: "friends", activeDmId: null, addFriendOpen: true, friendsError: null });
      void get().refreshFriends().catch(() => {});
    },

    closeAddFriend() {
      if (get().addFriendOpen) set({ addFriendOpen: false });
    },

    async refreshFriends() {
      const api = client;
      if (!api) return;
      set({ friendsLoading: true, friendsError: null });
      try {
        const snapshot = await api.friends();
        if (client !== api) return;
        set({ friends: snapshot, friendsLoading: false, friendsError: null });
      } catch (e) {
        handleAuthApiError(e);
        if (client === api) {
          const lang = get().settings.language;
          const message = translate(lang, socialErrorKey(errText(e)));
          set({ friendsLoading: false, friendsError: message });
        }
        throw e;
      }
    },

    async lookupUser(username) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        return await api.lookupUser(username);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async sendFriendRequest(username) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.sendFriendRequest(username);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async acceptFriendRequest(id) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.acceptFriendRequest(id);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async declineFriendRequest(id) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.declineFriendRequest(id);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async cancelFriendRequest(id) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.cancelFriendRequest(id);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async removeFriend(userId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.removeFriend(userId);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async blockUser(userId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.blockUser(userId);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async unblockUser(userId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const snapshot = await api.unblockUser(userId);
        set({ friends: snapshot, friendsError: null });
      } catch (e) {
        toastSocialError(e);
        throw e;
      }
    },

    async openDmWithUser(userId) {
      const api = client;
      if (!api) return null;
      try {
        const conv = await api.openDm(userId);
        updateDmConversation(conv, true);
        get().selectDm(conv.id);
        return conv.id;
      } catch (e) {
        toastSocialError(e);
        return null;
      }
    },

    selectDm(conversationId) {
      const st = get();
      if (!conversationId) return;
      if (st.view === "dm" && st.activeDmId && st.activeDmId !== conversationId) {
        stopDmTypingInternal(st.activeDmId);
        void get().markDmRead(st.activeDmId);
      }
      if (st.view !== "dm") stopDmTypingInternal();
      const dmConversations = st.dmConversations.map((c) =>
        c.id === conversationId ? { ...c, unread: 0 } : c
      );
      set({
        view: "dm",
        activeDmId: conversationId,
        addFriendOpen: false,
        dmConversations,
      });
      if (!st.dmLoaded[conversationId] && !st.dmLoading[conversationId]) {
        void get().loadDmMessages(conversationId);
      }
      void get().markDmRead(conversationId);
    },

    async loadDmMessages(conversationId) {
      const api = client;
      if (!api) return;
      if (get().dmLoading[conversationId]) return;
      const wasLoaded = Boolean(get().dmLoaded[conversationId]);
      set({ dmLoading: { ...get().dmLoading, [conversationId]: true } });
      try {
        const fetched = await api.dmMessages(conversationId, { limit: 50 });
        if (client !== api) return;
        const cur = get();
        const existing = cur.dmMessages[conversationId] ?? [];
        const merged = mergeDmFetched(existing, fetched);
        set({
          dmMessages: { ...cur.dmMessages, [conversationId]: merged },
          dmLoaded: { ...cur.dmLoaded, [conversationId]: true },
          dmHasMore: {
            ...cur.dmHasMore,
            [conversationId]: wasLoaded ? Boolean(cur.dmHasMore[conversationId]) : fetched.length === 50,
          },
        });
        if (cur.view === "dm" && cur.activeDmId === conversationId) {
          void get().markDmRead(conversationId);
        }
      } catch (e) {
        if (!handleAuthApiError(e)) {
          get().pushToast("error", translate(get().settings.language, "dm.loadFailed"));
        }
      } finally {
        set({ dmLoading: { ...get().dmLoading, [conversationId]: false } });
      }
    },

    async loadOlderDm(conversationId) {
      const api = client;
      if (!api || get().dmLoadingOlder) return;
      const list = get().dmMessages[conversationId] ?? [];
      const oldest = list.find((m) => isServerId(m.id));
      if (!oldest) return;
      set({ dmLoadingOlder: true });
      try {
        const fetched = await api.dmMessages(conversationId, { beforeId: oldest.id, limit: 50 });
        if (client !== api) return;
        const cur = get();
        const existing = cur.dmMessages[conversationId] ?? [];
        const ids = new Set(existing.filter((m) => isServerId(m.id)).map((m) => m.id));
        const add = fetched.filter((m) => !ids.has(m.id)).map((m) => ({ ...m }));
        set({
          dmMessages: { ...cur.dmMessages, [conversationId]: sortDm([...add, ...existing]) },
          dmHasMore: { ...cur.dmHasMore, [conversationId]: fetched.length === 50 },
        });
      } catch (e) {
        toastSocialError(e);
      } finally {
        set({ dmLoadingOlder: false });
      }
    },

    sendDmMessage(conversationId, content, attachments) {
      const st = get();
      const me = st.me;
      if (!me) return;
      const conv = st.dmConversations.find((c) => c.id === conversationId);
      if (!conv) return;
      stopDmTypingInternal(conversationId);
      if (!conv.can_send) {
        const lang = st.settings.language;
        st.pushToast("error", translate(lang, "dm.cannotSend"));
        return;
      }
      const text = normalizeEmojiTextForSend(content.trim(), st.emojis);
      if (!text && attachments.length === 0) return;
      const client_id = uid();
      const id = TEMP_ID_BASE + ++tempCounter;
      const msg: DmUiMessage = {
        id,
        conversation_id: conversationId,
        user: brief(me),
        content: text,
        client_id,
        created_at: new Date().toISOString(),
        attachments,
        status: "pending",
      };
      const list = st.dmMessages[conversationId] ?? [];
      set({ dmMessages: { ...st.dmMessages, [conversationId]: sortDm([...list, msg]) } });
      dispatchDmMessage(msg);
    },

    retryDmMessage(clientId) {
      const found = findDmMessage(clientId);
      if (!found || isServerId(found.msg.id)) return;
      dmSentPending.delete(clientId);
      clearDmAckTimer(clientId);
      patchDmMessage(clientId, { status: "pending", error: undefined });
      const updated = findDmMessage(clientId)?.msg;
      if (updated) dispatchDmMessage(updated);
    },

    async markDmRead(conversationId, messageId) {
      const api = client;
      if (!api || !conversationId) return;
      try {
        const conv = await api.markDmRead(conversationId, messageId ?? null);
        if (client !== api) return;
        updateDmConversation(conv);
      } catch (e) {
        handleAuthApiError(e);
      }
    },

    sendDmTyping(conversationId) {
      if (!conversationId) return;
      const st = get();
      if (st.connection.status !== "online") return;
      const conv = st.dmConversations.find((c) => c.id === conversationId);
      if (!conv || !conv.can_send) return;
      const now = Date.now();
      const last = dmTypingLastSent.get(conversationId) ?? 0;
      if (dmTypingSent.has(conversationId) && now - last < DM_TYPING_REFRESH_MS) return;
      dmTypingLastSent.set(conversationId, now);
      if (sendWs({ type: "dm.typing.start", conversation_id: conversationId })) {
        dmTypingSent.add(conversationId);
      }
    },

    stopDmTyping(conversationId) {
      stopDmTypingInternal(conversationId);
    },

    async loadMessages(channelId) {
      const st = get();
      if (!client) return;
      if (st.loadingChannels[channelId]) return;
      const wasLoaded = Boolean(st.loadedChannels[channelId]);
      set({ loadingChannels: { ...get().loadingChannels, [channelId]: true } });
      try {
        const fetched = await client.messages(channelId, { limit: PAGE_SIZE });
        const cur = get();
        const existing = cur.messages[channelId] ?? [];
        const merged = mergeFetched(existing, fetched);
        set({
          messages: { ...cur.messages, [channelId]: merged },
          loadedChannels: { ...cur.loadedChannels, [channelId]: true },
          hasMore: { ...cur.hasMore, [channelId]: wasLoaded ? Boolean(cur.hasMore[channelId]) : fetched.length === PAGE_SIZE },
          unread: { ...cur.unread, [channelId]: cur.activeChannelId === channelId ? 0 : (cur.unread[channelId] ?? 0) },
        });
      } catch (e) {
        if (!handleAuthApiError(e) && !(e instanceof NetworkError)) {
          get().pushToast("error", translate(get().settings.language, "chat.loadFailed"));
        }
      } finally {
        set({ loadingChannels: { ...get().loadingChannels, [channelId]: false } });
      }
    },

    async loadOlder(channelId) {
      if (!client || get().loadingOlder) return;
      const list = get().messages[channelId] ?? [];
      const oldest = list.find((m) => isServerId(m.id));
      if (!oldest) return;
      set({ loadingOlder: true });
      try {
        const fetched = await client.messages(channelId, { beforeId: oldest.id, limit: PAGE_SIZE });
        const cur = get();
        const existing = cur.messages[channelId] ?? [];
        const ids = new Set(existing.filter((m) => isServerId(m.id)).map((m) => m.id));
        const add = fetched.filter((m) => !ids.has(m.id));
        set({
          messages: { ...cur.messages, [channelId]: sortMessages([...add, ...existing]) },
          hasMore: { ...cur.hasMore, [channelId]: fetched.length === PAGE_SIZE },
        });
      } catch (e) {
        handleAuthApiError(e);
      } finally {
        set({ loadingOlder: false });
      }
    },

    sendMessage(channelId, content, attachments, replyToId) {
      const me = get().me;
      if (!me) return;
      // Sending ends the typing lease immediately.
      typingController.stop(channelId);
      // Shortcode tokens become stable `<ce:id>` references before sending;
      // unknown/disabled shortcodes remain literal text.
      const text = normalizeEmojiTextForSend(content.trim(), get().emojis);
      if (!text && attachments.length === 0) return;
      const client_id = uid();
      const id = TEMP_ID_BASE + ++tempCounter;
      let reply_preview: Message["reply_preview"] = null;
      if (replyToId) {
        const target = (get().messages[channelId] ?? []).find((m) => isServerId(m.id) && m.id === replyToId);
        if (target) {
          reply_preview = {
            id: target.id,
            channel_id: target.channel_id,
            user: brief(target.user),
            content: target.deleted_at ? "" : target.content,
            deleted: Boolean(target.deleted_at),
            attachments: target.deleted_at ? [] : target.attachments,
          };
        }
      }
      const msg: UiMessage = {
        id,
        channel_id: channelId,
        user: brief(me),
        content: text,
        client_id,
        created_at: new Date().toISOString(),
        attachments,
        status: "pending",
        reply_to_id: replyToId ?? null,
        reply_preview,
      };
      const list = get().messages[channelId] ?? [];
      set({ messages: { ...get().messages, [channelId]: sortMessages([...list, msg]) } });
      dispatchChannelMessage(msg);
    },

    retryMessage(clientId) {
      const found = findMessage(clientId);
      if (!found || isServerId(found.msg.id)) return;
      const ch = found.channelId;
      sentPending.delete(clientId);
      clearMessageAckTimer(clientId);
      channelOutbox.remove(clientId);
      channelHttpAttempts.delete(clientId);
      updateMessage(clientId, { status: "pending", error: undefined });
      const updated = findMessage(clientId)?.msg;
      if (updated) {
        // Manual retry takes precedence: release this message's reservation and
        // timer so the FIFO can advance. Never cancel another in-flight
        // message's retry timer: that would leave its reservation without an
        // owner and wedge the channel.
        if (channelHttpInFlight.get(ch) === clientId) {
          clearChannelSendState(ch, clientId);
        } else if (!channelHttpInFlight.has(ch)) {
          clearChannelRetryTimer(ch);
        }
        dispatchChannelMessage(updated);
      }
    },

    async editMessage(id, content) {
      const api = client;
      if (!api) return false;
      try {
        const msg = await api.editMessage(id, normalizeEmojiTextForSend(content, get().emojis));
        replaceMessage(msg);
        return true;
      } catch (e) {
        if (!handleAuthApiError(e)) get().pushToast("error", errText(e));
        return false;
      }
    },

    async deleteMessage(id) {
      const api = client;
      if (!api) return false;
      try {
        const res = await api.deleteMessage(id);
        if (res.ok) {
          for (const [channelId, list] of Object.entries(get().messages)) {
            const target = list.find((m) => isServerId(m.id) && m.id === id);
            if (target) {
              patchMessageById(channelId, id, {
                content: "",
                attachments: [],
                reactions: [],
                deleted_at: new Date().toISOString(),
                deleted_by: get().me?.id ?? null,
              });
              const pins = get().pins[channelId];
              if (pins) set({ pins: { ...get().pins, [channelId]: pins.filter((p) => p.id !== id) } });
              break;
            }
          }
        }
        return Boolean(res.ok);
      } catch (e) {
        if (!handleAuthApiError(e)) get().pushToast("error", errText(e));
        return false;
      }
    },

    async toggleReaction(id, emoji) {
      const api = client;
      if (!api) return;
      try {
        const res = await api.toggleReaction(id, emoji);
        for (const [channelId, list] of Object.entries(get().messages)) {
          if (list.some((m) => isServerId(m.id) && m.id === id)) {
            patchMessageById(channelId, id, { reactions: res.reactions ?? [] });
            break;
          }
        }
      } catch (e) {
        if (!handleAuthApiError(e)) get().pushToast("error", errText(e));
      }
    },

    async setPinned(id, pinned) {
      const api = client;
      if (!api) return false;
      try {
        const msg = await api.setPin(id, pinned);
        replaceMessage(msg);
        const pins = get().pins[msg.channel_id];
        if (pins) {
          if (msg.pinned_at) {
            const without = pins.filter((p) => p.id !== msg.id);
            set({ pins: { ...get().pins, [msg.channel_id]: [msg, ...without] } });
          } else {
            set({ pins: { ...get().pins, [msg.channel_id]: pins.filter((p) => p.id !== msg.id) } });
          }
        }
        return true;
      } catch (e) {
        if (!handleAuthApiError(e)) get().pushToast("error", errText(e));
        return false;
      }
    },

    async loadPins(channelId) {
      const api = client;
      if (!api) return;
      try {
        const list = await api.pinnedMessages(channelId);
        set({ pins: { ...get().pins, [channelId]: list } });
      } catch (e) {
        if (!handleAuthApiError(e)) {
          get().pushToast("error", errText(e));
          throw e;
        }
      }
    },

    async loadAround(channelId, messageId) {
      const api = client;
      if (!api) return;
      set({ loadingChannels: { ...get().loadingChannels, [channelId]: true } });
      try {
        const fetched = await api.messages(channelId, { aroundId: messageId, limit: PAGE_SIZE });
        const cur = get();
        const existing = cur.messages[channelId] ?? [];
        const fetchedIds = new Set(fetched.map((m) => m.id));
        const localPending = existing.filter((m) => !isServerId(m.id));
        const kept = existing.filter((m) => isServerId(m.id) && !fetchedIds.has(m.id));
        const merged = sortMessages([...kept, ...fetched.map((m) => ({ ...m })), ...localPending]);
        set({
          messages: { ...get().messages, [channelId]: merged },
          loadedChannels: { ...get().loadedChannels, [channelId]: true },
          hasMore: { ...get().hasMore, [channelId]: true },
        });
      } catch (e) {
        if (!handleAuthApiError(e)) get().pushToast("error", errText(e));
      } finally {
        set({ loadingChannels: { ...get().loadingChannels, [channelId]: false } });
      }
    },

    async jumpToMessage(channelId, messageId) {
      const st = get();
      const ch = st.channels.find((c) => c.id === channelId);
      if (!ch) {
        get().pushToast("error", translate(st.settings.language, "search.channelUnavailable"));
        return;
      }
      if (st.activeChannelId !== channelId) {
        set({ activeChannelId: channelId });
        await get().loadAround(channelId, messageId);
      } else if (!(st.messages[channelId] ?? []).some((m) => isServerId(m.id) && m.id === messageId)) {
        await get().loadAround(channelId, messageId);
      }
      set({ jumpTarget: { channelId, messageId, nonce: Date.now() } });
    },

    clearJumpTarget() {
      set({ jumpTarget: null });
    },

    async markChannelRead(channelId, messageId) {
      const api = client;
      if (!api) return;
      const key = `${channelId}:${messageId ?? "latest"}`;
      try {
        const u = await api.markRead(channelId, messageId ?? null);
        if (key === lastReadSentKey) lastReadSentKey = "";
        mergeUnreadUpdate(u);
      } catch (e) {
        if (key === lastReadSentKey) lastReadSentKey = "";
        handleAuthApiError(e);
      }
    },

    async refreshUnread() {
      const api = client;
      if (!api) return;
      try {
        const list = await api.unread();
        const info: Record<string, UnreadInfo> = {};
        const counts: Record<string, number> = {};
        for (const u of list) {
          info[u.channel_id] = u;
          counts[u.channel_id] = u.unread;
        }
        // Channels not present in the response have no unread messages.
        for (const ch of get().channels) {
          if (counts[ch.id] === undefined) counts[ch.id] = 0;
        }
        set({ unreadInfo: info, unread: counts });
      } catch (e) {
        handleAuthApiError(e);
      }
    },

    async refreshInbox() {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const inbox = await api.inbox();
        set({ inbox });
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async searchMessages(params) {
      const api = client;
      if (!api) return [];
      try {
        return await api.search(params);
      } catch (e) {
        if (!handleAuthApiError(e)) throw e;
        return [];
      }
    },

    // ------------------------------------------------------------- admin actions

    async refreshUsers() {
      const api = client;
      if (!api) return;
      try {
        const users = await api.users();
        const server = get().server;
        set({ users, server: server ? { ...server, user_count: users.filter((u) => !u.banned && !u.kicked).length } : server });
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async createRole(input) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const role = await api.createRole(input);
        try {
          set({ roles: await api.roles() });
        } catch {
          // roles.update over WS will follow
        }
        return role;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async updateRole(id, input) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const role = await api.updateRole(id, input);
        try {
          set({ roles: await api.roles() });
        } catch {
          // roles.update over WS will follow
        }
        return role;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async deleteRole(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.deleteRole(id);
        try {
          set({ roles: await api.roles() });
        } catch {
          // roles.update over WS will follow
        }
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async setUserRole(userId, roleId) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const updated = await api.setUserRole(userId, roleId);
        set({ users: get().users.map((u) => (u.id === updated.id ? { ...u, ...updated } : u)) });
        return updated;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async kickUser(userId, reason) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.kickUser(userId, reason);
        await get().refreshUsers().catch(() => {});
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async banUser(userId, reason) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.banUser(userId, reason);
        await get().refreshUsers().catch(() => {});
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async unbanUser(userId) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.unbanUser(userId);
        await get().refreshUsers().catch(() => {});
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async loadModeration(limit) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.moderation(limit ?? 100);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async loadSessions() {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.sessions();
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async revokeSession(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.revokeSession(id);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async loadStorage() {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.storage();
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async deleteStorageFile(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.deleteStorageFile(id);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async cleanupOrphans() {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.cleanupOrphans();
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async loadInvites(all) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.invites(all ?? true);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async createInvite(opts) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.createInvite(opts ?? {});
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async revokeInvite(code) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.revokeInvite(code);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async createChannel(name, kind, topic) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const ch = await api.createChannel(name, kind, topic);
        const cur = get().channels;
        if (!cur.some((c) => c.id === ch.id)) set({ channels: [...cur, ch] });
        return ch;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async updateChannel(id, patch) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const ch = await api.updateChannel(id, patch);
        set({ channels: get().channels.map((c) => (c.id === id ? { ...c, ...ch } : c)) });
        return ch;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async deleteChannel(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        await api.deleteChannel(id);
        const st = get();
        const channels = st.channels.filter((c) => c.id !== id);
        let active = st.activeChannelId === id ? null : st.activeChannelId;
        if (!active || !channels.some((c) => c.id === active)) {
          active = channels.find((c) => c.kind === "text")?.id ?? channels[0]?.id ?? null;
        }
        set({ channels, activeChannelId: active });
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async loadChannelPermissions(channelId) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.channelPermissions(channelId);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async setChannelPermissions(channelId, entries) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        const matrix = await api.setChannelPermissions(channelId, entries);
        set({ channels: get().channels.map((c) => (c.id === channelId ? { ...c, ...matrix.channel } : c)) });
        return matrix;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    // ------------------------------------------------------------------- uploads

    startUploads(channelId, files) {
      const st = get();
      const lang = st.settings.language;
      if (!client) return;
      const max = st.server?.max_upload_bytes ?? 100 * 1024 * 1024;
      const t = (k: string, vars?: Record<string, string | number>) => translate(lang, k, vars);
      const doneCount = st.pendingAttachments[channelId]?.length ?? 0;
      const activeCount = (st.uploads[channelId] ?? []).filter((u) => u.status === "uploading").length;
      const room = Math.max(0, 10 - doneCount - activeCount);
      let accepted = files;
      if (files.length > room) {
        st.pushToast("error", t("chat.tooMany"));
        accepted = files.slice(0, room);
      }
      const maxFmt = formatSizeForToast(max, lang);
      const startEpoch = uploadEpoch;
      for (const file of accepted) {
        const isGif =
          file.type.toLowerCase() === "image/gif" || file.name.toLowerCase().endsWith(".gif");
        if (!isGif && file.size > max) {
          st.pushToast("error", t("chat.tooLarge", { name: file.name, size: maxFmt }));
          continue;
        }
        const id = uid();
        const task: UploadTask = { id, name: file.name, size: file.size, loaded: 0, status: "uploading" };
        set((s) => ({ uploads: { ...s.uploads, [channelId]: [...(s.uploads[channelId] ?? []), task] } }));
        const api = client;
        api
          .upload(file, (loaded) => {
            set((s) => ({
              uploads: {
                ...s.uploads,
                [channelId]: (s.uploads[channelId] ?? []).map((u) => (u.id === id ? { ...u, loaded } : u)),
              },
            }));
          })
          .then((att) => {
            set((s) => ({
              uploads: { ...s.uploads, [channelId]: (s.uploads[channelId] ?? []).filter((u) => u.id !== id) },
              pendingAttachments:
                uploadEpoch !== startEpoch
                  ? s.pendingAttachments
                  : {
                      ...s.pendingAttachments,
                      [channelId]: [...(s.pendingAttachments[channelId] ?? []), att].slice(0, 10),
                    },
            }));
          })
          .catch((e) => {
            const msg =
              e instanceof ApiError && e.status === 413 && !isGif
                ? t("chat.tooLarge", { name: file.name, size: maxFmt })
                : errText(e);
            set((s) => ({
              uploads: {
                ...s.uploads,
                [channelId]: (s.uploads[channelId] ?? []).map((u) =>
                  u.id === id ? { ...u, status: "error", error: msg } : u
                ),
              },
            }));
            handleAuthApiError(e);
          });
      }
    },

    removePendingAttachment(channelId, attachmentId) {
      set((s) => ({
        pendingAttachments: {
          ...s.pendingAttachments,
          [channelId]: (s.pendingAttachments[channelId] ?? []).filter((a) => a.id !== attachmentId),
        },
      }));
    },

    clearPendingAttachments(channelId) {
      uploadEpoch++;
      set((s) => ({ pendingAttachments: { ...s.pendingAttachments, [channelId]: [] } }));
    },

    dismissUpload(channelId, uploadId) {
      set((s) => ({ uploads: { ...s.uploads, [channelId]: (s.uploads[channelId] ?? []).filter((u) => u.id !== uploadId) } }));
    },

    // --------------------------------------------- custom emoji library & GIFs

    async refreshEmojis() {
      const api = client;
      if (!api) return;
      try {
        const list = await api.listEmojis();
        set({ emojis: list, emojisReady: true });
      } catch (e) {
        handleAuthApiError(e);
      }
    },

    async uploadEmoji(file, name, shortcode) {
      const api = client;
      if (!api) throw new Error("not connected");
      // Accidental duplicate submissions (double click / retry while the first
      // request is still in flight) share the same request instead of spending
      // another upload slot or creating a duplicate toast.
      const key = `${name}\u0000${shortcode}\u0000${file.name}\u0000${file.size}\u0000${file.lastModified}`;
      return dedupeInFlight(inFlightEmojiUploads, key, async () => {
        try {
          const emoji = await api.uploadEmoji(file, name, shortcode);
          const cur = get().emojis;
          const exists = cur.some((e) => e.id === emoji.id);
          set({ emojis: exists ? cur.map((e) => (e.id === emoji.id ? emoji : e)) : [...cur, emoji] });
          return emoji;
        } catch (e) {
          handleAuthApiError(e);
          throw e;
        }
      });
    },

    async updateEmoji(id, patch) {
      const api = client;
      if (!api) throw new Error("not connected");
      const key = `${id}\u0000${patch.name ?? ""}\u0000${patch.shortcode ?? ""}\u0000${
        patch.enabled === undefined ? "" : patch.enabled ? "1" : "0"
      }`;
      return dedupeInFlight(inFlightEmojiUpdates, key, async () => {
        try {
          const emoji = await api.updateEmoji(id, patch);
          const cur = get().emojis;
          set({ emojis: cur.some((e) => e.id === emoji.id) ? cur.map((e) => (e.id === emoji.id ? emoji : e)) : [...cur, emoji] });
          return emoji;
        } catch (e) {
          handleAuthApiError(e);
          throw e;
        }
      });
    },

    async deleteEmoji(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      return dedupeInFlight(inFlightEmojiDeletes, id, async () => {
        try {
          await api.deleteEmoji(id);
          set({ emojis: get().emojis.filter((e) => e.id !== id) });
        } catch (e) {
          handleAuthApiError(e);
          throw e;
        }
      });
    },

    async searchGifs(query, signal) {
      const api = client;
      if (!api) {
        return { configured: false, provider: null, results: [] };
      }
      try {
        const res = await api.searchGifs(query, signal);
        set({
          gifConfigured: Boolean(res.configured),
          gifProvider: res.provider ?? null,
        });
        return res;
      } catch (e) {
        if (!(e instanceof DOMException && e.name === "AbortError")) handleAuthApiError(e);
        throw e;
      }
    },

    async ingestGifAttachment(id) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.ingestGif(id);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async uploadGifAttachment(file, onProgress, signal) {
      const api = client;
      if (!api) throw new Error("not connected");
      try {
        return await api.upload(file, onProgress, signal);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    // ----------------------------------------------------------------------- UI

    openHostModal(open) {
      set({ hostModalOpen: open });
      if (__SIOW_EDITION__ === "host" && open) void get().hostRefreshStatus();
    },
    openAdminModal(open) {
      set({ adminModalOpen: open });
      if (open) void get().refreshUsers().catch(() => {});
    },
    openSettings(tab) {
      set({ settingsModalOpen: true, settingsTab: tab ?? get().settingsTab });
    },
    closeSettings() {
      set({ settingsModalOpen: false });
    },

    // ---------------------------------------------------- profiles & badges

    async loadMyProfile() {
      const api = client;
      if (!api) return;
      try {
        const res = await api.profile();
        const cur = get();
        set({
          myProfile: res.profile,
          profileLimits: res.limits ?? cur.profileLimits,
          me: mergeSelfProfile(cur.me, res.profile),
        });
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async saveMyProfile(patch) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const res = await api.updateProfile(patch);
        get().applyOwnProfile(res);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async uploadMyProfileImage(kind, file) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const res = await api.uploadProfileImage(kind, file);
        get().applyOwnProfile(res);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async removeMyProfileImage(kind) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const res = await api.removeProfileImage(kind);
        get().applyOwnProfile(res);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    applyOwnProfile(res) {
      const cur = get();
      set({
        myProfile: res.profile,
        profileLimits: res.limits ?? cur.profileLimits,
        me: mergeSelfProfile(cur.me, res.profile),
      });
    },

    async fetchPublicProfile(userId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        const res = await api.publicProfile(userId);
        return res.profile;
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    openProfile(userId, anchor) {
      const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : anchor;
      set({
        profileCard: {
          userId,
          anchor: {
            top: rect.top,
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
        },
      });
    },

    closeProfile() {
      if (get().profileCard) set({ profileCard: null });
    },

    openProfileEditor() {
      set({ profileEditorOpen: true, profileCard: null, settingsModalOpen: false });
      void get().loadMyProfile().catch(() => {});
    },

    closeProfileEditor() {
      set({ profileEditorOpen: false });
    },

    insertComposerText(channelId, text) {
      composerInsertSeq += 1;
      set({ composerInsert: { channelId, text, nonce: composerInsertSeq } });
    },

    clearComposerInsert() {
      if (get().composerInsert) set({ composerInsert: null });
    },

    async loadBadges() {
      const api = client;
      if (!api) return;
      try {
        const res = await api.badges();
        set({ badges: Array.isArray(res.badges) ? res.badges : [] });
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
    },

    async createBadge(input) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        await api.createBadge(input);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
      await get().loadBadges().catch(() => {});
    },

    async updateBadge(id, input) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        await api.updateBadge(id, input);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
      await get().loadBadges().catch(() => {});
    },

    async deleteBadge(id) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        await api.deleteBadge(id);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
      await get().loadBadges().catch(() => {});
    },

    async assignBadge(userId, badgeId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        await api.assignBadge(userId, badgeId);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
      await get().loadBadges().catch(() => {});
    },

    async unassignBadge(userId, badgeId) {
      const api = client;
      if (!api) throw new NetworkError();
      try {
        await api.unassignBadge(userId, badgeId);
      } catch (e) {
        handleAuthApiError(e);
        throw e;
      }
      await get().loadBadges().catch(() => {});
    },

    setShowStream(show) {
      set({ showStream: show });
    },
    toggleStreamExpanded() {
      set((s) => ({ streamExpanded: !s.streamExpanded }));
    },

    // -------------------------------------------------------------------- music

    musicAction(channelId, action, payload) {
      const msg: Record<string, unknown> = { type: `music.${action}`, channel_id: channelId };
      if (payload) {
        for (const [k, v] of Object.entries(payload)) {
          if (v !== undefined) msg[k] = v;
        }
      }
      lastMusicChannelId = channelId;
      if (get().musicErrors[channelId]) {
        set((s) => ({ musicErrors: { ...s.musicErrors, [channelId]: null } }));
      }
      const ok = sendWs(msg);
      if (!ok) {
        const lang = get().settings.language;
        set((s) => ({
          musicErrors: {
            ...s.musicErrors,
            [channelId]: { code: "offline", message: translate(lang, "music.err.offline") },
          },
        }));
      }
      return ok;
    },

    musicQuery(channelId) {
      if (!channelId) return;
      lastMusicChannelId = channelId;
      sendWs({ type: "music.state", channel_id: channelId });
    },

    clearMusicError(channelId) {
      set((s) => (s.musicErrors[channelId] ? { musicErrors: { ...s.musicErrors, [channelId]: null } } : {}));
    },

    sendMusicCommand(channelId, text) {
      const trimmed = text.trim();
      if (!channelId || !trimmed.startsWith("/")) return false;
      const lang = get().settings.language;
      lastMusicChannelId = channelId;
      if (get().musicErrors[channelId]) {
        set((s) => ({ musicErrors: { ...s.musicErrors, [channelId]: null } }));
      }
      return sendWs({ type: "music.command", channel_id: channelId, text: trimmed, lang });
    },
  };
  // Host actions are compiled out of the Client Edition bundle entirely: the
  // build-time literal makes the bundler drop `hostActions.ts` (and every host
  // Tauri invoke name) when building the client.
  const hostActions: HostActions =
    __SIOW_EDITION__ === "host"
      ? createHostActions({ set, get, enterMain, teardown, persistSettings, brief })
      : ({} as HostActions);
  return { ...core, ...hostActions };
});

function formatSizeForToast(bytes: number, lang: string): string {
  const mb = bytes / (1024 * 1024);
  const nf = new Intl.NumberFormat(lang === "fa" ? "fa-IR" : "en-US", { maximumFractionDigits: 0 });
  return `${nf.format(mb)} ${lang === "fa" ? "مگابایت" : "MB"}`;
}

// Wire the imperative voice engine into the store.
voiceEngine.init({
  sendWs: (ev) => sendWs(ev),
  getSettings: () => useStore.getState().settings,
  getMyId: () => useStore.getState().me?.id ?? "",
  getUi: () => useStore.getState().voice,
  updateUi: (patch) => useStore.setState((s) => ({ voice: { ...s.voice, ...patch } })),
  getIceServers: () => (cloudIceServers.length > 0 ? cloudIceServers : null),
  refreshIceServers: () => refreshIceServers(),
});

/** Build an authenticated URL for an attachment using the current session token. */
export function fileUrlFor(att: Attachment): string {
  return client ? client.fileUrl(att) : att.url;
}

/** Build an authenticated URL for a server-relative resource such as a profile image. */
export function authFileUrl(url: string | null | undefined): string {
  if (!url) return "";
  // Local object URLs / data URLs (editor previews) must never get a token appended.
  if (/^(blob:|data:)/.test(url)) return url;
  return client ? client.fileUrl({ url }) : url;
}

/** Build an authenticated URL for a custom emoji image using the current session token. */
export function emojiUrlFor(emoji: Pick<CustomEmoji, "url">): string {
  return client ? client.emojiUrl(emoji) : emoji.url;
}

const nativeDownloadBridge: NativeDownloadBridge | null = tauri.isTauri()
  ? {
      pickDownloadPath: (name) => tauri.pickDownloadPath(name),
      downloadBegin: (targetPath) => tauri.downloadBegin(targetPath),
      downloadWrite: (downloadId, chunk) => tauri.downloadWrite(downloadId, chunk),
      downloadFinish: (downloadId) => tauri.downloadFinish(downloadId),
      downloadAbort: (downloadId) => tauri.downloadAbort(downloadId),
    }
  : null;

const downloader = createDownloader({
  fileUrlFor: (att) => fileUrlFor(att),
  native: nativeDownloadBridge,
  // Browser / Playwright fallback: keep the classic Blob + anchor download so
  // the browser download manager receives the exact bytes and filename.
  browserSave: (blob, filename) => {
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || "file";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
  },
});

/**
 * Download an attachment.
 *
 * - Desktop (Server and Client editions): Save As dialog, then stream the
 *   authenticated response in chunks to a shared Rust writer that atomically
 *   replaces the selected file.
 * - Browser: Blob + anchor download (exact bytes, original filename).
 *
 * Repeated calls for the same attachment while a transfer is active return the
 * same promise. Resolves with the saved path, browser start, or `cancelled`
 * when the user dismisses the Save As dialog; rejects with an ApiError /
 * NetworkError / Error describing the failure.
 */
export function downloadAttachment(att: Attachment, opts: DownloadOptions = {}): Promise<DownloadResult> {
  return downloader.downloadAttachment(att, opts);
}

// Re-export helpers used across components.
export { isHttpsUrl, normalizeServerUrl, ApiError, NetworkError };
export { errText };
export type { Invite };

/** Informational helper so components can show the current dir. */
export function isRtl(lang: string): boolean {
  return lang === "fa";
}
