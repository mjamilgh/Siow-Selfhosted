import type { Attachment, GifResult } from "./types";

/** GIFs above this size show a confirmation / click-to-play placeholder. */
export const LARGE_GIF_BYTES = 1_500_000;

/** True when an attachment is a GIF (server-validated mime or .gif filename). */
export function isGifAttachment(att: Pick<Attachment, "mime" | "filename">): boolean {
  const mime = (att.mime ?? "").toLowerCase();
  if (mime === "image/gif") return true;
  if (mime.startsWith("image/") && mime !== "image/gif") return false;
  return /\.gif$/i.test(att.filename ?? "");
}

/** True when an online result has dimensions big enough to ask before sending. */
export function isLargeGifResult(result: Pick<GifResult, "width" | "height">): boolean {
  const w = Number.isFinite(result.width) ? result.width : 0;
  const h = Number.isFinite(result.height) ? result.height : 0;
  return w * h > 500_000 || Math.max(w, h) > 640;
}

export function formatGifDimensions(width?: number, height?: number): string {
  const w = Number.isFinite(width) && (width ?? 0) > 0 ? Math.round(width as number) : 0;
  const h = Number.isFinite(height) && (height ?? 0) > 0 ? Math.round(height as number) : 0;
  return w > 0 && h > 0 ? `${w} × ${h}` : "";
}

/**
 * Map server/network GIF errors to localized dictionary keys. The server
 * remains authoritative; this only picks a human-friendly, translated message.
 */
export function gifErrorKey(err: unknown): string {
  const status =
    typeof err === "object" && err !== null && "status" in err ? Number((err as { status?: unknown }).status) : 0;
  const raw =
    typeof err === "string"
      ? err
      : typeof err === "object" && err !== null && "message" in err
        ? String((err as { message?: unknown }).message ?? "")
        : "";
  const l = raw.toLowerCase();
  if (l.includes("rate limit") || status === 429) return "gif.errorRateLimit";
  if (status === 413 || l.includes("larger than the maximum allowed size") || l.includes("too large")) {
    return "gif.errorTooLarge";
  }
  if (l.includes("not configured")) return "gif.errorNotConfigured";
  if (l.includes("invalid response")) return "gif.errorInvalidResponse";
  if (l.includes("not a valid gif") || l.includes("not a gif")) return "gif.errorInvalidFile";
  if (l.includes("unsafe media url") || l.includes("invalid gif id")) return "gif.errorInvalidResponse";
  if (l.includes("unavailable") || status === 502 || status === 503) return "gif.errorUnavailable";
  if (status === 400 || status === 422) return "gif.errorInvalidFile";
  if (l.includes("network") || l.includes("failed to fetch") || l.includes("load failed") || l.includes("offline")) {
    return "gif.errorNetwork";
  }
  return "gif.errorGeneric";
}
