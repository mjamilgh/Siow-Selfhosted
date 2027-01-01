/**
 * Privacy helpers for connection diagnostics.
 *
 * IP addresses are masked by default in every rendered and exported string.
 * Identifiers are only included when the caller explicitly opts in with
 * `revealIdentifiers: true` (user-controlled export). Credentials/tokens are
 * always stripped regardless of that flag.
 */

function isIpv4Candidate(candidate: string): boolean {
  const parts = candidate.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** Mask IPv4 and IPv6 literals (including bracketed IPv6 and `ip:port`). */
export function maskIps(input: string): string {
  let out = String(input ?? "");
  // Bracketed IPv6 (with optional port after the bracket).
  out = out.replace(/\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]/g, "[hidden-ip]");
  // IPv4 (keep an optional port suffix; mask only the address literal).
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (m) => (isIpv4Candidate(m) ? "[hidden-ip]" : m));
  // Bare IPv6 candidates: require either `::` compression or at least 4
  // hex groups so clock times (`12:34:56`) are not mistaken for addresses.
  out = out.replace(/[0-9A-Fa-f]*:[0-9A-Fa-f:]+/g, (m) => {
    if (!m.includes(":")) return m;
    if (m.includes("::")) return "[hidden-ip]";
    const groups = m.split(":");
    if (groups.length >= 4 && groups.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g))) return "[hidden-ip]";
    return m;
  });
  return out;
}

/** Remove credentials, query tokens and JWT-shaped values from free text. */
export function redactSecrets(input: string): string {
  let out = String(input ?? "");
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  out = out.replace(
    /([?&](?:token|access_token|auth|key|code|password|secret)=)[^&\s"'<>]+/gi,
    "$1[redacted]"
  );
  out = out.replace(
    /\b(password|passwd|token|access_token|refresh_token|secret|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    "$1=[redacted]"
  );
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-token]");
  return out;
}

export interface SanitizeOptions {
  /** Include IP literals only when the user explicitly requested it. */
  revealIdentifiers?: boolean;
}

export function sanitizeDiagnosticText(input: string, opts?: SanitizeOptions): string {
  const redacted = redactSecrets(String(input ?? ""));
  return opts?.revealIdentifiers ? redacted : maskIps(redacted);
}

/** Deep-sanitize string values in an arbitrary JSON-like structure. */
export function sanitizeDiagnosticData<T>(value: T, opts?: SanitizeOptions): T {
  if (typeof value === "string") return sanitizeDiagnosticText(value, opts) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => sanitizeDiagnosticData(v, opts)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeDiagnosticData(v, opts);
    }
    return out as T;
  }
  return value;
}
