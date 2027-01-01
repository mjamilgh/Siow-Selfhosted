/**
 * Desktop transport-intelligence runtime wiring.
 *
 * Keeps a single AdaptiveTransportManager instance for the active session and
 * exposes small recording helpers used by the API client, WebSocket wrapper,
 * store and voice engine. Everything here is bounded: health windows and probe
 * plans are capped inside ati.ts and no unbounded queues are created.
 */
import {
  AdaptiveTransportManager,
  classifyFailure,
  type AtiObservation,
  type AtiService,
  type DiagnosticsSnapshot,
  type FailureKind,
  type NetworkEvent,
  type ProbeRequest,
  type SelectionDecision,
  type TransportId,
} from "./ati";
import { recordConnectionEvent } from "./telemetry";

function healthOf(service: AtiService, transport: TransportId) {
  const snap = ati.diagnostics();
  return snap.health[`${service}:${transport}`] ?? null;
}

function wasAvailable(service: AtiService, transport: TransportId): boolean {
  return Boolean(healthOf(service, transport)?.available);
}

function isLoopback(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return Boolean(m && m.slice(1).every((part) => Number(part) <= 255));
}

export interface EndpointTransportConfig {
  baseUrl: string;
  /** Configured TURN/TURNS URLs (settings or server-provided ICE list). */
  turnUrls?: string[];
  /** Explicit operator authorization for relay use. Defaults to configured TURN URLs. */
  relayAuthorized?: boolean;
  webrtc?: boolean;
  http2Negotiated?: boolean;
}

export interface CapabilityInput {
  secureEndpoint: boolean;
  webrtc: boolean;
  turnUrls: string[];
  relayAuthorized: boolean;
  http2Negotiated?: boolean;
}

export function endpointCapabilitiesInput(cfg: EndpointTransportConfig): CapabilityInput {
  let secure = false;
  try {
    const u = new URL(cfg.baseUrl);
    // Self-hosted production is always HTTPS/WSS. Loopback HTTP/WS is the
    // local development/test equivalent of the same transports.
    secure = u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname));
  } catch {
    secure = false;
  }
  const turnUrls = (cfg.turnUrls ?? []).map((u) => u.trim()).filter((u) => /^turns?:/i.test(u));
  return {
    secureEndpoint: secure,
    webrtc: cfg.webrtc ?? (typeof RTCPeerConnection !== "undefined"),
    turnUrls,
    // Configured TURN URLs are an explicit operator configuration. Without any
    // configured relay, relay transports stay unsupported (default self-hosted).
    relayAuthorized: cfg.relayAuthorized ?? turnUrls.length > 0,
    http2Negotiated: cfg.http2Negotiated,
  };
}

function createManager(input: CapabilityInput): AdaptiveTransportManager {
  return new AdaptiveTransportManager({ capabilitiesInput: input });
}

let capabilityInput: CapabilityInput = {
  secureEndpoint: true,
  webrtc: typeof RTCPeerConnection !== "undefined",
  turnUrls: [],
  relayAuthorized: false,
};
export let ati: AdaptiveTransportManager = createManager(capabilityInput);

const listeners = new Set<(snapshot: DiagnosticsSnapshot) => void>();
const selectionListeners = new Set<(decision: SelectionDecision) => void>();
let notifyScheduled = false;
let unbindSelection: (() => void) | null = null;

function bindSelection(manager: AdaptiveTransportManager) {
  unbindSelection?.();
  unbindSelection = manager.onSelectionChange((decision) => {
    if (decision && decision.changed) {
      const from = decision.previousTransport ?? decision.fallbackFrom ?? "none";
      const to = decision.transport ?? "none";
      recordConnectionEvent({
        severity: decision.fallbackActive ? "warn" : "success",
        category: "selection",
        code: "selection.switch",
        message: `${decision.service}: ${from} -> ${to} (${decision.reason})`,
        detail: decision.fallbackReason ? `fallback: ${decision.fallbackReason}` : undefined,
        service: decision.service,
        transport: to,
      });
    }
    for (const l of selectionListeners) {
      try {
        l(decision);
      } catch {
        // selection listeners must never break transport handling
      }
    }
    notifyListeners();
  });
}

function notifyListeners() {
  if (listeners.size === 0) return;
  if (notifyScheduled) return;
  notifyScheduled = true;
  const flush = () => {
    notifyScheduled = false;
    const snap = ati.diagnostics();
    for (const l of listeners) {
      try {
        l(snap);
      } catch {
        // diagnostics listeners must never break transport handling
      }
    }
  };
  if (typeof queueMicrotask === "function") queueMicrotask(flush);
  else Promise.resolve().then(flush);
}

bindSelection(ati);

export function subscribeTransportDiagnostics(listener: (snapshot: DiagnosticsSnapshot) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeTransportSelection(listener: (decision: SelectionDecision) => void): () => void {
  selectionListeners.add(listener);
  return () => selectionListeners.delete(listener);
}

export function configureTransportForEndpoint(cfg: EndpointTransportConfig): void {
  capabilityInput = endpointCapabilitiesInput(cfg);
  ati.updateCapabilities(capabilityInput);
  notifyListeners();
}

export function recordTransportObservation(obs: AtiObservation): void {
  ati.record(obs);
  notifyListeners();
}

/** Map an unknown thrown error into a transport observation on HTTPS paths. */
export function recordApiObservation(input: {
  method: string;
  path: string;
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: unknown;
  timeout?: boolean;
  upload?: boolean;
  throughputKbps?: number;
  services?: AtiService[];
}): void {
  let failure: FailureKind = input.ok
    ? "none"
    : input.timeout
      ? "timeout"
      : input.status && input.status >= 400
        ? input.status === 401 || input.status === 403
          ? "auth"
          : input.status === 429
            ? "rate_limit"
            : "http"
        : classifyFailure(input.error);
  // Browsers collapse DNS/TLS/TCP fetch failures into an opaque TypeError. An
  // explicit offline navigator state is "offline"; otherwise an opaque failure
  // while the browser reports online is a server reachability (TCP) failure.
  const browserOnline = typeof navigator === "undefined" || navigator.onLine !== false;
  if (!input.ok && browserOnline && (failure === "offline" || failure === "unknown")) {
    failure = "tcp";
  }
  const base = {
    transport: "https" as const,
    success: input.ok,
    failure,
    latencyMs: input.latencyMs,
    timeout: Boolean(input.timeout),
    detail: input.ok ? undefined : `${input.method} ${input.path}${input.status ? ` -> ${input.status}` : ""}`,
  };
  // The HTTPS API is the shared server control path for messaging, presence
  // and files; a verified request proves server reachability on that
  // transport (never media health). Large uploads report only the files
  // service so transfer time does not distort control-path latency.
  const services = input.services ?? (["messaging", "presence", "files"] as AtiService[]);
  const prevAvailable = wasAvailable("messaging", "https");
  for (const service of services) {
    ati.record({ ...base, service, throughputKbps: service === "files" ? input.throughputKbps : undefined });
  }
  if (!input.ok) {
    recordConnectionEvent({
      severity: "error",
      category: "transport",
      code: "api.fail",
      message: `${input.method} ${input.path} failed (${failure})`,
      detail: base.detail,
      transport: "https",
      service: services.length === 1 ? services[0] : undefined,
    });
  } else if (!prevAvailable) {
    recordConnectionEvent({
      severity: "success",
      category: "transport",
      code: "api.recover",
      message: `${input.method} ${input.path} succeeded over HTTPS`,
      transport: "https",
      service: services.length === 1 ? services[0] : undefined,
    });
  }
  notifyListeners();
}

/** Record an authenticated WS heartbeat/connect observation (WSS transport). */
export function recordWsObservation(input: {
  ok: boolean;
  rttMs?: number | null;
  failure?: FailureKind;
  timeout?: boolean;
  detail?: string;
}): void {
  const latency = typeof input.rttMs === "number" && Number.isFinite(input.rttMs) ? input.rttMs : undefined;
  const prevAvailable = wasAvailable("messaging", "wss");
  for (const service of ["messaging", "presence"] as AtiService[]) {
    ati.record({
      transport: "wss" as TransportId,
      service,
      success: input.ok,
      failure: input.ok ? "none" : input.failure ?? "ws",
      latencyMs: latency,
      timeout: Boolean(input.timeout),
      detail: input.detail,
    });
  }
  if (!input.ok) {
    recordConnectionEvent({
      severity: "error",
      category: "websocket",
      code: "ws.fail",
      message: `WSS failure: ${input.failure ?? "ws"}${input.detail ? ` (${input.detail})` : ""}`,
      detail: input.detail,
      transport: "wss",
    });
  } else if (!prevAvailable || input.detail === "hello") {
    recordConnectionEvent({
      severity: "success",
      category: "websocket",
      code: "ws.recover",
      message: input.detail === "hello" ? "Authenticated WSS hello received" : "WSS path confirmed",
      detail: input.detail,
      transport: "wss",
    });
  }
  notifyListeners();
}

/** Record verified media observations from the WebRTC voice engine. */
export function recordMediaObservation(
  service: "voice" | "screen",
  transport: TransportId,
  input: {
    ok: boolean;
    failure?: FailureKind;
    latencyMs?: number;
    jitterMs?: number;
    packetLoss?: number;
    throughputKbps?: number;
    bytes?: number;
    packets?: number;
    timeout?: boolean;
    instability?: number;
    detail?: string;
  }
): void {
  const prevAvailable = wasAvailable(service, transport);
  const prevVerified = Boolean(healthOf(service, transport)?.mediaVerified);
  ati.record({
    transport,
    service,
    success: input.ok,
    failure: input.ok ? "none" : input.failure ?? "ice",
    latencyMs: input.latencyMs,
    jitterMs: input.jitterMs,
    packetLoss: input.packetLoss,
    throughputKbps: input.throughputKbps,
    bytes: input.bytes,
    packets: input.packets,
    timeout: input.timeout,
    instability: input.instability,
    detail: input.detail,
  });
  if (!input.ok) {
    recordConnectionEvent({
      severity: "warn",
      category: "media",
      code: "media.fail",
      message: `${service} media failed on ${transport}: ${input.failure ?? "ice"}`,
      detail: input.detail,
      service,
      transport,
    });
  } else if (!prevAvailable || (!prevVerified && input.bytes && input.bytes > 0)) {
    recordConnectionEvent({
      severity: "success",
      category: "media",
      code: "media.verified",
      message: `${service} media verified by real RTP on ${transport}`,
      detail: input.detail,
      service,
      transport,
    });
  }
  notifyListeners();
}

export function noteTransportNetworkEvent(event: NetworkEvent): void {
  ati.noteNetworkEvent(event);
  recordConnectionEvent({
    severity: event === "offline" ? "warn" : "info",
    category: "network",
    code: `network.${event}`,
    message: `Network event: ${event}`,
  });
  notifyListeners();
}

export function tickTransport(now?: number): { probes: ProbeRequest[] } {
  const res = ati.tick(now);
  notifyListeners();
  return { probes: res.probes };
}

/** Record that a planned probe was actually attempted (advances adaptive schedule). */
export function markTransportProbe(req: ProbeRequest, now?: number): void {
  ati.markProbe(req, now);
  notifyListeners();
}

export function transportSnapshot(): DiagnosticsSnapshot {
  return ati.diagnostics();
}

/** Recent ATI selection transitions (from → to + reason) for one service. */
export function transportServiceHistory(service: AtiService) {
  return ati.getHistory(service);
}

/** Fresh session: drop all previous observations, retry budgets and cooldowns. */
export function resetTransportRuntime(): void {
  unbindSelection?.();
  ati = createManager(capabilityInput);
  bindSelection(ati);
  notifyListeners();
}

/** Re-evaluate capabilities only (keeps current health history intact). */
export function refreshTransportCapabilities(): void {
  ati.updateCapabilities(capabilityInput);
  notifyListeners();
}

/** Test-only helper to set capabilities before creating the runtime manager. */
export function __setCapabilityInputForTests(input: CapabilityInput): void {
  capabilityInput = input;
  ati.updateCapabilities(input);
  notifyListeners();
}
