#!/usr/bin/env node
// Connection Intelligence focused unit tests.
// Covers: telemetry accuracy/live updates/ordering, ATI runtime event logging,
// missing metrics, transport transitions, event history bounds/search fields,
// privacy masking/secret redaction, report/export privacy, local ICE path probe.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  stdin: {
    contents: [
      'export * from "./src/lib/transport";',
      'export * from "./src/lib/telemetry";',
      'export * from "./src/lib/connection-intel";',
      'export * from "./src/lib/privacy";',
      'export * from "./src/lib/ati";',
      'export { initialPingState } from "./src/lib/ping";',
    ].join("\n"),
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, "utf8").toString("base64")}`
);

let passed = 0;
let failed = 0;
const pending = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") {
      pending.push(
        r.then(
          () => {
            passed += 1;
            console.log(`  PASS  ${name}`);
          },
          (e) => {
            failed += 1;
            console.error(`  FAIL  ${name}: ${e.message}`);
            process.exitCode = 1;
          }
        )
      );
      return;
    }
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  FAIL  ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}
function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label ?? "value"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function ok(cond, label) {
  if (!cond) throw new Error(label ?? "assertion failed");
}
function resetRuntime() {
  mod.resetTransportRuntime();
  mod.__setCapabilityInputForTests({ secureEndpoint: true, webrtc: true, turnUrls: [], relayAuthorized: false });
  mod.__resetTelemetryForTests();
}

const fakeVoice = {
  joined: false,
  joining: false,
  roomChannelId: null,
  peerStates: {},
  peerErrors: {},
  peerMedia: {},
  peerEncryption: {},
  screenSharing: false,
  muted: false,
  deafened: false,
};
const baseReportInput = () => ({
  snapshot: mod.transportSnapshot(),
  connection: {
    status: "online",
    attempt: 0,
    everConnected: true,
    transport: "wss",
    fallbackActive: false,
    fallbackReason: null,
    ati: null,
  },
  ping: { ...mod.initialPingState(), status: "ready", rttMs: 42, updatedAt: 1234 },
  voice: { ...fakeVoice },
  events: mod.getConnectionEvents(),
  serverUrl: "wss://192.168.1.50:8443",
  serverVersion: "1.2.3",
  appVersion: "0.9.0",
  platform: "Win32",
  generatedAt: 1_700_000_000_000,
});

console.log("Telemetry log");
check("events are appended in order with monotonic ids and copies isolated", () => {
  resetRuntime();
  const a = mod.recordConnectionEvent({ category: "network", code: "network.wifi", message: "wifi", at: 1000 });
  const b = mod.recordConnectionEvent({ category: "network", code: "network.online", message: "online", at: 1001 });
  const list = mod.getConnectionEvents();
  eq(list.length, 2);
  eq(list[0].id, a.id);
  eq(list[1].id, b.id);
  ok(list[1].id > list[0].id, "ids increase");
  list[0].message = "mutated";
  eq(mod.getConnectionEvents()[0].message, "wifi", "returned entries are copies");
});

check("identical consecutive events coalesce within window and update timestamp/repeats", () => {
  resetRuntime();
  mod.recordConnectionEvent({ category: "websocket", code: "ws.fail", message: "fail", detail: "tcp", at: 1000 });
  mod.recordConnectionEvent({ category: "websocket", code: "ws.fail", message: "fail", detail: "tcp", at: 1500 });
  const list = mod.getConnectionEvents();
  eq(list.length, 1);
  eq(list[0].repeats, 2);
  eq(list[0].at, 1500);
  // Different detail is not coalesced.
  mod.recordConnectionEvent({ category: "websocket", code: "ws.fail", message: "fail", detail: "timeout", at: 1600 });
  eq(mod.getConnectionEvents().length, 2);
  // Outside dedupe window is a new entry.
  mod.recordConnectionEvent({ category: "websocket", code: "ws.fail", message: "fail", detail: "timeout", at: 10000 });
  eq(mod.getConnectionEvents().length, 3);
});

check("event history is bounded to newest 300 entries", () => {
  resetRuntime();
  for (let i = 0; i < 350; i += 1) {
    mod.recordConnectionEvent({
      category: "transport",
      code: `ev.${i}`,
      message: `m${i}`,
      at: 100_000 + i * 5000,
    });
  }
  const list = mod.getConnectionEvents();
  eq(list.length, mod.MAX_CONNECTION_EVENTS);
  eq(list[0].code, "ev.50", "oldest entries dropped");
  eq(list[list.length - 1].code, "ev.349", "newest kept");
});

check("subscribers are notified on append/coalesce/clear", () => {
  resetRuntime();
  let calls = 0;
  const unsub = mod.subscribeConnectionEvents(() => {
    calls += 1;
  });
  mod.recordConnectionEvent({ category: "app", code: "a", message: "a", at: 1000 });
  mod.recordConnectionEvent({ category: "app", code: "a", message: "a", at: 1100 });
  mod.clearConnectionEvents();
  eq(calls, 3);
  unsub();
  mod.recordConnectionEvent({ category: "app", code: "b", message: "b", at: 1200 });
  eq(calls, 3, "unsubscribed listener no longer called");
});

console.log("Privacy");
check("IPv4/IPv6 addresses are masked, non-addresses preserved", () => {
  eq(mod.maskIps("42.42.42.42:8443"), "[hidden-ip]:8443");
  eq(mod.maskIps("host 10.0.0.5 port 9"), "host [hidden-ip] port 9");
  eq(mod.maskIps("2001:db8:85a3::8a2e:370:7334"), "[hidden-ip]");
  eq(mod.maskIps("[fe80::1]:443"), "[hidden-ip]:443");
  eq(mod.maskIps("12:34:56"), "12:34:56", "clock time untouched");
  eq(mod.maskIps("999.1.1.1"), "999.1.1.1", "invalid IPv4 untouched");
});

check("tokens, passwords, auth headers and query secrets are always redacted", () => {
  const text =
    "Authorization: Bearer abc.def.ghi password=hunter2 https://x/api?token=secret123&ok=1 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
  const out = mod.redactSecrets(text);
  ok(!out.includes("abc.def.ghi"), "bearer gone");
  ok(!out.includes("hunter2"), "password gone");
  ok(!out.includes("secret123"), "query token gone");
  ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"), "jwt gone");
  ok(out.includes("ok=1"), "non-secret query preserved");
});

check("sanitize masks IPs by default and only reveals them with explicit opt-in", () => {
  const text = "pair 192.168.1.9 token=abc";
  const masked = mod.sanitizeDiagnosticText(text);
  ok(!masked.includes("192.168.1.9"), "IP masked by default");
  ok(!masked.includes("token=abc"), "secret still redacted");
  const revealed = mod.sanitizeDiagnosticText(text, { revealIdentifiers: true });
  ok(revealed.includes("192.168.1.9"), "IP included on opt-in");
  ok(!revealed.includes("abc"), "secret still redacted on opt-in");
});

console.log("ATI runtime telemetry & transitions");
check("initial snapshot reports missing metrics as null/unknown, never fabricated", () => {
  resetRuntime();
  const snap = mod.transportSnapshot();
  eq(snap.levels.media.verifiedByRtp, false);
  eq(snap.levels.media.state, "unknown");
  eq(snap.levels.transport.state, "unknown");
  eq(snap.levels.app.state, "unknown");
  const h = snap.health["messaging:wss"];
  ok(!h || h.samples === 0, "no samples before observation");
  eq(mod.getConnectionEvents().length, 0, "no events before any observation");
});

check("HTTPS observation records real latency and emits recovery event only when available", () => {
  resetRuntime();
  mod.recordApiObservation({ method: "GET", path: "/api/me", ok: true, latencyMs: 37, status: 200 });
  const snap = mod.transportSnapshot();
  eq(snap.health["messaging:https"].latencyMs, 37);
  eq(snap.health["presence:https"].latencyMs, 37);
  eq(snap.health["files:https"].latencyMs, 37);
  ok(snap.health["messaging:https"].available, "https available");
  const events = mod.getConnectionEvents();
  ok(events.some((e) => e.code === "api.recover"), "recovery event recorded");
  ok(events.some((e) => e.category === "transport"), "transport category");
});

check("WSS failure fails over messaging to HTTPS with selection event + history", () => {
  resetRuntime();
  mod.recordApiObservation({ method: "GET", path: "/api/me", ok: true, latencyMs: 25 });
  mod.recordWsObservation({ ok: true, detail: "ws open" });
  // Drive consecutive WSS failures past the failover threshold.
  for (let i = 0; i < 6; i += 1) {
    mod.recordWsObservation({ ok: false, failure: "tcp", timeout: true, detail: "connection refused" });
  }
  const snap = mod.transportSnapshot();
  eq(snap.services.messaging.transport, "https");
  eq(snap.services.messaging.fallbackActive, true);
  ok(snap.services.messaging.fallbackFrom === "wss", "fallbackFrom is wss");
  const hist = mod.transportServiceHistory("messaging");
  ok(hist.some((h) => h.from === "wss" && h.to === "https"), "history records wss -> https");
  const events = mod.getConnectionEvents();
  ok(events.some((e) => e.code === "selection.switch" && e.service === "messaging"), "selection event recorded");
  ok(events.some((e) => e.code === "ws.fail"), "ws failure event recorded");
});

check("signaling alone never marks media healthy; real RTP bytes/packets do", () => {
  resetRuntime();
  mod.recordWsObservation({ ok: true, rttMs: 30, detail: "hello" });
  mod.recordApiObservation({ method: "POST", path: "/api/voice/signal", ok: true, latencyMs: 20 });
  let snap = mod.transportSnapshot();
  eq(snap.levels.media.verifiedByRtp, false);
  eq(snap.levels.media.state, "unknown");
  ok(!snap.health["voice:webrtc-p2p-udp"] || !snap.health["voice:webrtc-p2p-udp"].mediaVerified, "not verified by signaling");

  mod.recordMediaObservation("voice", "webrtc-p2p-udp", {
    ok: true,
    latencyMs: 35,
    jitterMs: 4,
    packetLoss: 0.01,
    bytes: 12000,
    packets: 90,
    detail: "selected pair p2p udp",
  });
  snap = mod.transportSnapshot();
  eq(snap.levels.media.verifiedByRtp, true);
  eq(snap.levels.media.state, "healthy");
  eq(snap.levels.media.activeVoiceTransport, "webrtc-p2p-udp");
  ok(snap.health["voice:webrtc-p2p-udp"].mediaVerified, "media verified by RTP");
  const events = mod.getConnectionEvents();
  ok(events.some((e) => e.code === "media.verified" && e.service === "voice"), "media verification event");
});

check("media success with zero bytes/packets is not called healthy", () => {
  resetRuntime();
  mod.recordMediaObservation("voice", "webrtc-p2p-udp", { ok: true, latencyMs: 30, bytes: 0, packets: 0 });
  const snap = mod.transportSnapshot();
  eq(snap.levels.media.verifiedByRtp, false);
  ok(!snap.health["voice:webrtc-p2p-udp"].mediaVerified, "not verified without RTP");
});

check("network events are recorded in snapshot and chronological event history", () => {
  resetRuntime();
  mod.noteTransportNetworkEvent("offline");
  mod.noteTransportNetworkEvent("online");
  const snap = mod.transportSnapshot();
  eq(snap.lastNetworkEvent, "online");
  const codes = mod.getConnectionEvents().map((e) => e.code);
  ok(codes.includes("network.offline") && codes.includes("network.online"), "network events logged");
});

console.log("Report & export privacy");
check("diagnostic report masks IPs and secrets by default and marks privacy", () => {
  resetRuntime();
  mod.recordWsObservation({ ok: false, failure: "tcp", detail: "connect to 10.1.2.3:8443 token=supersecret" });
  mod.recordMediaObservation("voice", "webrtc-p2p-udp", {
    ok: true,
    latencyMs: 30,
    bytes: 5000,
    packets: 40,
    detail: "pair 192.168.0.7:50000",
  });
  const input = baseReportInput();
  input.events = mod.getConnectionEvents();
  const report = mod.buildDiagnosticReport(input);
  eq(report.schema, "siow.connection-intelligence.v1");
  eq(report.privacy.identifiers, "masked");
  eq(report.privacy.secrets, "always_redacted");
  eq(report.privacy.externalTransmission, "none");
  eq(report.endpoint.baseUrl, "wss://[hidden-ip]:8443", "endpoint host IP masked");
  const json = mod.formatDiagnosticReport(report);
  ok(!json.includes("10.1.2.3"), "IP absent from default report");
  ok(!json.includes("192.168.0.7"), "media IP absent from default report");
  ok(!json.includes("supersecret"), "secret absent");
  ok(!json.includes("token=supersecret"), "query token absent");
  ok(json.includes("webrtc-p2p-udp"), "measured transport present");
  eq(report.media.peerMedia && Object.keys(report.media.peerMedia).length, 0);
  eq(report.generatedAt, new Date(1_700_000_000_000).toISOString());
});

check("explicit revealIdentifiers includes IPs but still removes secrets", () => {
  resetRuntime();
  mod.recordConnectionEvent({
    category: "websocket",
    code: "ws.fail",
    message: "connect 10.1.2.3 failed",
    detail: "Authorization: Bearer topsecret",
    transport: "wss",
  });
  const input = baseReportInput();
  input.revealIdentifiers = true;
  input.events = mod.getConnectionEvents();
  const report = mod.buildDiagnosticReport(input);
  eq(report.privacy.identifiers, "included_by_user");
  const json = JSON.stringify(report);
  ok(json.includes("10.1.2.3"), "IP included by explicit opt-in");
  ok(!json.includes("topsecret"), "secret still stripped");
  ok(json.includes("[redacted]"), "secret marker present");
});

check("report events are deep copies, not live telemetry references", () => {
  resetRuntime();
  mod.recordConnectionEvent({ category: "app", code: "x", message: "x", at: 1000 });
  const report = mod.buildDiagnosticReport({ ...baseReportInput(), events: mod.getConnectionEvents() });
  report.events[0].message = "changed";
  eq(mod.getConnectionEvents()[0].message, "x", "telemetry untouched");
});

check("event log export masks by default and honors explicit opt-in", () => {
  resetRuntime();
  mod.recordConnectionEvent({ category: "media", code: "media.fail", message: "pair 172.16.0.4:9", detail: "token=abcd", at: 5000 });
  const masked = mod.buildEventLogExport(mod.getConnectionEvents(), { exportedAt: 6000 });
  eq(masked.schema, "siow.connection-events.v1");
  eq(masked.privacy.identifiers, "masked");
  ok(!JSON.stringify(masked).includes("172.16.0.4"), "IP masked");
  ok(!JSON.stringify(masked).includes("abcd"), "token redacted");
  const revealed = mod.buildEventLogExport(mod.getConnectionEvents(), { revealIdentifiers: true, exportedAt: 6000 });
  eq(revealed.privacy.identifiers, "included_by_user");
  ok(JSON.stringify(revealed).includes("172.16.0.4"), "explicit opt-in keeps IP");
  ok(!JSON.stringify(revealed).includes("token=abcd"), "secret still redacted");
});

console.log("Local media path probe");
check("unsupported when RTCPeerConnection is unavailable", async () => {
  const had = "RTCPeerConnection" in globalThis;
  const prev = globalThis.RTCPeerConnection;
  try {
    delete globalThis.RTCPeerConnection;
    const res = await mod.probeLocalMediaPaths([], 1000);
    eq(res.status, "unsupported");
    eq(res.udp.host, 0);
    eq(res.tcp.host, 0);
    eq(res.elapsedMs, 0);
  } finally {
    if (had) globalThis.RTCPeerConnection = prev;
  }
});

check("counts gathered UDP/TCP host and relay candidates and closes connection", async () => {
  const prev = globalThis.RTCPeerConnection;
  let closed = false;
  let current = null;
  class FakePC {
    constructor() {
      this.iceGatheringState = "gathering";
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
      current = this;
    }
    createDataChannel() {
      return {};
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0" };
    }
    async setLocalDescription() {
      const candidates = [
        "candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host",
        "candidate:2 1 tcp 1518280447 10.0.0.2 9 typ host tcptype active",
        "candidate:3 1 udp 1686052607 203.0.113.5 52000 typ srflx raddr 0.0.0.0 rport 0",
        "candidate:4 1 udp 41885439 198.51.100.9 3478 typ relay raddr 0.0.0.0 rport 0",
        "candidate:5 1 tcp 41885438 198.51.100.9 443 typ relay tcptype passive",
      ];
      for (const c of candidates) this.onicecandidate?.({ candidate: { candidate: c } });
      this.iceGatheringState = "complete";
      this.onicegatheringstatechange?.();
    }
    close() {
      closed = true;
    }
  }
  try {
    globalThis.RTCPeerConnection = FakePC;
    const res = await mod.probeLocalMediaPaths([{ urls: "stun:stun.example.org" }], 2000);
    eq(res.status, "complete");
    eq(res.udp.host, 1);
    eq(res.udp.srflx, 1);
    eq(res.udp.relay, 1);
    eq(res.tcp.host, 1);
    eq(res.tcp.relay, 1);
    ok(closed, "throwaway connection closed");
    ok(res.elapsedMs >= 0, "elapsed measured");
  } finally {
    if (prev === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = prev;
  }
});

check("diagnostics subscribers receive live snapshots on observations", async () => {
  resetRuntime();
  let count = 0;
  const seen = [];
  const unsub = mod.subscribeTransportDiagnostics((snap) => {
    count += 1;
    seen.push(snap);
  });
  mod.recordApiObservation({ method: "GET", path: "/api/me", ok: true, latencyMs: 44 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(count >= 1, "listener called");
  eq(seen[seen.length - 1].health["messaging:https"].latencyMs, 44);
  unsub();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const before = count;
  mod.recordApiObservation({ method: "GET", path: "/api/me", ok: true, latencyMs: 55 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  eq(count, before, "unsubscribed listener no longer called");
});

await Promise.all(pending);
console.log(`\nConnection Intelligence unit: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
