/**
 * Client-side typing lease controller.
 *
 * Typing state is ephemeral: we send at most one `typing.start` immediately,
 * refresh at most once per `refreshMs` while the user keeps typing, and send
 * `typing.stop` as soon as the draft is sent/cleared, the composer loses
 * focus, or the user stops typing for `ttlMs` (~5 s). The server expires
 * leases after ~5 s even if a stop frame is lost.
 */

// Explicit .ts extension: this module is also imported directly by the Node
// unit tests (e2e/social.unit.mjs) via native type stripping.
import { BRAND_ACCENT } from "./profile.ts";

export interface TypingControllerOptions {
  /** How often an active typing lease is refreshed. Defaults to 2 s. */
  refreshMs?: number;
  /** Stop refreshing and send `typing.stop` after this much input silence. Defaults to 5 s. */
  ttlMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const TYPING_TTL_MS = 5000;
export const TYPING_MAX_USERS = 8;

export type TypingEvent = { type: "typing.start"; channel_id: string } | { type: "typing.stop"; channel_id: string };

export class TypingController {
  private readonly send: (event: TypingEvent) => boolean;
  private readonly refreshMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private channelId: string | null = null;
  private lastStartAt = 0;
  private lastInputAt = 0;
  private timer: unknown = null;
  private active = false;
  /** Number of `typing.start` frames sent (diagnostics/tests). */
  startCount = 0;
  /** Number of `typing.stop` frames sent (diagnostics/tests). */
  stopCount = 0;

  constructor(send: (event: TypingEvent) => boolean, options: TypingControllerOptions = {}) {
    this.send = send;
    this.refreshMs = Math.max(250, options.refreshMs ?? 2000);
    this.ttlMs = Math.max(this.refreshMs, options.ttlMs ?? TYPING_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    const st = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    const ct = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.setTimer = (fn, ms) => st(fn, ms);
    this.clearTimer = (handle) => ct(handle);
  }

  get isActive(): boolean {
    return this.active;
  }

  get activeChannelId(): string | null {
    return this.channelId;
  }

  /**
   * Record user input in `channelId`. Sends `typing.start` immediately when
   * idle, after a channel switch, when offline state was reset, or once the
   * refresh interval has elapsed. Offline/failed sends keep the controller
   * idle until the next keystroke.
   */
  start(channelId: string): void {
    if (!channelId) return;
    if (this.channelId && this.channelId !== channelId) {
      // Switching channels without an explicit stop: never leak a lease into
      // the previous channel.
      this.stop();
    }
    const now = this.now();
    if (!this.active) {
      this.channelId = channelId;
      if (this.sendStart(channelId)) {
        this.active = true;
        this.lastStartAt = now;
        this.lastInputAt = now;
        this.scheduleRefresh();
      }
      return;
    }
    // The user is still actively typing: remember the input so the inactivity
    // stop below only fires after a real pause.
    this.lastInputAt = now;
    if (now - this.lastStartAt >= this.refreshMs) {
      if (this.sendStart(channelId)) {
        this.lastStartAt = now;
        this.scheduleRefresh();
      } else {
        // A failed refresh drops the local lease; the next keystroke starts over.
        this.clearScheduled();
        this.active = false;
        this.channelId = null;
        this.lastStartAt = 0;
        this.lastInputAt = 0;
      }
    }
    // While the lease is still fresh, keep the already scheduled refresh timer.
    // Rescheduling on every keystroke would postpone the refresh forever during
    // continuous typing and let the 5 s server lease lapse.
  }

  /** Send `typing.stop` once (if active) and clear all local state. */
  stop(channelId?: string): void {
    const target = channelId ?? this.channelId;
    const wasActive = this.active;
    this.clearScheduled();
    this.active = false;
    this.channelId = null;
    this.lastStartAt = 0;
    this.lastInputAt = 0;
    if (wasActive && target) {
      this.stopCount += 1;
      this.send({ type: "typing.stop", channel_id: target });
    }
  }

  /** Drop local state without sending anything (hello snapshot, channel change, teardown). */
  reset(): void {
    this.clearScheduled();
    this.active = false;
    this.channelId = null;
    this.lastStartAt = 0;
    this.lastInputAt = 0;
  }

  private sendStart(channelId: string): boolean {
    const ok = this.send({ type: "typing.start", channel_id: channelId });
    if (ok) this.startCount += 1;
    return ok;
  }

  private scheduleRefresh(delayMs: number = this.refreshMs): void {
    this.clearScheduled();
    if (!this.active || !this.channelId) return;
    const channel = this.channelId;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.active || this.channelId !== channel) return;
      const now = this.now();
      if (now - this.lastInputAt >= this.ttlMs) {
        // The user stopped typing while the composer kept focus: end the lease
        // instead of refreshing it forever.
        this.stop();
        return;
      }
      const elapsed = now - this.lastStartAt;
      if (elapsed >= this.refreshMs) {
        if (this.sendStart(channel)) {
          this.lastStartAt = now;
          this.scheduleRefresh();
        } else {
          // A failed refresh drops the local lease; the next keystroke starts over.
          this.active = false;
          this.channelId = null;
          this.lastStartAt = 0;
          this.lastInputAt = 0;
        }
      } else {
        // The host timer fired slightly early; wait only for the remainder.
        this.scheduleRefresh(this.refreshMs - elapsed);
      }
    }, Math.max(0, delayMs));
  }

  private clearScheduled(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }
}

function isBotId(id: string): boolean {
  return id === "siow-music-bot";
}

/** Keep only real, non-self typing users and cap the list for stable layout. */
export function visibleTypingUsers(
  users: { id: string; username?: string; display_name?: string; avatar_color?: string }[] | undefined | null,
  myId: string | null | undefined
): { id: string; username: string; display_name: string; avatar_color: string }[] {
  if (!Array.isArray(users)) return [];
  const seen = new Set<string>();
  const out: { id: string; username: string; display_name: string; avatar_color: string }[] = [];
  for (const u of users) {
    if (!u || typeof u.id !== "string" || !u.id) continue;
    if (u.id === myId || isBotId(u.id)) continue;
    if (seen.has(u.id)) continue;
    seen.add(u.id);
    out.push({
      id: u.id,
      username: u.username ?? "",
      display_name: (u.display_name ?? "").trim() || u.username || "",
      avatar_color: u.avatar_color ?? BRAND_ACCENT,
    });
    if (out.length >= TYPING_MAX_USERS) break;
  }
  return out;
}
