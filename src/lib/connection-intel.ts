/**
 * Connection Intelligence report/export builder and non-destructive local
 * path probes. Everything here is client-side; nothing is ever sent to an
 * external telemetry service.
 */
import type { AtiService, DiagnosticsSnapshot, TransportId } from "./ati";
import type { ConnectionEvent } from "./telemetry";
import type { ConnectionState, VoiceUiState } from "./types";
import type { PingState } from "./ping";
import { sanitizeDiagnosticData } from "./privacy";

export interface DiagnosticReportInput {
  snapshot: DiagnosticsSnapshot;
  connection: ConnectionState;
  ping: PingState;
  voice: Pick<
    VoiceUiState,
    | "joined"
    | "joining"
    | "roomChannelId"
    | "peerStates"
    | "peerErrors"
    | "peerMedia"
    | "peerEncryption"
    | "screenSharing"
    | "muted"
    | "deafened"
  >;
  events: ConnectionEvent[];
  serverUrl: string;
  serverVersion?: string | null;
  appVersion?: string | null;
  platform?: string | null;
  selectionHistory?: Partial<Record<AtiService, Array<{ at: number; from: TransportId | null; to: TransportId | null; reason: string }>>>;
  generatedAt?: number;
  /** Only true when the user explicitly asked to include IP identifiers in an export. */
  revealIdentifiers?: boolean;
}

export interface DiagnosticReport {
  schema: "siow.connection-intelligence.v1";
  generatedAt: string;
  privacy: {
    identifiers: "masked" | "included_by_user";
    secrets: "always_redacted";
    externalTransmission: "none";
    note: string;
  };
  endpoint: {
    baseUrl: string;
    serverVersion: string | null;
    appVersion: string | null;
    platform: string | null;
  };
  connection: {
    status: ConnectionState["status"];
    attempt: number;
    everConnected: boolean;
    messagingTransport: TransportId | null;
    fallbackActive: boolean;
    fallbackReason: string | null;
  };
  ping: {
    status: PingState["status"];
    rttMs: number | null;
    updatedAt: number | null;
  };
  levels: DiagnosticsSnapshot["levels"];
  transports: DiagnosticsSnapshot["transports"];
  health: DiagnosticsSnapshot["health"];
  services: DiagnosticsSnapshot["services"];
  selectionHistory: Partial<Record<AtiService, Array<{ at: number; from: TransportId | null; to: TransportId | null; reason: string }>>>;
  media: {
    joined: boolean;
    joining: boolean;
    roomChannelId: string | null;
    screenSharing: boolean;
    peerStates: VoiceUiState["peerStates"];
    peerErrors: VoiceUiState["peerErrors"];
    peerMedia: NonNullable<VoiceUiState["peerMedia"]>;
    peerEncryption: VoiceUiState["peerEncryption"];
  };
  probePlan: DiagnosticsSnapshot["probePlan"];
  events: ConnectionEvent[];
}

/**
 * Build a privacy-safe diagnostic report. IP identifiers are masked unless
 * `revealIdentifiers` is explicitly true; credentials/tokens are always
 * stripped. Values not measured by the runtime stay null/absent.
 */
export function buildDiagnosticReport(input: DiagnosticReportInput): DiagnosticReport {
  const generatedAt = input.generatedAt ?? Date.now();
  const report: DiagnosticReport = {
    schema: "siow.connection-intelligence.v1",
    generatedAt: new Date(generatedAt).toISOString(),
    privacy: {
      identifiers: input.revealIdentifiers ? "included_by_user" : "masked",
      secrets: "always_redacted",
      externalTransmission: "none",
      note: input.revealIdentifiers
        ? "IP identifiers are included because the user explicitly enabled them for this export."
        : "IP addresses are masked. Tokens, passwords and session secrets are never included.",
    },
    endpoint: {
      baseUrl: input.serverUrl,
      serverVersion: input.serverVersion ?? null,
      appVersion: input.appVersion ?? null,
      platform: input.platform ?? null,
    },
    connection: {
      status: input.connection.status,
      attempt: input.connection.attempt,
      everConnected: input.connection.everConnected,
      messagingTransport: input.connection.transport ?? null,
      fallbackActive: Boolean(input.connection.fallbackActive),
      fallbackReason: input.connection.fallbackReason ?? null,
    },
    ping: {
      status: input.ping.status,
      rttMs: input.ping.rttMs,
      updatedAt: input.ping.updatedAt,
    },
    levels: input.snapshot.levels,
    transports: input.snapshot.transports,
    health: input.snapshot.health,
    services: input.snapshot.services,
    selectionHistory: input.selectionHistory ?? {},
    media: {
      joined: input.voice.joined,
      joining: input.voice.joining,
      roomChannelId: input.voice.roomChannelId,
      screenSharing: input.voice.screenSharing,
      peerStates: input.voice.peerStates,
      peerErrors: input.voice.peerErrors,
      peerMedia: input.voice.peerMedia ?? {},
      peerEncryption: input.voice.peerEncryption,
    },
    probePlan: input.snapshot.probePlan,
    events: input.events.map((e) => ({ ...e })),
  };
  return sanitizeDiagnosticData(report, { revealIdentifiers: Boolean(input.revealIdentifiers) });
}

export function formatDiagnosticReport(report: DiagnosticReport): string {
  return JSON.stringify(report, null, 2);
}

export interface EventLogExport {
  schema: "siow.connection-events.v1";
  exportedAt: string;
  privacy: DiagnosticReport["privacy"];
  events: ConnectionEvent[];
}

export function buildEventLogExport(
  events: ConnectionEvent[],
  opts?: { revealIdentifiers?: boolean; exportedAt?: number }
): EventLogExport {
  const reveal = Boolean(opts?.revealIdentifiers);
  return sanitizeDiagnosticData(
    {
      schema: "siow.connection-events.v1" as const,
      exportedAt: new Date(opts?.exportedAt ?? Date.now()).toISOString(),
      privacy: {
        identifiers: reveal ? "included_by_user" : "masked",
        secrets: "always_redacted",
        externalTransmission: "none",
        note: reveal
          ? "IP identifiers are included because the user explicitly enabled them for this export."
          : "IP addresses are masked. Tokens, passwords and session secrets are never included.",
      },
      events: events.map((e) => ({ ...e })),
    },
    { revealIdentifiers: reveal }
  );
}

export interface ConnectionPathTestResult {
  at: number;
  https: { attempted: boolean; ok: boolean; latencyMs: number | null; detail: string | null };
  wss: { attempted: boolean; ok: boolean; rttMs: number | null; detail: string | null };
  ice: MediaPathProbeResult;
}

/** Browser download helper for explicit, user-initiated exports only. */
export function downloadTextFile(filename: string, text: string, mime = "application/json"): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------ local path probe

export interface MediaPathCandidateCount {
  host: number;
  srflx: number;
  prflx: number;
  relay: number;
}

export interface MediaPathProbeResult {
  status: "complete" | "timeout" | "failed" | "unsupported";
  elapsedMs: number;
  udp: MediaPathCandidateCount;
  tcp: MediaPathCandidateCount;
  error: string | null;
}

function emptyCandidateCount(): MediaPathCandidateCount {
  return { host: 0, srflx: 0, prflx: 0, relay: 0 };
}

/**
 * Gather ICE candidates on a throwaway PeerConnection to test whether UDP/TCP
 * (and optionally TURN) paths can be opened from this device. This is a local
 * diagnostic only: it does not signal, does not touch an active call, and its
 * result is never recorded as media health (real RTP verification is required
 * for that).
 */
export function probeLocalMediaPaths(
  iceServers: RTCIceServer[],
  timeoutMs = 4000
): Promise<MediaPathProbeResult> {
  if (typeof RTCPeerConnection === "undefined") {
    return Promise.resolve({
      status: "unsupported",
      elapsedMs: 0,
      udp: emptyCandidateCount(),
      tcp: emptyCandidateCount(),
      error: null,
    });
  }
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const udp = emptyCandidateCount();
    const tcp = emptyCandidateCount();
    let pc: RTCPeerConnection | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (status: MediaPathProbeResult["status"], error: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        pc?.close();
      } catch {
        // ignore
      }
      resolve({
        status,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        udp,
        tcp,
        error,
      });
    };
    try {
      pc = new RTCPeerConnection({
        iceServers: iceServers.length > 0 ? iceServers : undefined,
        iceCandidatePoolSize: 0,
        bundlePolicy: "max-bundle",
      });
      const count = (candidate: string | null | undefined) => {
        if (!candidate) return;
        const parts = candidate.split(/\s+/);
        // candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
        const protocol = (parts[2] ?? "").toLowerCase();
        const typIdx = parts.indexOf("typ");
        const type = typIdx >= 0 ? (parts[typIdx + 1] ?? "").toLowerCase() : "";
        const bucket = protocol === "tcp" ? tcp : protocol === "udp" ? udp : null;
        if (!bucket) return;
        if (type === "host" || type === "srflx" || type === "prflx" || type === "relay") {
          bucket[type] += 1;
        }
      };
      pc.onicecandidate = (ev) => {
        if (ev.candidate) count(ev.candidate.candidate);
      };
      pc.onicegatheringstatechange = () => {
        if (pc && pc.iceGatheringState === "complete") finish("complete", null);
      };
      const dc = pc.createDataChannel("siow-path-probe");
      void dc;
      timer = setTimeout(() => finish("timeout", null), Math.max(1000, timeoutMs));
      void pc
        .createOffer()
        .then((offer) => pc!.setLocalDescription(offer))
        .catch((e: unknown) => finish("failed", e instanceof Error ? e.message : "offer failed"));
    } catch (e) {
      finish("failed", e instanceof Error ? e.message : "unsupported");
    }
  });
}
