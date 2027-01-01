import { useEffect, useState, useSyncExternalStore } from "react";
import type { AnimationIntensity, AppSettings, DesktopSettings } from "./types";

/** Effective animation level applied to the document root (`data-motion`). */
export type EffectiveMotion = "off" | "reduced" | "normal" | "enhanced";

export interface MotionPreferenceInput {
  animationsEnabled?: boolean;
  animationIntensity?: AnimationIntensity;
  reduceMotion?: boolean;
}

/** Coerce persisted/legacy values into a supported intensity. */
export function normalizeAnimationIntensity(value: unknown): AnimationIntensity {
  return value === "reduced" || value === "enhanced" ? value : "normal";
}

/** Current OS-level reduced-motion preference (safe in non-browser contexts). */
export function prefersReducedMotionQuery(): boolean {
  try {
    return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/**
 * Precedence for the effective animation level:
 * 1. `animationsEnabled === false` always turns non-essential motion off.
 * 2. OS `prefers-reduced-motion: reduce`, the legacy `reduceMotion` switch, or
 *    the user's `reduced` intensity caps motion at `reduced`.
 * 3. Otherwise the chosen user intensity (`normal` or `enhanced`).
 */
export function resolveEffectiveMotion(prefs: MotionPreferenceInput, osReduce: boolean): EffectiveMotion {
  if (prefs.animationsEnabled === false) return "off";
  const intensity = normalizeAnimationIntensity(prefs.animationIntensity);
  if (osReduce || prefs.reduceMotion === true || intensity === "reduced") return "reduced";
  return intensity === "enhanced" ? "enhanced" : "normal";
}

/** True when GIF autoplay/static previews and similar heavy motion should stay gated. */
export function desktopPrefersReducedMotion(
  settings: AppSettings | Partial<DesktopSettings> | null | undefined
): boolean {
  const prefs = prefsFromSettings(settings);
  return (
    prefs.animationsEnabled === false ||
    prefs.reduceMotion === true ||
    prefs.animationIntensity === "reduced"
  );
}

function prefsFromSettings(settings: AppSettings | Partial<DesktopSettings> | null | undefined): {
  animationsEnabled: boolean;
  animationIntensity: AnimationIntensity;
  reduceMotion: boolean;
} {
  const source =
    settings && typeof settings === "object" && "desktop" in settings
      ? ((settings as AppSettings).desktop ?? {})
      : ((settings as Partial<DesktopSettings> | null | undefined) ?? {});
  return {
    animationsEnabled: source.animationsEnabled !== false,
    animationIntensity: normalizeAnimationIntensity(source.animationIntensity),
    reduceMotion: source.reduceMotion === true,
  };
}

let lastMotionPrefs = { animationsEnabled: true, animationIntensity: "normal" as AnimationIntensity, reduceMotion: false };
let motionListenerInstalled = false;
let appliedMotionLevel: EffectiveMotion | null = null;
const motionSubscribers = new Set<() => void>();

function notifyMotionSubscribers() {
  for (const fn of motionSubscribers) fn();
}

function subscribeMotionLevel(onChange: () => void): () => void {
  motionSubscribers.add(onChange);
  return () => {
    motionSubscribers.delete(onChange);
  };
}

function writeMotionAttributes(
  prefs: { animationsEnabled: boolean; animationIntensity: AnimationIntensity; reduceMotion: boolean },
  osReduce: boolean
): EffectiveMotion {
  const level = resolveEffectiveMotion(prefs, osReduce);
  const changed = appliedMotionLevel !== level;
  appliedMotionLevel = level;
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.motion = level;
    root.dataset.motionIntensity = prefs.animationIntensity;
    root.dataset.motionEnabled = prefs.animationsEnabled ? "true" : "false";
    root.dataset.motionOs = osReduce ? "reduce" : "normal";
  }
  if (changed) notifyMotionSubscribers();
  return level;
}

function ensureMotionListener() {
  if (motionListenerInstalled || typeof window === "undefined") return;
  try {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const onChange = () => {
      const osReduce = Boolean(mq.matches);
      writeMotionAttributes(lastMotionPrefs, osReduce);
    };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
    else mq.addListener(onChange);
    motionListenerInstalled = true;
  } catch {
    // matchMedia unavailable (SSR/tests) — defaults still apply.
  }
}

/**
 * Apply the persisted animation preferences to the document root and keep the
 * OS reduced-motion listener in sync. Called from store init/updates and app
 * mount so preference changes apply immediately without a restart.
 */
export function syncMotionPreference(
  settings?: AppSettings | Partial<DesktopSettings> | null,
  osReduce: boolean = prefersReducedMotionQuery()
): EffectiveMotion {
  lastMotionPrefs = prefsFromSettings(settings);
  ensureMotionListener();
  return writeMotionAttributes(lastMotionPrefs, osReduce);
}

/** Reset/apply defaults when no settings object is available yet. */
export function applyDefaultMotionPreference(): EffectiveMotion {
  return syncMotionPreference(
    { animationsEnabled: true, animationIntensity: "normal", reduceMotion: false },
    prefersReducedMotionQuery()
  );
}

/** Current effective level, falling back to OS defaults before hydration. */
export function currentEffectiveMotion(): EffectiveMotion {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.motion;
    if (attr === "off" || attr === "reduced" || attr === "normal" || attr === "enhanced") return attr;
  }
  return prefersReducedMotionQuery() ? "reduced" : "normal";
}

/** Whether smooth scrolling is appropriate under the current effective motion. */
export function motionScrollBehavior(): ScrollBehavior {
  const level = currentEffectiveMotion();
  return level === "normal" || level === "enhanced" ? "smooth" : "auto";
}

/** JS-side exit/hold durations kept in sync with the CSS motion tokens. */
export function motionDurationMs(kind: "instant" | "fast" | "normal" | "deliberate" | "exit"): number {
  const level = currentEffectiveMotion();
  if (level === "off") return 0;
  if (level === "reduced") {
    switch (kind) {
      case "instant":
        return 50;
      case "fast":
        return 60;
      case "normal":
        return 90;
      case "deliberate":
        return 110;
      case "exit":
        return 80;
    }
  }
  if (level === "enhanced") {
    switch (kind) {
      case "instant":
        return 90;
      case "fast":
        return 140;
      case "normal":
        return 220;
      case "deliberate":
        return 340;
      case "exit":
        return 170;
    }
  }
  switch (kind) {
    case "instant":
      return 80;
    case "fast":
      return 120;
    case "normal":
      return 180;
    case "deliberate":
      return 280;
    case "exit":
      return 140;
  }
}

/** Reactive `prefers-reduced-motion: reduce` media query hook. */
export function usePrefersReducedMotion(): boolean {
  const [prefers, setPrefers] = useState<boolean>(() => prefersReducedMotionQuery());
  useEffect(() => {
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    } catch {
      return;
    }
    const onChange = () => setPrefers(mq.matches);
    onChange();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    // Older WebKit
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);
  return prefers;
}

function readAppliedMotionLevel(): EffectiveMotion {
  return appliedMotionLevel ?? currentEffectiveMotion();
}

/**
 * Combine the explicit app setting/effective reduce-motion flag, the
 * operating-system preference and the actually applied `data-motion` level
 * (off / reduced cap heavy motion such as GIF autoplay and cinematic previews).
 */
export function useEffectiveReduceMotion(desktopReduceMotion: boolean): boolean {
  const prefers = usePrefersReducedMotion();
  const level = useSyncExternalStore(subscribeMotionLevel, readAppliedMotionLevel, readAppliedMotionLevel);
  return desktopReduceMotion || prefers || level === "off" || level === "reduced";
}
