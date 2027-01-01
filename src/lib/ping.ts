/**
 * Real-time server WebSocket latency measurement.
 *
 * Centralized tuning for the heartbeat and the Discord-style ping indicator.
 * RTT is measured on the WebSocket using performance.now() in ws.ts.
 */
export const PING_INTERVAL_MS = 3000;
/** A heartbeat with no matching pong after this long is treated as lost. */
export const PING_TIMEOUT_MS = 4500;
/** Housekeeping tick used to check pending timeouts and schedule the next heartbeat. */
export const PING_TICK_MS = 500;

/** Quality thresholds in milliseconds: green < 100, yellow 100-200, red > 200. */
export const PING_GOOD_BELOW_MS = 100;
export const PING_FAIR_MAX_MS = 200;

export type PingQuality = "good" | "fair" | "poor" | "none";
export type PingStatus = "unavailable" | "measuring" | "ready";

export interface PingState {
  status: PingStatus;
  rttMs: number | null;
  /** Monotonic-ish sample counter so every completed measurement is observable. */
  seq: number;
  updatedAt: number | null;
}

/** Raw measurement reported by WsClient (singleton per connection). */
export interface PingSample {
  status: "ready" | "unavailable";
  rttMs: number | null;
}

export function initialPingState(): PingState {
  return { status: "unavailable", rttMs: null, seq: 0, updatedAt: null };
}

export function pingQuality(rttMs: number | null): PingQuality {
  if (rttMs === null || !Number.isFinite(rttMs) || rttMs < 0) return "none";
  if (rttMs < PING_GOOD_BELOW_MS) return "good";
  if (rttMs <= PING_FAIR_MAX_MS) return "fair";
  return "poor";
}
