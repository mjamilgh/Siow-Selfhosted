#!/usr/bin/env node
// ATI (Adaptive Transport Intelligence) unit + simulation tests.
// Covers scoring, failover/hysteresis/cooldown/backoff/budget, network events,
// UDP/TCP/TURN media selection, independent per-service selection, bounded
// health/probing, ICE buffering/timeouts, classification and outbox dedupe.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  entryPoints: [path.join(ROOT, "src", "lib", "ati.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const ati = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, "utf8").toString("base64")}`);

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") {
      throw new Error("use async test runner");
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

function makeManager(overrides = {}) {
  let now = 10_000;
  const m = new ati.AdaptiveTransportManager({
    now: () => now,
    random: () => 0.5,
    ...overrides,
  });
  return {
    m,
    advance(ms) {
      now += ms;
      return now;
    },
    get now() {
      return now;
    },
  };
}

const good = (transport, service, extra = {}) => ({
  transport,
  service,
  success: true,
  latencyMs: 40,
  jitterMs: 4,
  packetLoss: 0.002,
  throughputKbps: 400,
  ...extra,
});

console.log("Capabilities & unsupported transports");
check("default self-hosted capabilities report HTTP/3, HTTP/2 and TURN unavailable", () => {
  const caps = ati.buildTransportCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: [] });
  eq(caps.http3.supported, false);
  eq(caps.http3.reason, "not-supported-self-hosted");
  eq(caps.http2.independentlySelectable, false);
  eq(caps.http2.supported, false);
  eq(caps["webrtc-p2p-udp"].supported, true);
  eq(caps["webrtc-p2p-tcp"].supported, true);
  eq(caps["webrtc-turn-udp"].supported, false);
  eq(caps["webrtc-turn-udp"].reason, "no-turn-relay-configured");
  eq(caps["webrtc-turn-tcp"].supported, false);
});
check("authorized configured TURN enables relay UDP/TCP; unauthorized TURN stays unsupported", () => {
  const urls = ["turn:relay.example:3478?transport=udp", "turns:relay.example:5349?transport=tcp"];
  const auth = ati.buildTransportCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: true });
  eq(auth["webrtc-turn-udp"].supported, true);
  eq(auth["webrtc-turn-tcp"].supported, true);
  const unauth = ati.buildTransportCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: false });
  eq(unauth["webrtc-turn-udp"].supported, false);
  eq(unauth["webrtc-turn-udp"].reason, "turn-relay-not-authorized");
  eq(unauth["webrtc-turn-tcp"].supported, false);
});
check("unsupported transports can never be selected even if observations arrive", () => {
  const { m } = makeManager();
  m.record(good("https", "files"));
  m.record(good("http3", "files"));
  m.record(good("webrtc-turn-udp", "voice", { bytes: 9000, packets: 50 }));
  eq(m.getDecision("files").transport, "https");
  eq(m.getDecision("voice").transport, "webrtc-p2p-udp");
  ok(m.getDecision("voice").transport !== "webrtc-turn-udp", "TURN never selected when unsupported");
});

console.log("Primary transport, health scoring & diagnostics");
check("primary WSS becomes active from real observations; signaling never marks media healthy", () => {
  const { m } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("wss", "presence"));
  const d = m.getDecision("messaging");
  eq(d.transport, "wss");
  eq(d.state, "active");
  eq(d.confirmed, true);
  eq(d.health, 100);
  const snap = m.diagnostics();
  eq(snap.levels.app.state, "healthy");
  eq(snap.levels.transport.state, "healthy");
  eq(snap.levels.media.state, "unknown");
  eq(snap.levels.media.verifiedByRtp, false);
  eq(snap.levels.app.activeMessagingTransport, "wss");
  const wssCap = snap.transports.find((t) => t.transport === "http3");
  eq(wssCap.supported, false);
});
check("latency/jitter/loss/timeouts lower health score predictably", () => {
  const { m } = makeManager();
  m.record(good("wss", "messaging"));
  const goodScore = m.getHealth("messaging", "wss").score;
  m.record({
    transport: "wss",
    service: "messaging",
    success: true,
    latencyMs: 800,
    jitterMs: 140,
    packetLoss: 0.12,
    timeout: true,
  });
  const bad = m.getHealth("messaging", "wss");
  ok(bad.score < 20, `impaired score should be very low, got ${bad.score}`);
  ok(goodScore > bad.score, "good score above bad score");
  eq(bad.timeoutRate > 0, true);
  eq(bad.packetLoss > 0.01, true);
});
check("health samples are bounded to the configured window", () => {
  const { m } = makeManager({ config: { sampleWindow: 8 } });
  for (let i = 0; i < 100; i++) m.record(good("https", "files"));
  eq(m.getHealth("files", "https").samples, 8);
  const snap = m.diagnostics();
  ok(Object.keys(snap.health).length <= 5 * 8, "bounded health map");
});

console.log("Failover, WSS recovery, hysteresis & classification");
check("classifyFailure distinguishes DNS/TLS/TCP/offline/timeout/auth/ICE", () => {
  eq(ati.classifyFailure(new Error("getaddrinfo ENOTFOUND chat.example")), "dns");
  eq(ati.classifyFailure(new Error("certificate has expired")), "tls");
  eq(ati.classifyFailure(new Error("net::ERR_CONNECTION_REFUSED")), "tcp");
  eq(ati.classifyFailure(new Error("Failed to fetch")), "offline");
  eq(ati.classifyFailure({ name: "AbortError", message: "aborted" }), "timeout");
  eq(ati.classifyFailure({ name: "ApiError", status: 401, message: "unauthorized" }), "auth");
  eq(ati.classifyFailure(new Error("ICE connection failed")), "ice");
  eq(ati.classifyFailure(new Error("TURN allocation failed 701")), "relay_unavailable");
});
check("WSS TLS failure falls back to HTTPS preserving fallback reason", () => {
  const { m } = makeManager();
  m.record(good("wss", "messaging"));
  const now = m.noteNetworkEvent("server_recovery", 10_100);
  void now;
  // Generate a fresh failure after server recovery (confirmation invalidated).
  m.record({ transport: "wss", service: "messaging", success: false, failure: "tls" });
  m.record(good("https", "messaging"));
  const d = m.getDecision("messaging");
  eq(d.transport, "https");
  eq(d.state, "failover");
  eq(d.fallbackActive, true);
  eq(d.fallbackFrom, "wss");
  eq(d.fallbackReason, "tls");
  eq(d.candidates.find((c) => c.transport === "wss").lastFailure, "tls");
  const s = m.diagnostics();
  eq(s.levels.app.activeMessagingTransport, "https");
});
check("DNS failure on WSS also selects HTTPS and never marks both failed as healthy", () => {
  const { m, advance } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record({ transport: "wss", service: "messaging", success: false, failure: "dns" });
  eq(m.getDecision("messaging").transport, "https");
  eq(m.getDecision("messaging").fallbackReason, "dns");
  m.record({ transport: "https", service: "messaging", success: false, failure: "tcp" });
  const d = m.getDecision("messaging");
  eq(d.transport, null);
  eq(d.state, "exhausted");
  advance(1000);
  eq(m.diagnostics().levels.app.state, "down");
});
check("WSS recovers to preferred only after cooldown and recovery threshold (hysteresis)", () => {
  const { m, advance } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record({ transport: "wss", service: "messaging", success: false, failure: "ws" });
  eq(m.getDecision("messaging").transport, "https");
  // WSS looks mediocre (score between failBelow and recoverAbove): not enough.
  m.record({
    transport: "wss",
    service: "messaging",
    success: true,
    latencyMs: 500,
    jitterMs: 25,
    packetLoss: 0.03,
    throughputKbps: 300,
  });
  const midScore = m.getHealth("messaging", "wss").score;
  ok(midScore >= 55 && midScore < 78, `expected mid score 55..78, got ${midScore}`);
  advance(10_000);
  m.tick();
  eq(m.getDecision("messaging").transport, "https");
  eq(m.getDecision("messaging").reason, "fallback:active");
  // Now WSS recovers to healthy; after cooldown+dwell it returns.
  m.record(good("wss", "messaging"));
  m.record(good("wss", "messaging"));
  m.record(good("wss", "messaging"));
  advance(1000);
  m.tick();
  const d = m.getDecision("messaging");
  eq(d.transport, "wss");
  eq(d.state, "active");
  eq(d.reason, "recovered:preferred");
  eq(d.fallbackActive, false);
});
check("soft degradation fails over only after sustain window; WSS does not flap", () => {
  const { m, advance } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  // Moderate degradation: score lands below failBelow (55) but above the
  // emergency threshold (30), so the sustain window must gate the failover.
  const degraded = {
    transport: "wss",
    service: "messaging",
    success: true,
    latencyMs: 600,
    jitterMs: 60,
    packetLoss: 0.06,
    throughputKbps: 300,
  };
  m.record(degraded);
  ok(m.getHealth("messaging", "wss").score < 55 && m.getHealth("messaging", "wss").score >= 30, "moderate degradation score");
  eq(m.getDecision("messaging").transport, "wss", "not immediate for soft degradation");
  advance(1000);
  m.tick();
  eq(m.getDecision("messaging").transport, "wss", "still inside sustain window");
  advance(2000);
  m.tick();
  const d = m.getDecision("messaging");
  eq(d.transport, "https", "fails over after sustained degradation");
  eq(d.state, "failover");
  eq(d.fallbackReason, "degraded");
  // WSS returns immediately healthy; cooldown prevents a rapid flip back.
  m.record(good("wss", "messaging"));
  advance(100);
  m.tick();
  eq(m.getDecision("messaging").transport, "https", "cooldown blocks rapid flip back");
  const history = m.getHistory("messaging");
  ok(history.length <= 3, `no rapid oscillation, transitions=${history.length}`);
});
check("soft-degraded fallback fails over to another viable candidate (TURN) instead of stalling", () => {
  const urls = ["turn:relay.example:3478?transport=udp"];
  const { m, advance } = makeManager({
    capabilitiesInput: { secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: true },
  });
  m.record(good("webrtc-p2p-tcp", "voice", { bytes: 8000, packets: 60 }));
  m.record(good("webrtc-turn-udp", "voice", { bytes: 8000, packets: 60 }));
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: false, failure: "udp_blocked" });
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp", "initial failover to direct TCP");
  eq(m.getDecision("voice").state, "failover");
  // Direct TCP now soft-degrades below failBelow but above emergencyBelow.
  m.record({
    transport: "webrtc-p2p-tcp",
    service: "voice",
    success: true,
    latencyMs: 600,
    jitterMs: 60,
    packetLoss: 0.06,
    throughputKbps: 300,
    bytes: 8000,
    packets: 60,
  });
  const score = m.getHealth("voice", "webrtc-p2p-tcp").score;
  ok(score < 55 && score >= 30, `expected soft-degrade score 30..55, got ${score}`);
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp", "waits for sustain window");
  advance(1000);
  m.tick();
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp", "still inside sustain window");
  advance(2000);
  m.tick();
  const d = m.getDecision("voice");
  eq(d.transport, "webrtc-turn-udp", "degraded fallback fails over to viable TURN");
  eq(d.state, "failover");
  eq(d.fallbackFrom, "webrtc-p2p-udp");
  eq(d.fallbackReason, "degraded");
});
check("soft-degraded fallback does not bypass preferred recoverAbove hysteresis", () => {
  const { m, advance } = makeManager();
  m.record(good("webrtc-p2p-tcp", "voice", { bytes: 8000, packets: 60 }));
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: false, failure: "udp_blocked" });
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp");
  // Preferred recovers only to a middling score (viable, but below recoverAbove).
  m.record({
    transport: "webrtc-p2p-udp",
    service: "voice",
    success: true,
    latencyMs: 500,
    jitterMs: 25,
    packetLoss: 0.03,
    throughputKbps: 300,
    bytes: 8000,
    packets: 60,
  });
  const mid = m.getHealth("voice", "webrtc-p2p-udp").score;
  ok(mid >= 55 && mid < 78, `expected mid score 55..78, got ${mid}`);
  m.record({
    transport: "webrtc-p2p-tcp",
    service: "voice",
    success: true,
    latencyMs: 600,
    jitterMs: 60,
    packetLoss: 0.06,
    throughputKbps: 300,
    bytes: 8000,
    packets: 60,
  });
  advance(6000);
  m.tick();
  const d = m.getDecision("voice");
  eq(d.transport, "webrtc-p2p-tcp", "degraded fallback does not jump to preferred below recoverAbove");
  eq(d.reason, "degraded:soft");
  // Once preferred clears recoverAbove (and cooldown/dwell already elapsed), it recovers.
  m.record(good("webrtc-p2p-udp", "voice", { bytes: 8000, packets: 60 }));
  const recovered = m.getDecision("voice");
  eq(recovered.transport, "webrtc-p2p-udp");
  eq(recovered.state, "active");
  eq(recovered.reason, "recovered:preferred");
});
check("backoff grows exponentially with cap and retry budget bounds recovery storms", () => {
  const h = makeManager({ config: { retryBudget: 8, retryBudgetWindowMs: 300_000 } });
  const { m } = h;
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record({ transport: "wss", service: "messaging", success: false, failure: "timeout" });
  eq(m.getDecision("messaging").transport, "https");
  const delays = [];
  let probes = 0;
  for (let i = 0; i < 8; i++) {
    const rec0 = m.getDecision("messaging").recovery;
    const target = rec0.nextRetryAt ?? h.now;
    h.advance(Math.max(0, target - h.now));
    const req = m.planProbes().find((p) => p.kind === "preferred_recovery" && p.service === "messaging");
    ok(Boolean(req), `expected scheduled recovery probe at attempt ${i}`);
    const before = h.now;
    m.markProbe(req);
    probes += 1;
    const rec = m.getDecision("messaging").recovery;
    if (rec.retryDelayMs !== null) delays.push(Math.max(0, rec.retryDelayMs));
    void before;
  }
  eq(probes, 8);
  for (const d of delays) {
    ok(d <= 30_000 * 1.2, `delay capped: ${d}`);
  }
  ok(delays.some((d) => d >= 29_000), `exponential cap reached: ${JSON.stringify(delays)}`);
  ok(delays[0] < delays[1] && delays[1] < delays[2], `exponential growth: ${JSON.stringify(delays.slice(0, 4))}`);
  const after = m.tick().probes.filter((p) => p.kind === "preferred_recovery" && p.service === "messaging");
  eq(after.length, 0);
  const exhausted = m.getDecision("messaging").recovery;
  eq(exhausted.status, "budget_exhausted");
  ok(exhausted.nextRetryAt !== null, "budget exhaustion schedules next window");
  // Still inside the budget window: no recovery probe is allowed.
  h.advance(exhausted.nextRetryAt - h.now - 1);
  eq(m.planProbes().filter((p) => p.kind === "preferred_recovery" && p.service === "messaging").length, 0);
  // After the budget window elapses, a bounded retry is allowed again.
  h.advance(1);
  const later = m.planProbes().find((p) => p.kind === "preferred_recovery" && p.service === "messaging");
  ok(Boolean(later), "budget refreshes after window; retries stay rate-limited not permanent");
});
check("server restart recovery resets cooldown/backoff and allows return to WSS", () => {
  const { m } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record({ transport: "wss", service: "messaging", success: false, failure: "server_stopping" });
  eq(m.getDecision("messaging").transport, "https");
  m.noteNetworkEvent("server_recovery");
  m.record(good("wss", "messaging"));
  const d = m.getDecision("messaging");
  eq(d.transport, "wss");
  eq(d.state, "active");
  eq(m.getDecision("messaging").recovery.status, "not_needed");
});
check("network switch/sleep/resume/offline events keep or recover sessions without fake health", () => {
  const { m, advance } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("webrtc-p2p-udp", "voice", { bytes: 10000, packets: 80, detail: "candidate-pair udp" }));
  m.record(good("webrtc-p2p-udp", "screen", { bytes: 20000, packets: 100, throughputKbps: 300 }));
  eq(m.diagnostics().levels.media.state, "healthy");
  advance(100);
  m.noteNetworkEvent("wifi");
  let snap = m.diagnostics();
  eq(snap.services.messaging.transport, "wss", "active path not dropped on handoff");
  eq(snap.levels.app.state, "unknown", "needs fresh confirmation after network switch");
  eq(snap.levels.media.state, "unknown", "media requires fresh RTP verification");
  eq(snap.health["messaging:wss"].confirmed, false);
  m.record(good("wss", "messaging"));
  eq(m.diagnostics().levels.app.state, "healthy");
  advance(100);
  m.noteNetworkEvent("cellular");
  m.record(good("wss", "messaging"));
  advance(100);
  m.noteNetworkEvent("sleep");
  eq(m.health?.get?.("x") ?? m.getHealth("messaging", "wss").confirmed, false);
  m.noteNetworkEvent("resume");
  m.noteNetworkEvent("offline");
  snap = m.diagnostics();
  eq(snap.levels.app.state, "down");
  eq(snap.levels.media.state, "down");
  eq(m.getHealth("messaging", "wss").available, false);
  m.noteNetworkEvent("online");
  m.record(good("wss", "messaging"));
  m.record(good("webrtc-p2p-udp", "voice", { bytes: 10000, packets: 80 }));
  snap = m.diagnostics();
  eq(snap.levels.app.state, "healthy");
  eq(snap.levels.media.state, "healthy");
});

console.log("Media: UDP restriction, TCP-only, TURN authorization & bandwidth");
check("UDP-blocked media selects direct WebRTC TCP candidate path and verifies from RTP bytes", () => {
  const { m } = makeManager();
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: false, failure: "udp_blocked" });
  m.record(
    good("webrtc-p2p-tcp", "voice", {
      latencyMs: 80,
      bytes: 6400,
      packets: 42,
      detail: "selected candidate pair: tcp host",
    })
  );
  const d = m.getDecision("voice");
  eq(d.transport, "webrtc-p2p-tcp");
  eq(d.state, "failover");
  eq(d.fallbackReason, "udp_blocked");
  const snap = m.diagnostics();
  eq(snap.levels.media.state, "healthy");
  eq(snap.levels.media.verifiedByRtp, true);
  eq(snap.levels.media.activeVoiceTransport, "webrtc-p2p-tcp");
  eq(m.getHealth("voice", "webrtc-p2p-tcp").detail, "selected candidate pair: tcp host");
});
check("TCP-only capabilities never select UDP or unsupported TURN", () => {
  const { m } = makeManager({
    capabilitiesInput: {
      secureEndpoint: true,
      webrtc: true,
      turnUrls: [],
    },
    capabilities: {
      "webrtc-p2p-udp": { id: "webrtc-p2p-udp", supported: false, reason: "udp-disabled-by-network-policy" },
      "webrtc-p2p-tcp": { id: "webrtc-p2p-tcp", supported: true },
    },
  });
  eq(m.getCapability("webrtc-p2p-udp").supported, false);
  m.record(good("webrtc-p2p-tcp", "voice", { bytes: 4096, packets: 30 }));
  const d = m.getDecision("voice");
  eq(d.transport, "webrtc-p2p-tcp");
  eq(d.state, "active");
  ok(d.candidates.find((c) => c.transport === "webrtc-p2p-udp").supported === false, "UDP reported unsupported");
});
check("media success without RTP bytes/packets is not called healthy", () => {
  const { m } = makeManager();
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: true, latencyMs: 30, bytes: 0, packets: 0 });
  const h = m.getHealth("voice", "webrtc-p2p-udp");
  eq(h.mediaVerified, false);
  ok(m.diagnostics().levels.media.state !== "healthy", "media not healthy without RTP");
});
check("configured+authorized TURN is used only after direct P2P paths fail", () => {
  const urls = ["turn:relay.example:3478?transport=udp", "turns:relay.example:5349?transport=tcp"];
  const { m } = makeManager({
    capabilitiesInput: { secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: true },
  });
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: false, failure: "udp_blocked" });
  m.record({ transport: "webrtc-p2p-tcp", service: "voice", success: false, failure: "tcp" });
  m.record({ transport: "webrtc-turn-udp", service: "voice", success: false, failure: "relay_unavailable" });
  m.record(
    good("webrtc-turn-tcp", "voice", {
      latencyMs: 140,
      bytes: 4800,
      packets: 36,
      detail: "relay candidate pair tcp",
    })
  );
  const d = m.getDecision("voice");
  eq(d.transport, "webrtc-turn-tcp");
  eq(d.fallbackReason, "udp_blocked", "fallback reason reflects the failed preferred direct path");
  eq(d.candidates.find((c) => c.transport === "webrtc-turn-udp").lastFailure, "relay_unavailable");
  eq(d.candidates.find((c) => c.transport === "webrtc-p2p-tcp").lastFailure, "tcp");
  eq(d.state, "failover");
  eq(m.diagnostics().levels.media.verifiedByRtp, true);
});
check("unauthorized TURN relay cannot be chosen even when reachable observations arrive", () => {
  const urls = ["turn:relay.example:3478?transport=udp"];
  const { m } = makeManager({
    capabilitiesInput: { secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: false },
  });
  m.record(good("webrtc-turn-udp", "voice", { bytes: 6000, packets: 40 }));
  eq(m.getDecision("voice").transport, "webrtc-p2p-udp");
  ok(m.getDecision("voice").transport !== "webrtc-turn-udp", "unauthorized relay never selected");
  eq(m.getHealth("voice", "webrtc-turn-udp").available, false);
});
check("dynamic TURN enablement restores supported health from retained samples", () => {
  const { m } = makeManager();
  m.record(good("webrtc-turn-udp", "voice", { bytes: 9000, packets: 50 }));
  let h = m.getHealth("voice", "webrtc-turn-udp");
  eq(h.supported, false);
  eq(h.quality, "down");
  const urls = ["turn:relay.example:3478?transport=udp"];
  // Restoring with no retained samples yields clean supported unknown health.
  m.updateCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: true });
  h = m.getHealth("voice", "webrtc-turn-udp");
  eq(h.supported, true);
  eq(h.available, false);
  eq(h.quality, "unknown");
  eq(h.lastFailure, null);
  eq(h.detail, null);
  // Retained real observations are recomputed when the capability returns.
  m.record(good("webrtc-turn-udp", "voice", { bytes: 9000, packets: 50 }));
  eq(m.getHealth("voice", "webrtc-turn-udp").quality, "good");
  m.updateCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: [], relayAuthorized: false });
  eq(m.getHealth("voice", "webrtc-turn-udp").supported, false);
  eq(m.getHealth("voice", "webrtc-turn-udp").quality, "down");
  m.updateCapabilities({ secureEndpoint: true, webrtc: true, turnUrls: urls, relayAuthorized: true });
  h = m.getHealth("voice", "webrtc-turn-udp");
  eq(h.supported, true);
  eq(h.available, true);
  eq(h.mediaVerified, true);
  eq(h.quality, "good");
  ok(h.score > 0, "score rebuilt from retained observations");
  eq(h.lastFailure, null);
});
check("bandwidth restriction degrades screen share and fails over to a better path", () => {
  const { m, advance } = makeManager();
  m.record(good("webrtc-p2p-tcp", "screen", { bytes: 12000, packets: 100, throughputKbps: 320 }));
  m.record(
    good("webrtc-p2p-udp", "screen", { latencyMs: 90, bytes: 4000, packets: 30, throughputKbps: 20 })
  );
  const d0 = m.getDecision("screen");
  eq(d0.transport, "webrtc-p2p-udp");
  ok(m.getHealth("screen", "webrtc-p2p-udp").score < 55, "low bandwidth score below fail threshold");
  advance(1000);
  m.tick();
  eq(m.getDecision("screen").transport, "webrtc-p2p-udp", "waits for degrade sustain window");
  advance(2000);
  m.tick();
  const d1 = m.getDecision("screen");
  eq(d1.transport, "webrtc-p2p-tcp");
  eq(d1.state, "failover");
});
check("messaging and voice choose transports independently", () => {
  const { m } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record(good("wss", "presence"));
  m.record({ transport: "webrtc-p2p-udp", service: "voice", success: false, failure: "udp_blocked" });
  m.record(good("webrtc-p2p-tcp", "voice", { bytes: 9000, packets: 70 }));
  eq(m.getDecision("messaging").transport, "wss");
  eq(m.getDecision("presence").transport, "wss");
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp");
  // WSS goes down: messaging falls back to HTTPS; voice media is unaffected.
  m.record({ transport: "wss", service: "messaging", success: false, failure: "ws" });
  eq(m.getDecision("messaging").transport, "https");
  eq(m.getDecision("voice").transport, "webrtc-p2p-tcp");
  eq(m.diagnostics().levels.media.state, "healthy");
  eq(m.diagnostics().levels.app.activeMessagingTransport, "https");
});
check("files use HTTPS path independently of WSS", () => {
  const { m } = makeManager();
  m.record(good("https", "files", { throughputKbps: 5000 }));
  eq(m.getDecision("files").transport, "https");
  m.record({ transport: "wss", service: "messaging", success: false, failure: "ws" });
  eq(m.getDecision("files").transport, "https");
  eq(m.getDecision("files").state, "active");
});

console.log("Active checks & resource bounds");
check("adaptive probe plan avoids excessive polling and respects healthy/degraded intervals", () => {
  const { m, advance } = makeManager();
  m.record(good("wss", "messaging"));
  m.record(good("https", "messaging"));
  m.record(good("webrtc-p2p-udp", "voice", { bytes: 8000, packets: 60 }));
  const plan = m.planProbes();
  ok(plan.length <= 8, `probe plan bounded, got ${plan.length}`);
  const active = plan.find((p) => p.service === "messaging" && p.transport === "wss");
  ok(active, "active health probe planned when due");
  m.markProbe(active);
  advance(10_000);
  const notDue = m.planProbes().filter((p) => p.service === "messaging" && p.transport === "wss");
  eq(notDue.length, 0, "healthy path not polled within 15s");
  advance(5000);
  const due = m.planProbes().filter((p) => p.service === "messaging" && p.transport === "wss");
  eq(due.length, 1, "healthy path checked at ~15s");
  // Degraded path probes faster (5s) but still bounded.
  m.record({
    transport: "wss",
    service: "presence",
    success: true,
    latencyMs: 500,
    jitterMs: 60,
    packetLoss: 0.05,
    timeout: true,
  });
  eq(m.getHealth("presence", "wss").quality === "poor" || m.getHealth("presence", "wss").quality === "fair", true);
  ok(m.config.probeDegradedMs >= 5000 && m.config.probeHealthyMs >= 15000, "intervals bounded");
  ok(m.config.retryMaxMs <= 60_000, "retry cap bounded");
  ok(m.config.sampleWindow <= 64, "sample memory bounded");
});
check("probe plan is capped to at most 8 concurrent requests", () => {
  const { m } = makeManager();
  for (const s of ["messaging", "presence", "files", "voice", "screen"]) {
    m.record(good(s === "voice" || s === "screen" ? "webrtc-p2p-udp" : s === "files" ? "https" : "wss", s, { bytes: 5000, packets: 20 }));
  }
  const plan = m.planProbes();
  ok(plan.length <= 8, `bounded plan, got ${plan.length}`);
});

console.log("ICE buffering/gathering & outbox dedupe/order");
check("ICE candidates before remote description are queued in order and duplicated ones dropped", () => {
  const buf = new ati.IceCandidateBuffer(3);
  const c1 = { candidate: "candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
  const c2 = { candidate: "candidate:2 1 tcp 1518280447 192.168.1.2 9 typ host tcptype active", sdpMid: "0", sdpMLineIndex: 0 };
  eq(buf.add(c1), "queued");
  eq(buf.add(c1), "duplicate");
  eq(buf.add(c2), "queued");
  eq(buf.add({ candidate: "candidate:3 1 udp 1 1.2.3.4 9 typ host" }), "queued");
  eq(buf.add({ candidate: "candidate:4 1 udp 1 1.2.3.4 9 typ host" }), "overflow");
  eq(buf.hasRemoteDescription, false);
  eq(buf.size, 3);
  const flushed = buf.markRemoteDescriptionReady();
  eq(flushed.length, 3);
  eq(flushed[0].candidate, c1.candidate);
  eq(flushed[1].candidate, c2.candidate);
  eq(buf.size, 0);
});
check("ICE gathering timeout/failure/udp-blocked evaluation distinguishes causes", () => {
  const timeout = ati.evaluateIceGathering({ elapsedMs: 9000, timeoutMs: 8000, candidates: [] });
  eq(timeout.status, "timeout");
  eq(timeout.failure, "timeout");
  const failed = ati.evaluateIceGathering({ elapsedMs: 100, timeoutMs: 8000, candidates: [], failed: true, errorCode: 701 });
  eq(failed.status, "failed");
  eq(failed.failure, "relay_unavailable");
  const tcpOnly = ati.evaluateIceGathering({
    elapsedMs: 200,
    timeoutMs: 8000,
    candidates: ["candidate:2 1 tcp 1518280447 10.0.0.2 9 typ host tcptype active"],
  });
  eq(tcpOnly.status, "udp_blocked");
  eq(tcpOnly.hasUdp, false);
  eq(tcpOnly.hasTcp, true);
  const okUdp = ati.evaluateIceGathering({
    elapsedMs: 200,
    timeoutMs: 8000,
    candidates: ["candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host"],
  });
  eq(okUdp.status, "pending");
  eq(okUdp.hasUdp, true);
  eq(ati.candidateTransport("candidate:9 1 udp 1 1.2.3.4 9 typ relay raddr 0.0.0.0"), "webrtc-turn-udp");
  eq(ati.candidateTransport("candidate:9 1 tcp 1 1.2.3.4 9 typ relay tcptype active"), "webrtc-turn-tcp");
  eq(ati.candidateTransport("candidate:9 1 tcp 1 1.2.3.4 9 typ host tcptype active"), "webrtc-p2p-tcp");
});
check("outbox preserves per-channel order, dedupes acks by client_id and server id, bounded", () => {
  const box = new ati.MessageOutbox({ maxItems: 2, maxDone: 3 });
  eq(box.enqueue("c1", "ch1", 100), true);
  eq(box.enqueue("c1", "ch1", 100), false, "same client_id not enqueued twice");
  eq(box.enqueue("c2", "ch1", 101), true);
  eq(box.enqueue("c3", "ch1", 102), false, "max items cap");
  eq(box.pending("ch1").map((p) => p.clientId).join(","), "c1,c2");
  box.markAttempt("c1", 110);
  eq(box.pending("ch1")[0].attempts, 1);
  // Out-of-order server ack for c2 arrives before c1: both accepted once.
  eq(box.ack({ clientId: "c2", messageId: 22, channelId: "ch1" }), "accepted");
  eq(box.ack({ clientId: "c2", messageId: 22, channelId: "ch1" }), "duplicate");
  eq(box.ack({ clientId: "c1", messageId: 21, channelId: "ch1" }), "accepted");
  eq(box.ack({ clientId: "c1", messageId: 21, channelId: "ch1" }), "duplicate");
  eq(box.pending("ch1").length, 0);
  // Retry of an already-committed message is rejected (no duplicate send).
  eq(box.enqueue("c1", "ch1", 200), false);
  eq(box.enqueue("c4", "ch1", 201), true);
  eq(box.size(), 1);
  eq(box.stats().pending, 1);
});
check("outbox releases seen client ids after ack while retaining bounded done dedupe", () => {
  const box = new ati.MessageOutbox({ maxDone: 2 });
  for (const id of ["a", "b", "c"]) {
    eq(box.enqueue(id, "ch", 1), true);
    eq(box.ack({ clientId: id, messageId: id.charCodeAt(0), channelId: "ch" }), "accepted");
  }
  // b,c remain in the bounded done window; a was evicted from both done and seen.
  eq(box.enqueue("c", "ch", 2), false, "recently acked id still deduped");
  eq(box.enqueue("a", "ch", 2), true, "seen set released acked id after done-window eviction");
  eq(box.ack({ clientId: "a", messageId: 100, channelId: "ch" }), "accepted");
});

console.log(`\nATI unit: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
