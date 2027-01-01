import { useState } from "react";
import { authFileUrl, useStore } from "../lib/store";
import { BRAND_ACCENT, presenceKey } from "../lib/profile";
import { translate } from "../i18n";

interface AvatarProps {
  user: {
    display_name?: string;
    username?: string;
    avatar_color?: string;
    avatar_url?: string | null;
    name?: string;
  };
  size?: number;
  online?: boolean;
  /** Public or own presence (`online`, `idle`, `dnd`, `invisible`, `offline`). */
  presence?: string | null;
  speaking?: boolean;
  muted?: boolean;
  ring?: boolean;
  className?: string;
  title?: string;
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join("").toUpperCase();
  return (Array.from(parts[0])[0] + Array.from(parts[1])[0]).toUpperCase();
}

export function Avatar({
  user,
  size = 40,
  online,
  presence,
  speaking,
  muted,
  ring,
  className,
  title,
}: AvatarProps) {
  const lang = useStore((s) => s.settings.language);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const name = user.display_name || user.username || user.name || "?";
  const color = /^#[0-9a-fA-F]{3,8}$/.test(user.avatar_color ?? "") ? user.avatar_color! : BRAND_ACCENT;
  const style: React.CSSProperties = {
    width: size,
    height: size,
    fontSize: Math.max(11, Math.round(size * 0.36)),
    background: `linear-gradient(145deg, ${color}, ${shade(color, -26)})`,
  };
  const imageUrl = user.avatar_url ? authFileUrl(user.avatar_url) : "";
  const showImage = Boolean(imageUrl) && failedUrl !== user.avatar_url;
  const dotKey =
    presence != null
      ? presenceKey(presence)
      : typeof online === "boolean"
        ? online
          ? "online"
          : "offline"
        : null;
  const cls = [
    "avatar",
    ring ? "avatar-ring" : "",
    speaking ? "avatar-speaking" : "",
    muted ? "avatar-muted" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="avatar-wrap" style={{ width: size, height: size }} title={title ?? name}>
      <div className={cls} style={style} aria-hidden="true">
        <span className="avatar-initials">{initialsOf(name)}</span>
        {showImage && (
          <img
            className="avatar-img"
            src={imageUrl}
            alt=""
            draggable={false}
            loading="lazy"
            onError={() => setFailedUrl(user.avatar_url ?? null)}
          />
        )}
      </div>
      {speaking && <span className="avatar-speaking-ring" aria-hidden="true" />}
      {dotKey && (
        <span
          className={`presence-dot presence-${dotKey}`}
          style={{
            width: Math.min(18, Math.max(10, Math.round(size * 0.34))),
            height: Math.min(18, Math.max(10, Math.round(size * 0.34))),
          }}
          title={translate(lang, `presence.${dotKey}`)}
        />
      )}
    </div>
  );
}

function shade(hex: string, amt: number): string {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const num = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(num)) return "#1b6f68";
  const clamp = (v: number) => Math.max(0, Math.min(255, v));
  const r = clamp((num >> 16) + amt);
  const g = clamp(((num >> 8) & 0xff) + amt);
  const b = clamp((num & 0xff) + amt);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}
