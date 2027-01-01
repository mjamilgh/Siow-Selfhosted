import { useEffect, useRef, useState } from "react";
import { ChevronDown, SlidersHorizontal, X } from "lucide-react";
import { useStore } from "../lib/store";
import { useT } from "../i18n";
import type {
  ScreenFps,
  ScreenPreset,
  ScreenResolution,
  ScreenShareQuality,
  VoiceQualityProfile,
} from "../lib/types";
import {
  CUSTOM_BITRATE_MAX_KBPS,
  CUSTOM_BITRATE_MIN_KBPS,
  SCREEN_FPS_OPTIONS,
  SCREEN_PRESETS,
  SCREEN_RESOLUTIONS,
  VOICE_QUALITY_PROFILES,
  captureResolutionLabel,
  roundedFrameRate,
  sanitizeMediaQuality,
} from "../lib/mediaQuality";

interface Option<T> {
  value: T;
  label: string;
}

function Segmented<T extends string | number>({
  label,
  group,
  value,
  options,
  onChange,
}: {
  label: string;
  group: string;
  value: T;
  options: Option<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="quality-field">
      <span className="quality-label">{label}</span>
      <div className="segmented" role="radiogroup" aria-label={label} data-quality-group={group}>
        {options.map((o) => {
          const active = o.value === value;
          return (
            <button
              key={String(o.value)}
              type="button"
              role="radio"
              aria-checked={active}
              data-value={String(o.value)}
              className={`segmented-btn ${active ? "active" : ""}`}
              onClick={() => {
                if (!active) onChange(o.value);
              }}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CustomBitrateInput({
  valueKbps,
  onCommit,
}: {
  valueKbps: number;
  onCommit: (kbps: number) => void;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const [text, setText] = useState(String(valueKbps));

  useEffect(() => {
    setText(String(valueKbps));
  }, [valueKbps]);

  const clamp = (raw: string): number | null => {
    if (raw.trim() === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.min(CUSTOM_BITRATE_MAX_KBPS, Math.max(CUSTOM_BITRATE_MIN_KBPS, Math.round(n)));
  };

  const commit = (raw: string) => {
    const next = clamp(raw);
    const finalValue = next ?? valueKbps;
    setText(String(finalValue));
    if (finalValue !== valueKbps) onCommit(finalValue);
  };

  return (
    <label className="field quality-custom">
      <span>{t("quality.customBitrate")}</span>
      <input
        className="input ltr"
        dir="ltr"
        type="number"
        inputMode="numeric"
        min={CUSTOM_BITRATE_MIN_KBPS}
        max={CUSTOM_BITRATE_MAX_KBPS}
        step={100}
        value={text}
        data-quality-group="custom-bitrate"
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          const next = clamp(raw);
          if (next !== null && next !== valueKbps) onCommit(next);
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      <small className="field-hint ltr" dir="ltr">
        {CUSTOM_BITRATE_MIN_KBPS}–{CUSTOM_BITRATE_MAX_KBPS} kbps
      </small>
    </label>
  );
}

const PRESET_KEYS: Record<ScreenPreset, string> = {
  low: "quality.presetLow",
  balanced: "quality.presetBalanced",
  high: "quality.presetHigh",
  custom: "quality.presetCustom",
};

/** Screen-sharing resolution, frame-rate and quality controls. */
export function ScreenQualityControls({
  quality,
  onChange,
  compact = false,
}: {
  quality: ScreenShareQuality;
  onChange: (next: ScreenShareQuality) => void;
  compact?: boolean;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const patch = (part: Partial<ScreenShareQuality>) => onChange({ ...quality, ...part });

  const resolutionOptions: Option<ScreenResolution>[] = SCREEN_RESOLUTIONS.map((r) => ({
    value: r,
    label: r === "source" ? t("quality.source") : r,
  }));
  const fpsOptions: Option<ScreenFps>[] = SCREEN_FPS_OPTIONS.map((f) => ({
    value: f,
    label: `${f} FPS`,
  }));
  const presetOptions: Option<ScreenPreset>[] = SCREEN_PRESETS.map((p) => ({
    value: p,
    label: t(PRESET_KEYS[p]),
  }));

  return (
    <div className={`quality-controls ${compact ? "compact" : ""}`}>
      <Segmented
        label={t("quality.resolution")}
        group="resolution"
        value={quality.resolution}
        options={resolutionOptions}
        onChange={(resolution) => patch({ resolution })}
      />
      <Segmented
        label={t("quality.frameRate")}
        group="fps"
        value={quality.fps}
        options={fpsOptions}
        onChange={(fps) => patch({ fps })}
      />
      <Segmented
        label={t("quality.preset")}
        group="preset"
        value={quality.preset}
        options={presetOptions}
        onChange={(preset) => patch({ preset })}
      />
      {quality.preset === "custom" && (
        <CustomBitrateInput
          valueKbps={quality.customBitrateKbps}
          onCommit={(customBitrateKbps) => patch({ customBitrateKbps })}
        />
      )}
    </div>
  );
}

const VOICE_KEYS: Record<VoiceQualityProfile, string> = {
  low: "quality.voiceLow",
  balanced: "quality.voiceBalanced",
  high: "quality.voiceHigh",
};

/** Voice encoding profile selector. */
export function VoiceQualityControl({
  value,
  onChange,
}: {
  value: VoiceQualityProfile;
  onChange: (next: VoiceQualityProfile) => void;
}) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const options: Option<VoiceQualityProfile>[] = VOICE_QUALITY_PROFILES.map((p) => ({
    value: p,
    label: t(VOICE_KEYS[p]),
  }));
  return (
    <Segmented
      label={t("quality.voiceTitle")}
      group="voice"
      value={value}
      options={options}
      onChange={onChange}
    />
  );
}

/**
 * Compact quality indicator for the local sharer. It shows the capture state
 * actually reported by the outgoing video track, and opens the quality controls
 * in-place so the sharer never has to leave the screen-sharing surface.
 */
export function ScreenQualityPill() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const capture = useStore((s) => s.voice.screenCapture);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!capture) setOpen(false);
  }, [capture]);

  if (!capture) return null;

  const mediaQuality = sanitizeMediaQuality(settings.mediaQuality);
  const fps = roundedFrameRate(capture.frameRate) ?? capture.fps;
  const resolution = captureResolutionLabel(capture);

  return (
    <div className="quality-pill-wrap" ref={rootRef}>
      <button
        type="button"
        className="quality-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("quality.openScreenSettings")}
        title={t("quality.openScreenSettings")}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={13} />
        <span className="ltr" dir="ltr">
          {resolution} · {fps} FPS
        </span>
        <ChevronDown size={13} className={open ? "quality-chevron open" : "quality-chevron"} />
      </button>
      {open && (
        <div className="quality-pop" role="dialog" aria-label={t("quality.screenTitle")}>
          <div className="quality-pop-head">
            <strong>{t("quality.screenTitle")}</strong>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("quality.close")}
              onClick={() => setOpen(false)}
            >
              <X size={15} />
            </button>
          </div>
          <ScreenQualityControls
            compact
            quality={mediaQuality.screenShare}
            onChange={(screenShare) => updateSettings({ mediaQuality: { ...mediaQuality, screenShare } })}
          />
          <div className="field-hint">{t("quality.liveApply")}</div>
        </div>
      )}
    </div>
  );
}
