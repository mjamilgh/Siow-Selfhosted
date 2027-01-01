import type {
  MediaQualitySettings,
  ScreenCaptureInfo,
  ScreenFps,
  ScreenPreset,
  ScreenResolution,
  ScreenShareQuality,
  VoiceQualityProfile,
} from "./types";

/**
 * Voice & Video quality model.
 *
 * Everything here is pure, deterministic and safe to use from both editions.
 * Preferences live in the local settings file only; nothing is sent to the server.
 */

export const SCREEN_RESOLUTIONS: readonly ScreenResolution[] = ["480p", "720p", "1080p", "source"];
export const SCREEN_FPS_OPTIONS: readonly ScreenFps[] = [15, 30, 60];
export const SCREEN_PRESETS: readonly ScreenPreset[] = ["low", "balanced", "high", "custom"];
export const VOICE_QUALITY_PROFILES: readonly VoiceQualityProfile[] = ["low", "balanced", "high"];

export const CUSTOM_BITRATE_MIN_KBPS = 300;
export const CUSTOM_BITRATE_MAX_KBPS = 12000;
export const CUSTOM_BITRATE_DEFAULT_KBPS = 3000;

export const SCREEN_RESOLUTION_TARGETS: Record<ScreenResolution, { width: number | null; height: number | null }> = {
  "480p": { width: 854, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  source: { width: null, height: null },
};

export const SCREEN_PRESET_BITRATES_KBPS: Record<Exclude<ScreenPreset, "custom">, number> = {
  low: 800,
  balanced: 2500,
  high: 6000,
};

export const DEFAULT_SCREEN_SHARE_QUALITY: ScreenShareQuality = {
  resolution: "720p",
  fps: 30,
  preset: "balanced",
  customBitrateKbps: CUSTOM_BITRATE_DEFAULT_KBPS,
};

export const DEFAULT_MEDIA_QUALITY: MediaQualitySettings = {
  screenShare: { ...DEFAULT_SCREEN_SHARE_QUALITY },
  voice: "balanced",
};

export function defaultMediaQuality(): MediaQualitySettings {
  return {
    screenShare: { ...DEFAULT_SCREEN_SHARE_QUALITY },
    voice: DEFAULT_MEDIA_QUALITY.voice,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Validate and normalise the persisted screen-share preference. Invalid fields fall back to safe defaults. */
export function sanitizeScreenShareQuality(raw: unknown): ScreenShareQuality {
  const r = isRecord(raw) ? raw : {};
  const resolution = SCREEN_RESOLUTIONS.includes(r.resolution as ScreenResolution)
    ? (r.resolution as ScreenResolution)
    : DEFAULT_SCREEN_SHARE_QUALITY.resolution;
  const fpsNum = typeof r.fps === "number" ? r.fps : Number(r.fps);
  const fps = SCREEN_FPS_OPTIONS.includes(fpsNum as ScreenFps)
    ? (fpsNum as ScreenFps)
    : DEFAULT_SCREEN_SHARE_QUALITY.fps;
  const preset = SCREEN_PRESETS.includes(r.preset as ScreenPreset)
    ? (r.preset as ScreenPreset)
    : DEFAULT_SCREEN_SHARE_QUALITY.preset;
  let custom = typeof r.customBitrateKbps === "number" ? r.customBitrateKbps : Number(r.customBitrateKbps);
  if (!Number.isFinite(custom)) custom = CUSTOM_BITRATE_DEFAULT_KBPS;
  custom = Math.round(Math.min(CUSTOM_BITRATE_MAX_KBPS, Math.max(CUSTOM_BITRATE_MIN_KBPS, custom)));
  return { resolution, fps, preset, customBitrateKbps: custom };
}

/** Validate and normalise the persisted media-quality preference. */
export function sanitizeMediaQuality(raw: unknown): MediaQualitySettings {
  const r = isRecord(raw) ? raw : {};
  const voice = VOICE_QUALITY_PROFILES.includes(r.voice as VoiceQualityProfile)
    ? (r.voice as VoiceQualityProfile)
    : DEFAULT_MEDIA_QUALITY.voice;
  return {
    screenShare: sanitizeScreenShareQuality(r.screenShare),
    voice,
  };
}

// ------------------------------------------------------------------ voice

export interface VoiceProfile {
  id: VoiceQualityProfile;
  /** Sender encoding max bitrate in bits per second. */
  maxBitrate: number;
  /** Opus `maxaveragebitrate` in bits per second (also written to SDP fmtp). */
  opusMaxAverageBitrate: number;
  /** Opus stereo (stereo=1 / sprop-stereo=1). */
  stereo: boolean;
  /** Opus discontinuous transmission (usedtx=1). */
  dtx: boolean;
  /** Opus in-band forward error correction (useinbandfec=1). */
  fec: boolean;
  priority: "very-low" | "low" | "medium" | "high";
  networkPriority: "very-low" | "low" | "medium" | "high";
}

export const VOICE_PROFILES: Record<VoiceQualityProfile, VoiceProfile> = {
  low: {
    id: "low",
    maxBitrate: 24_000,
    opusMaxAverageBitrate: 24_000,
    stereo: false,
    dtx: true,
    fec: true,
    priority: "low",
    networkPriority: "low",
  },
  balanced: {
    id: "balanced",
    maxBitrate: 48_000,
    opusMaxAverageBitrate: 48_000,
    stereo: false,
    dtx: false,
    fec: true,
    priority: "medium",
    networkPriority: "medium",
  },
  high: {
    id: "high",
    maxBitrate: 96_000,
    opusMaxAverageBitrate: 96_000,
    stereo: true,
    dtx: false,
    fec: true,
    priority: "high",
    networkPriority: "high",
  },
};

export function voiceProfile(id: VoiceQualityProfile): VoiceProfile {
  return VOICE_PROFILES[id] ?? VOICE_PROFILES.balanced;
}

export function voiceProfileFor(settings: MediaQualitySettings | undefined): VoiceProfile {
  return voiceProfile(settings?.voice ?? "balanced");
}

/**
 * Rewrite the Opus `a=fmtp` parameters in a local SDP offer/answer so that the
 * negotiated Opus encoder uses the selected profile (bitrate, stereo, DTX, FEC).
 * Non-Opus codecs and unrelated fmtp parameters are left untouched.
 */
export function mungeOpusSdp(sdp: string, profile: VoiceProfile): string {
  if (!sdp) return sdp;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const opusPayloads = new Set<string>();
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?/i.exec(line);
    if (m) opusPayloads.add(m[1]);
  }
  if (opusPayloads.size === 0) return sdp;
  const overrides: Record<string, string> = {
    stereo: profile.stereo ? "1" : "0",
    "sprop-stereo": profile.stereo ? "1" : "0",
    usedtx: profile.dtx ? "1" : "0",
    useinbandfec: profile.fec ? "1" : "0",
    maxaveragebitrate: String(profile.opusMaxAverageBitrate),
  };
  const out = lines.map((line) => {
    const m = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (!m || !opusPayloads.has(m[1])) return line;
    const params: string[] = [];
    const seen = new Set<string>();
    for (const part of m[2].split(";")) {
      const p = part.trim();
      if (!p) continue;
      const eq = p.indexOf("=");
      const key = (eq >= 0 ? p.slice(0, eq) : p).trim().toLowerCase();
      if (key in overrides) {
        if (!seen.has(key)) {
          params.push(`${key}=${overrides[key]}`);
          seen.add(key);
        }
        continue;
      }
      params.push(p);
    }
    for (const [k, v] of Object.entries(overrides)) {
      if (!seen.has(k)) params.push(`${k}=${v}`);
    }
    return `a=fmtp:${m[1]} ${params.join(";")}`;
  });
  return out.join(eol);
}

// --------------------------------------------------------------- screen share

export interface ScreenProfile {
  resolution: ScreenResolution;
  width: number | null;
  height: number | null;
  fps: ScreenFps;
  preset: ScreenPreset;
  bitrateKbps: number;
  degradationPreference: "maintain-framerate" | "balanced" | "maintain-resolution";
}

export function screenProfile(settings: ScreenShareQuality | undefined): ScreenProfile {
  const clean = sanitizeScreenShareQuality(settings);
  const target = SCREEN_RESOLUTION_TARGETS[clean.resolution];
  const bitrateKbps =
    clean.preset === "custom" ? clean.customBitrateKbps : SCREEN_PRESET_BITRATES_KBPS[clean.preset];
  const degradationPreference =
    clean.preset === "low" ? "maintain-framerate" : clean.preset === "high" ? "maintain-resolution" : "balanced";
  return {
    resolution: clean.resolution,
    width: target.width,
    height: target.height,
    fps: clean.fps,
    preset: clean.preset,
    bitrateKbps,
    degradationPreference,
  };
}

export function screenProfileFor(settings: MediaQualitySettings | undefined): ScreenProfile {
  return screenProfile(settings?.screenShare);
}

/** Capture constraints used both for getDisplayMedia() and track.applyConstraints(). */
export function screenVideoConstraints(settings: ScreenShareQuality | undefined): MediaTrackConstraints {
  const p = screenProfile(settings);
  const constraints: MediaTrackConstraints = {
    frameRate: { ideal: p.fps, max: p.fps },
  };
  if (p.width !== null && p.height !== null) {
    constraints.width = { max: p.width };
    constraints.height = { max: p.height };
  }
  return constraints;
}

/**
 * Additional encoder downscaling needed when the capture frame is still larger
 * than the selected resolution (for example when applyConstraints is unsupported).
 */
export function encoderScaleDown(
  actual: { width: number | null; height: number | null },
  profile: ScreenProfile
): number | undefined {
  if (profile.width === null || profile.height === null) return undefined;
  const w = actual.width ?? 0;
  const h = actual.height ?? 0;
  if (!w || !h) return undefined;
  const scale = Math.max(w / profile.width, h / profile.height);
  return scale > 1.001 ? Math.min(8, Math.round(scale * 1000) / 1000) : undefined;
}

/** Standard height class label for actual capture dimensions, or null when non-standard. */
export function standardCaptureLabel(width: number | null, height: number | null): string | null {
  if (!width || !height) return null;
  if (height === 480 && width <= 854) return "480p";
  if (height === 720 && width <= 1280) return "720p";
  if (height === 1080 && width <= 1920) return "1080p";
  if (height === 360 && width <= 640) return "360p";
  if (height === 240 && width <= 426) return "240p";
  return null;
}

/** Actual outgoing capture values from a MediaStreamTrack, normalised and safe. */
export function readCaptureInfo(
  trackSettings: MediaTrackSettings | undefined,
  requested: ScreenShareQuality | undefined,
  profile: ScreenProfile,
  scaleDownBy = 1
): ScreenCaptureInfo {
  const clean = sanitizeScreenShareQuality(requested);
  const w = Number(trackSettings?.width);
  const h = Number(trackSettings?.height);
  const fps = Number(trackSettings?.frameRate);
  const scale = Number.isFinite(scaleDownBy) && scaleDownBy > 1 ? scaleDownBy : 1;
  const hasSize = Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
  return {
    width: hasSize ? Math.max(1, Math.round(w / scale)) : null,
    height: hasSize ? Math.max(1, Math.round(h / scale)) : null,
    frameRate: Number.isFinite(fps) && fps > 0 ? Math.min(Math.round(fps * 10) / 10, profile.fps) : null,
    bitrateKbps: profile.bitrateKbps,
    resolution: clean.resolution,
    fps: clean.fps,
    preset: clean.preset,
  };
}

/** Short label for the actual pixel height, e.g. 720p, or WIDTH×HEIGHT for non-standard sizes. */
export function captureResolutionLabel(info: { width: number | null; height: number | null }): string {
  const { width, height } = info;
  if (!width || !height) return "—";
  if (height === 2160) return "4K";
  if (height === 1440) return "1440p";
  if (height === 1080) return "1080p";
  if (height === 720) return "720p";
  if (height === 480) return "480p";
  return `${width}×${height}`;
}

export function roundedFrameRate(frameRate: number | null): number | null {
  if (frameRate === null || !Number.isFinite(frameRate) || frameRate <= 0) return null;
  return Math.max(1, Math.round(frameRate));
}

/** Label for a voice profile's encoding, e.g. "Opus · 48 kbps · Mono · FEC". */
export function voiceProfileSummary(profile: VoiceProfile, kbpsLabel = "kbps"): string {
  const kbps = Math.round(profile.opusMaxAverageBitrate / 1000);
  const channels = profile.stereo ? "Stereo" : "Mono";
  const extras: string[] = [];
  if (profile.fec) extras.push("FEC");
  if (profile.dtx) extras.push("DTX");
  return `Opus · ${kbps} ${kbpsLabel} · ${channels}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
}

export function captureInfoEqual(a: ScreenCaptureInfo | null, b: ScreenCaptureInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.frameRate === b.frameRate &&
    a.bitrateKbps === b.bitrateKbps &&
    a.resolution === b.resolution &&
    a.fps === b.fps &&
    a.preset === b.preset
  );
}
