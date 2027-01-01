// Read-only verification of a live Siow HTTPS endpoint (for example your own self-hosted Host).
//
// Usage (from any network; Node 24+):
//   node e2e/live-endpoint.mjs host.example:8787
//
// The target is required; there is no built-in server address. Run with
// `node --use-system-ca e2e/live-endpoint.mjs host.example:8787` to validate the certificate
// against the Windows/macOS trust store instead of Node's bundled Mozilla root list. This script
// never signs in, registers, uploads, posts messages or writes anything; it only reads
// `/api/health`, checks that unauthenticated `/api/me` and `/ws` are rejected, and inspects the
// TLS handshake.
//
// Note: `/api/health` responds whenever the server is reachable and TLS is configured. A PASS
// from the host's own network proves the public DNS + certificate + public path work, but real
// multi-network WebRTC/voice still needs a client on a different network.

import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import crypto from "node:crypto";

const rawTarget = (process.argv[2] ?? "").trim();
if (!rawTarget || rawTarget.startsWith("-")) {
  console.error("Usage: node e2e/live-endpoint.mjs <host[:port]>");
  console.error("Example: node e2e/live-endpoint.mjs chat.example.com:8787");
  process.exit(2);
}
if (!/^[A-Za-z0-9.\-:\[\]]+$/.test(rawTarget.replace(/^https?:\/\//i, "").replace(/\/.*$/, ""))) {
  console.error("Target must be a bare HTTPS host[:port] (no path, query or credentials).");
  process.exit(2);
}
const target = rawTarget.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
const [host, portRaw] = target.replace(/^https?:\/\//, "").replace(/\/.*$/, "").split(":");
const port = Number(portRaw || 8787);
const results = [];
const startedAt = new Date().toISOString();

function check(label, ok, detail) {
  results.push({ label, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  ${detail ?? ""}`.trimEnd());
}

function tlsConnect(options) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true, ...options }, () => {
      const cert = socket.getPeerCertificate(true);
      resolve({ socket, cert });
    });
    socket.setTimeout(15000, () => socket.destroy(new Error("timeout")));
    socket.once("error", reject);
  });
}

function httpsRequest(options) {
  return new Promise((resolve) => {
    const req = https.request({ host, port, servername: host, method: "GET", timeout: 15000, ...options }, (res) => {
      const tlsProtocol = res.socket?.getProtocol?.();
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body, tlsProtocol }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => resolve({ error: err }));
    req.end();
  });
}

function rawTlsRequest(options, path, headers) {
  return tlsConnect(options).then(({ socket }) => new Promise((resolve) => {
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(data);
    };
    socket.setEncoding("utf8");
    socket.on("data", (c) => {
      data += c;
      const headerEnd = data.indexOf("\r\n\r\n");
      if (headerEnd >= 0) {
        const m = data.slice(0, headerEnd).match(/content-length:\s*(\d+)/i);
        const need = headerEnd + 4 + (m ? Number(m[1]) : 0);
        if (data.length >= need) finish();
      }
    });
    socket.on("close", finish);
    socket.on("error", finish);
    const explicit = headers || {};
    const hasConnection = Object.keys(explicit).some((k) => k.toLowerCase() === "connection");
    const head = [`GET ${path} HTTP/1.1`, `Host: ${host}:${port}`, ...(hasConnection ? [] : ["Connection: close"]), ...Object.entries(explicit).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n");
    socket.write(head);
    setTimeout(finish, 4000);
  }));
}

console.log(`Siow live endpoint verification — https://${host}:${port} — ${startedAt}\n`);

// --- DNS -------------------------------------------------------------------------------------
try {
  const addrs = await (await fetch(`https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`, { signal: AbortSignal.timeout(8000) })).json();
  const ips = (addrs.Answer || []).filter((a) => a.type === 1).map((a) => a.data);
  check("DNS A record via 8.8.8.8", ips.length > 0, ips.join(", ") || "none");
  const v6 = await (await fetch(`https://dns.google/resolve?name=${encodeURIComponent(host)}&type=AAAA`, { signal: AbortSignal.timeout(8000) })).json();
  const ip6 = (v6.Answer || []).filter((a) => a.type === 28).map((a) => a.data);
  check("DNS AAAA record via 8.8.8.8 (informational)", true, ip6.length ? ip6.join(", ") : "none (IPv4 only)");
} catch (err) {
  check("DNS lookup", false, String(err?.message || err));
}

// --- TLS handshake with strict validation (system/bundled trust store) ------------------------
let leaf = null;
try {
  const { socket, cert } = await tlsConnect({ ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" });
  leaf = cert;
  const cipher = socket.getCipher();
  check("TLS handshake strictly validated", socket.authorized === true, `authorized=${socket.authorized} protocol=${socket.getProtocol()} cipher=${cipher?.name} alpn=${socket.alpnProtocol}`);
  const san = cert.subjectaltname || "";
  const fp = String(cert.fingerprint256 || "").toUpperCase();
  const validTo = new Date(cert.valid_to).toISOString();
  const sanEntries = san.split(/,\s*/).filter(Boolean);
  const sanMatchesHost = sanEntries.some((entry) => entry === `DNS:${host}` || entry === `IP Address:${host}`);
  check("Certificate subject/SAN match host", sanMatchesHost, `subject=${cert.subject?.CN} issuer=${cert.issuer?.O} / ${cert.issuer?.CN} SAN=${san}`);
  check("Certificate is current", new Date(cert.valid_to).getTime() > Date.now(), `notAfter=${validTo} fingerprint256=${fp}`);
  const tls13 = await tlsConnect({ ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.3" });
  check("TLS 1.3 accepted", tls13.socket.getProtocol() === "TLSv1.3", `${tls13.socket.getProtocol()} ${tls13.socket.getCipher()?.name}`);
  tls13.socket.destroy();
  const tls12 = await tlsConnect({ ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  check("TLS 1.2 accepted", tls12.socket.getProtocol() === "TLSv1.2", `${tls12.socket.getProtocol()} ${tls12.socket.getCipher()?.name}`);
  tls12.socket.destroy();
  socket.destroy();
  let legacyRejected = false;
  try {
    const legacy = await tlsConnect({ minVersion: "TLSv1.1", maxVersion: "TLSv1.1" });
    legacy.socket.destroy();
  } catch (err) {
    legacyRejected = true;
  }
  // OpenSSL 3 / Node may refuse to even offer TLS 1.1 locally; accept either local refusal or server alert.
  check("Legacy TLS 1.1 not usable", legacyRejected, "TLS 1.1 offer rejected");
  let h2Rejected = false;
  let h2Detail = "";
  try {
    const h2 = await tlsConnect({ ALPNProtocols: ["h2"] });
    h2Detail = `negotiated ${h2.socket.alpnProtocol || "(none)"}`;
    h2Rejected = !h2.socket.alpnProtocol || h2.socket.alpnProtocol !== "h2";
    h2.socket.destroy();
  } catch (err) {
    h2Rejected = true;
    h2Detail = String(err.code || err.message);
  }
  check("HTTP/2-only ALPN not negotiated", h2Rejected, h2Detail);
  let wrongNameRejected = false;
  let wrongNameDetail = "";
  try {
    const wrong = await tlsConnect({ servername: "wrong.example", ALPNProtocols: ["http/1.1"] });
    wrongNameDetail = `unexpectedly authorized=${wrong.socket.authorized}`;
    wrong.socket.destroy();
  } catch (err) {
    wrongNameRejected = true;
    wrongNameDetail = String(err.code || err.message);
  }
  check("Wrong hostname rejected (strict validation)", wrongNameRejected, wrongNameDetail);
} catch (err) {
  check("TLS handshake strictly validated", false, String(err?.code || err?.message || err));
}

// --- HTTPS endpoints (read-only) --------------------------------------------------------------
try {
  const health = await httpsRequest({ path: "/api/health" });
  const h = health.headers || {};
  check("GET /api/health over HTTPS", health.status === 200, `status=${health.status} tls=${health.tlsProtocol} body=${health.body}`);
  let parsedOk = false;
  try {
    const j = JSON.parse(health.body);
    parsedOk = j.ok === true && j.secure === true;
  } catch {}
  check("Health reports ok + secure TLS", parsedOk, "ok=true secure=true");
  check("Security headers present", h["strict-transport-security"] === "max-age=31536000" && h["x-content-type-options"] === "nosniff" && h["x-frame-options"] === "DENY" && typeof h["content-security-policy"] === "string", `hsts=${h["strict-transport-security"]} xcto=${h["x-content-type-options"]} xfo=${h["x-frame-options"]} csp=${h["content-security-policy"] ? "present" : "missing"}`);
  const me = await httpsRequest({ path: "/api/me" });
  check("GET /api/me without token rejected", me.status === 401, `status=${me.status}`);
} catch (err) {
  check("HTTPS API checks", false, String(err?.message || err));
}

// --- WSS upgrade endpoint over the validated TLS connection -----------------------------------
try {
  const key = crypto.randomBytes(16).toString("base64");
  const wsHeaders = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" };
  const noToken = await rawTlsRequest({ ALPNProtocols: ["http/1.1"] }, "/ws", wsHeaders);
  const noTokenStatus = Number((noToken.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0);
  check("WSS /ws without token rejected before upgrade", noTokenStatus === 401 || noTokenStatus === 400, `status=${noTokenStatus || "none"} firstLine=${(noToken.split("\r\n")[0] || "").slice(0, 60)}`);
  const badToken = await rawTlsRequest({ ALPNProtocols: ["http/1.1"] }, "/ws?token=invalid-token", wsHeaders);
  const badStatus = Number((badToken.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0);
  check("WSS /ws with invalid token rejected before upgrade", badStatus === 401, `status=${badStatus || "none"} firstLine=${(badToken.split("\r\n")[0] || "").slice(0, 60)}`);
  const plain = await new Promise((resolve) => {
    const req = http.request({ host, port, path: "/api/health", method: "GET", timeout: 8000 }, (res) => {
      resolve({ status: res.statusCode });
      res.resume();
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => resolve({ error: err.code || err.message }));
    req.end();
  });
  check("Plaintext HTTP to TLS port is not served", !!plain.error || !plain.status, plain.error ? `error=${plain.error}` : `unexpected status=${plain.status}`);
} catch (err) {
  check("WSS endpoint checks", false, String(err?.message || err));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${leaf ? ` — leaf SHA-256 ${String(leaf.fingerprint256 || "").toUpperCase()}` : ""}`);
if (failed.length) {
  console.log(`Failed: ${failed.map((f) => f.label).join("; ")}`);
  process.exitCode = 1;
}
