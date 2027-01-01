#!/usr/bin/env node
// Focused Social Experience & Presence browser E2E:
//   - real built host frontend (dist/) + real headless Rust server + Chromium (fake media devices)
//   - AudioContext instrumentation records scheduled oscillator frequencies (no real audio output needed)
//   - mentions: autocomplete (keyboard/mouse/escape/email-safe/Persian filtering), stable <@id>
//     insertion, safe rendering, legacy @username, unknown fallback, user card, reply/search/Inbox
//   - typing indicators: channel scoping, 1/2/many, stop on clear/send, server lease expiry, EN/FA
//   - sounds: defaults, preview, persistence across reload, restore defaults, message/mention gating,
//     DND suppression, respectDnd off, preview during DND
//   - voice activity: self join/leave sounds, grouped remote joins, presence chips, share/disconnect/
//     reconnect/leave notices + sounds, no sound when not in the room, Persian notices
//   - permission-scoped mention candidates and private channel isolation
//   - English LTR and Persian RTL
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
  apiJson,
  apiLogin,
  apiCreateInvite,
  waitFor,
} from "./lib.mjs";

const ART = path.join(ROOT, "e2e", "artifacts");
const REPORT = path.join(ART, "social-e2e-report.json");
const CONSOLE_LOG = path.join(ART, "social-e2e-console.log");
fs.mkdirSync(ART, { recursive: true });

const PORT = 39300 + Math.floor(Math.random() * 120);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Social E2E";
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const CAROL = { username: "carol", display: "کارول", password: "CarolPass!123" };
const DAVE = { username: "dave", display: "داوود", password: "DavePass!123" };

const logs = [];
const results = [];
let browser = null;
let server = null;
let web = null;
let dataDir = null;
let pageA = null;
let pageB = null;
let pageC = null;
let daveRaw = null;
let ownerRaw = null;
let shotNo = 0;

const aliceId = "";
const bobId = "";
const carolId = "";
const daveId = "";
let ids = {};
let tokens = {};

async function shot(page, name) {
  shotNo += 1;
  const file = path.join(ART, `social-${String(shotNo).padStart(2, "0")}-${name}.png`);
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
          await p.screenshot({ path: path.join(ART, `social-FAIL-${label}.png`) });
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
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    logs,
  };
  fs.writeFileSync(REPORT, JSON.stringify(final, null, 2));
  fs.writeFileSync(CONSOLE_LOG, logs.join("\n"));
}

// ----------------------------------------------------------------- helpers

function rawConnect(label, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${new URL(BASE).host}/ws?token=${encodeURIComponent(token)}`);
    const events = [];
    const timer = setTimeout(() => reject(new Error(`${label}: raw WS hello timeout`)), 8000);
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      events.push(msg);
      if (msg.type === "hello") {
        clearTimeout(timer);
        resolve({
          label,
          ws,
          events,
          send(obj) {
            ws.send(JSON.stringify(obj));
          },
          close() {
            try {
              ws.close();
            } catch {
              // ignore
            }
          },
        });
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${label}: raw WS error`));
    });
  });
}

async function register(inviteCode, user) {
  const r = await apiJson(BASE, "/api/auth/register", {
    method: "POST",
    body: { invite_code: inviteCode, username: user.username, display_name: user.display, password: user.password },
  });
  assertEqual(r.status, 200, `register ${user.username}: ${r.text}`);
  return r.json;
}

async function makePage(label, login, lang) {
  const ctx = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    locale: lang === "fa" ? "fa-IR" : "en-US",
  });
  const settings = {
    language: lang,
    audio: { inputId: "", outputId: "" },
    session: {
      baseUrl: BASE,
      token: login.token,
      user: login.user,
      serverName: SERVER_NAME,
      mode: "client",
    },
  };
  await ctx.addInitScript(
    (seedData) => {
      if (!localStorage.getItem("siow.settings.v1")) {
        localStorage.setItem("siow.settings.v1", JSON.stringify(seedData.settings));
      }
      // Client Edition resolves its server endpoint from hidden storage (the
      // desktop runtime injects it); Host Edition ignores this key.
      localStorage.setItem("siow.internal.endpoint.v1", seedData.base);
      window.__audioLog = [];
      window.__audioContexts = 0;
      const OrigAC = window.AudioContext || window.webkitAudioContext;
      if (OrigAC && OrigAC.prototype && OrigAC.prototype.createOscillator) {
        const origCreate = OrigAC.prototype.createOscillator;
        OrigAC.prototype.createOscillator = function patchedCreateOscillator() {
          const osc = origCreate.call(this);
          const freq = osc.frequency;
          const origSet = freq.setValueAtTime.bind(freq);
          const origRamp = freq.exponentialRampToValueAtTime.bind(freq);
          let lastFreq = null;
          freq.setValueAtTime = function patchedSetValueAtTime(value, startTime) {
            lastFreq = value;
            window.__audioLog.push({ freq: value, type: osc.type, at: startTime });
            return origSet(value, startTime);
          };
          freq.exponentialRampToValueAtTime = function patchedRamp(value, endTime) {
            window.__audioLog.push({ freq: lastFreq, to: value, type: osc.type, at: endTime });
            return origRamp(value, endTime);
          };
          return osc;
        };
      }
      if (OrigAC) {
        function WrappedAudioContext(...args) {
          window.__audioContexts += 1;
          return new OrigAC(...args);
        }
        WrappedAudioContext.prototype = OrigAC.prototype;
        window.AudioContext = WrappedAudioContext;
        if (window.webkitAudioContext) window.webkitAudioContext = WrappedAudioContext;
      }
    },
    { settings, base: BASE }
  );
  const page = await newLoggedPage(ctx, label, logs);
  await page.goto(web.url, { waitUntil: "domcontentloaded" });
  await page.locator(".app-shell").waitFor({ timeout: 25000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
  await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
  return page;
}

async function waitAppReady(page) {
  await page.locator(".app-shell").waitFor({ timeout: 25000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
  await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
}

async function openSettings(page, tabIndex = 3) {
  await page.locator(".user-dock-actions button:has(svg.lucide-settings)").click();
  await page.locator(".modal").waitFor({ timeout: 8000 });
  await page.locator(".settings-tabs [role=tab]").nth(tabIndex).click();
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached", timeout: 8000 });
}

async function persisted(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("siow.settings.v1") ?? "{}"));
}

async function selectTextChannel(page, name, lang = "en") {
  const composer = page.locator("textarea.composer-input");
  if (await composer.count()) await composer.fill("");
  if (lang === "en") {
    await page.locator(`.sidebar .channel:has(.channel-name:text-is("${name}"))`).click();
  } else {
    const idx = name === "general" ? 0 : name === "media" ? 1 : 2;
    await page
      .locator(".sidebar nav.channels > section.sidebar-section")
      .first()
      .locator(".channel")
      .nth(idx)
      .click();
  }
  await page.locator(".chat-view").waitFor({ timeout: 8000 });
}

async function openVoiceRoom(page, lang = "en") {
  if (lang === "en") {
    await page.locator('.sidebar .channel:has(.channel-name:text-is("Lounge"))').click();
  } else {
    await page.locator(".sidebar nav.channels > section.sidebar-section").nth(1).locator(".channel").first().click();
  }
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
  await page.locator(".voice-panel.is-connected").waitFor({ timeout: 12000 });
}

async function leaveVoice(page) {
  const barLeave = page.locator('[data-testid="voice-bar-leave"]');
  if (await barLeave.count()) await barLeave.click();
  else await page.locator(".voice-panel .voice-action.leave-action").click();
  await page.locator(".voice-panel").waitFor({ state: "detached", timeout: 10000 });
  await barLeave.waitFor({ state: "detached", timeout: 10000 });
}

async function audioLog(page) {
  return page.evaluate(() => window.__audioLog || []);
}

async function primaryFreqs(page) {
  return page.evaluate(() => (window.__audioLog || []).filter((e) => e.to === undefined).map((e) => e.freq));
}

async function clearAudio(page) {
  await page.evaluate(() => {
    window.__audioLog = [];
  });
}

async function waitAudio(page, expected, message, timeout = 6000) {
  await waitFor(
    async () => {
      const freqs = await primaryFreqs(page);
      return JSON.stringify(freqs) === JSON.stringify(expected);
    },
    message,
    timeout,
    80
  );
}

async function typingText(page) {
  // Atomic snapshot: never poll count() followed by innerText(), because the
  // indicator can unmount between the two calls and innerText would then wait
  // for it to reappear until the 30 s locator timeout.
  const texts = await page.locator('[data-testid="typing-text"]').allTextContents();
  return texts.length ? texts[0].trim() : "";
}

async function waitTyping(page, expected, message, timeout = 7000) {
  await waitFor(async () => (await typingText(page)) === expected, message, timeout, 80);
}

function msgByText(page, text) {
  return page.locator(".msg").filter({ has: page.locator(".msg-text", { hasText: text }) });
}

async function setRangeByKeyboard(page, locator, targetValue) {
  await locator.focus();
  await page.keyboard.press("Home");
  const steps = Math.round(targetValue / 5);
  for (let i = 0; i < steps; i++) await page.keyboard.press("ArrowRight");
}

async function main() {
  dataDir = makeTempDir("siow-social-e2e-");
  web = await startStaticServer(path.join(ROOT, "dist"));
  server = await startHeadlessServer({
    dataDir,
    port: PORT,
    ownerUser: OWNER.username,
    ownerPass: OWNER.password,
    ownerDisplay: OWNER.display,
    name: SERVER_NAME,
  });

  const ownerLogin = await apiLogin(BASE, OWNER.username, OWNER.password);
  tokens.owner = ownerLogin.token;
  ids.owner = ownerLogin.user.id;
  const aliceLogin = await register(server.info.active_invite_code, ALICE);
  tokens.alice = aliceLogin.token;
  ids.alice = aliceLogin.user.id;
  const bobInvite = await apiCreateInvite(BASE, ownerLogin.token);
  const bobLogin = await register(bobInvite.code, BOB);
  tokens.bob = bobLogin.token;
  ids.bob = bobLogin.user.id;
  const carolInvite = await apiCreateInvite(BASE, ownerLogin.token);
  const carolLogin = await register(carolInvite.code, CAROL);
  tokens.carol = carolLogin.token;
  ids.carol = carolLogin.user.id;
  const daveInvite = await apiCreateInvite(BASE, ownerLogin.token);
  const daveLogin = await register(daveInvite.code, DAVE);
  tokens.dave = daveLogin.token;
  ids.dave = daveLogin.user.id;

  // Permission-restricted text channel: Bob may not view "vip".
  const created = await apiJson(BASE, "/api/channels", {
    method: "POST",
    token: ownerLogin.token,
    body: { name: "vip", kind: "text" },
  });
  assertEqual(created.status, 200, `create vip channel: ${created.text}`);
  ids.vip = created.json.id;
  const permRes = await apiJson(BASE, `/api/channels/${ids.vip}/permissions`, {
    method: "PUT",
    token: ownerLogin.token,
    body: {
      entries: [{ target_type: "user", target_id: ids.bob, permission: "view_channel", allow: false }],
    },
  });
  assertEqual(permRes.status, 200, `deny Bob view_channel on vip: ${permRes.text}`);

  browser = await launchBrowser({ headless: process.env.SIOW_HEADED ? false : true });

  pageA = await makePage("A", aliceLogin, "en");
  pageB = await makePage("B", bobLogin, "en");
  pageC = await makePage("C", carolLogin, "fa");

  ownerRaw = await rawConnect("owner-raw", ownerLogin.token);
  daveRaw = await rawConnect("dave-raw", daveLogin.token);

  // =========================================================== 1. settings
  await step("Sounds settings: EN LTR defaults, 12 events, preview, persisted changes, reload, restore defaults", async () => {
    assertEqual(await pageA.evaluate(() => document.documentElement.lang), "en", "page A lang is en");
    assertEqual(await pageA.evaluate(() => document.documentElement.dir), "ltr", "page A dir is ltr");

    await openSettings(pageA, 3);
    await pageA.locator('[data-testid="sounds-tab"]').waitFor({ timeout: 5000 });
    const tabText = (await pageA.locator(".settings-tabs [role=tab]").nth(3).innerText()).trim();
    assertEqual(tabText, "Sounds & Notifications", "Sounds & Notifications tab label");
    assertEqual(await pageA.locator('[data-testid="sounds-status"]').innerText(), "Sound effects are on.", "default status active");
    assertEqual(await pageA.locator('[data-testid="sounds-enabled"]').isChecked(), true, "sounds enabled by default");
    assertEqual(await pageA.locator('[data-testid="sounds-volume"]').inputValue(), "60", "default volume 60");
    assertEqual(await pageA.locator('[data-testid="sounds-respect-dnd"]').isChecked(), true, "respect DND by default");
    assertEqual(await pageA.locator(".sound-event-row").count(), 12, "12 sound event rows");
    assertEqual(await pageA.locator(".sound-preview-btn").count(), 12, "12 preview buttons");
    const modalText = await pageA.locator(".modal").innerText();
    assert(!/sounds\.[a-zA-Z]/.test(modalText), "no raw sounds.* i18n keys in modal");
    await shot(pageA, "sounds-settings-en");

    await clearAudio(pageA);
    await pageA.locator('.sound-event-row[data-sound-event="voiceJoin"] .sound-preview-btn').click();
    await waitAudio(pageA, [523.25, 659.25], "voiceJoin preview schedules its two tones");

    // Change volume 60 -> 35 via keyboard, disable message event, disable respectDnd.
    await setRangeByKeyboard(pageA, pageA.locator('[data-testid="sounds-volume"]'), 35);
    assertEqual(await pageA.locator('[data-testid="sounds-volume"]').inputValue(), "35", "volume slider moved to 35");
    await pageA.locator('.sound-event-row[data-sound-event="message"] input[type=checkbox]').uncheck();
    await pageA.locator('[data-testid="sounds-respect-dnd"]').uncheck();
    const saved1 = await persisted(pageA);
    assertEqual(saved1.sounds.volume, 0.35, "volume persisted");
    assertEqual(saved1.sounds.events.message, false, "message toggle persisted");
    assertEqual(saved1.sounds.respectDnd, false, "respectDnd persisted");
    assertEqual(saved1.sounds.enabled, true, "enabled persisted");

    // Disabled state: status changes, per-event checkboxes disable, preview still works.
    await pageA.locator('[data-testid="sounds-enabled"]').uncheck();
    assertEqual(await pageA.locator('[data-testid="sounds-status"]').innerText(), "Sound effects are off.", "status off when disabled");
    assert(await pageA.locator('.sound-event-row[data-sound-event="voiceJoin"] input[type=checkbox]').isDisabled(), "event toggles disabled when sounds off");
    await clearAudio(pageA);
    await pageA.locator('.sound-event-row[data-sound-event="mention"] .sound-preview-btn').click();
    await waitAudio(pageA, [880, 1174.66], "mention preview works even while sounds are disabled");
    await pageA.locator('[data-testid="sounds-enabled"]').check();

    // Reload and verify persistence.
    await closeSettings(pageA);
    await pageA.reload({ waitUntil: "domcontentloaded" });
    await waitAppReady(pageA);
    await openSettings(pageA, 3);
    await pageA.locator('[data-testid="sounds-tab"]').waitFor({ timeout: 5000 });
    assertEqual(await pageA.locator('[data-testid="sounds-volume"]').inputValue(), "35", "volume persisted after reload");
    assertEqual(await pageA.locator('.sound-event-row[data-sound-event="message"] input[type=checkbox]').isChecked(), false, "message toggle persisted after reload");
    assertEqual(await pageA.locator('[data-testid="sounds-respect-dnd"]').isChecked(), false, "respectDnd persisted after reload");
    assertEqual(await pageA.locator('[data-testid="sounds-enabled"]').isChecked(), true, "enabled persisted after reload");

    // Restore defaults resets controls, localStorage and shows a toast.
    await pageA.locator(".sounds-actions button").click();
    await pageA.locator(".toast", { hasText: "Sound settings restored to defaults." }).waitFor({ timeout: 4000 });
    assertEqual(await pageA.locator('[data-testid="sounds-volume"]').inputValue(), "60", "restore defaults volume 60");
    assertEqual(await pageA.locator('.sound-event-row[data-sound-event="message"] input[type=checkbox]').isChecked(), true, "restore defaults message on");
    assertEqual(await pageA.locator('[data-testid="sounds-respect-dnd"]').isChecked(), true, "restore defaults respectDnd on");
    const saved2 = await persisted(pageA);
    assertEqual(saved2.sounds.volume, 0.6, "defaults persisted");
    assertEqual(saved2.sounds.events.message, true, "default event persisted");
    assertEqual(saved2.sounds.respectDnd, true, "default respectDnd persisted");
    await closeSettings(pageA);
  });

  // =========================================================== 2. mention autocomplete
  await step("Mention autocomplete: listbox options, keyboard wrap/Escape/Tab, mouse click, Persian filter, email-safe", async () => {
    const ta = pageB.locator("textarea.composer-input");
    await ta.fill("@");
    const menu = pageB.locator(".mention-menu");
    await menu.waitFor({ timeout: 4000 });
    assertEqual(await menu.getAttribute("role"), "listbox", "menu role listbox");
    const options = menu.locator(".mention-option");
    const optionCount = await options.count();
    assert(optionCount >= 3, `expected at least 3 mention candidates, got ${optionCount}`);
    const displays = await menu.locator(".mention-option-display").allInnerTexts();
    assert(!displays.includes("Bob"), "self (Bob) is excluded from candidates");
    assert(displays.includes("Alice"), "Alice is a candidate");
    assert(displays.includes("کارول"), "Carol is a candidate");
    assert(displays.includes("داوود"), "Persian display name candidate is listed");
    assert(!displays.some((d) => /music\s*bot/i.test(d)), "Music Bot is excluded");
    assertEqual(await menu.locator(".mention-option .avatar-wrap").count(), optionCount, "every option has an avatar");
    assertEqual(await menu.locator(".mention-option-username").count(), optionCount, "every option has a username");
    assertEqual(await menu.locator(".mention-option .mention-role-badge").count(), optionCount, "every option has a role badge");
    const firstUsername = await menu.locator(".mention-option-username").first().innerText();
    assert(firstUsername.startsWith("@"), `username rendered with @: ${firstUsername}`);
    assertEqual(await options.nth(0).getAttribute("aria-selected"), "true", "first option active initially");
    await pageB.keyboard.press("ArrowDown");
    assertEqual(await options.nth(1).getAttribute("aria-selected"), "true", "ArrowDown moves active option");
    await pageB.keyboard.press("ArrowUp");
    assertEqual(await options.nth(0).getAttribute("aria-selected"), "true", "ArrowUp wraps back");
    await pageB.keyboard.press("Escape");
    await menu.waitFor({ state: "detached", timeout: 3000 });
    assertEqual(await ta.inputValue(), "@", "Escape closes menu without editing text");
    await ta.fill("");

    // Filter + Tab insertion.
    await ta.fill("@ali");
    await menu.waitFor({ timeout: 4000 });
    assertEqual(await menu.locator(".mention-option").count(), 1, "username filter narrows to Alice");
    assertEqual((await menu.locator(".mention-option-display").innerText()).trim(), "Alice", "Alice display name");
    assertEqual((await menu.locator(".mention-option-username").innerText()).trim(), "@alice", "Alice username");
    await pageB.keyboard.press("Tab");
    await waitFor(async () => (await ta.inputValue()) === `<@${ids.alice}> `, "Tab inserts stable <@id> token");
    await menu.waitFor({ state: "detached", timeout: 3000 });
    await ta.fill("");

    // Persian display-name filter + mouse click insertion.
    await ta.fill("@کار");
    await menu.waitFor({ timeout: 4000 });
    assertEqual(await menu.locator(".mention-option").count(), 1, "Persian query narrows to Carol");
    assertEqual((await menu.locator(".mention-option-display").innerText()).trim(), "کارول", "Carol display");
    await menu.locator(".mention-option").click();
    await waitFor(async () => (await ta.inputValue()) === `<@${ids.carol}> `, "mouse click inserts stable <@id> token");
    await menu.waitFor({ state: "detached", timeout: 3000 });
    await ta.fill("");

    // Email-safe: @ inside an email must not open the mention menu.
    await ta.fill("email@alice");
    await sleep(250);
    assertEqual(await pageB.locator(".mention-menu").count(), 0, "email @ does not open mention menu");
    await ta.fill("");

    // Persian display-name filter + Enter insertion.
    await ta.fill("@داو");
    await menu.waitFor({ timeout: 4000 });
    assertEqual((await menu.locator(".mention-option-display").innerText()).trim(), "داوود", "Persian display filter finds داوود");
    await pageB.keyboard.press("Enter");
    await waitFor(async () => (await ta.inputValue()) === `<@${ids.dave}> `, "Enter inserts stable <@id> token");
    await menu.waitFor({ state: "detached", timeout: 3000 });
    await ta.fill("");
  });

  // =========================================================== 3. mention rendering
  await step("Mention rendering: current display names, legacy @username, unknown fallback, HTML safety, user card", async () => {
    const ta = pageB.locator("textarea.composer-input");
    await ta.fill("@ali");
    await pageB.locator(".mention-menu").waitFor({ timeout: 4000 });
    await pageB.keyboard.press("Enter");
    await waitFor(async () => (await ta.inputValue()) === `<@${ids.alice}> `, "mention inserted before sending");
    await ta.pressSequentially("ping render");
    await pageB.keyboard.press("Enter");
    await waitFor(async () => (await ta.inputValue()) === "", "composer clears after send");
    const sent = msgByText(pageB, "ping render");
    await sent.first().waitFor({ timeout: 8000 });
    const chipText = (await sent.first().locator(".mention-chip").innerText()).trim();
    assertEqual(chipText, "@Alice", "structured mention renders current display name");
    assert(!(await sent.first().locator(".msg-text").innerText()).includes("<@"), "raw <@id> token is not visible");

    // API-sent message: literal HTML, legacy @username, unknown user id, structured mention.
    const xssContent = `<img src=x onerror="window.__xss=1"> legacy @alice <@deleted-user-id> <@${ids.alice}>`;
    const apiSent = await apiJson(BASE, "/api/channels/general/messages", {
      method: "POST",
      token: tokens.bob,
      body: { content: xssContent, client_id: "social-e2e-xss-" + Date.now() },
    });
    assertEqual(apiSent.status, 200, `send XSS/mention test message: ${apiSent.text}`);
    const xssMsg = msgByText(pageB, "legacy");
    await xssMsg.first().waitFor({ timeout: 8000 });
    const text = await xssMsg.first().locator(".msg-text").innerText();
    assert(text.includes("<img src=x"), "HTML-like content is rendered literally as text");
    assertEqual(await xssMsg.first().locator(".msg-text img").count(), 0, "no HTML element injected from message content");
    assertEqual(await pageB.evaluate(() => window.__xss), undefined, "no script executed from message content");
    assertEqual(await xssMsg.first().locator(".mention-chip").count(), 2, "legacy @alice and structured <@alice> both render as chips");
    assertEqual((await xssMsg.first().locator(".mention-chip").first().innerText()).trim(), "@Alice", "legacy mention renders real display name");
    assertEqual((await xssMsg.first().locator(".mention-unknown").innerText()).trim(), "@Unknown user", "unknown/deleted id falls back to localized label");

    // Click a mention chip -> user details card.
    await xssMsg.first().locator(".mention-chip.mention-clickable").first().click();
    const card = pageB.locator('[data-testid="mention-user-card"]');
    await card.waitFor({ timeout: 4000 });
    const cardText = (await card.innerText()).replace(/\s+/g, " ");
    assert(cardText.includes("Alice"), "user card shows display name");
    assert(cardText.includes("@alice"), "user card shows username");
    assert(cardText.includes("Member"), "user card shows role");
    assert(cardText.includes("Online"), "user card shows status");
    await shot(pageB, "mention-user-card");
    await pageB.keyboard.press("Escape");
    await card.waitFor({ state: "detached", timeout: 4000 });
  });

  await step("Mention surfaces: reply preview and search highlight use safe mention rendering", async () => {
    const target = msgByText(pageB, "ping render").first();
    await target.scrollIntoViewIfNeeded();
    await target.hover();
    await target.locator('button[aria-label="Reply"]').click();
    const banner = pageB.locator(".composer-banner.reply");
    await banner.waitFor({ timeout: 4000 });
    assertEqual((await banner.locator(".mention-chip").innerText()).trim(), "@Alice", "reply preview renders mention chip");
    assert((await banner.innerText()).includes("ping render"), "reply preview includes message text");
    const ta = pageB.locator("textarea.composer-input");
    await ta.click();
    await pageB.keyboard.press("Escape");
    await banner.waitFor({ state: "detached", timeout: 4000 });

    await pageB.locator('button[aria-label="Search messages"]').click();
    await pageB.locator(".search-panel").waitFor({ timeout: 4000 });
    await pageB.locator(".search-input").fill("ping render");
    const hit = pageB.locator(".search-hit").first();
    await hit.waitFor({ timeout: 8000 });
    assertEqual((await hit.locator(".mention-chip").innerText()).trim(), "@Alice", "search result renders mention chip");
    assert((await hit.locator(".mention-search-hit").count()) >= 1, "search query is highlighted with <mark>");
    const marked = (await hit.locator(".mention-search-hit").allInnerTexts()).join(" ").toLowerCase();
    assert(marked.includes("ping") || marked.includes("render"), `search highlight covers query: ${marked}`);
    await pageB.locator(".search-panel .side-panel-head button.icon-btn").click();
    await pageB.locator(".search-panel").waitFor({ state: "detached", timeout: 4000 });
  });

  // =========================================================== 4. message/mention sounds, DND, Inbox
  await step("Message/mention sounds outside the active channel; DND suppression; respectDnd off; preview during DND", async () => {
    // Bob moves to #media; Alice stays on #general.
    await selectTextChannel(pageB, "media");
    await clearAudio(pageA);
    const bTa = pageB.locator("textarea.composer-input");
    await bTa.fill("plain sound check");
    await pageB.keyboard.press("Enter");
    await msgByText(pageB, "plain sound check").first().waitFor({ timeout: 8000 });
    await waitFor(async () => (await pageA.locator(".inbox-entry .unread-badge").count()) > 0, "Alice receives unread badge for plain message", 8000);
    await waitAudio(pageA, [740], "plain message plays the message sound");
    const msgLog = await audioLog(pageA);
    assert(msgLog.some((e) => e.freq === 740 && e.to === 622), "message sound glides 740 -> 622");

    // Mention sound via Bob's autocomplete + send.
    await clearAudio(pageA);
    await bTa.fill("@ali");
    await pageB.locator(".mention-menu").waitFor({ timeout: 4000 });
    await pageB.keyboard.press("Enter");
    await waitFor(async () => (await bTa.inputValue()) === `<@${ids.alice}> `, "mention inserted in media composer");
    await bTa.pressSequentially("ping sound");
    await pageB.keyboard.press("Enter");
    await msgByText(pageB, "ping sound").first().waitFor({ timeout: 8000 });
    await waitFor(async () => (await pageA.locator(".inbox-entry .mention-badge").count()) > 0, "Alice receives mention badge", 8000);
    await waitAudio(pageA, [880, 1174.66], "mention plays the distinct mention sound");

    // Inbox renders mention chip and jumps to highlighted message.
    await pageA.locator(".inbox-entry").click();
    await pageA.locator(".inbox-mention-text .mention-chip").waitFor({ timeout: 8000 });
    assertEqual((await pageA.locator(".inbox-mention-text .mention-chip").innerText()).trim(), "@Alice", "Inbox mention renders chip");
    assert((await pageA.locator(".modal").innerText()).includes("ping sound"), "Inbox includes mention preview text");
    await shot(pageA, "inbox-mention");
    await pageA.locator(".inbox-item-actions button", { hasText: "Jump to mention" }).first().click();
    await pageA.locator(".modal").waitFor({ state: "detached", timeout: 5000 });
    const highlighted = pageA.locator(".msg.msg-highlight");
    await highlighted.waitFor({ timeout: 8000 });
    assertEqual((await highlighted.locator(".mention-chip").innerText()).trim(), "@Alice", "jumped message highlights mention chip");
    await selectTextChannel(pageA, "general");

    // DND on, respectDnd true -> no sound; status explains DND; preview still works.
    await pageA.locator(".dnd-btn").click();
    await waitFor(async () => (await pageA.locator(".dnd-btn").getAttribute("aria-pressed")) === "true", "DND enabled");
    await clearAudio(pageA);
    // Jumping to the mention above marked that channel read, so the inbox
    // badge may legitimately be absent here. No badge means zero unread.
    const unreadBadgeText = async (page) => {
      const loc = page.locator(".inbox-entry .unread-badge");
      return (await loc.count()) > 0 ? (await loc.innerText()).trim() : "0";
    };
    const unreadBefore = await unreadBadgeText(pageA);
    await bTa.fill("dnd muted");
    await pageB.keyboard.press("Enter");
    await msgByText(pageB, "dnd muted").first().waitFor({ timeout: 8000 });
    await waitFor(async () => {
      const loc = pageA.locator(".inbox-entry .unread-badge");
      return (await loc.count()) > 0 && (await loc.innerText()).trim() !== unreadBefore;
    }, "Alice receives message while DND is on", 8000);
    await sleep(350);
    assertEqual((await primaryFreqs(pageA)).length, 0, "no sound plays while DND is on and respectDnd is enabled");

    await openSettings(pageA, 3);
    await pageA.locator('[data-testid="sounds-tab"]').waitFor({ timeout: 5000 });
    assertEqual(await pageA.locator('[data-testid="sounds-status"]').innerText(), "Do Not Disturb is on, so sound effects are muted.", "status explains DND mute");
    assert((await pageA.locator(".sound-dnd-state").innerText()).includes("currently on"), "DND state line shows on");
    await clearAudio(pageA);
    await pageA.locator('.sound-event-row[data-sound-event="voiceJoin"] .sound-preview-btn').click();
    await waitAudio(pageA, [523.25, 659.25], "preview still plays during DND");

    // Turn respectDnd off while DND remains on -> sound plays again.
    await pageA.locator('[data-testid="sounds-respect-dnd"]').uncheck();
    assertEqual(await pageA.locator('[data-testid="sounds-status"]').innerText(), "Sound effects are on.", "status active when respectDnd off");
    await shot(pageA, "sounds-settings-dnd");
    await closeSettings(pageA);
    await clearAudio(pageA);
    const unreadBefore2 = await unreadBadgeText(pageA);
    await bTa.fill("dnd ignored");
    await pageB.keyboard.press("Enter");
    await msgByText(pageB, "dnd ignored").first().waitFor({ timeout: 8000 });
    await waitFor(async () => {
      const loc = pageA.locator(".inbox-entry .unread-badge");
      return (await loc.count()) > 0 && (await loc.innerText()).trim() !== unreadBefore2;
    }, "Alice receives message with respectDnd off", 8000);
    await waitAudio(pageA, [740], "message sound plays when respectDnd is off during DND");

    // Restore respectDnd and turn DND off.
    await openSettings(pageA, 3);
    await pageA.locator('[data-testid="sounds-tab"]').waitFor({ timeout: 5000 });
    await pageA.locator('[data-testid="sounds-respect-dnd"]').check();
    await closeSettings(pageA);
    await pageA.locator(".dnd-btn").click();
    await waitFor(async () => (await pageA.locator(".dnd-btn").getAttribute("aria-pressed")) === "false", "DND disabled again");
    const finalSettings = await persisted(pageA);
    assertEqual(finalSettings.sounds.respectDnd, true, "respectDnd restored to true");
    assertEqual(finalSettings.desktop.dnd, false, "DND persisted off");
    await selectTextChannel(pageB, "general");
  });

  // =========================================================== 5. typing indicators
  await step("Typing indicators: channel scoping, 1/2/many, clear, localized FA, send-stop, lease expiry", async () => {
    // The scripted autocomplete/sound steps above fill and clear the composer
    // many times within a couple of seconds, consuming Bob's 20-frame / 10 s
    // typing bucket. Wait for the server's fixed rate-limit window to reset so
    // this step exercises typing rather than the limiter.
    await sleep(10500);
    const taB = pageB.locator("textarea.composer-input");
    const taC = pageC.locator("textarea.composer-input");
    await waitTyping(pageA, "", "Alice starts with no typing indicator");
    await waitTyping(pageC, "", "Carol starts with no typing indicator");

    // Channel scoping: Bob types in #media while Alice views #general.
    await selectTextChannel(pageB, "media");
    await taB.fill("scoped typing");
    await sleep(450);
    assertEqual(await typingText(pageA), "", "typing in #media is not shown in #general");
    await selectTextChannel(pageA, "media");
    await waitTyping(pageA, "Bob is typing...", "Alice sees Bob typing after switching to #media");
    await selectTextChannel(pageA, "general");
    await waitTyping(pageA, "", "leaving #media hides its typing indicator");
    await selectTextChannel(pageB, "general");
    await taB.fill("");
    await waitTyping(pageC, "", "typing cleared after Bob stops");

    // 1 user, English + Persian localized.
    await taB.fill("a");
    await waitTyping(pageA, "Bob is typing...", "English one-user typing text");
    await waitTyping(pageC, "Bob در حال نوشتن است...", "Persian one-user typing text");
    assertEqual(await pageC.evaluate(() => document.documentElement.dir), "rtl", "Persian page remains RTL");

    // 2 users: Bob (UI) + داوود (raw WS). Carol's Persian page is not typing yet.
    daveRaw.send({ type: "typing.start", channel_id: "general" });
    await waitTyping(pageA, "Bob and داوود are typing...", "English two-user typing text");
    await waitTyping(pageC, "Bob و داوود در حال نوشتن هستند...", "Persian two-user typing text");

    // Carol types too: Alice sees 3 people; Carol's own page excludes herself
    // and still shows the two other typists in Persian.
    await taC.fill("ب");
    await waitTyping(pageA, "3 people are typing...", "English many-user typing text");
    await waitTyping(pageC, "Bob و داوود در حال نوشتن هستند...", "Carol's own page still shows the two other typists");

    // Owner types via raw WS: Alice sees 4, Carol sees 3 (localized Persian many-user text).
    ownerRaw.send({ type: "typing.start", channel_id: "general" });
    await waitTyping(pageA, "4 people are typing...", "English four-user typing text");
    await waitTyping(pageC, "۳ نفر در حال نوشتن هستند...", "Persian many-user typing text");
    ownerRaw.send({ type: "typing.stop" });
    await waitTyping(pageC, "Bob و داوود در حال نوشتن هستند...", "owner typing.stop restores Carol's two-user indicator");

    // Bob clears -> Alice sees Carol + داوود; Carol's page shows only داوود.
    await taB.fill("");
    await waitTyping(pageA, "داوود and کارول are typing...", "clearing Bob leaves داوود and کارول");
    await waitTyping(pageC, "داوود در حال نوشتن است...", "Carol's page hides herself and shows only داوود");
    await taC.fill("");
    await waitTyping(pageA, "داوود is typing...", "clearing Carol leaves only داوود");

    // Dave goes silent: server lease expires (~5 s) and the reaper broadcasts an empty list.
    await waitTyping(pageA, "", "Dave typing indicator expires after the server lease", 9000);
    await waitTyping(pageC, "", "Persian page also clears expired typing", 3000);

    // Sending clears typing immediately.
    await taB.fill("typing then send");
    await waitTyping(pageA, "Bob is typing...", "Bob typing before send");
    await pageB.keyboard.press("Enter");
    await msgByText(pageB, "typing then send").first().waitFor({ timeout: 8000 });
    await waitTyping(pageA, "", "sending a message clears the typing indicator immediately");
  });

  // =========================================================== 6. permission-scoped mention candidates
  await step("Permission-scoped mention candidates: Bob hidden in vip autocomplete and cannot see vip channel", async () => {
    // Bob's sidebar must not contain the private channel.
    const bobChannelNames = await pageB.locator(".sidebar .channel-name").allInnerTexts();
    assert(!bobChannelNames.includes("vip"), `Bob must not see vip channel: ${JSON.stringify(bobChannelNames)}`);
    await selectTextChannel(pageA, "vip");
    const taA = pageA.locator("textarea.composer-input");
    await taA.fill("@");
    await pageA.locator(".mention-menu").waitFor({ timeout: 4000 });
    const displays = await pageA.locator(".mention-menu .mention-option-display").allInnerTexts();
    assert(displays.includes("کارول"), `Carol should be mentionable in vip: ${JSON.stringify(displays)}`);
    assert(displays.includes("داوود"), `داوود should be mentionable in vip: ${JSON.stringify(displays)}`);
    assert(!displays.includes("Bob"), `Bob (no view_channel) must not be suggested in vip: ${JSON.stringify(displays)}`);
    await taA.fill("@bob");
    await sleep(300);
    assertEqual(await pageA.locator(".mention-menu").count(), 0, "filtering to Bob in vip yields no mention menu");
    await taA.fill("");
    await selectTextChannel(pageA, "general");
  });

  // =========================================================== 7. Persian RTL UI
  await step("Persian RTL: localized Sounds tab, Persian mention autocomplete/insertion/render, localized typing", async () => {
    assertEqual(await pageC.evaluate(() => document.documentElement.lang), "fa", "page C lang is fa");
    assertEqual(await pageC.evaluate(() => document.documentElement.dir), "rtl", "page C dir is rtl");
    const shellDir = await pageC.evaluate(() => getComputedStyle(document.querySelector(".app-shell")).direction);
    assertEqual(shellDir, "rtl", "app shell computes RTL direction");

    await openSettings(pageC, 3);
    await pageC.locator('[data-testid="sounds-tab"]').waitFor({ timeout: 5000 });
    const tabText = (await pageC.locator(".settings-tabs [role=tab]").nth(3).innerText()).trim();
    assertEqual(tabText, "صداها و اعلان‌ها", "Persian Sounds tab label");
    assertEqual(await pageC.locator('[data-testid="sounds-status"]').innerText(), "جلوه‌های صوتی روشن هستند.", "Persian default sounds status");
    const modalText = await pageC.locator(".modal").innerText();
    assert(!/sounds\.[a-zA-Z]/.test(modalText) && !/settings\.tab/.test(modalText), "no raw i18n keys in Persian settings");
    await shot(pageC, "sounds-settings-fa");
    await closeSettings(pageC);

    // Persian mention autocomplete + insertion + RTL send.
    await selectTextChannel(pageC, "general", "fa");
    const taC = pageC.locator("textarea.composer-input");
    await taC.fill("سلام @داو");
    const menu = pageC.locator(".mention-menu");
    await menu.waitFor({ timeout: 4000 });
    assertEqual((await menu.locator(".mention-option-display").innerText()).trim(), "داوود", "Persian query finds داوود");
    assertEqual((await menu.locator(".mention-option-username").innerText()).trim(), "@dave", "username is LTR @dave");
    assertEqual(await menu.locator(".mention-option-username").getAttribute("dir"), "ltr", "username element marked LTR");
    await shot(pageC, "mention-menu-fa");
    await pageC.keyboard.press("Enter");
    await waitFor(async () => (await taC.inputValue()) === `سلام <@${ids.dave}> `, "Persian draft inserts stable <@id> token");
    await taC.pressSequentially("چطوری");
    await pageC.keyboard.press("Enter");
    const sent = msgByText(pageC, "چطوری").first();
    await sent.waitFor({ timeout: 8000 });
    assertEqual((await sent.locator(".mention-chip").innerText()).trim(), "@داوود", "Persian message renders real display name chip");
    assert(!(await sent.locator(".msg-text").innerText()).includes("<@"), "Persian message hides raw mention token");

    // Localized typing indicator on Carol's page when Bob types.
    const taB = pageB.locator("textarea.composer-input");
    await taB.fill("fa typing check");
    await waitTyping(pageC, "Bob در حال نوشتن است...", "Persian typing indicator for Bob");
    await taB.fill("");
    await waitTyping(pageC, "", "Persian typing indicator clears");
  });

  // =========================================================== 8. voice activity + sounds
  await step("Voice activity: self join/leave, grouped joins, presence chips, share/disconnect/reconnect/leave + sounds, FA notices", async () => {
    // Carol views the voice room without staying connected to verify Persian notices.
    await openVoiceRoom(pageC, "fa");
    await leaveVoice(pageC);

    // Alice joins Lounge by selecting the channel: selfJoin sound.
    await clearAudio(pageA);
    await openVoiceRoom(pageA, "en");
    await joinVoice(pageA);
    await pageA.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 12000 });
    await waitAudio(pageA, [587.33], "selfJoin sound plays when Alice joins voice");
    await pageA.locator(".voice-member-tile", { hasText: "Alice" }).first().waitFor({ timeout: 8000 });
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='joined']").allInnerTexts();
      return texts.some((t) => t.includes("Alice به اتاق صوتی پیوست"));
    }, "Carol sees Persian self-join notice", 8000);
    await shot(pageA, "voice-room-joined-en");
    await shot(pageC, "voice-room-joined-fa");

    // Grouped joins: Dave + owner join back-to-back -> two notices, one voiceJoin sound.
    await clearAudio(pageA);
    daveRaw.send({ type: "voice.join", channel_id: "lounge" });
    ownerRaw.send({ type: "voice.join", channel_id: "lounge" });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='joined']").allInnerTexts();
      return texts.some((t) => t.includes("داوود joined")) && texts.some((t) => t.includes("Server Owner joined"));
    }, "Alice sees both grouped join notices", 8000);
    await waitAudio(pageA, [523.25, 659.25], "two rapid joins play one grouped voiceJoin sound");
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='joined']").allInnerTexts();
      return texts.some((t) => t.includes("داوود به اتاق صوتی پیوست"));
    }, "Carol sees Persian joined notice for داوود", 8000);
    await pageA.locator(".voice-member-tile", { hasText: "داوود" }).first().waitFor({ timeout: 8000 });
    await pageA.locator(".voice-member-tile", { hasText: "Server Owner" }).first().waitFor({ timeout: 8000 });

    // Presence chips: owner muted; Dave shares screen.
    ownerRaw.send({ type: "voice.state", muted: true });
    const ownerTile = pageA.locator(".voice-member-tile", { hasText: "Server Owner" }).first();
    await waitFor(async () => (await ownerTile.getAttribute("class")).includes("muted"), "owner tile shows muted class", 6000);
    assert((await ownerTile.locator(".voice-chip.danger").innerText()).includes("Muted"), "owner tile shows Muted chip");

    await sleep(650); // clear join group window
    await clearAudio(pageA);
    daveRaw.send({ type: "voice.share", sharing: true });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='share_started']").allInnerTexts();
      return texts.some((t) => t.includes("داوود started sharing their screen"));
    }, "Alice sees share_started notice", 8000);
    await waitAudio(pageA, [659.25, 987.77], "shareStart sound plays");
    const daveTile = pageA.locator(".voice-member-tile", { hasText: "داوود" }).first();
    await waitFor(async () => (await daveTile.locator(".voice-chip.accent").count()) > 0, "Dave tile shows sharing chip", 6000);
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='share_started']").allInnerTexts();
      return texts.some((t) => t.includes("داوود اشتراک صفحه را شروع کرد"));
    }, "Carol sees Persian share_started notice", 6000);

    await sleep(600);
    await clearAudio(pageA);
    daveRaw.send({ type: "voice.share", sharing: false });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='share_stopped']").allInnerTexts();
      return texts.some((t) => t.includes("داوود stopped sharing their screen"));
    }, "Alice sees share_stopped notice", 8000);
    await waitAudio(pageA, [659.25, 440], "shareStop sound plays");
    await waitFor(async () => (await daveTile.locator(".voice-chip.accent").count()) === 0, "Dave sharing chip removed", 6000);

    // Owner leaves explicitly -> left notice + voiceLeave sound.
    await sleep(600);
    await clearAudio(pageA);
    ownerRaw.send({ type: "voice.leave" });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='left']").allInnerTexts();
      return texts.some((t) => t.includes("Server Owner left Lounge"));
    }, "Alice sees owner left notice", 8000);
    await waitAudio(pageA, [440, 349.23], "voiceLeave sound plays for explicit leave");

    // Dave connection drop -> disconnected notice + voiceDisconnect sound.
    // Wait past the 900 ms leave grouping window opened by the owner's leave.
    await sleep(1150);
    await clearAudio(pageA);
    daveRaw.close();
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='disconnected']").allInnerTexts();
      return texts.some((t) => t.includes("داوود lost connection to Lounge"));
    }, "Alice sees disconnected notice after Dave's WS drops", 10000);
    await waitAudio(pageA, [329.63, 246.94], "voiceDisconnect sound plays on drop");
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='disconnected']").allInnerTexts();
      return texts.some((t) => t.includes("ارتباط داوود با اتاق صوتی قطع شد"));
    }, "Carol sees Persian disconnected notice", 6000);

    // Dave reconnects within the 30 s window -> reconnected notice + voiceReconnect sound.
    await sleep(650);
    await clearAudio(pageA);
    daveRaw = await rawConnect("dave-raw-2", tokens.dave);
    daveRaw.send({ type: "voice.join", channel_id: "lounge" });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='reconnected']").allInnerTexts();
      return texts.some((t) => t.includes("داوود reconnected to Lounge"));
    }, "Alice sees reconnected notice", 10000);
    await waitAudio(pageA, [392, 523.25, 659.25], "voiceReconnect sound plays");
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='reconnected']").allInnerTexts();
      return texts.some((t) => t.includes("داوود دوباره به اتاق صوتی متصل شد"));
    }, "Carol sees Persian reconnected notice", 6000);

    // Dave leaves explicitly -> voiceLeave.
    await sleep(650);
    await clearAudio(pageA);
    daveRaw.send({ type: "voice.leave" });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='left']").allInnerTexts();
      return texts.some((t) => t.includes("داوود left Lounge"));
    }, "Alice sees Dave left notice", 8000);
    await waitAudio(pageA, [440, 349.23], "voiceLeave sound plays for Dave leaving");
    await waitFor(async () => {
      const texts = await pageC.locator(".voice-room .voice-notice[data-action='left']").allInnerTexts();
      return texts.some((t) => t.includes("داوود از اتاق صوتی خارج شد"));
    }, "Carol sees Persian left notice", 6000);

    // Alice leaves -> selfLeave sound.
    await sleep(650);
    await clearAudio(pageA);
    await leaveVoice(pageA);
    await waitAudio(pageA, [392], "selfLeave sound plays when Alice leaves voice");

    // Not in the room: notice still appears, but no sound plays.
    await clearAudio(pageA);
    daveRaw.send({ type: "voice.join", channel_id: "lounge" });
    await waitFor(async () => {
      const texts = await pageA.locator(".voice-room .voice-notice[data-action='joined']").allInnerTexts();
      return texts.some((t) => t.includes("داوود joined Lounge"));
    }, "Alice sees Dave join notice while not in the room", 8000);
    await sleep(450);
    assertEqual((await primaryFreqs(pageA)).length, 0, "no voice sound plays when Alice is not in the voice room");
    daveRaw.send({ type: "voice.leave" });
    await sleep(350);
    assertEqual((await primaryFreqs(pageA)).length, 0, "no voice leave sound plays when Alice is not in the voice room");
    daveRaw.close();
    ownerRaw.close();
    await shot(pageA, "voice-room-after-notices");
  });

  await step("No uncaught page errors during the social E2E", async () => {
    const pageErrors = logs.filter((l) => l.includes("PAGEERROR"));
    assertEqual(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join(" | ")}`);
  });

  saveReport(true, null);
  console.log(`\nSOCIAL E2E PASSED: ${results.filter((r) => r.ok).length} steps, 0 failed`);
}

main()
  .catch((e) => {
    console.error("\nSOCIAL E2E FAILED:", e.stack || e.message || e);
    try {
      saveReport(false, e);
    } catch {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (daveRaw) daveRaw.close();
    } catch {
      // ignore
    }
    try {
      if (ownerRaw) ownerRaw.close();
    } catch {
      // ignore
    }
    for (const p of [pageA, pageB, pageC]) {
      try {
        if (p && !p.isClosed()) await p.close();
      } catch {
        // ignore
      }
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
    try {
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
