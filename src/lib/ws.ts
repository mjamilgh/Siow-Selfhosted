import { wsUrlFromBase } from "./api";
import type { FailureKind } from "./ati";
import { PING_INTERVAL_MS, PING_TICK_MS, PING_TIMEOUT_MS, type PingSample } from "./ping";

export type ConnectionStatus = "connecting" | "online" | "reconnecting" | "offline";

export interface WsHandlers {
  onEvent(event: any): void;
  onStatus(status: ConnectionStatus, attempt: number): void;
  onOpen(info: { reconnected: boolean }): void;
  onStoppedByServer(): void;
  onPing(sample: PingSample): void;
  /** Transport-level failure observation for diagnostics/ATI. */
  onFailure?(kind: FailureKind, detail?: string): void;
}

interface PendingPing {
  id: string;
  sentAt: number;
}

interface ProbeWaiter {
  sentAt: number;
  settle: (rttMs: number | null) => void;
}

/**
 * Small reconnecting WebSocket wrapper.
 * - exponential backoff with jitter (1s .. 15s)
 * - authenticated application-level heartbeat (unique id echoed as pong) with
 *   real RTT measured via performance.now(); no overlapping requests
 * - stops auto-reconnecting if the server announces shutdown
 */
export class WsClient {
  private ws: WebSocket | null = null;
  private stopped = true;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private attempt = 0;
  private hasConnected = false;
  private serverStopped = false;
  private connectGeneration = 0;
  private connectTimer: number | null = null;
  private readonly connectTimeoutMs: number;

  // On-demand diagnostic probes (never replace or delay the regular heartbeat).
  private probeWaiters = new Map<string, ProbeWaiter>();

  // Heartbeat state (single in-flight request, stale/unmatched pongs ignored).
  private pendingPing: PendingPing | null = null;
  private lastPingSentAt = 0;
  private pingSeq = 0;
  private readonly pingNonce: string;

  constructor(
    private baseUrl: string,
    private token: string,
    private handlers: WsHandlers,
    opts?: { connectTimeoutMs?: number }
  ) {
    this.connectTimeoutMs = Math.max(1000, opts?.connectTimeoutMs ?? 10_000);
    const c = typeof crypto !== "undefined" ? (crypto as Crypto) : undefined;
    this.pingNonce =
      c && typeof c.randomUUID === "function"
        ? c.randomUUID().replace(/-/g, "").slice(0, 12)
        : Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  }

  start() {
    this.stopped = false;
    this.serverStopped = false;
    this.attempt = 0;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    this.settleProbes(null);
    this.pendingPing = null;
    this.connectGeneration++;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000, "bye");
      } catch {
        // ignore
      }
    }
  }

  /** Force an immediate reconnection (used by the "Reconnect now" button). */
  reconnectNow() {
    this.stopped = false;
    this.serverStopped = false;
    this.attempt = 0;
    this.clearTimers();
    this.settleProbes(null);
    this.pendingPing = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.open();
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Non-destructive authenticated latency probe over the existing socket.
   * Resolves to measured RTT in ms, or null if the socket is not open / the
   * pong did not arrive in time. Never reconnects or touches active media.
   */
  probeNow(timeoutMs = 4000): Promise<number | null> {
    if (!this.isOpen() || typeof window === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = this.nextPingId();
      const sentAt = performance.now();
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.probeWaiters.delete(id);
        resolve(null);
      }, Math.max(250, timeoutMs));
      const settle = (rtt: number | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(rtt);
      };
      this.probeWaiters.set(id, { sentAt, settle });
      if (!this.send({ type: "ping", id })) {
        this.probeWaiters.delete(id);
        settle(null);
      }
    });
  }

  private settleProbes(rtt: number | null) {
    if (this.probeWaiters.size === 0) return;
    const waiters = [...this.probeWaiters.values()];
    this.probeWaiters.clear();
    for (const w of waiters) w.settle(rtt);
  }

  send(event: unknown): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(event));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private clearTimers() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearConnectTimer();
  }

  private clearConnectTimer() {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private reportFailure(kind: FailureKind, detail?: string) {
    try {
      this.handlers.onFailure?.(kind, detail);
    } catch {
      // diagnostics callbacks must never break reconnection
    }
  }

  /**
   * Detach and close the current socket, report why, and schedule a
   * reconnecting attempt. Used for connect timeouts and stale heartbeats so a
   * half-open TCP connection cannot stay "online" indefinitely.
   */
  private failAndReconnect(kind: FailureKind, detail: string) {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      // ignore
    }
    this.clearConnectTimer();
    this.resetHeartbeat();
    this.settleProbes(null);
    this.handlers.onPing({ status: "unavailable", rttMs: null });
    this.reportFailure(kind, detail);
    if (!this.stopped) this.scheduleReconnect(this.connectGeneration);
  }

  private resetHeartbeat() {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.pendingPing = null;
    this.lastPingSentAt = 0;
  }

  private nextPingId(): string {
    this.pingSeq += 1;
    return `p-${this.pingNonce}-${this.pingSeq}`;
  }

  private sendHeartbeat(now: number) {
    if (this.stopped || !this.isOpen()) return;
    const id = this.nextPingId();
    this.pendingPing = { id, sentAt: now };
    this.lastPingSentAt = now;
    const ok = this.send({ type: "ping", id });
    if (!ok) {
      this.pendingPing = null;
      this.handlers.onPing({ status: "unavailable", rttMs: null });
    }
  }

  private heartbeatTick() {
    if (this.stopped || !this.isOpen()) return;
    const now = performance.now();
    if (this.pendingPing) {
      if (now - this.pendingPing.sentAt < PING_TIMEOUT_MS) return;
      // Missed authenticated pong: the socket may be half-open (Wi-Fi/cellular
      // handoff, sleep/resume). Close it and let backoff reconnect instead of
      // reporting a healthy connection forever.
      this.pendingPing = null;
      this.failAndReconnect("timeout", "heartbeat timeout");
      return;
    }
    if (this.lastPingSentAt === 0 || now - this.lastPingSentAt >= PING_INTERVAL_MS) {
      this.sendHeartbeat(now);
    }
  }

  private handlePong(data: any) {
    if (data.id !== undefined && typeof data.id !== "string") return;
    if (typeof data.id === "string") {
      const waiter = this.probeWaiters.get(data.id);
      if (waiter) {
        this.probeWaiters.delete(data.id);
        waiter.settle(Math.max(0, Math.round(performance.now() - waiter.sentAt)));
        return;
      }
    }
    const pending = this.pendingPing;
    if (!pending) return; // unsolicited or duplicate response
    // New servers echo the unique heartbeat id. Older server builds
    // answer a plain `{type:"pong"}`; accept that only while a heartbeat is in flight.
    if (data.id !== undefined && data.id !== pending.id) return;
    const rtt = Math.max(0, Math.round(performance.now() - pending.sentAt));
    this.pendingPing = null;
    this.handlers.onPing({ status: "ready", rttMs: rtt });
  }

  private open() {
    if (this.stopped) return;
    const generation = ++this.connectGeneration;
    this.resetHeartbeat();
    let url: string;
    try {
      url = wsUrlFromBase(this.baseUrl, this.token);
    } catch {
      // Invalid or insecure endpoints are refused before a socket is opened;
      // never downgrade a remote server from WSS to WS.
      this.stopped = true;
      this.handlers.onStatus("offline", this.attempt);
      return;
    }
    this.handlers.onStatus(this.hasConnected ? "reconnecting" : "connecting", this.attempt);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect(generation);
      return;
    }
    this.ws = ws;
    this.clearConnectTimer();
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = null;
      if (this.stopped || generation !== this.connectGeneration) return;
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        this.failAndReconnect("timeout", "connect timeout");
      }
    }, this.connectTimeoutMs);

    ws.onopen = () => {
      if (generation !== this.connectGeneration || this.stopped) return;
      this.clearConnectTimer();
      const reconnected = this.hasConnected;
      this.hasConnected = true;
      this.attempt = 0;
      this.handlers.onStatus("online", 0);
      this.handlers.onOpen({ reconnected });
      this.handlers.onPing({ status: "unavailable", rttMs: null });
      this.resetHeartbeat();
      const now = performance.now();
      this.sendHeartbeat(now);
      this.heartbeatTimer = window.setInterval(() => this.heartbeatTick(), PING_TICK_MS);
    };

    ws.onmessage = (ev) => {
      if (generation !== this.connectGeneration || this.stopped) return;
      let data: any;
      try {
        data = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      if (data.type === "pong") {
        this.handlePong(data);
        return;
      }
      if (data.type === "server.stopping") {
        this.serverStopped = true;
        this.stopped = true;
        this.clearTimers();
        this.settleProbes(null);
        this.pendingPing = null;
        this.handlers.onPing({ status: "unavailable", rttMs: null });
        this.handlers.onStoppedByServer();
        return;
      }
      this.handlers.onEvent(data);
    };

    ws.onclose = (ev) => {
      if (generation !== this.connectGeneration) return;
      const wasCurrent = this.ws === ws;
      if (wasCurrent) this.ws = null;
      this.clearConnectTimer();
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.pendingPing = null;
      this.lastPingSentAt = 0;
      this.settleProbes(null);
      this.handlers.onPing({ status: "unavailable", rttMs: null });
      if (this.stopped || !wasCurrent) return;
      const code = (ev as CloseEvent | undefined)?.code ?? 1006;
      const reason = (ev as CloseEvent | undefined)?.reason || "";
      // Browser WebSockets do not expose DNS/TLS/TCP detail. Distinguish an
      // established session dropping (websocket/signaling failure) from never
      // completing a connection (server/transport reachability).
      const kind: FailureKind = this.hasConnected ? "ws" : "tcp";
      this.reportFailure(kind, `ws closed code ${code}${reason ? ` ${reason}` : ""}`);
      this.scheduleReconnect(generation);
    };

    ws.onerror = () => {
      // onclose always follows; the failure is classified there.
    };
  }

  private scheduleReconnect(generation: number) {
    if (this.stopped || generation !== this.connectGeneration) return;
    this.attempt += 1;
    const base = Math.min(15000, 1000 * Math.pow(2, Math.min(this.attempt - 1, 4)));
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.handlers.onStatus("reconnecting", this.attempt);
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || generation !== this.connectGeneration) return;
      this.open();
    }, delay);
  }
}
