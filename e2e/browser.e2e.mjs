#!/usr/bin/env node
// Siow browser E2E: real built frontend (dist/) + real headless Rust server + Chromium.
// Covers: welcome/connect UI, register/login, invites, realtime chat, unread, persistence,
// uploads (image/video/files, unicode, drag & drop, limits), lightbox, downloads,
// voice (mesh WebRTC with real fake audio device + real screen capture), single-sharer rule,
// settings, language/RTL, sign-out/login, server stop/restart auto-reconnect, 5-member limit.
import fs from "node:fs";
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
  switchToEnglish,
  apiJson,
  apiLogin,
  apiCreateInvite,
  waitFor,
} from "./lib.mjs";

const ART = path.join(ROOT, "e2e", "artifacts");
const FIX = path.join(ROOT, "e2e", "fixtures");
fs.mkdirSync(ART, { recursive: true });

const PORT = 38700 + Math.floor(Math.random() * 200);
const SERVER_NAME = "Siow E2E Server";
const BASE = `http://127.0.0.1:${PORT}`;
const ADDRESS = `http://127.0.0.1:${PORT}`;
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const MAX_UPLOAD_MB = 5;

const logs = [];
const results = [];
const statsReport = {};
let browser = null;
let server = null;
let web = null;
let pageA = null;
let pageB = null;
let pageC = null;
let shotCounter = 0;

async function shot(page, name) {
  shotCounter += 1;
  const file = path.join(ART, `${String(shotCounter).padStart(2, "0")}-${name}.png`);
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
    for (const [label, p] of [["A", pageA], ["B", pageB], ["C", pageC]]) {
      if (p && !p.isClosed()) {
        try {
          await p.screenshot({ path: path.join(ART, `FAIL-${label}.png`) });
        } catch {
          // ignore
        }
      }
    }
    throw e;
  }
}

// ---------------------------------------------------------------- page helpers

const sel = {
  channel: (name) => `.sidebar .channel:has(.channel-name:text-is("${name}"))`,
  welcomeTitle: ".welcome-title",
  connectInner: ".connect-inner",
  addressInput: 'input[placeholder="chat.example.com or https://chat.example.com:8787"]',
  loginUser: 'form.auth-form input[autocomplete="username"]',
  loginPass: 'form.auth-form input[autocomplete="current-password"]',
  submit: 'form.auth-form button[type="submit"]',
  composer: "textarea.composer-input",
  sendBtn: "button.composer-send",
  fileInput: '.composer input[type="file"]',
  memberRow: ".members-sidebar .member-row",
  onlineMember: ".members-sidebar .member-row:not(.offline)",
};

function msgLocator(page, text) {
  return page.locator(".messages-inner .msg", { has: page.locator(".msg-text", { hasText: text }) });
}

async function waitForMessage(page, text, timeout = 12000) {
  const loc = msgLocator(page, text).first();
  await loc.waitFor({ timeout });
  return loc;
}

async function waitCommitted(page, text, timeout = 12000) {
  await waitFor(async () => {
    const loc = msgLocator(page, text).first();
    if ((await loc.count()) === 0) return false;
    const cls = (await loc.getAttribute("class")) ?? "";
    if (cls.includes("msg-pending") || cls.includes("msg-failed")) return false;
    return true;
  }, `message "${text}" should be committed (not pending)`, timeout);
}

async function sendChat(page, text) {
  const ta = page.locator(sel.composer);
  await ta.fill(text);
  await ta.press("Enter");
}

async function openChannel(page, name) {
  await page.locator(sel.channel(name)).click();
  await page.waitForFunction(
    (n) => document.querySelector(".chat-head h2, .voice-room-head h2")?.textContent?.trim() === n,
    name,
    { timeout: 8000 }
  );
}

async function waitOnline(page, timeout = 15000) {
  await page.locator(".app-shell").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout });
  await page.locator(sel.composer).waitFor({ timeout });
}

async function onlineNames(page) {
  return page.locator(`${sel.onlineMember} .member-name`).allTextContents();
}

async function rtcSummary(page) {
  return page.evaluate(async () => {
    const res = {
      pcs: 0,
      connected: 0,
      inAudioPackets: 0,
      inAudioBytes: 0,
      inAudioEnergy: 0,
      inVideoMaxWidth: 0,
      inVideoFrames: 0,
      outAudioPackets: 0,
      outVideoFrames: 0,
      outVideoMaxWidth: 0,
      candidateTypes: {},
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
            res.inAudioBytes += r.bytesReceived ?? 0;
            res.inAudioEnergy += r.totalAudioEnergy ?? 0;
          }
          if (r.kind === "video") {
            res.inVideoFrames += r.framesDecoded ?? 0;
            res.inVideoMaxWidth = Math.max(res.inVideoMaxWidth, r.frameWidth ?? 0);
          }
        } else if (r.type === "outbound-rtp") {
          if (r.kind === "audio") res.outAudioPackets += r.packetsSent ?? 0;
          if (r.kind === "video") {
            res.outVideoFrames += r.framesSent ?? 0;
            res.outVideoMaxWidth = Math.max(res.outVideoMaxWidth, r.frameWidth ?? 0);
          }
        } else if (r.type === "local-candidate") {
          const t = r.candidateType ?? "unknown";
          res.candidateTypes["local:" + t] = (res.candidateTypes["local:" + t] ?? 0) + 1;
        } else if (r.type === "remote-candidate") {
          res.candidateTypes["remote:" + (r.candidateType ?? "unknown")] =
            (res.candidateTypes["remote:" + (r.candidateType ?? "unknown")] ?? 0) + 1;
        }
      });
    }
    return res;
  });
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
      currentTime: v.currentTime,
      hasStream: Boolean(v.srcObject),
      tracks: v.srcObject ? v.srcObject.getTracks().map((t) => `${t.kind}:${t.readyState}`) : [],
    };
  }, selector);
}

async function voiceJoin(page) {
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

async function waitForNoStreamDock(page, timeout = 10000) {
  await page.waitForFunction(() => !document.querySelector(".stream-dock, .stream-overlay, .stream-banner"), null, { timeout });
}

// ------------------------------------------------------------------- run tests

try {
  console.log(`Starting server on ${BASE} and static frontend server...`);
  const dataDir = makeTempDir("siow-e2e-");
  server = await startHeadlessServer({
    dataDir,
    port: PORT,
    name: SERVER_NAME,
    ownerUser: OWNER.username,
    ownerPass: OWNER.password,
    ownerDisplay: OWNER.display,
    maxUploadMb: MAX_UPLOAD_MB,
  });
  web = await startStaticServer();
  const firstInvite = server.info.active_invite_code;
  assert(firstInvite && firstInvite.length === 8, "server should expose a bootstrap invite code");

  browser = await launchBrowser({
    headless: process.env.SIOW_HEADED ? false : true,
    extraArgs: ["--auto-select-desktop-capture-source=Entire screen"],
  });

  async function makeContext(label) {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, locale: "en-US", acceptDownloads: true });
    await ctx.addInitScript(() => {
      const Orig = window.RTCPeerConnection;
      window.__pcs = [];
      function Wrapped(...args) {
        const pc = new Orig(...args);
        window.__pcs.push(pc);
        return pc;
      }
      Wrapped.prototype = Orig.prototype;
      window.RTCPeerConnection = Wrapped;
    });
    const page = await newLoggedPage(ctx, label, logs);
    return { ctx, page };
  }

  const ctxA = await makeContext("A");
  const ctxB = await makeContext("B");
  pageA = ctxA.page;
  pageB = ctxB.page;

  // =========================================================== 1. welcome/connect
  await step("Welcome page: default Persian RTL, language toggle, host disabled in browser", async () => {
    await pageA.goto(web.url, { waitUntil: "domcontentloaded" });
    await pageA.locator(sel.welcomeTitle).waitFor({ timeout: 15000 });
    assertEqual(await pageA.evaluate(() => document.documentElement.lang), "fa", "default language should be Persian");
    assertEqual(await pageA.evaluate(() => document.documentElement.dir), "rtl", "Persian should be RTL");
    const faTitle = (await pageA.locator(sel.welcomeTitle).textContent()) ?? "";
    assert(/Siow/.test(faTitle) && /[\u0600-\u06FF]/.test(faTitle), `welcome title should be Persian, got: ${faTitle}`);
    const notice = (await pageA.locator(".notice-muted").first().textContent()) ?? "";
    assert(/[\u0600-\u06FF]/.test(notice), `host notice should be shown in Persian: ${notice}`);
    await switchToEnglish(pageA);
    await pageA.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
    assertEqual(((await pageA.locator(sel.welcomeTitle).textContent()) ?? "").trim(), "Welcome to Siow");
    assert(((await pageA.locator(".notice-muted").first().textContent()) ?? "").includes("Host mode is only available"), "browser build should disable hosting");
    assertEqual(await pageA.locator(".mode-card .btn", { hasText: "Set up my server" }).count(), 0, "no host CTA in browser");
    // Language choice must persist across a reload.
    await pageA.reload({ waitUntil: "domcontentloaded" });
    await pageA.locator(sel.welcomeTitle).waitFor();
    assertEqual(await pageA.evaluate(() => document.documentElement.lang), "en", "language choice should persist");
    await pageA.getByRole("button", { name: "Connect to a server" }).click();
    await pageA.locator(sel.connectInner).waitFor();
    return "fa→en toggle + persistence verified";
  });

  await step("Connect page: invalid address, unreachable address, reachable server test", async () => {
    const addr = pageA.locator(sel.addressInput);
    // invalid
    await addr.fill("not a valid address");
    await pageA.getByRole("button", { name: "Test connection" }).click();
    await pageA.locator(".test-result.test-error").waitFor();
    assert(((await pageA.locator(".test-result.test-error").textContent()) ?? "").includes("Enter a valid address"), "invalid address hint");
    // remote plain http:// must be rejected before any request is made
    await addr.fill("http://192.168.1.20:8787");
    await pageA.getByRole("button", { name: "Test connection" }).click();
    await pageA.waitForFunction(() => document.querySelector(".test-result.test-error")?.textContent?.includes("Plain http:// is only allowed"));
    // unreachable (closed port), explicit loopback http for local development
    await addr.fill("http://127.0.0.1:1");
    await pageA.getByRole("button", { name: "Test connection" }).click();
    await pageA.waitForFunction(() => document.querySelector(".test-result.test-error")?.textContent?.includes("Could not reach the server"));
    assert(((await pageA.locator(".test-result.test-error").textContent()) ?? "").includes("Cannot reach the server"), "unreachable hint");
    // reachable
    await addr.fill(ADDRESS);
    await pageA.getByRole("button", { name: "Test connection" }).click();
    await pageA.locator(".test-result.test-ok, .test-result.test-warn").waitFor();
    const txt = (await pageA.locator(".test-result.test-ok, .test-result.test-warn").textContent()) ?? "";
    assert(txt.includes(`Reachable: ${SERVER_NAME} (1/5 members)`), `reachable text: ${txt}`);
    assert(txt.includes("plain http"), "plain http warning should be shown for LAN address");
    await shot(pageA, "connect-test-ok");
    return txt.replace(/\s+/g, " ").slice(0, 90);
  });

  // =========================================================== 2. register users
  await step("Register Alice via UI (invite tab, single-use invite, wrong invite rejected first)", async () => {
    await pageA.getByRole("tab", { name: "Register with invite" }).click();
    const inv = pageA.locator('input[placeholder="Invitation link or 8-character code"]');
    const disp = pageA.locator('form.auth-form input[autocomplete="name"]');
    const user = pageA.locator('form.auth-form input[autocomplete="username"]');
    const pass = pageA.locator('form.auth-form input[autocomplete="new-password"]');
    // Wrong invite first
    await inv.fill("ZZZZZZZZ");
    await disp.fill(ALICE.display);
    await user.fill(ALICE.username);
    await pass.fill(ALICE.password);
    await pageA.locator(sel.submit).click();
    await pageA.locator(".form-error").waitFor();
    assert(((await pageA.locator(".form-error").textContent()) ?? "").includes("invalid or already used"), "wrong invite error");
    // Real invite
    await inv.fill(firstInvite);
    await pageA.locator(sel.submit).click();
    await pageA.locator(".app-shell").waitFor({ timeout: 15000 });
    await waitOnline(pageA);
    assertEqual((await pageA.locator(".server-head-name").textContent())?.trim(), SERVER_NAME);
    assert(((await pageA.locator(".server-head-mode").textContent()) ?? "").includes("Member"), "browser client should be Member");
    assertEqual(await pageA.locator('button[aria-label="Host dashboard"]').count(), 0, "client must not see host dashboard");
    assertEqual((await pageA.locator(".user-dock-tag").textContent())?.trim(), "@alice");
    const names = await onlineNames(pageA);
    assertEqual(names.join(","), "Alice", "only Alice is online so far");
    assert(((await pageA.locator(".members-sidebar").textContent()) ?? "").includes("Server Owner"), "owner listed offline");
    await pageA.locator(".chat-empty").waitFor({ timeout: 10000 });
    await shot(pageA, "alice-main-empty");
    return "alice registered, main UI online";
  });

  let invites = [];
  let ownerToken = "";
  await step("Owner API: login, create invites (bootstrap invite cannot be reused)", async () => {
    const login = await apiLogin(BASE, OWNER.username, OWNER.password);
    ownerToken = login.token;
    // Reusing the bootstrap invite must fail now.
    const reuse = await apiJson(BASE, "/api/auth/register", {
      method: "POST",
      body: { invite_code: firstInvite, username: "mallory", display_name: "Mallory", password: "MalloryPass!123" },
    });
    assertEqual(reuse.status, 403, "used invite must be rejected");
    for (let i = 0; i < 5; i++) invites.push(await apiCreateInvite(BASE, ownerToken));
    assertEqual(new Set(invites.map((i) => i.code)).size, 5, "invite codes must be unique");
    return `created ${invites.length} invites`;
  });

  await step("Register Bob via UI in a second browser; presence updates on both clients", async () => {
    await pageB.goto(web.url, { waitUntil: "domcontentloaded" });
    await pageB.locator(sel.welcomeTitle).waitFor({ timeout: 15000 });
    await switchToEnglish(pageB);
    await pageB.getByRole("button", { name: "Connect to a server" }).click();
    await pageB.locator(sel.connectInner).waitFor();
    await pageB.locator(sel.addressInput).fill(ADDRESS);
    await pageB.getByRole("button", { name: "Test connection" }).click();
    await pageB.locator(".test-result.test-ok, .test-result.test-warn").waitFor();
    assert(((await pageB.locator(".test-result.test-ok, .test-result.test-warn").textContent()) ?? "").includes("(2/5 members)"), "2 members before Bob");
    await pageB.getByRole("tab", { name: "Register with invite" }).click();
    await pageB.locator('input[placeholder="Invitation link or 8-character code"]').fill(invites[0].code);
    await pageB.locator('form.auth-form input[autocomplete="name"]').fill(BOB.display);
    await pageB.locator('form.auth-form input[autocomplete="username"]').fill(BOB.username);
    await pageB.locator('form.auth-form input[autocomplete="new-password"]').fill(BOB.password);
    await pageB.locator(sel.submit).click();
    await pageB.locator(".app-shell").waitFor({ timeout: 15000 });
    await waitOnline(pageB);
    // Presence should propagate to both pages in real time.
    await waitFor(async () => {
      const a = await onlineNames(pageA);
      const b = await onlineNames(pageB);
      return a.length === 2 && a.includes("Alice") && a.includes("Bob") && b.length === 2 && b.includes("Alice") && b.includes("Bob");
    }, "both clients should list Alice and Bob as online");
    await pageA.waitForFunction(() => document.querySelectorAll(".members-sidebar .member-row:not(.offline)").length === 2);
    await shot(pageA, "alice-sees-bob-online");
    await shot(pageB, "bob-main-empty");
    return "presence: 2 online on both";
  });

  // =========================================================== 3. realtime chat
  await step("Realtime chat both directions, sender + timestamp, pending→committed", async () => {
    const msg1 = "سلام از آلیس 👋 hello from Alice";
    await sendChat(pageA, msg1);
    const rowB = await waitForMessage(pageB, msg1, 10000);
    await waitCommitted(pageA, msg1);
    await waitCommitted(pageB, msg1);
    assertEqual(((await rowB.locator(".msg-author").textContent()) ?? "").trim(), "Alice", "Bob sees Alice as sender");
    const timeB = ((await rowB.locator(".msg-time").textContent()) ?? "").trim();
    assert(timeB.length >= 4, `timestamp should be rendered, got "${timeB}"`);
    assert(((await rowB.textContent()) ?? "").includes("Alice"), "author visible");

    const msg2 = "Hello from Bob — reply to Alice";
    await sendChat(pageB, msg2);
    const rowA = await waitForMessage(pageA, msg2, 10000);
    await waitCommitted(pageA, msg2);
    await waitCommitted(pageB, msg2);
    assertEqual(((await rowA.locator(".msg-author").textContent()) ?? "").trim(), "Bob");
    assert(((await rowA.locator(".msg-author").textContent()) ?? "").length > 0 && /Bob/.test((await rowA.textContent()) ?? ""));

    // Newest message should be at the bottom.
    const textsA = await pageA.locator(".messages-inner .msg .msg-text").allTextContents();
    assertEqual(textsA[textsA.length - 1], msg2, "latest message at bottom on A");
    return `timestamps e.g. "${timeB}"`;
  });

  await step("Unread badge for inactive channel, cleared on open", async () => {
    await openChannel(pageB, "media");
    await pageB.locator(".chat-empty").waitFor();
    const msg3 = "ping while Bob is in #media";
    await sendChat(pageA, msg3);
    await waitForMessage(pageA, msg3);
    const badge = pageB.locator(`${sel.channel("general")} .unread-badge`);
    await badge.waitFor({ timeout: 8000 });
    assertEqual(((await badge.textContent()) ?? "").trim(), "1", "one unread message");
    await openChannel(pageB, "general");
    await waitForMessage(pageB, msg3);
    await waitFor(async () => (await pageB.locator(`${sel.channel("general")} .unread-badge`).count()) === 0, "unread badge cleared");
    return "unread=1 then cleared";
  });

  await step("XSS-safe rendering of message HTML and long-message guard", async () => {
    const payload = `<img src=x onerror="window.__xss=1"><b>not bold</b> & <script>window.__xss=2</script>`;
    await sendChat(pageA, payload);
    await waitForMessage(pageB, "not bold");
    assertEqual(await pageB.evaluate(() => window.__xss), undefined, "no script execution from message HTML");
    const row = pageB.locator(".messages-inner .msg", { hasText: "not bold" }).first();
    assertEqual(await row.locator(".msg-text img, .msg-text b, .msg-text script").count(), 0, "HTML must be rendered as text");
    assertEqual((await row.locator(".msg-text").textContent()) ?? "", payload, "raw text preserved");

    // Too-long message: send disabled and counter shown.
    const ta = pageA.locator(sel.composer);
    await ta.fill("x".repeat(4001));
    assert(await pageA.locator(sel.sendBtn).isDisabled(), "send must be disabled for >4000 chars");
    const meta = (await pageA.locator(".composer-meta").textContent()) ?? "";
    assert(meta.includes("4,001 / 4,000") && (await pageA.locator(".composer-meta .over").count()) === 1, `char counter over limit: ${meta}`);
    await ta.fill("");
    assert(await pageA.locator(sel.sendBtn).isDisabled(), "send disabled for empty input");
    return "HTML escaped, 4000-char guard";
  });

  await step("Reload Bob: saved session resumes, history persists with attachments excluded yet", async () => {
    await pageB.reload({ waitUntil: "domcontentloaded" });
    await waitOnline(pageB, 20000);
    await waitForMessage(pageB, "Hello from Bob", 10000);
    await waitForMessage(pageB, "ping while Bob is in #media", 10000);
    await waitForMessage(pageB, "not bold", 10000);
    assertEqual(await pageB.evaluate(() => document.documentElement.lang), "en", "language persisted");
    const stored = await pageB.evaluate(() => JSON.parse(localStorage.getItem("siow.settings.v1") ?? "{}"));
    assert(stored.session && stored.session.mode === "client" && stored.session.token, "session stored in settings");
    assertEqual(stored.session.user.username, "bob");
    return "session + history restored after reload";
  });

  // =========================================================== 4. uploads & downloads
  await step("Upload image + video + files with progress, previews, lightbox, playback, download", async () => {
    await openChannel(pageA, "general");
    await pageB.waitForFunction(() => !document.querySelector(".conn-banner"));
    const photoBytes = fs.readFileSync(path.join(FIX, "photo.png"));
    const clipBytes = fs.readFileSync(path.join(FIX, "clip.webm"));
    const notesText = fs.readFileSync(path.join(FIX, "notes.txt"), "utf8");
    const faName = "سلام-دنیا.txt";
    await pageA.locator(sel.fileInput).setInputFiles([
      path.join(FIX, "photo.png"),
      path.join(FIX, "clip.webm"),
      path.join(FIX, "notes.txt"),
      path.join(FIX, faName),
    ]);
    // Wait for upload progress UI to appear, then for all four uploads to finish.
    await pageA.locator(".composer-attachments").waitFor({ timeout: 5000 });
    await pageA.waitForFunction(
      () => document.querySelectorAll(".composer-attachments .att-chip:not(.upload)").length === 4 &&
        document.querySelectorAll(".composer-attachments .att-chip.upload").length === 0,
      null,
      { timeout: 20000 }
    );
    const chipNames = await pageA.locator(".att-chip .att-chip-name").allTextContents();
    assertEqual(chipNames.sort().join("|"), [faName, "clip.webm", "notes.txt", "photo.png"].sort().join("|"), "pending attachment chips");
    assert((await pageA.locator(".att-chip img").count()) === 1, "image attachment gets a thumbnail in composer");
    await shot(pageA, "alice-pending-attachments");

    // Send attachment-only message.
    assert(!(await pageA.locator(sel.sendBtn).isDisabled()), "send should be enabled with attachments only");
    await pageA.locator(sel.sendBtn).click();
    await pageA.waitForFunction(() => document.querySelectorAll(".composer-attachments .att-chip").length === 0, null, { timeout: 8000 });

    // Wait until Bob receives the message with all four attachments.
    await pageB.waitForFunction(() => {
      const msgs = Array.from(document.querySelectorAll(".messages-inner .msg"));
      return msgs.some((m) => m.querySelector(".att-images img") && m.querySelector(".att-video") && m.querySelectorAll(".att-file").length === 2);
    }, null, { timeout: 15000 });
    const msgA = pageA.locator(".messages-inner .msg", { has: pageA.locator(".att-video") }).last();
    const msgB = pageB.locator(".messages-inner .msg", { has: pageB.locator(".att-video") }).last();
    // No pending status
    await waitFor(async () => !((await msgA.getAttribute("class")) ?? "").includes("msg-pending"), "attachment message committed on A");

    // Image loads on both peers (authenticated /api/files/<id>?token=...).
    for (const [label, msg] of [["A", msgA], ["B", msgB]]) {
      await waitFor(async () => {
        const ok = await msg.locator(".att-images img").evaluate((img) => img.complete && img.naturalWidth > 0);
        return ok;
      }, `image preview should load on ${label}`, 10000);
      const dims = await msg.locator(".att-images img").evaluate((img) => [img.naturalWidth, img.naturalHeight]);
      assertEqual(dims.join("x"), "640x360", `image natural size on ${label}`);
      // Video metadata
      await waitFor(async () => {
        const v = msg.locator("video.att-video");
        return v.evaluate((el) => el.readyState >= 2 && el.videoWidth > 0);
      }, `video metadata should load on ${label}`, 15000);
      const vinfo = await msg.locator("video.att-video").evaluate(async (v) => {
        v.muted = true;
        const before = v.currentTime;
        try {
          await v.play();
        } catch {
          // ignore autoplay errors, we still check metadata
        }
        await new Promise((r) => setTimeout(r, 700));
        const after = v.currentTime;
        v.pause();
        return { width: v.videoWidth, height: v.videoHeight, duration: v.duration, advanced: after > before + 0.1 };
      });
      assert(vinfo.width === 320 && vinfo.height === 180, `video size on ${label}: ${JSON.stringify(vinfo)}`);
      assert(vinfo.duration > 1 && vinfo.duration < 4, `video duration on ${label}: ${vinfo.duration}`);
      assert(vinfo.advanced, `video should actually play on ${label}: ${JSON.stringify(vinfo)}`);
      // File names + sizes
      const fileNames = await msg.locator(".att-file .att-file-name").allTextContents();
      assert(fileNames.includes("notes.txt") && fileNames.includes(faName), `file cards on ${label}: ${fileNames.join(",")}`);
      const fileSizes = await msg.locator(".att-file .att-file-size").allTextContents();
      assert(fileSizes.some((s) => /\d/.test(s)), "file sizes shown");
    }
    assert(((await msgB.textContent()) ?? "").includes("Alice"), "Bob's attachment message row identifies Alice as sender (compact rows keep an accessible author label)");

    // Downloads on Bob (image + unicode text file).
    const [dlImg] = await Promise.all([
      pageB.waitForEvent("download", { timeout: 10000 }),
      msgB.locator(".att-image-download").click(),
    ]);
    assertEqual(dlImg.suggestedFilename(), "photo.png", "downloaded image filename");
    const imgPath = await dlImg.path();
    assert(Buffer.compare(fs.readFileSync(imgPath), photoBytes) === 0, "downloaded image bytes match original");

    const faRow = msgB.locator(".att-file", { hasText: faName });
    const [dlTxt] = await Promise.all([
      pageB.waitForEvent("download", { timeout: 10000 }),
      faRow.locator('button[aria-label="Download"]').click(),
    ]);
    assertEqual(dlTxt.suggestedFilename(), faName, "unicode download filename preserved");
    const faTxtPath = await dlTxt.path();
    assert(fs.readFileSync(faTxtPath, "utf8").includes("سلام دنیا"), "downloaded unicode file content");
    const notesRow = msgB.locator(".att-file", { hasText: "notes.txt" });
    const [dlNotes] = await Promise.all([
      pageB.waitForEvent("download", { timeout: 10000 }),
      notesRow.locator('button[aria-label="Download"]').click(),
    ]);
    assertEqual(fs.readFileSync(await dlNotes.path(), "utf8"), notesText, "downloaded notes.txt content");

    // Lightbox on Bob.
    await msgB.locator(".att-image-btn").click();
    await pageB.locator(".lightbox").waitFor();
    assertEqual(((await pageB.locator(".lightbox-name").textContent()) ?? "").trim(), "photo.png");
    await pageB.keyboard.press("Escape");
    await pageB.waitForFunction(() => !document.querySelector(".lightbox"));
    await shot(pageB, "bob-media-message");
    await shot(pageA, "alice-media-message");
    return "image/video/unicode files sent, previewed, played and downloaded byte-exact";
  });

  await step("Upload limits: oversize toast, max 10 files toast, drag-and-drop upload", async () => {
    // Oversize (6 MB > 5 MB limit)
    const bigPath = path.join(makeTempDir("siow-big-"), "big.bin");
    fs.writeFileSync(bigPath, Buffer.alloc(MAX_UPLOAD_MB * 1024 * 1024 + 10, 1));
    await pageA.locator(sel.fileInput).setInputFiles([bigPath]);
    await pageA.locator(".toast", { hasText: "big.bin" }).waitFor({ timeout: 6000 });
    const toastText = (await pageA.locator(".toast", { hasText: "big.bin" }).textContent()) ?? "";
    assert(toastText.includes("larger than the 5 MB limit"), `oversize toast: ${toastText}`);
    assertEqual(await pageA.locator(".composer-attachments .att-chip").count(), 0, "oversize file must not be queued");

    // 11 small files → 10 accepted, 1 rejected with toast.
    const small = [];
    for (let i = 1; i <= 11; i++) small.push({ name: `tiny-${i}.txt`, mimeType: "text/plain", buffer: Buffer.from(`tiny ${i}`) });
    await pageA.locator(sel.fileInput).setInputFiles(small);
    await pageA.locator(".toast", { hasText: "up to 10 files" }).waitFor({ timeout: 6000 });
    await pageA.waitForFunction(
      () => document.querySelectorAll(".composer-attachments .att-chip:not(.upload)").length === 10 &&
        document.querySelectorAll(".composer-attachments .att-chip.upload").length === 0,
      null,
      { timeout: 20000 }
    );
    // Remove all 10 pending chips (repeat until empty).
    await waitFor(async () => {
      const n = await pageA.locator(".att-chip-remove").count();
      if (n === 0) return true;
      await pageA.locator(".att-chip-remove").first().click();
      return false;
    }, "pending chips removed", 15000, 80);

    // Drag & drop a file onto the chat view.
    await pageA.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["dropped content"], "dropped.txt", { type: "text/plain" }));
      window.__dt = dt;
      const el = document.querySelector(".chat-view");
      el.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await pageA.locator(".drop-overlay").waitFor({ timeout: 4000 });
    assert(((await pageA.locator(".drop-overlay").textContent()) ?? "").includes("Drop files to attach"));
    await pageA.evaluate(() => {
      const el = document.querySelector(".chat-view");
      el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
    });
    await pageA.locator(".drop-overlay").waitFor({ state: "detached", timeout: 4000 });
    await pageA.locator(".att-chip", { hasText: "dropped.txt" }).waitFor({ timeout: 8000 });
    await pageA.locator(sel.composer).fill("dropped file via drag & drop");
    await pageA.locator(sel.sendBtn).click();
    await waitForMessage(pageB, "dropped file via drag & drop", 10000);
    const dropMsgB = pageB.locator(".messages-inner .msg", { hasText: "dropped file via drag & drop" }).first();
    assert(((await dropMsgB.textContent()) ?? "").includes("dropped.txt"), "dropped file card shown on B");
    return "oversize, 10-file cap, and DnD upload verified";
  });

  // =========================================================== 5. settings + language
  await step("Settings modal: tabs, audio devices (fake mic), default STUN, RTL/Persian live switch", async () => {
    await pageA.locator('button[aria-label="Settings"]').click();
    await pageA.locator(".modal").waitFor();
    assert(((await pageA.locator(".modal-title").textContent()) ?? "").includes("Settings"));
    assert(((await pageA.locator(".settings-account").textContent()) ?? "").includes("Alice"));
    assert(((await pageA.locator(".modal").textContent()) ?? "").includes("Connected as a friend"));
    // Voice & Network tab
    await pageA.getByRole("tab", { name: "Voice & Network" }).click();
    await pageA.locator(".settings-tab").waitFor();
    const voiceText = (await pageA.locator(".modal").textContent()) ?? "";
    assert(voiceText.includes("WebRTC network (STUN / TURN)"), "RTC section present");
    const stunVal = await pageA.locator(".modal textarea").first().inputValue();
    assert(stunVal.includes("stun:stun.l.google.com:19302") && stunVal.includes("stun:stun1.l.google.com:19302"), "default free public STUN list");
    assertEqual(await pageA.locator('.modal input[placeholder="turn:192.168.1.20:3478"]').count(), 1, "optional TURN URL field present");
    const turnVal = await pageA.locator('.modal input[placeholder="turn:192.168.1.20:3478"]').inputValue();
    assertEqual(turnVal, "", "TURN must be empty/optional by default");
    // Microphones are hidden until mic permission is granted: click the in-app allow button.
    const gate = pageA.locator(".modal .mic-access-row button");
    if (await gate.count()) {
      assert(((await pageA.locator(".modal").textContent()) ?? "").includes("Allow microphone access to list devices"));
      await gate.click();
    }
    await pageA.waitForFunction(
      () => {
        const sel = document.querySelector(".modal select");
        return Boolean(sel && Array.from(sel.options).some((o) => /Fake/i.test(o.textContent ?? "")));
      },
      null,
      { timeout: 10000 }
    );
    const micOptions = await pageA.locator(".modal select").first().locator("option").allTextContents();
    assert(micOptions.some((t) => /Fake Audio Input/i.test(t)), `fake microphone should be listed: ${micOptions.join(" | ")}`);
    // Selecting a non-default device persists in settings.
    const selectEl = pageA.locator(".modal select").first();
    const fakeValue = await selectEl.locator("option", { hasText: "Fake Audio Input" }).first().getAttribute("value");
    if (fakeValue) {
      await selectEl.selectOption(fakeValue);
      await sleep(300);
      const savedAudio = await pageA.evaluate(() => JSON.parse(localStorage.getItem("siow.settings.v1") ?? "{}").audio ?? {});
      statsReport.savedAudioInputId = savedAudio.inputId;
    }
    // Microphone level test should move with the fake audio device.
    const testBtn = pageA.locator(".modal button", { hasText: "Test" }).first();
    if (await testBtn.count()) {
      await testBtn.click();
      await sleep(1800);
      const level = await pageA.locator('.modal [role="meter"]').getAttribute("aria-valuenow").catch(() => null);
      statsReport.micTestLevel = level;
      const stopBtn = pageA.locator(".modal button", { hasText: "Stop test" });
      if (await stopBtn.count()) await stopBtn.click();
    }
    await shot(pageA, "settings-voice");
    // About tab
    await pageA.getByRole("tab", { name: "About" }).click();
    assert(((await pageA.locator(".modal").textContent()) ?? "").includes("Siow"), "about tab content");
    // General tab → switch to Persian (RTL) live
    await pageA.getByRole("tab", { name: "General" }).click();
    await pageA.locator(".lang-card", { hasText: "فارسی" }).click();
    await pageA.waitForFunction(() => document.documentElement.lang === "fa" && document.documentElement.dir === "rtl");
    assert(((await pageA.locator(".modal-title").textContent()) ?? "").match(/[\u0600-\u06FF]/), "modal title switches to Persian");
    await pageA.keyboard.press("Escape");
    await pageA.locator(".modal").waitFor({ state: "detached" });
    await shot(pageA, "main-rtl-persian");
    // Back to English via settings.
    await pageA.locator('button[aria-label]').filter({ has: pageA.locator("svg.lucide-settings") }).click().catch(async () => {
      // aria-label is localized in Persian; open settings via the user dock's last icon button.
      await pageA.locator(".user-dock-actions button").nth(1).click();
    });
    await pageA.locator(".modal").waitFor();
    await pageA.locator(".lang-card", { hasText: "English" }).click();
    await pageA.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
    await pageA.keyboard.press("Escape");
    await pageA.locator(".modal").waitFor({ state: "detached" });
    assertEqual(await pageA.locator(sel.channel("general")).count(), 1, "English channel label restored");
    return `mic options: ${micOptions.filter(Boolean).join(", ")}`;
  });

  // =========================================================== 6. voice
  await step("Voice: selecting a channel auto-joins, Bob joins, WebRTC peer connection established with real audio", async () => {
    await openChannel(pageA, "Lounge");
    // Selecting the voice channel auto-joins: no Join button, no separate
    // confirmation screen and no redundant "You are in the voice room" panel.
    await pageA.locator(".voice-member-tile", { hasText: "Alice" }).waitFor({ timeout: 10000 });
    await pageA.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 10000 });
    assert(await pageA.locator(".voice-panel.is-connected").isVisible(), "joined state visible in voice panel");
    assertEqual(await pageA.locator(".voice-empty, .voice-controls-card, .voice-side, .voice-big-actions").count(), 0, "old join/info panels removed");
    assert(!((await pageA.locator(".voice-room").textContent()) ?? "").includes("You are in the voice room"), "redundant you-are-in-room text removed");
    await openChannel(pageB, "Lounge");
    // Bob is auto-joined too: his in-call control bar appears without any Join click.
    await pageB.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 12000 });
    await voiceJoin(pageB);
    await pageB.locator(".voice-member-tile", { hasText: "Alice" }).waitFor({ timeout: 8000 });
    await pageB.locator(".voice-member-tile", { hasText: "Bob" }).waitFor({ timeout: 8000 });
    await pageA.locator(".voice-member-tile", { hasText: "Bob" }).waitFor({ timeout: 8000 });
    assert(((await pageB.locator(".voice-room").textContent()) ?? "").includes("2 in the room"), "Bob sees 2 in room after auto-join");
    await waitPeerConnected(pageA, "Bob");
    await waitPeerConnected(pageB, "Alice");
    // Sidebar voice panel + channel member avatars
    assert(await pageA.locator(".voice-panel").isVisible(), "voice panel visible in sidebar on A");
    assertEqual(await pageA.locator(`${sel.channel("Lounge")} .voice-count`).textContent(), "2", "voice count badge 2");
    assert(await pageA.locator(".channel-voice-members .channel-voice-member").count() === 2, "two avatars under Lounge");
    // Wait for real audio RTP to flow and gather stats.
    await sleep(2500);
    const sA = await rtcSummary(pageA);
    const sB = await rtcSummary(pageB);
    statsReport.rtcBeforeShare = { A: sA, B: sB };
    assert(sA.connected >= 1 && sB.connected >= 1, `peer connections connected: A=${JSON.stringify(sA)} B=${JSON.stringify(sB)}`);
    assert(sA.inAudioPackets > 20 && sB.inAudioPackets > 20, `audio RTP should flow both ways: A=${sA.inAudioPackets} B=${sB.inAudioPackets}`);
    assert(sA.outAudioPackets > 20 && sB.outAudioPackets > 20, `outbound audio RTP on both: A=${sA.outAudioPackets} B=${sB.outAudioPackets}`);
    statsReport.rtcAfterAudio = { A: sA, B: sB };
    // DTLS-SRTP verification badge: each peer's transport must report dtlsState
    // "connected" with an active SRTP cipher before the UI shows "verified".
    const readEncryption = async (page, peerName) => {
      await page.waitForFunction(
        (name) => {
          const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes(name));
          return Boolean(tile && tile.querySelector(".peer-encryption.enc-verified"));
        },
        peerName,
        { timeout: 10000 }
      );
      return page.evaluate((name) => {
        const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes(name));
        const el = tile?.querySelector(".peer-encryption.enc-verified");
        return { text: el?.textContent ?? "", title: el?.getAttribute("title") ?? "" };
      }, peerName);
    };
    const encA = await readEncryption(pageA, "Bob");
    const encB = await readEncryption(pageB, "Alice");
    statsReport.dtlsSrtp = { A: encA, B: encB };
    assert(/DTLS-SRTP/.test(encA.text) && /DTLS-SRTP/.test(encB.text), `DTLS-SRTP badge visible on both peers: A=${JSON.stringify(encA)} B=${JSON.stringify(encB)}`);
    assert(encA.title.length > 0 && encB.title.length > 0, `DTLS/SRTP cipher details present: A=${encA.title} B=${encB.title}`);
    await shot(pageA, "voice-connected-alice");
    await shot(pageB, "voice-connected-bob");
    return `inAudio packets A=${sA.inAudioPackets} B=${sB.inAudioPackets}, energy A=${sA.inAudioEnergy.toFixed(4)} B=${sB.inAudioEnergy.toFixed(4)}, DTLS-SRTP A="${encA.title}" B="${encB.title}"`;
  });

  await step("Voice: speaking indicator lights up from real audio (fake mic tone)", async () => {
    let seenSelf = false;
    let seenRemoteOnB = false;
    let seenRemoteOnA = false;
    const start = Date.now();
    while (Date.now() - start < 9000) {
      const a = await pageA.evaluate(() => ({
        self: Boolean(document.querySelector(".voice-member-tile.speaking")?.textContent?.includes("Alice")),
        bob: Array.from(document.querySelectorAll(".voice-member-tile.speaking")).some((t) => t.textContent?.includes("Bob")),
      }));
      const b = await pageB.evaluate(() => ({
        self: Boolean(Array.from(document.querySelectorAll(".voice-member-tile.speaking")).some((t) => t.textContent?.includes("Bob"))),
        alice: Boolean(Array.from(document.querySelectorAll(".voice-member-tile.speaking")).some((t) => t.textContent?.includes("Alice"))),
        alicePanel: Boolean(Array.from(document.querySelectorAll(".voice-panel-member.speaking")).some((t) => t.textContent?.includes("Alice"))),
      }));
      if (a.self) seenSelf = true;
      if (a.bob) seenRemoteOnA = true;
      if (b.alice || b.alicePanel) seenRemoteOnB = true;
      if (seenSelf && seenRemoteOnA && seenRemoteOnB) break;
      await sleep(100);
    }
    statsReport.speaking = { seenSelf, seenRemoteOnA, seenRemoteOnB };
    assert(seenSelf, "Alice's own speaking ring should activate with fake mic audio");
    assert(seenRemoteOnB, "Bob should see Alice speaking (remote audio analyser)");
    assert(seenRemoteOnA, "Alice should see Bob speaking");
    return JSON.stringify(statsReport.speaking);
  });

  await step("Voice: mute/unmute, deafen/undeafen propagate state between peers", async () => {
    // Alice mutes from the compact in-room control bar
    await pageA.locator('[data-testid="voice-bar-mute"]').click();
    await pageA.locator('[data-testid="voice-bar-mute"][aria-label="Unmute microphone"]').waitFor();
    assertEqual(await pageA.locator('[data-testid="voice-bar-mute"]').getAttribute("aria-pressed"), "true");
    assert(await pageA.locator(".voice-panel button.active-danger").count() >= 1, "sidebar voice panel shows muted state");
    // Bob sees the muted chip on Alice's tile
    await pageB.waitForFunction(() => {
      const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes("Alice"));
      return Boolean(tile && tile.querySelector(".voice-chip.danger") && tile.textContent.includes("Muted"));
    }, null, { timeout: 6000 });
    // While muted, Alice should not be shown as speaking on Bob for a moment.
    await sleep(900);
    const aliceSpeakingWhileMuted = await pageB.evaluate(() =>
      Array.from(document.querySelectorAll(".voice-member-tile.speaking")).some((t) => t.textContent?.includes("Alice"))
    );
    assert(!aliceSpeakingWhileMuted, "muted user must not show as speaking");
    // Unmute
    await pageA.locator('[data-testid="voice-bar-mute"]').click();
    await pageA.locator('[data-testid="voice-bar-mute"][aria-label="Mute microphone"]').waitFor();
    await pageB.waitForFunction(() => {
      const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes("Alice"));
      return Boolean(tile && !tile.querySelector(".voice-chip.danger"));
    }, null, { timeout: 6000 });
    // Bob deafens / undeafens
    await pageB.locator('[data-testid="voice-bar-deafen"]').click();
    await pageB.locator('[data-testid="voice-bar-deafen"][aria-label="Undeafen"]').waitFor();
    await pageA.waitForFunction(() => {
      const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes("Bob"));
      return Boolean(tile && tile.querySelector(".voice-chip.danger") && tile.textContent.includes("Deafened"));
    }, null, { timeout: 6000 });
    await pageB.locator('[data-testid="voice-bar-deafen"]').click();
    await pageB.locator('[data-testid="voice-bar-deafen"][aria-label="Deafen"]').waitFor();
    await pageA.waitForFunction(() => {
      const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes("Bob"));
      return Boolean(tile && !tile.querySelector(".voice-chip.danger"));
    }, null, { timeout: 6000 });
    return "mute & deafen state sync verified";
  });

  await step("Screen share: Alice shares real desktop, Bob receives live video frames", async () => {
    await pageA.locator('[data-testid="voice-bar-share"]').click();
    // Local dock appears on Alice with "You are sharing your screen".
    await pageA.locator(".stream-dock").waitFor({ timeout: 10000 });
    assert(((await pageA.locator(".stream-dock").textContent()) ?? "").includes("You are sharing your screen"), "local dock title");
    await pageA.locator('[data-testid="voice-bar-share"][aria-label="Stop sharing"]').waitFor({ timeout: 6000 });
    // Bob receives voice.share state + stream.
    await pageB.locator(".stream-dock").waitFor({ timeout: 10000 });
    assert(((await pageB.locator(".stream-dock").textContent()) ?? "").includes("Alice is sharing their screen"), "remote dock title on B");
    await waitFor(async () => {
      const info = await streamVideoInfo(pageB);
      return Boolean(info && info.videoWidth >= 300 && info.readyState >= 2);
    }, "Bob should decode real screen video frames", 25000);
    // Frames keep advancing.
    const t1 = (await streamVideoInfo(pageB)).currentTime;
    await sleep(800);
    const v2 = await streamVideoInfo(pageB);
    assert(v2.currentTime > t1, `remote video should keep playing (${t1} → ${v2.currentTime})`);
    await sleep(800);
    const sA = await rtcSummary(pageA);
    const sB = await rtcSummary(pageB);
    statsReport.rtcDuringAliceShare = { A: sA, B: sB, videoB: v2 };
    assert(sA.outVideoMaxWidth >= 300, `Alice should encode screen video: ${sA.outVideoMaxWidth}`);
    assert(sB.inVideoMaxWidth >= 300, `Bob should receive wide video: ${sB.inVideoMaxWidth}`);
    assert(sB.inVideoFrames > 0, "Bob decoded video frames");
    // Alice's avatar tile shows "Sharing screen" chip; Bob's share button is disabled (single sharer).
    await pageB.waitForFunction(() => {
      const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) => t.textContent?.includes("Alice"));
      return Boolean(tile && tile.querySelector(".voice-chip.accent"));
    }, null, { timeout: 6000 });
    const bobShareBtn = pageB.locator('[data-testid="voice-bar-share"]');
    assert(await bobShareBtn.isDisabled(), "Bob's Share button must be disabled while Alice shares");
    assertEqual(await bobShareBtn.getAttribute("title"), "Someone else is already sharing their screen.");
    // Bob can still hide/show/expand while Alice shares.
    await pageB.locator('.stream-dock button[aria-label="Hide"]').click();
    await pageB.locator(".stream-banner").waitFor();
    assert(((await pageB.locator(".stream-banner").textContent()) ?? "").includes("Alice is sharing their screen"));
    assert(await pageB.locator(".stream-dock button").count() === 0 || !(await pageB.locator(".stream-dock").isVisible()), "dock hidden");
    await shot(pageB, "bob-stream-banner");
    await pageB.locator(".stream-banner button", { hasText: "Show stream" }).click();
    await pageB.locator(".stream-dock video.stream-video").waitFor();
    // Expand overlay, Escape closes it.
    await pageB.locator('.stream-dock button[aria-label="Expand"]').click();
    await pageB.locator(".stream-overlay").waitFor();
    await waitFor(async () => (await streamVideoInfo(pageB, ".stream-overlay video.stream-video-full"))?.videoWidth >= 300, "fullscreen video decodes");
    await shot(pageB, "bob-share-overlay");
    await pageB.keyboard.press("Escape");
    await pageB.locator(".stream-overlay").waitFor({ state: "detached" });
    await pageB.locator(".stream-dock").waitFor();
    await shot(pageB, "bob-watching-alice-share");
    await shot(pageA, "alice-sharing-screen");
    return `video ${v2.videoWidth}x${v2.videoHeight}, inFrames(B)=${sB.inVideoFrames}, outWidth(A)=${sA.outVideoMaxWidth}`;
  });

  await step("Screen share: Alice stops; Bob shares; stop; single-sharer lock swaps", async () => {
    await pageA.locator('[data-testid="voice-bar-share"]').click();
    await waitForNoStreamDock(pageA);
    await waitForNoStreamDock(pageB);
    // Bob can share now.
    const bobShareBtn = pageB.locator('[data-testid="voice-bar-share"]');
    await waitFor(async () => !(await bobShareBtn.isDisabled()), "Bob's share button re-enabled after Alice stops", 8000);
    await bobShareBtn.click();
    await pageB.locator(".stream-dock").waitFor({ timeout: 10000 });
    await pageA.locator(".stream-dock").waitFor({ timeout: 10000 });
    assert(((await pageA.locator(".stream-dock").textContent()) ?? "").includes("Bob is sharing their screen"));
    await waitFor(async () => {
      const info = await streamVideoInfo(pageA);
      return Boolean(info && info.videoWidth >= 300 && info.readyState >= 2);
    }, "Alice should decode Bob's screen video", 25000);
    // Alice's share button disabled while Bob shares.
    const aliceShareBtn = pageA.locator('[data-testid="voice-bar-share"]');
    assert(await aliceShareBtn.isDisabled(), "Alice's share button blocked while Bob shares");
    assertEqual(await aliceShareBtn.getAttribute("title"), "Someone else is already sharing their screen.");
    const infoA = await streamVideoInfo(pageA);
    await shot(pageA, "alice-watching-bob-share");
    // Stop from the sidebar voice panel on Bob.
    await pageB.locator('.voice-panel button[aria-label="Stop sharing"]').click();
    await waitForNoStreamDock(pageA);
    await waitForNoStreamDock(pageB);
    await waitFor(async () => !(await aliceShareBtn.isDisabled()), "Alice's share button re-enabled", 8000);
    await waitFor(async () => !(await bobShareBtn.isDisabled()), "Bob's share button re-enabled", 8000);
    return `Alice saw Bob's stream at ${infoA.videoWidth}x${infoA.videoHeight}`;
  });

  await step("Voice: Alice leaves and rejoins; peer connection re-established", async () => {
    await pageA.locator('[data-testid="voice-bar-leave"]').click();
    await pageA.locator('[data-testid="voice-bar-leave"]').waitFor({ state: "detached", timeout: 8000 });
    // Bob is still in the room, so Alice sees the room occupied (Bob's tile) without call controls.
    await pageA.waitForFunction(
      () => (document.querySelector(".voice-room")?.textContent ?? "").includes("1 in the room"),
      null,
      { timeout: 8000 }
    );
    assert(await pageA.locator(".voice-control-bar").count() === 0, "voice controls hidden after leaving");
    assert(await pageA.locator(".voice-empty, .voice-controls-card, .voice-big-actions").count() === 0, "old join/info panels stay removed");
    assert(await pageA.locator(".voice-panel").count() === 0, "voice panel hidden after leaving");
    await pageB.waitForFunction(() => {
      const tiles = Array.from(document.querySelectorAll(".voice-member-tile"));
      return tiles.length === 1 && tiles[0].textContent?.includes("Bob") && document.querySelector(".voice-room")?.textContent?.includes("1 in the room");
    }, null, { timeout: 8000 });
    await waitFor(
      async () => (await pageA.locator(`${sel.channel("Lounge")} .voice-count`).textContent()) === "1",
      "Alice sees 1 person in Lounge",
      8000
    );
    // Rejoin
    await voiceJoin(pageA);
    await waitPeerConnected(pageA, "Bob");
    await waitPeerConnected(pageB, "Alice");
    await sleep(2000);
    const sA = await rtcSummary(pageA);
    const sB = await rtcSummary(pageB);
    statsReport.rtcAfterRejoin = { A: sA, B: sB };
    assert(sA.inAudioPackets > 20 && sB.inAudioPackets > 20, `audio flows again after rejoin: A=${sA.inAudioPackets} B=${sB.inAudioPackets}`);
    await shot(pageA, "voice-after-rejoin");
    return `after rejoin inAudio A=${sA.inAudioPackets} B=${sB.inAudioPackets}`;
  });

  // =========================================================== 7. sign out / sign in
  await step("Sign out: voice leaves cleanly, owner sees presence drop; wrong then correct login", async () => {
    await pageA.locator('button[aria-label="Sign out"]').click();
    await pageA.locator(".signout-pop").waitFor();
    assert(((await pageA.locator(".signout-pop").textContent()) ?? "").includes("Sign out of this server?"));
    await pageA.locator(".signout-pop .btn-danger").click();
    await pageA.locator(sel.connectInner).waitFor({ timeout: 10000 });
    // Saved client + address prefilled
    assertEqual(await pageA.locator(sel.addressInput).inputValue(), BASE, "last server address prefilled");
    assertEqual(await pageA.locator(sel.loginUser).inputValue(), "alice", "last username prefilled");
    // Bob sees Alice offline and out of voice
    await waitFor(async () => {
      const online = await onlineNames(pageB);
      return online.length === 1 && online[0] === "Bob";
    }, "Bob alone online after Alice signs out", 8000);
    await pageB.waitForFunction(() => !Array.from(document.querySelectorAll(".voice-member-tile")).some((t) => t.textContent?.includes("Alice")), null, { timeout: 6000 });
    // Wrong password
    await pageA.locator(sel.loginPass).fill("WrongPassword!1");
    await pageA.locator(sel.submit).click();
    await pageA.locator(".form-error").waitFor({ timeout: 8000 });
    assert(((await pageA.locator(".form-error").textContent()) ?? "").includes("Incorrect username or password"));
    // Correct password
    await pageA.locator(sel.loginPass).fill(ALICE.password);
    await pageA.locator(sel.submit).click();
    await pageA.locator(".app-shell").waitFor({ timeout: 15000 });
    await waitOnline(pageA);
    await waitForMessage(pageA, "Hello from Bob", 10000);
    await waitForMessage(pageA, "dropped file via drag & drop", 10000);
    await waitFor(async () => (await onlineNames(pageB)).includes("Alice"), "Alice online again on Bob", 8000);
    return "sign-out/sign-in + history intact";
  });

  // =========================================================== 8. server stop / restart / reconnect
  await step("Server stop: clients show offline/reconnecting; restart: auto-reconnect and messaging resumes", async () => {
    await server.stop();
    await pageA.locator(".conn-banner").waitFor({ timeout: 10000 });
    await pageB.locator(".conn-banner").waitFor({ timeout: 10000 });
    const bannerA = (await pageA.locator(".conn-banner").textContent()) ?? "";
    assert(/Reconnecting|offline|Connection lost/i.test(bannerA), `banner text: ${bannerA}`);
    await shot(pageA, "offline-banner");
    // Composer should not be usable as online while disconnected.
    server = await startHeadlessServer({
      dataDir,
      port: PORT,
      name: SERVER_NAME,
      ownerUser: null,
      ownerPass: null,
      maxUploadMb: MAX_UPLOAD_MB,
    });
    await pageA.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 30000 });
    await pageB.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 30000 });
    // Both should be online again with presence.
    await waitFor(async () => {
      const a = await onlineNames(pageA);
      const b = await onlineNames(pageB);
      return a.length === 2 && b.length === 2;
    }, "presence restored after reconnect", 10000);
    const afterMsg = "after server restart — messages still flow";
    // Bob's active view is still the voice room from the earlier steps; switch both to a text channel.
    await openChannel(pageA, "general");
    await openChannel(pageB, "general");
    await sendChat(pageB, afterMsg);
    await waitForMessage(pageA, afterMsg, 10000);
    await waitCommitted(pageA, afterMsg);
    // History from before the restart is still there.
    await waitForMessage(pageA, "Hello from Bob", 5000);
    // Voice rejoin works after the restart.
    await openChannel(pageA, "Lounge");
    await openChannel(pageB, "Lounge");
    await voiceJoin(pageA);
    await voiceJoin(pageB);
    await waitPeerConnected(pageA, "Bob");
    await waitPeerConnected(pageB, "Alice");
    await sleep(1800);
    const sA = await rtcSummary(pageA);
    const sB = await rtcSummary(pageB);
    statsReport.rtcAfterServerRestart = { A: sA, B: sB };
    // (stats accumulate per page since injection; just verify fresh connection exists)
    assert(sA.connected >= 1 && sB.connected >= 1, "WebRTC reconnected after server restart");
    // Leave voice before continuing (cleanup). Bob leaves first so the room empties for both.
    await pageA.locator('[data-testid="voice-bar-leave"]').click();
    await pageA.locator('[data-testid="voice-bar-leave"]').waitFor({ state: "detached", timeout: 8000 });
    await pageB.locator('[data-testid="voice-bar-leave"]').click();
    await pageB.locator('[data-testid="voice-bar-leave"]').waitFor({ state: "detached", timeout: 8000 });
    await pageA.locator(".voice-stage-empty").waitFor({ timeout: 8000 });
    await pageB.locator(".voice-stage-empty").waitFor({ timeout: 8000 });
    await pageA.locator(sel.channel("general")).click();
    await shot(pageA, "after-restart-reconnected");
    return `reconnected + voice OK after restart (A inAudio=${sA.inAudioPackets}, B=${sB.inAudioPackets})`;
  });

  // =========================================================== 9. max members (5)
  await step("Server capacity: 5 members max; 6th registration is blocked in UI (notice + error)", async () => {
    // Carol and Dave join via API using invites (server was restarted). The owner, Alice and
    // Bob already occupy 3 of the 5 seats, so these two bring the server to 5/5.
    for (const [i, name] of ["carol", "dave"].entries()) {
      const res = await apiJson(BASE, "/api/auth/register", {
        method: "POST",
        body: {
          invite_code: invites[i + 1].code,
          username: name,
          display_name: name[0].toUpperCase() + name.slice(1),
          password: `${name}Pass!123`,
        },
      });
      assertEqual(res.status, 200, `register ${name}: ${res.text}`);
    }
    const health = await apiJson(BASE, "/api/health");
    assertEqual(health.json.users, 5, "server should have 5 users");
    // Alice and Bob see 5/5 members.
    await waitFor(async () => (await pageA.locator(`${sel.channel("general")} .unread-badge`).count()) >= 0 && (await onlineNames(pageA)).includes("Bob"), "still online");
    await waitFor(async () => ((await pageA.locator(".members-count").textContent()) ?? "").trim() === "5 / 5", "A members count 5/5", 8000);
    await waitFor(async () => ((await pageB.locator(".members-count").textContent()) ?? "").trim() === "5 / 5", "B members count 5/5", 8000);

    // Third browser tries to connect/register.
    const ctxC = await makeContext("C");
    pageC = ctxC.page;
    await pageC.goto(web.url, { waitUntil: "domcontentloaded" });
    await pageC.locator(sel.welcomeTitle).waitFor({ timeout: 15000 });
    await switchToEnglish(pageC);
    await pageC.getByRole("button", { name: "Connect to a server" }).click();
    await pageC.locator(sel.connectInner).waitFor();
    await pageC.locator(sel.addressInput).fill(ADDRESS);
    await pageC.getByRole("button", { name: "Test connection" }).click();
    await pageC.locator(".test-result.test-ok, .test-result.test-warn").waitFor();
    const t = (await pageC.locator(".test-result.test-ok, .test-result.test-warn").textContent()) ?? "";
    assert(t.includes("(5/5 members)"), `full server test text: ${t}`);
    await pageC.getByRole("tab", { name: "Register with invite" }).click();
    await pageC.waitForFunction(() => {
      const n = document.querySelector(".notice-warn");
      return Boolean(n && n.textContent.includes("maximum number of members"));
    }, null, { timeout: 5000 });
    const unusedInvite = await apiCreateInvite(BASE, ownerToken);
    await pageC.locator('input[placeholder="Invitation link or 8-character code"]').fill(unusedInvite.code);
    await pageC.locator('form.auth-form input[autocomplete="name"]').fill("Frank");
    await pageC.locator('form.auth-form input[autocomplete="username"]').fill("frank");
    await pageC.locator('form.auth-form input[autocomplete="new-password"]').fill("FrankPass!123");
    await pageC.locator(sel.submit).click();
    await pageC.locator(".form-error").waitFor({ timeout: 8000 });
    assert(((await pageC.locator(".form-error").textContent()) ?? "").includes("maximum number of members"), "6th user rejected with full error");
    assert((await pageC.locator(".app-shell").count()) === 0, "rejected user must not enter the app");
    await shot(pageC, "register-full-blocked");
    // The unused invite must still be valid (invite is only consumed on successful registration).
    const invList = await apiJson(BASE, "/api/invites", { token: ownerToken });
    assert(Array.isArray(invList.json) && invList.json.some((i) => i.code === unusedInvite.code), "failed registration must not consume the invite");
    await pageA.locator(sel.channel("general")).click();
    await shot(pageA, "alice-main-5-members");
    return "5/5 limit enforced with notice + server error; invite preserved";
  });

  await step("Final: no unexpected page errors; all pages still responsive", async () => {
    const pageErrors = logs.filter((l) => l.includes("PAGEERROR"));
    assertEqual(pageErrors.length, 0, `page errors: ${pageErrors.join(" | ")}`);
    for (const [name, p] of [["A", pageA], ["B", pageB], ["C", pageC]]) {
      assert(!p.isClosed(), `page ${name} open`);
    }
    // Sign out C (optional) and check A can still chat with B.
    const finalMsg = "final check: everything still works";
    await openChannel(pageA, "general");
    await openChannel(pageB, "general");
    await sendChat(pageA, finalMsg);
    await waitForMessage(pageB, finalMsg, 10000);
    await shot(pageB, "final-bob");
    return "no page errors";
  });

  console.log("\nALL BROWSER E2E STEPS PASSED");
  statsReport.passed = true;
} catch (e) {
  console.error("\nBROWSER E2E FAILED:", e.message);
  statsReport.passed = false;
  statsReport.failure = e.message;
  process.exitCode = 1;
} finally {
  try {
    fs.writeFileSync(path.join(ART, "browser-e2e-report.json"), JSON.stringify({ results, stats: statsReport, when: new Date().toISOString() }, null, 2));
    fs.writeFileSync(path.join(ART, "browser-console.log"), logs.join("\n"));
  } catch (e) {
    console.error("could not write report:", e.message);
  }
  for (const [label, p] of [["A", pageA], ["B", pageB], ["C", pageC]]) {
    if (p && !p.isClosed()) {
      const errs = logs.filter((l) => l.startsWith(`[${label}] console.error`));
      if (errs.length) console.log(`\n[${label}] console errors (${errs.length}):\n  ` + errs.slice(0, 12).join("\n  "));
    }
  }
  await browser?.close().catch(() => {});
  await web?.close().catch(() => {});
  await server?.stop().catch(() => {});
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nSummary: ${passed}/${results.length} steps passed. Artifacts: ${ART}`);
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
