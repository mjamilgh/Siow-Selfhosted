/**
 * Bounded, in-memory connection event history.
 *
 * Every entry is derived from a real runtime observation (HTTP/WS/RTP/ICE),
 * selection transition, network hint or user-initiated diagnostic action. No
 * entry is ever fabricated or backfilled. The log is intentionally small and
 * local: it is never transmitted anywhere and contains only redacted-at-render
 * metadata (display/export layer masks IP addresses and strips secrets).
 */
export type ConnectionEventSeverity = "info" | "success" | "warn" | "error";

export type ConnectionEventCategory =
  | "transport"
  | "selection"
  | "network"
  | "websocket"
  | "media"
  | "diagnostic"
  | "app";

export interface ConnectionEvent {
  id: number;
  /** Wall-clock epoch milliseconds when the event (last) occurred. */
  at: number;
  severity: ConnectionEventSeverity;
  category: ConnectionEventCategory;
  /** Stable code for localization (`ci.ev.<code>`). */
  code: string;
  /** Human-readable English fallback / structured summary. */
  message: string;
  /** Optional additional measured detail (masked at display/export). */
  detail?: string;
  service?: string;
  transport?: string;
  /** Number of identical consecutive occurrences coalesced into this entry. */
  repeats: number;
}

export interface ConnectionEventInput {
  severity?: ConnectionEventSeverity;
  category: ConnectionEventCategory;
  code: string;
  message: string;
  detail?: string;
  service?: string;
  transport?: string;
  at?: number;
}

export const MAX_CONNECTION_EVENTS = 300;
const DEDUPE_WINDOW_MS = 4000;

let seq = 0;
let events: ConnectionEvent[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // telemetry listeners must never break transport handling
    }
  }
}

export function recordConnectionEvent(input: ConnectionEventInput): ConnectionEvent {
  const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
  const severity = input.severity ?? "info";
  const message = String(input.message ?? "");
  const detail = input.detail === undefined ? undefined : String(input.detail);
  const last = events[events.length - 1];
  if (
    last &&
    last.code === input.code &&
    last.category === input.category &&
    last.severity === severity &&
    last.service === input.service &&
    last.transport === input.transport &&
    last.detail === detail &&
    at >= last.at &&
    at - last.at <= DEDUPE_WINDOW_MS
  ) {
    // Coalesce repeated failures/heartbeats within a short window so a flapping
    // path does not evict useful history, while still reflecting liveness.
    last.at = at;
    last.repeats += 1;
    emit();
    return last;
  }
  seq += 1;
  const entry: ConnectionEvent = {
    id: seq,
    at,
    severity,
    category: input.category,
    code: String(input.code),
    message,
    detail,
    service: input.service,
    transport: input.transport,
    repeats: 1,
  };
  events.push(entry);
  if (events.length > MAX_CONNECTION_EVENTS) {
    events = events.slice(events.length - MAX_CONNECTION_EVENTS);
  }
  emit();
  return entry;
}

/** Oldest → newest copy of the bounded event history. */
export function getConnectionEvents(): ConnectionEvent[] {
  return events.map((e) => ({ ...e }));
}

export function subscribeConnectionEvents(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function clearConnectionEvents(): void {
  if (events.length === 0) return;
  events = [];
  emit();
}

/** Test-only reset (also resets id sequence for deterministic assertions). */
export function __resetTelemetryForTests(): void {
  events = [];
  seq = 0;
  listeners.clear();
}
