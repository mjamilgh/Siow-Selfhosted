import { normalizeServerUrl, upgradeLegacyStoredEndpoint } from "./api";

/**
 * Pure Client Edition endpoint policy helpers.
 *
 * Siow Client never ships with a personal/operator server baked in. The
 * endpoint a client connects to comes from (in order):
 *   1. The saved session's server address (restores an existing sign-in).
 *   2. The last server the user used (remembered after sign-out).
 *   3. An explicitly configured build/runtime prefill (never auto-contacted,
 *      only offered in the first-run form as a convenience).
 *
 * Every stored endpoint is upgraded from legacy remote plaintext `http://` to
 * `https://` on the same host and port; existing user-chosen hosts are never
 * rewritten to some other server. Loopback development URLs stay untouched.
 */

export function normalizeStoredClientEndpoint(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  try {
    return normalizeServerUrl(upgradeLegacyStoredEndpoint(s));
  } catch {
    return null;
  }
}

export type ClientStartupEndpoint =
  | { kind: "session"; endpoint: string }
  | { kind: "saved"; endpoint: string }
  | { kind: "configured"; endpoint: string }
  | { kind: "onboarding"; endpoint: null };

export interface ClientStartupInput {
  sessionBaseUrl?: string | null;
  lastClientBaseUrl?: string | null;
  /** Optional build/runtime prefill (VITE_SIOW_SERVER_URL, endpoint.txt, ...). */
  configuredEndpoint?: string | null;
}

export function selectClientStartupEndpoint(input: ClientStartupInput): ClientStartupEndpoint {
  const session = normalizeStoredClientEndpoint(input.sessionBaseUrl);
  if (session) return { kind: "session", endpoint: session };
  const saved = normalizeStoredClientEndpoint(input.lastClientBaseUrl);
  if (saved) return { kind: "saved", endpoint: saved };
  const configured = normalizeStoredClientEndpoint(input.configuredEndpoint);
  if (configured) return { kind: "configured", endpoint: configured };
  return { kind: "onboarding", endpoint: null };
}
