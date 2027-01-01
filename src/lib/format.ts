export function formatBytes(bytes: number, lang: string): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0";
  const loc = lang === "fa" ? "fa-IR" : "en-US";
  const nf = new Intl.NumberFormat(loc, { maximumFractionDigits: 1 });
  if (bytes < 1024) return `${nf.format(bytes)} B`;
  if (bytes < 1024 * 1024) return `${nf.format(bytes / 1024)} ${lang === "fa" ? "کیلوبایت" : "KB"}`;
  if (bytes < 1024 * 1024 * 1024) return `${nf.format(bytes / (1024 * 1024))} ${lang === "fa" ? "مگابایت" : "MB"}`;
  return `${nf.format(bytes / (1024 * 1024 * 1024))} ${lang === "fa" ? "گیگابایت" : "GB"}`;
}

export function formatTime(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toLocaleTimeString();
  }
}

export function formatDateTime(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

export function formatDateTimeWithYear(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

export function dayKeyLocal(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatDayHeading(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(d);
  } catch {
    return d.toDateString();
  }
}

export function formatUptime(totalSecs: number, lang: string): string {
  const s = Math.max(0, Math.floor(totalSecs));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const loc = lang === "fa" ? "fa-IR" : "en-US";
  const n = (v: number) => new Intl.NumberFormat(loc).format(v);
  if (lang === "fa") {
    if (days > 0) return `${n(days)} روز ${n(hours)} ساعت`;
    if (hours > 0) return `${n(hours)} ساعت ${n(mins)} دقیقه`;
    if (mins > 0) return `${n(mins)} دقیقه ${n(secs)} ثانیه`;
    return `${n(secs)} ثانیه`;
  }
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join("").toUpperCase();
  return (Array.from(parts[0])[0] + Array.from(parts[1])[0]).toUpperCase();
}

export function uid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through
    }
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function extOf(filename: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(filename);
  return m ? m[1].toLowerCase() : "";
}

export function isImageAttachment(mime: string, filename: string): boolean {
  if (["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"].includes(mime)) return true;
  return ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"].includes(extOf(filename));
}

export function isVideoAttachment(mime: string, filename: string): boolean {
  if (mime.startsWith("video/")) return true;
  return ["mp4", "m4v", "webm", "mov", "ogv"].includes(extOf(filename));
}

export function isAudioAttachment(mime: string, filename: string): boolean {
  if (mime.startsWith("audio/")) return true;
  return ["mp3", "wav", "ogg", "m4a", "flac"].includes(extOf(filename));
}

let probeVideo: HTMLVideoElement | null = null;

export function canPlayVideo(mime: string, filename: string): boolean {
  if (!probeVideo) probeVideo = document.createElement("video");
  const candidates: string[] = [];
  if (mime.startsWith("video/")) candidates.push(mime);
  const ext = extOf(filename);
  const byExt: Record<string, string> = {
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/mp4",
    ogv: "video/ogg",
  };
  if (byExt[ext]) candidates.push(byExt[ext]);
  return candidates.some((c) => probeVideo!.canPlayType(c) !== "");
}

export function truncateMiddle(s: string, max = 48): string {
  if (s.length <= max) return s;
  const half = Math.floor((max - 1) / 2);
  return `${s.slice(0, half)}…${s.slice(-half)}`;
}

export function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
