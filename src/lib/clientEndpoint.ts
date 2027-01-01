import { normalizeServerUrl } from "./api";
import { tauri } from "./tauri";

/**
 * Optional Client Edition endpoint prefill.
 *
 * This is NEVER a mandatory or personal default. It only supplies a suggested
 * server address for the first-run form when the user has no saved server or
 * session yet:
 *   1. Desktop runtime configuration read by `get_client_endpoint`
 *      (environment variable `SIOW_CLIENT_ENDPOINT`, then `<app data>/endpoint.txt`).
 *   2. Local storage key used by browser preview/test builds
 *      (never rendered unless used as a form prefill).
 *   3. The endpoint compiled in at build time (`VITE_SIOW_SERVER_URL`).
 *
 * A saved user session / last-server endpoint always takes precedence over
 * this prefill. Returns `null` when no valid endpoint is configured.
 */
export const CLIENT_ENDPOINT_STORAGE_KEY = "siow.internal.endpoint.v1";

/** Writes a compact diagnostic line to local logs only (never shown in the UI). */
export function logClientDiagnostic(message: string): void {
  if (__SIOW_EDITION__ !== "client") return;
  const safe = `[${new Date().toISOString()}] ${String(message ?? "")}`.replace(/[\r\n\t]+/g, " ").slice(0, 500);
  if (!tauri.isTauri()) {
    console.warn("[siow]", safe);
    return;
  }
  void tauri.logClientDiagnostic(safe).catch(() => {});
  try {
    console.warn("[siow]", safe);
  } catch {
    // ignore
  }
}

function tryNormalize(raw: string | null | undefined, source: string): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    return normalizeServerUrl(trimmed);
  } catch {
    logClientDiagnostic(`ignored invalid configured endpoint prefill (${source})`);
    return null;
  }
}

export async function resolveClientEndpoint(): Promise<string | null> {
  // 1. Desktop runtime configuration (no rebuild required).
  if (tauri.isTauri()) {
    try {
      const override = await tauri.getClientEndpoint();
      const normalized = tryNormalize(override, "runtime");
      if (normalized) return normalized;
    } catch {
      logClientDiagnostic("could not read configured endpoint prefill");
    }
  } else {
    // 2. Local storage prefill for browser preview / automated tests.
    try {
      if (typeof localStorage !== "undefined") {
        const stored = localStorage.getItem(CLIENT_ENDPOINT_STORAGE_KEY);
        const normalized = tryNormalize(stored, "local-preview");
        if (normalized) return normalized;
      }
    } catch {
      // ignore storage errors
    }
  }

  // 3. Optional build-time prefill (VITE_SIOW_SERVER_URL). Empty by default.
  const compiled =
    typeof __SIOW_CLIENT_ENDPOINT__ !== "undefined" ? __SIOW_CLIENT_ENDPOINT__ : "";
  const normalized = tryNormalize(compiled, "build");
  if (normalized) return normalized;

  return null;
}
