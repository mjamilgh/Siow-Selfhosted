import type { TFn } from "../i18n";
import type { PresencePreference } from "./types";

/** Icon identifiers accepted by the server for custom profile badges. */
export const BADGE_ICON_NAMES = [
  "award",
  "shield",
  "star",
  "heart",
  "crown",
  "zap",
  "flame",
  "sparkles",
  "leaf",
  "gem",
  "rocket",
  "music",
  "code",
  "camera",
  "book",
  "trophy",
  "medal",
  "check",
  "wrench",
  "palette",
] as const;

export type BadgeIconName = (typeof BADGE_ICON_NAMES)[number];

/** Brand accent ("Aurora Teal") used whenever no per-user colour exists. */
export const BRAND_ACCENT = "#38d9c7";

/** Accent colour presets offered by the profile editor. */
export const ACCENT_SWATCHES = [
  "#38d9c7",
  "#3498db",
  "#8b7cf6",
  "#2ecc71",
  "#f1c40f",
  "#e67e22",
  "#e74c3c",
  "#eb459e",
  "#9b59b6",
  "#95a5a6",
] as const;

export const BADGE_COLOR_SWATCHES = [
  "#38d9c7",
  "#3498db",
  "#8b7cf6",
  "#2ecc71",
  "#f1c40f",
  "#e67e22",
  "#e74c3c",
  "#eb459e",
  "#9b59b6",
  "#99aab5",
] as const;

export const PRESENCE_PREFERENCES: PresencePreference[] = ["online", "idle", "dnd", "invisible"];

export type PresenceKey = "online" | "idle" | "dnd" | "invisible" | "offline";

export function isHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/** Accepts `#rgb` or `#rrggbb` and returns lowercase `#rrggbb`, or null. */
export function normalizeHexColor(value: string): string | null {
  const raw = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  return null;
}

export function presenceKey(value: string | null | undefined): PresenceKey {
  switch ((value ?? "").trim().toLowerCase()) {
    case "online":
      return "online";
    case "idle":
      return "idle";
    case "dnd":
      return "dnd";
    case "invisible":
      return "invisible";
    case "offline":
      return "offline";
    default:
      return "offline";
  }
}

export function presenceLabel(value: string | null | undefined, t: TFn): string {
  return t(`presence.${presenceKey(value)}`);
}

/** Unicode code-point length, matching Rust `chars().count()`. */
export function charCount(value: string): number {
  return Array.from(value).length;
}

export function pickAccent(accent: string | null | undefined, fallbackColor?: string | null): string {
  if (isHexColor(accent)) return accent;
  if (isHexColor(fallbackColor)) return fallbackColor;
  return BRAND_ACCENT;
}

/** Convert `#rgb` / `#rrggbb` to an rgba() string; falls back to the accent colour. */
export function hexToRgba(color: string | null | undefined, alpha: number): string {
  let raw = (color ?? "").trim().replace("#", "");
  if (raw.length === 3) raw = raw.split("").map((c) => c + c).join("");
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) raw = BRAND_ACCENT.slice(1);
  const num = parseInt(raw, 16);
  const r = (num >> 16) & 0xff;
  const g = (num >> 8) & 0xff;
  const b = num & 0xff;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** Darken a hex colour by `amount` (negative) or lighten it (positive). */
export function shadeHex(color: string, amount: number): string {
  let h = color.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const num = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(num)) return "#1b6f68";
  const clampByte = (v: number) => Math.max(0, Math.min(255, v));
  const r = clampByte(((num >> 16) & 0xff) + amount);
  const g = clampByte(((num >> 8) & 0xff) + amount);
  const b = clampByte((num & 0xff) + amount);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Localized calendar date (year + month + day) for account creation timestamps. */
export function formatJoinDate(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(d);
  } catch {
    return d.toLocaleDateString();
  }
}

/**
 * Translate an error from the profile/badge API into a localized, user-facing
 * message. Falls back to the server's raw message (never an internal path).
 */
export function describeProfileError(error: unknown, t: TFn): string {
  const raw = typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status?: unknown }).status)
      : 0;
  const l = raw.toLowerCase();

  if (l.includes("display name must be")) return t("profile.err.displayNameLength");
  if (l.includes("display name contains")) return t("profile.err.displayNameChars");
  if (l.includes("bio must be at most") || l.includes("bio contains")) return t("profile.err.bio");
  if (l.includes("custom status must be at most") || l.includes("custom status contains")) {
    return t("profile.err.status");
  }
  if (l.includes("accent color must be")) return t("profile.err.accent");
  if (l.includes("presence must be")) return t("profile.err.presence");
  if (l.includes("no profile changes were provided")) return t("profile.err.noChanges");

  if (l.includes("too many profile image uploads") || l.includes("too many profile updates") || status === 429) {
    return t("profile.err.rateLimit");
  }
  if (l.includes("larger than the maximum allowed size") || status === 413) return t("profile.err.tooLarge");
  if (l.includes("dimensions exceed") || l.includes("pixel count") || l.includes("image is too large")) {
    return t("profile.err.dimensions");
  }
  if (
    l.includes("unsupported") ||
    l.includes("animated") ||
    l.includes("invalid image") ||
    l.includes("corrupt") ||
    l.includes("truncated") ||
    l.includes("png") ||
    l.includes("jpeg") ||
    l.includes("webp") ||
    l.includes("image file is empty") ||
    l.includes("image file is required")
  ) {
    return t("profile.err.invalidImage");
  }
  if (l.includes("profile image upload failed")) return t("profile.err.uploadFailed");

  if (l.includes("badge name must be")) return t("badges.err.nameLength");
  if (l.includes("badge name contains")) return t("badges.err.nameChars");
  if (l.includes("badge description must be") || l.includes("badge description contains")) {
    return t("badges.err.description");
  }
  if (l.includes("unknown badge icon") || l.includes("badge icon is required")) return t("badges.err.icon");
  if (l.includes("badge color must be")) return t("badges.err.color");
  if (l.includes("badge with this name already exists") || status === 409) return t("badges.err.nameTaken");
  if (l.includes("badge name is required")) return t("badges.err.nameRequired");
  if (l.includes("badge not found") || l.includes("badge or user not found")) return t("badges.err.notFound");
  if (l.includes("no badge changes were provided")) return t("badges.err.noChanges");
  if (l.includes("cannot assign") || l.includes("cannot remove") || l.includes("cannot manage")) {
    return t("badges.err.forbiddenTarget");
  }
  if (status === 403 || l.includes("permission") || l.includes("forbidden")) {
    return t("profile.err.forbidden");
  }
  if (status === 401) return t("profile.err.unauthorized");
  if (l.includes("network") || l.includes("failed to fetch") || l.includes("load failed") || l.includes("timeout")) {
    return t("profile.err.network");
  }
  return raw || t("common.error");
}
