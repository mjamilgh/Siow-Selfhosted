import type { ApiClient } from "./api";
import {
  captureInfoEqual,
  encoderScaleDown,
  mungeOpusSdp,
  readCaptureInfo,
  sanitizeScreenShareQuality,
  screenProfile,
  screenProfileFor,
  screenVideoConstraints,
  voiceProfileFor,
  type ScreenProfile,
  type VoiceProfile,
} from "./mediaQuality";
import {
  evaluateIceGathering,
  IceCandidateBuffer,
  shouldRestartForMediaStall,
  type TransportId,
} from "./ati";
import { recordMediaObservation } from "./transport";
import type {
  AppSettings,
  MediaEncryptionStatus,
  PeerLinkState,
  PeerMediaDiagnostics,
  PeerMediaEncryption,
  PeerRtpCounters,
  ScreenCaptureInfo,
  ScreenShareQuality,
  VoiceMember,
  VoiceQualityProfile,
  VoiceSnapshot,
  VoiceUiState,
} from "./types";

export interface VoiceCallbacks {
  sendWs(event: unknown): boolean;
  getSettings(): AppSettings;
  getMyId(): string;
  getUi(): VoiceUiState;
  updateUi(patch: Partial<VoiceUiState>): void;
  /** Cached server-provided ICE servers (Cloudflare TURN credentials), if any. */
  getIceServers?(): RTCIceServer[] | null;
  /** Refresh server-provided ICE servers before joining; must never reject. */
  refreshIceServers?(): Promise<void>;
}

export const DEFAULT_STUN = "stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302";

const ICE_GATHER_TIMEOUT_MS = 7000;
const MEDIA_STATS_INTERVAL_MS = 1500;
const MEDIA_STALL_MS = 8000;

/**
 * Validates and normalizes the `/api/voice/ice-servers` payload into browser
 * `RTCIceServer` entries. Only STUN/TURN URL schemes are accepted and any
 * unknown fields from the response are dropped.
 */
export function sanitizeIceServers(raw: unknown): RTCIceServer[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    const inner = (raw as { iceServers?: unknown }).iceServers;
    if (Array.isArray(inner)) list = inner;
  }
  const cleanUrl = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const url = value.trim();
    if (!/^(stun|stuns|turn|turns):/i.test(url)) return null;
    return url;
  };
  const out: RTCIceServer[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawUrls = Array.isArray(rec.urls) ? rec.urls : [rec.urls];
    const urls = rawUrls.map(cleanUrl).filter((u): u is string => Boolean(u));
    if (urls.length === 0) continue;
    const entry: RTCIceServer = { urls: urls.length === 1 ? urls[0] : urls };
    if (typeof rec.username === "string" && rec.username) entry.username = rec.username;
    if (typeof rec.credential === "string" && rec.credential) entry.credential = rec.credential;
    out.push(entry);
    if (out.length >= 16) break;
  }
  return out;
}

export function buildIceServers(settings: AppSettings): { iceServers: RTCIceServer[]; preferRelay: boolean } {
  const rtc = settings.rtc;
  const raw = rtc ? rtc.stunUrls : DEFAULT_STUN;
  const iceServers: RTCIceServer[] = [];
  for (const line of raw.split(/[\n,]+/)) {
    const url = line.trim();
    if (!url) continue;
    if (/^(stun|stuns|turn|turns):/i.test(url)) iceServers.push({ urls: url });
  }
  if (rtc?.turnUrl?.trim()) {
    const url = rtc.turnUrl.trim();
    if (/^turns?:/i.test(url)) {
      iceServers.push({
        urls: url,
        username: rtc.turnUsername?.trim() || undefined,
        credential: rtc.turnCredential || undefined,
      });
    }
  }
  return { iceServers, preferRelay: Boolean(rtc?.preferRelay) };
}

function normalizeDtlsVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const v = raw.toLowerCase();
  // RFC 9147 / W3C WebRTC stats wire-version names.
  if (v === "fefd" || v === "fefd02") return "DTLS 1.2";
  if (v === "fefc" || v === "fefd03") return "DTLS 1.3";
  return raw;
}

function collectStatsEntries(report: unknown): Record<string, any>[] | null {
  if (!report) return null;
  const entries: Record<string, any>[] = [];
  const anyReport = report as any;
  if (typeof anyReport.forEach === "function") {
    anyReport.forEach((value: any) => {
      if (value && typeof value === "object") entries.push(value as Record<string, any>);
    });
    return entries;
  }
  if (typeof anyReport[Symbol.iterator] === "function") {
    for (const value of anyReport as Iterable<any>) {
      if (value && typeof value === "object") entries.push(value as Record<string, any>);
    }
    return entries;
  }
  return null;
}

/**
 * Pure parser for WebRTC `getStats()` output. A transport is reported as
 * `verified` only when the browser reports a connected DTLS transport together
 * with a non-empty SRTP cipher protecting media. Anything the stats do not
 * prove stays `unverified` / `pending`; it is never assumed encrypted just
 * because a peer connection exists.
 */
export function parseDtlsSrtpStats(report: unknown): PeerMediaEncryption {
  const entries = collectStatsEntries(report);
  if (!entries) return { status: "unsupported" };
  const transports = entries.filter((e) => e.type === "transport");
  const pairs = entries.filter((e) => e.type === "candidate-pair");
  const selectedPair =
    pairs.find((p) => p.selected === true) ??
    pairs.find((p) => p.nominated === true && (p.state === "succeeded" || p.state === undefined)) ??
    null;
  const pairActive = Boolean(
    selectedPair && (selectedPair.state === "succeeded" || selectedPair.selected === true || selectedPair.nominated === true)
  );
  let transport: Record<string, any> | null = null;
  if (selectedPair?.transportId) {
    transport = transports.find((t) => t.id === selectedPair.transportId) ?? null;
  }
  if (!transport) {
    transport =
      transports.find(
        (t) =>
          (typeof t.dtlsState === "string" && t.dtlsState.length > 0) ||
          (typeof t.srtpCipher === "string" && t.srtpCipher.length > 0)
      ) ??
      transports[0] ??
      null;
  }
  if (!transport) {
    // Some engines inline transport fields on the stats entry itself.
    transport =
      entries.find(
        (e) =>
          (typeof e.dtlsState === "string" && e.dtlsState.length > 0) ||
          (typeof e.srtpCipher === "string" && e.srtpCipher.length > 0)
      ) ?? null;
  }
  if (!transport) return { status: "unverified" };

  const dtlsState = typeof transport.dtlsState === "string" && transport.dtlsState ? transport.dtlsState : undefined;
  const srtpCipher =
    typeof transport.srtpCipher === "string" && transport.srtpCipher.length > 0 ? transport.srtpCipher : undefined;
  const dtlsCipher =
    typeof transport.dtlsCipher === "string" && transport.dtlsCipher.length > 0 ? transport.dtlsCipher : undefined;
  const tlsVersion = normalizeDtlsVersion(transport.tlsVersion);
  const info: PeerMediaEncryption = { status: "unverified" };
  if (dtlsState !== undefined) info.dtlsState = dtlsState;
  if (srtpCipher !== undefined) info.srtpCipher = srtpCipher;
  if (dtlsCipher !== undefined) info.dtlsCipher = dtlsCipher;
  if (tlsVersion !== undefined) info.tlsVersion = tlsVersion;

  if (dtlsState === "connected" && srtpCipher) return { ...info, status: "verified" };
  if (dtlsState === "new" || dtlsState === "connecting") return { ...info, status: "pending" };
  // Older engines omit dtlsState but still expose the negotiated SRTP cipher
  // on an active (selected/nominated/succeeded) transport.
  if (dtlsState === undefined && srtpCipher && pairActive) return { ...info, status: "verified" };
  return info;
}

/** Reads live transport stats for a peer connection without altering call setup. */
export async function inspectDtlsSrtp(pc: Pick<RTCPeerConnection, "getStats"> | null | undefined): Promise<PeerMediaEncryption> {
  if (!pc || typeof pc.getStats !== "function") return { status: "unsupported" };
  try {
    const report = await pc.getStats();
    return parseDtlsSrtpStats(report);
  } catch {
    return { status: "unverified" };
  }
}

/** Map a selected ICE candidate pair to an ATI media transport path. */
export function mediaTransportFor(
  protocol: string | null | undefined,
  localType: string | null | undefined,
  remoteType: string | null | undefined
): TransportId | null {
  const p = String(protocol ?? "").toLowerCase();
  if (!p) return null;
  const tcp = p === "tcp";
  const relay = localType === "relay" || remoteType === "relay";
  if (relay) return tcp ? "webrtc-turn-tcp" : "webrtc-turn-udp";
  return tcp ? "webrtc-p2p-tcp" : "webrtc-p2p-udp";
}

export interface ParsedPeerMediaReport {
  selectedPair: string | null;
  selectedPairState: string | null;
  candidatePairFailed: boolean;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  candidateProtocol: string | null;
  mediaTransport: TransportId | null;
  rttMs: number | null;
  audio: {
    bytesSent: number;
    bytesReceived: number;
    packetsSent: number;
    packetsReceived: number;
    packetsLost: number;
    jitterMs: number;
  };
  video: {
    bytesSent: number;
    bytesReceived: number;
    packetsSent: number;
    packetsReceived: number;
    packetsLost: number;
    jitterMs: number;
  };
  encryption: PeerMediaEncryption;
}

function emptyRtp(): ParsedPeerMediaReport["audio"] {
  return { bytesSent: 0, bytesReceived: 0, packetsSent: 0, packetsReceived: 0, packetsLost: 0, jitterMs: 0 };
}

/**
 * Pure parser for WebRTC getStats(): selected ICE pair (transport path),
 * real RTP byte/packet counters and DTLS-SRTP state. Never infers media
 * health from signaling.
 */
export function parsePeerMediaReport(report: unknown): ParsedPeerMediaReport {
  const entries = collectStatsEntries(report) ?? [];
  const pairs = entries.filter((e) => e.type === "candidate-pair");
  const transports = entries.filter((e) => e.type === "transport");
  const transportSelectedId = transports.find((t) => typeof t.selectedCandidatePairId === "string")?.selectedCandidatePairId;
  const pair =
    pairs.find((p) => p.selected === true) ??
    (transportSelectedId ? pairs.find((p) => p.id === transportSelectedId) : undefined) ??
    pairs.find((p) => p.nominated === true && (p.state === "succeeded" || p.state === undefined)) ??
    pairs.find((p) => p.state === "succeeded") ??
    null;
  const locals = new Map<string, any>(entries.filter((e) => e.type === "local-candidate").map((e) => [e.id, e]));
  const remotes = new Map<string, any>(entries.filter((e) => e.type === "remote-candidate").map((e) => [e.id, e]));
  const local = pair ? locals.get(pair.localCandidateId) : undefined;
  const remote = pair ? remotes.get(pair.remoteCandidateId) : undefined;
  const localType = typeof local?.candidateType === "string" ? local.candidateType : null;
  const remoteType = typeof remote?.candidateType === "string" ? remote.candidateType : null;
  const protocol =
    typeof pair?.protocol === "string" && pair.protocol
      ? pair.protocol.toLowerCase()
      : typeof local?.protocol === "string" && local.protocol
        ? local.protocol.toLowerCase()
        : typeof remote?.protocol === "string" && remote.protocol
          ? remote.protocol.toLowerCase()
          : null;
  const state = typeof pair?.state === "string" ? pair.state : null;
  const rttSeconds = typeof pair?.currentRoundTripTime === "number" ? pair.currentRoundTripTime : null;

  const audio = emptyRtp();
  const video = emptyRtp();
  for (const e of entries) {
    if (e.type !== "inbound-rtp" && e.type !== "outbound-rtp") continue;
    const kind = e.kind ?? e.mediaType;
    const target = kind === "audio" ? audio : kind === "video" ? video : null;
    if (!target) continue;
    if (e.type === "outbound-rtp") {
      target.bytesSent += Number.isFinite(e.bytesSent) ? e.bytesSent : 0;
      target.packetsSent += Number.isFinite(e.packetsSent) ? e.packetsSent : 0;
    } else {
      target.bytesReceived += Number.isFinite(e.bytesReceived) ? e.bytesReceived : 0;
      target.packetsReceived += Number.isFinite(e.packetsReceived) ? e.packetsReceived : 0;
      target.packetsLost += Number.isFinite(e.packetsLost) ? Math.max(0, e.packetsLost) : 0;
      target.jitterMs += typeof e.jitter === "number" && Number.isFinite(e.jitter) ? e.jitter * 1000 : 0;
    }
  }
  return {
    selectedPair:
      pair && (localType || remoteType || protocol)
        ? `${localType ?? "?"}->${remoteType ?? "?"} (${protocol ?? "?"})`
        : null,
    selectedPairState: state,
    candidatePairFailed: state === "failed",
    localCandidateType: localType,
    remoteCandidateType: remoteType,
    candidateProtocol: protocol,
    mediaTransport: mediaTransportFor(protocol, localType, remoteType),
    rttMs: rttSeconds !== null && Number.isFinite(rttSeconds) ? Math.round(rttSeconds * 1000) : null,
    audio,
    video,
    encryption: parseDtlsSrtpStats(report),
  };
}

type SignalPayload =
  | { kind: "offer"; sdp: RTCSessionDescriptionInit }
  | { kind: "answer"; sdp: RTCSessionDescriptionInit }
  | { kind: "candidate"; candidate: RTCIceCandidateInit }
  | { kind: "restart" }
  | { kind: "renegotiate" };

interface VideoEncoderCfg {
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  degradationPreference: RTCDegradationPreference;
  priority: RTCPriorityType;
}

const PLACEHOLDER_VIDEO_CFG: VideoEncoderCfg = {
  maxBitrate: 60_000,
  maxFramerate: 5,
  scaleResolutionDownBy: 1,
  degradationPreference: "balanced",
  priority: "low",
};

interface Peer {
  id: string;
  pc: RTCPeerConnection;
  initiator: boolean;
  micSender: RTCRtpSender | null;
  screenAudioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  sendersReady: boolean;
  queue: Promise<void>;
  makingOffer: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteAudioEl: HTMLAudioElement | null;
  remoteScreenAudioEl: HTMLAudioElement | null;
  remoteAudioStream: MediaStream | null;
  remoteVideoStream: MediaStream | null;
  audioAnalyser: AnalyserNode | null;
  audioSource: MediaStreamAudioSourceNode | null;
  iceRestarts: number;
  restartTimer: number | null;
  closed: boolean;
  /** Voice profile encoded into this peer's latest local description (null if SDP munging was rejected). */
  localProfile: VoiceQualityProfile | null;
  /** Non-initiator: a renegotiate request was sent and no fresh offer has arrived yet. */
  renegotiateRequested: boolean;
  /** DTLS-SRTP verification state read from transport stats. */
  encryptionTimer: number | null;
  encryptionAttempts: number;
  encryptionProbeStarted: boolean;
  encryptionLast: PeerMediaEncryption | null;
  createdAt: number;
  iceBuffer: IceCandidateBuffer;
  iceGathering: "unknown" | "pending" | "complete" | "timeout" | "failed" | "udp_blocked";
  iceGatherStartedAt: number | null;
  iceGatherTimeoutTimer: number | null;
  iceGatherMs: number | null;
  iceGatherEvaluated: boolean;
  gatheredCandidates: string[];
  iceGatherError: string | null;
  iceGatherErrorCode: number | null;
  mediaStatsBusy: boolean;
  mediaLast: PeerMediaDiagnostics | null;
  rtpPrev: {
    at: number;
    audioBytes: number;
    audioPackets: number;
    audioLost: number;
    audioReceived: number;
    videoBytes: number;
    videoPackets: number;
    videoLost: number;
    videoReceived: number;
  } | null;
  mediaStallRestarts: number;
  mediaFailureReported: string | null;
}

interface SpeakingState {
  speaking: Record<string, boolean>;
  speakingSince: Record<string, number>;
}

const SPEAKING_THRESHOLD = 0.018;
const SPEAKING_HOLD_MS = 380;
// Poll faster than the analyser window so no part of the signal is ever skipped:
// a 2048-sample window is ~43 ms at 48 kHz and we poll every 50 ms, which keeps
// short speech bursts (and the periodic beep of WebRTC's fake test microphone)
// from falling between two polls.
const SPEAKING_POLL_MS = 50;
const SPEAKING_FFT_SIZE = 2048;

export class VoiceEngine {
  private cb: VoiceCallbacks | null = null;
  private peers = new Map<string, Peer>();
  private pendingSignals = new Map<string, SignalPayload[]>();

  private micStream: MediaStream | null = null;
  private micTrack: MediaStreamTrack | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private appliedInputPref: string | null = null;

  private audioCtx: AudioContext | null = null;
  private silentTrack: MediaStreamTrack | null = null;
  private silentNodes: { osc: OscillatorNode; gain: GainNode } | null = null;

  private placeholderCanvas: HTMLCanvasElement | null = null;
  private placeholderTrack: MediaStreamTrack | null = null;
  private placeholderTimer: number | null = null;

  private screenStream: MediaStream | null = null;
  private screenVideoTrack: MediaStreamTrack | null = null;
  private screenAudioTrack: MediaStreamTrack | null = null;
  private screenSharing = false;
  private screenStarting = false;
  private screenIncludeAudio = false;
  /** Resolution cap currently applied to the live capture; null means uncapped (source). */
  private screenAppliedMax: { width: number | null; height: number | null } = { width: null, height: null };
  private screenQualityTimer: number | null = null;
  private screenNoticeTimer: number | null = null;
  /** Bumped whenever the share starts/stops so stale async quality work is discarded. */
  private screenShareEpoch = 0;
  private screenUpdateChain: Promise<void> = Promise.resolve();
  private senderQueues = new WeakMap<RTCRtpSender, Promise<void>>();
  private senderWarned = new WeakSet<RTCRtpSender>();
  /** Profile + labels currently applied to the live share. */
  private appliedScreenQuality: ScreenShareQuality | null = null;
  private appliedScreenProfile: ScreenProfile | null = null;
  private appliedVideoScale = 1;
  private screenRestarting = false;
  /** Voice profile we are trying to negotiate live (kept until every ready peer confirms). */
  private pendingVoiceProfile: VoiceQualityProfile | null = null;

  private joinedChannelId: string | null = null;
  private desiredChannelId: string | null = null;
  private awaitingJoin = false;
  private joinTimer: number | null = null;
  private leaving = false;
  /** Monotonic token that invalidates superseded join attempts (rapid channel switching). */
  private joinSeq = 0;
  /** Shared in-flight audio/microphone preparation so concurrent joins reuse one permission prompt. */
  private micPrep: Promise<boolean> | null = null;

  private mutedPref = false;
  private deafened = false;
  private outputDeviceId = "";

  private mediaStatsTimer: number | null = null;
  private mediaPollBusy = false;
  private networkResumeBound = false;

  private room: VoiceSnapshot = { channel_id: null, members: [], sharer_user_id: null };

  private speakingTimer: number | null = null;
  private speaking: SpeakingState = { speaking: {}, speakingSince: {} };
  private speakingBuf: Float32Array<ArrayBuffer> | null = null;

  private audioContainer: HTMLDivElement | null = null;

  init(cb: VoiceCallbacks) {
    this.cb = cb;
    this.outputDeviceId = cb.getSettings().audio?.outputId ?? "";
    if (!this.networkResumeBound && typeof window !== "undefined") {
      this.networkResumeBound = true;
      // Online/resume events are hints only: a live call is kept until ICE
      // actually reports failure/disconnected (handled with backoff restart).
      window.addEventListener("online", () => this.handleNetworkResume());
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") this.handleNetworkResume();
      });
    }
  }

  private requireCb(): VoiceCallbacks {
    if (!this.cb) throw new Error("voice engine not initialized");
    return this.cb;
  }

  private patch(patch: Partial<VoiceUiState>) {
    this.cb?.updateUi(patch);
  }

  isSharing(): boolean {
    return this.screenSharing;
  }

  isJoined(): boolean {
    return Boolean(this.joinedChannelId);
  }

  // ------------------------------------------------------------------ join/leave

  async join(channelId: string) {
    if (!this.cb) return;
    const ui = this.cb.getUi();
    // Already connected (or already connecting) to this exact channel: never
    // open a duplicate connection or duplicate participant entry.
    if (this.joinedChannelId === channelId && (ui.joined || this.awaitingJoin)) return;
    if (this.awaitingJoin && this.desiredChannelId === channelId) return;

    const seq = ++this.joinSeq;
    const switchingRooms = Boolean(this.joinedChannelId);
    if (switchingRooms) {
      // Tell the server we left the previous room before joining the new one so
      // switching never leaves a stale participant behind. Mute/deafen choices
      // are preserved across the switch.
      this.leaveInternal(true, true);
    }
    this.desiredChannelId = channelId;
    this.awaitingJoin = true;
    this.patch({
      joining: true,
      joined: false,
      localError: null,
      shareError: null,
      desiredChannelId: channelId,
    });

    // Fetch fresh TURN credentials in parallel with microphone permission; the
    // wait is bounded so an unreachable credential endpoint never blocks join
    // (peers simply fall back to the locally configured ICE server list).
    const icePrep = this.cb.refreshIceServers?.().catch(() => {});
    // One shared preparation promise: rapid channel clicks reuse the same
    // permission prompt / audio context instead of racing two microphone streams.
    const ok = await this.prepareJoinMedia();
    if (icePrep) {
      await Promise.race([
        icePrep,
        new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
      ]);
    }
    if (seq !== this.joinSeq || !this.awaitingJoin) {
      // Superseded by a newer join or an explicit leave while the microphone
      // was still starting. Release the captured microphone if nothing wants it.
      if (!this.awaitingJoin && !this.joinedChannelId && this.micTrack) this.teardownLocalMedia();
      return;
    }
    if (!ok) {
      this.awaitingJoin = false;
      this.desiredChannelId = null;
      this.patch({ joining: false, joined: false, desiredChannelId: null });
      return;
    }
    // Attach again in case the mic/audio context changed while awaiting permission.
    this.attachLocalAnalyser();
    this.startSpeakingLoop();
    this.joinedChannelId = channelId;
    this.pendingVoiceProfile = null;
    this.patch({ voiceProfileLive: this.currentVoiceProfile().id });
    const sent = this.requireCb().sendWs({ type: "voice.join", channel_id: channelId });
    if (!sent) {
      this.failJoin("offline");
      return;
    }
    if (this.joinTimer !== null) window.clearTimeout(this.joinTimer);
    this.joinTimer = window.setTimeout(() => {
      if (this.awaitingJoin && seq === this.joinSeq) {
        this.failJoin("voice.joinTimeout");
      }
    }, 6000);
  }

  private prepareJoinMedia(): Promise<boolean> {
    if (this.micPrep) return this.micPrep;
    // The audio context must exist before the microphone is acquired: the local
    // speaking analyser and the placeholder tracks are attached during ensureMic().
    const prep = (async () => {
      await this.ensureAudioContext();
      this.ensurePlaceholderTracks();
      await this.resumeAudioContext();
      return this.ensureMic();
    })();
    this.micPrep = prep;
    const clear = () => {
      if (this.micPrep === prep) this.micPrep = null;
    };
    prep.then(clear, clear);
    return prep;
  }

  private failJoin(code: string) {
    this.joinSeq += 1;
    this.awaitingJoin = false;
    this.desiredChannelId = null;
    this.joinedChannelId = null;
    this.pendingVoiceProfile = null;
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
    this.teardownLocalMedia();
    this.patch({
      joining: false,
      joined: false,
      localError: code,
      desiredChannelId: null,
      voiceProfileLive: null,
    });
  }

  leave() {
    this.leaving = true;
    this.joinSeq += 1;
    this.desiredChannelId = null;
    const wasInVoice = Boolean(this.joinedChannelId);
    this.leaveInternal(false);
    if (wasInVoice) this.cb?.sendWs({ type: "voice.leave" });
    this.patch({
      joined: false,
      joining: false,
      muted: false,
      deafened: false,
      speaking: {},
      peerStates: {},
      peerErrors: {},
      peerEncryption: {},
      localError: null,
      desiredChannelId: null,
      voiceProfileLive: null,
    });
    this.leaving = false;
  }

  private leaveInternal(notifyServer: boolean, preservePrefs = false) {
    if (notifyServer && this.joinedChannelId) {
      this.cb?.sendWs({ type: "voice.leave" });
    }
    const wasSharing = this.screenSharing;
    if (wasSharing) this.stopScreenShare(false);
    else this.cancelPendingShare();
    this.pendingVoiceProfile = null;
    this.closeAllPeers();
    this.teardownLocalMedia();
    this.awaitingJoin = false;
    this.joinedChannelId = null;
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
    if (!preservePrefs) {
      this.mutedPref = false;
      this.deafened = false;
    }
  }

  private teardownLocalMedia() {
    this.stopSpeakingLoop();
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // ignore
      }
    }
    this.micSource = null;
    this.micAnalyser = null;
    if (this.micTrack) {
      try {
        this.micTrack.stop();
      } catch {
        // ignore
      }
    }
    this.micTrack = null;
    this.micStream = null;
    this.appliedInputPref = null;
    if (this.placeholderTimer !== null) {
      window.clearInterval(this.placeholderTimer);
      this.placeholderTimer = null;
    }
    if (this.placeholderTrack) {
      try {
        this.placeholderTrack.stop();
      } catch {
        // ignore
      }
    }
    this.placeholderTrack = null;
    this.placeholderCanvas = null;
    if (this.silentNodes) {
      try {
        this.silentNodes.osc.stop();
        this.silentNodes.osc.disconnect();
        this.silentNodes.gain.disconnect();
      } catch {
        // ignore
      }
    }
    this.silentNodes = null;
    this.silentTrack = null;
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {
        // ignore
      }
    }
    this.audioCtx = null;
    this.speaking = { speaking: {}, speakingSince: {} };
  }

  // ---------------------------------------------------------------- WS lifecycle

  handleWsEvent(event: any) {
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "voice.room":
        if (event.room) this.applyRoom(event.room as VoiceSnapshot);
        break;
      case "voice.signal":
        if (typeof event.from === "string" && event.payload) {
          this.handleSignal(event.from, event.payload as SignalPayload);
        }
        break;
      case "error": {
        if (event.code === "voice_error") {
          if (this.awaitingJoin) {
            const msg = String(event.message ?? "voice error");
            this.failJoin(msg);
          }
        } else if (event.code === "share_error") {
          this.abortShare(String(event.message ?? "share error"));
        }
        break;
      }
      default:
        break;
    }
  }

  /** Called by the store when the WebSocket connection drops. */
  handleWsDown() {
    if (!this.joinedChannelId && !this.awaitingJoin) return;
    // Keep desiredChannelId so we can automatically rejoin after reconnect.
    this.joinSeq += 1;
    if (this.screenSharing) this.stopScreenShare(false);
    else this.cancelPendingShare();
    this.pendingVoiceProfile = null;
    this.closeAllPeers();
    this.teardownLocalMedia();
    this.joinedChannelId = null;
    this.awaitingJoin = false;
    if (this.joinTimer !== null) {
      window.clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
    this.patch({
      joined: false,
      joining: false,
      peerStates: {},
      peerErrors: {},
      peerEncryption: {},
      peerMedia: {},
      speaking: {},
      remoteScreens: {},
      screenSharing: false,
      screenAudio: false,
      localScreenStream: null,
      screenCapture: null,
      screenNotice: null,
      voiceProfileLive: null,
    });
  }

  /** Called by the store after a (re)connect + hello. */
  async handleWsOnline() {
    if (this.desiredChannelId && !this.joinedChannelId && !this.awaitingJoin) {
      await this.join(this.desiredChannelId);
    }
  }

  reset() {
    this.joinSeq += 1;
    this.desiredChannelId = null;
    this.leaveInternal(false);
    this.room = { channel_id: null, members: [], sharer_user_id: null };
    this.patch({
      joined: false,
      joining: false,
      roomChannelId: null,
      members: [],
      sharerUserId: null,
      muted: false,
      deafened: false,
      speaking: {},
      peerStates: {},
      peerErrors: {},
      peerEncryption: {},
      peerMedia: {},
      localError: null,
      screenSharing: false,
      screenAudio: false,
      localScreenStream: null,
      remoteScreens: {},
      shareError: null,
      desiredChannelId: null,
      screenCapture: null,
      screenNotice: null,
      voiceProfileLive: null,
    });
  }

  // --------------------------------------------------------------------- room

  private applyRoom(snapshot: VoiceSnapshot) {
    const myId = this.requireCb().getMyId();
    // Defensive de-duplication: a participant must never appear twice even if
    // two room snapshots overlap during a reconnect or channel switch.
    const seen = new Set<string>();
    const members = (Array.isArray(snapshot.members) ? snapshot.members : []).filter((m) => {
      const id = m?.user?.id;
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const room: VoiceSnapshot = { ...snapshot, members };
    this.room = room;
    const inRoom = members.some((m) => m.user.id === myId);
    const ui = this.requireCb().getUi();

    if (this.joinedChannelId && inRoom) {
      if (this.awaitingJoin) {
        this.awaitingJoin = false;
        if (this.joinTimer !== null) {
          window.clearTimeout(this.joinTimer);
          this.joinTimer = null;
        }
      }
      // The server seats every newly joined participant with muted/deafened
      // reset to false. Re-assert local mute/deafen preferences after a join
      // or channel switch so the room roster stays truthful about our mic
      // state (and waiting for the echo cannot loop: voice.state only echoes
      // when the server-side value actually differs).
      const selfMember = members.find((m) => m.user.id === myId);
      const wantMuted = this.mutedPref || this.deafened;
      if (selfMember && (selfMember.muted !== wantMuted || selfMember.deafened !== this.deafened)) {
        this.sendVoiceState();
      }
    } else if (this.joinedChannelId && !inRoom && !this.awaitingJoin && !this.leaving) {
      // We were removed from the room (for example the server restarted or our
      // connection was replaced). Clean up locally.
      this.closeAllPeers();
      if (this.screenSharing) this.stopScreenShare(false);
      this.leaveInternal(false);
      this.desiredChannelId = null;
      this.patch({
        joined: false,
        joining: false,
        peerStates: {},
        peerErrors: {},
        peerEncryption: {},
        speaking: {},
        remoteScreens: {},
        localScreenStream: null,
        screenSharing: false,
        screenAudio: false,
        desiredChannelId: null,
        screenCapture: null,
        screenNotice: null,
        voiceProfileLive: null,
      });
      this.pendingVoiceProfile = null;
    }

    // If someone else took over sharing or sharing stopped, make sure local
    // capture is not left running.
    if (this.screenSharing && room.sharer_user_id !== myId) {
      this.stopScreenShare(false);
    }

    const peerStates: Record<string, PeerLinkState> = {};
    const peerErrors: Record<string, string> = {};
    const peerEncryption: Record<string, PeerMediaEncryption> = {};
    const peerMedia: Record<string, PeerMediaDiagnostics> = {};
    if (this.joinedChannelId && inRoom) {
      const ids = new Set(members.map((m) => m.user.id));
      for (const id of Array.from(this.peers.keys())) {
        if (!ids.has(id) || id === myId) {
          this.removePeer(id);
        }
      }
      for (const m of members) {
        if (m.user.id === myId) continue;
        const peer = this.ensurePeer(m.user.id);
        if (peer) {
          peerStates[m.user.id] = this.linkState(peer);
          if (ui.peerErrors[m.user.id]) peerErrors[m.user.id] = ui.peerErrors[m.user.id];
          const enc = peer.encryptionLast ?? ui.peerEncryption[m.user.id];
          if (enc) peerEncryption[m.user.id] = enc;
          const media = peer.mediaLast ?? ui.peerMedia?.[m.user.id];
          if (media) peerMedia[m.user.id] = media;
        }
      }
    } else if (!this.awaitingJoin) {
      this.closeAllPeers();
    }

    this.patch({
      // Keep reporting the joining state while a join/switch is still in
      // flight, even if a broadcast for the previous room arrives first.
      joining: this.awaitingJoin,
      joined: Boolean(this.joinedChannelId && inRoom),
      roomChannelId: room.channel_id,
      members: room.members,
      sharerUserId: room.sharer_user_id,
      peerStates,
      peerErrors,
      peerEncryption,
      peerMedia,
      desiredChannelId: this.desiredChannelId,
    });
  }

  private linkState(peer: Peer): PeerLinkState {
    const s = peer.pc.connectionState;
    if (s === "connected") return "connected";
    if (s === "connecting") return "connecting";
    if (s === "disconnected") return "disconnected";
    if (s === "failed") return "failed";
    if (s === "closed") return "closed";
    return "new";
  }

  // ------------------------------------------------------------ peer management

  private rtcConfig(): RTCConfiguration {
    const cb = this.requireCb();
    const { iceServers: localServers, preferRelay } = buildIceServers(cb.getSettings());
    const cloudServers = sanitizeIceServers(cb.getIceServers?.() ?? []);
    return {
      iceServers: cloudServers.length > 0 ? cloudServers : localServers,
      iceTransportPolicy: preferRelay ? "relay" : "all",
      bundlePolicy: "max-bundle",
    };
  }

  private ensurePeer(peerId: string): Peer | null {
    const existing = this.peers.get(peerId);
    if (existing && !existing.closed) return existing;
    const myId = this.requireCb().getMyId();
    if (!this.micTrack) return null;
    const pc = new RTCPeerConnection(this.rtcConfig());
    const initiator = myId < peerId;
    const peer: Peer = {
      id: peerId,
      pc,
      initiator,
      micSender: null,
      screenAudioSender: null,
      videoSender: null,
      sendersReady: false,
      queue: Promise.resolve(),
      makingOffer: false,
      pendingCandidates: [],
      remoteAudioEl: null,
      remoteScreenAudioEl: null,
      remoteAudioStream: null,
      remoteVideoStream: null,
      audioAnalyser: null,
      audioSource: null,
      iceRestarts: 0,
      restartTimer: null,
      closed: false,
      localProfile: null,
      renegotiateRequested: false,
      encryptionTimer: null,
      encryptionAttempts: 0,
      encryptionProbeStarted: false,
      encryptionLast: null,
      createdAt: Date.now(),
      iceBuffer: new IceCandidateBuffer(),
      iceGathering: "pending",
      iceGatherStartedAt: Date.now(),
      iceGatherTimeoutTimer: null,
      iceGatherMs: null,
      iceGatherEvaluated: false,
      gatheredCandidates: [],
      iceGatherError: null,
      iceGatherErrorCode: null,
      mediaStatsBusy: false,
      mediaLast: null,
      rtpPrev: null,
      mediaStallRestarts: 0,
      mediaFailureReported: null,
    };
    this.peers.set(peerId, peer);

    pc.onicecandidate = (ev) => {
      if (peer.closed) return;
      if (!ev.candidate) {
        this.evaluatePeerIceGathering(peer, { endOfCandidates: true });
        return;
      }
      const raw = ev.candidate.candidate;
      if (raw && !peer.gatheredCandidates.includes(raw)) peer.gatheredCandidates.push(raw);
      if (peer.gatheredCandidates.length > 100) peer.gatheredCandidates.shift();
      this.evaluatePeerIceGathering(peer, {});
      this.sendSignal(peerId, { kind: "candidate", candidate: ev.candidate.toJSON() });
    };
    pc.ontrack = (ev) => this.handleRemoteTrack(peer, ev);
    pc.onconnectionstatechange = () => this.handleConnectionState(peer);
    pc.oniceconnectionstatechange = () => this.handleConnectionState(peer);
    pc.onicecandidateerror = (ev) => {
      const e = ev as RTCPeerConnectionIceErrorEvent;
      // 701 = STUN/TURN allocation failure. Keep it in the console for diagnostics.
      if (e.errorCode && e.errorCode >= 700) {
        console.warn(`[voice] ICE server error ${e.errorCode} for ${peerId}: ${e.errorText || ""} (${e.url || ""})`);
      }
      peer.iceGatherError = `${e.errorCode || "ice"} ${e.errorText || ""}`.trim();
      peer.iceGatherErrorCode = e.errorCode || null;
      if (e.errorCode === 701 || (e.errorCode && e.errorCode >= 700)) {
        this.evaluatePeerIceGathering(peer, { failed: true, errorCode: e.errorCode || undefined });
      }
    };
    pc.onnegotiationneeded = () => {
      // With the deterministic offerer design only the initiator creates offers.
      if (!peer.initiator || peer.makingOffer || peer.closed) return;
      if (peer.pc.signalingState !== "stable") return;
      void this.doOffer(peer);
    };

    this.beginPeerIceGathering(peer);
    this.ensureMediaStatsLoop();

    if (initiator) {
      const audioTrack = this.micTrack;
      const screenAudio = this.screenSharing && this.screenAudioTrack ? this.screenAudioTrack : this.silentTrack;
      const video = this.screenSharing && this.screenVideoTrack ? this.screenVideoTrack : this.placeholderTrack;
      const t0 = pc.addTransceiver(audioTrack, { direction: "sendrecv" });
      const t1 = screenAudio
        ? pc.addTransceiver(screenAudio, { direction: "sendrecv" })
        : pc.addTransceiver("audio", { direction: "sendrecv" });
      const t2 = video
        ? pc.addTransceiver(video, { direction: "sendrecv" })
        : pc.addTransceiver("video", { direction: "sendrecv" });
      peer.micSender = t0.sender;
      peer.screenAudioSender = t1.sender;
      peer.videoSender = t2.sender;
      peer.sendersReady = true;
      this.applyPeerAudioParams(peer);
      void this.applyPeerVideoParams(peer);
      void this.doOffer(peer);
    }

    // Flush any signals that arrived before the peer existed.
    const pending = this.pendingSignals.get(peerId);
    if (pending && pending.length) {
      this.pendingSignals.delete(peerId);
      for (const sig of pending) this.handleSignal(peerId, sig);
    }
    return peer;
  }

  private enqueue(peer: Peer, task: () => Promise<void>): Promise<void> {
    peer.queue = peer.queue.then(task).catch((e) => {
      if (!peer.closed) console.warn(`[voice] signaling task failed for ${peer.id}:`, e);
    });
    return peer.queue;
  }

  private async doOffer(peer: Peer): Promise<void> {
    if (!peer.initiator || peer.closed) return;
    await this.enqueue(peer, async () => {
      if (peer.closed || peer.pc.signalingState === "closed") return;
      if (peer.pc.signalingState !== "stable") return;
      peer.makingOffer = true;
      try {
        const offer = await peer.pc.createOffer();
        if (peer.closed) return;
        await this.setLocalDescriptionMunged(peer, offer);
        if (peer.closed) return;
        this.sendSignal(peer.id, { kind: "offer", sdp: peer.pc.localDescription!.toJSON() });
      } finally {
        peer.makingOffer = false;
      }
    });
  }

  private currentVoiceProfile(): VoiceProfile {
    return voiceProfileFor(this.cb?.getSettings().mediaQuality);
  }

  /**
   * Apply the selected Opus profile to an SDP description before handing it to
   * the browser. Falls back to the untouched browser SDP if munging is rejected.
   */
  private async setLocalDescriptionMunged(peer: Peer, desc: RTCSessionDescriptionInit): Promise<boolean> {
    const profile = this.currentVoiceProfile();
    const original = desc.sdp ?? "";
    const munged = mungeOpusSdp(original, profile);
    let ok = true;
    if (munged !== original) {
      try {
        await peer.pc.setLocalDescription({ type: desc.type, sdp: munged });
      } catch (e) {
        ok = false;
        console.warn("[voice] Opus profile SDP was rejected; using browser SDP:", e);
      }
    }
    // Always apply a local description: Chromium keeps the previously munged
    // Opus fmtp in later createOffer()/createAnswer() results, so `munged` can
    // equal `original` on renegotiation. The browser SDP still has to be set
    // (otherwise signalingState stays stable and localDescription is stale).
    if (!ok) {
      await peer.pc.setLocalDescription(desc);
      peer.localProfile = null;
    } else if (munged === original) {
      await peer.pc.setLocalDescription(desc);
      peer.localProfile = profile.id;
    } else {
      peer.localProfile = profile.id;
    }
    return ok;
  }

  private async setRemoteDescriptionMunged(pc: RTCPeerConnection, desc: RTCSessionDescriptionInit): Promise<void> {
    const original = desc.sdp ?? "";
    const munged = mungeOpusSdp(original, this.currentVoiceProfile());
    if (munged !== original) {
      try {
        await pc.setRemoteDescription({ type: desc.type, sdp: munged });
        return;
      } catch (e) {
        console.warn("[voice] munged remote SDP was rejected; using browser SDP:", e);
      }
    }
    await pc.setRemoteDescription(new RTCSessionDescription(desc));
  }

  private sendSignal(target: string, payload: SignalPayload) {
    this.cb?.sendWs({ type: "voice.signal", target, payload });
  }

  private handleSignal(from: string, payload: SignalPayload) {
    if (!payload || typeof payload !== "object" || !("kind" in payload)) return;
    if (!this.joinedChannelId) return;
    const peer = this.peers.get(from);
    if (!peer) {
      const list = this.pendingSignals.get(from) ?? [];
      if (list.length < 100) list.push(payload);
      this.pendingSignals.set(from, list);
      return;
    }
    void this.enqueue(peer, async () => {
      if (peer.closed) return;
      await this.processSignal(peer, payload);
    });
  }

  private async processSignal(peer: Peer, payload: SignalPayload) {
    const pc = peer.pc;
    if (payload.kind === "offer") {
      peer.renegotiateRequested = false;
      await this.setRemoteDescriptionMunged(pc, payload.sdp);
      if (!peer.sendersReady) {
        await this.bindSendersFromRemoteOffer(peer);
      }
      await this.flushCandidates(peer);
      const answer = await pc.createAnswer();
      await this.setLocalDescriptionMunged(peer, answer);
      this.sendSignal(peer.id, { kind: "answer", sdp: pc.localDescription!.toJSON() });
      this.completeVoiceApply(peer);
    } else if (payload.kind === "answer") {
      await this.setRemoteDescriptionMunged(pc, payload.sdp);
      await this.flushCandidates(peer);
      this.completeVoiceApply(peer);
    } else if (payload.kind === "candidate") {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          await pc.addIceCandidate(payload.candidate);
        } catch (e) {
          if (!peer.closed) console.warn(`[voice] addIceCandidate failed for ${peer.id}:`, e);
        }
      } else {
        // Queue candidates that arrive before the remote description.
        peer.iceBuffer.add(payload.candidate);
      }
    } else if (payload.kind === "restart") {
      // Run as a separate queued task: doOffer() enqueues onto peer.queue, so
      // awaiting it from inside this queued task would deadlock the queue.
      if (peer.initiator && !peer.closed) {
        peer.iceRestarts += 1;
        this.beginPeerIceGathering(peer);
        try {
          pc.restartIce();
        } catch {
          // ignore
        }
        void this.doOffer(peer);
      }
    } else if (payload.kind === "renegotiate") {
      // The remote side changed its Opus profile and needs a fresh offer/answer
      // exchange. Only the deterministic initiator creates offers.
      if (peer.initiator && !peer.closed) {
        this.requestVoiceRenegotiate(peer);
      }
    }
  }

  private async bindSendersFromRemoteOffer(peer: Peer) {
    const trans = peer.pc.getTransceivers();
    if (trans.length < 3) return;
    peer.micSender = trans[0].sender;
    peer.screenAudioSender = trans[1].sender;
    peer.videoSender = trans[2].sender;
    const audioTrack = this.micTrack;
    const screenAudio = this.screenSharing && this.screenAudioTrack ? this.screenAudioTrack : this.silentTrack;
    const video = this.screenSharing && this.screenVideoTrack ? this.screenVideoTrack : this.placeholderTrack;
    try {
      // Ensure we are allowed to send on every transceiver.
      for (const t of trans.slice(0, 3)) {
        if (t.direction === "recvonly") t.direction = "sendrecv";
      }
      if (audioTrack) await trans[0].sender.replaceTrack(audioTrack);
      if (screenAudio) await trans[1].sender.replaceTrack(screenAudio);
      else await trans[1].sender.replaceTrack(null);
      if (video) await trans[2].sender.replaceTrack(video);
      else await trans[2].sender.replaceTrack(null);
    } catch (e) {
      console.warn(`[voice] could not bind local senders for ${peer.id}:`, e);
    }
    peer.sendersReady = true;
    this.applyPeerAudioParams(peer);
    void this.applyPeerVideoParams(peer);
  }

  private async flushCandidates(peer: Peer) {
    const list = peer.iceBuffer.markRemoteDescriptionReady();
    // Legacy pended list is superseded by the bounded IceCandidateBuffer; clear it.
    if (peer.pendingCandidates.length) peer.pendingCandidates.length = 0;
    for (const c of list) {
      try {
        await peer.pc.addIceCandidate(c);
      } catch (e) {
        if (!peer.closed) console.warn(`[voice] queued addIceCandidate failed for ${peer.id}:`, e);
      }
    }
  }

  // ------------------------------------------------------------ media quality

  /** Serialize getParameters/setParameters calls per sender to avoid transaction races. */
  private queueSender<T>(sender: RTCRtpSender, task: () => Promise<T>): Promise<T | null> {
    const prev = this.senderQueues.get(sender) ?? Promise.resolve();
    const run = prev.then(task, task);
    this.senderQueues.set(
      sender,
      run.then(
        () => undefined,
        () => undefined
      )
    );
    return run.catch((e) => {
      if (!this.senderWarned.has(sender)) {
        this.senderWarned.add(sender);
        console.warn("[voice] could not apply sender parameters:", e);
      }
      return null;
    });
  }

  /** Mic encoding max bitrate + priority for the selected voice profile (no renegotiation needed). */
  private applyPeerAudioParams(peer: Peer): void {
    const sender = peer.micSender;
    if (!sender || peer.closed) return;
    const prof = this.currentVoiceProfile();
    void this.queueSender(sender, async () => {
      const attempt = async (minimal: boolean) => {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) return false;
        const enc = params.encodings[0];
        enc.maxBitrate = prof.maxBitrate;
        if (!minimal) {
          enc.priority = prof.priority;
          (enc as any).networkPriority = prof.networkPriority;
        }
        await sender.setParameters(params);
        return true;
      };
      try {
        return await attempt(false);
      } catch {
        return attempt(true);
      }
    });
  }

  private applyAllAudioParams(): void {
    for (const peer of this.peers.values()) this.applyPeerAudioParams(peer);
  }

  /** Encoding parameters for the live share (or the tiny placeholder track when idle). */
  private currentVideoCfg(): { cfg: VideoEncoderCfg; scale: number } {
    const profile = this.appliedScreenProfile;
    const quality = this.appliedScreenQuality;
    if (this.screenSharing && this.screenVideoTrack && profile && quality) {
      const info = readCaptureInfo(this.screenVideoTrack.getSettings(), quality, profile);
      const scaled = encoderScaleDown({ width: info.width, height: info.height }, profile);
      const scale = scaled && scaled > 1 ? scaled : 1;
      return {
        scale,
        cfg: {
          maxBitrate: Math.round(profile.bitrateKbps * 1000),
          maxFramerate: profile.fps,
          scaleResolutionDownBy: scale,
          degradationPreference: profile.degradationPreference,
          priority: profile.preset === "low" ? "low" : "high",
        },
      };
    }
    return { scale: 1, cfg: PLACEHOLDER_VIDEO_CFG };
  }

  private setVideoSenderParams(sender: RTCRtpSender, cfg: VideoEncoderCfg): Promise<boolean> {
    return this.queueSender(sender, async () => {
      const apply = async (level: number) => {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) return false;
        const enc = params.encodings[0];
        enc.maxBitrate = cfg.maxBitrate;
        enc.maxFramerate = cfg.maxFramerate;
        enc.scaleResolutionDownBy = cfg.scaleResolutionDownBy;
        enc.priority = cfg.priority;
        if (level === 0) (params as any).degradationPreference = cfg.degradationPreference;
        if (level === 1) delete (params as any).degradationPreference;
        await sender.setParameters(params);
        return true;
      };
      try {
        return await apply(0);
      } catch {
        try {
          return await apply(1);
        } catch {
          return apply(2);
        }
      }
    }).then((r) => r === true);
  }

  private applyPeerVideoParams(peer: Peer): Promise<boolean> {
    const sender = peer.videoSender;
    if (!sender || peer.closed) return Promise.resolve(false);
    const { cfg } = this.currentVideoCfg();
    return this.setVideoSenderParams(sender, cfg);
  }

  /** Recompute encoder caps/scaling for every peer from the applied share profile. */
  private applyAllVideoParams(): Promise<unknown> {
    const { cfg, scale } = this.currentVideoCfg();
    this.appliedVideoScale = scale;
    const tasks: Promise<boolean>[] = [];
    for (const peer of this.peers.values()) {
      if (peer.closed || !peer.videoSender) continue;
      tasks.push(this.setVideoSenderParams(peer.videoSender, cfg));
    }
    return Promise.all(tasks);
  }

  private requestVoiceRenegotiate(peer: Peer): void {
    if (peer.closed) return;
    if (peer.initiator) {
      if (peer.makingOffer || peer.pc.signalingState !== "stable") return;
      void this.doOffer(peer);
    } else if (!peer.renegotiateRequested) {
      const sent = this.cb?.sendWs({
        type: "voice.signal",
        target: peer.id,
        payload: { kind: "renegotiate" },
      });
      peer.renegotiateRequested = Boolean(sent);
    }
  }

  private commitVoiceIfAllApplied(): void {
    if (!this.joinedChannelId) return;
    const selected = this.currentVoiceProfile().id;
    const ready = Array.from(this.peers.values()).filter((p) => !p.closed && p.sendersReady);
    if (!ready.every((p) => p.localProfile === selected)) return;
    this.pendingVoiceProfile = null;
    const ui = this.cb?.getUi();
    if (ui && ui.voiceProfileLive !== selected) {
      this.patch({ voiceProfileLive: selected });
    }
  }

  /** Called after a local offer/answer has been applied to a peer. */
  private completeVoiceApply(peer: Peer): void {
    if (!this.joinedChannelId || peer.closed) return;
    const selected = this.currentVoiceProfile().id;
    if (peer.localProfile !== selected) {
      // Stale local description (profile changed while negotiating): renegotiate.
      if (peer.localProfile !== null) this.requestVoiceRenegotiate(peer);
      return;
    }
    this.commitVoiceIfAllApplied();
  }

  /**
   * Live-apply max bitrate right away and renegotiate the Opus fmtp (stereo /
   * DTX / FEC / bitrate) without dropping the call. If renegotiation is not
   * possible, the selected profile stays pending and is clearly shown as
   * applying from the next connection.
   */
  private applyVoiceQualityChange(): void {
    this.applyAllAudioParams();
    if (!this.joinedChannelId) return;
    const selected = this.currentVoiceProfile().id;
    const ui = this.cb?.getUi();
    if (!ui) return;
    if (ui.voiceProfileLive === selected) {
      this.pendingVoiceProfile = null;
      this.commitVoiceIfAllApplied();
      return;
    }
    const ready = Array.from(this.peers.values()).filter((p) => !p.closed && p.sendersReady);
    if (ready.length === 0) {
      this.pendingVoiceProfile = null;
      this.patch({ voiceProfileLive: selected });
      return;
    }
    this.pendingVoiceProfile = selected;
    for (const peer of ready) {
      if (peer.localProfile !== selected) this.requestVoiceRenegotiate(peer);
    }
  }

  /** Public entry point used by the store after quality settings change. */
  async applyMediaQuality(): Promise<void> {
    if (!this.cb) return;
    this.applyVoiceQualityChange();
    if (this.screenSharing) {
      await this.enqueueScreenUpdate(false);
    }
  }

  private removePeer(peerId: string) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.closed = true;
    this.clearEncryptionTimer(peer);
    this.clearIceGatherTimer(peer);
    if (peer.restartTimer !== null) window.clearTimeout(peer.restartTimer);
    this.peers.delete(peerId);
    this.pendingSignals.delete(peerId);
    if (this.joinedChannelId) this.commitVoiceIfAllApplied();
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
      peer.pc.onnegotiationneeded = null;
      peer.pc.close();
    } catch {
      // ignore
    }
    if (peer.audioSource) {
      try {
        peer.audioSource.disconnect();
      } catch {
        // ignore
      }
    }
    if (peer.remoteAudioEl) {
      peer.remoteAudioEl.srcObject = null;
      peer.remoteAudioEl.remove();
    }
    if (peer.remoteScreenAudioEl) {
      peer.remoteScreenAudioEl.srcObject = null;
      peer.remoteScreenAudioEl.remove();
    }
    const ui = this.cb?.getUi();
    if (ui) {
      const speaking = { ...ui.speaking };
      delete speaking[peerId];
      const remoteScreens = { ...ui.remoteScreens };
      delete remoteScreens[peerId];
      const peerStates = { ...ui.peerStates };
      delete peerStates[peerId];
      const peerErrors = { ...ui.peerErrors };
      delete peerErrors[peerId];
      const peerEncryption = { ...ui.peerEncryption };
      delete peerEncryption[peerId];
      const peerMedia = { ...(ui.peerMedia ?? {}) };
      delete peerMedia[peerId];
      this.patch({ speaking, remoteScreens, peerStates, peerErrors, peerEncryption, peerMedia });
    }
  }

  private closeAllPeers() {
    for (const id of Array.from(this.peers.keys())) this.removePeer(id);
    this.pendingSignals.clear();
    this.stopMediaStatsLoop();
    if (this.audioContainer) {
      this.audioContainer.innerHTML = "";
    }
  }

  // ------------------------------------------------------------ media handling

  private handleRemoteTrack(peer: Peer, ev: RTCTrackEvent) {
    if (peer.closed) return;
    const trans = peer.pc.getTransceivers();
    const index = trans.indexOf(ev.transceiver);
    const kind = ev.track.kind;
    if (kind === "audio" && index === 0) {
      // Remote microphone.
      const stream = new MediaStream([ev.track]);
      peer.remoteAudioStream = stream;
      const el = this.createAudioElement(`mic-${peer.id}`, stream);
      peer.remoteAudioEl = el;
      this.attachRemoteAnalyser(peer, stream);
    } else if (kind === "audio" && index === 1) {
      // Remote screen-share audio.
      const stream = new MediaStream([ev.track]);
      peer.remoteScreenAudioEl = this.createAudioElement(`screen-audio-${peer.id}`, stream);
    } else if (kind === "video") {
      const stream = new MediaStream([ev.track]);
      peer.remoteVideoStream = stream;
      this.publishRemoteScreens();
    }
  }

  private ensureAudioContainer(): HTMLDivElement {
    if (this.audioContainer && document.body.contains(this.audioContainer)) return this.audioContainer;
    const div = document.createElement("div");
    div.id = "siow-remote-audio";
    div.style.display = "none";
    document.body.appendChild(div);
    this.audioContainer = div;
    return div;
  }

  private createAudioElement(key: string, stream: MediaStream): HTMLAudioElement {
    const container = this.ensureAudioContainer();
    const old = container.querySelector<HTMLAudioElement>(`audio[data-key="${key}"]`);
    if (old) old.remove();
    const el = document.createElement("audio");
    el.dataset.key = key;
    el.autoplay = true;
    el.setAttribute("playsinline", "true");
    el.srcObject = stream;
    el.muted = this.deafened;
    el.volume = 1;
    container.appendChild(el);
    this.applyOutputToElement(el);
    el.play().catch((e) => console.warn("[voice] remote audio play failed:", e));
    return el;
  }

  private applyOutputToElement(el: HTMLMediaElement) {
    const sink = this.outputDeviceId;
    const anyEl = el as any;
    if (typeof anyEl.setSinkId === "function") {
      anyEl.setSinkId(sink || "").catch((e: unknown) => {
        if (sink) console.warn("[voice] setSinkId failed:", e);
      });
    }
  }

  private publishRemoteScreens() {
    const map: Record<string, MediaStream> = {};
    for (const [id, peer] of this.peers) {
      if (peer.remoteVideoStream) map[id] = peer.remoteVideoStream;
    }
    this.patch({ remoteScreens: map });
  }

  // ------------------------------------------------- ICE gathering + media stats

  private zeroRtpCounters(): PeerRtpCounters {
    return {
      bytesSent: 0,
      bytesReceived: 0,
      packetsLost: 0,
      jitterMs: 0,
      packetLoss: null,
      throughputKbps: null,
    };
  }

  private clearIceGatherTimer(peer: Peer) {
    if (peer.iceGatherTimeoutTimer !== null) {
      window.clearTimeout(peer.iceGatherTimeoutTimer);
      peer.iceGatherTimeoutTimer = null;
    }
  }

  private beginPeerIceGathering(peer: Peer) {
    if (peer.closed) return;
    this.clearIceGatherTimer(peer);
    peer.iceGatherStartedAt = Date.now();
    peer.iceGatherMs = null;
    peer.iceGathering = "pending";
    peer.iceGatherEvaluated = false;
    peer.gatheredCandidates = [];
    peer.iceGatherError = null;
    peer.iceGatherErrorCode = null;
    peer.mediaFailureReported = null;
    const timer = window.setTimeout(() => {
      peer.iceGatherTimeoutTimer = null;
      if (peer.closed) return;
      this.evaluatePeerIceGathering(peer, { timedOut: true });
    }, ICE_GATHER_TIMEOUT_MS);
    peer.iceGatherTimeoutTimer = timer;
    this.refreshPeerMediaIce(peer);
  }

  private evaluatePeerIceGathering(
    peer: Peer,
    opts: { failed?: boolean; errorCode?: number; endOfCandidates?: boolean; timedOut?: boolean }
  ) {
    if (peer.closed) return;
    const startedAt = peer.iceGatherStartedAt ?? peer.createdAt;
    const elapsed = Math.max(0, Date.now() - startedAt);
    const resolved = Boolean(opts.endOfCandidates || opts.timedOut);
    // A TURN allocation error (701) must not hide working host/srflx paths; keep
    // the error string for diagnostics and evaluate only when nothing else exists.
    const relayOnlyError =
      Boolean(opts.failed) &&
      opts.errorCode === 701 &&
      peer.gatheredCandidates.length > 0;
    const result = evaluateIceGathering({
      elapsedMs: resolved ? Math.max(elapsed, ICE_GATHER_TIMEOUT_MS) : elapsed,
      timeoutMs: ICE_GATHER_TIMEOUT_MS,
      candidates: peer.gatheredCandidates,
      failed: Boolean(opts.failed && !relayOnlyError),
      errorCode: opts.errorCode,
    });
    peer.iceGathering = result.status;
    if (result.status === "pending") {
      this.refreshPeerMediaIce(peer);
      return;
    }
    const terminal = result.status === "complete" || result.status === "timeout" || result.status === "failed" || result.status === "udp_blocked";
    if (!terminal) return;
    if (!peer.iceGatherEvaluated || peer.iceGatherMs === null) {
      peer.iceGatherMs = elapsed;
    }
    peer.iceGatherEvaluated = true;
    this.clearIceGatherTimer(peer);
    if (result.status === "failed" || result.status === "timeout") {
      this.recordPeerIceFailure(peer, result.failure ?? "ice", `ice_gathering_${result.status}`);
    }
    this.refreshPeerMediaIce(peer);
  }

  private refreshPeerMediaIce(peer: Peer) {
    if (peer.closed) return;
    const prev = peer.mediaLast;
    const now = Date.now();
    const pc = peer.pc;
    const media: PeerMediaDiagnostics = {
      peerId: peer.id,
      iceConnectionState: String(pc.iceConnectionState ?? "unknown"),
      connectionState: String(pc.connectionState ?? "unknown"),
      selectedPair: prev?.selectedPair ?? null,
      transport: prev?.transport ?? null,
      localCandidateType: prev?.localCandidateType ?? null,
      remoteCandidateType: prev?.remoteCandidateType ?? null,
      candidateProtocol: prev?.candidateProtocol ?? null,
      iceGathering: peer.iceGathering,
      iceGatheringMs: peer.iceGatherMs,
      iceGatherError: peer.iceGatherError,
      restartCount: peer.iceRestarts,
      mediaVerified: prev?.mediaVerified ?? false,
      audio: prev?.audio ?? this.zeroRtpCounters(),
      video: prev?.video ?? this.zeroRtpCounters(),
      lastRtpAt: prev?.lastRtpAt ?? null,
      lastError: peer.iceGatherError ?? prev?.lastError ?? null,
      updatedAt: now,
    };
    this.publishPeerMedia(peer, media);
  }

  private publishPeerMedia(peer: Peer, media: PeerMediaDiagnostics) {
    if (peer.closed) return;
    peer.mediaLast = media;
    const ui = this.cb?.getUi();
    if (!ui) return;
    this.patch({ peerMedia: { ...(ui.peerMedia ?? {}), [peer.id]: media } });
  }

  private recordPeerIceFailure(peer: Peer, failure: string, detail: string) {
    if (peer.closed) return;
    const key = `${failure}:${detail}`;
    if (peer.mediaFailureReported === key) return;
    peer.mediaFailureReported = key;
    const transport: TransportId = peer.mediaLast?.transport ?? "webrtc-p2p-udp";
    recordMediaObservation("voice", transport, {
      ok: false,
      failure: failure === "timeout" ? "timeout" : failure === "relay_unavailable" ? "relay_unavailable" : "ice",
      timeout: failure === "timeout",
      instability: peer.iceRestarts,
      detail,
    });
  }

  private ensureMediaStatsLoop() {
    if (this.mediaStatsTimer !== null) return;
    this.mediaStatsTimer = window.setInterval(() => {
      void this.pollPeerMedia();
    }, MEDIA_STATS_INTERVAL_MS);
  }

  private stopMediaStatsLoop() {
    if (this.mediaStatsTimer !== null) {
      window.clearInterval(this.mediaStatsTimer);
      this.mediaStatsTimer = null;
    }
  }

  private async pollPeerMedia() {
    if (this.mediaPollBusy) return;
    const list = Array.from(this.peers.values()).filter((p) => !p.closed);
    if (list.length === 0) {
      this.stopMediaStatsLoop();
      return;
    }
    this.mediaPollBusy = true;
    try {
      for (const peer of list) {
        if (peer.closed || peer.mediaStatsBusy) continue;
        peer.mediaStatsBusy = true;
        try {
          await this.pollPeerMediaOne(peer);
        } finally {
          peer.mediaStatsBusy = false;
        }
      }
    } finally {
      this.mediaPollBusy = false;
    }
  }

  private async pollPeerMediaOne(peer: Peer) {
    if (peer.closed || typeof peer.pc.getStats !== "function") return;
    let report: RTCStatsReport;
    try {
      report = await peer.pc.getStats();
    } catch {
      return;
    }
    if (peer.closed) return;
    const parsed = parsePeerMediaReport(report);
    this.publishPeerEncryption(peer, parsed.encryption);

    const now = Date.now();
    const prev = peer.rtpPrev;
    const dtSec = prev ? Math.max(0.001, (now - prev.at) / 1000) : 0;
    const audioPackets = parsed.audio.packetsSent + parsed.audio.packetsReceived;
    const audioBytes = parsed.audio.bytesSent + parsed.audio.bytesReceived;
    const videoPackets = parsed.video.packetsSent + parsed.video.packetsReceived;
    const videoBytes = parsed.video.bytesSent + parsed.video.bytesReceived;

    const audioDeltaBytes = prev ? Math.max(0, audioBytes - prev.audioBytes) : 0;
    const videoDeltaBytes = prev ? Math.max(0, videoBytes - prev.videoBytes) : 0;
    const audioDeltaLost = prev ? Math.max(0, parsed.audio.packetsLost - prev.audioLost) : 0;
    const audioDeltaRecv = prev ? Math.max(0, parsed.audio.packetsReceived - prev.audioReceived) : 0;
    const videoDeltaLost = prev ? Math.max(0, parsed.video.packetsLost - prev.videoLost) : 0;
    const videoDeltaRecv = prev ? Math.max(0, parsed.video.packetsReceived - prev.videoReceived) : 0;
    const lossRatio = (lost: number, received: number): number | null => {
      const total = lost + received;
      return total > 0 ? Math.min(1, lost / total) : null;
    };
    const audioLoss = lossRatio(audioDeltaLost, audioDeltaRecv);
    const videoLoss = lossRatio(videoDeltaLost, videoDeltaRecv);
    const audioThroughput = prev && dtSec > 0 ? (audioDeltaBytes * 8) / (dtSec * 1000) : null;
    const videoThroughput = prev && dtSec > 0 ? (videoDeltaBytes * 8) / (dtSec * 1000) : null;

    const audio: PeerRtpCounters = {
      bytesSent: parsed.audio.bytesSent,
      bytesReceived: parsed.audio.bytesReceived,
      packetsLost: parsed.audio.packetsLost,
      jitterMs: parsed.audio.jitterMs,
      packetLoss: audioLoss,
      throughputKbps: audioThroughput,
    };
    const video: PeerRtpCounters = {
      bytesSent: parsed.video.bytesSent,
      bytesReceived: parsed.video.bytesReceived,
      packetsLost: parsed.video.packetsLost,
      jitterMs: parsed.video.jitterMs,
      packetLoss: videoLoss,
      throughputKbps: videoThroughput,
    };

    const totalPackets = audioPackets + videoPackets;
    const totalBytes = audioBytes + videoBytes;
    const mediaVerified = totalPackets > 0 && totalBytes > 0;
    const progressed =
      mediaVerified &&
      (!prev || totalPackets > prev.audioPackets + prev.videoPackets || totalBytes > prev.audioBytes + prev.videoBytes);
    const lastRtpAt = progressed ? now : peer.mediaLast?.lastRtpAt ?? (mediaVerified ? now : null);

    peer.rtpPrev = {
      at: now,
      audioBytes,
      audioPackets,
      audioLost: parsed.audio.packetsLost,
      audioReceived: parsed.audio.packetsReceived,
      videoBytes,
      videoPackets,
      videoLost: parsed.video.packetsLost,
      videoReceived: parsed.video.packetsReceived,
    };

    const link = this.linkState(peer);
    const transport = parsed.mediaTransport;
    const screenActive = Boolean(this.room.sharer_user_id) || this.screenSharing;
    let lastError: string | null = peer.iceGatherError;

    if (link === "failed" || parsed.candidatePairFailed) {
      lastError = parsed.candidatePairFailed ? "candidate_pair_failed" : "ice_failed";
      const key = `media_failed:${link}:${parsed.selectedPairState ?? ""}:${transport ?? "unknown"}`;
      if (peer.mediaFailureReported !== key) {
        peer.mediaFailureReported = key;
        const t: TransportId = transport ?? "webrtc-p2p-udp";
        recordMediaObservation("voice", t, {
          ok: false,
          failure: "ice",
          instability: peer.iceRestarts,
          detail: lastError,
        });
        if (screenActive) {
          recordMediaObservation("screen", t, {
            ok: false,
            failure: "ice",
            instability: peer.iceRestarts,
            detail: lastError,
          });
        }
      }
    } else if (link === "connected" && progressed) {
      // Only fresh RTP progress clears a previously reported media failure;
      // frozen cumulative counters must not masquerade as recovery.
      peer.mediaFailureReported = null;
    }

    if (transport && link === "connected") {
      const audioProgressed =
        audioPackets > 0 &&
        audioBytes > 0 &&
        (!prev || audioPackets > prev.audioPackets || audioBytes > prev.audioBytes);
      const videoProgressed =
        videoPackets > 0 &&
        videoBytes > 0 &&
        (!prev || videoPackets > prev.videoPackets || videoBytes > prev.videoBytes);
      if (audioProgressed) {
        recordMediaObservation("voice", transport, {
          ok: true,
          latencyMs: parsed.rttMs ?? undefined,
          jitterMs: parsed.audio.jitterMs,
          packetLoss: audioLoss ?? undefined,
          throughputKbps: audioThroughput ?? undefined,
          bytes: audioBytes,
          packets: audioPackets,
          instability: peer.iceRestarts,
          detail: "rtp audio verified",
        });
      }
      if (videoProgressed && screenActive) {
        recordMediaObservation("screen", transport, {
          ok: true,
          latencyMs: parsed.rttMs ?? undefined,
          jitterMs: parsed.video.jitterMs,
          packetLoss: videoLoss ?? undefined,
          throughputKbps: videoThroughput ?? undefined,
          bytes: videoBytes,
          packets: videoPackets,
          instability: peer.iceRestarts,
          detail: "rtp video verified",
        });
      }
    }

    // Connected but RTP counters stopped advancing: record one bounded failure
    // observation and request the single allowed stall restart.
    const stalled =
      link === "connected" && mediaVerified && lastRtpAt !== null && now - lastRtpAt >= MEDIA_STALL_MS;
    if (stalled) {
      lastError = "rtp_stall";
      const t: TransportId = transport ?? "webrtc-p2p-udp";
      const stallKey = `rtp_stall:${t}`;
      if (peer.mediaFailureReported !== stallKey) {
        peer.mediaFailureReported = stallKey;
        recordMediaObservation("voice", t, {
          ok: false,
          failure: "timeout",
          timeout: true,
          instability: peer.iceRestarts,
          detail: "rtp_stall",
        });
        if (screenActive) {
          recordMediaObservation("screen", t, {
            ok: false,
            failure: "timeout",
            timeout: true,
            instability: peer.iceRestarts,
            detail: "rtp_stall",
          });
        }
      }
      if (
        shouldRestartForMediaStall({
          now,
          lastRtpAt,
          mediaVerified,
          linked: true,
          mediaStallRestarts: peer.mediaStallRestarts,
          iceRestarts: peer.iceRestarts,
          stallMs: MEDIA_STALL_MS,
        })
      ) {
        peer.mediaStallRestarts += 1;
        this.attemptRestart(peer);
        // beginPeerIceGathering clears the failure marker for the new ice round;
        // keep the stall dedupe until real RTP progress is observed.
        peer.mediaFailureReported = stallKey;
      }
    }

    const media: PeerMediaDiagnostics = {
      peerId: peer.id,
      iceConnectionState: String(peer.pc.iceConnectionState ?? "unknown"),
      connectionState: String(peer.pc.connectionState ?? "unknown"),
      selectedPair: parsed.selectedPair,
      transport,
      localCandidateType: parsed.localCandidateType,
      remoteCandidateType: parsed.remoteCandidateType,
      candidateProtocol: parsed.candidateProtocol,
      iceGathering: peer.iceGathering,
      iceGatheringMs: peer.iceGatherMs,
      iceGatherError: peer.iceGatherError,
      restartCount: peer.iceRestarts,
      mediaVerified,
      audio,
      video,
      lastRtpAt,
      lastError,
      updatedAt: now,
    };
    this.publishPeerMedia(peer, media);
  }

  private handleNetworkResume() {
    if (!this.cb || this.peers.size === 0) return;
    for (const peer of Array.from(this.peers.values())) {
      if (peer.closed) continue;
      const state = this.linkState(peer);
      // A network change gives ICE a fresh recovery budget, but live paths are
      // kept untouched until ICE itself reports failure/disconnect.
      if (state === "failed" || state === "disconnected") {
        peer.iceRestarts = 0;
        peer.mediaStallRestarts = 0;
        peer.mediaFailureReported = null;
        if (state === "failed") {
          this.attemptRestart(peer);
        } else if (peer.restartTimer === null) {
          peer.restartTimer = window.setTimeout(() => {
            peer.restartTimer = null;
            if (peer.closed) return;
            const s = this.linkState(peer);
            if (s === "disconnected" || s === "failed") this.attemptRestart(peer);
          }, 500);
        }
      } else if (state === "connected") {
        // Phase 2 probe: refresh media/ICE stats immediately after resume.
        void this.pollPeerMediaOne(peer);
      }
    }
  }

  // ------------------------------------------------------------- connection health

  private clearEncryptionTimer(peer: Peer) {
    if (peer.encryptionTimer !== null) {
      window.clearTimeout(peer.encryptionTimer);
      peer.encryptionTimer = null;
    }
  }

  private publishPeerEncryption(peer: Peer, info: PeerMediaEncryption) {
    if (peer.closed) return;
    const prev = peer.encryptionLast;
    if (
      prev &&
      prev.status === info.status &&
      prev.dtlsState === info.dtlsState &&
      prev.srtpCipher === info.srtpCipher &&
      prev.dtlsCipher === info.dtlsCipher &&
      prev.tlsVersion === info.tlsVersion
    ) {
      return;
    }
    peer.encryptionLast = info;
    const ui = this.cb?.getUi();
    if (!ui) return;
    this.patch({ peerEncryption: { ...ui.peerEncryption, [peer.id]: info } });
  }

  private scheduleEncryptionCheck(peer: Peer, delayMs: number) {
    if (peer.closed) return;
    this.clearEncryptionTimer(peer);
    peer.encryptionTimer = window.setTimeout(() => {
      peer.encryptionTimer = null;
      void this.runEncryptionCheck(peer);
    }, delayMs);
  }

  private async runEncryptionCheck(peer: Peer) {
    if (peer.closed) return;
    const info = await inspectDtlsSrtp(peer.pc);
    if (peer.closed) return;
    peer.encryptionAttempts += 1;
    this.publishPeerEncryption(peer, info);
    const state = this.linkState(peer);
    const retryable = info.status === "pending" || (info.status === "unverified" && peer.encryptionAttempts < 5);
    if (retryable && (state === "connected" || state === "connecting")) {
      const delay = [300, 700, 1500, 2500, 4000][Math.min(peer.encryptionAttempts - 1, 4)];
      this.scheduleEncryptionCheck(peer, delay);
    }
  }

  private handleConnectionState(peer: Peer) {
    if (peer.closed) return;
    const state = this.linkState(peer);
    const ui = this.cb?.getUi();
    if (ui && ui.peerStates[peer.id] !== state) {
      this.patch({ peerStates: { ...ui.peerStates, [peer.id]: state } });
    }
    if (state === "connected") {
      if (!peer.encryptionProbeStarted) {
        // Confirm DTLS-SRTP on the live transport once the peer connects.
        peer.encryptionProbeStarted = true;
        peer.encryptionAttempts = 0;
        this.scheduleEncryptionCheck(peer, 0);
      }
      peer.iceRestarts = 0;
      peer.mediaStallRestarts = 0;
      peer.mediaFailureReported = null;
      if (peer.restartTimer !== null) {
        window.clearTimeout(peer.restartTimer);
        peer.restartTimer = null;
      }
      this.refreshPeerMediaIce(peer);
      const cur = this.cb?.getUi();
      if (cur && cur.peerErrors[peer.id]) {
        const next = { ...cur.peerErrors };
        delete next[peer.id];
        this.patch({ peerErrors: next });
      }
      // Re-assert encoding caps now that both sides are fully negotiated. If a
      // live voice-profile change could not renegotiate earlier, retry once.
      this.applyPeerAudioParams(peer);
      void this.applyPeerVideoParams(peer);
      const selected = this.currentVoiceProfile().id;
      if (peer.sendersReady && peer.localProfile !== selected) {
        peer.renegotiateRequested = false;
        this.requestVoiceRenegotiate(peer);
      }
      return;
    }
    if (state === "failed") {
      peer.encryptionProbeStarted = false;
      this.refreshPeerMediaIce(peer);
      this.attemptRestart(peer);
    } else if (state === "disconnected") {
      peer.encryptionProbeStarted = false;
      if (peer.restartTimer === null) {
        peer.restartTimer = window.setTimeout(() => {
          peer.restartTimer = null;
          if (peer.closed) return;
          const s = this.linkState(peer);
          if (s === "disconnected" || s === "failed") this.attemptRestart(peer);
        }, 3500);
      }
    }
  }

  private attemptRestart(peer: Peer) {
    if (peer.closed) return;
    if (peer.iceRestarts >= 2) {
      this.setPeerError(peer.id, "ice_failed");
      return;
    }
    peer.iceRestarts += 1;
    this.beginPeerIceGathering(peer);
    if (peer.initiator) {
      try {
        peer.pc.restartIce();
      } catch {
        // ignore
      }
      void this.doOffer(peer);
    } else {
      this.sendSignal(peer.id, { kind: "restart" });
    }
  }

  private setPeerError(peerId: string, code: string) {
    const ui = this.cb?.getUi();
    if (!ui) return;
    this.patch({ peerErrors: { ...ui.peerErrors, [peerId]: code } });
  }

  retryPeer(peerId: string) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const ui = this.cb?.getUi();
    if (ui?.peerErrors[peerId]) {
      const next = { ...ui.peerErrors };
      delete next[peerId];
      this.patch({ peerErrors: next });
    }
    peer.iceRestarts = 0;
    peer.mediaStallRestarts = 0;
    peer.mediaFailureReported = null;
    this.attemptRestart(peer);
  }

  // ------------------------------------------------------------- microphone

  private async ensureAudioContext() {
    if (!this.audioCtx) {
      const Ctor: typeof AudioContext | undefined =
        (window as any).AudioContext || (window as any).webkitAudioContext;
      if (Ctor) {
        try {
          this.audioCtx = new Ctor();
        } catch {
          this.audioCtx = null;
        }
      }
    }
  }

  private async resumeAudioContext() {
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch {
        // ignore
      }
    }
  }

  private ensurePlaceholderTracks() {
    // Silent audio track used to keep the screen-audio transceiver alive.
    if (!this.silentTrack && this.audioCtx) {
      try {
        const dest = this.audioCtx.createMediaStreamDestination();
        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();
        gain.gain.value = 0;
        osc.frequency.value = 220;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        this.silentNodes = { osc, gain };
        this.silentTrack = dest.stream.getAudioTracks()[0] ?? null;
      } catch (e) {
        console.warn("[voice] could not create silent track:", e);
      }
    }
    // Tiny black placeholder video keeps the video transceiver active so screen
    // sharing can start/stop with replaceTrack() and no renegotiation.
    if (!this.placeholderTrack) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d");
        const paint = () => {
          if (!ctx) return;
          ctx.fillStyle = "#000000";
          ctx.fillRect(0, 0, 32, 32);
        };
        paint();
        const anyCanvas = canvas as any;
        if (typeof anyCanvas.captureStream === "function") {
          const stream: MediaStream = anyCanvas.captureStream(1);
          const track = stream.getVideoTracks()[0] ?? null;
          this.placeholderCanvas = canvas;
          this.placeholderTrack = track;
          if (track) {
            this.placeholderTimer = window.setInterval(paint, 500);
          }
        }
      } catch (e) {
        console.warn("[voice] placeholder video unavailable:", e);
        this.placeholderTrack = null;
      }
    }
  }

  private async acquireMic(pref: string): Promise<{ stream: MediaStream; track: MediaStreamTrack } | null> {
    const md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== "function") {
      this.patch({ localError: "micUnsupported" });
      return null;
    }
    const base: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    let stream: MediaStream | null = null;
    let lastError: any = null;
    if (pref) {
      try {
        stream = await md.getUserMedia({ audio: { ...base, deviceId: { exact: pref } }, video: false });
      } catch (e) {
        lastError = e;
        const name = (e as DOMException)?.name;
        // Device disappeared: fall back to the default microphone.
        if (name === "OverconstrainedError" || name === "NotFoundError" || name === "DevicesNotFoundError") {
          stream = null;
        } else {
          this.patch({ localError: this.classifyMicError(e) });
          return null;
        }
      }
    }
    if (!stream) {
      try {
        stream = await md.getUserMedia({ audio: base, video: false });
      } catch (e) {
        lastError = e;
        this.patch({ localError: this.classifyMicError(e) });
        return null;
      }
    }
    const track = stream.getAudioTracks()[0];
    if (!track) {
      this.patch({ localError: "noMic" });
      return null;
    }
    void lastError;
    return { stream, track };
  }

  private classifyMicError(e: unknown): string {
    const name = (e as DOMException)?.name ?? "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "micDenied";
    if (name === "NotFoundError" || name === "DevicesNotFoundError") return "noMic";
    if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "micBusy";
    return "micFailed";
  }

  private async ensureMic(): Promise<boolean> {
    const pref = this.cb?.getSettings().audio?.inputId ?? "";
    const acquired = await this.acquireMic(pref);
    if (!acquired) return false;
    this.micStream = acquired.stream;
    this.micTrack = acquired.track;
    this.appliedInputPref = pref;
    this.micTrack.enabled = !(this.mutedPref || this.deafened);
    this.attachLocalAnalyser();
    this.patch({ muted: this.mutedPref, deafened: this.deafened, localError: null });
    return true;
  }

  private attachLocalAnalyser() {
    if (!this.audioCtx || !this.micStream) return;
    try {
      if (this.micSource) this.micSource.disconnect();
      this.micSource = this.audioCtx.createMediaStreamSource(this.micStream);
      this.micAnalyser = this.audioCtx.createAnalyser();
      this.micAnalyser.fftSize = SPEAKING_FFT_SIZE;
      this.micAnalyser.smoothingTimeConstant = 0.4;
      this.micSource.connect(this.micAnalyser);
    } catch (e) {
      console.warn("[voice] local analyser failed:", e);
      this.micAnalyser = null;
    }
  }

  private attachRemoteAnalyser(peer: Peer, stream: MediaStream) {
    if (!this.audioCtx) return;
    try {
      if (peer.audioSource) peer.audioSource.disconnect();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = SPEAKING_FFT_SIZE;
      analyser.smoothingTimeConstant = 0.4;
      source.connect(analyser);
      peer.audioSource = source;
      peer.audioAnalyser = analyser;
    } catch (e) {
      console.warn("[voice] remote analyser failed:", e);
    }
  }

  async applyAudioSettings() {
    if (!this.cb) return;
    const audio = this.cb.getSettings().audio;
    const out = audio?.outputId ?? "";
    if (out !== this.outputDeviceId) {
      this.outputDeviceId = out;
      if (this.audioContainer) {
        for (const el of Array.from(this.audioContainer.querySelectorAll("audio"))) {
          this.applyOutputToElement(el as HTMLMediaElement);
        }
      }
    }
    const pref = audio?.inputId ?? "";
    if ((this.joinedChannelId || this.awaitingJoin) && this.micTrack && pref !== this.appliedInputPref) {
      await this.switchMicrophone(pref);
    }
  }

  private async switchMicrophone(pref: string) {
    const acquired = await this.acquireMic(pref);
    if (!acquired) return;
    const oldTrack = this.micTrack;
    const oldStream = this.micStream;
    this.micStream = acquired.stream;
    this.micTrack = acquired.track;
    this.appliedInputPref = pref;
    this.micTrack.enabled = !(this.mutedPref || this.deafened);
    this.attachLocalAnalyser();
    for (const peer of this.peers.values()) {
      if (peer.closed || !peer.micSender) continue;
      try {
        await peer.micSender.replaceTrack(this.micTrack);
      } catch (e) {
        console.warn(`[voice] could not switch microphone for ${peer.id}:`, e);
      }
    }
    if (oldTrack) oldTrack.stop();
    void oldStream;
    this.patch({ localError: null, muted: this.mutedPref });
  }

  // --------------------------------------------------------------- mute/deafen

  toggleMute() {
    this.mutedPref = !this.mutedPref;
    this.applyMicEnabled();
    this.patch({ muted: this.mutedPref });
    this.sendVoiceState();
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    this.applyMicEnabled();
    this.applyDeafen();
    this.patch({ deafened: this.deafened });
    this.sendVoiceState();
  }

  private applyMicEnabled() {
    if (this.micTrack) this.micTrack.enabled = !(this.mutedPref || this.deafened);
  }

  private applyDeafen() {
    for (const peer of this.peers.values()) {
      if (peer.remoteAudioEl) peer.remoteAudioEl.muted = this.deafened;
      if (peer.remoteScreenAudioEl) peer.remoteScreenAudioEl.muted = this.deafened;
    }
  }

  private sendVoiceState() {
    this.cb?.sendWs({
      type: "voice.state",
      muted: this.mutedPref || this.deafened,
      deafened: this.deafened,
    });
  }

  // ----------------------------------------------------------------- speaking

  private startSpeakingLoop() {
    if (this.speakingTimer !== null) return;
    this.speakingTimer = window.setInterval(() => this.pollSpeaking(), SPEAKING_POLL_MS);
  }

  private stopSpeakingLoop() {
    if (this.speakingTimer !== null) {
      window.clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }
    this.speaking = { speaking: {}, speakingSince: {} };
  }

  private pollSpeaking() {
    const ui = this.cb?.getUi();
    if (!ui) return;
    const myId = this.cb!.getMyId();
    if (!this.speakingBuf || this.speakingBuf.length !== SPEAKING_FFT_SIZE) {
      this.speakingBuf = new Float32Array(new ArrayBuffer(SPEAKING_FFT_SIZE * 4));
    }
    const buf = this.speakingBuf;
    const now = performance.now();
    const active: Record<string, boolean> = {};

    const localActive = this.micAnalyser ? this.rmsAbove(this.micAnalyser, buf) : false;
    active[myId] = localActive && !this.mutedPref && !this.deafened;
    for (const [id, peer] of this.peers) {
      if (peer.audioAnalyser) active[id] = this.rmsAbove(peer.audioAnalyser, buf);
    }

    // Apply hold time and mute state.
    const mutedSet = new Set(ui.members.filter((m) => m.muted).map((m) => m.user.id));
    const nextSpeaking: Record<string, boolean> = {};
    const nextSince = { ...this.speaking.speakingSince };
    const ids = new Set<string>([myId, ...Array.from(this.peers.keys())]);
    for (const id of ids) {
      let isActive = Boolean(active[id]);
      if (id === myId && (this.mutedPref || this.deafened)) isActive = false;
      if (id !== myId && mutedSet.has(id)) isActive = false;
      if (isActive) nextSince[id] = now;
      const held = nextSince[id] !== undefined && now - nextSince[id] < SPEAKING_HOLD_MS;
      nextSpeaking[id] = Boolean(isActive || held);
    }
    // Remove stale entries.
    for (const id of Object.keys(nextSince)) {
      if (!ids.has(id)) delete nextSince[id];
    }
    const prev = this.speaking.speaking;
    let changed = Object.keys(prev).length !== Object.keys(nextSpeaking).length;
    if (!changed) {
      for (const id of Object.keys(nextSpeaking)) {
        if (Boolean(prev[id]) !== Boolean(nextSpeaking[id])) {
          changed = true;
          break;
        }
      }
    }
    this.speaking = { speaking: nextSpeaking, speakingSince: nextSince };
    if (changed) this.patch({ speaking: nextSpeaking });
  }

  private rmsAbove(analyser: AnalyserNode, buf: Float32Array<ArrayBuffer>): boolean {
    try {
      let data = buf;
      if (data.length !== analyser.fftSize) {
        data = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        this.speakingBuf = data;
      }
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      return rms > SPEAKING_THRESHOLD;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------- screen share

  private currentScreenQuality(): ScreenShareQuality {
    return sanitizeScreenShareQuality(this.cb?.getSettings().mediaQuality?.screenShare);
  }

  private async requestDisplayStream(
    includeAudio: boolean,
    quality: ScreenShareQuality
  ): Promise<{ stream: MediaStream } | { error: unknown }> {
    const md = navigator.mediaDevices as MediaDevices & { getDisplayMedia?: (c?: any) => Promise<MediaStream> };
    const audio = includeAudio
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : false;
    try {
      return { stream: await md.getDisplayMedia!({ video: screenVideoConstraints(quality), audio } as any) };
    } catch (e) {
      const name = (e as DOMException)?.name ?? "";
      // Some browsers reject resolution constraints on display capture: retry
      // with a plain request and let encoder scaling cap the outgoing video.
      if (name === "OverconstrainedError" || name === "TypeError" || name === "NotSupportedError") {
        try {
          return { stream: await md.getDisplayMedia!({ video: true, audio } as any) };
        } catch (e2) {
          return { error: e2 };
        }
      }
      return { error: e };
    }
  }

  private reportShareError(e: unknown) {
    const name = (e as DOMException)?.name ?? "";
    if (name === "NotAllowedError" || name === "AbortError" || name === "PermissionDeniedError") {
      this.patch({ shareError: "shareDenied" });
    } else if (name === "NotFoundError") {
      this.patch({ shareError: "shareNoSource" });
    } else if (name === "NotSupportedError" || name === "TypeError") {
      this.patch({ shareError: "shareUnsupported" });
    } else {
      this.patch({ shareError: `shareFailed:${name || String(e)}` });
    }
  }

  private stopStreamTracks(stream: MediaStream | null) {
    if (!stream) return;
    for (const t of stream.getTracks()) {
      try {
        t.stop();
      } catch {
        // ignore
      }
    }
  }

  private clearScreenNoticeTimer() {
    if (this.screenNoticeTimer !== null) {
      window.clearTimeout(this.screenNoticeTimer);
      this.screenNoticeTimer = null;
    }
  }

  private clearScreenTimers() {
    if (this.screenQualityTimer !== null) {
      window.clearInterval(this.screenQualityTimer);
      this.screenQualityTimer = null;
    }
    this.clearScreenNoticeTimer();
  }

  private showScreenNotice(code: string, autoHideMs: number | null) {
    this.clearScreenNoticeTimer();
    this.patch({ screenNotice: code });
    if (autoHideMs !== null) {
      this.screenNoticeTimer = window.setTimeout(() => {
        this.screenNoticeTimer = null;
        if (this.screenSharing) this.patch({ screenNotice: null });
      }, autoHideMs);
    }
  }

  /** Invalidate an in-flight screen picker or capture restart (leaving voice, ws drop). */
  private cancelPendingShare() {
    this.screenShareEpoch += 1;
    this.screenStarting = false;
    this.screenRestarting = false;
    this.clearScreenTimers();
    this.patch({ screenCapture: null, screenNotice: null });
  }

  private startScreenQualityTimer() {
    if (this.screenQualityTimer !== null) window.clearInterval(this.screenQualityTimer);
    this.screenQualityTimer = window.setInterval(() => this.tickScreenShare(), 1000);
  }

  private tickScreenShare() {
    if (!this.screenSharing || !this.screenVideoTrack) return;
    const { cfg, scale } = this.currentVideoCfg();
    if (Math.abs(scale - this.appliedVideoScale) > 0.001) {
      this.appliedVideoScale = scale;
      for (const peer of this.peers.values()) {
        if (!peer.closed && peer.videoSender) void this.setVideoSenderParams(peer.videoSender, cfg);
      }
    }
    this.publishScreenCapture();
  }

  private readAppliedCapture(): ScreenCaptureInfo | null {
    const track = this.screenVideoTrack;
    const profile = this.appliedScreenProfile;
    const quality = this.appliedScreenQuality;
    if (!track || !profile || !quality) return null;
    return readCaptureInfo(track.getSettings(), quality, profile, this.appliedVideoScale);
  }

  private publishScreenCapture() {
    const info = this.readAppliedCapture();
    if (!info) return;
    const current = this.cb?.getUi().screenCapture ?? null;
    if (!captureInfoEqual(current, info)) this.patch({ screenCapture: info });
  }

  private watchScreenTrack(track: MediaStreamTrack) {
    track.addEventListener("ended", () => {
      if (this.screenSharing && this.screenVideoTrack === track) this.stopScreenShare(true);
    });
  }

  async startScreenShare(includeAudio: boolean) {
    if (this.screenSharing || this.screenStarting) return;
    if (!this.joinedChannelId || !this.cb?.getUi().joined) {
      this.patch({ shareError: "notInVoice" });
      return;
    }
    const ui = this.cb.getUi();
    if (ui.sharerUserId && ui.sharerUserId !== this.cb.getMyId()) {
      this.patch({ shareError: "onlyOneSharer" });
      return;
    }
    const md = navigator.mediaDevices as MediaDevices & { getDisplayMedia?: (c?: any) => Promise<MediaStream> };
    if (!md || typeof md.getDisplayMedia !== "function") {
      this.patch({ shareError: "shareUnsupported" });
      return;
    }
    this.screenStarting = true;
    this.patch({ shareError: null, screenNotice: null });
    const epoch = ++this.screenShareEpoch;
    const quality = this.currentScreenQuality();
    const profile = screenProfile(quality);
    const result = await this.requestDisplayStream(includeAudio, quality);
    if (this.screenShareEpoch !== epoch || !this.joinedChannelId) {
      // Share was cancelled (left voice / lost connection) while the picker was open.
      if ("stream" in result) this.stopStreamTracks(result.stream);
      this.screenStarting = false;
      return;
    }
    if ("error" in result) {
      this.screenStarting = false;
      this.reportShareError(result.error);
      return;
    }
    const stream = result.stream;
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      this.screenStarting = false;
      this.stopStreamTracks(stream);
      this.patch({ shareError: "shareUnsupported" });
      return;
    }
    const audioTrack = includeAudio ? stream.getAudioTracks()[0] ?? null : null;
    // Never keep unused capture tracks alive.
    for (const t of stream.getTracks()) {
      if (t !== videoTrack && t !== audioTrack) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    this.screenStarting = false;
    this.screenIncludeAudio = includeAudio;
    this.screenStream = stream;
    this.screenVideoTrack = videoTrack;
    this.screenAudioTrack = audioTrack;
    this.screenSharing = true;
    this.appliedScreenQuality = quality;
    this.appliedScreenProfile = profile;
    this.screenAppliedMax = { width: profile.width, height: profile.height };
    this.appliedVideoScale = 1;
    try {
      videoTrack.contentHint = quality.preset === "low" ? "motion" : "detail";
    } catch {
      // ignore
    }
    this.watchScreenTrack(videoTrack);
    // Swap tracks on all existing peer connections without renegotiation.
    for (const peer of this.peers.values()) {
      if (peer.closed) continue;
      try {
        if (peer.videoSender) await peer.videoSender.replaceTrack(videoTrack);
        if (peer.screenAudioSender) await peer.screenAudioSender.replaceTrack(audioTrack ?? this.silentTrack ?? null);
      } catch (e) {
        console.warn(`[voice] could not publish screen to ${peer.id}:`, e);
      }
    }
    if (this.screenShareEpoch !== epoch || !this.screenSharing) return;
    // If the request had to fall back to unconstrained capture, try to tighten it.
    try {
      await videoTrack.applyConstraints(screenVideoConstraints(quality));
    } catch {
      // encoder-side scaling still caps the outgoing video
    }
    if (this.screenShareEpoch !== epoch || !this.screenSharing) return;
    this.startScreenQualityTimer();
    this.appliedVideoScale = this.currentVideoCfg().scale;
    this.publishScreenCapture();
    this.patch({
      screenSharing: true,
      screenAudio: Boolean(audioTrack),
      localScreenStream: new MediaStream([videoTrack]),
      screenNotice: null,
    });
    this.cb.sendWs({ type: "voice.share", sharing: true });
    await this.applyAllVideoParams();
    if (this.screenSharing) this.publishScreenCapture();
  }

  stopScreenShare(notifyServer: boolean) {
    if (!this.screenSharing && !this.screenVideoTrack) return;
    this.screenSharing = false;
    this.screenShareEpoch += 1;
    this.screenStarting = false;
    this.screenRestarting = false;
    this.clearScreenTimers();
    for (const peer of this.peers.values()) {
      if (peer.closed) continue;
      if (peer.videoSender) {
        peer.videoSender.replaceTrack(this.placeholderTrack).catch((e) => console.warn("[voice] restore placeholder failed:", e));
      }
      if (peer.screenAudioSender) {
        peer.screenAudioSender.replaceTrack(this.silentTrack).catch((e) => console.warn("[voice] restore silent failed:", e));
      }
    }
    const stream = this.screenStream;
    const videoTrack = this.screenVideoTrack;
    const audioTrack = this.screenAudioTrack;
    this.screenStream = null;
    this.screenVideoTrack = null;
    this.screenAudioTrack = null;
    this.appliedScreenQuality = null;
    this.appliedScreenProfile = null;
    this.appliedVideoScale = 1;
    this.screenAppliedMax = { width: null, height: null };
    if (stream) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    if (videoTrack && !stream?.getTracks().includes(videoTrack)) {
      try {
        videoTrack.stop();
      } catch {
        // ignore
      }
    }
    if (audioTrack && !stream?.getTracks().includes(audioTrack)) {
      try {
        audioTrack.stop();
      } catch {
        // ignore
      }
    }
    const { cfg, scale } = this.currentVideoCfg();
    this.appliedVideoScale = scale;
    for (const peer of this.peers.values()) {
      if (!peer.closed && peer.videoSender) void this.setVideoSenderParams(peer.videoSender, cfg);
    }
    this.patch({
      screenSharing: false,
      screenAudio: false,
      localScreenStream: null,
      screenCapture: null,
      screenNotice: null,
    });
    if (notifyServer) {
      this.cb?.sendWs({ type: "voice.share", sharing: false });
    }
  }

  /** Re-attempt a capture restart after the browser blocked the automatic one. */
  retryScreenCaptureRestart() {
    if (!this.screenSharing) return;
    void this.enqueueScreenUpdate(true);
  }

  private enqueueScreenUpdate(force: boolean): Promise<void> {
    this.screenUpdateChain = this.screenUpdateChain
      .then(() => this.runScreenUpdate(force))
      .catch((e) => console.warn("[voice] could not update screen quality:", e));
    return this.screenUpdateChain;
  }

  private async runScreenUpdate(force: boolean): Promise<void> {
    if (!this.screenSharing || !this.screenVideoTrack) return;
    const epoch = this.screenShareEpoch;
    const track = this.screenVideoTrack;
    const nextQuality = this.currentScreenQuality();
    const nextProfile = screenProfile(nextQuality);
    const prevQuality = this.appliedScreenQuality;
    const prevProfile = this.appliedScreenProfile ?? screenProfile(undefined);
    if (
      !force &&
      prevQuality &&
      prevQuality.resolution === nextQuality.resolution &&
      prevQuality.fps === nextQuality.fps &&
      prevQuality.preset === nextQuality.preset &&
      prevProfile.bitrateKbps === nextProfile.bitrateKbps
    ) {
      return;
    }
    const prevMax = { ...this.screenAppliedMax };
    const prevCapped = prevMax.width !== null && prevMax.height !== null;
    const targetW = nextProfile.width;
    const targetH = nextProfile.height;
    const targetCapped = targetW !== null && targetH !== null;
    const prevFps = prevQuality?.fps ?? nextQuality.fps;
    const beforeFps = finitePositive(track.getSettings().frameRate);

    // 1) Try to update the live track in place (frame rate / downscale / upscale if supported).
    let constraintsApplied = true;
    try {
      await track.applyConstraints(screenVideoConstraints(nextQuality));
    } catch {
      constraintsApplied = false;
    }
    if (this.screenShareEpoch !== epoch || !this.screenSharing || this.screenVideoTrack !== track) return;

    const settingsAfter = track.getSettings();
    const actualW = finitePositive(settingsAfter.width);
    const actualH = finitePositive(settingsAfter.height);
    const actualFps = finitePositive(settingsAfter.frameRate);

    const grewBeyondPrevCap =
      prevCapped &&
      actualW !== null &&
      actualH !== null &&
      (actualW > prevMax.width! + 2 || actualH > prevMax.height! + 2);
    // Raising resolution beyond the active cap, or returning to "source" after a cap.
    const raiseResolution = targetCapped
      ? prevCapped && (targetW! > prevMax.width! || targetH! > prevMax.height!)
      : prevCapped;
    const needResolutionRestart = raiseResolution && !grewBeyondPrevCap;
    const needFpsRestart =
      nextQuality.fps > prevFps &&
      actualFps !== null &&
      (beforeFps === null || actualFps <= beforeFps + 1.5) &&
      actualFps < nextQuality.fps - 1.5;
    const needRestart = needResolutionRestart || needFpsRestart;

    let restarted = false;
    if (needRestart) {
      restarted = await this.restartScreenCapture(epoch, nextQuality, nextProfile);
      if (this.screenShareEpoch !== epoch || !this.screenSharing) return;
    }

    // 2) Track which resolution cap is now active on the capture.
    if (restarted) {
      this.screenAppliedMax = { width: targetW, height: targetH };
    } else if (!raiseResolution) {
      if (constraintsApplied) this.screenAppliedMax = { width: targetW, height: targetH };
    } else if (grewBeyondPrevCap) {
      this.screenAppliedMax = { width: targetW, height: targetH };
    }

    // 3) Apply encoder caps/scaling for the new profile and publish the real capture state.
    this.appliedScreenQuality = nextQuality;
    this.appliedScreenProfile = nextProfile;
    try {
      if (this.screenVideoTrack) {
        this.screenVideoTrack.contentHint = nextQuality.preset === "low" ? "motion" : "detail";
      }
    } catch {
      // ignore
    }
    await this.applyAllVideoParams();
    if (this.screenShareEpoch !== epoch || !this.screenSharing) return;
    this.publishScreenCapture();
  }

  /**
   * Replace the live capture with a fresh one at a higher target. The old
   * capture stays active until the new one is live on every peer; if the
   * browser blocks the programmatic picker, the share keeps running and the
   * user is told that a click is needed to retry.
   */
  private async restartScreenCapture(epoch: number, quality: ScreenShareQuality, profile: ScreenProfile): Promise<boolean> {
    if (this.screenRestarting) return false;
    if (!this.screenSharing || this.screenVideoTrack === null) return false;
    this.screenRestarting = true;
    this.showScreenNotice("quality.restarting", null);
    const result = await this.requestDisplayStream(this.screenIncludeAudio, quality);
    if (this.screenShareEpoch !== epoch || !this.screenSharing) {
      if ("stream" in result) this.stopStreamTracks(result.stream);
      this.screenRestarting = false;
      return false;
    }
    if ("error" in result) {
      this.screenRestarting = false;
      const name = (result.error as DOMException)?.name ?? "";
      if (
        name === "NotAllowedError" ||
        name === "InvalidStateError" ||
        name === "AbortError" ||
        name === "PermissionDeniedError"
      ) {
        // The browser needs a fresh click before granting another capture.
        this.showScreenNotice("quality.restartBlocked", null);
      } else {
        this.showScreenNotice("quality.restartFailed", 4000);
      }
      return false;
    }
    const stream = result.stream;
    const newVideo = stream.getVideoTracks()[0];
    if (!newVideo) {
      this.screenRestarting = false;
      this.stopStreamTracks(stream);
      this.showScreenNotice("quality.restartFailed", 4000);
      return false;
    }
    const newAudio = this.screenIncludeAudio ? stream.getAudioTracks()[0] ?? null : null;
    for (const t of stream.getTracks()) {
      if (t !== newVideo && t !== newAudio) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    const oldStream = this.screenStream;
    const oldVideo = this.screenVideoTrack;
    const oldAudio = this.screenAudioTrack;
    this.screenStream = stream;
    this.screenVideoTrack = newVideo;
    this.screenAudioTrack = newAudio;
    this.appliedVideoScale = 1;
    try {
      newVideo.contentHint = quality.preset === "low" ? "motion" : "detail";
    } catch {
      // ignore
    }
    this.watchScreenTrack(newVideo);
    for (const peer of this.peers.values()) {
      if (peer.closed) continue;
      try {
        if (peer.videoSender) await peer.videoSender.replaceTrack(newVideo);
        if (peer.screenAudioSender) await peer.screenAudioSender.replaceTrack(newAudio ?? this.silentTrack ?? null);
      } catch (e) {
        console.warn(`[voice] could not swap restarted capture for ${peer.id}:`, e);
      }
    }
    if (this.screenShareEpoch !== epoch || !this.screenSharing || this.screenVideoTrack !== newVideo) {
      // The share was stopped or restarted again while swapping: clean up the fresh capture.
      this.stopStreamTracks(stream);
      this.screenRestarting = false;
      return false;
    }
    try {
      await newVideo.applyConstraints(screenVideoConstraints(quality));
    } catch {
      // encoder-side scaling still caps the output
    }
    if (this.screenShareEpoch !== epoch || !this.screenSharing || this.screenVideoTrack !== newVideo) {
      this.screenRestarting = false;
      return false;
    }
    // Stop the replaced capture only after the new track is live on every peer.
    if (oldStream) this.stopStreamTracks(oldStream);
    if (oldVideo && !oldStream?.getTracks().includes(oldVideo)) {
      try {
        oldVideo.stop();
      } catch {
        // ignore
      }
    }
    if (oldAudio && !oldStream?.getTracks().includes(oldAudio)) {
      try {
        oldAudio.stop();
      } catch {
        // ignore
      }
    }
    this.screenRestarting = false;
    this.patch({
      screenAudio: Boolean(newAudio),
      localScreenStream: new MediaStream([newVideo]),
    });
    this.showScreenNotice("quality.restarted", 2500);
    return true;
  }

  private abortShare(message: string) {
    if (this.screenSharing || this.screenVideoTrack) {
      this.stopScreenShare(false);
    }
    this.patch({ shareError: message });
  }
}

export const voiceEngine = new VoiceEngine();

function finitePositive(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
