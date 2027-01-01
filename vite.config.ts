import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Two editions are produced from this shared codebase:
//   host   (default, mode "production"/"development") -> Siow Host (host + client)
//   client (mode "client", see .env.client)            -> Siow Client (client only)
// The edition is compiled into the bundle as the literal `__SIOW_EDITION__`, so host-only
// screens and Tauri bridge calls are removed from the client bundle at build time.
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(m && m.slice(1).every((octet) => Number(octet) <= 255));
}

/**
 * The built-in client endpoint must never downgrade remote traffic to plain
 * HTTP. Scheme-less overrides are treated as HTTPS; plain HTTP is accepted
 * only for explicit loopback development/test endpoints.
 */
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function validateClientEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("VITE_SIOW_SERVER_URL must not be empty");
  if (/\s/.test(trimmed)) throw new Error("VITE_SIOW_SERVER_URL must not contain whitespace");

  let scheme = "https";
  let rest = trimmed;
  const schemeMatch = SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = trimmed.slice(schemeMatch[0].length);
  }
  if (scheme !== "https" && scheme !== "http") {
    throw new Error(`VITE_SIOW_SERVER_URL must use https:// (or http:// on loopback only): ${trimmed}`);
  }

  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  if (!authority) {
    throw new Error(`Invalid VITE_SIOW_SERVER_URL (expected an https:// URL or a hostname): ${trimmed}`);
  }
  if (authority.includes("@")) {
    throw new Error("VITE_SIOW_SERVER_URL must not contain credentials");
  }

  let hostname: string;
  let portPart: string | null = null;
  if (authority.startsWith("[")) {
    const m = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i.exec(authority);
    if (!m) throw new Error(`Invalid VITE_SIOW_SERVER_URL (bad IPv6 host): ${trimmed}`);
    hostname = m[1];
    portPart = m[2] ?? null;
  } else {
    const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(authority);
    if (!m || !HOST_RE.test(m[1])) {
      throw new Error(`Invalid VITE_SIOW_SERVER_URL (expected an https:// URL or a hostname): ${trimmed}`);
    }
    hostname = m[1];
    portPart = m[2] ?? null;
  }
  if (portPart !== null) {
    const port = Number(portPart);
    if (port < 1 || port > 65535) {
      throw new Error(`Invalid VITE_SIOW_SERVER_URL (port out of range): ${trimmed}`);
    }
  }
  if (scheme === "http" && !isLoopbackHost(hostname)) {
    throw new Error(
      `VITE_SIOW_SERVER_URL must use https:// for remote endpoints (plain HTTP is only allowed for localhost development/tests): ${trimmed}`
    );
  }
  return trimmed;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "VITE_");
  const edition = mode === "client" || env.VITE_SIOW_EDITION === "client" ? "client" : "host";
  // An optional first-run prefill endpoint is only ever compiled into the
  // Client Edition when the operator explicitly supplies VITE_SIOW_SERVER_URL.
  // There is no baked-in personal/official default. Host builds ignore all
  // endpoint environment variables and never load .env.client, so a Host
  // installer cannot inherit an existing deployment's server address.
  const configuredEndpoint =
    edition === "client"
      ? loadEnv("client", ".", "VITE_").VITE_SIOW_SERVER_URL || env.VITE_SIOW_SERVER_URL || ""
      : "";
  const clientEndpoint = configuredEndpoint.trim()
    ? validateClientEndpoint(configuredEndpoint)
    : "";
  return {
    plugins: [react()],
    define: {
      __SIOW_EDITION__: JSON.stringify(edition),
      __SIOW_CLIENT_ENDPOINT__: JSON.stringify(clientEndpoint),
    },
    // Tauri expects a fixed port and should not fall back to another one.
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: "127.0.0.1",
    },
    envPrefix: ["VITE_", "TAURI_ENV_*"],
    build: {
      target: "chrome105",
      minify: "esbuild",
      sourcemap: false,
    },
  };
});
