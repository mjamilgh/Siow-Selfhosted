#!/usr/bin/env node
// Security policy unit checks for the frontend transport rules:
//   - server URL normalization (HTTPS by default, loopback-only plain HTTP)
//   - WSS derivation and downgrade rejection
//   - legacy stored endpoint migration (remote http:// -> https://)
//   - Client startup endpoint precedence and onboarding fallback
//   - DTLS-SRTP verification from WebRTC transport stats
//   - En/Fa dictionary key parity
//
// Usage: node e2e/security.unit.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    console.error(`  FAIL  ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

function equal(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label ?? "value"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function throws(fn, label) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`${label ?? "call"} should have thrown`);
}

// Bundle api.ts (extensionless TS imports) into an ESM module in memory.
const apiBundle = await build({
  entryPoints: [path.join(ROOT, "src", "lib", "api.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const api = await import(`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text, "utf8").toString("base64")}`);

// Bundle clientEndpointPolicy.ts (depends on api.ts) into an ESM module.
const policyBundle = await build({
  entryPoints: [path.join(ROOT, "src", "lib", "clientEndpointPolicy.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const policy = await import(
  `data:text/javascript;base64,${Buffer.from(policyBundle.outputFiles[0].text, "utf8").toString("base64")}`
);

// Bundle invite.ts (extensionless imports + TS) into a single ESM module in memory.
const inviteBundle = await build({
  entryPoints: [path.join(ROOT, "src", "lib", "invite.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const inviteLib = await import(
  `data:text/javascript;base64,${Buffer.from(inviteBundle.outputFiles[0].text, "utf8").toString("base64")}`
);

// Bundle voice.ts (extensionless imports + TS) into a single ESM module in memory.
const voiceBundle = await build({
  entryPoints: [path.join(ROOT, "src", "lib", "voice.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const voiceUrl = `data:text/javascript;base64,${Buffer.from(voiceBundle.outputFiles[0].text, "utf8").toString("base64")}`;
const voice = await import(voiceUrl);

console.log("Endpoint policy");
check("scheme-less hostname/IP defaults to https://", () => {
  equal(api.normalizeServerUrl("chat.example.com:8787"), "https://chat.example.com:8787");
  equal(api.normalizeServerUrl("192.168.1.20:8787"), "https://192.168.1.20:8787");
});
check("scheme-less hostname defaults to https:// and strips paths", () => {
  equal(api.normalizeServerUrl("chat.example.com/some/path?x=1"), "https://chat.example.com");
});
check("explicit https is kept", () => {
  equal(api.normalizeServerUrl("https://chat.example.com:8787/"), "https://chat.example.com:8787");
});
check("explicit remote/LAN http:// is rejected", () => {
  throws(() => api.normalizeServerUrl("http://chat.example.com:8787"));
  throws(() => api.normalizeServerUrl("http://203.0.113.10:8787"));
  throws(() => api.normalizeServerUrl("http://192.168.1.20:8787"));
});
check("explicit loopback http:// is allowed (localhost, 127/8, ::1)", () => {
  equal(api.normalizeServerUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  equal(api.normalizeServerUrl("http://localhost:8787"), "http://localhost:8787");
  equal(api.normalizeServerUrl("http://[::1]:8787"), "http://[::1]:8787");
  equal(api.normalizeServerUrl("http://127.4.5.6:8787"), "http://127.4.5.6:8787");
});
check("non-http protocols and credentials are rejected", () => {
  throws(() => api.normalizeServerUrl("ws://chat.example.com"));
  throws(() => api.normalizeServerUrl("ftp://chat.example.com"));
  throws(() => api.normalizeServerUrl("https://user:pass@chat.example.com"));
});
check("wsUrlFromBase uses wss:// for https endpoints", () => {
  equal(api.wsUrlFromBase("https://chat.example.com:8787", "a b"), "wss://chat.example.com:8787/ws?token=a%20b");
});
check("wsUrlFromBase rejects plaintext for remote hosts", () => {
  throws(() => api.wsUrlFromBase("http://192.168.1.20:8787", "tok"));
  throws(() => api.wsUrlFromBase("wss://chat.example.com", "tok"));
});
check("wsUrlFromBase allows ws:// only on loopback", () => {
  equal(api.wsUrlFromBase("http://127.0.0.1:8787", "tok"), "ws://127.0.0.1:8787/ws?token=tok");
});
check("legacy stored remote http endpoint migrates to https on the same host, loopback stays", () => {
  equal(api.upgradeLegacyStoredEndpoint("http://192.168.1.20:8787"), "https://192.168.1.20:8787");
  equal(api.upgradeLegacyStoredEndpoint("http://chat.example.com:8787"), "https://chat.example.com:8787");
  equal(api.upgradeLegacyStoredEndpoint("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  equal(api.upgradeLegacyStoredEndpoint("https://chat.example.com"), "https://chat.example.com");
});
check("stored Client endpoints preserve the user's host and only upgrade legacy http scheme", () => {
  equal(policy.normalizeStoredClientEndpoint("https://saved.example:8787"), "https://saved.example:8787");
  equal(policy.normalizeStoredClientEndpoint("http://saved.example:8787"), "https://saved.example:8787");
  equal(policy.normalizeStoredClientEndpoint("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  equal(policy.normalizeStoredClientEndpoint("http://192.168.1.20:8787"), "https://192.168.1.20:8787");
  equal(policy.normalizeStoredClientEndpoint("https://saved.example:8787/custom?x=1"), "https://saved.example:8787");
  equal(policy.normalizeStoredClientEndpoint(""), null);
  equal(policy.normalizeStoredClientEndpoint(null), null);
  equal(policy.normalizeStoredClientEndpoint("not a url"), null);
});
check("Client startup precedence: session > lastClient > configured prefill > empty onboarding", () => {
  const session = policy.selectClientStartupEndpoint({
    sessionBaseUrl: "https://session.example:8787",
    lastClientBaseUrl: "https://saved.example:8787",
    configuredEndpoint: "https://prefill.example:8787",
  });
  equal(session.kind, "session");
  equal(session.endpoint, "https://session.example:8787");

  const saved = policy.selectClientStartupEndpoint({
    sessionBaseUrl: null,
    lastClientBaseUrl: "https://saved.example:8787",
    configuredEndpoint: "https://prefill.example:8787",
  });
  equal(saved.kind, "saved");
  equal(saved.endpoint, "https://saved.example:8787");

  const configured = policy.selectClientStartupEndpoint({
    lastClientBaseUrl: "",
    configuredEndpoint: "https://prefill.example:8787",
  });
  equal(configured.kind, "configured");
  equal(configured.endpoint, "https://prefill.example:8787");

  const empty = policy.selectClientStartupEndpoint({});
  equal(empty.kind, "onboarding");
  equal(empty.endpoint, null);
});
check("invalid saved endpoints fall through without redirecting to another host", () => {
  const invalidSession = policy.selectClientStartupEndpoint({
    sessionBaseUrl: "not a url",
    lastClientBaseUrl: "https://saved.example:8787",
    configuredEndpoint: "https://prefill.example:8787",
  });
  equal(invalidSession.kind, "saved");
  equal(invalidSession.endpoint, "https://saved.example:8787");

  const legacyHttp = policy.selectClientStartupEndpoint({
    lastClientBaseUrl: "http://legacy.example:8787",
    configuredEndpoint: "https://prefill.example:8787",
  });
  equal(legacyHttp.kind, "saved");
  equal(legacyHttp.endpoint, "https://legacy.example:8787");

  const invalidOnly = policy.selectClientStartupEndpoint({
    lastClientBaseUrl: "http://user:pass@bad.example:8787",
    configuredEndpoint: "not a url",
  });
  equal(invalidOnly.kind, "onboarding");
  equal(invalidOnly.endpoint, null);
});

check("isLoopbackHttpUrl is true only for loopback http://", () => {
  equal(api.isLoopbackHttpUrl("http://127.0.0.1:8787"), true);
  equal(api.isLoopbackHttpUrl("http://localhost:8787"), true);
  equal(api.isLoopbackHttpUrl("http://10.0.0.5:8787"), false);
  equal(api.isLoopbackHttpUrl("https://127.0.0.1:8787"), false);
});

console.log("Invitation input");
check("accepts raw codes and same-origin invitation links", () => {
  const base = "https://cloud.test";
  const code = "ABCD2345";
  const ok = (input) => {
    const r = inviteLib.parseInviteInput(input, base);
    if (!r.ok || r.code !== code) throw new Error(`${input}: expected code ${code}, got ${JSON.stringify(r)}`);
  };
  ok(code);
  ok(`  ${code.toLowerCase()}  `);
  ok(`https://cloud.test/invite/${code}`);
  ok(`https://cloud.test:443/invite/${code}`);
  ok(`/invite/${code}`);
  ok(`/register/${code}`);
  ok(`/register?invite=${code}`);
  ok(`/register?invite_code=${code}`);
  ok(`cloud.test/invite/${code}`);
});
check("rejects foreign-origin links as a different server", () => {
  const base = "https://cloud.test";
  for (const input of [
    "https://other.example:8787/invite/ABCD2345",
    "http://cloud.test/invite/ABCD2345",
    "https://cloud.test:8787/invite/ABCD2345",
    "https://elsewhere.example/register?invite=ABCD2345",
    "other.example:8787/invite/ABCD2345",
  ]) {
    const r = inviteLib.parseInviteInput(input, base);
    if (r.ok || r.reason !== "wrong_server") throw new Error(`${input}: expected wrong_server, got ${JSON.stringify(r)}`);
  }
});
check("rejects malformed invite input without throwing", () => {
  const base = "https://cloud.test";
  for (const input of ["not-a-code", "ABCD234", "ABCD23456", "https://cloud.test/invite/bad", "javascript:alert(1)", "/nope/ABCD2345"]) {
    const r = inviteLib.parseInviteInput(input, base);
    if (r.ok || r.reason !== "invalid") throw new Error(`${input}: expected invalid, got ${JSON.stringify(r)}`);
  }
  const empty = inviteLib.parseInviteInput("   ", base);
  if (empty.ok || empty.reason !== "empty") throw new Error(`expected empty, got ${JSON.stringify(empty)}`);
});
check("maps structured invite error codes to distinct i18n keys", () => {
  equal(inviteLib.inviteErrorKey({ code: "invite_invalid" }), "connect.errInviteInvalid");
  equal(inviteLib.inviteErrorKey({ code: "invite_expired" }), "connect.errInviteExpired");
  equal(inviteLib.inviteErrorKey({ code: "invite_revoked" }), "connect.errInviteRevoked");
  equal(inviteLib.inviteErrorKey({ code: "invite_used" }), "connect.errInviteUsed");
  equal(inviteLib.inviteErrorKey({ code: "invite_wrong_environment" }), "connect.errInviteWrongServer");
  equal(
    inviteLib.inviteErrorKey(new Error("this invitation link belongs to a different server")),
    "connect.errInviteWrongServer"
  );
  equal(inviteLib.inviteErrorKey(new Error("this invitation has expired")), "connect.errInviteExpired");
  equal(inviteLib.inviteErrorKey(new Error("this invitation has been revoked")), "connect.errInviteRevoked");
  equal(inviteLib.inviteErrorKey(new Error("this invitation has already been used")), "connect.errInviteUsed");
  equal(inviteLib.inviteErrorKey(new Error("invalid or already used invitation code")), "connect.errInvite");
});

console.log("DTLS-SRTP verification");
function reportOf(entries) {
  return new Map(entries.map((e) => [e.id ?? String(Math.random()), e]));
}
const pair = { id: "CP1", type: "candidate-pair", state: "succeeded", nominated: true, selected: true, transportId: "T1" };
check("connected DTLS transport with SRTP cipher is verified", () => {
  const r = voice.parseDtlsSrtpStats(
    reportOf([
      pair,
      {
        id: "T1",
        type: "transport",
        dtlsState: "connected",
        srtpCipher: "AEAD_AES_128_GCM",
        dtlsCipher: "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
        tlsVersion: "FEFD",
      },
    ])
  );
  equal(r.status, "verified");
  equal(r.srtpCipher, "AEAD_AES_128_GCM");
  equal(r.dtlsState, "connected");
  equal(r.tlsVersion, "DTLS 1.2");
});
check("DTLS 1.3 wire version is normalized", () => {
  const r = voice.parseDtlsSrtpStats(
    reportOf([{ id: "T1", type: "transport", dtlsState: "connected", srtpCipher: "AEAD_AES_256_GCM", tlsVersion: "FEFC" }])
  );
  equal(r.status, "verified");
  equal(r.tlsVersion, "DTLS 1.3");
});
check("negotiating DTLS transport stays pending", () => {
  const r = voice.parseDtlsSrtpStats(reportOf([{ id: "T1", type: "transport", dtlsState: "connecting" }]));
  equal(r.status, "pending");
});
check("connected transport without SRTP cipher is not verified", () => {
  const r = voice.parseDtlsSrtpStats(reportOf([{ id: "T1", type: "transport", dtlsState: "connected" }]));
  equal(r.status, "unverified");
});
check("stats without a transport are unverified", () => {
  const r = voice.parseDtlsSrtpStats(reportOf([pair]));
  equal(r.status, "unverified");
});
check("older engine without dtlsState verifies via active pair + SRTP cipher", () => {
  const r = voice.parseDtlsSrtpStats(reportOf([pair, { id: "T1", type: "transport", srtpCipher: "AES_CM_128_HMAC_SHA1_80" }]));
  equal(r.status, "verified");
  equal(r.srtpCipher, "AES_CM_128_HMAC_SHA1_80");
});
check("older engine without dtlsState or SRTP cipher is unverified", () => {
  const r = voice.parseDtlsSrtpStats(reportOf([pair, { id: "T1", type: "transport", iceState: "connected" }]));
  equal(r.status, "unverified");
});
check("non-map stats report is unsupported", () => {
  equal(voice.parseDtlsSrtpStats(null).status, "unsupported");
});
// Async checks evaluated separately (the check helper is synchronous).
{
  let ok = false;
  try {
    equal((await voice.inspectDtlsSrtp(null)).status, "unsupported");
    const r = await voice.inspectDtlsSrtp({
      getStats: async () =>
        reportOf([{ id: "T1", type: "transport", dtlsState: "connected", srtpCipher: "AEAD_AES_128_GCM" }]),
    });
    equal(r.status, "verified");
    const bad = await voice.inspectDtlsSrtp({
      getStats: async () => {
        throw new Error("stats failed");
      },
    });
    equal(bad.status, "unverified");
    ok = true;
  } catch (e) {
    console.error(`  FAIL  inspectDtlsSrtp async: ${e.message}`);
    process.exitCode = 1;
  }
  if (ok) {
    passed += 1;
    console.log("  PASS  inspectDtlsSrtp handles live stats, missing getStats and errors fail-closed");
  }
}

console.log("Dictionaries");
check("hostDictionary En/Fa have identical keys and new TLS/error strings", () => {
  const s = fs.readFileSync(path.join(ROOT, "src", "i18n", "hostDictionary.ts"), "utf8");
  const [en, fa] = s.split("export const hostFa");
  const keys = (x) => [...x.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((m) => m[1]);
  const ek = keys(en);
  const fk = keys(fa);
  equal(JSON.stringify(fk), JSON.stringify(ek), "key parity");
  for (const k of [
    "hostSetup.errTlsRequired",
    "hostDash.tlsReload",
    "hostDash.tlsNotTrusted",
    "connect.errInsecureEndpoint",
  ]) {
    if (!ek.includes(k)) throw new Error(`missing key ${k}`);
  }
});

console.log(`security unit checks: ${passed} passed`);
