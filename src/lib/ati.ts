/**
 * Adaptive Transport Intelligence (ATI)
 *
 * A deterministic, platform-neutral connection manager used by the desktop and
 * (mirrored) Android clients. It maintains per-service, per-transport health
 * from real observations, makes explicit failover / recovery decisions with
 * hysteresis, cooldown and bounded retries, and exposes observable diagnostics.
 *
 * Design rules:
 *  - Never select a transport that is unsupported or unreachable.
 *  - Health is only derived from observations for that service + transport.
 *    Successful signaling (WSS/HTTPS) never makes media (voice/screen) healthy.
 *  - Media prefers direct WebRTC P2P (UDP then TCP) and only considers a TURN
 *    relay when one is configured/authorized and actually observed reachable.
 *  - No timers live in this module: callers drive `tick()` and `planProbes()`.
 *  - All aggregate state is bounded (fixed-size windows / capped history).
 */

export type TransportId =
  | "wss"
  | "https"
  | "http2"
  | "http3"
  | "webrtc-p2p-udp"
  | "webrtc-p2p-tcp"
  | "webrtc-turn-udp"
  | "webrtc-turn-tcp";

export type AtiService = "messaging" | "presence" | "files" | "voice" | "screen";

export type FailureKind =
  | "none"
  | "dns"
  | "tls"
  | "tcp"
  | "timeout"
  | "offline"
  | "auth"
  | "server_stopping"
  | "http"
  | "rate_limit"
  | "ws"
  | "ice"
  | "udp_blocked"
  | "relay_unavailable"
  | "unknown";

export type MachineState =
  | "idle"
  | "probing"
  | "active"
  | "degraded"
  | "failing"
  | "failover"
  | "recovering"
  | "exhausted";

export type NetworkEvent =
  | "wifi"
  | "cellular"
  | "offline"
  | "online"
  | "sleep"
  | "resume"
  | "server_recovery";

export interface TransportCapability {
  id: TransportId;
  supported: boolean;
  /** Why the transport is unsupported/unavailable (observable in diagnostics). */
  reason?: string;
  configured?: boolean;
  authorized?: boolean;
  /** e.g. HTTP/2 is negotiated by the stack, not independently selectable. */
  independentlySelectable?: boolean;
}

export interface AtiConfig {
  latencyGoodMs: number;
  latencyBadMs: number;
  jitterGoodMs: number;
  jitterBadMs: number;
  lossGood: number;
  lossBad: number;
  /** Below this health the transport is considered unusable for failover. */
  failBelow: number;
  /** Emergency threshold: fail over immediately even before sustain window. */
  emergencyBelow: number;
  /** Health required before switching back to the preferred transport. */
  recoverAbove: number;
  /** Time active health must stay degraded before failing over (soft degradation). */
  degradeSustainMs: number;
  /** Minimum dwell time after a failover before preferring the primary again. */
  failoverCooldownMs: number;
  /** Minimum time on a fallback before failing back (anti-flap). */
  minimumDwellMs: number;
  /** Cooldown after hard failures before preferring a transport again. */
  failureCooldownMs: number;
  /** Base/max exponential backoff for retrying the preferred path. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Random jitter fraction [0..1) applied to recovery retries. */
  retryJitter: number;
  /** Max preferred-path recovery probes per budget window. */
  retryBudget: number;
  retryBudgetWindowMs: number;
  /** Probe intervals (active checks); telemetry observations also update health. */
  probeHealthyMs: number;
  probeDegradedMs: number;
  probeStandbyMs: number;
  /** Number of recent observations retained per service+transport. */
  sampleWindow: number;
  /** Minimum bytes/packets before media can be called healthy from RTP stats. */
  mediaMinBytes: number;
  minThroughputKbps: Record<AtiService, number>;
  /** Require a cooldown before trusting a just-failed transport again. */
  requireConfirmedRecovery: boolean;
}

export const DEFAULT_ATI_CONFIG: AtiConfig = {
  latencyGoodMs: 120,
  latencyBadMs: 650,
  jitterGoodMs: 20,
  jitterBadMs: 90,
  lossGood: 0.01,
  lossBad: 0.08,
  failBelow: 55,
  emergencyBelow: 30,
  recoverAbove: 78,
  degradeSustainMs: 2500,
  failoverCooldownMs: 5000,
  minimumDwellMs: 1500,
  failureCooldownMs: 4000,
  retryBaseMs: 1000,
  retryMaxMs: 30000,
  retryJitter: 0.2,
  retryBudget: 5,
  retryBudgetWindowMs: 60000,
  probeHealthyMs: 15000,
  probeDegradedMs: 5000,
  probeStandbyMs: 20000,
  sampleWindow: 24,
  mediaMinBytes: 2000,
  minThroughputKbps: {
    messaging: 8,
    presence: 4,
    files: 64,
    voice: 24,
    screen: 180,
  },
  requireConfirmedRecovery: true,
};

export interface AtiObservation {
  transport: TransportId;
  service: AtiService;
  /** Application-level success of this observation (not signaling-only for media). */
  success: boolean;
  failure?: FailureKind;
  latencyMs?: number;
  jitterMs?: number;
  /** Fraction 0..1. */
  packetLoss?: number;
  timeout?: boolean;
  throughputKbps?: number;
  /** Connection drops / instability counter delta. */
  instability?: number;
  /** Media observations: bytes/packets actually received or sent. */
  bytes?: number;
  packets?: number;
  /** ICE/RTP detail (candidate pair, DTLS, codec, ...), for diagnostics. */
  detail?: string;
  timestamp?: number;
}

export interface ObservationSample {
  at: number;
  success: boolean;
  failure?: FailureKind;
  latencyMs: number | null;
  jitterMs: number | null;
  packetLoss: number | null;
  timeout: boolean;
  throughputKbps: number | null;
  instability: number;
  bytes: number | null;
  packets: number | null;
  detail?: string;
}

export interface TransportHealth {
  transport: TransportId;
  service: AtiService;
  supported: boolean;
  /** Last observation succeeded and no hard failure is pending. */
  available: boolean;
  /** True once any success observation was recorded after the last failure. */
  confirmed: boolean;
  score: number;
  quality: "unknown" | "good" | "fair" | "poor" | "down";
  samples: number;
  latencyMs: number | null;
  jitterMs: number | null;
  packetLoss: number;
  timeoutRate: number;
  failureRate: number;
  throughputKbps: number | null;
  consecutiveFailures: number;
  recentFailures: number;
  lastFailure: FailureKind | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  updatedAt: number | null;
  instability: number;
  mediaVerified: boolean;
  detail: string | null;
}

export interface CandidateDiagnostic {
  transport: TransportId;
  supported: boolean;
  supportedReason?: string;
  available: boolean;
  confirmed: boolean;
  score: number;
  quality: TransportHealth["quality"];
  latencyMs: number | null;
  jitterMs: number | null;
  packetLoss: number;
  throughputKbps: number | null;
  lastFailure: FailureKind | null;
}

export interface RecoveryDiagnostic {
  preferred: TransportId | null;
  status: "not_needed" | "waiting" | "retrying" | "budget_exhausted";
  attempt: number;
  nextRetryAt: number | null;
  retryDelayMs: number | null;
  budgetRemaining: number;
}

export interface SelectionDecision {
  service: AtiService;
  transport: TransportId | null;
  previousTransport: TransportId | null;
  state: MachineState;
  changed: boolean;
  reason: string;
  fallbackFrom: TransportId | null;
  fallbackReason: string | null;
  fallbackActive: boolean;
  health: number | null;
  confirmed: boolean;
  degradedSince: number | null;
  candidates: CandidateDiagnostic[];
  recovery: RecoveryDiagnostic;
  epoch: number;
  updatedAt: number;
}

export interface ProbeRequest {
  service: AtiService;
  transport: TransportId;
  kind: "preferred_recovery" | "active_health" | "standby" | "confirm";
  dueAt: number;
  priority: number;
}

export interface DiagnosticsSnapshot {
  epoch: number;
  lastNetworkEvent: NetworkEvent | null;
  levels: {
    transport: {
      state: "healthy" | "degraded" | "down" | "unknown";
      detail: string;
    };
    app: {
      state: "healthy" | "degraded" | "down" | "unknown";
      activeMessagingTransport: TransportId | null;
      activePresenceTransport: TransportId | null;
    };
    media: {
      state: "healthy" | "degraded" | "down" | "unknown";
      activeVoiceTransport: TransportId | null;
      activeScreenTransport: TransportId | null;
      /** True only from verified media/RTP observations, never signaling. */
      verifiedByRtp: boolean;
    };
  };
  transports: Array<{
    transport: TransportId;
    supported: boolean;
    reason?: string;
  }>;
  health: Record<string, TransportHealth>;
  services: Record<AtiService, SelectionDecision>;
  probePlan: ProbeRequest[];
}

const SERVICES: AtiService[] = ["messaging", "presence", "files", "voice", "screen"];

export const SERVICE_ORDERS: Record<AtiService, TransportId[]> = {
  messaging: ["wss", "https"],
  presence: ["wss", "https"],
  files: ["https"],
  voice: ["webrtc-p2p-udp", "webrtc-p2p-tcp", "webrtc-turn-udp", "webrtc-turn-tcp"],
  screen: ["webrtc-p2p-udp", "webrtc-p2p-tcp", "webrtc-turn-udp", "webrtc-turn-tcp"],
};

export const MEDIA_TRANSPORTS: TransportId[] = [
  "webrtc-p2p-udp",
  "webrtc-p2p-tcp",
  "webrtc-turn-udp",
  "webrtc-turn-tcp",
];

export function isMediaTransport(t: TransportId): boolean {
  return MEDIA_TRANSPORTS.includes(t);
}

/**
 * Build the capability table for a self-hosted endpoint. Unsupported paths are
 * explicitly listed with a reason so diagnostics never pretend they exist.
 */
export function buildTransportCapabilities(input: {
  secureEndpoint: boolean;
  webrtc?: boolean;
  /** Locally configured/returned TURN URLs. Empty in a default self-hosted install. */
  turnUrls?: string[];
  /** TURN is only eligible when explicitly authorized for use by the operator. */
  relayAuthorized?: boolean;
  /** Whether the stack negotiated HTTP/2 (still not independently selectable). */
  http2Negotiated?: boolean;
}): Record<TransportId, TransportCapability> {
  const secure = Boolean(input.secureEndpoint);
  const webrtc = Boolean(input.webrtc);
  const turnUrls = (input.turnUrls ?? []).filter((u) => /^turns?:/i.test(u.trim()));
  const turnConfigured = turnUrls.length > 0;
  const turnAuthorized = turnConfigured && input.relayAuthorized !== false;
  const hasTurnUdp = turnConfigured && turnUrls.some((u) => !/transport=tcp/i.test(u));
  const hasTurnTcp = turnConfigured && turnUrls.some((u) => !/transport=udp/i.test(u));
  const turnReason = !turnConfigured
    ? "no-turn-relay-configured"
    : !turnAuthorized
      ? "turn-relay-not-authorized"
      : undefined;

  const cap = (id: TransportId, supported: boolean, reason?: string, extra?: Partial<TransportCapability>): TransportCapability => ({
    id,
    supported,
    reason,
    ...extra,
  });

  return {
    wss: cap("wss", secure, secure ? undefined : "secure-endpoint-unavailable", { configured: true }),
    https: cap("https", secure, secure ? undefined : "secure-endpoint-unavailable", { configured: true }),
    http2: cap("http2", false, input.http2Negotiated ? "negotiated-by-stack-not-independently-selectable" : "http2-not-supported", {
      configured: true,
      independentlySelectable: false,
    }),
    http3: cap("http3", false, "not-supported-self-hosted", { configured: false }),
    "webrtc-p2p-udp": cap("webrtc-p2p-udp", webrtc, webrtc ? undefined : "webrtc-unsupported"),
    "webrtc-p2p-tcp": cap("webrtc-p2p-tcp", webrtc, webrtc ? undefined : "webrtc-unsupported"),
    "webrtc-turn-udp": cap(
      "webrtc-turn-udp",
      webrtc && turnAuthorized && hasTurnUdp,
      webrtc ? (turnReason ?? (hasTurnUdp ? undefined : "turn-udp-not-configured")) : "webrtc-unsupported",
      { configured: turnAuthorized && hasTurnUdp, authorized: turnAuthorized }
    ),
    "webrtc-turn-tcp": cap(
      "webrtc-turn-tcp",
      webrtc && turnAuthorized && hasTurnTcp,
      webrtc ? (turnReason ?? (hasTurnTcp ? undefined : "turn-tcp-not-configured")) : "webrtc-unsupported",
      { configured: turnAuthorized && hasTurnTcp, authorized: turnAuthorized }
    ),
  };
}

/** Classify browser/network errors into transport-failure categories. */
export function classifyFailure(input: unknown): FailureKind {
  let name = "";
  let message = "";
  let status = 0;
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    name = String(rec.name ?? "");
    message = String(rec.message ?? "");
    if (typeof rec.status === "number") status = rec.status;
    if (typeof rec.code === "number" && !status) status = rec.code;
  } else if (typeof input === "string") {
    message = input;
  }
  const hay = `${name} ${message}`.toLowerCase();
  if (status === 401 || status === 403 || /unauthori[sz]ed|forbidden|token expired|invalid token/.test(hay)) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 400) return "http";
  if (/server[_ ]stopping|server stopping|shutdown/.test(hay)) return "server_stopping";
  if (/(^|\W)dns|enotfound|eai_again|name_not_resolved|unknownhost|nodename nor servname|name or service not known/.test(hay)) return "dns";
  if (/cert|tls|ssl|handshake|self[- ]signed|unknown ca|err_cert/.test(hay)) return "tls";
  if (/econnrefused|connection[ _]?refused|ehostunreach|econnreset|network is unreachable|socket closed|broken pipe|failed to connect/.test(hay)) return "tcp";
  if (/timeout|timed out|abort|etimedout/.test(hay)) return "timeout";
  if (/offline|networkerror|failed to fetch|load failed|internet connection appears to be offline|no network/.test(hay)) return "offline";
  if (/ice|udp.*block|no candidate|consent/.test(hay)) return "ice";
  if (/turn|relay|701|allocation/.test(hay)) return "relay_unavailable";
  if (/websocket|socket|ws /.test(hay)) return "ws";
  return "unknown";
}

export function pct(value: number, current: number): number {
  const v = Number.isFinite(value) ? value : current;
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function finiteOrNull(v: number | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function emptyHealth(service: AtiService, transport: TransportId, supported: boolean): TransportHealth {
  return {
    transport,
    service,
    supported,
    available: false,
    confirmed: false,
    score: 0,
    quality: supported ? "unknown" : "down",
    samples: 0,
    latencyMs: null,
    jitterMs: null,
    packetLoss: 0,
    timeoutRate: 0,
    failureRate: 0,
    throughputKbps: null,
    consecutiveFailures: 0,
    recentFailures: 0,
    lastFailure: supported ? null : "unknown",
    lastFailureAt: null,
    lastSuccessAt: null,
    updatedAt: null,
    instability: 0,
    mediaVerified: false,
    detail: supported ? null : "unsupported",
  };
}

interface InternalService {
  order: TransportId[];
  decision: SelectionDecision;
  degradedSince: number | null;
  fallbackSince: number | null;
  lastFailoverAt: number | null;
  recoveryAttempt: number;
  nextRetryAt: number | null;
  lastRetryDelayMs: number | null;
  budgetWindowStart: number;
  budgetUsed: number;
  lastProbeAt: Partial<Record<TransportId, number>>;
  history: Array<{ at: number; from: TransportId | null; to: TransportId | null; reason: string }>;
}

function defaultRecovery(): RecoveryDiagnostic {
  return {
    preferred: null,
    status: "not_needed",
    attempt: 0,
    nextRetryAt: null,
    retryDelayMs: null,
    budgetRemaining: 0,
  };
}

function initialDecision(service: AtiService, order: TransportId[], now: number, epoch: number): SelectionDecision {
  return {
    service,
    transport: null,
    previousTransport: null,
    state: "idle",
    changed: false,
    reason: "not-evaluated",
    fallbackFrom: null,
    fallbackReason: null,
    fallbackActive: false,
    health: null,
    confirmed: false,
    degradedSince: null,
    candidates: [],
    recovery: defaultRecovery(),
    epoch,
    updatedAt: now,
  };
  void order;
}

export class AdaptiveTransportManager {
  readonly config: AtiConfig;
  private capabilities: Record<TransportId, TransportCapability>;
  private health = new Map<string, TransportHealth>();
  private samples = new Map<string, ObservationSample[]>();
  private services = new Map<AtiService, InternalService>();
  private epoch = 0;
  private lastNetworkEvent: NetworkEvent | null = null;
  private nowFn: () => number;
  private randomFn: () => number;
  private selectionListeners: Array<(d: SelectionDecision) => void> = [];

  constructor(opts?: {
    config?: Partial<AtiConfig>;
    capabilities?: Partial<Record<TransportId, TransportCapability>>;
    capabilitiesInput?: Parameters<typeof buildTransportCapabilities>[0];
    now?: () => number;
    random?: () => number;
  }) {
    this.config = { ...DEFAULT_ATI_CONFIG, ...(opts?.config ?? {}) };
    this.nowFn = opts?.now ?? (() => Date.now());
    this.randomFn = opts?.random ?? (() => Math.random());
    const defaults = buildTransportCapabilities({
      secureEndpoint: true,
      webrtc: true,
      ...(opts?.capabilitiesInput ?? {}),
    });
    this.capabilities = { ...defaults };
    if (opts?.capabilities) {
      for (const [id, cap] of Object.entries(opts.capabilities)) {
        if (cap) this.capabilities[id as TransportId] = { ...cap, id: id as TransportId };
      }
    }
    const now = this.nowFn();
    for (const service of SERVICES) {
      this.services.set(service, {
        order: [...SERVICE_ORDERS[service]],
        decision: initialDecision(service, SERVICE_ORDERS[service], now, this.epoch),
        degradedSince: null,
        fallbackSince: null,
        lastFailoverAt: null,
        recoveryAttempt: 0,
        nextRetryAt: null,
        lastRetryDelayMs: null,
        budgetWindowStart: now,
        budgetUsed: 0,
        lastProbeAt: {},
        history: [],
      });
    }
    for (const service of SERVICES) {
      this.select(service, now);
    }
  }

  onSelectionChange(listener: (d: SelectionDecision) => void): () => void {
    this.selectionListeners.push(listener);
    return () => {
      const i = this.selectionListeners.indexOf(listener);
      if (i >= 0) this.selectionListeners.splice(i, 1);
    };
  }

  getCapability(transport: TransportId): TransportCapability {
    return this.capabilities[transport];
  }

  getCapabilities(): TransportCapability[] {
    return Object.values(this.capabilities);
  }

  updateCapabilities(input: Parameters<typeof buildTransportCapabilities>[0]): void {
    const next = buildTransportCapabilities(input);
    const now = this.nowFn();
    this.capabilities = next;
    for (const [key, h] of this.health) {
      const cap = next[h.transport];
      if (!cap) continue;
      if (!cap.supported) {
        h.supported = false;
        h.available = false;
        h.confirmed = false;
        h.mediaVerified = false;
        h.quality = "down";
        h.lastFailure = "unknown";
        h.detail = cap.reason ?? "unsupported";
      } else if (!h.supported) {
        // Capability restored (e.g. TURN configured/authorized later): clear
        // the synthetic unsupported state and rebuild health from any real
        // observations retained for this transport.
        this.restoreSupportedHealth(h, this.samples.get(key) ?? []);
      }
    }
    for (const service of SERVICES) this.select(service, now);
  }

  private restoreSupportedHealth(h: TransportHealth, list: ObservationSample[]): void {
    if (list.length === 0) {
      Object.assign(h, emptyHealth(h.service, h.transport, true));
      return;
    }
    h.supported = true;
    h.samples = list.length;
    const latest = list[list.length - 1];
    h.updatedAt = latest.at;
    let latencySum = 0;
    let latencyN = 0;
    let jitterSum = 0;
    let jitterN = 0;
    let lossSum = 0;
    let lossN = 0;
    let tputSum = 0;
    let tputN = 0;
    let timeoutN = 0;
    let failN = 0;
    let instability = 0;
    let bytes = 0;
    let packets = 0;
    let lastSuccessAt: number | null = null;
    let lastFailureAt: number | null = null;
    let lastDetail: string | null = null;
    for (const s of list) {
      if (s.latencyMs !== null) {
        latencySum += s.latencyMs;
        latencyN += 1;
      }
      if (s.jitterMs !== null) {
        jitterSum += s.jitterMs;
        jitterN += 1;
      }
      if (s.packetLoss !== null) {
        lossSum += s.packetLoss;
        lossN += 1;
      }
      if (s.throughputKbps !== null) {
        tputSum += s.throughputKbps;
        tputN += 1;
      }
      if (s.timeout) timeoutN += 1;
      if (s.success) lastSuccessAt = s.at;
      else {
        failN += 1;
        lastFailureAt = s.at;
      }
      instability += s.instability;
      bytes += s.bytes ?? 0;
      packets += s.packets ?? 0;
      if (s.detail) lastDetail = s.detail;
    }
    h.latencyMs = latencyN ? Math.round((latencySum / latencyN) * 10) / 10 : null;
    h.jitterMs = jitterN ? Math.round((jitterSum / jitterN) * 10) / 10 : null;
    h.packetLoss = lossN ? Math.round((lossSum / lossN) * 1000) / 1000 : 0;
    h.throughputKbps = tputN ? Math.round(tputSum / tputN) : null;
    h.timeoutRate = Math.round((timeoutN / Math.max(1, list.length)) * 100) / 100;
    h.failureRate = Math.round((failN / Math.max(1, list.length)) * 100) / 100;
    h.recentFailures = failN;
    h.instability = instability;
    h.detail = lastDetail;
    if (latest.success) {
      h.mediaVerified = isMediaTransport(h.transport) ? bytes > 0 && packets > 0 : false;
      h.consecutiveFailures = 0;
      h.available = true;
      h.confirmed = true;
      h.lastSuccessAt = lastSuccessAt;
      h.lastFailure = null;
      h.lastFailureAt = lastFailureAt;
      h.score = this.scoreHealth(h, latest, this.config, h.service);
    } else {
      let trailingFailures = 0;
      for (let i = list.length - 1; i >= 0 && !list[i].success; i -= 1) trailingFailures += 1;
      h.consecutiveFailures = trailingFailures;
      h.lastFailure = latest.failure && latest.failure !== "none" ? latest.failure : latest.timeout ? "timeout" : "unknown";
      h.lastFailureAt = latest.at;
      h.lastSuccessAt = lastSuccessAt;
      h.confirmed = false;
      h.available = false;
      h.score = 0;
      h.mediaVerified = false;
      if (trailingFailures === 1) h.recentFailures = Math.max(h.recentFailures, 1);
    }
    h.quality = this.qualityFor(h);
  }

  private key(service: AtiService, transport: TransportId): string {
    return `${service}:${transport}`;
  }

  private ensureHealth(service: AtiService, transport: TransportId): TransportHealth {
    const k = this.key(service, transport);
    let h = this.health.get(k);
    if (!h) {
      h = emptyHealth(service, transport, this.capabilities[transport].supported);
      this.health.set(k, h);
    }
    return h;
  }

  getHealth(service: AtiService, transport: TransportId): TransportHealth {
    return this.ensureHealth(service, transport);
  }

  private scoreHealth(h: TransportHealth, obs: ObservationSample, cfg: AtiConfig, service: AtiService): number {
    const latency = obs.latencyMs;
    const jitter = obs.jitterMs;
    const loss = obs.packetLoss;
    let penalty = 0;
    if (latency !== null) {
      if (latency > cfg.latencyBadMs) penalty += 32 + Math.min(18, (latency - cfg.latencyBadMs) / 100);
      else if (latency > cfg.latencyGoodMs) {
        penalty += 30 * ((latency - cfg.latencyGoodMs) / Math.max(1, cfg.latencyBadMs - cfg.latencyGoodMs));
      }
    }
    if (jitter !== null) {
      if (jitter > cfg.jitterBadMs) penalty += 16 + Math.min(8, (jitter - cfg.jitterBadMs) / 20);
      else if (jitter > cfg.jitterGoodMs) {
        penalty += 14 * ((jitter - cfg.jitterGoodMs) / Math.max(1, cfg.jitterBadMs - cfg.jitterGoodMs));
      }
    }
    if (loss !== null) {
      if (loss >= cfg.lossBad) penalty += 30 + Math.min(20, (loss - cfg.lossBad) * 100);
      else if (loss > cfg.lossGood) {
        penalty += 28 * ((loss - cfg.lossGood) / Math.max(0.0001, cfg.lossBad - cfg.lossGood));
      }
    }
    if (obs.timeout) penalty += 26;
    const minTput = cfg.minThroughputKbps[service] ?? 0;
    if (obs.throughputKbps !== null && minTput > 0) {
      if (obs.throughputKbps <= 0) penalty += 45;
      else if (obs.throughputKbps < minTput) {
        const ratio = obs.throughputKbps / minTput;
        penalty += 30 * (1 - ratio);
        if (ratio < 0.5) penalty += 20;
      }
    }
    if (obs.instability > 0) penalty += Math.min(24, 10 * obs.instability);
    penalty += Math.min(32, h.consecutiveFailures * 9);
    if (h.recentFailures > 0) penalty += Math.min(20, h.recentFailures * 3);
    if (h.samples < 2 && !h.confirmed) penalty += 4;
    return clamp(100 - penalty, 0, 100);
  }

  record(obs: AtiObservation, nowInput?: number): SelectionDecision | null {
    const now = nowInput ?? obs.timestamp ?? this.nowFn();
    const cap = this.capabilities[obs.transport];
    if (!cap) return null;
    if (!cap.supported) {
      // Unsupported transports can never become available; keep health down.
      const h = this.ensureHealth(obs.service, obs.transport);
      h.supported = false;
      h.available = false;
      h.confirmed = false;
      h.score = 0;
      h.quality = "down";
      h.detail = cap.reason ?? "unsupported";
      return this.select(obs.service, now);
    }
    const h = this.ensureHealth(obs.service, obs.transport);
    const sample: ObservationSample = {
      at: now,
      success: obs.success,
      failure: obs.success
        ? undefined
        : obs.failure && obs.failure !== "none"
          ? obs.failure
          : obs.timeout
            ? "timeout"
            : "unknown",
      latencyMs: finiteOrNull(obs.latencyMs),
      jitterMs: finiteOrNull(obs.jitterMs),
      packetLoss: finiteOrNull(obs.packetLoss),
      timeout: Boolean(obs.timeout),
      throughputKbps: finiteOrNull(obs.throughputKbps),
      instability: Number.isFinite(obs.instability) ? Math.max(0, obs.instability ?? 0) : 0,
      bytes: finiteOrNull(obs.bytes),
      packets: finiteOrNull(obs.packets),
      detail: typeof obs.detail === "string" ? obs.detail.slice(0, 300) : undefined,
    };
    const k = this.key(obs.service, obs.transport);
    const list = this.samples.get(k) ?? [];
    list.push(sample);
    while (list.length > this.config.sampleWindow) list.shift();
    this.samples.set(k, list);

    h.samples = list.length;
    h.updatedAt = now;
    const media = isMediaTransport(obs.transport);
    if (sample.detail) h.detail = sample.detail;

    // Rolling aggregate over the bounded window (recent samples weighted via failures).
    let latencySum = 0;
    let latencyN = 0;
    let jitterSum = 0;
    let jitterN = 0;
    let lossSum = 0;
    let lossN = 0;
    let tputSum = 0;
    let tputN = 0;
    let timeoutN = 0;
    let failN = 0;
    let instability = 0;
    let bytes = 0;
    let packets = 0;
    for (const s of list) {
      if (s.latencyMs !== null) {
        latencySum += s.latencyMs;
        latencyN += 1;
      }
      if (s.jitterMs !== null) {
        jitterSum += s.jitterMs;
        jitterN += 1;
      }
      if (s.packetLoss !== null) {
        lossSum += s.packetLoss;
        lossN += 1;
      }
      if (s.throughputKbps !== null) {
        tputSum += s.throughputKbps;
        tputN += 1;
      }
      if (s.timeout) timeoutN += 1;
      if (!s.success) failN += 1;
      instability += s.instability;
      bytes += s.bytes ?? 0;
      packets += s.packets ?? 0;
    }
    h.latencyMs = latencyN ? Math.round((latencySum / latencyN) * 10) / 10 : null;
    h.jitterMs = jitterN ? Math.round((jitterSum / jitterN) * 10) / 10 : null;
    h.packetLoss = lossN ? Math.round((lossSum / lossN) * 1000) / 1000 : 0;
    h.throughputKbps = tputN ? Math.round(tputSum / tputN) : null;
    h.timeoutRate = Math.round((timeoutN / Math.max(1, list.length)) * 100) / 100;
    h.failureRate = Math.round((failN / Math.max(1, list.length)) * 100) / 100;
    h.recentFailures = failN;
    h.instability = instability;

    if (obs.success) {
      // Media can only be verified by real RTP bytes AND packets. A caller that
      // supplies only one kind (or zeroes) never marks media healthy.
      if (media) {
        h.mediaVerified = bytes > 0 && packets > 0;
      } else {
        h.mediaVerified = false;
      }
      h.consecutiveFailures = 0;
      h.available = true;
      h.confirmed = true;
      h.lastSuccessAt = now;
      h.lastFailure = null;
      h.score = this.scoreHealth(h, sample, this.config, obs.service);
    } else {
      h.consecutiveFailures += 1;
      h.lastFailure = obs.failure && obs.failure !== "none" ? obs.failure : sample.timeout ? "timeout" : "unknown";
      h.lastFailureAt = now;
      h.confirmed = false;
      h.available = false;
      h.score = 0;
      h.mediaVerified = false;
      if (h.consecutiveFailures === 1) {
        // Keep recent failures observable with decay handled by the sample window.
        h.recentFailures = Math.max(h.recentFailures, 1);
      }
    }
    h.quality = this.qualityFor(h);
    return this.select(obs.service, now);
  }

  private qualityFor(h: TransportHealth): TransportHealth["quality"] {
    if (!h.supported) return "down";
    if (!h.available) return h.samples > 0 ? "down" : "unknown";
    if (h.samples === 0) return "unknown";
    if (h.score >= 75) return "good";
    if (h.score >= this.config.failBelow) return "fair";
    return "poor";
  }

  private isViable(service: AtiService, transport: TransportId): boolean {
    const cap = this.capabilities[transport];
    if (!cap?.supported) return false;
    const h = this.ensureHealth(service, transport);
    if (!h.available || (!h.confirmed && this.config.requireConfirmedRecovery)) return false;
    if (h.score < this.config.failBelow) return false;
    if (isMediaTransport(transport) && !h.mediaVerified) return false;
    return true;
  }

  private candidateList(service: AtiService, order: TransportId[]): CandidateDiagnostic[] {
    return order.map((t) => {
      const cap = this.capabilities[t];
      const h = this.ensureHealth(service, t);
      return {
        transport: t,
        supported: cap.supported,
        supportedReason: cap.reason,
        available: h.available,
        confirmed: h.confirmed,
        score: h.score,
        quality: h.quality,
        latencyMs: h.latencyMs,
        jitterMs: h.jitterMs,
        packetLoss: h.packetLoss,
        throughputKbps: h.throughputKbps,
        lastFailure: h.lastFailure,
      };
    });
  }

  private preferredFor(svc: InternalService): TransportId | null {
    return svc.order.find((t) => this.capabilities[t]?.supported) ?? null;
  }

  private recoveryFor(svc: InternalService, now: number): RecoveryDiagnostic {
    const preferred = this.preferredFor(svc);
    const d = svc.decision;
    if (!preferred || d.transport === preferred || !d.fallbackActive) {
      return { preferred, status: "not_needed", attempt: 0, nextRetryAt: null, retryDelayMs: null, budgetRemaining: this.remainingBudget(svc, now) };
    }
    if (this.remainingBudget(svc, now) <= 0 && svc.nextRetryAt !== null && now < svc.nextRetryAt) {
      return {
        preferred,
        status: "budget_exhausted",
        attempt: svc.recoveryAttempt,
        nextRetryAt: svc.nextRetryAt,
        retryDelayMs: svc.lastRetryDelayMs,
        budgetRemaining: 0,
      };
    }
    return {
      preferred,
      status: svc.nextRetryAt !== null && now < svc.nextRetryAt ? "waiting" : "retrying",
      attempt: svc.recoveryAttempt,
      nextRetryAt: svc.nextRetryAt,
      retryDelayMs: svc.lastRetryDelayMs,
      budgetRemaining: this.remainingBudget(svc, now),
    };
  }

  private remainingBudget(svc: InternalService, now: number): number {
    if (now - svc.budgetWindowStart >= this.config.retryBudgetWindowMs) {
      svc.budgetWindowStart = now;
      svc.budgetUsed = 0;
    }
    return Math.max(0, this.config.retryBudget - svc.budgetUsed);
  }

  private computeRetryDelay(attempt: number): number {
    const exp = this.config.retryBaseMs * Math.pow(2, Math.max(0, attempt - 1));
    const base = Math.min(this.config.retryMaxMs, exp);
    const jitter = base * this.config.retryJitter * (this.randomFn() * 2 - 1);
    return Math.max(0, Math.round(base + jitter));
  }

  private setDecision(svc: InternalService, next: Partial<SelectionDecision>, now: number): SelectionDecision {
    const prev = svc.decision;
    const merged: SelectionDecision = { ...prev, ...next, epoch: this.epoch, updatedAt: now };
    merged.changed = merged.transport !== prev.transport;
    if (merged.changed) {
      merged.previousTransport = prev.transport;
      svc.history.push({
        at: now,
        from: prev.transport,
        to: merged.transport,
        reason: merged.reason,
      });
      while (svc.history.length > 12) svc.history.shift();
    }
    merged.candidates = this.candidateList(merged.service, svc.order);
    merged.degradedSince = svc.degradedSince;
    svc.decision = merged;
    // Compute recovery diagnostics against the *new* decision so the reported
    // status always reflects the transition that just happened.
    merged.recovery = this.recoveryFor(svc, now);
    svc.decision = merged;
    if (merged.changed) {
      for (const l of this.selectionListeners) {
        try {
          l(merged);
        } catch {
          // listeners are diagnostics/UI; never break the state machine
        }
      }
    }
    return merged;
  }

  private transitionName(svc: InternalService, active: TransportId | null, now: number): MachineState {
    if (!active) return "exhausted";
    const pref = this.preferredFor(svc) ?? active;
    const h = this.ensureHealth(svc.decision.service, active);
    if (svc.decision.fallbackActive) {
      void now;
      if (svc.recoveryAttempt > 0) return "recovering";
      return "failover";
    }
    if (!h.available) return h.samples > 0 ? "failing" : "probing";
    if (!h.confirmed) return "probing";
    if (h.score < this.config.failBelow) return svc.degradedSince !== null ? "degraded" : "probing";
    if (active !== pref && h.score < this.config.recoverAbove) return "recovering";
    return "active";
  }

  /**
   * Evaluate one service and (if needed) make a failover / recovery decision.
   * Pure with respect to `now` except for diagnostics timestamps.
   */
  select(service: AtiService, nowInput?: number): SelectionDecision {
    const now = nowInput ?? this.nowFn();
    const svc = this.services.get(service);
    if (!svc) throw new Error(`unknown service ${service}`);
    const prev = svc.decision;
    const order = svc.order;
    const supportedOrder = order.filter((t) => this.capabilities[t]?.supported);
    // "Preferred" is the first transport in the ordered fallback chain that is
    // actually supported on this platform/configuration. We never retry an
    // unsupported path (e.g. UDP disabled by policy -> direct TCP is primary).
    const preferred: TransportId | null = supportedOrder[0] ?? null;

    // Unsupported-only service: nothing can be selected, never fake health.
    if (supportedOrder.length === 0) {
      svc.degradedSince = null;
      if (svc.decision.transport !== null || svc.decision.state !== "exhausted") {
        svc.decision = { ...svc.decision, transport: null, fallbackActive: false, fallbackFrom: null, fallbackReason: "no-supported-transport", state: "exhausted", reason: "no-supported-transport" };
      }
      return this.setDecision(svc, { transport: null, fallbackActive: false, fallbackFrom: null, fallbackReason: "no-supported-transport", state: "exhausted", reason: "no-supported-transport" }, now);
    }

    let active = prev.transport && supportedOrder.includes(prev.transport) ? prev.transport : preferred;
    // If we have no health for any candidate yet, keep the preferred supported
    // path in "probing" state (not claimed connected) rather than jumping.

    const activeHealth = active ? this.ensureHealth(service, active) : null;

    // 1) Active transport hard-failed or unusable.
    if (active && activeHealth && (!activeHealth.available || (isMediaTransport(active) && !activeHealth.mediaVerified))) {
      if (activeHealth.samples > 0) {
        svc.degradedSince = null;
        // Prefer the best viable candidate in order; never pick unsupported/unreachable.
        const alt = supportedOrder.find((t) => t !== active && this.isViable(service, t));
        if (alt) {
          const wasPreferred = active === preferred;
          svc.decision = {
            ...prev,
            fallbackFrom: wasPreferred ? active : prev.fallbackFrom ?? preferred,
            fallbackReason: activeHealth.lastFailure ?? "unreachable",
            fallbackActive: true,
          };
          if (svc.lastFailoverAt === null || active === preferred) svc.lastFailoverAt = now;
          if (svc.fallbackSince === null) svc.fallbackSince = now;
          active = alt;
          if (prev.transport !== alt) {
            // schedule first preferred recovery attempt with backoff
            svc.recoveryAttempt = 0;
            svc.nextRetryAt = null;
            const delay = this.computeRetryDelay(1);
            svc.lastRetryDelayMs = delay;
            svc.nextRetryAt = now + Math.max(this.config.failoverCooldownMs, delay);
          }
          return this.setDecision(
            svc,
            {
              transport: alt,
              state: "failover",
              reason: `failover:${activeHealth.lastFailure ?? "unreachable"}`,
              fallbackActive: true,
              fallbackFrom: svc.decision.fallbackFrom,
              fallbackReason: activeHealth.lastFailure ?? "unreachable",
              health: this.ensureHealth(service, alt).score,
              confirmed: this.ensureHealth(service, alt).confirmed,
            },
            now
          );
        }
        // No viable alternative: remain on active only if it is supported and
        // merely unconfirmed; otherwise report exhausted (no fake healthy).
        const anyReachable = supportedOrder.find((t) => t !== active && this.isViable(service, t));
        if (!anyReachable && activeHealth.samples > 0 && !activeHealth.available) {
          const keepProbing = active === preferred && activeHealth.consecutiveFailures <= 1;
          if (!keepProbing) {
            svc.decision = { ...prev, fallbackFrom: preferred, fallbackReason: activeHealth.lastFailure ?? "unreachable", fallbackActive: false };
            return this.setDecision(
              svc,
              {
                transport: null,
                state: "exhausted",
                reason: `no-viable-transport:${activeHealth.lastFailure ?? "unreachable"}`,
                fallbackFrom: preferred,
                fallbackReason: activeHealth.lastFailure ?? "unreachable",
                fallbackActive: false,
                health: activeHealth.score,
                confirmed: false,
              },
              now
            );
          }
        }
      }
    }

    // 2) Active transport is available but soft-degraded.
    if (active && activeHealth && activeHealth.available) {
      if (activeHealth.score < this.config.failBelow) {
        if (svc.degradedSince === null) svc.degradedSince = now;
        const sustained = now - svc.degradedSince >= this.config.degradeSustainMs;
        const emergency = activeHealth.score < this.config.emergencyBelow || activeHealth.timeoutRate >= 0.5;
        // If the preferred transport is already eligible for recovery, let the
        // recovery branch below apply cooldown/dwell (and recoverAbove) rather
        // than treating it as an ordinary soft-degrade alternative.
        const prefHealth = preferred && active !== preferred ? this.ensureHealth(service, preferred) : null;
        const preferredRecoverable =
          active !== preferred &&
          preferred !== null &&
          prefHealth !== null &&
          this.isViable(service, preferred) &&
          prefHealth.score >= this.config.recoverAbove &&
          (svc.lastFailoverAt === null || now - svc.lastFailoverAt >= this.config.failoverCooldownMs) &&
          (svc.fallbackSince === null || now - svc.fallbackSince >= this.config.minimumDwellMs);
        if (preferredRecoverable) {
          // Fall through to step 3 recovery.
        } else if (sustained || emergency) {
          // A degraded fallback (e.g. direct TCP) may still fail over to another
          // viable candidate (e.g. TURN); exclude preferred here because it
          // must satisfy the full recovery hysteresis above.
          const alt = supportedOrder.find((t) => t !== active && t !== preferred && this.isViable(service, t));
          if (alt) {
            if (svc.lastFailoverAt === null) svc.lastFailoverAt = now;
            if (svc.fallbackSince === null) svc.fallbackSince = now;
            svc.recoveryAttempt = 0;
            const delay = this.computeRetryDelay(1);
            svc.lastRetryDelayMs = delay;
            svc.nextRetryAt = now + Math.max(this.config.failoverCooldownMs, delay);
            return this.setDecision(
              svc,
              {
                transport: alt,
                state: "failover",
                reason: "degraded:failover",
                fallbackFrom: preferred,
                fallbackReason: "degraded",
                fallbackActive: true,
                health: this.ensureHealth(service, alt).score,
                confirmed: this.ensureHealth(service, alt).confirmed,
              },
              now
            );
          }
        }
        if (!preferredRecoverable) {
          return this.setDecision(
            svc,
            {
              transport: active,
              state: this.transitionName(svc, active, now),
              reason: `degraded:${activeHealth.score < this.config.emergencyBelow ? "severe" : "soft"}`,
              health: activeHealth.score,
              confirmed: activeHealth.confirmed,
              degradedSince: svc.degradedSince,
            },
            now
          );
        }
      }
      // Healthy active path.
      svc.degradedSince = null;
    }

    // 3) Recovery back to the preferred transport.
    if (active && active !== preferred && preferred) {
      const prefHealth = this.ensureHealth(service, preferred);
      const prefViable = this.isViable(service, preferred) && prefHealth.score >= this.config.recoverAbove;
      const cooldownOk = svc.lastFailoverAt === null || now - svc.lastFailoverAt >= this.config.failoverCooldownMs;
      const dwellOk = svc.fallbackSince === null || now - svc.fallbackSince >= this.config.minimumDwellMs;
      if (prefViable && cooldownOk && dwellOk) {
        svc.recoveryAttempt = 0;
        svc.nextRetryAt = null;
        svc.fallbackSince = null;
        return this.setDecision(
          svc,
          {
            transport: preferred,
            state: "active",
            reason: "recovered:preferred",
            fallbackFrom: null,
            fallbackReason: null,
            fallbackActive: false,
            health: prefHealth.score,
            confirmed: prefHealth.confirmed,
          },
          now
        );
      }
      // Stay on fallback, schedule/advance recovery probes with jittered backoff.
      if (!prefViable) {
        if (svc.nextRetryAt === null) {
          svc.recoveryAttempt = Math.max(1, svc.recoveryAttempt);
          const delay = this.computeRetryDelay(svc.recoveryAttempt);
          svc.lastRetryDelayMs = delay;
          svc.nextRetryAt = now + delay;
        }
      }
      return this.setDecision(
        svc,
        {
          transport: active,
          state: prefViable || svc.recoveryAttempt > 0 ? "recovering" : "failover",
          reason: prefViable ? "recovery:cooldown" : "fallback:active",
          fallbackActive: true,
          fallbackFrom: svc.decision.fallbackFrom ?? preferred,
          fallbackReason: svc.decision.fallbackReason,
          health: this.ensureHealth(service, active).score,
          confirmed: this.ensureHealth(service, active).confirmed,
        },
        now
      );
    }

    // 4) No active transport or active on preferred but not confirmed yet.
    if (active) {
      const h = this.ensureHealth(service, active);
      const viablePreferred = this.isViable(service, active);
      // If policy explicitly had a fallback active but preferred recovered and
      // became viable through a recovery probe, the branch above handles it.
      // Preserve the last transition reason ("recovered:preferred") while the
      // preferred path stays stably healthy so diagnostics show how we got here.
      const keepRecovered =
        viablePreferred && active === preferred && prev.transport === active && prev.reason === "recovered:preferred" && prev.state === "active";
      return this.setDecision(
        svc,
        {
          transport: active,
          state: this.transitionName(svc, active, now),
          reason: !h.samples ? "probing:initial" : viablePreferred ? (keepRecovered ? "recovered:preferred" : "active:healthy") : `waiting:${h.lastFailure ?? "unknown"}`,
          fallbackFrom: svc.decision.fallbackFrom,
          fallbackReason: svc.decision.fallbackReason,
          fallbackActive: Boolean(svc.decision.fallbackActive && active !== preferred),
          health: h.samples ? h.score : null,
          confirmed: h.confirmed,
        },
        now
      );
    }

    return this.setDecision(svc, { transport: null, state: "exhausted", reason: "no-supported-transport" }, now);
  }

  /**
   * Drive timers: state transitions, recovery retry scheduling. Returns the
   * decision changed markers and due probe requests. Call periodically (e.g.
   * once per second), not in a tight loop; all intervals are bounded.
   */
  tick(nowInput?: number): { decisions: SelectionDecision[]; probes: ProbeRequest[] } {
    const now = nowInput ?? this.nowFn();
    const decisions: SelectionDecision[] = [];
    for (const service of SERVICES) {
      const svc = this.services.get(service)!;
      const prev = svc.decision;
      const next = this.select(service, now);
      // Refresh recovery diagnostics without generating a new transition.
      if (!next.changed && (prev.recovery.status !== next.recovery.status || prev.recovery.nextRetryAt !== next.recovery.nextRetryAt)) {
        svc.decision = next;
      }
      decisions.push(next);
    }
    return { decisions, probes: this.planProbes(now) };
  }

  /**
   * Adaptive active-check schedule. Bounds probing frequency so healthy paths
   * are checked rarely (15s default), degraded paths faster (5s) and failed
   * preferred paths use capped exponential backoff. Passive telemetry updates
   * health separately, so this is only the supplementary active probe plan.
   */
  planProbes(nowInput?: number): ProbeRequest[] {
    const now = nowInput ?? this.nowFn();
    const reqs: ProbeRequest[] = [];
    for (const service of SERVICES) {
      const svc = this.services.get(service)!;
      const d = svc.decision;
      const preferred = this.preferredFor(svc);
      const active = d.transport;
      if (active && this.capabilities[active]?.supported) {
        const h = this.ensureHealth(service, active);
        const interval = !h.available
          ? Math.min(this.config.probeDegradedMs, 5000)
          : h.score < this.config.failBelow
            ? this.config.probeDegradedMs
            : this.config.probeHealthyMs;
        const last = svc.lastProbeAt[active] ?? 0;
        const dueAt = last === 0 ? now : last + interval;
        if (dueAt <= now) {
          reqs.push({
            service,
            transport: active,
            kind: d.fallbackActive && active === preferred ? "confirm" : h.available ? "active_health" : "standby",
            dueAt: now,
            priority: d.fallbackActive ? 1 : 2,
          });
        }
      }
      if (d.fallbackActive && preferred && preferred !== active) {
        const budget = this.remainingBudget(svc, now);
        if (budget > 0 && (svc.nextRetryAt === null || now >= svc.nextRetryAt)) {
          reqs.push({
            service,
            transport: preferred,
            kind: "preferred_recovery",
            dueAt: now,
            priority: 0,
          });
        }
      } else if (!active && preferred && this.capabilities[preferred]?.supported) {
        reqs.push({ service, transport: preferred, kind: "standby", dueAt: now, priority: 1 });
      }
    }
    // Bound concurrent probes per tick: one preferred recovery + one health
    // probe per service max; sort by priority then service order.
    reqs.sort((a, b) => a.priority - b.priority);
    const seen = new Set<string>();
    const out: ProbeRequest[] = [];
    for (const r of reqs) {
      const key = `${r.service}:${r.transport}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= 8) break;
    }
    return out;
  }

  /**
   * Mark that an active probe was executed, which advances its adaptive
   * schedule and (for preferred recovery probes) consumes retry budget and
   * schedules the next exponentially backed-off attempt.
   */
  markProbe(req: ProbeRequest, nowInput?: number): void {
    const now = nowInput ?? this.nowFn();
    const svc = this.services.get(req.service);
    if (!svc) return;
    svc.lastProbeAt[req.transport] = now;
    if (req.kind === "preferred_recovery") {
      const budget = this.remainingBudget(svc, now);
      if (budget <= 0) {
        svc.nextRetryAt = now + this.config.retryBudgetWindowMs;
        return;
      }
      svc.budgetUsed += 1;
      svc.recoveryAttempt += 1;
      const delay = this.computeRetryDelay(svc.recoveryAttempt);
      svc.lastRetryDelayMs = delay;
      const left = this.remainingBudget(svc, now);
      svc.nextRetryAt = left > 0 ? now + delay : now + Math.max(delay, this.config.retryBudgetWindowMs - (now - svc.budgetWindowStart));
      this.select(req.service, now);
    }
  }

  /**
   * Handle OS/network events. Existing active paths are kept until they fail
   * (to avoid breaking an alive media call during a Wi-Fi/mobile handoff), but
   * health confirmation is invalidated and preferred-path retries are reset.
   */
  noteNetworkEvent(event: NetworkEvent, nowInput?: number): SelectionDecision[] {
    const now = nowInput ?? this.nowFn();
    this.epoch += 1;
    this.lastNetworkEvent = event;
    if (event === "offline") {
      for (const h of this.health.values()) {
        h.available = false;
        h.confirmed = false;
        h.mediaVerified = false;
        h.quality = "down";
        h.detail = "network-offline";
        h.score = 0;
      }
      for (const svc of this.services.values()) {
        svc.degradedSince = null;
        svc.fallbackSince = null;
        svc.nextRetryAt = null;
        svc.lastProbeAt = {};
      }
    } else if (event === "wifi" || event === "cellular" || event === "online" || event === "resume") {
      // Require fresh observations after a network change / resume.
      for (const h of this.health.values()) {
        h.confirmed = false;
        h.mediaVerified = false;
        h.detail = `awaiting-confirmation:${event}`;
        // Keep availability until a failure is observed; this avoids a
        // reconnect storm while a live path may still be valid.
      }
      for (const svc of this.services.values()) {
        svc.lastProbeAt = {};
        svc.nextRetryAt = svc.decision.fallbackActive ? now : svc.nextRetryAt;
      }
    } else if (event === "sleep") {
      for (const h of this.health.values()) {
        h.confirmed = false;
        h.mediaVerified = false;
        h.detail = "suspended";
      }
    } else if (event === "server_recovery") {
      // Server restarted/recovered: reset cooldowns/backoff/budget for server
      // transports so clients can return to the preferred WSS path promptly.
      for (const t of ["wss", "https"] as TransportId[]) {
        for (const service of SERVICES) {
          const h = this.health.get(this.key(service, t));
          if (h) {
            h.consecutiveFailures = 0;
            h.confirmed = false;
            h.detail = "server-recovery-awaiting-probe";
          }
        }
      }
      for (const svc of this.services.values()) {
        if (!svc.order.some((t) => t === "wss" || t === "https")) continue;
        svc.nextRetryAt = now;
        svc.recoveryAttempt = 0;
        svc.budgetUsed = 0;
        svc.budgetWindowStart = now;
        svc.fallbackSince = null;
        svc.lastFailoverAt = null;
      }
    }
    const out: SelectionDecision[] = [];
    for (const service of SERVICES) out.push(this.select(service, now));
    return out;
  }

  /** Advance a scheduled preferred-path recovery attempt (called by tick plan). */
  beginRecoveryProbe(service: AtiService, nowInput?: number): ProbeRequest | null {
    const now = nowInput ?? this.nowFn();
    const svc = this.services.get(service);
    if (!svc) return null;
    const preferred = this.preferredFor(svc);
    if (!preferred || !svc.decision.fallbackActive || svc.decision.transport === preferred) return null;
    if (svc.nextRetryAt !== null && now < svc.nextRetryAt) return null;
    const budget = this.remainingBudget(svc, now);
    if (budget <= 0) return null;
    return { service, transport: preferred, kind: "preferred_recovery", dueAt: now, priority: 0 };
  }

  getDecision(service: AtiService): SelectionDecision {
    return this.services.get(service)!.decision;
  }

  getHistory(service: AtiService): Array<{ at: number; from: TransportId | null; to: TransportId | null; reason: string }> {
    return [...(this.services.get(service)?.history ?? [])];
  }

  diagnostics(nowInput?: number): DiagnosticsSnapshot {
    const now = nowInput ?? this.nowFn();
    const health: Record<string, TransportHealth> = {};
    for (const [k, h] of this.health) health[k] = { ...h };

    const services = {} as Record<AtiService, SelectionDecision>;
    for (const service of SERVICES) services[service] = { ...this.select(service, now) };

    const appActive = services.messaging.transport;
    const presenceActive = services.presence.transport;
    const msgHealth = services.messaging.transport ? this.ensureHealth("messaging", services.messaging.transport) : null;
    let appState: DiagnosticsSnapshot["levels"]["app"]["state"] = "unknown";
    if (msgHealth && msgHealth.samples > 0) {
      if (!msgHealth.available) appState = "down";
      else if (!msgHealth.confirmed) appState = "unknown";
      else if (msgHealth.score < this.config.failBelow) appState = "degraded";
      else appState = "healthy";
    } else if (services.messaging.state === "probing") {
      appState = "unknown";
    }

    const voiceT = services.voice.transport;
    const screenT = services.screen.transport;
    const voiceH = voiceT ? this.ensureHealth("voice", voiceT) : null;
    const screenH = screenT ? this.ensureHealth("screen", screenT) : null;
    let mediaState: DiagnosticsSnapshot["levels"]["media"]["state"] = "unknown";
    let verified = false;
    if (voiceH && voiceH.samples > 0) {
      if (voiceH.available && voiceH.mediaVerified) {
        verified = true;
        mediaState = voiceH.score < this.config.failBelow ? "degraded" : "healthy";
      } else if (!voiceH.available) {
        mediaState = "down";
      } else {
        mediaState = "unknown";
      }
    } else if (services.voice.state === "probing" || services.voice.state === "idle") {
      mediaState = "unknown";
    }
    if (screenH && screenH.samples > 0 && screenT && screenH.available) {
      // Only a currently available screen path contributes to media health;
      // a stale screen transport left over from an earlier session/network
      // transition must not downgrade an actively verified voice call.
      if (screenH.mediaVerified) {
        mediaState = screenH.score < this.config.failBelow ? "degraded" : mediaState === "down" ? "down" : "healthy";
      } else if (mediaState === "healthy") {
        mediaState = "degraded";
      }
    }

    let transportState: DiagnosticsSnapshot["levels"]["transport"]["state"] = "unknown";
    const serverHealth = health[this.key("messaging", "wss")] ?? health[this.key("messaging", "https")];
    if (serverHealth && serverHealth.samples > 0) {
      if (!serverHealth.available) transportState = "down";
      else if (!serverHealth.confirmed) transportState = "unknown";
      else if (serverHealth.score < this.config.failBelow) transportState = "degraded";
      else transportState = "healthy";
    }
    const transportDetail = this.capabilities.wss.supported
      ? "wss/https reachable measured by real request/heartbeat observations"
      : this.capabilities.wss.reason ?? "server transport unavailable";

    return {
      epoch: this.epoch,
      lastNetworkEvent: this.lastNetworkEvent,
      levels: {
        transport: { state: transportState, detail: transportDetail },
        app: { state: appState, activeMessagingTransport: appActive, activePresenceTransport: presenceActive },
        media: {
          state: mediaState,
          activeVoiceTransport: voiceT,
          activeScreenTransport: screenT,
          verifiedByRtp: verified,
        },
      },
      transports: Object.values(this.capabilities).map((c) => ({
        transport: c.id,
        supported: c.supported,
        reason: c.reason,
      })),
      health,
      services,
      probePlan: this.planProbes(now),
    };
  }
}

/**
 * Bounded FIFO outbox used by transport-aware message sending. Guarantees a
 * stable `client_id` per logical message across transport migrations, keeps
 * per-channel order, deduplicates acknowledgements (including duplicates and
 * late ack after retry) and caps memory/retries.
 */
export interface OutboxItem {
  clientId: string;
  channelId: string;
  attempts: number;
  createdAt: number;
  lastAttemptAt: number;
}

export interface ParsedIceCandidate {
  raw: string;
  transport: "udp" | "tcp" | "unknown";
  type: "host" | "srflx" | "prflx" | "relay" | "unknown";
  protocol: string;
}

/** Parse an SDP candidate string's transport/type without touching signaling. */
export function parseIceCandidate(candidate: string): ParsedIceCandidate {
  const raw = String(candidate ?? "");
  const proto = /\s(udp|tcp)\s/i.exec(raw)?.[1]?.toLowerCase();
  const typ = /\styp\s+(host|srflx|prflx|relay)\b/i.exec(raw)?.[1]?.toLowerCase();
  return {
    raw,
    transport: proto === "udp" ? "udp" : proto === "tcp" ? "tcp" : "unknown",
    type: (typ as ParsedIceCandidate["type"]) || "unknown",
    protocol: proto ?? "unknown",
  };
}

/** Map a gathered candidate to an ATI media transport path. */
export function candidateTransport(candidate: string): TransportId | null {
  const c = parseIceCandidate(candidate);
  if (c.type === "unknown" || c.transport === "unknown") return null;
  if (c.type === "relay") return c.transport === "tcp" ? "webrtc-turn-tcp" : "webrtc-turn-udp";
  return c.transport === "tcp" ? "webrtc-p2p-tcp" : "webrtc-p2p-udp";
}

/**
 * Bounded per-peer ICE candidate buffer. Candidates arriving before the remote
 * description are queued and replayed in arrival order once it is applied.
 * Duplicate candidates are rejected to avoid redundant SDP/ICE work.
 */
export class IceCandidateBuffer {
  private pending: RTCIceCandidateInit[] = [];
  private seen = new Set<string>();
  private remoteReady = false;
  private readonly limit: number;

  constructor(limit = 100) {
    this.limit = Math.max(1, limit);
  }

  get hasRemoteDescription(): boolean {
    return this.remoteReady;
  }

  get size(): number {
    return this.pending.length;
  }

  add(candidate: RTCIceCandidateInit): "queued" | "duplicate" | "overflow" {
    const raw = typeof candidate === "string" ? candidate : candidate?.candidate ?? "";
    const key = `${typeof candidate === "object" ? candidate?.sdpMid ?? "" : ""}|${typeof candidate === "object" ? candidate?.sdpMLineIndex ?? "" : ""}|${raw}`;
    if (this.seen.has(key)) return "duplicate";
    if (this.pending.length >= this.limit) return "overflow";
    this.seen.add(key);
    if (!this.remoteReady) this.pending.push(candidate);
    return "queued";
  }

  markRemoteDescriptionReady(): RTCIceCandidateInit[] {
    this.remoteReady = true;
    const out = this.pending.splice(0);
    return out;
  }

  reset(): void {
    this.pending = [];
    this.seen.clear();
    this.remoteReady = false;
  }
}

/**
 * Detect ICE gathering timeouts/failures and whether gathered candidates imply
 * UDP blocking. Never reports healthy: the caller must still verify RTP.
 */
export function evaluateIceGathering(input: {
  elapsedMs: number;
  timeoutMs: number;
  candidates: string[];
  failed?: boolean;
  errorCode?: number;
}): {
  status: "pending" | "complete" | "timeout" | "failed" | "udp_blocked";
  failure?: FailureKind;
  hasUdp: boolean;
  hasTcp: boolean;
  hasRelay: boolean;
} {
  const parsed = (input.candidates ?? []).map(parseIceCandidate);
  const hasUdp = parsed.some((c) => c.transport === "udp");
  const hasTcp = parsed.some((c) => c.transport === "tcp");
  const hasRelay = parsed.some((c) => c.type === "relay");
  if (input.failed) {
    if (input.errorCode === 701) return { status: "failed", failure: "relay_unavailable", hasUdp, hasTcp, hasRelay };
    return { status: "failed", failure: "ice", hasUdp, hasTcp, hasRelay };
  }
  if (input.elapsedMs >= input.timeoutMs && parsed.length === 0) {
    return { status: "timeout", failure: "timeout", hasUdp, hasTcp, hasRelay };
  }
  if (input.elapsedMs >= input.timeoutMs && parsed.length > 0 && !hasTcp && !hasRelay) {
    // Only local/UDP candidates surfaced and no complete path in time.
    return { status: "complete", hasUdp, hasTcp, hasRelay };
  }
  if (parsed.length > 0 && !hasUdp && hasTcp) {
    return { status: "udp_blocked", failure: "udp_blocked", hasUdp, hasTcp, hasRelay };
  }
  if (input.elapsedMs >= input.timeoutMs) return { status: "complete", hasUdp, hasTcp, hasRelay };
  return { status: "pending", hasUdp, hasTcp, hasRelay };
}

export const MAX_CHANNEL_HTTP_AUTO_RETRIES = 3;

/**
 * Bounded jittered retry delay for per-channel HTTPS fallback sends. Returns
 * null once the attempt budget is exhausted so callers surface the real error
 * instead of retrying forever.
 */
export function channelHttpRetryDelay(attempt: number, random: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 1 || attempt > MAX_CHANNEL_HTTP_AUTO_RETRIES) return null;
  const base = Math.min(8000, 500 * Math.pow(2, attempt - 1));
  const r = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0.5;
  return Math.round(base * (0.75 + r * 0.5));
}

/**
 * Pure media-stall policy shared with Android. Only a connected peer with
 * verified RTP progress is eligible, and restarts are strictly bounded.
 */
export function shouldRestartForMediaStall(input: {
  now: number;
  lastRtpAt: number | null;
  mediaVerified: boolean;
  linked: boolean;
  mediaStallRestarts: number;
  iceRestarts: number;
  stallMs?: number;
  maxStallRestarts?: number;
  maxIceRestarts?: number;
}): boolean {
  if (!input.linked || !input.mediaVerified || input.lastRtpAt === null) return false;
  const stallMs = input.stallMs ?? 8000;
  if (input.now - input.lastRtpAt < stallMs) return false;
  return (
    input.mediaStallRestarts < (input.maxStallRestarts ?? 1) &&
    input.iceRestarts < (input.maxIceRestarts ?? 2)
  );
}

export class MessageOutbox {
  private queue: OutboxItem[] = [];
  private seenClientIds = new Set<string>();
  private seenOrder = new Map<string, number>();
  private doneClientIds = new Set<string>();
  private doneOrder = new Set<number>();
  private readonly maxItems: number;
  private readonly maxDone: number;
  private readonly maxEvents: number;
  private events = 0;
  private channel = new Map<string, OutboxItem[]>();

  constructor(opts?: { maxItems?: number; maxDone?: number }) {
    this.maxItems = opts?.maxItems ?? 500;
    this.maxDone = opts?.maxDone ?? 1000;
    this.maxEvents = 5000;
    void this.queue;
  }

  enqueue(clientId: string, channelId: string, now: number): boolean {
    if (this.doneClientIds.has(clientId) || this.seenClientIds.has(clientId)) return false;
    const list = this.channel.get(channelId) ?? [];
    if (list.length >= this.maxItems) return false;
    this.seenClientIds.add(clientId);
    const item: OutboxItem = { clientId, channelId, attempts: 0, createdAt: now, lastAttemptAt: 0 };
    list.push(item);
    this.channel.set(channelId, list);
    return true;
  }

  /** Returns the ordered list of unsent / retryable items for a channel. */
  pending(channelId: string, limit = 50): OutboxItem[] {
    const list = this.channel.get(channelId) ?? [];
    return list.slice(0, limit);
  }

  markAttempt(clientId: string, now: number): void {
    for (const list of this.channel.values()) {
      const item = list.find((i) => i.clientId === clientId);
      if (item) {
        item.attempts += 1;
        item.lastAttemptAt = now;
        this.events += 1;
        return;
      }
    }
  }

  /**
   * Handle a committed server message. Deduplicates by client_id and server
   * message id/order so a WSS broadcast + HTTPS response (or an out-of-order
   * replay) never produces a duplicate row.
   */
  ack(input: { clientId?: string | null; messageId?: number | null; channelId: string }): "accepted" | "duplicate" {
    if (input.messageId !== undefined && input.messageId !== null) {
      if (this.doneOrder.has(input.messageId)) return "duplicate";
      this.doneOrder.add(input.messageId);
      while (this.doneOrder.size > this.maxDone) {
        const first = this.doneOrder.values().next().value;
        if (first === undefined) break;
        this.doneOrder.delete(first);
      }
    }
    if (input.clientId) {
      if (this.doneClientIds.has(input.clientId)) return "duplicate";
      this.doneClientIds.add(input.clientId);
      // Active tracking ends on ack; dedupe is retained by the bounded done set.
      this.seenClientIds.delete(input.clientId);
      while (this.doneClientIds.size > this.maxDone) {
        const first = this.doneClientIds.values().next().value;
        if (first === undefined) break;
        this.doneClientIds.delete(first);
      }
      const list = this.channel.get(input.channelId);
      if (list) {
        const idx = list.findIndex((i) => i.clientId === input.clientId);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.channel.delete(input.channelId);
      }
    }
    this.events = Math.min(this.maxEvents, this.events + 1);
    return "accepted";
  }

  /** Remove a failed item so a manual retry can enqueue the same stable client_id again. */
  remove(clientId: string): boolean {
    this.seenClientIds.delete(clientId);
    for (const [channelId, list] of this.channel) {
      const idx = list.findIndex((i) => i.clientId === clientId);
      if (idx >= 0) {
        list.splice(idx, 1);
        if (list.length === 0) this.channel.delete(channelId);
        return true;
      }
    }
    return false;
  }

  orderKey(channelId: string, messageId: number): number {
    return (this.seenOrder.get(`${channelId}:${messageId}`) ?? 0) + 1;
  }

  size(): number {
    let n = 0;
    for (const list of this.channel.values()) n += list.length;
    return n;
  }

  stats(): { pending: number; ackEvents: number; deduped: number } {
    return { pending: this.size(), ackEvents: this.events, deduped: this.doneClientIds.size };
  }
}
