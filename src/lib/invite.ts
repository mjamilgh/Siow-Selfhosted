import { normalizeServerUrl } from "./api";

/** Canonical 8-character invitation code (ambiguous characters excluded). */
export const INVITE_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

export type InviteParseReason = "empty" | "invalid" | "wrong_server";

export type InviteParseResult =
  | { ok: true; code: string }
  | { ok: false; reason: InviteParseReason };

/** Local validation failure for an invitation code/link before any network call. */
export class InviteInputError extends Error {
  reason: InviteParseReason;

  constructor(reason: InviteParseReason) {
    super(
      reason === "empty"
        ? "invitation code is required"
        : reason === "wrong_server"
          ? "this invitation link belongs to a different server"
          : "invalid invitation code",
    );
    this.name = "InviteInputError";
    this.reason = reason;
  }

  get code(): string {
    return this.reason === "wrong_server" ? "invite_wrong_environment" : "invite_invalid";
  }
}

export function normalizeInviteCode(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  return INVITE_CODE_RE.test(code) ? code : null;
}

function inviteCodeFromUrl(url: URL): string | null {
  let segments: string[];
  try {
    segments = url.pathname
      .split("/")
      .filter((part) => part.length > 0)
      .map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (segments.length === 2 && segments[0].toLowerCase() === "invite") {
    return normalizeInviteCode(segments[1]);
  }
  if (segments.length === 2 && segments[0].toLowerCase() === "register") {
    return normalizeInviteCode(segments[1]);
  }
  if (segments.length === 1 && segments[0].toLowerCase() === "register") {
    const query = url.searchParams.get("invite") ?? url.searchParams.get("invite_code");
    return query ? normalizeInviteCode(query) : null;
  }
  return null;
}

/**
 * Accepts a raw 8-character invitation code or a full/relative invitation URL
 * for the target server. Links for any other origin (including the self-hosted
 * server when talking to Cloud) are rejected as a different server.
 */
export function parseInviteInput(raw: string, serverBaseUrl: string): InviteParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  let base: URL;
  try {
    base = new URL(normalizeServerUrl(serverBaseUrl));
  } catch {
    return { ok: false, reason: "invalid" };
  }

  let url: URL | null = null;
  if (trimmed.startsWith("/")) {
    try {
      url = new URL(trimmed, base.origin);
    } catch {
      return { ok: false, reason: "invalid" };
    }
  } else if (trimmed.includes("://")) {
    try {
      url = new URL(trimmed);
    } catch {
      return { ok: false, reason: "invalid" };
    }
  } else if (/^[a-zA-Z0-9.-]+:\d+(\/|$)/.test(trimmed)) {
    // Scheme-less host:port link such as "example.com:8787/invite/CODE".
    if (!trimmed.includes("/")) return { ok: false, reason: "invalid" };
    try {
      url = new URL(`https://${trimmed}`);
    } catch {
      return { ok: false, reason: "invalid" };
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    // Other scheme-like strings (javascript:, mailto:, http:/broken, ...).
    return { ok: false, reason: "invalid" };
  } else if (trimmed.includes("/") && !/\s/.test(trimmed)) {
    // Scheme-less link such as "siow.example.com/invite/CODE".
    try {
      url = new URL(`https://${trimmed}`);
    } catch {
      return { ok: false, reason: "invalid" };
    }
  }

  if (url) {
    if (url.origin !== base.origin) return { ok: false, reason: "wrong_server" };
    const code = inviteCodeFromUrl(url);
    if (!code) return { ok: false, reason: "invalid" };
    return { ok: true, code };
  }

  const code = normalizeInviteCode(trimmed);
  if (!code) return { ok: false, reason: "invalid" };
  return { ok: true, code };
}

/** Maps structured API invite errors and legacy invite messages to i18n keys. */
export function inviteErrorKey(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    switch (code) {
      case "invite_invalid":
        return "connect.errInviteInvalid";
      case "invite_expired":
        return "connect.errInviteExpired";
      case "invite_revoked":
        return "connect.errInviteRevoked";
      case "invite_used":
        return "connect.errInviteUsed";
      case "invite_wrong_environment":
        return "connect.errInviteWrongServer";
    }
  }
  if (err instanceof InviteInputError) {
    return err.reason === "wrong_server"
      ? "connect.errInviteWrongServer"
      : "connect.errInviteInvalid";
  }
  const message =
    err instanceof Error
      ? err.message.toLowerCase()
      : typeof err === "string"
        ? err.toLowerCase()
        : "";
  if (!message) return null;
  if (message.includes("different server") || message.includes("different environment")) {
    return "connect.errInviteWrongServer";
  }
  if (message.includes("invalid or already used invitation")) {
    return "connect.errInvite";
  }
  if (message.includes("invitation") || message.includes("invite")) {
    if (message.includes("expired")) return "connect.errInviteExpired";
    if (message.includes("revoked")) return "connect.errInviteRevoked";
    if (
      message.includes("already been used") ||
      message.includes("already used") ||
      message.includes("used up")
    ) {
      return "connect.errInviteUsed";
    }
    return "connect.errInviteInvalid";
  }
  return null;
}
