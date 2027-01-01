#!/usr/bin/env node
// Focused Voice & Video quality browser E2E:
//   - real host-edition frontend (dist/) + real headless Rust server + Chromium
//   - Settings "Voice & Video": defaults, invalid fallback, option changes, custom-bitrate
//     clamping, persistence across reload, English/Persian (RTL) parity
//   - real WebRTC voice: Opus SDP fmtp + sender maxBitrate per profile, live profile
//     renegotiation in both offerer/answerer roles without dropping the call
//   - real screen capture: constraints, encoder caps/scaling, live in-share quality changes,
//     capture-restart handling (auto or retry notice), actual applied pill and remote viewer
//   - single-sharer rule and per-user local settings
import fs from "node:fs";
import { deepStrictEqual } from "node:assert/strict";
import path from "node:path";
import {
  ROOT,
  sleep,
  assert,
  assertEqual,
  startStaticServer,
  makeTempDir,
  startHeadlessServer,
  launchBrowser,
  newLoggedPage,
  apiJson,
  apiLogin,
  apiCreateInvite,
  waitFor,
} from "./lib.mjs";

const ART = path.join(ROOT, "e2e", "artifacts");
const REPORT = path.join(ART, "quality-e2e-report.json");
fs.mkdirSync(ART, { recursive: true });

const PORT = 39000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Quality E2E";
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const INVALID_SEED = {
  voice: "ultra-invalid",
  screenShare: { resolution: "8k", fps: 144, preset: "cinema", customBitrateKbps: "not-a-number" },
};

const logs = [];
const results = [];
const report = {};
let browser = null;
let server = null;
let web = null;
let pageA = null;
let pageB = null;
let shotNo = 0;

async function shot(page, name) {
  shotNo += 1;
  const file = path.join(ART, `quality-${String(shotNo).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const extra = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms, extra: extra ?? null });
    console.log(`  PASS  ${name} (${ms} ms)${extra ? "  " + (typeof extra === "string" ? extra : JSON.stringify(extra)) : ""}`);
    return extra;
  } catch (e) {
    const ms = Date.now() - t0;
    results.push({ name, ok: false, ms, error: e.message });
    console.log(`  FAIL  ${name} (${ms} ms)\n        ${e.message.split("\n").join("\n        ")}`);
    for (const [label, p] of [["A", pageA], ["B", pageB]]) {
      if (p && !p.isClosed()) {
        try {
          await p.screenshot({ path: path.join(ART, `quality-FAIL-${label}.png`) });
        } catch {
          // ignore
        }
      }
    }
    throw e;
  }
}

function saveReport(ok, error) {
  const final = {
    ok,
    error: error ? String(error.stack || error.message || error) : null,
    base: BASE,
    finishedAt: new Date().toISOString(),
    results,
    stats: report,
    logs,
  };
  fs.writeFileSync(REPORT, JSON.stringify(final, null, 2));
}

// ----------------------------------------------------------------- helpers

const Q = (group, value, scope = "") => `${scope ? scope + " " : ""}[data-quality-group="${group}"] [data-value="${value}"]`;

async function openSettings(page, tabIndex = 1) {
  await page.locator('button[aria-label="Settings"]').click();
  await page.locator(".modal").waitFor({ timeout: 8000 });
  await page.locator(".settings-tabs [role=tab]").nth(tabIndex).click();
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached", timeout: 8000 });
}

async function isChecked(page, group, value, scope = "") {
  return (await page.locator(Q(group, value, scope)).getAttribute("aria-checked")) === "true";
}

async function pick(page, group, value, scope = "") {
  const loc = page.locator(Q(group, value, scope));
  await loc.scrollIntoViewIfNeeded();
  if ((await loc.getAttribute("aria-checked")) !== "true") await loc.click();
}

async function persisted(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("siow.settings.v1") ?? "{}"));
}

async function activeText(page) {
  return (await page.locator('[data-testid="active-quality"]').innerText()).replace(/\s+/g, " ");
}

async function voiceHint(page) {
  return (await page.locator(".quality-summary-row .field-hint").innerText()).trim();
}

async function waitActiveVoice(page, summary, hint, timeout = 12000) {
  return waitFor(async () => {
    const active = await activeText(page);
    const h = await voiceHint(page);
    return active.includes(summary) && (!hint || h.includes(hint)) ? { active, hint: h } : false;
  }, `active voice "${summary}" / hint "${hint ?? ""}"`, timeout, 120);
}

async function openVoiceChannel(page) {
  await page.locator('.sidebar .channel:has(.channel-name:text-is("Lounge"))').click();
  await page.locator(".voice-room").waitFor({ timeout: 8000 });
}

async function joinVoice(page) {
  // Selecting a voice channel joins immediately (no Join button). If the user
  // left while staying in the voice view, re-selecting the active channel
  // triggers the auto-join again.
  const barLeave = page.locator('[data-testid="voice-bar-leave"]');
  if (await barLeave.count()) return;
  if (!(await page.locator(".voice-panel.is-connected").count())) {
    await page.locator(".sidebar .channel.active").click();
  }
  await barLeave.waitFor({ timeout: 12000 });
}

async function waitPeerConnected(page, otherName, timeout = 30000) {
  await page.waitForFunction(
    (name) => {
      const tiles = Array.from(document.querySelectorAll(".voice-member-tile"));
      const tile = tiles.find((t) => t.textContent?.includes(name));
      return Boolean(tile && tile.querySelector(".peer-state.peer-connected"));
    },
    otherName,
    { timeout }
  );
}

async function rtcSummary(page) {
  return page.evaluate(async () => {
    const res = {
      pcs: 0,
      connected: 0,
      inAudioPackets: 0,
      inAudioEnergy: 0,
      outAudioPackets: 0,
      inVideoFrames: 0,
      inVideoMaxWidth: 0,
      inVideoMaxHeight: 0,
      inVideoFps: 0,
      outVideoFrames: 0,
      outVideoMaxWidth: 0,
      outVideoMaxHeight: 0,
      outVideoFps: 0,
    };
    for (const pc of window.__pcs ?? []) {
      res.pcs += 1;
      if (pc.connectionState === "connected") res.connected += 1;
      if (pc.connectionState === "closed") continue;
      let stats;
      try {
        stats = await pc.getStats();
      } catch {
        continue;
      }
      stats.forEach((r) => {
        if (r.type === "inbound-rtp") {
          if (r.kind === "audio") {
            res.inAudioPackets += r.packetsReceived ?? 0;
            res.inAudioEnergy += r.totalAudioEnergy ?? 0;
          } else if (r.kind === "video") {
            res.inVideoFrames += r.framesDecoded ?? 0;
            res.inVideoMaxWidth = Math.max(res.inVideoMaxWidth, r.frameWidth ?? 0);
            res.inVideoMaxHeight = Math.max(res.inVideoMaxHeight, r.frameHeight ?? 0);
            res.inVideoFps = Math.max(res.inVideoFps, Math.round(r.framesPerSecond ?? 0));
          }
        } else if (r.type === "outbound-rtp") {
          if (r.kind === "audio") res.outAudioPackets += r.packetsSent ?? 0;
          else if (r.kind === "video") {
            res.outVideoFrames += r.framesSent ?? 0;
            res.outVideoMaxWidth = Math.max(res.outVideoMaxWidth, r.frameWidth ?? 0);
            res.outVideoMaxHeight = Math.max(res.outVideoMaxHeight, r.frameHeight ?? 0);
            res.outVideoFps = Math.max(res.outVideoFps, Math.round(r.framesPerSecond ?? 0));
          }
        }
      });
    }
    return res;
  });
}

async function peerInfo(page) {
  return page.evaluate(() => {
    const all = window.__pcs ?? [];
    const live = all.filter((pc) => pc.connectionState !== "closed");
    const out = { totalPcs: all.length, openPcs: live.length };
    if (live.length === 0) return out;
    const pc = live[live.length - 1];
    out.connectionState = pc.connectionState;
    out.signalingState = pc.signalingState;
    out.localDescriptionType = pc.localDescription?.type ?? null;
    const senders = pc.getSenders();
    const mic = senders[0];
    const video = senders[2];
    const mp = mic ? mic.getParameters() : null;
    const vp = video ? video.getParameters() : null;
    out.mic = mp
      ? {
          maxBitrate: mp.encodings?.[0]?.maxBitrate ?? null,
          priority: mp.encodings?.[0]?.priority ?? null,
        }
      : null;
    out.video = vp
      ? {
          maxBitrate: vp.encodings?.[0]?.maxBitrate ?? null,
          maxFramerate: vp.encodings?.[0]?.maxFramerate ?? null,
          scaleResolutionDownBy: vp.encodings?.[0]?.scaleResolutionDownBy ?? null,
          priority: vp.encodings?.[0]?.priority ?? null,
          degradationPreference: vp.degradationPreference ?? null,
          trackKind: video.track?.kind ?? null,
          trackState: video.track?.readyState ?? null,
        }
      : null;
    const ts = video?.track && typeof video.track.getSettings === "function" ? video.track.getSettings() : null;
    out.videoTrack = ts
      ? {
          width: ts.width ?? null,
          height: ts.height ?? null,
          frameRate: ts.frameRate ?? null,
          displaySurface: ts.displaySurface ?? null,
        }
      : null;
    const parseFmtp = (line) => {
      const p = {};
      for (const part of line.slice(line.indexOf(" ") + 1).split(";")) {
        const i = part.indexOf("=");
        if (i > 0) p[part.slice(0, i)] = part.slice(i + 1);
      }
      return p;
    };
    const opusFmtps = (sdp) =>
      (sdp ?? "")
        .split(/\r?\n/)
        .filter((l) => /^a=fmtp:\d+ /.test(l) && l.includes("maxaveragebitrate"))
        .map(parseFmtp);
    out.localOpusList = opusFmtps(pc.localDescription?.sdp);
    out.remoteOpusList = opusFmtps(pc.remoteDescription?.sdp);
    out.localOpus = out.localOpusList[0] ?? {};
    out.remoteOpus = out.remoteOpusList[0] ?? {};
    out.opusFmtpCount = out.localOpusList.length;
    return out;
  });
}

function assertAllOpus(info, expected, label) {
  assert(info.localOpusList.length >= 1, `${label}: local SDP has Opus fmtp lines`);
  for (const [i, params] of info.localOpusList.entries()) {
    for (const [k, v] of Object.entries(expected)) {
      assertEqual(params[k], v, `${label}: Opus fmtp line #${i + 1} ${k}`);
    }
  }
}

/** Effective outgoing video dimensions after encoder scaleResolutionDownBy. */
function effectiveVideo(info) {
  const ts = info.videoTrack ?? {};
  const scale = info.video?.scaleResolutionDownBy ?? 1;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const w = ts.width ? Math.round(ts.width / s) : null;
  const h = ts.height ? Math.round(ts.height / s) : null;
  return { width: w, height: h, scale: s };
}

async function waitPeer(page, predicate, label, timeout = 12000) {
  return waitFor(async () => {
    const info = await peerInfo(page);
    return predicate(info) ? info : false;
  }, label, timeout, 120);
}

async function pillText(page) {
  const pill = page.locator(".quality-pill").first();
  if ((await pill.count()) === 0) return null;
  const text = (await pill.innerText()).replace(/\s+/g, " ").trim();
  return text || null;
}

async function noticeText(page) {
  const n = page.locator(".stream-notice").first();
  if ((await n.count()) === 0) return null;
  const text = (await n.innerText()).replace(/\s+/g, " ").trim();
  return text || null;
}

async function waitPill(page, expected, timeout = 12000) {
  return waitFor(async () => {
    const text = await pillText(page);
    return text && text.includes(expected) ? text : false;
  }, `quality pill to show "${expected}"`, timeout, 150);
}

/**
 * Waits for the capture to reach `expectedPill`. If Chromium blocks the
 * programmatic capture restart, clicks the in-share "Pick source again" retry
 * button (a real user gesture) and waits again. Returns observed notices.
 */
async function waitScreenLive(page, expectedPill, label, timeout = 16000) {
  const notices = [];
  let retries = 0;
  let lastNotice = null;
  await waitFor(async () => {
    const notice = await noticeText(page);
    if (notice && notice !== lastNotice) {
      lastNotice = notice;
      notices.push(notice);
    }
    const pill = await pillText(page);
    if (pill && pill.includes(expectedPill)) return true;
    if (notice && notice.includes("Pick source again")) {
      if (retries >= 3) return false;
      retries += 1;
      const btn = page.locator(".stream-notice button").first();
      if (await btn.count()) await btn.click().catch(() => {});
    }
    return false;
  }, label, timeout, 180);
  return { pill: await pillText(page), notice: await noticeText(page), notices, retries };
}

async function streamVideoInfo(page, selector = ".stream-dock video.stream-video") {
  return page.evaluate((s) => {
    const v = document.querySelector(s);
    if (!v) return null;
    return {
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      readyState: v.readyState,
      paused: v.paused,
      hasStream: Boolean(v.srcObject),
      tracks: v.srcObject ? v.srcObject.getTracks().map((t) => `${t.kind}:${t.readyState}`) : [],
    };
  }, selector);
}

async function waitRemoteVideo(page, minWidth = 300, timeout = 25000) {
  return waitFor(async () => {
    const info = await streamVideoInfo(page);
    return info && info.videoWidth >= minWidth && info.readyState >= 2 ? info : false;
  }, `remote decoded video >= ${minWidth}px`, timeout, 250);
}

async function waitNoStream(page, timeout = 10000) {
  await page.waitForFunction(() => !document.querySelector(".stream-dock, .stream-overlay, .stream-banner"), null, { timeout });
}

async function expectAudioFlowing(label) {
  const before = { A: await rtcSummary(pageA), B: await rtcSummary(pageB) };
  await sleep(1400);
  const after = { A: await rtcSummary(pageA), B: await rtcSummary(pageB) };
  for (const who of ["A", "B"]) {
    assert(before[who].connected >= 1 && after[who].connected >= 1, `${label}: ${who} peer connection stays connected`);
    assert(
      after[who].inAudioPackets > before[who].inAudioPackets &&
        after[who].outAudioPackets > before[who].outAudioPackets,
      `${label}: ${who} audio RTP keeps flowing (in ${before[who].inAudioPackets}->${after[who].inAudioPackets}, out ${before[who].outAudioPackets}->${after[who].outAudioPackets})`
    );
  }
  return { before, after };
}

async function assertInCall(label) {
  for (const [who, p] of [["A", pageA], ["B", pageB]]) {
    assert(await p.locator('[data-testid="voice-bar-leave"]').count(), `${label}: ${who} still joined voice`);
    assertEqual(await p.locator(".voice-member-tile").count(), 2, `${label}: ${who} still sees both voice tiles`);
  }
}

// ------------------------------------------------------------------- run

let failure = null;
try {
  console.log(`Starting quality E2E server on ${BASE} ...`);
  server = await startHeadlessServer({
    dataDir: makeTempDir("siow-quality-e2e-"),
    port: PORT,
    name: SERVER_NAME,
    ownerUser: OWNER.username,
    ownerPass: OWNER.password,
    ownerDisplay: OWNER.display,
    maxUploadMb: 5,
  });
  web = await startStaticServer();

  async function register(inviteCode, user) {
    const r = await apiJson(BASE, "/api/auth/register", {
      method: "POST",
      body: { invite_code: inviteCode, username: user.username, display_name: user.display, password: user.password },
    });
    assertEqual(r.status, 200, `register ${user.username}: ${r.text}`);
    return r.json;
  }
  const ownerLogin = await apiLogin(BASE, OWNER.username, OWNER.password);
  const aliceLogin = await register(server.info.active_invite_code, ALICE);
  const bobInvite = await apiCreateInvite(BASE, ownerLogin.token);
  const bobLogin = await register(bobInvite.code, BOB);

  browser = await launchBrowser({
    headless: process.env.SIOW_HEADED ? false : true,
    extraArgs: ["--auto-select-desktop-capture-source=Entire screen"],
  });

  async function makePage(label, login) {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "en-US" });
    const seed = {
      language: "en",
      audio: { inputId: "", outputId: "" },
      session: {
        baseUrl: BASE,
        token: login.token,
        user: login.user,
        serverName: SERVER_NAME,
        mode: "client",
      },
      mediaQuality: INVALID_SEED,
    };
    await ctx.addInitScript((seedData) => {
      if (!localStorage.getItem("siow.settings.v1")) {
        localStorage.setItem("siow.settings.v1", JSON.stringify(seedData.settings));
      }
      // Client Edition resolves its server endpoint from hidden storage (the
      // desktop runtime injects it); Host Edition ignores this key.
      localStorage.setItem("siow.internal.endpoint.v1", seedData.base);
      const Orig = window.RTCPeerConnection;
      window.__pcs = [];
      function Wrapped(...args) {
        const pc = new Orig(...args);
        window.__pcs.push(pc);
        return pc;
      }
      Wrapped.prototype = Orig.prototype;
      window.RTCPeerConnection = Wrapped;
    }, { settings: seed, base: BASE });
    const page = await newLoggedPage(ctx, label, logs);
    await page.goto(web.url, { waitUntil: "domcontentloaded" });
    await page.locator(".app-shell").waitFor({ timeout: 25000 });
    await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
    await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
    return page;
  }

  pageA = await makePage("A", aliceLogin);
  pageB = await makePage("B", bobLogin);

  // =========================================================== 1. settings
  await step("Settings: invalid persisted values fall back to defaults; Voice & Video controls + clamping persist locally", async () => {
    await openSettings(pageA, 1);
    const modal = pageA.locator(".modal");
    const modalText = (await modal.innerText()).replace(/\s+/g, " ");
    assert(modalText.includes("Voice & Video"), "Voice & Video section title visible");
    assert(modalText.includes("Voice quality") && modalText.includes("Screen share quality"), "voice and screen quality blocks visible");
    assert(!/quality\.[a-zA-Z]/.test(modalText), "no raw quality.* i18n keys in modal");

    // Invalid seeded values were sanitised to defaults (720p / 30 FPS / Balanced / voice Balanced).
    assert(await isChecked(pageA, "resolution", "720p"), "invalid resolution falls back to 720p");
    assert(await isChecked(pageA, "fps", "30"), "invalid fps falls back to 30");
    assert(await isChecked(pageA, "preset", "balanced"), "invalid preset falls back to Balanced");
    assert(await isChecked(pageA, "voice", "balanced"), "invalid voice profile falls back to Balanced");
    assertEqual(await pageA.locator('[data-quality-group="custom-bitrate"]').count(), 0, "custom bitrate hidden unless preset is Custom");
    const active0 = await activeText(pageA);
    assert(active0.includes("Not in a voice call"), `active voice should be idle: ${active0}`);
    assert(active0.includes("Not sharing"), `active screen should be idle: ${active0}`);
    assert((await modal.innerText()).includes("Opus · 48 kbps · Mono · FEC"), "balanced profile summary shown");
    const hint0 = await voiceHint(pageA);
    assert(hint0.includes("next time you join voice"), `not-in-call hint should say next connection: ${hint0}`);

    // Change every option; custom bitrate input appears with default 3000.
    await pick(pageA, "resolution", "1080p");
    await pick(pageA, "fps", "60");
    await pick(pageA, "preset", "custom");
    await pick(pageA, "voice", "high");
    const customInput = pageA.locator('[data-quality-group="custom-bitrate"]');
    await customInput.waitFor({ timeout: 5000 });
    assertEqual(await customInput.inputValue(), "3000", "custom bitrate defaults to 3000 kbps");

    // Clamp above max then below min, then commit a valid custom value.
    await customInput.fill("999999");
    await waitFor(async () => (await customInput.inputValue()) === "12000", "custom bitrate clamps to 12000", 4000, 60);
    assertEqual((await persisted(pageA)).mediaQuality.screenShare.customBitrateKbps, 12000, "clamped max persisted");
    await customInput.fill("50");
    await waitFor(async () => (await customInput.inputValue()) === "300", "custom bitrate clamps to 300", 4000, 60);
    assertEqual((await persisted(pageA)).mediaQuality.screenShare.customBitrateKbps, 300, "clamped min persisted");
    await customInput.fill("2500");
    await customInput.press("Tab");
    await waitFor(async () => (await persisted(pageA)).mediaQuality.screenShare.customBitrateKbps === 2500, "valid custom bitrate persisted", 4000, 60);

    const saved = (await persisted(pageA)).mediaQuality;
    deepStrictEqual(
      saved,
      { voice: "high", screenShare: { resolution: "1080p", fps: 60, preset: "custom", customBitrateKbps: 2500 } },
      "persisted mediaQuality structure exact"
    );
    deepStrictEqual(Object.keys(saved.screenShare), ["resolution", "fps", "preset", "customBitrateKbps"], "screenShare keys stable");
    deepStrictEqual(Object.keys(saved), ["screenShare", "voice"], "mediaQuality keys stable");
    assert((await modal.innerText()).includes("Opus · 96 kbps · Stereo · FEC"), "high profile summary updates");
    assert((await voiceHint(pageA)).includes("next time you join voice"), "still not in call -> next connection");
    await shot(pageA, "settings-voice-video-en");

    // Persian / RTL parity: all new labels come from the fa dictionary and controls survive a live language switch.
    await pageA.locator(".settings-tabs [role=tab]").first().click();
    await pageA.locator(".modal .lang-card").first().click();
    await pageA.waitForFunction(() => document.documentElement.lang === "fa" && document.documentElement.dir === "rtl");
    assertEqual(await pageA.locator(".settings-tabs [role=tab]").nth(1).innerText().then((t) => /[\u0600-\u06FF]/.test(t)), true, "voice tab label localised to Persian");
    assertEqual(await pageA.locator(".settings-tabs [role=tab]").nth(1).innerText().then((t) => t.includes("settings.")), false, "no raw tab key in Persian");
    await pageA.locator(".settings-tabs [role=tab]").nth(1).click();
    const faText = (await pageA.locator(".modal").innerText()).replace(/\s+/g, " ");
    assert(faText.includes("صدا و تصویر"), "Persian Voice & Video heading");
    assert(faText.includes("کیفیت صدا") && faText.includes("کیفیت اشتراک صفحه"), "Persian voice/screen blocks");
    assert(!/quality\.[a-zA-Z]/.test(faText), "no raw quality.* keys in Persian");
    assert(await isChecked(pageA, "resolution", "1080p"), "selection survives fa switch (resolution)");
    assert(await isChecked(pageA, "fps", "60"), "selection survives fa switch (fps)");
    assert(await isChecked(pageA, "preset", "custom"), "selection survives fa switch (preset)");
    assert(await isChecked(pageA, "voice", "high"), "selection survives fa switch (voice)");
    assert(await pageA.locator(".settings-tabs").evaluate((el) => getComputedStyle(el).direction === "rtl" || document.dir === "rtl"), "RTL active");
    await shot(pageA, "settings-voice-video-fa");
    // Back to English.
    await pageA.locator(".settings-tabs [role=tab]").first().click();
    await pageA.locator(".modal .lang-card", { hasText: "English" }).click();
    await pageA.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
    await pageA.locator(".settings-tabs [role=tab]").nth(1).click();

    // Return to defaults (voice Balanced, 720p/30/Balanced) and reload to verify persistence.
    await pick(pageA, "resolution", "720p");
    await pick(pageA, "fps", "30");
    await pick(pageA, "preset", "balanced");
    await pick(pageA, "voice", "balanced");
    const beforeReload = (await persisted(pageA)).mediaQuality;
    deepStrictEqual(
      beforeReload,
      { voice: "balanced", screenShare: { resolution: "720p", fps: 30, preset: "balanced", customBitrateKbps: 2500 } },
      "final pre-reload mediaQuality"
    );
    await closeSettings(pageA);

    await pageA.reload({ waitUntil: "domcontentloaded" });
    await pageA.locator(".app-shell").waitFor({ timeout: 20000 });
    await pageA.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
    await openSettings(pageA, 1);
    assert(await isChecked(pageA, "resolution", "720p"), "resolution persisted across reload");
    assert(await isChecked(pageA, "fps", "30"), "fps persisted across reload");
    assert(await isChecked(pageA, "preset", "balanced"), "preset persisted across reload");
    assert(await isChecked(pageA, "voice", "balanced"), "voice profile persisted across reload");
    deepStrictEqual((await persisted(pageA)).mediaQuality, beforeReload, "mediaQuality unchanged across reload");
    assert((await activeText(pageA)).includes("Not in a voice call"), "after reload still idle in voice");
    await closeSettings(pageA);

    await pageB.waitForFunction(() => Boolean(document.querySelector("textarea.composer-input")));
    await openSettings(pageB, 1);
    assert((await activeText(pageB)).includes("Not in a voice call"), "Bob idle in voice");
    assert(await isChecked(pageB, "resolution", "720p"), "Bob's invalid seed falls back to 720p");
    assert(await isChecked(pageB, "fps", "30"), "Bob's invalid seed falls back to 30 FPS");
    assert(await isChecked(pageB, "preset", "balanced"), "Bob's invalid seed falls back to Balanced");
    assert(await isChecked(pageB, "voice", "balanced"), "Bob's invalid seed falls back to voice Balanced");
    await closeSettings(pageB);

    report.settings = { saved, beforeReload };
    return "defaults, clamping, fa/RTL, reload persistence";
  });

  // =========================================================== 2. voice quality
  await step("Voice: initial balanced Opus SDP + sender cap; live high/low renegotiation on both roles keeps the call and audio flowing", async () => {
    await openVoiceChannel(pageA);
    await joinVoice(pageA);
    await pageA.locator(".voice-member-tile", { hasText: "Alice" }).waitFor({ timeout: 10000 });
    await openVoiceChannel(pageB);
    await pageB.locator(".voice-member-tile", { hasText: "Alice" }).waitFor({ timeout: 8000 });
    await joinVoice(pageB);
    await pageB.locator(".voice-member-tile", { hasText: "Bob" }).waitFor({ timeout: 8000 });
    await pageA.locator(".voice-member-tile", { hasText: "Bob" }).waitFor({ timeout: 8000 });
    await waitPeerConnected(pageA, "Bob");
    await waitPeerConnected(pageB, "Alice");

    // Real audio flows before any profile change.
    await waitFor(async () => {
      const [a, b] = [await rtcSummary(pageA), await rtcSummary(pageB)];
      return a.inAudioPackets > 20 && b.inAudioPackets > 20 && a.inAudioEnergy > 0 && b.inAudioEnergy > 0;
    }, "bidirectional audio RTP before quality changes", 15000, 250);

    const a0 = await peerInfo(pageA);
    const b0 = await peerInfo(pageB);
    assertEqual(a0.openPcs, 1, "Alice one peer connection");
    assertEqual(b0.openPcs, 1, "Bob one peer connection");
    assert(a0.localDescriptionType === "offer" || a0.localDescriptionType === "answer", "Alice has local description");
    assertEqual(a0.localOpus.maxaveragebitrate, "48000", "Alice balanced SDP maxaveragebitrate=48000");
    assertEqual(a0.localOpus.stereo, "0", "Alice balanced SDP stereo=0");
    assertEqual(a0.localOpus.usedtx, "0", "Alice balanced SDP usedtx=0");
    assertEqual(a0.localOpus.useinbandfec, "1", "Alice balanced SDP useinbandfec=1");
    assertEqual(a0.mic.maxBitrate, 48000, "Alice balanced sender maxBitrate=48000");
    assertEqual(b0.localOpus.maxaveragebitrate, "48000", "Bob balanced SDP maxaveragebitrate=48000");
    assertEqual(b0.mic.maxBitrate, 48000, "Bob balanced sender maxBitrate=48000");
    report.voice = { initial: { alice: a0, bob: b0 }, switches: [] };

    // Settings shows applied live state while in call.
    await openSettings(pageA, 1);
    await waitActiveVoice(pageA, "Opus · 48 kbps · Mono · FEC", "Applied to your current call.");
    assert((await voiceHint(pageA)).includes("Applied to your current call."), "in-call hint says live applied");

    // --- Alice -> High (exercises one role).
    await pick(pageA, "voice", "high");
    await waitActiveVoice(pageA, "Opus · 96 kbps · Stereo · FEC", "Applied to your current call.");
    const aHigh = await waitPeer(
      pageA,
      (i) =>
        i.localOpus.maxaveragebitrate === "96000" &&
        i.localOpus.stereo === "1" &&
        i.localOpus["sprop-stereo"] === "1" &&
        i.localOpus.usedtx === "0" &&
        i.localOpus.useinbandfec === "1" &&
        i.mic.maxBitrate === 96000 &&
        i.signalingState === "stable",
      "Alice high profile SDP + sender cap"
    );
    assertEqual(aHigh.totalPcs, 1, "Alice high: no new peer connection (same call)");
    assertEqual(aHigh.connectionState, "connected", "Alice high: peer connection stays connected");
    assert(aHigh.opusFmtpCount >= 1, `Alice high: Opus fmtp lines present (${aHigh.opusFmtpCount})`);
    assertAllOpus(aHigh, { maxaveragebitrate: "96000", stereo: "1", "sprop-stereo": "1", usedtx: "0", useinbandfec: "1" }, "Alice high");
    const bAfterAHigh = await peerInfo(pageB);
    assertEqual(bAfterAHigh.totalPcs, 1, "Bob: no new peer connection after Alice changed profile");
    assertEqual(bAfterAHigh.connectionState, "connected", "Bob stays connected after Alice profile change");
    assertEqual(bAfterAHigh.mic.maxBitrate, 48000, "Bob's own sender keeps his balanced cap");
    report.voice.switches.push({ by: "Alice", role: a0.localDescriptionType, to: "high", localOpus: aHigh.localOpus, mic: aHigh.mic, bobStillOnePc: bAfterAHigh.totalPcs === 1 });
    const flowHigh = await expectAudioFlowing("after Alice -> high");
    report.voice.afterHigh = { inA: flowHigh.after.A.inAudioPackets, inB: flowHigh.after.B.inAudioPackets };
    await closeSettings(pageA);

    // --- Bob -> Low (exercises the other role: answerer if Alice is offerer).
    await openSettings(pageB, 1);
    await waitActiveVoice(pageB, "Opus · 48 kbps · Mono · FEC", "Applied to your current call.");
    await pick(pageB, "voice", "low");
    await waitActiveVoice(pageB, "Opus · 24 kbps · Mono · FEC · DTX", "Applied to your current call.");
    const bLow = await waitPeer(
      pageB,
      (i) =>
        i.localOpus.maxaveragebitrate === "24000" &&
        i.localOpus.stereo === "0" &&
        i.localOpus.usedtx === "1" &&
        i.localOpus.useinbandfec === "1" &&
        i.mic.maxBitrate === 24000 &&
        i.signalingState === "stable",
      "Bob low profile SDP + sender cap"
    );
    assertEqual(bLow.totalPcs, 1, "Bob low: no new peer connection");
    assertEqual(bLow.connectionState, "connected", "Bob low: connection stays connected");
    assertEqual((await peerInfo(pageA)).totalPcs, 1, "Alice: no new peer connection after Bob changed profile");
    report.voice.switches.push({ by: "Bob", role: b0.localDescriptionType, to: "low", localOpus: bLow.localOpus, mic: bLow.mic, aliceStillOnePc: (await peerInfo(pageA)).totalPcs === 1 });
    await expectAudioFlowing("after Bob -> low");
    await closeSettings(pageB);

    // --- Bob back to Balanced, then Alice -> Low and back to Balanced.
    await openSettings(pageB, 1);
    await pick(pageB, "voice", "balanced");
    await waitActiveVoice(pageB, "Opus · 48 kbps · Mono · FEC", "Applied to your current call.");
    const bBal = await waitPeer(
      pageB,
      (i) => i.localOpus.maxaveragebitrate === "48000" && i.localOpus.usedtx === "0" && i.localOpus.stereo === "0" && i.mic.maxBitrate === 48000 && i.signalingState === "stable",
      "Bob balanced profile restored"
    );
    report.voice.switches.push({ by: "Bob", to: "balanced", localOpus: bBal.localOpus, mic: bBal.mic });
    await closeSettings(pageB);

    await openSettings(pageA, 1);
    await pick(pageA, "voice", "low");
    await waitActiveVoice(pageA, "Opus · 24 kbps · Mono · FEC · DTX", "Applied to your current call.");
    const aLow = await waitPeer(
      pageA,
      (i) => i.localOpus.maxaveragebitrate === "24000" && i.localOpus.usedtx === "1" && i.localOpus.stereo === "0" && i.mic.maxBitrate === 24000 && i.signalingState === "stable",
      "Alice low profile SDP + sender cap"
    );
    report.voice.switches.push({ by: "Alice", to: "low", localOpus: aLow.localOpus, mic: aLow.mic });
    await expectAudioFlowing("after Alice -> low");

    await pick(pageA, "voice", "balanced");
    await waitActiveVoice(pageA, "Opus · 48 kbps · Mono · FEC", "Applied to your current call.");
    const aBal = await waitPeer(
      pageA,
      (i) => i.localOpus.maxaveragebitrate === "48000" && i.localOpus.usedtx === "0" && i.localOpus.stereo === "0" && i.mic.maxBitrate === 48000 && i.signalingState === "stable",
      "Alice balanced profile restored"
    );
    report.voice.switches.push({ by: "Alice", to: "balanced", localOpus: aBal.localOpus, mic: aBal.mic });
    report.voice.restored = { alice: aBal, bob: await peerInfo(pageB) };
    await expectAudioFlowing("after restoring both to balanced");
    await closeSettings(pageA);

    await assertInCall("after voice quality switches");
    return `initial ${a0.localDescriptionType}/${b0.localDescriptionType}; live switches: high, low, balanced`;
  });

  // =========================================================== 3. screen share
  await step("Screen share: 480p/15/low applied to outgoing video; pill shows actuals; remote viewer only receives stream", async () => {
    // Select 480p / 15 FPS / Low before sharing.
    await openSettings(pageA, 1);
    await pick(pageA, "resolution", "480p");
    await pick(pageA, "fps", "15");
    await pick(pageA, "preset", "low");
    const saved = (await persisted(pageA)).mediaQuality;
    deepStrictEqual(saved.screenShare, { resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 2500 }, "screen settings persisted");
    await closeSettings(pageA);

    await pageA.locator('[data-testid="voice-bar-share"]').click();
    await pageA.locator(".stream-dock").waitFor({ timeout: 12000 });
    await pageB.locator(".stream-dock").waitFor({ timeout: 12000 });
    assert(((await pageA.locator(".stream-dock").innerText()) ?? "").includes("You are sharing your screen"), "Alice local dock title");
    assert(((await pageB.locator(".stream-dock").innerText()) ?? "").includes("Alice is sharing their screen"), "Bob remote dock title");
    await pageA.locator(".quality-pill").waitFor({ timeout: 12000 });
    const pill = await waitPill(pageA, "480p · 15 FPS", 12000);
    assertEqual(pill, "480p · 15 FPS", "Alice pill shows actual applied capture");

    const info = await waitPeer(
      pageA,
      (i) =>
        i.video?.maxBitrate === 800000 &&
        i.video?.maxFramerate === 15 &&
        i.video?.priority === "low" &&
        i.videoTrack?.width != null &&
        i.videoTrack?.width > 0,
      "Alice 480p/15/low sender params"
    );
    const eff = effectiveVideo(info);
    assert(eff.height <= 482 && eff.width <= 858, `effective outgoing size capped at 480p: ${JSON.stringify(eff)}`);
    assert(info.videoTrack.frameRate <= 15.6 || eff.height <= 482, "capture/track capped");
    const bobVideo = await waitRemoteVideo(pageB, 200, 25000);
    await waitFor(async () => (await rtcSummary(pageB)).inVideoFrames > 8, "Bob decodes frames from 480p share", 15000, 250);
    const bobStats = await rtcSummary(pageB);
    assert(bobStats.inVideoMaxWidth > 0 && bobStats.inVideoMaxWidth <= 860, `Bob received frames ≤ 860px wide: ${bobStats.inVideoMaxWidth}`);
    assert(bobStats.inVideoMaxHeight > 0 && bobStats.inVideoMaxHeight <= 484, `Bob received frames ≤ 484px high: ${bobStats.inVideoMaxHeight}`);
    // Remote viewer gets no sharer controls/notice.
    assertEqual(await pageB.locator(".quality-pill").count(), 0, "remote viewer has no quality pill");
    assertEqual(await pageB.locator(".stream-notice").count(), 0, "remote viewer has no quality notice");
    // Single-sharer rule holds.
    const bobShare = pageB.locator('[data-testid="voice-bar-share"]');
    assert(await bobShare.isDisabled(), "Bob share button stays disabled while Alice shares");
    assertEqual(await bobShare.getAttribute("title"), "Someone else is already sharing their screen.", "single-sharer title");

    // Settings active info while sharing.
    await openSettings(pageA, 1);
    const active = await activeText(pageA);
    assert(active.includes("Active share: 480p · 15 FPS · 800 kbps"), `Settings active share info: ${active}`);
    assert(active.includes("Opus · 48 kbps · Mono · FEC"), `Settings active voice info: ${active}`);
    assert((await voiceHint(pageA)).includes("Applied to your current call."), "voice hint live while sharing");
    await shot(pageA, "settings-active-share-480p");
    await closeSettings(pageA);

    report.screen = {
      initial: {
        pill,
        info,
        effective: eff,
        bobVideo,
        bobStats: { inVideoMaxWidth: bobStats.inVideoMaxWidth, inVideoMaxHeight: bobStats.inVideoMaxHeight, inVideoFrames: bobStats.inVideoFrames, inVideoFps: bobStats.inVideoFps },
        aliceStats: { outVideoMaxWidth: (await rtcSummary(pageA)).outVideoMaxWidth, outVideoMaxHeight: (await rtcSummary(pageA)).outVideoMaxHeight, outVideoFps: (await rtcSummary(pageA)).outVideoFps },
      },
      changes: [],
    };
    await shot(pageA, "alice-share-480p-dock");
    return `pill=${pill}; track=${info.videoTrack.width}x${info.videoTrack.height}@${info.videoTrack.frameRate}; scale=${eff.scale}; effective=${eff.width}x${eff.height}; bobFrames=${bobStats.inVideoFrames}@${bobStats.inVideoMaxWidth}x${bobStats.inVideoMaxHeight}`;
  });

  await step("Screen share: in-share popover live changes (720p, 30 FPS, balanced, custom 1500 kbps) apply without leaving the call", async () => {
    const pcsBeforeA = (await peerInfo(pageA)).totalPcs;
    const pcsBeforeB = (await peerInfo(pageB)).totalPcs;

    // Open the popover from the quality pill in the dock.
    await pageA.locator(".quality-pill").click();
    await pageA.locator(".quality-pop").waitFor({ timeout: 5000 });
    const popText = (await pageA.locator(".quality-pop").innerText()).replace(/\s+/g, " ");
    assert(popText.includes("Screen share quality") && popText.includes("Changes apply without leaving the share."), "popover content visible");
    assert(await pageA.locator(".stream-dock").isVisible(), "share dock still active behind popover");
    await shot(pageA, "alice-share-quality-popover");

    // 720p (raise requires a capture restart: automatic or retry via user gesture).
    await pick(pageA, "resolution", "720p", ".quality-pop");
    const r720 = await waitScreenLive(pageA, "720p · 15 FPS", "live capture raise to 720p");
    assertEqual(r720.pill, "720p · 15 FPS", "pill shows 720p actual after raise");
    assert(await pageA.locator(".quality-pop").isVisible(), "popover stays open after changing resolution");
    const info720 = await waitPeer(
      pageA,
      (i) =>
        i.video?.maxBitrate === 800000 &&
        i.video?.maxFramerate === 15 &&
        i.video?.priority === "low" &&
        i.videoTrack?.height === 720,
      "Alice 720p/15 sender params after restart"
    );
    assertEqual(info720.totalPcs, pcsBeforeA, "Alice: capture restart did not recreate the peer connection");
    assertEqual((await peerInfo(pageB)).totalPcs, pcsBeforeB, "Bob: no new peer connection during Alice capture restart");
    await assertInCall("after raising capture to 720p");
    let bobAfter720 = await rtcSummary(pageB);
    const wait720Start = Date.now();
    // WebRTC's quality scaler ramps the decoded resolution up in stages, which
    // can take ~15 s under a Low (800 kbps) profile with a busy desktop; allow
    // margin so the check is not timing-dependent.
    while (bobAfter720.inVideoMaxHeight < 700 && Date.now() - wait720Start < 30000) {
      await sleep(250);
      bobAfter720 = await rtcSummary(pageB);
    }
    if (bobAfter720.inVideoMaxHeight < 700) {
      const aliceNow = await peerInfo(pageA);
      const bobNow = await peerInfo(pageB);
      throw new Error(
        `TIMEOUT after 30000ms: Bob decodes 720p frames after restart; bobStats=${JSON.stringify(bobAfter720)} ` +
          `aliceVideo=${JSON.stringify(aliceNow.video)} aliceTrack=${JSON.stringify(aliceNow.videoTrack)} bobPc=${JSON.stringify(bobNow)}`
      );
    }
    report.screen.changes.push({ change: "resolution 720p", result: r720, info: info720, bobIn: { width: bobAfter720.inVideoMaxWidth, height: bobAfter720.inVideoMaxHeight } });
    const flow720 = await expectAudioFlowing("after live raise to 720p");
    report.screen.changes[report.screen.changes.length - 1].audioAfter = { A: flow720.after.A.inAudioPackets, B: flow720.after.B.inAudioPackets };

    // 30 FPS (may raise in place or restart capture).
    await pick(pageA, "fps", "30", ".quality-pop");
    const r30 = await waitScreenLive(pageA, "720p · 30 FPS", "live frame-rate raise to 30 FPS");
    assertEqual(r30.pill, "720p · 30 FPS", "pill shows 30 FPS actual");
    const info30 = await waitPeer(
      pageA,
      (i) => i.video?.maxFramerate === 30 && i.video?.maxBitrate === 800000 && i.videoTrack?.height === 720,
      "Alice 30 FPS sender params"
    );
    report.screen.changes.push({ change: "fps 30", result: r30, info: info30 });

    // Balanced preset -> 2500 kbps, high priority, degradation preference applied or gracefully dropped.
    await pick(pageA, "preset", "balanced", ".quality-pop");
    const infoBal = await waitPeer(
      pageA,
      (i) => i.video?.maxBitrate === 2500000 && i.video?.maxFramerate === 30 && i.video?.priority === "high",
      "Alice balanced preset 2.5 Mbps sender params"
    );
    report.screen.changes.push({ change: "preset balanced", info: infoBal });

    // Custom bitrate 1500 kbps while preset is Custom.
    await pick(pageA, "preset", "custom", ".quality-pop");
    const customInput = pageA.locator('.quality-pop [data-quality-group="custom-bitrate"]');
    await customInput.waitFor({ timeout: 4000 });
    assertEqual(await customInput.inputValue(), "2500", "popover custom input shows persisted 2500");
    await customInput.fill("1500");
    await customInput.press("Tab");
    const infoCustom = await waitPeer(
      pageA,
      (i) => i.video?.maxBitrate === 1500000 && i.video?.maxFramerate === 30 && i.video?.priority === "high",
      "Alice custom 1500 kbps sender params"
    );
    const savedCustom = (await persisted(pageA)).mediaQuality;
    deepStrictEqual(savedCustom.screenShare, { resolution: "720p", fps: 30, preset: "custom", customBitrateKbps: 1500 }, "custom bitrate persisted live");
    assertEqual(await pillText(pageA), "720p · 30 FPS", "pill still shows actual capture after bitrate-only change");
    assertEqual(infoCustom.totalPcs, pcsBeforeA, "bitrate-only change keeps the same peer connection");
    report.screen.changes.push({ change: "preset custom 1500 kbps", info: infoCustom, persisted: savedCustom.screenShare });

    // Remote viewer still seeing live video, no pill/notice, still single sharer.
    await waitFor(async () => (await rtcSummary(pageB)).inVideoFrames > 0, "Bob video frames during live changes", 8000, 200);
    assertEqual(await pageB.locator(".quality-pill").count(), 0, "remote viewer still has no pill");
    assert(await pageB.locator('[data-testid="voice-bar-share"]').isDisabled(), "single-sharer lock persists");
    await assertInCall("after live quality changes");
    await shot(pageA, "alice-share-popover-after-changes");

    // Active panel in Settings reflects the live custom share (720p · 30 FPS · 1500 kbps).
    await pageA.locator(".quality-pop .quality-pop-head .icon-btn").click();
    await pageA.locator(".quality-pop").waitFor({ state: "detached", timeout: 4000 });
    await openSettings(pageA, 1);
    const active = await activeText(pageA);
    assert(active.includes("Active share: 720p · 30 FPS · 1500 kbps"), `Settings active info after live changes: ${active}`);
    await closeSettings(pageA);
    return `720p restart retries=${r720.retries}; notices=${JSON.stringify(r720.notices)}; 30fps retries=${r30.retries}; custom=${savedCustom.screenShare.customBitrateKbps}kbps`;
  });

  await step("Screen share: live lowering to 480p/15/low works in place; stop/share-lock swap; Bob's own defaults apply", async () => {
    const pcsA = (await peerInfo(pageA)).totalPcs;
    const pcsB = (await peerInfo(pageB)).totalPcs;
    // Let any earlier success notice auto-hide so a null check below reflects only this step.
    await waitFor(async () => (await noticeText(pageA)) === null, "previous success notice auto-hid", 6000, 150);
    await pageA.locator(".quality-pill").click();
    await pageA.locator(".quality-pop").waitFor({ timeout: 5000 });
    await pick(pageA, "resolution", "480p", ".quality-pop");
    await pick(pageA, "fps", "15", ".quality-pop");
    await pick(pageA, "preset", "low", ".quality-pop");
    const lowered = await waitScreenLive(pageA, "480p · 15 FPS", "live lowering to 480p/15");
    assertEqual(lowered.pill, "480p · 15 FPS", "pill shows lowered actual quality");
    const infoLow = await waitPeer(
      pageA,
      (i) =>
        i.video?.maxBitrate === 800000 &&
        i.video?.maxFramerate === 15 &&
        i.video?.priority === "low" &&
        i.videoTrack?.height != null &&
        effectiveVideo(i).height <= 482 &&
        effectiveVideo(i).width <= 858,
      "Alice lowered 480p/15/low sender params + effective size"
    );
    const effLow = effectiveVideo(infoLow);
    assertEqual(infoLow.totalPcs, pcsA, "lowering keeps same peer connection");
    assertEqual((await peerInfo(pageB)).totalPcs, pcsB, "Bob still same peer connection");
    assertEqual(lowered.retries, 0, "lowering does not require capture restart");
    assertEqual(await noticeText(pageA), null, "no restart notice for in-place lowering");
    await waitFor(async () => {
      const s = await rtcSummary(pageB);
      return s.inVideoFrames > 0 && s.inVideoMaxWidth > 0 && s.inVideoMaxWidth <= 860 && s.inVideoMaxHeight <= 484;
    }, "Bob decodes lowered 480p frames", 15000, 250);
    await assertInCall("after lowering screen quality");
    await expectAudioFlowing("after lowering screen quality");
    const savedAfter = (await persisted(pageA)).mediaQuality;
    deepStrictEqual(savedAfter.screenShare, { resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 1500 }, "lowered screen settings persisted");
    report.screen.lowering = { result: lowered, info: infoLow, effective: effLow, persisted: savedAfter.screenShare, bob: await rtcSummary(pageB) };
    await shot(pageA, "alice-share-480p-lowered");

    // Close popover and stop Alice's share.
    await pageA.locator(".quality-pop .quality-pop-head .icon-btn").click();
    await pageA.locator(".quality-pop").waitFor({ state: "detached", timeout: 4000 });
    await pageA.locator(".stream-dock-actions .btn-danger").click();
    await waitNoStream(pageA);
    await waitNoStream(pageB);
    await waitFor(async () => !(await pageB.locator('[data-testid="voice-bar-share"]').isDisabled()), "Bob share button re-enabled after Alice stops", 8000);
    // Bob's own settings stay independent (still his defaults, untouched by Alice's changes).
    await openSettings(pageB, 1);
    assert(await isChecked(pageB, "resolution", "720p"), "Bob settings still 720p");
    assert(await isChecked(pageB, "fps", "30"), "Bob settings still 30 FPS");
    assert(await isChecked(pageB, "preset", "balanced"), "Bob settings still Balanced");
    assert(await isChecked(pageB, "voice", "balanced"), "Bob settings still voice Balanced");
    await closeSettings(pageB);

    // Bob shares with his untouched defaults (720p/30/balanced) - proves the lock swaps and settings are per user.
    await pageB.locator('[data-testid="voice-bar-share"]').click();
    await pageB.locator(".stream-dock").waitFor({ timeout: 12000 });
    await pageA.locator(".stream-dock").waitFor({ timeout: 12000 });
    const bobPill = await waitPill(pageB, "720p · 30 FPS", 12000);
    assertEqual(bobPill, "720p · 30 FPS", "Bob's default 720p/30 pill");
    const bobOwn = await waitPeer(
      pageB,
      (i) => i.video?.maxBitrate === 2500000 && i.video?.maxFramerate === 30 && i.video?.priority === "high" && i.videoTrack?.height === 720,
      "Bob default sender params (2.5 Mbps, 30 FPS, high)"
    );
    await waitRemoteVideo(pageA, 300, 25000);
    assertEqual(await pageA.locator(".quality-pill").count(), 0, "Alice (remote viewer now) has no pill");
    assert(await pageA.locator('[data-testid="voice-bar-share"]').isDisabled(), "Alice's share button disabled while Bob shares");
    report.screen.bobShare = { pill: bobPill, info: bobOwn };
    await shot(pageB, "bob-share-default-dock");
    await pageB.locator(".stream-dock-actions .btn-danger").click();
    await waitNoStream(pageB);
    await waitNoStream(pageA);
    await waitFor(async () => !(await pageA.locator('[data-testid="voice-bar-share"]').isDisabled()), "Alice share button re-enabled", 8000);
    return `lowered=${lowered.pill}; bobDefault=${bobPill}`;
  });

  // =========================================================== 4. logs
  await step("No page errors and no voice-engine warnings during quality operations", async () => {
    const pageErrors = logs.filter((l) => /PAGEERROR/.test(l));
    assertEqual(pageErrors.length, 0, `page errors: ${pageErrors.join(" | ")}`);
    const engineWarnings = logs.filter((l) =>
      /\[voice\]|Opus profile SDP was rejected|munged remote SDP was rejected|could not apply sender parameters|could not update screen quality|Signaling task failed|signaling task failed/i.test(l)
    );
    assertEqual(engineWarnings.length, 0, `voice engine warnings: ${engineWarnings.join(" | ")}`);
    const consoleErrors = logs.filter((l) => /console\.error/.test(l));
    report.consoleErrors = consoleErrors;
    return `${logs.length} log lines, 0 page errors, 0 engine warnings`;
  });

  console.log(`\nALL QUALITY E2E STEPS PASSED (${results.length}/${results.length})`);
} catch (e) {
  failure = e;
  console.log("\nQUALITY E2E FAILED");
} finally {
  saveReport(!failure, failure);
  try {
    fs.writeFileSync(path.join(ART, "quality-e2e-console.log"), logs.join("\n"));
  } catch {
    // ignore
  }
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  try {
    if (web) await web.close();
  } catch {
    // ignore
  }
  try {
    if (server) await server.stop();
  } catch {
    // ignore
  }
}
if (failure) process.exit(1);
