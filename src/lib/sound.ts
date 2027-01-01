import type { AppSettings, SoundEventKey, SoundSettings, SoundSettingsPatch } from "./types";

/**
 * Local, synthesized social sound effects.
 *
 * A dedicated AudioContext is used here — never the voice engine's context —
 * and nothing is routed to a MediaStream destination, so these tones are never
 * captured by the microphone or sent over WebRTC. No external audio assets are
 * loaded.
 */

export const SOUND_EVENT_KEYS: SoundEventKey[] = [
  "voiceJoin",
  "voiceLeave",
  "voiceDisconnect",
  "voiceReconnect",
  "shareStart",
  "shareStop",
  "selfJoin",
  "selfLeave",
  "selfDisconnect",
  "selfReconnect",
  "message",
  "mention",
];

export const DEFAULT_SOUNDS: SoundSettings = {
  enabled: true,
  volume: 0.6,
  respectDnd: true,
  events: {
    voiceJoin: true,
    voiceLeave: true,
    voiceDisconnect: true,
    voiceReconnect: true,
    shareStart: true,
    shareStop: true,
    selfJoin: true,
    selfLeave: true,
    selfDisconnect: true,
    selfReconnect: true,
    message: true,
    mention: true,
  },
};

/** Merge stored (possibly partial/legacy) sound preferences with defaults. */
export function soundSettings(settings: Pick<AppSettings, "sounds"> | null | undefined): SoundSettings {
  const raw = (settings?.sounds ?? {}) as Partial<SoundSettings>;
  const rawEvents = (raw.events ?? {}) as Partial<Record<SoundEventKey, boolean>>;
  const events = { ...DEFAULT_SOUNDS.events };
  for (const key of SOUND_EVENT_KEYS) {
    if (typeof rawEvents[key] === "boolean") events[key] = rawEvents[key] as boolean;
  }
  const rawVolume = typeof raw.volume === "number" && Number.isFinite(raw.volume) ? raw.volume : DEFAULT_SOUNDS.volume;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SOUNDS.enabled,
    volume: Math.max(0, Math.min(1, rawVolume)),
    respectDnd: typeof raw.respectDnd === "boolean" ? raw.respectDnd : DEFAULT_SOUNDS.respectDnd,
    events,
  };
}

/** Apply a partial patch on top of already-normalized sound preferences. */
export function mergeSoundSettings(base: SoundSettings, patch: SoundSettingsPatch): SoundSettings {
  const events = { ...base.events };
  if (patch.events) {
    for (const key of SOUND_EVENT_KEYS) {
      const value = patch.events[key];
      if (typeof value === "boolean") events[key] = value;
    }
  }
  const rawVolume = typeof patch.volume === "number" && Number.isFinite(patch.volume) ? patch.volume : base.volume;
  return {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
    volume: Math.max(0, Math.min(1, rawVolume)),
    respectDnd: typeof patch.respectDnd === "boolean" ? patch.respectDnd : base.respectDnd,
    events,
  };
}

interface ToneSpec {
  freq: number;
  /** Start offset in seconds relative to the play call. */
  at: number;
  /** Duration in seconds. */
  dur: number;
  type: OscillatorType;
  gain?: number;
  /** Optional glide target frequency. */
  to?: number;
}

const SOUND_RECIPES: Record<SoundEventKey, ToneSpec[]> = {
  // Soft two-note rising chime.
  voiceJoin: [
    { freq: 523.25, at: 0, dur: 0.11, type: "sine", gain: 0.8 },
    { freq: 659.25, at: 0.09, dur: 0.16, type: "sine", gain: 0.75 },
  ],
  // Gentle descending pair.
  voiceLeave: [
    { freq: 440, at: 0, dur: 0.11, type: "sine", gain: 0.75 },
    { freq: 349.23, at: 0.085, dur: 0.16, type: "sine", gain: 0.65 },
  ],
  // Lower, slightly hollow tone for an unexpected drop.
  voiceDisconnect: [
    { freq: 329.63, at: 0, dur: 0.16, type: "triangle", gain: 0.7 },
    { freq: 246.94, at: 0.13, dur: 0.24, type: "triangle", gain: 0.65 },
  ],
  // Quick three-note rising arpeggio.
  voiceReconnect: [
    { freq: 392, at: 0, dur: 0.09, type: "sine", gain: 0.7 },
    { freq: 523.25, at: 0.07, dur: 0.09, type: "sine", gain: 0.7 },
    { freq: 659.25, at: 0.14, dur: 0.16, type: "sine", gain: 0.75 },
  ],
  shareStart: [
    { freq: 659.25, at: 0, dur: 0.1, type: "triangle", gain: 0.65 },
    { freq: 987.77, at: 0.08, dur: 0.18, type: "triangle", gain: 0.6 },
  ],
  shareStop: [
    { freq: 659.25, at: 0, dur: 0.1, type: "triangle", gain: 0.6 },
    { freq: 440, at: 0.08, dur: 0.16, type: "triangle", gain: 0.55 },
  ],
  selfJoin: [{ freq: 587.33, at: 0, dur: 0.12, type: "sine", gain: 0.5 }],
  selfLeave: [{ freq: 392, at: 0, dur: 0.14, type: "sine", gain: 0.45 }],
  selfDisconnect: [{ freq: 277.18, at: 0, dur: 0.2, type: "sine", gain: 0.45 }],
  selfReconnect: [
    { freq: 523.25, at: 0, dur: 0.09, type: "sine", gain: 0.5 },
    { freq: 783.99, at: 0.08, dur: 0.14, type: "sine", gain: 0.5 },
  ],
  // Subtle message pop.
  message: [{ freq: 740, at: 0, dur: 0.085, type: "sine", gain: 0.45, to: 622 }],
  // Distinct attention-getting mention chime.
  mention: [
    { freq: 880, at: 0, dur: 0.13, type: "sine", gain: 0.75 },
    { freq: 1174.66, at: 0.11, dur: 0.22, type: "sine", gain: 0.7 },
  ],
};

export interface PlayOptions {
  /** Identical keys inside the dedupe window are ignored. */
  dedupeKey?: string;
  /** Rapid events sharing a group key play at most once per group window. */
  groupKey?: string;
  groupWindowMs?: number;
  /** Overrides only the duration window associated with this key. */
  dedupeWindowMs?: number;
}

const DEFAULT_DEDUPE_WINDOW_MS = 1800;

export class SoundManager {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private prefs: SoundSettings = { ...DEFAULT_SOUNDS, events: { ...DEFAULT_SOUNDS.events } };
  private dnd = false;
  private tornDown = false;
  private recent = new Map<string, number>();
  private groups = new Map<string, number>();
  /** Test/diagnostic counter: number of tones actually scheduled. */
  playedCount = 0;
  /** Test/diagnostic log of scheduled event keys. */
  playedKeys: SoundEventKey[] = [];

  /** Update the effective preferences (called by the store on every settings change). */
  configure(prefs: SoundSettings, dnd: boolean): void {
    this.prefs = prefs;
    this.dnd = dnd;
    this.syncMasterGain();
  }

  /** Re-enable playback after entering a new session. */
  arm(): void {
    this.tornDown = false;
  }

  /** Must be called from a user gesture (pointerdown/keydown). */
  unlock(): void {
    if (this.tornDown) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const state = String(ctx.state);
    if (state === "suspended" || state === "interrupted") {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
  }

  /** Stop all scheduling and release the context (sign-out, session expiry, unmount). */
  teardown(): void {
    this.tornDown = true;
    this.recent.clear();
    this.groups.clear();
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    if (ctx) {
      try {
        if (ctx.state !== "closed") void Promise.resolve(ctx.close()).catch(() => {});
      } catch {
        // Ignore contexts that are already closed or unavailable.
      }
    }
  }

  get isUnlocked(): boolean {
    return Boolean(this.ctx && this.ctx.state === "running");
  }

  get isTornDown(): boolean {
    return this.tornDown;
  }

  /**
   * Play a social sound effect if enabled, permitted by DND and not deduped.
   * Returns true when a tone was scheduled.
   */
  play(key: SoundEventKey, options: PlayOptions = {}): boolean {
    if (this.tornDown) return false;
    const prefs = this.prefs;
    if (!prefs.enabled || prefs.volume <= 0) return false;
    if (prefs.respectDnd && this.dnd) return false;
    if (!prefs.events[key]) return false;

    const nowMs = Date.now();
    this.prune(nowMs);

    if (options.dedupeKey) {
      const last = this.recent.get(options.dedupeKey);
      const windowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
      if (last !== undefined && nowMs - last < windowMs) return false;
    }
    if (options.groupKey) {
      const last = this.groups.get(options.groupKey);
      const windowMs = options.groupWindowMs ?? 600;
      if (last !== undefined && nowMs - last < windowMs) return false;
    }

    const ctx = this.ensureContext();
    if (!ctx) return false;
    const ctxState = String(ctx.state);
    if (ctxState !== "running") {
      // Never queue tones into a suspended context: resume on demand and drop
      // this event so old sounds do not burst out all at once later.
      if (ctxState === "suspended" || ctxState === "interrupted") {
        void Promise.resolve(ctx.resume()).catch(() => {});
      }
      return false;
    }

    const master = this.master;
    if (!master) return false;
    this.syncMasterGain();

    const recipe = SOUND_RECIPES[key];
    const t0 = ctx.currentTime + 0.005;
    try {
      for (const tone of recipe) {
        this.scheduleTone(ctx, master, tone, t0);
      }
    } catch {
      return false;
    }

    if (options.dedupeKey) this.recent.set(options.dedupeKey, nowMs);
    if (options.groupKey) this.groups.set(options.groupKey, nowMs);
    this.playedCount += 1;
    this.playedKeys.push(key);
    if (this.playedKeys.length > 50) this.playedKeys.shift();
    return true;
  }

  /**
   * Preview a tone from the settings tab. Ignores the enabled/event/DND gates
   * (the user explicitly asked to hear it) and waits for `resume()` so the
   * very first click also produces sound under browser autoplay policies.
   */
  preview(key: SoundEventKey): void {
    if (this.tornDown) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.syncMasterGain();
    const schedule = () => {
      if (this.tornDown) return;
      if (String(ctx.state) !== "running") return;
      const master = this.master;
      if (!master) return;
      try {
        const recipe = SOUND_RECIPES[key];
        const t0 = ctx.currentTime + 0.005;
        for (const tone of recipe) this.scheduleTone(ctx, master, tone, t0);
      } catch {
        // Audio unavailable; ignore preview failures.
      }
    };
    if (String(ctx.state) === "running") {
      schedule();
    } else {
      try {
        void Promise.resolve(ctx.resume())
          .then(() => schedule())
          .catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (typeof window === "undefined") return null;
    const Ctor: typeof AudioContext | undefined =
      (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      const master = ctx.createGain();
      master.gain.value = this.prefs.volume;
      master.connect(ctx.destination);
      this.ctx = ctx;
      this.master = master;
      return ctx;
    } catch {
      return null;
    }
  }

  private syncMasterGain(): void {
    if (!this.master) return;
    try {
      this.master.gain.value = this.prefs.volume;
    } catch {
      // ignore read-only mocks
    }
  }

  private scheduleTone(ctx: AudioContext, master: GainNode, tone: ToneSpec, t0: number): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = t0 + tone.at;
    const end = start + tone.dur;
    const peak = Math.max(0.0002, Math.min(1, (tone.gain ?? 0.6) * 0.36));
    osc.type = tone.type;
    osc.frequency.setValueAtTime(tone.freq, start);
    if (tone.to && tone.to !== tone.freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, tone.to), end);
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(peak, start + Math.min(0.02, tone.dur * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    gain.connect(master);
    osc.start(start);
    osc.stop(end + 0.02);
  }

  private prune(nowMs: number): void {
    for (const [key, at] of this.recent) {
      if (nowMs - at > 10_000) this.recent.delete(key);
    }
    for (const [key, at] of this.groups) {
      if (nowMs - at > 10_000) this.groups.delete(key);
    }
    if (this.recent.size > 200) this.recent.clear();
    if (this.groups.size > 200) this.groups.clear();
  }
}

/** Singleton used by the store and UI. */
export const soundManager = new SoundManager();

/** Localized-independent helper used by the store to map a voice action to a sound key. */
export function voiceActivitySoundKey(
  action: "joined" | "left" | "disconnected" | "reconnected" | "share_started" | "share_stopped",
  self: boolean
): SoundEventKey {
  if (action === "share_started") return "shareStart";
  if (action === "share_stopped") return "shareStop";
  if (action === "joined") return self ? "selfJoin" : "voiceJoin";
  if (action === "reconnected") return self ? "selfReconnect" : "voiceReconnect";
  if (action === "disconnected") return self ? "selfDisconnect" : "voiceDisconnect";
  return self ? "selfLeave" : "voiceLeave";
}
